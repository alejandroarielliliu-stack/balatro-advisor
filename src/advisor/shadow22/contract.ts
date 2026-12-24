import type { CandidateAction } from '../decision-contract.js';

/** Strict Fase A / Paso 2B experimental arms (all share frozen utility-2.1-mc weights, P1 pilot, epsilon=0).
 * - A0 (Control): exact 7f41dd1 behavior (no recovered counters, legacy swap path).
 * - A1 (Observability): public counter recovery + canonical ID/unknown-counter fidelity, legacy swaps.
 * - A2 (Full Fase A): public counter recovery + structured executable swaps with pre/post validation.
 * - A2-cal (Paso 2B.1 opt-in): A2 + explicit 2B.1 shop fidelity flag (zero drift on A0/A1/A2).
 * - A2-2b (Bloque 2B opt-in): A2 + deterministic analytical improvements (Stencil dead-weight sell, off-build planet guard, smooth reroll cap). */
export type PhaseAArm = 'A0' | 'A1' | 'A2' | 'A2-cal' | 'A2-2b';

export interface PhaseAOptions {
  arm?: PhaseAArm | undefined;
  recoverCounters?: boolean | undefined;
  structuredSwaps?: boolean | undefined;
  shopCal2B?: boolean | undefined;
  shop2B?: boolean | undefined;
}

export interface ResolvedPhaseAConfig {
  readonly arm: PhaseAArm;
  readonly recoverCounters: boolean;
  readonly structuredSwaps: boolean;
  readonly shopCal2B?: true | undefined;
  readonly shop2B?: true | undefined;
}

const ARM_DEFAULTS: Readonly<Record<PhaseAArm, ResolvedPhaseAConfig>> = Object.freeze({
  A0: Object.freeze({ arm: 'A0', recoverCounters: false, structuredSwaps: false }),
  A1: Object.freeze({ arm: 'A1', recoverCounters: true, structuredSwaps: false }),
  A2: Object.freeze({ arm: 'A2', recoverCounters: true, structuredSwaps: true }),
  'A2-cal': Object.freeze({ arm: 'A2-cal', recoverCounters: true, structuredSwaps: true, shopCal2B: true }),
  'A2-2b': Object.freeze({ arm: 'A2-2b', recoverCounters: true, structuredSwaps: true, shop2B: true }),
});

/** Resolve Fase A / Paso 2B experimental isolation flags. Rejects unknown arm names explicitly.
 * Defaults to A0 (Control) so production and existing callers preserve exact 7f41dd1 parity. */
export function resolvePhaseAConfig(input?: PhaseAOptions | PhaseAArm | null): ResolvedPhaseAConfig {
  if (input === undefined || input === null) return ARM_DEFAULTS.A0;
  if (typeof input === 'string') {
    const raw = input.trim();
    const upper = raw.toUpperCase();
    if (upper === 'A2-CAL' || upper === 'A2_CAL') return ARM_DEFAULTS['A2-cal'];
    if (upper === 'A2-2B' || upper === 'A2_2B') return ARM_DEFAULTS['A2-2b'];
    const key = upper as PhaseAArm;
    if (!Object.hasOwn(ARM_DEFAULTS, key)) {
      throw new Error(`Brazo experimental de Fase A desconocido: "${input}". Usa A0, A1, A2, A2-cal o A2-2b.`);
    }
    return ARM_DEFAULTS[key];
  }
  const base = input.arm !== undefined ? resolvePhaseAConfig(input.arm) : ARM_DEFAULTS.A0;
  const recoverCounters = input.recoverCounters ?? base.recoverCounters;
  const structuredSwaps = input.structuredSwaps ?? base.structuredSwaps;
  const shopCal2B = input.shopCal2B ?? Boolean(base.shopCal2B);
  const shop2B = input.shop2B ?? Boolean(base.shop2B);
  if (!shopCal2B && !shop2B) {
    if (!recoverCounters && !structuredSwaps) return ARM_DEFAULTS.A0;
    if (recoverCounters && !structuredSwaps) return ARM_DEFAULTS.A1;
    if (recoverCounters && structuredSwaps) return ARM_DEFAULTS.A2;
    // Allow explicit custom flag combination while keeping arm metadata transparent.
    return Object.freeze({ arm: base.arm, recoverCounters, structuredSwaps });
  }
  if (shopCal2B && !shop2B && recoverCounters && structuredSwaps) return ARM_DEFAULTS['A2-cal'];
  if (shop2B && !shopCal2B && recoverCounters && structuredSwaps) return ARM_DEFAULTS['A2-2b'];
  return Object.freeze({
    arm: base.arm,
    recoverCounters,
    structuredSwaps,
    ...(shopCal2B ? { shopCal2B: true as const } : {}),
    ...(shop2B ? { shop2B: true as const } : {}),
  });
}

/** Canonical joker ID aliases mapping external/legacy strings onto ALL_JOKER_FACTS catalog keys. */
export const JOKER_CATALOG_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  spare_trousers: 'trousers',
  canio: 'caino',
  seltzer: 'selzer',
  half: 'half_joker',
  abstract: 'abstract_joker',
  golden: 'golden_joker',
  gluttonous_joker: 'gluttenous_joker',
});

/** Normalize a joker identifier to its canonical ALL_JOKER_FACTS catalog key. */
export function normalizeCanonicalJokerId(id: string): string {
  const clean = String(id ?? '').trim();
  const stripped = clean.startsWith('j_') ? clean.slice(2) : clean;
  return JOKER_CATALOG_ID_ALIASES[stripped] ?? stripped;
}

export type CounterProvenance = 'confirmed_manual' | 'confirmed_tracker' | 'public_tooltip';

export type CounterUnit =
  | 'chips'
  | 'mult'
  | 'x100'
  | 'suit_index'
  | 'rank_value'
  | 'hands'
  | 'rounds'
  | 'dollars'
  | 'hand_size'
  | 'hand_index'
  | 'cards_remaining';

export interface CounterMetadata {
  readonly unit: CounterUnit;
  readonly min: number;
  readonly max: number | null;
  readonly initial: number;
}

/** Canonical, source-agnostic public counter observation (reusable from frontend or BalatroBot adapter). */
export interface PublicCounterObservation {
  readonly instanceId: string;
  readonly catalogId: string;
  readonly counterKey: string;
  readonly value: number;
  readonly unit: CounterUnit;
  readonly min: number;
  readonly max: number | null;
  readonly provenance: CounterProvenance;
}

export interface CounterConflictRecord {
  readonly instanceId: string;
  readonly catalogId: string;
  readonly counterKey: string;
  readonly existingValue: number;
  readonly existingSource: string;
  readonly observedValue: number;
  readonly observedProvenance: CounterProvenance;
  readonly resolution: 'preserved_confirmed' | 'kept_unknown_ambiguous';
}

export interface CounterRejectionRecord {
  readonly instanceId: string;
  readonly catalogId: string;
  readonly counterKey: string;
  readonly rawValue: unknown;
  readonly reason: string;
}

export interface PublicCounterRecoveryReport {
  readonly recovered: readonly PublicCounterObservation[];
  readonly preservedConfirmed: readonly PublicCounterObservation[];
  readonly conflicts: readonly CounterConflictRecord[];
  readonly rejected: readonly CounterRejectionRecord[];
  readonly stillUnknown: readonly string[];
  readonly handSizeReconciled: boolean;
}

/** Structured, title-independent shop plan contract (never depends on Spanish labels or joker names). */
export type StructuredShopStep =
  | { readonly kind: 'hold' }
  | { readonly kind: 'reroll' }
  | { readonly kind: 'sell_joker'; readonly sellInstanceId: string; readonly catalogId?: string }
  | { readonly kind: 'buy_joker'; readonly offerId: string; readonly catalogId?: string }
  | { readonly kind: 'buy_voucher'; readonly offerId: string; readonly catalogId?: string }
  | { readonly kind: 'buy_playing_card'; readonly offerId: string; readonly catalogId?: string }
  | { readonly kind: 'buy_use_consumable'; readonly offerId: string; readonly catalogId?: string }
  | { readonly kind: 'buy_consumable'; readonly offerId: string; readonly catalogId?: string }
  | { readonly kind: 'open_pack'; readonly offerId: string; readonly catalogId?: string };

export interface StructuredShopPlan {
  readonly actionId: string;
  readonly actionKind: CandidateAction['kind'];
  readonly steps: readonly StructuredShopStep[];
  readonly sellInstanceId?: string | undefined;
  readonly offerId?: string | undefined;
  readonly soldCatalogId?: string | undefined;
  readonly boughtCatalogId?: string | undefined;
  readonly expectedMoneyAfter: number | null;
}

export interface ExecutorCapabilities {
  /** BalatroBot v1.5.2 buy.lua:134 rejects buying NEGATIVE jokers when joker count >= joker limit. */
  readonly rejectNegativeBuyWhenFull?: boolean | undefined;
  /** Remaining shop action budget for the current visit (a swap requires >= 2 steps). */
  readonly remainingShopSteps?: number | undefined;
  /** Whether the executor allows spending into debt covered by Credit Card. Defaults to true (Balatro rule). */
  readonly allowCreditCardDebt?: boolean | undefined;
}

export type SwapValidationIssueCode =
  | 'not_in_shop'
  | 'hidden_inventory'
  | 'missing_sell_joker'
  | 'eternal_joker'
  | 'unknown_sell_value'
  | 'missing_offer'
  | 'unsupported_offer'
  | 'unknown_price'
  | 'insufficient_money_after_sell'
  | 'no_slots_after_sell'
  | 'executor_negative_full_slot'
  | 'insufficient_step_budget'
  | 'catalog_mismatch'
  | 'h2_rule_rejected';

export interface SwapValidationResult {
  readonly ok: boolean;
  readonly code?: SwapValidationIssueCode | undefined;
  readonly reason?: string | undefined;
  readonly sellInstanceId?: string | undefined;
  readonly offerId?: string | undefined;
  readonly sellIndex?: number | undefined;
  readonly offerIndex?: number | undefined;
  readonly sellValue?: number | undefined;
  readonly buyPrice?: number | undefined;
  readonly moneyAfterSell?: number | undefined;
  readonly moneyAfterBuy?: number | undefined;
  readonly creditLimitAfterSell?: number | undefined;
  readonly slotsAfterSell?: number | undefined;
  readonly occupiedAfterSell?: number | undefined;
  readonly h2Verified?: boolean | undefined;
}

export type SwapPostBuyIssueCode =
  | 'not_in_shop'
  | 'incomplete_state'
  | 'sold_joker_still_present'
  | 'bought_joker_missing'
  | 'offer_still_present'
  | 'money_mismatch';

export interface SwapPostBuyConfirmationResult {
  readonly ok: boolean;
  readonly code?: SwapPostBuyIssueCode | undefined;
  readonly reason?: string | undefined;
  readonly sellInstanceId: string;
  readonly buyOfferId: string;
  readonly boughtCatalogId: string;
  readonly acquiredInstanceId?: string | undefined;
  readonly expectedMoneyAfterBuy?: number | undefined;
  readonly actualMoneyAfterBuy?: number | undefined;
}

/** Etapa 2.2b: Shadow 2.2 DP (`shadow-2.2-dp`) 1-step (`d = 1`) shop decision engine.
 *
 * Architecture & invariants:
 * - Strictly H1-pure (B8 contract): every leaf is projected through `projectPublicDecisionStateFromGameState`
 *   into an ID-free `PublicDecisionState` before invoking `features.ts` + `SHADOW22_GBDT_MODEL` (`M1`).
 * - Strictly isolates search RNG under `SHADOW22_SEARCH_D1_SCOPE` (`shadow22-search-d1-1`), keyed by
 *   `canonicalPublicPoolHash` + ID-free canonical action key (never `TEACHER_CRN` / `EVAL_INDEP`, zero
 *   sensitivity to physical IDs or shop offer ordering).
 * - Leaves frozen `A0` / `A2` (`utility-2.1-mc`) and `P1-2A.1` completely untouched.
 * - Deterministic actions evaluate exact transitions (`exitShop` -> `B(y)` for `hold`, `transition.ts` ->
 *   `H(s')` for buys/swaps/sells/vouchers/planets/deterministic tarots).
 * - Stochastic actions (`reroll`, `open_pack`, `Overstock`, `Hieroglyph`/`Petroglyph` boss reroll,
 *   stochastic tarots) average `M` controlled `SEARCH_D1` revelations within a hard latency budget.
 * - Hard `Fast-MC` tactical guardrail (Astra empirical cuts) protects against tactical blind suicide
 *   with zero artificial penalty inside the safe band; conservative tiebreak favors `π₀` when
 *   `V(s, a) - V(s, π₀) < marginTau`. */
import { ALL_JOKER_FACTS } from '../../catalog/all-joker-facts.js';
import { blindRequirement } from '../../catalog/blinds.js';
import { BOOSTER_CATALOG } from '../../catalog/booster-catalog.js';
import { CONSUMABLE_KINDS } from '../../catalog/generation-jokers.js';
import type { Card } from '../../catalog/initial.js';
import { voucherShopSlots } from '../../catalog/vouchers.js';
import { creditLimit } from '../../rules/economic-jokers.js';
import type { Consumable } from '../../rules/full-joker-contract.js';
import { generationEvent } from '../../rules/generation-jokers.js';
import { PLANET_HANDS } from '../../rules/planet.js';
import { observedRerollQuote, rerollContextAfterObservation } from '../../rules/reroll-quote.js';
import type { CurrentShopOffer, Fact, GameStateV02 } from '../../state/model.js';
import type { GeneratedShopCandidate } from '../candidate-generator.js';
import type { CandidateAction, StrategicRegime } from '../decision-contract.js';
import { FAST_BLIND_MC_DEFAULT_SAMPLES } from '../fast-blind-mc.js';
import { UTILITY_MODEL_V2_1_BT } from '../models/utility-v2.1-bt.js';
import {
  assessShopWithSelectiveSim,
  FAST_MC_SELECTIVE_BUDGET_MS,
  FAST_MC_SELECTIVE_MAX_CANDIDATES,
  FAST_MC_SELECTIVE_SAMPLES,
} from '../selective-sim.js';
import type { SelectiveShopAssessment } from '../selective-sim.js';
import type { ShopRecommendation } from '../shop-fallback.js';
import { buildStructuredShopPlan, validateSwapPreSell } from './actions.js';
import type { StructuredShopPlan } from './contract.js';
import { normalizeCanonicalJokerId } from './contract.js';
import { predictShadow22Value } from './gbdt-inference.js';
import type { Shadow22GbdtModelArtifact } from './gbdt-inference.js';
import { SHADOW22_GBDT_MODEL } from './gbdt-model.js';
import {
  DEFAULT_FAST_MC_GUARDRAIL_POLICY,
  estimateGuardrailFastMcWin,
  evaluateFastMcGuardrail,
  isActionTacticallyInvariantForFastMc,
} from './guardrail.js';
import type { FastMcGuardrailPolicy, GuardrailBlockReason, GuardrailEvaluation } from './guardrail.js';
import {
  canonicalPublicPoolHash,
  canonicalValueStateHash,
  createPoolStream,
  eligibleBossesForAnte,
  normalizeCanonicalConsumableId,
  samplePackContents,
  sampleShopCardOffers,
  SHADOW22_TARGET_UNLOCK_PROFILE,
} from './pool.js';
import type { PoolStream, SampledShopCardOffer, Shadow22PoolContext, UnlockProfile } from './pool.js';
import { projectPublicDecisionStateFromGameState } from './public-decision-state.js';
import {
  applyCanonicalShopConsumable,
  cloneStateSharingDeck,
  exitShop,
  resolveOpenPackMacroPi0,
} from './transition.js';

export const SHADOW22_DP_POLICY_VERSION = 'shadow-2.2-dp' as const;
/** Must stay strictly equal to `audit/training/shadow22/crn.mjs:CRN_SCOPES.SEARCH_D1`. */
export const SHADOW22_SEARCH_D1_SCOPE = 'shadow22-search-d1-1' as const;
export const SHADOW22_DP_DEFAULT_MARGIN_TAU = 0.04;
export const SHADOW22_DP_DEFAULT_STOCHASTIC_M = 6;
export const SHADOW22_DP_DEFAULT_BUDGET_MS = 90;
export const SHADOW22_DP_DEFAULT_MAX_REROLLS_PER_VISIT = 4;
export const SHADOW22_DP_FLASH_MAX_REROLLS_PER_VISIT = 6;

const STOCHASTIC_TAROTS: ReadonlySet<string> = new Set([
  'c_emperor', 'c_high_priestess', 'c_judgement', 'c_wheel_of_fortune',
]);
const OVERSTOCK_VOUCHERS: ReadonlySet<string> = new Set(['v_overstock_norm', 'v_overstock_plus']);
const GLYPH_VOUCHERS: ReadonlySet<string> = new Set(['v_hieroglyph', 'v_petroglyph']);
/** Vouchers with confirmed negative causal CRN effect in crn-dataset-v2 (`-0.71` to `-7.54 pp`)
 * where observational `voucherPowerNorm` confounding causes M1 to over-buy. */
export const SHADOW22_NEGATIVE_CRN_VOUCHERS: ReadonlySet<string> = new Set([
  'v_planet_merchant',
  'v_tarot_merchant',
  'v_magic_trick',
]);

export type DomainGuardBlockReason =
  | 'standalone_sell_override_disabled'
  | 'v_blank_locked_tier2'
  | 'negative_crn_voucher_override'
  | 'madness_white_stake_unprotected';

const factVal = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);
const known = <T>(value: T): Fact<T> => ({ status: 'known', source: 'manual', value });

export interface ShopVisitHistory {
  /** Number of actions remaining in this shop visit (`swap_joker` costs 2, others cost 1; `hold` exits). */
  readonly remainingShopSteps?: number | undefined;
  /** Previously executed `(cycleStateHash|actionCanonicalKey)` signatures inside this visit (step-count-free). */
  readonly seenStateActionKeys?: ReadonlySet<string> | undefined;
  /** Canonical joker catalogIds sold earlier in this same shop visit (prevents sell/buy-back cycles). */
  readonly soldJokerCatalogIds?: ReadonlySet<string> | undefined;
  /** Canonical joker catalogIds bought earlier in this same shop visit (prevents buy/sell-back cycles). */
  readonly boughtJokerCatalogIds?: ReadonlySet<string> | undefined;
  /** Number of rerolls already performed during this shop visit. */
  readonly rerollsInVisit?: number | undefined;
}

export interface Shadow22DpOptions {
  readonly unlockProfile?: UnlockProfile | undefined;
  readonly marginTau?: number | undefined;
  readonly stochasticSamplesM?: number | undefined;
  readonly budgetMs?: number | undefined;
  readonly fastMcSamples?: number | undefined;
  readonly model?: Shadow22GbdtModelArtifact | undefined;
  readonly guardrailPolicy?: FastMcGuardrailPolicy | undefined;
  readonly pi0Assessment?: SelectiveShopAssessment | undefined;
  readonly visitHistory?: ShopVisitHistory | undefined;
  readonly rejectNegativeBuyWhenFull?: boolean | undefined;
  /** Reject `buy_use_*` / `buy_consumable` when consumable tray is full (BalatroBot `buy.lua` contract; default `true`). */
  readonly rejectConsumableBuyWhenTrayFull?: boolean | undefined;
  /** Allow `shadow-2.2-dp` to override `π₀` with standalone `sell_joker` (default `false`: 0 examples in crn-dataset-v2). */
  readonly allowStandaloneSellOverride?: boolean | undefined;
  /** Authoritative visible Ante / next-blind target (closes `advice.mjs` Hieroglyph Ante skew without touching A0/A2). */
  readonly visibleAnte?: number | undefined;
  readonly visibleNextBlindTarget?: number | undefined;
  /** Authoritative boss override (e.g. `Hieroglyph + The Serpent`). */
  readonly visibleBossId?: string | undefined;
  readonly visibleBossTarget?: number | undefined;
  readonly grosMichelExtinct?: boolean | undefined;
}

export interface Shadow22DpCandidateEval {
  readonly action: CandidateAction;
  readonly canonicalActionKey: string;
  readonly phase: 'SHOP' | 'EXIT';
  readonly isPi0: boolean;
  readonly isStochastic: boolean;
  readonly samplesUsed: number;
  readonly value: number;
  readonly deltaVsPi0: number;
  readonly pi0Score: number;
  readonly legalOk: boolean;
  readonly loopBlocked: boolean;
  readonly loopBlockReason: string | null;
  readonly domainGuardBlocked: boolean;
  readonly domainGuardReason: DomainGuardBlockReason | null;
  readonly guardrail: GuardrailEvaluation | null;
}

export interface Shadow22DpDomainGuardSummary {
  readonly blockedCount: number;
  readonly reasons: Readonly<Record<string, number>>;
  readonly blockedCandidates: readonly {
    readonly actionId: string;
    readonly kind: CandidateAction['kind'];
    readonly value: number;
    readonly deltaVsPi0: number;
    readonly reason: DomainGuardBlockReason;
  }[];
}

export interface Shadow22DpGuardrailSummary {
  readonly baseFastMcWin: number | null;
  readonly candFastMcWin: number | null;
  readonly blockedByGuardrail: boolean;
  readonly blockReason: GuardrailBlockReason | null;
  readonly evaluatedCount: number;
  readonly blockedCandidates: readonly {
    readonly actionId: string;
    readonly kind: CandidateAction['kind'];
    readonly value: number;
    readonly deltaVsPi0: number;
    readonly baseFastMcWin: number | null;
    readonly candFastMcWin: number | null;
    readonly blockReason: GuardrailBlockReason;
  }[];
}

export interface Shadow22DpTiming {
  readonly totalMs: number;
  readonly pi0Ms: number;
  readonly fastMcMs: number;
  readonly d1SearchMs: number;
  readonly modelEvalMs: number;
  readonly leavesEvaluated: number;
  readonly budgetExhausted: boolean;
}

export interface Shadow22DpAssessment {
  readonly policyVersion: typeof SHADOW22_DP_POLICY_VERSION;
  readonly modelVersion: string;
  readonly unlockProfile: UnlockProfile;
  readonly regime: StrategicRegime;
  readonly selectedAction: CandidateAction;
  readonly structuredPlan: StructuredShopPlan;
  readonly shop: ShopRecommendation;
  readonly pi0ActionId: string;
  readonly pi0Value: number;
  readonly chosenValue: number;
  readonly deltaValueOverPi0: number;
  readonly switchedFromPi0: boolean;
  readonly marginTau: number;
  readonly stochasticSamplesM: number;
  readonly visitStateActionKey: string;
  readonly guardrail: Shadow22DpGuardrailSummary;
  readonly domainGuard: Shadow22DpDomainGuardSummary;
  readonly candidates: readonly Shadow22DpCandidateEval[];
  readonly timing: Shadow22DpTiming;
  readonly pi0Assessment: SelectiveShopAssessment;
}

function drawHandCards(cards: readonly Card[], count: number, stream: PoolStream): Card[] {
  const copy = [...cards];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = stream.nextInt(i + 1);
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy.slice(0, Math.max(0, Math.min(count, copy.length)));
}

function sampledOfferToCurrentShopOffer(
  sampled: SampledShopCardOffer,
  offerId: string,
): CurrentShopOffer {
  if (sampled.kind === 'joker') {
    const canon = normalizeCanonicalJokerId(sampled.catalogId);
    const label = ALL_JOKER_FACTS[canon]?.name ?? canon;
    return {
      offerId,
      catalogId: canon,
      label,
      kind: 'joker',
      price: known(sampled.price),
      edition: known(sampled.edition),
      stickers: known([...sampled.stickers]),
    };
  }
  if (sampled.kind === 'playing_card' && sampled.card) {
    return {
      offerId,
      catalogId: 'playing_card',
      label: sampled.catalogId,
      kind: 'unsupported',
      price: known(sampled.price),
      edition: known(sampled.card.edition),
      stickers: known([]),
      card: { ...sampled.card, instanceId: `d1-card-${offerId}`, extraChips: 0 },
    };
  }
  return {
    offerId,
    catalogId: sampled.catalogId,
    label: sampled.catalogId,
    kind: 'unsupported',
    price: known(sampled.price),
    edition: known('base'),
    stickers: known([]),
  };
}

/** Build a strictly ID-free canonical key for an action (so SEARCH_D1 streams and loop keys are
 * 100% invariant under offerId / instanceId / shop-order permutations). */
export function buildCanonicalActionKey(
  state: GameStateV02,
  cand: GeneratedShopCandidate,
): string {
  const a = cand.action;
  if (a.kind === 'hold' || a.kind === 'reroll') return a.kind;
  const shop = factVal(state.observed.shop);
  const jokers = factVal(state.observed.jokers) ?? [];

  if (a.kind === 'sell_joker') {
    const j = jokers.find(x => x.instanceId === a.sellInstanceId);
    const cat = normalizeCanonicalJokerId(cand.soldJokerCatalogId ?? j?.catalogId ?? 'unknown');
    const ed = j ? (factVal(j.edition) ?? 'base') : 'base';
    return `sell_joker:${cat}:${ed}`;
  }
  if (a.kind === 'swap_joker') {
    const sold = jokers.find(x => x.instanceId === a.sellInstanceId);
    const soldCat = normalizeCanonicalJokerId(cand.soldJokerCatalogId ?? sold?.catalogId ?? 'unknown');
    const soldEd = sold ? (factVal(sold.edition) ?? 'base') : 'base';
    const boughtCat = normalizeCanonicalJokerId(cand.boughtJokerCatalogId ?? a.metadata.catalogId ?? 'unknown');
    const boughtEd = cand.boughtJokerEdition ?? 'base';
    return `swap_joker:${soldCat}:${soldEd}->${boughtCat}:${boughtEd}:$${a.price}`;
  }
  if (a.kind === 'buy_joker') {
    const boughtCat = normalizeCanonicalJokerId(cand.boughtJokerCatalogId ?? a.metadata.catalogId ?? 'unknown');
    const boughtEd = cand.boughtJokerEdition ?? 'base';
    return `buy_joker:${boughtCat}:${boughtEd}:$${a.price}`;
  }
  if (a.kind === 'buy_voucher') {
    const v = shop?.voucherOffers?.find(x => x.offerId === a.offerId);
    return `buy_voucher:${v?.catalogId ?? a.metadata.catalogId ?? 'unknown'}:$${a.price}`;
  }
  if (a.kind === 'open_pack') {
    const p = shop?.packOffers?.find(x => x.offerId === a.offerId);
    return `open_pack:${p?.catalogId ?? a.metadata.catalogId ?? 'unknown'}:$${a.price}`;
  }
  if (a.kind === 'buy_playing_card') {
    const o = shop?.cardOffers?.find(x => x.offerId === a.offerId);
    const c = o?.card;
    const sig = c ? `${c.rank}${c.suit}:${c.enhancement}:${c.edition}:${c.seal}` : (a.metadata.catalogId ?? 'card');
    return `buy_playing_card:${sig}:$${a.price}`;
  }
  const cat = normalizeCanonicalConsumableId(a.metadata.catalogId ?? '');
  return `${a.kind}:${cat}:$${a.price}`;
}

function isGlyphVoucherCandidate(state: GameStateV02, cand: GeneratedShopCandidate): boolean {
  if (cand.action.kind !== 'buy_voucher') return false;
  const shop = factVal(state.observed.shop);
  const vo = shop?.voucherOffers?.find(v => v.offerId === cand.action.offerId);
  const vid = vo?.catalogId ?? cand.action.metadata.catalogId ?? '';
  return GLYPH_VOUCHERS.has(vid);
}

function isStochasticCandidate(state: GameStateV02, cand: GeneratedShopCandidate, visibleAnte?: number): boolean {
  const kind = cand.action.kind;
  if (kind === 'reroll' || kind === 'open_pack') return true;
  if (kind === 'buy_use_tarot') {
    const canon = normalizeCanonicalConsumableId(cand.action.metadata.catalogId ?? '');
    return STOCHASTIC_TAROTS.has(canon);
  }
  if (kind === 'buy_voucher') {
    const shop = factVal(state.observed.shop);
    const vo = shop?.voucherOffers?.find(v => v.offerId === cand.action.offerId);
    const vid = vo?.catalogId ?? cand.action.metadata.catalogId ?? '';
    if (OVERSTOCK_VOUCHERS.has(vid)) return true;
    if (GLYPH_VOUCHERS.has(vid)) {
      const curAnte = visibleAnte ?? factVal(state.observed.nextBlind)?.ante ?? 1;
      const curBoss = factVal(state.observed.visibleBoss)?.bossId;
      const bossId = curBoss?.status === 'known' ? curBoss.value : 'none';
      if (curAnte > 1 && bossId !== 'none') {
        const legal = eligibleBossesForAnte(curAnte - 1, []);
        return !legal.some(b => b.id === bossId);
      }
    }
  }
  return false;
}

function evaluateDomainOverrideGuard(
  state: GameStateV02,
  cand: GeneratedShopCandidate,
  opts: {
    readonly isPi0: boolean;
    readonly unlockProfile: UnlockProfile;
    readonly allowStandaloneSellOverride: boolean;
  },
): DomainGuardBlockReason | null {
  if (opts.isPi0) return null;
  const a = cand.action;
  if (a.kind === 'sell_joker' && !opts.allowStandaloneSellOverride) {
    // Etapa 2.2e Stencil exception: selling a non-Stencil joker directly increases Stencil's XMult
    // (still subject to margin τ and Fast-MC guardrail; never allowed to sell Stencil itself).
    const owned = factVal(state.observed.jokers) ?? [];
    const hasStencil = owned.some(j => normalizeCanonicalJokerId(j.catalogId) === 'stencil');
    if (hasStencil) {
      const soldJ = owned.find(j => j.instanceId === a.sellInstanceId);
      const soldCat = normalizeCanonicalJokerId(cand.soldJokerCatalogId ?? soldJ?.catalogId ?? '');
      if (soldCat && soldCat !== 'stencil') {
        return null;
      }
    }
    return 'standalone_sell_override_disabled';
  }
  if (a.kind === 'buy_voucher') {
    const shop = factVal(state.observed.shop);
    const vo = shop?.voucherOffers?.find(v => v.offerId === a.offerId);
    const vid = vo?.catalogId ?? a.metadata.catalogId ?? '';
    if (vid === 'v_blank' && opts.unlockProfile === 'initially_unlocked') {
      return 'v_blank_locked_tier2';
    }
    if (SHADOW22_NEGATIVE_CRN_VOUCHERS.has(vid)) {
      return 'negative_crn_voucher_override';
    }
  }
  if (a.kind === 'buy_joker' || a.kind === 'swap_joker') {
    const boughtCat = normalizeCanonicalJokerId(cand.boughtJokerCatalogId ?? a.metadata.catalogId ?? '');
    if (boughtCat === 'madness') {
      const stakeId = String(factVal(state.observed.stakeId) ?? 'white').toLowerCase();
      if (stakeId === 'white') {
        const owned = factVal(state.observed.jokers) ?? [];
        const remaining = a.kind === 'swap_joker'
          ? owned.filter(j => j.instanceId !== a.sellInstanceId)
          : owned;
        const hasVulnerable = remaining.some(j => !(factVal(j.stickers) ?? []).includes('eternal'));
        if (hasVulnerable) {
          return 'madness_white_stake_unprotected';
        }
      }
    }
  }
  return null;
}

function applyDeterministicShopTransition(
  state: GameStateV02,
  cand: GeneratedShopCandidate,
  poolCtx: Shadow22PoolContext,
  fallbackStream: PoolStream,
  visibleAnte?: number,
): { readonly ok: boolean; readonly postState: GameStateV02 | null; readonly phase: 'SHOP' | 'EXIT' } {
  const a = cand.action;
  if (a.kind === 'hold') {
    const exited = exitShop(state, { applyPreBlindOrder: true, skipSchemaValidation: true });
    return exited.ok && exited.state
      ? { ok: true, postState: exited.state, phase: 'EXIT' }
      : { ok: false, postState: null, phase: 'EXIT' };
  }

  // `candidate-generator.ts` (L2 + 2B.1) ALREADY H2-verified and built `cand.projectedState` for
  // `swap_joker`, `buy_joker`, `sell_joker`, `buy_playing_card`, and non-glyph `buy_voucher`.
  if (a.kind === 'swap_joker' || a.kind === 'buy_joker' || a.kind === 'sell_joker' || a.kind === 'buy_playing_card') {
    const proj = cand.projectedState;
    if (a.offerId && proj.observed.shop.status === 'known' && proj.observed.shop.value.cardOffers.some(o => o.offerId === a.offerId)) {
      const cleaned: GameStateV02 = {
        ...proj,
        observed: {
          ...proj.observed,
          shop: known({
            ...proj.observed.shop.value,
            cardOffers: proj.observed.shop.value.cardOffers.filter(o => o.offerId !== a.offerId),
          }),
        },
      };
      return { ok: true, postState: cleaned, phase: 'SHOP' };
    }
    return { ok: true, postState: proj, phase: 'SHOP' };
  }

  if (a.kind === 'buy_voucher' && a.offerId) {
    const shop = factVal(state.observed.shop);
    const vo = shop?.voucherOffers?.find(v => v.offerId === a.offerId);
    const vid = vo?.catalogId ?? a.metadata.catalogId ?? '';
    if (GLYPH_VOUCHERS.has(vid)) {
      const post = applyGlyphVoucherState(state, a.offerId, vid, null, visibleAnte);
      return post ? { ok: true, postState: post, phase: 'SHOP' } : { ok: false, postState: null, phase: 'SHOP' };
    }
    const proj = cand.projectedState;
    let out: GameStateV02 = proj;
    if (proj.observed.shop.status === 'known' && proj.observed.shop.value.voucherOffers?.some(v => v.offerId === a.offerId)) {
      out = {
        ...out,
        observed: {
          ...out.observed,
          shop: known({
            ...proj.observed.shop.value,
            voucherOffers: proj.observed.shop.value.voucherOffers.filter(v => v.offerId !== a.offerId),
          }),
        },
      };
    }
    if (out.anteVoucher && out.anteVoucher.catalogId === vid) {
      out = { ...out };
      delete out.anteVoucher;
    }
    return { ok: true, postState: out, phase: 'SHOP' };
  }

  if ((a.kind === 'buy_use_planet' || a.kind === 'buy_use_tarot') && a.offerId) {
    const next = cloneStateSharingDeck(state);
    const shop = factVal(next.observed.shop);
    const offer = shop?.cardOffers.find(o => o.offerId === a.offerId);
    if (!offer || !shop) return { ok: false, postState: null, phase: 'SHOP' };
    const price = factVal(offer.price) ?? a.price;
    const money = factVal(next.observed.money) ?? 0;
    if (money - price < -creditLimit(next)) return { ok: false, postState: null, phase: 'SHOP' };
    next.observed.money = known(money - price);
    shop.cardOffers = shop.cardOffers.filter(o => o.offerId !== a.offerId);
    const canon = normalizeCanonicalConsumableId(offer.catalogId);
    const kind = CONSUMABLE_KINDS[canon] ?? (a.kind === 'buy_use_planet' ? 'planet' : 'tarot');
    const consObj: Consumable = {
      instanceId: `buy-use-${a.offerId}`,
      catalogId: canon,
      kind,
      edition: 'base',
      sellValue: Math.max(1, Math.floor(price / 2)),
      ...(kind === 'planet' && PLANET_HANDS[canon] ? { handId: PLANET_HANDS[canon] } : {}),
    };
    applyCanonicalShopConsumable(next, {
      consumable: consObj,
      stream: fallbackStream,
      poolContext: poolCtx,
    });
    next.revision += 1;
    return { ok: true, postState: next, phase: 'SHOP' };
  }

  if (a.kind === 'buy_consumable' && a.offerId) {
    const proj = cand.projectedState;
    if (proj.observed.shop.status === 'known' && proj.observed.shop.value.cardOffers.some(o => o.offerId === a.offerId)) {
      return {
        ok: true,
        postState: {
          ...proj,
          observed: {
            ...proj.observed,
            shop: known({
              ...proj.observed.shop.value,
              cardOffers: proj.observed.shop.value.cardOffers.filter(o => o.offerId !== a.offerId),
            }),
          },
        },
        phase: 'SHOP',
      };
    }
    return { ok: true, postState: proj, phase: 'SHOP' };
  }

  return { ok: true, postState: cand.projectedState, phase: 'SHOP' };
}

function applyGlyphVoucherState(
  state: GameStateV02,
  offerId: string,
  voucherId: string,
  rerolledBossId: string | null,
  visibleAnte?: number,
): GameStateV02 | null {
  const next = cloneStateSharingDeck(state);
  const shop = factVal(next.observed.shop);
  const vo = shop?.voucherOffers?.find(v => v.offerId === offerId);
  if (!vo || !shop) return null;
  const price = factVal(vo.price) ?? 10;
  const money = factVal(next.observed.money) ?? 0;
  if (money - price < -creditLimit(next)) return null;
  const oos = factVal(next.observed.outOfScope);
  if (oos && !oos.vouchers.includes(voucherId)) oos.vouchers.push(voucherId);
  next.observed.money = known(money - price);
  shop.voucherOffers = (shop.voucherOffers ?? []).filter(v => v.offerId !== offerId);
  if (next.anteVoucher?.catalogId === voucherId) delete next.anteVoucher;

  // Apply -1 Hand (Hieroglyph) or -1 Discard (Petroglyph)
  if (voucherId === 'v_hieroglyph') {
    const h = factVal(next.observed.resources.handsPerRound) ?? 4;
    next.observed.resources.handsPerRound = known(Math.max(1, h - 1));
  } else if (voucherId === 'v_petroglyph') {
    const d = factVal(next.observed.resources.discardsPerRound) ?? 3;
    next.observed.resources.discardsPerRound = known(Math.max(0, d - 1));
  }

  // Decrement Ante by 1 and update blind target & boss if rerolled
  const nb = factVal(next.observed.nextBlind);
  const vb = factVal(next.observed.visibleBoss);
  const deckId = factVal(next.observed.deckId) ?? 'blue';
  const stakeId = factVal(next.observed.stakeId) ?? 'white';
  if (nb) {
    const newAnte = Math.max(1, (visibleAnte ?? nb.ante) - 1);
    const bossId = rerolledBossId ?? (vb?.bossId.status === 'known' ? vb.bossId.value : 'none');
    const nbReq = blindRequirement(newAnte, nb.kind, nb.kind === 'boss' ? bossId : 'none', deckId, stakeId);
    const vbReq = blindRequirement(newAnte, 'boss', bossId, deckId, stakeId);
    next.observed.nextBlind = known({
      ante: newAnte,
      kind: nb.kind,
      bossId: known(nb.kind === 'boss' ? bossId : 'none'),
      target: nbReq.ok ? known(nbReq.target) : nb.target,
      reward: nbReq.ok ? known(nbReq.reward) : nb.reward,
    });
    if (vb) {
      next.observed.visibleBoss = known({
        ante: newAnte,
        kind: 'boss',
        bossId: known(bossId),
        target: vbReq.ok ? known(vbReq.target) : vb.target,
        reward: vbReq.ok ? known(vbReq.reward) : vb.reward,
      });
    }
  }
  next.revision += 1;
  return next;
}

function sampleOneStochasticPostState(
  state: GameStateV02,
  cand: GeneratedShopCandidate,
  poolCtx: Shadow22PoolContext,
  stream: PoolStream,
  sampleIdx: number,
  visibleAnte?: number,
): GameStateV02 | null {
  const a = cand.action;

  if (a.kind === 'reroll') {
    const next = cloneStateSharingDeck(state);
    const cost = observedRerollQuote(next) ?? a.price;
    const money = factVal(next.observed.money) ?? 0;
    if (money - cost < -creditLimit(next)) return null;
    next.observed.money = known(money - cost);
    next.observed.jokerContext = known(rerollContextAfterObservation(next));
    generationEvent({ state: next, stage: 'reroll', cards: [], trace: [], use: () => {} });
    const vouchers = factVal(next.observed.outOfScope)?.vouchers ?? [];
    const slotCount = voucherShopSlots(vouchers);
    const sampled = sampleShopCardOffers(
      next,
      { ...poolCtx, couponActive: false },
      { count: slotCount, excludeVisibleOffers: true, stream },
    );
    const shop = factVal(next.observed.shop);
    if (shop) {
      shop.cardOffers = sampled.map((o, idx) => sampledOfferToCurrentShopOffer(o, `d1-reroll-${sampleIdx}-${idx}`));
    }
    next.revision += 1;
    return next;
  }

  if (a.kind === 'open_pack' && a.offerId) {
    const shop = factVal(state.observed.shop);
    const po = shop?.packOffers?.find(p => p.offerId === a.offerId);
    if (!po) return null;
    const def = BOOSTER_CATALOG.find(b => b.id === po.catalogId);
    if (!def) return null;
    const entries = samplePackContents(state, po.catalogId, poolCtx, { stream });
    let handCards: Card[] | undefined;
    if (def.family === 'arcana' || def.family === 'spectral') {
      const deckCards = state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value
        ? state.observed.deck.value.cards
        : [];
      const handSize = factVal(state.observed.resources.handSize) ?? 8;
      handCards = drawHandCards(deckCards, handSize, stream);
    }
    const res = resolveOpenPackMacroPi0(state, {
      offerId: a.offerId,
      choose: def.choose,
      entries,
      handCards,
      stream,
      unlockProfile: poolCtx.unlockProfile,
      grosMichelExtinct: poolCtx.grosMichelExtinct,
      skipSchemaValidation: true,
    });
    return res.ok ? res.state : null;
  }

  if (a.kind === 'buy_voucher' && a.offerId) {
    const shop = factVal(state.observed.shop);
    const vo = shop?.voucherOffers?.find(v => v.offerId === a.offerId);
    const vid = vo?.catalogId ?? a.metadata.catalogId ?? '';
    if (OVERSTOCK_VOUCHERS.has(vid)) {
      const next = cloneStateSharingDeck(cand.projectedState);
      const nextShop = factVal(next.observed.shop);
      if (nextShop?.voucherOffers) {
        nextShop.voucherOffers = nextShop.voucherOffers.filter(v => v.offerId !== a.offerId);
      }
      if (next.anteVoucher?.catalogId === vid) delete next.anteVoucher;
      const extra = sampleShopCardOffers(next, poolCtx, { count: 1, excludeVisibleOffers: true, stream });
      if (extra[0] && nextShop) {
        nextShop.cardOffers.push(sampledOfferToCurrentShopOffer(extra[0], `d1-overstock-${sampleIdx}`));
      }
      return next;
    }
    if (GLYPH_VOUCHERS.has(vid)) {
      const curAnte = visibleAnte ?? factVal(state.observed.nextBlind)?.ante ?? 1;
      const legal = eligibleBossesForAnte(Math.max(1, curAnte - 1), []);
      const newBoss = legal.length ? stream.pickUniform(legal).id : 'the_house';
      return applyGlyphVoucherState(state, a.offerId, vid, newBoss, visibleAnte);
    }
  }

  if (a.kind === 'buy_use_tarot' && a.offerId) {
    const det = applyDeterministicShopTransition(state, cand, poolCtx, stream, visibleAnte);
    return det.ok ? det.postState : null;
  }

  return null;
}

function buildShadow22ShopRecommendation(
  action: CandidateAction,
  deltaPp: number,
  chosenProbPct: number,
  switchedFromPi0: boolean,
  pi0Shop: ShopRecommendation,
): ShopRecommendation {
  if (!switchedFromPi0) return pi0Shop;
  const tag = `Shadow 2.2 DP (d=1, +${deltaPp.toFixed(1)} pp vs π₀, P(victoria)≈${chosenProbPct.toFixed(1)} %): `;
  if (action.kind === 'hold') {
    return { kind: 'hold', reason: `${tag}conviene salir de tienda y conservar $${action.moneyAfter ?? 0}.` };
  }
  if (action.kind === 'reroll') {
    return { kind: 'reroll', reason: `${tag}renovar tienda mejora el valor esperado multi-Ante. Quedan $${action.moneyAfter ?? 0}.` };
  }
  if (action.kind === 'open_pack' && action.offerId) {
    return {
      kind: 'pack',
      offerId: action.offerId,
      ...(action.metadata.isFree ? { free: true, basis: 'free' as const } : { basis: 'pool_ev' as const }),
      reason: `${tag}${action.steps.join(' → ')}.`,
    };
  }
  if ((action.kind === 'buy_joker' || action.kind === 'buy_voucher' || action.kind === 'buy_playing_card') && action.offerId) {
    const offerKind = action.kind === 'buy_joker' ? 'joker' : action.kind === 'buy_voucher' ? 'voucher' : 'playing_card';
    return {
      kind: 'buy',
      offerKind,
      offerId: action.offerId,
      moneyAfter: action.moneyAfter ?? 0,
      reason: `${tag}${action.steps.join(' → ')}.`,
    };
  }
  if ((action.kind === 'buy_use_planet' || action.kind === 'buy_use_tarot' || action.kind === 'buy_consumable') && action.offerId) {
    return {
      kind: 'plan',
      title: action.steps.join(' → '),
      moneyAfter: action.moneyAfter,
      partial: false,
      reason: `${tag}${action.steps.join(' → ')}.`,
      visiblePurchase: { offerId: action.offerId, kind: 'consumable' },
    };
  }
  return {
    kind: 'plan',
    title: action.steps.join(' → '),
    moneyAfter: action.moneyAfter,
    partial: false,
    reason: `${tag}${action.steps.join(' → ')}.`,
  };
}

/** Run Shadow 2.2 DP (`d = 1`) shop decision engine over H1 public states + `M1` + `Fast-MC` guardrail.
 * Pure, strictly H1, browser & Node ready, leaving frozen `A0`/`A2` completely untouched. */
export function assessShopShadow22Dp(
  state: GameStateV02,
  options: Shadow22DpOptions = {},
): Shadow22DpAssessment {
  const startedAll = performance.now();
  const unlockProfile: UnlockProfile = options.unlockProfile ?? SHADOW22_TARGET_UNLOCK_PROFILE;
  const marginTau = options.marginTau ?? SHADOW22_DP_DEFAULT_MARGIN_TAU;
  const stochasticSamplesM = Math.max(1, Math.trunc(options.stochasticSamplesM ?? SHADOW22_DP_DEFAULT_STOCHASTIC_M));
  const budgetMs = options.budgetMs ?? SHADOW22_DP_DEFAULT_BUDGET_MS;
  const fastMcSamples = options.fastMcSamples ?? FAST_BLIND_MC_DEFAULT_SAMPLES;
  const model = options.model ?? SHADOW22_GBDT_MODEL;
  const guardrailPolicy = options.guardrailPolicy ?? DEFAULT_FAST_MC_GUARDRAIL_POLICY;
  const visit = options.visitHistory ?? {};
  const remainingShopSteps = visit.remainingShopSteps ?? 10;
  const rejectNegativeBuyWhenFull = options.rejectNegativeBuyWhenFull ?? true;
  const rejectConsumableBuyWhenTrayFull = options.rejectConsumableBuyWhenTrayFull ?? true;
  const allowStandaloneSellOverride = options.allowStandaloneSellOverride ?? false;

  // 1. Obtain frozen π₀ (`A2`) assessment & legal shop candidates
  const pi0Started = performance.now();
  const pi0Assessment = options.pi0Assessment ?? assessShopWithSelectiveSim(state, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    selectiveSim: {
      engine: 'fast-mc',
      samples: FAST_MC_SELECTIVE_SAMPLES,
      maxCandidates: FAST_MC_SELECTIVE_MAX_CANDIDATES,
      uncertaintyThreshold: 0,
      budgetMs: FAST_MC_SELECTIVE_BUDGET_MS,
      strictObservedCounters: true,
    },
  });
  const pi0Ms = Number((performance.now() - pi0Started).toFixed(3));

  const searchStarted = performance.now();
  // Measure d=1 search budget from the start of d=1 (not including upstream π₀ selective-sim time)
  // so thermal/2-port load spikes in π₀ never truncate stochastic d=1 rollouts down to m=1.
  const searchDeadlineMs = searchStarted + budgetMs;

  const poolCtx: Shadow22PoolContext = {
    unlockProfile,
    grosMichelExtinct: Boolean(options.grosMichelExtinct),
  };
  const poolHash = canonicalPublicPoolHash(state, poolCtx);
  // Step-count-free canonical state hash for multi-step visit cycle detection (`remainingShopSteps` intentionally omitted!)
  const cycleStateHash = canonicalValueStateHash(state, poolCtx);
  const ownedJokers = factVal(state.observed.jokers) ?? [];
  const jctxRoot = factVal(state.observed.jokerContext);
  const consTrayItems = factVal(jctxRoot?.consumables) ?? [];
  const consTraySlots = factVal(jctxRoot?.consumableSlots) ?? 2;
  const consumableTrayFull = consTrayItems.filter(c => c.edition !== 'negative').length >= consTraySlots;
  const hasFlashCard = ownedJokers.some(j => normalizeCanonicalJokerId(j.catalogId) === 'flash');
  const maxRerolls = hasFlashCard ? SHADOW22_DP_FLASH_MAX_REROLLS_PER_VISIT : SHADOW22_DP_DEFAULT_MAX_REROLLS_PER_VISIT;
  const rerollsInVisit = visit.rerollsInVisit ?? 0;

  const ante = options.visibleAnte ?? factVal(state.observed.nextBlind)?.ante ?? 1;

  // Assign strictly ID-free, shop-order-invariant canonical keys (sorting identical offers deterministically)
  const withBaseKey = pi0Assessment.ranked.map(entry => ({
    entry,
    baseKey: buildCanonicalActionKey(state, entry.candidate),
  }));
  const canonicalKeyCounts = new Map<string, number>();
  const prepared = withBaseKey
    .sort((a, b) => a.baseKey.localeCompare(b.baseKey) || (b.entry.score - a.entry.score))
    .map(({ entry, baseKey }) => {
      const dupIdx = canonicalKeyCounts.get(baseKey) ?? 0;
      canonicalKeyCounts.set(baseKey, dupIdx + 1);
      const canonicalActionKey = dupIdx === 0 ? baseKey : `${baseKey}#${dupIdx}`;
      return { entry, canonicalActionKey };
    });

  // Canonicalize exact π₀ score ties (preferring `hold` when tied, matching utility-policy.ts,
  // and breaking remaining exact ties by ID-free `canonicalActionKey` for 100% H1 invariance).
  const topPi0Score = pi0Assessment.ranked[0]?.score ?? -Infinity;
  const tiedTopPi0 = prepared
    .filter(p => Math.abs(p.entry.score - topPi0Score) <= 1e-9)
    .sort((a, b) => {
      const aHold = a.entry.candidate.action.kind === 'hold' ? 0 : 1;
      const bHold = b.entry.candidate.action.kind === 'hold' ? 0 : 1;
      if (aHold !== bHold) return aHold - bHold;
      return a.canonicalActionKey.localeCompare(b.canonicalActionKey);
    });
  const pi0ActionId = tiedTopPi0[0]?.entry.candidate.action.actionId ?? pi0Assessment.selectedAction.actionId;

  // Order evaluation: π₀ and hold FIRST, then deterministic actions, then stochastic actions
  const evalOrder = [...prepared].sort((a, b) => {
    const aPrio = a.entry.candidate.action.actionId === pi0ActionId ? 0
      : a.entry.candidate.action.kind === 'hold' ? 1
      : isStochasticCandidate(state, a.entry.candidate, options.visibleAnte) ? 3 : 2;
    const bPrio = b.entry.candidate.action.actionId === pi0ActionId ? 0
      : b.entry.candidate.action.kind === 'hold' ? 1
      : isStochasticCandidate(state, b.entry.candidate, options.visibleAnte) ? 3 : 2;
    return (aPrio - bPrio) || (b.entry.score - a.entry.score);
  });

  let modelEvalMsAcc = 0;
  let leavesEvaluated = 0;
  let budgetExhausted = false;
  const sampledStatesByActionId = new Map<string, GameStateV02[]>();
  const postStateByActionId = new Map<string, GameStateV02>();

  const evalLeafValue = (
    postState: GameStateV02,
    phase: 'SHOP' | 'EXIT',
    nextRemSteps: number,
    preservePostBlindFacts = false,
  ): number => {
    const t0 = performance.now();
    const pub = projectPublicDecisionStateFromGameState(postState, {
      phase,
      remainingShopSteps: phase === 'EXIT' ? 0 : nextRemSteps,
      ...(!preservePostBlindFacts && options.visibleAnte !== undefined ? { visibleAnte: options.visibleAnte } : {}),
      ...(!preservePostBlindFacts && options.visibleNextBlindTarget !== undefined ? { visibleNextBlindTarget: options.visibleNextBlindTarget } : {}),
      ...(!preservePostBlindFacts && options.visibleBossId !== undefined ? { visibleBossId: options.visibleBossId } : {}),
      ...(!preservePostBlindFacts && options.visibleBossTarget !== undefined ? { visibleBossTarget: options.visibleBossTarget } : {}),
      grosMichelExtinct: options.grosMichelExtinct,
    });
    const pred = predictShadow22Value(pub, model);
    modelEvalMsAcc += performance.now() - t0;
    leavesEvaluated++;
    return pred.winProb;
  };

  const rawEvals: {
    entry: SelectiveShopAssessment['ranked'][number];
    canonicalActionKey: string;
    phase: 'SHOP' | 'EXIT';
    isPi0: boolean;
    isStochastic: boolean;
    isGlyphVoucher: boolean;
    samplesUsed: number;
    value: number;
    legalOk: boolean;
    loopBlocked: boolean;
    loopBlockReason: string | null;
    domainGuardBlocked: boolean;
    domainGuardReason: DomainGuardBlockReason | null;
  }[] = [];

  for (const { entry, canonicalActionKey } of evalOrder) {
    const cand = entry.candidate;
    const a = cand.action;
    const isPi0 = a.actionId === pi0ActionId;

    // Step-budget, legality & anti-loop coherence checks
    let legalOk = true;
    let loopBlocked = false;
    let loopBlockReason: string | null = null;

    if (a.kind !== 'hold') {
      if (remainingShopSteps <= 0) {
        loopBlocked = true;
        loopBlockReason = 'step_budget_exhausted';
      } else if (a.kind === 'swap_joker' && remainingShopSteps < 2) {
        legalOk = false;
        loopBlocked = true;
        loopBlockReason = 'swap_insufficient_step_budget';
      }
    }

    if (legalOk && rejectConsumableBuyWhenTrayFull && consumableTrayFull
      && (a.kind === 'buy_use_planet' || a.kind === 'buy_use_tarot' || a.kind === 'buy_consumable')) {
      legalOk = false;
    }

    // Fast O(1) Negative-at-full-slots guard matching BalatroBot buy.lua:134 (both buy_joker & swap_joker)
    if (legalOk && rejectNegativeBuyWhenFull && a.offerId && (a.kind === 'swap_joker' || a.kind === 'buy_joker')) {
      const shop = factVal(state.observed.shop);
      const buyOffer = shop?.cardOffers.find(o => o.offerId === a.offerId);
      const buyEd = buyOffer ? (factVal(buyOffer.edition) ?? 'base') : 'base';
      const slotsNow = factVal(state.observed.resources.jokerSlots) ?? 5;
      if (a.kind === 'buy_joker') {
        if (buyEd === 'negative' && ownedJokers.length >= slotsNow) legalOk = false;
      } else if (a.sellInstanceId) {
        const soldJ = ownedJokers.find(j => j.instanceId === a.sellInstanceId);
        const soldEd = soldJ ? (factVal(soldJ.edition) ?? 'base') : 'base';
        const slotsAfterSell = slotsNow - (soldEd === 'negative' ? 1 : 0);
        if (buyEd === 'negative' && (ownedJokers.length - 1) >= slotsAfterSell) legalOk = false;
      }
    }

    // Anti-cycle check: never re-buy a joker sold earlier in this visit, never sell/swap-out a joker
    // bought earlier in this visit, never exceed visit reroll cap, and never repeat an identical
    // step-count-free `(cycleStateHash|actionKey)` pair.
    if (legalOk && !loopBlocked && a.kind !== 'hold') {
      const stateActionKey = `${cycleStateHash}|${canonicalActionKey}`;
      if (visit.seenStateActionKeys?.has(stateActionKey)) {
        loopBlocked = true;
        loopBlockReason = 'repeat_state_action_loop';
      } else if (a.kind === 'reroll' && rerollsInVisit >= maxRerolls) {
        loopBlocked = true;
        loopBlockReason = 'visit_reroll_cap_reached';
      } else if ((a.kind === 'buy_joker' || a.kind === 'swap_joker') && visit.soldJokerCatalogIds?.size) {
        const boughtCat = normalizeCanonicalJokerId(cand.boughtJokerCatalogId ?? a.metadata.catalogId ?? '');
        if (boughtCat && visit.soldJokerCatalogIds.has(boughtCat)) {
          loopBlocked = true;
          loopBlockReason = 'rebuy_sold_joker_cycle';
        }
      }
      if (!loopBlocked && (a.kind === 'sell_joker' || a.kind === 'swap_joker') && visit.boughtJokerCatalogIds?.size) {
        const soldJ = ownedJokers.find(j => j.instanceId === a.sellInstanceId);
        const soldCat = normalizeCanonicalJokerId(cand.soldJokerCatalogId ?? soldJ?.catalogId ?? '');
        if (soldCat && visit.boughtJokerCatalogIds.has(soldCat)) {
          loopBlocked = true;
          loopBlockReason = 'sell_bought_joker_cycle';
        }
      }
    }

    const isGlyphVoucher = isGlyphVoucherCandidate(state, cand);
    const domainGuardReason = evaluateDomainOverrideGuard(state, cand, {
      isPi0,
      unlockProfile,
      allowStandaloneSellOverride,
    });
    const domainGuardBlocked = domainGuardReason !== null;

    if (!legalOk) {
      rawEvals.push({
        entry,
        canonicalActionKey,
        phase: a.kind === 'hold' ? 'EXIT' : 'SHOP',
        isPi0,
        isStochastic: false,
        isGlyphVoucher,
        samplesUsed: 0,
        value: -1,
        legalOk: false,
        loopBlocked,
        loopBlockReason,
        domainGuardBlocked,
        domainGuardReason,
      });
      continue;
    }

    const stepCost = a.kind === 'swap_joker' ? 2 : 1;
    const nextRem = a.kind === 'hold' ? 0 : Math.max(0, remainingShopSteps - stepCost);
    const stochastic = isStochasticCandidate(state, cand, options.visibleAnte);

    if (!stochastic) {
      const detStream = createPoolStream(SHADOW22_SEARCH_D1_SCOPE, poolHash, canonicalActionKey, 0);
      const trans = applyDeterministicShopTransition(state, cand, poolCtx, detStream, options.visibleAnte);
      if (!trans.ok || !trans.postState) {
        rawEvals.push({
          entry,
          canonicalActionKey,
          phase: trans.phase,
          isPi0,
          isStochastic: false,
          isGlyphVoucher,
          samplesUsed: 0,
          value: -1,
          legalOk: false,
          loopBlocked,
          loopBlockReason,
          domainGuardBlocked,
          domainGuardReason,
        });
        continue;
      }
      postStateByActionId.set(a.actionId, trans.postState);
      const val = evalLeafValue(trans.postState, trans.phase, nextRem, isGlyphVoucher);
      rawEvals.push({
        entry,
        canonicalActionKey,
        phase: trans.phase,
        isPi0,
        isStochastic: false,
        isGlyphVoucher,
        samplesUsed: 1,
        value: val,
        legalOk: true,
        loopBlocked,
        loopBlockReason,
        domainGuardBlocked,
        domainGuardReason,
      });
    } else {
      // Stochastic d=1 rollout under strictly isolated `SHADOW22_SEARCH_D1_SCOPE`
      let sumVal = 0;
      let used = 0;
      const samplesList: GameStateV02[] = [];
      for (let m = 0; m < stochasticSamplesM; m++) {
        if (m > 0 && performance.now() >= searchDeadlineMs) {
          budgetExhausted = true;
          break;
        }
        const stream = createPoolStream(SHADOW22_SEARCH_D1_SCOPE, poolHash, canonicalActionKey, m);
        const post = sampleOneStochasticPostState(state, cand, poolCtx, stream, m, options.visibleAnte);
        if (!post) continue;
        samplesList.push(post);
        sumVal += evalLeafValue(post, 'SHOP', nextRem, isGlyphVoucher);
        used++;
      }
      if (used === 0) {
        rawEvals.push({
          entry,
          canonicalActionKey,
          phase: 'SHOP',
          isPi0,
          isStochastic: true,
          isGlyphVoucher,
          samplesUsed: 0,
          value: -1,
          legalOk: false,
          loopBlocked,
          loopBlockReason,
          domainGuardBlocked,
          domainGuardReason,
        });
        continue;
      }
      sampledStatesByActionId.set(a.actionId, samplesList);
      rawEvals.push({
        entry,
        canonicalActionKey,
        phase: 'SHOP',
        isPi0,
        isStochastic: true,
        isGlyphVoucher,
        samplesUsed: used,
        value: sumVal / used,
        legalOk: true,
        loopBlocked,
        loopBlockReason,
        domainGuardBlocked,
        domainGuardReason,
      });
    }
  }

  const d1SearchMs = Number((performance.now() - searchStarted).toFixed(3));

  // Locate legal π₀ anchor (if π₀ was loop-blocked or illegal, fall back to hold)
  const pi0Eval = rawEvals.find(e => e.isPi0 && e.legalOk && !e.loopBlocked)
    ?? rawEvals.find(e => e.entry.candidate.action.kind === 'hold' && e.legalOk)
    ?? rawEvals.find(e => e.legalOk)
    ?? rawEvals[0]!;
  const pi0Value = pi0Eval.value;

  // Sort eligible candidates strictly by d=1 value descending (deterministic ID-free tiebreak)
  const rankedEvals = [...rawEvals].sort((a, b) => {
    const aElig = a.legalOk && !a.loopBlocked ? 1 : 0;
    const bElig = b.legalOk && !b.loopBlocked ? 1 : 0;
    if (aElig !== bElig) return bElig - aElig;
    if (Math.abs(b.value - a.value) > 1e-12) return b.value - a.value;
    if (a.isPi0 !== b.isPi0) return a.isPi0 ? -1 : 1;
    if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score;
    return a.canonicalActionKey.localeCompare(b.canonicalActionKey);
  });

  // 2. Lazy tactical Fast-MC guardrail evaluation ONLY for overrides clearing `V(a) - V(π₀) >= marginTau`
  let fastMcMsAcc = 0;
  let baseFastMcWin: number | null = pi0Assessment.selectiveSim.baseWinRate;
  const simById = pi0Assessment.selectiveSim.simByActionId;
  const simulatedSet = new Set(pi0Assessment.selectiveSim.simulatedActionIds);
  const ensureBaseFastMc = (): number | null => {
    if (baseFastMcWin !== null || state.observed.deck.status !== 'known') return baseFastMcWin;
    const r = estimateGuardrailFastMcWin(state, { samples: fastMcSamples, deadlineMs: startedAll + budgetMs + 40 });
    fastMcMsAcc += r.elapsedMs;
    baseFastMcWin = r.winProb;
    return baseFastMcWin;
  };

  const guardrailByActionId = new Map<string, GuardrailEvaluation>();
  const blockedCandidates: Shadow22DpGuardrailSummary['blockedCandidates'][number][] = [];
  const domainGuardBlockedCandidates: Shadow22DpDomainGuardSummary['blockedCandidates'][number][] = [];
  const domainGuardReasons: Record<string, number> = {};
  let guardrailEvaluatedCount = 0;
  let chosenEval = pi0Eval;

  for (const item of rankedEvals) {
    if (!item.legalOk || item.loopBlocked) continue;
    if (item.entry.candidate.action.actionId === pi0Eval.entry.candidate.action.actionId) {
      chosenEval = pi0Eval;
      break;
    }
    const delta = item.value - pi0Value;
    if (delta + 1e-12 < marginTau) {
      // Conservative tiebreak favors π₀ whenever margin < τ
      chosenEval = pi0Eval;
      break;
    }

    if (item.domainGuardBlocked && item.domainGuardReason) {
      const a = item.entry.candidate.action;
      domainGuardReasons[item.domainGuardReason] = (domainGuardReasons[item.domainGuardReason] ?? 0) + 1;
      domainGuardBlockedCandidates.push({
        actionId: a.actionId,
        kind: a.kind,
        value: Number(item.value.toFixed(6)),
        deltaVsPi0: Number(delta.toFixed(6)),
        reason: item.domainGuardReason,
      });
      continue;
    }

    const baseWin = ensureBaseFastMc();
    const a = item.entry.candidate.action;
    let candWin: number | null;
    // Never reuse selective-sim Fast-MC for GLYPH_VOUCHERS (candidate-generator does not decrement Ante/target)
    // or stochastic actions (must evaluate on postStateByActionId / sampledStatesByActionId).
    if (!item.isStochastic && !item.isGlyphVoucher && simulatedSet.has(a.actionId) && simById?.has(a.actionId)) {
      candWin = simById.get(a.actionId)!.candidateWinRate;
    } else if (isActionTacticallyInvariantForFastMc(state, a)) {
      candWin = baseWin;
    } else if (item.isStochastic && sampledStatesByActionId.has(a.actionId)) {
      const sampleStates = sampledStatesByActionId.get(a.actionId)!.slice(0, 3);
      let sSum = 0;
      let sCnt = 0;
      for (const st of sampleStates) {
        const r = estimateGuardrailFastMcWin(st, { samples: fastMcSamples, deadlineMs: startedAll + budgetMs + 40 });
        fastMcMsAcc += r.elapsedMs;
        if (r.winProb !== null) {
          sSum += r.winProb;
          sCnt++;
        }
      }
      candWin = sCnt > 0 ? sSum / sCnt : null;
    } else {
      const targetState = postStateByActionId.get(a.actionId) ?? item.entry.candidate.projectedState;
      const r = estimateGuardrailFastMcWin(targetState, { samples: fastMcSamples, deadlineMs: startedAll + budgetMs + 40 });
      fastMcMsAcc += r.elapsedMs;
      candWin = r.winProb;
    }

    // Full H2 swap pre-sell verification strictly before committing a swap override (1 call max per shop).
    if (a.kind === 'swap_joker' && a.sellInstanceId && a.offerId) {
      const pre = validateSwapPreSell(state, a.sellInstanceId, a.offerId, {
        remainingShopSteps,
        rejectNegativeBuyWhenFull,
      });
      if (!pre.ok) {
        item.legalOk = false;
        continue;
      }
    }

    const gEval = evaluateFastMcGuardrail({
      baseFastMcWin: baseWin,
      candFastMcWin: candWin,
      ante,
      regime: pi0Assessment.regime,
      actionKind: a.kind,
      policy: guardrailPolicy,
    });
    guardrailByActionId.set(a.actionId, gEval);
    guardrailEvaluatedCount++;

    if (gEval.allowed) {
      chosenEval = item;
      break;
    }
    if (gEval.blockReason) {
      blockedCandidates.push({
        actionId: a.actionId,
        kind: a.kind,
        value: Number(item.value.toFixed(6)),
        deltaVsPi0: Number(delta.toFixed(6)),
        baseFastMcWin: gEval.baseFastMcWin,
        candFastMcWin: gEval.candFastMcWin,
        blockReason: gEval.blockReason,
      });
    }
  }

  const chosenAction = chosenEval.entry.candidate.action;
  const switchedFromPi0 = chosenAction.actionId !== pi0ActionId;
  const deltaValueOverPi0 = Number((chosenEval.value - pi0Value).toFixed(6));
  const chosenGuardrail = guardrailByActionId.get(chosenAction.actionId) ?? null;

  const guardrailSummary: Shadow22DpGuardrailSummary = {
    baseFastMcWin,
    candFastMcWin: chosenGuardrail ? chosenGuardrail.candFastMcWin : (switchedFromPi0 ? null : baseFastMcWin),
    blockedByGuardrail: !switchedFromPi0 && blockedCandidates.length > 0,
    blockReason: !switchedFromPi0 && blockedCandidates.length > 0 ? blockedCandidates[0]!.blockReason : null,
    evaluatedCount: guardrailEvaluatedCount,
    blockedCandidates,
  };

  const domainGuardSummary: Shadow22DpDomainGuardSummary = {
    blockedCount: domainGuardBlockedCandidates.length,
    reasons: domainGuardReasons,
    blockedCandidates: domainGuardBlockedCandidates,
  };

  const candidatesOut: Shadow22DpCandidateEval[] = rankedEvals.map(item => ({
    action: item.entry.candidate.action,
    canonicalActionKey: item.canonicalActionKey,
    phase: item.phase,
    isPi0: item.isPi0,
    isStochastic: item.isStochastic,
    samplesUsed: item.samplesUsed,
    value: Number(item.value.toFixed(6)),
    deltaVsPi0: Number((item.value - pi0Value).toFixed(6)),
    pi0Score: item.entry.score,
    legalOk: item.legalOk,
    loopBlocked: item.loopBlocked,
    loopBlockReason: item.loopBlockReason,
    domainGuardBlocked: item.domainGuardBlocked,
    domainGuardReason: item.domainGuardReason,
    guardrail: guardrailByActionId.get(item.entry.candidate.action.actionId) ?? null,
  }));

  const structuredPlan = buildStructuredShopPlan(chosenAction, {
    soldCatalogId: chosenEval.entry.candidate.soldJokerCatalogId,
    boughtCatalogId: chosenEval.entry.candidate.boughtJokerCatalogId,
  });

  const shop = buildShadow22ShopRecommendation(
    chosenAction,
    deltaValueOverPi0 * 100,
    chosenEval.value * 100,
    switchedFromPi0,
    pi0Assessment.shop,
  );

  const totalMs = Number((performance.now() - startedAll).toFixed(3));
  return {
    policyVersion: SHADOW22_DP_POLICY_VERSION,
    modelVersion: model.modelVersion,
    unlockProfile,
    regime: pi0Assessment.regime,
    selectedAction: chosenAction,
    structuredPlan,
    shop,
    pi0ActionId,
    pi0Value: Number(pi0Value.toFixed(6)),
    chosenValue: Number(chosenEval.value.toFixed(6)),
    deltaValueOverPi0,
    switchedFromPi0,
    marginTau,
    stochasticSamplesM,
    visitStateActionKey: `${cycleStateHash}|${chosenEval.canonicalActionKey}`,
    guardrail: guardrailSummary,
    domainGuard: domainGuardSummary,
    candidates: candidatesOut,
    timing: {
      totalMs,
      pi0Ms,
      fastMcMs: Number(fastMcMsAcc.toFixed(3)),
      d1SearchMs,
      modelEvalMs: Number(modelEvalMsAcc.toFixed(3)),
      leavesEvaluated,
      budgetExhausted,
    },
    pi0Assessment,
  };
}

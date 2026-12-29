import { applyShopAction, freshJokerInstance, shopPurchaseInstanceId } from '../../rules/shop.js';
import { applyVoucherPurchase } from '../../rules/voucher-shop.js';
import { applyPackAction } from '../../rules/pack-shop.js';
import { applyShopPlayingCard } from '../../rules/shop-playing-card.js';
import { quoteShopPrice, repriceShopOffers } from '../../rules/shop-pricing.js';
import { applyPlanetUse, PLANET_HANDS } from '../../rules/planet.js';
import { levelUp } from '../../rules/random-jokers.js';
import { applyTargetedTarotUse, tarotDefinition } from '../../rules/tarot.js';
import { applyMoneyTarotUse, moneyTarotDefinition } from '../../rules/tarot-money.js';
import {
  generationCardsAdded,
  generationCardsDestroyed,
  generationEvent,
  generationShopInventoryChanged,
} from '../../rules/generation-jokers.js';
import { synchronizeResourceFacts } from '../../rules/core.js';
import { historyResourceDelta } from '../../rules/history-jokers.js';
import type { Consumable } from '../../rules/full-joker-contract.js';
import { ALL_JOKER_FACTS } from '../../catalog/all-joker-facts.js';
import { CONSUMABLE_KINDS } from '../../catalog/generation-jokers.js';
import { HAND_BASES, RANKS } from '../../catalog/initial.js';
import type { Card, HandId } from '../../catalog/initial.js';
import { jokerResourceDelta } from '../../catalog/joker-resources.js';
import { voucherResources } from '../../catalog/vouchers.js';
import { validateCurrentState } from '../../state/validation.js';
import type { Fact, GameStateV02, Issue, JokerInstance } from '../../state/model.js';
import { classifyHandIntent } from '../hand-intent.js';
import { revalidateSwapPostSell, validateSwapPreSell } from './actions.js';
import { normalizeCanonicalJokerId } from './contract.js';
import type { ExecutorCapabilities, StructuredShopStep, SwapValidationResult } from './contract.js';
import {
  buildEligibleConsumablePool,
  buildEligibleJokerPool,
  canonicalPublicPoolHash,
  createPoolStream,
  normalizeCanonicalConsumableId,
  sampleShopCardOffers,
  SHADOW22_TARGET_UNLOCK_PROFILE,
} from './pool.js';
import type { PoolStream, SampledPackEntry, Shadow22PoolContext, UnlockProfile } from './pool.js';

const factVal = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);
const known = <T>(value: T): Fact<T> => ({ status: 'known', source: 'manual', value });
const SHARED_DECK_STUB: GameStateV02['observed']['deck'] = { status: 'unknown', reason: 'shadow22-deck-share' };

/** Clone `GameStateV02` without deep-copying the 52-card deck array (copy-on-write when deck mutates). */
export function cloneStateSharingDeck(state: GameStateV02): GameStateV02 {
  const deck = state.observed.deck;
  if (deck.status === 'known' && 'cards' in deck.value) {
    const light: GameStateV02 = { ...state, observed: { ...state.observed, deck: SHARED_DECK_STUB } };
    const cloned = structuredClone(light);
    cloned.observed.deck = deck;
    return cloned;
  }
  return structuredClone(state);
}

/** Ensure `state.observed.deck` owns a mutable private copy of its `cards` array before mutating cards. */
function ensureMutableDeck(state: GameStateV02): Card[] {
  if (state.observed.deck.status !== 'known' || !('cards' in state.observed.deck.value)) return [];
  const copied = structuredClone(state.observed.deck.value.cards);
  state.observed.deck = known({ cards: copied });
  return copied;
}

const HAND_ORDER = Object.keys(HAND_BASES) as HandId[];
const STANDARD_HANDS = HAND_ORDER.slice(0, 9);
const SUITS: readonly Card['suit'][] = Object.freeze(['S', 'H', 'D', 'C']);
const ENHANCEMENTS: readonly Card['enhancement'][] = Object.freeze([
  'bonus', 'mult', 'wild', 'glass', 'steel', 'stone', 'gold', 'lucky',
]);
const FACE_RANKS: readonly Card['rank'][] = Object.freeze(['J', 'Q', 'K']);
const NUMBER_RANKS: readonly Card['rank'][] = Object.freeze(['2', '3', '4', '5', '6', '7', '8', '9', '10']);
const LEGENDARY_JOKERS: readonly string[] = Object.freeze(['caino', 'triboulet', 'yorick', 'chicot', 'perkeo']);
const RANK_NUM_MAP: Readonly<Record<string, number>> = Object.freeze({
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10,
  J: 11, Q: 12, K: 13, A: 14,
});

export interface ShopTransitionPreview {
  readonly ok: boolean;
  readonly state: GameStateV02 | null;
  readonly errors: readonly Issue[];
  readonly legalBasis: 'h2_verified' | 'rejected';
}

export interface SwapSequencePreview {
  readonly ok: boolean;
  readonly preSell: SwapValidationResult;
  readonly afterSellState: GameStateV02 | null;
  readonly postSell: SwapValidationResult | null;
  readonly finalState: GameStateV02 | null;
  readonly errors: readonly Issue[];
}

export interface ExitShopOptions {
  readonly applyPreBlindOrder?: boolean | undefined;
  /** Optional explicit consumable instanceId for Perkeo end-of-shop duplication (when known/sampled). */
  readonly perkeoTargetInstanceId?: string | undefined;
  /** Fast-path for inner `d = 1` search leaf evaluation (skips full 52-card schema re-validation). */
  readonly skipSchemaValidation?: boolean | undefined;
}

export interface ExitShopResult {
  readonly ok: boolean;
  readonly state: GameStateV02 | null;
  readonly errors: readonly Issue[];
  readonly preBlindReordered: boolean;
  readonly perkeoApplicable: boolean;
  readonly perkeoApplied: boolean;
  readonly preservedAnteVoucher: string | null;
}

// ---------- Canonical Joker Ordering (exact parity with `audit/live-policy/joker_order.mjs`) ----------

const ORDER_SLOT_XMULT = new Set([
  'cavendish', 'stencil', 'card_sharp', 'blackboard', 'ramen', 'acrobat',
  'duo', 'trio', 'family', 'order', 'tribe', 'throwback', 'constellation',
  'steel_joker', 'drivers_license', 'hologram', 'vampire', 'campfire', 'obelisk',
  'lucky_cat', 'glass', 'hit_the_road', 'caino', 'yorick', 'flower_pot',
  'seeing_double', 'madness', 'loyalty_card',
]);

const ORDER_SLOT_PLUS_MULT = new Set([
  'joker', 'half_joker', 'abstract_joker', 'gros_michel', 'popcorn', 'mystic_summit',
  'misprint', 'jolly', 'mad', 'zany', 'crazy', 'droll', 'supernova', 'fortune_teller',
  'green_joker', 'ride_the_bus', 'red_card', 'trousers', 'flash', 'bootstraps',
  'swashbuckler', 'erosion',
]);

const ORDER_CARD_TRIGGER_PLUS_MULT = new Set([
  'even_steven', 'fibonacci', 'smiley', 'scholar', 'walkie_talkie',
  'greedy_joker', 'lusty_joker', 'wrathful_joker', 'gluttenous_joker',
  'onyx_agate', 'shoot_the_moon', 'raised_fist',
]);

const ORDER_CARD_TRIGGER_XMULT = new Set([
  'photograph', 'triboulet', 'baron', 'bloodstone', 'ancient', 'idol',
]);

const ORDER_RETRIGGER = new Set([
  'hanging_chad', 'sock_and_buskin', 'hack', 'mime', 'dusk', 'selzer',
]);

export interface JokerOrderContext {
  readonly money?: number | undefined;
  readonly handsLeft?: number | undefined;
  readonly discardsLeft?: number | undefined;
  readonly jokerSlots?: number | undefined;
}

function canonicalJokerBucket(
  joker: JokerInstance,
  { protectDagger, hasBaseball }: { protectDagger: boolean; hasBaseball: boolean },
): number {
  const canon = normalizeCanonicalJokerId(joker.catalogId);
  if (canon === 'ceremonial' && protectDagger) return 99;
  const ed = String(factVal(joker.edition) ?? 'base').toLowerCase();
  const x100 = factVal(joker.counters.x100);
  const mult = factVal(joker.counters.mult) ?? factVal(joker.counters.greenMult) ?? 0;
  const isSlotXMult = ORDER_SLOT_XMULT.has(canon) || (x100 !== undefined && x100 > 101);
  const isSlotPlusMult = ORDER_SLOT_PLUS_MULT.has(canon)
    || (canon === 'ceremonial' && !protectDagger)
    || (!isSlotXMult && mult > 0 && !ORDER_CARD_TRIGGER_PLUS_MULT.has(canon));

  const isHolo = ed === 'holographic' || ed === 'holo';
  if (isSlotXMult) return isHolo ? 3.5 : 4;
  if (isSlotPlusMult) return ed === 'polychrome' ? 3 : 2;
  if (ed === 'polychrome') return 4;
  if (isHolo) return 2;

  const rarity = ALL_JOKER_FACTS[canon]?.rarity ?? 1;
  if (hasBaseball && rarity === 2) return 4;
  if (ORDER_CARD_TRIGGER_PLUS_MULT.has(canon)) return 1;
  return 0;
}

function canonicalCopyValue(
  joker: JokerInstance,
  jokers: readonly JokerInstance[],
  activeCanon: ReadonlySet<string>,
  ctx: JokerOrderContext,
): number {
  const canon = normalizeCanonicalJokerId(joker.catalogId);
  const fact = ALL_JOKER_FACTS[canon];
  if (!fact || !fact.blueprint) return -1;

  const x100 = factVal(joker.counters.x100);
  const curMult = factVal(joker.counters.mult) ?? factVal(joker.counters.greenMult) ?? 0;
  const curChips = factVal(joker.counters.chips) ?? 0;

  if (ORDER_SLOT_XMULT.has(canon)) {
    let x = x100 !== undefined && x100 > 100 ? x100 / 100 : 1;
    if (canon === 'cavendish') x = 3;
    else if (canon === 'card_sharp') x = 2.6;
    else if (canon === 'blackboard') x = 2.5;
    else if (canon === 'acrobat') x = ctx.handsLeft === 1 ? 3 : 1.1;
    else if (canon === 'duo' || canon === 'tribe') x = 2;
    else if (canon === 'trio' || canon === 'order' || canon === 'flower_pot') x = 2.8;
    else if (canon === 'family') x = 3.2;
    else if (canon === 'seeing_double') x = 1.9;
    else if (canon === 'stencil') {
      const limit = ctx.jokerSlots ?? 5;
      const stencils = jokers.filter(j => normalizeCanonicalJokerId(j.catalogId) === 'stencil').length;
      x = Math.max(1, limit - jokers.length + stencils);
    } else if (canon === 'drivers_license') {
      x = 1;
    } else if (canon === 'loyalty_card') {
      x = factVal(joker.counters.remaining) === 0 ? 4 : 1;
    }
    return x > 1.01 ? 100 + x * 25 : 8;
  }

  if (ORDER_CARD_TRIGGER_XMULT.has(canon)) {
    if (canon === 'photograph') return activeCanon.has('hanging_chad') ? 190 : 145;
    if (canon === 'triboulet') return 185;
    if (canon === 'baron') return 165;
    if (canon === 'ancient' || canon === 'bloodstone') return 150;
    return 135;
  }

  if (ORDER_RETRIGGER.has(canon)) {
    const hasCardX = [...ORDER_CARD_TRIGGER_XMULT].some(k => activeCanon.has(k));
    if (canon === 'hanging_chad' && activeCanon.has('photograph')) return 180;
    if (canon === 'sock_and_buskin' && (activeCanon.has('triboulet') || activeCanon.has('photograph'))) return 175;
    if (canon === 'mime' && activeCanon.has('baron')) return 175;
    return hasCardX ? 130 : 35;
  }

  if (ORDER_SLOT_PLUS_MULT.has(canon) || curMult > 0) {
    let m = curMult;
    if (!m) {
      if (canon === 'half_joker') m = 20;
      else if (canon === 'gros_michel') m = 15;
      else if (canon === 'mystic_summit') m = ctx.discardsLeft === 0 ? 15 : 2;
      else if (canon === 'abstract_joker') m = 3 * jokers.length;
      else if (canon === 'bootstraps') m = 2 * Math.floor(Math.max(0, ctx.money ?? 0) / 5);
      else if (canon === 'supernova' || canon === 'swashbuckler') m = 10;
      else if (canon === 'zany' || canon === 'crazy') m = 12;
      else if (canon === 'mad' || canon === 'droll') m = 10;
      else if (canon === 'jolly') m = 8;
      else if (canon === 'joker') m = 4;
      else m = 6;
    }
    return 25 + m;
  }

  if (ORDER_CARD_TRIGGER_PLUS_MULT.has(canon)) return 32;

  if (canon === 'stuntman') return 22;
  if (curChips > 0) return 10 + curChips / 20;
  if (canon === 'banner') return 10 + (30 * (ctx.discardsLeft ?? 0)) / 20;
  if (canon === 'bull') return 10 + (2 * Math.max(0, ctx.money ?? 0)) / 20;
  return 5;
}

/** Resolve which canonical catalogId a copier (`blueprint` / `brainstorm`) points to in `list`. */
function resolvedCopyTargetCatalogId(
  list: readonly { readonly joker: JokerInstance }[],
  pos: number,
  depth = 0,
): string | null {
  if (depth > 8 || pos < 0 || pos >= list.length) return null;
  const item = list[pos];
  if (!item) return null;
  const canon = normalizeCanonicalJokerId(item.joker.catalogId);
  if (canon === 'blueprint') return resolvedCopyTargetCatalogId(list, pos + 1, depth + 1);
  if (canon === 'brainstorm') return pos > 0 ? resolvedCopyTargetCatalogId(list, 0, depth + 1) : null;
  return canon;
}

/** Canonical scoring-order planner mirroring `audit/live-policy/joker_order.mjs:planJokerOrder`. */
export function planJokerOrderCanonical(
  jokers: readonly JokerInstance[],
  options: { readonly protectDagger?: boolean | undefined; readonly context?: JokerOrderContext | undefined } = {},
): {
  readonly ordered: JokerInstance[];
  readonly changed: boolean;
} {
  if (jokers.length < 2) return { ordered: [...jokers], changed: false };
  const protectDagger = options.protectDagger !== false;
  const ctx = options.context ?? {};
  const activeCanon = new Set(jokers.map(j => normalizeCanonicalJokerId(j.catalogId)));
  const hasBaseball = activeCanon.has('baseball');

  const indexed = jokers.map((joker, index) => ({ joker, index, canon: normalizeCanonicalJokerId(joker.catalogId) }));
  const blueprints = indexed.filter(x => x.canon === 'blueprint');
  const brainstorms = indexed.filter(x => x.canon === 'brainstorm');
  const regulars = indexed.filter(x => x.canon !== 'blueprint' && x.canon !== 'brainstorm');

  const ordered = regulars
    .map(x => ({ ...x, bucket: canonicalJokerBucket(x.joker, { protectDagger, hasBaseball }) }))
    .sort((a, b) => (a.bucket - b.bucket) || (a.index - b.index));

  const eligibleTargets = regulars
    .filter(x => !(protectDagger && x.canon === 'ceremonial'))
    .map(x => ({ ...x, copyVal: canonicalCopyValue(x.joker, jokers, activeCanon, ctx) }))
    .filter(x => x.copyVal > 0)
    .sort((a, b) => (b.copyVal - a.copyVal) || (a.index - b.index));

  const bestTarget = eligibleTargets[0] ?? null;

  if (brainstorms.length > 0 && bestTarget) {
    const pos = ordered.findIndex(x => x.index === bestTarget.index);
    if (pos > 0) {
      const [picked] = ordered.splice(pos, 1);
      ordered.unshift(picked!);
    }
  }

  if (blueprints.length > 0) {
    if (bestTarget) {
      const targetPos = ordered.findIndex(x => x.index === bestTarget.index);
      const targetBucket = ordered[targetPos]!.bucket;
      ordered.splice(targetPos, 0, ...blueprints.map(x => ({ ...x, bucket: targetBucket })));
    } else {
      const daggerPos = ordered.findIndex(x => x.bucket >= 99);
      const insertAt = protectDagger && daggerPos > 0 ? 0 : (daggerPos >= 0 ? daggerPos : ordered.length);
      ordered.splice(insertAt, 0, ...blueprints.map(x => ({ ...x, bucket: 4 })));
    }
  }

  if (brainstorms.length > 0) {
    const targetIsXMult = Boolean(
      bestTarget && (ORDER_SLOT_XMULT.has(bestTarget.canon) || ORDER_CARD_TRIGGER_XMULT.has(bestTarget.canon)),
    );
    const bsBucket = targetIsXMult ? 4 : 2;
    const minPos = Math.min(ordered.length, bestTarget ? 1 + blueprints.length : 1);
    let insertAt = -1;
    for (let i = minPos; i < ordered.length; i++) {
      if (ordered[i]!.bucket > bsBucket) {
        insertAt = i;
        break;
      }
    }
    if (insertAt < 0) {
      const daggerPos = ordered.findIndex(x => x.bucket >= 99);
      insertAt = daggerPos >= 0 ? Math.max(minPos, daggerPos) : ordered.length;
    }
    ordered.splice(insertAt, 0, ...brainstorms.map(x => ({ ...x, bucket: bsBucket })));
  }

  const out = ordered.map(x => x.joker);
  const changed = out.some((j, i) => j.instanceId !== jokers[i]?.instanceId);
  return { ordered: out, changed };
}

/** Canonical pre-blind joker ordering shared by `exitShop` and `SimWorld` — exact parity with
 * `audit/live-policy/joker_order.mjs:planPreBlindJokerOrder`:
 * - Moves all `ceremonial` (Ceremonial Dagger) strictly rightmost.
 * - Preserves `Blueprint` / `Brainstorm` chain safety so neither single nor chained copiers ever
 *   resolve to `ceremonial` when a safe separator exists. Pure, never mutates input array. */
export function planPreBlindJokerOrderCanonical(
  jokers: readonly JokerInstance[],
  context: JokerOrderContext = {},
): {
  readonly ordered: JokerInstance[];
  readonly changed: boolean;
} {
  if (jokers.length < 2) return { ordered: [...jokers], changed: false };
  const indexed = jokers.map((joker, index) => ({ joker, index, canon: normalizeCanonicalJokerId(joker.catalogId) }));
  const daggers = indexed.filter(x => x.canon === 'ceremonial');
  const others = indexed.filter(x => x.canon !== 'ceremonial');
  if (!daggers.length || !others.length) return { ordered: [...jokers], changed: false };

  const base = planJokerOrderCanonical(jokers, { protectDagger: true, context });
  let ordered = base.changed
    ? base.ordered.map(j => indexed.find(x => x.joker.instanceId === j.instanceId)!)
    : [...others, ...daggers];

  // Guarantee all Ceremonial Daggers sit strictly rightmost.
  ordered = [
    ...ordered.filter(x => x.canon !== 'ceremonial'),
    ...ordered.filter(x => x.canon === 'ceremonial'),
  ];

  // Guarantee neither Blueprint (single or multi-chain) nor Brainstorm resolves to Ceremonial Dagger
  // whenever any non-Blueprint separator exists.
  const nonDaggerCount = ordered.length - daggers.length;
  if (nonDaggerCount >= 2) {
    const separatorIdx = ordered.slice(0, nonDaggerCount).findIndex(x => x.canon !== 'blueprint' && x.canon !== 'brainstorm');
    const anyNonBlueprintIdx = separatorIdx >= 0
      ? separatorIdx
      : ordered.slice(0, nonDaggerCount).findIndex(x => x.canon !== 'blueprint');
    if (anyNonBlueprintIdx >= 0) {
      const copierHitsDagger = (list: readonly typeof ordered[number][]): boolean =>
        list.some((x, pos) =>
          (x.canon === 'blueprint' || x.canon === 'brainstorm')
          && resolvedCopyTargetCatalogId(list, pos) === 'ceremonial',
        );
      if (copierHitsDagger(ordered)) {
        const [sep] = ordered.splice(anyNonBlueprintIdx, 1);
        ordered.splice(nonDaggerCount - 1, 0, sep!);
      }
    }
  }

  const out = ordered.map(x => x.joker);
  const changed = out.some((j, i) => j.instanceId !== jokers[i]?.instanceId);
  return { ordered: out, changed };
}

/** Canonical `SHOP -> BLIND_SELECT` exit transition shared by `B(y)` training and `shadow-2.2-dp` search.
 * - Applies pre-blind joker ordering (Ceremonial Dagger + Blueprint/Brainstorm chain protection).
 * - Preserves persistent public `anteVoucher` ONLY when an unbought voucher offer remains on a non-boss shop;
 *   deletes `next.anteVoucher` otherwise (already redeemed or boss exit).
 * - Clears expiring shop offers (`observed.shop -> unknown`) and `visibleRerollCost`.
 * - Optionally applies end-of-shop `Perkeo` negative consumable copy when `perkeoTargetInstanceId` is given. */
export function exitShop(
  state: GameStateV02,
  options: ExitShopOptions = {},
): ExitShopResult {
  if (state.phase !== 'shop') {
    return {
      ok: false,
      state: null,
      errors: [{ path: '$.phase', code: 'invalid_phase', message: `exitShop requiere fase 'shop', recibido '${state.phase}'.` }],
      preBlindReordered: false,
      perkeoApplicable: false,
      perkeoApplied: false,
      preservedAnteVoucher: null,
    };
  }
  const next = cloneStateSharingDeck(state);
  let preBlindReordered = false;

  if (options.applyPreBlindOrder !== false && next.observed.jokers.status === 'known') {
    const ord = planPreBlindJokerOrderCanonical(next.observed.jokers.value, {
      money: factVal(next.observed.money),
      handsLeft: factVal(next.observed.resources.handsPerRound),
      discardsLeft: factVal(next.observed.resources.discardsPerRound),
      jokerSlots: factVal(next.observed.resources.jokerSlots),
    });
    if (ord.changed) {
      next.observed.jokers = known(ord.ordered);
      preBlindReordered = true;
    }
  }

  // Persist unredeemed natural Ante voucher across non-boss exits of the same Ante;
  // ALWAYS delete stale `next.anteVoucher` when already redeemed or leaving for a Boss Blind.
  let preservedAnteVoucher: string | null = null;
  const shop = factVal(next.observed.shop);
  const nextBlind = factVal(next.observed.nextBlind);
  if (shop?.voucherOffers?.[0] && nextBlind && nextBlind.kind !== 'boss') {
    const vOffer = shop.voucherOffers[0];
    next.anteVoucher = {
      ante: Math.min(8, Math.max(1, nextBlind.ante)),
      catalogId: vOffer.catalogId,
      price: structuredClone(vOffer.price),
    };
    preservedAnteVoucher = vOffer.catalogId;
  } else {
    delete next.anteVoucher;
  }

  // Perkeo end-of-shop hook detection & optional deterministic application
  const jokers = factVal(next.observed.jokers) ?? [];
  const jctx = factVal(next.observed.jokerContext);
  const consumables = factVal(jctx?.consumables) ?? [];
  const hasPerkeo = jokers.some(j => normalizeCanonicalJokerId(j.catalogId) === 'perkeo');
  const perkeoApplicable = hasPerkeo && consumables.length > 0;
  let perkeoApplied = false;
  if (perkeoApplicable && options.perkeoTargetInstanceId && jctx?.consumables?.status === 'known') {
    const target = consumables.find(c => c.instanceId === options.perkeoTargetInstanceId);
    if (target) {
      let copyId = `perkeo:${target.instanceId}:${next.revision + 1}`;
      while (jctx.consumables.value.some(c => c.instanceId === copyId)) copyId += '_';
      jctx.consumables.value.push({ ...structuredClone(target), instanceId: copyId, edition: 'negative' });
      perkeoApplied = true;
    }
  }

  // Clear expiring shop offers and transient visibleRerollCost
  next.observed.shop = { status: 'unknown', reason: 'Salida de tienda: ofertas caducadas.' };
  if (jctx && Object.hasOwn(jctx, 'visibleRerollCost')) {
    delete jctx.visibleRerollCost;
  }

  // Resolve upcoming blind skipTag from observed blindTags if available
  const matchingTag = nextBlind && (nextBlind.kind === 'small' || nextBlind.kind === 'big')
    ? (next.blindTags ?? []).find(t => t.ante === nextBlind.ante && t.kind === nextBlind.kind)?.tag
    : undefined;
  const transitioned: GameStateV02 = {
    ...next,
    revision: next.revision + 1,
    phase: 'blind_select',
    phaseData: {
      skipTag: matchingTag ? structuredClone(matchingTag) : { status: 'unknown', reason: 'Etiqueta de salto no observada.' },
    },
  };
  if (options.skipSchemaValidation) {
    return {
      ok: true,
      state: transitioned,
      errors: [],
      preBlindReordered,
      perkeoApplicable,
      perkeoApplied,
      preservedAnteVoucher,
    };
  }
  const checked = validateCurrentState(transitioned);
  if (!checked.ok) {
    return {
      ok: false,
      state: null,
      errors: checked.errors,
      preBlindReordered,
      perkeoApplicable,
      perkeoApplied,
      preservedAnteVoucher,
    };
  }
  return {
    ok: true,
    state: checked.value,
    errors: [],
    preBlindReordered,
    perkeoApplicable,
    perkeoApplied,
    preservedAnteVoucher,
  };
}

// ---------- Canonical Helpers Shared by `resolveOpenPackMacroPi0` and `search-d1.ts` ----------

function probNumerator(state: GameStateV02): number {
  const jokers = factVal(state.observed.jokers) ?? [];
  return 2 ** jokers.filter(j => normalizeCanonicalJokerId(j.catalogId) === 'oops').length;
}

function rollChance(state: GameStateV02, denominator: number, stream: PoolStream): boolean {
  const num = probNumerator(state);
  if (num >= denominator) return true;
  return stream.nextFloat() < num / denominator;
}

function drawWithoutReplacement<T>(items: readonly T[], k: number, stream: PoolStream): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = stream.nextInt(i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out.slice(0, Math.max(0, Math.min(k, out.length)));
}

function syncResourcesSafe(state: GameStateV02, handSizePenaltyDelta = 0): void {
  const prevHandSize = factVal(state.observed.resources.handSize);
  try {
    synchronizeResourceFacts(state);
  } catch {
    const deckId = factVal(state.observed.deckId) ?? 'blue';
    const stakeId = factVal(state.observed.stakeId) ?? 'white';
    const vouchers = factVal(state.observed.outOfScope)?.vouchers ?? [];
    const jokers = factVal(state.observed.jokers) ?? [];
    const base = voucherResources(deckId, vouchers, stakeId);
    const delta = jokerResourceDelta(jokers.map(j => j.catalogId));
    delta.handSize += historyResourceDelta(jokers).handSize;
    const negatives = jokers.filter(j => factVal(j.edition) === 'negative').length;
    state.observed.resources.handsPerRound = known(Math.max(1, base.hands + delta.hands));
    state.observed.resources.discardsPerRound = known(Math.max(0, base.discards + delta.discards));
    state.observed.resources.handSize = known(Math.max(1, base.handSize + delta.handSize));
    state.observed.resources.jokerSlots = known(base.jokerSlots + negatives);
  }
  if (handSizePenaltyDelta > 0) {
    const cur = factVal(state.observed.resources.handSize) ?? prevHandSize ?? 8;
    state.observed.resources.handSize = known(Math.max(1, cur - handSizePenaltyDelta));
  }
}

function initUnknownRotatingCounters(joker: JokerInstance, state: GameStateV02, stream: PoolStream): void {
  const canon = normalizeCanonicalJokerId(joker.catalogId);
  const deck = state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value
    ? state.observed.deck.value.cards.filter(c => c.enhancement !== 'stone')
    : [];
  if (canon === 'ancient' && joker.counters.suit?.status !== 'known') {
    joker.counters.suit = known(stream.nextInt(4));
  } else if (canon === 'castle' && joker.counters.suit?.status !== 'known') {
    const picked = deck.length ? stream.pickUniform(deck) : null;
    joker.counters.suit = known(picked ? Math.max(0, SUITS.indexOf(picked.suit)) : stream.nextInt(4));
  } else if (canon === 'mail' && joker.counters.rank?.status !== 'known') {
    const picked = deck.length ? stream.pickUniform(deck) : null;
    joker.counters.rank = known(picked ? (RANK_NUM_MAP[picked.rank] ?? 14) : 14);
  } else if (canon === 'idol') {
    if (joker.counters.rank?.status !== 'known' || joker.counters.suit?.status !== 'known') {
      const picked = deck.length ? stream.pickUniform(deck) : null;
      if (joker.counters.rank?.status !== 'known') joker.counters.rank = known(picked ? (RANK_NUM_MAP[picked.rank] ?? 14) : 14);
      if (joker.counters.suit?.status !== 'known') joker.counters.suit = known(picked ? Math.max(0, SUITS.indexOf(picked.suit)) : 0);
    }
  } else if (canon === 'todo_list' && joker.counters.handIndex?.status !== 'known') {
    joker.counters.handIndex = known(stream.nextInt(STANDARD_HANDS.length));
  }
}

function nextUniqueId(used: Set<string>, stem: string): string {
  let n = 1;
  while (used.has(`${stem}:${n}`)) n++;
  const id = `${stem}:${n}`;
  used.add(id);
  return id;
}

function addJokerToPackState(
  state: GameStateV02,
  catalogId: string,
  edition: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative',
  stream: PoolStream,
  explicitCounters?: Readonly<Record<string, Fact<number>>>,
  idPrefix = 'pack-joker',
): JokerInstance | null {
  if (state.observed.jokers.status !== 'known') return null;
  const jokers = state.observed.jokers.value;
  const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
  if (edition !== 'negative' && jokers.length >= slots) return null;

  const canon = normalizeCanonicalJokerId(catalogId);
  const instId = shopPurchaseInstanceId(`${idPrefix}:${canon}`, jokers);
  const created = freshJokerInstance(canon, instId, edition, state);
  if (explicitCounters) {
    created.counters = { ...created.counters, ...structuredClone(explicitCounters) };
  }
  generationShopInventoryChanged(state, created, 'add', [], () => {});
  jokers.push(created);
  initUnknownRotatingCounters(created, state, stream);
  if (edition === 'negative') {
    state.observed.resources.jokerSlots = known(slots + 1);
  }
  syncResourcesSafe(state);
  if (canon === 'astronomer') {
    repriceShopOffers(state);
  }
  return created;
}

function sampleConsumableEntry(
  state: GameStateV02,
  kind: 'tarot' | 'planet' | 'spectral',
  poolCtx: Shadow22PoolContext,
  stream: PoolStream,
  existingIds: Set<string>,
  prefix: string,
): Consumable {
  const pool = buildEligibleConsumablePool(state, kind, poolCtx, { excludeVisibleOffers: false });
  const catalogId = pool.length
    ? stream.pickUniform(pool)
    : (kind === 'tarot' ? 'c_strength' : kind === 'planet' ? 'c_pluto' : 'c_wraith');
  return {
    instanceId: nextUniqueId(existingIds, prefix),
    catalogId,
    kind,
    edition: 'base',
    sellValue: kind === 'spectral' ? 2 : 1,
    ...(kind === 'planet' && PLANET_HANDS[catalogId] ? { handId: PLANET_HANDS[catalogId] } : {}),
  };
}

function sampleGeneratedCard(
  existingDeckIds: Set<string>,
  mode: 'face' | 'ace' | 'number',
  stream: PoolStream,
): Card {
  const rank = mode === 'face'
    ? stream.pickUniform(FACE_RANKS)
    : mode === 'ace'
    ? 'A'
    : stream.pickUniform(NUMBER_RANKS);
  const suit = stream.pickUniform(SUITS);
  const enhancement = stream.pickUniform(ENHANCEMENTS);
  return {
    instanceId: nextUniqueId(existingDeckIds, `pack-gen-${rank}${suit}`),
    rank,
    suit,
    edition: 'base',
    enhancement,
    seal: 'none',
    extraChips: 0,
  };
}

function incrementTarotsUsedSafe(state: GameStateV02, used: Consumable, cards: readonly Card[] = []): void {
  const jctx = factVal(state.observed.jokerContext);
  if (jctx?.tarotsUsed?.status === 'known') {
    generationEvent({ state, stage: 'use_consumable', cards: [...cards], consumable: used, trace: [], use: () => {} });
  }
}

export interface CanonicalConsumableUseOptions {
  readonly consumable: Consumable;
  readonly targetCardIds?: readonly string[] | undefined;
  readonly availableHandCards?: Card[] | undefined;
  readonly stream: PoolStream;
  readonly poolContext: Shadow22PoolContext;
}

/** Pure canonical consumable resolver matching `audit/training/shadow22/sim-effects.mjs:applySimConsumableUse`.
 * Mutates `state` (and removes destroyed cards from `availableHandCards` when provided) in place. */
export function applyCanonicalShopConsumable(
  state: GameStateV02,
  options: CanonicalConsumableUseOptions,
): { readonly ok: boolean; readonly reason?: string } {
  const { consumable, targetCardIds = [], availableHandCards = [], stream, poolContext } = options;
  const canon = normalizeCanonicalConsumableId(consumable.catalogId);
  const availableCardIds = availableHandCards.map(c => c.instanceId);

  const removeFromAvailableHand = (remSet: ReadonlySet<string>): void => {
    for (let i = availableHandCards.length - 1; i >= 0; i--) {
      if (remSet.has(availableHandCards[i]!.instanceId)) availableHandCards.splice(i, 1);
    }
  };

  // 1. Planet cards
  if (consumable.kind === 'planet' || PLANET_HANDS[canon]) {
    const hand = PLANET_HANDS[canon];
    if (!hand) return { ok: false, reason: `Planeta desconocido: ${canon}` };
    applyPlanetUse(state, { ...consumable, catalogId: canon, kind: 'planet', handId: hand }, [], () => {}, []);
    return { ok: true };
  }

  // 2. Targeted enhancement/suit Tarots (`src/rules/tarot.ts`)
  const tarotIdForRules = canon === 'c_heirophant' ? 'c_hierophant' : canon;
  if (tarotDefinition(tarotIdForRules)) {
    const def = tarotDefinition(tarotIdForRules)!;
    const validTargets = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, def.maxTargets);
    if (!validTargets.length) return { ok: false, reason: `Sin cartas objetivo para ${tarotIdForRules}` };
    ensureMutableDeck(state);
    applyTargetedTarotUse(
      state,
      { ...consumable, catalogId: tarotIdForRules, kind: 'tarot' },
      validTargets,
      availableCardIds,
      [],
      () => {},
      [],
    );
    return { ok: true };
  }

  // 3. Money Tarots (`c_hermit`, `c_temperance`) via `src/rules/tarot-money.ts`
  if (moneyTarotDefinition(canon)) {
    applyMoneyTarotUse(state, { ...consumable, catalogId: canon, kind: 'tarot' }, [], [], () => {}, []);
    return { ok: true };
  }

  const deckCards = state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value
    ? state.observed.deck.value.cards
    : [];
  const jokers = factVal(state.observed.jokers) ?? [];
  const jctx = factVal(state.observed.jokerContext);
  const consItems = jctx?.consumables?.status === 'known' ? jctx.consumables.value : [];
  const consSlots = factVal(jctx?.consumableSlots) ?? 2;
  const usedObj: Consumable = { ...consumable, catalogId: canon };

  // 4. Stochastic & utility Tarots
  if (canon === 'c_wheel_of_fortune') {
    incrementTarotsUsedSafe(state, usedObj);
    const eligible = jokers.filter(j => (factVal(j.edition) ?? 'base') === 'base');
    if (eligible.length && rollChance(state, 4, stream)) {
      const target = stream.pickUniform(eligible);
      const r = stream.nextFloat();
      const ed = r < 0.50 ? 'foil' : r < 0.85 ? 'holographic' : 'polychrome';
      target.edition = known(ed);
      const q = quoteShopPrice(state, {
        kind: 'joker',
        catalogId: target.catalogId,
        edition: ed,
        stickers: factVal(target.stickers) ?? [],
        extraSell: factVal(target.counters.extraSell) ?? 0,
      });
      if (q.sellValue.status === 'known') target.sellValue = q.sellValue;
    }
    return { ok: true };
  }

  if (canon === 'c_judgement') {
    incrementTarotsUsedSafe(state, usedObj);
    const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
    if (jokers.length < slots) {
      const sampled = sampleShopCardOffers(state, poolContext, { count: 1, excludeVisibleOffers: false, stream });
      const jOffer = sampled[0]?.kind === 'joker' ? sampled[0] : null;
      const catId = jOffer
        ? jOffer.catalogId
        : (buildEligibleJokerPool(state, 1, poolContext, { excludeVisibleOffers: false })[0] ?? 'joker');
      const rawEd = jOffer && jOffer.edition !== 'negative' ? jOffer.edition : 'base';
      const ed: 'base' | 'foil' | 'holographic' | 'polychrome' =
        rawEd === 'foil' || rawEd === 'holographic' || rawEd === 'polychrome' ? rawEd : 'base';
      addJokerToPackState(state, catId, ed, stream, undefined, 'judgement');
    }
    return { ok: true };
  }

  if (canon === 'c_high_priestess' || canon === 'c_emperor') {
    incrementTarotsUsedSafe(state, usedObj);
    if (jctx?.consumables?.status === 'known') {
      const genKind = canon === 'c_high_priestess' ? 'planet' : 'tarot';
      const existingIds = new Set(consItems.map(c => c.instanceId));
      for (let k = 0; k < 2; k++) {
        if (consItems.filter(c => c.edition !== 'negative').length >= consSlots) break;
        consItems.push(sampleConsumableEntry(state, genKind, poolContext, stream, existingIds, `gen-${genKind}`));
      }
    }
    return { ok: true };
  }

  if (canon === 'c_strength') {
    const valid = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, 2);
    incrementTarotsUsedSafe(state, usedObj);
    const mutDeck = ensureMutableDeck(state);
    for (const id of valid) {
      const c = mutDeck.find(x => x.instanceId === id);
      if (!c) continue;
      const idx = RANKS.indexOf(c.rank);
      if (idx >= 0) c.rank = RANKS[(idx + 1) % RANKS.length]!;
    }
    return { ok: true };
  }

  if (canon === 'c_hanged_man') {
    const valid = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, 2);
    const removed = deckCards.filter(c => valid.includes(c.instanceId));
    incrementTarotsUsedSafe(state, usedObj, removed);
    if (removed.length && state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value) {
      const remSet = new Set(removed.map(c => c.instanceId));
      state.observed.deck = known({ cards: deckCards.filter(c => !remSet.has(c.instanceId)) });
      generationCardsDestroyed(state, removed, [], [], () => {});
      removeFromAvailableHand(remSet);
    }
    return { ok: true };
  }

  if (canon === 'c_death') {
    const valid = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, 2);
    incrementTarotsUsedSafe(state, usedObj);
    if (valid.length === 2) {
      const mutDeck = ensureMutableDeck(state);
      const left = mutDeck.find(c => c.instanceId === valid[0]);
      const right = mutDeck.find(c => c.instanceId === valid[1]);
      if (left && right) {
        left.rank = right.rank;
        left.suit = right.suit;
        left.enhancement = right.enhancement;
        left.edition = right.edition;
        left.seal = right.seal;
        left.extraChips = right.extraChips;
      }
    }
    return { ok: true };
  }

  if (canon === 'c_fool') {
    incrementTarotsUsedSafe(state, usedObj);
    return { ok: true };
  }

  // 5. Spectral cards (exact parity with `sim-effects.mjs`)
  if (canon === 'c_black_hole') {
    for (const hId of HAND_ORDER) levelUp(state, hId);
    return { ok: true };
  }

  if (canon === 'c_soul') {
    const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
    if (jokers.length < slots) {
      const owned = new Set(jokers.map(j => normalizeCanonicalJokerId(j.catalogId)));
      const pool = LEGENDARY_JOKERS.filter(id => !owned.has(id));
      const picked = stream.pickUniform(pool.length ? pool : LEGENDARY_JOKERS);
      addJokerToPackState(state, picked, 'base', stream, undefined, 'soul');
    }
    return { ok: true };
  }

  if (canon === 'c_immolate') {
    const poolIds = availableCardIds.length ? availableCardIds : deckCards.map(c => c.instanceId);
    const picked = drawWithoutReplacement(poolIds, Math.min(5, poolIds.length), stream);
    const remSet = new Set(picked);
    if (remSet.size > 0 && state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value) {
      const removed = deckCards.filter(c => remSet.has(c.instanceId));
      state.observed.deck = known({ cards: deckCards.filter(c => !remSet.has(c.instanceId)) });
      generationCardsDestroyed(state, removed, [], [], () => {});
      removeFromAvailableHand(remSet);
    }
    const m = factVal(state.observed.money) ?? 0;
    state.observed.money = known(m + 20);
    return { ok: true };
  }

  if (canon === 'c_talisman' || canon === 'c_deja_vu' || canon === 'c_trance' || canon === 'c_medium') {
    const seal: Card['seal'] = canon === 'c_talisman' ? 'gold' : canon === 'c_deja_vu' ? 'red' : canon === 'c_trance' ? 'blue' : 'purple';
    const targetId = targetCardIds.find(id => availableCardIds.includes(id)) ?? availableCardIds[0];
    const mutDeck = ensureMutableDeck(state);
    const card = mutDeck.find(c => c.instanceId === targetId);
    if (card) card.seal = seal;
    return { ok: true };
  }

  if (canon === 'c_aura') {
    const targetId = targetCardIds.find(id => availableCardIds.includes(id)) ?? availableCardIds[0];
    const mutDeck = ensureMutableDeck(state);
    const card = mutDeck.find(c => c.instanceId === targetId);
    if (card) {
      const r = stream.nextFloat();
      card.edition = r < 0.50 ? 'foil' : r < 0.85 ? 'holographic' : 'polychrome';
    }
    return { ok: true };
  }

  if (canon === 'c_wraith') {
    const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
    if (jokers.length < slots) {
      const pool = buildEligibleJokerPool(state, 3, poolContext, { excludeVisibleOffers: false });
      const catId = pool.length ? stream.pickUniform(pool) : 'joker';
      addJokerToPackState(state, catId, 'base', stream, undefined, 'wraith');
    }
    state.observed.money = known(0);
    return { ok: true };
  }

  if (canon === 'c_hex' || canon === 'c_ankh') {
    if (jokers.length > 0 && state.observed.jokers.status === 'known') {
      const chosen = stream.pickUniform(jokers);
      const keep: JokerInstance[] = [chosen];
      if (canon === 'c_hex') {
        chosen.edition = known('polychrome');
      } else {
        const copy = structuredClone(chosen);
        copy.instanceId = shopPurchaseInstanceId(`ankh:${chosen.catalogId}`, keep);
        if (factVal(copy.edition) === 'negative') copy.edition = known('base');
        keep.push(copy);
      }
      state.observed.jokers = known(keep);
      syncResourcesSafe(state);
    }
    return { ok: true };
  }

  if (canon === 'c_ectoplasm') {
    const eligible = jokers.filter(j => (factVal(j.edition) ?? 'base') === 'base');
    if (eligible.length) {
      const chosen = stream.pickUniform(eligible);
      chosen.edition = known('negative');
      syncResourcesSafe(state, 1);
    }
    return { ok: true };
  }

  if (canon === 'c_familiar' || canon === 'c_grim' || canon === 'c_incantation') {
    if (state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value) {
      const poolIds = availableCardIds.length ? availableCardIds : deckCards.map(c => c.instanceId);
      if (poolIds.length) {
        const victimId = stream.pickUniform(poolIds);
        const removed = deckCards.filter(c => c.instanceId === victimId);
        state.observed.deck = known({ cards: deckCards.filter(c => c.instanceId !== victimId) });
        generationCardsDestroyed(state, removed, [], [], () => {});
        removeFromAvailableHand(new Set([victimId]));
      }
      const mode = canon === 'c_familiar' ? 'face' : canon === 'c_grim' ? 'ace' : 'number';
      const count = canon === 'c_familiar' ? 3 : canon === 'c_grim' ? 2 : 4;
      const curCards = state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value
        ? [...state.observed.deck.value.cards]
        : [];
      const existingDeckIds = new Set(curCards.map(c => c.instanceId));
      const added: Card[] = [];
      for (let k = 0; k < count; k++) added.push(sampleGeneratedCard(existingDeckIds, mode, stream));
      state.observed.deck = known({ cards: [...curCards, ...added] });
      generationCardsAdded(state, added, [], () => {});
    }
    return { ok: true };
  }

  if (canon === 'c_sigil' || canon === 'c_ouija') {
    const suit = stream.pickUniform(SUITS);
    const rank = stream.pickUniform(RANKS);
    const mutDeck = ensureMutableDeck(state);
    for (const id of availableCardIds) {
      const c = mutDeck.find(x => x.instanceId === id);
      if (!c) continue;
      if (canon === 'c_sigil') c.suit = suit;
      else c.rank = rank;
    }
    if (canon === 'c_ouija') {
      syncResourcesSafe(state, 1);
    }
    return { ok: true };
  }

  if (canon === 'c_cryptid') {
    const targetId = targetCardIds.find(id => availableCardIds.includes(id)) ?? availableCardIds[0];
    const src = deckCards.find(c => c.instanceId === targetId);
    if (src && state.observed.deck.status === 'known' && 'cards' in state.observed.deck.value) {
      const existingDeckIds = new Set(deckCards.map(c => c.instanceId));
      const added: Card[] = [0, 1].map(() => ({
        ...structuredClone(src),
        instanceId: nextUniqueId(existingDeckIds, `cryptid-${src.rank}${src.suit}`),
      }));
      state.observed.deck = known({ cards: [...deckCards, ...added] });
      generationCardsAdded(state, added, [], () => {});
    }
    return { ok: true };
  }

  return { ok: false, reason: `Consumible sin efecto canónico: ${canon}` };
}

// ---------- Canonical π₀ Booster Pack Resolution Macro (shared by d=1 search and CRN teacher) ----------

const LOW_PRIORITY_BUFFOON_JOKERS: ReadonlySet<string> = new Set([
  'vagabond', 'seance', 'obelisk', 'credit_card', 'erosion', 'sixth_sense',
]);

const HIGH_PRIORITY_BUFFOON_JOKERS: readonly string[] = Object.freeze([
  'blueprint', 'brainstorm', 'hologram', 'constellation', 'cavendish',
  'card_sharp', 'blackboard', 'photograph', 'baseball', 'hanging_chad', 'ramen',
  'drivers_license', 'steel_joker', 'supernova', 'fortune_teller',
  'green_joker', 'ride_the_bus', 'red_card', 'trousers',
  'popcorn', 'gros_michel', 'abstract_joker', 'half_joker', 'blue_joker',
  'golden_joker', 'rocket', 'cloud_9', 'mail', 'business', 'riff_raff',
  'jolly', 'mad', 'zany', 'droll', 'crazy', 'sly', 'clever', 'wily',
  'walkie_talkie', 'smiley', 'scary_face', 'even_steven', 'odd_todd', 'flash',
]);

const PACK_RANK_ORDER: Readonly<Record<string, number>> = Object.freeze({
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, T: 10, J: 11, Q: 12, K: 13, A: 14,
});

const CELESTIAL_TIE_FAVORED: ReadonlySet<HandId> = new Set(['two_pair', 'pair', 'flush', 'full_house']);

const RED_CARD_TOP_BUFFOON_CANON: ReadonlySet<string> = new Set([
  'blueprint', 'brainstorm', 'triboulet', 'yorick', 'caino', 'chicot', 'perkeo',
  'cavendish', 'hologram', 'constellation', 'card_sharp', 'blackboard', 'baseball', 'ramen',
  'stencil', 'drivers_license', 'steel_joker', 'lucky_cat', 'glass', 'acrobat',
  'duo', 'trio', 'family', 'order', 'tribe', 'throwback', 'campfire',
  'ancient', 'bloodstone', 'baron', 'photograph', 'hanging_chad', 'sock_and_buskin',
]);

const RED_CARD_SOLID_OPEN_SLOT_CANON: ReadonlySet<string> = new Set([
  'supernova', 'fortune_teller', 'green_joker', 'ride_the_bus', 'red_card',
  'trousers', 'flash', 'bootstraps', 'swashbuckler',
  'castle', 'runner', 'wee', 'blue_joker', 'stuntman', 'bull',
  'gros_michel', 'abstract_joker', 'mystic_summit', 'half_joker', 'misprint',
  'fibonacci', 'onyx_agate', 'arrowhead',
]);

const RED_CARD_EARLY_ECON_CANON: ReadonlySet<string> = new Set([
  'golden_joker', 'rocket', 'mail', 'cloud_9', 'to_the_moon', 'delayed_grat', 'trading',
]);

const RED_CARD_EARLY_SURVIVAL_CANON: ReadonlySet<string> = new Set([
  'popcorn', 'jolly', 'mad', 'zany', 'droll', 'crazy',
  'even_steven', 'smiley', 'scholar', 'riff_raff',
]);

function scoreStandardPackCardSpec(c: Pick<Card, 'seal' | 'enhancement' | 'edition'>): number {
  let s = 0;
  if (c.seal === 'blue') s += 100;
  else if (c.seal === 'purple') s += 80;
  else if (c.seal === 'red') s += 75;
  else if (c.seal === 'gold') s += 55;
  if (c.enhancement === 'steel') s += 50;
  else if (c.enhancement === 'glass') s += 45;
  else if (c.enhancement === 'lucky' || c.enhancement === 'mult') s += 20;
  if (c.edition === 'polychrome') s += 60;
  else if (c.edition === 'holographic') s += 35;
  else if (c.edition === 'foil') s += 20;
  return s;
}

export interface CanonicalPackPickDecision {
  readonly action: 'pick' | 'skip';
  readonly entryIndex?: number | undefined;
  readonly targetHandIndices?: readonly number[] | undefined;
  readonly reason: string;
}

export interface CanonicalPackChoiceInput {
  readonly entries: readonly SampledPackEntry[];
  readonly state: GameStateV02;
  /** Optional sampled/visible hand cards for Arcana/Spectral hand-targeting cards. */
  readonly handCards?: readonly Card[] | undefined;
}

function isPlainPackHandCard(c: Card): boolean {
  return c.enhancement === 'none' && c.seal === 'none';
}

/** Pure canonical mirror of `sweep.mjs:pickDeterministicPack` for π₀ pack resolution.
 * Aligned with B1 shared `classifyHandIntent` (anti-level-loop, backed level->uses order),
 * Constellation, Hologram, and Red Card skip rules for Celestial/Buffoon/Standard/Arcana/Spectral. */
export function choosePackPickPi0(input: CanonicalPackChoiceInput): CanonicalPackPickDecision {
  const { entries, state, handCards = [] } = input;
  if (!entries.length) return { action: 'skip', reason: 'Sobre vacío: omitir.' };

  const ownedJokers = factVal(state.observed.jokers) ?? [];
  const ownedCanon = new Set(ownedJokers.map(j => normalizeCanonicalJokerId(j.catalogId)));
  const hasRedCard = ownedCanon.has('red_card');
  const hasConstellation = ownedCanon.has('constellation');
  const hasHologram = ownedCanon.has('hologram');
  const ownsStencil = ownedCanon.has('stencil');
  const ante = factVal(state.observed.nextBlind)?.ante ?? 1;

  const blackHoleIdx = entries.findIndex(e => normalizeCanonicalConsumableId(e.catalogId) === 'c_black_hole');
  if (blackHoleIdx >= 0) {
    return { action: 'pick', entryIndex: blackHoleIdx, reason: 'Agujero negro visible.' };
  }

  // 1. Celestial Pack (all planets) — B1 shared hand-intent classification + Red Card parity with `pickDeterministicPack`.
  if (entries.every(e => e.kind === 'planet')) {
    const intent = classifyHandIntent(state);
    const backedMap = new Map(intent.backed.map(stat => [stat.handId, stat]));
    const rankedMap = new Map(intent.ranked.map(stat => [stat.handId, stat]));
    const scorePlanet = (planetId: string): number => {
      const hId = PLANET_HANDS[planetId];
      if (!hId) return -1;
      const backed = backedMap.get(hId);
      if (backed) {
        return 1_000_000 + backed.level * 10_000 + backed.uses * 100
          + (CELESTIAL_TIE_FAVORED.has(hId) ? 4 : 0);
      }
      const stat = rankedMap.get(hId);
      return (stat ? stat.level * 100 + stat.uses * 10 : 0)
        + (CELESTIAL_TIE_FAVORED.has(hId) ? 4 : 0);
    };

    if (hasRedCard && !hasConstellation) {
      const onBuildSet = new Set(intent.onBuild);
      let bestIdx = -1;
      let bestScore = -1;
      for (let i = 0; i < entries.length; i++) {
        const canon = normalizeCanonicalConsumableId(entries[i]!.catalogId);
        const hId = PLANET_HANDS[canon];
        if (!hId || !onBuildSet.has(hId)) continue;
        const score = scorePlanet(canon);
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) {
        return { action: 'skip', reason: 'Celestial π₀ (Red Card): sin planeta del build, omitir (+3 Mult).' };
      }
      return { action: 'pick', entryIndex: bestIdx, reason: `Celestial π₀: ${entries[bestIdx]!.catalogId}.` };
    }

    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < entries.length; i++) {
      const canon = normalizeCanonicalConsumableId(entries[i]!.catalogId);
      const score = scorePlanet(canon);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return { action: 'pick', entryIndex: bestIdx, reason: `Celestial π₀: ${entries[bestIdx]!.catalogId}.` };
  }

  // 2. Buffoon Pack (all jokers) — allow NEGATIVE jokers even at full slots + Red Card parity.
  if (entries.every(e => e.kind === 'joker')) {
    const limit = factVal(state.observed.resources.jokerSlots) ?? 5;
    let eligible = entries.map((e, idx) => ({ e, idx, canon: normalizeCanonicalJokerId(e.catalogId) }))
      .filter(({ e }) => ownedJokers.length < limit || String(e.edition ?? 'base').toLowerCase() === 'negative');
    if (!eligible.length) {
      return { action: 'skip', reason: 'Buffoon π₀: ranuras de comodín llenas.' };
    }
    if (hasRedCard) {
      eligible = eligible.filter(({ e, canon }) => {
        const ed = String(e.edition ?? 'base').toLowerCase();
        if (ed === 'polychrome' || ed === 'negative') return true;
        if (RED_CARD_TOP_BUFFOON_CANON.has(canon)) return true;
        if (ownsStencil) return false;
        if (ed === 'holographic' || ed === 'holo') return true;
        if (RED_CARD_SOLID_OPEN_SLOT_CANON.has(canon)) return true;
        if (ante <= 5 && RED_CARD_EARLY_ECON_CANON.has(canon)) return true;
        if (ante <= 2 && ownedJokers.length <= 2 && RED_CARD_EARLY_SURVIVAL_CANON.has(canon)) return true;
        return false;
      });
      if (!eligible.length) {
        return { action: 'skip', reason: 'Buffoon π₀ (Red Card): sin comodín que supere +3 Mult, omitir.' };
      }
    }
    const ranked = eligible.map(({ e, idx, canon }) => {
      const pos = HIGH_PRIORITY_BUFFOON_JOKERS.indexOf(canon);
      const score = pos >= 0 ? 1000 - pos : (LOW_PRIORITY_BUFFOON_JOKERS.has(canon) ? -500 : 0);
      const q = quoteShopPrice(state, {
        kind: 'joker',
        catalogId: canon,
        edition: (e.edition as 'base') ?? 'base',
        stickers: e.stickers ?? [],
      });
      const sell = q.sellValue.status === 'known'
        ? q.sellValue.value
        : (ALL_JOKER_FACTS[canon]?.sell ?? Math.max(1, Math.floor((ALL_JOKER_FACTS[canon]?.price ?? 4) / 2)));
      return { idx, canon, score, sell };
    }).sort((a, b) => (b.score - a.score) || (b.sell - a.sell));
    return { action: 'pick', entryIndex: ranked[0]!.idx, reason: `Buffoon π₀: ${ranked[0]!.canon}.` };
  }

  // 3. Standard Pack (all playing cards) — Red Card + Hologram threshold parity.
  if (entries.every(e => e.kind === 'playing_card' && e.card)) {
    const ranked = entries.map((e, idx) => ({ idx, s: scoreStandardPackCardSpec(e.card!) })).sort((a, b) => b.s - a.s);
    const minScore = hasRedCard && !hasHologram ? 95 : 35;
    if (ranked[0]!.s >= minScore) {
      return { action: 'pick', entryIndex: ranked[0]!.idx, reason: `Standard π₀: valor ${ranked[0]!.s}.` };
    }
    return { action: 'skip', reason: 'Standard π₀: sin sello ni mejora prioritaria.' };
  }

  // 4. Arcana / Spectral Packs — Red Card parity with `pickDeterministicPack`.
  const handRanked = handCards.map((c, idx) => ({
    idx,
    rank: PACK_RANK_ORDER[c.rank] ?? 0,
    plain: isPlainPackHandCard(c) ? 1 : 0,
    modScore: scoreStandardPackCardSpec(c),
  }));
  const lowPlain = [...handRanked].sort((a, b) => (b.plain - a.plain) || (a.rank - b.rank));
  const highPlain = [...handRanked].sort((a, b) => (b.plain - a.plain) || (b.rank - a.rank));
  const jokersCount = ownedJokers.length;
  const jokerLimit = factVal(state.observed.resources.jokerSlots) ?? 5;
  const jctx = factVal(state.observed.jokerContext);
  const consFree = (factVal(jctx?.consumableSlots) ?? 2) - (factVal(jctx?.consumables) ?? []).filter(c => c.edition !== 'negative').length;
  const money = factVal(state.observed.money) ?? 0;
  const sellSum = ownedJokers.reduce((s, j) => s + (factVal(j.sellValue) ?? 4), 0);

  const findKey = (key: string): number => entries.findIndex(e => normalizeCanonicalConsumableId(e.catalogId) === key);
  let idx: number;
  if (hasRedCard) {
    if ((idx = findKey('c_soul')) >= 0 && jokersCount < jokerLimit) return { action: 'pick', entryIndex: idx, reason: 'Spectral π₀: The Soul.' };
    if ((idx = findKey('c_immolate')) >= 0) return { action: 'pick', entryIndex: idx, reason: 'Spectral π₀: Immolate.' };
    if ((idx = findKey('c_hermit')) >= 0 && money >= 8) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: The Hermit.' };
    if ((idx = findKey('c_temperance')) >= 0 && jokersCount >= 2 && sellSum >= 8) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: Temperance.' };
    if ((idx = findKey('c_trance')) >= 0 && lowPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [lowPlain[0]!.idx], reason: 'Spectral π₀: Blue Seal.' };
    if ((idx = findKey('c_deja_vu')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [highPlain[0]!.idx], reason: 'Spectral π₀: Red Seal.' };
    if ((idx = findKey('c_cryptid')) >= 0) {
      const bestMod = [...handRanked].sort((a, b) => (b.modScore - a.modScore) || (b.rank - a.rank))[0];
      if (bestMod && bestMod.modScore >= 45) return { action: 'pick', entryIndex: idx, targetHandIndices: [bestMod.idx], reason: 'Spectral π₀: Cryptid.' };
    }
    if ((idx = findKey('c_hanged_man')) >= 0 && lowPlain.length >= 2 && lowPlain[0]!.plain && lowPlain[1]!.plain) {
      return { action: 'pick', entryIndex: idx, targetHandIndices: lowPlain.slice(0, 2).map(x => x.idx), reason: 'Arcana π₀: The Hanged Man.' };
    }
    if ((idx = findKey('c_chariot')) >= 0 && lowPlain.length >= 1 && (ownedCanon.has('steel_joker') || ownedCanon.has('mime') || ownedCanon.has('baron'))) {
      return { action: 'pick', entryIndex: idx, targetHandIndices: [lowPlain[0]!.idx], reason: 'Arcana π₀: The Chariot (Steel).' };
    }
    if ((idx = findKey('c_justice')) >= 0 && highPlain.length >= 1 && ownedCanon.has('glass')) {
      return { action: 'pick', entryIndex: idx, targetHandIndices: [highPlain[0]!.idx], reason: 'Arcana π₀: Justice (Glass).' };
    }
    if ((idx = findKey('c_judgement')) >= 0 && !ownsStencil && ante <= 2 && (jokerLimit - jokersCount) >= 2) {
      return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: Judgement.' };
    }
    return { action: 'skip', reason: 'Arcana/Spectral π₀ (Red Card): omitir (+3 Mult).' };
  }
  if ((idx = findKey('c_soul')) >= 0 && jokersCount < jokerLimit) return { action: 'pick', entryIndex: idx, reason: 'Spectral π₀: The Soul.' };
  if ((idx = findKey('c_immolate')) >= 0) return { action: 'pick', entryIndex: idx, reason: 'Spectral π₀: Immolate.' };
  if ((idx = findKey('c_hermit')) >= 0 && money >= 8) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: The Hermit.' };
  if ((idx = findKey('c_temperance')) >= 0 && jokersCount >= 2) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: Temperance.' };
  if ((idx = findKey('c_judgement')) >= 0 && jokersCount < jokerLimit) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: Judgement.' };
  if ((idx = findKey('c_trance')) >= 0 && lowPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [lowPlain[0]!.idx], reason: 'Spectral π₀: Blue Seal.' };
  if ((idx = findKey('c_deja_vu')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [highPlain[0]!.idx], reason: 'Spectral π₀: Red Seal.' };
  if ((idx = findKey('c_medium')) >= 0 && lowPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [lowPlain[0]!.idx], reason: 'Spectral π₀: Purple Seal.' };
  if ((idx = findKey('c_talisman')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [highPlain[0]!.idx], reason: 'Spectral π₀: Gold Seal.' };
  if ((idx = findKey('c_aura')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [highPlain[0]!.idx], reason: 'Spectral π₀: Aura.' };
  if ((idx = findKey('c_chariot')) >= 0 && lowPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [lowPlain[0]!.idx], reason: 'Arcana π₀: The Chariot.' };
  if ((idx = findKey('c_justice')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [highPlain[0]!.idx], reason: 'Arcana π₀: Justice.' };
  if ((idx = findKey('c_empress')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: highPlain.slice(0, 2).map(x => x.idx), reason: 'Arcana π₀: The Empress.' };
  if ((idx = findKey('c_magician')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: highPlain.slice(0, 2).map(x => x.idx), reason: 'Arcana π₀: The Magician.' };
  if ((idx = findKey('c_heirophant')) >= 0 && highPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: highPlain.slice(0, 2).map(x => x.idx), reason: 'Arcana π₀: The Hierophant.' };
  if ((idx = findKey('c_hanged_man')) >= 0 && lowPlain.length >= 2) return { action: 'pick', entryIndex: idx, targetHandIndices: lowPlain.slice(0, 2).map(x => x.idx), reason: 'Arcana π₀: The Hanged Man.' };
  if ((idx = findKey('c_emperor')) >= 0 && consFree >= 1) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: The Emperor.' };
  if ((idx = findKey('c_high_priestess')) >= 0 && consFree >= 1) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: High Priestess.' };
  if ((idx = findKey('c_devil')) >= 0 && lowPlain.length >= 1) return { action: 'pick', entryIndex: idx, targetHandIndices: [lowPlain[0]!.idx], reason: 'Arcana π₀: The Devil.' };
  if ((idx = findKey('c_wheel_of_fortune')) >= 0 && jokersCount >= 1) return { action: 'pick', entryIndex: idx, reason: 'Arcana π₀: Wheel of Fortune.' };
  return { action: 'skip', reason: 'Arcana/Spectral π₀: sin carta segura aplicable.' };
}

export interface ResolvePackMacroOptions {
  readonly offerId: string;
  readonly choose: number;
  readonly entries: readonly (SampledPackEntry & { readonly counters?: Readonly<Record<string, Fact<number>>> })[];
  readonly handCards?: readonly Card[] | undefined;
  /** Optional explicit CRN / SEARCH_D1 stream (guarantees exact parity with SimWorld & zero leakage). */
  readonly stream?: PoolStream | undefined;
  readonly unlockProfile?: UnlockProfile | undefined;
  readonly grosMichelExtinct?: boolean | undefined;
  /** Fast-path for inner `d = 1` search leaf evaluation (skips full 52-card schema re-validation). */
  readonly skipSchemaValidation?: boolean | undefined;
}

export interface ResolvePackMacroResult {
  readonly ok: boolean;
  readonly state: GameStateV02 | null;
  readonly picks: readonly CanonicalPackPickDecision[];
  readonly hallucinationProcs: number;
  readonly errors: readonly Issue[];
}

/** Pure canonical macro-transition for `open_pack -> resolvePackPi0 -> SHOP` used by `d = 1` search
 * so `H(T(s, open_pack, o))` evaluates post-pack `SHOP` states with full parity against `SimWorld`:
 * - Triggers `Hallucination` on pack open (1-in-2 scaled by `Oops! All 6s`, generates eligible tarot).
 * - Handles `c_immolate` 5-card destruction (`generationCardsDestroyed` + `+$20`), Buffoon `Negative` /
 *   resource modifiers / `Astronomer` repricing, and stochastic Tarots/Spectrals (`c_emperor`,
 *   `c_high_priestess`, `c_judgement`, `c_wheel_of_fortune`, `c_aura`, joker/hand Spectrals). */
export function resolveOpenPackMacroPi0(
  state: GameStateV02,
  options: ResolvePackMacroOptions,
): ResolvePackMacroResult {
  if (state.phase !== 'shop') {
    return {
      ok: false,
      state: null,
      picks: [],
      hallucinationProcs: 0,
      errors: [{ path: '$.phase', code: 'invalid_phase', message: 'resolveOpenPackMacroPi0 requiere fase shop.' }],
    };
  }
  const shop = factVal(state.observed.shop);
  const packOffer = shop?.packOffers?.find(p => p.offerId === options.offerId);
  if (!packOffer) {
    return {
      ok: false,
      state: null,
      picks: [],
      hallucinationProcs: 0,
      errors: [{ path: '$action.offerId', code: 'missing_offer', message: `Oferta de sobre no encontrada: ${options.offerId}.` }],
    };
  }

  const next = cloneStateSharingDeck(state);
  const poolCtx: Shadow22PoolContext = {
    unlockProfile: options.unlockProfile ?? SHADOW22_TARGET_UNLOCK_PROFILE,
    grosMichelExtinct: Boolean(options.grosMichelExtinct),
  };
  const stream = options.stream ?? createPoolStream(
    'shadow22-pack-macro-1',
    canonicalPublicPoolHash(next, poolCtx),
    options.offerId,
    0,
  );

  const price = factVal(packOffer.price) ?? 0;
  const moneyBefore = factVal(next.observed.money) ?? 0;
  next.observed.money = known(moneyBefore - price);
  if (next.observed.shop.status === 'known' && next.observed.shop.value.packOffers) {
    next.observed.shop.value.packOffers = next.observed.shop.value.packOffers.filter(p => p.offerId !== options.offerId);
  }

  // (d) Hallucination trigger on opening a booster pack (exact parity with SimWorld.openBoosterPack)
  let hallucinationProcs = 0;
  const ownedJokers = factVal(next.observed.jokers) ?? [];
  const jctxOpen = factVal(next.observed.jokerContext);
  if (ownedJokers.some(j => normalizeCanonicalJokerId(j.catalogId) === 'hallucination') && jctxOpen?.consumables?.status === 'known') {
    const consSlots = factVal(jctxOpen.consumableSlots) ?? 2;
    const consItems = jctxOpen.consumables.value;
    const existingIds = new Set(consItems.map(c => c.instanceId));
    for (const j of ownedJokers) {
      if (normalizeCanonicalJokerId(j.catalogId) !== 'hallucination') continue;
      if (consItems.filter(c => c.edition !== 'negative').length >= consSlots) break;
      if (rollChance(next, 2, stream)) {
        consItems.push(sampleConsumableEntry(next, 'tarot', poolCtx, stream, existingIds, 'hallucination'));
        hallucinationProcs++;
      }
    }
  }

  const remainingEntries = [...options.entries];
  const remainingHand = (options.handCards ?? []).map(c => structuredClone(c));
  const picks: CanonicalPackPickDecision[] = [];
  const maxPicks = Math.max(1, Math.min(2, options.choose));

  for (let p = 0; p < maxPicks; p++) {
    if (!remainingEntries.length) break;
    const dec = choosePackPickPi0({ entries: remainingEntries, state: next, handCards: remainingHand });
    picks.push(dec);
    if (dec.action === 'skip' || dec.entryIndex === undefined) {
      generationEvent({ state: next, stage: 'skip_pack', cards: [], trace: [], use: () => {} });
      break;
    }
    const [picked] = remainingEntries.splice(dec.entryIndex, 1);
    if (!picked) break;

    if (picked.kind === 'joker') {
      // (b) Buffoon Pack: Negative slot update, resource modifiers, Chaos/Astronomer hooks & counters
      const rawEd = String(picked.edition ?? 'base');
      const ed: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative' =
        rawEd === 'foil' || rawEd === 'holographic' || rawEd === 'polychrome' || rawEd === 'negative' ? rawEd : 'base';
      addJokerToPackState(next, picked.catalogId, ed, stream, picked.counters, `pack:${options.offerId}:${p}`);
    } else if (picked.kind === 'playing_card' && picked.card) {
      if (next.observed.deck.status === 'known' && 'cards' in next.observed.deck.value) {
        const mutDeck = ensureMutableDeck(next);
        const existingDeckIds = new Set(mutDeck.map(c => c.instanceId));
        const cid = nextUniqueId(existingDeckIds, `pack-card-${picked.card.rank}${picked.card.suit}`);
        const newCard: Card = { ...picked.card, instanceId: cid, extraChips: 0 };
        mutDeck.push(newCard);
        generationCardsAdded(next, [newCard], [], () => {});
      }
    } else {
      // (a) + (c) Planet / Tarot / Spectral resolution (including Immolate 5-card destroy + stochastic effects)
      const canon = normalizeCanonicalConsumableId(picked.catalogId);
      const kind = CONSUMABLE_KINDS[canon] ?? (picked.kind === 'planet' ? 'planet' : picked.kind === 'spectral' ? 'spectral' : 'tarot');
      const targetCardIds = (dec.targetHandIndices ?? [])
        .map(ti => remainingHand[ti]?.instanceId)
        .filter((id): id is string => Boolean(id));
      const consObj: Consumable = {
        instanceId: `pack-cons-${options.offerId}-${p}`,
        catalogId: canon,
        kind,
        edition: 'base',
        sellValue: kind === 'spectral' ? 2 : 1,
        ...(kind === 'planet' && PLANET_HANDS[canon] ? { handId: PLANET_HANDS[canon] } : {}),
      };
      applyCanonicalShopConsumable(next, {
        consumable: consObj,
        targetCardIds,
        availableHandCards: remainingHand,
        stream,
        poolContext: poolCtx,
      });
    }
  }

  next.revision += 1;
  if (options.skipSchemaValidation) {
    return { ok: true, state: next, picks, hallucinationProcs, errors: [] };
  }
  const checked = validateCurrentState(next);
  if (!checked.ok) {
    return { ok: false, state: null, picks, hallucinationProcs, errors: checked.errors };
  }
  return { ok: true, state: checked.value, picks, hallucinationProcs, errors: [] };
}

/** Pure deterministic single-step shop transition via rules/* (never mutates `state`). */
export function previewStructuredShopStep(
  state: GameStateV02,
  step: StructuredShopStep,
): ShopTransitionPreview {
  const mutation = { expectedRevision: state.revision, updatedAt: state.updatedAt };
  if (step.kind === 'hold') {
    return { ok: true, state: structuredClone(state), errors: [], legalBasis: 'h2_verified' };
  }
  if (step.kind === 'sell_joker') {
    const res = applyShopAction(state, { type: 'sell', instanceId: step.sellInstanceId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'buy_joker') {
    const owned = state.observed.jokers.status === 'known' ? state.observed.jokers.value : [];
    const instanceId = shopPurchaseInstanceId(step.offerId, owned);
    const res = applyShopAction(state, { type: 'buy', offerId: step.offerId, instanceId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'buy_voucher') {
    const res = applyVoucherPurchase(state, { type: 'buy_voucher', offerId: step.offerId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'open_pack') {
    const res = applyPackAction(state, { type: 'buy_pack', offerId: step.offerId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'buy_playing_card') {
    const res = applyShopPlayingCard(state, { type: 'buy_playing_card', offerId: step.offerId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  return {
    ok: false,
    state: null,
    errors: [{ path: '$step', code: 'unsupported_step', message: `Paso no determinista o sin transición H2 directa: ${step.kind}.` }],
    legalBasis: 'rejected',
  };
}

/** Execute a full pure pre-sell -> sell -> post-sell revalidation -> buy preview for a joker swap. */
export function previewSwapSequence(
  state: GameStateV02,
  sellInstanceId: string,
  offerId: string,
  expectedCatalogId?: string,
  caps: ExecutorCapabilities = {},
): SwapSequencePreview {
  const preSell = validateSwapPreSell(state, sellInstanceId, offerId, caps);
  if (!preSell.ok) {
    return { ok: false, preSell, afterSellState: null, postSell: null, finalState: null, errors: [] };
  }
  const sellRes = previewStructuredShopStep(state, { kind: 'sell_joker', sellInstanceId });
  if (!sellRes.ok || !sellRes.state) {
    return { ok: false, preSell, afterSellState: null, postSell: null, finalState: null, errors: sellRes.errors };
  }
  const postSell = revalidateSwapPostSell(sellRes.state, offerId, expectedCatalogId, caps);
  if (!postSell.ok) {
    return { ok: false, preSell, afterSellState: sellRes.state, postSell, finalState: null, errors: [] };
  }
  const buyRes = previewStructuredShopStep(sellRes.state, { kind: 'buy_joker', offerId });
  return {
    ok: buyRes.ok,
    preSell,
    afterSellState: sellRes.state,
    postSell,
    finalState: buyRes.state,
    errors: buyRes.errors,
  };
}

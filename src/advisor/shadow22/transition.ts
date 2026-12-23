import { applyShopAction, freshJokerInstance, shopPurchaseInstanceId } from '../../rules/shop.js';
import { applyVoucherPurchase } from '../../rules/voucher-shop.js';
import { applyPackAction } from '../../rules/pack-shop.js';
import { applyShopPlayingCard } from '../../rules/shop-playing-card.js';
import { quoteShopPrice } from '../../rules/shop-pricing.js';
import { PLANET_HANDS } from '../../rules/planet.js';
import { levelUp } from '../../rules/random-jokers.js';
import { ALL_JOKER_FACTS } from '../../catalog/all-joker-facts.js';
import { CONSUMABLE_KINDS } from '../../catalog/generation-jokers.js';
import { HAND_BASES } from '../../catalog/initial.js';
import type { Card, HandId } from '../../catalog/initial.js';
import { validateCurrentState } from '../../state/validation.js';
import type { Fact, GameStateV02, Issue, JokerInstance } from '../../state/model.js';
import { revalidateSwapPostSell, validateSwapPreSell } from './actions.js';
import { normalizeCanonicalJokerId } from './contract.js';
import type { ExecutorCapabilities, StructuredShopStep, SwapValidationResult } from './contract.js';
import { normalizeCanonicalConsumableId } from './pool.js';
import type { SampledPackEntry } from './pool.js';

const factVal = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);
const known = <T>(value: T): Fact<T> => ({ status: 'known', source: 'manual', value });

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

/** Canonical pre-blind joker ordering shared by `exitShop` and `SimWorld`:
 * moves `ceremonial` (Ceremonial Dagger) strictly rightmost and avoids `blueprint`/`brainstorm`
 * copying `ceremonial` at blind entry. Pure, never mutates input array. */
export function planPreBlindJokerOrderCanonical(jokers: readonly JokerInstance[]): {
  readonly ordered: JokerInstance[];
  readonly changed: boolean;
} {
  if (jokers.length <= 1) return { ordered: [...jokers], changed: false };
  const idxDagger = jokers.findIndex(j => normalizeCanonicalJokerId(j.catalogId) === 'ceremonial');
  if (idxDagger < 0) return { ordered: [...jokers], changed: false };
  const ordered = [...jokers];
  const [dagger] = ordered.splice(idxDagger, 1);
  ordered.push(dagger!);
  // If Blueprint sits directly to the left of Dagger, swap Blueprint left by 1 when possible.
  const bpIdx = ordered.findIndex(j => normalizeCanonicalJokerId(j.catalogId) === 'blueprint');
  if (bpIdx === ordered.length - 2 && bpIdx > 0) {
    const tmp = ordered[bpIdx - 1]!;
    ordered[bpIdx - 1] = ordered[bpIdx]!;
    ordered[bpIdx] = tmp;
  }
  const changed = ordered.some((j, i) => j.instanceId !== jokers[i]?.instanceId);
  return { ordered, changed };
}

/** Canonical `SHOP -> BLIND_SELECT` exit transition shared by `B(y)` training and `shadow-2.2-dp` search.
 * - Applies pre-blind joker ordering (Ceremonial Dagger protection).
 * - Preserves persistent public state (`anteVoucher` for the current Ante when unredeemed on Small/Big shop,
 *   vouchers, deck, hand levels, resources, blindTags, skipTagTotals, visibleBoss).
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
  const next = structuredClone(state);
  let preBlindReordered = false;

  if (options.applyPreBlindOrder !== false && next.observed.jokers.status === 'known') {
    const ord = planPreBlindJokerOrderCanonical(next.observed.jokers.value);
    if (ord.changed) {
      next.observed.jokers = known(ord.ordered);
      preBlindReordered = true;
    }
  }

  // Persist unredeemed natural Ante voucher across non-boss exits of the same Ante
  // (post-Boss shop already displays the NEW Ante's voucher for `small`; `big` keeps it; `boss` expires it).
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
  } else if (nextBlind && nextBlind.kind === 'boss') {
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
 * Used identically by `resolveOpenPackMacroPi0` (Stage 2.2 d=1) and CRN teacher parity tests. */
export function choosePackPickPi0(input: CanonicalPackChoiceInput): CanonicalPackPickDecision {
  const { entries, state, handCards = [] } = input;
  if (!entries.length) return { action: 'skip', reason: 'Sobre vacío: omitir.' };

  const blackHoleIdx = entries.findIndex(e => normalizeCanonicalConsumableId(e.catalogId) === 'c_black_hole');
  if (blackHoleIdx >= 0) {
    return { action: 'pick', entryIndex: blackHoleIdx, reason: 'Agujero negro visible.' };
  }

  // 1. Celestial Pack (all planets)
  if (entries.every(e => e.kind === 'planet')) {
    const hb = factVal(state.observed.handBases);
    const counts = factVal(state.observed.jokerContext)?.handCounts;
    const allHands = Object.keys(HAND_BASES) as HandId[];
    const rankedHands = allHands
      .map(h => ({
        h,
        level: hb && 'values' in hb ? (factVal(hb.values[h])?.level ?? 1) : 1,
        played: counts ? (factVal(counts[h]) ?? 0) : 0,
      }))
      .sort((a, b) => (b.level - a.level) || (b.played - a.played));

    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < entries.length; i++) {
      const canon = normalizeCanonicalConsumableId(entries[i]!.catalogId);
      const hId = PLANET_HANDS[canon];
      const rankPos = rankedHands.findIndex(x => x.h === hId);
      const info = rankPos >= 0 ? rankedHands[rankPos]! : null;
      const score = (info ? info.level * 10 + info.played * 3 : 0)
        + (rankPos === 0 ? 50 : 0)
        + (hId && CELESTIAL_TIE_FAVORED.has(hId) ? 4 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return { action: 'pick', entryIndex: bestIdx, reason: `Celestial π₀: ${entries[bestIdx]!.catalogId}.` };
  }

  // 2. Buffoon Pack (all jokers)
  if (entries.every(e => e.kind === 'joker')) {
    const jokers = factVal(state.observed.jokers) ?? [];
    const limit = factVal(state.observed.resources.jokerSlots) ?? 5;
    if (jokers.length >= limit) {
      return { action: 'skip', reason: 'Buffoon π₀: ranuras de comodín llenas.' };
    }
    const ranked = entries.map((e, idx) => {
      const canon = normalizeCanonicalJokerId(e.catalogId);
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

  // 3. Standard Pack (all playing cards)
  if (entries.every(e => e.kind === 'playing_card' && e.card)) {
    const scoreStd = (c: NonNullable<SampledPackEntry['card']>): number => {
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
    };
    const ranked = entries.map((e, idx) => ({ idx, s: scoreStd(e.card!) })).sort((a, b) => b.s - a.s);
    if (ranked[0]!.s >= 35) {
      return { action: 'pick', entryIndex: ranked[0]!.idx, reason: `Standard π₀: valor ${ranked[0]!.s}.` };
    }
    return { action: 'skip', reason: 'Standard π₀: sin sello ni mejora prioritaria.' };
  }

  // 4. Arcana / Spectral Packs
  const handRanked = handCards.map((c, idx) => ({
    idx,
    rank: PACK_RANK_ORDER[c.rank] ?? 0,
    plain: isPlainPackHandCard(c) ? 1 : 0,
  }));
  const lowPlain = [...handRanked].sort((a, b) => (b.plain - a.plain) || (a.rank - b.rank));
  const highPlain = [...handRanked].sort((a, b) => (b.plain - a.plain) || (b.rank - a.rank));
  const jokersCount = (factVal(state.observed.jokers) ?? []).length;
  const jokerLimit = factVal(state.observed.resources.jokerSlots) ?? 5;
  const jctx = factVal(state.observed.jokerContext);
  const consFree = (factVal(jctx?.consumableSlots) ?? 2) - (factVal(jctx?.consumables) ?? []).filter(c => c.edition !== 'negative').length;
  const money = factVal(state.observed.money) ?? 0;

  const findKey = (key: string): number => entries.findIndex(e => normalizeCanonicalConsumableId(e.catalogId) === key);
  let idx: number;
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
  readonly entries: readonly SampledPackEntry[];
  readonly handCards?: readonly Card[] | undefined;
}

export interface ResolvePackMacroResult {
  readonly ok: boolean;
  readonly state: GameStateV02 | null;
  readonly picks: readonly CanonicalPackPickDecision[];
  readonly errors: readonly Issue[];
}

/** Pure canonical macro-transition for `open_pack -> resolvePackPi0 -> SHOP` used by `d = 1` search
 * so `H(T(s, open_pack, o))` evaluates post-pack `SHOP` states with the exact same π₀ pack policy
 * as the CRN teacher (`sim-run.mjs` / `generate-crn-dataset.mjs`). */
export function resolveOpenPackMacroPi0(
  state: GameStateV02,
  options: ResolvePackMacroOptions,
): ResolvePackMacroResult {
  if (state.phase !== 'shop') {
    return {
      ok: false,
      state: null,
      picks: [],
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
      errors: [{ path: '$action.offerId', code: 'missing_offer', message: `Oferta de sobre no encontrada: ${options.offerId}.` }],
    };
  }
  const next = structuredClone(state);
  const price = factVal(packOffer.price) ?? 0;
  const moneyBefore = factVal(next.observed.money) ?? 0;
  next.observed.money = known(moneyBefore - price);
  if (next.observed.shop.status === 'known' && next.observed.shop.value.packOffers) {
    next.observed.shop.value.packOffers = next.observed.shop.value.packOffers.filter(p => p.offerId !== options.offerId);
  }

  const remainingEntries = [...options.entries];
  const remainingHand = [...(options.handCards ?? [])];
  const picks: CanonicalPackPickDecision[] = [];
  const maxPicks = Math.max(1, Math.min(2, options.choose));

  for (let p = 0; p < maxPicks; p++) {
    if (!remainingEntries.length) break;
    const dec = choosePackPickPi0({ entries: remainingEntries, state: next, handCards: remainingHand });
    picks.push(dec);
    if (dec.action === 'skip' || dec.entryIndex === undefined) {
      // Skipping a booster pack triggers Red Card (+3 Mult)
      if (next.observed.jokers.status === 'known') {
        for (const j of next.observed.jokers.value) {
          if (normalizeCanonicalJokerId(j.catalogId) === 'red_card' && j.counters.mult?.status === 'known') {
            j.counters.mult = known(j.counters.mult.value + 3);
          }
        }
      }
      break;
    }
    const [picked] = remainingEntries.splice(dec.entryIndex, 1);
    if (!picked) break;

    if (picked.kind === 'planet') {
      const canon = normalizeCanonicalConsumableId(picked.catalogId);
      const hId = PLANET_HANDS[canon];
      if (hId) levelUp(next, hId);
      // Constellation +X0.1 per planet used
      if (next.observed.jokers.status === 'known') {
        for (const j of next.observed.jokers.value) {
          if (normalizeCanonicalJokerId(j.catalogId) === 'constellation' && j.counters.x100?.status === 'known') {
            j.counters.x100 = known(j.counters.x100.value + 10);
          }
        }
      }
      const jctx = factVal(next.observed.jokerContext);
      if (jctx?.planetsUsed?.status === 'known' && !jctx.planetsUsed.value.includes(canon)) {
        jctx.planetsUsed.value.push(canon);
      }
    } else if (picked.kind === 'joker') {
      const canon = normalizeCanonicalJokerId(picked.catalogId);
      if (next.observed.jokers.status === 'known') {
        const instId = shopPurchaseInstanceId(`pack:${options.offerId}:${p}`, next.observed.jokers.value);
        const created = freshJokerInstance(canon, instId, (picked.edition as 'base') ?? 'base', next);
        next.observed.jokers.value.push(created);
      }
    } else if (picked.kind === 'playing_card' && picked.card) {
      if (next.observed.deck.status === 'known' && 'cards' in next.observed.deck.value) {
        const cid = `pack-card-${next.revision}-${p}-${picked.card.rank}${picked.card.suit}`;
        next.observed.deck.value.cards.push({ ...picked.card, instanceId: cid, extraChips: 0 });
      }
      if (next.observed.jokers.status === 'known') {
        for (const j of next.observed.jokers.value) {
          if (normalizeCanonicalJokerId(j.catalogId) === 'hologram' && j.counters.x100?.status === 'known') {
            j.counters.x100 = known(j.counters.x100.value + 25);
          }
        }
      }
    } else {
      const canon = normalizeCanonicalConsumableId(picked.catalogId);
      const isTarot = CONSUMABLE_KINDS[canon] === 'tarot';
      const jctx = factVal(next.observed.jokerContext);
      if (isTarot && jctx?.tarotsUsed?.status === 'known') {
        jctx.tarotsUsed = known(jctx.tarotsUsed.value + 1);
      }
      if (canon === 'c_black_hole') {
        for (const hId of Object.keys(HAND_BASES) as HandId[]) levelUp(next, hId);
      } else if (canon === 'c_hermit') {
        const m = factVal(next.observed.money) ?? 0;
        next.observed.money = known(m + Math.max(0, Math.min(20, m)));
      } else if (canon === 'c_temperance') {
        const m = factVal(next.observed.money) ?? 0;
        const sellSum = (factVal(next.observed.jokers) ?? []).reduce((s, j) => s + (factVal(j.sellValue) ?? 0), 0);
        next.observed.money = known(m + Math.min(50, sellSum));
      } else if (canon === 'c_immolate') {
        const m = factVal(next.observed.money) ?? 0;
        next.observed.money = known(m + 20);
      } else if (dec.targetHandIndices?.length && next.observed.deck.status === 'known' && 'cards' in next.observed.deck.value) {
        const deckCards = next.observed.deck.value.cards;
        const targets = dec.targetHandIndices
          .map(ti => remainingHand[ti])
          .filter((c): c is Card => Boolean(c));
        for (const tCard of targets) {
          const dIdx = deckCards.findIndex((dc: Card) => dc.instanceId === tCard.instanceId);
          if (dIdx < 0) continue;
          if (canon === 'c_hanged_man') {
            deckCards.splice(dIdx, 1);
            const hIdx = remainingHand.findIndex(hc => hc.instanceId === tCard.instanceId);
            if (hIdx >= 0) remainingHand.splice(hIdx, 1);
          }
          else if (canon === 'c_chariot') deckCards[dIdx]!.enhancement = 'steel';
          else if (canon === 'c_justice') deckCards[dIdx]!.enhancement = 'glass';
          else if (canon === 'c_empress') deckCards[dIdx]!.enhancement = 'mult';
          else if (canon === 'c_magician') deckCards[dIdx]!.enhancement = 'lucky';
          else if (canon === 'c_heirophant') deckCards[dIdx]!.enhancement = 'bonus';
          else if (canon === 'c_devil') deckCards[dIdx]!.enhancement = 'gold';
          else if (canon === 'c_trance') deckCards[dIdx]!.seal = 'blue';
          else if (canon === 'c_deja_vu') deckCards[dIdx]!.seal = 'red';
          else if (canon === 'c_medium') deckCards[dIdx]!.seal = 'purple';
          else if (canon === 'c_talisman') deckCards[dIdx]!.seal = 'gold';
        }
      }
    }
  }

  next.revision += 1;
  const checked = validateCurrentState(next);
  if (!checked.ok) {
    return { ok: false, state: null, picks, errors: checked.errors };
  }
  return { ok: true, state: checked.value, picks, errors: [] };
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

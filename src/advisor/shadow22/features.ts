import { ALL_JOKER_FACTS } from '../../catalog/all-joker-facts.js';
import { blindRequirement, SUIT_DEBUFF_BOSSES } from '../../catalog/blinds.js';
import { interestCap } from '../../catalog/economy-vouchers.js';
import { HAND_BASES } from '../../catalog/initial.js';
import type { Card, HandId } from '../../catalog/initial.js';
import { PLANET_HANDS } from '../../rules/planet.js';
import { createNewRun } from '../../run/start.js';
import { summarizeDeckCards } from '../../state/deck-material.js';
import type { Fact, GameStateV02, JokerInstance } from '../../state/model.js';
import { estimatePartialRunScore } from '../partial-score-proxy.js';
import {
  ECON_JOKERS,
  TIER2_SCALING_JOKERS,
  TIER3_XMULT_JOKERS,
  UNMODELED_ACTIVE_ECON_JOKERS,
} from '../shop-fallback.js';
import { normalizeCanonicalJokerId } from './contract.js';
import type { PublicDecisionState, PublicJokerEntry } from './public-decision-state.js';

export const SHADOW22_FEATURE_SCHEMA = 'shadow22-features-2' as const;

export const SHOP_ONLY_FEATURE_KEYS = [
  'shopRemainingStepsNorm',
  'shopAffordabilityRatio',
  'shopRerollCapacity',
  'shopBestJokerOfferPotential',
  'shopBestPackOrVoucherPotential',
  'shopConsumableOfferCountNorm',
] as const;

export const SHADOW22_FEATURE_KEYS = [
  // 1. Phase, blind & multi-ante horizon (10)
  'isShopPhase',
  'anteNorm',
  'anteSqNorm',
  'roundsRemainingNorm',
  'blindProgressInAnte',
  'logNextBlindTarget',
  'logBossTarget',
  'handsPerRoundNorm',
  'discardsPerRoundNorm',
  'handSizeNorm',
  // 2. Authoritative boss threat & compatibility (5)
  'bossTargetMultNorm',
  'bossResourceTax',
  'bossSuitDebuffExposure',
  'bossFaceDebuffExposure',
  'bossCounterPenalty',
  // 3. Audited scoring power & horizon gap (10)
  'logScoreToNextBlind',
  'logScoreToBoss',
  'logScoreToNextAnteBoss',
  'logScoreToAnte8Boss',
  'deficitNextBlind',
  'deficitCurrentBoss',
  'activeChipsLog',
  'activeFlatMultLog',
  'activeXMultLog2',
  'oneHandClearRatio',
  // 4. Roster structure, scalers & key mechanical synergies (17)
  'jokerFillRatio',
  'freeJokerSlotsNorm',
  'activeXMultCountNorm',
  'dormantXMultCountNorm',
  'decayingJokerRatio',
  'scalingPotentialHorizon',
  'flatScalingHorizon',
  'scalerCurrentAccumLog',
  'flashCardSynergy',
  'supernovaSynergy',
  'baseballSynergy',
  'baronSynergy',
  'runnerSynergy',
  'ancientSynergy',
  'copierSynergy',
  'copierFragility',
  'jokerOrderEfficiency',
  // 5. Deck composition & hand development (7)
  'deckSizeDeltaNorm',
  'deckEnhancedRatio',
  'deckSteelGlassPower',
  'deckSuitConcentration',
  'deckRankConcentration',
  'topHandLevelNorm',
  'topHandPlayedConcentration',
  // 6. Economy, interest, vouchers & persistent consumables (9)
  'moneyNorm',
  'interestEarnedNorm',
  'interestCapDeficitNorm',
  'excessCashOverCapNorm',
  'debtPressure',
  'econEnginePower',
  'voucherPowerNorm',
  'anteVoucherValue',
  'consumableTrayUtility',
  // 7. Shop-only features (strictly 0.0 when phase === 'EXIT') (6)
  ...SHOP_ONLY_FEATURE_KEYS,
] as const;

export type Shadow22FeatureKey = (typeof SHADOW22_FEATURE_KEYS)[number];
export type Shadow22FeatureMap = Record<Shadow22FeatureKey, number>;

export const BASELINE_SIMPLE_FEATURE_KEYS: readonly Shadow22FeatureKey[] = Object.freeze([
  'isShopPhase',
  'anteNorm',
  'blindProgressInAnte',
  'moneyNorm',
  'handsPerRoundNorm',
  'discardsPerRoundNorm',
  'handSizeNorm',
  'jokerFillRatio',
]);

const HAND_ORDER = Object.keys(HAND_BASES) as HandId[];
const SUIT_BY_INDEX: readonly Card['suit'][] = ['S', 'H', 'D', 'C'];
const DECAYING_SET = new Set(['popcorn', 'ice_cream', 'selzer', 'gros_michel', 'turtle_bean']);
/** Jokers whose observed `x100` counter resets after the round/boss blind (never permanent multi-Ante xMult). */
const TRANSIENT_RESET_XMULT_SET = new Set(['campfire', 'hit_the_road']);
/** Jokers whose `x100` counter must never feed permanent `scalerCurrentAccumLog`. */
const EXCLUDE_ACCUM_X100_SET = new Set(['ramen', 'campfire', 'hit_the_road']);
/** Board engines that actively generate Tarots or enhanced cards (unlocking Vampire scaling even before deck enhancements accumulate). */
const TAROT_OR_ENHANCE_ENGINE_SET = new Set([
  'midas_mask', 'marble', 'cartomancer', 'vagabond', 'hallucination', '8_ball', 'superposition',
]);
const FACE_RELIANT_SET = new Set([
  'photograph', 'scary_face', 'smiley', 'sock_and_buskin',
  'baron', 'triboulet', 'midas_mask', 'business', 'reserved_parking',
]);
const SLOT_PLUS_MULT_SET = new Set([
  'joker', 'half_joker', 'abstract_joker', 'gros_michel', 'popcorn', 'mystic_summit',
  'misprint', 'jolly', 'mad', 'zany', 'crazy', 'droll', 'supernova', 'fortune_teller',
  'green_joker', 'ride_the_bus', 'red_card', 'trousers', 'flash', 'bootstraps',
  'swashbuckler', 'erosion', 'ceremonial',
]);
const SLOT_XMULT_SET = new Set([
  'cavendish', 'stencil', 'card_sharp', 'blackboard', 'ramen', 'acrobat',
  'duo', 'trio', 'family', 'order', 'tribe', 'throwback', 'constellation',
  'steel_joker', 'drivers_license', 'hologram', 'vampire', 'campfire', 'obelisk',
  'lucky_cat', 'glass', 'hit_the_road', 'caino', 'yorick', 'flower_pot',
  'seeing_double', 'madness', 'loyalty_card',
]);
const INSTANT_TAROTS = new Set([
  'c_high_priestess', 'c_emperor', 'c_hermit',
  'c_wheel_of_fortune', 'c_temperance', 'c_judgement',
]);
const HIGH_VALUE_VOUCHERS: Readonly<Record<string, number>> = Object.freeze({
  v_grabber: 1.0,
  v_nacho_tong: 1.0,
  v_antimatter: 1.2,
  v_paint_brush: 0.9,
  v_palette: 0.9,
  v_wasteful: 0.7,
  v_recyclomancy: 0.7,
  v_seed_money: 0.85,
  v_money_tree: 0.85,
  v_overstock_norm: 0.8,
  v_overstock_plus: 0.8,
  v_clearance_sale: 0.75,
  v_liquidation: 0.85,
  v_reroll_surplus: 0.7,
  v_reroll_glut: 0.75,
  v_telescope: 0.85,
  v_observatory: 0.95,
  v_crystal_ball: 0.5,
  v_directors_cut: 0.55,
  v_retcon: 0.65,
  v_hieroglyph: 0.5,
  v_petroglyph: 0.45,
  v_tarot_merchant: 0.35,
  v_tarot_tycoon: 0.4,
  v_planet_merchant: 0.45,
  v_planet_tycoon: 0.5,
  v_hone: 0.4,
  v_glow_up: 0.5,
  v_omen_globe: 0.4,
  v_blank: 0.15,
  v_magic_trick: 0.15,
  v_illusion: 0.25,
});

const known = <T>(value: T): Fact<T> => ({ status: 'known', source: 'manual', value });
const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));

function canonicalInSet(id: string, set: ReadonlySet<string>): boolean {
  const norm = normalizeCanonicalJokerId(id);
  if (set.has(norm)) return true;
  if (norm === 'trousers' && set.has('spare_trousers')) return true;
  if (norm === 'caino' && set.has('canio')) return true;
  return false;
}

let SYNTHETIC_BASE_TEMPLATE: GameStateV02 | null = null;

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val);
    }
  }
  return obj;
}

function getSyntheticBaseTemplate(): GameStateV02 {
  if (SYNTHETIC_BASE_TEMPLATE) return SYNTHETIC_BASE_TEMPLATE;
  const base = createNewRun({
    runId: 'shadow22-public-synth',
    updatedAt: '2026-01-01T00:00:00Z',
    deckId: 'blue',
    profileConfirmed: true,
  });
  if (!base.ok) throw new Error('Failed to create synthetic base state.');
  SYNTHETIC_BASE_TEMPLATE = deepFreeze(base.value);
  return SYNTHETIC_BASE_TEMPLATE;
}

/** Reconstruct a strictly ID-free synthetic `GameStateV02` from `PublicDecisionState` so we can
 * reuse audited `estimatePartialRunScore` with zero dependence on external IDs or metadata. */
function buildSyntheticStateForProxy(pub: PublicDecisionState): GameStateV02 {
  const tmpl = getSyntheticBaseTemplate();
  const state: GameStateV02 = {
    ...tmpl,
    observed: { ...tmpl.observed },
  };

  state.observed.deckId = known(pub.deckId);
  state.observed.stakeId = known(pub.stakeId);
  state.observed.money = known(pub.money);
  state.observed.resources = {
    handsPerRound: known(pub.resources.handsPerRound),
    discardsPerRound: known(pub.resources.discardsPerRound),
    handSize: known(pub.resources.handSize),
    jokerSlots: known(pub.resources.jokerSlots),
  };

  state.observed.nextBlind = known({
    ante: pub.ante,
    kind: pub.nextBlindKind,
    bossId: known(pub.nextBlindKind === 'boss' ? pub.bossId : 'none'),
    target: known(pub.nextBlindTarget),
    reward: known(pub.nextBlindKind === 'small' ? 3 : pub.nextBlindKind === 'big' ? 4 : pub.ante === 8 ? 8 : 5),
  });
  state.observed.visibleBoss = known({
    ante: pub.ante,
    kind: 'boss',
    bossId: known(pub.bossId),
    target: known(pub.bossTarget),
    reward: known(pub.ante === 8 ? 8 : 5),
  });

  const jokers: JokerInstance[] = pub.jokers.map((j, idx) => ({
    instanceId: `j:${idx}`,
    catalogId: j.catalogId,
    edition: known(j.edition),
    stickers: known([...j.stickers] as ('eternal' | 'perishable' | 'rental')[]),
    sellValue: known(j.sellValue),
    counters: Object.fromEntries(
      Object.entries(j.counters).map(([ck, val]) => [
        ck,
        val !== null ? known(val) : ({ status: 'unknown' as const, reason: 'contador público no observado' }),
      ]),
    ),
  }));
  state.observed.jokers = known(jokers);

  const handValues = {} as Record<HandId, Fact<{ level: number; chips: number; mult: number }>>;
  const handCounts = {} as Record<HandId, Fact<number>>;
  for (const hId of HAND_ORDER) {
    const h = pub.hands[hId];
    handValues[hId] = known({ level: h.level, chips: h.chips, mult: h.mult });
    handCounts[hId] = known(h.played);
  }
  state.observed.handBases = known({ values: handValues });

  state.observed.jokerContext = known({
    consumables: known(pub.consumables.map((c, idx) => ({
      instanceId: `c:${idx}`,
      catalogId: c.catalogId,
      kind: c.kind,
      edition: c.edition,
      sellValue: c.sellValue,
      ...(c.kind === 'planet' && PLANET_HANDS[c.catalogId] ? { handId: PLANET_HANDS[c.catalogId] } : {}),
    }))),
    consumableSlots: known(pub.resources.consumableSlots),
    tags: known([...pub.history.pendingTags]),
    blindsSkipped: known(pub.history.blindsSkipped),
    startingDeckSize: known(pub.history.startingDeckSize),
    tarotsUsed: known(pub.history.tarotsUsed),
    planetsUsed: known(Array.from({ length: pub.history.planetsUsedCount }, (_, i) => `p:${i}`)),
    handCounts,
    roundHandCounts: Object.fromEntries(HAND_ORDER.map(h => [h, known(0)])) as Record<HandId, Fact<number>>,
    rerollCost: known(pub.shop?.rerollCost ?? 5),
    freeRerolls: known(pub.shop?.freeRerolls ?? 0),
    ...(pub.history.grosMichelExtinct ? { grosMichelExtinct: known(true) } : {}),
  });

  state.observed.outOfScope = known({
    vouchers: [...pub.vouchers],
    consumables: [],
    pendingTags: [...pub.history.pendingTags],
    otherModifiers: [],
    spectralEffects: [],
  });

  if (pub.deck) {
    state.observed.deck = known({
      cards: pub.deck.map((c, idx) => ({
        instanceId: `d:${idx}`,
        rank: c.rank,
        suit: c.suit,
        enhancement: c.enhancement,
        edition: c.edition,
        seal: c.seal,
        extraChips: c.extraChips,
      })),
    });
  } else {
    state.observed.deck = { status: 'unknown', reason: 'mazo no observado' };
  }

  return state;
}

function estimateSingleCopyablePower(
  j: PublicJokerEntry,
  pub: PublicDecisionState,
  uncommonCount: number,
  topHandPlayed: number,
): number {
  const id = j.catalogId;
  const fact = ALL_JOKER_FACTS[id];
  if (!fact || !fact.blueprint) return 0;
  let score = 0;
  const x100 = TRANSIENT_RESET_XMULT_SET.has(id) ? null : (j.counters.x100 ?? null);
  if (x100 !== null && x100 > 100) score = Math.max(score, Math.log2(x100 / 100) * 3.0);
  if (id === 'cavendish' || id === 'blackboard' || id === 'card_sharp' || id === 'family') score = Math.max(score, 4.5);
  else if (id === 'photograph' || id === 'triboulet' || id === 'baron' || id === 'ancient' || id === 'bloodstone') score = Math.max(score, 3.6);
  else if (id === 'trio' || id === 'order' || id === 'acrobat' || id === 'drivers_license') score = Math.max(score, 3.8);
  else if (id === 'duo' || id === 'tribe' || id === 'seeing_double') score = Math.max(score, 2.8);
  else if (id === 'baseball' && uncommonCount > 0) score = Math.max(score, uncommonCount * Math.log2(1.5) * 2.5);
  else if (id === 'hanging_chad' || id === 'sock_and_buskin' || id === 'mime' || id === 'hack') score = Math.max(score, 3.2);
  else if (id === 'steel_joker') {
    const steels = (pub.deck ?? []).filter(c => c.enhancement === 'steel').length;
    if (steels > 0) score = Math.max(score, Math.log2(1 + 0.2 * steels) * 3.0);
  } else if (id === 'supernova') {
    score = Math.max(score, Math.log1p(topHandPlayed) * 0.9);
  } else if (id === 'fortune_teller') {
    score = Math.max(score, Math.log1p(pub.history.tarotsUsed) * 0.9);
  } else if (id === 'green_joker') {
    score = Math.max(score, Math.log1p(j.counters.greenMult ?? 0) * 0.9);
  } else if (j.counters.mult !== undefined && j.counters.mult !== null && j.counters.mult > 0) {
    score = Math.max(score, Math.log1p(j.counters.mult) * 0.85);
  } else if (j.counters.chips !== undefined && j.counters.chips !== null && j.counters.chips > 0) {
    score = Math.max(score, Math.log1p(j.counters.chips) * 0.45);
  } else if (SLOT_PLUS_MULT_SET.has(id)) {
    score = Math.max(score, 1.4);
  }
  return score;
}

interface DeckScalerContext {
  readonly deckKnown: boolean;
  readonly deckTotal: number;
  readonly enhancedCount: number;
  readonly enhancedRatio: number;
  readonly steelCount: number;
  readonly luckyCount: number;
  readonly glassCount: number;
  readonly effectiveFaceCount: number;
  readonly hasTarotEngine: boolean;
  readonly hasMidas: boolean;
  readonly hasOops: boolean;
  readonly discardsPerRound: number;
}

/** True when a conditional deck-dependent xMult joker has ZERO deck/board prerequisite (pure dead slot at X1.0). */
function hasUnmetDeckXMultPrerequisite(id: string, ctx: DeckScalerContext): boolean {
  if (!ctx.deckKnown) return false; // H1: never assume 0 when deck is unknown
  switch (id) {
    case 'vampire': return ctx.enhancedCount === 0 && !ctx.hasTarotEngine;
    case 'steel_joker': return ctx.steelCount === 0;
    case 'lucky_cat': return ctx.luckyCount === 0;
    case 'glass': return ctx.glassCount === 0;
    case 'drivers_license': return ctx.enhancedCount === 0;
    case 'caino': return ctx.effectiveFaceCount === 0;
    default: return false;
  }
}

/** Multiplicative (`xMult`) scaler growth potential per future round (strictly independent of transient cash
 * and gated on real deck/board prerequisites so 0-prerequisite conditional scalers never get phantom credit). */
function xMultScalerGrowthRatePerRound(id: string, ctx: DeckScalerContext): number {
  switch (id) {
    case 'constellation': return 1.15;
    case 'hologram': return 1.10;
    case 'yorick': return ctx.discardsPerRound > 0 ? 1.05 : 0;
    case 'caino': {
      if (ctx.deckKnown && ctx.effectiveFaceCount === 0) return 0;
      return 0.85 * clamp(ctx.effectiveFaceCount / 8, 0.2, 1.0);
    }
    case 'vampire': {
      if (ctx.deckKnown && ctx.enhancedCount === 0 && !ctx.hasTarotEngine) return 0;
      const enhPart = ctx.enhancedCount > 0
        ? (clamp(ctx.enhancedCount / 10, 0.10, 1.0) * 0.85 + Math.min(0.4, ctx.enhancedRatio) * 1.0)
        : 0;
      const enginePart = ctx.hasMidas ? 0.65 : ctx.hasTarotEngine ? 0.25 : 0;
      return Math.min(1.25, enhPart + enginePart);
    }
    case 'madness': return 0.50;
    case 'steel_joker': {
      if (ctx.deckKnown && ctx.steelCount === 0) return 0;
      return Math.min(0.25, 0.08 * ctx.steelCount) + 1.1 * Math.min(0.3, ctx.steelCount / Math.max(1, ctx.deckTotal));
    }
    case 'obelisk': return 0.35;
    case 'campfire': return 0.35; // Intrinsic rate without money coupling (avoids $2 phantom jumps)
    case 'lucky_cat': {
      if (ctx.deckKnown && ctx.luckyCount === 0) return 0;
      const base = Math.min(0.30, 0.08 * ctx.luckyCount) + 1.1 * Math.min(0.3, ctx.luckyCount / Math.max(1, ctx.deckTotal));
      return (ctx.hasOops ? 1.5 : 1.0) * base;
    }
    case 'glass': {
      if (ctx.deckKnown && ctx.glassCount === 0) return 0;
      return Math.min(0.30, 0.10 * ctx.glassCount) + 1.0 * Math.min(0.25, ctx.glassCount / Math.max(1, ctx.deckTotal));
    }
    default: return 0;
  }
}

/** Additive (`+Mult` / `+Chips`) scaler growth potential per future round (excludes pure economy jokers like `rocket` and money coupling). */
function flatScalerGrowthRatePerRound(
  id: string,
  topHandConcentration: number,
): number {
  switch (id) {
    case 'supernova': return 0.85 * (0.4 + 0.6 * topHandConcentration);
    case 'green_joker': return 0.60;
    case 'ride_the_bus': return 0.60;
    case 'trousers': return 0.60;
    case 'flash': return 0.55; // Intrinsic rate without money coupling (liquidity lives in `flashCardSynergy`)
    case 'fortune_teller': return 0.50;
    case 'wee': return 0.50;
    case 'red_card': return 0.45;
    case 'runner': return 0.45;
    case 'ceremonial': return 0.40;
    case 'castle': return 0.40;
    case 'square': return 0.35;
    default: return 0;
  }
}

/** Extract the closed 64-feature H1 map strictly from `PublicDecisionState` (B8). */
export function extractShadow22Features(pub: PublicDecisionState): Shadow22FeatureMap {
  const synthState = buildSyntheticStateForProxy(pub);
  const proxy = estimatePartialRunScore(synthState, {
    calibrated: true,
    strictObservedCounters: true,
    shopCal2B: true,
  });

  // Separate transient reset xMult (Campfire / Hit the Road) from multi-Ante permanent build power.
  // Only recomputed on the ~3% of shops where Campfire/Hit the Road currently has x100 > 100.
  const hasActiveTransientXMult = pub.jokers.some(
    j => TRANSIENT_RESET_XMULT_SET.has(j.catalogId) && (j.counters.x100 ?? 100) > 100,
  );
  const permProxy = hasActiveTransientXMult
    ? estimatePartialRunScore(
        buildSyntheticStateForProxy({
          ...pub,
          jokers: pub.jokers.map(j =>
            TRANSIENT_RESET_XMULT_SET.has(j.catalogId)
              ? { ...j, counters: { ...j.counters, x100: 100 } }
              : j,
          ),
        }),
        { calibrated: true, strictObservedCounters: true, shopCal2B: true },
      )
    : proxy;

  const isShopPhase = pub.phase === 'SHOP' ? 1 : 0;
  const ante = clamp(pub.ante, 1, 8);
  const anteNorm = (ante - 1) / 7;
  const anteSqNorm = anteNorm * anteNorm;
  const blindsLeftInAnte = pub.nextBlindKind === 'small' ? 3 : pub.nextBlindKind === 'big' ? 2 : 1;
  const roundsRemaining = (8 - ante) * 3 + blindsLeftInAnte;
  const roundsRemainingNorm = clamp(roundsRemaining / 24, 0, 1);
  // Strict future scaling/shop opportunities after the upcoming blind (0.0 on Ante 8 Boss!)
  const futureRoundsNorm = clamp(Math.max(0, roundsRemaining - 1) / 23, 0, 1);
  const blindProgressInAnte = pub.nextBlindKind === 'boss' ? 1 : pub.nextBlindKind === 'big' ? 0.5 : 0;

  const logNextBlindTarget = clamp(Math.log10(Math.max(100, pub.nextBlindTarget)) / 6, 0, 1.5);
  const logBossTarget = clamp(Math.log10(Math.max(100, pub.bossTarget)) / 6, 0, 1.5);
  const handsPerRoundNorm = clamp(pub.resources.handsPerRound / 6, 0, 2);
  const discardsPerRoundNorm = clamp(pub.resources.discardsPerRound / 5, 0, 2);
  const handSizeNorm = clamp((pub.resources.handSize - 5) / 5, 0, 2);

  // Deck summary (strictly from sorted multiset)
  const deckCards: Card[] | null = pub.deck
    ? pub.deck.map((c, idx) => ({ ...c, instanceId: `d:${idx}` }))
    : null;
  const deckMat = deckCards ? summarizeDeckCards(deckCards) : null;
  const deckTotal = deckMat?.full.total ?? 52;
  const nonStoneTotal = Math.max(1, deckTotal - (deckMat?.full.enhancements.stone ?? 0));

  const jokers = pub.jokers;
  const hasJoker = (id: string) => jokers.some(j => j.catalogId === id);
  const hasChicot = hasJoker('chicot');
  const hasSmeared = hasJoker('smeared');
  const hasPareidolia = hasJoker('pareidolia');
  const hasBlackboard = hasJoker('blackboard');

  // Authoritative boss features (read directly from `pub.bossId`)
  const smallBaseReq = blindRequirement(ante, 'small', 'none', 'blue', 'white');
  const smallBase = smallBaseReq.ok ? smallBaseReq.target : 300;
  const bossTargetMultNorm = clamp((pub.bossTarget / Math.max(1, smallBase)) / 6, 0, 1.5);

  const bossTaxMap: Readonly<Record<string, number>> = {
    the_needle: 1.0,
    the_flint: 0.85,
    the_water: 0.70,
    the_wall: 0.65,
    violet_vessel: 0.80,
    crimson_heart: 0.65,
    amber_acorn: 0.55,
    verdant_leaf: 0.60,
    cerulean_bell: 0.55,
    the_arm: 0.55,
    the_eye: 0.50,
    the_mouth: 0.50,
    the_manacle: 0.50,
    the_hook: 0.45,
    the_pillar: 0.45,
    the_serpent: 0.40,
    the_tooth: 0.35,
    the_ox: 0.35,
    the_house: 0.35,
    the_fish: 0.30,
    the_mark: 0.30,
    the_wheel: 0.25,
    the_psychic: 0.25,
  };
  const bossResourceTax = hasChicot ? 0 : (bossTaxMap[pub.bossId] ?? 0);

  const debuffedSuit = !hasChicot ? SUIT_DEBUFF_BOSSES[pub.bossId] : undefined;
  let bossSuitDebuffExposure = 0;
  if (debuffedSuit && pub.deck && pub.deck.length > 0) {
    let debCount = 0;
    for (const c of pub.deck) {
      if (c.enhancement === 'stone') continue;
      if (c.enhancement === 'wild') { debCount++; continue; }
      if (hasSmeared) {
        const darkBoss = debuffedSuit === 'S' || debuffedSuit === 'C';
        const darkCard = c.suit === 'S' || c.suit === 'C';
        if (darkBoss === darkCard) debCount++;
      } else if (c.suit === debuffedSuit) {
        debCount++;
      }
    }
    bossSuitDebuffExposure = clamp(debCount / pub.deck.length, 0, 1);
  } else if (debuffedSuit) {
    bossSuitDebuffExposure = hasSmeared ? 0.5 : 0.25;
  }

  let bossFaceDebuffExposure = 0;
  if (pub.bossId === 'the_plant' && !hasChicot) {
    const faceRatio = hasPareidolia ? 1.0 : ((deckMat?.full.faces ?? 12) / Math.max(1, deckTotal));
    const faceJokerCount = jokers.filter(j => FACE_RELIANT_SET.has(j.catalogId)).length;
    bossFaceDebuffExposure = clamp(faceRatio + 0.35 * faceJokerCount, 0, 1.5);
  }

  let bossCounterPenalty = proxy.composition.bossCounterPenalty;
  if (!hasChicot) {
    if (pub.bossId === 'the_plant' && jokers.some(j => FACE_RELIANT_SET.has(j.catalogId))) {
      bossCounterPenalty = Math.max(bossCounterPenalty, 1.0);
    } else if (pub.bossId === 'the_eye' && hasJoker('card_sharp')) {
      bossCounterPenalty = Math.max(bossCounterPenalty, 0.8);
    } else if (pub.bossId === 'the_hook' && hasJoker('baron')) {
      bossCounterPenalty = Math.max(bossCounterPenalty, 0.5);
    } else if ((pub.bossId === 'the_house' || pub.bossId === 'the_fish') && hasBlackboard) {
      bossCounterPenalty = Math.max(bossCounterPenalty, 0.35);
    } else if (pub.bossId === 'the_serpent' && hasJoker('baron')) {
      // Serpent actually helps Baron by growing hand size
      bossCounterPenalty = Math.max(0, bossCounterPenalty - 0.15);
    }
  } else {
    bossCounterPenalty = 0;
  }

  // Audited scoring power & horizon gaps:
  // - Current-Ante features use `proxy` (includes active Campfire / Hit the Road x100).
  // - Multi-Ante / permanent features use `permProxy` (Campfire / Hit the Road reset to X1.0).
  const nextAnteReq = ante < 8 ? blindRequirement(ante + 1, 'boss', 'the_house', 'blue', 'white') : null;
  const nextAnteBossTarget = nextAnteReq?.ok ? nextAnteReq.target : pub.bossTarget;
  const logScoreToNextBlind = clamp(proxy.logScoreToNextBlind, -2.5, 3.0);
  const logScoreToBoss = clamp(proxy.logScoreToBoss, -2.5, 3.0);
  const logScoreToNextAnteBoss = clamp(
    Math.log10(Math.max(1, permProxy.roundScoreEstimate) / Math.max(1, nextAnteBossTarget)),
    -3.0,
    3.0,
  );
  const logScoreToAnte8Boss = clamp(
    Math.log10(Math.max(1, permProxy.roundScoreEstimate) / 100000),
    -4.0,
    2.5,
  );
  const deficitNextBlind = clamp(Math.max(0, -proxy.logScoreToNextBlind), 0, 2.5);
  const deficitCurrentBoss = clamp(Math.max(0, -proxy.logScoreToBoss), 0, 2.5);
  const activeChipsLog = clamp(Math.log1p(Math.max(0, proxy.composition.activeChips)) / 6, 0, 1.8);
  const activeFlatMultLog = clamp(Math.log1p(Math.max(0, proxy.composition.activeFlatMult)) / 5, 0, 1.8);
  const activeXMultLog2 = clamp(Math.log2(Math.max(1, permProxy.composition.activeXMultProduct)) / 5, 0, 2.5);
  const oneHandClearRatio = clamp(
    Math.log10(Math.max(1, proxy.perHandScore) / Math.max(1, pub.nextBlindTarget)),
    -2.5,
    2.5,
  );

  // Hand levels & play concentration
  let maxHandLevel = 1;
  let totalHandsPlayed = 0;
  let topHandPlayed = 0;
  for (const hId of HAND_ORDER) {
    const h = pub.hands[hId];
    if (h.level > maxHandLevel) maxHandLevel = h.level;
    totalHandsPlayed += h.played;
    if (h.played > topHandPlayed) topHandPlayed = h.played;
  }
  const topHandLevelNorm = clamp((maxHandLevel - 1) / 10, 0, 1.5);
  const topHandPlayedConcentration = totalHandsPlayed > 0 ? clamp(topHandPlayed / totalHandsPlayed, 0, 1) : 0;

  // Deck composition features
  const deckSizeDeltaNorm = clamp((deckTotal - 52) / 20, -1, 1.5);
  let enhancedCount = 0;
  let steelCount = 0;
  let glassCount = 0;
  let luckyCount = 0;
  let goldCardCount = 0;
  let blueSealCount = 0;
  let redSealCount = 0;
  let purpleSealCount = 0;
  let kingsCount = 0;
  let steelKingsCount = 0;
  let faceCount = 12;
  if (deckMat) {
    for (const [enh, n] of Object.entries(deckMat.full.enhancements)) {
      if (enh !== 'none') enhancedCount += n;
    }
    steelCount = deckMat.full.enhancements.steel ?? 0;
    glassCount = deckMat.full.enhancements.glass ?? 0;
    luckyCount = deckMat.full.enhancements.lucky ?? 0;
    goldCardCount = deckMat.full.enhancements.gold ?? 0;
    blueSealCount = deckMat.full.seals.blue ?? 0;
    redSealCount = deckMat.full.seals.red ?? 0;
    purpleSealCount = deckMat.full.seals.purple ?? 0;
    kingsCount = deckMat.full.ranks.K ?? 0;
    steelKingsCount = deckMat.full.steelKings ?? 0;
    faceCount = deckMat.full.faces;
  }
  const deckEnhancedRatio = clamp(enhancedCount / Math.max(1, deckTotal), 0, 1);
  const effectiveFaceCount = hasPareidolia ? nonStoneTotal : faceCount;
  const hasMidas = hasJoker('midas_mask');
  const hasTarotEngine = hasMidas
    || purpleSealCount > 0
    || jokers.some(j => TAROT_OR_ENHANCE_ENGINE_SET.has(j.catalogId));
  const deckScalerCtx: DeckScalerContext = {
    deckKnown: deckMat !== null,
    deckTotal,
    enhancedCount,
    enhancedRatio: deckEnhancedRatio,
    steelCount,
    luckyCount,
    glassCount,
    effectiveFaceCount,
    hasTarotEngine,
    hasMidas,
    hasOops: hasJoker('oops'),
    discardsPerRound: pub.resources.discardsPerRound,
  };
  const deckSteelGlassPower = clamp(
    (2.0 * steelCount + 1.5 * glassCount + 1.2 * blueSealCount + 1.0 * redSealCount) / Math.max(10, deckTotal),
    0,
    1.5,
  );
  const suitCounts = deckMat ? [deckMat.full.suits.S, deckMat.full.suits.H, deckMat.full.suits.D, deckMat.full.suits.C] : [13, 13, 13, 13];
  const maxSuit = Math.max(...suitCounts);
  // Laplace-smoothed excess over uniform (0.0 on 52-card deck AND 0.0 after +1 random Standard Pack card; rises with Suit Tarots / thinning)
  const deckSuitConcentration = clamp(Math.max(0, (maxSuit - 1) / nonStoneTotal - 0.25) / 0.75, 0, 1);
  const sortedRanks = deckMat ? Object.values(deckMat.full.ranks).sort((a, b) => b - a) : [4, 4];
  const deckRankConcentration = clamp(
    Math.max(0, ((sortedRanks[0] ?? 4) + (sortedRanks[1] ?? 4) - 2) / nonStoneTotal - (2 / 13)) / (11 / 13),
    0,
    1,
  );

  // Roster structure & general scaler signals (permanent xMult counts exclude transient Campfire/Hit the Road
  // and dormantXMultCount excludes conditional deck-dependent xMult jokers whose deck prerequisite is 0).
  const jokerLimit = Math.max(1, pub.resources.jokerSlots);
  const jokerFillRatio = clamp(jokers.length / jokerLimit, 0, 1.5);
  const freeJokerSlotsNorm = clamp(Math.max(0, jokerLimit - jokers.length) / 3, 0, 2);
  const activeXMultCountNorm = clamp(permProxy.composition.activeXMultCount / 3, 0, 2);
  let unmetPrerequisiteDormantCount = 0;
  for (const j of jokers) {
    const x100 = j.counters.x100 ?? 100;
    if (x100 <= 101 && hasUnmetDeckXMultPrerequisite(j.catalogId, deckScalerCtx)) {
      unmetPrerequisiteDormantCount++;
    }
  }
  const effectiveDormantXMultCount = Math.max(0, permProxy.composition.dormantXMultCount - unmetPrerequisiteDormantCount);
  const dormantXMultCountNorm = clamp(effectiveDormantXMultCount / 2, 0, 2);
  const decayingCount = jokers.filter(j => DECAYING_SET.has(j.catalogId)).length;
  const decayingJokerRatio = jokers.length > 0 ? decayingCount / jokers.length : 0;

  const capDollars = 5 * interestCap(pub.vouchers);
  const rerollBase = Math.max(0, 5 - 2 * ['v_reroll_surplus', 'v_reroll_glut'].filter(v => pub.vouchers.includes(v)).length);
  const effRerollCost = pub.shop ? pub.shop.rerollCost : rerollBase;

  let xMultScalingSum = 0;
  let flatScalingSum = 0;
  let scalerAccumRaw = 0;
  for (const j of jokers) {
    const xRate = xMultScalerGrowthRatePerRound(j.catalogId, deckScalerCtx);
    if (xRate > 0) xMultScalingSum += xRate * futureRoundsNorm;
    const fRate = flatScalerGrowthRatePerRound(j.catalogId, topHandPlayedConcentration);
    if (fRate > 0) flatScalingSum += fRate * futureRoundsNorm;
    if (j.counters.x100 !== undefined && j.counters.x100 !== null && j.counters.x100 > 100 && !EXCLUDE_ACCUM_X100_SET.has(j.catalogId)) {
      scalerAccumRaw += (j.counters.x100 - 100) * 0.35;
    }
    if (j.counters.mult !== undefined && j.counters.mult !== null && j.counters.mult > 0 && !DECAYING_SET.has(j.catalogId)) {
      scalerAccumRaw += j.counters.mult;
    }
    if (j.counters.greenMult !== undefined && j.counters.greenMult !== null && j.counters.greenMult > 0) {
      scalerAccumRaw += j.counters.greenMult;
    }
    if (j.counters.chips !== undefined && j.counters.chips !== null && j.counters.chips > 0 && !DECAYING_SET.has(j.catalogId)) {
      scalerAccumRaw += j.counters.chips / 8;
    }
    if (j.catalogId === 'supernova') scalerAccumRaw += topHandPlayed;
    if (j.catalogId === 'fortune_teller') scalerAccumRaw += pub.history.tarotsUsed;
  }
  const scalingPotentialHorizon = clamp(xMultScalingSum / 2.0, 0, 2.5);
  const flatScalingHorizon = clamp(flatScalingSum / 2.0, 0, 2.5);
  const scalerCurrentAccumLog = clamp(Math.log1p(Math.max(0, scalerAccumRaw)) / 5, 0, 2.0);

  // Key specific mechanical synergies required by Etapa 2.2a
  // 1. Flash Card: accumulated +Mult + reroll liquidity + reroll discounts
  let flashCardSynergy = 0;
  const flashJokers = jokers.filter(j => j.catalogId === 'flash');
  if (flashJokers.length > 0) {
    const flashMult = flashJokers.reduce((s, j) => s + (j.counters.mult ?? 0), 0);
    const rerollFuel = clamp(Math.max(0, pub.money - capDollars * 0.5) / Math.max(1, effRerollCost), 0, 6) / 6;
    const discountBoost = (pub.vouchers.includes('v_reroll_surplus') ? 0.25 : 0)
      + (pub.vouchers.includes('v_reroll_glut') ? 0.25 : 0)
      + (hasJoker('chaos') ? 0.2 : 0);
    flashCardSynergy = clamp(
      Math.log1p(flashMult) / 4 + (0.6 * rerollFuel + discountBoost) * roundsRemainingNorm,
      0,
      2.0,
    );
  }

  // 2. Supernova: top played hand frequency & concentration
  let supernovaSynergy = 0;
  const superCount = jokers.filter(j => j.catalogId === 'supernova').length;
  if (superCount > 0) {
    supernovaSynergy = clamp(
      superCount * (Math.log1p(topHandPlayed) / 3.5) * (0.45 + 0.55 * topHandPlayedConcentration)
      + superCount * 0.35 * topHandPlayedConcentration * roundsRemainingNorm,
      0,
      2.0,
    );
  }

  // 3. Baseball Card: exact multiplicative exponent from effective Uncommon jokers
  let baseballSynergy = 0;
  const baseballCount = jokers.filter(j => j.catalogId === 'baseball').length;
  const uncommonCount = jokers.filter(j => j.catalogId !== 'baseball' && ALL_JOKER_FACTS[j.catalogId]?.rarity === 2).length;
  if (baseballCount > 0) {
    const copierExtra = jokers.filter(j => j.catalogId === 'blueprint' || j.catalogId === 'brainstorm').length;
    const effectiveBaseballs = baseballCount + (uncommonCount >= 2 ? copierExtra * 0.5 : 0);
    baseballSynergy = clamp((effectiveBaseballs * uncommonCount * Math.log2(1.5)) / 3.0, 0, 2.0);
  }

  // 4. Baron: real Kings density + handSize retention + Steel Kings + Mime + Plant exposure
  let baronSynergy = 0;
  const baronCount = jokers.filter(j => j.catalogId === 'baron').length;
  if (baronCount > 0) {
    const kingRatio = kingsCount / Math.max(1, deckTotal);
    const expectedHeldKings = kingRatio * Math.max(1, pub.resources.handSize - 1);
    const mimeFactor = hasJoker('mime') ? 1.65 : 1.0;
    const steelBonus = 1 + 0.4 * (steelKingsCount / Math.max(1, kingsCount || 4));
    const plantFactor = (pub.bossId === 'the_plant' && !hasChicot) ? 0.1 : 1.0;
    baronSynergy = clamp((baronCount * expectedHeldKings * mimeFactor * steelBonus * plantFactor) / 2.5, 0, 2.0);
  }

  // 5. Runner: current accumulated chips + Straight viability
  let runnerSynergy = 0;
  const runnerJokers = jokers.filter(j => j.catalogId === 'runner');
  if (runnerJokers.length > 0) {
    const runnerChips = runnerJokers.reduce((s, j) => s + (j.counters.chips ?? 0), 0);
    const straightEnablers = (hasJoker('shortcut') ? 0.45 : 0) + (hasJoker('four_fingers') ? 0.30 : 0);
    const straightHistory = clamp(pub.hands.straight.played / 8, 0, 0.35);
    const drawSupport = clamp((pub.resources.discardsPerRound + Math.max(0, pub.resources.handSize - 7)) / 6, 0, 0.45);
    const straightViability = clamp(0.20 + straightEnablers + straightHistory + drawSupport, 0, 1.2);
    runnerSynergy = clamp(
      Math.log1p(runnerChips) / 5.2 + 0.55 * straightViability * roundsRemainingNorm,
      0,
      2.0,
    );
  }

  // 6. Ancient Joker: exact target suit density in observed deck + blind & Blackboard compatibility (NO aggregate!)
  let ancientSynergy = 0;
  const ancientJokers = jokers.filter(j => j.catalogId === 'ancient');
  if (ancientJokers.length > 0) {
    let ancSum = 0;
    for (const aj of ancientJokers) {
      const suitIdx = aj.counters.suit;
      const targetSuit: Card['suit'] | null = (suitIdx !== null && suitIdx !== undefined && suitIdx >= 0 && suitIdx <= 3)
        ? SUIT_BY_INDEX[suitIdx]!
        : null;
      let targetDensity = 0.25;
      if (targetSuit && pub.deck && pub.deck.length > 0) {
        let matchCount = 0;
        for (const c of pub.deck) {
          if (c.enhancement === 'stone') continue;
          if (c.enhancement === 'wild') { matchCount++; continue; }
          if (hasSmeared) {
            const darkT = targetSuit === 'S' || targetSuit === 'C';
            const darkC = c.suit === 'S' || c.suit === 'C';
            if (darkT === darkC) matchCount++;
          } else if (c.suit === targetSuit) {
            matchCount++;
          }
        }
        targetDensity = matchCount / pub.deck.length;
      }
      let compat = 1.0;
      if (targetSuit && debuffedSuit) {
        const sameDebuffed = hasSmeared
          ? ((debuffedSuit === 'S' || debuffedSuit === 'C') === (targetSuit === 'S' || targetSuit === 'C'))
          : (debuffedSuit === targetSuit);
        if (sameDebuffed) compat *= 0.1;
      }
      if (targetSuit && hasBlackboard && (targetSuit === 'H' || targetSuit === 'D')) {
        // Explicit Blackboard anti-synergy (e.g. r052:p096 Diamond Ancient + Blackboard)
        compat *= 0.45;
      }
      if (hasJoker('four_fingers') || hasJoker('smeared')) compat *= 1.2;
      ancSum += clamp(targetDensity * 4.0, 0, 1.8) * compat;
    }
    ancientSynergy = clamp(ancSum, 0, 2.0);
  }

  // 7. Blueprint / Brainstorm: best copyable target + fragility if broken
  const copierCount = jokers.filter(j => j.catalogId === 'blueprint' || j.catalogId === 'brainstorm').length;
  const copyPowers = jokers
    .filter(j => j.catalogId !== 'blueprint' && j.catalogId !== 'brainstorm')
    .map(j => estimateSingleCopyablePower(j, pub, uncommonCount, topHandPlayed))
    .sort((a, b) => b - a);
  const bestCopyPower = copyPowers[0] ?? 0;
  const strongTargets = copyPowers.filter(p => p >= 2.2).length;
  const copierSynergy = copierCount > 0 ? clamp((copierCount * bestCopyPower) / 5.0, 0, 2.0) : 0;
  const copierFragility = copierCount > 0 && strongTargets <= 1 ? clamp(copierCount * 0.5, 0, 1.0) : 0;

  // 8. Left-to-right joker order efficiency (+Mult left of slot xMult)
  let orderViolations = 0;
  let seenSlotXMult = false;
  for (const j of jokers) {
    if (SLOT_XMULT_SET.has(j.catalogId) || j.edition === 'polychrome') {
      seenSlotXMult = true;
    } else if (seenSlotXMult && (SLOT_PLUS_MULT_SET.has(j.catalogId) || j.edition === 'holographic')) {
      orderViolations++;
    }
  }
  const jokerOrderEfficiency = jokers.length > 1 ? clamp(1 - 0.35 * orderViolations, 0, 1) : 1;

  // Economy, interest, vouchers & persistent consumables
  const moneyNorm = clamp(pub.money / 50, -0.4, 2.5);
  const isFinalBoss = ante === 8 && pub.nextBlindKind === 'boss';
  const interestSteps = isFinalBoss
    ? 0
    : Math.min(Math.floor(capDollars / 5), Math.max(0, Math.floor(pub.money / 5)));
  const interestEarnedNorm = clamp(interestSteps / 10, 0, 2.0);
  const effectiveReserve = (isFinalBoss && !hasJoker('bull') && !hasJoker('bootstraps'))
    ? 0
    : capDollars;
  const interestCapDeficitNorm = effectiveReserve > 0
    ? clamp(Math.max(0, effectiveReserve - pub.money) / 25, 0, 1)
    : 0;
  const excessCashOverCapNorm = clamp(Math.max(0, pub.money - effectiveReserve) / 40, 0, 2.0);
  const creditLim = jokers.reduce((s, j) => s + (j.catalogId === 'credit_card' ? 20 : 0), 0);
  const debtPressure = creditLim > 0 && pub.money < 0
    ? clamp(-pub.money / creditLim, 0, 1)
    : (pub.money < 5 ? 0.2 : 0);

  let econPerRound = 0;
  for (const j of jokers) {
    if (j.catalogId === 'golden_joker') econPerRound += 4;
    else if (j.catalogId === 'rocket') econPerRound += (j.counters.dollars ?? 1) + 1.2;
    else if (j.catalogId === 'cloud_9') econPerRound += (deckMat?.full.ranks['9'] ?? 4);
    else if (j.catalogId === 'to_the_moon') econPerRound += Math.min(5, interestSteps);
    else if (j.catalogId === 'mail') econPerRound += 5;
    else if (j.catalogId === 'delayed_grat') econPerRound += Math.max(0, pub.resources.discardsPerRound * 1.5);
    else if (j.catalogId === 'todo_list' || j.catalogId === 'business' || j.catalogId === 'reserved_parking' || j.catalogId === 'faceless') econPerRound += 3.5;
    else if (j.catalogId === 'trading' || j.catalogId === 'midas_mask' || j.catalogId === 'egg' || j.catalogId === 'gift' || j.catalogId === 'satellite') econPerRound += 3.0;
  }
  econPerRound += Math.min(4, goldCardCount * 0.6);
  // Strictly 0.0 on Ante 8 Boss (zero future shops remain)
  const econEnginePower = clamp((econPerRound * futureRoundsNorm) / 10, 0, 2.0);

  const voucherWeighted = pub.vouchers.reduce((s, vk) => s + (HIGH_VALUE_VOUCHERS[vk] ?? 0.3), 0);
  const voucherPowerNorm = clamp(voucherWeighted / 4.0, 0, 2.0);

  const anteVoucherValue = pub.anteVoucher
    ? clamp(
        (HIGH_VALUE_VOUCHERS[pub.anteVoucher.catalogId] ?? 0.3)
        * (pub.money + creditLim >= pub.anteVoucher.price ? 1.0 : 0.45)
        * (0.35 + 0.65 * roundsRemainingNorm),
        0,
        1.5,
      )
    : 0;

  let consUtil = 0;
  const hasObservatory = pub.vouchers.includes('v_observatory');
  for (const c of pub.consumables) {
    if (c.kind === 'planet') consUtil += hasObservatory ? 0.85 : 0.5;
    else if (c.catalogId === 'c_hermit' || c.catalogId === 'c_temperance') consUtil += 0.9;
    else if (INSTANT_TAROTS.has(c.catalogId)) consUtil += 0.6;
    else consUtil += 0.35;
  }
  const consumableTrayUtility = clamp(consUtil / 2.5, 0, 2.0);

  // Group 7: Shop-only features (STRICTLY 0.0 when phase === 'EXIT')
  let shopRemainingStepsNorm = 0;
  let shopAffordabilityRatio = 0;
  let shopRerollCapacity = 0;
  let shopBestJokerOfferPotential = 0;
  let shopBestPackOrVoucherPotential = 0;
  let shopConsumableOfferCountNorm = 0;

  if (isShopPhase === 1 && pub.shop) {
    const buyBudget = pub.money + creditLim;
    const minSellVal = jokers.length > 0 ? Math.min(...jokers.map(j => j.sellValue)) : 0;
    const swapBudget = buyBudget + (jokers.length >= jokerLimit ? minSellVal : 0);

    shopRemainingStepsNorm = clamp(pub.shop.remainingShopSteps / 10, 0, 1);
    shopAffordabilityRatio = clamp(Math.max(0, buyBudget) / 20, 0, 2.5);
    shopRerollCapacity = clamp(
      (pub.shop.freeRerolls + Math.max(0, (buyBudget - effectiveReserve * 0.8) / Math.max(1, pub.shop.rerollCost))) / 5,
      0,
      2.0,
    );

    let bestJokerPot = 0;
    let affordableConsOffers = 0;
    for (const o of pub.shop.cardOffers) {
      if (o.kind === 'joker') {
        const canBuy = o.price <= (jokers.length < jokerLimit || o.edition === 'negative' ? buyBudget : swapBudget);
        if (!canBuy) continue;
        const normOfferId = normalizeCanonicalJokerId(o.catalogId);
        const unmetPrereq = hasUnmetDeckXMultPrerequisite(normOfferId, deckScalerCtx);
        let pot = 0.25;
        if (!unmetPrereq && canonicalInSet(o.catalogId, TIER3_XMULT_JOKERS)) pot = 0.95;
        else if (!unmetPrereq && canonicalInSet(o.catalogId, TIER2_SCALING_JOKERS)) pot = 0.65 + 0.45 * roundsRemainingNorm;
        else if (canonicalInSet(o.catalogId, ECON_JOKERS) || canonicalInSet(o.catalogId, UNMODELED_ACTIVE_ECON_JOKERS)) pot = 0.45 + 0.35 * roundsRemainingNorm;
        if (o.edition === 'polychrome') pot += 0.45;
        else if (o.edition === 'holographic') pot += 0.25;
        else if (o.edition === 'foil') pot += 0.15;
        else if (o.edition === 'negative') pot += 0.40;
        if (o.couponed) pot += 0.2;
        if (jokers.length < jokerLimit) pot += 0.2;
        if (pot > bestJokerPot) bestJokerPot = pot;
      } else if (o.kind === 'consumable' && o.price <= buyBudget) {
        if (PLANET_HANDS[o.catalogId] || INSTANT_TAROTS.has(o.catalogId)) {
          affordableConsOffers++;
        }
      }
    }
    shopBestJokerOfferPotential = clamp(bestJokerPot, 0, 2.0);
    shopConsumableOfferCountNorm = clamp(affordableConsOffers / 3, 0, 1.5);

    let bestPV = 0;
    for (const vo of pub.shop.voucherOffers) {
      if (vo.price <= buyBudget) {
        const vv = (HIGH_VALUE_VOUCHERS[vo.catalogId] ?? 0.3) * (0.4 + 0.6 * roundsRemainingNorm);
        if (vv > bestPV) bestPV = vv;
      }
    }
    for (const po of pub.shop.packOffers) {
      if (po.price <= buyBudget) {
        const fam = po.catalogId.split('-')[0] ?? '';
        const sizeBoost = po.catalogId.includes('mega') ? 0.25 : po.catalogId.includes('jumbo') ? 0.12 : 0;
        let pv = 0.45 + sizeBoost;
        if (fam === 'buffoon') pv = jokers.length < jokerLimit ? 0.95 + sizeBoost : 0.05;
        else if (fam === 'celestial') pv = (hasJoker('constellation') || pub.vouchers.includes('v_telescope') ? 0.85 : 0.60) + sizeBoost;
        else if (fam === 'arcana') pv = (hasJoker('fortune_teller') ? 0.75 : 0.55) + sizeBoost;
        else if (fam === 'standard') pv = (hasJoker('hologram') ? 0.85 : 0.35) + sizeBoost;
        else if (fam === 'spectral') pv = (ante <= 5 ? 0.55 : 0.30) + sizeBoost;
        if (po.price === 0) pv += 0.25;
        if (pv > bestPV) bestPV = pv;
      }
    }
    shopBestPackOrVoucherPotential = clamp(bestPV, 0, 1.8);
  }

  const out: Shadow22FeatureMap = {
    isShopPhase,
    anteNorm,
    anteSqNorm,
    roundsRemainingNorm,
    blindProgressInAnte,
    logNextBlindTarget,
    logBossTarget,
    handsPerRoundNorm,
    discardsPerRoundNorm,
    handSizeNorm,
    bossTargetMultNorm,
    bossResourceTax,
    bossSuitDebuffExposure,
    bossFaceDebuffExposure,
    bossCounterPenalty,
    logScoreToNextBlind,
    logScoreToBoss,
    logScoreToNextAnteBoss,
    logScoreToAnte8Boss,
    deficitNextBlind,
    deficitCurrentBoss,
    activeChipsLog,
    activeFlatMultLog,
    activeXMultLog2,
    oneHandClearRatio,
    jokerFillRatio,
    freeJokerSlotsNorm,
    activeXMultCountNorm,
    dormantXMultCountNorm,
    decayingJokerRatio,
    scalingPotentialHorizon,
    flatScalingHorizon,
    scalerCurrentAccumLog,
    flashCardSynergy,
    supernovaSynergy,
    baseballSynergy,
    baronSynergy,
    runnerSynergy,
    ancientSynergy,
    copierSynergy,
    copierFragility,
    jokerOrderEfficiency,
    deckSizeDeltaNorm,
    deckEnhancedRatio,
    deckSteelGlassPower,
    deckSuitConcentration,
    deckRankConcentration,
    topHandLevelNorm,
    topHandPlayedConcentration,
    moneyNorm,
    interestEarnedNorm,
    interestCapDeficitNorm,
    excessCashOverCapNorm,
    debtPressure,
    econEnginePower,
    voucherPowerNorm,
    anteVoucherValue,
    consumableTrayUtility,
    shopRemainingStepsNorm,
    shopAffordabilityRatio,
    shopRerollCapacity,
    shopBestJokerOfferPotential,
    shopBestPackOrVoucherPotential,
    shopConsumableOfferCountNorm,
  };

  for (const key of SHADOW22_FEATURE_KEYS) {
    if (!Number.isFinite(out[key])) out[key] = 0;
  }
  return out;
}

/** Extract a packed numeric feature vector strictly aligned with `SHADOW22_FEATURE_KEYS`. */
export function extractShadow22FeatureVector(pub: PublicDecisionState): number[] {
  const map = extractShadow22Features(pub);
  const vec = new Array<number>(SHADOW22_FEATURE_KEYS.length);
  for (let i = 0; i < SHADOW22_FEATURE_KEYS.length; i++) {
    vec[i] = map[SHADOW22_FEATURE_KEYS[i]!];
  }
  return vec;
}

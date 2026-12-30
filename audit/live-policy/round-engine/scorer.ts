/** Per-context compiled in-memory hand scorer for P1 (EFHIII + normalized visible fallback).
 * Zero calls to Advisor's strict `scoreHand()` in live mode; zero RNG; zero global mutable state. */
import { ALL_JOKER_FACTS } from '../../../dist/src/catalog/all-joker-facts.js';
import { cardChips as catalogCardChips, HAND_BASES, RANKS } from '../../../dist/src/catalog/initial.js';
import type { Card as CatalogCard } from '../../../dist/src/catalog/initial.js';
import { HAND_LEVEL_DELTAS } from '../../../dist/src/rules/random-jokers.js';
import { classifyHand } from '../../../dist/src/rules/scoring.js';
import { Hand } from '../../../dist/src/reference/vendor/efhiii-sim.js';
import { ALL_HAND_IDS } from './contract.ts';
import type {
  CardSpec,
  Edition,
  Enhancement,
  HandId,
  Rank,
  RoundInput,
  Seal,
  Suit,
  VisibleJoker,
} from './contract.ts';
import { effectiveKnownJokers, isHandCategoryAllowed, matchesSuit, usesUnorderedJokerBelief } from './legal-actions.ts';

export type ScoreKind = 'exact' | 'floor' | 'estimate';
export type ScoreEngineKind = 'efhiii' | 'visible-fallback' | 'boss-disallowed';

export interface ScoredPlayRow {
  readonly rowIndex: number;
  readonly indices: readonly number[];
  readonly scoringIndices: readonly number[];
  readonly fillerIndices: readonly number[];
  readonly heldVisibleIndices: readonly number[];
  readonly handId: HandId;
  readonly allowed: boolean;
  readonly chips: number;
  readonly mult: number;
  readonly score: number;
  readonly moneyDelta: number;
  readonly scoreKind: ScoreKind;
  readonly engine: ScoreEngineKind;
  readonly breaksHalf: boolean;
  readonly triggersSquare: boolean;
  readonly triggersFace: boolean;
  readonly scoredEnhancedCount: number;
  readonly playedGlass: number;
  readonly heldBlueSeals: number;
  readonly heldGoldCards: number;
  readonly heldSteelCount: number;
  readonly heldBaronKings: number;
  readonly heldMoonQueens: number;
  readonly playedKey: string;
}

export interface CompiledScorer {
  readonly hasEfhiii: boolean;
  readonly limitations: readonly string[];
  readonly evaluateSelection: (
    indices: readonly number[],
    rowIndex: number,
    options?: { readonly hiddenHeldPad?: number; readonly forceNoHeldBonus?: boolean },
  ) => ScoredPlayRow | null;
}

interface EfhiiiHandRuntime {
  randomMode: number;
  cards: number[][];
  cardsInHand: number[][];
  actualCardsInHand: number[][];
  typeOfHand: number;
  involvedCards: number[][];
  earnedMoney: number;
  compileJokers(): void;
  compileJokerOrder(): void;
  compileCards(): void;
  simulate(): unknown[];
}

const EFHIII_CATEGORIES: readonly HandId[] = [
  'flush_five', 'flush_house', 'five_kind', 'straight_flush', 'four_kind',
  'full_house', 'flush', 'straight', 'three_kind', 'two_pair', 'pair', 'high_card',
];

const EFHIII_SUITS: Readonly<Record<Suit, number>> = { H: 0, C: 1, D: 2, S: 3 };
const EFHIII_EDITIONS: Readonly<Record<Edition, number>> = {
  base: 0, foil: 1, holographic: 2, polychrome: 3, negative: 4,
};
const EFHIII_ENHANCEMENTS: Readonly<Record<Enhancement, number>> = {
  none: 0, bonus: 1, mult: 2, wild: 3, glass: 4, steel: 5, stone: 6, gold: 7, lucky: 8,
};
const EFHIII_SEALS: Readonly<Record<Seal, number>> = {
  none: 0, gold: 1, red: 2, blue: 3, purple: 4,
};

const PASSIVE_NOOP_BY_RARITY: Readonly<Record<number, number>> = { 1: 10, 2: 8, 3: 71, 4: 86 };

/** Canonical catalogId -> EFHIII internal joker ID. */
export const EFHIII_JOKER_IDS: Readonly<Record<string, number>> = {
  joker: 0,
  jolly: 2, zany: 3, mad: 4, crazy: 5, droll: 6,
  half_joker: 7, stone: 9, acrobat: 12, sock_and_buskin: 13, mime: 14,
  greedy_joker: 16, lusty_joker: 17, wrathful_joker: 18, gluttenous_joker: 19,
  banner: 21, mystic_summit: 22, loyalty_card: 24, hack: 25,
  misprint: 26, steel_joker: 27, raised_fist: 28, blueprint: 30,
  glass: 31, scary_face: 32, abstract_joker: 33, ticket: 35, pareidolia: 36,
  even_steven: 38, odd_todd: 39, wee: 40, business: 41, supernova: 42,
  seeing_double: 44, duo: 45, trio: 46, family: 47, order: 48, tribe: 49,
  fibonacci: 51, stencil: 52, ceremonial: 55, fortune_teller: 57,
  hit_the_road: 58, swashbuckler: 59, flower_pot: 60, ride_the_bus: 61,
  shoot_the_moon: 62, scholar: 63, smeared: 64, oops: 65, four_fingers: 66,
  gros_michel: 67, stuntman: 68, hanging_chad: 69, drivers_license: 70,
  dusk: 74, throwback: 75, idol: 76, brainstorm: 77,
  bloodstone: 80, arrowhead: 81, onyx_agate: 82, caino: 83, triboulet: 84, yorick: 85,
  bootstraps: 89, blackboard: 102, runner: 103, ice_cream: 104, dna: 105,
  splash: 106, blue_joker: 107, constellation: 109, hiker: 110, green_joker: 112,
  cavendish: 115, card_sharp: 116, red_card: 117, madness: 118, square: 119,
  vampire: 122, shortcut: 123, hologram: 124, baron: 126, obelisk: 129,
  midas_mask: 130, photograph: 132, erosion: 135,
  sly: 140, wily: 141, clever: 142, devious: 143, crafty: 144,
  lucky_cat: 145, baseball: 146, bull: 147, flash: 150, popcorn: 151,
  ramen: 152, selzer: 153, trousers: 154, campfire: 155,
  smiley: 156, ancient: 157, walkie_talkie: 158, castle: 159,
};

const HELD_SENSITIVE_IDS = new Set([
  'raised_fist', 'blackboard', 'baron', 'shoot_the_moon', 'mime',
]);

const RANDOM_FLOOR_JOKER_IDS = new Set([
  'misprint', 'bloodstone', 'space',
]);

const CONTAINED_HANDS: Readonly<Record<string, ReadonlySet<HandId>>> = {
  pair: new Set(['pair', 'two_pair', 'three_kind', 'full_house', 'four_kind', 'five_kind', 'flush_house', 'flush_five']),
  two_pair: new Set(['two_pair', 'full_house', 'flush_house']),
  three_kind: new Set(['three_kind', 'full_house', 'four_kind', 'five_kind', 'flush_house', 'flush_five']),
  four_kind: new Set(['four_kind', 'five_kind', 'flush_five']),
  straight: new Set(['straight', 'straight_flush']),
  flush: new Set(['flush', 'straight_flush', 'flush_house', 'flush_five']),
};

const HAND_TYPE_JOKERS: Readonly<Record<string, { need: string; chips?: number; mult?: number; xmult?: number }>> = {
  jolly: { need: 'pair', mult: 8 },
  zany: { need: 'three_kind', mult: 12 },
  mad: { need: 'two_pair', mult: 10 },
  crazy: { need: 'straight', mult: 12 },
  droll: { need: 'flush', mult: 10 },
  sly: { need: 'pair', chips: 50 },
  wily: { need: 'three_kind', chips: 100 },
  clever: { need: 'two_pair', chips: 80 },
  devious: { need: 'straight', chips: 100 },
  crafty: { need: 'flush', chips: 80 },
  duo: { need: 'pair', xmult: 2 },
  trio: { need: 'three_kind', xmult: 3 },
  family: { need: 'four_kind', xmult: 4 },
  order: { need: 'straight', xmult: 3 },
  tribe: { need: 'flush', xmult: 2 },
};

const PASSIVE_NON_SCORING_IDS = new Set([
  'credit_card', 'marble', '8_ball', 'chaos', 'delayed_grat', 'egg', 'burglar', 'faceless',
  'superposition', 'todo_list', 'seance', 'riff_raff', 'vagabond', 'cloud_9', 'rocket',
  'luchador', 'gift', 'turtle_bean', 'reserved_parking', 'mail', 'to_the_moon',
  'hallucination', 'juggler', 'drunkard', 'golden_joker', 'diet_cola', 'trading',
  'mr_bones', 'troubadour', 'certificate', 'rough_gem', 'ring_master', 'merry_andy',
  'matador', 'invisible', 'satellite', 'cartomancer', 'astronomer', 'burnt', 'chicot',
  'perkeo', 'sixth_sense', 'space', 'business', 'midas_mask', 'dna', 'ticket', 'hiker',
]);

export function cardBaseChips(card: CardSpec): number {
  const catalogCard: CatalogCard = {
    instanceId: 'tmp',
    rank: card.rank,
    suit: card.suit,
    edition: card.edition ?? 'base',
    enhancement: card.enhancement ?? 'none',
    seal: card.seal ?? 'none',
    extraChips: card.extraChips ?? 0,
  };
  return catalogCardChips(catalogCard);
}

export function isFaceCard(card: CardSpec, hasPareidolia: boolean): boolean {
  if (card.enhancement === 'stone') return false;
  return hasPareidolia || card.rank === 'J' || card.rank === 'Q' || card.rank === 'K';
}

export function rankNumericValue(rank: Rank): number {
  if (rank === 'A') return 11;
  if (rank === 'K' || rank === 'Q' || rank === 'J') return 10;
  return Number(rank);
}

function rankOrderValue(rank: Rank): number {
  if (rank === 'A') return 14;
  if (rank === 'K') return 13;
  if (rank === 'Q') return 12;
  if (rank === 'J') return 11;
  return Number(rank);
}

function isObeliskMostPlayedHand(hands: RoundInput['hands'], handId: HandId): boolean {
  let maxPlayed = 0;
  for (const stat of Object.values(hands)) {
    if (stat.playedRun > maxPlayed) maxPlayed = stat.playedRun;
  }
  return (hands[handId]?.playedRun ?? 0) >= maxPlayed;
}

function getCounter(joker: VisibleJoker, ...keys: readonly string[]): number | null {
  for (const k of keys) {
    const v = joker.counters[k];
    if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  }
  return null;
}

function encodeCardTuple(card: CardSpec, debuffed: boolean): number[] | null {
  const rankIdx = RANKS.indexOf(card.rank);
  const suitIdx = EFHIII_SUITS[card.suit];
  const edition = EFHIII_EDITIONS[card.edition ?? 'base'];
  const rawEnhancement = EFHIII_ENHANCEMENTS[card.enhancement ?? 'none'];
  const seal = EFHIII_SEALS[card.seal ?? 'none'];
  if (rankIdx < 0 || suitIdx === undefined || edition === undefined || rawEnhancement === undefined || seal === undefined) {
    return null;
  }
  // Balatro 1.0.1o-FULL Card:is_suit(suit, nil, true): debuffed Wild cards lose Wild and fall back to printed base suit.
  const enhancement = debuffed && card.enhancement === 'wild' ? EFHIII_ENHANCEMENTS.none : rawEnhancement;
  return [rankIdx, suitIdx, edition, enhancement, seal, card.extraChips ?? 0, debuffed ? 1 : 0];
}

function encodeJokerTuple(
  joker: VisibleJoker,
  input: RoundInput,
  moneyOverride: number,
  activeIds: ReadonlySet<string>,
  hasOops: boolean,
): number[] | null {
  const idStr = joker.catalogId;
  const edition = EFHIII_EDITIONS[joker.edition ?? 'base'];
  if (edition === undefined) return null;
  const disabled = joker.debuffed ? 1 : 0;
  const sellValue = joker.sellValue ?? 0;

  // B2.1a (SLYYLEGV): Baseball Card triggers X1.5 on debuffed Uncommon jokers at their exact slot
  // without activating their own ability or edition. Encode as verified rarity-2 no-op (ID 8, base edition, enabled).
  if (disabled && ALL_JOKER_FACTS[idStr]?.rarity === 2) {
    return [PASSIVE_NOOP_BY_RARITY[2]!, 0, 0, 0, sellValue];
  }

  const efId = EFHIII_JOKER_IDS[idStr];
  if (efId === undefined) {
    const fact = ALL_JOKER_FACTS[idStr];
    if (!fact) return null;
    if (!disabled && !PASSIVE_NON_SCORING_IDS.has(idStr)) {
      // Unknown active scoring effect outside EFHIII -> bail to visible fallback cleanly.
      const hasAnyBonus = getCounter(joker, 'mult', 'chips', 'x100') !== null;
      if (hasAnyBonus) return null;
    }
    const noopId = PASSIVE_NOOP_BY_RARITY[fact.rarity] ?? 10;
    return [noopId, 0, edition, disabled, sellValue];
  }

  let val = 0;
  if (!disabled) {
    switch (idStr) {
      case 'acrobat':
      case 'dusk':
        val = input.handsLeft === 1 ? 1 : 0;
        break;
      case 'banner':
        val = input.discardsLeft;
        break;
      case 'mystic_summit':
        val = input.discardsLeft === 0 ? 1 : 0;
        break;
      case 'loyalty_card': {
        const rem = getCounter(joker, 'remaining', 'hands');
        if (rem === null) return null;
        val = rem;
        break;
      }
      case 'stencil': {
        const stencils = input.jokers.filter(j => j !== null && j.catalogId === 'stencil').length;
        val = Math.max(1, input.jokerSlots - input.jokers.length + stencils) - 1;
        break;
      }
      case 'stone': {
        const c = getCounter(joker, 'chips');
        if (c === null) return null;
        val = c / 25;
        break;
      }
      case 'steel_joker': {
        if (activeIds.has('vampire')) return null;
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = (x100 - 100) / 20;
        break;
      }
      case 'glass': {
        if (hasOops) return null;
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = (x100 - 100) / 150;
        break;
      }
      case 'wee': {
        const c = getCounter(joker, 'chips');
        if (c === null) return null;
        val = c / 8;
        break;
      }
      case 'ceremonial':
      case 'fortune_teller':
      case 'green_joker':
      case 'ride_the_bus': {
        const m = getCounter(joker, 'mult', 'greenMult');
        if (m === null) return null;
        val = m;
        break;
      }
      case 'hit_the_road':
      case 'madness': {
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = (x100 - 100) / 50;
        break;
      }
      case 'drivers_license': {
        const enh = getCounter(joker, 'enhanced');
        if (enh === null) return null;
        val = enh;
        break;
      }
      case 'throwback':
      case 'hologram':
      case 'campfire':
      case 'lucky_cat': {
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = (x100 - 100) / 25;
        break;
      }
      case 'caino': {
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = (x100 - 100) / 100;
        break;
      }
      case 'yorick': {
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = x100 / 100;
        break;
      }
      case 'bootstraps':
        val = Math.floor(Math.max(0, moneyOverride) / 5);
        break;
      case 'constellation':
      case 'vampire': {
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = (x100 - 100) / 10;
        break;
      }
      case 'red_card': {
        const m = getCounter(joker, 'mult');
        if (m === null) return null;
        val = m / 3;
        break;
      }
      case 'obelisk': {
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = (x100 - 100) / 20;
        break;
      }
      case 'erosion': {
        const m = getCounter(joker, 'mult');
        if (m === null) return null;
        val = m / 4;
        break;
      }
      case 'bull':
        val = Math.max(0, moneyOverride);
        break;
      case 'flash':
      case 'trousers': {
        const m = getCounter(joker, 'mult');
        if (m === null) return null;
        val = m / 2;
        break;
      }
      case 'popcorn': {
        const m = getCounter(joker, 'mult');
        if (m === null) return null;
        val = (20 - m) / 4;
        break;
      }
      case 'ramen': {
        const x100 = getCounter(joker, 'x100');
        if (x100 === null) return null;
        val = 200 - x100;
        break;
      }
      case 'runner': {
        const c = getCounter(joker, 'chips');
        if (c === null) return null;
        val = c / 15;
        break;
      }
      case 'ice_cream': {
        const c = getCounter(joker, 'chips');
        if (c === null) return null;
        val = (100 - c) / 5;
        break;
      }
      case 'blue_joker': {
        const c = getCounter(joker, 'chips');
        if (c === null) return null;
        val = (c - 104) / 2;
        break;
      }
      case 'square': {
        const c = getCounter(joker, 'chips');
        if (c === null) return null;
        val = c / 4;
        break;
      }
      case 'castle': {
        const c = getCounter(joker, 'chips');
        if (c === null) return null;
        val = c / 3;
        break;
      }
      case 'ancient': {
        if (joker.targetSuit === null) return null;
        val = EFHIII_SUITS[joker.targetSuit];
        break;
      }
      case 'idol': {
        if (joker.targetRank === null || joker.targetSuit === null) return null;
        const rIdx = RANKS.indexOf(joker.targetRank);
        if (rIdx < 0) return null;
        val = rIdx * 4 + EFHIII_SUITS[joker.targetSuit];
        break;
      }
      case 'swashbuckler': {
        if (input.jokers.some(other => other !== null && other !== joker && other.sellValue === null)) {
          return null;
        }
        val = 0;
        break;
      }
      default:
        val = 0;
    }
    if (!Number.isFinite(val)) return null;
  }

  return [efId, val, edition, disabled, sellValue];
}

function buildEfhiiiHandsTable(input: RoundInput): { hands: number[][]; hasObservatory: boolean } | null {
  const hasObservatory = input.vouchers.includes('v_observatory');
  const isArm = input.blind.bossId === 'the_arm';
  const table: number[][] = [];
  for (const handId of EFHIII_CATEGORIES) {
    const stat = input.hands[handId];
    const [baseC, baseM] = HAND_BASES[handId];
    const [dC, dM] = HAND_LEVEL_DELTAS[handId];
    if (stat.chips !== baseC + dC * (stat.level - 1) || stat.mult !== baseM + dM * (stat.level - 1)) {
      return null;
    }
    const effectiveLevel = isArm ? Math.max(1, stat.level - 1) : stat.level;
    const planets = hasObservatory ? (input.heldPlanets[handId] ?? 0) : 0;
    table.push([effectiveLevel, planets, stat.playedRun, stat.playedRound]);
  }
  return { hands: table, hasObservatory };
}

function resolveCopiedJoker(jokers: readonly (VisibleJoker | null)[], index: number, depth = 0): VisibleJoker | null {
  if (depth > 6) return null;
  const joker = jokers[index];
  if (!joker || joker.debuffed) return null;
  if (joker.catalogId === 'blueprint') {
    return index + 1 < jokers.length ? resolveCopiedJoker(jokers, index + 1, depth + 1) : null;
  }
  if (joker.catalogId === 'brainstorm') {
    return index > 0 ? resolveCopiedJoker(jokers, 0, depth + 1) : null;
  }
  return joker;
}

function toCatalogCards(input: RoundInput, indices: readonly number[]): CatalogCard[] {
  const out: CatalogCard[] = [];
  for (const idx of indices) {
    const hc = input.hand[idx];
    if (!hc || hc.visibility !== 'visible') continue;
    out.push({
      instanceId: String(idx),
      rank: hc.card.rank,
      suit: hc.card.suit,
      edition: hc.card.edition ?? 'base',
      enhancement: hc.card.enhancement ?? 'none',
      seal: hc.card.seal ?? 'none',
      extraChips: hc.card.extraChips ?? 0,
      debuff: hc.debuffed,
    });
  }
  return out;
}

/** Exact mathematical expectation E[prod_{j after s} x_j] over all uniform permutations of
 * `s` and `otherXMults`, computed deterministically in O(p^2) with zero RNG. */
function expectedPermutationMultFactor(otherXMults: readonly number[]): number {
  const factors = otherXMults.filter(x => Number.isFinite(x) && x !== 1);
  const p = factors.length;
  if (p === 0) return 1;
  if (p > 24) {
    let prod = 1;
    for (const x of factors) prod *= x;
    return Math.sqrt(Math.max(1, prod));
  }
  const e = new Array<number>(p + 1).fill(0);
  e[0] = 1;
  for (let i = 0; i < p; i++) {
    const x = factors[i]!;
    for (let r = i + 1; r >= 1; r--) {
      e[r] = e[r]! + e[r - 1]! * x;
    }
  }
  let binom = 1;
  let sum = 0;
  for (let r = 0; r <= p; r++) {
    if (r > 0) binom = (binom * (p - r + 1)) / r;
    sum += e[r]! / binom;
  }
  return sum / (p + 1);
}

const OX_TIE_ORDER: readonly HandId[] = [
  'flush_five', 'flush_house', 'five_kind', 'straight_flush', 'four_kind',
  'full_house', 'flush', 'straight', 'three_kind', 'two_pair', 'pair', 'high_card',
];

export function resolveOxTargetHand(input: RoundInput): HandId | null {
  if (input.blind.bossId !== 'the_ox') return null;
  if (input.blind.oxTargetHand) return input.blind.oxTargetHand;
  let best: HandId = 'high_card';
  let maxPlayed = -1;
  for (const id of OX_TIE_ORDER) {
    const p = input.hands[id]?.playedRun ?? 0;
    if (p > maxPlayed) {
      maxPlayed = p;
      best = id;
    }
  }
  return best;
}

function generateIndexPermutations(n: number): number[][] {
  const result: number[][] = [];
  const cur: number[] = [];
  const used = new Array<boolean>(n).fill(false);
  const dfs = () => {
    if (cur.length === n) {
      result.push(cur.slice());
      return;
    }
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      used[i] = true;
      cur.push(i);
      dfs();
      cur.pop();
      used[i] = false;
    }
  };
  dfs();
  return result;
}

interface VisibleFallbackStages {
  readonly handId: HandId;
  readonly scoringIndices: readonly number[];
  readonly chipsAfterStage2: number;
  readonly multAfterStage2: number;
  readonly moneyDeltaAfterStage2: number;
  readonly slotContribs: readonly { readonly addChips: number; readonly addMult: number; readonly xMult: number; readonly moneyGain: number }[];
  readonly hasRandomScoring: boolean;
}

function computeVisibleFallbackStages(
  input: RoundInput,
  playedIndices: readonly number[],
  heldVisibleIndices: readonly number[],
  hasHiddenInHand: boolean,
  forceNoHeldBonus: boolean,
): VisibleFallbackStages | { readonly disallowed: true; readonly handId: HandId; readonly scoringIndices: readonly number[] } | null {
  const unorderedBelief = usesUnorderedJokerBelief(input);
  const knownJokers = effectiveKnownJokers(input);
  const activeJokers = knownJokers.filter(j => !j.debuffed);
  const activeIds = new Set(activeJokers.map(j => j.catalogId));
  const classifyRoster = [...activeIds];

  const playedCatalog = toCatalogCards(input, playedIndices);
  if (playedCatalog.length === 0) return null;
  const classified = classifyHand(playedCatalog, classifyRoster);
  const handId = classified.hand;
  const scoringIndices = activeIds.has('splash')
    ? [...playedIndices]
    : classified.scoring.map(c => Number(c.instanceId)).sort((a, b) => a - b);

  const allowed = isHandCategoryAllowed(input, handId)
    && !(input.blind.bossId === 'the_psychic' && playedIndices.length !== 5);
  if (!allowed) {
    return { disallowed: true, handId, scoringIndices };
  }

  const stat = input.hands[handId];
  let chips = stat.chips;
  let mult = stat.mult;
  if (input.blind.bossId === 'the_arm' && stat.level > 1) {
    const [dC, dM] = HAND_LEVEL_DELTAS[handId];
    chips = Math.max(0, chips - dC);
    mult = Math.max(1, mult - dM);
  }
  if (input.blind.bossId === 'the_flint') {
    chips = Math.round(chips / 2);
    mult = Math.max(1, Math.round(mult / 2));
  }

  const oxTarget = resolveOxTargetHand(input);
  const oxTriggered = oxTarget !== null && handId === oxTarget;
  let moneyDelta = oxTriggered
    ? -input.money
    : (input.blind.bossId === 'the_tooth' ? -playedIndices.length : 0);
  const hasPareidolia = activeIds.has('pareidolia');
  const hasSmeared = activeIds.has('smeared');

  const effectiveSlots = unorderedBelief
    ? knownJokers.map(joker => ({
        own: joker,
        debuffed: joker.debuffed,
        // Positional copiers (Blueprint/Brainstorm) never invent a copy target when joker order is hidden.
        effect: (joker.debuffed || joker.catalogId === 'blueprint' || joker.catalogId === 'brainstorm') ? null : joker,
      }))
    : input.jokers.map((joker, idx) => ({
        own: joker,
        debuffed: !joker || joker.debuffed,
        effect: resolveCopiedJoker(input.jokers, idx),
      }));
  const countEffect = (id: string) => effectiveSlots.filter(s => !s.debuffed && s.effect?.catalogId === id).length;
  const chadCount = countEffect('hanging_chad');
  const sockCount = countEffect('sock_and_buskin');
  const hackCount = countEffect('hack');
  const seltzerCount = countEffect('selzer');
  const duskCount = input.handsLeft === 1 ? countEffect('dusk') : 0;
  const mimeCount = countEffect('mime');
  const baseballCount = countEffect('baseball');

  // 1. Played scoring cards + per-card triggers (Midas Mask & Vampire mutate non-debuffed scoring cards left-to-right before scoring).
  const resolvePreScoringEnhancement = (rawCard: CardSpec): { enh: Enhancement; strippedCount: number } => {
    let enh: Enhancement = rawCard.enhancement ?? 'none';
    const face = isFaceCard(rawCard, hasPareidolia);
    let strippedCount = 0;
    for (const slot of effectiveSlots) {
      if (slot.debuffed || !slot.effect) continue;
      const k = slot.effect.catalogId;
      if (k === 'midas_mask' && face) {
        enh = 'gold';
      } else if (k === 'vampire' && enh !== 'none') {
        enh = 'none';
        strippedCount++;
      }
    }
    return { enh, strippedCount };
  };
  let firstFaceIndex: number | null = null;
  let vampireStrippedCount = 0;
  let hasRandomScoring = [...activeIds].some(id => RANDOM_FLOOR_JOKER_IDS.has(id));
  for (let pos = 0; pos < scoringIndices.length; pos++) {
    const idx = scoringIndices[pos];
    if (idx === undefined) continue;
    const hc = input.hand[idx];
    if (!hc || hc.visibility !== 'visible' || hc.debuffed) continue;
    const rawCard = hc.card;
    const { enh, strippedCount } = resolvePreScoringEnhancement(rawCard);
    vampireStrippedCount += strippedCount;
    const card: CardSpec = enh === (rawCard.enhancement ?? 'none') ? rawCard : { ...rawCard, enhancement: enh };
    if (card.enhancement === 'lucky') hasRandomScoring = true;
    const face = isFaceCard(card, hasPareidolia);
    if (face && firstFaceIndex === null) firstFaceIndex = idx;
    let triggers = 1;
    if (card.seal === 'red') triggers += 1;
    if (pos === 0 && chadCount > 0) triggers += 2 * chadCount;
    if (face && sockCount > 0) triggers += sockCount;
    if (card.enhancement !== 'stone' && (card.rank === '2' || card.rank === '3' || card.rank === '4' || card.rank === '5') && hackCount > 0) {
      triggers += hackCount;
    }
    if (seltzerCount > 0) triggers += seltzerCount;
    if (duskCount > 0) triggers += duskCount;

    for (let t = 0; t < triggers; t++) {
      chips += cardBaseChips(card);
      if (card.enhancement === 'mult') mult += 4;
      if (card.enhancement === 'glass') mult *= 2;
      if (card.edition === 'foil') chips += 50;
      if (card.edition === 'holographic') mult += 10;
      if (card.edition === 'polychrome') mult *= 1.5;
      if (card.seal === 'gold') moneyDelta += 3;

      for (const slot of effectiveSlots) {
        if (slot.debuffed || !slot.effect) continue;
        const k = slot.effect.catalogId;
        if (k === 'photograph' && idx === firstFaceIndex) mult *= 2;
        else if (k === 'scary_face' && face) chips += 30;
        else if (k === 'smiley' && face) mult += 5;
        else if (k === 'scholar' && card.rank === 'A') { chips += 20; mult += 4; }
        else if (k === 'fibonacci' && (card.rank === 'A' || card.rank === '2' || card.rank === '3' || card.rank === '5' || card.rank === '8')) mult += 8;
        else if (k === 'even_steven' && (card.rank === '2' || card.rank === '4' || card.rank === '6' || card.rank === '8' || card.rank === '10')) mult += 4;
        else if (k === 'odd_todd' && (card.rank === 'A' || card.rank === '3' || card.rank === '5' || card.rank === '7' || card.rank === '9')) chips += 31;
        else if (k === 'walkie_talkie' && (card.rank === '10' || card.rank === '4')) { chips += 10; mult += 4; }
        else if (k === 'greedy_joker' && matchesSuit(card, 'D', hasSmeared)) mult += 3;
        else if (k === 'lusty_joker' && matchesSuit(card, 'H', hasSmeared)) mult += 3;
        else if (k === 'wrathful_joker' && matchesSuit(card, 'S', hasSmeared)) mult += 3;
        else if (k === 'gluttenous_joker' && matchesSuit(card, 'C', hasSmeared)) mult += 3;
        else if (k === 'arrowhead' && matchesSuit(card, 'S', hasSmeared)) chips += 50;
        else if (k === 'onyx_agate' && matchesSuit(card, 'C', hasSmeared)) mult += 7;
        else if (k === 'triboulet' && (card.rank === 'K' || card.rank === 'Q')) mult *= 2;
        else if (k === 'ancient' && slot.effect.targetSuit !== null && matchesSuit(card, slot.effect.targetSuit, hasSmeared)) mult *= 1.5;
        else if (k === 'idol' && slot.effect.targetRank !== null && slot.effect.targetSuit !== null && card.rank === slot.effect.targetRank && matchesSuit(card, slot.effect.targetSuit, hasSmeared)) mult *= 2;
        else if (k === 'hiker') chips += 5;
      }
    }
  }

  // 2. Held-in-hand triggers (conservative when hidden cards exist or forced off).
  if (!forceNoHeldBonus) {
    const visibleHeld: { idx: number; card: CardSpec; debuffed: boolean }[] = [];
    const activeHeld: { idx: number; card: CardSpec }[] = [];
    for (const idx of heldVisibleIndices) {
      const hc = input.hand[idx];
      if (!hc || hc.visibility !== 'visible') continue;
      visibleHeld.push({ idx, card: hc.card, debuffed: hc.debuffed });
      if (!hc.debuffed) activeHeld.push({ idx, card: hc.card });
    }
    // BUG-08: Raised Fist selects the lowest visible non-Stone held card INCLUDING debuffed cards,
    // using true rank order (J=11 < Q=12 < K=13 < A=14), matching src/rules/scoring.ts:273-275.
    let lowestHeld: { idx: number; card: CardSpec; debuffed: boolean } | null = null;
    for (const item of visibleHeld) {
      if (item.card.enhancement === 'stone') continue;
      if (!lowestHeld || rankOrderValue(item.card.rank) <= rankOrderValue(lowestHeld.card.rank)) {
        lowestHeld = item;
      }
    }
    for (const item of activeHeld) {
      const triggers = 1 + (item.card.seal === 'red' ? 1 : 0) + mimeCount;
      for (let t = 0; t < triggers; t++) {
        if (item.card.enhancement === 'steel') mult *= 1.5;
        for (const slot of effectiveSlots) {
          if (slot.debuffed || !slot.effect) continue;
          const k = slot.effect.catalogId;
          if (k === 'baron' && item.card.rank === 'K') mult *= 1.5;
          else if (k === 'shoot_the_moon' && item.card.rank === 'Q') mult += 13;
          else if (k === 'raised_fist' && !hasHiddenInHand && lowestHeld && item.idx === lowestHeld.idx) {
            mult += 2 * rankNumericValue(item.card.rank);
          }
        }
      }
    }
  }

  // 3. Joker-slot scoring left-to-right.
  const scoringSuits = new Set<Suit>();
  let hasWildScoring = false;
  let hasClubScoring = false;
  let hasOtherThanClubScoring = false;
  let scoringFaces = false;
  for (const idx of scoringIndices) {
    const hc = input.hand[idx];
    if (!hc || hc.visibility !== 'visible' || hc.debuffed) continue;
    const rawCard = hc.card;
    const { enh } = resolvePreScoringEnhancement(rawCard);
    const card: CardSpec = enh === (rawCard.enhancement ?? 'none') ? rawCard : { ...rawCard, enhancement: enh };
    if (isFaceCard(card, hasPareidolia)) scoringFaces = true;
    if (card.enhancement === 'stone') continue;
    if (card.enhancement === 'wild') hasWildScoring = true;
    else scoringSuits.add(card.suit);
    if (matchesSuit(card, 'C', hasSmeared)) hasClubScoring = true;
    if (card.enhancement === 'wild' || !matchesSuit(card, 'C', hasSmeared)) hasOtherThanClubScoring = true;
  }
  const stencilCount = knownJokers.filter(j => j.catalogId === 'stencil').length;
  const emptyJokerSlots = Math.max(0, input.jokerSlots - input.jokers.length);
  let vampireApplied = false;

  const computeSlotStage3 = (
    slot: { own: VisibleJoker | null; debuffed: boolean; effect: VisibleJoker | null },
    currentMoney: number,
  ): {
    addChips: number;
    addMult: number;
    xMult: number;
    moneyGain: number;
  } => {
    let addChips = 0;
    let addMult = 0;
    let xMult = 1;
    let moneyGain = 0;
    if (!slot.own) return { addChips, addMult, xMult, moneyGain };

    if (!slot.debuffed) {
      const ed = slot.own.edition ?? 'base';
      if (ed === 'foil') addChips += 50;
      else if (ed === 'holographic') addMult += 10;

      const eff = slot.effect;
      if (eff) {
        const k = eff.catalogId;
        const ht = HAND_TYPE_JOKERS[k];
        if (ht) {
          if (CONTAINED_HANDS[ht.need]?.has(handId)) {
            if (ht.chips) addChips += ht.chips;
            if (ht.mult) addMult += ht.mult;
            if (ht.xmult) xMult *= ht.xmult;
          }
        } else if (k === 'joker') addMult += 4;
        else if (k === 'gros_michel') addMult += 15;
        else if (k === 'cavendish') xMult *= 3;
        else if (k === 'stuntman') addChips += 250;
        else if (k === 'half_joker') { if (playedIndices.length <= 3) addMult += 20; }
        else if (k === 'supernova') addMult += stat.playedRun + 1;
        else if (k === 'blackboard') {
          if (!hasHiddenInHand && !forceNoHeldBonus) {
            const allBlack = heldVisibleIndices.every(i => {
              const hc = input.hand[i];
              if (!hc || hc.visibility !== 'visible') return false;
              return hc.card.enhancement !== 'stone' && ((hc.card.enhancement === 'wild' && !hc.debuffed) || hc.card.suit === 'S' || hc.card.suit === 'C');
            });
            if (allBlack) xMult *= 3;
          }
        } else if (k === 'banner') addChips += 30 * input.discardsLeft;
        else if (k === 'mystic_summit') { if (input.discardsLeft === 0) addMult += 15; }
        else if (k === 'acrobat') { if (input.handsLeft === 1) xMult *= 3; }
        else if (k === 'card_sharp') { if (stat.playedRound > 0) xMult *= 3; }
        else if (k === 'abstract_joker') addMult += 3 * input.jokers.length;
        else if (k === 'stencil') xMult *= Math.max(1, emptyJokerSlots + stencilCount);
        else if (k === 'flower_pot') {
          if (scoringSuits.size + (hasWildScoring ? 1 : 0) >= 4) xMult *= 3;
        } else if (k === 'seeing_double') {
          if (hasClubScoring && hasOtherThanClubScoring) xMult *= 2;
        } else if (k === 'todo_list') {
          if (eff.targetHand === handId) moneyGain += 4;
        } else if (k === 'matador') {
          if (input.blind.bossId === 'the_tooth' || oxTriggered) moneyGain += 8;
        } else if (k === 'drivers_license') {
          const enh = getCounter(eff, 'enhanced');
          if (enh !== null && enh >= 16) xMult *= 3;
        } else if (k === 'ride_the_bus') {
          if (!scoringFaces) {
            const m = getCounter(eff, 'mult');
            if (m !== null) addMult += m + 1;
          }
        } else if (k === 'green_joker') {
          const m = getCounter(eff, 'mult', 'greenMult');
          if (m !== null) {
            const hookDiscardsHeld = input.blind.bossId === 'the_hook' && input.hand.length > playedIndices.length;
            addMult += Math.max(0, m + (hookDiscardsHeld ? 0 : 1));
          }
        } else if (k === 'bull') {
          addChips += 2 * Math.max(0, currentMoney);
        } else if (k === 'bootstraps') {
          addMult += 2 * Math.floor(Math.max(0, currentMoney) / 5);
        } else if (k === 'swashbuckler') {
          let sumSell = 0;
          for (const other of knownJokers) {
            if (other && other !== slot.own && other.sellValue !== null) sumSell += other.sellValue;
          }
          addMult += sumSell;
        } else if (k === 'square') {
          const c = getCounter(eff, 'chips');
          if (c !== null) addChips += c + (playedIndices.length === 4 ? 4 : 0);
        } else if (k === 'runner') {
          const c = getCounter(eff, 'chips');
          if (c !== null) addChips += c + (CONTAINED_HANDS.straight?.has(handId) ? 15 : 0);
        } else if (k === 'trousers') {
          const m = getCounter(eff, 'mult');
          if (m !== null) addMult += m + (CONTAINED_HANDS.two_pair?.has(handId) ? 2 : 0);
        } else if (k === 'loyalty_card') {
          const rem = getCounter(eff, 'remaining', 'hands');
          if (rem === 0) xMult *= 4;
        } else if (k === 'vampire') {
          const baseX100 = getCounter(eff, 'x100');
          const gain = !vampireApplied ? 10 * vampireStrippedCount : 0;
          vampireApplied = true;
          const totalX100 = (baseX100 ?? 100) + gain;
          if (totalX100 > 100) xMult *= totalX100 / 100;
        } else if (k === 'obelisk') {
          const baseX100 = getCounter(eff, 'x100') ?? 100;
          const nextX100 = isObeliskMostPlayedHand(input.hands, handId) ? 100 : baseX100 + 20;
          if (nextX100 > 100) xMult *= nextX100 / 100;
        } else {
          const c = getCounter(eff, 'chips');
          const m = getCounter(eff, 'mult');
          const x100 = getCounter(eff, 'x100');
          if (c !== null) addChips += c;
          if (m !== null) addMult += m;
          if (x100 !== null && x100 > 100) xMult *= x100 / 100;
        }
      }

      if (ed === 'polychrome') xMult *= 1.5;
    }

    // Baseball Card triggers X1.5 on each Uncommon joker in slot order, even if that Uncommon joker is debuffed.
    if (baseballCount > 0) {
      const rarity = ALL_JOKER_FACTS[slot.own.catalogId]?.rarity ?? 0;
      if (rarity === 2) {
        for (let b = 0; b < baseballCount; b++) xMult *= 1.5;
      }
    }
    return { addChips, addMult, xMult, moneyGain };
  };

  let runningMoney = input.money + moneyDelta;
  const slotContribs = effectiveSlots.map(slot => {
    const sc = computeSlotStage3(slot, runningMoney);
    if (!unorderedBelief) runningMoney += sc.moneyGain;
    return sc;
  });

  return {
    handId,
    scoringIndices,
    chipsAfterStage2: chips,
    multAfterStage2: mult,
    moneyDeltaAfterStage2: moneyDelta,
    slotContribs,
    hasRandomScoring,
  };
}

function finalizeFallbackScore(
  input: RoundInput,
  handId: HandId,
  rawChips: number,
  rawMult: number,
): { chips: number; mult: number; score: number } {
  let chips = rawChips;
  let mult = rawMult;
  if (input.vouchers.includes('v_observatory')) {
    const pCount = input.heldPlanets[handId] ?? 0;
    for (let i = 0; i < pCount; i++) mult *= 1.5;
  }
  if (input.deckId === 'plasma') {
    chips = mult = Math.floor((chips + mult) / 2);
  }
  const rawScore = chips * mult;
  const normalized = rawScore > 0 && rawScore < 1e15 ? Number(rawScore.toPrecision(12)) : rawScore;
  const score = normalized < 1 ? 0 : Math.floor(normalized);
  return { chips, mult, score };
}

/** H1-strict online Amber Acorn permutation posterior: filters canonical joker-index permutations
 * consistent with a publicly observed `scoreDelta` after playing `playedIndices` (never reads hidden IDs). */
export function filterConsistentAmberAcornPermutations(
  beforeInput: RoundInput,
  playedIndices: readonly number[],
  observedScoreDelta: number,
  priorPermutations: readonly (readonly number[])[] | null = null,
): number[][] | null {
  if (!usesUnorderedJokerBelief(beforeInput)) return null;
  if (!Number.isFinite(observedScoreDelta) || observedScoreDelta <= 0) return null;
  const knownJokers = effectiveKnownJokers(beforeInput);
  const n = knownJokers.length;
  if (n < 2 || n > 6) return null;
  if (knownJokers.some(j => j.catalogId === 'blueprint' || j.catalogId === 'brainstorm')) return null;
  const hasHiddenInHand = beforeInput.hand.some(c => c.visibility === 'hidden');
  if (hasHiddenInHand) return null;

  const playedSet = new Set<number>(playedIndices);
  const heldVisibleIndices: number[] = [];
  for (let i = 0; i < beforeInput.hand.length; i++) {
    if (!playedSet.has(i) && beforeInput.hand[i]?.visibility === 'visible') heldVisibleIndices.push(i);
  }
  const stages = computeVisibleFallbackStages(beforeInput, playedIndices, heldVisibleIndices, false, false);
  if (!stages || 'disallowed' in stages || stages.hasRandomScoring) return null;
  if (stages.slotContribs.length !== n) return null;

  let totalChips = stages.chipsAfterStage2;
  for (const sc of stages.slotContribs) totalChips += sc.addChips;

  const candidates = priorPermutations && priorPermutations.length > 0
    ? priorPermutations
    : generateIndexPermutations(n);
  const matching: number[][] = [];
  for (const perm of candidates) {
    let pm = stages.multAfterStage2;
    for (const idx of perm) {
      const sc = stages.slotContribs[idx]!;
      pm += sc.addMult;
      pm *= sc.xMult;
    }
    const fin = finalizeFallbackScore(beforeInput, stages.handId, totalChips, pm);
    if (Math.abs(fin.score - observedScoreDelta) <= 2) {
      matching.push([...perm]);
    }
  }
  return matching.length > 0 ? matching : null;
}

function scoreWithVisibleFallback(
  input: RoundInput,
  playedIndices: readonly number[],
  heldVisibleIndices: readonly number[],
  hasHiddenInHand: boolean,
  forceNoHeldBonus: boolean,
): {
  readonly handId: HandId;
  readonly scoringIndices: readonly number[];
  readonly chips: number;
  readonly mult: number;
  readonly score: number;
  readonly moneyDelta: number;
  readonly allowed: boolean;
  readonly engine: ScoreEngineKind;
} | null {
  const unorderedBelief = usesUnorderedJokerBelief(input);
  const stages = computeVisibleFallbackStages(input, playedIndices, heldVisibleIndices, hasHiddenInHand, forceNoHeldBonus);
  if (!stages) return null;
  if ('disallowed' in stages) {
    return {
      handId: stages.handId,
      scoringIndices: stages.scoringIndices,
      chips: 0,
      mult: 0,
      score: 0,
      moneyDelta: 0,
      allowed: false,
      engine: 'boss-disallowed',
    };
  }

  let chips = stages.chipsAfterStage2;
  let mult = stages.multAfterStage2;
  let moneyDelta = stages.moneyDeltaAfterStage2;
  const slotContribs = stages.slotContribs;

  if (unorderedBelief) {
    let allX = 1;
    for (const sc of slotContribs) {
      chips += sc.addChips;
      moneyDelta += sc.moneyGain;
      allX *= sc.xMult;
    }
    const calibratedPerms = input.jokerBelief?.kind === 'unordered_multiset'
      ? input.jokerBelief.consistentPermutations
      : undefined;
    if (calibratedPerms && calibratedPerms.length > 0) {
      let multSum = 0;
      for (const perm of calibratedPerms) {
        let pm = mult;
        for (const idx of perm) {
          const sc = slotContribs[idx]!;
          pm += sc.addMult;
          pm *= sc.xMult;
        }
        multSum += pm;
      }
      mult = multSum / calibratedPerms.length;
    } else {
      // Strictly order-invariant expectation over uniform random joker permutations (Amber Acorn).
      let expectedMult = mult * allX;
      for (let i = 0; i < slotContribs.length; i++) {
        const sc = slotContribs[i]!;
        if (sc.addMult <= 0) continue;
        const otherXs: number[] = [];
        for (let j = 0; j < slotContribs.length; j++) {
          if (j !== i) otherXs.push(slotContribs[j]!.xMult);
        }
        expectedMult += sc.addMult * sc.xMult * expectedPermutationMultFactor(otherXs);
      }
      mult = expectedMult;
    }
  } else {
    for (const sc of slotContribs) {
      chips += sc.addChips;
      mult += sc.addMult;
      mult *= sc.xMult;
      moneyDelta += sc.moneyGain;
    }
  }

  const fin = finalizeFallbackScore(input, stages.handId, chips, mult);

  return {
    handId: stages.handId,
    scoringIndices: stages.scoringIndices,
    chips: Math.round(fin.chips),
    mult: Math.round(fin.mult * 100) / 100,
    score: fin.score,
    moneyDelta,
    allowed: true,
    engine: 'visible-fallback',
  };
}

/** Compile a reusable per-context scorer (compiles EFHIII jokers ONCE, with local cash-delta cache). */
export function createRoundScorer(
  input: RoundInput,
  options: { readonly allowEfhiii?: boolean } = {},
): CompiledScorer {
  const limitations: string[] = [];
  const hasHiddenInHand = input.hand.some(c => c.visibility === 'hidden');
  const hasHiddenJoker = input.jokers.some(j => j === null);
  const unorderedBelief = usesUnorderedJokerBelief(input);
  const visibleJokers = input.jokers.filter((j): j is VisibleJoker => j !== null);
  const knownJokers = effectiveKnownJokers(input);
  const activeJokers = knownJokers.filter(j => !j.debuffed);
  const activeIds = new Set(activeJokers.map(j => j.catalogId));
  const hasPareidolia = activeIds.has('pareidolia');
  const hasHalf = activeIds.has('half_joker');
  const hasSquare = activeIds.has('square');
  const hasBaron = activeIds.has('baron');
  const hasMoon = activeIds.has('shoot_the_moon');
  const hasOops = activeIds.has('oops');
  const hasRandomFloorJoker = [...activeIds].some(id => RANDOM_FLOOR_JOKER_IDS.has(id));
  const hasHeldSensitive = [...activeIds].some(id => HELD_SENSITIVE_IDS.has(id))
    || input.hand.some(c => c.visibility === 'visible' && !c.debuffed && c.card.enhancement === 'steel');
  const isHookWithHeldSensitive = input.blind.bossId === 'the_hook' && hasHeldSensitive;
  const isFlint = input.blind.bossId === 'the_flint';
  const isTooth = input.blind.bossId === 'the_tooth';
  const oxTarget = resolveOxTargetHand(input);
  const cashSensitive = activeIds.has('bull') || activeIds.has('bootstraps');
  const effSlotsForRetrigger = input.jokers.map((joker, idx) => ({
    debuffed: !joker || joker.debuffed,
    effect: resolveCopiedJoker(input.jokers, idx),
  }));
  const countRetrig = (id: string) => effSlotsForRetrigger.filter(s => !s.debuffed && s.effect?.catalogId === id).length;
  const chadCount = countRetrig('hanging_chad');
  const sockCount = countRetrig('sock_and_buskin');
  const hackCount = countRetrig('hack');
  const seltzerCount = countRetrig('selzer');
  const duskCount = input.handsLeft === 1 ? countRetrig('dusk') : 0;
  const hasMidasMask = input.jokers.some(j => j !== null && !j.debuffed && j.catalogId === 'midas_mask');
  const hasVampireInLineup = input.jokers.some(j => j !== null && !j.debuffed && j.catalogId === 'vampire');
  // EXP6A-BUG-02: Midas Mask overwrites non-debuffed scoring face-card enhancements to Gold in `before` phase
  // (removing Glass x2). Run AFTER compileCards() and BEFORE simulate(); bail to visible-fallback with Vampire.
  const applyMidasMaskPreScoring = (tuples: number[][], origIndices: readonly number[], modelRef: EfhiiiHandRuntime): boolean => {
    if (!hasMidasMask) return true;
    for (let p = 0; p < tuples.length; p++) {
      const tup = tuples[p];
      const origIdx = origIndices[p];
      if (!tup || origIdx === undefined) continue;
      if (tup[3] !== EFHIII_ENHANCEMENTS.stone && !modelRef.involvedCards.includes(tup)) continue;
      const hc = input.hand[origIdx];
      if (!hc || hc.visibility !== 'visible' || hc.debuffed) continue;
      const c = hc.card;
      const enh = c.enhancement ?? 'none';
      if (isFaceCard(c, hasPareidolia) && enh !== 'none' && enh !== 'gold') {
        if (hasVampireInLineup) return false;
        tup[3] = EFHIII_ENHANCEMENTS.gold;
      }
    }
    return true;
  };

  if (isFlint) {
    limitations.push('El Pedernal usa el evaluador visible por discrepancia conocida de redondeo en efhiii.');
  }
  if (hasHiddenInHand) {
    limitations.push('Hay cartas boca abajo en mano; la puntuación visible excluye efectos sobre identidades ocultas.');
  }
  if (hasHiddenJoker && unorderedBelief) {
    limitations.push('Amber Acorn oculta el orden de los comodines; la estimación usa el multiconjunto conocido sin asumir orden ni copias posicionales.');
  } else if (hasHiddenJoker) {
    limitations.push('Hay comodines ocultos; no se reconstruye su identidad ni orden.');
  }
  if (isHookWithHeldSensitive) {
    limitations.push('El Garfio puede descartar hasta 2 cartas retenidas al azar antes de puntuar.');
  }

  let baseModel: EfhiiiHandRuntime | null = null;
  let handsPack: { hands: number[][]; hasObservatory: boolean } | null = null;
  const deltaModels = new Map<number, EfhiiiHandRuntime>();
  const plasmaDeck = input.deckId === 'plasma';
  const theEye = input.blind.bossId === 'the_eye';

  const tryCompileEfhiii =
    (options.allowEfhiii ?? true)
    && !isFlint
    && !hasHiddenInHand
    && !hasHiddenJoker
    && !(input.blind.bossId === 'the_hook' && activeIds.has('green_joker'));

  if (tryCompileEfhiii) {
    handsPack = buildEfhiiiHandsTable(input);
    if (handsPack) {
      const compiledJokers: number[][] = [];
      let allEncoded = true;
      for (const j of visibleJokers) {
        const tuple = encodeJokerTuple(j, input, input.money, activeIds, hasOops);
        if (!tuple) {
          allEncoded = false;
          break;
        }
        compiledJokers.push(tuple);
      }
      if (allEncoded) {
        const makeModel = (jArr: number[][], moneyOverride = input.money): EfhiiiHandRuntime => {
          const m = new Hand({
            cards: [],
            cardsInHand: [],
            jokers: jArr.map(j => j.slice()),
            hands: handsPack!.hands.map(h => h.slice()),
            TheFlint: false,
            TheEye: theEye,
            PlasmaDeck: plasmaDeck,
            Observatory: handsPack!.hasObservatory,
            money: moneyOverride,
          }) as unknown as EfhiiiHandRuntime;
          m.randomMode = 1;
          m.compileJokers();
          m.compileJokerOrder();
          return m;
        };
        baseModel = makeModel(compiledJokers, input.money);
        deltaModels.set(0, baseModel);
      }
    }
  }

  const getDeltaModel = (moneyDeltaBeforeJokers: number): EfhiiiHandRuntime | null => {
    if (!baseModel || !handsPack) return null;
    if (!cashSensitive || moneyDeltaBeforeJokers === 0) return baseModel;
    const cached = deltaModels.get(moneyDeltaBeforeJokers);
    if (cached) return cached;
    const nextMoney = input.money + moneyDeltaBeforeJokers;
    const adjJokers: number[][] = [];
    for (const j of visibleJokers) {
      const tuple = encodeJokerTuple(j, input, nextMoney, activeIds, hasOops);
      if (!tuple) return null;
      adjJokers.push(tuple);
    }
    const m = new Hand({
      cards: [],
      cardsInHand: [],
      jokers: adjJokers.map(j => j.slice()),
      hands: handsPack.hands.map(h => h.slice()),
      TheFlint: false,
      TheEye: theEye,
      PlasmaDeck: plasmaDeck,
      Observatory: handsPack.hasObservatory,
      money: nextMoney,
    }) as unknown as EfhiiiHandRuntime;
    m.randomMode = 1;
    m.compileJokers();
    m.compileJokerOrder();
    deltaModels.set(moneyDeltaBeforeJokers, m);
    return m;
  };

  // Pre-encode visible hand card tuples once.
  const preEncodedTuples: (number[] | null)[] = input.hand.map(hc =>
    hc.visibility === 'visible' ? encodeCardTuple(hc.card, hc.debuffed) : null,
  );
  const allVisibleIndices: number[] = [];
  for (let i = 0; i < input.hand.length; i++) {
    if (input.hand[i]?.visibility === 'visible') allVisibleIndices.push(i);
  }

  const evaluateSelection = (
    indices: readonly number[],
    rowIndex: number,
    evalOpts: { readonly hiddenHeldPad?: number; readonly forceNoHeldBonus?: boolean } = {},
  ): ScoredPlayRow | null => {
    if (indices.length === 0 || indices.length > 5) return null;
    const playedSet = new Set<number>(indices);
    const heldVisibleIndices: number[] = [];
    for (const idx of allVisibleIndices) {
      if (!playedSet.has(idx)) heldVisibleIndices.push(idx);
    }

    const effectiveHiddenHeld = hasHiddenInHand || (evalOpts.hiddenHeldPad ?? 0) > 0;
    const useEfhiii = baseModel !== null && !effectiveHiddenHeld && !evalOpts.forceNoHeldBonus
      && !(activeIds.has('vampire') && indices.some(i => {
        const hc = input.hand[i];
        return hc?.visibility === 'visible' && hc.debuffed && hc.card.enhancement !== null && hc.card.enhancement !== 'none';
      }));

    let handId: HandId | null = null;
    let scoringIndices: readonly number[] = [];
    let chips = 0;
    let mult = 0;
    let score = 0;
    let moneyDelta = 0;
    let allowed = true;
    let engine: ScoreEngineKind = 'visible-fallback';
    let scoreKind: ScoreKind = 'estimate';

    if (useEfhiii) {
      const playedTuples: number[][] = [];
      let tuplesOk = true;
      for (const i of indices) {
        const t = preEncodedTuples[i];
        if (!t) { tuplesOk = false; break; }
        playedTuples.push(t.slice());
      }
      const heldTuples: number[][] = [];
      if (tuplesOk) {
        for (const i of heldVisibleIndices) {
          const t = preEncodedTuples[i];
          if (!t) { tuplesOk = false; break; }
          heldTuples.push(t.slice());
        }
      }
      const preDelta = isTooth ? -indices.length : 0;
      let model = tuplesOk ? getDeltaModel(preDelta) : null;
      if (model && tuplesOk) {
        model.actualCardsInHand = [];
        model.cards = playedTuples;
        model.cardsInHand = heldTuples;
        model.compileCards();
        const midasOk = applyMidasMaskPreScoring(playedTuples, indices, model);

        const cat = EFHIII_CATEGORIES[model.typeOfHand];
        if (cat && midasOk) {
          handId = cat;
          const sc: number[] = [];
          let goldSealMoney = 0;
          let scoringPos = 0;
          for (let p = 0; p < playedTuples.length; p++) {
            const tup = playedTuples[p];
            const origIdx = indices[p];
            if (!tup || origIdx === undefined) continue;
            if (tup[3] === EFHIII_ENHANCEMENTS.stone || model.involvedCards.includes(tup)) {
              sc.push(origIdx);
              const hc = input.hand[origIdx];
              if (hc?.visibility === 'visible' && !hc.debuffed && hc.card.seal === 'gold') {
                const face = isFaceCard(hc.card, hasPareidolia);
                const isLow = hc.card.enhancement !== 'stone' && (hc.card.rank === '2' || hc.card.rank === '3' || hc.card.rank === '4' || hc.card.rank === '5');
                let triggers = 1;
                if (scoringPos === 0 && chadCount > 0) triggers += 2 * chadCount;
                if (face && sockCount > 0) triggers += sockCount;
                if (isLow && hackCount > 0) triggers += hackCount;
                if (seltzerCount > 0) triggers += seltzerCount;
                if (duskCount > 0) triggers += duskCount;
                goldSealMoney += 3 * triggers;
              }
              scoringPos++;
            }
          }
          scoringIndices = sc;

          const oxTriggered = oxTarget !== null && handId === oxTarget;
          const effectivePreDelta = oxTriggered ? -input.money : preDelta;

          let adjMidasOk = true;
          if (cashSensitive && (effectivePreDelta !== preDelta || goldSealMoney > 0)) {
            const adj = getDeltaModel(effectivePreDelta + goldSealMoney);
            if (adj) {
              model = adj;
              const adjPlayed = indices.map(i => preEncodedTuples[i]!.slice());
              model.actualCardsInHand = [];
              model.cards = adjPlayed;
              model.cardsInHand = heldVisibleIndices.map(i => preEncodedTuples[i]!.slice());
              model.compileCards();
              adjMidasOk = applyMidasMaskPreScoring(adjPlayed, indices, model);
            }
          }

          allowed = isHandCategoryAllowed(input, handId)
            && !(input.blind.bossId === 'the_psychic' && indices.length !== 5);
          if (!adjMidasOk) {
            // Fall through to visible-fallback below.
          } else if (!allowed) {
            chips = 0;
            mult = 0;
            score = 0;
            moneyDelta = 0;
            engine = 'boss-disallowed';
            scoreKind = 'exact';
          } else {
            const result = model.simulate();
            const r0 = Number(result[0]);
            const r1 = Number(result[1]);
            const scoreFloat = r0 * 10 ** r1;
            const r2 = result[2];
            const r3 = result[3];
            const chipsRaw = Array.isArray(r2) ? Number(r2[0]) * 10 ** Number(r2[1]) : Number(r2);
            const multRaw = Array.isArray(r3) ? Number(r3[0]) * 10 ** Number(r3[1]) : Number(r3);
            if (Number.isFinite(scoreFloat) && scoreFloat >= 0 && Number.isFinite(chipsRaw) && Number.isFinite(multRaw)) {
              const normalizedScore = scoreFloat > 0 && scoreFloat < 1e15 ? Number(scoreFloat.toPrecision(12)) : scoreFloat;
              score = normalizedScore < 1 ? 0 : Math.floor(normalizedScore);
              chips = Math.round(chipsRaw);
              mult = Math.round(multRaw * 100) / 100;
              moneyDelta = (model.earnedMoney || 0) + goldSealMoney + effectivePreDelta;
              engine = 'efhiii';
              const hasLuckyScoring = scoringIndices.some(i => {
                const hc = input.hand[i];
                return hc?.visibility === 'visible' && !hc.debuffed && hc.card.enhancement === 'lucky';
              });
              if (isHookWithHeldSensitive && heldVisibleIndices.length > 0) {
                scoreKind = 'estimate';
              } else if (hasRandomFloorJoker || hasLuckyScoring) {
                scoreKind = 'floor';
              } else {
                scoreKind = 'exact';
              }
            } else {
              handId = null;
            }
          }
        }
      }
    }

    if (handId === null) {
      const fb = scoreWithVisibleFallback(
        input,
        indices,
        heldVisibleIndices,
        effectiveHiddenHeld,
        Boolean(evalOpts.forceNoHeldBonus),
      );
      if (!fb) return null;
      handId = fb.handId;
      scoringIndices = fb.scoringIndices;
      chips = fb.chips;
      mult = fb.mult;
      score = fb.score;
      moneyDelta = fb.moneyDelta;
      allowed = fb.allowed;
      engine = fb.engine;
      scoreKind = fb.allowed ? 'estimate' : 'exact';
    }

    const scoringSet = new Set<number>(scoringIndices);
    const fillerIndices = indices.filter(i => !scoringSet.has(i));
    let playedGlass = 0;
    let triggersFace = false;
    let scoredEnhancedCount = 0;
    for (const i of indices) {
      const hc = input.hand[i];
      if (!hc || hc.visibility !== 'visible') continue;
      if (hc.card.enhancement === 'glass') playedGlass++;
      if (scoringSet.has(i) && !hc.debuffed) {
        if (isFaceCard(hc.card, hasPareidolia)) triggersFace = true;
        if (hc.card.enhancement !== 'none') scoredEnhancedCount++;
      }
    }

    let heldBlueSeals = 0;
    let heldGoldCards = 0;
    let heldSteelCount = 0;
    let heldBaronKings = 0;
    let heldMoonQueens = 0;
    for (const i of heldVisibleIndices) {
      const hc = input.hand[i];
      if (!hc || hc.visibility !== 'visible' || hc.debuffed) continue;
      if (hc.card.seal === 'blue') heldBlueSeals++;
      if (hc.card.enhancement === 'gold') heldGoldCards++;
      if (hc.card.enhancement === 'steel') heldSteelCount++;
      if (hasBaron && hc.card.rank === 'K') heldBaronKings++;
      if (hasMoon && hc.card.rank === 'Q') heldMoonQueens++;
    }

    return {
      rowIndex,
      indices,
      scoringIndices,
      fillerIndices,
      heldVisibleIndices,
      handId,
      allowed,
      chips,
      mult,
      score,
      moneyDelta,
      scoreKind,
      engine,
      breaksHalf: hasHalf && indices.length > 3,
      triggersSquare: hasSquare && indices.length === 4,
      triggersFace,
      scoredEnhancedCount,
      playedGlass,
      heldBlueSeals,
      heldGoldCards,
      heldSteelCount,
      heldBaronKings,
      heldMoonQueens,
      playedKey: indices.join(','),
    };
  };

  return {
    hasEfhiii: baseModel !== null,
    limitations,
    evaluateSelection,
  };
}

export interface ProjectTargetCardInput {
  readonly card: CardSpec;
  readonly debuffed: boolean;
}

export interface ProjectTargetScoreOptions {
  readonly keptCards?: readonly ProjectTargetCardInput[] | undefined;
  readonly retainedHeldCards?: readonly ProjectTargetCardInput[] | undefined;
  readonly flushSuit?: Suit | null | undefined;
}

function isSuitDebuffedByBoss(bossId: string | null, suit: Suit): boolean {
  return (bossId === 'the_goad' && suit === 'S')
    || (bossId === 'the_head' && suit === 'H')
    || (bossId === 'the_window' && suit === 'D')
    || (bossId === 'the_club' && suit === 'C');
}

function isOddRank(rank: Rank): boolean {
  return rank === 'A' || rank === '9' || rank === '7' || rank === '5' || rank === '3';
}

function isEvenRank(rank: Rank): boolean {
  return rank === '10' || rank === '8' || rank === '6' || rank === '4' || rank === '2';
}

function isFibonacciRank(rank: Rank): boolean {
  return rank === 'A' || rank === '2' || rank === '3' || rank === '5' || rank === '8';
}

/** H1-pure expected score estimator for a completed target hand project (strictly from observed board + kept visible cards).
 * Never invents unseen draws; applies boss modifiers (The Arm, The Flint, The Ox, suit debuffs), kept card enhancements/synergies,
 * retained held Steel/Baron/Shoot triggers, Blueprint/Brainstorm copies, Baseball, and Amber Acorn unordered belief. */
export function estimateProjectTargetScore(
  input: RoundInput,
  handId: HandId,
  options: ProjectTargetScoreOptions = {},
): number {
  const stat = input.hands[handId];
  let chips = stat.chips;
  let baseMult = stat.mult;
  if (input.blind.bossId === 'the_arm' && stat.level > 1) {
    const [dC, dM] = HAND_LEVEL_DELTAS[handId];
    chips = Math.max(0, chips - dC);
    baseMult = Math.max(1, baseMult - dM);
  }
  if (input.blind.bossId === 'the_flint') {
    chips = Math.round(chips / 2);
    baseMult = Math.max(1, Math.round(baseMult / 2));
  }

  const knownJokers = effectiveKnownJokers(input);
  const activeIds = new Set(knownJokers.filter(j => !j.debuffed).map(j => j.catalogId));
  const hasSmeared = activeIds.has('smeared');
  const hasPareidolia = activeIds.has('pareidolia');
  const hasFourFingers = activeIds.has('four_fingers');
  const hasOops = activeIds.has('oops');
  const unorderedBelief = usesUnorderedJokerBelief(input);

  const effectiveSlots = unorderedBelief
    ? knownJokers.map(j => ({ own: j, debuffed: !j || j.debuffed, effect: j }))
    : input.jokers.map((joker, idx) => ({
        own: joker,
        debuffed: !joker || joker.debuffed,
        effect: resolveCopiedJoker(input.jokers, idx),
      }));

  const baseballCount = effectiveSlots.filter(s => !s.debuffed && s.effect?.catalogId === 'baseball').length;
  const mimeCount = effectiveSlots.filter(s => !s.debuffed && s.effect?.catalogId === 'mime').length;
  const sockCount = effectiveSlots.filter(s => !s.debuffed && s.effect?.catalogId === 'sock_and_buskin').length;
  const hackCount = effectiveSlots.filter(s => !s.debuffed && s.effect?.catalogId === 'hack').length;
  const stencilCount = knownJokers.filter(j => j.catalogId === 'stencil').length;
  const emptyJokerSlots = Math.max(0, input.jokerSlots - input.jokers.length);

  const flushSuit = handId === 'flush' ? (options.flushSuit ?? null) : null;
  const flushSuitDebuffed = flushSuit !== null && isSuitDebuffedByBoss(input.blind.bossId, flushSuit);
  const keptCards = options.keptCards ?? [];
  const targetScoredLen = handId === 'high_card' ? 1
    : handId === 'pair' ? 2
      : handId === 'three_kind' ? 3
        : handId === 'two_pair' || handId === 'four_kind' ? 4
          : (handId === 'flush' || handId === 'straight') && hasFourFingers ? 4 : 5;

  const isFace = (card: CardSpec): boolean =>
    hasPareidolia || (card.enhancement !== 'stone' && (card.rank === 'J' || card.rank === 'Q' || card.rank === 'K'));

  const suitMatchesTarget = (cardSuit: Suit, target: Suit): boolean => {
    if (!hasSmeared) return cardSuit === target;
    return (cardSuit === 'H' || cardSuit === 'D') === (target === 'H' || target === 'D');
  };

  let keptHasFace = false;
  if (keptCards.length > 0) {
    let seenFirstFace = false;
    for (const kc of keptCards) {
      if (kc.debuffed) continue;
      const c = kc.card;
      const face = isFace(c);
      const isFirstFace = face && !seenFirstFace;
      if (face) {
        keptHasFace = true;
        seenFirstFace = true;
      }
      const retriggers = 1
        + (c.seal === 'red' ? 1 : 0)
        + (face ? sockCount : 0)
        + (c.enhancement !== 'stone' && (c.rank === '2' || c.rank === '3' || c.rank === '4' || c.rank === '5') ? hackCount : 0);

      for (let t = 0; t < retriggers; t++) {
        chips += (c.enhancement === 'stone' ? 50 : baseRankChipsOnly(c))
          + (c.extraChips ?? 0)
          + (c.enhancement === 'bonus' ? 30 : 0);
        if (c.edition === 'foil') chips += 50;
        if (c.enhancement === 'mult') baseMult += 4;
        if (c.edition === 'holographic') baseMult += 10;
        if (c.enhancement === 'glass') baseMult *= 2;
        if (c.edition === 'polychrome') baseMult *= 1.5;

        // Per-card scoring jokers strictly on observed non-debuffed kept cards.
        for (const slot of effectiveSlots) {
          if (slot.debuffed || !slot.effect) continue;
          const k = slot.effect.catalogId;
          if (k === 'photograph' && isFirstFace) {
            baseMult *= 2;
          } else if (k === 'smiley' && face) {
            baseMult += 5;
          } else if (k === 'scary_face' && face) {
            chips += 30;
          } else if (k === 'triboulet' && c.enhancement !== 'stone' && (c.rank === 'K' || c.rank === 'Q')) {
            baseMult *= 2;
          } else if (k === 'scholar' && c.enhancement !== 'stone' && c.rank === 'A') {
            chips += 20;
            baseMult += 4;
          } else if (k === 'fibonacci' && c.enhancement !== 'stone' && isFibonacciRank(c.rank)) {
            baseMult += 8;
          } else if (k === 'odd_todd' && c.enhancement !== 'stone' && isOddRank(c.rank)) {
            chips += 31;
          } else if (k === 'even_steven' && c.enhancement !== 'stone' && isEvenRank(c.rank)) {
            baseMult += 4;
          } else if (k === 'walkie_talkie' && c.enhancement !== 'stone' && (c.rank === '10' || c.rank === '4')) {
            chips += 10;
            baseMult += 4;
          } else if (c.enhancement !== 'stone') {
            const wild = c.enhancement === 'wild';
            if (k === 'ancient' && slot.effect.targetSuit !== null && (wild || suitMatchesTarget(c.suit, slot.effect.targetSuit))) {
              baseMult *= 1.5;
            } else if (k === 'greedy_joker' && (wild || suitMatchesTarget(c.suit, 'D'))) baseMult += 3;
            else if (k === 'lusty_joker' && (wild || suitMatchesTarget(c.suit, 'H'))) baseMult += 3;
            else if (k === 'wrathful_joker' && (wild || suitMatchesTarget(c.suit, 'S'))) baseMult += 3;
            else if (k === 'gluttenous_joker' && (wild || suitMatchesTarget(c.suit, 'C'))) baseMult += 3;
            else if (k === 'arrowhead' && (wild || suitMatchesTarget(c.suit, 'S'))) chips += 50;
            else if (k === 'onyx_agate' && (wild || suitMatchesTarget(c.suit, 'C'))) baseMult += 7;
            else if (k === 'bloodstone' && (wild || suitMatchesTarget(c.suit, 'H'))) baseMult *= hasOops ? 1.5 : 1.22;
          }
        }
      }
    }
    // Missing cards needed to complete the target hand (conservative base rank chips + guaranteed Flush suit triggers).
    const missingCards = Math.max(0, targetScoredLen - keptCards.length);
    if (missingCards > 0 && !flushSuitDebuffed) {
      chips += 7 * missingCards;
      if (flushSuit !== null) {
        for (const slot of effectiveSlots) {
          if (slot.debuffed || !slot.effect) continue;
          const k = slot.effect.catalogId;
          if (k === 'ancient' && slot.effect.targetSuit !== null && suitMatchesTarget(flushSuit, slot.effect.targetSuit)) {
            baseMult *= 1.5 ** missingCards;
          } else if (k === 'greedy_joker' && suitMatchesTarget(flushSuit, 'D')) baseMult += 3 * missingCards;
          else if (k === 'lusty_joker' && suitMatchesTarget(flushSuit, 'H')) baseMult += 3 * missingCards;
          else if (k === 'wrathful_joker' && suitMatchesTarget(flushSuit, 'S')) baseMult += 3 * missingCards;
          else if (k === 'gluttenous_joker' && suitMatchesTarget(flushSuit, 'C')) baseMult += 3 * missingCards;
          else if (k === 'arrowhead' && suitMatchesTarget(flushSuit, 'S')) chips += 50 * missingCards;
          else if (k === 'onyx_agate' && suitMatchesTarget(flushSuit, 'C')) baseMult += 7 * missingCards;
          else if (k === 'bloodstone' && suitMatchesTarget(flushSuit, 'H')) baseMult *= (hasOops ? 1.5 : 1.22) ** missingCards;
        }
      }
    }
  } else {
    const expectedCardChips = flushSuitDebuffed ? 0
      : handId === 'high_card' ? 11
        : handId === 'pair' ? 18
          : handId === 'three_kind' ? 24
            : handId === 'two_pair' ? 30
              : 35;
    chips += expectedCardChips;
    if (flushSuit !== null && !flushSuitDebuffed) {
      for (const slot of effectiveSlots) {
        if (slot.debuffed || !slot.effect) continue;
        const k = slot.effect.catalogId;
        if (k === 'ancient' && slot.effect.targetSuit !== null && suitMatchesTarget(flushSuit, slot.effect.targetSuit)) {
          baseMult *= 1.5 ** targetScoredLen;
        } else if (k === 'greedy_joker' && suitMatchesTarget(flushSuit, 'D')) baseMult += 3 * targetScoredLen;
        else if (k === 'lusty_joker' && suitMatchesTarget(flushSuit, 'H')) baseMult += 3 * targetScoredLen;
        else if (k === 'wrathful_joker' && suitMatchesTarget(flushSuit, 'S')) baseMult += 3 * targetScoredLen;
        else if (k === 'gluttenous_joker' && suitMatchesTarget(flushSuit, 'C')) baseMult += 3 * targetScoredLen;
        else if (k === 'arrowhead' && suitMatchesTarget(flushSuit, 'S')) chips += 50 * targetScoredLen;
        else if (k === 'onyx_agate' && suitMatchesTarget(flushSuit, 'C')) baseMult += 7 * targetScoredLen;
        else if (k === 'bloodstone' && suitMatchesTarget(flushSuit, 'H')) baseMult *= (hasOops ? 1.5 : 1.22) ** targetScoredLen;
      }
    }
  }

  // Retained visible held-in-hand triggers (Steel, Baron K, Shoot the Moon Q) kept alongside the project.
  const retainedHeldCards = options.retainedHeldCards ?? [];
  for (const hc of retainedHeldCards) {
    if (hc.debuffed) continue;
    const c = hc.card;
    const heldReps = 1 + (c.seal === 'red' ? 1 : 0) + mimeCount;
    for (let t = 0; t < heldReps; t++) {
      if (c.enhancement === 'steel') baseMult *= 1.5;
      if (c.enhancement !== 'stone' && c.rank === 'Q') {
        for (const slot of effectiveSlots) {
          if (!slot.debuffed && slot.effect?.catalogId === 'shoot_the_moon') baseMult += 13;
        }
      }
      if (c.enhancement !== 'stone' && c.rank === 'K') {
        for (const slot of effectiveSlots) {
          if (!slot.debuffed && slot.effect?.catalogId === 'baron') baseMult *= 1.5;
        }
      }
    }
  }

  const oxTarget = resolveOxTargetHand(input);
  const effectiveMoney = oxTarget !== null && handId === oxTarget ? 0 : input.money;
  const halfEligible = handId === 'high_card' || handId === 'pair' || handId === 'three_kind';

  const slotContribs = effectiveSlots.map(slot => {
    let addChips = 0;
    let addMult = 0;
    let xMult = 1;
    if (!slot.own) return { addChips, addMult, xMult };
    if (!slot.debuffed) {
      const ed = slot.own.edition ?? 'base';
      if (ed === 'foil') addChips += 50;
      else if (ed === 'holographic') addMult += 10;
      const eff = slot.effect;
      if (eff) {
        const k = eff.catalogId;
        const ht = HAND_TYPE_JOKERS[k];
        if (ht) {
          if (CONTAINED_HANDS[ht.need]?.has(handId)) {
            if (ht.chips) addChips += ht.chips;
            if (ht.mult) addMult += ht.mult;
            if (ht.xmult) xMult *= ht.xmult;
          }
        } else if (k === 'joker') addMult += 4;
        else if (k === 'gros_michel') addMult += 15;
        else if (k === 'cavendish') xMult *= 3;
        else if (k === 'stuntman') addChips += 250;
        else if (k === 'half_joker' && halfEligible) addMult += 20;
        else if (k === 'supernova') addMult += stat.playedRun + 1;
        else if (k === 'card_sharp' && stat.playedRound > 0) xMult *= 3;
        else if (k === 'acrobat' && input.handsLeft === 1) xMult *= 3;
        else if (k === 'mystic_summit' && input.discardsLeft === 0) addMult += 15;
        else if (k === 'abstract_joker') addMult += 3 * input.jokers.length;
        else if (k === 'banner') addChips += 30 * input.discardsLeft;
        else if (k === 'bull') addChips += 2 * Math.max(0, effectiveMoney);
        else if (k === 'bootstraps') addMult += 2 * Math.floor(Math.max(0, effectiveMoney) / 5);
        else if (k === 'stencil') xMult *= Math.max(1, emptyJokerSlots + stencilCount);
        else if (k === 'drivers_license') {
          const enh = getCounter(eff, 'enhanced');
          if (enh !== null && enh >= 16) xMult *= 3;
        } else if (k === 'swashbuckler') {
          let sumSell = 0;
          for (const other of knownJokers) {
            if (other && other !== slot.own && other.sellValue !== null) sumSell += other.sellValue;
          }
          addMult += sumSell;
        } else if (k === 'ride_the_bus') {
          if (!hasPareidolia && !keptHasFace) {
            const m = getCounter(eff, 'mult');
            if (m !== null) addMult += m + 1;
          }
        } else if (k === 'green_joker') {
          const m = getCounter(eff, 'mult', 'greenMult');
          if (m !== null) {
            const hookDiscardsHeld = input.blind.bossId === 'the_hook' && input.hand.length > (halfEligible ? 3 : 5);
            addMult += Math.max(0, m + (hookDiscardsHeld ? 0 : 1));
          }
        } else if (k === 'trousers') {
          const m = getCounter(eff, 'mult');
          if (m !== null) addMult += m + (CONTAINED_HANDS.two_pair?.has(handId) ? 2 : 0);
        } else if (k === 'runner') {
          const c = getCounter(eff, 'chips');
          if (c !== null) addChips += c + (CONTAINED_HANDS.straight?.has(handId) ? 15 : 0);
        } else if (k === 'obelisk') {
          const baseX100 = getCounter(eff, 'x100') ?? 100;
          const nextX100 = isObeliskMostPlayedHand(input.hands, handId) ? 100 : baseX100 + 20;
          if (nextX100 > 100) xMult *= nextX100 / 100;
        } else {
          const c = getCounter(eff, 'chips');
          const m = getCounter(eff, 'mult');
          const x100 = getCounter(eff, 'x100');
          if (c !== null) addChips += c;
          if (m !== null) addMult += m;
          if (x100 !== null && x100 > 100) xMult *= x100 / 100;
        }
      }
      if (ed === 'polychrome') xMult *= 1.5;
    }
    if (baseballCount > 0) {
      const rarity = ALL_JOKER_FACTS[slot.own.catalogId]?.rarity ?? 0;
      if (rarity === 2) {
        for (let b = 0; b < baseballCount; b++) xMult *= 1.5;
      }
    }
    return { addChips, addMult, xMult };
  });

  let finalMult: number;
  if (unorderedBelief) {
    let allX = 1;
    for (const sc of slotContribs) {
      chips += sc.addChips;
      allX *= sc.xMult;
    }
    const calibratedPerms = input.jokerBelief?.kind === 'unordered_multiset'
      ? input.jokerBelief.consistentPermutations
      : undefined;
    if (calibratedPerms && calibratedPerms.length > 0) {
      let multSum = 0;
      for (const perm of calibratedPerms) {
        let pm = baseMult;
        for (const idx of perm) {
          const sc = slotContribs[idx]!;
          pm += sc.addMult;
          pm *= sc.xMult;
        }
        multSum += pm;
      }
      finalMult = multSum / calibratedPerms.length;
    } else {
      let expectedMult = baseMult * allX;
      for (let i = 0; i < slotContribs.length; i++) {
        const sc = slotContribs[i]!;
        if (sc.addMult <= 0) continue;
        const otherXs: number[] = [];
        for (let j = 0; j < slotContribs.length; j++) {
          if (j !== i) otherXs.push(slotContribs[j]!.xMult);
        }
        expectedMult += sc.addMult * sc.xMult * expectedPermutationMultFactor(otherXs);
      }
      finalMult = expectedMult;
    }
  } else {
    let mult = baseMult;
    for (const sc of slotContribs) {
      chips += sc.addChips;
      mult += sc.addMult;
      mult *= sc.xMult;
    }
    finalMult = mult;
  }

  if (input.vouchers.includes('v_observatory')) {
    const pCount = input.heldPlanets[handId] ?? 0;
    for (let i = 0; i < pCount; i++) finalMult *= 1.5;
  }
  if (input.deckId === 'plasma') {
    chips = finalMult = Math.floor((chips + finalMult) / 2);
  }
  const rawScore = chips * finalMult;
  const normalized = rawScore > 0 && rawScore < 1e15 ? Number(rawScore.toPrecision(12)) : rawScore;
  return normalized < 1 ? 0 : Math.floor(normalized);
}

export function estimateTargetHandScore(input: RoundInput, handId: HandId): number {
  return estimateProjectTargetScore(input, handId);
}

const VOLATILE_MOUTH_HIGH_CARD_JOKERS = new Set([
  'photograph', 'ancient', 'idol', 'triboulet', 'scholar', 'scary_face', 'smiley',
  'fibonacci', 'even_steven', 'odd_todd', 'walkie_talkie', 'greedy_joker', 'lusty_joker',
  'wrathful_joker', 'gluttenous_joker', 'arrowhead', 'onyx_agate', 'bloodstone', 'hiker',
  'sock_and_buskin', 'hack', 'hanging_chad', 'dusk', 'selzer',
  'blackboard', 'baron', 'shoot_the_moon', 'raised_fist', 'mime',
  'flower_pot', 'seeing_double', 'mystic_summit', 'acrobat', 'loyalty_card',
]);

function baseRankChipsOnly(card: CardSpec): number {
  if (card.enhancement === 'stone') return 8;
  if (card.rank === 'A') return 11;
  if (card.rank === 'K' || card.rank === 'Q' || card.rank === 'J' || card.rank === '10') return 10;
  return Number(card.rank) || 8;
}

/** Conservative non-volatile repeatable score of a High Card play on subsequent hands of The Mouth.
 * Excludes volatile card modifiers (Glass, Steel, Mult, Bonus, Foil/Holo/Poly, Red Seal) and
 * card/hand-composition-dependent jokers (Blackboard, Ancient, Photograph, Scholar, Baron, etc.),
 * keeping only unconditional hand levels, editions, flat/scaling jokers, and repeat Card Sharp. */
export function scoreMouthHighCardRepeatable(input: RoundInput, playedIndices: readonly number[]): number {
  const stat = input.hands.high_card;
  let cardChips = 8;
  for (const idx of playedIndices) {
    const hc = input.hand[idx];
    if (hc?.visibility === 'visible' && !hc.debuffed) {
      cardChips = Math.max(cardChips, baseRankChipsOnly(hc.card));
    }
  }
  let chips = stat.chips + cardChips;
  let mult = stat.mult;
  if (input.blind.bossId === 'the_arm' && stat.level > 1) {
    const [dC, dM] = HAND_LEVEL_DELTAS.high_card;
    chips = Math.max(0, chips - dC);
    mult = Math.max(1, mult - dM);
  }
  if (input.blind.bossId === 'the_flint') {
    chips = Math.round(chips / 2);
    mult = Math.max(1, Math.round(mult / 2));
  }

  const knownJokers = effectiveKnownJokers(input);
  const activeIds = new Set(knownJokers.filter(j => !j.debuffed).map(j => j.catalogId));
  const hasPareidolia = activeIds.has('pareidolia');
  const effectiveSlots = input.jokers.map((joker, idx) => ({
    own: joker,
    debuffed: !joker || joker.debuffed,
    effect: resolveCopiedJoker(input.jokers, idx),
  }));
  const baseballCount = effectiveSlots.filter(s => !s.debuffed && s.effect?.catalogId === 'baseball').length;
  const stencilCount = knownJokers.filter(j => j.catalogId === 'stencil').length;
  const emptyJokerSlots = Math.max(0, input.jokerSlots - input.jokers.length);

  for (const slot of effectiveSlots) {
    if (!slot.own) continue;
    if (!slot.debuffed) {
      const ed = slot.own.edition ?? 'base';
      if (ed === 'foil') chips += 50;
      else if (ed === 'holographic') mult += 10;

      const eff = slot.effect;
      if (eff && !VOLATILE_MOUTH_HIGH_CARD_JOKERS.has(eff.catalogId)) {
        const k = eff.catalogId;
        const ht = HAND_TYPE_JOKERS[k];
        if (ht) {
          if (CONTAINED_HANDS[ht.need]?.has('high_card')) {
          if (ht.chips) chips += ht.chips;
          if (ht.mult) mult += ht.mult;
          if (ht.xmult) mult *= ht.xmult;
        }
      } else if (k === 'joker') mult += 4;
      else if (k === 'gros_michel') mult += 15;
      else if (k === 'cavendish') mult *= 3;
      else if (k === 'stuntman') chips += 250;
      else if (k === 'half_joker') mult += 20;
      else if (k === 'supernova') mult += stat.playedRun + 1;
      else if (k === 'banner') chips += 30 * input.discardsLeft;
      else if (k === 'card_sharp') mult *= 3; // Repeat hands 2..H on The Mouth always match playedRound > 0.
      else if (k === 'abstract_joker') mult += 3 * input.jokers.length;
      else if (k === 'stencil') mult *= Math.max(1, emptyJokerSlots + stencilCount);
      else if (k === 'drivers_license') {
        const enh = getCounter(eff, 'enhanced');
        if (enh !== null && enh >= 16) mult *= 3;
      } else if (k === 'ride_the_bus') {
        if (!hasPareidolia) {
          const m = getCounter(eff, 'mult');
          if (m !== null) mult += m + 1;
        }
      } else if (k === 'green_joker') {
        const m = getCounter(eff, 'mult', 'greenMult');
        if (m !== null) {
          const hookDiscardsHeld = input.blind.bossId === 'the_hook' && input.hand.length > 1;
          mult += Math.max(0, m + (hookDiscardsHeld ? 0 : 1));
        }
      } else if (k === 'bull') chips += 2 * Math.max(0, input.money);
      else if (k === 'bootstraps') mult += 2 * Math.floor(Math.max(0, input.money) / 5);
      else if (k === 'swashbuckler') {
        let sumSell = 0;
        for (const other of knownJokers) {
          if (other && other !== slot.own && other.sellValue !== null) sumSell += other.sellValue;
        }
        mult += sumSell;
      } else if (k === 'square' || k === 'runner') {
        const c = getCounter(eff, 'chips');
        if (c !== null) chips += c;
      } else if (k === 'trousers') {
        const m = getCounter(eff, 'mult');
        if (m !== null) mult += m;
      } else if (k === 'obelisk') {
        const baseX100 = getCounter(eff, 'x100') ?? 100;
        const nextX100 = isObeliskMostPlayedHand(input.hands, 'high_card') ? 100 : baseX100 + 20;
        if (nextX100 > 100) mult *= nextX100 / 100;
      } else {
        const c = getCounter(eff, 'chips');
        const m = getCounter(eff, 'mult');
        const x100 = getCounter(eff, 'x100');
        if (c !== null) chips += c;
        if (m !== null) mult += m;
        if (x100 !== null && x100 > 100) mult *= x100 / 100;
      }
    }

      if (ed === 'polychrome') mult *= 1.5;
    }
    if (baseballCount > 0) {
      const rarity = ALL_JOKER_FACTS[slot.own.catalogId]?.rarity ?? 0;
      if (rarity === 2) {
        for (let b = 0; b < baseballCount; b++) mult *= 1.5;
      }
    }
  }

  if (input.vouchers.includes('v_observatory')) {
    const pCount = input.heldPlanets.high_card ?? 0;
    for (let i = 0; i < pCount; i++) mult *= 1.5;
  }
  if (input.deckId === 'plasma') {
    chips = mult = Math.floor((chips + mult) / 2);
  }
  const rawScore = chips * mult;
  const normalized = rawScore > 0 && rawScore < 1e15 ? Number(rawScore.toPrecision(12)) : rawScore;
  return normalized < 1 ? 0 : Math.floor(normalized);
}

/** Target hand score estimator used strictly for The Mouth opening project evaluation (handsUsed === 0).
 * Accounts for unconditional jokers, editions, Baseball, and suit-specific flush synergies (e.g. Ancient),
 * without assuming Blackboard/Glass/Steel/Photograph. */
export function estimateMouthOpeningHandScore(
  input: RoundInput,
  handId: HandId,
  flushSuit: Suit | null = null,
): number {
  const stat = input.hands[handId];
  const expectedCardChips = handId === 'high_card' ? 8
    : handId === 'pair' ? 16
      : handId === 'three_kind' ? 24
        : handId === 'two_pair' ? 30
          : 35;
  let chips = stat.chips + expectedCardChips;
  let mult = stat.mult;

  const knownJokers = effectiveKnownJokers(input);
  const activeIds = new Set(knownJokers.filter(j => !j.debuffed).map(j => j.catalogId));
  const hasSmeared = activeIds.has('smeared');
  const hasFourFingers = activeIds.has('four_fingers');
  const flushCards = hasFourFingers ? 4 : 5;
  const effectiveSlots = input.jokers.map((joker, idx) => ({
    own: joker,
    debuffed: !joker || joker.debuffed,
    effect: resolveCopiedJoker(input.jokers, idx),
  }));
  const baseballCount = effectiveSlots.filter(s => !s.debuffed && s.effect?.catalogId === 'baseball').length;
  const stencilCount = knownJokers.filter(j => j.catalogId === 'stencil').length;
  const emptyJokerSlots = Math.max(0, input.jokerSlots - input.jokers.length);

  // Per-card suit triggers when evaluating a specific Flush suit on The Mouth opening.
  if (handId === 'flush' && flushSuit !== null) {
    const suitMatches = (target: Suit): boolean => {
      if (!hasSmeared) return flushSuit === target;
      const redA = flushSuit === 'H' || flushSuit === 'D';
      const redB = target === 'H' || target === 'D';
      return redA === redB;
    };
    for (const slot of effectiveSlots) {
      if (slot.debuffed || !slot.effect) continue;
      const k = slot.effect.catalogId;
      if (k === 'ancient' && slot.effect.targetSuit !== null && suitMatches(slot.effect.targetSuit)) {
        mult *= 1.5 ** flushCards;
      } else if (k === 'greedy_joker' && suitMatches('D')) mult += 3 * flushCards;
      else if (k === 'lusty_joker' && suitMatches('H')) mult += 3 * flushCards;
      else if (k === 'wrathful_joker' && suitMatches('S')) mult += 3 * flushCards;
      else if (k === 'gluttenous_joker' && suitMatches('C')) mult += 3 * flushCards;
      else if (k === 'arrowhead' && suitMatches('S')) chips += 50 * flushCards;
      else if (k === 'onyx_agate' && suitMatches('C')) mult += 7 * flushCards;
    }
  }

  for (const slot of effectiveSlots) {
    if (!slot.own) continue;
    if (!slot.debuffed) {
      const ed = slot.own.edition ?? 'base';
      if (ed === 'foil') chips += 50;
      else if (ed === 'holographic') mult += 10;

      const eff = slot.effect;
      if (eff && !VOLATILE_MOUTH_HIGH_CARD_JOKERS.has(eff.catalogId)) {
        const k = eff.catalogId;
        const ht = HAND_TYPE_JOKERS[k];
        if (ht) {
          if (CONTAINED_HANDS[ht.need]?.has(handId)) {
          if (ht.chips) chips += ht.chips;
          if (ht.mult) mult += ht.mult;
          if (ht.xmult) mult *= ht.xmult;
        }
      } else if (k === 'joker') mult += 4;
      else if (k === 'gros_michel') mult += 15;
      else if (k === 'cavendish') mult *= 3;
      else if (k === 'stuntman') chips += 250;
      else if (k === 'half_joker' && (handId === 'high_card' || handId === 'pair' || handId === 'three_kind')) mult += 20;
      else if (k === 'supernova') mult += stat.playedRun + 1;
      else if (k === 'banner') chips += 30 * input.discardsLeft;
      else if (k === 'card_sharp' && input.handsLeft >= 2) mult *= (1 + 3 * (input.handsLeft - 1)) / input.handsLeft;
      else if (k === 'abstract_joker') mult += 3 * input.jokers.length;
      else if (k === 'stencil') mult *= Math.max(1, emptyJokerSlots + stencilCount);
      else if (k === 'drivers_license') {
        const enh = getCounter(eff, 'enhanced');
        if (enh !== null && enh >= 16) mult *= 3;
      } else if (k === 'green_joker' || k === 'ride_the_bus') {
        const m = getCounter(eff, 'mult', 'greenMult');
        if (m !== null) mult += m + 1;
      } else if (k === 'bull') chips += 2 * Math.max(0, input.money);
      else if (k === 'bootstraps') mult += 2 * Math.floor(Math.max(0, input.money) / 5);
      else if (k === 'swashbuckler') {
        let sumSell = 0;
        for (const other of knownJokers) {
          if (other && other !== slot.own && other.sellValue !== null) sumSell += other.sellValue;
        }
        mult += sumSell;
      } else if (k === 'trousers') {
        const m = getCounter(eff, 'mult');
        if (m !== null) mult += m + (CONTAINED_HANDS.two_pair?.has(handId) ? 2 : 0);
      } else if (k === 'runner') {
        const c = getCounter(eff, 'chips');
        if (c !== null) chips += c + (CONTAINED_HANDS.straight?.has(handId) ? 15 : 0);
      } else {
        const c = getCounter(eff, 'chips');
        const m = getCounter(eff, 'mult');
        const x100 = getCounter(eff, 'x100');
        if (c !== null) chips += c;
        if (m !== null) mult += m;
        if (x100 !== null && x100 > 100) mult *= x100 / 100;
      }
    }

      if (ed === 'polychrome') mult *= 1.5;
    }
    if (baseballCount > 0) {
      const rarity = ALL_JOKER_FACTS[slot.own.catalogId]?.rarity ?? 0;
      if (rarity === 2) {
        for (let b = 0; b < baseballCount; b++) mult *= 1.5;
      }
    }
  }

  if (input.vouchers.includes('v_observatory')) {
    const pCount = input.heldPlanets[handId] ?? 0;
    for (let i = 0; i < pCount; i++) mult *= 1.5;
  }
  if (input.deckId === 'plasma') {
    chips = mult = Math.floor((chips + mult) / 2);
  }
  const rawScore = chips * mult;
  const normalized = rawScore > 0 && rawScore < 1e15 ? Number(rawScore.toPrecision(12)) : rawScore;
  return normalized < 1 ? 0 : Math.floor(normalized);
}

export const ALL_HAND_IDS_ORDERED: readonly HandId[] = ALL_HAND_IDS;

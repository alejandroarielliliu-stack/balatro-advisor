/** Boundary adapter between BalatroBot visible snapshots and the pure P1 `round-engine` contract.
 * Enforces strict H1 guards (rejects `seed`, `cards`, `deckMultiset` in SELECTING_HAND, never reads hidden card fields),
 * translates tooltips/counters into canonical v1 fields, preserves P0-compatible return shapes,
 * and handles partial v0 test views without fabricating absent v1 statistics. */
import { ALL_JOKER_FACTS } from '../../dist/src/catalog/all-joker-facts.js';
import { BOSS_CATALOG } from '../../dist/src/catalog/bosses.js';
import { HAND_BASES, HAND_NAMES, RANKS } from '../../dist/src/catalog/initial.js';
import { PLANET_HANDS } from '../../dist/src/rules/planet.js';
import { parseCardPermanentBonus } from '../../tools/playtest-visible-state.mjs';
import { ALL_HAND_IDS } from './round-engine/contract.ts';
import { recommendRoundActionWithTelemetry } from './round-engine/recommend.ts';
import { createRoundScorer } from './round-engine/scorer.ts';

const VALID_RANKS = new Set(RANKS);
const VALID_SUITS = new Set(['S', 'H', 'D', 'C']);

const OBSERVED_HAND_TO_ID = {
  'High Card': 'high_card',
  Pair: 'pair',
  'Two Pair': 'two_pair',
  'Three of a Kind': 'three_kind',
  Straight: 'straight',
  Flush: 'flush',
  'Full House': 'full_house',
  'Four of a Kind': 'four_kind',
  'Straight Flush': 'straight_flush',
  'Five of a Kind': 'five_kind',
  'Flush House': 'flush_house',
  'Flush Five': 'flush_five',
};

const HAND_ID_TO_OBSERVED = Object.fromEntries(
  Object.entries(OBSERVED_HAND_TO_ID).map(([name, id]) => [id, name]),
);

const ART_ID_TO_CATALOG_ID = new Map(
  Object.entries(ALL_JOKER_FACTS).map(([catalogId, fact]) => [fact.artId, catalogId]),
);
ART_ID_TO_CATALOG_ID.set('j_seltzer', 'selzer');
ART_ID_TO_CATALOG_ID.set('j_canio', 'caino');
ART_ID_TO_CATALOG_ID.set('j_spare_trousers', 'trousers');

const BOSS_NAME_TO_ID = new Map(BOSS_CATALOG.map(b => [b.nameEn, b.id]));

const EDITION_MAP = {
  NONE: 'base', BASE: 'base', FOIL: 'foil', HOLO: 'holographic',
  HOLOGRAPHIC: 'holographic', POLYCHROME: 'polychrome', NEGATIVE: 'negative',
};
const ENHANCEMENT_MAP = {
  NONE: 'none', BONUS: 'bonus', MULT: 'mult', WILD: 'wild',
  GLASS: 'glass', STEEL: 'steel', STONE: 'stone', GOLD: 'gold', LUCKY: 'lucky',
};
const SEAL_MAP = { NONE: 'none', GOLD: 'gold', RED: 'red', BLUE: 'blue', PURPLE: 'purple' };

const SUIT_TEXT_MAP = [
  [/\bSpades?\b/i, 'S'],
  [/\bHearts?\b/i, 'H'],
  [/\bDiamonds?\b/i, 'D'],
  [/\bClubs?\b/i, 'C'],
];
const RANK_TEXT_MAP = {
  '2': '2', '3': '3', '4': '4', '5': '5', '6': '6', '7': '7', '8': '8', '9': '9', '10': '10',
  jack: 'J', queen: 'Q', king: 'K', ace: 'A',
};

function isCardHidden(card) {
  return !card || Boolean(card.state?.hidden) || (Array.isArray(card.state) && card.state.includes('HIDDEN'));
}

function isCardDebuffed(card) {
  if (!card) return true;
  if (card.state?.debuff || (Array.isArray(card.state) && card.state.includes('DEBUFF'))) return true;
  return /All abilities are disabled/i.test(String(card.value?.effect ?? ''));
}

function isCardForced(card, bossId = null) {
  if (!card) return false;
  if (
    card.forced
    || card.forced_highlight
    || card.state?.forced
    || card.state?.forced_highlight
    || (Array.isArray(card.state) && (card.state.includes('FORCED') || card.state.includes('FORCED_HIGHLIGHT')))
  ) {
    return true;
  }
  if (bossId === 'cerulean_bell') {
    return Boolean(
      card.highlight
      || card.state?.highlight
      || (Array.isArray(card.state) && card.state.includes('HIGHLIGHT')),
    );
  }
  return false;
}

function normEnum(raw, map, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const upper = String(raw).trim().toUpperCase();
  return Object.hasOwn(map, upper) ? map[upper] : null;
}

function parseNumber(re, text) {
  const m = re.exec(text);
  return m ? Number(m[1]) : null;
}

function parseSuitFromEffect(text) {
  for (const [re, suit] of SUIT_TEXT_MAP) {
    if (re.test(text)) return suit;
  }
  return null;
}

function parseIdolTarget(text) {
  const m = /\b(Ace|King|Queen|Jack|10|[2-9])\s+of\s+(Hearts?|Clubs?|Diamonds?|Spades?)\b/i.exec(text);
  if (!m) return { rank: null, suit: null };
  return {
    rank: RANK_TEXT_MAP[m[1].toLowerCase()] ?? null,
    suit: parseSuitFromEffect(m[2]),
  };
}

function parseMailRank(text) {
  const m = /\bdiscarded\s+(Ace|King|Queen|Jack|10|[2-9])\b/i.exec(text)
    ?? /\b(Ace|King|Queen|Jack|10|[2-9])\b/i.exec(text);
  return m ? (RANK_TEXT_MAP[m[1].toLowerCase()] ?? null) : null;
}

function parseTodoHand(text) {
  const low = text.toLowerCase();
  for (const [name, id] of Object.entries(OBSERVED_HAND_TO_ID)) {
    if (low.includes(name.toLowerCase())) return id;
  }
  return null;
}

export function normalizeJokerCatalogId(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) return 'unknown_joker';
  if (ART_ID_TO_CATALOG_ID.has(rawKey)) return ART_ID_TO_CATALOG_ID.get(rawKey);
  if (Object.hasOwn(ALL_JOKER_FACTS, rawKey)) return rawKey;
  return rawKey.startsWith('j_') ? rawKey.slice(2) : rawKey;
}

export function normalizeBossId(bossName) {
  if (!bossName) return null;
  if (BOSS_NAME_TO_ID.has(bossName)) return BOSS_NAME_TO_ID.get(bossName);
  return String(bossName).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || null;
}

const OX_EFFECT_HAND_NAMES = Object.entries(OBSERVED_HAND_TO_ID)
  .sort((a, b) => b[0].length - a[0].length);

const OX_TIE_ORDER_HANDS = [
  'Flush Five', 'Flush House', 'Five of a Kind', 'Straight Flush', 'Four of a Kind',
  'Full House', 'Flush', 'Straight', 'Three of a Kind', 'Two Pair', 'Pair', 'High Card',
];

/** Resolve The Ox target hand strictly from public boss effect (interpolated by patched gamestate.lua)
 * or Balatro tie-order max played hand fallback when uninterpolated. */
export function parseOxTargetHand(visible, activeBlind = null) {
  const active = activeBlind ?? Object.values(visible?.blinds ?? {}).find(blind => blind?.status === 'CURRENT');
  if (!active || normalizeBossId(active.name) !== 'the_ox') return null;
  const eff = String(active.effect ?? '');
  if (eff && !eff.includes('#1#')) {
    const low = eff.toLowerCase();
    for (const [name, id] of OX_EFFECT_HAND_NAMES) {
      if (low.includes(name.toLowerCase())) return id;
    }
  }
  let bestId = 'high_card';
  let maxPlayed = -1;
  for (const name of OX_TIE_ORDER_HANDS) {
    const played = Number(visible?.hands?.[name]?.played ?? 0);
    if (played > maxPlayed) {
      maxPlayed = played;
      bestId = OBSERVED_HAND_TO_ID[name];
    }
  }
  return bestId;
}

/** Preserve first observed locked hand on The Mouth across zero-scoring hands, never JSON key order. */
export function observedMouthLock(visible, previous) {
  const active = Object.values(visible?.blinds ?? {}).find(blind => blind?.status === 'CURRENT');
  if (active?.name !== 'The Mouth' || visible.round?.hands_played === 0) return undefined;
  const played = Object.keys(visible.hands ?? {}).filter(name => (visible.hands[name]?.played_this_round ?? 0) > 0);
  if (played.length === 1) return played[0];
  return played.includes(previous) ? previous : undefined;
}

export function translateVisibleJoker(joker) {
  if (isCardHidden(joker)) return null;
  const catalogId = normalizeJokerCatalogId(joker.key);
  const debuffed = isCardDebuffed(joker);
  const edition = normEnum(joker.modifier?.edition, EDITION_MAP, 'base');
  const sellValue = Number.isSafeInteger(joker.cost?.sell) && joker.cost.sell >= 0 ? joker.cost.sell : null;
  const eff = String(joker.value?.effect ?? '');
  const counters = {};
  let targetSuit = null;
  let targetRank = null;
  let targetHand = null;

  if (!debuffed && eff) {
    const curX = parseNumber(/Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i, eff);
    const curChips = parseNumber(/Currently\s+\+?(\d+)\s+Chips/i, eff);
    const curMult = parseNumber(/Currently\s+\+?(\d+)\s+Mult/i, eff)
      ?? (/\bMult\b/i.test(eff) && !/\bChips\b/i.test(eff) ? parseNumber(/Currently\s+\+?(\d+)\b/i, eff) : null);
    const curChipsBare = curChips
      ?? (/\bChips\b/i.test(eff) && !/\bMult\b/i.test(eff) ? parseNumber(/Currently\s+\+?(\d+)\b/i, eff) : null);

    switch (catalogId) {
      case 'ramen': {
        const x = parseNumber(/^X(\d+(?:\.\d+)?)\s+Mult\b/i, eff) ?? curX;
        counters.x100 = x !== null ? Math.round(x * 100) : null;
        break;
      }
      case 'popcorn': {
        const m = parseNumber(/^\+(\d+)\s+Mult\b/i, eff) ?? curMult;
        counters.mult = m !== null ? Math.round(m) : null;
        break;
      }
      case 'ice_cream': {
        const c = parseNumber(/^\+(\d+)\s+Chips\b/i, eff) ?? curChipsBare;
        counters.chips = c !== null ? Math.round(c) : null;
        break;
      }
      case 'constellation':
      case 'vampire':
      case 'hologram':
      case 'campfire':
      case 'throwback':
      case 'obelisk':
      case 'lucky_cat':
      case 'steel_joker':
      case 'glass':
      case 'hit_the_road':
      case 'madness':
      case 'caino': {
        counters.x100 = curX !== null ? Math.round(curX * 100) : null;
        break;
      }
      case 'yorick': {
        counters.x100 = curX !== null ? Math.round(curX * 100) : null;
        const rem = parseNumber(/\[(\d+)\]|(\d+)\s+remaining/i, eff);
        counters.remaining = rem !== null ? Math.round(rem) : null;
        break;
      }
      case 'green_joker': {
        const m = curMult !== null ? Math.round(curMult) : null;
        counters.mult = m;
        counters.greenMult = m;
        break;
      }
      case 'ceremonial':
      case 'fortune_teller':
      case 'ride_the_bus':
      case 'red_card':
      case 'flash':
      case 'trousers':
      case 'erosion': {
        counters.mult = curMult !== null ? Math.round(curMult) : null;
        break;
      }
      case 'stone':
      case 'wee':
      case 'runner':
      case 'blue_joker':
      case 'square': {
        counters.chips = curChipsBare !== null ? Math.round(curChipsBare) : null;
        break;
      }
      case 'castle': {
        counters.chips = curChipsBare !== null ? Math.round(curChipsBare) : null;
        targetSuit = parseSuitFromEffect(eff);
        break;
      }
      case 'drivers_license': {
        const enh = parseNumber(/\((\d+)\/16\)/, eff) ?? parseNumber(/Currently\s+(\d+)/i, eff);
        counters.enhanced = enh !== null ? Math.round(enh) : null;
        break;
      }
      case 'loyalty_card': {
        const rem = parseNumber(/(\d+)\s+remaining/i, eff);
        counters.remaining = /active/i.test(eff) || rem === 0 ? 0 : (rem !== null ? Math.round(rem) : null);
        break;
      }
      case 'ancient': {
        targetSuit = parseSuitFromEffect(eff);
        break;
      }
      case 'idol': {
        const pair = parseIdolTarget(eff);
        targetRank = pair.rank;
        targetSuit = pair.suit;
        break;
      }
      case 'mail': {
        targetRank = parseMailRank(eff);
        break;
      }
      case 'todo_list': {
        targetHand = parseTodoHand(eff);
        break;
      }
      default: {
        // Preserve any explicit dynamic tooltip bonus on custom/other jokers without fabricating zeroes.
        if (curX !== null) counters.x100 = Math.round(curX * 100);
        else if (curChips !== null) counters.chips = Math.round(curChips);
        else if (curMult !== null) counters.mult = Math.round(curMult);
        else if (
          !/\bif\b|\bwhen\b|\beach\b|\bper\b|\bchance\b/i.test(eff.split(',')[0] ?? '')
          || /^([+X]\d+(?:\.\d+)?\s+(?:Chips|Mult)\s*[-,])/.test(eff)
        ) {
          const lx = parseNumber(/^X(\d+(?:\.\d+)?)\s+Mult\b/i, eff);
          const lc = parseNumber(/^\+(\d+)\s+Chips\b/i, eff);
          const lm = parseNumber(/^\+(\d+)\s+Mult\b/i, eff);
          if (lx !== null) counters.x100 = Math.round(lx * 100);
          if (lc !== null) counters.chips = Math.round(lc);
          if (lm !== null) counters.mult = Math.round(lm);
        }
        break;
      }
    }
  }

  return {
    catalogId,
    edition,
    debuffed,
    sellValue,
    counters,
    targetSuit,
    targetRank,
    targetHand,
  };
}

function canonicalJokerKey(j) {
  const counterEntries = Object.keys(j.counters ?? {}).sort().map(k => `${k}:${j.counters[k]}`).join(',');
  return [
    j.catalogId ?? '',
    j.edition ?? '',
    j.debuffed ? '1' : '0',
    j.sellValue ?? '',
    j.targetSuit ?? '',
    j.targetRank ?? '',
    j.targetHand ?? '',
    counterEntries,
  ].join('|');
}

/** Deterministic, order-erasing canonical clone of an unordered VisibleJoker multiset. */
export function canonicalizeJokerMultiset(jokers) {
  return [...jokers]
    .map(j => ({
      catalogId: j.catalogId,
      edition: j.edition ?? null,
      debuffed: Boolean(j.debuffed),
      sellValue: j.sellValue ?? null,
      counters: Object.fromEntries(Object.keys(j.counters ?? {}).sort().map(k => [k, j.counters[k]])),
      targetSuit: j.targetSuit ?? null,
      targetRank: j.targetRank ?? null,
      targetHand: j.targetHand ?? null,
    }))
    .sort((a, b) => canonicalJokerKey(a).localeCompare(canonicalJokerKey(b)));
}

function translateHandCard(card) {
  // H1 strict: check hidden BEFORE touching any identity/value/modifier field.
  if (isCardHidden(card)) return { visibility: 'hidden' };
  const rawRank = card.value?.rank === 'T' ? '10' : String(card.value?.rank ?? '');
  const suit = String(card.value?.suit ?? '');
  if (!VALID_RANKS.has(rawRank) || !VALID_SUITS.has(suit)) return null;
  const mod = card.modifier && !Array.isArray(card.modifier) ? card.modifier : {};
  const enhancement = normEnum(mod.enhancement, ENHANCEMENT_MAP, 'none');
  const edition = normEnum(mod.edition, EDITION_MAP, 'base');
  const seal = normEnum(mod.seal, SEAL_MAP, 'none');
  const extraChips = parseCardPermanentBonus(card, rawRank, enhancement ?? 'none') ?? 0;
  return {
    visibility: 'visible',
    card: { rank: rawRank, suit, enhancement, edition, seal, extraChips },
    debuffed: isCardDebuffed(card),
  };
}

function assertVisibleH1Boundary(visible) {
  if (visible?.state !== 'SELECTING_HAND') {
    throw new Error('Se esperaba la fase real SELECTING_HAND.');
  }
  if (Object.hasOwn(visible, 'seed') || Object.hasOwn(visible, 'cards')) {
    throw new Error('Usa la vista saneada del juego, sin semilla ni mazo de robo.');
  }
  if (Object.hasOwn(visible, 'deckMultiset')) {
    throw new Error('Fuga H1: deckMultiset no puede existir en SELECTING_HAND.');
  }
}

function hasCompleteV1Hands(visible) {
  if (!visible?.hands || typeof visible.hands !== 'object') return false;
  for (const id of ALL_HAND_IDS) {
    const obs = visible.hands[HAND_ID_TO_OBSERVED[id]];
    if (
      !obs
      || !Number.isSafeInteger(obs.level) || obs.level < 1
      || !Number.isSafeInteger(obs.chips) || obs.chips < 0
      || !Number.isSafeInteger(obs.mult) || obs.mult < 1
      || !Number.isSafeInteger(obs.played) || obs.played < 0
      || !Number.isSafeInteger(obs.played_this_round) || obs.played_this_round < 0
    ) {
      return false;
    }
  }
  return true;
}

/** Return true when a visible non-hidden, non-debuffed Chicot disables the active Boss Blind. */
function hasActiveChicot(visible) {
  return (visible?.jokers?.cards ?? []).some(j =>
    j && !isCardHidden(j) && !isCardDebuffed(j) && (j.key === 'j_chicot' || j.label === 'Chicot'),
  );
}

/** Build a strict canonical RoundInput from a complete BalatroBot visible snapshot. */
export function buildRoundInput(visible, adapted, previousMouthLock, drawBelief, jokerBelief = null, loyaltyRemainingOverride = null, options = {}) {
  assertVisibleH1Boundary(visible);
  const rawCards = visible.hand?.cards ?? [];
  const activeEntry = Object.entries(visible.blinds ?? {}).find(([, item]) => item?.status === 'CURRENT');
  const active = activeEntry?.[1];
  if (!Number.isFinite(active?.score) || !rawCards.length) {
    throw new Error('Falta una mano o una meta activa de ciega.');
  }
  if (!hasCompleteV1Hands(visible)) {
    throw new Error('Faltan estadísticas completas de manos para el contrato v1.');
  }

  const blindType = String(active.type ?? '').toUpperCase();
  const blindKind = (blindType === 'BOSS' || (!blindType && activeEntry?.[0] === 'boss'))
    ? 'boss'
    : (blindType === 'BIG' || (!blindType && activeEntry?.[0] === 'big'))
      ? 'big'
      : 'small';
  const bossDisabled = Boolean(options?.bossDisabled) || hasActiveChicot(visible);
  const bossId = (blindKind === 'boss' && !bossDisabled) ? normalizeBossId(active.name) : null;

  const hand = [];
  const forcedIndices = [];
  for (let i = 0; i < rawCards.length; i++) {
    const c = rawCards[i];
    if (isCardForced(c, bossId)) forcedIndices.push(i);
    const translated = translateHandCard(c);
    if (!translated) throw new Error(`Carta de mano inválida en posición ${i}.`);
    hand.push(translated);
  }

  const mouthLockName = bossId === 'the_mouth' ? observedMouthLock(visible, previousMouthLock) : undefined;
  const mouthLock = mouthLockName ? (OBSERVED_HAND_TO_ID[mouthLockName] ?? null) : null;
  const oxTargetHand = bossId === 'the_ox' ? parseOxTargetHand(visible, active) : null;

  const hands = {};
  for (const id of ALL_HAND_IDS) {
    const obs = visible.hands[HAND_ID_TO_OBSERVED[id]];
    hands[id] = {
      level: obs.level,
      chips: obs.chips,
      mult: obs.mult,
      playedRun: obs.played,
      playedRound: obs.played_this_round,
    };
  }

  const jokers = (visible.jokers?.cards ?? []).map(translateVisibleJoker);
  // BUG-07: override desynced Loyalty Card tooltip countdown when Crimson Heart debuffed it earlier in this blind.
  if (loyaltyRemainingOverride !== null && Number.isSafeInteger(loyaltyRemainingOverride)) {
    for (const j of jokers) {
      if (j && j.catalogId === 'loyalty_card' && !j.debuffed) {
        j.counters = { ...j.counters, remaining: loyaltyRemainingOverride };
      }
    }
  }
  const vouchers = Object.keys(visible.used_vouchers ?? {}).sort();
  const heldPlanets = {};
  for (const item of visible.consumables?.cards ?? []) {
    if (isCardHidden(item) || item.set !== 'PLANET') continue;
    const hId = PLANET_HANDS[item.key];
    if (hId) heldPlanets[hId] = (heldPlanets[hId] ?? 0) + 1;
  }

  const consLimit = Number.isSafeInteger(visible.consumables?.limit) ? visible.consumables.limit : 2;
  const consCount = Math.max(visible.consumables?.count ?? 0, visible.consumables?.cards?.length ?? 0);
  const freeConsumableSlots = Math.max(0, consLimit - consCount);

  const round = visible.round ?? {};
  const adaptedObs = (adapted?.state ?? adapted)?.observed;
  const handSizeFromAdapted = adaptedObs?.resources?.handSize?.status === 'known'
    ? adaptedObs.resources.handSize.value
    : null;
  const baseHandSize = Number.isSafeInteger(visible.hand?.limit) && visible.hand.limit > 0
    ? visible.hand.limit
    : Number.isSafeInteger(handSizeFromAdapted) && handSizeFromAdapted > 0
      ? Math.max(1, handSizeFromAdapted - (bossId === 'the_manacle' ? 1 : 0))
      : hand.length;

  const resolvedBelief = drawBelief ?? {
    kind: 'unknown',
    drawCount: null,
    reason: 'Sin registro de conteo de ronda suministrado.',
  };

  const hasHiddenJoker = jokers.some(j => j === null);
  const resolvedJokerBelief = (
    hasHiddenJoker
    && jokerBelief?.kind === 'unordered_multiset'
    && Array.isArray(jokerBelief.jokers)
    && jokerBelief.jokers.length === jokers.length
  )
    ? {
        kind: 'unordered_multiset',
        jokers: Array.isArray(jokerBelief.consistentPermutations) && jokerBelief.consistentPermutations.length > 0
          ? jokerBelief.jokers.map(j => ({
              catalogId: j.catalogId,
              edition: j.edition ?? 'base',
              debuffed: Boolean(j.debuffed),
              sellValue: Number.isSafeInteger(j.sellValue) ? j.sellValue : null,
              counters: Object.fromEntries(
                Object.entries(j.counters ?? {}).sort(([a], [b]) => a.localeCompare(b)),
              ),
              targetSuit: j.targetSuit ?? null,
              targetRank: j.targetRank ?? null,
              targetHand: j.targetHand ?? null,
            }))
          : canonicalizeJokerMultiset(jokerBelief.jokers),
        ...(Array.isArray(jokerBelief.consistentPermutations) && jokerBelief.consistentPermutations.length > 0
          ? { consistentPermutations: jokerBelief.consistentPermutations.map(p => [...p]) }
          : {}),
      }
    : undefined;

  return {
    schemaVersion: 1,
    deckId: String(visible.deck ?? 'BLUE').toLowerCase(),
    stakeId: String(visible.stake ?? 'WHITE').toLowerCase(),
    ante: Number.isSafeInteger(visible.ante_num) && visible.ante_num >= 1 ? visible.ante_num : 1,
    money: Number.isSafeInteger(visible.money) ? visible.money : 0,
    blind: {
      kind: blindKind,
      bossId,
      target: Math.round(active.score),
      scored: Number.isSafeInteger(round.chips) && round.chips >= 0 ? round.chips : 0,
      mouthLock,
      ...(oxTargetHand ? { oxTargetHand } : {}),
      forcedIndices,
    },
    handsLeft: Number.isSafeInteger(round.hands_left) && round.hands_left >= 1 ? round.hands_left : 1,
    handsUsed: Number.isSafeInteger(round.hands_played) && round.hands_played >= 0 ? round.hands_played : 0,
    discardsLeft: Number.isSafeInteger(round.discards_left) && round.discards_left >= 0 ? round.discards_left : 0,
    discardsUsed: Number.isSafeInteger(round.discards_used) && round.discards_used >= 0 ? round.discards_used : 0,
    handSize: baseHandSize,
    selectionLimit: Number.isSafeInteger(visible.hand?.highlighted_limit) && visible.hand.highlighted_limit >= 1
      ? visible.hand.highlighted_limit
      : 5,
    hand,
    jokers,
    ...(resolvedJokerBelief ? { jokerBelief: resolvedJokerBelief } : {}),
    jokerSlots: Number.isSafeInteger(visible.jokers?.limit) ? visible.jokers.limit : jokers.length,
    hands,
    vouchers,
    heldPlanets,
    freeConsumableSlots,
    drawBelief: resolvedBelief,
  };
}

/** Legacy partial-v0 facade fallback (ONLY when a minimal historical test fixture omits v1 HandStats;
 * never fabricates stats into the v1 contract and strictly respects hidden cards). */
function chooseHandPartialLegacy(visible, previousMouthLock, options = {}) {
  const rawCards = visible.hand?.cards ?? [];
  const active = Object.values(visible.blinds ?? {}).find(item => item?.status === 'CURRENT');
  if (!Number.isFinite(active?.score) || !rawCards.length) {
    throw new Error('Falta una mano o una meta activa de ciega.');
  }
  const round = visible.round ?? {};
  const need = Math.max(0, active.score - (round.chips ?? 0));
  const limit = Math.min(5, visible.hand?.highlighted_limit ?? 5, rawCards.length);
  const handsLeft = Math.max(1, round.hands_left ?? 1);
  const discardsLeft = Math.max(0, round.discards_left ?? 0);
  const blindType = String(active.type ?? '').toUpperCase();
  const isBoss = blindType === 'BOSS';
  const bossDisabled = Boolean(options?.bossDisabled) || hasActiveChicot(visible);
  const bossId = (isBoss && !bossDisabled) ? normalizeBossId(active.name) : null;
  const mouthLockName = bossId === 'the_mouth' ? observedMouthLock(visible, previousMouthLock) : undefined;
  const mouthLock = mouthLockName ? (OBSERVED_HAND_TO_ID[mouthLockName] ?? null) : null;
  const oxTargetHand = bossId === 'the_ox' ? parseOxTargetHand(visible, active) : null;

  const hand = [];
  const visibleIndices = [];
  const hiddenIndices = [];
  const forcedIndices = [];
  for (let i = 0; i < rawCards.length; i++) {
    if (isCardForced(rawCards[i], bossId)) forcedIndices.push(i);
    const tr = translateHandCard(rawCards[i]);
    if (!tr || tr.visibility === 'hidden') {
      hand.push({ visibility: 'hidden' });
      hiddenIndices.push(i);
    } else {
      hand.push(tr);
      visibleIndices.push(i);
    }
  }

  // Build local scoring-only view with only observed hands (missing hands mark as disallowed/unavailable).
  const observedSet = new Set();
  const synthHands = {};
  for (const id of ALL_HAND_IDS) {
    const obs = visible.hands?.[HAND_ID_TO_OBSERVED[id]];
    if (obs && Number.isSafeInteger(obs.chips) && Number.isSafeInteger(obs.mult)) {
      observedSet.add(id);
      synthHands[id] = {
        level: Number.isSafeInteger(obs.level) && obs.level >= 1 ? obs.level : 1,
        chips: obs.chips,
        mult: obs.mult,
        playedRun: Number.isSafeInteger(obs.played) ? obs.played : 0,
        playedRound: Number.isSafeInteger(obs.played_this_round) ? obs.played_this_round : 0,
      };
    } else {
      const [c, m] = HAND_BASES[id];
      synthHands[id] = { level: 1, chips: c, mult: m, playedRun: 0, playedRound: 0 };
    }
  }

  const pseudoInput = {
    schemaVersion: 1,
    deckId: String(visible.deck ?? 'BLUE').toLowerCase(),
    stakeId: String(visible.stake ?? 'WHITE').toLowerCase(),
    ante: Number.isSafeInteger(visible.ante_num) && visible.ante_num >= 1 ? visible.ante_num : 1,
    money: Number.isSafeInteger(visible.money) ? visible.money : 0,
    blind: { kind: isBoss ? 'boss' : 'small', bossId, target: Math.max(1, need), scored: 0, mouthLock, forcedIndices },
    handsLeft,
    handsUsed: Number.isSafeInteger(round.hands_played) ? round.hands_played : 0,
    discardsLeft,
    discardsUsed: Number.isSafeInteger(round.discards_used) ? round.discards_used : 0,
    handSize: hand.length,
    selectionLimit: limit,
    hand,
    jokers: (visible.jokers?.cards ?? []).map(translateVisibleJoker),
    jokerSlots: Number.isSafeInteger(visible.jokers?.limit) ? visible.jokers.limit : (visible.jokers?.cards?.length ?? 0),
    hands: synthHands,
    vouchers: Object.keys(visible.used_vouchers ?? {}),
    heldPlanets: {},
    freeConsumableSlots: 0,
    drawBelief: { kind: 'unknown', drawCount: null, reason: 'Vista parcial histórica v0.' },
  };

  if (visibleIndices.length === 0) {
    const sel = [...new Set([...forcedIndices, ...hiddenIndices])].slice(0, limit).sort((a, b) => a - b);
    const canDisc = discardsLeft > 0 && bossId !== 'the_water';
    return {
      method: canDisc ? 'discard' : 'play',
      params: { cards: sel },
      mode: 'hidden-hand',
      best: null,
      need,
      candidateCount: 0,
      modeledCount: 0,
      pilotEfhiiiCount: 0,
      referenceCount: 0,
      needsReview: !canDisc && (isBoss || handsLeft <= 2),
      reviewReason: !canDisc && (isBoss || handsLeft <= 2) ? 'Cartas boca abajo en turno crítico sin descartes.' : null,
      reason: canDisc
        ? 'Cambio las cartas boca abajo para buscar una mano visible sin gastar manos.'
        : 'Sin descartes ni jugada visible, juego posiciones boca abajo.',
      limitations: ['Vista parcial v0 con cartas boca abajo.'],
    };
  }

  const scorer = createRoundScorer(pseudoInput, { allowEfhiii: false });
  const rows = [];
  const forcedSet = new Set(forcedIndices);
  const allForcedVisible = forcedIndices.every(idx => visibleIndices.includes(idx));
  const freeVisible = visibleIndices.filter(idx => !forcedSet.has(idx));
  const walk = (from, acc) => {
    const merged = forcedIndices.length === 0 ? acc : [...forcedIndices, ...acc].sort((a, b) => a - b);
    if (merged.length > 0 && merged.length <= limit && (bossId !== 'the_psychic' || merged.length === 5)) {
      const row = scorer.evaluateSelection(merged, rows.length);
      if (row && observedSet.has(row.handId) && row.allowed) rows.push(row);
    }
    if (merged.length >= limit) return;
    for (let i = from; i < freeVisible.length; i++) walk(i + 1, [...acc, freeVisible[i]]);
  };
  if (allForcedVisible) walk(0, []);

  rows.sort((a, b) => (b.score - a.score) || (a.indices.length - b.indices.length));
  const bestRow = rows[0] ?? null;
  const best = bestRow ? {
    score: bestRow.score,
    hand: bestRow.handId,
    indices: [...bestRow.indices],
    scoring: bestRow.scoringIndices.map(i => `visible-${i}`),
    chips: bestRow.chips,
    mult: bestRow.mult,
    moneyDelta: bestRow.moneyDelta,
    scoreKind: 'estimate',
    source: 'pilot-visible-heuristic',
  } : null;

  const pace = need / handsLeft;
  const onPace = best !== null && best.score * handsLeft >= need;
  const mode = hiddenIndices.length > 0 ? 'hidden-hand' : 'pilot-heuristic';

  if (hiddenIndices.length > 0 && !onPace) {
    if (discardsLeft > 0 && bossId !== 'the_water') {
      return {
        method: 'discard',
        params: { cards: [...new Set([...forcedIndices, ...hiddenIndices])].slice(0, limit).sort((a, b) => a - b) },
        mode: 'hidden-hand',
        best,
        need,
        candidateCount: rows.length,
        modeledCount: 0,
        pilotEfhiiiCount: 0,
        referenceCount: 0,
        needsReview: false,
        reviewReason: null,
        reason: 'Cambio las cartas boca abajo para buscar una mano visible sin gastar manos.',
        limitations: ['Vista parcial v0; no se asumen efectos sobre cartas ocultas.'],
      };
    }
    if (!best || (best.indices.length < limit && (handsLeft === 1 || best.hand === 'high_card'))) {
      const base = best ? best.indices : visibleIndices;
      const sel = [...new Set([...forcedIndices, ...base, ...hiddenIndices])].slice(0, limit).sort((a, b) => a - b);
      const needsReview = isBoss || handsLeft <= 2;
      return {
        method: 'play',
        params: { cards: sel },
        mode: 'hidden-hand',
        best,
        need,
        candidateCount: rows.length,
        modeledCount: 0,
        pilotEfhiiiCount: 0,
        referenceCount: 0,
        needsReview,
        reviewReason: needsReview ? 'Cartas boca abajo en turno crítico sin descartes.' : null,
        reason: 'Sin descartes ni jugada visible suficiente, arriesgo posiciones boca abajo sin asumir identidad.',
        limitations: ['Vista parcial v0; resultado completo desconocido por cartas ocultas.'],
      };
    }
  }

  return {
    method: 'play',
    params: { cards: best ? best.indices : [...new Set([...forcedIndices, ...visibleIndices])].slice(0, limit).sort((a, b) => a - b) },
    mode,
    best,
    need,
    candidateCount: rows.length,
    modeledCount: 0,
    pilotEfhiiiCount: 0,
    referenceCount: 0,
    needsReview: !best || (best.score < need && handsLeft === 1),
    reviewReason: !best ? 'Sin puntuación compatible en vista parcial v0.' : null,
    reason: best ? `Juego ${HAND_NAMES[best.hand]} por ${best.score} puntos estimados (${mode}).` : 'Juego respaldo visible.',
    limitations: ['Vista parcial v0 sin estadísticas completas de todas las categorías.'],
  };
}

/** Run P1 engine through the adapter and return P0-compatible decision + pure v1 `decision` & `telemetry`. */
export function chooseHandViaP1(visible, adapted, previousMouthLock, drawBelief, jokerBelief = null, loyaltyRemainingOverride = null, options = {}) {
  assertVisibleH1Boundary(visible);
  if (!hasCompleteV1Hands(visible)) {
    return chooseHandPartialLegacy(visible, previousMouthLock, options);
  }
  const roundInput = buildRoundInput(visible, adapted, previousMouthLock, drawBelief, jokerBelief, loyaltyRemainingOverride, options);
  const { decision, telemetry } = recommendRoundActionWithTelemetry(roundInput);
  const hasHidden = roundInput.hand.some(c => c.visibility === 'hidden');
  const mode = hasHidden
    ? 'hidden-hand'
    : telemetry.rootEfhiiiCount > 0
      ? 'pilot-efhiii'
      : 'pilot-heuristic';

  const best = decision.bestVisiblePlay ? {
    score: decision.bestVisiblePlay.score,
    hand: decision.bestVisiblePlay.handId,
    indices: [...decision.bestVisiblePlay.cardIndices],
    scoring: decision.bestVisiblePlay.scoringIndices.map(i => `visible-${i}`),
    chips: telemetry.chosenChips ?? 0,
    mult: telemetry.chosenMult ?? 0,
    moneyDelta: telemetry.chosenMoneyDelta ?? 0,
    scoreKind: decision.bestVisiblePlay.scoreKind,
    source: telemetry.chosenEngine === 'efhiii'
      ? 'pilot-efhiii'
      : telemetry.chosenEngine === 'boss-disallowed'
        ? 'pilot-boss-disallowed'
        : 'pilot-visible-heuristic',
  } : null;

  return {
    method: decision.action,
    params: { cards: [...decision.cardIndices] },
    reason: decision.primaryReason.message,
    need: decision.projection.scoreRemaining,
    best,
    candidateCount: telemetry.rootRows,
    modeledCount: 0,
    pilotEfhiiiCount: telemetry.rootEfhiiiCount,
    referenceCount: telemetry.rootEfhiiiCount,
    mode,
    needsReview: decision.needsReview,
    reviewReason: telemetry.reviewReason,
    limitations: [...decision.limitations],
    decision,
    telemetry,
  };
}

/** External wall-clock wrapper strictly outside `round-engine` for sweep/replay telemetry. */
export function chooseHandWithExternalTiming(visible, adapted, previousMouthLock, drawBelief, jokerBelief = null, loyaltyRemainingOverride = null, options = {}) {
  const totalStart = performance.now();
  assertVisibleH1Boundary(visible);
  if (!hasCompleteV1Hands(visible)) {
    const result = chooseHandPartialLegacy(visible, previousMouthLock, options);
    const totalMs = Number((performance.now() - totalStart).toFixed(3));
    return {
      result,
      timing: {
        coreMs: 0,
        totalMs,
        beliefKind: drawBelief?.kind ?? 'unknown',
        evaluation: 'visible-fallback',
        rootRows: result.candidateCount ?? 0,
        stageCReevals: 0,
        scoreHandCalls: 0,
      },
    };
  }
  const roundInput = buildRoundInput(visible, adapted, previousMouthLock, drawBelief, jokerBelief, loyaltyRemainingOverride, options);
  const coreStart = performance.now();
  const { decision, telemetry } = recommendRoundActionWithTelemetry(roundInput);
  const coreMs = Number((performance.now() - coreStart).toFixed(3));
  const hasHidden = roundInput.hand.some(c => c.visibility === 'hidden');
  const mode = hasHidden
    ? 'hidden-hand'
    : telemetry.rootEfhiiiCount > 0
      ? 'pilot-efhiii'
      : 'pilot-heuristic';
  const best = decision.bestVisiblePlay ? {
    score: decision.bestVisiblePlay.score,
    hand: decision.bestVisiblePlay.handId,
    indices: [...decision.bestVisiblePlay.cardIndices],
    scoring: decision.bestVisiblePlay.scoringIndices.map(i => `visible-${i}`),
    chips: telemetry.chosenChips ?? 0,
    mult: telemetry.chosenMult ?? 0,
    moneyDelta: telemetry.chosenMoneyDelta ?? 0,
    scoreKind: decision.bestVisiblePlay.scoreKind,
    source: telemetry.chosenEngine === 'efhiii'
      ? 'pilot-efhiii'
      : telemetry.chosenEngine === 'boss-disallowed'
        ? 'pilot-boss-disallowed'
        : 'pilot-visible-heuristic',
  } : null;
  const result = {
    method: decision.action,
    params: { cards: [...decision.cardIndices] },
    reason: decision.primaryReason.message,
    need: decision.projection.scoreRemaining,
    best,
    candidateCount: telemetry.rootRows,
    modeledCount: 0,
    pilotEfhiiiCount: telemetry.rootEfhiiiCount,
    referenceCount: telemetry.rootEfhiiiCount,
    mode,
    needsReview: decision.needsReview,
    reviewReason: telemetry.reviewReason,
    limitations: [...decision.limitations],
    decision,
    telemetry,
  };
  const totalMs = Number((performance.now() - totalStart).toFixed(3));
  return {
    result,
    timing: {
      coreMs,
      totalMs,
      beliefKind: roundInput.drawBelief.kind,
      evaluation: decision.evaluation,
      rootRows: telemetry.rootRows,
      stageCReevals: telemetry.stageCReevaluations,
      scoreHandCalls: telemetry.scoreHandCalls,
    },
  };
}

/** Compatibility facade preserving P0's `pilotEstimateScore(selected, held, visible, boss, roster, mouthLock)` export. */
export function pilotEstimateScoreCompat(selected, held, visible, boss, roster = [], mouthLock) {
  const effectiveLockName = mouthLock === undefined && boss === 'The Mouth'
    ? observedMouthLock(visible)
    : mouthLock;
  const mouthLockId = effectiveLockName ? (OBSERVED_HAND_TO_ID[effectiveLockName] ?? null) : null;
  const bossId = normalizeBossId(boss);

  const combined = [];
  const playedIndices = [];
  for (let i = 0; i < selected.length; i++) {
    const c = selected[i];
    if (!c) continue;
    playedIndices.push(combined.length);
    combined.push({
      visibility: 'visible',
      card: {
        rank: c.rank,
        suit: c.suit,
        enhancement: c.enhancement ?? 'none',
        edition: c.edition ?? 'base',
        seal: c.seal ?? 'none',
        extraChips: Number.isSafeInteger(c.extraChips) ? c.extraChips : 0,
      },
      debuffed: Boolean(c.debuff),
      originalId: c.instanceId,
    });
  }
  for (let i = 0; i < held.length; i++) {
    const c = held[i];
    if (!c) {
      combined.push({ visibility: 'hidden', originalId: null });
    } else {
      combined.push({
        visibility: 'visible',
        card: {
          rank: c.rank,
          suit: c.suit,
          enhancement: c.enhancement ?? 'none',
          edition: c.edition ?? 'base',
          seal: c.seal ?? 'none',
          extraChips: Number.isSafeInteger(c.extraChips) ? c.extraChips : 0,
        },
        debuffed: Boolean(c.debuff),
        originalId: c.instanceId,
      });
    }
  }

  const hands = {};
  for (const id of ALL_HAND_IDS) {
    const obs = visible?.hands?.[HAND_ID_TO_OBSERVED[id]];
    const [baseC, baseM] = HAND_BASES[id];
    hands[id] = {
      level: Number.isSafeInteger(obs?.level) && obs.level >= 1 ? obs.level : 1,
      chips: Number.isSafeInteger(obs?.chips) ? obs.chips : baseC,
      mult: Number.isSafeInteger(obs?.mult) && obs.mult >= 1 ? obs.mult : baseM,
      playedRun: Number.isSafeInteger(obs?.played) ? obs.played : 0,
      playedRound: Number.isSafeInteger(obs?.played_this_round) ? obs.played_this_round : 0,
    };
  }

  const jokers = (visible?.jokers?.cards ?? []).map(translateVisibleJoker);
  // Ensure classification roster hints (e.g. splash / four_fingers / shortcut / smeared) match when provided.
  const existingIds = new Set(jokers.filter(Boolean).map(j => j.catalogId));
  for (const rId of roster ?? []) {
    const cat = normalizeJokerCatalogId(rId);
    if (!existingIds.has(cat) && ['splash', 'four_fingers', 'shortcut', 'smeared'].includes(cat)) {
      jokers.push({
        catalogId: cat, edition: 'base', debuffed: false, sellValue: 0,
        counters: {}, targetSuit: null, targetRank: null, targetHand: null,
      });
    }
  }

  const heldPlanets = {};
  for (const item of visible?.consumables?.cards ?? []) {
    if (isCardHidden(item) || item.set !== 'PLANET') continue;
    const hId = PLANET_HANDS[item.key];
    if (hId) heldPlanets[hId] = (heldPlanets[hId] ?? 0) + 1;
  }

  const input = {
    schemaVersion: 1,
    deckId: String(visible?.deck ?? 'BLUE').toLowerCase(),
    stakeId: String(visible?.stake ?? 'WHITE').toLowerCase(),
    ante: Number.isSafeInteger(visible?.ante_num) && visible.ante_num >= 1 ? visible.ante_num : 1,
    money: Number.isSafeInteger(visible?.money) ? visible.money : 0,
    blind: { kind: bossId ? 'boss' : 'small', bossId, target: 1, scored: 0, mouthLock: mouthLockId, forcedIndices: [] },
    handsLeft: Math.max(1, visible?.round?.hands_left ?? 1),
    handsUsed: Math.max(0, visible?.round?.hands_played ?? 0),
    discardsLeft: Math.max(0, visible?.round?.discards_left ?? 0),
    discardsUsed: Math.max(0, visible?.round?.discards_used ?? 0),
    handSize: combined.length,
    selectionLimit: 5,
    hand: combined.map(x => (x.visibility === 'hidden'
      ? { visibility: 'hidden' }
      : { visibility: 'visible', card: x.card, debuffed: x.debuffed })),
    jokers,
    jokerSlots: Number.isSafeInteger(visible?.jokers?.limit) ? visible.jokers.limit : jokers.length,
    hands,
    vouchers: Object.keys(visible?.used_vouchers ?? {}),
    heldPlanets,
    freeConsumableSlots: 0,
    drawBelief: { kind: 'unknown', drawCount: null, reason: 'Estimación directa de compatibilidad.' },
  };

  const scorer = createRoundScorer(input, { allowEfhiii: false });
  const row = scorer.evaluateSelection(playedIndices, 0);
  if (!row) return null;
  const obsHand = visible?.hands?.[HAND_ID_TO_OBSERVED[row.handId]];
  if (!obsHand || !Number.isSafeInteger(obsHand.chips) || !Number.isSafeInteger(obsHand.mult)) return null;

  return {
    score: row.score,
    hand: row.handId,
    scoring: row.scoringIndices.map(i => combined[i]?.originalId ?? `visible-${i}`),
    chips: row.chips,
    mult: row.mult,
    moneyDelta: row.moneyDelta,
    source: row.engine === 'boss-disallowed' ? 'pilot-boss-disallowed' : 'pilot-visible-heuristic',
  };
}

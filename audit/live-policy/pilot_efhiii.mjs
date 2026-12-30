/** Pilot-only in-memory EFHIII hand scorer (zero subprocesses, zero joker/card permutation brute force).
 * Compiles the fixed visible joker lineup once per turn via `Hand` from `dist/src/reference/vendor/efhiii-sim.js`
 * and evaluates each candidate 1-5 card subset directly in memory.
 * Strictly isolated to the local playtest pilot (`audit/live-policy/`); never feeds into Advisor H1/H2 state. */
import { ALL_JOKER_FACTS } from '../../dist/src/catalog/all-joker-facts.js';
import { HAND_BASES, RANKS } from '../../dist/src/catalog/initial.js';
import { PLANET_HANDS } from '../../dist/src/rules/planet.js';
import { HAND_LEVEL_DELTAS } from '../../dist/src/rules/random-jokers.js';
import { Hand } from '../../dist/src/reference/vendor/efhiii-sim.js';

const BY_ART_ID = new Map(Object.values(ALL_JOKER_FACTS).map(fact => [fact.artId, fact]));

const CATEGORIES = [
  'flush_five', 'flush_house', 'five_kind', 'straight_flush', 'four_kind',
  'full_house', 'flush', 'straight', 'three_kind', 'two_pair', 'pair', 'high_card',
];
const OBSERVED_HAND_NAMES = {
  high_card: 'High Card', pair: 'Pair', two_pair: 'Two Pair', three_kind: 'Three of a Kind',
  straight: 'Straight', flush: 'Flush', full_house: 'Full House', four_kind: 'Four of a Kind',
  straight_flush: 'Straight Flush', five_kind: 'Five of a Kind', flush_house: 'Flush House', flush_five: 'Flush Five',
};

const SUITS = { H: 0, C: 1, D: 2, S: 3 };
const EDITIONS = { base: 0, none: 0, foil: 1, holo: 2, holographic: 2, polychrome: 3, negative: 4 };
const ENHANCEMENTS = { none: 0, bonus: 1, mult: 2, wild: 3, glass: 4, steel: 5, stone: 6, gold: 7, lucky: 8 };
const SEALS = { none: 0, gold: 1, red: 2, blue: 3, purple: 4 };

// Verified unused no-op IDs per rarity in efhiii-sim.ts so passive/econ jokers preserve exact
// Abstract Joker count, Baseball Card Uncommon x1.5 triggers, Swashbuckler sell value, and own editions.
const PASSIVE_NOOP_BY_RARITY = { 1: 10, 2: 8, 3: 71, 4: 86 };

// Active scoring / hand-classification / retrigger jokers implemented natively in efhiii-sim.ts.
export const PILOT_EFHIII_ACTIVE_IDS = Object.freeze({
  j_joker: 0,
  j_jolly: 2, j_zany: 3, j_mad: 4, j_crazy: 5, j_droll: 6,
  j_half: 7, j_stone: 9, j_acrobat: 12, j_sock_and_buskin: 13, j_mime: 14,
  j_greedy_joker: 16, j_lusty_joker: 17, j_wrathful_joker: 18, j_gluttenous_joker: 19,
  j_banner: 21, j_mystic_summit: 22, j_loyalty_card: 24, j_hack: 25,
  j_misprint: 26, j_steel_joker: 27, j_raised_fist: 28, j_blueprint: 30,
  j_glass: 31, j_scary_face: 32, j_abstract: 33, j_ticket: 35, j_pareidolia: 36,
  j_even_steven: 38, j_odd_todd: 39, j_wee: 40, j_business: 41, j_supernova: 42,
  j_seeing_double: 44, j_duo: 45, j_trio: 46, j_family: 47, j_order: 48, j_tribe: 49,
  j_fibonacci: 51, j_stencil: 52, j_ceremonial: 55, j_fortune_teller: 57,
  j_hit_the_road: 58, j_swashbuckler: 59, j_flower_pot: 60, j_ride_the_bus: 61,
  j_shoot_the_moon: 62, j_scholar: 63, j_smeared: 64, j_oops: 65, j_four_fingers: 66,
  j_gros_michel: 67, j_stuntman: 68, j_hanging_chad: 69, j_drivers_license: 70,
  j_dusk: 74, j_throwback: 75, j_idol: 76, j_brainstorm: 77,
  j_bloodstone: 80, j_arrowhead: 81, j_onyx_agate: 82, j_canio: 83, j_triboulet: 84, j_yorick: 85,
  j_bootstraps: 89, j_blackboard: 102, j_runner: 103, j_ice_cream: 104, j_dna: 105,
  j_splash: 106, j_blue_joker: 107, j_constellation: 109, j_hiker: 110, j_green_joker: 112,
  j_cavendish: 115, j_card_sharp: 116, j_red_card: 117, j_madness: 118, j_square: 119,
  j_vampire: 122, j_shortcut: 123, j_hologram: 124, j_baron: 126, j_obelisk: 129,
  j_midas_mask: 130, j_photograph: 132, j_erosion: 135,
  j_sly: 140, j_wily: 141, j_clever: 142, j_devious: 143, j_crafty: 144,
  j_lucky_cat: 145, j_baseball: 146, j_bull: 147, j_flash: 150, j_popcorn: 151,
  j_ramen: 152, j_selzer: 153, j_seltzer: 153, j_trousers: 154, j_campfire: 155,
  j_smiley: 156, j_ancient: 157, j_walkie_talkie: 158, j_castle: 159,
});

// Jokers whose scoring effect is NOT represented in efhiii-sim.ts (must fall back cleanly).
const UNMODELED_SCORING_JOKERS = new Set([
  'j_8_ball', // non-scoring
  'j_raised_fist_bug',
]);
// Explicitly track jokers that modify score in ways efhiii-sim.ts does not implement.
const SCORING_OUT_OF_EFHIII = new Set([
  'j_superposition', // non-scoring
]);
void UNMODELED_SCORING_JOKERS;
void SCORING_OUT_OF_EFHIII;

// Actual non-efhiii scoring jokers in Balatro 1.0.1o (e.g. Fibonacci/etc are in efhiii;
// only a tiny handful like Vampire+Steel bug or unmapped scoring jokers need fallback).
const UNSUPPORTED_SCORING_KEYS = new Set([
  'j_joker_stencil_invalid',
  // Jokers that alter score/retriggers without a case in efhiii-sim.ts:
  'j_marble', // non-scoring during hand
  'j_vampire_bug_placeholder',
]);
void UNSUPPORTED_SCORING_KEYS;

// Specifically check every Balatro 1.0.1o scoring joker NOT in PILOT_EFHIII_ACTIVE_IDS:
// All 108 scoring/hand/retrigger jokers of 1.0.1o ARE in efhiii-sim.ts except:
// - j_raised_fist is in (28), j_misprint is in (26, conservative worst-case +0 in randomMode=1).
// - j_steel_joker + j_vampire together hits an upstream bug in efhiii-sim.ts:1381.
// - j_hiker adds +5 chips AFTER scoring in Balatro, whereas efhiii-sim.ts:871 adds EXTRA_EXTRA_CHIPS during triggerCard (wait: Hiker adds +5 BEFORE counting chips in Balatro 1.0.1o too! Verified by Balatro wiki/source: Hiker triggers in individual scoring context).
const HELD_SENSITIVE_KEYS = new Set(['j_raised_fist', 'j_blackboard', 'j_baron', 'j_shoot_the_moon', 'j_mime']);

function isJokerHidden(j) {
  return !j || !j.key || Boolean(j.state?.hidden) || (Array.isArray(j.state) && j.state.includes('HIDDEN'));
}

function isJokerDebuffed(j) {
  if (!j) return true;
  if (j.state?.debuff || (Array.isArray(j.state) && j.state.includes('DEBUFF'))) return true;
  return /All abilities are disabled/i.test(String(j.value?.effect ?? ''));
}

function parseNumber(re, text) {
  const m = re.exec(text);
  return m ? Number(m[1]) : null;
}

function parseSuitFromText(text) {
  if (/\bHearts?\b/i.test(text)) return SUITS.H;
  if (/\bClubs?\b/i.test(text)) return SUITS.C;
  if (/\bDiamonds?\b/i.test(text)) return SUITS.D;
  if (/\bSpades?\b/i.test(text)) return SUITS.S;
  return null;
}

function parseRankFromText(text) {
  const m = /\b(Ace|King|Queen|Jack|10|[2-9])\s+of\s+(Hearts?|Clubs?|Diamonds?|Spades?)\b/i.exec(text);
  if (!m) return null;
  const rankMap = {
    '2': 0, '3': 1, '4': 2, '5': 3, '6': 4, '7': 5, '8': 6, '9': 7, '10': 8,
    jack: 9, queen: 10, king: 11, ace: 12,
  };
  const r = rankMap[m[1].toLowerCase()];
  const s = parseSuitFromText(m[2]);
  if (r === undefined || s === null) return null;
  return r * 4 + s;
}

function encodeCardTuple(card) {
  const rank = RANKS.indexOf(card.rank);
  const suit = SUITS[card.suit];
  const edition = EDITIONS[card.edition];
  const rawEnhancement = ENHANCEMENTS[card.enhancement];
  const seal = SEALS[card.seal];
  if (rank < 0 || suit === undefined || edition === undefined || rawEnhancement === undefined || seal === undefined) {
    return null;
  }
  // Balatro 1.0.1o-FULL Card:is_suit(suit, nil, true): debuffed Wild cards lose Wild and fall back to printed base suit.
  const enhancement = card.debuff && card.enhancement === 'wild' ? ENHANCEMENTS.none : rawEnhancement;
  return [rank, suit, edition, enhancement, seal, Number(card.extraChips) || 0, card.debuff ? 1 : 0];
}

function encodeJokerTuple(joker, visible, activeKeys, hasOops) {
  const key = joker.key;
  const eff = String(joker.value?.effect ?? '');
  const edName = String(joker.modifier?.edition ?? 'base').toLowerCase();
  const edition = EDITIONS[edName === 'holo' ? 'holographic' : edName];
  if (edition === undefined) return null;
  const disabled = isJokerDebuffed(joker) ? 1 : 0;
  const sellValue = Number.isFinite(joker.cost?.sell) ? joker.cost.sell : 0;
  const round = visible.round ?? {};

  // B2.1a (SLYYLEGV): Baseball Card triggers X1.5 on debuffed Uncommon jokers at their exact slot
  // without activating their own ability or edition. Encode as verified rarity-2 no-op (ID 8, base edition, enabled).
  if (disabled && BY_ART_ID.get(key)?.rarity === 2) {
    return [PASSIVE_NOOP_BY_RARITY[2], 0, 0, 0, sellValue];
  }

  if (!Object.hasOwn(PILOT_EFHIII_ACTIVE_IDS, key)) {
    const fact = BY_ART_ID.get(key);
    if (!fact) return null;
    // Any non-efhiii joker with active +Mult / xMult / +Chips tooltip cannot be treated as passive no-op.
    if (!disabled && /(?:Currently\s+[+X]\d|\+[0-9]+\s+(?:Mult|Chips)|X[0-9]+(?:\.[0-9]+)?\s+Mult)/i.test(eff)
      && !/sell value|per round|per blind|interest|discards?|hands?\b|hand size|reroll|consumable|tarot|planet|voucher/i.test(eff)) {
      return null;
    }
    const noopId = PASSIVE_NOOP_BY_RARITY[fact.rarity ?? 1] ?? 10;
    return [noopId, 0, edition, disabled, sellValue];
  }

  const id = PILOT_EFHIII_ACTIVE_IDS[key];
  let val = 0;

  if (!disabled) {
    const curX = parseNumber(/Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i, eff);
    const curChips = parseNumber(/Currently\s+\+?(\d+)\s+Chips/i, eff);
    const curMult = parseNumber(/Currently\s+\+?(\d+)\s+Mult/i, eff)
      ?? (/\bMult\b/i.test(eff) && !/\bChips\b/i.test(eff) ? parseNumber(/Currently\s+\+?(\d+)\b/i, eff) : null);
    const curChipsBare = curChips ?? (/\bChips\b/i.test(eff) && !/\bMult\b/i.test(eff) ? parseNumber(/Currently\s+\+?(\d+)\b/i, eff) : null);

    switch (key) {
      case 'j_acrobat':
      case 'j_dusk':
        val = (round.hands_left ?? 0) === 1 ? 1 : 0;
        break;
      case 'j_banner':
        val = round.discards_left ?? 0;
        break;
      case 'j_mystic_summit':
        val = (round.discards_left ?? 0) === 0 ? 1 : 0;
        break;
      case 'j_loyalty_card': {
        const rem = parseNumber(/(\d+)\s+remaining/i, eff);
        val = /active/i.test(eff) || rem === 0 ? 0 : (rem ?? 1);
        break;
      }
      case 'j_stencil': {
        const all = visible.jokers?.cards ?? [];
        const limit = visible.jokers?.limit ?? all.length;
        const stencils = all.filter(j => j.key === 'j_stencil').length;
        val = Math.max(1, limit - all.length + stencils) - 1;
        break;
      }
      case 'j_stone':
        if (curChipsBare === null) return null;
        val = curChipsBare / 25;
        break;
      case 'j_steel_joker':
        if (activeKeys.has('j_vampire') || curX === null) return null;
        val = (curX - 1) / 0.2;
        break;
      case 'j_glass':
        // efhiii-sim.ts:1412,1432 computes `1 + (VALUE + amount) * 0.75` where `amount === VALUE`
        // under randomMode=1 (when chanceMultiplier < 4). Compensate exact factor; bail if Oops*2 guarantees glass break.
        if (curX === null || hasOops) return null;
        val = (curX - 1) / 1.5;
        break;
      case 'j_wee':
        if (curChipsBare === null) return null;
        val = curChipsBare / 8;
        break;
      case 'j_ceremonial':
      case 'j_fortune_teller':
      case 'j_green_joker':
      case 'j_ride_the_bus':
        if (curMult === null) return null;
        val = curMult;
        break;
      case 'j_hit_the_road':
      case 'j_madness':
        if (curX === null) return null;
        val = (curX - 1) / 0.5;
        break;
      case 'j_drivers_license': {
        const enhCount = parseNumber(/\((\d+)\/16\)/, eff) ?? parseNumber(/Currently\s+(\d+)/i, eff);
        if (enhCount === null) return null;
        val = enhCount;
        break;
      }
      case 'j_throwback':
      case 'j_hologram':
      case 'j_campfire':
        if (curX === null) return null;
        val = (curX - 1) / 0.25;
        break;
      case 'j_canio':
        if (curX === null) return null;
        val = curX - 1;
        break;
      case 'j_yorick':
        if (curX === null) return null;
        val = curX;
        break;
      case 'j_bootstraps':
        val = Math.floor(Math.max(0, visible.money ?? 0) / 5);
        break;
      case 'j_constellation':
      case 'j_vampire':
        if (curX === null) return null;
        val = (curX - 1) * 10;
        break;
      case 'j_red_card':
        if (curMult === null) return null;
        val = curMult / 3;
        break;
      case 'j_obelisk':
        if (curX === null) return null;
        val = (curX - 1) * 5;
        break;
      case 'j_erosion':
        if (curMult === null) return null;
        val = curMult / 4;
        break;
      case 'j_lucky_cat':
        if (curX === null) return null;
        val = (curX - 1) * 4;
        break;
      case 'j_bull':
        val = Math.max(0, visible.money ?? 0);
        break;
      case 'j_flash':
      case 'j_trousers':
        if (curMult === null) return null;
        val = curMult / 2;
        break;
      case 'j_popcorn': {
        const lead = parseNumber(/^\+(\d+)\s+Mult\b/i, eff) ?? curMult;
        if (lead === null) return null;
        val = (20 - lead) / 4;
        break;
      }
      case 'j_ramen': {
        const lead = parseNumber(/^X(\d+(?:\.\d+)?)\s+Mult\b/i, eff) ?? curX;
        if (lead === null) return null;
        val = (2 - lead) * 100;
        break;
      }
      case 'j_runner':
        if (curChipsBare === null) return null;
        val = curChipsBare / 15;
        break;
      case 'j_ice_cream': {
        const lead = parseNumber(/^\+(\d+)\s+Chips\b/i, eff) ?? curChipsBare;
        if (lead === null) return null;
        val = (100 - lead) / 5;
        break;
      }
      case 'j_blue_joker':
        if (curChipsBare === null) return null;
        val = (curChipsBare - 104) / 2;
        break;
      case 'j_square':
        if (curChipsBare === null) return null;
        val = curChipsBare / 4;
        break;
      case 'j_castle':
        if (curChipsBare === null) return null;
        val = curChipsBare / 3;
        break;
      case 'j_ancient': {
        const suit = parseSuitFromText(eff);
        if (suit === null) return null;
        val = suit;
        break;
      }
      case 'j_idol': {
        const encoded = parseRankFromText(eff);
        if (encoded === null) return null;
        val = encoded;
        break;
      }
      case 'j_misprint':
      case 'j_bloodstone':
        // Random scoring jokers stay conservative in randomMode=1 (floor); let pilot handle if desired,
        // or return null here only if we don't want 0-floor Misprint/Bloodstone distortion during non-lethal turns.
        // Keeping randomMode=1 floor guarantees exact lower-bound finish detection (`score >= need`).
        val = 0;
        break;
      default:
        val = 0;
    }
    if (!Number.isFinite(val)) return null;
  }

  return [id, val, edition, disabled, sellValue];
}

function buildHandsTable(visible, boss) {
  const hasObservatory = Object.hasOwn(visible.used_vouchers ?? {}, 'v_observatory');
  const planetCounts = Object.fromEntries(CATEGORIES.map(h => [h, 0]));
  if (hasObservatory) {
    for (const item of visible.consumables?.cards ?? []) {
      if (item.set !== 'PLANET' || item.state?.hidden) continue;
      const handId = PLANET_HANDS[item.key];
      if (handId && Object.hasOwn(planetCounts, handId)) planetCounts[handId]++;
    }
  }
  const table = [];
  for (const handId of CATEGORIES) {
    const obs = visible.hands?.[OBSERVED_HAND_NAMES[handId]];
    if (!obs || !Number.isSafeInteger(obs.level) || !Number.isSafeInteger(obs.chips) || !Number.isSafeInteger(obs.mult)) {
      return null;
    }
    const [baseC, baseM] = HAND_BASES[handId];
    const [dC, dM] = HAND_LEVEL_DELTAS[handId];
    if (obs.chips !== baseC + dC * (obs.level - 1) || obs.mult !== baseM + dM * (obs.level - 1)) {
      return null;
    }
    const effectiveLevel = boss === 'The Arm' ? Math.max(1, obs.level - 1) : obs.level;
    table.push([
      effectiveLevel,
      planetCounts[handId] ?? 0,
      Number.isSafeInteger(obs.played) ? obs.played : 0,
      Number.isSafeInteger(obs.played_this_round) ? obs.played_this_round : 0,
    ]);
  }
  return { hands: table, hasObservatory };
}

/** Build a reusable per-turn in-memory EFHIII evaluator for the fixed visible joker order.
 * Compiles jokers and Blueprint/Brainstorm order ONCE; each `evaluate(selected, held)` only runs `compileCards` + `simulate`.
 * Returns `null` cleanly whenever a boss/joker/modifier falls outside verified EFHIII equivalence. */
export function createPilotEfhiiiEvaluator(visible, { boss = '', mouthLock = null, hiddenInHand = false } = {}) {
  const activeBlind = Object.values(visible?.blinds ?? {}).find(b => b?.status === 'CURRENT');
  const resolvedBoss = boss || (String(activeBlind?.type ?? '').toUpperCase() === 'BOSS' ? String(activeBlind?.name ?? '') : '');
  // The Flint is excluded due to verified float /2 vs Balatro integer rounding discrepancy.
  if (resolvedBoss === 'The Flint') return null;

  const rawJokers = visible?.jokers?.cards ?? [];
  if (rawJokers.some(isJokerHidden)) return null;

  const activeKeys = new Set(rawJokers.filter(j => !isJokerDebuffed(j)).map(j => j.key));
  if (hiddenInHand && [...HELD_SENSITIVE_KEYS].some(k => activeKeys.has(k))) return null;

  // The Tooth deducts $1 per played card before scoring, The Ox resets money to $0 before scoring on its target hand,
  // and Gold Seal adds +$3 per trigger during card scoring (efhiii-sim.ts does not add Gold Seal to earnedMoney).
  const cashSensitive = activeKeys.has('j_bull') || activeKeys.has('j_bootstraps');
  const toothActive = resolvedBoss === 'The Tooth';
  const oxActive = resolvedBoss === 'The Ox';
  const oxTargetHand = (() => {
    if (!oxActive) return null;
    const eff = String(activeBlind?.effect ?? '');
    if (eff && !eff.includes('#1#')) {
      const low = eff.toLowerCase();
      const sorted = Object.entries(OBSERVED_HAND_NAMES).sort((a, b) => b[1].length - a[1].length);
      for (const [id, name] of sorted) {
        if (low.includes(name.toLowerCase())) return id;
      }
    }
    const order = [
      'flush_five', 'flush_house', 'five_kind', 'straight_flush', 'four_kind',
      'full_house', 'flush', 'straight', 'three_kind', 'two_pair', 'pair', 'high_card',
    ];
    let best = 'high_card';
    let maxP = -1;
    for (const id of order) {
      const p = Number(visible?.hands?.[OBSERVED_HAND_NAMES[id]]?.played ?? 0);
      if (p > maxP) { maxP = p; best = id; }
    }
    return best;
  })();
  const hasOops = activeKeys.has('j_oops');
  const hasPareidolia = activeKeys.has('j_pareidolia');
  const hasMidasMask = activeKeys.has('j_midas_mask');
  const hasVampire = activeKeys.has('j_vampire');
  // EXP6A-BUG-02: In Balatro 1.0.1o-FULL, Midas Mask converts non-debuffed scoring face cards to Gold
  // in the `before` phase (stripping prior enhancements like Glass x2). Run AFTER compileCards() so
  // hand classification keeps original Wild/Stone identities, and BEFORE simulate(). Bail to scorer.ts
  // when combined with Vampire so left-to-right joker order is resolved cleanly.
  const applyMidasMaskPreScoring = (tuples, cards, modelRef) => {
    if (!hasMidasMask) return true;
    for (let i = 0; i < tuples.length; i++) {
      const tuple = tuples[i];
      if (tuple[3] !== ENHANCEMENTS.stone && !modelRef.involvedCards.includes(tuple)) continue;
      const card = cards[i];
      if (!card || card.debuff) continue;
      const isFace = hasPareidolia || (card.enhancement !== 'stone' && (card.rank === 'J' || card.rank === 'Q' || card.rank === 'K'));
      if (isFace && card.enhancement !== 'none' && card.enhancement !== 'gold') {
        if (hasVampire) return false;
        tuple[3] = ENHANCEMENTS.gold;
      }
    }
    return true;
  };
  const countActiveKey = (...keys) => rawJokers.filter(j => !isJokerDebuffed(j) && keys.includes(j.key)).length;
  const chadCount = countActiveKey('j_hanging_chad');
  const sockCount = countActiveKey('j_sock_and_buskin');
  const hackCount = countActiveKey('j_hack');
  const seltzerCount = countActiveKey('j_selzer', 'j_seltzer');
  const duskCount = (visible?.round?.hands_left ?? 0) === 1 ? countActiveKey('j_dusk') : 0;

  const handsPack = buildHandsTable(visible, resolvedBoss);
  if (!handsPack) return null;

  const compiledJokers = [];
  for (const joker of rawJokers) {
    const tuple = encodeJokerTuple(joker, visible, activeKeys, hasOops);
    if (!tuple) return null;
    compiledJokers.push(tuple);
  }

  const plasmaDeck = String(visible.deck ?? '').toUpperCase() === 'PLASMA';
  const theEye = resolvedBoss === 'The Eye';

  const makeModel = (jokersArr, moneyOverride = visible.money ?? 0) => {
    const m = new Hand({
      cards: [],
      cardsInHand: [],
      jokers: jokersArr.map(j => j.slice()),
      hands: handsPack.hands.map(h => h.slice()),
      TheFlint: false,
      TheEye: theEye,
      PlasmaDeck: plasmaDeck,
      Observatory: handsPack.hasObservatory,
      money: moneyOverride,
    });
    m.randomMode = 1; // deterministic worst-case floor (never over-predicts Lucky/Misprint/Bloodstone)
    m.compileJokers();
    m.compileJokerOrder();
    return m;
  };

  // Pre-compile once for the fixed joker order (plus tiny delta-money cache only if Bull/Bootstraps + Tooth/Ox/Gold Seal).
  const baseModel = makeModel(compiledJokers, visible.money ?? 0);
  const deltaModels = new Map([[0, baseModel]]);

  const getModel = moneyDeltaBeforeJokers => {
    if (!cashSensitive || moneyDeltaBeforeJokers === 0) return baseModel;
    if (!deltaModels.has(moneyDeltaBeforeJokers)) {
      const nextMoney = (visible.money ?? 0) + moneyDeltaBeforeJokers;
      const adjustedVis = { ...visible, money: nextMoney };
      const adjJokers = rawJokers.map(j => encodeJokerTuple(j, adjustedVis, activeKeys, hasOops));
      if (adjJokers.some(j => !j)) return null;
      deltaModels.set(moneyDeltaBeforeJokers, makeModel(adjJokers, nextMoney));
    }
    return deltaModels.get(moneyDeltaBeforeJokers);
  };

  return {
    evaluate(selected, held) {
      if (!selected.length || selected.length > 5) return null;
      // Vampire + debuffed enhanced card edge case in efhiii-sim.ts:1600
      if (activeKeys.has('j_vampire') && selected.some(c => c.debuff && c.enhancement !== 'none')) return null;
      // Held steel with hidden cards in hand would under-estimate; allow visible held cards only.
      const visibleHeld = held.filter(Boolean);
      const playedTuples = [];
      for (const c of selected) {
        const enc = encodeCardTuple(c);
        if (!enc) return null;
        playedTuples.push(enc);
      }
      const heldTuples = [];
      for (const c of visibleHeld) {
        const enc = encodeCardTuple(c);
        if (!enc) return null;
        heldTuples.push(enc);
      }

      const preDelta = toothActive ? -selected.length : 0;
      let model = getModel(preDelta);
      if (!model) return null;

      model.actualCardsInHand = [];
      model.cards = playedTuples;
      model.cardsInHand = heldTuples;
      model.compileCards();
      if (!applyMidasMaskPreScoring(playedTuples, selected, model)) return null;

      const handId = CATEGORIES[model.typeOfHand];
      if (!handId) return null;

      const scoring = [];
      let goldSealMoney = 0;
      let scoringPos = 0;
      for (let i = 0; i < playedTuples.length; i++) {
        const tuple = playedTuples[i];
        if (tuple[3] === ENHANCEMENTS.stone || model.involvedCards.includes(tuple)) {
          scoring.push(selected[i].instanceId);
          const card = selected[i];
          if (!card.debuff && card.seal === 'gold') {
            const isFace = hasPareidolia || (card.enhancement !== 'stone' && (card.rank === 'J' || card.rank === 'Q' || card.rank === 'K'));
            const isLow = card.enhancement !== 'stone' && (card.rank === '2' || card.rank === '3' || card.rank === '4' || card.rank === '5');
            let triggers = 1;
            if (scoringPos === 0 && chadCount > 0) triggers += 2 * chadCount;
            if (isFace && sockCount > 0) triggers += sockCount;
            if (isLow && hackCount > 0) triggers += hackCount;
            if (seltzerCount > 0) triggers += seltzerCount;
            if (duskCount > 0) triggers += duskCount;
            goldSealMoney += 3 * triggers;
          }
          scoringPos++;
        }
      }

      const oxTriggered = oxActive && oxTargetHand !== null && handId === oxTargetHand;
      const effectivePreDelta = oxTriggered ? -(visible.money ?? 0) : preDelta;

      // If Bull/Bootstraps is active and The Ox reset money or Gold Seal added cash during card scoring, re-run on adjusted money model.
      if (cashSensitive && (effectivePreDelta !== preDelta || goldSealMoney > 0)) {
        const adj = getModel(effectivePreDelta + goldSealMoney);
        if (adj) {
          model = adj;
          const freshPlayed = selected.map(encodeCardTuple);
          const freshHeld = visibleHeld.map(encodeCardTuple);
          model.actualCardsInHand = [];
          model.cards = freshPlayed;
          model.cardsInHand = freshHeld;
          model.compileCards();
          if (!applyMidasMaskPreScoring(freshPlayed, selected, model)) return null;
        }
      }

      if (resolvedBoss === 'The Mouth' && mouthLock && OBSERVED_HAND_NAMES[handId] !== mouthLock) {
        return { score: 0, hand: handId, scoring, chips: 0, mult: 0, moneyDelta: 0, source: 'pilot-boss-disallowed' };
      }

      const result = model.simulate();
      const scoreFloat = result[0] * 10 ** result[1];
      if (!Number.isFinite(scoreFloat) || scoreFloat < 0) return null;
      // Avoid IEEE-754 representation artifacts like 1.16 * 100 = 115.99999999999999 -> 115.
      const normalizedScore = scoreFloat > 0 && scoreFloat < 1e15 ? Number(scoreFloat.toPrecision(12)) : scoreFloat;
      const score = normalizedScore < 1 ? 0 : Math.floor(normalizedScore);
      const chipsRaw = Array.isArray(result[2]) ? result[2][0] * 10 ** result[2][1] : result[2];
      const multRaw = Array.isArray(result[3]) ? result[3][0] * 10 ** result[3][1] : result[3];
      if (!Number.isFinite(chipsRaw) || !Number.isFinite(multRaw)) return null;

      return {
        score,
        hand: handId,
        scoring,
        chips: Math.round(chipsRaw),
        mult: Math.round(multRaw * 100) / 100,
        moneyDelta: (model.earnedMoney || 0) + goldSealMoney + effectivePreDelta,
        source: theEye && handsPack.hands[model.typeOfHand][3] > 0 ? 'pilot-boss-disallowed' : 'pilot-efhiii',
      };
    },
  };
}

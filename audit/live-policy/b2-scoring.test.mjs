import assert from 'node:assert/strict';
import test from 'node:test';
import { HAND_BASES } from '../../dist/src/catalog/initial.js';
import { createPilotEfhiiiEvaluator } from './pilot_efhiii.mjs';
import { chooseHand } from './choose_hand.mjs';
import { buildRoundInput } from './round-adapter.mjs';
import { createRoundScorer } from './round-engine/scorer.ts';
import { matchesSuit } from './round-engine/legal-actions.ts';

const HAND_ID_TO_NAME = {
  high_card: 'High Card',
  pair: 'Pair',
  two_pair: 'Two Pair',
  three_kind: 'Three of a Kind',
  straight: 'Straight',
  flush: 'Flush',
  full_house: 'Full House',
  four_kind: 'Four of a Kind',
  straight_flush: 'Straight Flush',
  five_kind: 'Five of a Kind',
  flush_house: 'Flush House',
  flush_five: 'Flush Five',
};

const REAL_BASE_HANDS = Object.fromEntries(
  Object.entries(HAND_ID_TO_NAME).map(([id, name]) => {
    const [chips, mult] = HAND_BASES[id];
    return [name, { level: 1, chips, mult, played: 0, played_this_round: 0 }];
  }),
);

function makeSlyylegv225Visible({
  jokers = [
    { id: 2361, key: 'j_baseball', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Uncommon Jokers each give X1.5 Mult' } },
    { id: 2400, key: 'j_hologram', state: { debuff: true }, modifier: {}, cost: { sell: 3 }, value: { effect: 'All abilities are disabled' } },
    { id: 2462, key: 'j_ramen', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' } },
    { id: 2461, key: 'j_bull', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +110 Chips)' } },
    { id: 2566, key: 'j_cavendish', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'X3 Mult 1 in 1,000 chance this card is destroyed at end of round' } },
  ],
  money = 55,
  target = 100000,
} = {}) {
  return {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 24,
    won: false,
    money,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: {
      count: 9,
      limit: 9,
      cards: [
        { id: 2310, value: { rank: 'A', suit: 'D' }, modifier: {}, state: [] },
        { id: 2313, value: { rank: 'Q', suit: 'D' }, modifier: { enhancement: 'MULT' }, state: [] },
        { id: 2340, value: { rank: 'T', suit: 'S' }, modifier: {}, state: [] },
        { id: 2327, value: { rank: 'T', suit: 'H' }, modifier: {}, state: [] },
        { id: 2349, value: { rank: '6', suit: 'S' }, modifier: { seal: 'BLUE', edition: 'HOLO' }, state: [] },
        { id: 2293, value: { rank: '6', suit: 'C' }, modifier: {}, state: [] },
        { id: 2306, value: { rank: '6', suit: 'D' }, modifier: {}, state: [] },
        { id: 2406, value: { rank: '4', suit: 'H' }, modifier: { enhancement: 'GLASS' }, state: [] },
        { id: 2291, value: { rank: '4', suit: 'C' }, modifier: { enhancement: 'GOLD' }, state: [] },
      ],
    },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      boss: { status: 'CURRENT', name: 'Crimson Heart', type: 'BOSS', score: target },
    },
    hands: {
      ...REAL_BASE_HANDS,
      'Two Pair': { level: 10, chips: 200, mult: 11, played: 22, played_this_round: 0 },
    },
  };
}

function makeRoundInput({ jokers, bossId = 'crimson_heart', hand, pairChips, pairMult }) {
  const hands = Object.fromEntries(
    Object.keys(HAND_ID_TO_NAME).map(id => {
      const [chips, mult] = HAND_BASES[id];
      return [id, { level: 1, chips, mult, playedRun: 0, playedRound: 0 }];
    }),
  );
  if (pairChips !== undefined) hands.pair.chips = pairChips;
  if (pairMult !== undefined) hands.pair.mult = pairMult;
  return {
    hand: hand ?? [
      { visibility: 'visible', debuffed: false, card: { rank: '6', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
      { visibility: 'visible', debuffed: false, card: { rank: '6', suit: 'C', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
    ],
    jokers,
    jokerSlots: 5,
    handsLeft: 4,
    discardsLeft: 3,
    handsUsed: 0,
    money: 10,
    deckId: 'blue',
    vouchers: [],
    heldPlanets: {},
    blind: {
      ante: 8,
      kind: 'boss',
      bossId,
      bossName: bossId === 'the_hook' ? 'The Hook' : 'Crimson Heart',
      target: 100000,
      chips: 0,
    },
    mouthLockedHand: null,
    eyeUsedHands: [],
    remainingDeckCount: 40,
    hands,
  };
}

test('PR B2.1a SLYYLEGV #225: paridad exacta 251.100 con scoreKind=exact en createRoundScorer (efhiii) y pilot_efhiii', () => {
  // Real L9 Two Pair in SLYYLEGV #225: base (20 + 8*20 = 180 chips, 2 + 8*1 = 10 mult) -> 310 * 810 = 251,100
  const vis = makeSlyylegv225Visible();
  vis.hands['Two Pair'] = { level: 9, chips: 180, mult: 10, played: 22, played_this_round: 0 };

  // 1) pilot_efhiii.mjs evaluates directly via EFHIII and matches 251,100 exact
  const efEv = createPilotEfhiiiEvaluator(vis, { boss: 'Crimson Heart' });
  assert.ok(efEv, 'pilot_efhiii debe soportar SLYYLEGV #225 directamente');
  const playedCards = [4, 5, 7, 8].map(i => {
    const c = vis.hand.cards[i];
    return {
      instanceId: `visible-${i}`,
      rank: c.value.rank === 'T' ? '10' : c.value.rank,
      suit: c.value.suit,
      edition: (c.modifier?.edition ?? 'base').toLowerCase(),
      enhancement: (c.modifier?.enhancement ?? 'none').toLowerCase(),
      seal: (c.modifier?.seal ?? 'none').toLowerCase(),
      extraChips: 0,
      debuff: false,
    };
  });
  const efRes = efEv.evaluate(playedCards, []);
  assert.equal(efRes?.chips, 310);
  assert.equal(efRes?.mult, 810);
  assert.equal(efRes?.score, 251100);

  // 2) createRoundScorer (EFHIII with real HAND_BASES) on exact played indices [4,5,7,8] -> 251,100 exact
  const roundScorer = createRoundScorer(buildRoundInput(vis), { allowEfhiii: true });
  assert.equal(roundScorer.hasEfhiii, true);
  const exactRow = roundScorer.evaluateSelection([4, 5, 7, 8], 0);
  assert.equal(exactRow?.engine, 'efhiii');
  assert.equal(exactRow?.scoreKind, 'exact');
  assert.equal(exactRow?.handId, 'two_pair');
  assert.equal(exactRow?.chips, 310);
  assert.equal(exactRow?.mult, 810);
  assert.equal(exactRow?.score, 251100);

  // 3) chooseHand stays in pilot-efhiii with scoreKind='exact' (preserving GUARANTEED_FINISH)
  const decision = chooseHand(vis);
  assert.equal(decision.method, 'play');
  assert.equal(decision.mode, 'pilot-efhiii');
  assert.equal(decision.best.scoreKind, 'exact');
  assert.equal(decision.best.source, 'pilot-efhiii');
  assert.ok(decision.best.score >= 100000);
});

test('PR B2.1a Baseball orden de ranura, copias, Blueprint, rareza ≠2, Baseball deshabilitado y edición anulada (efhiii === fallback)', () => {
  const assertBothEngines = (jokers, expectedMult, expectedScore) => {
    const efScorer = createRoundScorer(makeRoundInput({ jokers }), { allowEfhiii: true });
    assert.equal(efScorer.hasEfhiii, true, 'debe compilar EFHIII con HAND_BASES reales');
    const efRow = efScorer.evaluateSelection([0, 1], 0);
    const fbRow = createRoundScorer(makeRoundInput({ jokers }), { allowEfhiii: false }).evaluateSelection([0, 1], 0);
    assert.equal(efRow?.engine, 'efhiii');
    assert.equal(efRow?.scoreKind, 'exact');
    assert.equal(efRow?.mult, expectedMult);
    assert.equal(efRow?.score, expectedScore);
    assert.equal(fbRow?.mult, expectedMult);
    assert.equal(fbRow?.score, expectedScore);
  };

  // Base pair of 6s: chips = 10 + 6 + 6 = 22, mult = 2.
  // 1) Order with interleaved +Mult: [debuffed Uncommon (Hologram Polychrome), +4 Joker, Baseball]
  //    Slot 0: own X3 & Polychrome suppressed, Baseball X1.5 applies here -> mult = 2 * 1.5 = 3; Slot 1 (+4): mult = 7 -> 154 (NOT 198!)
  assertBothEngines([
    { catalogId: 'hologram', edition: 'polychrome', debuffed: true, sellValue: 3, counters: { x100: 300 }, targetHand: null, targetSuit: null },
    { catalogId: 'joker', edition: 'base', debuffed: false, sellValue: 2, counters: {}, targetHand: null, targetSuit: null },
    { catalogId: 'baseball', edition: 'base', debuffed: false, sellValue: 4, counters: {}, targetHand: null, targetSuit: null },
  ], 7, 154);

  // 2) Two active Baseball copies on debuffed Uncommon: 2 * 1.5 * 1.5 = 4.5 -> 22 * 4.5 = 99
  assertBothEngines([
    { catalogId: 'hologram', edition: 'holographic', debuffed: true, sellValue: 3, counters: { x100: 300 }, targetHand: null, targetSuit: null },
    { catalogId: 'baseball', edition: 'base', debuffed: false, sellValue: 4, counters: {}, targetHand: null, targetSuit: null },
    { catalogId: 'baseball', edition: 'base', debuffed: false, sellValue: 4, counters: {}, targetHand: null, targetSuit: null },
  ], 4.5, 99);

  // 3) Blueprint copying active Baseball triggers twice on debuffed Uncommon: 2 * 1.5 * 1.5 = 4.5 -> 99
  assertBothEngines([
    { catalogId: 'hologram', edition: 'base', debuffed: true, sellValue: 3, counters: { x100: 300 }, targetHand: null, targetSuit: null },
    { catalogId: 'blueprint', edition: 'base', debuffed: false, sellValue: 5, counters: {}, targetHand: null, targetSuit: null },
    { catalogId: 'baseball', edition: 'base', debuffed: false, sellValue: 4, counters: {}, targetHand: null, targetSuit: null },
  ], 4.5, 99);

  // 4) Debuffed Baseball does NOT trigger -> 44
  assertBothEngines([
    { catalogId: 'hologram', edition: 'base', debuffed: true, sellValue: 3, counters: { x100: 300 }, targetHand: null, targetSuit: null },
    { catalogId: 'baseball', edition: 'base', debuffed: true, sellValue: 4, counters: {}, targetHand: null, targetSuit: null },
  ], 2, 44);

  // 5) Debuffed Common (rarity 1) does NOT receive Baseball x1.5 -> 44
  assertBothEngines([
    { catalogId: 'joker', edition: 'base', debuffed: true, sellValue: 2, counters: {}, targetHand: null, targetSuit: null },
    { catalogId: 'baseball', edition: 'base', debuffed: false, sellValue: 4, counters: {}, targetHand: null, targetSuit: null },
  ], 2, 44);

  // 6) Without Baseball: debuffed Uncommon contributes nothing -> 44
  assertBothEngines([
    { catalogId: 'hologram', edition: 'base', debuffed: true, sellValue: 3, counters: { x100: 300 }, targetHand: null, targetSuit: null },
  ], 2, 44);
});

test('PR B2.1a AJL7LCXX #195 (The Hook): conserva scoreKind=estimate con Steel en mano y sin S_3 Steel / H_7 da 12.351 exactos', () => {
  const hookWithSteel = createRoundScorer(makeRoundInput({
    jokers: [],
    bossId: 'the_hook',
    pairChips: 159,
    pairMult: 69,
    hand: [
      { visibility: 'visible', debuffed: false, card: { rank: 'K', suit: 'H', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
      { visibility: 'visible', debuffed: false, card: { rank: 'K', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
      { visibility: 'visible', debuffed: false, card: { rank: '3', suit: 'S', enhancement: 'steel', edition: 'base', seal: 'none', extraChips: 0 } },
      { visibility: 'visible', debuffed: false, card: { rank: '4', suit: 'H', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
    ],
  }), { allowEfhiii: false }).evaluateSelection([0, 1], 0);
  assert.equal(hookWithSteel?.scoreKind, 'estimate');

  const hookAfterDiscard = createRoundScorer(makeRoundInput({
    jokers: [],
    bossId: 'the_hook',
    pairChips: 159,
    pairMult: 69,
    hand: [
      { visibility: 'visible', debuffed: false, card: { rank: 'K', suit: 'H', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
      { visibility: 'visible', debuffed: false, card: { rank: 'K', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
      { visibility: 'visible', debuffed: false, card: { rank: '4', suit: 'H', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
    ],
  }), { allowEfhiii: false }).evaluateSelection([0, 1], 0);
  assert.equal(hookAfterDiscard?.chips, 179);
  assert.equal(hookAfterDiscard?.mult, 69);
  assert.equal(hookAfterDiscard?.score, 12351);
});

function toPilotCard(vis, idx) {
  const c = vis.hand.cards[idx];
  return {
    instanceId: `visible-${idx}`,
    rank: c.value.rank === 'T' ? '10' : c.value.rank,
    suit: c.value.suit,
    edition: (c.modifier?.edition ?? 'base').toLowerCase(),
    enhancement: (c.modifier?.enhancement ?? 'none').toLowerCase(),
    seal: (c.modifier?.seal ?? 'none').toLowerCase(),
    extraChips: 0,
    debuff: Boolean(c.state?.debuff),
  };
}

test('Debuffed Wild H326RIKK #159 (The Club): pierde Wild y puntua 3.072 Pair en efhiii, fallback y pilot_efhiii', () => {
  const vis = {
    state: 'SELECTING_HAND',
    ante_num: 5,
    round_num: 15,
    won: false,
    money: 39,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 3, discards_left: 3, chips: 18788, reroll_cost: 5 },
    hand: {
      count: 8,
      limit: 8,
      cards: [
        { id: 1, value: { suit: 'S', rank: 'A', effect: 'Wild Card' }, modifier: { seal: 'BLUE', enhancement: 'WILD' }, state: { debuff: true } },
        { id: 2, value: { suit: 'D', rank: 'A', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 3, value: { suit: 'D', rank: 'J', effect: 'Bonus' }, modifier: { enhancement: 'BONUS' }, state: [] },
        { id: 4, value: { suit: 'C', rank: '8', effect: 'Default Base' }, modifier: [], state: { debuff: true } },
        { id: 5, value: { suit: 'C', rank: '7', effect: 'Default Base' }, modifier: [], state: { debuff: true } },
        { id: 6, value: { suit: 'D', rank: '7', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 7, value: { suit: 'D', rank: '4', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 8, value: { suit: 'S', rank: '2', effect: 'Default Base' }, modifier: [], state: [] },
      ],
    },
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 10, key: 'j_selzer', state: [], modifier: [], cost: { sell: 2 }, value: { effect: 'Retrigger all cards played for the next 5 hands' } },
        { id: 11, key: 'j_mystic_summit', state: [], modifier: { enhancement: 'NO DISCARD MULT' }, cost: { sell: 2 }, value: { effect: 'Mystic Summit' } },
        { id: 12, key: 'j_red_card', state: [], modifier: [], cost: { sell: 2 }, value: { effect: 'This Joker gains +3 Mult when any Booster Pack is skipped (Currently +30 Mult)' } },
        { id: 13, key: 'j_photograph', state: [], modifier: [], cost: { sell: 2 }, value: { effect: 'Photograph' } },
        { id: 14, key: 'j_blackboard', state: [], modifier: [], cost: { sell: 2 }, value: { effect: 'Blackboard' } },
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: { v_clearance_sale: '' },
    blinds: {
      boss: { status: 'CURRENT', name: 'The Club', type: 'BOSS', effect: 'All Club cards are debuffed', score: 22000 },
    },
    hands: {
      ...REAL_BASE_HANDS,
      'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 1, played_this_round: 0 },
      'Full House': { level: 1, chips: 40, mult: 4, played: 1, played_this_round: 0 },
      Flush: { level: 1, chips: 35, mult: 4, played: 4, played_this_round: 0 },
      Straight: { level: 3, chips: 90, mult: 10, played: 6, played_this_round: 1 },
      'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 1, played_this_round: 0 },
      'Two Pair': { level: 2, chips: 40, mult: 3, played: 10, played_this_round: 1 },
      Pair: { level: 1, chips: 10, mult: 2, played: 14, played_this_round: 0 },
      'High Card': { level: 1, chips: 5, mult: 1, played: 5, played_this_round: 0 },
    },
  };

  const playedIdx = [0, 1, 2, 5, 6];
  const heldIdx = [3, 4, 7];

  const efEv = createPilotEfhiiiEvaluator(vis, { boss: 'The Club' });
  assert.ok(efEv, 'pilot_efhiii debe soportar H326RIKK #159');
  const efRes = efEv.evaluate(playedIdx.map(i => toPilotCard(vis, i)), heldIdx.map(i => toPilotCard(vis, i)));
  assert.equal(efRes?.chips, 32);
  assert.equal(efRes?.mult, 96);
  assert.equal(efRes?.score, 3072);

  const roundInput = buildRoundInput(vis);
  const efScorer = createRoundScorer(roundInput, { allowEfhiii: true });
  const efRow = efScorer.evaluateSelection(playedIdx, 0);
  assert.equal(efRow?.engine, 'efhiii');
  assert.equal(efRow?.handId, 'pair');
  assert.equal(efRow?.chips, 32);
  assert.equal(efRow?.mult, 96);
  assert.equal(efRow?.score, 3072);

  const fbScorer = createRoundScorer(roundInput, { allowEfhiii: false });
  const fbRow = fbScorer.evaluateSelection(playedIdx, 0);
  assert.equal(fbRow?.handId, 'pair');
  assert.equal(fbRow?.chips, 32);
  assert.equal(fbRow?.mult, 96);
  assert.equal(fbRow?.score, 3072);

  assert.equal(matchesSuit(roundInput.hand[0].card, 'D', false, true), false);
  assert.equal(matchesSuit(roundInput.hand[0].card, 'S', false, true), true);
  assert.equal(matchesSuit(roundInput.hand[0].card, 'D', false, false), true);
});

test('Debuffed Wild H326JDZO #213 (The Head): pierde Wild y puntua 3.395 Pair en efhiii, fallback y pilot_efhiii', () => {
  const vis = {
    state: 'SELECTING_HAND',
    ante_num: 7,
    round_num: 21,
    won: false,
    money: 11,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 0, chips: 0, reroll_cost: 5 },
    hand: {
      count: 8,
      limit: 8,
      cards: [
        { id: 1, value: { suit: 'S', rank: 'K', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 2, value: { suit: 'S', rank: 'T', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 3, value: { suit: 'C', rank: 'T', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 4, value: { suit: 'D', rank: 'T', effect: 'Wild Card' }, modifier: { seal: 'PURPLE', enhancement: 'WILD' }, state: { debuff: true } },
        { id: 5, value: { suit: 'S', rank: '8', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 6, value: { suit: 'H', rank: '6', effect: 'Default Base' }, modifier: [], state: { debuff: true } },
        { id: 7, value: { suit: 'S', rank: '5', effect: 'Default Base' }, modifier: [], state: [] },
        { id: 8, value: { suit: 'H', rank: '4', effect: 'Default Base' }, modifier: [], state: { debuff: true } },
      ],
    },
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 10, key: 'j_clever', state: [], modifier: [], cost: { sell: 2 }, value: { effect: 'Clever Joker' } },
        { id: 11, key: 'j_blue_joker', state: [], modifier: [], cost: { sell: 2 }, value: { effect: '+2 Chips for each remaining card in deck (Currently +62 Chips)' } },
        { id: 12, key: 'j_red_card', state: [], modifier: [], cost: { sell: 2 }, value: { effect: 'This Joker gains +3 Mult when any Booster Pack is skipped (Currently +24 Mult)' } },
        { id: 13, key: 'j_mad', state: [], modifier: { enhancement: 'TYPE MULT' }, cost: { sell: 2 }, value: { effect: 'Mad Joker' } },
        { id: 14, key: 'j_jolly', state: [], modifier: { enhancement: 'TYPE MULT' }, cost: { sell: 1 }, value: { effect: 'Jolly Joker' } },
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: { v_telescope: '' },
    blinds: {
      boss: { status: 'CURRENT', name: 'The Head', type: 'BOSS', effect: 'All Heart cards are debuffed', score: 70000 },
    },
    hands: {
      ...REAL_BASE_HANDS,
      'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 1, played_this_round: 0 },
      Flush: { level: 2, chips: 50, mult: 6, played: 5, played_this_round: 0 },
      Straight: { level: 1, chips: 30, mult: 4, played: 5, played_this_round: 0 },
      'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 4, played_this_round: 0 },
      'Two Pair': { level: 12, chips: 240, mult: 13, played: 27, played_this_round: 0 },
      Pair: { level: 2, chips: 25, mult: 3, played: 7, played_this_round: 0 },
      'High Card': { level: 2, chips: 15, mult: 2, played: 7, played_this_round: 0 },
    },
  };

  const playedIdx = [0, 1, 3, 4, 6];
  const heldIdx = [2, 5, 7];

  const efEv = createPilotEfhiiiEvaluator(vis, { boss: 'The Head' });
  assert.ok(efEv, 'pilot_efhiii debe soportar H326JDZO #213');
  const efRes = efEv.evaluate(playedIdx.map(i => toPilotCard(vis, i)), heldIdx.map(i => toPilotCard(vis, i)));
  assert.equal(efRes?.chips, 97);
  assert.equal(efRes?.mult, 35);
  assert.equal(efRes?.score, 3395);

  const roundInput = buildRoundInput(vis);
  const efScorer = createRoundScorer(roundInput, { allowEfhiii: true });
  const efRow = efScorer.evaluateSelection(playedIdx, 0);
  assert.equal(efRow?.engine, 'efhiii');
  assert.equal(efRow?.handId, 'pair');
  assert.equal(efRow?.chips, 97);
  assert.equal(efRow?.mult, 35);
  assert.equal(efRow?.score, 3395);

  const fbScorer = createRoundScorer(roundInput, { allowEfhiii: false });
  const fbRow = fbScorer.evaluateSelection(playedIdx, 0);
  assert.equal(fbRow?.handId, 'pair');
  assert.equal(fbRow?.chips, 97);
  assert.equal(fbRow?.mult, 35);
  assert.equal(fbRow?.score, 3395);
});

test('Blackboard + Wild retenida: roja debuffed rompe x3, roja activa o trebol debuffed lo cumplen (efhiii === fallback)', () => {
  const jokers = [{ catalogId: 'blackboard', edition: 'base', debuffed: false, sellValue: 4, counters: {}, targetHand: null, targetSuit: null }];
  const cases = [
    { name: 'D_A Wild debuffed', held: { suit: 'D', enhancement: 'wild', debuffed: true }, expectedMult: 2, expectedScore: 44 },
    { name: 'D_A Wild active', held: { suit: 'D', enhancement: 'wild', debuffed: false }, expectedMult: 6, expectedScore: 132 },
    { name: 'C_A Wild debuffed', held: { suit: 'C', enhancement: 'wild', debuffed: true }, expectedMult: 6, expectedScore: 132 },
  ];
  for (const tc of cases) {
    const input = makeRoundInput({
      jokers,
      hand: [
        { visibility: 'visible', debuffed: false, card: { rank: '6', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
        { visibility: 'visible', debuffed: false, card: { rank: '6', suit: 'C', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 } },
        { visibility: 'visible', debuffed: tc.held.debuffed, card: { rank: 'A', suit: tc.held.suit, enhancement: tc.held.enhancement, edition: 'base', seal: 'none', extraChips: 0 } },
      ],
    });
    const efRow = createRoundScorer(input, { allowEfhiii: true }).evaluateSelection([0, 1], 0);
    const fbRow = createRoundScorer(input, { allowEfhiii: false }).evaluateSelection([0, 1], 0);
    assert.equal(efRow?.engine, 'efhiii', tc.name);
    assert.equal(efRow?.mult, tc.expectedMult, tc.name);
    assert.equal(efRow?.score, tc.expectedScore, tc.name);
    assert.equal(fbRow?.mult, tc.expectedMult, tc.name);
    assert.equal(fbRow?.score, tc.expectedScore, tc.name);
  }
});

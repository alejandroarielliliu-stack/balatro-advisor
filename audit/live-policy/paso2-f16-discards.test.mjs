import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRoundInput } from './round-adapter.mjs';
import { recommendRoundAction, recommendRoundActionWithTelemetry } from './round-engine/recommend.ts';
import { HAND_BASES } from '../../dist/src/catalog/initial.js';
import { HAND_LEVEL_DELTAS } from '../../dist/src/rules/random-jokers.js';

function makeAllHands(overrides = {}) {
  const out = {};
  const names = {
    high_card: 'High Card', pair: 'Pair', two_pair: 'Two Pair', three_kind: 'Three of a Kind',
    straight: 'Straight', flush: 'Flush', full_house: 'Full House', four_kind: 'Four of a Kind',
    straight_flush: 'Straight Flush', five_kind: 'Five of a Kind', flush_house: 'Flush House', flush_five: 'Flush Five',
  };
  for (const [id, name] of Object.entries(names)) {
    const ov = overrides[id] ?? {};
    const level = ov.level ?? 1;
    const [bC, bM] = HAND_BASES[id];
    const [dC, dM] = HAND_LEVEL_DELTAS[id];
    out[name] = {
      level,
      chips: ov.chips ?? (bC + dC * (level - 1)),
      mult: ov.mult ?? (bM + dM * (level - 1)),
      played: ov.played ?? 0,
      played_this_round: ov.played_this_round ?? 0,
    };
  }
  return out;
}

function mkCard(rank, suit, { id = 1, enh = null, ed = null, seal = null, debuff = false } = {}) {
  const r = rank === '10' ? 'T' : rank;
  const base = rank === 'A' ? 11 : ['K', 'Q', 'J', '10', 'T'].includes(rank) ? 10 : Number(rank);
  const modifier = {};
  if (enh) modifier.enhancement = enh;
  if (ed) modifier.edition = ed;
  if (seal) modifier.seal = seal;
  return {
    id,
    value: { rank: r, suit, effect: `+${base} chips` },
    modifier,
    state: debuff ? { debuff: true } : {},
  };
}

function mkJoker(id, key, label, effect, sell = 3) {
  return { id, key, label, value: { effect }, modifier: {}, state: {}, cost: { sell } };
}

function mkState({ hand, jokers = [], target, chips = 0, handsLeft = 4, handsPlayed = 0, discardsLeft = 3, discardsUsed = 0, boss = null, ante = 2, hands = makeAllHands() }) {
  return {
    state: 'SELECTING_HAND',
    ante_num: ante,
    round_num: ante * 3,
    money: 15,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: handsLeft, hands_played: handsPlayed, discards_left: discardsLeft, discards_used: discardsUsed, chips, reroll_cost: 5 },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    hand: { count: hand.length, limit: hand.length, highlighted_limit: 5, cards: hand },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: boss
      ? { boss: { status: 'CURRENT', type: 'BOSS', name: boss, score: target } }
      : { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: target } },
    hands,
  };
}

test('F-16 (FR26DAWZ shape): 4-card Flush with Droll Joker beats clinging to under-pace Two Pair', () => {
  const vis = mkState({
    ante: 2,
    boss: 'The Fish',
    target: 1600,
    handsLeft: 5,
    discardsLeft: 3,
    jokers: [
      mkJoker(1, 'j_clever', 'Clever Joker', '+80 Chips if played hand contains a Two Pair'),
      mkJoker(2, 'j_scary_face', 'Scary Face', 'Played face cards give +30 Chips when scored'),
      mkJoker(3, 'j_droll', 'Droll Joker', '+10 Mult if played hand contains a Flush'),
    ],
    hand: [
      mkCard('K', 'C', { id: 1 }),
      mkCard('10', 'S', { id: 2 }),
      mkCard('10', 'C', { id: 3 }),
      mkCard('7', 'D', { id: 4 }),
      mkCard('6', 'D', { id: 5 }),
      mkCard('5', 'H', { id: 6 }),
      mkCard('5', 'D', { id: 7 }),
      mkCard('4', 'D', { id: 8 }),
    ],
  });
  const { decision, telemetry } = recommendRoundActionWithTelemetry(buildRoundInput(vis, null));
  assert.equal(decision.action, 'discard');
  assert.deepEqual(decision.cardIndices, [0, 1, 2, 5], 'Debe conservar los 4 Diamantes [3,4,6,7] y descartar [0,1,2,5]');
  assert.ok(telemetry.stageCReevaluations <= 15);
});

test('F-16 (FR26R8GX shape): open-ended Straight (8 outs) beats both gutshot (4 outs) and k=5 Pair core', () => {
  const vis = mkState({
    ante: 6,
    target: 30000,
    handsLeft: 5,
    discardsLeft: 3,
    hands: makeAllHands({ straight: { level: 7, played: 15 }, pair: { level: 1, played: 5 } }),
    jokers: [
      mkJoker(1, 'j_walkie_talkie', 'Walkie Talkie', 'Each played 10 or 4 gives +10 Chips and +4 Mult when scored'),
      mkJoker(2, 'j_abstract', 'Abstract Joker', '+3 Mult for each Joker card (Currently +9 Mult)'),
      mkJoker(3, 'j_supernova', 'Supernova', 'Adds the number of times poker hand has been played this run to Mult'),
    ],
    hand: [
      mkCard('A', 'S', { id: 1 }),
      mkCard('Q', 'C', { id: 2 }),
      mkCard('J', 'S', { id: 3 }),
      mkCard('10', 'H', { id: 4 }),
      mkCard('9', 'H', { id: 5 }),
      mkCard('9', 'C', { id: 6 }),
      mkCard('7', 'D', { id: 7 }),
      mkCard('5', 'S', { id: 8 }),
      mkCard('4', 'S', { id: 9 }),
    ],
  });
  const dec = recommendRoundAction(buildRoundInput(vis, null));
  assert.equal(dec.action, 'discard');
  assert.deepEqual(dec.cardIndices, [0, 5, 6, 7, 8], 'Debe conservar la escalera abierta Q-J-10-9 [1,2,3,4] (8 outs) sobre el gutshot A-Q-J-10 y el par 9-9');
});

test('F-16 (FR266HKZ The Needle shape): H=1 D=2 keeps 4 Hearts with Photograph over lethal Pair K-K, while H=1 D=1 keeps Trips K-K-K over gutshot', () => {
  const jokers = [
    mkJoker(1, 'j_runner', 'Runner', '+15 Chips if played hand contains a Straight (Currently +15 Chips)'),
    mkJoker(2, 'j_supernova', 'Supernova', 'Adds the number of times poker hand has been played this run to Mult'),
    mkJoker(3, 'j_photograph', 'Photograph', 'First played face card gives X2 Mult when scored'),
  ];
  const vis4Hearts = mkState({
    ante: 2,
    boss: 'The Needle',
    target: 800,
    handsLeft: 1,
    discardsLeft: 2,
    jokers,
    hand: [
      mkCard('K', 'H', { id: 1 }),
      mkCard('K', 'D', { id: 2 }),
      mkCard('J', 'H', { id: 3 }),
      mkCard('8', 'S', { id: 4 }),
      mkCard('8', 'H', { id: 5 }),
      mkCard('4', 'H', { id: 6 }),
      mkCard('3', 'D', { id: 7 }),
      mkCard('2', 'C', { id: 8 }),
    ],
  });
  const decHearts = recommendRoundAction(buildRoundInput(vis4Hearts, null));
  assert.equal(decHearts.action, 'discard');
  assert.deepEqual(decHearts.cardIndices, [1, 3, 6, 7], 'En The Needle H=1 D=2 debe conservar los 4 Corazones [0,2,4,5] que superan 800 con Photograph');

  const visTrips = mkState({
    ante: 2,
    boss: 'The Needle',
    target: 800,
    handsLeft: 1,
    discardsLeft: 1,
    jokers,
    hand: [
      mkCard('A', 'D', { id: 1 }),
      mkCard('K', 'S', { id: 2 }),
      mkCard('K', 'H', { id: 3 }),
      mkCard('K', 'D', { id: 4 }),
      mkCard('Q', 'D', { id: 5 }),
      mkCard('J', 'H', { id: 6 }),
      mkCard('9', 'C', { id: 7 }),
      mkCard('4', 'C', { id: 8 }),
    ],
  });
  const decTrips = recommendRoundAction(buildRoundInput(visTrips, null));
  assert.equal(decTrips.action, 'discard');
  assert.deepEqual(decTrips.cardIndices, [0, 4, 5, 6, 7], 'Con H=1 D=1 y Trío de Reyes debe conservar [1,2,3] frente al gutshot de 4 outs');
});

test('F-16 anti-regression: Pair L8 + Photograph + Blackboard cycling build is NOT hijacked by weak Flush L1', () => {
  const visPairBuild = mkState({
    ante: 7,
    target: 100000,
    handsLeft: 4, // pace = 25,000; 6 red cards block Blackboard & no Face card -> S ~8,151 < 25,000
    discardsLeft: 2,
    hands: makeAllHands({ pair: { level: 8, played: 30 }, flush: { level: 1, played: 0 } }),
    jokers: [
      mkJoker(1, 'j_blue_joker', 'Blue Joker', '+2 Chips for each remaining card in deck (Currently +80 Chips)'),
      mkJoker(2, 'j_supernova', 'Supernova', 'Adds the number of times poker hand has been played this run to Mult'),
      mkJoker(3, 'j_photograph', 'Photograph', 'First played face card gives X2 Mult when scored'),
      mkJoker(4, 'j_blackboard', 'Blackboard', 'X3 Mult if all cards held in hand are Spades or Clubs'),
    ],
    hand: [
      mkCard('9', 'H', { id: 1 }),
      mkCard('7', 'H', { id: 2 }),
      mkCard('7', 'D', { id: 3 }),
      mkCard('6', 'H', { id: 4 }),
      mkCard('5', 'D', { id: 5 }),
      mkCard('4', 'C', { id: 6 }),
      mkCard('3', 'H', { id: 7 }),
      mkCard('2', 'S', { id: 8 }),
    ],
  });
  const dec = recommendRoundAction(buildRoundInput(visPairBuild, null));
  assert.equal(dec.action, 'discard');
  assert.ok(!dec.cardIndices.includes(1) && !dec.cardIndices.includes(2), 'Build de Pareja L8 debe conservar el par de 7s y ciclar en vez de perseguir un Color L1 de ~4k');
});

test('F-16 anti-regression: speculative 3-card Flush (missing=2) never breaks near-pace made hand without Flush engine or on D=1', () => {
  const visNearPace = mkState({
    ante: 3,
    target: 4000,
    handsLeft: 4, // pace = 1,000; Pair of 10s = 900 (90% of pace)
    discardsLeft: 1, // last discard!
    jokers: [
      mkJoker(1, 'j_mad', 'Mad Joker', '+10 Mult if played hand contains a Two Pair'),
      mkJoker(2, 'j_popcorn', 'Popcorn', '+20 Mult, -4 Mult per round played (Currently +12 Mult)'),
      mkJoker(3, 'j_ceremonial', 'Ceremonial Dagger', 'Currently +8 Mult'),
    ],
    hand: [
      mkCard('A', 'H', { id: 1 }),
      mkCard('10', 'S', { id: 2 }),
      mkCard('10', 'D', { id: 3 }),
      mkCard('8', 'H', { id: 4 }),
      mkCard('6', 'C', { id: 5 }),
      mkCard('5', 'H', { id: 6 }),
      mkCard('4', 'S', { id: 7 }),
      mkCard('2', 'D', { id: 8 }),
    ],
  });
  const dec = recommendRoundAction(buildRoundInput(visNearPace, null));
  assert.equal(dec.action, 'discard');
  assert.ok(!dec.cardIndices.includes(1) && !dec.cardIndices.includes(2), 'En D=1 sin motor de Color no debe romper Pareja de 10s (con Mad Joker) por 3 Corazones');
});

test('F-16 v2 anti-regression (FR26EYGG / FR26UTBS shape): off-build <=4-out gutshot or 3-card Flush never breaks made Pair', () => {
  // FR26EYGG R1 #2: Pair of 6s (44/60) + 4-out gutshot 10-9-8-6 (needs 7)
  const visEygg = mkState({
    ante: 1,
    target: 300,
    handsLeft: 5,
    discardsLeft: 3,
    hand: [
      mkCard('K', 'C', { id: 1 }),
      mkCard('10', 'H', { id: 2 }),
      mkCard('9', 'D', { id: 3 }),
      mkCard('8', 'C', { id: 4 }),
      mkCard('6', 'H', { id: 5 }),
      mkCard('6', 'D', { id: 6 }),
      mkCard('5', 'S', { id: 7 }),
      mkCard('3', 'S', { id: 8 }),
    ],
  });
  const decEygg = recommendRoundAction(buildRoundInput(visEygg, null));
  assert.equal(decEygg.action, 'discard');
  assert.ok(!decEygg.cardIndices.includes(4) && !decEygg.cardIndices.includes(5), 'No debe romper Pareja de 6s en A1 por gutshot off-build de 4 salidas');
  assert.equal(decEygg.cardIndices.length, 5, 'Debe ciclar 5 cartas conservando la Pareja de 6s');

  // FR26UTBS R1 #4: Pair of 3s (32/49) + 3 Spades (KS,10S,9S) + gutshot (A-K-J-10)
  const visUtbs = mkState({
    ante: 1,
    target: 300,
    chips: 104,
    handsLeft: 4,
    discardsLeft: 2,
    hand: [
      mkCard('A', 'H', { id: 1 }),
      mkCard('K', 'S', { id: 2 }),
      mkCard('J', 'H', { id: 3 }),
      mkCard('10', 'S', { id: 4 }),
      mkCard('9', 'S', { id: 5 }),
      mkCard('5', 'C', { id: 6 }),
      mkCard('3', 'C', { id: 7 }),
      mkCard('3', 'D', { id: 8 }),
    ],
  });
  const decUtbs = recommendRoundAction(buildRoundInput(visUtbs, null));
  assert.equal(decUtbs.action, 'discard');
  assert.ok(!decUtbs.cardIndices.includes(6) && !decUtbs.cardIndices.includes(7), 'No debe romper Pareja de 3s por Color de 3 cartas ni gutshot off-build');
  assert.equal(decUtbs.cardIndices.length, 5);
});

test('F-16 v2 engine contrast: Straight engine (Straight L3 / Runner) still chases 4-out gutshot when behind pace', () => {
  const visStraightEng = mkState({
    ante: 4,
    target: 8000,
    handsLeft: 4, // pace = 2000; Pair of 6s = 1562 < 2000, while Straight L3 + Runner + Order >> 2000
    discardsLeft: 3,
    hands: makeAllHands({ straight: { level: 3, played: 8 }, pair: { level: 1, played: 2 } }),
    jokers: [
      mkJoker(1, 'j_runner', 'Runner', '+15 Chips if played hand contains a Straight (Currently +120 Chips)'),
      mkJoker(2, 'j_abstract', 'Abstract Joker', '+3 Mult for each Joker card (Currently +9 Mult)'),
      mkJoker(3, 'j_order', 'The Order', 'X3 Mult if played hand contains a Straight'),
    ],
    hand: [
      mkCard('A', 'C', { id: 1 }),
      mkCard('K', 'D', { id: 2 }),
      mkCard('Q', 'H', { id: 3 }),
      mkCard('10', 'S', { id: 4 }),
      mkCard('6', 'H', { id: 5 }),
      mkCard('6', 'D', { id: 6 }),
      mkCard('3', 'C', { id: 7 }),
      mkCard('2', 'S', { id: 8 }),
    ],
  });
  const dec = recommendRoundAction(buildRoundInput(visStraightEng, null));
  assert.equal(dec.action, 'discard');
  assert.deepEqual(dec.cardIndices, [4, 5, 6, 7], 'Con motor de Escalera (Runner + The Order + Straight L3) sí debe buscar el gutshot A-K-Q-10');
});

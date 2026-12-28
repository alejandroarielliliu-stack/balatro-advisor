import test from 'node:test';
import assert from 'node:assert/strict';
import { planPreBlindJokerOrder, applyJokerOrderToVisible } from './joker_order.mjs';
import { planInRoundScoringConsumable } from './consumables.mjs';
import { recommendRoundAction } from './round-engine/recommend.ts';

function baseHands(overrides = {}) {
  const mk = (level, chips, mult, playedRun = 0) => ({ level, chips, mult, playedRun, playedRound: 0 });
  return {
    high_card: mk(1, 5, 1, 0),
    pair: mk(1, 10, 2, 0),
    two_pair: mk(1, 20, 2, 0),
    three_kind: mk(1, 30, 3, 0),
    straight: mk(1, 30, 4, 0),
    flush: mk(1, 35, 4, 0),
    full_house: mk(1, 40, 4, 0),
    four_kind: mk(1, 60, 7, 0),
    straight_flush: mk(1, 100, 8, 0),
    five_kind: mk(1, 120, 12, 0),
    flush_house: mk(1, 140, 14, 0),
    flush_five: mk(1, 160, 16, 0),
    ...overrides,
  };
}

function mkCard(rank, suit, extras = {}) {
  return {
    visibility: 'visible',
    debuffed: false,
    card: {
      rank,
      suit,
      enhancement: 'none',
      edition: 'base',
      seal: 'none',
      extraChips: 0,
      ...extras,
    },
  };
}

function mkJoker(catalogId, counters = {}, extras = {}) {
  return {
    catalogId,
    edition: 'base',
    debuffed: false,
    sellValue: 3,
    counters,
    targetSuit: null,
    targetRank: null,
    targetHand: null,
    ...extras,
  };
}

function baseRoundInput(overrides = {}) {
  return {
    schemaVersion: 1,
    ante: 3,
    deckId: 'red',
    stakeId: 'white',
    money: 20,
    jokerSlots: 5,
    handsLeft: 3,
    handsUsed: 0,
    discardsLeft: 2,
    discardsUsed: 0,
    handSize: 8,
    selectionLimit: 5,
    freeConsumableSlots: 2,
    vouchers: [],
    heldPlanets: {},
    blind: {
      kind: 'small',
      target: 300,
      scored: 0,
      bossId: null,
      mouthLock: null,
      forcedIndices: [],
      oxTargetHand: null,
    },
    hands: baseHands(),
    jokers: [],
    hand: [],
    drawBelief: { kind: 'unknown', drawCount: 35, reason: 'test' },
    ...overrides,
  };
}

test('POL-01 (Ceremonial Dagger): default mantiene paridad rightmost; allowFeed alimenta fodder sin exponer Blueprint', () => {
  const mkJ = (id, key, sell = 3, edition = 'BASE') => ({
    id, key, label: key, modifier: { edition }, value: { effect: '' }, state: {}, cost: { sell },
  });
  const vis = {
    state: 'SHOP',
    ante_num: 5,
    money: 20,
    round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(1, 'j_ceremonial', 4),
        mkJ(2, 'j_blueprint', 5),
        mkJ(3, 'j_cavendish', 4),
        mkJ(4, 'j_joker', 2),
      ],
    },
  };

  // Default (allowFeed=false): Dagger strictly rightmost (parity with shadow22-pool.test.ts).
  const safePlan = planPreBlindJokerOrder(vis);
  assert.ok(safePlan);
  const safeKeys = applyJokerOrderToVisible(vis, safePlan.params.jokers).jokers.cards.map(j => j.key);
  assert.equal(safeKeys[safeKeys.length - 1], 'j_ceremonial');

  // allowFeed=true: Dagger placed immediately left of expendable j_joker, and Blueprint does not copy Dagger.
  const feedPlan = planPreBlindJokerOrder(vis, { allowFeed: true });
  assert.ok(feedPlan);
  const feedKeys = applyJokerOrderToVisible(vis, feedPlan.params.jokers).jokers.cards.map(j => j.key);
  assert.equal(feedKeys[feedKeys.length - 2], 'j_ceremonial');
  assert.equal(feedKeys[feedKeys.length - 1], 'j_joker');
  assert.notEqual(feedKeys[feedKeys.length - 3], 'j_blueprint', 'Blueprint no debe apuntar a Ceremonial Dagger.');
});

test('POL-01 (Trading Card + Mail-In Rebate): granjea descarte seguro con mano ganadora o en ritmo, pero respeta Green Joker', () => {
  // Hand has Pair of Aces + plain expendable 2D; Pair of Aces alone beats target=100 easily.
  const input = baseRoundInput({
    blind: { kind: 'small', target: 100, scored: 0, bossId: null, mouthLock: null, forcedIndices: [], oxTargetHand: null },
    hands: baseHands({ pair: { level: 3, chips: 40, mult: 4, playedRun: 5, playedRound: 0 } }),
    jokers: [mkJoker('trading')],
    hand: [
      mkCard('A', 'S'),
      mkCard('A', 'H'),
      mkCard('2', 'D'),
      mkCard('5', 'C'),
      mkCard('8', 'S'),
    ],
  });
  const dec = recommendRoundAction(input);
  assert.equal(dec.action, 'discard', 'Con Trading Card en primer descarte y cierre seguro, debe descartar 1 carta plana por +$3.');
  assert.equal(dec.cardIndices.length, 1);
  assert.ok(!dec.cardIndices.includes(0) && !dec.cardIndices.includes(1), 'No debe tocar el Par de Ases ganador.');

  // With Green Joker active: NEVER farm discard!
  const withGreen = { ...input, jokers: [mkJoker('trading'), mkJoker('green_joker', { mult: 10 })] };
  const decGreen = recommendRoundAction(withGreen);
  assert.equal(decGreen.action, 'play', 'Con Green Joker activo no debe hacer descarte de granjeo.');

  // Castle without input.deck (matches real round-adapter.mjs RoundInput using drawBelief.drawCount)
  const castleInput = baseRoundInput({
    blind: { kind: 'small', target: 100, scored: 0, bossId: null, mouthLock: null, forcedIndices: [], oxTargetHand: null },
    hands: baseHands({ pair: { level: 3, chips: 40, mult: 4, playedRun: 5, playedRound: 0 } }),
    jokers: [mkJoker('castle', { chips: 6 }, { targetSuit: 'D' })],
    hand: [
      mkCard('A', 'S'),
      mkCard('A', 'H'),
      mkCard('2', 'D'),
      mkCard('5', 'C'),
      mkCard('8', 'S'),
    ],
  });
  const decCastle = recommendRoundAction(castleInput);
  assert.equal(decCastle.action, 'discard', 'Con Castle y cierre seguro debe descartar carta del palo objetivo sin crash.');
  assert.deepEqual(decCastle.cardIndices, [2]);
});

test('POL-01 (Ride the Bus + Obelisk): nunca resetea en guaranteedFinish cuando existe cierre seguro alternativo', () => {
  // Hand has Pair of Kings (face -> resets Ride the Bus) and Pair of 9s (non-face -> also beats target=150).
  const busInput = baseRoundInput({
    blind: { kind: 'small', target: 150, scored: 0, bossId: null, mouthLock: null, forcedIndices: [], oxTargetHand: null },
    hands: baseHands({ pair: { level: 3, chips: 40, mult: 4, playedRun: 5, playedRound: 0 } }),
    jokers: [mkJoker('ride_the_bus', { mult: 18 })],
    hand: [
      mkCard('K', 'S'),
      mkCard('K', 'H'),
      mkCard('9', 'D'),
      mkCard('9', 'C'),
      mkCard('3', 'S'),
    ],
  });
  const busDec = recommendRoundAction(busInput);
  assert.equal(busDec.action, 'play');
  assert.ok(!busDec.cardIndices.includes(0) && !busDec.cardIndices.includes(1), 'Debe cerrar con Par de 9s para no resetear Ride the Bus.');

  // Obelisk: Pair is most played (playedRun=12), High Card is NOT most played (playedRun=3); both beat target=200.
  const obeliskInput = baseRoundInput({
    blind: { kind: 'small', target: 200, scored: 0, bossId: null, mouthLock: null, forcedIndices: [], oxTargetHand: null },
    hands: baseHands({
      pair: { level: 4, chips: 55, mult: 5, playedRun: 12, playedRound: 0 },
      high_card: { level: 3, chips: 25, mult: 3, playedRun: 3, playedRound: 0 },
    }),
    jokers: [mkJoker('obelisk', { x100: 260 }), mkJoker('joker')],
    hand: [
      mkCard('A', 'S'),
      mkCard('A', 'H'),
      mkCard('7', 'D'),
      mkCard('4', 'C'),
    ],
  });
  const obDec = recommendRoundAction(obeliskInput);
  assert.equal(obDec.action, 'play');
  assert.notEqual(obDec.bestVisiblePlay?.handId, 'pair', 'No debe jugar la mano más jugada (pair) cuando High Card ya cierra sin resetear Obelisk.');
});

test('POL-01 (Square Joker + Vampire): prioriza 4 cartas en Square y cartas mejoradas + tarots de mejora con Vampire', () => {
  // Square Joker: Pair of Aces beats target=150; adding 2 plain filler cards makes 4 cards (+4 chips permanent).
  const sqInput = baseRoundInput({
    blind: { kind: 'small', target: 150, scored: 0, bossId: null, mouthLock: null, forcedIndices: [], oxTargetHand: null },
    hands: baseHands({ pair: { level: 3, chips: 40, mult: 4, playedRun: 5, playedRound: 0 } }),
    jokers: [mkJoker('square', { chips: 20 })],
    hand: [
      mkCard('A', 'S'),
      mkCard('A', 'H'),
      mkCard('2', 'D'),
      mkCard('4', 'C'),
      mkCard('7', 'S'),
    ],
  });
  const sqDec = recommendRoundAction(sqInput);
  assert.equal(sqDec.action, 'play');
  assert.equal(sqDec.cardIndices.length, 4, 'Con Square Joker debe jugar exactamente 4 cartas al cerrar sin desperdiciar recursos.');

  // Vampire + planInRoundScoringConsumable: feeds Empress onto plain scoring cards even when NOT pressured!
  const visVamp = {
    state: 'SELECTING_HAND',
    round: { hands_left: 4, discards_left: 3, chips: 0 },
    blinds: { small: { status: 'CURRENT', type: 'SMALL', name: 'Small Blind', score: 300 } },
    jokers: { cards: [{ key: 'j_vampire', state: {} }] },
    consumables: { cards: [{ set: 'TAROT', key: 'c_empress', label: 'The Empress' }] },
    hand: {
      cards: [
        { value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'NONE', edition: 'NONE', seal: 'NONE' }, state: {} },
        { value: { rank: 'A', suit: 'H' }, modifier: { enhancement: 'NONE', edition: 'NONE', seal: 'NONE' }, state: {} },
        { value: { rank: '5', suit: 'D' }, modifier: { enhancement: 'NONE', edition: 'NONE', seal: 'NONE' }, state: {} },
      ],
    },
  };
  const handDecision = {
    method: 'play',
    need: 300,
    params: { cards: [0, 1] },
    best: { score: 450, scoring: ['visible-0', 'visible-1'] },
  };
  const vampUse = planInRoundScoringConsumable(visVamp, handDecision);
  assert.ok(vampUse, 'Con Vampire debe usar The Empress sobre las cartas puntuables incluso sin presión.');
  assert.equal(vampUse.method, 'use');
  assert.deepEqual(vampUse.params.cards, [0, 1]);
});

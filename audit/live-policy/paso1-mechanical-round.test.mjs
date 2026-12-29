import test from 'node:test';
import assert from 'node:assert/strict';
import { planJokerOrder } from './joker_order.mjs';
import { planShopConsumableCleanup } from './consumables.mjs';
import { buildRoundInput } from './round-adapter.mjs';
import { recommendRoundAction } from './round-engine/recommend.ts';
import { HAND_BASES } from '../../dist/src/catalog/initial.js';
import { HAND_LEVEL_DELTAS } from '../../dist/src/rules/random-jokers.js';

function makeAllHands(overrides = {}) {
  const names = {
    high_card: 'High Card', pair: 'Pair', two_pair: 'Two Pair', three_kind: 'Three of a Kind',
    straight: 'Straight', flush: 'Flush', full_house: 'Full House', four_kind: 'Four of a Kind',
    straight_flush: 'Straight Flush', five_kind: 'Five of a Kind', flush_house: 'Flush House', flush_five: 'Flush Five',
  };
  const out = {};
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

function mkCard(rank, suit, { id = 1, enh = 'NONE', ed = 'NONE', seal = 'NONE', debuff = false } = {}) {
  const r = rank === '10' ? 'T' : rank;
  return {
    id,
    set: enh === 'NONE' ? 'DEFAULT' : 'ENHANCED',
    value: { rank: r, suit, effect: '' },
    modifier: { enhancement: enh, edition: ed, seal },
    state: debuff ? ['DEBUFF'] : [],
  };
}

function mkJoker(id, key, label, effect, { edition = 'NONE', sell = 3 } = {}) {
  return {
    id,
    key,
    label,
    set: 'JOKER',
    state: [],
    modifier: edition !== 'NONE' ? { edition } : {},
    cost: { sell },
    value: { effect },
  };
}

test('F-10 (joker_order.mjs): SLOT_XMULT + HOLOGRAPHIC places strictly left of pure xMult jokers', () => {
  const visible = {
    state: 'SELECTING_HAND',
    round: { hands_left: 5, discards_left: 3 },
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        mkJoker(1, 'j_square', 'Square Joker', '+4 Chips if hand has 4 cards (Currently 84 Chips)'),
        mkJoker(2, 'j_photograph', 'Photograph', 'First played face card gives X2 Mult'),
        mkJoker(3, 'j_ramen', 'Ramen', 'X2 Mult, loses X0.01 Mult per card discarded'),
        mkJoker(4, 'j_blackboard', 'Blackboard', 'X3 Mult if all cards held in hand are Spades or Clubs'),
        mkJoker(5, 'j_constellation', 'Constellation', 'Gains X0.1 Mult per Planet (Currently X1.3 Mult)', { edition: 'HOLO' }),
      ],
    },
  };
  const plan = planJokerOrder(visible);
  assert.ok(plan && plan.params && Array.isArray(plan.params.jokers), 'Debe reordenar Constellation[HOLO] delante de Ramen y Blackboard');
  const posConst = plan.params.jokers.indexOf(4);
  const posRamen = plan.params.jokers.indexOf(2);
  const posBlack = plan.params.jokers.indexOf(3);
  assert.ok(posConst < posRamen && posConst < posBlack, `Constellation[HOLO] debe ir antes de Ramen y Blackboard (order=${JSON.stringify(plan.params.jokers)})`);
});

test('F-17 (recommend.ts): allowPlainFiller discards lowest-rank plain cards instead of A/K/Q while protecting Hack/Wee low ranks', () => {
  // 1) Plain hand with 0 discards left, Pair of 8s + [KC, QD, 6H, 4S, 3D, 2C] -> must throw 2C, 3D, 4S, NOT KC/QD!
  const visPlain = {
    state: 'SELECTING_HAND',
    ante_num: 1,
    round_num: 1,
    money: 4,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 4, hands_played: 1, discards_left: 0, discards_used: 3, chips: 100 },
    jokers: { limit: 5, count: 0, cards: [] },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        mkCard('K', 'C', { id: 1 }),
        mkCard('Q', 'D', { id: 2 }),
        mkCard('8', 'S', { id: 3 }),
        mkCard('8', 'H', { id: 4 }),
        mkCard('6', 'H', { id: 5 }),
        mkCard('4', 'S', { id: 6 }),
        mkCard('3', 'D', { id: 7 }),
        mkCard('2', 'C', { id: 8 }),
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: 450 } },
    hands: makeAllHands(),
  };
  const recPlain = recommendRoundAction(buildRoundInput(visPlain));
  assert.equal(recPlain.action, 'play');
  assert.ok(!recPlain.cardIndices.includes(0) && !recPlain.cardIndices.includes(1), `No debe quemar K/Q como relleno (played=${JSON.stringify(recPlain.cardIndices)})`);
  assert.deepEqual(recPlain.cardIndices, [2, 3, 5, 6, 7], 'Debe usar 4, 3 y 2 como relleno en lugar de K y Q');

  // 2) With Hack on board (2-5 retrigger -> scoringSynergyActive), must protect 2-5 and throw plain 6/7/9 instead!
  const visHack = {
    ...visPlain,
    jokers: { limit: 5, count: 1, cards: [mkJoker(1, 'j_hack', 'Hack', 'Retrigger each played 2, 3, 4, or 5')] },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        mkCard('K', 'C', { id: 1 }),
        mkCard('9', 'D', { id: 2 }),
        mkCard('8', 'S', { id: 3 }),
        mkCard('8', 'H', { id: 4 }),
        mkCard('7', 'H', { id: 5 }),
        mkCard('6', 'S', { id: 6 }),
        mkCard('3', 'D', { id: 7 }),
        mkCard('2', 'C', { id: 8 }),
      ],
    },
  };
  const recHack = recommendRoundAction(buildRoundInput(visHack));
  assert.equal(recHack.action, 'play');
  assert.ok(!recHack.cardIndices.includes(6) && !recHack.cardIndices.includes(7), `Hack debe proteger 3 y 2 de relleno (played=${JSON.stringify(recHack.cardIndices)})`);
  assert.ok(!recHack.cardIndices.includes(0), `No debe quemar K como relleno con Hack (played=${JSON.stringify(recHack.cardIndices)})`);
  assert.ok(recHack.cardIndices.includes(4) && recHack.cardIndices.includes(5), `Con Hack debe tirar 7 y 6 como relleno (played=${JSON.stringify(recHack.cardIndices)})`);
});

test('F-21 (discard-candidates.ts): The Eye with allowedRows===0 never chases banned hands and picks highest-outs legal project', () => {
  // 1) FR26EYGG #128 shape: Two Pair/Pair/High Card/Straight already played -> keep BOTH pairs (4 outs Full House) instead of throwing 9s!
  const visEyePairs = {
    state: 'SELECTING_HAND',
    ante_num: 4,
    round_num: 12,
    money: 42,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 2, hands_played: 4, discards_left: 1, discards_used: 0, chips: 9600 },
    jokers: { limit: 5, count: 0, cards: [] },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        mkCard('K', 'S', { id: 1 }),
        mkCard('K', 'D', { id: 2 }),
        mkCard('T', 'C', { id: 3 }),
        mkCard('9', 'H', { id: 4 }),
        mkCard('9', 'C', { id: 5 }),
        mkCard('7', 'H', { id: 6 }),
        mkCard('6', 'S', { id: 7 }),
        mkCard('5', 'D', { id: 8 }),
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Eye', score: 10000 } },
    hands: makeAllHands({
      high_card: { played: 5, played_this_round: 1 },
      pair: { played: 5, played_this_round: 1 },
      two_pair: { played: 5, played_this_round: 1 },
      straight: { played: 2, played_this_round: 1 },
    }),
  };
  const makeStandardPoolMinus = (handCards, extraExcluded = []) => {
    const excluded = new Set([
      ...handCards.map(c => `${c.value.rank === 'T' ? '10' : c.value.rank}${c.value.suit}`),
      ...extraExcluded,
    ]);
    const pool = [];
    for (const suit of ['S', 'H', 'D', 'C']) {
      for (const rank of ['A', 'K', 'Q', 'J', '10', '9', '8', '7', '6', '5', '4', '3', '2']) {
        if (excluded.has(`${rank}${suit}`)) continue;
        pool.push({ card: { rank, suit, enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }, count: 1 });
      }
    }
    return { kind: 'exact', drawCount: pool.length, pool };
  };

  const recEyePairs = recommendRoundAction(buildRoundInput(visEyePairs, null, undefined, makeStandardPoolMinus(visEyePairs.hand.cards)));
  assert.equal(recEyePairs.action, 'discard');
  assert.deepEqual(recEyePairs.cardIndices, [2, 5, 6, 7], 'En The Eye bloqueado debe conservar ambas parejas (KS,KD,9H,9C -> 4 outs Full House)');

  // 2) FR26LC53 #220 shape: 4 Clubs (9 outs Flush) + 5S(STEEL) + gutshot 8-6-5-4 (1 out 7D after 3 Sevens played) -> must keep 4 Clubs!
  const visEyeFlush = {
    ...visEyePairs,
    round: { hands_left: 1, hands_played: 4, discards_left: 1, discards_used: 1, chips: 65000 },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Eye', score: 70000 } },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        mkCard('A', 'C', { id: 1 }),
        mkCard('8', 'C', { id: 2 }),
        mkCard('6', 'H', { id: 3 }),
        mkCard('5', 'S', { id: 4, enh: 'STEEL' }),
        mkCard('4', 'H', { id: 5 }),
        mkCard('4', 'C', { id: 6 }),
        mkCard('3', 'C', { id: 7 }),
        mkCard('K', 'D', { id: 8 }),
      ],
    },
    hands: makeAllHands({
      high_card: { played: 5, played_this_round: 1 },
      pair: { played: 5, played_this_round: 1 },
      two_pair: { played: 5, played_this_round: 1 },
      three_kind: { played: 2, played_this_round: 1 },
    }),
  };
  const recEyeFlush = recommendRoundAction(buildRoundInput(visEyeFlush, null, undefined, makeStandardPoolMinus(visEyeFlush.hand.cards, ['7S', '7H', '7C'])));
  assert.equal(recEyeFlush.action, 'discard');
  assert.deepEqual(recEyeFlush.cardIndices, [2, 3, 4, 7], 'En The Eye bloqueado debe conservar los 4 Tréboles (9 outs Color) sobre el gutshot de 1 out');
});

test('F-13 + F-28 (terminal lethal H===1): Ramen discards instead of dying with D>0, and Blackboard expands k=1 to k=5', () => {
  // 1) F-13: H=1, D=3, Ramen + Photograph + Blackboard, current exact Pair=9k < 35k remaining -> MUST discard!
  const visRamen = {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 20,
    money: 3,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 1, hands_played: 4, discards_left: 3, discards_used: 0, chips: 40000 },
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        mkJoker(1, 'j_square', 'Square Joker', 'Currently 96 Chips'),
        mkJoker(2, 'j_photograph', 'Photograph', 'First played face card gives X2 Mult'),
        mkJoker(3, 'j_constellation', 'Constellation', 'Currently X1.3 Mult', { edition: 'HOLO' }),
        mkJoker(4, 'j_ramen', 'Ramen', 'X2 Mult, loses X0.01 Mult per card discarded'),
        mkJoker(5, 'j_blackboard', 'Blackboard', 'X3 Mult if all cards held in hand are Spades or Clubs'),
      ],
    },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        mkCard('9', 'H', { id: 1 }),
        mkCard('8', 'D', { id: 2 }),
        mkCard('7', 'H', { id: 3 }),
        mkCard('6', 'D', { id: 4 }),
        mkCard('4', 'H', { id: 5 }),
        mkCard('4', 'D', { id: 6 }),
        mkCard('3', 'H', { id: 7 }),
        mkCard('2', 'D', { id: 8 }),
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: 75000 } },
    hands: makeAllHands({ pair: { level: 3, played: 20 } }),
  };
  const recRamen = recommendRoundAction(buildRoundInput(visRamen));
  assert.equal(recRamen.action, 'discard', 'F-13: en última mano letal (H=1, exacto bajo meta) con D>0 no debe morir ahorrando Ramen');

  // 2) F-28: H=1, D=2, Blackboard with 7 black cards + 1 red card -> must NOT shrink discard to k=1 (only 9H)!
  const visBlackboard = {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 22,
    money: 4,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 1, hands_played: 4, discards_left: 2, discards_used: 1, chips: 75000 },
    jokers: {
      limit: 5,
      count: 3,
      cards: [
        mkJoker(1, 'j_red_card', 'Red Card', 'Currently +57 Mult'),
        mkJoker(2, 'j_castle', 'Castle', 'Currently +54 Chips'),
        mkJoker(3, 'j_blackboard', 'Blackboard', 'X3 Mult if all cards held in hand are Spades or Clubs'),
      ],
    },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        mkCard('A', 'S', { id: 1 }),
        mkCard('K', 'S', { id: 2 }),
        mkCard('K', 'C', { id: 3 }),
        mkCard('J', 'C', { id: 4 }),
        mkCard('T', 'C', { id: 5 }),
        mkCard('9', 'H', { id: 6 }),
        mkCard('8', 'C', { id: 7 }),
        mkCard('5', 'S', { id: 8 }),
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Wall', score: 110000 } },
    hands: makeAllHands({ pair: { level: 4, played: 20 } }),
  };
  const recBlack = recommendRoundAction(buildRoundInput(visBlackboard));
  assert.equal(recBlack.action, 'discard');
  assert.equal(recBlack.cardIndices.length, 5, `F-28: en H=1 letal con Blackboard debe ampliar el descarte a k=5, no k=1 (got ${JSON.stringify(recBlack.cardIndices)})`);
});

test('F-31 (card-value.ts): Reserved Parking does not lock face cards into shrinking behind-pace discards', () => {
  const visParking = {
    state: 'SELECTING_HAND',
    ante_num: 2,
    round_num: 5,
    money: 30,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, hands_played: 0, discards_left: 3, discards_used: 0, chips: 0 },
    jokers: {
      limit: 5,
      count: 3,
      cards: [
        mkJoker(1, 'j_reserved_parking', 'Reserved Parking', 'Each face card held in hand has a 1 in 2 chance to give $1'),
        mkJoker(2, 'j_scholar', 'Scholar', 'Played Aces give +20 Chips and +4 Mult when scored'),
        mkJoker(3, 'j_mad', 'Mad Joker', '+10 Mult if played hand contains a Two Pair'),
      ],
    },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        mkCard('K', 'C', { id: 1 }),
        mkCard('J', 'D', { id: 2 }),
        mkCard('9', 'D', { id: 3 }),
        mkCard('8', 'D', { id: 4 }),
        mkCard('7', 'S', { id: 5 }),
        mkCard('6', 'C', { id: 6 }),
        mkCard('5', 'H', { id: 7 }),
        mkCard('4', 'S', { id: 8 }),
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Fish', score: 1600 } },
    hands: makeAllHands(),
  };
  const rec = recommendRoundAction(buildRoundInput(visParking));
  assert.equal(rec.action, 'discard');
  assert.ok(rec.cardIndices.length >= 3, `F-31: Reserved Parking no debe encoger el descarte bajo cuota a k=1 (got ${JSON.stringify(rec.cardIndices)})`);
});

test('F-14 (consumables.mjs): isolated Flush L2 (Jupiter/Black Hole) no longer deadlocks c_sun cleanup with Campfire, while real Flush builds keep c_sun', () => {
  const mkShop = (hands, jokers) => ({
    state: 'SHOP',
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: {
      limit: 2,
      count: 1,
      cards: [{ key: 'c_sun', label: 'The Sun', set: 'TAROT', state: [] }],
    },
    hands,
  });

  // 1) FR26MPRW shape: Pair L10 (played 25), Flush L2 (played 2) + Campfire -> MUST sell c_sun!
  const pairRun = mkShop(
    makeAllHands({ pair: { level: 10, played: 25 }, flush: { level: 2, played: 2 } }),
    [mkJoker(1, 'j_campfire', 'Campfire', 'Currently X1.25 Mult')],
  );
  const sellRes = planShopConsumableCleanup(pairRun, { bridgeSupportsConsumableSell: true });
  assert.ok(sellRes && sellRes.method === 'sell', 'F-14: Flush L2 aislado en build de Pareja L10 debe permitir vender c_sun para Campfire');

  // 2) Black Hole shape: Flush L2 (played 0), Pair L3 (played 12) + Campfire -> MUST sell c_sun!
  const bhRun = mkShop(
    makeAllHands({ pair: { level: 3, played: 12 }, flush: { level: 2, played: 0 } }),
    [mkJoker(1, 'j_campfire', 'Campfire', 'Currently X1 Mult')],
  );
  const sellBh = planShopConsumableCleanup(bhRun, { bridgeSupportsConsumableSell: true });
  assert.ok(sellBh && sellBh.method === 'sell', 'F-14: Black Hole (Flush L2 con 0 usos) no debe bloquear la venta de c_sun');

  // 3) Genuine Flush build: Flush L4 (played 8), Pair L1 (played 2) -> MUST keep c_sun!
  const flushRun = mkShop(
    makeAllHands({ flush: { level: 4, played: 8 }, pair: { level: 1, played: 2 } }),
    [mkJoker(1, 'j_campfire', 'Campfire', 'Currently X1 Mult')],
  );
  const keepFlush = planShopConsumableCleanup(flushRun, { bridgeSupportsConsumableSell: true });
  assert.equal(keepFlush, null, 'F-14: build real de Color (Flush L4, 8 usos) debe conservar c_sun');
});

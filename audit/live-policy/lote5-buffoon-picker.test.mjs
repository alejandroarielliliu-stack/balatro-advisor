import assert from 'node:assert/strict';
import test from 'node:test';
import { pickDeterministicPack, scoreBuffoonSwapJoker } from './sweep.mjs';

function makeAllHands(overrides = {}) {
  const names = [
    'High Card', 'Pair', 'Two Pair', 'Three of a Kind',
    'Straight', 'Flush', 'Full House', 'Four of a Kind',
    'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
  ];
  const out = {};
  for (const n of names) {
    out[n] = { level: 1, played: 0, ...(overrides[n] ?? {}) };
  }
  return out;
}

test('LOG-04 (#32 HO26SD7T): Baseball Card + Turtle Bean (+4 hand size) nunca se vende por Fortune Teller Common', () => {
  const turtleBean = {
    id: 50,
    key: 'j_turtle_bean',
    label: 'Turtle Bean',
    cost: { sell: 3 },
    modifier: {},
    value: { effect: '+4 hand size, reduces by 1 every round' },
  };
  const fortuneTeller = {
    id: 100,
    set: 'JOKER',
    key: 'j_fortune_teller',
    label: 'Fortune Teller',
    modifier: {},
    value: { effect: '+1 Mult per Tarot card used this run (Currently +9)' },
  };
  const vis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 6,
    hands: makeAllHands({ Pair: { level: 4, played: 12 } }),
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 1, key: 'j_baseball', label: 'Baseball Card', cost: { sell: 4 }, modifier: {} },
        { id: 2, key: 'j_abstract', label: 'Abstract Joker', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +15 Mult' } },
        { id: 3, key: 'j_supernova', label: 'Supernova', cost: { sell: 2 }, modifier: {} },
        { id: 4, key: 'j_blue_joker', label: 'Blue Joker', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +80 Chips' } },
        turtleBean,
      ],
    },
    pack: { cards: [fortuneTeller] },
  };

  const beanScore = scoreBuffoonSwapJoker(turtleBean, vis, { isOwned: true, ownedIdx: 4 });
  assert.ok(beanScore >= 580, `Expected Turtle Bean (+4 + Baseball synergy) >= 580, got ${beanScore}`);
  assert.deepEqual(pickDeterministicPack(vis).params, { skip: true });

  // Expiring Turtle Bean (+1 hand size) WITHOUT Baseball still swaps for strong xMult (Blackboard).
  const expiringBean = {
    ...turtleBean,
    value: { effect: '+1 hand size, reduces by 1 every round' },
  };
  const noBaseballVis = {
    ...vis,
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 1, key: 'j_joker', cost: { sell: 1 }, modifier: {} },
        ...vis.jokers.cards.slice(1, 4),
        expiringBean,
      ],
    },
    pack: { cards: [{ id: 101, set: 'JOKER', key: 'j_blackboard', label: 'Blackboard', modifier: {} }] },
  };
  assert.equal(pickDeterministicPack(noBaseballVis).method, 'sell');
  assert.deepEqual(pickDeterministicPack(noBaseballVis).params, { joker: 4 });

  // With Baseball owned and an open slot (4/5), an Uncommon beats a comparable Common joker.
  const openSlotVis = {
    ...vis,
    jokers: { limit: 5, count: 4, cards: vis.jokers.cards.slice(0, 4) },
    pack: {
      cards: [
        { id: 201, set: 'JOKER', key: 'j_joker', label: 'Joker', modifier: {} },
        { id: 202, set: 'JOKER', key: 'j_fibonacci', label: 'Fibonacci', modifier: {} },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(openSlotVis).params, { card: 1 });
});

test('LOG-05 (#38 HO2629Z1): protege Four Fingers/Shortcut en build activa y descuenta Wily off-build (con contains semantics)', () => {
  const fourFingers = { id: 10, key: 'j_four_fingers', label: 'Four Fingers', cost: { sell: 3 }, modifier: {} };
  const wily = { id: 200, set: 'JOKER', key: 'j_wily', label: 'Wily Joker', modifier: {} };
  const vis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 8,
    hands: makeAllHands({ Straight: { level: 8, played: 12 }, Pair: { level: 2, played: 4 } }),
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        fourFingers,
        { id: 11, key: 'j_supernova', cost: { sell: 2 }, modifier: {} },
        { id: 12, key: 'j_abstract', cost: { sell: 2 }, modifier: {} },
        { id: 13, key: 'j_runner', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +120 Chips' } },
        { id: 14, key: 'j_card_sharp', cost: { sell: 3 }, modifier: {} },
      ],
    },
    pack: { cards: [wily] },
  };

  assert.equal(scoreBuffoonSwapJoker(wily, vis), 140);
  assert.equal(scoreBuffoonSwapJoker(fourFingers, vis, { isOwned: true, ownedIdx: 0 }), 520);
  assert.deepEqual(pickDeterministicPack(vis).params, { skip: true });

  // Shortcut is also protected on active Straight build.
  const shortcut = { id: 15, key: 'j_shortcut', label: 'Shortcut', cost: { sell: 3 }, modifier: {} };
  assert.equal(scoreBuffoonSwapJoker(shortcut, vis, { isOwned: true, ownedIdx: 0 }), 520);

  // Off-build Four Fingers (no Straight/Flush activity or enabler) stays at 170 and is replaceable at Ante 8.
  const offBuildVis = {
    ...vis,
    hands: makeAllHands({ Pair: { level: 6, played: 20 } }),
    jokers: {
      limit: 5,
      count: 5,
      cards: [fourFingers, { id: 11, key: 'j_supernova', cost: { sell: 2 }, modifier: {} }, { id: 12, key: 'j_abstract', cost: { sell: 2 }, modifier: {} }, { id: 13, key: 'j_sly', cost: { sell: 2 }, modifier: {} }, { id: 14, key: 'j_card_sharp', cost: { sell: 3 }, modifier: {} }],
    },
    pack: { cards: [{ id: 201, set: 'JOKER', key: 'j_blackboard', label: 'Blackboard', modifier: {} }] },
  };
  assert.equal(scoreBuffoonSwapJoker(fourFingers, offBuildVis, { isOwned: true, ownedIdx: 0 }), 170);
  assert.equal(pickDeterministicPack(offBuildVis).method, 'sell');
  assert.deepEqual(pickDeterministicPack(offBuildVis).params, { joker: 0 });

  // On-build Wily when Full House has level 3 / played 6 is NOT discounted (contains Three of a Kind).
  const fullHouseVis = {
    ...vis,
    hands: makeAllHands({ 'Full House': { level: 3, played: 6 } }),
  };
  assert.ok(scoreBuffoonSwapJoker(wily, fullHouseVis) > 300, 'Wily must not be discounted when Full House is active');
});

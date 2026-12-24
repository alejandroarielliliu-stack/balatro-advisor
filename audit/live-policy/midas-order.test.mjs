import test from 'node:test';
import assert from 'node:assert/strict';
import {planJokerOrder,planPreBlindJokerOrder} from './joker_order.mjs';

test('Midas Mask precedes Vampire even with Dagger protection', () => {
  const cards = ['j_vampire','j_midas_mask','j_ceremonial'].map(key => ({key}));
  for (const plan of [planJokerOrder,planPreBlindJokerOrder]) {
    const order = plan({jokers:{cards}})?.params.jokers ?? [0,1,2];
    assert.ok(order.indexOf(1) < order.indexOf(0));
    assert.equal(order.at(-1), 2);
  }
});

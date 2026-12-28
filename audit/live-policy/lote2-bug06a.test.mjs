import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDeterministicPack } from './sweep.mjs';

test('BUG-06a: Standard Pack selector lowers minScore to 0 for Hologram (even with Red Card) and respects build synergies / Erosion', () => {
  const holoOnly = { limit: 5, cards: [{ id: 1, key: 'j_hologram' }] };
  const holoPlusRed = { limit: 5, cards: [{ id: 1, key: 'j_hologram' }, { id: 2, key: 'j_red_card' }] };
  const erosionOnly = { limit: 5, cards: [{ id: 1, key: 'j_erosion' }] };

  // 1. Base cards only (FR26H7TW A5 R13 / A7 R19): Hologram MUST pick a card (never skip!)
  const basePack = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    jokers: holoOnly,
    pack: {
      cards: [
        { set: 'DEFAULT', value: { rank: '7', suit: 'H' }, modifier: {} },
        { set: 'DEFAULT', value: { rank: 'K', suit: 'S' }, modifier: {} },
        { set: 'DEFAULT', value: { rank: '4', suit: 'C' }, modifier: {} },
      ],
    },
  };
  const pickBase = pickDeterministicPack(basePack);
  assert.equal(pickBase.method, 'pack');
  assert.equal(typeof pickBase.params.card, 'number');
  assert.equal(pickBase.params.skip, undefined);

  // 2. Bonus[Foil] + Lucky + Base (FR26H7TW A3 R6): Hologram + Red Card picks Bonus[Foil] (score 30) instead of skipping!
  const foilBonusPack = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 3,
    jokers: holoPlusRed,
    pack: {
      cards: [
        { set: 'DEFAULT', value: { rank: '5', suit: 'D' }, modifier: {} },
        { set: 'ENHANCED', value: { rank: 'Q', suit: 'H' }, modifier: { enhancement: 'BONUS', edition: 'FOIL' } },
        { set: 'ENHANCED', value: { rank: '9', suit: 'C' }, modifier: { enhancement: 'LUCKY' } },
      ],
    },
  };
  const pickFoil = pickDeterministicPack(foilBonusPack);
  assert.deepEqual(pickFoil.params, { card: 1 });
  assert.match(pickFoil.reason, /Hologram/);

  // 3. Lucky Cat picks Lucky card; Stone Joker picks Stone card; Vampire picks Bonus card
  const luckyPack = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 4,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_lucky_cat' }] },
    pack: {
      cards: [
        { set: 'DEFAULT', value: { rank: '8', suit: 'S' }, modifier: {} },
        { set: 'ENHANCED', value: { rank: '10', suit: 'H' }, modifier: { enhancement: 'LUCKY' } },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(luckyPack).params, { card: 1 });

  const stonePack = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 4,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_stone' }] },
    pack: {
      cards: [
        { set: 'ENHANCED', value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'STONE' } },
        { set: 'DEFAULT', value: { rank: '6', suit: 'D' }, modifier: {} },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(stonePack).params, { card: 0 });

  const vampPack = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 4,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_vampire' }] },
    pack: {
      cards: [
        { set: 'DEFAULT', value: { rank: '6', suit: 'D' }, modifier: {} },
        { set: 'ENHANCED', value: { rank: 'J', suit: 'S' }, modifier: { enhancement: 'BONUS' } },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(vampPack).params, { card: 1 });

  // 4. Erosion anti-synergy (without Hologram): skips medium Glass/Steel card (< 85) to avoid losing -4 Mult
  const erosionPack = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    jokers: erosionOnly,
    pack: {
      cards: [
        { set: 'ENHANCED', value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'GLASS' } },
        { set: 'ENHANCED', value: { rank: '9', suit: 'H' }, modifier: { enhancement: 'STEEL' } },
      ],
    },
  };
  const erosionPick = pickDeterministicPack(erosionPack);
  assert.deepEqual(erosionPick.params, { skip: true });
  assert.match(erosionPick.reason, /Erosion/);
});

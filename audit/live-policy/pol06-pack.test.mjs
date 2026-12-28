import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDeterministicPack } from './sweep.mjs';

test('POL-06 (sweep.mjs): Death clona cartas modificadas a la derecha aunque Balatro ordene descendente, con y sin Red Card', () => {
  // Balatro sorts descending by rank: Ace (plain, idx 0), 7 (plain, idx 1), 4 (Glass + Red Seal, idx 2)
  const descHand = {
    cards: [
      { id: 1, value: { rank: 'A', suit: 'S' }, modifier: {} },
      { id: 2, value: { rank: '7', suit: 'H' }, modifier: {} },
      { id: 3, value: { rank: '4', suit: 'C' }, modifier: { enhancement: 'GLASS', seal: 'RED' } },
    ],
  };
  const baseVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    money: 20,
    hand: descHand,
    pack: { cards: [{ set: 'TAROT', key: 'c_death', label: 'Death' }] },
  };

  // With Red Card: picks Death converting plain card (idx 0 or 1) into Glass+Red Seal card (idx 2).
  const withRed = pickDeterministicPack({
    ...baseVis,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_red_card' }] },
  });
  assert.equal(withRed.params.card, 0);
  assert.equal(withRed.params.targets[1], 2);

  // Without Red Card: ALSO picks Death (branch previously missing!).
  const withoutRed = pickDeterministicPack({
    ...baseVis,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_joker' }] },
  });
  assert.equal(withoutRed.params.card, 0);
  assert.equal(withoutRed.params.targets[1], 2);
});

test('POL-06 (sweep.mjs): bajo Red Card en Ante >= 5 con 0 xMult, toma Justice (Glass) y Chariot (Steel)', () => {
  const hand = {
    cards: [
      { id: 10, value: { rank: 'A', suit: 'S' }, modifier: {} },
      { id: 11, value: { rank: '2', suit: 'C' }, modifier: {} },
    ],
  };
  const redNoXMult = {
    limit: 5,
    cards: [
      { id: 1, key: 'j_red_card' },
      { id: 2, key: 'j_mystic_summit' },
    ],
  };
  const visJustice = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    money: 20,
    jokers: redNoXMult,
    hand,
    pack: { cards: [{ set: 'TAROT', key: 'c_justice', label: 'Justice' }] },
  };
  assert.deepEqual(pickDeterministicPack(visJustice).params, { card: 0, targets: [0] });

  const visChariot = {
    ...visJustice,
    pack: { cards: [{ set: 'TAROT', key: 'c_chariot', label: 'The Chariot' }] },
  };
  assert.deepEqual(pickDeterministicPack(visChariot).params, { card: 0, targets: [1] });
});

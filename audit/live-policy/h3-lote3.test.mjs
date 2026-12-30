import assert from 'node:assert/strict';
import test from 'node:test';
import { recommendRoundAction } from './round-engine/recommend.ts';

function baseHands(overrides = {}) {
  const defaults = {
    high_card: { level: 1, chips: 5, mult: 1, playedRun: 0, playedRound: 0 },
    pair: { level: 1, chips: 10, mult: 2, playedRun: 0, playedRound: 0 },
    two_pair: { level: 1, chips: 20, mult: 2, playedRun: 0, playedRound: 0 },
    three_kind: { level: 1, chips: 30, mult: 3, playedRun: 0, playedRound: 0 },
    straight: { level: 1, chips: 30, mult: 4, playedRun: 0, playedRound: 0 },
    flush: { level: 1, chips: 35, mult: 4, playedRun: 0, playedRound: 0 },
    full_house: { level: 1, chips: 40, mult: 4, playedRun: 0, playedRound: 0 },
    four_kind: { level: 1, chips: 60, mult: 7, playedRun: 0, playedRound: 0 },
    straight_flush: { level: 1, chips: 100, mult: 8, playedRun: 0, playedRound: 0 },
    five_kind: { level: 1, chips: 120, mult: 12, playedRun: 0, playedRound: 0 },
    flush_house: { level: 1, chips: 140, mult: 14, playedRun: 0, playedRound: 0 },
    flush_five: { level: 1, chips: 160, mult: 16, playedRun: 0, playedRound: 0 },
  };
  const out = {};
  for (const [k, v] of Object.entries(defaults)) {
    out[k] = { ...v, ...(overrides[k] ?? {}) };
  }
  return out;
}

function mkCard(rank, suit, enhancement = 'none', edition = 'base', seal = 'none') {
  return {
    visibility: 'visible',
    debuffed: false,
    card: { rank, suit, enhancement, edition, seal, extraChips: 0 },
  };
}

function mkJoker(catalogId, counters = {}, edition = 'base') {
  return {
    catalogId,
    edition,
    debuffed: false,
    sellValue: 3,
    counters,
    targetSuit: null,
    targetRank: null,
    targetHand: null,
  };
}

function baseInput(overrides = {}) {
  return {
    schemaVersion: 1,
    deckId: 'blue',
    stakeId: 'white',
    ante: 7,
    money: 20,
    blind: {
      kind: 'boss',
      bossId: 'the_wall',
      target: 140000,
      scored: 99225,
      mouthLock: null,
      oxTargetHand: null,
      forcedIndices: [],
    },
    handsLeft: 3,
    handsUsed: 2,
    discardsLeft: 0,
    discardsUsed: 3,
    handSize: 8,
    selectionLimit: 5,
    hand: [
      mkCard('A', 'C'),
      mkCard('A', 'D'),
      mkCard('7', 'H'),
      mkCard('7', 'S'),
      mkCard('4', 'C'),
      mkCard('3', 'D'),
      mkCard('2', 'S'),
    ],
    jokers: [
      mkJoker('obelisk', { x100: 220 }),
      mkJoker('stuntman'),
    ],
    jokerSlots: 5,
    hands: baseHands(),
    vouchers: [],
    heldPlanets: {},
    freeConsumableSlots: 2,
    drawBelief: { kind: 'unknown', drawCount: 40, reason: 'test' },
    ...overrides,
  };
}

test('H3-LOG-03 (#44 H326P24D #194): refuses tie-max Pair trap when Two Pair clears pace on The Wall', () => {
  // remaining = 40,775, H = 3 -> pace = 13,592.
  // Two Pair L10 (playedRun=13, resets Obelisk to X1.0): ~(200+250+36)*(20+25) = 21,870 >= 13,592.
  // Pair L1 (playedRun=12, safePlays=1, ties maxPlayed after 1 play): ~(10+250+22)*(2+25)*2.4 = 18,273.
  // Honest Obelisk projection for Pair: 1 * 18,273 + 2 * Math.floor(18,273 / 2.4) = 33,499 < 40,775!
  // Naive Pair * 3 = 54,819 >= 40,775 would falsely trap into Pair.
  const input = baseInput({
    hands: baseHands({
      two_pair: { level: 10, chips: 200, mult: 20, playedRun: 13, playedRound: 0 },
      high_card: { level: 1, chips: 5, mult: 1, playedRun: 13, playedRound: 0 },
      pair: { level: 1, chips: 10, mult: 2, playedRun: 12, playedRound: 0 },
    }),
    jokers: [
      mkJoker('stuntman'),
      mkJoker('red_card', { mult: 25 }),
      mkJoker('obelisk', { x100: 220 }),
    ],
  });
  const dec = recommendRoundAction(input);
  assert.equal(dec.action, 'play');
  assert.equal(dec.bestVisiblePlay?.handId, 'two_pair', `Expected two_pair over tie-max Pair trap, got ${dec.bestVisiblePlay?.handId}`);
});

test('H3-LOG-03: tie-max 0.65 guard refuses sub-pace Pair (70% of baseChosen) when D=0 and baseChosen >= pace', () => {
  // remaining = 90,000, H = 3 -> pace = 30,000.
  // Two Pair L10 (playedRun=13, reset to X1.0): (200+250+36)*(20+45) = 31,590 >= 30,000 pace.
  // Pair L1 (playedRun=12, safePlays=1, X2.2->X2.4): ~(10+250+22)*(2+45)*2.4 = ~31,800? Adjust red_card so Pair is ~70% of Two Pair:
  // Use Two Pair L10 (chips=200,mult=20) with flat +Mult 40 & no stuntman:
  // Two Pair: (200+36)*(20+40) = 14,160 (pace=12,000, remaining=36,000, H=3).
  // Pair L1: (10+22)*(2+40)*2.4 = 3,225 (< 0.65). Raise Pair L3 (chips=40,mult=4): (40+22)*(4+40)*2.4 = 6,547.
  // Raise Pair L4 (chips=55,mult=5): (55+22)*(5+40)*2.4 = 8,316. Give Stuntman? Actually just tune chips/mult directly:
  // Two Pair L8: 200x16 + 36 chips, +20 mult -> 236 * 36 = 8,496 (target remaining = 24,000, H = 3, pace = 8,000).
  // Pair: 50x4 + 22 chips, +20 mult, X2.4 -> 72 * 24 * 2.4 = 4,147; raise Pair to 110x6 -> 132 * 26 * 2.4 = 8,236? Let's do:
  // Two Pair: 200x20 + 36 = 236 * 20 = 4,720? Wait with Mult=20, 236*20=4,720; remaining=13,500, pace=4,500.
  // Pair: 75x6 + 22 = 97 * 6 * 2.4 = 1,396; with Red Card +20: TP=236*40=9,440 (remaining=27,000, pace=9,000); Pair=97*26*2.4=6,052? Wait 97*26*2.4=6,052 = 64% of 9,440. With Pair L6 85x7: 107*27*2.4=6,933 = 73.4% of 9,440!
  // Check Obelisk projection of Pair: 1 * 6,933 + 2 * floor(6,933/2.4) = 6,933 + 5,776 = 12,709 < 27,000!
  // Check baseChosen >= pace: 9,440 >= 9,000!
  // Check D=0 and tiesMax (playedRun=12 vs max=13 -> safePlays=1) -> MUST play two_pair!
  const input = baseInput({
    blind: { kind: 'boss', bossId: 'the_wall', target: 27000, scored: 0, mouthLock: null, oxTargetHand: null, forcedIndices: [] },
    handsLeft: 3,
    discardsLeft: 0,
    jokers: [
      mkJoker('red_card', { mult: 20 }),
      mkJoker('obelisk', { x100: 220 }),
    ],
    hands: baseHands({
      two_pair: { level: 10, chips: 200, mult: 20, playedRun: 13, playedRound: 0 },
      high_card: { level: 1, chips: 5, mult: 1, playedRun: 13, playedRound: 0 },
      pair: { level: 6, chips: 85, mult: 7, playedRun: 12, playedRound: 0 },
    }),
  });
  const dec = recommendRoundAction(input);
  assert.equal(dec.action, 'play');
  assert.equal(dec.bestVisiblePlay?.handId, 'two_pair', `Expected two_pair under tie-max 0.65 guard, got ${dec.bestVisiblePlay?.handId}`);
});

test('H3-LOG-03: healthy Obelisk runway (safePlays >= H) still protects Obelisk and plays Pair', () => {
  const input = baseInput({
    blind: { kind: 'boss', bossId: 'the_wall', target: 27000, scored: 0, mouthLock: null, oxTargetHand: null, forcedIndices: [] },
    handsLeft: 3,
    discardsLeft: 0,
    jokers: [
      mkJoker('red_card', { mult: 20 }),
      mkJoker('obelisk', { x100: 220 }),
    ],
    hands: baseHands({
      two_pair: { level: 10, chips: 200, mult: 20, playedRun: 13, playedRound: 0 },
      high_card: { level: 1, chips: 5, mult: 1, playedRun: 13, playedRound: 0 },
      pair: { level: 6, chips: 85, mult: 7, playedRun: 5, playedRound: 0 }, // safePlays = 8 >= H = 3
    }),
  });
  const dec = recommendRoundAction(input);
  assert.equal(dec.action, 'play');
  assert.equal(dec.bestVisiblePlay?.handId, 'pair', `Expected healthy Obelisk runway to keep protecting Obelisk with pair, got ${dec.bestVisiblePlay?.handId}`);
});

test('H3-LOG-03: guaranteedFinish preserves safe Obelisk runway instead of tying maxPlayed', () => {
  const input = baseInput({
    blind: { kind: 'small', bossId: null, target: 200, scored: 0, mouthLock: null, oxTargetHand: null, forcedIndices: [] },
    handsLeft: 4,
    discardsLeft: 2,
    jokers: [
      mkJoker('obelisk', { x100: 240 }),
      mkJoker('red_card', { mult: 15 }),
    ],
    hands: baseHands({
      two_pair: { level: 5, chips: 100, mult: 10, playedRun: 13, playedRound: 0 },
      pair: { level: 5, chips: 70, mult: 6, playedRun: 12, playedRound: 0 }, // safePlays = 1 (ties max!)
      high_card: { level: 5, chips: 45, mult: 5, playedRun: 3, playedRound: 0 }, // safePlays = 10 (keeps runway!)
    }),
  });
  const dec = recommendRoundAction(input);
  assert.equal(dec.action, 'play');
  assert.equal(dec.bestVisiblePlay?.handId, 'high_card', `Expected guaranteed finish to prefer high_card (safePlays=10) over tying max with pair, got ${dec.bestVisiblePlay?.handId}`);
});

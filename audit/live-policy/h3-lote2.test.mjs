import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseHandViaP1 } from './round-adapter.mjs';

const BASE_HANDS = {
  'High Card': { level: 1, chips: 5, mult: 1, played: 0, played_this_round: 0 },
  Pair: { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 },
  'Two Pair': { level: 1, chips: 20, mult: 2, played: 0, played_this_round: 0 },
  'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
  Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
  Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
  'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
  'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
  'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
  'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
  'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
  'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
};

function makeHands(overrides = {}) {
  const out = {};
  for (const [k, v] of Object.entries(BASE_HANDS)) {
    out[k] = { ...v, ...(overrides[k] ?? {}) };
  }
  return out;
}

function mkCard(rank, suit, id, enh = 'NONE', ed = 'NONE', seal = 'NONE') {
  return {
    id,
    value: { rank, suit },
    modifier: { enhancement: enh, edition: ed, seal },
    state: {},
  };
}

function mkHidden(id) {
  return { id, state: { hidden: true } };
}

function mkVis({ boss = 'The Mark', ante = 2, target = 1600, chips = 0, handsLeft = 3, discardsLeft = 2, handCards, jokers = [], hands = makeHands() }) {
  return {
    state: 'SELECTING_HAND',
    ante_num: ante,
    round_num: ante * 3,
    money: 10,
    blinds: {
      small: { status: 'DEFEATED', type: 'SMALL', name: 'Small Blind', score: 300 },
      big: { status: 'DEFEATED', type: 'BIG', name: 'Big Blind', score: 600 },
      boss: { status: 'CURRENT', type: 'BOSS', name: boss, score: target },
    },
    round: {
      hands_left: handsLeft,
      hands_played: handsLeft === 5 ? 0 : 1,
      discards_left: discardsLeft,
      discards_used: discardsLeft === 3 ? 0 : 1,
      chips,
    },
    hand: { highlighted_limit: 5, cards: handCards },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    hands,
    used_vouchers: {},
  };
}

test('H3-LOG-01 (#51 H326O48J #41-#42): CYCLE_HIDDEN pads hidden discard up to limit with expendable visible cards, but respects Ramen/Blue Joker', () => {
  const vis = mkVis({
    boss: 'The Mark',
    ante: 2,
    target: 1600,
    chips: 1218,
    handsLeft: 3,
    discardsLeft: 2,
    hands: makeHands({
      Flush: { level: 1, chips: 35, mult: 4, played: 1 },
      Straight: { level: 1, chips: 30, mult: 4, played: 1 },
      'Two Pair': { level: 1, chips: 20, mult: 2, played: 5 },
      Pair: { level: 1, chips: 10, mult: 2, played: 2 },
    }),
    jokers: [
      { id: 1, key: 'j_wily', modifier: {}, state: {}, value: { effect: '+100 Chips if played hand contains a Three of a Kind' } },
      { id: 2, key: 'j_mad', modifier: {}, state: {}, value: { effect: '+10 Mult if played hand contains a Two Pair' } },
      { id: 3, key: 'j_red_card', modifier: {}, state: {}, value: { effect: 'Currently +3 Mult' } },
      { id: 4, key: 'j_jolly', modifier: {}, state: {}, value: { effect: '+8 Mult if played hand contains a Pair' } },
      { id: 5, key: 'j_vampire', modifier: {}, state: {}, value: { effect: 'Currently X1 Mult' } },
    ],
    handCards: [
      mkCard('A', 'D', 1),
      mkHidden(2),
      mkCard('10', 'D', 3),
      mkCard('7', 'H', 4),
      mkCard('6', 'H', 5, 'MULT'),
      mkCard('4', 'S', 6),
      mkCard('3', 'S', 7),
      mkCard('2', 'C', 8),
    ],
  });
  const res = chooseHandViaP1(vis, null, undefined, null);
  assert.equal(res.method, 'discard');
  assert.equal(res.decision.primaryReason.reasonCode, 'CYCLE_HIDDEN');
  assert.ok(res.params.cards.includes(1), 'Must discard hidden card [1]');
  assert.equal(res.params.cards.length, 5, `Expected discard padded to 5 cards, got ${JSON.stringify(res.params.cards)}`);

  // Negative check: with j_ramen and H > 1, do NOT pad extra visible cards beyond the hidden card.
  const ramenVis = mkVis({
    boss: 'The Mark',
    ante: 2,
    target: 1600,
    chips: 1218,
    handsLeft: 3,
    discardsLeft: 2,
    jokers: [
      { id: 1, key: 'j_ramen', modifier: {}, state: {}, value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' } },
    ],
    handCards: vis.hand.cards,
  });
  const ramenRes = chooseHandViaP1(ramenVis, null, undefined, null);
  assert.equal(ramenRes.method, 'discard');
  assert.deepEqual(ramenRes.params.cards, [1]);

  // Refinement (v2): when 3+ cards are hidden, do NOT pad extra visible cards (avoids breaking draws).
  const threeHiddenVis = mkVis({
    boss: 'The House',
    ante: 3,
    target: 2800,
    chips: 0,
    handsLeft: 5,
    discardsLeft: 2,
    jokers: [
      { id: 1, key: 'j_runner', modifier: {}, state: {}, value: { effect: 'Currently +45 Chips' } },
      { id: 2, key: 'j_supernova', modifier: {}, state: {}, value: { effect: 'Supernova' } },
    ],
    handCards: [
      mkCard('K', 'S', 1),
      mkCard('Q', 'D', 2),
      mkCard('J', 'H', 3),
      mkCard('9', 'C', 4),
      mkHidden(5),
      mkHidden(6),
      mkCard('3', 'D', 7),
      mkHidden(8),
    ],
  });
  const threeHiddenRes = chooseHandViaP1(threeHiddenVis, null, undefined, null);
  assert.equal(threeHiddenRes.method, 'discard');
  assert.deepEqual(threeHiddenRes.params.cards, [4, 5, 7]);
});

test('H3-LOG-02 (#47 H326MAW9 #143): Blackboard on H=1 D=1 discards all 5 red cards keeping black Pair 5S,5C', () => {
  const vis = mkVis({
    boss: 'The Needle',
    ante: 5,
    target: 11000,
    chips: 0,
    handsLeft: 1,
    discardsLeft: 1,
    hands: makeHands({
      'Full House': { level: 1, chips: 40, mult: 4, played: 1 },
      Flush: { level: 1, chips: 35, mult: 4, played: 1 },
      Straight: { level: 2, chips: 60, mult: 7, played: 2 },
      'Two Pair': { level: 1, chips: 20, mult: 2, played: 1 },
      Pair: { level: 5, chips: 70, mult: 6, played: 14 },
      'High Card': { level: 3, chips: 25, mult: 3, played: 9 },
    }),
    jokers: [
      { id: 1, key: 'j_fortune_teller', modifier: {}, state: {}, value: { effect: '+1 Mult per Tarot card used this run (Currently +7)' } },
      { id: 2, key: 'j_abstract', modifier: {}, state: {}, value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' } },
      { id: 3, key: 'j_red_card', modifier: {}, state: {}, value: { effect: 'This Joker gains +3 Mult when any Booster Pack is skipped (Currently +18 Mult)' } },
      { id: 4, key: 'j_hologram', modifier: {}, state: {}, value: { effect: 'This Joker gains X0.25 Mult every time a playing card is added to your deck (Currently X1 Mult)' } },
      { id: 5, key: 'j_blackboard', modifier: { edition: 'POLYCHROME' }, state: {}, value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' } },
    ],
    handCards: [
      mkCard('10', 'H', 1),
      mkCard('7', 'S', 2),
      mkCard('7', 'H', 3),
      mkCard('5', 'S', 4),
      mkCard('5', 'H', 5),
      mkCard('5', 'C', 6),
      mkCard('4', 'D', 7),
      mkCard('2', 'H', 8),
    ],
  });
  const res = chooseHandViaP1(vis, null, undefined, null);
  assert.equal(res.method, 'discard');
  assert.deepEqual(res.params.cards, [0, 2, 4, 6, 7], `Expected all 5 red cards discarded, got ${JSON.stringify(res.params.cards)}`);
});

test('H3-LOG-04 (#52 H326BQ6L #167): The Mouth H1 opening with D=3 under pace discards instead of locking High Card despite Blue Joker', () => {
  const vis = mkVis({
    boss: 'The Mouth',
    ante: 6,
    target: 40000,
    chips: 0,
    handsLeft: 5,
    discardsLeft: 3,
    hands: makeHands({
      'Flush Five': { level: 2, chips: 210, mult: 19, played: 0 },
      'Flush House': { level: 2, chips: 180, mult: 18, played: 0 },
      'Five of a Kind': { level: 2, chips: 155, mult: 15, played: 0 },
      'Straight Flush': { level: 2, chips: 140, mult: 12, played: 0 },
      'Four of a Kind': { level: 2, chips: 90, mult: 10, played: 0 },
      'Full House': { level: 2, chips: 65, mult: 6, played: 1 },
      Flush: { level: 3, chips: 65, mult: 8, played: 5 },
      Straight: { level: 4, chips: 120, mult: 13, played: 11 },
      'Three of a Kind': { level: 2, chips: 50, mult: 5, played: 1 },
      'Two Pair': { level: 3, chips: 60, mult: 4, played: 11 },
      Pair: { level: 2, chips: 25, mult: 3, played: 1 },
      'High Card': { level: 3, chips: 25, mult: 3, played: 20 },
    }),
    jokers: [
      { id: 1, key: 'j_blue_joker', modifier: {}, state: {}, value: { effect: '+2 Chips for each remaining card in deck (Currently +88 Chips)' } },
      { id: 2, key: 'j_smiley', modifier: {}, state: {}, value: { effect: 'Played face cards give +5 Mult when scored' } },
      { id: 3, key: 'j_wrathful_joker', modifier: {}, state: {}, value: { effect: 'Played cards with Spade suit give +3 Mult when scored' } },
      { id: 4, key: 'j_gluttenous_joker', modifier: { edition: 'HOLO' }, state: {}, value: { effect: 'Played cards with Club suit give +3 Mult when scored' } },
      { id: 5, key: 'j_photograph', modifier: {}, state: {}, value: { effect: 'First played face card gives X2 Mult when scored' } },
    ],
    handCards: [
      mkCard('K', 'D', 1),
      mkCard('Q', 'H', 2, 'LUCKY'),
      mkCard('J', 'S', 3),
      mkCard('9', 'H', 4, 'MULT'),
      mkCard('7', 'C', 5),
      mkCard('6', 'D', 6),
      mkCard('5', 'C', 7),
      mkCard('5', 'D', 8),
    ],
  });
  const res = chooseHandViaP1(vis, null, undefined, null);
  assert.equal(res.method, 'discard', `Expected discard to avoid locking The Mouth to High Card, got ${res.method} (${res.reason})`);
  assert.equal(res.decision.primaryReason.reasonCode, 'BOSS_RESTRICTION');
});

test('mouthAvoidDeadLock (a): Card Sharp avoids false positive on The Mouth H1 (plays ON_PACE), while Glass decay avoids false negative', () => {
  // Hand 1 Pair of Aces: (10+22) + Blue Joker (88) = 120 chips, mult = 2 + 9 (Abstract, 3 jokers) = 11 -> 1,320 on H1.
  // Naive 4 * 1,320 = 5,280 < target 10,000, BUT with Card Sharp x3 on hands 2..4 (with Blue Joker decay):
  // 1,320 + 3,630 + 3,300 + 2,970 = 11,220 >= 10,000 -> ON_PACE, must PLAY immediately without discarding!
  const cardSharpVis = mkVis({
    boss: 'The Mouth',
    ante: 5,
    target: 10000,
    chips: 0,
    handsLeft: 4,
    discardsLeft: 3,
    hands: makeHands({
      Pair: { level: 1, chips: 10, mult: 2, played: 2 },
      Flush: { level: 4, chips: 80, mult: 10, played: 8 },
    }),
    jokers: [
      { id: 1, key: 'j_card_sharp', modifier: {}, state: {}, value: { effect: 'X3 Mult if played hand has already been played this round' } },
      { id: 2, key: 'j_blue_joker', modifier: {}, state: {}, value: { effect: '+2 Chips for each remaining card in deck (Currently +88 Chips)' } },
      { id: 3, key: 'j_abstract', modifier: {}, state: {}, value: { effect: '+3 Mult for each Joker card (Currently +9 Mult)' } },
    ],
    handCards: [
      mkCard('A', 'H', 1),
      mkCard('A', 'S', 2),
      mkCard('K', 'H', 3),
      mkCard('Q', 'H', 4),
      mkCard('9', 'H', 5),
      mkCard('6', 'C', 6),
      mkCard('4', 'D', 7),
      mkCard('2', 'S', 8),
    ],
  });
  cardSharpVis.round.hands_played = 0;
  cardSharpVis.round.discards_used = 0;
  const csRes = chooseHandViaP1(cardSharpVis, null, undefined, null);
  assert.equal(csRes.method, 'play', `Card Sharp repeat should keep Pair ON_PACE, got ${csRes.method} (${csRes.reason})`);
  assert.equal(csRes.best.hand, 'pair');
  assert.equal(csRes.decision.primaryReason.reasonCode, 'ON_PACE');

  // False negative guard: Pair of Aces with 1 Glass card hits naive 4 * score >= target,
  // but without Glass on hands 2..4 it falls short -> must enter Stage C and discard for L5 Flush!
  const glassDecayVis = mkVis({
    boss: 'The Mouth',
    ante: 5,
    target: 14000,
    chips: 0,
    handsLeft: 4,
    discardsLeft: 3,
    hands: makeHands({
      Pair: { level: 1, chips: 10, mult: 2, played: 2 },
      Flush: { level: 5, chips: 95, mult: 12, played: 10 },
    }),
    jokers: [
      { id: 1, key: 'j_abstract', modifier: {}, state: {}, value: { effect: '+3 Mult for each Joker card (Currently +6 Mult)' } },
      { id: 2, key: 'j_red_card', modifier: {}, state: {}, value: { effect: 'Currently +30 Mult' } },
    ],
    handCards: [
      mkCard('A', 'H', 1, 'GLASS'), // Pair: (10+22)*(2+6+30)*2 = 2,432? Use H=4, target=8500 -> naive 9,728 >= 8,500, real 2,432+3*1,216=6,080 < 8,500
      mkCard('A', 'S', 2),
      mkCard('K', 'H', 3),
      mkCard('Q', 'H', 4),
      mkCard('9', 'H', 5),
      mkCard('6', 'C', 6),
      mkCard('4', 'D', 7),
      mkCard('2', 'S', 8),
    ],
  });
  glassDecayVis.blinds.boss.score = 8500;
  glassDecayVis.round.hands_played = 0;
  glassDecayVis.round.discards_used = 0;
  const gdRes = chooseHandViaP1(glassDecayVis, null, undefined, null);
  assert.equal(gdRes.method, 'discard', `Glass-boosted Pair must not short-circuit ON_PACE, got ${gdRes.method} (${gdRes.reason})`);
});

test('mouthAvoidDeadLock (b): weak Pair + Blue Joker discards to avoid dead lock on The Mouth H1', () => {
  const vis = mkVis({
    boss: 'The Mouth',
    ante: 5,
    target: 24000,
    chips: 0,
    handsLeft: 4,
    discardsLeft: 2,
    hands: makeHands({
      Pair: { level: 1, chips: 10, mult: 2, played: 2 },
      Flush: { level: 5, chips: 95, mult: 12, played: 12 },
    }),
    jokers: [
      { id: 1, key: 'j_blue_joker', modifier: {}, state: {}, value: { effect: '+2 Chips for each remaining card in deck (Currently +88 Chips)' } },
      { id: 2, key: 'j_abstract', modifier: {}, state: {}, value: { effect: '+3 Mult for each Joker card (Currently +9 Mult)' } },
      { id: 3, key: 'j_lusty_joker', modifier: {}, state: {}, value: { effect: 'Played cards with Heart suit give +3 Mult when scored' } },
      { id: 4, key: 'j_tribe', modifier: {}, state: {}, value: { effect: 'X2 Mult if played hand contains a Flush' } },
    ],
    handCards: [
      mkCard('K', 'H', 1),
      mkCard('Q', 'H', 2),
      mkCard('9', 'H', 3),
      mkCard('4', 'H', 4),
      mkCard('4', 'S', 5),
      mkCard('7', 'C', 6),
      mkCard('6', 'D', 7),
      mkCard('2', 'S', 8),
    ],
  });
  vis.round.hands_played = 0;
  vis.round.discards_used = 1;
  const res = chooseHandViaP1(vis, null, undefined, null);
  assert.equal(res.best.hand, 'pair');
  assert.equal(res.method, 'discard', `Weak Pair + Blue Joker must still discard on The Mouth H1, got ${res.method} (${res.reason})`);
});

test('mouthAvoidDeadLock (c): rescues dead Mouth opening hand at discardsLeft === 1', () => {
  const vis = mkVis({
    boss: 'The Mouth',
    ante: 5,
    target: 24000,
    chips: 0,
    handsLeft: 4,
    discardsLeft: 1,
    hands: makeHands({
      Pair: { level: 1, chips: 10, mult: 2, played: 2 },
      Flush: { level: 5, chips: 95, mult: 12, played: 12 },
    }),
    jokers: [
      { id: 1, key: 'j_blue_joker', modifier: {}, state: {}, value: { effect: '+2 Chips for each remaining card in deck (Currently +88 Chips)' } },
      { id: 2, key: 'j_abstract', modifier: {}, state: {}, value: { effect: '+3 Mult for each Joker card (Currently +9 Mult)' } },
      { id: 3, key: 'j_tribe', modifier: {}, state: {}, value: { effect: 'X2 Mult if played hand contains a Flush' } },
    ],
    handCards: [
      mkCard('K', 'H', 1),
      mkCard('Q', 'H', 2),
      mkCard('9', 'H', 3),
      mkCard('4', 'H', 4),
      mkCard('4', 'S', 5),
      mkCard('7', 'C', 6),
      mkCard('6', 'D', 7),
      mkCard('2', 'S', 8),
    ],
  });
  vis.round.hands_played = 0;
  vis.round.discards_used = 2;
  const res = chooseHandViaP1(vis, null, undefined, null);
  assert.equal(res.method, 'discard', `Must rescue dead Mouth opening at D=1, got ${res.method} (${res.reason})`);
});

test('mouthAvoidDeadLock (d): accepts non-mouth_project Stage C family (flush_project) when targetHand !== chosen.handId', () => {
  // With Glass-boosted Pair hitting naive single-hand pace (bestScore >= pace) while H-hand projection
  // falls below scoreRemaining, the 4-card Flush candidate is emitted under `flush_project` (not `mouth_project`).
  const vis = mkVis({
    boss: 'The Mouth',
    ante: 5,
    target: 14000, // pace = 3,500
    chips: 0,
    handsLeft: 4,
    discardsLeft: 2,
    hands: makeHands({
      Pair: { level: 1, chips: 10, mult: 2, played: 2 },
      Flush: { level: 5, chips: 95, mult: 12, played: 10 },
    }),
    jokers: [
      { id: 1, key: 'j_blue_joker', modifier: {}, state: {}, value: { effect: '+2 Chips for each remaining card in deck (Currently +88 Chips)' } },
      { id: 2, key: 'j_red_card', modifier: {}, state: {}, value: { effect: 'Currently +30 Mult' } },
      { id: 3, key: 'j_tribe', modifier: {}, state: {}, value: { effect: 'X2 Mult if played hand contains a Flush' } },
    ],
    handCards: [
      mkCard('A', 'H', 1, 'GLASS'), // Pair A-A: (10+22+88)*(2+30)*2 = 7,680 >= 3,500 pace, repeat without Glass ~3,840? Wait use 2 Glass?
      mkCard('A', 'S', 2, 'GLASS'), // Pair A-A: (10+22+88)*(2+30)*4 = 15,360 >= 14,000! So lower Red Card slightly:
      mkCard('K', 'H', 3),
      mkCard('Q', 'H', 4),
      mkCard('9', 'H', 5),
      mkCard('6', 'C', 6),
      mkCard('4', 'D', 7),
      mkCard('2', 'S', 8),
    ],
  });
  // Red Card +10 -> Pair (120)*(12)*4 = 5,760 >= pace (3,500), repeat without Glass = 1,440 (minus Blue decay ~1,200) -> round ~9,300 < 14,000!
  vis.jokers.cards[1].value.effect = 'Currently +10 Mult';
  vis.round.hands_played = 0;
  vis.round.discards_used = 1;
  const res = chooseHandViaP1(vis, null, undefined, null);
  assert.equal(res.best.hand, 'pair');
  assert.equal(res.method, 'discard', `Non-mouth_project Flush candidate must still trigger mouthAvoidDeadLock, got ${res.method} (${res.reason})`);
  assert.ok(res.params.cards.includes(1) && res.params.cards.includes(5), `Expected non-Heart cards discarded, got ${JSON.stringify(res.params.cards)}`);
});

test('mouthAvoidDeadLock (e): blocks Ramen near-floor discard while allowing healthy Ramen discard', () => {
  const mkRamenVis = xEff => {
    const v = mkVis({
      boss: 'The Mouth',
      ante: 5,
      target: 24000,
      chips: 0,
      handsLeft: 4,
      discardsLeft: 2,
      hands: makeHands({
        Pair: { level: 1, chips: 10, mult: 2, played: 2 },
        Flush: { level: 4, chips: 80, mult: 10, played: 8 },
      }),
      jokers: [
        { id: 1, key: 'j_ramen', modifier: {}, state: {}, value: { effect: `${xEff} Mult, loses X0.01 Mult per card discarded` } },
        { id: 2, key: 'j_abstract', modifier: {}, state: {}, value: { effect: '+3 Mult for each Joker card (Currently +6 Mult)' } },
      ],
      handCards: [
        mkCard('K', 'H', 1),
        mkCard('Q', 'H', 2),
        mkCard('9', 'H', 3),
        mkCard('4', 'H', 4),
        mkCard('4', 'S', 5),
        mkCard('7', 'C', 6),
        mkCard('6', 'D', 7),
        mkCard('2', 'S', 8),
      ],
    });
    v.round.hands_played = 0;
    v.round.discards_used = 1;
    return v;
  };

  // Near floor: X1.08 - 0.04 = X1.04 <= X1.05 -> guard MUST block discarding!
  const lowRamenRes = chooseHandViaP1(mkRamenVis('X1.08'), null, undefined, null);
  assert.equal(lowRamenRes.method, 'play', `Near-floor Ramen (X1.08) must block speculative discard, got ${lowRamenRes.method} (${lowRamenRes.reason})`);

  // Healthy Ramen: X1.80 - 0.04 = X1.76 -> discards freely for stronger Flush!
  const healthyVis = mkRamenVis('X1.80');
  healthyVis.jokers.cards.push({ id: 3, key: 'j_tribe', modifier: {}, state: {}, value: { effect: 'X2 Mult if played hand contains a Flush' } });
  healthyVis.jokers.count = healthyVis.jokers.cards.length;
  const healthyRes = chooseHandViaP1(healthyVis, null, undefined, null);
  assert.equal(healthyRes.method, 'discard', `Healthy Ramen (X1.80) should still discard for winning Flush, got ${healthyRes.method} (${healthyRes.reason})`);
});

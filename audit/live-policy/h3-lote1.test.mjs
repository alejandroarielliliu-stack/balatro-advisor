import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRoundInput, chooseHandViaP1 } from './round-adapter.mjs';
import { pickDeterministicPack, scoreBuffoonSwapJoker } from './sweep.mjs';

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

function makeCard(rank, suit, idx = 1) {
  return {
    id: idx,
    value: { rank, suit },
    modifier: { enhancement: 'NONE', edition: 'NONE', seal: 'NONE' },
    state: {},
  };
}

function makeBossVisible({ bossName, handCards, jokers = [], hands = makeHands(), handsLeft = 4, discardsLeft = 3, score = 1200, chips = 0 }) {
  return {
    state: 'SELECTING_HAND',
    ante_num: 3,
    round_num: 9,
    money: 10,
    blinds: {
      small: { status: 'DEFEATED', type: 'SMALL', name: 'Small Blind', score: 800 },
      big: { status: 'DEFEATED', type: 'BIG', name: 'Big Blind', score: 1000 },
      boss: { status: 'CURRENT', type: 'BOSS', name: bossName, score },
    },
    round: {
      hands_left: handsLeft,
      hands_played: 4 - handsLeft,
      discards_left: discardsLeft,
      discards_used: 3 - discardsLeft,
      chips,
    },
    hand: {
      highlighted_limit: 5,
      cards: handCards,
    },
    jokers: {
      limit: 5,
      count: jokers.length,
      cards: jokers,
    },
    consumables: { limit: 2, count: 0, cards: [] },
    hands,
    used_vouchers: {},
  };
}

test('H3-BUG-01: bossDisabled lifts The Flint halving and keeps exact scoring (H326AZ4K #48/#49)', () => {
  const flushHand = [
    makeCard('A', 'S', 1),
    makeCard('J', 'S', 2),
    makeCard('9', 'S', 3),
    makeCard('7', 'S', 4),
    makeCard('3', 'S', 5),
    makeCard('2', 'H', 6),
    makeCard('4', 'D', 7),
    makeCard('6', 'C', 8),
  ];
  const vis = makeBossVisible({
    bossName: 'The Flint',
    handCards: flushHand,
    score: 200,
    hands: makeHands({ Flush: { level: 2, chips: 50, mult: 6, played: 3 } }),
  });

  const activeInput = buildRoundInput(vis, null, undefined, null);
  assert.equal(activeInput.blind.bossId, 'the_flint');

  const disabledInput = buildRoundInput(vis, null, undefined, null, null, null, { bossDisabled: true });
  assert.equal(disabledInput.blind.bossId, null);

  const activeRes = chooseHandViaP1(vis, null, undefined, null);
  const disabledRes = chooseHandViaP1(vis, null, undefined, null, null, null, { bossDisabled: true });

  // Active The Flint halves base chips/mult (50->25, 6->3); disabled keeps full 50 & 6.
  // Flush A+J+9+7+3 = 11+10+9+7+3 = 40 card chips.
  // Active: (25+40)*3 = 195 vs Disabled: (50+40)*6 = 540.
  assert.equal(disabledRes.best?.scoreKind, 'exact');
  assert.ok(disabledRes.best.score > activeRes.best.score, `Expected disabled ${disabledRes.best.score} > active ${activeRes.best.score}`);
  assert.equal(disabledRes.best.score, 540);
  assert.equal(activeRes.best.score, 195);
});

test('H3-BUG-01: active Chicot disables bossId automatically; bossDisabled clears The Mouth lock and The Psychic rule', () => {
  const hand = [
    makeCard('A', 'S', 1),
    makeCard('K', 'S', 2),
    makeCard('Q', 'H', 3),
    makeCard('J', 'D', 4),
    makeCard('9', 'C', 5),
  ];
  const chicotVis = makeBossVisible({
    bossName: 'The Flint',
    handCards: hand,
    jokers: [{ id: 99, key: 'j_chicot', label: 'Chicot', modifier: {}, state: {} }],
  });
  assert.equal(buildRoundInput(chicotVis, null, undefined, null).blind.bossId, null);

  // Debuffed Chicot must NOT disable the boss.
  const debuffedChicotVis = makeBossVisible({
    bossName: 'The Flint',
    handCards: hand,
    jokers: [{ id: 99, key: 'j_chicot', label: 'Chicot', modifier: {}, state: { debuff: true } }],
  });
  assert.equal(buildRoundInput(debuffedChicotVis, null, undefined, null).blind.bossId, 'the_flint');

  // The Mouth lock cleared when bossDisabled is true.
  const mouthVis = makeBossVisible({
    bossName: 'The Mouth',
    handCards: hand,
    handsLeft: 3,
    hands: makeHands({ Pair: { level: 1, chips: 10, mult: 2, played: 1, played_this_round: 1 } }),
  });
  assert.equal(buildRoundInput(mouthVis, null, 'Pair', null).blind.mouthLock, 'pair');
  const mouthDisabled = buildRoundInput(mouthVis, null, 'Pair', null, null, null, { bossDisabled: true });
  assert.equal(mouthDisabled.blind.bossId, null);
  assert.equal(mouthDisabled.blind.mouthLock, null);

  // The Psychic restriction lifted when bossDisabled is true.
  const psychicVis = makeBossVisible({
    bossName: 'The Psychic',
    handCards: [makeCard('A', 'S', 1), makeCard('A', 'H', 2), makeCard('2', 'D', 3), makeCard('3', 'C', 4)],
  });
  assert.equal(buildRoundInput(psychicVis, null, undefined, null).blind.bossId, 'the_psychic');
  assert.equal(buildRoundInput(psychicVis, null, undefined, null, null, null, { bossDisabled: true }).blind.bossId, null);
});

test('H3-BUG-02: protects sole +Chips joker (j_banner) and j_supernova (23x) against X1.0 j_constellation 5/5 swap', () => {
  const constellation = {
    id: 500,
    set: 'JOKER',
    key: 'j_constellation',
    label: 'Constellation',
    modifier: {},
    value: { effect: 'Gains X0.1 Mult every time a Planet card is used (Currently X1 Mult)' },
  };

  // #24 H3262K15 #96: Ante 5, 5/5, j_banner is sole +Chips provider.
  const bannerVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    round: { discards_left: 3 },
    hands: makeHands({ Flush: { level: 4, played: 10 } }),
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 1, key: 'j_banner', label: 'Banner', cost: { sell: 2 }, modifier: {} },
        { id: 2, key: 'j_supernova', label: 'Supernova', cost: { sell: 2 }, modifier: {} },
        { id: 3, key: 'j_red_card', label: 'Red Card', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +18 Mult' } },
        { id: 4, key: 'j_card_sharp', label: 'Card Sharp', cost: { sell: 3 }, modifier: {} },
        { id: 5, key: 'j_abstract', label: 'Abstract Joker', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +15 Mult' } },
      ],
    },
    pack: { cards: [constellation] },
  };
  assert.deepEqual(pickDeterministicPack(bannerVis).params, { skip: true });

  // #27 H326EF7H #211: Ante 8, 5/5, j_supernova has 23 Pair plays in visible.hands.
  const supernova = { id: 10, key: 'j_supernova', label: 'Supernova', cost: { sell: 2 }, modifier: {} };
  const supernovaVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 8,
    round: { discards_left: 3 },
    hands: makeHands({ Pair: { level: 6, played: 23 } }),
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        supernova,
        { id: 11, key: 'j_blue_joker', label: 'Blue Joker', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +96 Chips' } },
        { id: 12, key: 'j_hologram', label: 'Hologram', cost: { sell: 4 }, modifier: {}, value: { effect: 'Currently X2.5 Mult' } },
        { id: 13, key: 'j_cavendish', label: 'Cavendish', cost: { sell: 3 }, modifier: {} },
        { id: 14, key: 'j_green_joker', label: 'Green Joker', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +25 Mult' } },
      ],
    },
    pack: { cards: [constellation] },
  };
  assert.ok(scoreBuffoonSwapJoker(supernova, supernovaVis, { isOwned: true, ownedIdx: 0 }) >= 735);
  assert.deepEqual(pickDeterministicPack(supernovaVis).params, { skip: true });

  // Positive case: Ante 4, 5/5 with weak j_business (not sole chips) still swaps cleanly for j_constellation.
  const swapVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 4,
    round: { discards_left: 3 },
    hands: makeHands({ Pair: { level: 3, played: 6 } }),
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 20, key: 'j_business', label: 'Business Card', cost: { sell: 2 }, modifier: {} },
        { id: 21, key: 'j_blue_joker', label: 'Blue Joker', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +100 Chips' } },
        { id: 22, key: 'j_supernova', label: 'Supernova', cost: { sell: 2 }, modifier: {} },
        { id: 23, key: 'j_red_card', label: 'Red Card', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +15 Mult' } },
        { id: 24, key: 'j_card_sharp', label: 'Card Sharp', cost: { sell: 3 }, modifier: {} },
      ],
    },
    pack: { cards: [constellation] },
  };
  const swapRes = pickDeterministicPack(swapVis);
  assert.equal(swapRes.method, 'sell');
  assert.deepEqual(swapRes.params, { joker: 0 });

  // Typo fix: j_selzer is recognized as decaying (240 at Ante >= 5, 380 at Ante < 5).
  const selzer = { id: 30, key: 'j_selzer', label: 'Seltzer', cost: { sell: 3 }, modifier: {} };
  assert.equal(scoreBuffoonSwapJoker(selzer, { ante_num: 6, jokers: { cards: [selzer] } }, { isOwned: true }), 240);
  assert.equal(scoreBuffoonSwapJoker(selzer, { ante_num: 3, jokers: { cards: [selzer] } }, { isOwned: true }), 380);

  // Refinement (QN7DV3EL): j_obelisk remains LOW_PRIORITY (130), losing to j_red_card in open-slot Buffoon at A1R1.
  const openObeliskVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 1,
    jokers: { limit: 5, count: 0, cards: [] },
    pack: {
      cards: [
        { id: 40, set: 'JOKER', key: 'j_red_card', label: 'Red Card', modifier: {} },
        { id: 41, set: 'JOKER', key: 'j_obelisk', label: 'Obelisk', modifier: {} },
      ],
    },
  };
  assert.equal(scoreBuffoonSwapJoker(openObeliskVis.pack.cards[1], openObeliskVis), 130);
  assert.deepEqual(pickDeterministicPack(openObeliskVis).params, { card: 0 });

  // Refinement (FR26DG4B): decaying j_ice_cream must NOT block swapping into j_hologram at 5/5.
  const iceCreamSwapVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 6,
    hands: makeHands({ Pair: { level: 3, played: 8 } }),
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 50, key: 'j_ice_cream', label: 'Ice Cream', cost: { sell: 2 }, modifier: {}, value: { effect: '+60 Chips, -5 Chips for every hand played' } },
        { id: 51, key: 'j_fortune_teller', label: 'Fortune Teller', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +12 Mult' } },
        { id: 52, key: 'j_ride_the_bus', label: 'Ride the Bus', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +18 Mult' } },
        { id: 53, key: 'j_half', label: 'Half Joker', cost: { sell: 2 }, modifier: {} },
        { id: 54, key: 'j_red_card', label: 'Red Card', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +15 Mult' } },
      ],
    },
    pack: { cards: [{ id: 60, set: 'JOKER', key: 'j_hologram', label: 'Hologram', modifier: {} }] },
  };
  const iceRes = pickDeterministicPack(iceCreamSwapVis);
  assert.equal(iceRes.method, 'sell');
  assert.deepEqual(iceRes.params, { joker: 0 });
});

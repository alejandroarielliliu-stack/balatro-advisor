import test from 'node:test';
import assert from 'node:assert/strict';
import { HAND_BASES } from '../../dist/src/catalog/initial.js';
import { estimateFastBlindMc } from '../../dist/src/advisor/fast-blind-mc.js';
import { estimatePartialRunScore } from '../../dist/src/advisor/partial-score-proxy.js';
import { createRoundBeliefTracker } from './round-belief.mjs';
import { buildRoundInput, parseOxTargetHand } from './round-adapter.mjs';
import { createRoundScorer, estimateTargetHandScore } from './round-engine/scorer.ts';
import { recommendRoundAction } from './round-engine/recommend.ts';
import { createPilotEfhiiiEvaluator } from './pilot_efhiii.mjs';
import { adaptLiveState } from './advice.mjs';

const HAND_NAME_TO_ID = [
  ['High Card', 'high_card'],
  ['Pair', 'pair'],
  ['Two Pair', 'two_pair'],
  ['Three of a Kind', 'three_kind'],
  ['Straight', 'straight'],
  ['Flush', 'flush'],
  ['Full House', 'full_house'],
  ['Four of a Kind', 'four_kind'],
  ['Straight Flush', 'straight_flush'],
  ['Five of a Kind', 'five_kind'],
  ['Flush House', 'flush_house'],
  ['Flush Five', 'flush_five'],
];

function makeHands(overrides = {}) {
  return Object.fromEntries(
    HAND_NAME_TO_ID.map(([name, id]) => {
      const [chips, mult] = HAND_BASES[id];
      return [name, { level: 1, chips, mult, played: 0, played_this_round: 0, ...(overrides[name] ?? {}) }];
    }),
  );
}

function cardObj(rank, suit, { id = 1, enh = 'NONE', ed = 'NONE', seal = 'NONE', debuff = false } = {}) {
  return {
    id,
    set: enh === 'NONE' ? 'DEFAULT' : 'ENHANCED',
    value: { rank, suit, effect: '' },
    modifier: { enhancement: enh, edition: ed, seal },
    state: debuff ? ['DEBUFF'] : [],
  };
}

function hiddenTrapJoker(id) {
  const stub = { id, state: { hidden: true } };
  for (const field of ['key', 'label', 'value', 'modifier', 'cost']) {
    Object.defineProperty(stub, field, {
      enumerable: true,
      get() { throw new Error(`H1 violation: read hidden joker.${field}`); },
    });
  }
  return stub;
}

test('BUG-05 (FR26H3VY Amber Acorn): Vampire strips Bonus + scales +0.1x, belief calibrates permutations from public scoreDelta H1-cleanly, and Hand 5 refuses suicidal permanent-loss discard', () => {
  const preJokers = [
    { id: 1, key: 'j_ramen', label: 'Ramen', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' } },
    { id: 2, key: 'j_vampire', label: 'Vampire', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently X1.5 Mult' } },
    { id: 3, key: 'j_green_joker', label: 'Green Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+1 Mult per hand played, -1 Mult per discard (Currently +42 Mult)' } },
    { id: 4, key: 'j_supernova', label: 'Supernova', set: 'JOKER', state: [], modifier: { edition: 'POLYCHROME' }, cost: { sell: 4 }, value: { effect: 'Adds the number of times poker hand has been played this run to Mult' } },
    { id: 5, key: 'j_blue_joker', label: 'Blue Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each remaining card in your deck (Currently +98 Chips)' } },
  ];
  // High Card L4 (35x4), played 39 times -> Supernova adds +40 on Hand 1!
  // Blue Joker enters blind: 98 - 2*8 = 82 chips.
  // Hand 1 plays J♠ BONUS (+10 rank, Bonus +30 stripped by Vampire -> 0 bonus; Vampire X1.5 -> X1.6).
  // Total chips = 35 + 10 + 82 = 127 EXACT!
  // Real shuffled order [Ramen(X2), Vampire(X1.6), Green(+43), Supernova(+40, Poly X1.5), Blue(+82)]:
  // Mult = ((4 * 2 * 1.6) + 43 + 40) * 1.5 = (12.8 + 83) * 1.5 = 143.7 -> floor(127 * 143.7) = 18,249 EXACT!
  const handsH1 = makeHands({
    'High Card': { level: 4, chips: 35, mult: 4, played: 39, played_this_round: 0 },
  });
  const sel = {
    state: 'BLIND_SELECT',
    ante_num: 8,
    round_num: 24,
    money: 20,
    deck: 'BLUE',
    stake: 'WHITE',
    jokers: { limit: 5, count: 5, cards: preJokers },
    hand: { count: 0, limit: 8, cards: [] },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
    hands: handsH1,
  };

  const hand1Cards = [
    cardObj('J', 'S', { id: 10, enh: 'BONUS' }),
    cardObj('9', 'H', { id: 11 }),
    cardObj('8', 'D', { id: 12 }),
    cardObj('7', 'C', { id: 13 }),
    cardObj('5', 'S', { id: 14 }),
    cardObj('4', 'H', { id: 15 }),
    cardObj('3', 'D', { id: 16 }),
    cardObj('2', 'C', { id: 17 }),
  ];
  const h1Visible = {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 24,
    money: 20,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, hands_played: 0, discards_left: 4, discards_used: 0, chips: 0 },
    jokers: { limit: 5, count: 5, cards: [101, 102, 103, 104, 105].map(hiddenTrapJoker) },
    hand: { count: 8, limit: 8, highlighted_limit: 5, cards: hand1Cards },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
    hands: handsH1,
  };

  const belief = createRoundBeliefTracker();
  belief.observeBetweenRound(sel, { knownDeckUnmodified: true });
  belief.confirmAction({ actionId: 1, beforeVisible: sel, decision: { method: 'select', params: {} }, afterVisible: h1Visible, tracker: {} });

  // 1) Before Hand 1: Vampire strips +30 Bonus from J♠ -> 127 chips (NOT 157!).
  const inputH1 = buildRoundInput(h1Visible, null, undefined, belief.getDrawBelief(), belief.getJokerBelief());
  const scorerH1 = createRoundScorer(inputH1);
  const rowH1 = scorerH1.evaluateSelection([0], 0);
  assert.ok(rowH1);
  assert.equal(rowH1.chips, 127, 'Vampire must strip +30 Bonus chips from J♠ in visible-fallback');

  // 2) Confirm Hand 1 play [0] with real public scoreDelta = 18,249!
  const handsH2 = makeHands({
    'High Card': { level: 4, chips: 35, mult: 4, played: 40, played_this_round: 1 },
  });
  const h2Visible = {
    ...h1Visible,
    round: { hands_left: 4, hands_played: 1, discards_left: 4, discards_used: 0, chips: 18249 },
    jokers: { limit: 5, count: 5, cards: [201, 202, 203, 204, 205].map(hiddenTrapJoker) },
    hand: { count: 8, limit: 8, highlighted_limit: 5, cards: [cardObj('K', 'H', { id: 18 }), ...hand1Cards.slice(1)] },
    hands: handsH2,
  };
  belief.confirmAction({
    actionId: 2,
    beforeVisible: h1Visible,
    decision: { method: 'play', params: { cards: [0] } },
    afterVisible: h2Visible,
    tracker: {},
  });

  const jb2 = belief.getJokerBelief();
  assert.ok(jb2 && jb2.kind === 'unordered_multiset');
  const vampAfter = jb2.jokers.find(j => j.catalogId === 'vampire');
  assert.equal(vampAfter.counters.x100, 160, 'Vampire counter must advance 150 -> 160 (never wiped to null on visible card!)');
  assert.ok(Array.isArray(jb2.consistentPermutations) && jb2.consistentPermutations.length > 0 && jb2.consistentPermutations.length < 120,
    `Amber Acorn posterior must filter consistent permutations from public scoreDelta=18,249 (got ${jb2.consistentPermutations?.length})`);

  // 3) Hand 2 prediction with calibrated posterior drops from ~37.6k / ~23.7k to exact ~18.5k (below pace 20,438)!
  const inputH2 = buildRoundInput(h2Visible, null, undefined, belief.getDrawBelief(), jb2);
  const scorerH2 = createRoundScorer(inputH2);
  const rowH2 = scorerH2.evaluateSelection([0], 0);
  assert.ok(rowH2);
  assert.ok(rowH2.score >= 17500 && rowH2.score <= 19500, `Expected calibrated Hand 2 score near ~18,400, got ${rowH2.score}`);

  // 4) Hand 5 last-hand guard: with Blue/Green/Ramen and no project able to reach remaining 26,500,
  //    MUST play best hand instead of burning suicidal permanent-loss discards!
  const h5Visible = {
    ...h2Visible,
    round: { hands_left: 1, hands_played: 4, discards_left: 4, discards_used: 0, chips: 73500 },
    hand: {
      count: 8,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        cardObj('A', 'S', { id: 30 }),
        cardObj('K', 'H', { id: 31 }),
        cardObj('Q', 'D', { id: 32 }),
        cardObj('9', 'C', { id: 33 }),
        cardObj('7', 'S', { id: 34 }),
        cardObj('5', 'H', { id: 35 }),
        cardObj('4', 'D', { id: 36 }),
        cardObj('2', 'C', { id: 37 }),
      ],
    },
  };
  const inputH5 = buildRoundInput(h5Visible, null, undefined, belief.getDrawBelief(), jb2);
  const recH5 = recommendRoundAction(inputH5);
  assert.equal(recH5.action, 'play', 'Hand 5 must not burn destructive Blue/Green/Ramen discards when priority<=0 and no target hand reaches remaining score');
});

test('BUG-08 (G8B9EDKE The Ox + j_bull) + Bootstraps mod-5 + negative money + Gold Seal retriggers', () => {
  // 1) parseOxTargetHand reads interpolated effect from patched gamestate.lua EVEN if another hand has more plays!
  const oxVis = {
    state: 'SELECTING_HAND',
    ante_num: 7,
    round_num: 22,
    money: 51,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 4, hands_played: 0, discards_left: 3, discards_used: 0, chips: 0 },
    blinds: {
      boss: {
        status: 'CURRENT',
        type: 'BOSS',
        name: 'The Ox',
        effect: 'Playing a High Card sets money to $0',
        score: 70000,
      },
    },
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        // Bull (+2 chips/$), Card Sharp (X3 -> wait: let's match exact G8B9EDKE 114,048 vs 23,166!)
        // In G8B9EDKE: High Card L2 (15x2), A♠ (+11 chips), Bull ($51 -> +102 chips), +86 flat mult (e.g. Green +86 -> mult 88),
        // 4 Uncommons + Baseball Card (1.5^4) + X2 (The Duo? No, Hologram X2 = 88 * 1.5^4 * 2 = 891 mult).
        // With Bull ($51): (15 + 11 + 102) * 891 = 128 * 891 = 114,048.
        // With The Ox resetting $51 -> $0 BEFORE Bull: (15 + 11 + 0) * 891 = 26 * 891 = 23,166 EXACT!
        { id: 1, key: 'j_red_card', label: 'Red Card', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently +86 Mult' } }, // Common +86 Mult (placed left of Uncommons!)
        { id: 2, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +102 Chips)' } }, // Uncommon #1
        { id: 3, key: 'j_trousers', label: 'Spare Trousers', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently +0 Mult' } }, // Uncommon #2
        { id: 4, key: 'j_hologram', label: 'Hologram', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently X2 Mult' } }, // Uncommon #3
        { id: 5, key: 'j_ramen', label: 'Ramen', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X1 Mult' } }, // Uncommon #4
        { id: 6, key: 'j_baseball', label: 'Baseball Card', set: 'JOKER', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Uncommon Jokers each give X1.5 Mult' } },
      ],
    },
    hand: {
      count: 3,
      limit: 8,
      highlighted_limit: 5,
      cards: [
        cardObj('A', 'S', { id: 10 }),
        cardObj('9', 'H', { id: 11 }),
        cardObj('9', 'D', { id: 12 }),
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    hands: makeHands({
      'High Card': { level: 2, chips: 15, mult: 2, played: 10, played_this_round: 0 },
      Pair: { level: 2, chips: 25, mult: 3, played: 15, played_this_round: 0 }, // more plays NOW, but effect says High Card!
    }),
  };
  assert.equal(parseOxTargetHand(oxVis), 'high_card', 'Must parse interpolated High Card from boss.effect even when Pair has more plays');

  const oxInput = buildRoundInput(oxVis, null, undefined, null, null);
  assert.equal(oxInput.blind.oxTargetHand, 'high_card');

  // Verify ALL THREE engines match 23,166 EXACT to the single chip on High Card AND preserve $51 Bull on Pair!
  const efScorer = createRoundScorer(oxInput, { allowEfhiii: true });
  const fbScorer = createRoundScorer(oxInput, { allowEfhiii: false });
  const pilotEval = createPilotEfhiiiEvaluator(oxVis);
  assert.ok(pilotEval);

  const efHigh = efScorer.evaluateSelection([0], 0);
  const fbHigh = fbScorer.evaluateSelection([0], 0);
  const pilotHigh = pilotEval.evaluate(
    [{ instanceId: '10', rank: 'A', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0, debuff: false }],
    [
      { instanceId: '11', rank: '9', suit: 'H', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0, debuff: false },
      { instanceId: '12', rank: '9', suit: 'D', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0, debuff: false },
    ],
  );
  // Note: Red Card is Common (+86) + High Card L2 (+2) = 88; Hologram X2 * 1.5^4 (Bull, Trousers, Hologram, Ramen) = 88 * 10.125 = 891!
  // (15 + 11 + 0 Bull) * 891 = 26 * 891 = 23,166!
  assert.equal(efHigh.score, 23166, 'createRoundScorer (EFHIII) must reset Bull to $0 on The Ox High Card -> 23,166 exact');
  assert.equal(efHigh.moneyDelta, -51);
  assert.equal(fbHigh.score, 23166, 'visible-fallback must reset Bull to $0 on The Ox High Card -> 23,166 exact');
  assert.equal(fbHigh.moneyDelta, -51);
  assert.equal(pilotHigh.score, 23166, 'pilot_efhiii must reset Bull to $0 on The Ox High Card -> 23,166 exact');
  assert.equal(pilotHigh.moneyDelta, -51);

  // Playing Pair (NOT oxTargetHand) preserves $51 Bull (+102 chips)!
  const efPair = efScorer.evaluateSelection([1, 2], 1);
  assert.equal(efPair.moneyDelta, 0);
  assert.equal(efPair.chips, 25 + 9 + 9 + 102, 'Non-Ox Pair keeps full +102 Bull chips');

  // estimateTargetHandScore also models The Ox + Bootstraps!
  const estHigh = estimateTargetHandScore(oxInput, 'high_card');
  const estPair = estimateTargetHandScore(oxInput, 'pair');
  assert.ok(estPair > estHigh, 'estimateTargetHandScore must penalize The Ox target hand for Bull');

  // 2) Bootstraps modulo-5 remainder bug + Gold Seal Hanging Chad retrigger bug ($9 + 3*$3 = $18 -> floor(18/5)*2 = +6 Mult!)
  const bootVis = {
    ...oxVis,
    money: 9,
    blinds: { small: { status: 'CURRENT', type: 'SMALL', name: 'Small Blind', score: 300 } },
    jokers: {
      limit: 5,
      count: 2,
      cards: [
        { id: 1, key: 'j_hanging_chad', label: 'Hanging Chad', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Retrigger first played card used in scoring 2 additional times' } },
        { id: 2, key: 'j_bootstraps', label: 'Bootstraps', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Mult for every $5 you have' } },
      ],
    },
    hand: {
      count: 1,
      limit: 8,
      highlighted_limit: 5,
      cards: [cardObj('A', 'S', { id: 10, seal: 'GOLD' })],
    },
    hands: makeHands(),
  };
  const bootInput = buildRoundInput(bootVis, null, undefined, null, null);
  const bootEf = createRoundScorer(bootInput, { allowEfhiii: true }).evaluateSelection([0], 0);
  const bootFb = createRoundScorer(bootInput, { allowEfhiii: false }).evaluateSelection([0], 0);
  // A♠ Gold Seal triggered 3 times (Hanging Chad) = +$9 -> $9 + $9 = $18 -> Bootstraps = floor(18/5)*2 = +6 Mult!
  // Chips = 5 + 3*11 = 38; Mult = 1 + 6 = 7 -> 38 * 7 = 266 EXACT!
  assert.equal(bootEf.moneyDelta, 9, 'Gold Seal + Hanging Chad must award +$9 (3 triggers)');
  assert.equal(bootEf.score, 266, 'Bootstraps must compute floor((9+9)/5)*2 = +6 Mult -> 38*7 = 266 exact');
  assert.equal(bootFb.score, 266, 'visible-fallback must match EFHIII 266 exact');

  // 3) Negative money ($-4 Credit Card) + Gold Seal (+$3 * 3 = +$9) -> net $5 -> Bull +10 Chips (NOT 0+9=+18 Chips!)
  const negVis = {
    ...bootVis,
    money: -4,
    jokers: {
      limit: 5,
      count: 2,
      cards: [
        bootVis.jokers.cards[0],
        { id: 2, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have' } },
      ],
    },
  };
  const negInput = buildRoundInput(negVis, null, undefined, null, null);
  const negEf = createRoundScorer(negInput, { allowEfhiii: true }).evaluateSelection([0], 0);
  const negFb = createRoundScorer(negInput, { allowEfhiii: false }).evaluateSelection([0], 0);
  // Effective money = -4 + 9 = $5 -> Bull = +10 Chips; Chips = 5 + 33 + 10 = 48; Mult = 1 -> 48 EXACT!
  assert.equal(negEf.score, 48, 'Bull with -$4 + $9 earned must give +10 chips (48 exact, not 56)');
  assert.equal(negFb.score, 48, 'visible-fallback must match EFHIII 48 exact');

  // 4) partial-score-proxy discounts Amber Acorn (+Mult + xMult) and zeroes Bull on The Ox primary hand
  const shopOx = adaptLiveState({
    state: 'SHOP',
    ante_num: 7,
    round_num: 21,
    money: 50,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: 1, cards: [{ id: 1, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have' } }] },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: 0, cards: [] },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: 35000 },
      big: { status: 'DEFEATED', score: 52500 },
      boss: { status: 'UPCOMING', name: 'The Ox', score: 70000 },
    },
    hands: makeHands({ 'High Card': { level: 5, chips: 45, mult: 5, played: 30, played_this_round: 0 } }),
  }, { runId: 'ox-proxy', revision: 1, lastCleared: { ante: 7, kind: 'big' }, knownDeckUnmodified: true, skips: 0, tarotsUsed: 0, planetsUsed: [] }, { phaseA: 'A2-2b' }).state;
  const oxProxy = estimatePartialRunScore(shopOx, { calibrated: true, strictObservedCounters: true, shop2B: true });
  const hookShop = structuredClone(shopOx);
  if (hookShop.observed.nextBlind.status === 'known') hookShop.observed.nextBlind.value.bossId = { status: 'known', source: 'manual', value: 'the_hook' };
  const hookProxy = estimatePartialRunScore(hookShop, { calibrated: true, strictObservedCounters: true, shop2B: true });
  assert.ok(oxProxy.perHandScore < hookProxy.perHandScore, 'partial-score-proxy must reduce Bull score against The Ox');

  // 5) fast-blind-mc Amber Acorn Hand-1 preview does not peek at shuffled order (smoke check)
  const acornShop = adaptLiveState({
    state: 'SHOP',
    ante_num: 8,
    round_num: 23,
    money: 20,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: {
      limit: 5,
      count: 4,
      cards: [
        { id: 1, key: 'j_green_joker', label: 'Green Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently +42 Mult' } },
        { id: 2, key: 'j_vampire', label: 'Vampire', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently X1.5 Mult' } },
        { id: 3, key: 'j_ramen', label: 'Ramen', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X2 Mult' } },
        { id: 4, key: 'j_blue_joker', label: 'Blue Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently +98 Chips' } },
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: 0, cards: [] },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: 50000 },
      big: { status: 'DEFEATED', score: 75000 },
      boss: { status: 'UPCOMING', name: 'Amber Acorn', score: 100000 },
    },
    hands: makeHands({ 'High Card': { level: 4, chips: 35, mult: 4, played: 39, played_this_round: 0 } }),
  }, { runId: 'acorn-mc', revision: 1, lastCleared: { ante: 8, kind: 'big' }, knownDeckUnmodified: true, skips: 0, tarotsUsed: 0, planetsUsed: [] }, { phaseA: 'A2-2b' }).state;
  const mcRes = estimateFastBlindMc(acornShop, { samples: 16, strictObservedCounters: true, shop2B: true });
  assert.equal(mcRes.status, 'estimated');
});

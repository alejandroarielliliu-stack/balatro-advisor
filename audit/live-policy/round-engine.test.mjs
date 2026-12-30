/** Unit & invariant tests for P1 round-engine (H1 metamorphic, determinism, structural cost, policy, 3D legality, compatibility). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { adaptLiveState, visibleState } from './advice.mjs';
import { chooseHand, observedMouthLock } from './choose_hand.mjs';
import { planInRoundScoringConsumable } from './consumables.mjs';
import { buildRoundInput } from './round-adapter.mjs';
import { createRoundBeliefTracker } from './round-belief.mjs';
import { recommendRoundAction, recommendRoundActionWithTelemetry } from './round-engine/recommend.ts';
import { enumerateLegalVisibleSelections } from './round-engine/legal-actions.ts';
import { createRoundScorer } from './round-engine/scorer.ts';
import { validateRoundInput } from './round-engine/contract.ts';
import { HAND_BASES } from '../../dist/src/catalog/initial.js';
import { HAND_LEVEL_DELTAS } from '../../dist/src/rules/random-jokers.js';

function makeAllHands(overrides = {}) {
  const out = {};
  const names = {
    high_card: 'High Card', pair: 'Pair', two_pair: 'Two Pair', three_kind: 'Three of a Kind',
    straight: 'Straight', flush: 'Flush', full_house: 'Full House', four_kind: 'Four of a Kind',
    straight_flush: 'Straight Flush', five_kind: 'Five of a Kind', flush_house: 'Flush House', flush_five: 'Flush Five',
  };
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

function makeContractHands(overrides = {}) {
  const out = {};
  for (const id of Object.keys(HAND_BASES)) {
    const ov = overrides[id] ?? {};
    const level = ov.level ?? 1;
    const [bC, bM] = HAND_BASES[id];
    const [dC, dM] = HAND_LEVEL_DELTAS[id];
    out[id] = {
      level,
      chips: ov.chips ?? (bC + dC * (level - 1)),
      mult: ov.mult ?? (bM + dM * (level - 1)),
      playedRun: ov.playedRun ?? 0,
      playedRound: ov.playedRound ?? 0,
    };
  }
  return out;
}

function mkVisCard(rank, suit, { enh, ed, seal, debuff = false, forced = false, effect, id = 1 } = {}) {
  const r = rank === '10' ? 'T' : rank;
  const mod = {};
  if (enh) mod.enhancement = enh.toUpperCase();
  if (ed) mod.edition = ed.toUpperCase();
  if (seal) mod.seal = seal.toUpperCase();
  const base = rank === 'A' ? 11 : ['K', 'Q', 'J', '10'].includes(rank) ? 10 : Number(rank);
  return {
    id,
    value: { rank: r, suit, effect: effect ?? `+${base} chips` },
    modifier: mod,
    state: { ...(debuff ? { debuff: true } : {}), ...(forced ? { forced: true } : {}) },
  };
}

function mkVisState({
  hand,
  jokers = [],
  target = 1000,
  chips = 0,
  handsLeft = 4,
  handsPlayed = 0,
  discardsLeft = 3,
  discardsUsed = 0,
  boss = null,
  money = 20,
  ante = 3,
  hands = makeAllHands(),
  consumables = [],
  vouchers = {},
  handLimit,
} = {}) {
  return {
    state: 'SELECTING_HAND',
    ante_num: ante,
    round_num: ante * 3,
    won: false,
    money,
    deck: 'BLUE',
    stake: 'WHITE',
    round: {
      hands_left: handsLeft,
      hands_played: handsPlayed,
      discards_left: discardsLeft,
      discards_used: discardsUsed,
      chips,
      reroll_cost: 5,
    },
    blinds: boss
      ? { boss: { status: 'CURRENT', type: 'BOSS', name: boss, score: target } }
      : { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: target } },
    hand: {
      highlighted_limit: 5,
      ...(handLimit ? { limit: handLimit } : {}),
      cards: hand,
    },
    jokers: { limit: 5, cards: jokers },
    consumables: { limit: 2, cards: consumables },
    used_vouchers: vouchers,
    hands,
  };
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) deepFreeze(val);
  return obj;
}

test('H1 metamórfica: invarianza ante permutaciones/claves/ids/seed, getters trampa en ocultas/raw.cards y rechazo de deckMultiset', () => {
  const deckA = [
    { id: 1, sort_id: 90, state: { hidden: true }, set: 'DEFAULT', value: { rank: 'A', suit: 'S', effect: '+11 chips' }, modifier: {} },
    { id: 2, sort_id: 80, state: { hidden: true }, set: 'DEFAULT', value: { rank: 'K', suit: 'H', effect: '+10 chips' }, modifier: {} },
    { id: 3, sort_id: 70, state: { hidden: true }, set: 'DEFAULT', value: { rank: '7', suit: 'D', effect: '+7 chips' }, modifier: {} },
  ];
  const deckB = [...deckA].reverse().map((c, idx) => ({ ...structuredClone(c), id: 500 + idx, sort_id: 10 + idx }));

  const shopRawA = { state: 'SHOP', seed: 'SECRET_A', hand: { count: 0, cards: [] }, cards: { count: 3, cards: deckA }, hands: makeAllHands() };
  const shopRawB = { state: 'SHOP', seed: 'SECRET_B', hand: { count: 0, cards: [] }, cards: { count: 3, cards: deckB }, hands: makeAllHands() };
  assert.equal(JSON.stringify(visibleState(shopRawA)), JSON.stringify(visibleState(shopRawB)));

  // Hidden card with throwing getters on all identity attributes.
  const trapHidden = { id: 999, state: { hidden: true } };
  for (const field of ['key', 'value', 'modifier', 'card', 'rank', 'suit']) {
    Object.defineProperty(trapHidden, field, { get: () => assert.fail(`Fuga H1: se leyó ${field} en carta oculta`) });
  }

  // Raw state with throwing getter on `cards` in SELECTING_HAND.
  const rawRoundA = {
    ...mkVisState({
      target: 1800,
      handsLeft: 3,
      discardsLeft: 2,
      hand: [
        mkVisCard('Q', 'S', { id: 11 }),
        mkVisCard('Q', 'H', { id: 12 }),
        mkVisCard('9', 'D', { id: 13 }),
        mkVisCard('4', 'C', { id: 14 }),
        trapHidden,
      ],
      jokers: [{ id: 501, key: 'j_jolly', value: { effect: '+8 Mult if played hand contains a Pair' }, modifier: {}, state: {}, cost: { sell: 1 } }],
    }),
    seed: 'SEED_ALPHA',
    runId: 'run-alpha',
    port: 12346,
  };
  Object.defineProperty(rawRoundA, 'cards', {
    enumerable: false,
    get: () => assert.fail('Fuga H1: se leyó raw.cards en SELECTING_HAND'),
  });

  const visA = visibleState(rawRoundA);
  assert.equal(Object.hasOwn(visA, 'deckMultiset'), false);
  assert.equal(Object.hasOwn(visA, 'seed'), false);
  assert.equal(Object.hasOwn(visA, 'cards'), false);

  // Permute object key serialization order, ids, seed, runId, port.
  const visB = visibleState({
    hands: Object.fromEntries(Object.entries(makeAllHands()).reverse()),
    used_vouchers: {},
    consumables: { cards: [], limit: 2 },
    jokers: { cards: [{ id: 9999, key: 'j_jolly', cost: { sell: 1 }, state: {}, modifier: {}, value: { effect: '+8 Mult if played hand contains a Pair' } }], limit: 5 },
    hand: {
      cards: [
        mkVisCard('Q', 'S', { id: 801 }),
        mkVisCard('Q', 'H', { id: 802 }),
        mkVisCard('9', 'D', { id: 803 }),
        mkVisCard('4', 'C', { id: 804 }),
        { id: 7777, state: { hidden: true } },
      ],
      highlighted_limit: 5,
    },
    blinds: { big: { score: 1800, name: 'Big Blind', type: 'BIG', status: 'CURRENT' } },
    round: { reroll_cost: 5, chips: 0, discards_used: 0, discards_left: 2, hands_played: 0, hands_left: 3 },
    stake: 'WHITE',
    deck: 'BLUE',
    money: 20,
    won: false,
    round_num: 9,
    ante_num: 3,
    state: 'SELECTING_HAND',
    seed: 'SEED_OMEGA',
    runId: 'run-omega',
    port: 12347,
  });
  assert.equal(Object.hasOwn(visB, 'deckMultiset'), false);

  // Also ensure throwing getter on hidden card inside visA itself.
  visA.hand.cards[4] = trapHidden;
  const inputA = buildRoundInput(visA, null);
  const inputB = buildRoundInput(visB, null);
  assert.equal(JSON.stringify(inputA), JSON.stringify(inputB));

  const decA = chooseHand(visA, null).decision;
  const decB = chooseHand(visB, null).decision;
  assert.equal(JSON.stringify(decA), JSON.stringify(decB));

  // Explicit injection rejection at adapter & contract boundaries.
  assert.throws(() => chooseHand({ ...visB, seed: 'LEAK' }, null), /semilla/);
  assert.throws(() => chooseHand({ ...visB, cards: [] }, null), /mazo/);
  assert.throws(() => chooseHand({ ...visB, deckMultiset: [] }, null), /deckMultiset/);
  assert.throws(() => validateRoundInput({ ...inputB, seed: 'LEAK' }), /H1/);
  assert.throws(() => validateRoundInput({ ...inputB, deckMultiset: [] }), /H1/);
});

test('Determinismo estricto: 100 llamadas sobre entrada congelada, clones, A/B/A, proceso aparte y cero reloj/Math.random', t => {
  const inputA = deepFreeze(buildRoundInput(mkVisState({
    target: 2400,
    handsLeft: 3,
    discardsLeft: 2,
    hand: [
      mkVisCard('K', 'S', { id: 1 }),
      mkVisCard('9', 'H', { id: 2 }),
      mkVisCard('9', 'D', { id: 3 }),
      mkVisCard('7', 'C', { id: 4 }),
      mkVisCard('5', 'S', { id: 5 }),
      mkVisCard('4', 'H', { id: 6 }),
      mkVisCard('3', 'D', { id: 7 }),
      mkVisCard('2', 'C', { id: 8 }),
    ],
    jokers: [
      { id: 1, key: 'j_baron', value: { effect: 'Each King held in hand gives X1.5 Mult' }, modifier: {}, state: {}, cost: { sell: 4 } },
      { id: 2, key: 'j_ramen', value: { effect: 'X1.80 Mult, loses X0.01 Mult per card discarded' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
  }), null));

  const inputB = deepFreeze(buildRoundInput(mkVisState({
    target: 500,
    handsLeft: 4,
    discardsLeft: 3,
    hand: [
      mkVisCard('A', 'H', { id: 1 }),
      mkVisCard('A', 'S', { id: 2 }),
      mkVisCard('6', 'C', { id: 3 }),
      mkVisCard('3', 'D', { id: 4 }),
      mkVisCard('2', 'H', { id: 5 }),
    ],
  }), null));

  t.mock.method(Math, 'random', () => assert.fail('El núcleo P1 no puede consultar Math.random()'));
  t.mock.method(Date, 'now', () => assert.fail('El núcleo P1 no puede consultar Date.now()'));
  t.mock.method(performance, 'now', () => assert.fail('El núcleo P1 no puede consultar performance.now()'));

  try {
    const baseline = JSON.stringify(recommendRoundAction(inputA));
    for (let i = 0; i < 100; i++) {
      assert.equal(JSON.stringify(recommendRoundAction(inputA)), baseline);
    }
    assert.equal(JSON.stringify(recommendRoundAction(structuredClone(inputA))), baseline);
    // Sequence A -> B -> A
    const outB = JSON.stringify(recommendRoundAction(inputB));
    assert.notEqual(outB, baseline);
    assert.equal(JSON.stringify(recommendRoundAction(inputA)), baseline);

    // Separate Node process must emit identical JSON.
    const modUrl = new URL('./round-engine/recommend.ts', import.meta.url).href;
    const childOut = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `import { recommendRoundAction } from '${modUrl}'; console.log(JSON.stringify(recommendRoundAction(JSON.parse(process.argv[1]))));`, JSON.stringify(inputA)],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
    ).trim();
    assert.equal(childOut, baseline);
  } finally {
    t.mock.restoreAll();
  }
});

test('Rendimiento estructural: 7->119, 8->218, 9->381, >12->1585 (sin máscaras 32-bit), 0 scoreHand vivo, 0 evals B, <=15 reevals C', () => {
  const mkHandN = n => {
    const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
    const suits = ['S', 'H', 'D', 'C'];
    return Array.from({ length: n }, (_, i) => mkVisCard(ranks[i % 13], suits[Math.floor(i / 13) % 4], { id: i + 1 }));
  };

  for (const [n, expectedRows] of [[7, 119], [8, 218], [9, 381]]) {
    const vis = mkVisState({ target: 5000, handsLeft: 3, discardsLeft: 2, hand: mkHandN(n) });
    // Even with skips > 0 ("Cola de etiquetas no expuesta"), P1 runs 0 scoreHand() calls.
    const tracker = {
      runId: 'struct-test', revision: 1, knownDeckUnmodified: true, skips: 1, pendingTags: null,
      handsPlayed: 0, unusedDiscards: 0, tarotsUsed: 0, planetsUsed: [],
    };
    const adapted = adaptLiveState(vis, tracker);
    assert.equal(adapted.state.observed.jokerContext.value.tags.status, 'unknown');
    const res = chooseHand(vis, adapted);
    assert.equal(res.telemetry.rootEnumerated, expectedRows);
    assert.equal(res.telemetry.rootRows, expectedRows);
    assert.equal(res.telemetry.scoreHandCalls, 0);
    assert.equal(res.telemetry.stageBEvaluations, 0);
    assert.ok(res.telemetry.stageCReevaluations <= 15);
    assert.equal(res.modeledCount, 0);
    assert.equal(res.pilotEfhiiiCount, expectedRows);
  }

  // Large hand (14 cards) truncates cleanly at 1585 and records limitation; >32 cards also safe (no 32-bit bitmask).
  const big14 = mkVisState({ target: 5000, handsLeft: 3, discardsLeft: 2, hand: mkHandN(14), handLimit: 14 });
  const r14 = chooseHand(big14, null);
  assert.equal(r14.telemetry.rootRows, 1585);
  assert.equal(r14.telemetry.truncated, true);
  assert.ok(r14.limitations.some(l => /1\.585/.test(l)));

  const big35 = mkVisState({ target: 5000, handsLeft: 3, discardsLeft: 2, hand: mkHandN(35), handLimit: 35 });
  const r35 = chooseHand(big35, null);
  assert.equal(r35.telemetry.rootRows, 1585);
  assert.ok(r35.params.cards.every(i => i >= 0 && i < 35));
});

test('Política P1: cuota exacta en pareja/carta alta, cierre cierto vs estimación, última mano, Ramen/Green/Blue/Banner/Mystic, sinergias y Blackboard guard', () => {
  // 1. Pair ON_PACE even when < 65% of remaining target (removes P0 broken `weak` branch!).
  const pairOnPace = mkVisState({
    target: 500,
    handsLeft: 4, // pace = 125
    discardsLeft: 3,
    hands: makeAllHands({ pair: { level: 3 } }), // Pair L3 = 40 chips, 4 mult -> pair 8s = 56*4 = 224 (>= 125, < 325 = 65% of 500)
    hand: [
      mkVisCard('8', 'S', { id: 1 }), mkVisCard('8', 'D', { id: 2 }),
      mkVisCard('6', 'C', { id: 3 }), mkVisCard('5', 'H', { id: 4 }),
      mkVisCard('4', 'S', { id: 5 }), mkVisCard('3', 'D', { id: 6 }),
      mkVisCard('2', 'C', { id: 7 }),
    ],
  });
  const chPairPace = chooseHand(pairOnPace, null);
  assert.equal(chPairPace.method, 'play');
  assert.equal(chPairPace.decision.primaryReason.reasonCode, 'ON_PACE');

  // 2. High Card ON_PACE at exact unrounded boundary (100 * 3 === 300).
  const hcExactPace = mkVisState({
    target: 300,
    handsLeft: 3, // exact pace = 100
    discardsLeft: 2,
    hands: makeAllHands({ high_card: { level: 4 } }), // L4: 35 chips, 4 mult -> Ace: (35+11)*4 = 184 >= 100
    hand: [
      mkVisCard('A', 'S', { id: 1 }), mkVisCard('9', 'H', { id: 2 }),
      mkVisCard('7', 'D', { id: 3 }), mkVisCard('5', 'C', { id: 4 }),
      mkVisCard('3', 'S', { id: 5 }),
    ],
  });
  const chHcPace = chooseHand(hcExactPace, null);
  assert.equal(chHcPace.method, 'play');
  assert.equal(chHcPace.decision.primaryReason.reasonCode, 'ON_PACE');

  // 3. Guaranteed finish (`exact`) vs estimate on The Flint (must NOT emit GUARANTEED_FINISH on estimate!).
  const flintFinish = mkVisState({
    boss: 'The Flint',
    target: 20,
    handsLeft: 2,
    discardsLeft: 1,
    hand: [mkVisCard('A', 'S', { id: 1 }), mkVisCard('A', 'H', { id: 2 }), mkVisCard('4', 'C', { id: 3 })],
  });
  const chFlint = chooseHand(flintFinish, null);
  assert.equal(chFlint.method, 'play');
  assert.equal(chFlint.decision.bestVisiblePlay.scoreKind, 'estimate');
  assert.notEqual(chFlint.decision.primaryReason.reasonCode, 'GUARANTEED_FINISH');

  // 4. Baron preserves held King even on The Tooth (synthetic spades/diamonds hand!).
  const baronTooth = mkVisState({
    boss: 'The Tooth',
    target: 1200,
    handsLeft: 4, // pace 300
    discardsLeft: 2,
    money: 20,
    hand: [
      mkVisCard('K', 'D', { id: 1 }), // Baron King!
      mkVisCard('7', 'S', { id: 2 }),
      mkVisCard('7', 'C', { id: 3 }),
      mkVisCard('6', 'H', { id: 4 }),
      mkVisCard('5', 'D', { id: 5 }),
      mkVisCard('4', 'S', { id: 6 }),
      mkVisCard('2', 'C', { id: 7 }),
    ],
    jokers: [
      { id: 10, key: 'j_baron', value: { effect: 'Each King held in hand gives X1.5 Mult' }, modifier: {}, state: {}, cost: { sell: 4 } },
      { id: 11, key: 'j_bull', value: { effect: '+2 Chips for each $1 you have (Currently +40 Chips)' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
  });
  const chBaron = chooseHand(baronTooth, null);
  assert.equal(chBaron.method, 'discard');
  assert.ok(!chBaron.params.cards.includes(0), 'Baron debe conservar el Rey retenido (0) incluso contra The Tooth.');

  // 5. Ramen + tiny gap below pace -> prefers playing or small discard over burning 5 cards into Ramen!
  const ramenTight = mkVisState({
    target: 4400,
    handsLeft: 4, // pace = 1100
    discardsLeft: 2,
    hands: makeAllHands({ two_pair: { level: 5 } }), // Two Pair L5: 100c, 6m -> 100+28=128 * 6 * 1.40 = 1075 (gap G = 25!)
    hand: [
      mkVisCard('8', 'S', { id: 1 }), mkVisCard('8', 'H', { id: 2 }),
      mkVisCard('6', 'D', { id: 3 }), mkVisCard('6', 'C', { id: 4 }),
      mkVisCard('4', 'S', { id: 5 }), mkVisCard('3', 'H', { id: 6 }),
      mkVisCard('2', 'D', { id: 7 }), mkVisCard('2', 'C', { id: 8 }),
    ],
    jokers: [
      { id: 20, key: 'j_ramen', value: { effect: 'X1.40 Mult, loses X0.01 Mult per card discarded' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
  });
  const chRamen = chooseHand(ramenTight, null);
  assert.equal(chRamen.method, 'play', 'Con brecha diminuta y Ramen activo, quemar cartas pierde más que jugar.');

  // 6. Ancient (Diamonds) + Scholar + Pair of 9s with 0 discards: never throws AD as "plain filler"!
  const fillerSynergy = mkVisState({
    target: 20000,
    handsLeft: 3,
    discardsLeft: 0,
    hands: makeAllHands({ pair: { level: 4 } }),
    hand: [
      mkVisCard('A', 'D', { id: 1 }), // Scholar + Ancient(Diamonds)! Must NOT be tossed as filler!
      mkVisCard('9', 'S', { id: 2 }),
      mkVisCard('9', 'C', { id: 3 }),
      mkVisCard('6', 'S', { id: 4 }),
      mkVisCard('4', 'C', { id: 5 }),
      mkVisCard('3', 'S', { id: 6 }),
    ],
    jokers: [
      { id: 30, key: 'j_ancient', value: { effect: 'Each played card with Diamond suit gives X1.5 Mult when scored' }, modifier: {}, state: {}, cost: { sell: 4 } },
      { id: 31, key: 'j_scholar', value: { effect: 'Played Aces give +20 Chips and +4 Mult when scored' }, modifier: {}, state: {}, cost: { sell: 2 } },
    ],
  });
  const chFiller = chooseHand(fillerSynergy, null);
  assert.equal(chFiller.method, 'play');
  assert.ok(!chFiller.params.cards.includes(0), 'No debe gastar A♦ (Scholar+Ancient) como relleno gratuito de 9-9.');
  assert.ok(chFiller.params.cards.includes(1) && chFiller.params.cards.includes(2));

  // 7. Blue Joker + known empty draw pile (drawCount=0) -> does NOT discard pointlessly when 0 cards can be drawn!
  const emptyDeckVis = mkVisState({
    target: 5000,
    handsLeft: 3,
    discardsLeft: 2,
    hand: [
      mkVisCard('J', 'S', { id: 1 }), mkVisCard('J', 'H', { id: 2 }),
      mkVisCard('5', 'D', { id: 3 }), mkVisCard('3', 'C', { id: 4 }),
      mkVisCard('2', 'S', { id: 5 }),
    ],
    jokers: [{ id: 40, key: 'j_blue_joker', value: { effect: '+2 Chips for each remaining card in deck (Currently +0 Chips)' }, modifier: {}, state: {}, cost: { sell: 2 } }],
  });
  const chEmptyDeck = chooseHand(emptyDeckVis, null, undefined, { kind: 'exact', pool: [], drawCount: 0 });
  assert.equal(chEmptyDeck.method, 'play', 'Con 0 cartas robables en el mazo no debe descartar.');

  // 8. Last hand losing with discards available -> still fishes even if Ramen/Green/Banner exist!
  const lastHandFish = mkVisState({
    target: 3000,
    handsLeft: 1,
    discardsLeft: 1,
    hand: [
      mkVisCard('9', 'S', { id: 1 }), mkVisCard('7', 'H', { id: 2 }),
      mkVisCard('5', 'D', { id: 3 }), mkVisCard('3', 'C', { id: 4 }),
      mkVisCard('2', 'S', { id: 5 }),
    ],
    jokers: [{ id: 50, key: 'j_green_joker', value: { effect: '+1 Mult per hand played, -1 Mult per discard (Currently +4 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } }],
  });
  const chLast = chooseHand(lastHandFish, null);
  assert.equal(chLast.method, 'discard');
  assert.equal(chLast.decision.primaryReason.reasonCode, 'LAST_HAND_RISK');

  // 9. Blackboard Stage C guard: discarding red cards must NOT claim new X3 Blackboard activation on unknown draws!
  const bbVis = mkVisState({
    target: 1200,
    handsLeft: 3, // pace 400
    discardsLeft: 1,
    hand: [
      mkVisCard('9', 'S', { id: 1 }), mkVisCard('9', 'C', { id: 2 }),
      mkVisCard('7', 'H', { id: 3 }), mkVisCard('4', 'D', { id: 4 }),
      mkVisCard('2', 'S', { id: 5 }),
    ],
    jokers: [{ id: 60, key: 'j_blackboard', value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' }, modifier: {}, state: {}, cost: { sell: 3 } }],
  });
  const chBB = chooseHand(bbVis, null);
  assert.ok(chBB.limitations.some(l => /Blackboard/i.test(l)), 'Debe registrar cobertura limitada al evaluar descarte con Blackboard.');

  // 10. Exact draw-belief infeasibility: 4 Hearts flush draw with ZERO Hearts left in exact pool rejects flush chase.
  const exactNoHearts = {
    kind: 'exact',
    drawCount: 4,
    pool: [
      { card: { rank: '2', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }, count: 2 },
      { card: { rank: '9', suit: 'C', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }, count: 2 },
    ],
  };
  const noFlushVis = mkVisState({
    target: 2000,
    handsLeft: 3,
    discardsLeft: 1,
    hand: [
      mkVisCard('K', 'H', { id: 1 }), mkVisCard('Q', 'H', { id: 2 }),
      mkVisCard('8', 'H', { id: 3 }), mkVisCard('5', 'H', { id: 4 }),
      mkVisCard('9', 'S', { id: 5 }), mkVisCard('9', 'D', { id: 6 }),
      mkVisCard('3', 'C', { id: 7 }),
    ],
  });
  const chNoFlush = chooseHand(noFlushVis, null, undefined, exactNoHearts);
  assert.equal(chNoFlush.method, 'discard');
  // Must NOT keep 4 Hearts (discarding 9S/9D) when exact pool has 0 Hearts and 2 nines!
  assert.ok(!chNoFlush.params.cards.includes(4) && !chNoFlush.params.cards.includes(5), 'Con 0 Corazones en pool exacto y dos 9s disponibles, debe conservar el par de 9s.');
});

test('Legalidad 3D y compatibilidad: Psychic, Eye, Water, Cerulean Bell forcedIndices, Serpent, Hook y consumibles visible-N', () => {
  // 1. The Psychic requires exactly 5 cards.
  const psychicVis = mkVisState({
    boss: 'The Psychic',
    target: 100,
    handsLeft: 4,
    discardsLeft: 2,
    hand: [
      mkVisCard('A', 'S', { id: 1 }), mkVisCard('A', 'H', { id: 2 }),
      mkVisCard('9', 'D', { id: 3 }), mkVisCard('7', 'C', { id: 4 }),
      mkVisCard('5', 'S', { id: 5 }), mkVisCard('2', 'H', { id: 6 }),
    ],
  });
  const chPsychic = chooseHand(psychicVis, null);
  assert.equal(chPsychic.method, 'play');
  assert.equal(chPsychic.params.cards.length, 5);

  // 2. The Water disables discards even when discards_left > 0 in stale snapshot.
  const waterVis = mkVisState({
    boss: 'The Water',
    target: 5000,
    handsLeft: 2,
    discardsLeft: 1,
    hand: [mkVisCard('9', 'S', { id: 1 }), mkVisCard('6', 'H', { id: 2 }), mkVisCard('3', 'D', { id: 3 })],
  });
  assert.equal(chooseHand(waterVis, null).method, 'play');

  // 3. The Eye forbids already-played category this round.
  const eyeVis = mkVisState({
    boss: 'The Eye',
    target: 100,
    handsLeft: 3,
    discardsLeft: 0,
    hands: makeAllHands({ pair: { played_this_round: 1 } }),
    hand: [
      mkVisCard('K', 'S', { id: 1 }), mkVisCard('K', 'H', { id: 2 }),
      mkVisCard('7', 'D', { id: 3 }), mkVisCard('7', 'C', { id: 4 }),
    ],
  });
  const chEye = chooseHand(eyeVis, null);
  assert.equal(chEye.method, 'play');
  assert.notEqual(chEye.best.hand, 'pair');

  // 4. Cerulean Bell forcedIndices must be included in chosen play/discard!
  const bellVis = mkVisState({
    boss: 'Cerulean Bell',
    target: 80,
    handsLeft: 4,
    discardsLeft: 2,
    hand: [
      mkVisCard('A', 'S', { id: 1 }),
      mkVisCard('A', 'H', { id: 2 }),
      mkVisCard('2', 'C', { id: 3, forced: true }),
      mkVisCard('9', 'D', { id: 4 }),
    ],
  });
  const chBell = chooseHand(bellVis, null);
  assert.ok(chBell.params.cards.includes(2), 'Cerulean Bell debe incluir siempre el índice forzado.');

  // 5. The Hook with held Steel exposes limitation and never marks GUARANTEED_FINISH as exact.
  const hookVis = mkVisState({
    boss: 'The Hook',
    target: 200,
    handsLeft: 2,
    discardsLeft: 0,
    hand: [
      mkVisCard('A', 'S', { id: 1 }), mkVisCard('A', 'H', { id: 2 }),
      mkVisCard('K', 'C', { id: 3, enh: 'STEEL' }), mkVisCard('5', 'D', { id: 4 }),
    ],
  });
  const chHook = chooseHand(hookVis, null);
  assert.ok(chHook.limitations.some(l => /Garfio/i.test(l)));

  // 6. Consumable compatibility: `best.scoring` uses `visible-N` and planInRoundScoringConsumable targets valid visible scoring card only.
  const consVis = mkVisState({
    target: 5000,
    handsLeft: 2,
    discardsLeft: 0,
    hand: [
      mkVisCard('Q', 'S', { id: 1 }),
      mkVisCard('Q', 'H', { id: 2, debuff: true }),
      mkVisCard('5', 'D', { id: 3 }),
      mkVisCard('2', 'C', { id: 4 }),
    ],
    consumables: [{ id: 99, set: 'TAROT', key: 'c_empress', label: 'The Empress' }],
  });
  const chCons = chooseHand(consVis, null);
  assert.equal(chCons.method, 'play');
  assert.ok(chCons.best.scoring.every(s => /^visible-\d+$/.test(s)));
  const usePlan = planInRoundScoringConsumable(consVis, chCons);
  assert.deepEqual(usePlan?.params, { consumable: 0, cards: [0] });

  // 7. Boundary validation rejects invalid RoundInput.
  const baseValid = {
    schemaVersion: 1, deckId: 'blue', stakeId: 'white', ante: 1, money: 4,
    blind: { kind: 'small', bossId: null, target: 300, scored: 0, mouthLock: null, forcedIndices: [] },
    handsLeft: 4, handsUsed: 0, discardsLeft: 3, discardsUsed: 0, handSize: 8, selectionLimit: 5,
    hand: [{ visibility: 'visible', card: { rank: 'A', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }, debuffed: false }],
    jokers: [], jokerSlots: 5, hands: makeContractHands(), vouchers: [], heldPlanets: {}, freeConsumableSlots: 2,
    drawBelief: { kind: 'unknown', drawCount: null, reason: 'test' },
  };
  assert.ok(validateRoundInput(baseValid));
  assert.throws(() => validateRoundInput({ ...baseValid, blind: { ...baseValid.blind, scored: 300 } }), /objetivo positivo/);
  assert.throws(() => validateRoundInput({ ...baseValid, handsLeft: 0 }), /handsLeft/);
  assert.throws(() => validateRoundInput({ ...baseValid, hand: [] }), /al menos una carta/);
  assert.throws(() => validateRoundInput({ ...baseValid, drawBelief: { kind: 'exact', pool: [], drawCount: 1 } }), /sum\(pool\)/);
  assert.throws(() => validateRoundInput({
    ...baseValid,
    jokers: [null, null],
    jokerBelief: { kind: 'unordered_multiset', jokers: [{ catalogId: 'ramen', edition: 'base', debuffed: false, sellValue: 3, counters: { x100: 200 }, targetSuit: null, targetRank: null, targetHand: null }] },
  }), /jokerBelief\.jokers\.length/);
});

test('Paso 2A Amber Acorn: estimación H1 con multiconjunto sin orden, invarianza metamórfica ante permutaciones de visible.jokers.cards y scoreKind estimate', () => {
  const preJokers = [
    { id: 1, key: 'j_baseball', value: { effect: 'Uncommon Jokers each give X1.5 Mult' }, modifier: {}, state: {}, cost: { sell: 4 } },
    { id: 2, key: 'j_trousers', value: { effect: 'Gains +2 Mult if played hand contains a Two Pair (Currently +28 Mult)' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 3, key: 'j_blackboard', value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 4, key: 'j_constellation', value: { effect: 'Currently X1.5 Mult' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 5, key: 'j_ramen', value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' }, modifier: {}, state: {}, cost: { sell: 3 } },
  ];
  const mkHiddenTrapJoker = id => {
    const stub = { id, state: { hidden: true } };
    for (const field of ['key', 'value', 'modifier', 'cost', 'label']) {
      Object.defineProperty(stub, field, {
        get: () => assert.fail(`Fuga H1: se leyó ${field} en comodín oculto de Amber Acorn`),
      });
    }
    return stub;
  };
  const acornHand = [
    mkVisCard('A', 'C', { id: 1, enh: 'MULT' }),
    mkVisCard('K', 'S', { id: 2, enh: 'LUCKY' }),
    mkVisCard('J', 'S', { id: 3 }),
    mkVisCard('J', 'D', { id: 4 }),
    mkVisCard('9', 'D', { id: 5 }),
    mkVisCard('7', 'D', { id: 6 }),
    mkVisCard('5', 'D', { id: 7 }),
    mkVisCard('2', 'H', { id: 8, enh: 'GOLD' }),
    mkVisCard('2', 'D', { id: 9 }),
  ];
  const acornHands = makeAllHands({ pair: { level: 9 }, two_pair: { level: 3 } });

  const perms = [
    [0, 1, 2, 3, 4],
    [4, 3, 2, 1, 0],
    [2, 0, 4, 1, 3],
    [3, 4, 0, 2, 1],
    [1, 3, 4, 0, 2],
  ];

  let baselineJson = null;
  for (const perm of perms) {
    const belief = createRoundBeliefTracker();
    const selVis = {
      state: 'BLIND_SELECT',
      ante_num: 8,
      round_num: 24,
      hand: { count: 0, cards: [] },
      jokers: { limit: 5, cards: perm.map((idx, pos) => ({ ...preJokers[idx], id: 100 + pos })) },
      blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
    };
    belief.observeBetweenRound(selVis, { knownDeckUnmodified: true });

    const roundVis = mkVisState({
      boss: 'Amber Acorn',
      ante: 8,
      target: 100000,
      handsLeft: 6,
      discardsLeft: 3,
      hand: acornHand,
      hands: acornHands,
      jokers: perm.map((_, pos) => mkHiddenTrapJoker(500 + pos)),
    });
    belief.confirmAction({ actionId: 1, beforeVisible: selVis, decision: { method: 'select', params: {} }, afterVisible: roundVis, tracker: { knownDeckUnmodified: true } });

    const jb = belief.getJokerBelief();
    assert.equal(jb?.kind, 'unordered_multiset');
    const ch = chooseHand(roundVis, null, undefined, belief.getDrawBelief(), jb);

    // Must play on pace preserving Ramen, NEVER emit GUARANTEED_FINISH, and NEVER fabricate joker slot indices!
    assert.equal(ch.method, 'play');
    assert.equal(ch.decision.bestVisiblePlay.scoreKind, 'estimate');
    assert.equal(ch.decision.evaluation, 'visible-fallback');
    assert.notEqual(ch.decision.primaryReason.reasonCode, 'GUARANTEED_FINISH');
    assert.deepEqual(ch.decision.primaryReason.jokerIndices, []);
    assert.ok(ch.decision.secondaryReasons.every(r => r.jokerIndices.length === 0));
    assert.ok(ch.limitations.some(l => /Amber Acorn/i.test(l)));

    const serialized = JSON.stringify(ch.decision);
    if (baselineJson === null) baselineJson = serialized;
    else assert.equal(serialized, baselineJson, `Permutación ${perm.join(',')} alteró RoundDecision en Amber Acorn.`);
  }

  // Even when estimated score >= remaining target, Amber Acorn MUST NOT emit GUARANTEED_FINISH (stays estimate).
  const lowTargetVis = mkVisState({
    boss: 'Amber Acorn',
    ante: 8,
    target: 15000,
    handsLeft: 6,
    discardsLeft: 3,
    hand: acornHand,
    hands: acornHands,
    jokers: [1, 2, 3, 4, 5].map(mkHiddenTrapJoker),
  });
  const bLow = createRoundBeliefTracker();
  const selLow = {
    state: 'BLIND_SELECT',
    ante_num: 8,
    round_num: 24,
    hand: { count: 0, cards: [] },
    jokers: { limit: 5, cards: preJokers },
    blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 15000 } },
  };
  bLow.observeBetweenRound(selLow, { knownDeckUnmodified: true });
  bLow.confirmAction({ actionId: 1, beforeVisible: selLow, decision: { method: 'select', params: {} }, afterVisible: lowTargetVis, tracker: { knownDeckUnmodified: true } });
  const chLow = chooseHand(lowTargetVis, null, undefined, bLow.getDrawBelief(), bLow.getJokerBelief());
  assert.equal(chLow.method, 'play');
  assert.equal(chLow.decision.bestVisiblePlay.scoreKind, 'estimate');
  assert.notEqual(chLow.decision.primaryReason.reasonCode, 'GUARANTEED_FINISH');
});

test('Paso 2A The Mouth: evita bloqueo frágil en Carta alta inflada por triggers volátiles, pero compara honestamente y nunca fuerza descarte sin proyecto', () => {
  const dv2at5vbJokers = [
    { id: 1, key: 'j_ancient', value: { effect: 'Each played card with Heart suit gives X1.5 Mult when scored' }, modifier: {}, state: {}, cost: { sell: 4 } },
    { id: 2, key: 'j_scholar', value: { effect: 'Played Aces give +20 Chips and +4 Mult when scored' }, modifier: {}, state: {}, cost: { sell: 2 } },
    { id: 3, key: 'j_abstract', value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } },
    { id: 4, key: 'j_flash', value: { effect: '+2 Mult per reroll in the shop (Currently +30 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } },
    { id: 5, key: 'j_blackboard', value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' }, modifier: {}, state: {}, cost: { sell: 3 } },
  ];

  // 1. Regression DV2AT5VB: L1 High Card inflated to 5,508 >= 5,500 by Scholar+Glass+Blackboard with 4 Hearts & L4 Flush -> discards for Heart Flush!
  const mouthFlushVis = mkVisState({
    boss: 'The Mouth',
    ante: 5,
    target: 22000,
    handsLeft: 4, // pace = 5,500
    handsPlayed: 0,
    discardsLeft: 3,
    hands: makeAllHands({ high_card: { level: 1 }, pair: { level: 4 }, two_pair: { level: 2 }, flush: { level: 4 } }),
    jokers: dv2at5vbJokers,
    hand: [
      mkVisCard('A', 'D', { id: 1, enh: 'GLASS' }),
      mkVisCard('K', 'H', { id: 2, enh: 'MULT' }),
      mkVisCard('J', 'H', { id: 3 }),
      mkVisCard('10', 'H', { id: 4 }),
      mkVisCard('8', 'H', { id: 5 }),
      mkVisCard('6', 'S', { id: 6 }),
      mkVisCard('5', 'S', { id: 7 }),
      mkVisCard('3', 'S', { id: 8 }),
    ],
  });
  const chFlush = chooseHand(mouthFlushVis, null);
  assert.equal(chFlush.method, 'discard', 'No debe bloquear Carta alta L1 inflada por Glass+Blackboard teniendo proyecto de Color L4 + Ancient.');
  assert.deepEqual(chFlush.params.cards, [0, 5, 6, 7]);
  assert.equal(chFlush.decision.primaryReason.reasonCode, 'BOSS_RESTRICTION');

  // 2. Even if volatile triggers inflate High Card past 1.5x pace (e.g. target=14,000, pace=3,500, HC=5,508 = 1.57x pace!),
  //    reliable total = 5,508 + 3*736 = 7,716 < 14,000 -> MUST STILL NOT short-circuit onPace!
  const mouthNo135Bypass = chooseHand({
    ...mouthFlushVis,
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Mouth', score: 14000 } },
  }, null);
  assert.equal(mouthNo135Bypass.method, 'discard', 'No debe existir atajo >=1.35*pace que deje pasar Carta alta volátil sin respaldo repetible.');

  // 3. Negative test: NO forced discard when NO viable non-High-Card project exists (rainbow garbage hand, L1 Pair/Flush < pace)!
  const mouthNoProjectVis = mkVisState({
    boss: 'The Mouth',
    ante: 5,
    target: 22000,
    handsLeft: 4, // pace = 5,500
    handsPlayed: 0,
    discardsLeft: 3,
    hands: makeAllHands({ high_card: { level: 1 }, pair: { level: 1 }, two_pair: { level: 1 }, flush: { level: 1 }, straight: { level: 1 } }),
    jokers: [
      { id: 2, key: 'j_scholar', value: { effect: 'Played Aces give +20 Chips and +4 Mult when scored' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 3, key: 'j_abstract', value: { effect: '+3 Mult for each Joker card (Currently +12 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 4, key: 'j_flash', value: { effect: '+2 Mult per reroll in the shop (Currently +30 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 5, key: 'j_blackboard', value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
    hand: [
      mkVisCard('A', 'D', { id: 1, enh: 'GLASS' }),
      mkVisCard('K', 'H', { id: 2 }),
      mkVisCard('10', 'D', { id: 3 }),
      mkVisCard('8', 'H', { id: 4 }),
      mkVisCard('6', 'C', { id: 5 }),
      mkVisCard('4', 'S', { id: 6 }),
      mkVisCard('3', 'C', { id: 7 }),
      mkVisCard('2', 'S', { id: 8 }),
    ],
  });
  const chNoProj = chooseHand(mouthNoProjectVis, null);
  assert.equal(chNoProj.method, 'play', 'Sin ningún proyecto viable no-High-Card debe jugar Carta alta en vez de forzar un descarte ciego.');
  assert.equal(chNoProj.best.hand, 'high_card');

  // 4. Non-fragile High Card build (unconditional Stuntman + Green + Cavendish + L6 High Card): keeps ON_PACE and plays immediately!
  const mouthRealHC = mkVisState({
    boss: 'The Mouth',
    ante: 5,
    target: 40000, // pace = 10,000; score = 25,596 (< 40,000, >= 10,000, repeatable = 25,596)
    handsLeft: 4,
    handsPlayed: 0,
    discardsLeft: 3,
    hands: makeAllHands({ high_card: { level: 6 }, flush: { level: 4 } }),
    jokers: [
      { id: 1, key: 'j_stuntman', value: { effect: '+250 Chips, -2 hand size' }, modifier: {}, state: {}, cost: { sell: 4 } },
      { id: 2, key: 'j_green_joker', value: { effect: '+1 Mult per hand played, -1 Mult per discard (Currently +20 Mult)' }, modifier: {}, state: {}, cost: { sell: 3 } },
      { id: 3, key: 'j_cavendish', value: { effect: 'X3 Mult' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
    hand: [
      mkVisCard('A', 'H', { id: 1 }),
      mkVisCard('K', 'H', { id: 2 }),
      mkVisCard('J', 'H', { id: 3 }),
      mkVisCard('9', 'H', { id: 4 }),
      mkVisCard('5', 'S', { id: 5 }),
      mkVisCard('3', 'C', { id: 6 }),
    ],
  });
  const chRealHC = chooseHand(mouthRealHC, null);
  assert.equal(chRealHC.method, 'play', 'Una build real de Carta alta repetible debe mantenerse en ON_PACE.');
  assert.equal(chRealHC.best.hand, 'high_card');
  assert.equal(chRealHC.decision.primaryReason.reasonCode, 'ON_PACE');

  // 5. Sustainable Pair beats higher-scoring fragile High Card in mouthOpeningPool!
  const mouthPairBeatsFragileHC = mkVisState({
    boss: 'The Mouth',
    ante: 5,
    target: 14000, // pace = 3,500
    handsLeft: 4,
    handsPlayed: 0,
    discardsLeft: 3,
    hands: makeAllHands({ high_card: { level: 1 }, pair: { level: 5 } }),
    jokers: [
      { id: 1, key: 'j_abstract', value: { effect: '+3 Mult for each Joker card (Currently +9 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 2, key: 'j_flash', value: { effect: '+2 Mult per reroll in the shop (Currently +30 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 3, key: 'j_blackboard', value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
    hand: [
      mkVisCard('A', 'D', { id: 1, enh: 'GLASS' }), // Glass+Blackboard HC ~4,500 (fragile: repeatable ~640)
      mkVisCard('K', 'H', { id: 2 }),
      mkVisCard('K', 'D', { id: 3 }), // Pair L5: (70+20)*(6+9+30) = 4,050 >= 3,500 (sustainable!)
      mkVisCard('7', 'H', { id: 4 }),
      mkVisCard('5', 'D', { id: 5 }),
      mkVisCard('6', 'S', { id: 6 }),
      mkVisCard('4', 'S', { id: 7 }),
      mkVisCard('2', 'C', { id: 8 }),
    ],
  });
  const chPairOverFragile = chooseHand(mouthPairBeatsFragileHC, null);
  assert.equal(chPairOverFragile.method, 'play');
  assert.equal(chPairOverFragile.best.hand, 'pair', 'Una Pareja sostenible sobre cuota debe ganar a Carta alta frágil en La Boca.');

  // 6. Lethal 1-shot High Card (score >= target) still plays immediately as GUARANTEED_FINISH!
  const chLethalHC = chooseHand({
    ...mouthFlushVis,
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Mouth', score: 5000 } },
  }, null);
  assert.equal(chLethalHC.method, 'play');
  assert.equal(chLethalHC.decision.primaryReason.reasonCode, 'GUARANTEED_FINISH');
});

test('Paso 2A.1: estimatedFinishes prioriza mayor puntuación en scoreKind estimate (Amber Acorn) y mouthLock bloqueado conserva proyecto más cercano en D>0 y D=0', () => {
  const mkHidden = id => ({ id, state: { hidden: true } });

  // 1. Amber Acorn final hand (DV2AQRM7 #232 shape): 2-card Pair without Blackboard (~25k est >= 16k need)
  //    MUST NOT beat 4-card Pair activating Blackboard (~66k est) on scoreKind='estimate'!
  const acornFinalPre = [
    { id: 1, key: 'j_baseball', value: { effect: 'Uncommon Jokers each give X1.5 Mult' }, modifier: {}, state: {}, cost: { sell: 4 } },
    { id: 2, key: 'j_trousers', value: { effect: 'Gains +2 Mult if played hand contains a Two Pair (Currently +28 Mult)' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 3, key: 'j_blackboard', value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 4, key: 'j_constellation', value: { effect: 'Currently X1.5 Mult' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 5, key: 'j_ramen', value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' }, modifier: {}, state: {}, cost: { sell: 3 } },
  ];
  const bAcorn = createRoundBeliefTracker();
  const selAcorn = {
    state: 'BLIND_SELECT', ante_num: 8, round_num: 23,
    hand: { count: 0, cards: [] },
    jokers: { limit: 5, cards: acornFinalPre },
    blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
  };
  const acornFinalVis = mkVisState({
    boss: 'Amber Acorn', ante: 8, target: 100000, chips: 83986, // need = 16,014
    handsLeft: 1, handsPlayed: 5, discardsLeft: 3,
    hands: makeAllHands({ pair: { level: 5 }, two_pair: { level: 3 } }),
    jokers: [1, 2, 3, 4, 5].map(mkHidden),
    hand: [
      mkVisCard('K', 'C', { id: 1, enh: 'BONUS' }),
      mkVisCard('Q', 'H', { id: 2, enh: 'BONUS' }),
      mkVisCard('J', 'C', { id: 3 }),
      mkVisCard('10', 'S', { id: 4 }),
      mkVisCard('10', 'D', { id: 5 }),
      mkVisCard('5', 'H', { id: 6 }),
      mkVisCard('4', 'C', { id: 7, enh: 'GOLD' }),
      mkVisCard('2', 'S', { id: 8 }),
      mkVisCard('2', 'C', { id: 9 }),
    ],
  });
  bAcorn.observeBetweenRound(selAcorn, { knownDeckUnmodified: true });
  bAcorn.confirmAction({ actionId: 1, beforeVisible: selAcorn, decision: { method: 'select', params: {} }, afterVisible: acornFinalVis, tracker: { knownDeckUnmodified: true } });
  const chAcornFinal = chooseHand(acornFinalVis, null, undefined, bAcorn.getDrawBelief(), bAcorn.getJokerBelief());
  assert.equal(chAcornFinal.method, 'play');
  assert.equal(chAcornFinal.decision.bestVisiblePlay.scoreKind, 'estimate');
  assert.deepEqual(chAcornFinal.params.cards, [1, 3, 4, 5], 'En estimate debe activar Blackboard ([1,3,4,5]) y preservar 4C[GOLD], nunca acortar a [3,4].');
  assert.ok(chAcornFinal.best.score > 50000);

  // 2. Amber Acorn final hand with Raised Fist (DV2A6ZRZ #251 shape): 5-card Pair lifting lowest held card
  //    (~21k est) MUST beat 3-card Pair (~15.8k est >= 13.2k need).
  const zrzPre = [
    { id: 1, key: 'j_blue_joker', value: { effect: '+2 Chips for each remaining card in deck (Currently +104 Chips)' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 2, key: 'j_raised_fist', value: { effect: 'Adds double the rank of lowest ranked card held in hand to Mult' }, modifier: {}, state: {}, cost: { sell: 3 } },
    { id: 3, key: 'j_abstract', value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' }, modifier: {}, state: {}, cost: { sell: 2 } },
    { id: 4, key: 'j_mystic_summit', value: { effect: '+15 Mult when 0 discards remaining' }, modifier: {}, state: {}, cost: { sell: 2 } },
    { id: 5, key: 'j_blackboard', value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' }, modifier: {}, state: {}, cost: { sell: 3 } },
  ];
  const bZrz = createRoundBeliefTracker();
  const selZrz = {
    state: 'BLIND_SELECT', ante_num: 8, round_num: 25,
    hand: { count: 0, cards: [] },
    jokers: { limit: 5, cards: zrzPre },
    blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
  };
  const zrzFinalVis = mkVisState({
    boss: 'Amber Acorn', ante: 8, target: 100000, chips: 86817, // need = 13,183
    handsLeft: 1, handsPlayed: 4, discardsLeft: 0, discardsUsed: 3,
    hands: makeAllHands({ pair: { level: 6 }, straight: { level: 3 } }),
    jokers: [1, 2, 3, 4, 5].map(mkHidden),
    hand: [
      mkVisCard('K', 'S', { id: 1, enh: 'LUCKY' }),
      mkVisCard('K', 'C', { id: 2 }),
      mkVisCard('Q', 'S', { id: 3, enh: 'LUCKY' }),
      mkVisCard('J', 'S', { id: 4 }),
      mkVisCard('J', 'D', { id: 5 }),
      mkVisCard('5', 'C', { id: 6 }),
      mkVisCard('4', 'C', { id: 7 }),
      mkVisCard('2', 'D', { id: 8 }),
    ],
  });
  bZrz.observeBetweenRound(selZrz, { knownDeckUnmodified: true });
  bZrz.confirmAction({ actionId: 1, beforeVisible: selZrz, decision: { method: 'select', params: {} }, afterVisible: zrzFinalVis, tracker: { knownDeckUnmodified: true } });
  const chZrzFinal = chooseHand(zrzFinalVis, null, undefined, bZrz.getDrawBelief(), bZrz.getJokerBelief());
  assert.equal(chZrzFinal.method, 'play');
  assert.deepEqual(chZrzFinal.params.cards, [3, 4, 5, 6, 7], 'Debe maximizar Raised Fist jugando 5 cartas ([3,4,5,6,7]) en estimate.');

  // 3. The Mouth active lock = Flush with allowedRows.length === 0 and D > 0 (DV2AT5VB #156):
  //    4 Diamonds vs 3 Spades -> MUST keep the 4 Diamonds ([0,2,4,7]) and discard [1,3,5,6], NEVER discard 5 cards breaking the 4-flush!
  const mouthFlushLockedD2 = mkVisState({
    boss: 'The Mouth', ante: 5, target: 22000, chips: 18308,
    handsLeft: 3, handsPlayed: 1, discardsLeft: 2, discardsUsed: 1,
    hands: makeAllHands({ flush: { level: 4, played_this_round: 1 } }),
    hand: [
      mkVisCard('Q', 'D', { id: 1 }),
      mkVisCard('J', 'S', { id: 2 }),
      mkVisCard('10', 'D', { id: 3 }),
      mkVisCard('9', 'S', { id: 4 }),
      mkVisCard('8', 'D', { id: 5 }),
      mkVisCard('6', 'H', { id: 6 }),
      mkVisCard('4', 'S', { id: 7 }),
      mkVisCard('3', 'D', { id: 8 }),
    ],
  });
  const chMouthD2 = chooseHand(mouthFlushLockedD2, null, 'Flush');
  assert.equal(chMouthD2.method, 'discard');
  assert.deepEqual(chMouthD2.params.cards, [1, 3, 5, 6], 'Con mouthLock=Flush y D>0 debe conservar los 4 Diamantes y descartar [1,3,5,6].');

  // 4. The Mouth active lock = Flush with allowedRows.length === 0 and D === 0 (DV2AT5VB #158 cycle play):
  //    4 Clubs ([2,3,5,7]) -> MUST play the 4 non-Clubs ([0,1,4,6]) to cycle without throwing away the 4 Clubs!
  const mouthFlushLockedD0 = mkVisState({
    boss: 'The Mouth', ante: 5, target: 22000, chips: 18308,
    handsLeft: 3, handsPlayed: 1, discardsLeft: 0, discardsUsed: 3,
    hands: makeAllHands({ flush: { level: 4, played_this_round: 1 } }),
    hand: [
      mkVisCard('J', 'D', { id: 1 }),
      mkVisCard('10', 'S', { id: 2 }),
      mkVisCard('9', 'C', { id: 3 }),
      mkVisCard('8', 'C', { id: 4 }),
      mkVisCard('7', 'H', { id: 5 }),
      mkVisCard('5', 'C', { id: 6 }),
      mkVisCard('4', 'D', { id: 7 }),
      mkVisCard('2', 'C', { id: 8 }),
    ],
  });
  const chMouthD0 = chooseHand(mouthFlushLockedD0, null, 'Flush');
  assert.equal(chMouthD0.method, 'play');
  assert.deepEqual(chMouthD0.params.cards, [0, 1, 4, 6], 'Con mouthLock=Flush y D=0 debe conservar los 4 Tréboles y ciclar [0,1,4,6].');

  // 5. The Mouth active lock = Flush tie-break by exact drawBelief knownOuts: 4 Diamonds (6 outs) beats 4 Clubs (1 out).
  const tieFlushVis = mkVisState({
    boss: 'The Mouth', ante: 5, target: 22000, chips: 18308,
    handsLeft: 3, handsPlayed: 1, discardsLeft: 2, discardsUsed: 1,
    hands: makeAllHands({ flush: { level: 4, played_this_round: 1 } }),
    hand: [
      mkVisCard('Q', 'D', { id: 1 }), mkVisCard('9', 'D', { id: 2 }),
      mkVisCard('6', 'D', { id: 3 }), mkVisCard('3', 'D', { id: 4 }),
      mkVisCard('K', 'C', { id: 5 }), mkVisCard('8', 'C', { id: 6 }),
      mkVisCard('5', 'C', { id: 7 }), mkVisCard('2', 'C', { id: 8 }),
    ],
  });
  const exactPoolMoreDiamonds = {
    kind: 'exact',
    drawCount: 7,
    pool: [
      { card: { rank: 'A', suit: 'D', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }, count: 6 },
      { card: { rank: 'A', suit: 'C', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }, count: 1 },
    ],
  };
  const chMouthOuts = chooseHand(tieFlushVis, null, 'Flush', exactPoolMoreDiamonds);
  assert.equal(chMouthOuts.method, 'discard');
  assert.deepEqual(chMouthOuts.params.cards, [4, 5, 6, 7], 'En empate 4-vs-4 de Color debe conservar el palo con más salidas conocidas (Diamantes).');

  // 6. Generalization: The Mouth active lock = Straight with 4-card straight (6,7,8,9) keeps [6,7,8,9] in both D>0 and D=0!
  const mouthStraightVis = mkVisState({
    boss: 'The Mouth', ante: 4, target: 12000, chips: 6000,
    handsLeft: 3, handsPlayed: 1, discardsLeft: 1, discardsUsed: 2,
    hands: makeAllHands({ straight: { level: 3, played_this_round: 1 } }),
    hand: [
      mkVisCard('K', 'S', { id: 1 }),
      mkVisCard('9', 'H', { id: 2 }),
      mkVisCard('8', 'D', { id: 3 }),
      mkVisCard('7', 'C', { id: 4 }),
      mkVisCard('6', 'S', { id: 5 }),
      mkVisCard('3', 'H', { id: 6 }),
      mkVisCard('2', 'D', { id: 7 }),
      mkVisCard('2', 'C', { id: 8 }),
    ],
  });
  const chStraightD1 = chooseHand(mouthStraightVis, null, 'Straight');
  assert.equal(chStraightD1.method, 'discard');
  assert.deepEqual(chStraightD1.params.cards, [0, 5, 6, 7], 'Con mouthLock=Straight debe conservar la escalera de 4 cartas (9,8,7,6).');
  const chStraightD0 = chooseHand({ ...mouthStraightVis, round: { ...mouthStraightVis.round, discards_left: 0, discards_used: 3 } }, null, 'Straight');
  assert.equal(chStraightD0.method, 'play');
  assert.deepEqual(chStraightD0.params.cards, [0, 5, 6, 7], 'Con mouthLock=Straight y D=0 debe conservar (9,8,7,6) al ciclar.');
});

test('Cerulean Bell forced_highlight (state.highlight / forced_highlight): nunca omite la carta forzada en Straight ni Blackboard', () => {
  // 1) Reproducción determinista de 3T8LGY7S #254 (Straight K-Q-J-10-9 vs 5♣ forzado con state.highlight=true)
  const bellStraightVis = mkVisState({
    boss: 'Cerulean Bell',
    ante: 8,
    target: 100000,
    chips: 65286,
    handsLeft: 2,
    handsPlayed: 2,
    discardsLeft: 0,
    discardsUsed: 3,
    hands: makeAllHands({ straight: { level: 3, played: 12 }, pair: { level: 2, played: 6 } }),
    jokers: [
      { id: 1, key: 'j_blue_joker', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+2 Chips for each remaining card in deck (Currently +36 Chips)' } },
      { id: 2, key: 'j_erosion', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+4 Mult for each card below 52 in your full deck (Currently +28 Mult)' } },
      { id: 3, key: 'j_photograph', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'First played face card gives X2 Mult when scored' } },
      { id: 4, key: 'j_blackboard', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' } },
    ],
    hand: [
      mkVisCard('K', 'S', { id: 10, enh: 'GLASS' }),
      mkVisCard('Q', 'C', { id: 11, enh: 'MULT' }),
      mkVisCard('J', 'S', { id: 12 }),
      mkVisCard('10', 'C', { id: 13 }),
      mkVisCard('9', 'S', { id: 14 }),
      mkVisCard('9', 'C', { id: 15 }),
      mkVisCard('7', 'S', { id: 16 }),
      { ...mkVisCard('5', 'C', { id: 17 }), state: { highlight: true } },
    ],
  });
  const riStraight = buildRoundInput(bellStraightVis, null);
  assert.deepEqual(riStraight.blind.forcedIndices, [7]);
  const enumStraight = enumerateLegalVisibleSelections(riStraight);
  assert.ok(enumStraight.selections.length > 0);
  assert.ok(enumStraight.selections.every(sel => sel.includes(7)), 'Toda candidata en Cerulean Bell debe incluir índice 7.');
  const chStraight = chooseHand(bellStraightVis, null);
  assert.ok(chStraight.params.cards.includes(7), 'La selección final en Cerulean Bell nunca debe omitir el 5♣ forzado.');
  assert.notEqual(chStraight.best?.hand, 'straight', 'No puede evaluar Escalera de 5 cartas omitiendo el 5♣ forzado.');

  // 2) Reproducción determinista de EN57U7TM #280 (Blackboard con A♠ forzado vía state.highlight y vía state.forced_highlight)
  const makeBlackboardBell = forcedState => mkVisState({
    boss: 'Cerulean Bell',
    ante: 8,
    target: 100000,
    chips: 44946,
    handsLeft: 3,
    handsPlayed: 1,
    discardsLeft: 0,
    discardsUsed: 3,
    hands: makeAllHands({ pair: { level: 6, played: 18 } }),
    jokers: [
      { id: 1, key: 'j_runner', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Gains +15 Chips if played hand contains a Straight (Currently +30 Chips)' } },
      { id: 2, key: 'j_baseball', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Uncommon Jokers each give X1.5 Mult' } },
      { id: 3, key: 'j_abstract', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' } },
      { id: 4, key: 'j_blackboard', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' } },
      { id: 5, key: 'j_ramen', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X1.96 Mult, loses X0.01 Mult per card discarded' } },
    ],
    hand: [
      { ...mkVisCard('A', 'S', { id: 20 }), state: forcedState },
      mkVisCard('Q', 'H', { id: 21 }),
      mkVisCard('8', 'S', { id: 22 }),
      mkVisCard('8', 'C', { id: 23 }),
      mkVisCard('8', 'D', { id: 24 }),
      mkVisCard('7', 'D', { id: 25 }),
      mkVisCard('3', 'S', { id: 26 }),
      mkVisCard('2', 'D', { id: 27 }),
    ],
  });
  for (const forcedState of [{ highlight: true }, { forced_highlight: true }]) {
    const vis = makeBlackboardBell(forcedState);
    const ri = buildRoundInput(vis, null);
    assert.deepEqual(ri.blind.forcedIndices, [0]);
    const ch = chooseHand(vis, null);
    assert.equal(ch.method, 'play');
    assert.ok(ch.params.cards.includes(0), `Cerulean Bell (${JSON.stringify(forcedState)}) debe incluir A♠ [0].`);
    assert.ok(ch.best.indices.includes(0));
  }

  // 3) Fuera de Cerulean Bell, state.highlight plano no fuerza la carta (solo forced/forced_highlight explícito)
  const nonBellVis = mkVisState({
    boss: null,
    target: 500,
    hand: [
      { ...mkVisCard('2', 'C', { id: 30 }), state: { highlight: true } },
      mkVisCard('A', 'S', { id: 31 }),
      mkVisCard('A', 'H', { id: 32 }),
    ],
  });
  assert.deepEqual(buildRoundInput(nonBellVis, null).blind.forcedIndices, []);
});

test('Cerulean Bell (B02 / FR26K5ZM): selectSafeFarmingDiscard nunca emite descarte sin forcedIndices (Purple Seal / Trading / Mail / Castle)', () => {
  const baseHand = () => [
    mkVisCard('K', 'C', { id: 11, enh: 'MULT' }),
    mkVisCard('K', 'D', { id: 24, enh: 'MULT' }),
    mkVisCard('J', 'D', { id: 23, enh: 'MULT' }),
    mkVisCard('9', 'H', { id: 34 }),
    mkVisCard('8', 'H', { id: 33 }),
    { ...mkVisCard('6', 'C', { id: 5 }), state: { highlight: true } }, // forced index 5
    mkVisCard('5', 'D', { id: 17 }),
    mkVisCard('3', 'C', { id: 19, seal: 'PURPLE' }), // expendable Purple Seal index 7
    mkVisCard('2', 'H', { id: 27 }),
  ];
  const makeBellFarmVis = ({ chips, jokers, discardsUsed = 0, freeCons = 1 }) => {
    const vis = mkVisState({
      boss: 'Cerulean Bell',
      ante: 8,
      target: 100000,
      chips,
      handsLeft: 4,
      handsPlayed: 1,
      discardsLeft: 3 - discardsUsed,
      discardsUsed,
      hands: makeAllHands({
        high_card: { level: 10, played: 35, chips: 95, mult: 10 },
        straight: { level: 4, played: 6, chips: 120, mult: 13 },
      }),
      jokers,
      hand: baseHand(),
    });
    vis.consumables = { limit: 2, count: 2 - freeCons, cards: freeCons === 1 ? [{ id: 289, key: 'c_chariot', set: 'TAROT', label: 'The Chariot', state: [], modifier: {}, cost: { sell: 1 } }] : [] };
    return vis;
  };
  const baseJokers = [
    { id: 59, key: 'j_runner', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Gains +15 Chips if played hand contains a Straight (Currently +60 Chips)' } },
    { id: 80, key: 'j_half', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Half Joker' } },
    { id: 205, key: 'j_supernova', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Supernova' } },
    { id: 53, key: 'j_stencil', state: [], modifier: { edition: 'POLYCHROME' }, cost: { sell: 6 }, value: { effect: 'X1 Mult for each empty Joker slot (Currently X1 Mult)' } },
  ];
  const cases = [
    // onPace with Purple Seal (FR26K5ZM A8 R23)
    { name: 'onPace + Purple Seal', chips: 38808, jokers: baseJokers, discardsUsed: 0 },
    // guaranteedFinish with Purple Seal
    { name: 'guaranteedFinish + Purple Seal', chips: 70000, jokers: baseJokers, discardsUsed: 0 },
    // Trading Card (discardsUsed === 0)
    {
      name: 'onPace + Trading Card',
      chips: 38808,
      jokers: [...baseJokers, { id: 91, key: 'j_trading', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'If first discard of round has only 1 card, destroy it and earn $3' } }],
      discardsUsed: 0,
    },
    // Mail-In Rebate matching expendable 2H
    {
      name: 'onPace + Mail-In Rebate',
      chips: 38808,
      jokers: [...baseJokers, { id: 92, key: 'j_mail', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Earn $5 for each discarded 2, rank changes every round' } }],
      discardsUsed: 1,
    },
  ];
  for (const tc of cases) {
    const vis = makeBellFarmVis(tc);
    const ri = buildRoundInput(vis, null);
    assert.deepEqual(ri.blind.forcedIndices, [5], `${tc.name}: debe detectar índice forzado 5.`);
    const ch = chooseHand(vis, null);
    assert.equal(ch.method, 'play', `${tc.name}: no debe emitir descarte de granjeo en Cerulean Bell.`);
    assert.ok(ch.params.cards.includes(5), `${tc.name}: la selección debe incluir siempre el índice forzado 5.`);
  }
});

test('Lote 4 (LOG-01 The Ox + LOG-02 Ride the Bus): preserva banca en FR26CXUS #222 y 8DEAC8L3 #155, preserva RTB en FR26DG4B #152 y respeta supervivencia H=1 D=0', () => {
  // Case 1: #11 FR26CXUS #222 — The Ox (pair), $51, H=2, D=4 -> play High Card instead of wiping $51 with Pair.
  const visCxus = mkVisState({
    boss: 'The Ox',
    ante: 7,
    target: 70000,
    chips: 43375,
    money: 51,
    handsLeft: 2,
    handsPlayed: 2,
    discardsLeft: 4,
    discardsUsed: 0,
    hands: makeAllHands({
      high_card: { level: 2, played: 18, chips: 15, mult: 2 },
      pair: { level: 6, played: 22, chips: 85, mult: 7 },
      two_pair: { level: 6, played: 9, chips: 120, mult: 7 },
      straight: { level: 2, played: 8, chips: 60, mult: 7 },
      full_house: { level: 5, played: 3, chips: 140, mult: 12 },
    }),
    jokers: [
      { id: 1, key: 'j_runner', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Gains +15 Chips if played hand contains a Straight (Currently +120 Chips)' } },
      { id: 2, key: 'j_banner', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+30 Chips for each remaining discard' } },
      { id: 3, key: 'j_baseball', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Uncommon Jokers each give X1.5 Mult' } },
      { id: 4, key: 'j_abstract', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' } },
      { id: 5, key: 'j_constellation', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'This Joker gains X0.1 Mult every time a Planet card is used (Currently X2.2 Mult)' } },
    ],
    hand: [
      mkVisCard('Q', 'C', { id: 10 }),
      mkVisCard('J', 'C', { id: 11 }),
      mkVisCard('10', 'C', { id: 12 }),
      mkVisCard('7', 'H', { id: 13 }),
      mkVisCard('5', 'H', { id: 14 }),
      mkVisCard('4', 'S', { id: 15 }),
      mkVisCard('4', 'D', { id: 16 }),
      mkVisCard('3', 'S', { id: 17 }),
    ],
  });
  visCxus.blinds.boss.effect = 'Playing a Pair sets money to $0';
  const chCxus = chooseHand(visCxus, null);
  assert.equal(chCxus.method, 'play', 'FR26CXUS #222: debe jugar mano segura no-Ox en ritmo.');
  assert.equal(chCxus.best?.hand, 'high_card', 'FR26CXUS #222: debe preferir High Card en vez de Pair (Ox).');
  assert.equal(chCxus.best?.moneyDelta, 0, 'FR26CXUS #222: debe preservar los $51.');

  // Case 2: #20 8DEAC8L3 #155 — The Ox (pair), $85, Bull (+170), H=4, D=3 -> discard for non-Ox project instead of wiping $85.
  const vis8d = mkVisState({
    boss: 'The Ox',
    ante: 6,
    target: 40000,
    chips: 11250,
    money: 85,
    handsLeft: 4,
    handsPlayed: 1,
    discardsLeft: 3,
    discardsUsed: 0,
    hands: makeAllHands({
      high_card: { level: 1, played: 3, chips: 5, mult: 1 },
      pair: { level: 7, played: 21, chips: 100, mult: 8 },
      two_pair: { level: 2, played: 6, chips: 40, mult: 3 },
      straight: { level: 1, played: 5, chips: 30, mult: 4 },
      flush: { level: 2, played: 5, chips: 50, mult: 6 },
    }),
    jokers: [
      { id: 1, key: 'j_bull', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +170 Chips)' } },
      { id: 2, key: 'j_fortune_teller', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+1 Mult per Tarot card used this run (Currently +8 Mult)' } },
      { id: 3, key: 'j_supernova', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Adds the number of times poker hand has been played this run to Mult' } },
      { id: 4, key: 'j_ancient', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Each played card with Clubs gives X1.5 Mult when scored, suit changes at end of round' } },
      { id: 5, key: 'j_ramen', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' } },
    ],
    hand: [
      mkVisCard('A', 'D', { id: 20 }),
      mkVisCard('K', 'C', { id: 21 }),
      mkVisCard('K', 'D', { id: 22 }),
      mkVisCard('Q', 'D', { id: 23 }),
      mkVisCard('J', 'S', { id: 24 }),
      mkVisCard('9', 'D', { id: 25 }),
      mkVisCard('8', 'C', { id: 26 }),
      mkVisCard('6', 'S', { id: 27 }),
      mkVisCard('5', 'C', { id: 28 }),
    ],
  });
  vis8d.blinds.boss.effect = 'Playing a Pair sets money to $0';
  const ch8d = chooseHand(vis8d, null);
  assert.equal(ch8d.method, 'discard', '8DEAC8L3 #155: debe descartar buscando mano no-Ox en vez de destruir $85 + Bull (+170).');
  assert.ok(!ch8d.params.cards.includes(0) || !ch8d.params.cards.includes(2) || !ch8d.params.cards.includes(3) || !ch8d.params.cards.includes(5), '8DEAC8L3 #155: debe conservar parte del proyecto de Diamantes.');

  // Case 3: #09 FR26DG4B #152 — Ride the Bus (+23), H=6, target=40000 -> preserve RTB on pace with High Card AH (no HQ).
  const visDg = mkVisState({
    boss: null,
    ante: 6,
    target: 40000,
    chips: 0,
    money: 16,
    handsLeft: 6,
    handsPlayed: 0,
    discardsLeft: 3,
    discardsUsed: 0,
    hands: makeAllHands({
      high_card: { level: 5, played: 23, chips: 45, mult: 5 },
      flush: { level: 2, played: 2, chips: 50, mult: 6 },
    }),
    jokers: [
      { id: 1, key: 'j_odd_todd', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Played cards with odd rank give +31 Chips when scored' } },
      { id: 2, key: 'j_fortune_teller', state: [], modifier: { edition: 'HOLO' }, cost: { sell: 3 }, value: { effect: '+1 Mult per Tarot card used this run (Currently +4)' } },
      { id: 3, key: 'j_ride_the_bus', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'This Joker gains +1 Mult per consecutive hand played without a scoring face card (Currently +23 Mult)' } },
      { id: 4, key: 'j_red_card', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'This Joker gains +3 Mult when any Booster Pack is skipped (Currently +24 Mult)' } },
      { id: 5, key: 'j_abstract', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' } },
    ],
    hand: [
      mkVisCard('A', 'H', { id: 30 }),
      mkVisCard('Q', 'H', { id: 31 }),
      mkVisCard('8', 'D', { id: 32 }),
      mkVisCard('7', 'H', { id: 33 }),
      mkVisCard('6', 'S', { id: 34 }),
      mkVisCard('5', 'H', { id: 35 }),
      mkVisCard('5', 'C', { id: 36 }),
      mkVisCard('3', 'H', { id: 37 }),
    ],
  });
  const chDg = chooseHand(visDg, null);
  assert.equal(chDg.method, 'play', 'FR26DG4B #152: debe jugar en ritmo.');
  assert.ok(!chDg.params.cards.includes(1), 'FR26DG4B #152: no debe jugar QH (índice 1) y resetear Ride the Bus (+23).');

  // Case 4: Negative anti-regression safety — H=1, D=0, ONLY the Ox Pair clears scoreRemaining -> MUST play Ox Pair!
  const visSurvival = mkVisState({
    boss: 'The Ox',
    ante: 5,
    target: 5000,
    chips: 4500,
    money: 40,
    handsLeft: 1,
    handsPlayed: 3,
    discardsLeft: 0,
    discardsUsed: 3,
    hands: makeAllHands({
      high_card: { level: 1, played: 2, chips: 5, mult: 1 },
      pair: { level: 6, played: 15, chips: 85, mult: 7 },
    }),
    jokers: [
      { id: 1, key: 'j_joker', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } },
    ],
    hand: [
      mkVisCard('K', 'S', { id: 40 }),
      mkVisCard('K', 'H', { id: 41 }),
      mkVisCard('9', 'C', { id: 42 }),
      mkVisCard('7', 'D', { id: 43 }),
      mkVisCard('3', 'S', { id: 44 }),
    ],
  });
  visSurvival.blinds.boss.effect = 'Playing a Pair sets money to $0';
  const chSurvival = chooseHand(visSurvival, null);
  assert.equal(chSurvival.method, 'play', 'Supervivencia H=1 D=0: debe jugar.');
  assert.equal(chSurvival.best?.hand, 'pair', 'Supervivencia H=1 D=0: debe jugar Pair (Ox) si es la única forma de sobrevivir.');

  // Case 5: Level 1 guaranteedFinish — both Ox Pair and non-Ox Flush cover scoreRemaining -> MUST pick non-Ox Flush.
  const visGuar = mkVisState({
    boss: 'The Ox',
    ante: 5,
    target: 5000,
    chips: 4000,
    money: 40,
    handsLeft: 2,
    handsPlayed: 1,
    discardsLeft: 2,
    discardsUsed: 0,
    hands: makeAllHands({
      pair: { level: 5, played: 15, chips: 70, mult: 6 },
      flush: { level: 5, played: 2, chips: 100, mult: 12 },
    }),
    jokers: [
      { id: 1, key: 'j_joker', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } },
    ],
    hand: [
      mkVisCard('A', 'H', { id: 50 }),
      mkVisCard('A', 'S', { id: 51 }),
      mkVisCard('K', 'H', { id: 52 }),
      mkVisCard('J', 'H', { id: 53 }),
      mkVisCard('9', 'H', { id: 54 }),
      mkVisCard('4', 'H', { id: 55 }),
    ],
  });
  visGuar.blinds.boss.effect = 'Playing a Pair sets money to $0';
  const chGuar = chooseHand(visGuar, null);
  assert.equal(chGuar.method, 'play', 'Level 1 guaranteedFinish: debe cerrar la ciega.');
  assert.equal(chGuar.best?.hand, 'flush', 'Level 1 guaranteedFinish: debe preferir Flush (no-Ox) sobre Pair (Ox).');
});

test('Exp 6A Lote 1 (EXP6A-BUG-01 + EXP6A-BUG-02): descarte desesperado H:1 exact letal y Midas Mask pre-scoring Glass->Gold', () => {
  // 1) #20 H226C9EB #175 — The Needle, H:1 D:3, Straight exact 19,949 < 20,000 (51 pts corto) con Ramen + Green Joker.
  const visNeedle = mkVisState({
    boss: 'The Needle',
    ante: 6,
    target: 20000,
    chips: 0,
    money: 39,
    handsLeft: 1,
    handsPlayed: 0,
    discardsLeft: 3,
    discardsUsed: 0,
    hands: makeAllHands({
      straight: { level: 3, played: 12, chips: 90, mult: 10 },
      flush: { level: 2, played: 5, chips: 50, mult: 6 },
      pair: { level: 2, played: 8, chips: 25, mult: 3 },
      high_card: { level: 1, played: 4, chips: 5, mult: 1 },
    }),
    jokers: [
      { id: 1, key: 'j_fibonacci', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Each played Ace, 2, 3, 5, or 8 gives +8 Mult when scored' } },
      { id: 2, key: 'j_green_joker', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+1 Mult per hand played, -1 Mult per discard (Currently +12 Mult)' } },
      { id: 3, key: 'j_ramen', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X1.71 Mult, loses X0.01 Mult per card discarded' } },
      { id: 4, key: 'j_hologram', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'This Joker gains X0.25 Mult every time a playing card is added to your deck (Currently X1.5 Mult)' } },
      { id: 5, key: 'j_card_sharp', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X3 Mult if played poker hand has already been played this round' } },
    ],
    hand: [
      mkVisCard('A', 'H', { id: 10 }),
      mkVisCard('K', 'S', { id: 11 }),
      mkVisCard('K', 'C', { id: 12, enh: 'GLASS' }),
      mkVisCard('10', 'C', { id: 13 }),
      mkVisCard('5', 'C', { id: 14 }),
      mkVisCard('4', 'D', { id: 15 }),
      mkVisCard('3', 'S', { id: 16 }),
      mkVisCard('2', 'D', { id: 17 }),
    ],
  });
  const chNeedle = chooseHand(visNeedle, null);
  assert.equal(chNeedle.method, 'discard', 'H226C9EB #175: con H:1, D:3 y exact < need, debe descartar en vez de aceptar GAME_OVER.');
  assert.notEqual(chNeedle.decision.primaryReason.reasonCode, 'PRESERVE_DISCARD_RESOURCE');

  // 2) #03 FR26DF9W #138 — The Plant, H:1 D:1, need=3,172, best exact < need con sello azul (permanentLossRank=5).
  const visPlant = mkVisState({
    boss: 'The Plant',
    ante: 5,
    target: 22000,
    chips: 18828,
    money: 6,
    handsLeft: 1,
    handsPlayed: 4,
    discardsLeft: 1,
    discardsUsed: 3,
    hands: makeAllHands({
      high_card: { level: 2, played: 10, chips: 15, mult: 2 },
      pair: { level: 2, played: 8, chips: 25, mult: 3 },
      flush: { level: 3, played: 6, chips: 65, mult: 8 },
    }),
    jokers: [
      { id: 1, key: 'j_odd_todd', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Played cards with odd rank give +31 Chips when scored' } },
      { id: 2, key: 'j_even_steven', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Played cards with even rank give +4 Mult when scored' } },
      { id: 3, key: 'j_raised_fist', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Adds double the rank of lowest ranked card held in hand to Mult' } },
      { id: 4, key: 'j_gluttenous_joker', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Played cards with Club suit give +3 Mult when scored' } },
      { id: 5, key: 'j_ancient', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Each played card with Clubs gives X1.5 Mult when scored, suit changes at end of round' } },
    ],
    hand: [
      mkVisCard('A', 'D', { id: 20 }),
      { ...mkVisCard('K', 'H', { id: 21, enh: 'GOLD', seal: 'GOLD' }), state: { debuff: true } },
      { ...mkVisCard('Q', 'H', { id: 22 }), state: { debuff: true } },
      { ...mkVisCard('J', 'H', { id: 23 }), state: { debuff: true } },
      mkVisCard('10', 'D', { id: 24 }),
      mkVisCard('7', 'S', { id: 25 }),
      mkVisCard('6', 'C', { id: 26 }),
      mkVisCard('2', 'D', { id: 27, seal: 'BLUE' }),
    ],
  });
  const chPlant = chooseHand(visPlant, null);
  assert.equal(chPlant.method, 'discard', 'FR26DF9W #138: con H:1, D:1 y exact < need, debe descartar aunque haya 2D[BLUE].');
  assert.notEqual(chPlant.decision.primaryReason.reasonCode, 'PRESERVE_DISCARD_RESOURCE');

  // 3) #31 H2264XED #188 — The Eye, j_midas_mask[NEG] + S_J[GLASS] -> 233 * 66 = 15,378 (no 16,543).
  const visMidas = mkVisState({
    boss: 'The Eye',
    ante: 7,
    target: 70000,
    chips: 0,
    money: 18,
    handsLeft: 6,
    handsPlayed: 0,
    discardsLeft: 3,
    discardsUsed: 0,
    deckCardsLeft: 44,
    hands: makeAllHands({
      high_card: { level: 5, played: 38, chips: 45, mult: 5 },
    }),
    jokers: [
      { id: 1, key: 'j_blue_joker', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+2 Chips for each remaining card in deck (Currently +88 Chips)' } },
      { id: 2, key: 'j_midas_mask', state: [], modifier: { edition: 'NEGATIVE' }, cost: { sell: 6 }, value: { effect: 'Midas Mask' } },
      { id: 3, key: 'j_banner', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+30 Chips for each remaining discard' } },
      { id: 4, key: 'j_green_joker', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+1 Mult per hand played, -1 Mult per discard (Currently +21 Mult)' } },
      { id: 5, key: 'j_supernova', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Adds the number of times poker hand has been played this run to Mult' } },
      { id: 6, key: 'j_blackboard', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X3 Mult if all cards held in hand are Spades or Clubs' } },
    ],
    hand: [
      mkVisCard('J', 'S', { id: 30, enh: 'GLASS' }),
      mkVisCard('J', 'D', { id: 31, enh: 'GOLD' }),
      mkVisCard('8', 'H', { id: 32 }),
      mkVisCard('7', 'C', { id: 33 }),
      mkVisCard('7', 'D', { id: 34, seal: 'PURPLE' }),
      mkVisCard('6', 'D', { id: 35 }),
      mkVisCard('5', 'H', { id: 36 }),
      mkVisCard('2', 'H', { id: 37 }),
    ],
  });
  const chMidas = chooseHand(visMidas, null);
  const midasInput = buildRoundInput(visMidas, null);
  const midasScorer = createRoundScorer(midasInput);
  const jsRow = midasScorer.evaluateSelection([0]);
  assert.equal(jsRow.score, 15378, 'H2264XED #188 (efhiii): Midas Mask debe convertir JS[GLASS] a GOLD antes de puntuar (233*66=15378).');
  assert.equal(jsRow.engine, 'efhiii');
  assert.equal(chMidas.method, 'play');

  // 3b) Fallback scorer (The Flint fuerza visible-fallback): Midas+Glass quita Glass x2, y orden Midas->Vampire vs Vampire->Midas.
  const makeFallbackMidasVamp = jokerOrder => {
    const vis = mkVisState({
      boss: 'The Flint',
      ante: 4,
      target: 10000,
      handsLeft: 4,
      discardsLeft: 3,
      hands: makeAllHands({ high_card: { level: 1, played: 0, chips: 5, mult: 1 } }),
      jokers: jokerOrder,
      hand: [mkVisCard('J', 'S', { id: 40, enh: 'GLASS' })],
    });
    return createRoundScorer(buildRoundInput(vis, null)).evaluateSelection([0]);
  };
  const midasOnly = makeFallbackMidasVamp([
    { id: 1, key: 'j_midas_mask', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Midas Mask' } },
  ]);
  const midasThenVamp = makeFallbackMidasVamp([
    { id: 1, key: 'j_midas_mask', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Midas Mask' } },
    { id: 2, key: 'j_vampire', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Currently X1 Mult' } },
  ]);
  const vampThenMidas = makeFallbackMidasVamp([
    { id: 2, key: 'j_vampire', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Currently X1 Mult' } },
    { id: 1, key: 'j_midas_mask', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Midas Mask' } },
  ]);
  assert.equal(midasOnly.engine, 'visible-fallback');
  // The Flint halves High Card L1 (5->3 chips, 1->1 mult); JS=+10 chips -> 13 chips. Without Glass x2, mult=1 -> score=13 (not 26).
  assert.equal(midasOnly.score, 13, 'Fallback Midas Mask debe quitar Glass x2 en JS[GLASS].');
  // Midas->Vampire converts JS[GLASS]->GOLD then Vampire strips GOLD (+0.1x => 1.1x): floor(13 * 1.1) = 14.
  assert.equal(midasThenVamp.score, 14, 'Fallback Midas->Vampire debe dar +0.1x al consumir GOLD.');
  // Vampire->Midas strips GLASS (+0.1x => 1.1x) then Midas converts to GOLD: floor(13 * 1.1) = 14.
  assert.equal(vampThenMidas.score, 14, 'Fallback Vampire->Midas debe dar +0.1x al consumir GLASS.');
  // Verify pure plain Jack (no prior enhancement): Midas->Vampire gains +0.1x (14), Vampire->Midas gains 0 (13).
  const plainMidasVamp = order => {
    const vis = mkVisState({
      boss: 'The Flint',
      ante: 4,
      target: 10000,
      handsLeft: 4,
      discardsLeft: 3,
      hands: makeAllHands({ high_card: { level: 1, played: 0, chips: 5, mult: 1 } }),
      jokers: order,
      hand: [mkVisCard('J', 'S', { id: 41 })],
    });
    return createRoundScorer(buildRoundInput(vis, null)).evaluateSelection([0]).score;
  };
  assert.equal(plainMidasVamp([
    { id: 1, key: 'j_midas_mask', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Midas Mask' } },
    { id: 2, key: 'j_vampire', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Currently X1 Mult' } },
  ]), 14, 'Fallback Midas->Vampire sobre JS plana debe convertir a GOLD y alimentar Vampire (+0.1x).');
  assert.equal(plainMidasVamp([
    { id: 2, key: 'j_vampire', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Currently X1 Mult' } },
    { id: 1, key: 'j_midas_mask', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Midas Mask' } },
  ]), 13, 'Fallback Vampire->Midas sobre JS plana no debe alimentar Vampire antes de Midas.');

  // 4) Anti-regresion: H:1 exact >= scoreRemaining sigue cerrando inmediatamente como GUARANTEED_FINISH.
  const visWin = mkVisState({
    boss: 'The Needle',
    ante: 2,
    target: 500,
    chips: 0,
    handsLeft: 1,
    discardsLeft: 3,
    hands: makeAllHands({ pair: { level: 3, played: 5, chips: 40, mult: 4 } }),
    jokers: [
      { id: 1, key: 'j_ramen', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' } },
      { id: 2, key: 'j_joker', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+10 Mult' } },
    ],
    hand: [
      mkVisCard('K', 'S', { id: 50 }),
      mkVisCard('K', 'H', { id: 51 }),
      mkVisCard('5', 'C', { id: 52 }),
      mkVisCard('3', 'D', { id: 53 }),
      mkVisCard('2', 'S', { id: 54 }),
    ],
  });
  const chWin = chooseHand(visWin, null);
  assert.equal(chWin.method, 'play');
  assert.equal(chWin.decision.primaryReason.reasonCode, 'GUARANTEED_FINISH');

  // 4b) Anti-regresion: H:2 con Ramen y brecha pequena bajo cuota sigue preservando descartes (no cambia turnos H>=2).
  const visH2 = mkVisState({
    target: 2200,
    chips: 0,
    handsLeft: 2, // pace = 1100 (Two Pair L5 = (100+28)*6*1.40 = 1075 -> tiny 25-pt gap, mirrors ramenTight)
    discardsLeft: 2,
    hands: makeAllHands({ two_pair: { level: 5 } }),
    jokers: [
      { id: 20, key: 'j_ramen', value: { effect: 'X1.40 Mult, loses X0.01 Mult per card discarded' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
    hand: [
      mkVisCard('8', 'S', { id: 60 }), mkVisCard('8', 'H', { id: 61 }),
      mkVisCard('6', 'D', { id: 62 }), mkVisCard('6', 'C', { id: 63 }),
      mkVisCard('4', 'S', { id: 64 }), mkVisCard('3', 'H', { id: 65 }),
      mkVisCard('2', 'D', { id: 66 }), mkVisCard('2', 'C', { id: 67 }),
    ],
  });
  const chH2 = chooseHand(visH2, null);
  assert.equal(chH2.method, 'play', 'H:2 con Ramen y brecha controlada no debe verse afectado por EXP6A-BUG-01.');
});

test('Exp 6A Lote 3 (EXP6A-LOG-01 + EXP6A-LOG-02): aplaza cierre Ox con banca alta y evita bloquear The Mouth en Carta alta muerta', () => {
  // 1) #02 FR26CXUS #218: The Ox ($52, H:2 D:4, Pair = most played 22x, guaranteed finish 24,761 >= 19,728)
  //    MUST defer closing with Pair to avoid wiping $52 -> $0.
  const fr26cxus218 = mkVisState({
    boss: 'The Ox',
    ante: 7,
    target: 70000,
    chips: 50272,
    money: 52,
    handsLeft: 2,
    handsPlayed: 2,
    discardsLeft: 4,
    hands: makeAllHands({
      pair: { level: 6, played: 22, chips: 85, mult: 7 },
      two_pair: { level: 6, played: 12, chips: 120, mult: 7 },
      straight: { level: 2, played: 11, chips: 60, mult: 7 },
      full_house: { level: 5, played: 2, chips: 140, mult: 12 },
      flush: { level: 3, played: 1, chips: 65, mult: 8 },
      three_kind: { level: 3, played: 0, chips: 70, mult: 7 },
      high_card: { level: 2, played: 14, chips: 15, mult: 2 },
    }),
    jokers: [
      { id: 87, key: 'j_runner', value: { effect: 'Gains +15 Chips if played hand contains a Straight (Currently +120 Chips)' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 245, key: 'j_baseball', value: { effect: 'Baseball Card' }, modifier: {}, state: {}, cost: { sell: 3 } },
      { id: 65, key: 'j_abstract', value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' }, modifier: {}, state: {}, cost: { sell: 1 } },
      { id: 152, key: 'j_fortune_teller', value: { effect: '+1 Mult per Tarot card used this run (Currently +9)' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 88, key: 'j_constellation', value: { effect: 'This Joker gains X0.1 Mult every time a Planet card is used (Currently X2.5 Mult)' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
    hand: [
      mkVisCard('Q', 'C', { id: 1 }), mkVisCard('J', 'C', { id: 2 }), mkVisCard('10', 'C', { id: 3 }),
      mkVisCard('7', 'H', { id: 4 }), mkVisCard('5', 'H', { id: 5 }), mkVisCard('4', 'S', { id: 6 }),
      mkVisCard('4', 'D', { id: 7 }), mkVisCard('3', 'S', { id: 8 }),
    ],
  });
  const chOx218 = chooseHand(fr26cxus218, null);
  assert.ok(!(chOx218.method === 'play' && chOx218.best?.hand === 'pair'), 'FR26CXUS #218 no debe cerrar con Pair (Ox) borrando $52 con H:2 D:4.');

  // 2) #30 H226W6VB #194: The Ox ($66, H:2 D:3, Two Pair = most played 19x, under pace 12,996 < 13,828,
  //    NO non-Ox hand estimated on pace: est(flush)=5,779 < 13,828) -> MUST NOT blindly throw away Two Pair.
  const h226w6vb194 = mkVisState({
    boss: 'The Ox',
    ante: 7,
    target: 70000,
    chips: 42344,
    money: 66,
    handsLeft: 2,
    handsPlayed: 3,
    discardsLeft: 3,
    hands: makeAllHands({
      two_pair: { level: 7, played: 19, chips: 140, mult: 8 },
      high_card: { level: 2, played: 15, chips: 15, mult: 2 },
      pair: { level: 1, played: 6, chips: 10, mult: 2 },
      straight: { level: 1, played: 4, chips: 30, mult: 4 },
      flush: { level: 5, played: 3, chips: 95, mult: 12 },
      full_house: { level: 3, played: 3, chips: 90, mult: 8 },
      three_kind: { level: 2, played: 1, chips: 50, mult: 5 },
    }),
    jokers: [
      { id: 174, key: 'j_selzer', value: { effect: 'Retrigger all cards played for the next 4 hands' }, modifier: {}, state: {}, cost: { sell: 3 } },
      { id: 73, key: 'j_smiley', value: { effect: 'Smiley Face' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 121, key: 'j_supernova', value: { effect: 'Supernova' }, modifier: { edition: 'HOLO' }, state: {}, cost: { sell: 4 } },
      { id: 78, key: 'j_photograph', value: { effect: 'Photograph' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 112, key: 'j_ramen', value: { effect: 'X1.71 Mult, loses X0.01 Mult per card discarded' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
    hand: [
      mkVisCard('A', 'C', { id: 1 }), mkVisCard('A', 'D', { id: 2 }), mkVisCard('K', 'H', { id: 3 }),
      mkVisCard('10', 'S', { id: 4 }), mkVisCard('9', 'D', { id: 5 }), mkVisCard('6', 'S', { id: 6 }),
      mkVisCard('4', 'S', { id: 7 }), mkVisCard('4', 'C', { id: 8 }),
    ],
  });
  const chOx194 = chooseHand(h226w6vb194, null);
  assert.equal(chOx194.method, 'play', 'H226W6VB #194 sin ninguna mano no-Ox en cuota no debe descartar a ciegas.');

  // 2b) Anti-regresión RQYJFAT8 #144: The Ox ($143, j_bull +286, RTB +34, High Card = Ox bajo cuota 4.088 < 12.595)
  //     NO debe activar oxDiscardProtect bajo cuota ni descartar AC (índice 0) rompiendo Ride the Bus.
  const rqyjfat8_144 = mkVisState({
    boss: 'The Ox',
    ante: 7,
    target: 70000,
    chips: 32214, // pace = 12,595
    money: 143,
    handsLeft: 3,
    handsPlayed: 2,
    discardsLeft: 3,
    hands: makeAllHands({
      high_card: { level: 5, played: 24, chips: 45, mult: 5 },
      pair: { level: 2, played: 5, chips: 25, mult: 3 },
      two_pair: { level: 2, played: 7, chips: 40, mult: 3 },
      three_kind: { level: 1, played: 1, chips: 30, mult: 3 },
      straight: { level: 1, played: 1, chips: 30, mult: 4 },
      full_house: { level: 2, played: 1, chips: 65, mult: 6 },
    }),
    jokers: [
      { id: 1, key: 'j_bull', value: { effect: '+2 Chips for each $1 you have (Currently +286 Chips)' }, modifier: {}, state: {}, cost: { sell: 3 } },
      { id: 2, key: 'j_clever', value: { effect: 'Clever Joker' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 3, key: 'j_fibonacci', value: { effect: 'Fibonacci' }, modifier: {}, state: {}, cost: { sell: 4 } },
      { id: 4, key: 'j_ride_the_bus', value: { effect: 'This Joker gains +1 Mult per consecutive hand played without a scoring face card (Currently +34 Mult)' }, modifier: {}, state: {}, cost: { sell: 3 } },
      { id: 5, key: 'j_supernova', value: { effect: 'Supernova' }, modifier: {}, state: {}, cost: { sell: 2 } },
    ],
    hand: [
      mkVisCard('A', 'C', { id: 1 }), mkVisCard('K', 'S', { id: 2 }), mkVisCard('K', 'H', { id: 3 }),
      mkVisCard('K', 'D', { id: 4 }), mkVisCard('Q', 'H', { id: 5 }), mkVisCard('Q', 'D', { id: 6 }),
      mkVisCard('J', 'S', { id: 7 }), mkVisCard('9', 'S', { id: 8 }), mkVisCard('5', 'D', { id: 9 }),
    ],
  });
  const chRqy = chooseHand(rqyjfat8_144, null);
  assert.equal(chRqy.method, 'discard');
  assert.ok(!chRqy.params.cards.includes(0), 'RQYJFAT8 #144 no debe descartar AC (índice 0) para perseguir Doble pareja de figuras.');

  // 3) #12 FJ54AWCB #97: The Mouth opening (H:5 D:3, pace=2000, HC=292 < 500) -> discards to find Pair!
  const fj54awcb97 = mkVisState({
    boss: 'The Mouth',
    ante: 4,
    target: 10000,
    chips: 0,
    money: 35,
    handsLeft: 5,
    handsPlayed: 0,
    discardsLeft: 3,
    hands: makeAllHands({
      pair: { level: 1, played: 13, chips: 10, mult: 2 },
      two_pair: { level: 3, played: 5, chips: 60, mult: 4 },
      three_kind: { level: 3, played: 4, chips: 70, mult: 7 },
      flush: { level: 2, played: 2, chips: 50, mult: 6 },
      straight: { level: 1, played: 1, chips: 30, mult: 4 },
      high_card: { level: 1, played: 0, chips: 5, mult: 1 },
    }),
    jokers: [
      { id: 114, key: 'j_sly', value: { effect: 'Sly Joker' }, modifier: { edition: 'FOIL' }, state: {}, cost: { sell: 2 } },
      { id: 53, key: 'j_jolly', value: { effect: 'Jolly Joker' }, modifier: {}, state: {}, cost: { sell: 1 } },
      { id: 66, key: 'j_ride_the_bus', value: { effect: 'This Joker gains +1 Mult per consecutive hand played without a scoring face card (Currently +2 Mult)' }, modifier: {}, state: {}, cost: { sell: 3 } },
      { id: 70, key: 'j_photograph', value: { effect: 'Photograph' }, modifier: {}, state: {}, cost: { sell: 2 } },
      { id: 58, key: 'j_card_sharp', value: { effect: 'Card Sharp' }, modifier: {}, state: {}, cost: { sell: 3 } },
    ],
    hand: [
      mkVisCard('Q', 'D', { id: 1 }), mkVisCard('J', 'S', { id: 2 }), mkVisCard('10', 'D', { id: 3 }),
      mkVisCard('8', 'C', { id: 4 }), mkVisCard('7', 'H', { id: 5 }), mkVisCard('5', 'S', { id: 6 }),
      mkVisCard('4', 'D', { id: 7 }), mkVisCard('3', 'S', { id: 8, enh: 'STEEL' }),
    ],
  });
  const chMouth97 = chooseHand(fj54awcb97, null);
  assert.equal(chMouth97.method, 'discard', 'FJ54AWCB #97 debe descartar buscando Pareja en vez de bloquear The Mouth en Carta alta (292).');

  // 4) Negative anti-regression: H:1 D:0 on The Ox with $66 and guaranteed finish -> STILL plays Ox GUARANTEED_FINISH!
  const oxLastHand = {
    ...h226w6vb194,
    round: { ...h226w6vb194.round, hands_left: 1, discards_left: 0, chips: 60000 },
  };
  const chOxLast = chooseHand(oxLastHand, null);
  assert.equal(chOxLast.method, 'play');
  assert.equal(chOxLast.decision.primaryReason.reasonCode, 'GUARANTEED_FINISH');
});

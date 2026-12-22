/** Unit & invariant tests for P1 round-engine (H1 metamorphic, determinism, structural cost, policy, 3D legality, compatibility). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { adaptLiveState, visibleState } from './advice.mjs';
import { chooseHand, observedMouthLock } from './choose_hand.mjs';
import { planInRoundScoringConsumable } from './consumables.mjs';
import { buildRoundInput } from './round-adapter.mjs';
import { recommendRoundAction, recommendRoundActionWithTelemetry } from './round-engine/recommend.ts';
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
});

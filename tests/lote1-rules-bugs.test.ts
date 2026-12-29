import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { estimateFastBlindMc } from '../src/advisor/fast-blind-mc.js';
import { createNewRun } from '../src/run/start.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known, success } from './helpers.js';

type DeckCard = Extract<Extract<GameStateV02['observed']['deck'], { status: 'known' }>['value'], { cards: unknown[] }>['cards'][number];

const loadScorer = () => import(pathToFileURL(resolve('audit/live-policy/round-engine/scorer.ts')).href) as Promise<{
  createRoundScorer: (input: unknown) => {
    evaluateSelection: (indices: number[], seq: number) => {
      score: number;
      handId: string | null;
      chips: number;
      mult: number;
      engine: string;
    } | null;
  };
}>;

const loadBelief = () => import(pathToFileURL(resolve('audit/live-policy/round-belief.mjs')).href) as Promise<{
  createRoundBeliefTracker: () => {
    observeBetweenRound: (vis: unknown, tr: unknown) => void;
    confirmAction: (ev: { actionId: number; beforeVisible: unknown; decision: unknown; afterVisible: unknown; tracker: unknown }) => void;
    getLoyaltyRemainingOverride: () => number | null;
  };
}>;

const loadJokerOrder = () => import(pathToFileURL(resolve('audit/live-policy/joker_order.mjs')).href) as Promise<{
  planJokerOrder: (vis: unknown, opts?: { protectDagger?: boolean; loyaltyRemainingOverride?: number | null }) => unknown;
}>;

const loadRoundAdapter = () => import(pathToFileURL(resolve('audit/live-policy/round-adapter.mjs')).href) as Promise<{
  buildRoundInput: (
    vis: unknown, adapted: unknown, prevMouth: unknown, drawBelief: unknown,
    jokerBelief?: unknown, loyaltyRemainingOverride?: number | null,
  ) => { jokers: ({ catalogId: string; counters: Record<string, number | null> } | null)[] };
}>;

const baseHands = () => ({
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
});

const mkCard = (rank: string, suit: string, enhancement = 'none', debuffed = false) => ({
  visibility: 'visible',
  debuffed,
  card: { rank, suit, enhancement, edition: 'base', seal: 'none', extraChips: 0 },
});

const mkJoker = (catalogId: string, counters: Record<string, number | null> = {}, debuffed = false) => ({
  catalogId, edition: 'base', debuffed, sellValue: 3, counters, targetSuit: null, targetRank: null, targetHand: null,
});

function mkMcState(bossId: string, jokers: ReturnType<typeof freshJokerInstance>[], cards: DeckCard[]): GameStateV02 {
  const s = success(createNewRun({ runId: 'lote1-mc-test', deckId: 'red', profileConfirmed: true, updatedAt: '2026-12-29T12:00:00Z' })) as GameStateV02;
  s.phase = 'shop';
  s.observed.money = known(10);
  s.observed.deck = known({ cards });
  s.observed.jokers = known(jokers);
  s.observed.nextBlind = known({ ante: 3, kind: 'boss', bossId: known(bossId), target: known(4000), reward: known(5) });
  s.observed.visibleBoss = known({ ante: 3, kind: 'boss', bossId: known(bossId), target: known(4000), reward: known(5) });
  s.observed.resources.handsPerRound = known(2);
  s.observed.resources.discardsPerRound = known(0);
  return s;
}

test('BUG-02: green_joker bajo The Hook descuenta -1 por descarte forzado cuando quedan cartas retenidas', async () => {
  const { createRoundScorer } = await loadScorer();
  // Exact reproduction of HO26FL73 #147: Two Pair L1 (20/2), KS(MULT)+KC+8S+8H (+36 chips, +4 mult), Sly (+50 chips), Green (+4), Stencil (X2)
  // Expected: 106 * (2+4+4) * 2 = 2120 (NOT 106 * 11 * 2 = 2332)
  const input = {
    schemaVersion: 1,
    deckId: 'blue',
    stakeId: 'white',
    ante: 5,
    money: 30,
    blind: { kind: 'boss', bossId: 'the_hook', target: 22000, scored: 0, mouthLock: null, forcedIndices: [] },
    handsLeft: 4, handsUsed: 0, discardsLeft: 2, discardsUsed: 0, handSize: 8, selectionLimit: 5,
    hand: [
      mkCard('K', 'S', 'mult'),
      mkCard('K', 'C'),
      mkCard('8', 'S'),
      mkCard('8', 'H'),
      mkCard('4', 'D'),
      mkCard('3', 'C'),
    ],
    jokers: [
      mkJoker('sly'),
      mkJoker('green_joker', { mult: 4, greenMult: 4 }),
      mkJoker('stencil'),
    ],
    jokerSlots: 4,
    hands: baseHands(),
    vouchers: [],
    heldPlanets: {},
    freeConsumableSlots: 2,
    drawBelief: { kind: 'unknown', drawCount: null, reason: 'test' },
  };
  const ev = createRoundScorer(input).evaluateSelection([0, 1, 2, 3], 0);
  assert.ok(ev);
  assert.equal(ev.handId, 'two_pair');
  assert.equal(ev.chips, 106);
  assert.equal(ev.mult, 20, 'Green Joker +4 bajo The Hook con cartas retenidas debe aportar neto +4 -> (2+4+4)*2(Stencil) = 20 (no 22)');
  assert.equal(ev.score, 2120);

  // When m === 0, stays floored at 0
  const inputZero = { ...input, jokers: [mkJoker('sly'), mkJoker('green_joker', { mult: 0, greenMult: 0 }), mkJoker('stencil')] };
  const evZero = createRoundScorer(inputZero).evaluateSelection([0, 1, 2, 3], 0);
  assert.equal(evZero?.mult, 12);
  assert.equal(evZero?.score, 1272);

  // When NO cards remain held after play (Hook discards 0 cards), Green Joker keeps +1
  const inputEmptyHeld = { ...input, hand: input.hand.slice(0, 4) };
  const evEmpty = createRoundScorer(inputEmptyHeld).evaluateSelection([0, 1, 2, 3], 0);
  assert.equal(evEmpty?.mult, 22);
  assert.equal(evEmpty?.score, 2332);

  // fast-blind-mc parity: Green Joker +4 under The Hook with 8-card hand (Hook always drops 2) vs non-Hook
  const cards: DeckCard[] = Array.from({ length: 12 }, (_, i) => ({
    instanceId: `c-${i}`, rank: '9', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0,
  }));
  const gj = freshJokerInstance('green_joker', 'gj-1', 'base', { observed: { jokers: known([]) } } as unknown as GameStateV02);
  gj.counters.greenMult = known(4);
  const mcHook = estimateFastBlindMc(mkMcState('the_hook', [gj], cards), { samples: 8 });
  const mcNormal = estimateFastBlindMc(mkMcState('the_pillar', [gj], cards), { samples: 8 });
  assert.equal(mcHook.status, 'estimated');
  assert.equal(mcNormal.status, 'estimated');
  if (mcHook.status === 'estimated' && mcNormal.status === 'estimated') {
    assert.ok(mcHook.meanScore < mcNormal.meanScore, `fast-mc The Hook (${mcHook.meanScore}) debe ser < normal (${mcNormal.meanScore}) por Green Joker`);
  }
});

test('BUG-05: j_obelisk en visible-fallback (The Flint) resetea en mano más jugada e incrementa +0.2 en otras', async () => {
  const { createRoundScorer } = await loadScorer();
  // Exact structure from FR26EYGG #77-#80: Pair L2 (25/2 -> Math.round = 13/1), Two Pair most played (6x)
  const hands = baseHands();
  hands.two_pair = { level: 1, chips: 20, mult: 2, playedRun: 6, playedRound: 0 };
  hands.pair = { level: 2, chips: 25, mult: 2, playedRun: 4, playedRound: 0 };
  hands.three_kind = { level: 1, chips: 30, mult: 3, playedRun: 2, playedRound: 0 };

  const mkInput = (x100: number) => ({
    schemaVersion: 1,
    deckId: 'blue',
    stakeId: 'white',
    ante: 3,
    money: 10,
    blind: { kind: 'boss', bossId: 'the_flint', target: 4000, scored: 0, mouthLock: null, forcedIndices: [] },
    handsLeft: 4, handsUsed: 0, discardsLeft: 0, discardsUsed: 0, handSize: 8, selectionLimit: 5,
    hand: [mkCard('9', 'H'), mkCard('9', 'D'), mkCard('2', 'H'), mkCard('2', 'C')],
    jokers: [mkJoker('obelisk', { x100 })],
    jokerSlots: 5,
    hands,
    vouchers: [],
    heldPlanets: {},
    freeConsumableSlots: 2,
    drawBelief: { kind: 'unknown', drawCount: null, reason: 'test' },
  });

  // Playing most-played Two Pair resets Obelisk X1.6 -> X1.0 (NOT frozen X1.6)
  const resetEv = createRoundScorer(mkInput(160)).evaluateSelection([0, 1, 2, 3], 0);
  assert.ok(resetEv);
  assert.equal(resetEv.handId, 'two_pair');
  assert.equal(resetEv.engine, 'visible-fallback');
  // chips = round(20/2) + 9+9+2+2 = 32; mult = max(1, round(2/2)) * 1.0 = 1 -> 32
  assert.equal(resetEv.score, 32);

  // Playing non-most-played Pair increments Obelisk X1.2 -> X1.4
  const incEv = createRoundScorer(mkInput(120)).evaluateSelection([0, 1], 0);
  assert.ok(incEv);
  assert.equal(incEv.handId, 'pair');
  // chips = round(25/2) + 9+9 = 13 + 18 = 31; mult = max(1, round(2/2)) * 1.4 = 1.4 -> floor(43.4) = 43
  assert.equal(incEv.score, 43);

  // When all playedRun === 0 (hand 1 of run), playing any hand stays at X1.0 (does NOT increment to X1.2)
  const zeroHands = baseHands();
  const zeroInput = { ...mkInput(100), hands: zeroHands };
  const zeroEv = createRoundScorer(zeroInput).evaluateSelection([0, 1], 0);
  assert.ok(zeroEv);
  assert.equal(zeroEv.handId, 'pair');
  // Pair L1: chips = round(10/2) + 9+9 = 23; mult = max(1, round(2/2)) * 1.0 = 1 -> 23
  assert.equal(zeroEv.score, 23);
});

test('BUG-06: fast-blind-mc usa Math.round en The Flint (vs Math.floor)', () => {
  // 12 twos across all 4 suits (3xH, 3xC, 3xD, 3xS): max hand is five_kind (never flush_five).
  const suits: Array<'H' | 'C' | 'D' | 'S'> = ['H', 'C', 'D', 'S'];
  const cards: DeckCard[] = Array.from({ length: 12 }, (_, i) => ({
    instanceId: `f-${i}`, rank: '2', suit: suits[i % 4]!, enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0,
  }));
  const st = mkMcState('the_flint', [], cards);
  st.observed.resources.handsPerRound = known(1);
  st.observed.resources.discardsPerRound = known(0);
  // five_kind L2: chips=25, mult=3 -> Math.round gives (13 + 10) * 2 = 46 (Math.floor would give (12 + 10) * 1 = 22)
  // Keep other reachable hands at 1/1 so the MC policy deterministically chooses five_kind.
  st.observed.handBases = known({
    values: {
      five_kind: known({ level: 2, chips: 25, mult: 3 }),
      four_kind: known({ level: 1, chips: 1, mult: 1 }),
      three_kind: known({ level: 1, chips: 1, mult: 1 }),
      two_pair: known({ level: 1, chips: 1, mult: 1 }),
      pair: known({ level: 1, chips: 1, mult: 1 }),
      high_card: known({ level: 1, chips: 1, mult: 1 }),
    },
  } as never);
  const res = estimateFastBlindMc(st, { samples: 8 });
  assert.equal(res.status, 'estimated');
  if (res.status === 'estimated') {
    assert.equal(res.meanScore, 46, `The Flint debe usar Math.round (46), no Math.floor (22); obtenido ${res.meanScore}`);
  }
});

test('BUG-07: round-belief corrige desync del tooltip de j_loyalty_card bajo Crimson Heart', async () => {
  const { createRoundBeliefTracker } = await loadBelief();
  const { buildRoundInput } = await loadRoundAdapter();
  const { planJokerOrder } = await loadJokerOrder();

  const tracker = createRoundBeliefTracker();
  const mkVis = (lcEffect: string, lcDebuff: boolean, handLen = 8, chips = 0) => ({
    state: 'SELECTING_HAND',
    ante_num: 8, round_num: 23, money: 3, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 5, hands_played: 0, discards_left: 3, discards_used: 0, chips },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'Crimson Heart', score: 100000 } },
    hand: {
      highlighted_limit: 5,
      cards: Array.from({ length: handLen }, (_, i) => ({
        value: { rank: '9', suit: i % 2 === 0 ? 'S' : 'H' }, modifier: {}, state: [],
      })),
    },
    jokers: {
      limit: 5, count: 2,
      cards: [
        { key: 'j_joker', modifier: {}, state: [], cost: { sell: 2 }, value: { effect: '+4 Mult' } },
        { key: 'j_loyalty_card', modifier: { edition: 'HOLO' }, state: lcDebuff ? { debuff: true } : [], cost: { sell: 3 }, value: { effect: lcEffect } },
      ],
    },
    consumables: { cards: [] },
    used_vouchers: {},
    hands: Object.fromEntries(
      ['High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush', 'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five']
        .map(name => [name, { level: 1, chips: 20, mult: 2, played: 1, played_this_round: 0 }]),
    ),
  });

  // Reproduce TRS3AWRB #254 -> #263: starts with 4 remaining before Crimson Heart
  const s0 = mkVis('X4 Mult every 6 hands played 4 remaining', false);
  const s1Debuff = mkVis('All abilities are disabled', true);
  const s2 = mkVis('X4 Mult every 6 hands played 3 remaining', false);
  const s3Debuff = mkVis('All abilities are disabled', true);
  const s4Stale = mkVis('X4 Mult every 6 hands played 1 remaining', false); // Stale tooltip! Real = 0 (Active X4!)

  tracker.confirmAction({ actionId: 1, beforeVisible: s0, decision: { method: 'play', params: { cards: [0] } }, afterVisible: s1Debuff, tracker: {} });
  tracker.confirmAction({ actionId: 2, beforeVisible: s1Debuff, decision: { method: 'play', params: { cards: [0] } }, afterVisible: s2, tracker: {} });
  tracker.confirmAction({ actionId: 3, beforeVisible: s2, decision: { method: 'play', params: { cards: [0] } }, afterVisible: s3Debuff, tracker: {} });
  tracker.confirmAction({ actionId: 4, beforeVisible: s3Debuff, decision: { method: 'play', params: { cards: [0] } }, afterVisible: s4Stale, tracker: {} });

  const override = tracker.getLoyaltyRemainingOverride();
  assert.equal(override, 0, 'Después de 4 manos (2 con debuff Crimson Heart), remaining debe ser 0 (X4 activo), no el tooltip desfasado "1 remaining"');

  const ri = buildRoundInput(s4Stale, null, null, { kind: 'unknown', drawCount: null, reason: 'test' }, null, override);
  const lcJoker = ri.jokers.find(j => j?.catalogId === 'loyalty_card');
  assert.equal(lcJoker?.counters.remaining, 0);

  // Verify planJokerOrder accepts the optional override without throwing
  assert.doesNotThrow(() => planJokerOrder(s4Stale, { protectDagger: false, loyaltyRemainingOverride: override }));

  // Reproduce exact TRS3AWRB #252 -> #265 where Crimson Heart debuffs Loyalty Card ON ENTRY
  const t2 = createRoundBeliefTracker();
  const bs = { ...mkVis('X4 Mult every 6 hands played 3 remaining', false, 0), state: 'BLIND_SELECT', blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Crimson Heart', score: 100000 } } };
  const e252 = mkVis('All abilities are disabled', true);
  const e254 = mkVis('X4 Mult every 6 hands played 3 remaining', false); // stale
  const e259 = mkVis('All abilities are disabled', true);
  const e261 = mkVis('X4 Mult every 6 hands played 1 remaining', false); // stale, true=0!
  const e263 = mkVis('X4 Mult every 6 hands played 5 remaining', false); // resynced after firing X4!
  t2.confirmAction({ actionId: 252, beforeVisible: bs, decision: { method: 'select' }, afterVisible: e252, tracker: {} });
  assert.equal(t2.getLoyaltyRemainingOverride(), 3);
  t2.confirmAction({ actionId: 254, beforeVisible: e252, decision: { method: 'play', params: { cards: [0] } }, afterVisible: e254, tracker: {} });
  assert.equal(t2.getLoyaltyRemainingOverride(), 2);
  t2.confirmAction({ actionId: 259, beforeVisible: e254, decision: { method: 'play', params: { cards: [0] } }, afterVisible: e259, tracker: {} });
  assert.equal(t2.getLoyaltyRemainingOverride(), 1);
  t2.confirmAction({ actionId: 261, beforeVisible: e259, decision: { method: 'play', params: { cards: [0] } }, afterVisible: e261, tracker: {} });
  assert.equal(t2.getLoyaltyRemainingOverride(), 0, 'En #263 real es 0 (X4 activo), no tooltip "1 remaining"');
  t2.confirmAction({ actionId: 263, beforeVisible: e261, decision: { method: 'play', params: { cards: [0] } }, afterVisible: e263, tracker: {} });
  assert.equal(t2.getLoyaltyRemainingOverride(), null, 'En #265 tras resync en 5 remaining, no debe sobre-escribir a 0');
});

test('BUG-08: Raised Fist incluye cartas debuff en lowestHeld y respeta orden real J(11) < Q(12) < K(13)', async () => {
  const { createRoundScorer } = await loadScorer();
  // Case A: debuffed 2S + active 9H held -> lowestHeld MUST be 2S (debuffed -> +0 Mult, NOT +18 from 9H!)
  const inputDebuff = {
    schemaVersion: 1,
    deckId: 'blue', stakeId: 'white', ante: 2, money: 10,
    blind: { kind: 'boss', bossId: 'the_goad', target: 1600, scored: 0, mouthLock: null, forcedIndices: [] },
    handsLeft: 4, handsUsed: 0, discardsLeft: 0, discardsUsed: 0, handSize: 8, selectionLimit: 5,
    hand: [
      mkCard('A', 'H'), // played high card: chips = 5+11=16, mult = 1
      mkCard('2', 'S', 'none', true), // debuffed lowest held!
      mkCard('9', 'H', 'none', false),
    ],
    jokers: [mkJoker('raised_fist')],
    jokerSlots: 5,
    hands: baseHands(),
    vouchers: [], heldPlanets: {}, freeConsumableSlots: 2,
    drawBelief: { kind: 'unknown', drawCount: null, reason: 'test' },
  };
  const evDebuff = createRoundScorer(inputDebuff).evaluateSelection([0], 0);
  assert.ok(evDebuff);
  assert.equal(evDebuff.mult, 1, 'Raised Fist debe elegir 2S debuff y otorgar +0 Mult (no +18 de 9H)');
  assert.equal(evDebuff.score, 16);

  // Case B: K(debuffed) + J(active) held -> true order J(11) < K(13), so J triggers (+20 Mult)!
  const inputOrder = {
    ...inputDebuff,
    hand: [
      mkCard('A', 'H'),
      mkCard('K', 'S', 'none', true),
      mkCard('J', 'H', 'none', false),
    ],
  };
  const evOrder = createRoundScorer(inputOrder).evaluateSelection([0], 0);
  assert.ok(evOrder);
  assert.equal(evOrder.mult, 21, 'J(11) < K(13), por lo que Raised Fist debe elegir J activa (+20 Mult)');
  assert.equal(evOrder.score, 336);
});

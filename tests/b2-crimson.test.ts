import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HAND_BASES } from '../src/catalog/initial.js';
import { estimateFastBlindMc } from '../src/advisor/fast-blind-mc.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known } from './helpers.js';

const HAND_ID_TO_NAME: Record<string, string> = {
  high_card: 'High Card',
  pair: 'Pair',
  two_pair: 'Two Pair',
  three_kind: 'Three of a Kind',
  straight: 'Straight',
  flush: 'Flush',
  full_house: 'Full House',
  four_kind: 'Four of a Kind',
  straight_flush: 'Straight Flush',
  five_kind: 'Five of a Kind',
  flush_house: 'Flush House',
  flush_five: 'Flush Five',
};

const REAL_BASE_HANDS = Object.fromEntries(
  Object.entries(HAND_ID_TO_NAME).map(([id, name]) => {
    const [chips, mult] = HAND_BASES[id as keyof typeof HAND_BASES];
    return [name, { level: 1, chips, mult, played: 0, played_this_round: 0 }];
  }),
);

test('PR B2.1a Crimson Heart (fast-blind-mc): SLYYLEGV #225 da 251.100 exactos cuando Hologram queda deshabilitado', async () => {
  const adviceMod = await import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as {
    adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
  };
  const visible = {
    state: 'SHOP',
    ante_num: 8,
    round_num: 23,
    won: false,
    money: 55,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 2361, key: 'j_baseball', label: 'Baseball Card', set: 'JOKER', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Uncommon Jokers each give X1.5 Mult' } },
        { id: 2400, key: 'j_hologram', label: 'Hologram', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Gains X0.25 Mult per playing card added (Currently X2.5 Mult)' } },
        { id: 2462, key: 'j_ramen', label: 'Ramen', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' } },
        { id: 2461, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +110 Chips)' } },
        { id: 2566, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'X3 Mult' } },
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
      boss: { status: 'UPCOMING', name: 'Crimson Heart', score: 100000 },
    },
    hands: {
      ...REAL_BASE_HANDS,
      // Base 180 chips + 20 mult so 6S+6C+4H(Glass)+4C yields exact SLYYLEGV #225 pre-joker state (310 chips, 40 mult -> 251,100 exact)
      'Two Pair': { level: 9, chips: 180, mult: 20, played: 22, played_this_round: 0 },
    },
  };
  const tracker = {
    runId: 'b2-crimson-exact',
    revision: 1,
    lastCleared: { ante: 8, kind: 'big' },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
  const baseState = adviceMod.adaptLiveState(visible, tracker, { phaseA: 'A2-2b' }).state;

  // Replace deck with the exact 4 played cards of SLYYLEGV #225 so every trial plays 6S(Holo)+6C+4H(Glass)+4C(Gold)
  const exactState: GameStateV02 = {
    ...baseState,
    observed: {
      ...baseState.observed,
      deck: known({
        cards: [
          { instanceId: 'c1', rank: '6', suit: 'S', enhancement: 'none', edition: 'base', seal: 'blue', extraChips: 0 },
          { instanceId: 'c2', rank: '6', suit: 'C', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 },
          { instanceId: 'c3', rank: '4', suit: 'H', enhancement: 'glass', edition: 'base', seal: 'none', extraChips: 0 },
          { instanceId: 'c4', rank: '4', suit: 'C', enhancement: 'gold', edition: 'base', seal: 'none', extraChips: 0 },
        ],
      }),
    },
  };

  const resolvedScores = new Set<number>();
  const est = estimateFastBlindMc(exactState, {
    samples: 32,
    shop2B: true,
    strictObservedCounters: true,
    onDecision: rec => {
      if (rec.action === 'play' && rec.resolvedScore !== null) resolvedScores.add(rec.resolvedScore);
    },
  });
  assert.equal(est.status, 'estimated');
  assert.ok(resolvedScores.has(251100), `debe producir 251.100 exactos al deshabilitar Hologram; obtenidos: ${[...resolvedScores].join(',')}`);
  assert.equal(resolvedScores.has(167400), false, 'nunca debe producir el 167.400 defectuoso sin Baseball x1.5');
});

test('PR B2.1a Crimson Heart (fast-blind-mc): descartar conserva el comodín deshabilitado hasta jugar mano', async () => {
  const adviceMod = await import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as {
    adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
  };
  // Identical deck of 20 identical 2S cards so hand strength never changes after discarding;
  // with huge target (1,000,000) the pilot discards first, then plays.
  // Because the disabled joker MUST NOT re-roll on discard, previewScore across consecutive discards and the subsequent play must remain identical within each trial!
  const visible = {
    state: 'SHOP',
    ante_num: 8,
    round_num: 23,
    won: false,
    money: 50,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 4, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: {
      limit: 5,
      count: 3,
      cards: [
        { id: 1, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+4 Mult' } },
        { id: 2, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
        { id: 3, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'X3 Mult' } },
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
      boss: { status: 'UPCOMING', name: 'Crimson Heart', score: 1000000 },
    },
    hands: REAL_BASE_HANDS,
  };
  const tracker = {
    runId: 'b2-crimson-discard',
    revision: 1,
    lastCleared: { ante: 8, kind: 'big' },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
  const baseState = adviceMod.adaptLiveState(visible, tracker, { phaseA: 'A2-2b' }).state;
  const uniformDeckState: GameStateV02 = {
    ...baseState,
    observed: {
      ...baseState.observed,
      deck: known({
        cards: Array.from({ length: 20 }, (_, i) => ({
          instanceId: `u${i}`,
          rank: '2' as const,
          suit: 'S' as const,
          enhancement: 'none' as const,
          edition: 'base' as const,
          seal: 'none' as const,
          extraChips: 0,
        })),
      }),
    },
  };

  const perTrial = new Map<number, Array<{ action: string; previewScore: number | null; resolvedScore: number | null }>>();
  estimateFastBlindMc(uniformDeckState, {
    samples: 16,
    shop2B: true,
    strictObservedCounters: true,
    onDecision: rec => {
      const list = perTrial.get(rec.trial) ?? [];
      list.push({ action: rec.action, previewScore: rec.previewScore, resolvedScore: rec.resolvedScore });
      perTrial.set(rec.trial, list);
    },
  });

  let checkedDiscards = 0;
  for (const [, events] of perTrial) {
    // Check all discards before the first play: every discard and that first play must share the exact same score (same disabled joker).
    const firstPlayIdx = events.findIndex(e => e.action === 'play');
    if (firstPlayIdx > 0) {
      const firstScore = events[0]!.previewScore;
      assert.ok(firstScore !== null && firstScore > 0);
      for (let i = 1; i < firstPlayIdx; i++) {
        assert.equal(events[i]!.action, 'discard');
        assert.equal(events[i]!.previewScore, firstScore, 'descartar no debe re-sortear el comodín deshabilitado');
        checkedDiscards++;
      }
      assert.equal(events[firstPlayIdx]!.resolvedScore, firstScore, 'la jugada tras descartar debe mantener el mismo comodín deshabilitado');
    }
  }
  assert.ok(checkedDiscards > 0, 'debe haberse verificado al menos una secuencia con descartes bajo Crimson Heart');
});

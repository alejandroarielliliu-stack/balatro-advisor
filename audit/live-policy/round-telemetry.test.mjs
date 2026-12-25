import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoundTelemetry } from './round-telemetry.mjs';

test('round telemetry observes the actual hand, discards and inventory without mutating the decision', () => {
  const telemetry = createRoundTelemetry();
  const before = { state: 'SELECTING_HAND', ante_num: 6, round_num: 17,
    round: { discards_left: 3 }, hands: { Pair: { level: 4, played: 12 } } };
  telemetry.observe({}, { method: 'select' }, before, 'sweep_policy');
  const decision = Object.freeze({ method: 'play', best: Object.freeze({ hand: 'pair' }),
    params: Object.freeze({ cards: Object.freeze([0, 1]) }) });
  const after = { state: 'GAME_OVER', round: { discards_used: 2 },
    hands: { Pair: { level: 4, played: 13 } }, consumables: { cards: [{ key: 'c_strength' }] } };
  telemetry.observe(before, decision, after, 'hand_tool');
  assert.deepEqual(telemetry.snapshot(after), { ante: 6, round: 17,
    targetHands: ['pair'], handLevels: { Pair: 4 }, handsPlayed: [{ handType: 'Pair', count: 1, level: 4 }],
    discardsUsed: 2, discardsAvailable: 3, retainedConsumables: ['c_strength'] });
  assert.deepEqual(decision, { method: 'play', best: { hand: 'pair' }, params: { cards: [0, 1] } });
});

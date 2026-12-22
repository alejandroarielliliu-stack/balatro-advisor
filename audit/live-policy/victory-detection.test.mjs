import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isTrueVictoryState,
  resolveSweepOutcome,
  summarizeSweepRun,
  renderSweepReport,
} from './sweep.mjs';
import {
  reconcileRunOutcome,
  loadPolicyRuns,
  comparePairedRuns,
  renderComparisonMarkdown,
} from '../competition/compare-policies.mjs';

test('BUG-BALATROBOT-A8-WON-FLAG: GAME_OVER en Jefe de Ante 8 con visible.won=true y chips<target se registra como derrota', () => {
  // Exact shape emitted by BalatroBot on Violet Vessel (DV2AJ1E7) and Verdant Leaf (VL5AEM7D) A8 Boss losses.
  const violetVesselLoss = {
    state: 'GAME_OVER',
    ante_num: 8,
    round_num: 25,
    won: true,
    money: 2,
    round: { hands_left: 0, discards_left: 0, chips: 292197, hands_played: 5, discards_used: 3 },
    blinds: {
      boss: { name: 'Violet Vessel', type: 'BOSS', status: 'CURRENT', score: 300000 },
    },
  };
  assert.equal(isTrueVictoryState(violetVesselLoss), false);
  const resolved = resolveSweepOutcome(violetVesselLoss);
  assert.equal(resolved.outcome, 'lost');
  assert.equal(resolved.won, false);
  assert.equal(resolved.rawVisibleWon, true);
  assert.equal(resolved.finalState, 'GAME_OVER');
  assert.equal(resolved.finalChips, 292197);
  assert.equal(resolved.finalTarget, 300000);

  const summary = summarizeSweepRun({
    runId: 'sweep-06-DV2AJ1E7',
    seed: 'DV2AJ1E7',
    profile: { deck: 'BLUE', stake: 'WHITE', seed: 'DV2AJ1E7' },
    outcome: resolved.outcome,
    rawVisibleWon: resolved.rawVisibleWon,
    finalState: resolved.finalState,
    finalChips: resolved.finalChips,
    finalTarget: resolved.finalTarget,
    finalAnte: 8,
    finalRound: 25,
    finalMoney: 2,
    finalJokers: ['j_baseball', 'j_photograph', 'j_ramen'],
    decisions: [],
    hands: { total: 69, efhiii: 60, heuristic: 6 },
    anomalies: [{ kind: 'death_diagnostic', step: 276, ante: 8, money: 2, detail: 'Muerte en Violet Vessel (meta=300000, chips=292197) [rawVisibleWon=true]' }],
    elapsedSec: 124.7,
  });
  assert.equal(summary.outcome, 'lost');
  assert.equal(summary.won, false);
  assert.equal(summary.rawVisibleWon, true);
  assert.equal(summary.finalState, 'GAME_OVER');
  assert.equal(summary.finalChips, 292197);
  assert.equal(summary.finalTarget, 300000);

  const reportMd = renderSweepReport({ startedAt: '2026-12-22T00:00:00Z', deck: 'BLUE', stake: 'WHITE', runs: [summary] });
  assert.match(reportMd, /Victorias: \*\*0\/1\*\*/);
  assert.match(reportMd, /\| \*\*lost\*\* \|/);
});

test('Victoria real en Jefe de Ante 8 (ROUND_EVAL Ante 9, Mr. Bones en ROUND_EVAL A8 y Endless GAME_OVER A9+) se mantiene como won', () => {
  const cleanWin = {
    state: 'ROUND_EVAL',
    ante_num: 9,
    round_num: 24,
    won: true,
    round: { chips: 120750, hands_left: 2 },
    blinds: { boss: { name: 'Verdant Leaf', status: 'DEFEATED', score: 100000 } },
  };
  assert.equal(isTrueVictoryState(cleanWin), true);
  assert.equal(resolveSweepOutcome(cleanWin).outcome, 'won');

  const mrBonesWin = {
    state: 'ROUND_EVAL',
    ante_num: 8,
    round_num: 24,
    won: true,
    round: { chips: 30000, hands_left: 0 },
    blinds: { boss: { name: 'Crimson Heart', status: 'DEFEATED', score: 100000 } },
  };
  assert.equal(isTrueVictoryState(mrBonesWin), true);
  assert.equal(resolveSweepOutcome(mrBonesWin).outcome, 'won');

  const endlessDeath = {
    state: 'GAME_OVER',
    ante_num: 9,
    round_num: 26,
    won: true,
    round: { chips: 80000, hands_left: 0 },
    blinds: { small: { name: 'Small Blind', status: 'CURRENT', score: 110000 } },
  };
  assert.equal(isTrueVictoryState(endlessDeath), true);
  assert.equal(resolveSweepOutcome(endlessDeath).outcome, 'won');

  const midRoundBogus = {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 24,
    won: true,
    round: { chips: 50000, hands_left: 2 },
    blinds: { boss: { name: 'Verdant Leaf', status: 'CURRENT', score: 100000 } },
  };
  assert.equal(isTrueVictoryState(midRoundBogus), false);
});

test('compare-policies.mjs filtra falsas victorias A8 tanto en diarios historicos como en resumenes en memoria y preserva rawVisibleWon', () => {
  // 1. In-memory summary reconciliation
  const falseSummary = reconcileRunOutcome({
    seed: 'VL5AEM7D',
    outcome: 'won',
    rawVisibleWon: true,
    finalState: 'GAME_OVER',
    finalAnte: 8,
    finalChips: 82583,
    finalTarget: 100000,
  });
  assert.equal(falseSummary.outcome, 'lost');
  assert.equal(falseSummary.won, false);
  assert.equal(falseSummary.rawVisibleWon, true);
  assert.equal(falseSummary.falseWinCorrected, true);

  // 2. Historical directory with legacy sweep-summary.json (outcome='won', no finalState) + journal.jsonl
  const root = mkdtempSync(join(tmpdir(), 'balatro-won-fix-'));
  try {
    const falseRunDir = join(root, 'p1', 'sweep-01-VL5AEM7D');
    const trueRunDir = join(root, 'p1', 'sweep-02-VL5A11SK');
    mkdirSync(falseRunDir, { recursive: true });
    mkdirSync(trueRunDir, { recursive: true });

    writeFileSync(join(falseRunDir, 'sweep-summary.json'), JSON.stringify({
      runId: 'sweep-01-VL5AEM7D', seed: 'VL5AEM7D', outcome: 'won', finalAnte: 8, finalRound: 24,
      finalMoney: 0, anomalyCounts: {}, anomalies: [],
    }));
    writeFileSync(join(falseRunDir, 'journal.jsonl'), [
      JSON.stringify({ type: 'shop_advice', elapsedMs: 12.5 }),
      JSON.stringify({
        type: 'applied', id: 238,
        visible: {
          state: 'GAME_OVER', ante_num: 8, round_num: 24, won: true,
          round: { chips: 82583 },
          blinds: { boss: { name: 'Verdant Leaf', status: 'CURRENT', score: 100000 } },
        },
      }),
    ].join('\n') + '\n');

    writeFileSync(join(trueRunDir, 'sweep-summary.json'), JSON.stringify({
      runId: 'sweep-02-VL5A11SK', seed: 'VL5A11SK', outcome: 'won', finalAnte: 9, finalRound: 24,
      finalMoney: 14, anomalyCounts: {}, anomalies: [],
    }));
    writeFileSync(join(trueRunDir, 'journal.jsonl'), [
      JSON.stringify({ type: 'shop_advice', elapsedMs: 9.0 }),
      JSON.stringify({
        type: 'applied', id: 250,
        visible: {
          state: 'ROUND_EVAL', ante_num: 9, round_num: 24, won: true,
          round: { chips: 145000 },
          blinds: { boss: { name: 'Crimson Heart', status: 'DEFEATED', score: 100000 } },
        },
      }),
    ].join('\n') + '\n');

    const loaded = loadPolicyRuns(root);
    const rFalse = loaded.runsBySeed.get('VL5AEM7D');
    const rTrue = loaded.runsBySeed.get('VL5A11SK');
    assert.equal(rFalse.outcome, 'lost');
    assert.equal(rFalse.won, false);
    assert.equal(rFalse.rawVisibleWon, true);
    assert.equal(rFalse.falseWinCorrected, true);
    assert.equal(rTrue.outcome, 'won');
    assert.equal(rTrue.won, true);
    assert.equal(rTrue.rawVisibleWon, true);
    assert.equal(rTrue.falseWinCorrected, false);

    const cmp = comparePairedRuns([
      { seed: 'VL5AEM7D', baseline: rFalse, candidate: rTrue },
      { seed: 'VL5A11SK', baseline: rTrue, candidate: rTrue },
    ], { minRunsForPromote: 2, resamples: 200 });
    assert.equal(cmp.baseline.wins, 1);
    assert.equal(cmp.baseline.rawVisibleWins, 2);
    assert.equal(cmp.baseline.falseWinsFiltered, 1);
    assert.equal(cmp.candidate.wins, 2);
    assert.equal(cmp.candidate.falseWinsFiltered, 0);

    const md = renderComparisonMarkdown(cmp);
    assert.match(md, /1\/2 \(50\.0 %\)/);
    assert.match(md, /2\/2 \(100\.0 %\)/);
    assert.match(md, /1 falsas A8 filtradas/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

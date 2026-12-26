import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertUnsealedPath,
  autopsyPolicyDirectory,
  comparePairedRuns,
  comparePolicyDirectories,
  inspectRunJournal,
  loadPolicyRuns,
  REQUIRED_MANIFEST_HASH_KEYS,
} from './compare-policies.mjs';

const VALID_SHA = 'a'.repeat(64);
const DEV_SEEDS = [
  'DV2A7RAX', 'DV2AS71E', 'DV2AQRM7', 'DV2A1US6', 'DV2A5ATF',
  'DV2A6ZRZ', 'DV2A88GJ', 'DV2AENSZ', 'DV2AHBBH', 'DV2AJ1E7',
];

function validManifest() {
  const workerHashes = Object.fromEntries(REQUIRED_MANIFEST_HASH_KEYS.map(k => [k, VALID_SHA]));
  return {
    schemaVersion: 'b1.1-manifest-v1',
    git: '7e2779f',
    workerHashes,
    localPatch: '',
    effectiveConfig: { policy: 'utility-2.1-mc', phaseA: { arm: 'A2-2b', shop2B: true } },
    configHash: VALID_SHA,
  };
}

function writeSyntheticDir(root, runs, { includeManifest = true, journalRowsBySeed = {} } = {}) {
  mkdirSync(root, { recursive: true });
  const batch = {
    startedAt: '2026-12-27T00:00:00Z',
    deck: 'BLUE',
    stake: 'WHITE',
    ...(includeManifest ? { version: validManifest() } : {}),
    runs: runs.map((r, i) => ({
      runId: r.runId ?? `run-${i + 1}-${r.seed}`,
      seed: r.seed,
      outcome: r.outcome,
      finalAnte: r.finalAnte,
      finalRound: r.finalAnte * 3,
      finalMoney: 10,
      anomalyCounts: {},
      anomalies: [],
    })),
  };
  writeFileSync(join(root, 'sweep-batch.json'), JSON.stringify(batch, null, 2));
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const runId = r.runId ?? `run-${i + 1}-${r.seed}`;
    const runDir = join(root, runId);
    mkdirSync(runDir, { recursive: true });
    const rows = journalRowsBySeed[r.seed] ?? [
      { type: 'session', runId, profile: { seed: r.seed }, ...(includeManifest ? { version: validManifest() } : {}) },
      { type: 'shop_advice', step: 1, decisionId: 'shop-1-1', attempt: 1, elapsedMs: 12 },
      {
        type: 'applied',
        id: 10,
        visible: {
          state: r.outcome === 'won' ? 'ROUND_EVAL' : 'GAME_OVER',
          ante_num: r.finalAnte,
          round_num: r.finalAnte * 3,
          won: r.outcome === 'won',
          round: { chips: r.outcome === 'won' ? 150000 : 1000 },
          blinds: { boss: { name: 'Crimson Heart', status: r.outcome === 'won' ? 'DEFEATED' : 'CURRENT', score: 100000 } },
        },
      },
    ];
    writeFileSync(join(runDir, 'journal.jsonl'), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  }
}

test('rechaza rutas selladas, alias y cualquier bypass ANTES de leer archivos', () => {
  const sealedPaths = [
    'audit/competition/runs/val-50-something',
    'audit/competition/runs/val50-ckpt-29ceb8f-a0',
    'audit/competition/runs/val_new/run1',
    'audit/competition/runs/exam-100-final',
    'tmp/alias/val/results',
    'tmp/alias/exam/results',
    'tmp/run-EX8A1234',
  ];
  for (const p of sealedPaths) {
    assert.throws(() => assertUnsealedPath(p), /SEALED_SET_REJECTED/);
    assert.throws(() => inspectRunJournal(p), /SEALED_SET_REJECTED/);
    assert.throws(() => loadPolicyRuns(p), /SEALED_SET_REJECTED/);
    assert.throws(() => autopsyPolicyDirectory(p), /SEALED_SET_REJECTED/);
    assert.throws(() => comparePolicyDirectories(p, 'tmp/dev-cand'), /SEALED_SET_REJECTED/);
    assert.throws(() => comparePolicyDirectories('tmp/dev-base', p), /SEALED_SET_REJECTED/);
  }
  assert.throws(() => assertUnsealedPath('tmp/dev-ok', { ackExamSeal: true }), /SEALED_SET_REJECTED/);
  assert.throws(() => assertUnsealedPath('tmp/dev-ok', { allowSealed: true }), /SEALED_SET_REJECTED/);
  assert.throws(() => comparePairedRuns([], { ackExamSeal: true }), /SEALED_SET_REJECTED/);
});

test('rechaza semillas desconocidas, duplicadas y poblaciones incompletas/no emparejadas', () => {
  const root = mkdtempSync(join(tmpdir(), 'b1-contract-pop-'));
  try {
    // 1) Unknown seed
    const unknownDir = join(root, 'unknown');
    writeSyntheticDir(unknownDir, [{ seed: 'FAKE9999', outcome: 'won', finalAnte: 9 }]);
    assert.throws(() => loadPolicyRuns(unknownDir), /UNKNOWN_SEED/);

    // 1b) Registered Replay50 dev seed is accepted
    const replayDir = join(root, 'replay50-ok');
    writeSyntheticDir(replayDir, [{ seed: 'FDZYJX5H', outcome: 'lost', finalAnte: 6 }]);
    const loadedReplay = loadPolicyRuns(replayDir);
    assert.equal(loadedReplay.runsBySeed.size, 1);
    assert.ok(loadedReplay.runsBySeed.has('FDZYJX5H'));

    // 2) Duplicate seed
    const dupDir = join(root, 'dup');
    writeSyntheticDir(dupDir, [
      { runId: 'r1', seed: 'DV2A7RAX', outcome: 'won', finalAnte: 9 },
      { runId: 'r2', seed: 'DV2A7RAX', outcome: 'lost', finalAnte: 4 },
    ]);
    assert.throws(() => loadPolicyRuns(dupDir), /DUPLICATE_SEED/);

    // 3) Unpaired / incomplete populations
    const baseDir = join(root, 'base');
    const candDir = join(root, 'cand');
    writeSyntheticDir(baseDir, [
      { seed: 'DV2A7RAX', outcome: 'lost', finalAnte: 5 },
      { seed: 'DV2AS71E', outcome: 'lost', finalAnte: 5 },
    ]);
    writeSyntheticDir(candDir, [
      { seed: 'DV2A7RAX', outcome: 'won', finalAnte: 9 },
    ]);
    assert.throws(() => comparePolicyDirectories(baseDir, candDir), /UNPAIRED_POPULATION/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('suma latencias de reintentos por decision (28 + 27 = 55 ms) y rechaza promocion si P95 > 50 ms', () => {
  const root = mkdtempSync(join(tmpdir(), 'b1-contract-lat-'));
  try {
    const baseDir = join(root, 'base');
    const candDir = join(root, 'cand');

    const baseRuns = DEV_SEEDS.map(seed => ({ seed, outcome: 'lost', finalAnte: 4 }));
    const candRuns = DEV_SEEDS.map(seed => ({ seed, outcome: 'won', finalAnte: 9 }));

    const candJournals = {};
    for (const seed of DEV_SEEDS) {
      candJournals[seed] = [
        { type: 'session', runId: `run-${seed}`, profile: { seed }, version: validManifest() },
        // Retry decision: attempt 1 blocked (28 ms) + attempt 2 executed (27 ms) = 55 ms for same decisionId!
        { type: 'shop_advice', step: 5, decisionId: 'shop-5-1', attempt: 1, blockedBy: 'api_negative_full_slot', elapsedMs: 28 },
        { type: 'shop_advice', step: 5, decisionId: 'shop-5-1', attempt: 2, blockedBy: null, elapsedMs: 27 },
        {
          type: 'applied',
          id: 20,
          visible: {
            state: 'ROUND_EVAL', ante_num: 9, round_num: 24, won: true,
            round: { chips: 150000 },
            blinds: { boss: { name: 'Crimson Heart', status: 'DEFEATED', score: 100000 } },
          },
        },
      ];
    }

    writeSyntheticDir(baseDir, baseRuns, { includeManifest: false });
    writeSyntheticDir(candDir, candRuns, { includeManifest: true, journalRowsBySeed: candJournals });

    // 1) Inspect single journal confirms summed retry latency 28 + 27 = 55 ms
    const info = inspectRunJournal(join(candDir, `run-1-${DEV_SEEDS[0]}`));
    assert.deepEqual(info.latencies, [55]);

    // 2) Baseline missing manifest rejected unless allowLegacyBaseline: true
    assert.throws(() => comparePolicyDirectories(baseDir, candDir, { minRunsForPromote: 10, resamples: 200 }), /INVALID_BASELINE_MANIFEST/);

    // 3) With allowLegacyBaseline: true, candidate beats baseline 10-0 (+5 Ante) YET is REJECTED because decision P95 = 55 ms > 50 ms
    const cmp = comparePolicyDirectories(baseDir, candDir, {
      minRunsForPromote: 10,
      resamples: 200,
      allowLegacyBaseline: true,
    });
    assert.equal(cmp.baselineManifestStatus, 'legacy_historical_dev');
    assert.equal(cmp.candidate.latencyMs.p95, 55);
    assert.equal(cmp.latencyGatePassed, false);
    assert.equal(cmp.verdict, 'REJECT');
    assert.ok(cmp.reasons.some(r => /P95=55 ms > 50 ms/.test(r)));

    // 4) Candidate missing manifest is ALWAYS rejected even with allowLegacyBaseline: true
    const candNoManifest = join(root, 'cand-no-manifest');
    writeSyntheticDir(candNoManifest, candRuns, { includeManifest: false });
    assert.throws(
      () => comparePolicyDirectories(baseDir, candNoManifest, { allowLegacyBaseline: true }),
      /INVALID_CANDIDATE_MANIFEST/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

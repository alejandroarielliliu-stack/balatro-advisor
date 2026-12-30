/** Test 6: Determinism (same seed x2 bit-for-bit identical) + 4/8-worker parallel benchmark & val-50 projection. */
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { runSweep } from '../audit/live-policy/run_sweep.mjs';

const watchdog = setTimeout(() => { console.error('WATCHDOG'); process.exit(124); }, 180_000).unref();
const BASE_OUT = 'C:/Users/Aleja/.gemini/antigravity/brain/26db5dc3-2722-4dd4-86fe-3366c0d88d4d/scratch/bench-jackdaw';

const BENCH_SEEDS = [
  'P2NLJM2L', 'A75D4EEN', 'FR26EYGG', 'TRS3AWRB',
  'HO26FL73', 'HO267NM2', 'FDZYJX5H', 'HO26QQTR',
  'HO26NCBZ', 'FJ54AWCB', 'FR268GA8', 'FR26H25Y',
  'FR26AUX1', 'FR26VWQ8', 'FR2691Y2', 'FR26DF9W',
];

function traceDigest(journalPath) {
  const rows = readFileSync(journalPath, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  return rows
    .filter(r => r.type === 'applied' || r.type === 'intent')
    .map(r => r.type === 'intent'
      ? `I:${r.id}:${r.decision?.method}:${JSON.stringify(r.decision?.params ?? {})}`
      : `A:${r.id}:${r.visible?.state}:${r.visible?.ante_num}:${r.visible?.round_num}:${r.visible?.money}:${r.scoreDelta ?? ''}`);
}

async function main() {
  rmSync(BASE_OUT, { recursive: true, force: true });
  try {
    // 1. Determinism check: P2NLJM2L twice
    const detA = resolve(BASE_OUT, 'det-a');
    const detB = resolve(BASE_OUT, 'det-b');
    await runSweep(['--backend', 'jackdaw', '--port', '12418', '--seeds', 'P2NLJM2L', '--output', detA]);
    await runSweep(['--backend', 'jackdaw', '--port', '12419', '--seeds', 'P2NLJM2L', '--output', detB]);
    const traceA = traceDigest(resolve(detA, 'sweep-01-P2NLJM2L', 'journal.jsonl'));
    const traceB = traceDigest(resolve(detB, 'sweep-01-P2NLJM2L', 'journal.jsonl'));
    assert.deepEqual(traceA, traceB, 'Determinism check FAILED: traces differed!');
    console.log(`DETERMINISM PASS: ${traceA.length} trace events bit-for-bit identical.`);

    // 2. 4-worker parallel run (16 seeds)
    const out4 = resolve(BASE_OUT, 'w4-16');
    const t4 = performance.now();
    await runSweep([
      '--backend', 'jackdaw', '--port', '12420', '--workers', '4',
      '--seeds', BENCH_SEEDS.join(','), '--output', out4,
    ]);
    const sec4 = Math.round((performance.now() - t4) / 100) / 10;
    const b4 = JSON.parse(readFileSync(resolve(out4, 'sweep-batch.json'), 'utf8'));
    const err4 = b4.runs.filter(r => r.outcome === 'error').length;

    // 3. 8-worker parallel run (16 seeds)
    const out8 = resolve(BASE_OUT, 'w8-16');
    const t8 = performance.now();
    await runSweep([
      '--backend', 'jackdaw', '--port', '12430', '--workers', '8',
      '--seeds', BENCH_SEEDS.join(','), '--output', out8,
    ]);
    const sec8 = Math.round((performance.now() - t8) / 100) / 10;
    const b8 = JSON.parse(readFileSync(resolve(out8, 'sweep-batch.json'), 'utf8'));
    const err8 = b8.runs.filter(r => r.outcome === 'error').length;

    // Verify 4w and 8w produce identical outcomes across all 16 seeds
    const diffs4v8 = BENCH_SEEDS.filter(s => {
      const r4 = b4.runs.find(r => r.seed === s);
      const r8 = b8.runs.find(r => r.seed === s);
      return !r4 || !r8 || r4.outcome !== r8.outcome || r4.finalAnte !== r8.finalAnte || r4.finalMoney !== r8.finalMoney;
    });

    const summary = {
      determinismEvents: traceA.length,
      w4: { seeds: 16, elapsedSec: sec4, secPerSeed: +(sec4 / 16).toFixed(2), val50ProjectedSec: Math.round(sec4 * 50 / 16), errors: err4, wins: b4.runs.filter(r => r.outcome === 'won').length },
      w8: { seeds: 16, elapsedSec: sec8, secPerSeed: +(sec8 / 16).toFixed(2), val50ProjectedSec: Math.round(sec8 * 50 / 16), errors: err8, wins: b8.runs.filter(r => r.outcome === 'won').length },
      diffs4v8,
    };
    console.log('\n=== BENCHMARK & CONCURRENCY REPORT ===');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    clearTimeout(watchdog);
  }
}

await main();

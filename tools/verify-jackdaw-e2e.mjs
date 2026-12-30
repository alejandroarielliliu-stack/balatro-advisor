/** Test 5: End-to-end parity comparing full Advisor-driven sweeps (Jackdaw vs live BalatroBot 01dc2ba logs). */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runSweep } from '../audit/live-policy/run_sweep.mjs';

const watchdog = setTimeout(() => { console.error('WATCHDOG'); process.exit(124); }, 180_000).unref();
const RUNS_ROOT = 'c:/Users/Aleja/balatro-advisor-github/audit/competition/runs';
const OUT_DIR = 'C:/Users/Aleja/.gemini/antigravity/brain/26db5dc3-2722-4dd4-86fe-3366c0d88d4d/scratch/e2e-jackdaw-5';

const SEEDS = [
  { seed: 'P2NLJM2L', live: 'lote1-check-3/sweep-01-P2NLJM2L' },
  { seed: 'A75D4EEN', live: 'lote1-check-3/sweep-02-A75D4EEN' },
  { seed: 'FR26EYGG', live: 'lote1-check-3/sweep-03-FR26EYGG' },
  { seed: 'TRS3AWRB', live: 'lote1-targeted/sweep-04-TRS3AWRB' },
  { seed: 'FR268GA8', live: 'lote2-targeted/sweep-03-FR268GA8' },
];

async function main() {
  rmSync(OUT_DIR, { recursive: true, force: true });
  const t0 = performance.now();
  try {
    await runSweep([
      '--backend', 'jackdaw',
      '--unlock-profile', 'initially_unlocked',
      '--policy', 'utility-b2-dev',
      '--phase-a', 'A2-2b',
      '--port', '12410',
      '--workers', '5',
      '--seeds', SEEDS.map(s => s.seed).join(','),
      '--output', OUT_DIR,
    ]);
    const jdBatch = JSON.parse(readFileSync(resolve(OUT_DIR, 'sweep-batch.json'), 'utf8'));
    const rows = [];
    for (const spec of SEEDS) {
      const jd = jdBatch.runs.find(r => r.seed === spec.seed);
      const live = JSON.parse(readFileSync(resolve(RUNS_ROOT, spec.live, 'sweep-summary.json'), 'utf8'));
      const exactOutcome = jd.outcome === live.outcome && jd.finalAnte === live.finalAnte && jd.finalRound === live.finalRound && jd.finalMoney === live.finalMoney;
      rows.push({
        seed: spec.seed,
        exactOutcome,
        live: { outcome: live.outcome, ante: live.finalAnte, round: live.finalRound, money: live.finalMoney, shops: live.shopConsults, hands: live.handsAuto, sec: live.elapsedSec },
        jackdaw: { outcome: jd.outcome, ante: jd.finalAnte, round: jd.finalRound, money: jd.finalMoney, shops: jd.shopConsults, hands: jd.handsAuto, sec: jd.elapsedSec, anomalies: jd.anomalyCounts },
      });
    }
    const wallSec = Math.round((performance.now() - t0) / 100) / 10;
    const report = { wallSec, exactOutcomes: rows.filter(r => r.exactOutcome).length, total: rows.length, rows };
    writeFileSync(resolve(OUT_DIR, 'e2e-parity.json'), JSON.stringify(report, null, 2));
    console.log('\n=== E2E PARITY REPORT ===');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    clearTimeout(watchdog);
  }
}

await main();

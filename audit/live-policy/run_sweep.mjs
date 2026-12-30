/** One independent process per port and output directory (or parallel Jackdaw workers).
 * node audit/live-policy/run_sweep.mjs --seeds A1,A2 --output <dir> [--port 12347] [--backend balatrobot|jackdaw] [--workers 1] [--unlock-profile initially_unlocked|full_collection] [--resume] */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startJackdawServer } from './jackdaw_server.mjs';
import { controlPrivateGame } from './private_game.mjs';
import { parseSweepArgs, renderSweepReport } from './sweep.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

function stripFlagWithValue(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === flag) { i++; continue; }
    if (a.startsWith(flag + '=')) continue;
    out.push(a);
  }
  return out;
}

function loadRunsSpec(parsed) {
  if (parsed.lote) {
    const lote = JSON.parse(readFileSync(resolve(parsed.lote), 'utf8'));
    return {
      deck: (parsed.deck ?? lote.profile?.deck ?? 'BLUE').toUpperCase(),
      stake: (parsed.stake ?? lote.profile?.stake ?? 'WHITE').toUpperCase(),
      runs: lote.runs.map(r => ({ runId: r.runId, seed: r.seed })),
    };
  }
  return {
    deck: (parsed.deck ?? 'BLUE').toUpperCase(),
    stake: (parsed.stake ?? 'WHITE').toUpperCase(),
    runs: parsed.seeds.split(',').map(s => s.trim()).filter(Boolean)
      .map((seed, i) => ({ runId: `sweep-${String(i + 1).padStart(2, '0')}-${seed}`, seed })),
  };
}

function runChildSweep(sweepArgs) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ['audit/live-policy/sweep.mjs', ...sweepArgs], {
      cwd: REPO,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', rejectRun);
    child.on('exit', code => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`sweep.mjs exited with code ${code}`));
    });
  });
}

async function runJackdawSweep(args, parsed) {
  const workers = Math.max(1, parsed.workers ?? 1);
  if (workers === 1) {
    const server = await startJackdawServer({
      port: parsed.port,
      unlockProfile: parsed.unlockProfile,
      pythonPath: parsed['jackdaw-python'] ?? null,
    });
    try {
      await runChildSweep(args);
    } finally {
      await server.stop();
    }
    return;
  }

  const outDir = resolve(parsed.output);
  mkdirSync(outDir, { recursive: true });
  const { deck, stake, runs } = loadRunsSpec(parsed);
  const shardCount = Math.min(workers, runs.length);
  const shards = Array.from({ length: shardCount }, () => []);
  runs.forEach((r, idx) => shards[idx % shardCount].push(r));

  let baseArgs = stripFlagWithValue(args, '--workers');
  baseArgs = stripFlagWithValue(baseArgs, '--port');
  baseArgs = stripFlagWithValue(baseArgs, '--output');
  baseArgs = stripFlagWithValue(baseArgs, '--seeds');
  baseArgs = stripFlagWithValue(baseArgs, '--lote');

  const startedAt = new Date().toISOString();
  const servers = [];
  const t0 = Date.now();
  try {
    const tasks = shards.map(async (shardRuns, wIdx) => {
      const wPort = parsed.port + wIdx;
      const wDir = resolve(outDir, `w${wIdx + 1}`);
      mkdirSync(wDir, { recursive: true });
      const lotePath = resolve(wDir, 'shard-lote.json');
      writeFileSync(lotePath, JSON.stringify({ profile: { deck, stake }, runs: shardRuns }, null, 2) + '\n');
      const server = await startJackdawServer({
        port: wPort,
        unlockProfile: parsed.unlockProfile,
        pythonPath: parsed['jackdaw-python'] ?? null,
      });
      servers.push(server);
      try {
        await runChildSweep([
          ...baseArgs,
          '--port', String(wPort),
          '--output', wDir,
          '--lote', lotePath,
        ]);
      } finally {
        await server.stop();
      }
      return JSON.parse(readFileSync(resolve(wDir, 'sweep-batch.json'), 'utf8'));
    });

    const batches = await Promise.all(tasks);
    const byRunId = new Map();
    for (const b of batches) {
      for (const r of b.runs ?? []) byRunId.set(r.runId, r);
    }
    const mergedRuns = runs.map(r => byRunId.get(r.runId)).filter(Boolean);
    const merged = {
      startedAt,
      deck,
      stake,
      port: parsed.port,
      backend: 'jackdaw',
      workers: shardCount,
      elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
      version: batches[0]?.version,
      runs: mergedRuns,
    };
    writeFileSync(resolve(outDir, 'sweep-batch.json'), JSON.stringify(merged, null, 2) + '\n');
    writeFileSync(resolve(outDir, 'sweep-report.md'), renderSweepReport(merged));
    console.log(JSON.stringify({
      backend: 'jackdaw',
      workers: shardCount,
      elapsedSec: merged.elapsedSec,
      total: mergedRuns.length,
      won: mergedRuns.filter(r => r.outcome === 'won').length,
      report: resolve(outDir, 'sweep-report.md'),
    }, null, 2));
  } finally {
    await Promise.all(servers.map(s => s.stop()));
  }
}

export function runSweep(args, control = controlPrivateGame, run = execFileSync) {
  const parsed = parseSweepArgs(args);
  if (parsed.backend === 'jackdaw') {
    return runJackdawSweep(args, parsed);
  }
  const { port } = parsed;
  // Si otro proceso ya ocupa el puerto, no reiniciar su partida ni detenerlo.
  const owner = ['-RunId', randomUUID()];
  const options = { cwd: REPO, stdio: 'inherit', windowsHide: true };
  control('start', port, owner, options);
  try {
    run(process.execPath, ['audit/live-policy/sweep.mjs', ...args], options);
  } finally {
    control('stop', port, owner, options);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runSweep(process.argv.slice(2));
}

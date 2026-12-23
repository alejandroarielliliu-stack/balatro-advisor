/** Fidelity & calibration gate for `sim-run.mjs` against real BalatroBot `train_cal` traces.
 *
 * Evaluates:
 * 1. 1-blind calibration `K(y)` (from `BLIND_SELECT` before each played blind):
 *    Brier, LogLoss, ECE, cashout MAE ($), mean unused hands, and P1-2A.1 first-action match rate.
 * 2. Multi-ante calibration (K worlds per seed from A1 and A4 prefixes, parallelized across workers):
 *    |Delta WR| <= 6 pp, |Delta Mean Ante| <= 0.35, A4-A7 shop action distribution, and ms/trajectory.
 *
 * Usage:
 *   node audit/training/shadow22/eval-fidelity.mjs --runs audit/training/runs/tr23-cal-20-a2 [--worlds 10] [--workers 4] */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { BOSS_CATALOG } from '../../../dist/src/catalog/bosses.js';
import { adaptLiveState } from '../../live-policy/advice.mjs';
import { chooseHandWithExternalTiming } from '../../live-policy/round-adapter.mjs';
import { createRoundBeliefTracker } from '../../live-policy/round-belief.mjs';
import { isTrueVictoryState } from '../../live-policy/sweep.mjs';
import {
  createFreshSimWorld,
  createInProcessAdvisor,
  hydrateSimWorldFromSnapshot,
  simulateRun,
} from './sim-run.mjs';

function findRunDirs(rootDir) {
  const dirs = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = resolve(dir, name);
      if (!statSync(p).isDirectory()) continue;
      if (name.startsWith('sweep-')) dirs.push(p);
      else walk(p);
    }
  };
  walk(rootDir);
  return dirs.sort();
}

function loadRunTrace(runDir) {
  const summary = JSON.parse(readFileSync(resolve(runDir, 'sweep-summary.json'), 'utf8'));
  const rows = readFileSync(resolve(runDir, 'journal.jsonl'), 'utf8')
    .split(/\r?\n/u)
    .filter(Boolean)
    .map(line => JSON.parse(line));
  return { runDir, summary, rows };
}

function clampProb(p) {
  return Math.max(1e-6, Math.min(1 - 1e-6, p));
}

function calibrationMetrics(pairs) {
  const n = pairs.length;
  if (!n) return { n: 0, brier: null, logLoss: null, ece: null, meanPred: null, meanObs: null };
  let brier = 0;
  let logLoss = 0;
  let sumP = 0;
  let sumY = 0;
  const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, y: 0 }));
  for (const { p, y } of pairs) {
    const pc = clampProb(p);
    brier += (p - y) ** 2;
    logLoss += -(y * Math.log(pc) + (1 - y) * Math.log(1 - pc));
    sumP += p;
    sumY += y;
    const bIdx = Math.min(9, Math.floor(p * 10));
    bins[bIdx].n++;
    bins[bIdx].p += p;
    bins[bIdx].y += y;
  }
  let ece = 0;
  for (const b of bins) {
    if (b.n > 0) ece += (b.n / n) * Math.abs(b.p / b.n - b.y / b.n);
  }
  return {
    n,
    brier: +(brier / n).toFixed(4),
    logLoss: +(logLoss / n).toFixed(4),
    ece: +ece.toFixed(4),
    meanPred: +(sumP / n).toFixed(4),
    meanObs: +(sumY / n).toFixed(4),
  };
}

function normalizeDist(counts) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return {};
  return Object.fromEntries(
    Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => [k, +(v / total).toFixed(4)]),
  );
}

/** Extract real 1-blind episodes, A4 prefix snapshots, and A4-A7 real shop action distribution from traces. */
function extractRealBenchmarks(traces) {
  const blindEpisodes = [];
  const a4Prefixes = [];
  const realShopA47 = {};
  const realRuns = [];

  for (const { summary, rows } of traces) {
    if (summary.outcome === 'error' || summary.outcome === 'aborted') continue;
    const won = summary.outcome === 'won';
    const realAnteOfficial = won ? 9 : Math.min(8, Number(summary.finalAnte ?? 1));
    const realAnteCapped = won ? 8 : Math.min(8, Number(summary.finalAnte ?? 1));
    realRuns.push({
      seed: summary.seed,
      won,
      finalAnteOfficial: realAnteOfficial,
      finalAnteCapped: realAnteCapped,
      deathsEarly: !won && realAnteCapped <= 3 ? 1 : 0,
    });

    let curAnte = 1;
    let foundA4 = false;
    const seenBossesSet = new Set();
    let sawGrosMichelOwned = false;
    let grosMichelExtinctAtA4 = false;
    const appliedById = new Map();
    const intents = [];
    for (const r of rows) {
      if (r.type === 'applied') {
        appliedById.set(r.id, r);
        curAnte = r.visible?.ante_num ?? curAnte;
        const bName = String(r.visible?.blinds?.boss?.name ?? '').toLowerCase();
        const bDef = BOSS_CATALOG.find(b => b.nameEn.toLowerCase() === bName);
        if (bDef && !foundA4) seenBossesSet.add(bDef.id);
        const curJKeys = (r.visible?.jokers?.cards ?? []).map(j => j?.key);
        if (!foundA4 && curJKeys.includes('j_gros_michel')) sawGrosMichelOwned = true;
        if (!foundA4 && r.visible?.state === 'BLIND_SELECT' && r.visible?.ante_num === 4 && r.visible?.blinds?.small?.status === 'SELECT') {
          foundA4 = true;
          grosMichelExtinctAtA4 = sawGrosMichelOwned && !curJKeys.includes('j_gros_michel');
          a4Prefixes.push({
            seed: summary.seed,
            visible: r.visible,
            tracker: r.tracker,
            seenBossIds: [...seenBossesSet],
            grosMichelExtinct: grosMichelExtinctAtA4,
            realWon: won,
            realFinalAnteOfficial: realAnteOfficial,
            realFinalAnteCapped: realAnteCapped,
          });
        }
      } else if (r.type === 'intent') {
        intents.push(r);
      } else if (r.type === 'shop_advice' && !r.blockedBy) {
        const kind = r.action?.kind ?? 'unavailable';
        if (curAnte >= 4 && curAnte <= 7) {
          realShopA47[kind] = (realShopA47[kind] ?? 0) + 1;
        }
      }
    }

    for (let i = 0; i < intents.length; i++) {
      const it = intents[i];
      if (it.visible?.state !== 'BLIND_SELECT' || it.decision?.method !== 'select') continue;
      let realWonBlind = null;
      let realHandsLeft = null;
      let realCashoutEarned = null;
      let firstPlayIntent = null;
      for (let j = i + 1; j < intents.length; j++) {
        const nxt = intents[j];
        if (!firstPlayIntent && nxt.visible?.state === 'SELECTING_HAND' && (nxt.decision?.method === 'play' || nxt.decision?.method === 'discard')) {
          firstPlayIntent = nxt;
        }
        const aft = appliedById.get(nxt.id);
        if (nxt.visible?.state === 'ROUND_EVAL' && nxt.decision?.method === 'cash_out') {
          realWonBlind = true;
          realHandsLeft = nxt.visible.round?.hands_left ?? 0;
          if (aft && Number.isFinite(aft.visible?.money) && Number.isFinite(nxt.visible?.money)) {
            realCashoutEarned = aft.visible.money - nxt.visible.money;
          }
          break;
        }
        if (aft?.visible?.state === 'GAME_OVER') {
          realWonBlind = false;
          realHandsLeft = 0;
          realCashoutEarned = 0;
          break;
        }
        if (isTrueVictoryState(aft?.visible)) {
          realWonBlind = true;
          realHandsLeft = nxt.visible?.round?.hands_left ?? 0;
          realCashoutEarned = null;
          break;
        }
        if (nxt.visible?.state === 'SHOP' || nxt.visible?.state === 'BLIND_SELECT') break;
      }
      if (realWonBlind !== null) {
        blindEpisodes.push({
          seed: summary.seed,
          ante: it.visible.ante_num,
          roundNum: it.visible.round_num,
          visible: it.visible,
          tracker: it.tracker,
          firstPlayIntent,
          realWonBlind,
          realHandsLeft,
          realCashoutEarned,
        });
      }
    }
  }

  return { realRuns, blindEpisodes, a4Prefixes, realShopA47 };
}

async function runWorkerTasks(tasks, workerCount) {
  if (workerCount <= 1 || tasks.length <= 1) {
    return executeTaskBatch(tasks);
  }
  const nWorkers = Math.min(workerCount, tasks.length);
  const shards = Array.from({ length: nWorkers }, () => []);
  for (let i = 0; i < tasks.length; i++) shards[i % nWorkers].push(tasks[i]);
  const selfPath = fileURLToPath(import.meta.url);
  const results = await Promise.all(
    shards.map(batch => new Promise((resolveDone, rejectDone) => {
      const w = new Worker(selfPath, { workerData: { batch } });
      let resolved = false;
      w.once('message', msg => {
        resolved = true;
        void w.terminate();
        resolveDone(msg);
      });
      w.once('error', err => {
        void w.terminate();
        rejectDone(err);
      });
      w.once('exit', code => {
        if (!resolved) rejectDone(new Error(`Worker salió con código ${code}`));
      });
    })),
  );
  return results.flat();
}

async function executeTaskBatch(batch) {
  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  const out = [];
  try {
    for (const task of batch) {
      if (task.kind === 'blind') {
        let winsK = 0;
        let validK = 0;
        let simCashSum = 0;
        let simCashN = 0;
        let simHLeftSum = 0;
        let simErrors = 0;
        for (let k = 0; k < task.blindSamples; k++) {
          try {
            const w = hydrateSimWorldFromSnapshot({
              visible: task.ep.visible,
              tracker: task.ep.tracker,
              worldKey: `ky:${task.ep.seed}:a${task.ep.ante}r${task.ep.roundNum}:w${k}`,
              unlockProfile: 'initially_unlocked',
            });
            const res = await simulateRun({
              world: w,
              advisor,
              tracker: task.ep.tracker,
              stopAfterSingleBlind: true,
              maxActions: 80,
            });
            validK++;
            if (res.lastBlindResult?.won) {
              winsK++;
              simHLeftSum += res.lastBlindResult.handsLeft ?? 0;
              if (!res.lastBlindResult.goalReached && Number.isFinite(res.lastBlindResult.cashoutEarned)) {
                simCashSum += res.lastBlindResult.cashoutEarned;
                simCashN++;
              }
            }
          } catch {
            simErrors++;
          }
        }
        out.push({
          kind: 'blind',
          realWonBlind: task.ep.realWonBlind,
          realCashoutEarned: task.ep.realCashoutEarned,
          realHandsLeft: task.ep.realHandsLeft,
          winsK,
          validK,
          simCashSum,
          simCashN,
          simHLeftSum,
          simErrors,
        });
      } else if (task.kind === 'a1') {
        try {
          const w = createFreshSimWorld({ worldKey: task.worldKey, unlockProfile: 'initially_unlocked' });
          const res = await simulateRun({ world: w, advisor, maxActions: 600 });
          out.push({
            kind: 'a1',
            ok: true,
            outcome: res.outcome,
            won: res.won,
            finalAnte: res.finalAnte,
            elapsedMs: res.elapsedMs,
            orphanSells: res.swaps.orphanSells,
            a47: res.shopActionCounts.a47,
          });
        } catch (err) {
          out.push({ kind: 'a1', ok: false, error: String(err?.message ?? err), worldKey: task.worldKey });
        }
      } else if (task.kind === 'a4') {
        try {
          const w = hydrateSimWorldFromSnapshot({
            visible: task.visible,
            tracker: task.tracker,
            worldKey: task.worldKey,
            unlockProfile: 'initially_unlocked',
            seenBossIds: task.seenBossIds,
            grosMichelExtinct: task.grosMichelExtinct,
          });
          const res = await simulateRun({ world: w, advisor, tracker: task.tracker, maxActions: 450 });
          out.push({
            kind: 'a4',
            ok: true,
            outcome: res.outcome,
            won: res.won,
            finalAnte: res.finalAnte,
            elapsedMs: res.elapsedMs,
          });
        } catch (err) {
          out.push({ kind: 'a4', ok: false, error: String(err?.message ?? err), worldKey: task.worldKey });
        }
      }
    }
  } finally {
    await advisor.close();
  }
  return out;
}

if (!isMainThread && workerData?.batch) {
  const res = await executeTaskBatch(workerData.batch);
  parentPort.postMessage(res);
}

export async function evaluateFidelity({ runsDir, worldsPerSeed = 10, blindSamples = 8, workers = 4 } = {}) {
  const startedWall = performance.now();
  const runDirs = findRunDirs(runsDir);
  const traces = runDirs.map(loadRunTrace);
  const { realRuns, blindEpisodes, a4Prefixes, realShopA47 } = extractRealBenchmarks(traces);

  // Check P1-2A.1 exact first-action parity on sampled blinds (fast main-thread loop)
  const stride = Math.max(1, Math.floor(blindEpisodes.length / 80));
  const sampledBlinds = blindEpisodes.filter((_, idx) => idx % stride === 0);
  let p1Match = 0;
  let p1Total = 0;
  for (const ep of sampledBlinds) {
    if (!ep.firstPlayIntent) continue;
    try {
      const vis = ep.firstPlayIntent.visible;
      const trk = ep.firstPlayIntent.tracker;
      const rb = createRoundBeliefTracker();
      rb.observeBetweenRound(ep.visible, ep.tracker);
      rb.confirmAction({ actionId: 1, beforeVisible: ep.visible, decision: { method: 'select' }, afterVisible: vis, tracker: trk });
      let adapted = null;
      try { adapted = adaptLiveState(vis, trk); } catch { /* fallback */ }
      const { result: ch } = chooseHandWithExternalTiming(vis, adapted, undefined, rb.getDrawBelief(), rb.getJokerBelief());
      p1Total++;
      const sameMethod = ch.method === ep.firstPlayIntent.decision.method;
      const sameCards = JSON.stringify([...(ch.params?.cards ?? [])].sort((a, b) => a - b))
        === JSON.stringify([...(ep.firstPlayIntent.decision.params?.cards ?? [])].sort((a, b) => a - b));
      if (sameMethod && sameCards) p1Match++;
    } catch { /* skip */ }
  }

  // Build unified parallel task queue across 1-blind K(y), A1 multi-ante, and A4 multi-ante
  const tasks = [];
  for (const ep of sampledBlinds) {
    tasks.push({
      kind: 'blind',
      blindSamples,
      ep: {
        seed: ep.seed,
        ante: ep.ante,
        roundNum: ep.roundNum,
        visible: ep.visible,
        tracker: ep.tracker,
        realWonBlind: ep.realWonBlind,
        realHandsLeft: ep.realHandsLeft,
        realCashoutEarned: ep.realCashoutEarned,
      },
    });
  }
  for (let sIdx = 0; sIdx < realRuns.length; sIdx++) {
    for (let k = 0; k < worldsPerSeed; k++) {
      tasks.push({ kind: 'a1', worldKey: `a1:${realRuns[sIdx].seed}:w${k}` });
    }
  }
  for (const pref of a4Prefixes) {
    for (let k = 0; k < worldsPerSeed; k++) {
      tasks.push({
        kind: 'a4',
        worldKey: `a4:${pref.seed}:w${k}`,
        visible: pref.visible,
        tracker: pref.tracker,
        seenBossIds: pref.seenBossIds,
        grosMichelExtinct: pref.grosMichelExtinct,
      });
    }
  }

  const results = await runWorkerTasks(tasks, workers);

  // Aggregate results
  const kPairs = [];
  let cashoutAbsErrSum = 0;
  let cashoutCount = 0;
  let realHandsLeftSum = 0;
  let simHandsLeftSum = 0;
  let handsLeftCount = 0;
  let blindSimErrors = 0;

  let a1Wins = 0;
  let a1Valid = 0;
  let a1Errors = 0;
  let a1Aborted = 0;
  let a1Orphans = 0;
  let a1AnteOfficialSum = 0;
  let a1AnteCappedSum = 0;
  let a1EarlyDeaths = 0;
  let a1MsSum = 0;
  const simShopA47 = {};

  let a4Valid = 0;
  let a4Errors = 0;
  let a4Aborted = 0;
  let a4Wins = 0;
  let a4AnteOfficialSum = 0;
  let a4MsSum = 0;

  for (const r of results) {
    if (r.kind === 'blind') {
      blindSimErrors += r.simErrors;
      if (r.validK > 0) {
        kPairs.push({ p: r.winsK / r.validK, y: r.realWonBlind ? 1 : 0 });
        if (r.realWonBlind && r.simCashN > 0 && Number.isFinite(r.realCashoutEarned)) {
          cashoutAbsErrSum += Math.abs(r.simCashSum / r.simCashN - r.realCashoutEarned);
          cashoutCount++;
        }
        if (r.realWonBlind && r.winsK > 0 && Number.isFinite(r.realHandsLeft)) {
          realHandsLeftSum += r.realHandsLeft;
          simHandsLeftSum += r.simHLeftSum / r.winsK;
          handsLeftCount++;
        }
      }
    } else if (r.kind === 'a1') {
      if (!r.ok) {
        a1Errors++;
        console.error(`A1_SIM_ERR ${r.worldKey}: ${r.error}`);
        continue;
      }
      if (r.outcome === 'aborted') a1Aborted++;
      a1Valid++;
      if (r.won) a1Wins++;
      a1AnteOfficialSum += r.won ? 9 : Math.min(8, r.finalAnte);
      a1AnteCappedSum += Math.min(8, r.finalAnte);
      if (!r.won && r.finalAnte <= 3) a1EarlyDeaths++;
      a1MsSum += r.elapsedMs;
      a1Orphans += r.orphanSells;
      for (const [act, cnt] of Object.entries(r.a47)) {
        simShopA47[act] = (simShopA47[act] ?? 0) + cnt;
      }
    } else if (r.kind === 'a4') {
      if (!r.ok) {
        a4Errors++;
        console.error(`A4_SIM_ERR ${r.worldKey}: ${r.error}`);
        continue;
      }
      if (r.outcome === 'aborted') a4Aborted++;
      a4Valid++;
      if (r.won) a4Wins++;
      a4AnteOfficialSum += r.won ? 9 : Math.min(8, r.finalAnte);
      a4MsSum += r.elapsedMs;
    }
  }

  const realWr = realRuns.length ? realRuns.filter(r => r.won).length / realRuns.length : 0;
  const realAnteOfficialMean = realRuns.length ? realRuns.reduce((s, r) => s + r.finalAnteOfficial, 0) / realRuns.length : 0;
  const realAnteCappedMean = realRuns.length ? realRuns.reduce((s, r) => s + r.finalAnteCapped, 0) / realRuns.length : 0;
  const realEarlyDeaths = realRuns.reduce((s, r) => s + r.deathsEarly, 0);

  const simA1Wr = a1Valid ? a1Wins / a1Valid : 0;
  const simA1AnteOfficialMean = a1Valid ? a1AnteOfficialSum / a1Valid : 0;
  const simA1AnteCappedMean = a1Valid ? a1AnteCappedSum / a1Valid : 0;
  const deltaWrPp = +((simA1Wr - realWr) * 100).toFixed(2);
  const deltaAnteOfficial = +(simA1AnteOfficialMean - realAnteOfficialMean).toFixed(3);
  const deltaAnteCapped = +(simA1AnteCappedMean - realAnteCappedMean).toFixed(3);

  const a4RealWins = a4Prefixes.filter(p => p.realWon).length;
  const a4RealWr = a4Prefixes.length ? a4RealWins / a4Prefixes.length : null;
  const a4RealAnteOfficialMean = a4Prefixes.length
    ? a4Prefixes.reduce((s, p) => s + p.realFinalAnteOfficial, 0) / a4Prefixes.length
    : null;
  const a4SimWr = a4Valid ? a4Wins / a4Valid : null;
  const a4SimAnteOfficialMean = a4Valid ? a4AnteOfficialSum / a4Valid : null;

  return {
    workersUsed: workers,
    wallElapsedSec: +((performance.now() - startedWall) / 1000).toFixed(1),
    realTrainCal: {
      validRuns: realRuns.length,
      wins: realRuns.filter(r => r.won).length,
      wrPct: +(realWr * 100).toFixed(2),
      meanAnte: +realAnteOfficialMean.toFixed(3),
      meanAnteCapped8: +realAnteCappedMean.toFixed(3),
      deathsA1A3: realEarlyDeaths,
      deathsA1A3RatePct: +((100 * realEarlyDeaths) / Math.max(1, realRuns.length)).toFixed(2),
    },
    oneBlindCalibrationK: {
      ...calibrationMetrics(kPairs),
      blindEpisodesTotal: blindEpisodes.length,
      blindEpisodesEvaluated: sampledBlinds.length,
      worldsPerBlind: blindSamples,
      cashoutMaeDollars: cashoutCount ? +(cashoutAbsErrSum / cashoutCount).toFixed(2) : null,
      cashoutSamples: cashoutCount,
      meanHandsLeftReal: handsLeftCount ? +(realHandsLeftSum / handsLeftCount).toFixed(2) : null,
      meanHandsLeftSim: handsLeftCount ? +(simHandsLeftSum / handsLeftCount).toFixed(2) : null,
      p1FirstActionMatch: p1Total ? `${p1Match}/${p1Total} (${((100 * p1Match) / p1Total).toFixed(1)}%)` : null,
      simErrors: blindSimErrors,
    },
    multiAnteFromA1: {
      trajectories: a1Valid,
      errors: a1Errors,
      aborted: a1Aborted,
      orphanSells: a1Orphans,
      wins: a1Wins,
      wrPct: +(simA1Wr * 100).toFixed(2),
      meanAnte: +simA1AnteOfficialMean.toFixed(3),
      meanAnteCapped8: +simA1AnteCappedMean.toFixed(3),
      deathsA1A3RatePct: +((100 * a1EarlyDeaths) / Math.max(1, a1Valid)).toFixed(2),
      deltaWrPp,
      deltaAnte: deltaAnteOfficial,
      deltaAnteCapped8: deltaAnteCapped,
      gateWrPass: Math.abs(deltaWrPp) <= 6.0,
      gateAntePass: Math.abs(deltaAnteOfficial) <= 0.35,
      meanMsPerTrajectory: a1Valid ? +(a1MsSum / a1Valid).toFixed(1) : null,
    },
    multiAnteFromA4: {
      prefixes: a4Prefixes.length,
      trajectories: a4Valid,
      errors: a4Errors,
      aborted: a4Aborted,
      realWrPct: a4RealWr !== null ? +(a4RealWr * 100).toFixed(2) : null,
      simWrPct: a4SimWr !== null ? +(a4SimWr * 100).toFixed(2) : null,
      deltaWrPp: a4RealWr !== null && a4SimWr !== null ? +((a4SimWr - a4RealWr) * 100).toFixed(2) : null,
      realMeanAnte: a4RealAnteOfficialMean !== null ? +a4RealAnteOfficialMean.toFixed(3) : null,
      simMeanAnte: a4SimAnteOfficialMean !== null ? +a4SimAnteOfficialMean.toFixed(3) : null,
      deltaAnte: a4RealAnteOfficialMean !== null && a4SimAnteOfficialMean !== null ? +(a4SimAnteOfficialMean - a4RealAnteOfficialMean).toFixed(3) : null,
      meanMsPerTrajectory: a4Valid ? +(a4MsSum / a4Valid).toFixed(1) : null,
    },
    shopActionsA47: {
      real: normalizeDist(realShopA47),
      sim: normalizeDist(simShopA47),
    },
  };
}

if (isMainThread && process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      runs: { type: 'string' },
      worlds: { type: 'string' },
      'blind-worlds': { type: 'string' },
      workers: { type: 'string' },
    },
  });
  if (!values.runs) throw new Error('Uso: node audit/training/shadow22/eval-fidelity.mjs --runs <dir> [--worlds 10] [--blind-worlds 8] [--workers 4]');
  const defaultWorkers = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));
  const report = await evaluateFidelity({
    runsDir: resolve(values.runs),
    worldsPerSeed: values.worlds ? Number(values.worlds) : 10,
    blindSamples: values['blind-worlds'] ? Number(values['blind-worlds']) : 8,
    workers: values.workers ? Number(values.workers) : defaultWorkers,
  });
  console.log(JSON.stringify(report, null, 2));
}

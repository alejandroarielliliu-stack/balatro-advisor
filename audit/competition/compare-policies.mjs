/** Paired statistical competition harness for comparing two Balatro Advisor policy runs
 * over identical seed splits in pure Node.js (zero Python / external dependencies).
 *
 * Computes:
 * - Paired Ante delta with deterministic 10,000-resample 95% bootstrap CI
 * - Paired exact two-sided McNemar test on Ante 8 victories
 * - Early-death rate (Antes 1-3), timeouts (incomplete_calc), errors, and shop latency P50/P95
 * - Explicit PROMOTE / REJECT / INCONCLUSIVE verdict (respecting exam-100 seal policy). */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_SPLITS_PATH, loadSeedSplits, resolveSeedSplit } from '../decision-bank/seed-splits.mjs';
import { isTrueVictoryState } from '../live-policy/sweep.mjs';

export const XMULT_JOKERS = new Set([
  'j_joker_stencil', 'j_stencil', 'j_loyalty_card', 'j_steel_joker', 'j_blackboard',
  'j_constellation', 'j_cavendish', 'j_card_sharp', 'j_madness', 'j_vampire', 'j_hologram',
  'j_baron', 'j_obelisk', 'j_photograph', 'j_lucky_cat', 'j_baseball', 'j_ancient', 'j_ramen',
  'j_campfire', 'j_acrobat', 'j_throwback', 'j_bloodstone', 'j_glass', 'j_flower_pot', 'j_idol',
  'j_seeing_double', 'j_hit_the_road', 'j_duo', 'j_trio', 'j_family', 'j_order', 'j_tribe',
  'j_drivers_license', 'j_canio', 'j_triboulet', 'j_yorick',
]);

export const BOSS_WALL_OX_ACORN_NAMES = new Set(['The Wall', 'The Ox', 'Amber Acorn']);

export const RANDOM_SCORING_JOKERS = new Set(['j_misprint', 'j_bloodstone']);
export const SCORE_MISMATCH_REL_THRESHOLD = 0.15;

export const DEFEAT_AUTOPSY_TAGS = [
  'VERDANT_LEAF_UNSOLD',
  'SLOT_LOCK_5_5',
  'LOW_XMULT',
  'CASH_HOARDING',
  'ORACLE_GAP',
  'BOSS_WALL_OX_ACORN',
  'EARLY_A1_A3',
  'SCORE_MISMATCH',
];

function isHiddenItem(item) {
  if (!item) return false;
  if (Array.isArray(item.state)) return item.state.includes('HIDDEN');
  return Boolean(item.state?.hidden);
}

function isDebuffedItem(item) {
  if (!item) return false;
  if (Array.isArray(item.state)) return item.state.includes('DEBUFF');
  return Boolean(item.state?.debuff);
}

function isLuckyCard(card) {
  if (!card) return false;
  const enh = String(card.modifier?.enhancement ?? '').toUpperCase();
  if (enh === 'LUCKY') return true;
  return /\bLucky\b/i.test(String(card.label ?? ''));
}

function activeBlindName(vis) {
  const cur = vis ? Object.values(vis.blinds ?? {}).find(b => b?.status === 'CURRENT') : null;
  return cur?.name ?? null;
}

/** Detect deterministic score discrepancies >15% excluding pure RNG (Misprint, Bloodstone, Lucky) and hidden/Flint hands. */
export function detectScoreMismatch(intentRow, appliedRow, seed = '?') {
  const decision = intentRow?.decision;
  const vis = intentRow?.visible;
  if (!decision || decision.method !== 'play' || !vis) return null;
  if (decision.mode && decision.mode !== 'pilot-efhiii' && decision.mode !== 'visible-score') return null;
  const predicted = Number(decision.best?.score);
  const actual = Number(appliedRow?.scoreDelta);
  if (!Number.isFinite(predicted) || !Number.isFinite(actual) || predicted <= 0 || actual <= 0) return null;

  const blindName = activeBlindName(vis);
  if (blindName === 'The Flint') return null;

  const jokers = vis.jokers?.cards ?? [];
  if (jokers.some(isHiddenItem)) return null;
  const activeJokerKeys = jokers.filter(j => !isDebuffedItem(j)).map(j => j?.key).filter(Boolean);
  if (activeJokerKeys.some(k => RANDOM_SCORING_JOKERS.has(k))) return null;

  const handCards = vis.hand?.cards ?? [];
  if (handCards.some(isHiddenItem)) return null;
  const playedIndices = Array.isArray(decision.params?.cards) ? decision.params.cards : [];
  for (const idx of playedIndices) {
    const c = handCards[idx];
    if (c && !isDebuffedItem(c) && isLuckyCard(c)) return null;
  }

  const relErr = Math.abs(predicted - actual) / actual;
  if (relErr <= SCORE_MISMATCH_REL_THRESHOLD) return null;

  return {
    seed,
    stepId: appliedRow?.id ?? intentRow?.id ?? null,
    ante: Number(vis.ante_num ?? 0),
    round: Number(vis.round_num ?? 0),
    blindName,
    handType: decision.best?.hand ?? '?',
    predicted,
    actual,
    relErr: round(relErr, 4),
    jokers: jokers.map(j => j?.key ?? '?'),
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

function round(value, digits = 4) {
  return Number(value.toFixed(digits));
}

/** Deterministic paired bootstrap 95% CI for the mean of `deltas`. */
export function pairedBootstrapMeanCi(deltas, resamples = 10_000, prngSeed = 20261220) {
  const n = deltas.length;
  if (n === 0) return { mean: 0, median: 0, ci95: [0, 0] };
  const mean = deltas.reduce((s, x) => s + x, 0) / n;
  const sortedRaw = [...deltas].sort((a, b) => a - b);
  const median = n % 2 ? sortedRaw[(n - 1) / 2] : (sortedRaw[n / 2 - 1] + sortedRaw[n / 2]) / 2;
  const rand = mulberry32(prngSeed);
  const means = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += deltas[Math.floor(rand() * n)];
    means[r] = sum / n;
  }
  means.sort();
  const lo = means[Math.floor(0.025 * (resamples - 1))];
  const hi = means[Math.floor(0.975 * (resamples - 1))];
  return { mean: round(mean, 4), median: round(median, 4), ci95: [round(lo, 4), round(hi, 4)] };
}

/** Exact two-sided McNemar test on discordant paired binary outcomes:
 * `b` = baseline won & candidate lost; `c` = baseline lost & candidate won. */
export function exactMcNemarTest(b, c) {
  const n = b + c;
  if (n === 0) return { discordantBaselineOnly: 0, discordantCandidateOnly: 0, pValue: 1 };
  const kMax = Math.min(b, c);
  // Compute log(C(n, k)) via log-factorials to stay exact and overflow-free for large n.
  const logFact = new Float64Array(n + 1);
  for (let i = 2; i <= n; i++) logFact[i] = logFact[i - 1] + Math.log(i);
  const logHalfN = n * Math.log(0.5);
  let tail = 0;
  for (let k = 0; k <= kMax; k++) {
    const logProb = logFact[n] - logFact[k] - logFact[n - k] + logHalfN;
    tail += Math.exp(logProb);
  }
  const pValue = Math.min(1, 2 * tail);
  return {
    discordantBaselineOnly: b,
    discordantCandidateOnly: c,
    pValue: round(pValue, 6),
  };
}

/** Inspect a run's journal once to extract shop latencies, ground-truth Ante 8 victory state,
 * and deterministic defeat-autopsy signals (last fast-mc win rate, pre-Acorn jokers, sell actions). */
export function inspectRunJournal(runDir) {
  const journalPath = resolve(runDir, 'journal.jsonl');
  if (!existsSync(journalPath)) {
    return {
      latencies: [],
      hasApplied: false,
      sawTrueWin: false,
      lastVisible: null,
      lastShopFastMcWin: null,
      lastKnownJokers: null,
      lastKnownJokerLimit: null,
      soldInFatalBlind: false,
      scoreMismatches: [],
    };
  }
  const latencies = [];
  let hasApplied = false;
  let sawTrueWin = false;
  let lastVisible = null;
  let lastShopFastMcWin = null;
  let lastKnownJokers = null;
  let lastKnownJokerLimit = null;
  const soldRounds = new Set();
  const pendingPlays = new Map();
  const scoreMismatches = [];
  let sessionSeed = '?';

  for (const line of readFileSync(journalPath, 'utf8').split(/\r?\n/u)) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.type === 'session' && row.profile?.seed) {
      sessionSeed = String(row.profile.seed);
    } else if (row.type === 'shop_advice') {
      if (Number.isFinite(row.elapsedMs)) latencies.push(row.elapsedMs);
      const wr = row.shadow?.selectiveSim?.baseWinRate;
      if (Number.isFinite(wr)) lastShopFastMcWin = wr;
    } else if (row.type === 'intent' && row.visible) {
      if (row.decision?.method === 'sell') {
        soldRounds.add(`${row.visible.ante_num}:${row.visible.round_num}`);
      } else if (row.decision?.method === 'play' && row.id !== undefined) {
        pendingPlays.set(row.id, row);
      }
    } else if (row.type === 'applied' && row.visible) {
      hasApplied = true;
      lastVisible = row.visible;
      if (isTrueVictoryState(row.visible)) sawTrueWin = true;
      if (pendingPlays.has(row.id)) {
        const intentRow = pendingPlays.get(row.id);
        pendingPlays.delete(row.id);
        const mismatch = detectScoreMismatch(intentRow, row, sessionSeed);
        if (mismatch) scoreMismatches.push(mismatch);
      }
      const cards = row.visible.jokers?.cards;
      if (Array.isArray(cards)) {
        const keys = cards.map(j => j?.key ?? null);
        if (keys.length === 0 || keys.some(Boolean)) {
          lastKnownJokers = keys;
          if (Number.isFinite(row.visible.jokers?.limit)) lastKnownJokerLimit = row.visible.jokers.limit;
        }
      }
    }
  }
  const soldInFatalBlind = Boolean(lastVisible && soldRounds.has(`${lastVisible.ante_num}:${lastVisible.round_num}`));
  return {
    latencies,
    hasApplied,
    sawTrueWin,
    lastVisible,
    lastShopFastMcWin,
    lastKnownJokers,
    lastKnownJokerLimit,
    soldInFatalBlind,
    scoreMismatches,
  };
}

/** Normalize a sweep run's victory status so GAME_OVER at Ante <= 8 (even with BalatroBot visible.won=true)
 * is never counted as an official victory, while preserving `rawVisibleWon` for traceability. */
export function reconcileRunOutcome(run, journalInfo = null) {
  if (!run) return run;
  const lastVis = journalInfo?.hasApplied ? journalInfo.lastVisible : null;
  const rawOutcome = run.rawOutcome ?? run.outcome;
  const rawVisibleWon = lastVis
    ? Boolean(lastVis.won)
    : (typeof run.rawVisibleWon === 'boolean' ? run.rawVisibleWon : rawOutcome === 'won');
  const finalState = lastVis?.state ?? run.finalState ?? null;
  const finalAnte = Number(run.finalAnte ?? lastVis?.ante_num ?? 0);
  const finalChips = Number.isFinite(run.finalChips)
    ? run.finalChips
    : (Number.isFinite(lastVis?.round?.chips) ? lastVis.round.chips : null);
  const curBlind = lastVis ? Object.values(lastVis.blinds ?? {}).find(b => b?.status === 'CURRENT') : null;
  const finalTarget = Number.isFinite(run.finalTarget)
    ? run.finalTarget
    : (Number.isFinite(curBlind?.score) ? curBlind.score : null);
  const fatalBlindName = curBlind?.name ?? run.fatalBlindName ?? run.blindName ?? null;

  const visibleJokerKeys = Array.isArray(lastVis?.jokers?.cards)
    ? lastVis.jokers.cards.map(j => j?.key ?? null)
    : null;
  const resolvedJokers = visibleJokerKeys && (visibleJokerKeys.length === 0 || visibleJokerKeys.some(Boolean))
    ? visibleJokerKeys
    : (Array.isArray(journalInfo?.lastKnownJokers)
      ? journalInfo.lastKnownJokers
      : (Array.isArray(run.finalJokers) ? run.finalJokers : []));
  const jokerLimit = Number.isFinite(lastVis?.jokers?.limit)
    ? lastVis.jokers.limit
    : (Number.isFinite(journalInfo?.lastKnownJokerLimit)
      ? journalInfo.lastKnownJokerLimit
      : (Number.isFinite(run.jokerLimit) ? run.jokerLimit : 5));
  const lastFastMcWin = Number.isFinite(journalInfo?.lastShopFastMcWin)
    ? journalInfo.lastShopFastMcWin
    : (Number.isFinite(run.lastFastMcWin) ? run.lastFastMcWin : null);
  const soldInFatalBlind = Boolean(journalInfo?.soldInFatalBlind ?? run.soldInFatalBlind ?? false);
  const scoreMismatches = Array.isArray(journalInfo?.scoreMismatches)
    ? journalInfo.scoreMismatches.map(m => ({ ...m, seed: run.seed ?? m.seed }))
    : (Array.isArray(run.scoreMismatches) ? run.scoreMismatches : []);

  let outcome = run.outcome;
  if (journalInfo?.hasApplied) {
    const trueWon = Boolean(journalInfo.sawTrueWin || isTrueVictoryState(lastVis));
    if (outcome === 'won' && !trueWon) {
      outcome = finalState === 'GAME_OVER' ? 'lost' : 'aborted';
    }
  } else if (outcome === 'won' && finalState === 'GAME_OVER') {
    const failedTarget = Number.isFinite(finalChips) && Number.isFinite(finalTarget) && finalChips < finalTarget;
    if (finalAnte < 9 || failedTarget) {
      outcome = 'lost';
    }
  }

  return {
    ...run,
    outcome,
    won: outcome === 'won',
    rawOutcome,
    rawVisibleWon,
    falseWinCorrected: rawOutcome === 'won' && outcome !== 'won',
    finalJokers: resolvedJokers,
    jokerLimit,
    ...(fatalBlindName !== null ? { fatalBlindName } : {}),
    ...(lastFastMcWin !== null ? { lastFastMcWin } : {}),
    ...(soldInFatalBlind ? { soldInFatalBlind: true } : {}),
    ...(scoreMismatches.length ? { scoreMismatches } : {}),
    ...(finalState !== null ? { finalState } : {}),
    ...(finalChips !== null ? { finalChips } : {}),
    ...(finalTarget !== null ? { finalTarget } : {}),
  };
}

/** Load sweep runs from a directory containing sweep-batch.json and/or per-run sweep-summary.json. */
export function loadPolicyRuns(dirPath) {
  const root = resolve(dirPath);
  const runsBySeed = new Map();
  const latencies = [];

  const batchPath = resolve(root, 'sweep-batch.json');
  if (existsSync(batchPath)) {
    const batch = JSON.parse(readFileSync(batchPath, 'utf8'));
    for (const run of batch.runs ?? []) {
      if (!run?.seed) continue;
      const info = inspectRunJournal(resolve(root, run.runId ?? ''));
      runsBySeed.set(String(run.seed).toUpperCase(), reconcileRunOutcome(run, info));
      latencies.push(...info.latencies);
    }
  } else {
    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === 'sweep-summary.json') {
          const run = JSON.parse(readFileSync(full, 'utf8'));
          if (run?.seed) {
            const info = inspectRunJournal(dir);
            runsBySeed.set(String(run.seed).toUpperCase(), reconcileRunOutcome(run, info));
            latencies.push(...info.latencies);
          }
        }
      }
    };
    walk(root);
  }
  latencies.sort((a, b) => a - b);
  return { dir: root, runsBySeed, latencies };
}

function summarizeGroup(runs, latencies) {
  const n = runs.length;
  const wins = runs.filter(r => r.outcome === 'won').length;
  const rawVisibleWins = runs.filter(r => Boolean(r.rawVisibleWon)).length;
  const falseWinsFiltered = runs.filter(r => Boolean(r.rawVisibleWon) && r.outcome !== 'won').length;
  const errors = runs.filter(r => r.outcome === 'error' || r.outcome === 'aborted').length;
  const earlyDeaths = runs.filter(r => r.outcome === 'lost' && (r.finalAnte ?? 0) <= 3).length;
  const meanAnte = n ? runs.reduce((s, r) => s + (r.finalAnte ?? 0), 0) / n : 0;
  const timeouts = runs.reduce((s, r) => s + (r.anomalyCounts?.incomplete_calc ?? 0), 0);
  const compareStalls = runs.reduce((s, r) => s + (r.anomalyCounts?.compare_stall ?? 0), 0);
  const excessCashHolds = runs.reduce((s, r) => s + (r.anomalyCounts?.excess_cash_hold ?? 0), 0);
  const anteDist = {};
  for (const r of runs) {
    const key = r.outcome === 'won' ? 'won' : `ante_${r.finalAnte ?? 0}`;
    anteDist[key] = (anteDist[key] ?? 0) + 1;
  }
  return {
    runs: n,
    wins,
    winRate: n ? round(wins / n, 4) : 0,
    rawVisibleWins,
    rawVisibleWinRate: n ? round(rawVisibleWins / n, 4) : 0,
    falseWinsFiltered,
    meanAnte: round(meanAnte, 4),
    earlyDeaths,
    earlyDeathRate: n ? round(earlyDeaths / n, 4) : 0,
    errors,
    timeouts,
    compareStalls,
    excessCashHolds,
    latencyMs: latencies.length
      ? { p50: round(percentile(latencies, 50), 1), p95: round(percentile(latencies, 95), 1), samples: latencies.length }
      : null,
    anteDist,
    lossAutopsy: summarizeLossAutopsy(runs),
    scoreMismatches: summarizeScoreMismatches(runs),
  };
}

/** Compare paired policy runs and emit PROMOTE / REJECT / INCONCLUSIVE verdict. */
export function comparePairedRuns(pairs, options = {}) {
  const resamples = options.resamples ?? 10_000;
  const minRunsForPromote = options.minRunsForPromote ?? 20;
  const normalizedPairs = pairs.map(p => ({
    ...p,
    baseline: reconcileRunOutcome(p.baseline),
    candidate: reconcileRunOutcome(p.candidate),
  }));
  const baselineRuns = normalizedPairs.map(p => p.baseline);
  const candidateRuns = normalizedPairs.map(p => p.candidate);
  const baseSummary = summarizeGroup(baselineRuns, options.baselineLatencies ?? []);
  const candSummary = summarizeGroup(candidateRuns, options.candidateLatencies ?? []);

  const anteDeltas = normalizedPairs.map(p => (p.candidate.finalAnte ?? 0) - (p.baseline.finalAnte ?? 0));
  const winDeltas = normalizedPairs.map(p => Number(p.candidate.outcome === 'won') - Number(p.baseline.outcome === 'won'));
  const anteStats = pairedBootstrapMeanCi(anteDeltas, resamples, options.prngSeed ?? 20261220);
  const winStats = pairedBootstrapMeanCi(winDeltas, resamples, (options.prngSeed ?? 20261220) + 1);

  let b = 0, c = 0;
  for (const p of normalizedPairs) {
    const aWon = p.baseline.outcome === 'won';
    const bWon = p.candidate.outcome === 'won';
    if (aWon && !bWon) b++;
    else if (!aWon && bWon) c++;
  }
  const mcnemar = exactMcNemarTest(b, c);

  const errorDelta = candSummary.errors - baseSummary.errors;
  const timeoutDelta = candSummary.timeouts - baseSummary.timeouts;
  const reasons = [];
  let verdict = 'INCONCLUSIVE';

  if (pairs.length === 0) {
    verdict = 'INCONCLUSIVE';
    reasons.push('No hay semillas emparejadas entre ambos directorios.');
  } else if (errorDelta > 0) {
    verdict = 'REJECT';
    reasons.push(`Regresión de estabilidad: +${errorDelta} partidas con error/aborto.`);
  } else if (anteStats.ci95[1] < 0) {
    verdict = 'REJECT';
    reasons.push(`Caída estadísticamente significativa de Ante (IC 95 % [${anteStats.ci95[0]}, ${anteStats.ci95[1]}] < 0).`);
  } else if (winStats.mean < 0 && mcnemar.pValue < 0.05) {
    verdict = 'REJECT';
    reasons.push(`Caída significativa de victorias (McNemar p=${mcnemar.pValue}).`);
  } else if (timeoutDelta > Math.max(2, Math.ceil(pairs.length * 0.05))) {
    verdict = 'REJECT';
    reasons.push(`Regresión de timeouts incomplete_calc (+${timeoutDelta}).`);
  } else if (pairs.length < minRunsForPromote) {
    verdict = 'INCONCLUSIVE';
    reasons.push(`Muestra insuficiente para promover (${pairs.length} < ${minRunsForPromote} semillas emparejadas); ampliar muestra.`);
  } else if (anteStats.ci95[0] > 0) {
    verdict = 'PROMOTE';
    reasons.push(`Mejora significativa de Ante emparejado (+${anteStats.mean}, IC 95 % [${anteStats.ci95[0]}, ${anteStats.ci95[1]}] > 0) sin regresiones de seguridad.`);
  } else if (winStats.mean > 0 && mcnemar.pValue < 0.05 && anteStats.ci95[0] >= 0) {
    verdict = 'PROMOTE';
    reasons.push(`Mejora significativa de tasa de victorias (+${round(winStats.mean * 100, 1)} pp, McNemar p=${mcnemar.pValue}) sin caída de Ante.`);
  } else {
    verdict = 'INCONCLUSIVE';
    reasons.push(`Sin significancia suficiente en ${pairs.length} semillas (ΔAnte=${anteStats.mean}, IC 95 % [${anteStats.ci95[0]}, ${anteStats.ci95[1]}], McNemar p=${mcnemar.pValue}). Ampliar muestra antes de decidir.`);
  }

  return {
    comparedAt: new Date().toISOString(),
    pairedSeeds: pairs.length,
    resamples,
    minRunsForPromote,
    baseline: baseSummary,
    candidate: candSummary,
    paired: {
      anteDelta: anteStats,
      winRateDelta: winStats,
      mcnemar,
      earlyDeathRateDelta: round(candSummary.earlyDeathRate - baseSummary.earlyDeathRate, 4),
      timeoutDelta,
      errorDelta,
    },
    verdict,
    reasons,
    perSeed: normalizedPairs.map(p => ({
      seed: p.seed,
      baselineAnte: p.baseline.finalAnte,
      candidateAnte: p.candidate.finalAnte,
      deltaAnte: (p.candidate.finalAnte ?? 0) - (p.baseline.finalAnte ?? 0),
      baselineOutcome: p.baseline.outcome,
      candidateOutcome: p.candidate.outcome,
      baselineRawVisibleWon: p.baseline.rawVisibleWon,
      candidateRawVisibleWon: p.candidate.rawVisibleWon,
    })),
  };
}

export function comparePolicyDirectories(baselineDir, candidateDir, options = {}) {
  const base = loadPolicyRuns(baselineDir);
  const cand = loadPolicyRuns(candidateDir);
  const sharedSeeds = [...base.runsBySeed.keys()].filter(s => cand.runsBySeed.has(s)).sort();
  const unpairedBaseline = [...base.runsBySeed.keys()].filter(s => !cand.runsBySeed.has(s)).sort();
  const unpairedCandidate = [...cand.runsBySeed.keys()].filter(s => !base.runsBySeed.has(s)).sort();

  const splitsPayload = loadSeedSplits(options.splitsPath ?? DEFAULT_SPLITS_PATH);
  const splitCounts = {};
  for (const seed of sharedSeeds) {
    const sp = resolveSeedSplit(seed, splitsPayload);
    splitCounts[sp] = (splitCounts[sp] ?? 0) + 1;
  }

  const pairs = sharedSeeds.map(seed => ({
    seed,
    baseline: base.runsBySeed.get(seed),
    candidate: cand.runsBySeed.get(seed),
  }));

  const report = comparePairedRuns(pairs, {
    ...options,
    baselineLatencies: base.latencies,
    candidateLatencies: cand.latencies,
  });

  const warnings = [];
  if (unpairedBaseline.length || unpairedCandidate.length) {
    warnings.push(`Semillas no emparejadas omitidas: baseline=${unpairedBaseline.length}, candidate=${unpairedCandidate.length}.`);
  }
  if ((splitCounts.exam ?? 0) > 0 && !options.ackExamSeal) {
    warnings.push('AVISO DE SELLO: esta comparación incluye semillas de exam-100. No reutilizar exam-100 para ajustar políticas iterativamente.');
  }

  return {
    ...report,
    baselineDir: base.dir,
    candidateDir: cand.dir,
    splitCounts,
    unpaired: { baseline: unpairedBaseline, candidate: unpairedCandidate },
    warnings,
  };
}

export function renderComparisonMarkdown(report) {
  const b = report.baseline, c = report.candidate, p = report.paired;
  const lines = [
    `# Competición Emparejada de Políticas — Veredicto: **${report.verdict}**`,
    '',
    `- Semillas emparejadas: **${report.pairedSeeds}** · Splits: \`${JSON.stringify(report.splitCounts ?? {})}\` · Bootstrap: **${report.resamples}** remuestreos`,
    `- Motivo: ${report.reasons.join(' ')}`,
    ...(report.warnings ?? []).map(w => `- ⚠️ ${w}`),
    '',
    '| Métrica | Referencia | Candidata | Diferencia / Test |',
    '|---|---:|---:|---|',
    `| Tasa de victorias | ${b.wins}/${b.runs} (${(b.winRate * 100).toFixed(1)} %) | ${c.wins}/${c.runs} (${(c.winRate * 100).toFixed(1)} %) | Δ ${(p.winRateDelta.mean * 100).toFixed(1)} pp · McNemar p=${p.mcnemar.pValue} |`,
    ...(b.falseWinsFiltered > 0 || c.falseWinsFiltered > 0
      ? [`| Victorias crudas (\`rawVisibleWon\`) | ${b.rawVisibleWins}/${b.runs} (${b.falseWinsFiltered} falsas A8 filtradas) | ${c.rawVisibleWins}/${c.runs} (${c.falseWinsFiltered} falsas A8 filtradas) | Trazabilidad \`BUG-BALATROBOT-A8-WON-FLAG\` |`]
      : []),
    `| Ante promedio | ${b.meanAnte.toFixed(2)} | ${c.meanAnte.toFixed(2)} | Δ **${p.anteDelta.mean >= 0 ? '+' : ''}${p.anteDelta.mean.toFixed(2)}** · IC 95 % [${p.anteDelta.ci95[0]}, ${p.anteDelta.ci95[1]}] |`,
    `| Muertes tempranas (Antes 1–3) | ${b.earlyDeaths} (${(b.earlyDeathRate * 100).toFixed(1)} %) | ${c.earlyDeaths} (${(c.earlyDeathRate * 100).toFixed(1)} %) | Δ ${(p.earlyDeathRateDelta * 100).toFixed(1)} pp |`,
    `| Timeouts \`incomplete_calc\` | ${b.timeouts} | ${c.timeouts} | Δ ${p.timeoutDelta >= 0 ? '+' : ''}${p.timeoutDelta} |`,
    `| Errores / abortos | ${b.errors} | ${c.errors} | Δ ${p.errorDelta >= 0 ? '+' : ''}${p.errorDelta} |`,
  ];
  if ((b.lossAutopsy?.totalLosses ?? 0) > 0 || (c.lossAutopsy?.totalLosses ?? 0) > 0) {
    lines.push('', '## Autopsia automática de derrotas reales', '', '| Etiqueta | Referencia | Candidata | Delta |', '|---|---:|---:|---:|');
    const bT = b.lossAutopsy?.totalLosses ?? 0;
    const cT = c.lossAutopsy?.totalLosses ?? 0;
    lines.push(`| Derrotas reales totales | ${bT} | ${cT} | ${cT - bT >= 0 ? '+' : ''}${cT - bT} |`);
    for (const tag of DEFEAT_AUTOPSY_TAGS) {
      const bv = b.lossAutopsy?.tagCounts?.[tag] ?? 0;
      const cv = c.lossAutopsy?.tagCounts?.[tag] ?? 0;
      const d = cv - bv;
      lines.push(`| \`${tag}\` | ${bv} | ${cv} | ${d >= 0 ? '+' : ''}${d} |`);
    }
  }
  const cMm = c.scoreMismatches;
  if (cMm && cMm.totalHands > 0) {
    lines.push('', `## Vigía \`SCORE_MISMATCH\` candidata (>15 %, excl. Misprint/Bloodstone/Lucky): **${cMm.totalHands}** manos en **${cMm.affectedRuns}** semillas`, '', '| Semilla | Ante / Ciega | Mano | Estimado | Real | Error % | Comodines |', '|---|---|---|---:|---:|---:|---|');
    for (const m of cMm.top.slice(0, 10)) {
      lines.push(`| ${m.seed} | A${m.ante} ${m.blindName ?? '?'} | ${m.handType} | ${m.predicted} | ${m.actual} | ${(m.relErr * 100).toFixed(1)} % | ${m.jokers.join(', ')} |`);
    }
  }
  return lines.join('\n') + '\n';
}

/** Aggregate deterministic SCORE_MISMATCH hands across all runs (wins and losses). */
export function summarizeScoreMismatches(runs) {
  const all = [];
  const seeds = new Set();
  for (const run of runs) {
    const list = Array.isArray(run?.scoreMismatches) ? run.scoreMismatches : [];
    for (const m of list) {
      all.push({ ...m, seed: run.seed ?? m.seed ?? '?' });
      seeds.add(run.seed ?? m.seed ?? '?');
    }
  }
  all.sort((a, b) => (b.relErr - a.relErr) || (Math.abs(b.predicted - b.actual) - Math.abs(a.predicted - a.actual)));
  return {
    totalHands: all.length,
    affectedRuns: seeds.size,
    top: all.slice(0, 20),
  };
}

/** Deterministic multi-label defeat classifier for real (non-error) losses. */
export function classifyDefeat(run) {
  if (!run || run.outcome !== 'lost') return null;
  const finalAnte = Number(run.finalAnte ?? 0);
  const finalMoney = Number(run.finalMoney ?? 0);
  const jokers = Array.isArray(run.finalJokers) ? run.finalJokers : [];
  const jokerCount = jokers.length;
  const jokerLimit = Number.isFinite(run.jokerLimit) && run.jokerLimit > 0 ? run.jokerLimit : 5;
  const xMultCount = jokers.filter(k => XMULT_JOKERS.has(k)).length;
  const blindName = run.fatalBlindName ?? run.blindName ?? null;
  const lastFastMcWin = Number.isFinite(run.lastFastMcWin) ? run.lastFastMcWin : null;
  const scorePct = Number.isFinite(run.finalChips) && Number.isFinite(run.finalTarget) && run.finalTarget > 0
    ? round((run.finalChips / run.finalTarget) * 100, 1)
    : null;

  const tags = [];
  if (blindName === 'Verdant Leaf' && !run.soldInFatalBlind) tags.push('VERDANT_LEAF_UNSOLD');
  if (finalAnte >= 1 && finalAnte <= 3) tags.push('EARLY_A1_A3');
  if (finalAnte >= 4 && jokerCount >= jokerLimit && xMultCount <= 1) tags.push('SLOT_LOCK_5_5');
  if (finalAnte >= 4 && xMultCount <= 1) tags.push('LOW_XMULT');
  if (finalMoney >= 30) tags.push('CASH_HOARDING');
  if (lastFastMcWin !== null && lastFastMcWin >= 0.70) tags.push('ORACLE_GAP');
  if (blindName && BOSS_WALL_OX_ACORN_NAMES.has(blindName)) tags.push('BOSS_WALL_OX_ACORN');
  if (Array.isArray(run.scoreMismatches) && run.scoreMismatches.length > 0) tags.push('SCORE_MISMATCH');

  return {
    seed: run.seed ?? '?',
    finalAnte,
    blindName,
    scorePct,
    finalMoney,
    jokerCount,
    jokerLimit,
    xMultCount,
    lastFastMcWin,
    tags,
  };
}

/** Aggregate deterministic defeat tags across a set of reconciled sweep runs. */
export function summarizeLossAutopsy(runs) {
  const tagCounts = Object.fromEntries(DEFEAT_AUTOPSY_TAGS.map(t => [t, 0]));
  const tagSeeds = Object.fromEntries(DEFEAT_AUTOPSY_TAGS.map(t => [t, []]));
  const byAnte = {};
  const defeats = [];
  let untagged = 0;

  for (const run of runs) {
    const classified = classifyDefeat(run);
    if (!classified) continue;
    defeats.push(classified);
    const aKey = `A${classified.finalAnte}`;
    byAnte[aKey] = (byAnte[aKey] ?? 0) + 1;
    if (classified.tags.length === 0) untagged++;
    for (const tag of classified.tags) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
      tagSeeds[tag].push(classified.seed);
    }
  }
  defeats.sort((a, b) => (a.finalAnte - b.finalAnte) || String(a.seed).localeCompare(String(b.seed)));
  const sortedByAnte = Object.fromEntries(
    Object.entries(byAnte).sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1))),
  );
  return {
    totalLosses: defeats.length,
    midLateLosses: defeats.filter(d => d.finalAnte >= 4).length,
    untagged,
    byAnte: sortedByAnte,
    tagCounts,
    tagSeeds,
    defeats,
  };
}

/** Run standalone automatic loss autopsy on a single sweep directory. */
export function autopsyPolicyDirectory(dirPath) {
  const loaded = loadPolicyRuns(dirPath);
  const runs = [...loaded.runsBySeed.values()].sort((a, b) => String(a.seed).localeCompare(String(b.seed)));
  const summary = summarizeGroup(runs, loaded.latencies);
  return {
    dir: loaded.dir,
    ...summary,
  };
}

export function renderAutopsyMarkdown(report) {
  const a = report.lossAutopsy;
  const lines = [
    `# Autopsia Automática de Derrotas — \`${report.dir}\``,
    '',
    `- Partidas: **${report.runs}** · Victorias reales: **${report.wins}/${report.runs - report.errors}** (crudas: ${report.rawVisibleWins}, falsas A8 filtradas: ${report.falseWinsFiltered}) · Derrotas reales: **${a.totalLosses}** (Ante 4–8: **${a.midLateLosses}**) · Errores: **${report.errors}**`,
    `- Distribución por Ante: \`${JSON.stringify(a.byAnte)}\``,
    '',
    '| Etiqueta | Conteo | % derrotas | Semillas |',
    '|---|---:|---:|---|',
  ];
  for (const tag of DEFEAT_AUTOPSY_TAGS) {
    const n = a.tagCounts[tag] ?? 0;
    const pct = a.totalLosses ? ((n / a.totalLosses) * 100).toFixed(1) : '0.0';
    lines.push(`| \`${tag}\` | ${n} | ${pct} % | ${(a.tagSeeds[tag] ?? []).join(', ') || '—'} |`);
  }
  const mm = report.scoreMismatches;
  if (mm && mm.totalHands > 0) {
    lines.push('', `## Vigía \`SCORE_MISMATCH\` (>15 %, excl. Misprint/Bloodstone/Lucky): **${mm.totalHands}** manos en **${mm.affectedRuns}** semillas`, '', '| Semilla | Ante / Ciega | Mano | Estimado | Real | Error % | Comodines |', '|---|---|---|---:|---:|---:|---|');
    for (const m of mm.top.slice(0, 15)) {
      lines.push(`| ${m.seed} | A${m.ante} ${m.blindName ?? '?'} | ${m.handType} | ${m.predicted} | ${m.actual} | ${(m.relErr * 100).toFixed(1)} % | ${m.jokers.join(', ')} |`);
    }
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      autopsy: { type: 'string' },
      output: { type: 'string' },
      'min-runs': { type: 'string' },
      resamples: { type: 'string' },
      'ack-exam-seal': { type: 'boolean' },
    },
  });
  if (values.autopsy) {
    const report = autopsyPolicyDirectory(values.autopsy);
    if (values.output) {
      const outDir = resolve(values.output);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(resolve(outDir, 'autopsy.json'), JSON.stringify(report, null, 2) + '\n');
      writeFileSync(resolve(outDir, 'autopsy.md'), renderAutopsyMarkdown(report));
    }
    console.log(renderAutopsyMarkdown(report));
  } else {
    if (!values.baseline || !values.candidate) {
      throw new Error('Uso: node audit/competition/compare-policies.mjs (--baseline <dirA> --candidate <dirB> | --autopsy <dir>) [--output <dir>] [--min-runs 20] [--resamples 10000]');
    }
    const report = comparePolicyDirectories(values.baseline, values.candidate, {
      minRunsForPromote: values['min-runs'] ? Number(values['min-runs']) : 20,
      resamples: values.resamples ? Number(values.resamples) : 10_000,
      ackExamSeal: Boolean(values['ack-exam-seal']),
    });
    if (values.output) {
      const outDir = resolve(values.output);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(resolve(outDir, 'comparison.json'), JSON.stringify(report, null, 2) + '\n');
      writeFileSync(resolve(outDir, 'comparison.md'), renderComparisonMarkdown(report));
    }
    console.log(renderComparisonMarkdown(report));
  }
}

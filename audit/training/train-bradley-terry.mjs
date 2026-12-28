/** Pure-TypeScript/Node.js regularized Bradley-Terry pairwise preference trainer (Phase 2.1).
 *
 * Guarantees:
 * - Zero Python / external ML dependencies; zero training-serving skew (imports exact
 *   dist/src/advisor/{candidate-generator,strategic-features,utility-policy}.js).
 * - Trains strictly on `split === 'train'` ex-ante cases + H2-validated TeacherPreference JSONL.
 * - Seed-grouped cross-validation (`teacher-train` vs `teacher-val`) using opaque seedHash
 *   ONLY for grouping (NEVER reads outcome columns like finalAnte/won!).
 * - Strictly convex L2 MAP objective anchored to `UTILITY_MODEL_V2_0_SEED` prior so rare
 *   safety guards remain intact while frequent strategic features calibrate cleanly to data.
 * - Exports synchronized audit JSON + typed ~3 KB browser-ready TS module. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { FEATURE_SCHEMA_VERSION } from '../../dist/src/advisor/decision-contract.js';
import { generateShopCandidates } from '../../dist/src/advisor/candidate-generator.js';
import { UTILITY_MODEL_V2_0_SEED } from '../../dist/src/advisor/models/utility-v2.0-seed.js';
import { UTILITY_MODEL_V2_1_BT } from '../../dist/src/advisor/models/utility-v2.1-bt.js';
import { estimatePartialRunScore } from '../../dist/src/advisor/partial-score-proxy.js';
import { runSelectiveShopSimulation } from '../../dist/src/advisor/selective-sim.js';
import { projectEconomicHorizon } from '../../dist/src/advisor/shop-fallback.js';
import { extractStrategicFeatures } from '../../dist/src/advisor/strategic-features.js';
import { assessShopShadow, scoreFeatureVector } from '../../dist/src/advisor/utility-policy.js';
import { predictStateValue } from '../../dist/src/advisor/value-estimator.js';
import {
  assignB2SeedFolds,
  B2_ACTIVE_FEATURE_KEYS,
  B2_FROZEN_FEATURE_KEYS,
  B2_REGIMES,
  buildB2CrnPairs,
  buildB2PriorVector,
  loadAndExtractB2TrainCorpus,
  normalizeB2PairsPerSeed,
} from './b2-pairs.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_CASES = resolve(REPO, 'audit', 'decision-bank', 'data', 'cases.jsonl');
const DEFAULT_OUTCOMES = resolve(REPO, 'audit', 'decision-bank', 'data', 'outcomes.jsonl');
const DEFAULT_PREFS = [
  resolve(REPO, 'audit', 'training', 'data', 'tier1-preferences.jsonl'),
  resolve(REPO, 'audit', 'training', 'data', 'teacher.jsonl'),
];
const DEFAULT_MODEL_JSON = resolve(REPO, 'audit', 'training', 'models', 'utility-v2.1-bt.json');
const DEFAULT_MODEL_TS = resolve(REPO, 'src', 'advisor', 'models', 'utility-v2.1-bt.ts');
const DEFAULT_B2_MODEL_JSON = resolve(REPO, 'audit', 'training', 'models', 'utility-b2-bt.json');
const DEFAULT_B2_MODEL_TS = resolve(REPO, 'src', 'advisor', 'models', 'utility-b2-bt.ts');

const REGIMES = ['survival', 'growth', 'endgame'];
const CONFIDENCE_WEIGHT = { high: 1.0, medium: 0.6, low: 0 };
const BASE_FEATURE_KEYS = Object.keys(UTILITY_MODEL_V2_0_SEED.regimes.growth.weights);
const VALUE_FEATURE_KEYS = ['deltaValueSurvive3R', 'deltaValueExpectedAnte'];
const ALL_FEATURE_KEYS = [...BASE_FEATURE_KEYS, ...VALUE_FEATURE_KEYS];

function featureKeysFor(includeValueFeatures) {
  return includeValueFeatures ? ALL_FEATURE_KEYS : BASE_FEATURE_KEYS;
}

const sha = str => createHash('sha256').update(str).digest('hex');

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

function log1pExp(z) {
  if (z > 30) return z;
  if (z < -30) return Math.exp(z);
  return Math.log1p(Math.exp(z));
}

function featureArray(vec, featureKeys) {
  return featureKeys.map(k => vec.values[k] ?? 0);
}

function priorArray(priorModel, regime, featureKeys) {
  return featureKeys.map(k => priorModel.regimes[regime].weights[k] ?? 0);
}

/** Deterministic seed-grouped train/val split (ensures 0 seed overlap across folds). */
export function splitSeedsGrouped(seedHashes, valRatio = 0.22) {
  const unique = [...new Set(seedHashes)].sort();
  if (unique.length < 2) return { trainSeeds: new Set(unique), valSeeds: new Set() };
  // Hash-sort deterministically so validation seeds mix across lotes without manual cherry-picking.
  const ordered = unique
    .map(s => ({ s, h: sha(`cv-fold-v1:${s}`) }))
    .sort((a, b) => a.h.localeCompare(b.h))
    .map(x => x.s);
  const valCount = Math.max(1, Math.min(ordered.length - 1, Math.round(ordered.length * valRatio)));
  return {
    valSeeds: new Set(ordered.slice(0, valCount)),
    trainSeeds: new Set(ordered.slice(valCount)),
  };
}

/** Deterministic seed-grouped K-fold assignment (0 seed overlap across folds). */
export function assignBtSeedFolds(seedHashes, numFolds = 5) {
  const unique = [...new Set(seedHashes)].sort();
  const k = Math.max(2, Math.min(numFolds, unique.length));
  const ordered = unique
    .map(s => ({ s, h: sha(`bt-cv-fold-v2:${s}`) }))
    .sort((a, b) => a.h.localeCompare(b.h))
    .map(x => x.s);
  const foldOf = new Map();
  for (let i = 0; i < ordered.length; i++) foldOf.set(ordered[i], i % k);
  return { foldOf, numFolds: k };
}

/** Causal sign bounds for Bradley-Terry weights so small-sample noise cannot invert
 * core cost/survival/value directions (preserves strict convexity under projection). */
const BT_WEIGHT_BOUNDS = Object.freeze({
  deltaSimWinRate: [0, Infinity],
  deltaValueSurvive3R: [0, Infinity],
  deltaValueExpectedAnte: [0, Infinity],
  closesNextBlindGap: [0, Infinity],
  closesBossGap: [0, Infinity],
  rerollCostPenalty: [-Infinity, -0.15],
  interestLostNorm: [-Infinity, 0],
  sellsUnknownCounterScaler: [-Infinity, -1.5],
  sellsAstronomerWithFreeOffers: [-Infinity, -1.5],
});

/** Solve strictly convex L2-MAP Bradley-Terry for one regime via Projected Armijo GD. */
export function fitRegimeWeights(pairs, priorW, lambda, maxIter = 400, featureKeys = null) {
  const d = priorW.length;
  const w = Float64Array.from(priorW);
  if (!pairs.length) return { weights: w, trainLoss: 0, iters: 0 };

  const project = vec => {
    if (!featureKeys) return;
    for (let k = 0; k < d; k++) {
      const b = BT_WEIGHT_BOUNDS[featureKeys[k]];
      if (!b) continue;
      if (vec[k] < b[0]) vec[k] = b[0];
      else if (vec[k] > b[1]) vec[k] = b[1];
    }
  };
  project(w);

  let totalWeight = 0;
  for (const p of pairs) totalWeight += p.weight;
  if (totalWeight <= 0) return { weights: w, trainLoss: 0, iters: 0 };

  const evalObjGrad = vec => {
    let loss = 0;
    const grad = new Float64Array(d);
    for (const p of pairs) {
      let dot = 0;
      const diff = p.diff;
      for (let k = 0; k < d; k++) {
        if (diff[k] !== 0) dot += vec[k] * diff[k];
      }
      const nw = p.weight / totalWeight;
      loss += nw * log1pExp(-dot);
      const err = -nw * sigmoid(-dot);
      for (let k = 0; k < d; k++) {
        if (diff[k] !== 0) grad[k] += err * diff[k];
      }
    }
    for (let k = 0; k < d; k++) {
      const delta = vec[k] - priorW[k];
      loss += 0.5 * lambda * delta * delta;
      grad[k] += lambda * delta;
    }
    return { loss, grad };
  };

  let { loss, grad } = evalObjGrad(w);
  let step = 1.0;
  let iter = 0;

  for (; iter < maxIter; iter++) {
    let accepted = false;
    let curStep = Math.min(4.0, step * 1.5);
    const trial = new Float64Array(d);
    for (let ls = 0; ls < 25; ls++) {
      for (let k = 0; k < d; k++) trial[k] = w[k] - curStep * grad[k];
      project(trial);
      let dirDot = 0;
      let moveSq = 0;
      for (let k = 0; k < d; k++) {
        const diff = trial[k] - w[k];
        dirDot += grad[k] * diff;
        moveSq += diff * diff;
      }
      if (Math.sqrt(moveSq) < 1e-8) break;
      const next = evalObjGrad(trial);
      if (next.loss <= loss + 1e-4 * dirDot) {
        w.set(trial);
        loss = next.loss;
        grad = next.grad;
        step = curStep;
        accepted = true;
        break;
      }
      curStep *= 0.5;
    }
    if (!accepted) break;
  }

  return { weights: w, trainLoss: Number(loss.toFixed(6)), iters: iter };
}

/** Build a UtilityModelArtifact from per-regime weight vectors and holdThresholds. */
function assembleModelArtifact(weightsByRegime, thresholdsByRegime, meta, featureKeys = BASE_FEATURE_KEYS) {
  const regimes = {};
  for (const r of REGIMES) {
    const vec = weightsByRegime[r];
    const weights = {};
    for (let k = 0; k < featureKeys.length; k++) {
      weights[featureKeys[k]] = Number(vec[k].toFixed(4));
    }
    regimes[r] = {
      weights,
      bias: 0,
      holdThreshold: Number((thresholdsByRegime[r] ?? UTILITY_MODEL_V2_0_SEED.regimes[r].holdThreshold).toFixed(3)),
    };
  }
  return {
    modelVersion: meta.modelVersion ?? 'utility-v2.1-bt',
    featureSchema: FEATURE_SCHEMA_VERSION,
    trainedAt: new Date().toISOString(),
    trainingCorpusHash: meta.trainingCorpusHash,
    regimes,
    metrics: {
      valTeacherTop1: meta.valTeacherTop1 ?? 0,
      val50MeanAnteDelta: 0,
      val50AnteCi95: [0, 0],
      val50WinRate: 0,
    },
  };
}

/** Evaluate Top-1 Agreement, NDCG@3, and pairwise accuracy of a model on labeled examples. */
export function evaluateModelOnExamples(examples, model) {
  if (!examples.length) {
    return { count: 0, top1Agreement: 0, ndcg3: 0, pairwiseAcc: 0, avgLogLoss: 0 };
  }
  let top1Hits = 0, ndcgSum = 0, pairCorrect = 0, pairTotal = 0, lossSum = 0;
  for (const ex of examples) {
    const threshold = model.regimes[ex.regime].holdThreshold;
    const scored = ex.candidates.map(item => ({
      actionId: item.actionId,
      isHold: item.isHold,
      score: scoreFeatureVector(item.features, model),
    }));
    const hold = scored.find(s => s.isHold);
    const holdScore = hold?.score ?? 0;
    const sorted = [...scored].sort((a, b) => b.score - a.score);
    const bestNonHold = sorted.find(s => !s.isHold);
    const predicted = bestNonHold && (bestNonHold.score - holdScore) >= threshold
      ? bestNonHold.actionId
      : (hold ? hold.actionId : sorted[0].actionId);

    const target = ex.rankedActionIds[0];
    if (predicted === target) top1Hits++;

    // NDCG@3 with graded relevance (rank 0 -> rel 3, rank 1 -> rel 1, rank 2 -> rel 0.5).
    const relOf = id => {
      const idx = ex.rankedActionIds.indexOf(id);
      if (idx === 0) return 3;
      if (idx === 1) return 1;
      if (idx === 2) return 0.5;
      return 0;
    };
    const effectiveOrder = [predicted, ...sorted.map(s => s.actionId).filter(id => id !== predicted)];
    let dcg = 0;
    for (let i = 0; i < Math.min(3, effectiveOrder.length); i++) {
      dcg += relOf(effectiveOrder[i]) / Math.log2(i + 2);
    }
    const idealRels = ex.rankedActionIds.slice(0, 3).map((_, idx) => idx === 0 ? 3 : idx === 1 ? 1 : 0.5);
    let idcg = 0;
    for (let i = 0; i < idealRels.length; i++) idcg += idealRels[i] / Math.log2(i + 2);
    ndcgSum += idcg > 0 ? dcg / idcg : 1;

    const scoreMap = new Map(scored.map(s => [s.actionId, s.score]));
    const sTop = scoreMap.get(target);
    if (sTop !== undefined) {
      for (const altId of ex.rankedActionIds.slice(1)) {
        const sAlt = scoreMap.get(altId);
        if (sAlt === undefined) continue;
        pairTotal++;
        if (sTop > sAlt) pairCorrect++;
        lossSum += log1pExp(-(sTop - sAlt));
      }
    }
  }
  return {
    count: examples.length,
    top1Agreement: Number((top1Hits / examples.length).toFixed(4)),
    ndcg3: Number((ndcgSum / examples.length).toFixed(4)),
    pairwiseAcc: pairTotal ? Number((pairCorrect / pairTotal).toFixed(4)) : 0,
    avgLogLoss: pairTotal ? Number((lossSum / pairTotal).toFixed(4)) : 0,
  };
}

/** Convert labeled shop examples into weighted feature-difference pairs per regime. */
export function buildTrainingPairs(examples, featureKeys = BASE_FEATURE_KEYS) {
  const byRegime = { survival: [], growth: [], endgame: [] };
  let totalPairs = 0;

  for (const ex of examples) {
    const alpha = CONFIDENCE_WEIGHT[ex.confidence] ?? 0;
    if (alpha <= 0) continue;
    const featById = new Map(ex.candidates.map(c => [c.actionId, featureArray(c.features, featureKeys)]));
    const ranked = ex.rankedActionIds.filter(id => featById.has(id));
    if (ranked.length < 2) continue;

    const pushPair = (winId, loseId, weight) => {
      const a = featById.get(winId);
      const b = featById.get(loseId);
      if (!a || !b || weight <= 0) return;
      const diff = new Float64Array(featureKeys.length);
      let nonZero = false;
      for (let k = 0; k < featureKeys.length; k++) {
        diff[k] = a[k] - b[k];
        if (Math.abs(diff[k]) > 1e-9) nonZero = true;
      }
      if (!nonZero) return;
      byRegime[ex.regime].push({ diff, weight });
      totalPairs++;
    };

    const top = ranked[0];
    const norm = Math.sqrt(Math.max(1, ranked.length - 1));
    // Primary pairs: preferred action beats every explicit lower-ranked alternative.
    for (let j = 1; j < ranked.length; j++) {
      pushPair(top, ranked[j], (alpha * (ex.sourceWeight ?? 1)) / norm);
    }
    // Secondary ordering pairs from explicit teacher rankings (e.g. rank 1 > rank 2).
    if (ex.isExplicitTeacher && ranked.length >= 3) {
      pushPair(ranked[1], ranked[2], (0.35 * alpha * (ex.sourceWeight ?? 1)) / norm);
    }
    // Mild margin against unranked remaining legal offers in the same shop,
    // normalized BY ACTION KIND so 15 full-slot swap combinations cannot dominate negative gradient.
    const rankedSet = new Set(ranked);
    const others = ex.candidates.filter(c => !rankedSet.has(c.actionId));
    if (others.length) {
      const byKind = new Map();
      for (const c of others) {
        const k = c.kind ?? c.actionId.split(':')[0];
        if (!byKind.has(k)) byKind.set(k, []);
        byKind.get(k).push(c.actionId);
      }
      const perKindW = (0.25 * alpha * (ex.sourceWeight ?? 1)) / byKind.size;
      for (const ids of byKind.values()) {
        const softW = perKindW / ids.length;
        for (const otherId of ids) pushPair(top, otherId, softW);
      }
    }
  }
  return { byRegime, totalPairs };
}

function renderTsModelFile(artifact, exportName = 'UTILITY_MODEL_V2_1_BT') {
  return [
    `import {FEATURE_SCHEMA_VERSION} from '../decision-contract.js';`,
    `import type {UtilityModelArtifact} from '../decision-contract.js';`,
    '',
    `/** Offline-trained L2-MAP Bradley-Terry utility model (${artifact.modelVersion}).`,
    ` * Generated strictly from ex-ante split=train preferences; zero runtime dependencies. */`,
    `export const ${exportName}:UtilityModelArtifact = {`,
    `  ...${JSON.stringify(artifact, null, 2)},`,
    `  featureSchema: FEATURE_SCHEMA_VERSION,`,
    `};`,
    '',
  ].join('\n');
}

export function trainBradleyTerryModel(options = {}) {
  const casesPaths = (options.casesPaths?.length ? options.casesPaths : [options.casesPath ?? DEFAULT_CASES])
    .map(p => resolve(p))
    .filter(p => existsSync(p));
  const outcomesPaths = (options.outcomesPaths?.length ? options.outcomesPaths : [options.outcomesPath ?? DEFAULT_OUTCOMES])
    .map(p => resolve(p))
    .filter(p => existsSync(p));
  const prefPaths = (options.prefPaths ?? DEFAULT_PREFS).map(p => resolve(p)).filter(p => existsSync(p));
  const priorModel = options.priorModel
    ?? (options.priorName === '2.1-bt' ? UTILITY_MODEL_V2_1_BT : UTILITY_MODEL_V2_0_SEED);
  const valueModel = options.valueModel ?? undefined;
  const useSelectiveSim = options.useSelectiveSim === true;
  const featureKeys = featureKeysFor(Boolean(valueModel));
  const lambdas = options.lambdas ?? [0.05, 0.1, 0.25, 0.5];
  const thresholds = options.thresholds ?? [0.15, 0.25, 0.35, 0.45, 0.55];

  // Load ONLY split === 'train' shop cases across all configured train banks.
  const caseById = new Map();
  for (const cPath of casesPaths) {
    for (const line of readFileSync(cPath, 'utf8').split(/\r?\n/u)) {
      if (!line) continue;
      const c = JSON.parse(line);
      if (c.split === 'train' && c.phase === 'shop' && !caseById.has(c.caseId)) {
        caseById.set(c.caseId, c);
      }
    }
  }

  // Read ONLY seedHash from outcomes.jsonl for strict seed-grouped CV (never touch any outcome column!).
  const seedHashByCaseId = new Map();
  for (const oPath of outcomesPaths) {
    for (const line of readFileSync(oPath, 'utf8').split(/\r?\n/u)) {
      if (!line) continue;
      const o = JSON.parse(line);
      if (o.caseId && o.seedHash && !seedHashByCaseId.has(o.caseId)) {
        seedHashByCaseId.set(o.caseId, o.seedHash);
      }
    }
  }

  // Merge preferences (explicit teacher.jsonl overrides tier1 on same caseId).
  const prefByCaseId = new Map();
  const corpusHash = createHash('sha256');
  for (const pPath of prefPaths) {
    const raw = readFileSync(pPath, 'utf8');
    corpusHash.update(raw);
    const isExplicit = /teacher[^/\\]*\.jsonl$/i.test(pPath);
    for (const line of raw.split(/\r?\n/u)) {
      if (!line) continue;
      const pref = JSON.parse(line);
      if (!pref.h2Validated || (CONFIDENCE_WEIGHT[pref.confidence] ?? 0) <= 0) continue;
      if (!caseById.has(pref.caseId)) continue;
      prefByCaseId.set(pref.caseId, {
        ...pref,
        isExplicitTeacher: isExplicit,
        // Give active-selected high-leverage teacher labels 1.5x weight relative to routine Tier-1 states.
        sourceWeight: isExplicit ? 1.5 : 1.0,
      });
    }
  }

  // Precompute exact feature vectors using production extractStrategicFeatures.
  const examples = [];
  let selectiveSimTriggered = 0;
  for (const [caseId, pref] of prefByCaseId) {
    const dc = caseById.get(caseId);
    let simByActionId;
    if (useSelectiveSim) {
      const init = assessShopShadow(dc.state, { model: priorModel, valueModel });
      const simRes = runSelectiveShopSimulation(dc.state, init);
      if (simRes.simByActionId) {
        simByActionId = simRes.simByActionId;
        selectiveSimTriggered++;
      }
    }
    const simHold = simByActionId?.get('hold');
    const packCtx = {
      simulated: Boolean(simHold),
      ...(simHold ? { baseWinRate: simHold.baseWinRate, baseStable: simHold.baseWinRate >= 0.9 } : {}),
    };
    const candidates = generateShopCandidates(dc.state, packCtx);
    if (candidates.length < 2) continue;
    const baseProxy = estimatePartialRunScore(dc.state);
    const moneyNow = dc.state.observed.money.status === 'known' ? dc.state.observed.money.value : 0;
    const baseHorizonCash = projectEconomicHorizon(dc.state, moneyNow, 3, false);
    const baseValue = valueModel
      ? predictStateValue(dc.state, valueModel, { proxy: baseProxy, horizonCash3R: baseHorizonCash })
      : undefined;
    const featItems = candidates.map(cand => ({
      actionId: cand.action.actionId,
      kind: cand.action.kind,
      isHold: cand.action.kind === 'hold',
      features: extractStrategicFeatures(dc.state, cand, {
        baseProxy,
        baseHorizonCash,
        simByActionId,
        valueModel,
        baseValue,
      }),
    }));
    const validRanked = pref.rankedActionIds.filter(id => featItems.some(f => f.actionId === id));
    if (validRanked.length < 2) continue;
    examples.push({
      caseId,
      seedHash: seedHashByCaseId.get(caseId) ?? dc.runId,
      regime: featItems[0].features.regime,
      confidence: pref.confidence,
      isExplicitTeacher: pref.isExplicitTeacher,
      sourceWeight: pref.sourceWeight,
      rankedActionIds: validRanked,
      candidates: featItems,
    });
  }

  if (examples.length === 0) throw new Error('No hay preferencias válidas en split=train para entrenar.');

  // Seed-grouped K-fold OOF cross-validation (evaluates ALL examples out-of-fold with 0 seed overlap!).
  const useKFold = options.useKFold !== false && new Set(examples.map(e => e.seedHash)).size >= 10;
  const { trainSeeds, valSeeds } = splitSeedsGrouped(examples.map(e => e.seedHash), options.valRatio ?? 0.22);
  const { foldOf, numFolds } = assignBtSeedFolds(examples.map(e => e.seedHash), options.numFolds ?? 5);
  const trainEx = examples.filter(e => trainSeeds.has(e.seedHash));
  const valEx = examples.filter(e => valSeeds.has(e.seedHash));

  const seedBaselineVal = evaluateModelOnExamples(useKFold ? examples : valEx, priorModel);
  const seedBaselineAll = evaluateModelOnExamples(examples, priorModel);

  const boundKeys = options.enforceBounds === false ? null : featureKeys;
  const trainPairs = buildTrainingPairs(trainEx, featureKeys);
  let bestLambda = lambdas[0];
  let bestThresholds = Object.fromEntries(REGIMES.map(r => [r, priorModel.regimes[r].holdThreshold]));
  let bestValMetrics = null;

  for (const lambda of lambdas) {
    let valMetrics;
    let tunedThresholds;
    if (useKFold) {
      // Fit K fold models strictly on out-of-fold seeds, then evaluate pooled OOF metrics across all examples.
      const foldModels = [];
      for (let f = 0; f < numFolds; f++) {
        const fTrain = examples.filter(e => foldOf.get(e.seedHash) !== f);
        const fPairs = buildTrainingPairs(fTrain, featureKeys);
        const fWeights = {};
        for (const r of REGIMES) {
          fWeights[r] = fitRegimeWeights(fPairs.byRegime[r], priorArray(priorModel, r, featureKeys), lambda, 400, boundKeys).weights;
        }
        foldModels.push(fWeights);
      }
      const evalOof = thresholdsMap => {
        let top1Hits = 0, ndcgSum = 0, pairCorrect = 0, pairTotal = 0, lossSum = 0, count = 0;
        for (let f = 0; f < numFolds; f++) {
          const fVal = examples.filter(e => foldOf.get(e.seedHash) === f);
          if (!fVal.length) continue;
          const m = assembleModelArtifact(foldModels[f], thresholdsMap, { trainingCorpusHash: 'cv' }, featureKeys);
          const ev = evaluateModelOnExamples(fVal, m);
          top1Hits += Math.round(ev.top1Agreement * ev.count);
          ndcgSum += ev.ndcg3 * ev.count;
          count += ev.count;
          // Recompute exact pair count & logLoss contribution.
          for (const ex of fVal) {
            const scored = ex.candidates.map(item => [item.actionId, scoreFeatureVector(item.features, m)]);
            const sm = new Map(scored);
            const sTop = sm.get(ex.rankedActionIds[0]);
            if (sTop === undefined) continue;
            for (const altId of ex.rankedActionIds.slice(1)) {
              const sAlt = sm.get(altId);
              if (sAlt === undefined) continue;
              pairTotal++;
              if (sTop > sAlt) pairCorrect++;
              lossSum += log1pExp(-(sTop - sAlt));
            }
          }
        }
        return {
          count,
          top1Agreement: count ? Number((top1Hits / count).toFixed(4)) : 0,
          ndcg3: count ? Number((ndcgSum / count).toFixed(4)) : 0,
          pairwiseAcc: pairTotal ? Number((pairCorrect / pairTotal).toFixed(4)) : 0,
          avgLogLoss: pairTotal ? Number((lossSum / pairTotal).toFixed(4)) : 0,
        };
      };
      tunedThresholds = {};
      for (const r of REGIMES) {
        let bestT = priorModel.regimes[r].holdThreshold;
        let bestS = -1;
        for (const t of thresholds) {
          const candT = { ...Object.fromEntries(REGIMES.map(rr => [rr, priorModel.regimes[rr].holdThreshold])), ...tunedThresholds, [r]: t };
          const ev = evalOof(candT);
          const s = ev.top1Agreement * 2 + ev.ndcg3;
          if (s > bestS) { bestS = s; bestT = t; }
        }
        tunedThresholds[r] = bestT;
      }
      valMetrics = evalOof(tunedThresholds);
    } else {
      const weightsByRegime = {};
      for (const r of REGIMES) {
        const fit = fitRegimeWeights(trainPairs.byRegime[r], priorArray(priorModel, r, featureKeys), lambda, 400, boundKeys);
        weightsByRegime[r] = fit.weights;
      }
      tunedThresholds = {};
      for (const r of REGIMES) {
        const rVal = valEx.filter(e => e.regime === r);
        if (!rVal.length) {
          tunedThresholds[r] = priorModel.regimes[r].holdThreshold;
          continue;
        }
        let bestT = priorModel.regimes[r].holdThreshold;
        let bestScore = -1;
        for (const t of thresholds) {
          const candModel = assembleModelArtifact(weightsByRegime, { ...tunedThresholds, [r]: t }, { trainingCorpusHash: 'cv' }, featureKeys);
          const m = evaluateModelOnExamples(rVal, candModel);
          const s = m.top1Agreement * 2 + m.ndcg3;
          if (s > bestScore) { bestScore = s; bestT = t; }
        }
        tunedThresholds[r] = bestT;
      }
      const candModel = assembleModelArtifact(weightsByRegime, tunedThresholds, { trainingCorpusHash: 'cv' }, featureKeys);
      valMetrics = evaluateModelOnExamples(valEx, candModel);
    }

    const better = !bestValMetrics
      || valMetrics.top1Agreement > bestValMetrics.top1Agreement + 1e-6
      || (Math.abs(valMetrics.top1Agreement - bestValMetrics.top1Agreement) <= 1e-6
          && valMetrics.ndcg3 > bestValMetrics.ndcg3 + 1e-6)
      || (Math.abs(valMetrics.top1Agreement - bestValMetrics.top1Agreement) <= 1e-6
          && Math.abs(valMetrics.ndcg3 - bestValMetrics.ndcg3) <= 1e-6
          && valMetrics.avgLogLoss < bestValMetrics.avgLogLoss);
    if (better) {
      bestLambda = lambda;
      bestThresholds = tunedThresholds;
      bestValMetrics = valMetrics;
    }
  }

  // Refit final model on ALL train examples with the CV-selected lambda & thresholds.
  const allPairs = buildTrainingPairs(examples, featureKeys);
  const finalWeights = {};
  const fitDiagnostics = {};
  for (const r of REGIMES) {
    const priorW = priorArray(priorModel, r, featureKeys);
    const fit = fitRegimeWeights(allPairs.byRegime[r], priorW, bestLambda, 400, boundKeys);
    finalWeights[r] = fit.weights;
    const shifts = featureKeys.map((feature, k) => ({
      feature,
      prior: Number(priorW[k].toFixed(3)),
      learned: Number(fit.weights[k].toFixed(3)),
      delta: Number((fit.weights[k] - priorW[k]).toFixed(3)),
    })).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    fitDiagnostics[r] = {
      pairs: allPairs.byRegime[r].length,
      trainLoss: fit.trainLoss,
      iters: fit.iters,
      topWeightShifts: shifts.slice(0, 8),
    };
  }

  const artifact = assembleModelArtifact(finalWeights, bestThresholds, {
    modelVersion: options.modelVersion ?? 'utility-v2.1-bt',
    trainingCorpusHash: corpusHash.digest('hex').slice(0, 16),
    valTeacherTop1: bestValMetrics?.top1Agreement ?? 0,
  }, featureKeys);
  const finalAllMetrics = evaluateModelOnExamples(examples, artifact);

  const report = {
    trainedAt: artifact.trainedAt,
    modelVersion: artifact.modelVersion,
    trainingCorpusHash: artifact.trainingCorpusHash,
    selectedLambda: bestLambda,
    selectedHoldThresholds: bestThresholds,
    valueModelVersion: valueModel?.modelVersion ?? null,
    useSelectiveSim,
    selectiveSimTriggered,
    dataset: {
      totalExamples: examples.length,
      explicitTeacherExamples: examples.filter(e => e.isExplicitTeacher).length,
      tier1Examples: examples.filter(e => !e.isExplicitTeacher).length,
      totalPairs: allPairs.totalPairs,
      trainSeeds: trainSeeds.size,
      valSeeds: valSeeds.size,
      trainExamples: trainEx.length,
      valExamples: valEx.length,
    },
    validation: {
      priorSeedOnTeacherVal: seedBaselineVal,
      trainedOnTeacherVal: bestValMetrics,
      priorSeedOnAllTrain: seedBaselineAll,
      trainedOnAllTrain: finalAllMetrics,
    },
    fitDiagnostics,
    artifact,
  };

  if (options.writeArtifacts !== false) {
    const jsonPath = resolve(options.modelJsonPath ?? DEFAULT_MODEL_JSON);
    const tsPath = resolve(options.modelTsPath ?? DEFAULT_MODEL_TS);
    mkdirSync(dirname(jsonPath), { recursive: true });
    mkdirSync(dirname(tsPath), { recursive: true });
    writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
    writeFileSync(tsPath, renderTsModelFile(artifact, options.exportName ?? 'UTILITY_MODEL_V2_1_BT'));
  }

  return report;
}

/* ==================== PR B2.6: Recalibración BT sobre features-b2-5 ==================== */

export const B2_CAUSAL_WEIGHT_BOUNDS = Object.freeze({
  deltaSimWinRate: [0, Infinity],
  simSpareHandRate: [0, Infinity],
  liquidityDeltaNorm: [0, Infinity],
  closesNextBlindGap: [0, Infinity],
  closesBossGap: [0, Infinity],
  deltaProxyLogScore: [0, Infinity],
  deltaProxyLogBoss: [0, Infinity],
  addsMissingBaseMult: [0, Infinity],
  addsMissingChips: [0, Infinity],
  addsActiveXMult: [0, Infinity],
  addsScalingPotential: [0, Infinity],
  isFreeOffer: [0, Infinity],
  voucherPersistentValue: [0, Infinity],
  packEvNetNorm: [0, Infinity],
  packRecommendedSignal: [0, Infinity],
  rerollOverCapValue: [0, Infinity],
  isSwapAction: [-Infinity, 0],
  rerollCostPenalty: [-Infinity, -0.15],
  isStandaloneSell: [-Infinity, 0],
  bossCounterPenalty: [-Infinity, 0],
  isOffBuildPlanet: [-Infinity, 0],
  isPureUtilityEarly: [-Infinity, 0],
  isDecayingLate: [-Infinity, 0],
});

function b2BoundFor(regimeIdx, key) {
  if (key === 'addsEconEngine' && regimeIdx < 2) return [0, Infinity];
  return B2_CAUSAL_WEIGHT_BOUNDS[key] ?? null;
}

function b2PairLogLoss(z, y) {
  return log1pExp(z) - y * z;
}

/** Calibrate 1D positive CRN temperature beta > 0 for the prior theta0 strictly inside a training fold,
 * preserving the prior utility scale (`J`, frozen safety guards, `holdThreshold`) while keeping θ convex. */
export function fitCrnTemperature(pairs, priorVec) {
  if (!pairs.length) return 1.0;
  let wSum = 0;
  const zs = new Float64Array(pairs.length);
  const D = priorVec.length;
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    wSum += p.weight;
    let z = p.dJ ?? 0;
    const diff = p.diff;
    for (let idx = 0; idx < D; idx++) {
      if (diff[idx] !== 0) z += priorVec[idx] * diff[idx];
    }
    zs[i] = z;
  }
  if (wSum <= 0) return 1.0;
  const evalBeta = beta => {
    let loss = 0;
    for (let i = 0; i < pairs.length; i++) {
      loss += (pairs[i].weight / wSum) * b2PairLogLoss(beta * zs[i], pairs[i].y);
    }
    return loss;
  };
  let lo = 0.02;
  let hi = 2.0;
  const gr = (Math.sqrt(5) - 1) / 2;
  for (let iter = 0; iter < 40; iter++) {
    const c = hi - gr * (hi - lo);
    const d = lo + gr * (hi - lo);
    if (evalBeta(c) < evalBeta(d)) hi = d;
    else lo = c;
  }
  return (lo + hi) / 2;
}

/** Fit strictly convex L2-MAP Bradley-Terry across regime-mixed B2.5 vectors in RMS-scaled coordinates,
 * freezing safety guards, collinear twins, and any coordinate active in fewer than `minSeeds` seeds. */
export function fitB2BradleyTerryWeights(trainPairs, priorVec, lambda, options = {}) {
  const beta = options.beta ?? 1.0;
  const minSeeds = options.minSeeds ?? 30;
  const maxIter = options.maxIter ?? 500;
  const featureKeys = options.featureKeys ?? B2_ACTIVE_FEATURE_KEYS;
  const D = featureKeys.length;
  const totalD = priorVec.length;

  const seedSets = Array.from({ length: totalD }, () => new Set());
  const sqSum = new Float64Array(totalD);
  let wSum = 0;
  for (const p of trainPairs) {
    wSum += p.weight;
    const diff = p.diff;
    for (let idx = 0; idx < totalD; idx++) {
      const v = diff[idx];
      if (Math.abs(v) > 1e-6) {
        seedSets[idx].add(p.seedKey);
        const sv = beta * v;
        sqSum[idx] += p.weight * sv * sv;
      }
    }
  }
  if (wSum <= 0) {
    return {
      theta: Float64Array.from(priorVec),
      frozen: new Uint8Array(totalD).fill(1),
      seedSets,
      unfrozenCount: 0,
      trainLoss: 0,
      iters: 0,
    };
  }

  const scale = new Float64Array(totalD);
  const frozen = new Uint8Array(totalD);
  for (let idx = 0; idx < totalD; idx++) {
    const key = featureKeys[idx % D];
    scale[idx] = Math.max(1e-6, Math.sqrt(sqSum[idx] / wSum));
    if (B2_FROZEN_FEATURE_KEYS.has(key) || seedSets[idx].size < minSeeds) {
      frozen[idx] = 1;
    }
  }

  const u = new Float64Array(totalD);
  const theta = Float64Array.from(priorVec);
  const projectU = vecU => {
    for (let idx = 0; idx < totalD; idx++) {
      if (frozen[idx]) {
        vecU[idx] = 0;
        continue;
      }
      const key = featureKeys[idx % D];
      const bnd = b2BoundFor(Math.floor(idx / D), key);
      if (!bnd) continue;
      const th = priorVec[idx] + vecU[idx] / scale[idx];
      if (th < bnd[0]) vecU[idx] = (bnd[0] - priorVec[idx]) * scale[idx];
      else if (th > bnd[1]) vecU[idx] = (bnd[1] - priorVec[idx]) * scale[idx];
    }
  };
  projectU(u);

  const evalObjGrad = vecU => {
    for (let idx = 0; idx < totalD; idx++) {
      theta[idx] = priorVec[idx] + (frozen[idx] ? 0 : vecU[idx] / scale[idx]);
    }
    let loss = 0;
    const gradU = new Float64Array(totalD);
    for (const p of trainPairs) {
      let z = p.dJ ?? 0;
      const diff = p.diff;
      for (let idx = 0; idx < totalD; idx++) {
        if (diff[idx] !== 0) z += theta[idx] * diff[idx];
      }
      const bz = beta * z;
      const nw = p.weight / wSum;
      loss += nw * b2PairLogLoss(bz, p.y);
      const err = nw * beta * (sigmoid(bz) - p.y);
      for (let idx = 0; idx < totalD; idx++) {
        if (!frozen[idx] && diff[idx] !== 0) gradU[idx] += err * (diff[idx] / scale[idx]);
      }
    }
    for (let idx = 0; idx < totalD; idx++) {
      if (frozen[idx]) continue;
      loss += 0.5 * lambda * vecU[idx] * vecU[idx];
      gradU[idx] += lambda * vecU[idx];
    }
    return { loss, gradU };
  };

  let { loss, gradU } = evalObjGrad(u);
  let step = 1.0;
  let iter = 0;
  for (; iter < maxIter; iter++) {
    let accepted = false;
    let curStep = Math.min(8.0, step * 1.5);
    const trial = new Float64Array(totalD);
    for (let ls = 0; ls < 30; ls++) {
      for (let idx = 0; idx < totalD; idx++) trial[idx] = u[idx] - curStep * gradU[idx];
      projectU(trial);
      let dirDot = 0;
      let moveSq = 0;
      for (let idx = 0; idx < totalD; idx++) {
        const d = trial[idx] - u[idx];
        dirDot += gradU[idx] * d;
        moveSq += d * d;
      }
      if (Math.sqrt(moveSq) < 1e-9) break;
      const next = evalObjGrad(trial);
      if (next.loss <= loss + 1e-4 * dirDot) {
        u.set(trial);
        loss = next.loss;
        gradU = next.gradU;
        step = curStep;
        accepted = true;
        break;
      }
      curStep *= 0.5;
    }
    if (!accepted) break;
  }

  const finalTheta = new Float64Array(totalD);
  let unfrozenCount = 0;
  for (let idx = 0; idx < totalD; idx++) {
    finalTheta[idx] = priorVec[idx] + (frozen[idx] ? 0 : u[idx] / scale[idx]);
    if (!frozen[idx]) unfrozenCount++;
  }
  return {
    theta: finalTheta,
    frozen,
    seedSets,
    unfrozenCount,
    trainLoss: Number(loss.toFixed(6)),
    iters: iter,
  };
}

/** Select the largest lambda within 1 SE of the minimum inner 4-fold per-seed CV log-loss. */
export function selectB2Lambda1SE(trainPairs, priorVec, lambdas = [0.01, 0.1, 1, 10], options = {}) {
  const minSeeds = options.minSeeds ?? 30;
  const innerFoldsCount = options.innerFolds ?? 4;
  const foldSalt = options.foldSalt ?? 'b2-inner-v1';
  const seeds = [...new Set(trainPairs.map(p => p.seedKey))];
  const innerFoldOf = assignB2SeedFolds(seeds, innerFoldsCount, foldSalt);
  const results = [];

  for (const lam of lambdas) {
    const seedLoss = new Map();
    for (let f = 0; f < innerFoldsCount; f++) {
      const iTrain = normalizeB2PairsPerSeed(trainPairs.filter(p => innerFoldOf.get(p.seedKey) !== f));
      const iVal = normalizeB2PairsPerSeed(trainPairs.filter(p => innerFoldOf.get(p.seedKey) === f));
      if (!iTrain.length || !iVal.length) continue;
      const beta = fitCrnTemperature(iTrain, priorVec);
      const fit = fitB2BradleyTerryWeights(iTrain, priorVec, lam, { beta, minSeeds });
      const sSum = new Map();
      const sW = new Map();
      for (const p of iVal) {
        let z = p.dJ ?? 0;
        for (let idx = 0; idx < priorVec.length; idx++) {
          if (p.diff[idx] !== 0) z += fit.theta[idx] * p.diff[idx];
        }
        sSum.set(p.seedKey, (sSum.get(p.seedKey) ?? 0) + p.weight * b2PairLogLoss(beta * z, p.y));
        sW.set(p.seedKey, (sW.get(p.seedKey) ?? 0) + p.weight);
      }
      for (const [s, w] of sW) seedLoss.set(s, sSum.get(s) / w);
    }
    const vals = [...seedLoss.values()];
    const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
    const variance = vals.reduce((a, v) => a + (v - mean) ** 2, 0) / Math.max(1, vals.length - 1);
    const se = Math.sqrt(variance / Math.max(1, vals.length));
    results.push({ lam, mean, se });
  }

  const best = results.reduce((a, b) => (b.mean < a.mean ? b : a));
  let selected = best.lam;
  for (const r of [...results].sort((a, b) => b.lam - a.lam)) {
    if (r.lam >= best.lam && r.mean <= best.mean + best.se + 1e-12) {
      selected = r.lam;
      break;
    }
  }
  return {
    selected,
    bestLambda: best.lam,
    table: results.map(r => ({ lam: r.lam, mean: Number(r.mean.toFixed(6)), se: Number(r.se.toFixed(6)) })),
  };
}

function scoreB2FeatureWithTheta(feat, regimeMix, theta) {
  const D = B2_ACTIVE_FEATURE_KEYS.length;
  const m = [regimeMix.survival, regimeMix.growth, regimeMix.endgame];
  let s = feat.J ?? 0;
  for (let k = 0; k < D; k++) {
    const v = feat.values[B2_ACTIVE_FEATURE_KEYS[k]] ?? 0;
    if (v === 0) continue;
    for (let r = 0; r < 3; r++) {
      if (m[r] > 0) s += m[r] * theta[r * D + k] * v;
    }
  }
  return s;
}

/** Evaluate mean CRN win-rate regret and hold margin over a list of extracted B2 examples. */
export function evaluateB2Regret(examples, theta) {
  let regretSum = 0;
  let marginSum = 0;
  let marginCount = 0;
  let top1Hits = 0;
  for (const ex of examples) {
    const holdFeat = ex.featuresById.hold;
    const holdScore = holdFeat ? scoreB2FeatureWithTheta(holdFeat, ex.regimeMix, theta) : 0;
    const scored = ex.branches.map(b => ({
      actionId: b.actionId,
      isHold: b.actionId === 'hold',
      score: scoreB2FeatureWithTheta(ex.featuresById[b.actionId], ex.regimeMix, theta),
      winRate: b.wins / (b.nWorlds || 6),
    }));
    const bestWin = Math.max(...scored.map(x => x.winRate));
    const sorted = [...scored].sort((a, b) => b.score - a.score);
    const bestNonHold = sorted.find(x => !x.isHold);
    const holdItem = scored.find(x => x.isHold);
    const chosen = bestNonHold && (bestNonHold.score - holdScore) >= ex.holdThreshold
      ? bestNonHold
      : (holdItem ?? sorted[0]);
    regretSum += Math.max(0, bestWin - chosen.winRate);
    if (chosen.winRate >= bestWin - 1e-12) top1Hits++;
    if (bestNonHold && holdFeat) {
      marginSum += bestNonHold.score - holdScore;
      marginCount++;
    }
  }
  const n = examples.length || 1;
  return {
    count: examples.length,
    meanRegret: Number((regretSum / n).toFixed(5)),
    bestBranchHitRate: Number((top1Hits / n).toFixed(4)),
    meanBestMarginOverHold: marginCount ? Number((marginSum / marginCount).toFixed(4)) : 0,
  };
}

/** Assemble a `UtilityModelArtifact` for `utility-b2-bt` from a fitted `3*D` vector (fixing bias=0 & holdThresholds). */
export function assembleB2ModelArtifact(theta, meta, priorModel = UTILITY_MODEL_V2_1_BT) {
  const D = B2_ACTIVE_FEATURE_KEYS.length;
  const regimes = {};
  for (let r = 0; r < B2_REGIMES.length; r++) {
    const regName = B2_REGIMES[r];
    const baseW = { ...priorModel.regimes[regName].weights };
    for (let k = 0; k < D; k++) {
      baseW[B2_ACTIVE_FEATURE_KEYS[k]] = Number(theta[r * D + k].toFixed(4));
    }
    regimes[regName] = {
      weights: baseW,
      bias: 0,
      holdThreshold: priorModel.regimes[regName].holdThreshold,
    };
  }
  return {
    modelVersion: meta.modelVersion ?? 'utility-b2-bt',
    featureSchema: FEATURE_SCHEMA_VERSION,
    trainedAt: meta.trainedAt ?? new Date().toISOString(),
    trainingCorpusHash: meta.trainingCorpusHash,
    regimes,
    metrics: {
      valTeacherTop1: meta.oofPairwiseAcc ?? 0,
      val50MeanAnteDelta: 0,
      val50AnteCi95: [0, 0],
      val50WinRate: 0,
    },
  };
}

export function renderB2TsModelFile(artifact, metadata, exportName = 'UTILITY_MODEL_B2_BT') {
  return [
    `import {FEATURE_SCHEMA_VERSION} from '../decision-contract.js';`,
    `import type {UtilityModelArtifact} from '../decision-contract.js';`,
    '',
    `/** Offline-trained PR B2.6 L2-MAP Bradley-Terry utility model (${artifact.modelVersion}).`,
    ` * Calibrated strictly on split=train CRN counterfactual A8-victory pairs using production features-b2-5.`,
    ` * Zero runtime dependencies; never trained on Replay50, dev, fresh-50, val-50, val_new, or exam-100. */`,
    `export const ${exportName}:UtilityModelArtifact = {`,
    `  ...${JSON.stringify(artifact, null, 2)},`,
    `  featureSchema: FEATURE_SCHEMA_VERSION,`,
    `};`,
    '',
    `export const ${exportName}_META = Object.freeze(${JSON.stringify(metadata, null, 2)});`,
    '',
  ].join('\n');
}

/** Run the full PR B2.6 5x4 nested seed-grouped CV, 1-SE lambda selection, OOF gate, and final refit on `split=train`. */
export function trainB2BradleyTerryModel(options = {}) {
  const priorModel = options.priorModel ?? UTILITY_MODEL_V2_1_BT;
  const priorVec = buildB2PriorVector(priorModel);
  const lambdas = options.lambdas ?? [0.01, 0.1, 1, 10];
  const minSeeds = options.minSeeds ?? 30;
  const corpus = options.corpus ?? loadAndExtractB2TrainCorpus({ crnPaths: options.crnPaths, priorModel });
  const examples = corpus.examples;
  const pairs = buildB2CrnPairs(examples, { allBranchPairs: options.allBranchPairs !== false });
  if (!pairs.length) throw new Error('No hay pares CRN discordantes en split=train para calibrar B2.6.');

  const seeds = [...new Set(pairs.map(p => p.seedKey))].sort();
  const outerFoldOf = assignB2SeedFolds(seeds, 5, 'b2-fold-v1');

  const oofSeedCand = new Map();
  const oofSeedPrior = new Map();
  let accW = 0;
  let hitCand = 0;
  let hitPrior = 0;
  const byRegime = {
    survival: { w: 0, lc: 0, lp: 0, aw: 0, hc: 0, hp: 0, n: 0 },
    growth: { w: 0, lc: 0, lp: 0, aw: 0, hc: 0, hp: 0, n: 0 },
    endgame: { w: 0, lc: 0, lp: 0, aw: 0, hc: 0, hp: 0, n: 0 },
  };
  const outerChosenLambdas = [];
  let oofRegretCandSum = 0;
  let oofRegretPriorSum = 0;
  let oofExampleCount = 0;

  for (let f = 0; f < 5; f++) {
    const oTrain = normalizeB2PairsPerSeed(pairs.filter(p => outerFoldOf.get(p.seedKey) !== f));
    const oVal = normalizeB2PairsPerSeed(pairs.filter(p => outerFoldOf.get(p.seedKey) === f));
    const oValEx = examples.filter(e => outerFoldOf.get(e.seedKey) === f);
    const sel = selectB2Lambda1SE(oTrain, priorVec, lambdas, { minSeeds, innerFolds: 4 });
    outerChosenLambdas.push(sel.selected);
    const beta = fitCrnTemperature(oTrain, priorVec);
    const fit = fitB2BradleyTerryWeights(oTrain, priorVec, sel.selected, { beta, minSeeds });

    const sC = new Map();
    const sP = new Map();
    const sW = new Map();
    for (const p of oVal) {
      let zc = p.dJ ?? 0;
      let zp = p.dJ ?? 0;
      for (let idx = 0; idx < priorVec.length; idx++) {
        if (p.diff[idx] !== 0) {
          zc += fit.theta[idx] * p.diff[idx];
          zp += priorVec[idx] * p.diff[idx];
        }
      }
      const llc = b2PairLogLoss(beta * zc, p.y);
      const llp = b2PairLogLoss(beta * zp, p.y);
      sC.set(p.seedKey, (sC.get(p.seedKey) ?? 0) + p.weight * llc);
      sP.set(p.seedKey, (sP.get(p.seedKey) ?? 0) + p.weight * llp);
      sW.set(p.seedKey, (sW.get(p.seedKey) ?? 0) + p.weight);
      const rg = byRegime[p.regime];
      rg.w += p.weight;
      rg.lc += p.weight * llc;
      rg.lp += p.weight * llp;
      rg.n++;
      if (p.hardWinner !== 0.5) {
        const hc = (zc > 0 ? 1 : 0) === p.hardWinner ? 1 : 0;
        const hp = (zp > 0 ? 1 : 0) === p.hardWinner ? 1 : 0;
        accW += p.weight;
        hitCand += p.weight * hc;
        hitPrior += p.weight * hp;
        rg.aw += p.weight;
        rg.hc += p.weight * hc;
        rg.hp += p.weight * hp;
      }
    }
    for (const [s, w] of sW) {
      oofSeedCand.set(s, sC.get(s) / w);
      oofSeedPrior.set(s, sP.get(s) / w);
    }
    const rC = evaluateB2Regret(oValEx, fit.theta);
    const rP = evaluateB2Regret(oValEx, priorVec);
    oofRegretCandSum += rC.meanRegret * rC.count;
    oofRegretPriorSum += rP.meanRegret * rP.count;
    oofExampleCount += rC.count;
  }

  const seedKeys = [...oofSeedCand.keys()];
  const diffs = seedKeys.map(s => oofSeedCand.get(s) - oofSeedPrior.get(s));
  const nSeeds = diffs.length || 1;
  const meanDeltaLL = diffs.reduce((a, b) => a + b, 0) / nSeeds;
  const varDeltaLL = diffs.reduce((a, d) => a + (d - meanDeltaLL) ** 2, 0) / Math.max(1, nSeeds - 1);
  const seDeltaLL = Math.sqrt(varDeltaLL / nSeeds);
  const ci95 = [
    Number((meanDeltaLL - 1.96 * seDeltaLL).toFixed(6)),
    Number((meanDeltaLL + 1.96 * seDeltaLL).toFixed(6)),
  ];
  const priorOofLL = [...oofSeedPrior.values()].reduce((a, b) => a + b, 0) / nSeeds;
  const candOofLL = [...oofSeedCand.values()].reduce((a, b) => a + b, 0) / nSeeds;
  const priorOofAcc = accW > 0 ? hitPrior / accW : 0;
  const candOofAcc = accW > 0 ? hitCand / accW : 0;
  const priorOofRegret = oofExampleCount > 0 ? oofRegretPriorSum / oofExampleCount : 0;
  const candOofRegret = oofExampleCount > 0 ? oofRegretCandSum / oofExampleCount : 0;

  const passedGate = ci95[1] < 0 && candOofRegret <= priorOofRegret + 1e-9;

  // Final refit on all split=train using 5-fold CV (exact same 22-seed fold size as 4 inner folds on 4/5 train) + 1-SE rule.
  const finalSelection = selectB2Lambda1SE(pairs, priorVec, lambdas, { minSeeds, innerFolds: 5, foldSalt: 'b2-fold-v1' });
  const finalBeta = fitCrnTemperature(pairs, priorVec);
  const finalFit = passedGate
    ? fitB2BradleyTerryWeights(pairs, priorVec, finalSelection.selected, { beta: finalBeta, minSeeds })
    : {
        theta: Float64Array.from(priorVec),
        frozen: new Uint8Array(priorVec.length).fill(1),
        seedSets: Array.from({ length: priorVec.length }, () => new Set()),
        unfrozenCount: 0,
        trainLoss: 0,
        iters: 0,
      };

  const trainedAt = options.trainedAt ?? new Date().toISOString();
  const artifact = assembleB2ModelArtifact(finalFit.theta, {
    modelVersion: options.modelVersion ?? 'utility-b2-bt',
    trainingCorpusHash: corpus.corpusHash,
    trainedAt,
    oofPairwiseAcc: Number(candOofAcc.toFixed(4)),
  }, priorModel);
  const weightsHash = sha(JSON.stringify(artifact.regimes));

  const regimeOof = Object.fromEntries(B2_REGIMES.map(r => [r, {
    pairs: byRegime[r].n,
    priorLogLoss: byRegime[r].w > 0 ? Number((byRegime[r].lp / byRegime[r].w).toFixed(5)) : null,
    trainedLogLoss: byRegime[r].w > 0 ? Number((byRegime[r].lc / byRegime[r].w).toFixed(5)) : null,
    priorPairwiseAcc: byRegime[r].aw > 0 ? Number((byRegime[r].hp / byRegime[r].aw).toFixed(4)) : null,
    trainedPairwiseAcc: byRegime[r].aw > 0 ? Number((byRegime[r].hc / byRegime[r].aw).toFixed(4)) : null,
  }]));

  const D = B2_ACTIVE_FEATURE_KEYS.length;
  const weightShifts = {};
  for (let r = 0; r < B2_REGIMES.length; r++) {
    const regName = B2_REGIMES[r];
    weightShifts[regName] = B2_ACTIVE_FEATURE_KEYS.map((feature, k) => {
      const idx = r * D + k;
      const prior = Number(priorVec[idx].toFixed(4));
      const learned = Number(finalFit.theta[idx].toFixed(4));
      return {
        feature,
        prior,
        learned,
        delta: Number((learned - prior).toFixed(4)),
        activeSeeds: finalFit.seedSets[idx].size,
        frozen: Boolean(finalFit.frozen[idx]),
      };
    }).filter(x => Math.abs(x.delta) >= 1e-4).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  }

  const metadata = {
    modelVersion: artifact.modelVersion,
    extractorVersion: 'features-b2-5',
    foldScheme: 'b2-fold-v1:5x4-nested-1se',
    trainingCorpusHash: corpus.corpusHash,
    weightsHash,
    passedGate,
    selectedLambda: finalSelection.selected,
    outerChosenLambdas,
    crnTemperatureBeta: Number(finalBeta.toFixed(5)),
    minSeedsToUnfreeze: minSeeds,
    unfrozenWeights: finalFit.unfrozenCount,
    dataset: {
      trainSeeds: seeds.length,
      dedupStats: corpus.dedupStats,
      discordantPairs: pairs.length,
    },
    oofValidation: {
      priorLogLoss: Number(priorOofLL.toFixed(5)),
      trainedLogLoss: Number(candOofLL.toFixed(5)),
      deltaLogLoss: Number(meanDeltaLL.toFixed(6)),
      deltaLogLossCi95: ci95,
      priorPairwiseAcc: Number(priorOofAcc.toFixed(4)),
      trainedPairwiseAcc: Number(candOofAcc.toFixed(4)),
      priorRegret: Number(priorOofRegret.toFixed(5)),
      trainedRegret: Number(candOofRegret.toFixed(5)),
      byRegime: regimeOof,
    },
  };

  const report = {
    ...metadata,
    trainedAt,
    innerCvTable: finalSelection.table,
    weightShifts,
    artifact,
  };

  if (options.writeArtifacts !== false) {
    const jsonPath = resolve(options.modelJsonPath ?? DEFAULT_B2_MODEL_JSON);
    const tsPath = resolve(options.modelTsPath ?? DEFAULT_B2_MODEL_TS);
    mkdirSync(dirname(jsonPath), { recursive: true });
    mkdirSync(dirname(tsPath), { recursive: true });
    writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
    writeFileSync(tsPath, renderB2TsModelFile(artifact, metadata, options.exportName ?? 'UTILITY_MODEL_B2_BT'));
  }

  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  setTimeout(() => { console.error('WATCHDOG_TIMEOUT'); process.exit(124); }, 120_000).unref();
  const { values } = parseArgs({
    options: {
      cases: { type: 'string', multiple: true },
      outcomes: { type: 'string', multiple: true },
      prefs: { type: 'string', multiple: true },
      'value-model': { type: 'string' },
      'selective-sim': { type: 'boolean' },
      prior: { type: 'string' },
      'model-version': { type: 'string' },
      'export-name': { type: 'string' },
      'model-json': { type: 'string' },
      'model-ts': { type: 'string' },
      'dry-run': { type: 'boolean' },
      b2: { type: 'boolean' },
    },
  });
  if (values.b2) {
    const report = trainB2BradleyTerryModel({
      modelVersion: values['model-version'] ?? 'utility-b2-bt',
      exportName: values['export-name'] ?? 'UTILITY_MODEL_B2_BT',
      modelJsonPath: values['model-json'] ?? DEFAULT_B2_MODEL_JSON,
      modelTsPath: values['model-ts'] ?? DEFAULT_B2_MODEL_TS,
      writeArtifacts: !values['dry-run'],
    });
    console.log(JSON.stringify({
      modelVersion: report.modelVersion,
      extractorVersion: report.extractorVersion,
      trainingCorpusHash: report.trainingCorpusHash,
      weightsHash: report.weightsHash,
      passedGate: report.passedGate,
      selectedLambda: report.selectedLambda,
      outerChosenLambdas: report.outerChosenLambdas,
      crnTemperatureBeta: report.crnTemperatureBeta,
      unfrozenWeights: report.unfrozenWeights,
      dataset: report.dataset,
      oofValidation: report.oofValidation,
      weightShifts: report.weightShifts,
    }, null, 2));
    process.exit(0);
  }
  let valueModel;
  if (values['value-model']) {
    const raw = JSON.parse(readFileSync(resolve(values['value-model']), 'utf8'));
    valueModel = raw.artifact ?? raw;
  }
  const report = trainBradleyTerryModel({
    casesPaths: values.cases,
    outcomesPaths: values.outcomes,
    prefPaths: values.prefs,
    valueModel,
    useSelectiveSim: values['selective-sim'],
    priorName: values.prior,
    modelVersion: values['model-version'],
    exportName: values['export-name'],
    modelJsonPath: values['model-json'],
    modelTsPath: values['model-ts'],
    writeArtifacts: !values['dry-run'],
  });
  console.log(JSON.stringify({
    modelVersion: report.modelVersion,
    valueModelVersion: report.valueModelVersion,
    useSelectiveSim: report.useSelectiveSim,
    selectiveSimTriggered: report.selectiveSimTriggered,
    selectedLambda: report.selectedLambda,
    selectedHoldThresholds: report.selectedHoldThresholds,
    dataset: report.dataset,
    validation: report.validation,
    fitDiagnostics: report.fitDiagnostics,
  }, null, 2));
}

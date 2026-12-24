/** Etapa 2.2a: H1-pure GBDT value trainer (H(s)/B(y)), paired phase calibration, ablations,
 * Gate-B OOF & train_cal auditing, and compact TS artifact exporter (`< 60 KB`).
 *
 * Strict guarantees:
 * - B8 H1 purity: CRN records pass through `projectCrnSnapshotToPublicState` -> `PublicDecisionState`
 *   -> `extractShadow22FeatureVector` (zero leakage of prefixId, runKey, fold, a2Score, actionIndex,
 *   selectionBucket, physical IDs, or rollout outcomes).
 * - Strict 5-fold seed-grouped nested CV on `train_core` (`592` prefixes / `90` runs / `5,163` rows).
 *   Every hyperparameter choice and phase calibration offset is fit strictly inside the 4 training folds.
 * - `train_cal` (`100` prefixes / `18` runs / `909` rows, K=8) is NEVER used for training or tuning;
 *   used strictly at the end for out-of-sample calibration & refutation.
 * - Hierarchical weighting (`run -> prefix -> action -> worlds`): equal run weight, balanced H/B phase
 *   share, and stochastic K-world reveals sum to 1 action weight (never K×).
 * - Compares under identical 5 outer folds: `BL-Simple`, `Delta=0`, `M0` (shared H/B), `M1` (M0 +
 *   paired H/B logit offset), `M2` (M1 + CRN pairwise delta auxiliary loss), and `Sep-HB` (independent
 *   H and B models).
 *
 * Usage:
 *   node audit/training/shadow22/train-gbdt.mjs [--export] */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  BASELINE_SIMPLE_FEATURE_KEYS,
  extractShadow22FeatureVector,
  SHADOW22_FEATURE_KEYS,
  SHADOW22_FEATURE_SCHEMA,
} from '../../../dist/src/advisor/shadow22/features.js';
import {
  predictShadow22Value,
  predictShadow22ValueFromVector,
  SHADOW22_GBDT_FORMAT_VERSION,
  sigmoidExact,
} from '../../../dist/src/advisor/shadow22/gbdt-inference.js';
import { projectPublicDecisionStateFromVisible } from '../../../dist/src/advisor/shadow22/public-decision-state.js';
import { computeClusteredMeanStats } from './generate-crn-dataset.mjs';

const FOLD_NAMES = ['fold_0', 'fold_1', 'fold_2', 'fold_3', 'fold_4'];
const MAX_BINS = 32;
const TREE_CHECKPOINTS = [20, 35, 50, 70, 95, 120];

/** Physical monotonicity constraints enforced strictly across every tree split in Etapa 2.2d.
 * `+1`: non-decreasing (`x_right >= x_left => leaf_right >= leaf_left`);
 * `-1`: non-increasing (`x_right >= x_left => leaf_right <= leaf_left`). */
export const PHYSICAL_MONOTONE_CONSTRAINTS = Object.freeze({
  // +1 (non-decreasing)
  moneyNorm: 1,
  interestEarnedNorm: 1,
  handsPerRoundNorm: 1,
  discardsPerRoundNorm: 1,
  handSizeNorm: 1,
  logScoreToNextBlind: 1,
  logScoreToBoss: 1,
  logScoreToNextAnteBoss: 1,
  logScoreToAnte8Boss: 1,
  activeXMultLog2: 1,
  topHandLevelNorm: 1,
  // -1 (non-increasing)
  deficitNextBlind: -1,
  deficitCurrentBoss: -1,
  debtPressure: -1,
  interestCapDeficitNorm: -1,
  bossCounterPenalty: -1,
});

export function buildMonotoneConstraintArray(
  featureKeys = SHADOW22_FEATURE_KEYS,
  constraintMap = PHYSICAL_MONOTONE_CONSTRAINTS,
) {
  const arr = new Int8Array(featureKeys.length);
  for (let i = 0; i < featureKeys.length; i++) {
    arr[i] = constraintMap[featureKeys[i]] ?? 0;
  }
  return arr;
}

/** Structurally verify across ALL trees & ALL constrained splits that every left/right subtree leaf
 * range obeys exact global monotonicity (`+1`: max(left) <= min(right); `-1`: min(left) >= max(right)). */
export function verifyModelMonotonicity(
  model,
  featureKeys = SHADOW22_FEATURE_KEYS,
  constraintMap = PHYSICAL_MONOTONE_CONSTRAINTS,
) {
  let checkedSplits = 0;
  let violations = 0;
  const byFeature = {};
  const violationDetails = [];

  for (let t = 0; t < model.trees.length; t++) {
    const { f, v, l, r } = model.trees[t];
    const walk = nodeIdx => {
      const fi = f[nodeIdx];
      if (fi < 0) return { min: v[nodeIdx], max: v[nodeIdx] };
      const leftR = walk(l[nodeIdx]);
      const rightR = walk(r[nodeIdx]);
      const key = featureKeys[fi];
      const dir = constraintMap[key] ?? 0;
      if (dir !== 0) {
        checkedSplits++;
        byFeature[key] = (byFeature[key] ?? 0) + 1;
        const ok = dir === 1 ? (leftR.max <= rightR.min + 1e-6) : (leftR.min >= rightR.max - 1e-6);
        if (!ok) {
          violations++;
          if (violationDetails.length < 10) {
            violationDetails.push({ tree: t, node: nodeIdx, key, dir, leftR, rightR });
          }
        }
      }
      return { min: Math.min(leftR.min, rightR.min), max: Math.max(leftR.max, rightR.max) };
    };
    walk(0);
  }
  return { ok: violations === 0, checkedSplits, violations, byFeature, violationDetails };
}

const round6 = x => Math.round(x * 1e6) / 1e6;
const round4 = x => (Number.isFinite(x) ? Number(x.toFixed(4)) : null);
const clampProb = p => Math.max(1e-6, Math.min(1 - 1e-6, p));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Strict B8 projection: converts ONLY the sanitized public snapshot (`visible` + `tracker`) and
 * public context (`phase`, `remainingShopSteps`, `grosMichelExtinct`, `preservedAnteVoucher`)
 * into a closed ID-free `PublicDecisionState`. Never reads CRN metadata or outcomes. */
export function projectCrnSnapshotToPublicState(snapshot, {
  phase,
  remainingShopSteps = 10,
  grosMichelExtinct = false,
  preservedAnteVoucher = null,
}) {
  return projectPublicDecisionStateFromVisible(snapshot.visible, snapshot.tracker, {
    phase,
    remainingShopSteps,
    grosMichelExtinct,
    ...(phase === 'EXIT' ? { anteVoucherOverride: preservedAnteVoucher } : {}),
  });
}

function preservedAnteVoucherForExit(rootVisible) {
  const vCard = rootVisible?.vouchers?.cards?.[0];
  if (!vCard || vCard.state?.hidden) return null;
  // Determine next blind kind after exiting shop: boss exit expires natural voucher
  const blinds = rootVisible?.blinds ?? {};
  const smallDone = blinds.small?.status === 'DEFEATED' || blinds.small?.status === 'SKIPPED';
  const bigDone = blinds.big?.status === 'DEFEATED' || blinds.big?.status === 'SKIPPED';
  const isBossNext = smallDone && bigDone;
  if (isBossNext) return null;
  return {
    catalogId: String(vCard.key ?? ''),
    price: Number.isSafeInteger(vCard.cost?.buy) ? Number(vCard.cost.buy) : 10,
  };
}

/** Load CRN JSONL records from a split directory and project every row strictly through B8. */
export function loadAndProjectCrnSplit(dirPath) {
  const files = readdirSync(dirPath).filter(f => f.endsWith('.jsonl')).sort();
  const hasher = createHash('sha256');
  const records = [];
  for (const f of files) {
    const raw = readFileSync(resolve(dirPath, f), 'utf8');
    hasher.update(raw);
    for (const line of raw.split(/\r?\n/u).filter(Boolean)) {
      records.push(JSON.parse(line));
    }
  }
  const corpusHash = hasher.digest('hex').slice(0, 16);

  const rows = [];
  const prefixes = [];
  const runPrefixCounts = new Map();
  for (const rec of records) {
    runPrefixCounts.set(rec.runKey, (runPrefixCounts.get(rec.runKey) ?? 0) + 1);
  }

  for (let pIdx = 0; pIdx < records.length; pIdx++) {
    const rec = records[pIdx];
    const remainingRoot = Number.isSafeInteger(rec.remainingShopSteps) ? rec.remainingShopSteps : 10;
    const grosExtinct = Boolean(rec.grosMichelExtinct);
    const preservedVoucher = preservedAnteVoucherForExit(rec.rootSnapshot.visible);

    const rootPub = projectCrnSnapshotToPublicState(rec.rootSnapshot, {
      phase: 'SHOP',
      remainingShopSteps: remainingRoot,
      grosMichelExtinct: grosExtinct,
    });
    const rootVec = extractShadow22FeatureVector(rootPub);
    const rootRowIdx = rows.length;
    rows.push({
      rowIdx: rootRowIdx,
      prefixIdx: pIdx,
      prefixId: rec.prefixId,
      fold: rec.fold,
      runKey: rec.runKey,
      ante: rec.ante,
      stratum: rec.stratum,
      role: 'H_root',
      phase: 'SHOP',
      actionKind: 'root',
      nWorlds: rec.worldsK,
      y: rec.rootWinProbPi0,
      x: rootVec,
      publicState: rootPub,
    });

    const branchInfos = [];
    for (const br of rec.branches) {
      const brRowIndices = [];
      const phase = br.head === 'B' ? 'EXIT' : 'SHOP';
      const stepDelta = br.actionKind === 'swap_joker' ? 2 : 1;
      const nextRem = phase === 'EXIT' ? 0 : Math.max(0, remainingRoot - stepDelta);

      if (br.head === 'B' || !br.stochastic) {
        const pub = projectCrnSnapshotToPublicState(br.postSnapshot, {
          phase,
          remainingShopSteps: nextRem,
          grosMichelExtinct: grosExtinct,
          preservedAnteVoucher: preservedVoucher,
        });
        const vec = extractShadow22FeatureVector(pub);
        const rIdx = rows.length;
        rows.push({
          rowIdx: rIdx,
          prefixIdx: pIdx,
          prefixId: rec.prefixId,
          fold: rec.fold,
          runKey: rec.runKey,
          ante: rec.ante,
          stratum: rec.stratum,
          role: br.head === 'B' ? 'B_exit' : 'H_det',
          phase,
          actionKind: br.actionKind,
          nWorlds: br.nWorlds,
          y: br.winProb,
          x: vec,
          publicState: pub,
        });
        brRowIndices.push(rIdx);
      } else {
        for (const rev of br.postRevealStates ?? []) {
          const pub = projectCrnSnapshotToPublicState(rev.postSnapshot, {
            phase: 'SHOP',
            remainingShopSteps: nextRem,
            grosMichelExtinct: grosExtinct,
          });
          const vec = extractShadow22FeatureVector(pub);
          const rIdx = rows.length;
          rows.push({
            rowIdx: rIdx,
            prefixIdx: pIdx,
            prefixId: rec.prefixId,
            fold: rec.fold,
            runKey: rec.runKey,
            ante: rec.ante,
            stratum: rec.stratum,
            role: 'H_reveal',
            phase: 'SHOP',
            actionKind: br.actionKind,
            nWorlds: 1,
            y: rev.y,
            x: vec,
            publicState: pub,
          });
          brRowIndices.push(rIdx);
        }
      }

      branchInfos.push({
        actionIndex: br.actionIndex,
        actionId: br.actionId,
        actionKind: br.actionKind,
        role: br.role,
        category: br.category,
        head: br.head,
        stochastic: Boolean(br.stochastic),
        winProb: br.winProb,
        nWorlds: br.nWorlds,
        rowIndices: brRowIndices,
      });
    }

    prefixes.push({
      prefixIdx: pIdx,
      prefixId: rec.prefixId,
      fold: rec.fold,
      runKey: rec.runKey,
      ante: rec.ante,
      stratum: rec.stratum,
      pi0ActionKind: rec.pi0ActionKind,
      rootRowIdx,
      branches: branchInfos,
      pairsVsPi0: rec.pairsVsPi0 ?? [],
    });
  }

  // Verify 100% finite features across every single projected row
  for (const row of rows) {
    for (let j = 0; j < row.x.length; j++) {
      if (!Number.isFinite(row.x[j])) {
        throw new Error(`Non-finite feature ${SHADOW22_FEATURE_KEYS[j]} in ${row.prefixId} (${row.role})`);
      }
    }
  }

  return { corpusHash, prefixes, rows };
}

/** Assign strict hierarchical weights (`run -> prefix -> action -> worlds`) within a training subset.
 * Every distinct run receives equal total weight; within each prefix, `B` (EXIT) gets 35% and `H`
 * (SHOP) gets 65%, with `H_root` weighted 0.5× a branch and stochastic K-world reveals summing to 1 branch. */
export function computeHierarchicalWeights(prefixes, rows, trainPrefixIdxSet) {
  const weights = new Float64Array(rows.length);
  const runCounts = new Map();
  let nTrainPrefixes = 0;
  for (const p of prefixes) {
    if (!trainPrefixIdxSet.has(p.prefixIdx)) continue;
    nTrainPrefixes++;
    runCounts.set(p.runKey, (runCounts.get(p.runKey) ?? 0) + 1);
  }
  const nRuns = Math.max(1, runCounts.size);
  const scale = nTrainPrefixes / nRuns;

  for (const p of prefixes) {
    if (!trainPrefixIdxSet.has(p.prefixIdx)) continue;
    const wPrefix = scale / (runCounts.get(p.runKey) ?? 1);
    const bBranches = p.branches.filter(b => b.head === 'B');
    const hBranches = p.branches.filter(b => b.head === 'H');
    const wBTotal = bBranches.length > 0 ? 0.35 * wPrefix : 0;
    const wHTotal = wPrefix - wBTotal;

    for (const br of bBranches) {
      const share = wBTotal / bBranches.length;
      const perRow = share / Math.max(1, br.rowIndices.length);
      for (const rIdx of br.rowIndices) weights[rIdx] = perRow;
    }

    const hDenom = 0.5 + hBranches.length;
    weights[p.rootRowIdx] = wHTotal * (0.5 / hDenom);
    for (const br of hBranches) {
      const share = wHTotal * (1.0 / hDenom);
      const perRow = share / Math.max(1, br.rowIndices.length);
      for (const rIdx of br.rowIndices) weights[rIdx] = perRow;
    }
  }
  return weights;
}

/** Build pairwise CRN training constraints (`alt vs pi0` and `H vs B`) strictly within training prefixes. */
export function buildTrainingCrnPairs(prefixes, trainPrefixIdxSet) {
  const runCounts = new Map();
  let nTrainPrefixes = 0;
  for (const p of prefixes) {
    if (!trainPrefixIdxSet.has(p.prefixIdx)) continue;
    nTrainPrefixes++;
    runCounts.set(p.runKey, (runCounts.get(p.runKey) ?? 0) + 1);
  }
  const scale = nTrainPrefixes / Math.max(1, runCounts.size);
  const pairs = [];

  for (const p of prefixes) {
    if (!trainPrefixIdxSet.has(p.prefixIdx)) continue;
    const wPrefix = scale / (runCounts.get(p.runKey) ?? 1);
    const seenKeys = new Set();
    const local = [];
    const pi0 = p.branches[0];
    const hold = p.branches.find(b => b.head === 'B') ?? null;

    for (let i = 1; i < p.branches.length; i++) {
      const alt = p.branches[i];
      const key = `${alt.actionIndex}|${pi0.actionIndex}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        local.push({ rowsA: alt.rowIndices, rowsB: pi0.rowIndices, targetDelta: alt.winProb - pi0.winProb });
      }
    }
    if (hold) {
      for (const br of p.branches) {
        if (br.head !== 'H') continue;
        const key = `${br.actionIndex}|${hold.actionIndex}`;
        const revKey = `${hold.actionIndex}|${br.actionIndex}`;
        if (!seenKeys.has(key) && !seenKeys.has(revKey)) {
          seenKeys.add(key);
          local.push({ rowsA: br.rowIndices, rowsB: hold.rowIndices, targetDelta: br.winProb - hold.winProb });
        }
      }
    }
    if (!local.length) continue;
    const wPair = wPrefix / local.length;
    for (const item of local) pairs.push({ ...item, weight: wPair });
  }
  return pairs;
}

/** Precompute quantile bin thresholds & Uint8Array bin matrix strictly on training rows. */
function buildHistogramCache(rows, trainRowIndices, featureIndices) {
  const N = trainRowIndices.length;
  const F = featureIndices.length;
  const thresholds = new Array(F);
  const binCounts = new Int32Array(F);
  const bins = new Uint8Array(F * N);

  for (let fi = 0; fi < F; fi++) {
    const fIdx = featureIndices[fi];
    const vals = new Float64Array(N);
    for (let i = 0; i < N; i++) vals[i] = rows[trainRowIndices[i]].x[fIdx];
    const sorted = Float64Array.from(vals).sort();

    // Collect distinct quantile candidate split thresholds
    const cands = [];
    const step = Math.max(1, sorted.length / MAX_BINS);
    for (let b = 1; b < MAX_BINS; b++) {
      const pos = Math.min(sorted.length - 1, Math.floor(b * step));
      const v = sorted[pos];
      // Find next distinct value to place midpoint cleanly
      if (pos + 1 < sorted.length) {
        const nextV = sorted[pos + 1];
        const thr = round6(v === nextV ? v : 0.5 * (v + nextV));
        if (cands.length === 0 || thr > cands[cands.length - 1]) cands.push(thr);
      }
    }
    // Also ensure exact thresholds for low-cardinality features (e.g. binary 0/1)
    if (cands.length < 4) {
      const uniq = [];
      for (let i = 0; i < sorted.length; i++) {
        if (uniq.length === 0 || sorted[i] > uniq[uniq.length - 1]) {
          uniq.push(sorted[i]);
          if (uniq.length > MAX_BINS) break;
        }
      }
      if (uniq.length <= MAX_BINS && uniq.length >= 2) {
        cands.length = 0;
        for (let i = 0; i < uniq.length - 1; i++) {
          cands.push(round6(0.5 * (uniq[i] + uniq[i + 1])));
        }
      }
    }
    thresholds[fi] = cands;
    binCounts[fi] = cands.length + 1;

    const baseOff = fi * N;
    for (let i = 0; i < N; i++) {
      const x = vals[i];
      // Binary search for bin index: smallest k such that x <= cands[k]
      let lo = 0;
      let hi = cands.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (x <= cands[mid]) hi = mid;
        else lo = mid + 1;
      }
      bins[baseOff + i] = lo;
    }
  }
  return { N, F, featureIndices, thresholds, binCounts, bins };
}

/** Build one regularized regression tree using exact clamped Newton gain with global parent-child
 * monotonicity bounds (`+1`: left <= mid <= right; `-1`: left >= mid >= right).
 * Uses preallocated monomorphic `Int32Array` per-depth buffers for zero-allocation V8 speed
 * while preserving exact left/right index ordering. */
function fitOneTree(cache, gArr, hArr, {
  maxDepth,
  lambdaL2,
  minChildWeight,
  gammaMinGain,
  colSubsample,
  monotoneConstraints = null,
  rng,
  scratch = null,
}) {
  const { N, F, featureIndices, thresholds, binCounts, bins } = cache;
  const fNode = [];
  const vNode = [];
  const lNode = [];
  const rNode = [];
  const featGain = new Float64Array(SHADOW22_FEATURE_KEYS.length);

  // Select active column subset for this tree
  const activeCols = [];
  for (let fi = 0; fi < F; fi++) {
    if (colSubsample >= 1 || rng() < colSubsample) activeCols.push(fi);
  }
  if (!activeCols.length) activeCols.push(0);

  const histG = scratch?.histG ?? new Float64Array(MAX_BINS + 2);
  const histH = scratch?.histH ?? new Float64Array(MAX_BINS + 2);
  const depthBufs = scratch?.depthBufs ?? Array.from({ length: maxDepth + 1 }, () => new Int32Array(N));
  const rootBuf = depthBufs[0];
  for (let i = 0; i < N; i++) rootBuf[i] = i;

  const buildNode = (start, end, depth, minVal, maxVal) => {
    const nodeIdx = fNode.length;
    const buf = depthBufs[depth];
    const count = end - start;
    let sumG = 0;
    let sumH = 0;
    for (let i = start; i < end; i++) {
      const loc = buf[i];
      sumG += gArr[loc];
      sumH += hArr[loc];
    }
    let rawW = -sumG / (sumH + lambdaL2);
    if (rawW < minVal) rawW = minVal;
    else if (rawW > maxVal) rawW = maxVal;
    let leafVal = round6(rawW);
    if (leafVal < minVal) leafVal = minVal;
    else if (leafVal > maxVal) leafVal = maxVal;

    if (depth >= maxDepth || sumH < 2 * minChildWeight || count < 4 || maxVal - minVal < 1e-6) {
      fNode.push(-1);
      vNode.push(leafVal);
      lNode.push(-1);
      rNode.push(-1);
      return nodeIdx;
    }

    const parentLoss = rawW * sumG + 0.5 * (sumH + lambdaL2) * rawW * rawW;
    let bestGain = gammaMinGain;
    let bestFi = -1;
    let bestBin = -1;
    let bestWL = 0;
    let bestWR = 0;

    for (let c = 0; c < activeCols.length; c++) {
      const fi = activeCols[c];
      const nBins = binCounts[fi];
      if (nBins < 2) continue;
      const realFeatIdx = featureIndices[fi];
      const mono = monotoneConstraints ? monotoneConstraints[realFeatIdx] : 0;
      histG.fill(0, 0, nBins);
      histH.fill(0, 0, nBins);
      const baseOff = fi * N;
      for (let i = start; i < end; i++) {
        const loc = buf[i];
        const b = bins[baseOff + loc];
        histG[b] += gArr[loc];
        histH[b] += hArr[loc];
      }
      let gL = 0;
      let hL = 0;
      for (let b = 0; b < nBins - 1; b++) {
        gL += histG[b];
        hL += histH[b];
        const hR = sumH - hL;
        if (hL < minChildWeight || hR < minChildWeight) continue;
        const gR = sumG - gL;
        let wL = -gL / (hL + lambdaL2);
        if (wL < minVal) wL = minVal;
        else if (wL > maxVal) wL = maxVal;
        let wR = -gR / (hR + lambdaL2);
        if (wR < minVal) wR = minVal;
        else if (wR > maxVal) wR = maxVal;
        // Enforce strict monotonicity direction before scoring gain
        if (mono === 1 && wL > wR) continue;
        if (mono === -1 && wL < wR) continue;
        const lossL = wL * gL + 0.5 * (hL + lambdaL2) * wL * wL;
        const lossR = wR * gR + 0.5 * (hR + lambdaL2) * wR * wR;
        const gain = parentLoss - (lossL + lossR);
        if (gain > bestGain) {
          bestGain = gain;
          bestFi = fi;
          bestBin = b;
          bestWL = wL;
          bestWR = wR;
        }
      }
    }

    if (bestFi < 0) {
      fNode.push(-1);
      vNode.push(leafVal);
      lNode.push(-1);
      rNode.push(-1);
      return nodeIdx;
    }

    const realFeatIdx = featureIndices[bestFi];
    const thr = thresholds[bestFi][bestBin];
    const mono = monotoneConstraints ? monotoneConstraints[realFeatIdx] : 0;
    featGain[realFeatIdx] += bestGain;

    // Reserve internal node slot
    fNode.push(realFeatIdx);
    vNode.push(thr);
    lNode.push(-1);
    rNode.push(-1);

    const nextBuf = depthBufs[depth + 1];
    const baseOff = bestFi * N;
    let nLeft = 0;
    for (let i = start; i < end; i++) {
      if (bins[baseOff + buf[i]] <= bestBin) nLeft++;
    }
    let lPos = start;
    let rPos = start + nLeft;
    for (let i = start; i < end; i++) {
      const loc = buf[i];
      if (bins[baseOff + loc] <= bestBin) nextBuf[lPos++] = loc;
      else nextBuf[rPos++] = loc;
    }

    let leftMin = minVal;
    let leftMax = maxVal;
    let rightMin = minVal;
    let rightMax = maxVal;
    if (mono === 1) {
      let mid = round6(0.5 * (bestWL + bestWR));
      if (mid < minVal) mid = minVal;
      else if (mid > maxVal) mid = maxVal;
      leftMax = Math.min(maxVal, mid);
      rightMin = Math.max(minVal, mid);
    } else if (mono === -1) {
      let mid = round6(0.5 * (bestWL + bestWR));
      if (mid < minVal) mid = minVal;
      else if (mid > maxVal) mid = maxVal;
      leftMin = Math.max(minVal, mid);
      rightMax = Math.min(maxVal, mid);
    }

    lNode[nodeIdx] = buildNode(start, start + nLeft, depth + 1, leftMin, leftMax);
    rNode[nodeIdx] = buildNode(start + nLeft, end, depth + 1, rightMin, rightMax);
    return nodeIdx;
  };

  buildNode(0, N, 0, -Infinity, Infinity);

  return {
    tree: { f: fNode, v: vNode, l: lNode, r: rNode },
    featGain,
  };
}

/** Train a GBDT ensemble and return both the full model and per-checkpoint tree prefixes. */
export function fitGbdt({
  rows,
  trainRowIndices,
  weights,
  featureIndices,
  crnPairs = [],
  numTrees = 120,
  maxDepth = 3,
  learningRate = 0.05,
  lambdaL2 = 10,
  minChildWeight = 12,
  gammaMinGain = 0.02,
  colSubsample = 0.8,
  deltaAuxLambda = 0,
  monotoneConstraints = buildMonotoneConstraintArray(),
  seed = 2026022,
  cache = null,
}) {
  const N = trainRowIndices.length;
  const localCache = cache ?? buildHistogramCache(rows, trainRowIndices, featureIndices);
  const globalToLocal = new Int32Array(rows.length).fill(-1);
  for (let i = 0; i < N; i++) globalToLocal[trainRowIndices[i]] = i;

  // Map CRN pair row indices to local indices (only keep pairs where all rows belong to trainRowIndices)
  const localPairs = [];
  if (deltaAuxLambda > 0 && crnPairs.length > 0) {
    for (const p of crnPairs) {
      const locA = p.rowsA.map(gi => globalToLocal[gi]);
      const locB = p.rowsB.map(gi => globalToLocal[gi]);
      if (locA.every(k => k >= 0) && locB.every(k => k >= 0)) {
        localPairs.push({ locA, locB, targetDelta: p.targetDelta, weight: p.weight });
      }
    }
  }

  let wSum = 0;
  let wySum = 0;
  for (let i = 0; i < N; i++) {
    const gi = trainRowIndices[i];
    const w = weights[gi];
    wSum += w;
    wySum += w * rows[gi].y;
  }
  const baseProb = clampProb(wSum > 0 ? wySum / wSum : 0.5);
  const baseLogit = round6(Math.log(baseProb / (1 - baseProb)));

  const Fpred = new Float64Array(N).fill(baseLogit);
  const gArr = new Float64Array(N);
  const hArr = new Float64Array(N);
  const pArr = new Float64Array(N);
  const trees = [];
  const totalFeatGain = new Float64Array(SHADOW22_FEATURE_KEYS.length);
  const rng = mulberry32(seed);
  const scratch = {
    histG: new Float64Array(MAX_BINS + 2),
    histH: new Float64Array(MAX_BINS + 2),
    depthBufs: Array.from({ length: maxDepth + 1 }, () => new Int32Array(N)),
  };

  for (let t = 0; t < numTrees; t++) {
    for (let i = 0; i < N; i++) {
      const gi = trainRowIndices[i];
      const p = sigmoidExact(Fpred[i]);
      pArr[i] = p;
      const w = weights[gi];
      gArr[i] = w * (p - rows[gi].y);
      hArr[i] = w * Math.max(p * (1 - p), 1e-5);
    }

    // Optional M2 pairwise CRN delta auxiliary loss (Gauss-Newton gradient & diagonal Hessian)
    if (deltaAuxLambda > 0 && localPairs.length > 0) {
      for (let pi = 0; pi < localPairs.length; pi++) {
        const pair = localPairs[pi];
        const nA = pair.locA.length;
        const nB = pair.locB.length;
        let qA = 0;
        for (let k = 0; k < nA; k++) qA += pArr[pair.locA[k]];
        qA /= nA;
        let qB = 0;
        for (let k = 0; k < nB; k++) qB += pArr[pair.locB[k]];
        qB /= nB;
        const err = (qA - qB) - pair.targetDelta;
        const coef = deltaAuxLambda * pair.weight;
        for (let k = 0; k < nA; k++) {
          const loc = pair.locA[k];
          const dp = pArr[loc] * (1 - pArr[loc]);
          gArr[loc] += (coef / nA) * err * dp;
          hArr[loc] += (coef / (nA * nA)) * dp * dp;
        }
        for (let k = 0; k < nB; k++) {
          const loc = pair.locB[k];
          const dp = pArr[loc] * (1 - pArr[loc]);
          gArr[loc] -= (coef / nB) * err * dp;
          hArr[loc] += (coef / (nB * nB)) * dp * dp;
        }
      }
    }

    const { tree, featGain } = fitOneTree(localCache, gArr, hArr, {
      maxDepth,
      lambdaL2,
      minChildWeight,
      gammaMinGain,
      colSubsample,
      monotoneConstraints,
      rng,
      scratch,
    });
    trees.push(tree);
    for (let f = 0; f < totalFeatGain.length; f++) totalFeatGain[f] += featGain[f];

    // Update predictions using EXACT quantized tree (matches TS inference bit-for-bit!)
    for (let i = 0; i < N; i++) {
      const gi = trainRowIndices[i];
      const { f, v, l, r } = tree;
      let node = 0;
      const x = rows[gi].x;
      while (f[node] >= 0) {
        node = x[f[node]] <= v[node] ? l[node] : r[node];
      }
      Fpred[i] += learningRate * v[node];
    }
  }

  return {
    baseLogit,
    learningRate,
    shopLogitOffset: 0,
    exitLogitOffset: 0,
    temperature: 1,
    trees,
    totalFeatGain,
  };
}

/** Fit paired `H` vs `B` logit offset `exitLogitOffset` strictly on inner-OOF logits so that
 * mean paired `E[p_H - p_B] == E[y_H - y_B]` (1D monotone Newton/bisection solve). */
export function fitPairedPhaseOffset(prefixes, rows, rawLogits, prefixIdxList) {
  const hbPairs = [];
  for (const pIdx of prefixIdxList) {
    const p = prefixes[pIdx];
    const hold = p.branches.find(b => b.head === 'B');
    if (!hold) continue;
    const bLogit = rawLogits[hold.rowIndices[0]];
    for (const br of p.branches) {
      if (br.head !== 'H') continue;
      let qH = 0;
      for (const rIdx of br.rowIndices) qH += sigmoidExact(rawLogits[rIdx]);
      qH /= br.rowIndices.length;
      hbPairs.push({ qH, bLogit, targetDiff: br.winProb - hold.winProb });
    }
  }
  if (!hbPairs.length) return 0;

  // Solve f(delta) = mean(qH - sigmoid(bLogit + delta) - targetDiff) = 0
  // Note: as delta increases, sigmoid(bLogit + delta) increases -> f(delta) strictly DECREASES!
  const evalBias = delta => {
    let sum = 0;
    for (const item of hbPairs) {
      sum += (item.qH - sigmoidExact(item.bLogit + delta)) - item.targetDiff;
    }
    return sum / hbPairs.length;
  };
  let lo = -1.5;
  let hi = 1.5;
  for (let it = 0; it < 45; it++) {
    const mid = 0.5 * (lo + hi);
    if (evalBias(mid) > 0) lo = mid;
    else hi = mid;
  }
  return round6(0.5 * (lo + hi));
}

/** Jointly fit `(temperature T >= 1, shopLogitOffset, exitLogitOffset)` strictly on inner-OOF logits
 * to minimize run-weighted pairwise CRN MSE (`pairsVsPi0`) with a mild marginal LogLoss guardrail,
 * while recentering `shopLogitOffset` so marginal probabilities stay calibrated at any `T >= 1`. */
export function fitJointPairwiseCalibration(
  prefixes,
  rows,
  rawLogits,
  weights,
  prefixIdxList,
  { allowExitOffset = true, logLossPenalty = 0.015 } = {},
) {
  const prefSet = new Set(prefixIdxList);
  const runCounts = new Map();
  let nPref = 0;
  for (const pIdx of prefixIdxList) {
    const p = prefixes[pIdx];
    nPref++;
    runCounts.set(p.runKey, (runCounts.get(p.runKey) ?? 0) + 1);
  }
  const scale = nPref / Math.max(1, runCounts.size);

  // Collect weighted marginal rows and weighted pairwise CRN contrasts (pi0 vs alt)
  const evalRows = [];
  let totalRowWeight = 0;
  let targetWeightedY = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!prefSet.has(r.prefixIdx)) continue;
    const w = weights[i];
    if (w <= 0) continue;
    evalRows.push({ rowIdx: i, isExit: r.phase === 'EXIT', y: r.y, w, raw: rawLogits[i] });
    totalRowWeight += w;
    targetWeightedY += w * r.y;
  }
  const targetMeanY = totalRowWeight > 0 ? targetWeightedY / totalRowWeight : 0.5;

  const pairs = [];
  let totalPairWeight = 0;
  for (const pIdx of prefixIdxList) {
    const p = prefixes[pIdx];
    const pList = p.pairsVsPi0 ?? [];
    if (!pList.length) continue;
    const wPair = (scale / (runCounts.get(p.runKey) ?? 1)) / pList.length;
    const pi0 = p.branches[0];
    for (const pair of pList) {
      const alt = p.branches[pair.altActionIndex];
      pairs.push({
        altRows: alt.rowIndices.map(ri => ({ raw: rawLogits[ri], isExit: rows[ri].phase === 'EXIT' })),
        pi0Rows: pi0.rowIndices.map(ri => ({ raw: rawLogits[ri], isExit: rows[ri].phase === 'EXIT' })),
        obsDelta: pair.deltaWinProb,
        w: wPair,
      });
      totalPairWeight += wPair;
    }
  }
  if (!pairs.length || !evalRows.length) {
    return { temperature: 1, shopLogitOffset: 0, exitLogitOffset: 0 };
  }

  // Solve 1D recentering shift `c0` so weighted mean predicted prob equals `targetMeanY`
  const solveRecenterShift = (T, deltaExit) => {
    const invT = 1 / T;
    let lo = -1.5;
    let hi = 1.5;
    for (let it = 0; it < 22; it++) {
      const mid = 0.5 * (lo + hi);
      let pSum = 0;
      for (let i = 0; i < evalRows.length; i++) {
        const er = evalRows[i];
        pSum += er.w * sigmoidExact(er.raw * invT + mid + (er.isExit ? deltaExit : 0));
      }
      if (pSum / totalRowWeight < targetMeanY) lo = mid;
      else hi = mid;
    }
    return 0.5 * (lo + hi);
  };

  const scoreCandidate = (T, deltaExit) => {
    const c0 = solveRecenterShift(T, deltaExit);
    const invT = 1 / T;
    let pairMse = 0;
    for (let i = 0; i < pairs.length; i++) {
      const pr = pairs[i];
      let qAlt = 0;
      for (let k = 0; k < pr.altRows.length; k++) {
        const r = pr.altRows[k];
        qAlt += sigmoidExact(r.raw * invT + c0 + (r.isExit ? deltaExit : 0));
      }
      qAlt /= pr.altRows.length;
      let qPi0 = 0;
      for (let k = 0; k < pr.pi0Rows.length; k++) {
        const r = pr.pi0Rows[k];
        qPi0 += sigmoidExact(r.raw * invT + c0 + (r.isExit ? deltaExit : 0));
      }
      qPi0 /= pr.pi0Rows.length;
      const err = (qAlt - qPi0) - pr.obsDelta;
      pairMse += pr.w * err * err;
    }
    pairMse /= totalPairWeight;

    let ll = 0;
    for (let i = 0; i < evalRows.length; i++) {
      const er = evalRows[i];
      const p = clampProb(sigmoidExact(er.raw * invT + c0 + (er.isExit ? deltaExit : 0)));
      ll += er.w * (-(er.y * Math.log(p) + (1 - er.y) * Math.log(1 - p)));
    }
    ll /= totalRowWeight;
    return { obj: pairMse + logLossPenalty * ll, pairMse, ll, c0 };
  };

  // Coarse 2D grid search over T in [1.0, 3.5] and deltaExit in [-0.25, +0.25] (or 0)
  let best = { obj: Infinity, T: 1.0, deltaExit: 0, c0: 0 };
  const exitGridCoarse = allowExitOffset
    ? Array.from({ length: 21 }, (_, k) => round6(-0.25 + k * 0.025))
    : [0];
  for (let tStep = 0; tStep <= 25; tStep++) {
    const T = round6(1.0 + tStep * 0.1);
    for (const deltaExit of exitGridCoarse) {
      const res = scoreCandidate(T, deltaExit);
      if (res.obj < best.obj) best = { obj: res.obj, T, deltaExit, c0: res.c0 };
    }
  }

  // Fine local refinement around coarse winner
  const tMin = Math.max(1.0, best.T - 0.12);
  const tMax = Math.min(4.0, best.T + 0.12);
  const exitGridFine = allowExitOffset
    ? Array.from({ length: 13 }, (_, k) => round6(best.deltaExit - 0.03 + k * 0.005))
    : [0];
  for (let t = tMin; t <= tMax + 1e-9; t += 0.02) {
    const T = round6(t);
    for (const deltaExit of exitGridFine) {
      const res = scoreCandidate(T, deltaExit);
      if (res.obj < best.obj) best = { obj: res.obj, T, deltaExit, c0: res.c0 };
    }
  }

  return {
    temperature: round6(best.T),
    shopLogitOffset: round6(best.c0),
    exitLogitOffset: round6(best.c0 + best.deltaExit),
  };
}

function predictRawLogitsForIndices(model, rows, indices, maxTrees = null) {
  const nTrees = maxTrees !== null ? Math.min(maxTrees, model.trees.length) : model.trees.length;
  const subModel = nTrees === model.trees.length ? model : { ...model, trees: model.trees.slice(0, nTrees) };
  const out = new Float64Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const r = rows[indices[i]];
    out[i] = predictShadow22ValueFromVector(r.x, r.phase, subModel).rawLogit;
  }
  return out;
}

function weightedLogLossFromLogits(rows, indices, weights, logits, exitOffset = 0) {
  let wSum = 0;
  let loss = 0;
  for (let i = 0; i < indices.length; i++) {
    const gi = indices[i];
    const r = rows[gi];
    const w = weights[gi];
    const p = clampProb(sigmoidExact(logits[i] + (r.phase === 'EXIT' ? exitOffset : 0)));
    const y = r.y;
    loss += w * (-(y * Math.log(p) + (1 - y) * Math.log(1 - p)));
    wSum += w;
  }
  return wSum > 0 ? loss / wSum : Infinity;
}

/** Run inner 4-fold CV strictly inside the 4 training folds to select regularizer + tree count
 * AND compute clean inner-OOF logits for unbiased M1/M2 paired phase offset calibration. */
function selectHyperparamsInnerCv({
  prefixes,
  rows,
  trainFolds,
  featureIndices,
  deltaAuxLambdas = [0],
  phaseFilter = null, // null = shared H/B, 'SHOP' = H only, 'EXIT' = B only
}) {
  const trainFoldSet = new Set(trainFolds);
  const trainPrefixSet = new Set(prefixes.filter(p => trainFoldSet.has(p.fold)).map(p => p.prefixIdx));
  const fullTrainWeights = computeHierarchicalWeights(prefixes, rows, trainPrefixSet);

  // Prebuild inner fold splits & histogram caches once across all hyperparameter trials!
  const innerSplits = trainFolds.map(valFold => {
    const innerTrainFolds = new Set(trainFolds.filter(f => f !== valFold));
    const innerTrainPrefSet = new Set(prefixes.filter(p => innerTrainFolds.has(p.fold)).map(p => p.prefixIdx));
    const innerValPrefSet = new Set(prefixes.filter(p => p.fold === valFold).map(p => p.prefixIdx));
    const innerWeights = computeHierarchicalWeights(prefixes, rows, innerTrainPrefSet);
    const valWeights = computeHierarchicalWeights(prefixes, rows, innerValPrefSet);
    const innerTrainRows = rows
      .filter(r => innerTrainPrefSet.has(r.prefixIdx) && (!phaseFilter || r.phase === phaseFilter))
      .map(r => r.rowIdx);
    const innerValRows = rows
      .filter(r => innerValPrefSet.has(r.prefixIdx) && (!phaseFilter || r.phase === phaseFilter))
      .map(r => r.rowIdx);
    const cache = buildHistogramCache(rows, innerTrainRows, featureIndices);
    const crnPairs = deltaAuxLambdas.some(l => l > 0) ? buildTrainingCrnPairs(prefixes, innerTrainPrefSet) : [];
    return { valFold, innerValPrefSet, innerWeights, valWeights, innerTrainRows, innerValRows, cache, crnPairs };
  });

  const grid = [];
  const depths = [2, 3];
  const minChilds = phaseFilter === 'EXIT' ? [6, 12, 20] : [12, 24, 36];
  const l2s = [10, 25, 50];
  for (const deltaAuxLambda of deltaAuxLambdas) {
    for (const maxDepth of depths) {
      for (const minChildWeight of minChilds) {
        for (const lambdaL2 of l2s) {
          grid.push({ maxDepth, minChildWeight, lambdaL2, deltaAuxLambda, learningRate: 0.05 });
        }
      }
    }
  }

  const monoArr = buildMonotoneConstraintArray();
  const usePairSelectionObj = deltaAuxLambdas.some(l => l > 0) && !phaseFilter;

  let bestScore = Infinity;
  let bestCfg = null;
  let bestInnerOofLogits = null;

  // Also track best lambda=0 LogLoss-only winner in the same sweep so M0/M1 and M2 share 100% of lambda=0 inner CV!
  let bestLam0Score = Infinity;
  let bestLam0Cfg = null;
  let bestLam0InnerOofLogits = null;

  for (let gIdx = 0; gIdx < grid.length; gIdx++) {
    const cfg = grid[gIdx];
    const maxTrees = TREE_CHECKPOINTS[TREE_CHECKPOINTS.length - 1];
    const foldModels = innerSplits.map((sp, sIdx) =>
      fitGbdt({
        rows,
        trainRowIndices: sp.innerTrainRows,
        weights: sp.innerWeights,
        featureIndices,
        crnPairs: sp.crnPairs,
        numTrees: maxTrees,
        maxDepth: cfg.maxDepth,
        learningRate: cfg.learningRate,
        lambdaL2: cfg.lambdaL2,
        minChildWeight: cfg.minChildWeight,
        gammaMinGain: 0.02,
        colSubsample: featureIndices.length > 15 ? 0.75 : 1.0,
        deltaAuxLambda: cfg.deltaAuxLambda,
        monotoneConstraints: monoArr,
        seed: 202600 + gIdx * 17 + sIdx * 31,
        cache: sp.cache,
      }),
    );

    // Incrementally advance inner-OOF logits across TREE_CHECKPOINTS (bit-for-bit identical, 3.25× faster!)
    const curSplitLogits = innerSplits.map((sp, sIdx) =>
      new Float64Array(sp.innerValRows.length).fill(foldModels[sIdx].baseLogit),
    );
    let prevTrees = 0;

    for (const nTrees of TREE_CHECKPOINTS) {
      let totalValLoss = 0;
      let totalValWeight = 0;
      const innerOofLogits = new Float64Array(rows.length);

      for (let sIdx = 0; sIdx < innerSplits.length; sIdx++) {
        const sp = innerSplits[sIdx];
        const m = foldModels[sIdx];
        const logits = curSplitLogits[sIdx];
        const lr = m.learningRate;
        const limit = Math.min(nTrees, m.trees.length);
        for (let i = 0; i < sp.innerValRows.length; i++) {
          const gi = sp.innerValRows[i];
          const x = rows[gi].x;
          let z = logits[i];
          for (let t = prevTrees; t < limit; t++) {
            const { f, v, l, r } = m.trees[t];
            let node = 0;
            while (f[node] >= 0) {
              node = x[f[node]] <= v[node] ? l[node] : r[node];
            }
            z += lr * v[node];
          }
          logits[i] = z;
          innerOofLogits[gi] = z;
          const w = fullTrainWeights[gi];
          const p = clampProb(sigmoidExact(z));
          const y = rows[gi].y;
          totalValLoss += w * (-(y * Math.log(p) + (1 - y) * Math.log(1 - p)));
          totalValWeight += w;
        }
      }
      prevTrees = nTrees;

      const ll = totalValWeight > 0 ? totalValLoss / totalValWeight : Infinity;
      if (cfg.deltaAuxLambda === 0 && ll < bestLam0Score) {
        bestLam0Score = ll;
        bestLam0Cfg = { ...cfg, numTrees: nTrees };
        bestLam0InnerOofLogits = innerOofLogits;
      }

      let obj = ll;
      if (usePairSelectionObj) {
        // Include inner-OOF CRN delta MSE so lambda_delta and regularization optimize causal ΔQ accuracy!
        let dMse = 0;
        let dCnt = 0;
        for (const pIdx of trainPrefixSet) {
          const p = prefixes[pIdx];
          const qOf = br => {
            let s = 0;
            for (const ri of br.rowIndices) s += sigmoidExact(innerOofLogits[ri]);
            return s / br.rowIndices.length;
          };
          const q0 = qOf(p.branches[0]);
          for (const pair of p.pairsVsPi0) {
            const alt = p.branches[pair.altActionIndex];
            const dHat = qOf(alt) - q0;
            dMse += (dHat - pair.deltaWinProb) ** 2;
            dCnt++;
          }
        }
        obj = ll + 3.0 * (dCnt > 0 ? dMse / dCnt : 0);
      }

      if (obj < bestScore) {
        bestScore = obj;
        bestCfg = { ...cfg, numTrees: nTrees };
        bestInnerOofLogits = innerOofLogits;
      }
    }
  }

  return {
    bestCfg,
    bestInnerOofLogits,
    bestLam0Cfg,
    bestLam0InnerOofLogits,
    fullTrainWeights,
    trainPrefixSet,
  };
}

function pearsonCorr(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  return dx > 0 && dy > 0 ? round4(num / Math.sqrt(dx * dy)) : null;
}

function spearmanCorr(xs, ys) {
  const rankify = arr => {
    const idx = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const r = new Float64Array(arr.length);
    for (let i = 0; i < idx.length; ) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1].v === idx[i].v) j++;
      const avg = 0.5 * (i + j) + 1;
      for (let k = i; k <= j; k++) r[idx[k].i] = avg;
      i = j + 1;
    }
    return r;
  };
  if (xs.length < 2) return null;
  return pearsonCorr(rankify(xs), rankify(ys));
}

function evalProbSlice(sliceRows, probs) {
  const n = sliceRows.length;
  if (!n) return { n: 0, brier: null, logLoss: null, meanPred: null, meanObs: null, ece: null };
  let brier = 0;
  let ll = 0;
  let sumP = 0;
  let sumY = 0;
  const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, y: 0 }));
  for (const r of sliceRows) {
    const p = clampProb(probs[r.rowIdx]);
    const y = r.y;
    brier += (p - y) ** 2;
    ll += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    sumP += p;
    sumY += y;
    const b = Math.min(9, Math.floor(p * 10));
    bins[b].n++;
    bins[b].p += p;
    bins[b].y += y;
  }
  let ece = 0;
  for (const b of bins) if (b.n > 0) ece += (b.n / n) * Math.abs(b.p / b.n - b.y / b.n);
  return {
    n,
    brier: round4(brier / n),
    logLoss: round4(ll / n),
    meanPred: round4(sumP / n),
    meanObs: round4(sumY / n),
    ece: round4(ece),
  };
}

/** Full Gate-B diagnostic evaluator given predicted win probabilities for every row in a split. */
export function evaluateGateB(name, prefixes, rows, probs) {
  const byRole = {
    all: evalProbSlice(rows, probs),
    H_all: evalProbSlice(rows.filter(r => r.phase === 'SHOP'), probs),
    B_exit: evalProbSlice(rows.filter(r => r.phase === 'EXIT'), probs),
    H_root: evalProbSlice(rows.filter(r => r.role === 'H_root'), probs),
    H_det: evalProbSlice(rows.filter(r => r.role === 'H_det'), probs),
    H_reveal: evalProbSlice(rows.filter(r => r.role === 'H_reveal'), probs),
  };

  // Calibration by Ante stratum (evaluated on prefix-level branch rows: B_exit + H_det + H_root)
  const byStratum = {};
  for (const st of ['A1_A2', 'A3_A5', 'A6_A7', 'A8']) {
    byStratum[st] = {
      H: evalProbSlice(rows.filter(r => r.stratum === st && r.phase === 'SHOP'), probs),
      B: evalProbSlice(rows.filter(r => r.stratum === st && r.phase === 'EXIT'), probs),
    };
  }

  // Calibration by action kind (on branch predictions: 1 mean prediction per branch!)
  const branchActionAcc = new Map();
  const qOfBranch = br => {
    let s = 0;
    for (const ri of br.rowIndices) s += probs[ri];
    return s / br.rowIndices.length;
  };
  for (const p of prefixes) {
    for (const br of p.branches) {
      const q = qOfBranch(br);
      const list = branchActionAcc.get(br.actionKind) ?? [];
      list.push({ p: q, y: br.winProb });
      branchActionAcc.set(br.actionKind, list);
    }
  }
  const byActionKind = Object.fromEntries(
    [...branchActionAcc.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([kind, arr]) => {
        const n = arr.length;
        const meanPred = arr.reduce((s, x) => s + x.p, 0) / n;
        const meanObs = arr.reduce((s, x) => s + x.y, 0) / n;
        const brier = arr.reduce((s, x) => s + (x.p - x.y) ** 2, 0) / n;
        return [kind, {
          branches: n,
          brier: round4(brier),
          meanPred: round4(meanPred),
          meanObs: round4(meanObs),
          biasPp: +((meanPred - meanObs) * 100).toFixed(2),
        }];
      }),
  );

  // Paired H vs B bias across all (H_branch, B_hold) pairs inside each prefix
  const hbBiasObs = [];
  for (const p of prefixes) {
    const hold = p.branches.find(b => b.head === 'B');
    if (!hold) continue;
    const qB = qOfBranch(hold);
    for (const br of p.branches) {
      if (br.head !== 'H') continue;
      const qH = qOfBranch(br);
      hbBiasObs.push({ runKey: p.runKey, value: (qH - qB) - (br.winProb - hold.winProb) });
    }
  }
  const pairedBiasHB = computeClusteredMeanStats(hbBiasObs);

  // Paired ΔQ MSE, dispersion, OLS slope & correlation vs ΔQ^CRN (global + key categories + OVERCAP breakdown)
  const evalDeltaGroup = pairList => {
    const n = pairList.length;
    if (!n) {
      return {
        n: 0, mse: null, mseZero: null, skillPct: null, pearson: null, spearman: null,
        meanPredPp: null, meanObsPp: null, biasPp: null, sdPredPp: null, sdObsPp: null, olsSlope: null,
      };
    }
    const preds = [];
    const obs = [];
    let mse = 0;
    let mseZero = 0;
    let sumP = 0;
    let sumO = 0;
    for (const x of pairList) {
      preds.push(x.predDelta);
      obs.push(x.obsDelta);
      mse += (x.predDelta - x.obsDelta) ** 2;
      mseZero += x.obsDelta ** 2;
      sumP += x.predDelta;
      sumO += x.obsDelta;
    }
    mse /= n;
    mseZero /= n;
    const meanP = sumP / n;
    const meanO = sumO / n;
    let varP = 0;
    let varO = 0;
    let cov = 0;
    for (let i = 0; i < n; i++) {
      const dp = preds[i] - meanP;
      const dobs = obs[i] - meanO;
      varP += dp * dp;
      varO += dobs * dobs;
      cov += dp * dobs;
    }
    varP /= n;
    varO /= n;
    cov /= n;
    return {
      n,
      mse: round4(mse),
      mseZero: round4(mseZero),
      skillPct: mseZero > 0 ? +((1 - mse / mseZero) * 100).toFixed(2) : 0,
      pearson: pearsonCorr(preds, obs),
      spearman: spearmanCorr(preds, obs),
      meanPredPp: +(meanP * 100).toFixed(2),
      meanObsPp: +(meanO * 100).toFixed(2),
      biasPp: +((meanP - meanO) * 100).toFixed(2),
      sdPredPp: +(Math.sqrt(varP) * 100).toFixed(2),
      sdObsPp: +(Math.sqrt(varO) * 100).toFixed(2),
      olsSlope: varP > 1e-12 ? +((cov / varP).toFixed(3)) : null,
    };
  };

  const allPairs = [];
  for (const p of prefixes) {
    const q0 = qOfBranch(p.branches[0]);
    for (const pair of p.pairsVsPi0) {
      const alt = p.branches[pair.altActionIndex];
      allPairs.push({
        runKey: p.runKey,
        category: pair.category,
        detOnly: !p.branches[0].stochastic && !alt.stochastic,
        predDelta: qOfBranch(alt) - q0,
        obsDelta: pair.deltaWinProb,
      });
    }
  }
  const deltaQ = {
    all: evalDeltaGroup(allPairs),
    detOnly: evalDeltaGroup(allPairs.filter(x => x.detOnly)),
    SLOT_LOCK_SWAP_SCALER: evalDeltaGroup(allPairs.filter(x => x.category === 'SLOT_LOCK_SWAP_SCALER')),
    OVERCAP_ALL: evalDeltaGroup(allPairs.filter(x => x.category.startsWith('OVERCAP_'))),
    OVERCAP_HOLD_VS_PACK: evalDeltaGroup(allPairs.filter(x => x.category === 'OVERCAP_HOLD_VS_PACK')),
    OVERCAP_HOLD_VS_VOUCHER: evalDeltaGroup(allPairs.filter(x => x.category === 'OVERCAP_HOLD_VS_VOUCHER')),
    OVERCAP_HOLD_VS_REROLL: evalDeltaGroup(allPairs.filter(x => x.category === 'OVERCAP_HOLD_VS_REROLL')),
    A1_A2_INTEREST_VS_SPEND: evalDeltaGroup(allPairs.filter(x => x.category === 'A1_A2_INTEREST_VS_SPEND')),
    A8_CLOSING_ALT: evalDeltaGroup(allPairs.filter(x => x.category === 'A8_CLOSING_ALT')),
  };

  // Out-of-sample chosen decision advantage vs π₀ across margins tau in {0, 0.01, 0.02, 0.03}
  const evalPolicyAtMargin = tau => {
    const prefixGains = [];
    const byFoldObs = new Map();
    const switchKinds = {};
    let switches = 0;
    for (const p of prefixes) {
      const q0 = qOfBranch(p.branches[0]);
      let bestIdx = 0;
      let bestQ = q0;
      for (let i = 1; i < p.branches.length; i++) {
        const qi = qOfBranch(p.branches[i]);
        if (qi > bestQ && (qi - q0) > tau) {
          bestQ = qi;
          bestIdx = i;
        }
      }
      const gain = p.branches[bestIdx].winProb - p.branches[0].winProb;
      if (bestIdx !== 0) {
        switches++;
        const k = p.branches[bestIdx].category;
        switchKinds[k] = (switchKinds[k] ?? 0) + 1;
      }
      const obs = { runKey: p.runKey, value: gain };
      prefixGains.push(obs);
      const fl = byFoldObs.get(p.fold) ?? [];
      fl.push(obs);
      byFoldObs.set(p.fold, fl);
    }
    const overall = computeClusteredMeanStats(prefixGains);
    const byFold = Object.fromEntries(
      [...byFoldObs.entries()].sort().map(([f, list]) => {
        const st = computeClusteredMeanStats(list);
        return [f, { prefixes: st.n, runs: st.uniqueRuns, gainPp: st.meanPp, clusterSePp: st.clusterSePp }];
      }),
    );
    return {
      marginPp: +(tau * 100).toFixed(1),
      prefixes: prefixes.length,
      switches,
      switchRatePct: +((100 * switches) / Math.max(1, prefixes.length)).toFixed(1),
      meanGainPp: overall.meanPp,
      clusterSePp: overall.clusterSePp,
      naiveSePp: overall.naiveSePp,
      byFold,
      topSwitchCategories: Object.fromEntries(Object.entries(switchKinds).sort((a, b) => b[1] - a[1]).slice(0, 6)),
    };
  };

  const decisionPolicy = {
    tau0: evalPolicyAtMargin(0),
    tau1pp: evalPolicyAtMargin(0.01),
    tau2pp: evalPolicyAtMargin(0.02),
    tau3pp: evalPolicyAtMargin(0.03),
    tau4pp: evalPolicyAtMargin(0.04),
    tau5pp: evalPolicyAtMargin(0.05),
    tau6pp: evalPolicyAtMargin(0.06),
  };

  return {
    name,
    byRole,
    byStratum,
    byActionKind,
    pairedBiasHB: {
      pairs: pairedBiasHB.n,
      uniqueRuns: pairedBiasHB.uniqueRuns,
      biasPp: pairedBiasHB.meanPp,
      clusterSePp: pairedBiasHB.clusterSePp,
    },
    deltaQ,
    decisionPolicy,
  };
}

/** Run full 5-fold outer CV for a variant on `train_core` + train final `train_core` model for `train_cal`. */
function runVariantExperiment({
  name,
  core,
  cal,
  featureIndices,
  calibrationMode = 'none', // 'none' | 'temp_only' | 'joint_temp_exit'
  deltaAuxLambdas = [0],
  separateHB = false,
}) {
  const oofProbs = new Float64Array(core.rows.length);
  const outerConfigs = [];
  const monoArr = buildMonotoneConstraintArray();

  for (let fIdx = 0; fIdx < FOLD_NAMES.length; fIdx++) {
    const valFold = FOLD_NAMES[fIdx];
    const trainFolds = FOLD_NAMES.filter(f => f !== valFold);
    const valRowIndices = core.rows.filter(r => r.fold === valFold).map(r => r.rowIdx);

    if (separateHB) {
      const selH = selectHyperparamsInnerCv({
        prefixes: core.prefixes, rows: core.rows, trainFolds, featureIndices, deltaAuxLambdas: [0], phaseFilter: 'SHOP',
      });
      const selB = selectHyperparamsInnerCv({
        prefixes: core.prefixes, rows: core.rows, trainFolds, featureIndices, deltaAuxLambdas: [0], phaseFilter: 'EXIT',
      });
      const trainRowsH = core.rows.filter(r => selH.trainPrefixSet.has(r.prefixIdx) && r.phase === 'SHOP').map(r => r.rowIdx);
      const trainRowsB = core.rows.filter(r => selB.trainPrefixSet.has(r.prefixIdx) && r.phase === 'EXIT').map(r => r.rowIdx);
      const modelH = fitGbdt({
        rows: core.rows, trainRowIndices: trainRowsH, weights: selH.fullTrainWeights, featureIndices,
        ...selH.bestCfg, gammaMinGain: 0.02, colSubsample: 0.75, monotoneConstraints: monoArr, seed: 3000 + fIdx,
      });
      const modelB = fitGbdt({
        rows: core.rows, trainRowIndices: trainRowsB, weights: selB.fullTrainWeights, featureIndices,
        ...selB.bestCfg, gammaMinGain: 0.02, colSubsample: 0.75, monotoneConstraints: monoArr, seed: 4000 + fIdx,
      });
      for (const ri of valRowIndices) {
        const r = core.rows[ri];
        oofProbs[ri] = predictShadow22ValueFromVector(r.x, r.phase, r.phase === 'SHOP' ? modelH : modelB).winProb;
      }
      outerConfigs.push({ fold: valFold, H: selH.bestCfg, B: selB.bestCfg });
      continue;
    }

    const sel = selectHyperparamsInnerCv({
      prefixes: core.prefixes,
      rows: core.rows,
      trainFolds,
      featureIndices,
      deltaAuxLambdas,
    });
    const trainRowIndices = core.rows.filter(r => sel.trainPrefixSet.has(r.prefixIdx)).map(r => r.rowIdx);
    const crnPairs = sel.bestCfg.deltaAuxLambda > 0 ? buildTrainingCrnPairs(core.prefixes, sel.trainPrefixSet) : [];
    const model = fitGbdt({
      rows: core.rows,
      trainRowIndices,
      weights: sel.fullTrainWeights,
      featureIndices,
      crnPairs,
      ...sel.bestCfg,
      gammaMinGain: 0.02,
      colSubsample: featureIndices.length > 15 ? 0.75 : 1.0,
      monotoneConstraints: monoArr,
      seed: 1000 + fIdx * 97,
    });

    let calParams = { temperature: 1, shopLogitOffset: 0, exitLogitOffset: 0 };
    if (calibrationMode === 'temp_only' || calibrationMode === 'joint_temp_exit') {
      calParams = fitJointPairwiseCalibration(
        core.prefixes,
        core.rows,
        sel.bestInnerOofLogits,
        sel.fullTrainWeights,
        [...sel.trainPrefixSet],
        { allowExitOffset: calibrationMode === 'joint_temp_exit' },
      );
    }
    model.temperature = calParams.temperature;
    model.shopLogitOffset = calParams.shopLogitOffset;
    model.exitLogitOffset = calParams.exitLogitOffset;
    outerConfigs.push({
      fold: valFold,
      ...sel.bestCfg,
      temperature: calParams.temperature,
      shopOffset: calParams.shopLogitOffset,
      exitOffset: calParams.exitLogitOffset,
      phaseDeltaExit: round6(calParams.exitLogitOffset - calParams.shopLogitOffset),
    });

    for (const ri of valRowIndices) {
      const r = core.rows[ri];
      oofProbs[ri] = predictShadow22ValueFromVector(r.x, r.phase, model).winProb;
    }
  }

  const oofEval = evaluateGateB(`${name}:OOF_5fold`, core.prefixes, core.rows, oofProbs);

  // Train final model strictly on ALL 5 folds of `train_core` (NEVER touches `train_cal`!)
  let finalModel = null;
  let finalModelH = null;
  let finalModelB = null;
  let finalHyperparams = null;
  const calProbs = new Float64Array(cal.rows.length);

  if (separateHB) {
    const selH = selectHyperparamsInnerCv({
      prefixes: core.prefixes, rows: core.rows, trainFolds: FOLD_NAMES, featureIndices, deltaAuxLambdas: [0], phaseFilter: 'SHOP',
    });
    const selB = selectHyperparamsInnerCv({
      prefixes: core.prefixes, rows: core.rows, trainFolds: FOLD_NAMES, featureIndices, deltaAuxLambdas: [0], phaseFilter: 'EXIT',
    });
    const allTrainH = core.rows.filter(r => r.phase === 'SHOP').map(r => r.rowIdx);
    const allTrainB = core.rows.filter(r => r.phase === 'EXIT').map(r => r.rowIdx);
    finalModelH = fitGbdt({
      rows: core.rows, trainRowIndices: allTrainH, weights: selH.fullTrainWeights, featureIndices,
      ...selH.bestCfg, gammaMinGain: 0.02, colSubsample: 0.75, monotoneConstraints: monoArr, seed: 8001,
    });
    finalModelB = fitGbdt({
      rows: core.rows, trainRowIndices: allTrainB, weights: selB.fullTrainWeights, featureIndices,
      ...selB.bestCfg, gammaMinGain: 0.02, colSubsample: 0.75, monotoneConstraints: monoArr, seed: 8002,
    });
    for (let i = 0; i < cal.rows.length; i++) {
      const r = cal.rows[i];
      calProbs[i] = predictShadow22ValueFromVector(r.x, r.phase, r.phase === 'SHOP' ? finalModelH : finalModelB).winProb;
    }
  } else {
    const selAll = selectHyperparamsInnerCv({
      prefixes: core.prefixes,
      rows: core.rows,
      trainFolds: FOLD_NAMES,
      featureIndices,
      deltaAuxLambdas,
    });
    const allTrainRows = core.rows.map(r => r.rowIdx);
    const crnPairs = selAll.bestCfg.deltaAuxLambda > 0 ? buildTrainingCrnPairs(core.prefixes, selAll.trainPrefixSet) : [];
    finalModel = fitGbdt({
      rows: core.rows,
      trainRowIndices: allTrainRows,
      weights: selAll.fullTrainWeights,
      featureIndices,
      crnPairs,
      ...selAll.bestCfg,
      gammaMinGain: 0.02,
      colSubsample: featureIndices.length > 15 ? 0.75 : 1.0,
      monotoneConstraints: monoArr,
      seed: 9001,
    });
    let finalCal = { temperature: 1, shopLogitOffset: 0, exitLogitOffset: 0 };
    if (calibrationMode === 'temp_only' || calibrationMode === 'joint_temp_exit') {
      finalCal = fitJointPairwiseCalibration(
        core.prefixes,
        core.rows,
        selAll.bestInnerOofLogits,
        selAll.fullTrainWeights,
        [...selAll.trainPrefixSet],
        { allowExitOffset: calibrationMode === 'joint_temp_exit' },
      );
    }
    finalModel.temperature = finalCal.temperature;
    finalModel.shopLogitOffset = finalCal.shopLogitOffset;
    finalModel.exitLogitOffset = finalCal.exitLogitOffset;
    finalHyperparams = {
      ...selAll.bestCfg,
      temperature: finalCal.temperature,
      shopOffset: finalCal.shopLogitOffset,
      exitOffset: finalCal.exitLogitOffset,
      phaseDeltaExit: round6(finalCal.exitLogitOffset - finalCal.shopLogitOffset),
    };
    for (let i = 0; i < cal.rows.length; i++) {
      const r = cal.rows[i];
      calProbs[i] = predictShadow22ValueFromVector(r.x, r.phase, finalModel).winProb;
    }
  }

  const calEval = evaluateGateB(`${name}:train_cal`, cal.prefixes, cal.rows, calProbs);
  const monotonicity = finalModel ? verifyModelMonotonicity(finalModel) : null;
  if (monotonicity && !monotonicity.ok) {
    throw new Error(`Monotonicity violation in ${name}: ${JSON.stringify(monotonicity.violationDetails)}`);
  }

  const featureImportance = finalModel
    ? SHADOW22_FEATURE_KEYS
        .map((key, idx) => ({ key, gain: round4(finalModel.totalFeatGain[idx]) }))
        .filter(x => x.gain > 0)
        .sort((a, b) => b.gain - a.gain)
    : [];

  return {
    name,
    outerConfigs,
    finalHyperparams,
    oofEval,
    calEval,
    finalModel,
    monotonicity,
    featureImportance,
  };
}

/** Run the unified full-feature nested CV sweep ONCE for `M0`, `M1_zeroOff`, `M1` (`lam=0`)
 * and `M2_zeroOff`, `M2` (`lam in {0, 8, 20, 40}`), avoiding 3×/2× redundant inner-CV refits while
 * keeping every single tree, seed, hyperparameter, and calibration bit-for-bit identical. */
function runFullFeatureSuite({ core, cal, featureIndices, deltaAuxLambdas = [0, 8, 20, 40] }) {
  const monoArr = buildMonotoneConstraintArray();
  const variantDefs = [
    { key: 'M0', family: 'lam0', calibrationMode: 'none' },
    { key: 'M1_zeroOff', family: 'lam0', calibrationMode: 'temp_only' },
    { key: 'M1', family: 'lam0', calibrationMode: 'joint_temp_exit' },
    { key: 'M2_zeroOff', family: 'pair', calibrationMode: 'temp_only' },
    { key: 'M2', family: 'pair', calibrationMode: 'joint_temp_exit' },
  ];
  const state = Object.fromEntries(
    variantDefs.map(v => [v.key, {
      ...v,
      oofProbs: new Float64Array(core.rows.length),
      calProbs: new Float64Array(cal.rows.length),
      outerConfigs: [],
      finalModel: null,
      finalHyperparams: null,
    }]),
  );

  const calibrateAndApply = (rawModel, innerOofLogits, fullTrainWeights, trainPrefixList, calibrationMode) => {
    let calParams = { temperature: 1, shopLogitOffset: 0, exitLogitOffset: 0 };
    if (calibrationMode === 'temp_only' || calibrationMode === 'joint_temp_exit') {
      calParams = fitJointPairwiseCalibration(
        core.prefixes,
        core.rows,
        innerOofLogits,
        fullTrainWeights,
        trainPrefixList,
        { allowExitOffset: calibrationMode === 'joint_temp_exit' },
      );
    }
    const calibrated = {
      ...rawModel,
      temperature: calParams.temperature,
      shopLogitOffset: calParams.shopLogitOffset,
      exitLogitOffset: calParams.exitLogitOffset,
    };
    return { calibrated, calParams };
  };

  for (let fIdx = 0; fIdx < FOLD_NAMES.length; fIdx++) {
    const valFold = FOLD_NAMES[fIdx];
    const trainFolds = FOLD_NAMES.filter(f => f !== valFold);
    const valRowIndices = core.rows.filter(r => r.fold === valFold).map(r => r.rowIdx);

    const tFold = performance.now();
    const sel = selectHyperparamsInnerCv({
      prefixes: core.prefixes,
      rows: core.rows,
      trainFolds,
      featureIndices,
      deltaAuxLambdas,
    });
    const trainRowIndices = core.rows.filter(r => sel.trainPrefixSet.has(r.prefixIdx)).map(r => r.rowIdx);
    const trainPrefixList = [...sel.trainPrefixSet];

    const rawLam0 = fitGbdt({
      rows: core.rows,
      trainRowIndices,
      weights: sel.fullTrainWeights,
      featureIndices,
      crnPairs: [],
      ...sel.bestLam0Cfg,
      gammaMinGain: 0.02,
      colSubsample: 0.75,
      monotoneConstraints: monoArr,
      seed: 1000 + fIdx * 97,
    });

    const pairCrnPairs = sel.bestCfg.deltaAuxLambda > 0 ? buildTrainingCrnPairs(core.prefixes, sel.trainPrefixSet) : [];
    const rawPair = (
      sel.bestCfg.deltaAuxLambda === 0
      && sel.bestCfg.maxDepth === sel.bestLam0Cfg.maxDepth
      && sel.bestCfg.minChildWeight === sel.bestLam0Cfg.minChildWeight
      && sel.bestCfg.lambdaL2 === sel.bestLam0Cfg.lambdaL2
      && sel.bestCfg.numTrees === sel.bestLam0Cfg.numTrees
    )
      ? rawLam0
      : fitGbdt({
          rows: core.rows,
          trainRowIndices,
          weights: sel.fullTrainWeights,
          featureIndices,
          crnPairs: pairCrnPairs,
          ...sel.bestCfg,
          gammaMinGain: 0.02,
          colSubsample: 0.75,
          monotoneConstraints: monoArr,
          seed: 1000 + fIdx * 97,
        });

    for (const v of Object.values(state)) {
      const cfg = v.family === 'lam0' ? sel.bestLam0Cfg : sel.bestCfg;
      const rawM = v.family === 'lam0' ? rawLam0 : rawPair;
      const innerLogits = v.family === 'lam0' ? sel.bestLam0InnerOofLogits : sel.bestInnerOofLogits;
      const { calibrated, calParams } = calibrateAndApply(
        rawM,
        innerLogits,
        sel.fullTrainWeights,
        trainPrefixList,
        v.calibrationMode,
      );
      v.outerConfigs.push({
        fold: valFold,
        ...cfg,
        temperature: calParams.temperature,
        shopOffset: calParams.shopLogitOffset,
        exitOffset: calParams.exitLogitOffset,
        phaseDeltaExit: round6(calParams.exitLogitOffset - calParams.shopLogitOffset),
      });
      for (const ri of valRowIndices) {
        const r = core.rows[ri];
        v.oofProbs[ri] = predictShadow22ValueFromVector(r.x, r.phase, calibrated).winProb;
      }
    }
    console.log(
      `OUTER_FOLD_DONE ${valFold} (${((performance.now() - tFold) / 1000).toFixed(1)}s) | lam0: d=${sel.bestLam0Cfg.maxDepth} l2=${sel.bestLam0Cfg.lambdaL2} mcw=${sel.bestLam0Cfg.minChildWeight} T=${sel.bestLam0Cfg.numTrees} | pair: lam=${sel.bestCfg.deltaAuxLambda} d=${sel.bestCfg.maxDepth} l2=${sel.bestCfg.lambdaL2} mcw=${sel.bestCfg.minChildWeight} T=${sel.bestCfg.numTrees}`,
    );
  }

  // Final model strictly on ALL 5 folds of `train_core` (NEVER touches `train_cal`!)
  const tFinal = performance.now();
  const selAll = selectHyperparamsInnerCv({
    prefixes: core.prefixes,
    rows: core.rows,
    trainFolds: FOLD_NAMES,
    featureIndices,
    deltaAuxLambdas,
  });
  const allTrainRows = core.rows.map(r => r.rowIdx);
  const allTrainPrefixList = [...selAll.trainPrefixSet];
  const rawFinalLam0 = fitGbdt({
    rows: core.rows,
    trainRowIndices: allTrainRows,
    weights: selAll.fullTrainWeights,
    featureIndices,
    crnPairs: [],
    ...selAll.bestLam0Cfg,
    gammaMinGain: 0.02,
    colSubsample: 0.75,
    monotoneConstraints: monoArr,
    seed: 9001,
  });
  const finalPairCrn = selAll.bestCfg.deltaAuxLambda > 0 ? buildTrainingCrnPairs(core.prefixes, selAll.trainPrefixSet) : [];
  const rawFinalPair = (
    selAll.bestCfg.deltaAuxLambda === 0
    && selAll.bestCfg.maxDepth === selAll.bestLam0Cfg.maxDepth
    && selAll.bestCfg.minChildWeight === selAll.bestLam0Cfg.minChildWeight
    && selAll.bestCfg.lambdaL2 === selAll.bestLam0Cfg.lambdaL2
    && selAll.bestCfg.numTrees === selAll.bestLam0Cfg.numTrees
  )
    ? rawFinalLam0
    : fitGbdt({
        rows: core.rows,
        trainRowIndices: allTrainRows,
        weights: selAll.fullTrainWeights,
        featureIndices,
        crnPairs: finalPairCrn,
        ...selAll.bestCfg,
        gammaMinGain: 0.02,
        colSubsample: 0.75,
        monotoneConstraints: monoArr,
        seed: 9001,
      });
  console.log(
    `FINAL_FIT_DONE (${((performance.now() - tFinal) / 1000).toFixed(1)}s) | lam0: d=${selAll.bestLam0Cfg.maxDepth} l2=${selAll.bestLam0Cfg.lambdaL2} mcw=${selAll.bestLam0Cfg.minChildWeight} T=${selAll.bestLam0Cfg.numTrees} | pair: lam=${selAll.bestCfg.deltaAuxLambda} d=${selAll.bestCfg.maxDepth} l2=${selAll.bestCfg.lambdaL2} mcw=${selAll.bestCfg.minChildWeight} T=${selAll.bestCfg.numTrees}`,
  );

  const out = {};
  for (const v of Object.values(state)) {
    const cfg = v.family === 'lam0' ? selAll.bestLam0Cfg : selAll.bestCfg;
    const rawM = v.family === 'lam0' ? rawFinalLam0 : rawFinalPair;
    const innerLogits = v.family === 'lam0' ? selAll.bestLam0InnerOofLogits : selAll.bestInnerOofLogits;
    const { calibrated, calParams } = calibrateAndApply(
      rawM,
      innerLogits,
      selAll.fullTrainWeights,
      allTrainPrefixList,
      v.calibrationMode,
    );
    for (let i = 0; i < cal.rows.length; i++) {
      const r = cal.rows[i];
      v.calProbs[i] = predictShadow22ValueFromVector(r.x, r.phase, calibrated).winProb;
    }
    const oofEval = evaluateGateB(`${v.key}:OOF_5fold`, core.prefixes, core.rows, v.oofProbs);
    const calEval = evaluateGateB(`${v.key}:train_cal`, cal.prefixes, cal.rows, v.calProbs);
    const monotonicity = verifyModelMonotonicity(calibrated);
    if (!monotonicity.ok) {
      throw new Error(`Monotonicity violation in ${v.key}: ${JSON.stringify(monotonicity.violationDetails)}`);
    }
    const featureImportance = SHADOW22_FEATURE_KEYS
      .map((key, idx) => ({ key, gain: round4(calibrated.totalFeatGain[idx]) }))
      .filter(x => x.gain > 0)
      .sort((a, b) => b.gain - a.gain);
    out[v.key] = {
      name: v.key,
      outerConfigs: v.outerConfigs,
      finalHyperparams: {
        ...cfg,
        temperature: calParams.temperature,
        shopOffset: calParams.shopLogitOffset,
        exitOffset: calParams.exitLogitOffset,
        phaseDeltaExit: round6(calParams.exitLogitOffset - calParams.shopLogitOffset),
      },
      oofEval,
      calEval,
      finalModel: calibrated,
      monotonicity,
      featureImportance,
    };
  }
  return out;
}

function serializeArtifactToTs(artifact) {
  const json = JSON.stringify(artifact);
  return [
    `import type { Shadow22GbdtModelArtifact } from './gbdt-inference.js';`,
    ``,
    `/** Etapa 2.2e Shadow 2.2 DP shared H(s)/B(y) GBDT value model (${artifact.modelVersion}).`,
    ` * Trained strictly on crn-dataset-v2/train_core (592 prefixes / 90 runs / 5,163 rows) with`,
    ` * physical monotonicity constraints and inner-OOF joint calibration;`,
    ` * train_cal, dev-20, val-50, val_new, and exam-100 were strictly excluded from training & tuning. */`,
    `export const SHADOW22_GBDT_MODEL: Shadow22GbdtModelArtifact = ${json};`,
    ``,
  ].join('\n');
}

function buildModelArtifact(variantKey, expRes, core) {
  const artifactVariant = variantKey.startsWith('M2') ? 'M2' : variantKey.startsWith('M1') ? 'M1' : 'M0';
  return {
    formatVersion: SHADOW22_GBDT_FORMAT_VERSION,
    modelVersion: `shadow22-gbdt-2.2e-${variantKey.toLowerCase()}`,
    featureSchema: SHADOW22_FEATURE_SCHEMA,
    variant: artifactVariant,
    trainedAt: new Date().toISOString(),
    datasetVersion: 'shadow22-crn-dataset-2',
    corpusHash: core.corpusHash,
    featureKeys: [...SHADOW22_FEATURE_KEYS],
    baseLogit: expRes.finalModel.baseLogit,
    learningRate: expRes.finalModel.learningRate,
    shopLogitOffset: expRes.finalModel.shopLogitOffset,
    exitLogitOffset: expRes.finalModel.exitLogitOffset,
    temperature: expRes.finalModel.temperature,
    trees: expRes.finalModel.trees,
    hyperparams: {
      numTrees: expRes.finalHyperparams.numTrees,
      maxDepth: expRes.finalHyperparams.maxDepth,
      learningRate: expRes.finalHyperparams.learningRate,
      lambdaL2: expRes.finalHyperparams.lambdaL2,
      minChildWeight: expRes.finalHyperparams.minChildWeight,
      deltaAuxLambda: expRes.finalHyperparams.deltaAuxLambda,
    },
    metrics: {
      trainCorePrefixes: core.prefixes.length,
      trainCoreRuns: new Set(core.prefixes.map(p => p.runKey)).size,
      trainCoreRows: core.rows.length,
      oofBrierH: expRes.oofEval.byRole.H_all.brier,
      oofBrierB: expRes.oofEval.byRole.B_exit.brier,
      oofLogLossH: expRes.oofEval.byRole.H_all.logLoss,
      oofLogLossB: expRes.oofEval.byRole.B_exit.logLoss,
      oofPairedBiasHB_pp: expRes.oofEval.pairedBiasHB.biasPp,
      oofDeltaMse: expRes.oofEval.deltaQ.all.mse,
      oofDeltaMseZero: expRes.oofEval.deltaQ.all.mseZero,
      oofDeltaCorr: expRes.oofEval.deltaQ.all.pearson,
      oofDecisionGainPp: expRes.oofEval.decisionPolicy.tau0.meanGainPp,
      oofDecisionGainClusterSePp: expRes.oofEval.decisionPolicy.tau0.clusterSePp,
      calBrierH: expRes.calEval.byRole.H_all.brier,
      calBrierB: expRes.calEval.byRole.B_exit.brier,
      calDeltaCorr: expRes.calEval.deltaQ.all.pearson,
      calDecisionGainPp: expRes.calEval.decisionPolicy.tau0.meanGainPp,
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      core: { type: 'string' },
      cal: { type: 'string' },
      out: { type: 'string' },
      'export-ts': { type: 'string' },
      export: { type: 'boolean' },
      'export-candidate': { type: 'string' },
    },
  });

  const coreDir = resolve(values.core ?? 'audit/training/runs/crn-dataset-v2/train_core');
  const calDir = resolve(values.cal ?? 'audit/training/runs/crn-dataset-v2/train_cal');
  const reportDir = resolve(values.out ?? 'audit/training/runs/crn-dataset-v2');
  const exportTsPath = resolve(values['export-ts'] ?? 'src/advisor/shadow22/gbdt-model.ts');

  // Fast export-only switch from already-trained Gate E candidates (avoids re-running 12-min nested CV)
  if (values['export-candidate']) {
    const key = values['export-candidate'];
    const candPath = resolve(reportDir, 'gate-e-candidates.json');
    const reportPath = resolve(reportDir, 'gate-b-report.json');
    const cands = JSON.parse(readFileSync(candPath, 'utf8'));
    const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
    const entry = cands[key];
    if (!entry) throw new Error(`Unknown candidate ${key} in ${candPath}`);
    const core = loadAndProjectCrnSplit(coreDir);
    const cal = loadAndProjectCrnSplit(calDir);
    const artifact = entry.artifact;
    let maxAbsDiff = 0;
    for (const r of [...core.rows, ...cal.rows]) {
      const pNode = predictShadow22ValueFromVector(r.x, r.phase, artifact).winProb;
      const pTs = predictShadow22Value(r.publicState, artifact).winProb;
      const diff = Math.abs(pNode - pTs);
      if (diff > maxAbsDiff) maxAbsDiff = diff;
    }
    const tsSource = serializeArtifactToTs(artifact);
    const artifactSizeBytes = Buffer.byteLength(tsSource, 'utf8');
    writeFileSync(exportTsPath, tsSource, 'utf8');
    rep.winnerVariant = key;
    rep.artifactVariant = artifact.variant;
    rep.selectionRule = 'Etapa 2.2e Gate E: strictly train_core 5-fold OOF ΔQ / SLOT_LOCK_SWAP_SCALER + action-distribution safety gate (Standard Pack no-Hologram <= 2 in tr23-cal-20-a2 at tau=4pp; train_cal labels untouched)';
    rep.artifactStats = {
      ...rep.artifactStats,
      modelVersion: artifact.modelVersion,
      tsSizeBytes: artifactSizeBytes,
      tsSizeKB: +(artifactSizeBytes / 1024).toFixed(2),
      treesCount: artifact.trees.length,
      hyperparams: artifact.hyperparams,
      temperature: artifact.temperature,
      shopLogitOffset: artifact.shopLogitOffset,
      exitLogitOffset: artifact.exitLogitOffset,
      phaseDeltaExit: round6(artifact.exitLogitOffset - artifact.shopLogitOffset),
      monotonicity: entry.monotonicity,
      nodeVsTsMaxAbsDiff: maxAbsDiff,
    };
    rep.top15Features = entry.top15Features;
    writeFileSync(reportPath, JSON.stringify(rep, null, 2) + '\n');
    console.log(`EXPORTED_CANDIDATE=${key} version=${artifact.modelVersion} size=${(artifactSizeBytes / 1024).toFixed(2)}KB maxAbsDiff=${maxAbsDiff} mono=${entry.monotonicity.violations}`);
    return;
  }

  const t0 = performance.now();
  const core = loadAndProjectCrnSplit(coreDir);
  const cal = loadAndProjectCrnSplit(calDir);
  const projMs = Math.round(performance.now() - t0);
  console.log(`PROJECTED_OK core=${core.prefixes.length}p/${core.rows.length}r cal=${cal.prefixes.length}p/${cal.rows.length}r (${projMs}ms)`);

  const allFeatIdx = SHADOW22_FEATURE_KEYS.map((_, i) => i);
  const baselineFeatIdx = BASELINE_SIMPLE_FEATURE_KEYS.map(k => SHADOW22_FEATURE_KEYS.indexOf(k));

  const experiments = {};
  const logExp = (key, res, secStr) => {
    experiments[key] = res;
    const sc = res.oofEval.deltaQ.SLOT_LOCK_SWAP_SCALER;
    const ocP = res.oofEval.deltaQ.OVERCAP_HOLD_VS_PACK;
    const ocV = res.oofEval.deltaQ.OVERCAP_HOLD_VS_VOUCHER;
    const hp = res.finalHyperparams ?? {};
    console.log(
      `EXP_DONE ${key.padEnd(11)} (${secStr}s) | T=${hp.temperature ?? 1} dExit=${hp.phaseDeltaExit ?? 0} lam=${hp.deltaAuxLambda ?? 0} | OOF Brier H=${res.oofEval.byRole.H_all.brier} B=${res.oofEval.byRole.B_exit.brier} | dQ_all=${res.oofEval.deltaQ.all.skillPct}% r=${res.oofEval.deltaQ.all.pearson} | SCALER sk=${sc.skillPct}% sd=${sc.sdPredPp}pp β=${sc.olsSlope} | OC_bias P=${ocP.biasPp} V=${ocV.biasPp} | OOF_Gain(t3)=${res.oofEval.decisionPolicy.tau3pp.meanGainPp}±${res.oofEval.decisionPolicy.tau3pp.clusterSePp}pp | CAL_dQ=${res.calEval.deltaQ.all.skillPct}% CAL_Gain(t3)=${res.calEval.decisionPolicy.tau3pp.meanGainPp}±${res.calEval.decisionPolicy.tau3pp.clusterSePp}pp | mono=${res.monotonicity?.violations ?? 0}`,
    );
  };

  const tBl = performance.now();
  const blRes = runVariantExperiment({ name: 'BL_Simple', core, cal, featureIndices: baselineFeatIdx, calibrationMode: 'none', deltaAuxLambdas: [0] });
  logExp('BL_Simple', blRes, ((performance.now() - tBl) / 1000).toFixed(1));

  const tSuite = performance.now();
  const suiteRes = runFullFeatureSuite({ core, cal, featureIndices: allFeatIdx, deltaAuxLambdas: [0, 8, 20, 40] });
  const suiteSec = ((performance.now() - tSuite) / 1000).toFixed(1);
  for (const key of ['M0', 'M1_zeroOff', 'M1', 'M2_zeroOff', 'M2']) {
    logExp(key, suiteRes[key], suiteSec);
  }

  // Winner selection strictly on `train_core` 5-fold OOF (NEVER inspects `train_cal`!):
  // Score candidates on OOF pairwise ΔQ skill (global + SLOT_LOCK_SWAP_SCALER) + OOF decision gain (tau3pp)
  // minus OVERCAP bias penalty, requiring monotonicity OK and OOF Brier strictly beating BL_Simple.
  const bl = experiments.BL_Simple.oofEval;
  const candidateKeys = ['M1_zeroOff', 'M1', 'M2_zeroOff', 'M2'];
  const scoredCandidates = candidateKeys.map(k => {
    const e = experiments[k];
    const oof = e.oofEval;
    const brierOk = oof.byRole.H_all.brier < bl.byRole.H_all.brier && oof.byRole.B_exit.brier < bl.byRole.B_exit.brier;
    const monoOk = Boolean(e.monotonicity?.ok);
    const dqAll = oof.deltaQ.all.skillPct ?? -999;
    const dqScaler = oof.deltaQ.SLOT_LOCK_SWAP_SCALER.skillPct ?? -999;
    const gain3 = oof.decisionPolicy.tau3pp.meanGainPp ?? -999;
    const gain4 = oof.decisionPolicy.tau4pp.meanGainPp ?? -999;
    const ocBiases = [
      Math.abs(oof.deltaQ.OVERCAP_HOLD_VS_PACK.biasPp ?? 0),
      Math.abs(oof.deltaQ.OVERCAP_HOLD_VS_VOUCHER.biasPp ?? 0),
      Math.abs(oof.deltaQ.OVERCAP_HOLD_VS_REROLL.biasPp ?? 0),
    ];
    const meanOcAbsBias = ocBiases.reduce((s, x) => s + x, 0) / ocBiases.length;
    const passCoreGates = brierOk && monoOk && dqAll > 0 && dqScaler > 0;
    const compositeOofScore =
      0.5 * dqAll
      + 0.35 * dqScaler
      + 1.0 * (0.5 * gain3 + 0.5 * gain4)
      - 0.6 * meanOcAbsBias;
    return { key: k, passCoreGates, compositeOofScore: +compositeOofScore.toFixed(4), dqAll, dqScaler, gain3, gain4, meanOcAbsBias: +meanOcAbsBias.toFixed(2) };
  }).sort((a, b) => (Number(b.passCoreGates) - Number(a.passCoreGates)) || (b.compositeOofScore - a.compositeOofScore));

  console.log('\nOOF candidate ranking (strictly train_core, zero train_cal peeking):', scoredCandidates);
  const winnerKey = scoredCandidates[0].key;
  const winner = experiments[winnerKey];
  const artifact = buildModelArtifact(winnerKey, winner, core);
  const artifactVariant = artifact.variant;

  // Save M2_zeroOff and M2 candidate artifacts for side-by-side Gate E verification (untracked runs/ dir)
  const gateECandidates = Object.fromEntries(
    ['M2_zeroOff', 'M2'].map(k => [k, {
      artifact: buildModelArtifact(k, experiments[k], core),
      monotonicity: experiments[k].monotonicity,
      top15Features: experiments[k].featureImportance.slice(0, 15),
    }]),
  );

  // Parity verification: Node trainer vector evaluator vs pure TS end-to-end `predictShadow22Value(publicState, artifact)`
  let maxAbsDiff = 0;
  const allRows = [...core.rows, ...cal.rows];
  for (const r of allRows) {
    const pNode = predictShadow22ValueFromVector(r.x, r.phase, winner.finalModel).winProb;
    const pTs = predictShadow22Value(r.publicState, artifact).winProb;
    const diff = Math.abs(pNode - pTs);
    if (diff > maxAbsDiff) maxAbsDiff = diff;
  }

  // Per-leaf latency micro-benchmark (extractFeatures + GBDT inference on 1,000 real PublicDecisionStates)
  const benchSample = allRows.slice(0, 1000);
  // Warmup
  for (let i = 0; i < 100; i++) predictShadow22Value(benchSample[i].publicState, artifact);
  const bStart = performance.now();
  let sink = 0;
  for (let i = 0; i < benchSample.length; i++) sink += predictShadow22Value(benchSample[i].publicState, artifact).winProb;
  const fullLeafMs = (performance.now() - bStart) / benchSample.length;

  const bTreeStart = performance.now();
  for (let i = 0; i < benchSample.length; i++) {
    sink += predictShadow22ValueFromVector(benchSample[i].x, benchSample[i].phase, artifact).winProb;
  }
  const treeOnlyMs = (performance.now() - bTreeStart) / benchSample.length;

  const tsSource = serializeArtifactToTs(artifact);
  const artifactSizeBytes = Buffer.byteLength(tsSource, 'utf8');

  if (values.export) {
    writeFileSync(exportTsPath, tsSource, 'utf8');
  }

  const gateBReport = {
    generatedAt: new Date().toISOString(),
    winnerVariant: winnerKey,
    artifactVariant,
    oofCandidateRanking: scoredCandidates,
    selectionRule: 'Etapa 2.2d: strictly train_core 5-fold OOF ranking on deltaQ skill (all + SLOT_LOCK_SWAP_SCALER) + OOF decision gain (tau3/4pp) - OVERCAP abs bias penalty, subject to monotonicity OK & OOF Brier < BL_Simple (train_cal untouched)',
    artifactStats: {
      modelVersion: artifact.modelVersion,
      tsSizeBytes: artifactSizeBytes,
      tsSizeKB: +(artifactSizeBytes / 1024).toFixed(2),
      treesCount: artifact.trees.length,
      hyperparams: artifact.hyperparams,
      temperature: artifact.temperature,
      shopLogitOffset: artifact.shopLogitOffset,
      exitLogitOffset: artifact.exitLogitOffset,
      phaseDeltaExit: round6(artifact.exitLogitOffset - artifact.shopLogitOffset),
      monotonicity: winner.monotonicity,
      nodeVsTsMaxAbsDiff: maxAbsDiff,
      fullLeafLatencyMs: +fullLeafMs.toFixed(4),
      treeOnlyLatencyMs: +treeOnlyMs.toFixed(5),
      benchChecksum: +sink.toFixed(4),
    },
    top15Features: winner.featureImportance.slice(0, 15),
    experiments: Object.fromEntries(
      Object.entries(experiments).map(([k, v]) => [k, {
        outerConfigs: v.outerConfigs,
        finalHyperparams: v.finalHyperparams,
        monotonicity: v.monotonicity,
        oof: v.oofEval,
        cal: v.calEval,
      }]),
    ),
  };

  mkdirSync(reportDir, { recursive: true });
  writeFileSync(resolve(reportDir, 'gate-e-candidates.json'), JSON.stringify(gateECandidates, null, 2) + '\n');
  writeFileSync(resolve(reportDir, 'gate-b-report.json'), JSON.stringify(gateBReport, null, 2) + '\n');
  console.log(`\nWINNER=${winnerKey} size=${gateBReport.artifactStats.tsSizeKB}KB maxAbsDiff=${maxAbsDiff} leafMs=${gateBReport.artifactStats.fullLeafLatencyMs}ms (tree=${gateBReport.artifactStats.treeOnlyLatencyMs}ms)`);
  console.log('Top 10 features:', gateBReport.top15Features.slice(0, 10));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

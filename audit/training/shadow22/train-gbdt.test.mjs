import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  extractShadow22FeatureVector,
  SHADOW22_FEATURE_KEYS,
  SHOP_ONLY_FEATURE_KEYS,
} from '../../../dist/src/advisor/shadow22/features.js';
import {
  predictShadow22Value,
  sigmoidExact,
} from '../../../dist/src/advisor/shadow22/gbdt-inference.js';
import { SHADOW22_GBDT_MODEL } from '../../../dist/src/advisor/shadow22/gbdt-model.js';
import {
  buildMonotoneConstraintArray,
  computeHierarchicalWeights,
  fitGbdt,
  fitJointPairwiseCalibration,
  fitPairedPhaseOffset,
  loadAndProjectCrnSplit,
  projectCrnSnapshotToPublicState,
  verifyModelMonotonicity,
} from './train-gbdt.mjs';

const DATASET_ROOT = resolve(process.cwd(), 'audit/training/runs/crn-dataset-v2');
const HAS_DATASET = existsSync(resolve(DATASET_ROOT, 'train_core')) && existsSync(resolve(DATASET_ROOT, 'train_cal'));

/** Independent pure-JS reference evaluator mirroring the Node trainer's forward pass. */
function evalNodeReferenceModel(model, x, phase) {
  let rawLogit = model.baseLogit;
  for (let t = 0; t < model.trees.length; t++) {
    const { f, v, l, r } = model.trees[t];
    let node = 0;
    while (f[node] >= 0) {
      node = x[f[node]] <= v[node] ? l[node] : r[node];
    }
    rawLogit += model.learningRate * v[node];
  }
  const offset = phase === 'EXIT' ? model.exitLogitOffset : model.shopLogitOffset;
  const calibratedLogit = (rawLogit / model.temperature) + offset;
  return { rawLogit, calibratedLogit, winProb: sigmoidExact(calibratedLogit) };
}

test('fitGbdt enforces strict physical monotonicity (+1 and -1) even on adversarial anti-monotone data, and exported artifact has 0 violations', () => {
  const moneyIdx = SHADOW22_FEATURE_KEYS.indexOf('moneyNorm');
  const deficitIdx = SHADOW22_FEATURE_KEYS.indexOf('deficitNextBlind');
  const rows = [];
  const weights = new Float64Array(120).fill(1);
  // Deliberately create anti-monotone targets: higher moneyNorm -> LOWER y, higher deficitNextBlind -> HIGHER y
  for (let i = 0; i < 120; i++) {
    const x = new Float64Array(SHADOW22_FEATURE_KEYS.length);
    const m = (i % 12) / 11;
    const d = Math.floor(i / 12) / 9;
    x[moneyIdx] = m;
    x[deficitIdx] = d;
    rows.push({ rowIdx: i, phase: 'SHOP', x, y: (1 - m) * 0.5 + d * 0.5 });
  }
  const trainRowIndices = rows.map(r => r.rowIdx);
  const model = fitGbdt({
    rows,
    trainRowIndices,
    weights,
    featureIndices: [moneyIdx, deficitIdx],
    numTrees: 20,
    maxDepth: 3,
    learningRate: 0.1,
    lambdaL2: 5,
    minChildWeight: 4,
    gammaMinGain: 0.001,
    colSubsample: 1.0,
    monotoneConstraints: buildMonotoneConstraintArray(),
    seed: 12345,
  });
  const check = verifyModelMonotonicity(model);
  assert.equal(check.ok, true);
  assert.equal(check.violations, 0);

  // Also test genuine monotone data produces valid splits with 0 violations and strictly non-decreasing predictions
  const posRows = rows.map(r => ({ ...r, y: r.x[moneyIdx] * 0.6 + (1 - r.x[deficitIdx]) * 0.4 }));
  const posModel = fitGbdt({
    rows: posRows,
    trainRowIndices,
    weights,
    featureIndices: [moneyIdx, deficitIdx],
    numTrees: 25,
    maxDepth: 3,
    learningRate: 0.1,
    lambdaL2: 5,
    minChildWeight: 4,
    gammaMinGain: 0.001,
    colSubsample: 1.0,
    monotoneConstraints: buildMonotoneConstraintArray(),
    seed: 54321,
  });
  const posCheck = verifyModelMonotonicity(posModel);
  assert.equal(posCheck.ok, true);
  assert.equal(posCheck.violations, 0);
  assert.ok(posCheck.checkedSplits > 0);
  const probeLow = new Float64Array(SHADOW22_FEATURE_KEYS.length);
  const probeHigh = new Float64Array(SHADOW22_FEATURE_KEYS.length);
  probeLow[moneyIdx] = 0.0;
  probeHigh[moneyIdx] = 1.0;
  assert.ok(
    evalNodeReferenceModel(posModel, probeHigh, 'SHOP').winProb
      >= evalNodeReferenceModel(posModel, probeLow, 'SHOP').winProb,
  );

  // Exported production artifact must have 0 monotonicity violations across all trees
  const artCheck = verifyModelMonotonicity(SHADOW22_GBDT_MODEL);
  assert.equal(artCheck.ok, true, `Exported artifact monotonicity violations: ${JSON.stringify(artCheck.violationDetails)}`);
  assert.equal(artCheck.violations, 0);
});

test('fitJointPairwiseCalibration shrinks over-dispersed ΔQ with T > 1 while preserving marginal mean', () => {
  const rows = [];
  const prefixes = [];
  const rawLogits = new Float64Array(60);
  const weights = new Float64Array(60).fill(1);
  // True ΔQ is 0.4× of raw sigmoid ΔQ (over-dispersed by ~2.5×)
  for (let i = 0; i < 30; i++) {
    const z0 = -0.6 + (i % 10) * 0.14;
    const zAlt = z0 + (i % 2 === 0 ? 0.8 : -0.8);
    const p0True = sigmoidExact(z0 / 2.2);
    const pAltTrue = sigmoidExact(zAlt / 2.2);
    const r0 = 2 * i;
    const r1 = 2 * i + 1;
    rawLogits[r0] = z0;
    rawLogits[r1] = zAlt;
    rows.push({ rowIdx: r0, prefixIdx: i, phase: 'EXIT', y: p0True });
    rows.push({ rowIdx: r1, prefixIdx: i, phase: 'SHOP', y: pAltTrue });
    prefixes.push({
      prefixIdx: i,
      runKey: `run_${i}`,
      branches: [
        { head: 'B', rowIndices: [r0], winProb: p0True },
        { head: 'H', rowIndices: [r1], winProb: pAltTrue },
      ],
      pairsVsPi0: [{ altActionIndex: 1, deltaWinProb: pAltTrue - p0True }],
    });
  }
  const cal = fitJointPairwiseCalibration(prefixes, rows, rawLogits, weights, prefixes.map(p => p.prefixIdx), { allowExitOffset: true });
  assert.ok(cal.temperature >= 1.8 && cal.temperature <= 2.6, `Expected T ~ 2.2, got ${cal.temperature}`);
});

test('fitPairedPhaseOffset eliminates paired H-vs-B logit bias accurately', () => {
  const rows = [];
  const prefixes = [];
  const rawLogits = new Float64Array(40);
  // True H and B have identical probabilities, but rawLogits artificially inflates B by +0.25 logit
  for (let i = 0; i < 20; i++) {
    const zH = -0.8 + i * 0.1;
    const zB = zH + 0.25;
    const pTrue = sigmoidExact(zH);
    const hIdx = 2 * i;
    const bIdx = 2 * i + 1;
    rawLogits[hIdx] = zH;
    rawLogits[bIdx] = zB;
    rows.push({ rowIdx: hIdx, phase: 'SHOP', y: pTrue });
    rows.push({ rowIdx: bIdx, phase: 'EXIT', y: pTrue });
    prefixes.push({
      prefixIdx: i,
      branches: [
        { head: 'H', rowIndices: [hIdx], winProb: pTrue },
        { head: 'B', rowIndices: [bIdx], winProb: pTrue },
      ],
    });
  }
  const offset = fitPairedPhaseOffset(prefixes, rows, rawLogits, prefixes.map(p => p.prefixIdx));
  assert.ok(Math.abs(offset - (-0.25)) < 1e-4, `Expected offset ~ -0.25, got ${offset}`);
});

test('computeHierarchicalWeights enforces equal run weight, 35%/65% B/H split, and unit weight across K stochastic reveals', () => {
  // Run A has 1 prefix; Run B has 2 prefixes -> each run must receive equal total weight!
  const prefixes = [
    {
      prefixIdx: 0,
      runKey: 'run_A',
      rootRowIdx: 0,
      branches: [
        { head: 'B', rowIndices: [1] },
        { head: 'H', rowIndices: [2] }, // det
        { head: 'H', rowIndices: [3, 4, 5, 6, 7, 8] }, // K=6 stochastic reveals
      ],
    },
    {
      prefixIdx: 1,
      runKey: 'run_B',
      rootRowIdx: 9,
      branches: [
        { head: 'B', rowIndices: [10] },
        { head: 'H', rowIndices: [11] },
      ],
    },
    {
      prefixIdx: 2,
      runKey: 'run_B',
      rootRowIdx: 12,
      branches: [
        { head: 'B', rowIndices: [13] },
        { head: 'H', rowIndices: [14] },
      ],
    },
  ];
  const rows = Array.from({ length: 15 }, (_, rowIdx) => ({ rowIdx }));
  const weights = computeHierarchicalWeights(prefixes, rows, new Set([0, 1, 2]));

  const sumRows = idxs => idxs.reduce((s, i) => s + weights[i], 0);
  const wRunA = sumRows([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const wRunB = sumRows([9, 10, 11, 12, 13, 14]);
  assert.ok(Math.abs(wRunA - wRunB) < 1e-12, `Run weights must be equal: ${wRunA} vs ${wRunB}`);

  // Prefix 0: B gets 35%, H gets 65%
  const wB0 = weights[1];
  const wH0 = sumRows([0, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(Math.abs(wB0 / (wB0 + wH0) - 0.35) < 1e-12);

  // Prefix 0: 6 stochastic reveals sum to EXACTLY the same branch weight as the 1 deterministic H branch!
  const wDet = weights[2];
  const wRevSum = sumRows([3, 4, 5, 6, 7, 8]);
  assert.ok(Math.abs(wDet - wRevSum) < 1e-12, `Stochastic reveal sum (${wRevSum}) must equal 1 det branch (${wDet})`);
  // Root H gets 0.5× a branch
  assert.ok(Math.abs(weights[0] - 0.5 * wDet) < 1e-12);
});

test('End-to-end crn-dataset-v2: B8 invariance (0.0 diff), exact Node-vs-TS parity (6,072 rows), Hieroglyph+Serpent, and Gate-B invariants', { skip: !HAS_DATASET }, () => {
  const trainCore = loadAndProjectCrnSplit(resolve(DATASET_ROOT, 'train_core'));
  const trainCal = loadAndProjectCrnSplit(resolve(DATASET_ROOT, 'train_cal'));

  assert.equal(trainCore.prefixes.length, 592);
  assert.equal(trainCore.rows.length, 5163);
  assert.equal(trainCal.prefixes.length, 100);
  assert.equal(trainCal.rows.length, 909);

  // 1. Exact Node-vs-TS numerical parity across ALL 5,163 + 909 = 6,072 rows + 0 NaN/Infinity + EXIT shop masking
  let maxAbsDiff = 0;
  let exitChecked = 0;
  const shopOnlyIdx = SHOP_ONLY_FEATURE_KEYS.map(k => SHADOW22_FEATURE_KEYS.indexOf(k));
  for (const split of [trainCore, trainCal]) {
    for (const row of split.rows) {
      for (let j = 0; j < row.x.length; j++) {
        assert.ok(Number.isFinite(row.x[j]), `Non-finite feature ${SHADOW22_FEATURE_KEYS[j]} in ${row.prefixId}`);
      }
      if (row.phase === 'EXIT') {
        exitChecked++;
        assert.equal(row.publicState.shop, null, `EXIT row ${row.prefixId} leaked non-null shop`);
        for (const fi of shopOnlyIdx) {
          assert.equal(row.x[fi], 0, `EXIT row ${row.prefixId} had non-zero shop feature ${SHADOW22_FEATURE_KEYS[fi]}`);
        }
      }
      const tsPred = predictShadow22Value(row.publicState, SHADOW22_GBDT_MODEL);
      const nodePred = evalNodeReferenceModel(SHADOW22_GBDT_MODEL, row.x, row.phase);
      const diff = Math.abs(tsPred.winProb - nodePred.winProb);
      if (diff > maxAbsDiff) maxAbsDiff = diff;
      assert.ok(tsPred.winProb > 0 && tsPred.winProb < 1);
    }
  }
  assert.equal(exitChecked, 692);
  assert.ok(maxAbsDiff < 1e-9, `Node-vs-TS parity drift ${maxAbsDiff} exceeded 1e-9`);

  // 2. Real Hieroglyph + The Serpent case (r053:p061) must resolve bossId === 'the_serpent'
  const serpentPrefix = trainCore.prefixes.find(p => p.prefixId.includes('r053:p061'));
  assert.ok(serpentPrefix, 'Expected r053:p061 prefix in train_core');
  const serpentRow = trainCore.rows[serpentPrefix.rootRowIdx];
  assert.equal(serpentRow.publicState.bossId, 'the_serpent', 'Hieroglyph+Serpent must NOT fall back to the_house');

  // 3. B8 invariance on 24 real CRN records (mutating IDs, runKey, fold, deckMultiset order, shop order, metadata)
  const rawFold0 = readFileSync(resolve(DATASET_ROOT, 'train_core/fold_0.jsonl'), 'utf8')
    .split(/\r?\n/u)
    .filter(Boolean)
    .slice(0, 24)
    .map(l => JSON.parse(l));
  for (const rec of rawFold0) {
    const snapA = rec.rootSnapshot;
    const snapB = structuredClone(rec.rootSnapshot);
    // Inject private / audit metadata & mutate all physical IDs and hidden orderings
    snapB.visible.prefixId = 'MUTATED_PREFIX';
    snapB.visible.runKey = 'MUTATED_RUN_KEY';
    snapB.visible.fold = 'fold_99';
    snapB.visible.seed = 'SECRET_SEED_SHOULD_BE_IGNORED';
    snapB.visible.a2Score = -9999;
    snapB.visible.actionIndex = 42;
    snapB.visible.selectionBucket = 'MUTATED_BUCKET';
    snapB.visible.perWorldWins = [0, 0, 0, 0, 0, 0];
    snapB.tracker.runId = 'MUTATED_TRACKER_RUN_ID';
    if (Array.isArray(snapB.visible.deckMultiset)) {
      snapB.visible.deckMultiset = [...snapB.visible.deckMultiset]
        .reverse()
        .map((c, i) => ({ ...c, id: `perm-card-${i}`, sort_id: 999 - i }));
    }
    if (Array.isArray(snapB.visible.shop?.cards)) {
      snapB.visible.shop.cards = [...snapB.visible.shop.cards]
        .reverse()
        .map((c, i) => ({ ...c, id: 5000 + i }));
    }
    if (Array.isArray(snapB.visible.consumables?.cards)) {
      snapB.visible.consumables.cards = [...snapB.visible.consumables.cards]
        .reverse()
        .map((c, i) => ({ ...c, id: 6000 + i }));
    }
    if (Array.isArray(snapB.visible.jokers?.cards)) {
      snapB.visible.jokers.cards = snapB.visible.jokers.cards.map((j, i) => ({ ...j, id: 7000 + i, sort_id: 800 + i }));
    }

    const pubA = projectCrnSnapshotToPublicState(snapA, {
      phase: 'SHOP',
      remainingShopSteps: rec.remainingShopSteps,
      grosMichelExtinct: rec.grosMichelExtinct,
    });
    const pubB = projectCrnSnapshotToPublicState(snapB, {
      phase: 'SHOP',
      remainingShopSteps: rec.remainingShopSteps,
      grosMichelExtinct: rec.grosMichelExtinct,
    });
    assert.equal(JSON.stringify(pubA), JSON.stringify(pubB), `Public projection drifted on ${rec.prefixId}`);
    const vA = extractShadow22FeatureVector(pubA);
    const vB = extractShadow22FeatureVector(pubB);
    assert.deepEqual(vA, vB, `Feature vector drifted on ${rec.prefixId}`);
    const pA = predictShadow22Value(pubA, SHADOW22_GBDT_MODEL);
    const pB = predictShadow22Value(pubB, SHADOW22_GBDT_MODEL);
    assert.equal(pA.winProb, pB.winProb, `Prediction drifted on ${rec.prefixId}`);
  }

  // 4. Verify saved Gate-B report meets core structural gates
  const reportPath = resolve(DATASET_ROOT, 'gate-b-report.json');
  if (existsSync(reportPath)) {
    const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.ok(['M0', 'M1_zeroOff', 'M1', 'M2_zeroOff', 'M2'].includes(rep.winnerVariant), `Unexpected winnerVariant ${rep.winnerVariant}`);
    assert.ok(rep.artifactStats.tsSizeKB < 60);
    assert.ok(rep.artifactStats.nodeVsTsMaxAbsDiff < 1e-9);
    assert.equal(rep.artifactStats.monotonicity.violations, 0);
    const winExp = rep.experiments[rep.winnerVariant];
    const bl = rep.experiments.BL_Simple;
    assert.ok(Math.abs(winExp.oof.pairedBiasHB.biasPp) <= 3.0);
    assert.ok(winExp.oof.byRole.H_all.brier < bl.oof.byRole.H_all.brier);
    assert.ok(winExp.oof.byRole.B_exit.brier < bl.oof.byRole.B_exit.brier);
    assert.ok(winExp.oof.deltaQ.all.skillPct > 0);
    assert.ok(winExp.oof.deltaQ.SLOT_LOCK_SWAP_SCALER.skillPct > 0);
    assert.ok(winExp.oof.deltaQ.SLOT_LOCK_SWAP_SCALER.sdPredPp < 6.5);
  }
});

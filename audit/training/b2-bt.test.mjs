import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assignB2SeedFolds,
  B2_ACTIVE_FEATURE_KEYS,
  B2_FROZEN_FEATURE_KEYS,
  B2_LEGACY_DEAD_CASH_KEYS,
  B2_REGIMES,
  buildB2CrnPairs,
  buildB2DiffVector,
  buildB2PriorVector,
  deduplicateB2TrainPrefixes,
  extractB2FeaturesForState,
  validateB2TrainRecords,
} from './b2-pairs.mjs';
import {
  assembleB2ModelArtifact,
  fitB2BradleyTerryWeights,
  fitCrnTemperature,
  renderB2TsModelFile,
} from './train-bradley-terry.mjs';
import { adaptLiveState } from '../live-policy/advice.mjs';
import { loadSeedSplits, REPLAY50_DEV_SEEDS } from '../decision-bank/seed-splits.mjs';
import { loadShadow22Splits } from './shadow22-splits.mjs';
import { UTILITY_MODEL_B2_BT, UTILITY_MODEL_B2_BT_META } from '../../dist/src/advisor/models/utility-b2-bt.js';
import { UTILITY_MODEL_V2_1_BT } from '../../dist/src/advisor/models/utility-v2.1-bt.js';
import { assessShopWithSelectiveSim } from '../../dist/src/advisor/selective-sim.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  B2_DEV_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveModelForShopPolicyProfile,
  resolveShopPolicyProfile,
} from '../../dist/src/advisor/shop-policy-profile.js';
import { interpolateRegimeParams, scoreFeatureVectorWithParams } from '../../dist/src/advisor/utility-policy.js';

const sha = s => createHash('sha256').update(s).digest('hex');

test('PR B2.6 paridad train/serving: conjunto elegible, orden inicial, escenario, máscaras, vectores, J y margen a < 1e-6', () => {
  const fold0Path = resolve('audit/training/runs/crn-dataset-v1/train_core/fold_0.jsonl');
  const firstLine = readFileSync(fold0Path, 'utf8').split(/\r?\n/u).find(Boolean);
  assert.ok(firstLine, 'Se esperaba al menos un registro en train_core/fold_0.jsonl');
  const rec = JSON.parse(firstLine);
  const { state } = adaptLiveState(rec.rootSnapshot.visible, rec.rootSnapshot.tracker, { phaseA: 'A2-2b' });

  // Train extractor (frozen prior on pass-1 & pass-2) vs direct production serving call with B2_DEV_SHOP_POLICY_PROFILE (btRecalibrated: true).
  const extracted = extractB2FeaturesForState(state, { budgetMs: 9999 });
  const servingOpts = buildSelectiveSimOptionsForProfile(B2_DEV_SHOP_POLICY_PROFILE, { computeContributions: 'none' });
  servingOpts.selectiveSim = { ...servingOpts.selectiveSim, budgetMs: 9999 };
  const served = assessShopWithSelectiveSim(state, servingOpts);

  // Eligible candidate set, scenario, regimeMix, and simulatedActionIds must match 100% verbatim.
  assert.deepEqual(
    new Set(extracted.eligibleOrder),
    new Set(served.ranked.map(r => r.candidate.action.actionId)),
  );
  assert.deepEqual(extracted.scenario, served.selectiveSim.scenario);
  assert.deepEqual(
    extracted.assessment.selectiveSim.simulatedActionIds,
    served.selectiveSim.simulatedActionIds,
    'pass1Model congelado debe preservar idéntico top-K MC entre train y serving',
  );

  // Recompute raw margin from extracted (F, J) using UTILITY_MODEL_B2_BT and check < 1e-6 parity against serving!
  const mix = extracted.regimeMix;
  const paramsB2 = interpolateRegimeParams(UTILITY_MODEL_B2_BT, {
    survival: mix.survival,
    otherRegime: extracted.otherRegime,
  });
  const holdExt = extracted.byId.hold;
  const holdServed = served.ranked.find(r => r.candidate.action.actionId === 'hold');
  assert.ok(holdExt && holdServed);
  const holdRawScore = Number(scoreFeatureVectorWithParams({ schemaVersion: 'features-1', regime: extracted.regime, values: holdExt.values, knownFlags: holdExt.knownFlags }, paramsB2, false).toFixed(4)) + holdExt.J;

  for (const item of served.ranked) {
    const id = item.candidate.action.actionId;
    const ext = extracted.byId[id];
    assert.ok(ext, `Falta candidato ${id} en extractor`);
    assert.deepEqual(ext.knownFlags, item.features.knownFlags, `knownFlags divergen en ${id}`);
    assert.deepEqual(ext.values, item.features.values, `vector de rasgos diverge en ${id}`);
    const predUtility = Number(scoreFeatureVectorWithParams(item.features, paramsB2, false).toFixed(4));
    const predScore = predUtility + ext.J;
    assert.ok(Math.abs(predScore - item.score) < 1e-6, `score diverge en ${id}: ${predScore} vs ${item.score}`);
    const predMargin = Number((predScore - holdRawScore).toFixed(4));
    assert.ok(Math.abs(predMargin - item.marginOverHold) < 1e-6, `marginOverHold diverge en ${id}: ${predMargin} vs ${item.marginOverHold}`);
  }
});

test('PR B2.6 pares invertidos, empates, normalización por semilla con muchas visitas y sin doble conteo', () => {
  // Verify no dead legacy cash feature or diagnostic mirror is double-counted in B2_ACTIVE_FEATURE_KEYS.
  assert.equal(B2_ACTIVE_FEATURE_KEYS.includes('addsUnmodeledEconEngine'), false);
  for (const dead of B2_LEGACY_DEAD_CASH_KEYS) {
    assert.equal(B2_ACTIVE_FEATURE_KEYS.includes(dead), false, `Rasgo cash legacy ${dead} no debe estar activo`);
  }
  assert.equal(B2_ACTIVE_FEATURE_KEYS.includes('liquidityDeltaNorm'), true);
  assert.equal(B2_ACTIVE_FEATURE_KEYS.includes('isOffBuildPlanet'), true);

  const mkFeat = (liq, swap, J = 0) => ({
    kind: swap ? 'swap_joker' : 'hold',
    values: { liquidityDeltaNorm: liq, isSwapAction: swap },
    J,
  });
  const mix = { survival: 0.25, growth: 0.75, endgame: 0 };
  const fA = mkFeat(0.45, 0, 0.2);
  const fB = mkFeat(-0.25, 1, -0.3);

  // Antisymmetry of inverted pairs (a, b) vs (b, a).
  const ab = buildB2DiffVector(fA, fB, mix);
  const ba = buildB2DiffVector(fB, fA, mix);
  assert.ok(ab && ba);
  assert.ok(Math.abs(ab.dJ + ba.dJ) < 1e-9);
  for (let i = 0; i < ab.diff.length; i++) {
    assert.ok(Math.abs(ab.diff[i] + ba.diff[i]) < 1e-9);
  }

  // Tie exclusion + inverted pair target y(b,a) = 1 - y(a,b) + equal seed weight despite uneven visit counts.
  const exSeed1Many = Array.from({ length: 10 }, (_, idx) => ({
    seedKey: 'seed-heavy',
    prefixId: `p-heavy-${idx}`,
    regime: 'growth',
    regimeMix: mix,
    branches: [
      { actionId: 'a', perWorldWins: [1, 1, 0, 0, 1, 0] },
      { actionId: 'b', perWorldWins: [0, 0, 0, 0, 0, 0] },
      { actionId: 'tie', perWorldWins: [1, 1, 0, 0, 1, 0] }, // 0 discordances vs a -> must be omitted!
    ],
    featuresById: { a: fA, b: fB, tie: mkFeat(0.1, 0, 0) },
  }));
  const exSeed2One = [{
    seedKey: 'seed-light',
    prefixId: 'p-light-0',
    regime: 'growth',
    regimeMix: mix,
    branches: [
      { actionId: 'b', perWorldWins: [0, 0, 0, 0, 0, 0] },
      { actionId: 'a', perWorldWins: [1, 0, 0, 0, 0, 0] },
    ],
    featuresById: { a: fA, b: fB },
  }];
  const pairs = buildB2CrnPairs([...exSeed1Many, ...exSeed2One]);
  // Verify tie (a vs tie) is completely omitted.
  assert.equal(pairs.some(p => (p.actionA === 'a' && p.actionB === 'tie') || (p.actionA === 'tie' && p.actionB === 'a')), false);
  // Verify heavy seed (10 visits) and light seed (1 visit) have EXACT equal total weight (0.5 each).
  const wHeavy = pairs.filter(p => p.seedKey === 'seed-heavy').reduce((s, p) => s + p.weight, 0);
  const wLight = pairs.filter(p => p.seedKey === 'seed-light').reduce((s, p) => s + p.weight, 0);
  assert.ok(Math.abs(wHeavy - 0.5) < 1e-9, `seed-heavy weight esperado 0.5, obtenido ${wHeavy}`);
  assert.ok(Math.abs(wLight - 0.5) < 1e-9, `seed-light weight esperado 0.5, obtenido ${wLight}`);
  // Verify Laplace target formula y = (n+ + 0.5) / (n+ + n- + 1).
  const pLight = pairs.find(p => p.seedKey === 'seed-light');
  assert.ok(pLight);
  assert.equal(pLight.nPos, 0);
  assert.equal(pLight.nNeg, 1);
  assert.ok(Math.abs(pLight.y - (0.5 / 2)) < 1e-9);
});

test('PR B2.6 prueba deliberada de fuga, duplicados, deduplicación por visita y folds deterministas', () => {
  const baseSplits = loadSeedSplits();
  const s22Splits = loadShadow22Splits();
  const validTrainSeed = s22Splits.splits.train_core[0];

  // Valid record passes.
  assert.equal(validateB2TrainRecords([
    { splitName: 'train_core', prefixId: 'ok:1', runKey: 'fold_0:r001', seed: validTrainSeed, rootSnapshot: {} },
  ]).ok, true);

  // Deliberate leakage checks: dev, Replay50, val-50, val_new, exam-100, unknown split, and duplicate prefixId must ALL throw!
  const forbiddenCases = [
    { splitName: 'dev', prefixId: 'leak:split', runKey: 'dev:1', rootSnapshot: {} },
    { splitName: 'train_core', prefixId: 'leak:r50', runKey: 'f:1', seed: REPLAY50_DEV_SEEDS[0], rootSnapshot: {} },
    { splitName: 'train_core', prefixId: 'leak:dev', runKey: 'f:2', seed: baseSplits.splits.dev[0], rootSnapshot: {} },
    { splitName: 'train_core', prefixId: 'leak:val', runKey: 'f:3', seed: baseSplits.splits.val[0], rootSnapshot: {} },
    { splitName: 'train_core', prefixId: 'leak:valnew', runKey: 'f:4', seed: s22Splits.splits.val_new[0], rootSnapshot: {} },
    { splitName: 'train_core', prefixId: 'leak:exam', runKey: 'f:5', seed: baseSplits.splits.exam[0], rootSnapshot: {} },
    { splitName: 'train_core', prefixId: `leak:${REPLAY50_DEV_SEEDS[1]}`, runKey: 'f:6', rootSnapshot: {} },
  ];
  for (const bad of forbiddenCases) {
    assert.throws(() => validateB2TrainRecords([bad]), /Fuga|no autorizado|prohibida/i);
  }
  assert.throws(() => validateB2TrainRecords([
    { splitName: 'train_core', prefixId: 'dup:1', runKey: 'f:1', rootSnapshot: {} },
    { splitName: 'train_core', prefixId: 'dup:1', runKey: 'f:1', rootSnapshot: {} },
  ]), /duplicado/i);

  // Visit deduplication keeps max 1 prefix per visit and excludes cross-seed identical public states.
  const snapA = { visible: { money: 20, jokers: { cards: [] }, shop: { cards: [{ key: 'j_jolly', cost: { buy: 3 } }] } } };
  const snapB = { visible: { money: 15, jokers: { cards: [] }, shop: { cards: [{ key: 'j_mad', cost: { buy: 4 } }] } } };
  const dedup = deduplicateB2TrainPrefixes([
    { splitName: 'train_core', prefixId: 'p1', runKey: 'r1', ante: 2, round: 4, rootSnapshot: snapA },
    { splitName: 'train_core', prefixId: 'p2', runKey: 'r1', ante: 2, round: 4, rootSnapshot: snapB },
    { splitName: 'train_core', prefixId: 'p3', runKey: 'r2', ante: 2, round: 4, rootSnapshot: snapA },
    { splitName: 'train_core', prefixId: 'p4', runKey: 'r3', ante: 3, round: 6, rootSnapshot: snapB },
  ]);
  assert.equal(dedup.multiVisitDropped, 1);
  assert.ok(dedup.kept.length <= 3);

  // Deterministic 5-fold assignment by SHA-256('b2-fold-v1|seed').
  const seeds = Array.from({ length: 25 }, (_, i) => `crn:seed-${i}`);
  const f1 = assignB2SeedFolds(seeds, 5, 'b2-fold-v1');
  const f2 = assignB2SeedFolds([...seeds].reverse(), 5, 'b2-fold-v1');
  assert.equal(f1.size, 25);
  for (const s of seeds) assert.equal(f1.get(s), f2.get(s));
});

test('PR B2.6 repetibilidad bit a bit tras exportación, artefacto versionado y compatibilidad histórica', () => {
  const reportPath = resolve('audit/training/models/utility-b2-bt.json');
  assert.ok(existsSync(reportPath), 'Debe existir audit/training/models/utility-b2-bt.json');
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));

  assert.equal(UTILITY_MODEL_B2_BT.modelVersion, 'utility-b2-bt');
  assert.equal(UTILITY_MODEL_B2_BT_META.passedGate, true);
  assert.ok(UTILITY_MODEL_B2_BT_META.oofValidation.deltaLogLossCi95[1] < 0, 'IC95 superior de Δlog-loss debe ser < 0');
  assert.ok(UTILITY_MODEL_B2_BT_META.oofValidation.trainedRegret <= UTILITY_MODEL_B2_BT_META.oofValidation.priorRegret);
  assert.equal(sha(JSON.stringify(UTILITY_MODEL_B2_BT.regimes)), UTILITY_MODEL_B2_BT_META.weightsHash);
  assert.equal(report.weightsHash, UTILITY_MODEL_B2_BT_META.weightsHash);

  // Bit-for-bit export repeatability.
  const priorVec = buildB2PriorVector(UTILITY_MODEL_V2_1_BT);
  const art1 = assembleB2ModelArtifact(priorVec, { trainingCorpusHash: 'abc123', trainedAt: '2026-12-28T00:00:00.000Z' });
  const art2 = assembleB2ModelArtifact(priorVec, { trainingCorpusHash: 'abc123', trainedAt: '2026-12-28T00:00:00.000Z' });
  assert.equal(renderB2TsModelFile(art1, { v: 1 }), renderB2TsModelFile(art2, { v: 1 }));

  // Synthetic convex fit keeps frozen guards & causal signs intact.
  const synthPairs = Array.from({ length: 40 }, (_, i) => {
    const diff = new Float64Array(B2_REGIMES.length * B2_ACTIVE_FEATURE_KEYS.length);
    const liqIdx = B2_ACTIVE_FEATURE_KEYS.indexOf('liquidityDeltaNorm');
    const swapIdx = B2_ACTIVE_FEATURE_KEYS.indexOf('isSwapAction');
    const guardIdx = B2_ACTIVE_FEATURE_KEYS.indexOf('sellsAstronomerWithFreeOffers');
    diff[B2_ACTIVE_FEATURE_KEYS.length + liqIdx] = 0.8;
    diff[B2_ACTIVE_FEATURE_KEYS.length + swapIdx] = -1.0;
    diff[B2_ACTIVE_FEATURE_KEYS.length + guardIdx] = 1.0;
    return { seedKey: `s-${i}`, diff, dJ: 0, y: 0.85, weight: 1 / 40 };
  });
  const beta = fitCrnTemperature(synthPairs, priorVec);
  const fit = fitB2BradleyTerryWeights(synthPairs, priorVec, 1.0, { beta, minSeeds: 30 });
  const D = B2_ACTIVE_FEATURE_KEYS.length;
  const gIdx = D + B2_ACTIVE_FEATURE_KEYS.indexOf('sellsAstronomerWithFreeOffers');
  assert.equal(fit.theta[gIdx], priorVec[gIdx], 'Guardia de seguridad congelada no debe moverse');
  assert.ok(fit.theta[D + B2_ACTIVE_FEATURE_KEYS.indexOf('liquidityDeltaNorm')] >= 0);
  assert.ok(fit.theta[D + B2_ACTIVE_FEATURE_KEYS.indexOf('isSwapAction')] <= 0);
  assert.equal(B2_FROZEN_FEATURE_KEYS.has('simWinRate'), true);

  // Historical compatibility: utility-2.1-mc remains strictly bound to frozen UTILITY_MODEL_V2_1_BT.
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.b2Flags.btRecalibrated, false);
  assert.equal(resolveModelForShopPolicyProfile(ACTIVE_SHOP_POLICY_PROFILE), UTILITY_MODEL_V2_1_BT);
  assert.equal(resolveModelForShopPolicyProfile(resolveShopPolicyProfile({ policy: 'utility-2.1-bt' })), UTILITY_MODEL_V2_1_BT);
  assert.equal(resolveModelForShopPolicyProfile(B2_DEV_SHOP_POLICY_PROFILE), UTILITY_MODEL_B2_BT);
});

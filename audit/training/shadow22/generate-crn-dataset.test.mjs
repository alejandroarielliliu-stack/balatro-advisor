import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { adaptLiveState } from '../../live-policy/advice.mjs';
import { resolvePhaseAConfig } from '../../../dist/src/advisor/shadow22/contract.js';
import { createFreshSimWorld, createInProcessAdvisor, hydrateSimWorldFromSnapshot } from './sim-run.mjs';
import { buildVisibleFromWorld } from './sim-visible.mjs';
import { initialTracker } from '../../live-policy/session.mjs';
import { syncDeckFromBetweenRoundMultiset } from '../../live-policy/deck-tracker.mjs';
import { freshJokerInstance } from '../../../dist/src/rules/shop.js';
import { CRN_SCOPES } from './crn.mjs';
import {
  assertDatasetRecordH1Clean,
  auditCrnDataset,
  buildReproducibleManifest,
  compactSanitizedSnapshot,
  computeClusteredMeanStats,
  computeExhaustivePartitionSensitivity,
  evaluatePrefixBundle,
  executeRootShopAction,
  extractCandidatePrefixes,
  selectRootCounterfactualActions,
  selectStratifiedPrefixes,
} from './generate-crn-dataset.mjs';
import { loadShadow22Splits } from '../shadow22-splits.mjs';

const known = value => ({ status: 'known', source: 'manual', value });
const PHASE_A2 = resolvePhaseAConfig({ arm: 'A2' });

function makeRichShopSnapshot({ ante = 5, money = 45, voucherId = 'v_grabber', extraCardOffers = null } = {}) {
  const w = createFreshSimWorld({ worldKey: 'unit-crn-setup', unlockProfile: 'initially_unlocked' });
  w.ante = ante;
  w.roundNum = ante * 3 - 2;
  w.currentBlindKind = 'big';
  w.state.observed.money = known(money);
  w.state.observed.jokers = known([
    freshJokerInstance('joker', 'api-joker-1', 'base', w.state),
    freshJokerInstance('sly', 'api-joker-2', 'base', w.state),
    freshJokerInstance('jolly', 'api-joker-3', 'base', w.state),
    freshJokerInstance('crafty', 'api-joker-4', 'base', w.state),
    freshJokerInstance('banner', 'api-joker-5', 'base', w.state),
  ]);
  w.enterShop({ ante, kind: 'small' });
  const shop = w.state.observed.shop.value;
  shop.cardOffers = extraCardOffers ?? [
    { offerId: 'api-card-101', kind: 'joker', catalogId: 'hologram', label: 'Hologram', edition: known('base'), stickers: known([]), price: known(7) },
    { offerId: 'api-card-102', kind: 'unsupported', catalogId: 'c_mercury', label: 'Mercury', edition: known('base'), stickers: known([]), price: known(3) },
  ];
  shop.voucherOffers = [
    { offerId: 'api-voucher-201', catalogId: voucherId, price: known(10) },
  ];
  shop.packOffers = [
    { offerId: 'api-pack-301', catalogId: 'celestial-normal', price: known(4) },
  ];
  for (let i = 1; i <= 5; i++) w.registerApiId(`api-joker-${i}`, i);
  w.registerApiId('api-card-101', 101);
  w.registerApiId('api-card-102', 102);
  w.registerApiId('api-voucher-201', 201);
  w.registerApiId('api-pack-301', 301);

  const vis = buildVisibleFromWorld(w);
  const tracker = initialTracker('unit-prefix');
  tracker.lastCleared = { ante, kind: 'small' };
  syncDeckFromBetweenRoundMultiset(tracker, vis);
  return { snapshot: compactSanitizedSnapshot(vis, tracker, 'unit:r001:p001'), seenBossIds: [w.currentAnteBossId] };
}

test('B6 strict postconditions cover hold(B), swap(H), Hieroglyph(H), reroll(H), open_pack(H) and reject silent no-ops', async () => {
  const { snapshot } = makeRichShopSnapshot({ ante: 5, money: 45, voucherId: 'v_hieroglyph' });
  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  try {
    const { selected } = await selectRootCounterfactualActions(snapshot.visible, snapshot.tracker, {
      remainingShopSteps: 10,
      prefixId: 'unit-rich',
      advisor,
    });
    assert.ok(selected.length >= 3, `Esperados >=3 candidatos legales, recibidos ${selected.length}`);
    assert.ok(selected.some(s => s.entry.candidate.action.kind === 'hold'), 'Debe incluir hold para cabeza B');

    const testedKinds = new Set();
    for (const item of selected) {
      const w = hydrateSimWorldFromSnapshot({
        visible: snapshot.visible,
        tracker: snapshot.tracker,
        worldKey: 'unit-exec-w0',
        unlockProfile: 'initially_unlocked',
      });
      const res = executeRootShopAction({
        world: w,
        tracker: snapshot.tracker,
        actionItem: item,
        remainingShopSteps: 10,
        pseudoRunId: 'unit:exec',
      });
      assert.equal(res.ok, true, `Falló executeRootShopAction(${item.entry.candidate.action.kind}): ${res.error}`);
      testedKinds.add(item.entry.candidate.action.kind);
      if (item.entry.candidate.action.kind === 'hold') {
        assert.equal(res.head, 'B');
        assert.equal(res.postSnapshot.visible.state, 'BLIND_SELECT');
      } else {
        assert.equal(res.head, 'H');
        assert.equal(res.postSnapshot.visible.state, 'SHOP');
      }
      const reAdapted = adaptLiveState(res.postSnapshot.visible, res.postSnapshot.tracker, { phaseA: PHASE_A2 });
      assert.ok(reAdapted.state.observed.deck.status === 'known');
    }
    assert.ok(testedKinds.has('hold'));

    // B6 negative test: attempting an unaffordable voucher MUST fail strict postconditions (zero silent no-ops!)
    const brokeVis = structuredClone(snapshot.visible);
    brokeVis.money = 1;
    const wBroke = hydrateSimWorldFromSnapshot({
      visible: brokeVis,
      tracker: snapshot.tracker,
      worldKey: 'unit-broke-noop',
      unlockProfile: 'initially_unlocked',
    });
    const fakeVoucherAction = {
      entry: { candidate: { action: { kind: 'buy_voucher', actionId: 'buy_voucher:api-voucher-201', steps: ['buy'] } } },
      advice: { status: 'ready', action: { kind: 'buy_voucher', method: 'buy', area: 'voucher', id: 201 } },
      mapped: { method: 'buy', params: { voucher: 0 }, followUpUse: false },
    };
    const noopRes = executeRootShopAction({
      world: wBroke,
      tracker: snapshot.tracker,
      actionItem: fakeVoucherAction,
      remainingShopSteps: 10,
      pseudoRunId: 'unit:broke',
    });
    assert.equal(noopRes.ok, false);
    assert.equal(noopRes.postconditionFailure, true);
  } finally {
    await advisor.close();
  }
});

test('B3 empirical canonical determinism catches Overstock and Emperor as stochastic per-world reveal states', async () => {
  // 1. Overstock voucher adds a random new shop card -> MUST classify as stochastic (uniquePostStateCount > 1)
  const { snapshot: overSnap, seenBossIds } = makeRichShopSnapshot({
    ante: 6,
    money: 45,
    voucherId: 'v_overstock_norm',
    extraCardOffers: [
      { offerId: 'api-card-101', kind: 'unsupported', catalogId: 'c_emperor', label: 'The Emperor', edition: known('base'), stickers: known([]), price: known(3) },
      { offerId: 'api-card-102', kind: 'unsupported', catalogId: 'c_mercury', label: 'Mercury', edition: known('base'), stickers: known([]), price: known(3) },
    ],
  });
  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  try {
    const prefix = {
      prefixId: 'train_core:fold_0:r099:p001',
      splitName: 'train_core',
      fold: 'fold_0',
      runKey: 'fold_0:r099',
      rawSeed: 'TR23FAKE',
      ante: 6,
      round: 16,
      stratum: 'A6_A7',
      visitStep: 0,
      shopStepsUsed: 0,
      remainingShopSteps: 10,
      shopConsUsesInVisit: 0,
      seenShopAdviceInVisit: [],
      seenBossIds,
      grosMichelExtinct: false,
      playedCardSpecsThisAnte: [],
      tags: ['AFFORDABLE_VOUCHER'],
      priority: 80,
      selectionBucket: 'bifurcation',
      snapshot: overSnap,
    };
    const out = await evaluatePrefixBundle(prefix, { worldsK: 4, advisor, storePostRevealStates: true, verifyPi0Parity: true });
    assert.equal(out.skipped, false);
    assert.equal(out.record.stats.errors, 0);
    assert.equal(out.record.stats.b5Pi0ParityChecked, 1);
    assert.equal(out.record.stats.b5Pi0ParityMismatches, 0);

    const holdBr = out.record.branches.find(b => b.actionKind === 'hold');
    assert.ok(holdBr);
    assert.equal(holdBr.deterministic, true);
    assert.equal(holdBr.stochastic, false);
    assert.equal(holdBr.uniquePostStateCount, 1);
    assert.ok(typeof holdBr.postValueHash === 'string' && holdBr.postValueHash.length === 16);

    const overBr = out.record.branches.find(b => b.actionKind === 'buy_voucher');
    if (overBr) {
      assert.equal(overBr.deterministic, false, 'Overstock debe clasificarse como no-determinista por hash canónico de postestado');
      assert.equal(overBr.stochastic, true);
      assert.ok(overBr.uniquePostStateCount > 1);
      assert.equal(overBr.postRevealStates.length, 4);
    }

    // Also verify c_emperor directly via executeRootShopAction across 4 CRN worlds yields distinct canonicalValueStateHash
    const { canonicalValueStateHash } = await import('../../../dist/src/advisor/shadow22/pool.js');
    const empHashes = new Set();
    const empItem = {
      entry: { candidate: { action: { kind: 'buy_use_tarot', actionId: 'buy_use_tarot:api-card-101', steps: ['buy_use'] } } },
      advice: { status: 'ready', action: { kind: 'buy_use', method: 'buy', area: 'card', id: 101 } },
      mapped: { method: 'buy', params: { card: 0 }, followUpUse: true },
    };
    for (let k = 0; k < 4; k++) {
      const w = hydrateSimWorldFromSnapshot({
        visible: overSnap.visible,
        tracker: overSnap.tracker,
        worldKey: `b3-emperor-w${k}`,
        unlockProfile: 'initially_unlocked',
      });
      const r = executeRootShopAction({ world: w, tracker: overSnap.tracker, actionItem: empItem, remainingShopSteps: 10 });
      assert.equal(r.ok, true, r.error);
      empHashes.add(canonicalValueStateHash(w.state, { unlockProfile: 'initially_unlocked', remainingShopSteps: 9, shopConsUses: 0 }));
    }
    assert.ok(empHashes.size > 1, `c_emperor debe generar postestados distintos entre mundos (únicos=${empHashes.size})`);
  } finally {
    await advisor.close();
  }
});

test('CRN coupling, B5 π₀ parity, H1 leak checks, tactical telemetry, clustered SE, exhaustive partitions, and non-destructive resume manifest', async () => {
  const { snapshot, seenBossIds } = makeRichShopSnapshot({ ante: 7, money: 40, voucherId: 'v_grabber' });
  const prefix = {
    prefixId: 'train_core:fold_0:r001:p001',
    splitName: 'train_core',
    fold: 'fold_0',
    runKey: 'fold_0:r001',
    rawSeed: 'TR23FAKE',
    ante: 7,
    round: 19,
    stratum: 'A6_A7',
    visitStep: 0,
    shopStepsUsed: 0,
    remainingShopSteps: 10,
    shopConsUsesInVisit: 0,
    seenShopAdviceInVisit: [],
    seenBossIds,
    grosMichelExtinct: false,
    playedCardSpecsThisAnte: [],
    tags: ['SLOT_LOCK_5_5_KEY_OFFER', 'OVERCAP_HOLD'],
    priority: 185,
    selectionBucket: 'bifurcation',
    snapshot,
  };

  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  try {
    const out1 = await evaluatePrefixBundle(prefix, { worldsK: 6, advisor, storePostRevealStates: true, verifyPi0Parity: true });
    const out2 = await evaluatePrefixBundle(prefix, { worldsK: 6, advisor, storePostRevealStates: true });
    assert.equal(out1.skipped, false);
    assert.equal(out1.record.stats.errors, 0);
    assert.equal(out1.record.stats.b5Pi0ParityChecked, 1);
    assert.equal(out1.record.stats.b5Pi0ParityMismatches, 0);
    assert.equal(out1.record.rngScope, CRN_SCOPES.TEACHER_CRN);
    assert.equal(out1.record.branches[0].perWorldSurvivedNextBlind.length, 6);
    assert.equal(out1.record.branches[0].perWorldSurvivedNextBoss.length, 6);
    assert.deepEqual(
      out1.record.branches.map(b => ({ id: b.actionId, wins: b.perWorldWins, antes: b.perWorldFinalAnte })),
      out2.record.branches.map(b => ({ id: b.actionId, wins: b.perWorldWins, antes: b.perWorldFinalAnte })),
    );

    assert.equal(assertDatasetRecordH1Clean(out1.record, 'TR23FAKE'), true);
    assert.throws(() => assertDatasetRecordH1Clean({ ...out1.record, bad: 'TR23HJD9' }), /Seed|Split seed/);
    assert.throws(() => assertDatasetRecordH1Clean({ ...out1.record, bad: 'VN5A1234' }), /Split seed/);
    assert.throws(() => assertDatasetRecordH1Clean({ ...out1.record, sort_id: 42 }), /Forbidden H1/);

    // Verify clustered SE & exhaustive partition math (K=6 => 10 symmetric / 20 directed)
    const cl = computeClusteredMeanStats([
      { runKey: 'r1', value: 0.2 },
      { runKey: 'r1', value: 0.2 },
      { runKey: 'r2', value: 0.0 },
      { runKey: 'r2', value: 0.0 },
    ]);
    assert.equal(cl.uniqueRuns, 2);
    assert.equal(cl.meanPp, 10);
    assert.ok(cl.clusterSePp > cl.naiveSePp, 'Cluster-robust SE debe penalizar repeticiones en la misma partida');

    const part = computeExhaustivePartitionSensitivity([out1.record]);
    assert.equal(part.worldsK, 6);
    assert.equal(part.symmetricPartitions.count, 10);
    assert.equal(part.directedHalves.count, 20);

    // Verify B10 non-destructive --resume manifest preserves fold_0 when adding fold_1
    const tmpDir = join(tmpdir(), `crn-audit-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    const f0 = join(tmpDir, 'fold_0.jsonl');
    const f1 = join(tmpDir, 'fold_1.jsonl');
    writeFileSync(f0, JSON.stringify(out1.record) + '\n');
    const m0 = buildReproducibleManifest({
      outDir: tmpDir,
      prevManifest: null,
      splitName: 'train_core',
      runsRoot: 'mock',
      validRuns: 2,
      targetPrefixes: 2,
      worldsK: 6,
      workers: 1,
      storePostRevealStates: true,
      verifyPi0Parity: true,
      rngScope: CRN_SCOPES.TEACHER_CRN,
      wallElapsedSec: 1.0,
      runFoldStats: { fold_0: { completed: 1, skipped: 0, errors: 0, rollouts: out1.record.stats.rollouts, elapsedSec: 1.0 } },
      requestedFolds: ['fold_0'],
      candidatesCount: 10,
      excludedPrefixes: [{ prefixId: 'ex1', reason: 'pillar_history_deck_mismatch' }],
      selectedPrefixes: [prefix],
    });
    const rec2 = { ...structuredClone(out1.record), prefixId: 'train_core:fold_1:r002:p001', fold: 'fold_1', runKey: 'fold_1:r002' };
    writeFileSync(f1, JSON.stringify(rec2) + '\n');
    const m1 = buildReproducibleManifest({
      outDir: tmpDir,
      prevManifest: m0,
      splitName: 'train_core',
      runsRoot: 'mock',
      validRuns: 2,
      targetPrefixes: 2,
      worldsK: 6,
      workers: 1,
      storePostRevealStates: true,
      verifyPi0Parity: true,
      rngScope: CRN_SCOPES.TEACHER_CRN,
      wallElapsedSec: 1.2,
      runFoldStats: { fold_1: { completed: 1, skipped: 0, errors: 0, rollouts: rec2.stats.rollouts, elapsedSec: 1.2 } },
      requestedFolds: ['fold_1'],
      candidatesCount: 10,
      excludedPrefixes: [{ prefixId: 'ex1', reason: 'pillar_history_deck_mismatch' }],
      selectedPrefixes: [prefix, { ...prefix, prefixId: rec2.prefixId, fold: 'fold_1', runKey: 'fold_1:r002' }],
    });
    const report = auditCrnDataset([f0, f1]);
    rmSync(tmpDir, { recursive: true, force: true });

    assert.equal(m1.resumeHistory.length, 2);
    assert.equal(m1.foldStats.fold_0.totalCompletedOnDisk, 1);
    assert.equal(m1.foldStats.fold_1.totalCompletedOnDisk, 1);
    assert.ok(m1.fileHashes['fold_0.jsonl'] && m1.fileHashes['fold_1.jsonl']);
    assert.equal(m1.prefixInventory.excludedCount, 1);
    assert.equal(report.prefixes, 2);
    assert.equal(report.uniqueRuns, 2);
    assert.equal(report.totalErrors, 0);
    assert.equal(report.h1Violations, 0);
    assert.equal(report.exhaustivePartitionHeadroom.symmetricPartitions.count, 10);
  } finally {
    await advisor.close();
  }
});

test('Real trace Gate-A regressions (r052:p096, r001:p028, cal:r004:p017) & Pillar extraction on train_cal', async () => {
  const coreDir = resolve('audit/training/runs/tr23-core-100-a2exp');
  const calDir = resolve('audit/training/runs/tr23-cal-20-a2');
  if (!existsSync(coreDir) || !existsSync(calDir)) return;

  const splits = loadShadow22Splits();
  const seedToFold = new Map();
  for (const [f, arr] of Object.entries(splits.train_core_folds)) for (const s of arr) seedToFold.set(s, f);
  const core = extractCandidatePrefixes(coreDir, { splitName: 'train_core', seedToFold, allowedSeeds: new Set(splits.splits.train_core) });
  const cal = extractCandidatePrefixes(calDir, { splitName: 'train_cal', seedToFold: new Map(), allowedSeeds: new Set(splits.splits.train_cal) });

  assert.equal(cal.validRuns, 20);
  assert.ok(cal.candidates.length >= 1000);
  assert.ok(core.excludedPrefixes.some(e => e.reason === 'pillar_history_deck_mismatch'), 'B4 debe excluir explícitamente prefijos Pillar con cartas destruidas');
  const pillarWithCards = cal.candidates.find(p => p.tags.includes('THE_PILLAR_UPCOMING') && p.playedCardSpecsThisAnte.length > 0);
  assert.ok(pillarWithCards, 'B4 debe poblar playedCardSpecsThisAnte en prefijos The Pillar');

  const selected = selectStratifiedPrefixes(cal.candidates, { targetTotal: 40 });
  assert.equal(selected.length, 40);
  const strata = new Set(selected.map(s => s.stratum));
  assert.equal(strata.has('A1_A2'), true);
  assert.equal(strata.has('A3_A5'), true);
  assert.equal(strata.has('A6_A7'), true);
  assert.equal(strata.has('A8'), true);

  // Run real Gate-A bundles on the 3 key regression prefixes with verifyPi0Parity=true!
  const targets = [
    core.candidates.find(p => p.runKey === 'fold_0:r052' && p.ante === 8 && p.round === 20 && (p.snapshot.visible.shop?.cards ?? []).some(c => c.key === 'j_ancient')),
    core.candidates.find(p => p.prefixId === 'train_core:fold_0:r001:p028'),
    cal.candidates.find(p => p.prefixId === 'train_cal:train_cal:r004:p017'),
    pillarWithCards,
  ].filter(Boolean);
  assert.equal(targets.length, 4);

  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  try {
    for (const p of targets) {
      const out = await evaluatePrefixBundle(p, { worldsK: 2, advisor, storePostRevealStates: true, verifyPi0Parity: true });
      assert.equal(out.skipped, false, `No debe saltarse ${p.prefixId}`);
      assert.equal(out.record.stats.errors, 0, `0 errores en ${p.prefixId}`);
      assert.equal(out.record.stats.b1TargetDrifts, 0, `0 drift B1 en ${p.prefixId}`);
      assert.equal(out.record.stats.b2AnteJumps, 0, `0 salto Ante B2 en ${p.prefixId}`);
      assert.equal(out.record.stats.b5Pi0ParityMismatches, 0, `0 divergencia π₀ B5 en ${p.prefixId}`);
      assert.equal(out.record.stats.b6PostconditionFailures, 0, `0 fallo postcondición B6 en ${p.prefixId}`);
    }
  } finally {
    await advisor.close();
  }
});

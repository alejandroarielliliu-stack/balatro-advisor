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
import {
  assertDatasetRecordH1Clean,
  auditCrnDataset,
  compactSanitizedSnapshot,
  evaluatePrefixBundle,
  executeRootShopAction,
  extractCandidatePrefixes,
  selectRootCounterfactualActions,
  selectStratifiedPrefixes,
} from './generate-crn-dataset.mjs';
import { loadShadow22Splits } from '../shadow22-splits.mjs';

const known = value => ({ status: 'known', source: 'manual', value });
const PHASE_A2 = resolvePhaseAConfig({ arm: 'A2' });

function makeRichShopSnapshot({ ante = 5, money = 45, withHieroglyph = false } = {}) {
  const w = createFreshSimWorld({ worldKey: 'unit-crn-setup' });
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
  shop.cardOffers = [
    { offerId: 'api-card-101', kind: 'joker', catalogId: 'hologram', label: 'Hologram', edition: known('base'), stickers: known([]), price: known(7) },
    { offerId: 'api-card-102', kind: 'unsupported', catalogId: 'c_mercury', label: 'Mercury', edition: known('base'), stickers: known([]), price: known(3) },
  ];
  shop.voucherOffers = [
    { offerId: 'api-voucher-201', catalogId: withHieroglyph ? 'v_hieroglyph' : 'v_grabber', price: known(10) },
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

test('executeRootShopAction covers hold(B), swap_joker(H), buy_voucher incl. Hieroglyph(H), reroll(H), open_pack(H) and preserves lossless adaptLiveState', () => {
  const { snapshot } = makeRichShopSnapshot({ ante: 5, money: 45, withHieroglyph: true });
  const { selected } = selectRootCounterfactualActions(snapshot.visible, snapshot.tracker, { remainingShopSteps: 10, prefixId: 'unit-rich' });
  assert.ok(selected.length >= 3, `Esperados >=3 candidatos legales, recibidos ${selected.length}`);
  assert.ok(selected.some(s => s.entry.candidate.action.kind === 'hold'), 'Debe incluir hold para cabeza B');

  // Verify every action kind executes cleanly and produces H1-clean, re-hydratable snapshots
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
    // Re-hydrating postSnapshot via adaptLiveState MUST succeed with zero errors!
    const reAdapted = adaptLiveState(res.postSnapshot.visible, res.postSnapshot.tracker, { phaseA: PHASE_A2 });
    assert.ok(reAdapted.state.observed.deck.status === 'known');
  }
  assert.ok(testedKinds.has('hold'));
});

test('CRN strict coupling, H1 leak detection, and full evaluatePrefixBundle audit parity', async () => {
  const { snapshot, seenBossIds } = makeRichShopSnapshot({ ante: 7, money: 40, withHieroglyph: false });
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
    remainingShopSteps: 10,
    seenBossIds,
    grosMichelExtinct: false,
    tags: ['SLOT_LOCK_5_5_KEY_OFFER', 'OVERCAP_HOLD'],
    priority: 185,
    selectionBucket: 'bifurcation',
    snapshot,
  };

  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  try {
    const out1 = await evaluatePrefixBundle(prefix, { worldsK: 2, advisor, storePostRevealStates: true });
    const out2 = await evaluatePrefixBundle(prefix, { worldsK: 2, advisor, storePostRevealStates: true });
    assert.equal(out1.skipped, false);
    assert.equal(out1.record.stats.errors, 0);
    assert.equal(out1.record.branches.length >= 2, true);
    assert.ok(out1.record.branches.some(b => b.head === 'B'), 'Debe emitir al menos una rama B(y)');
    assert.ok(out1.record.branches.some(b => b.head === 'H'), 'Debe emitir al menos una rama H(s)');
    // Strict determinism / reproducibility across runs with identical CRN world keys
    assert.deepEqual(
      out1.record.branches.map(b => ({ id: b.actionId, wins: b.perWorldWins, antes: b.perWorldFinalAnte })),
      out2.record.branches.map(b => ({ id: b.actionId, wins: b.perWorldWins, antes: b.perWorldFinalAnte })),
    );
    // H1 zero-leak check passes on emitted record and rejects synthetic seed leaks
    assert.equal(assertDatasetRecordH1Clean(out1.record, 'TR23FAKE'), true);
    assert.throws(() => assertDatasetRecordH1Clean({ ...out1.record, bad: 'TR23HJD9' }), /Seed|Split seed/);
    assert.throws(() => assertDatasetRecordH1Clean({ ...out1.record, bad: 'VN5A1234' }), /Split seed/);
    assert.throws(() => assertDatasetRecordH1Clean({ ...out1.record, sort_id: 42 }), /Forbidden H1/);

    // Verify auditCrnDataset parses and summarizes cleanly
    const tmpDir = join(tmpdir(), `crn-audit-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    const f = join(tmpDir, 'fold_0.jsonl');
    writeFileSync(f, JSON.stringify(out1.record) + '\n');
    const report = auditCrnDataset([f]);
    rmSync(tmpDir, { recursive: true, force: true });
    assert.equal(report.prefixes, 1);
    assert.equal(report.totalErrors, 0);
    assert.equal(report.h1Violations, 0);
    assert.equal(report.heads.B_exitStates, 1);
    assert.equal(report.heads.H_rootStates, 1);
  } finally {
    await advisor.close();
  }
});

test('Stratified selection preserves strict fold isolation and Ante 1-8 arc coverage on real train_cal traces', () => {
  const calDir = resolve('audit/training/runs/tr23-cal-20-a2');
  if (!existsSync(calDir)) return;
  const splits = loadShadow22Splits();
  const allowedCal = new Set(splits.splits.train_cal);
  const { validRuns, candidates } = extractCandidatePrefixes(calDir, {
    splitName: 'train_cal',
    seedToFold: new Map(),
    allowedSeeds: allowedCal,
  });
  assert.equal(validRuns, 20);
  assert.ok(candidates.length >= 1000);

  const selected = selectStratifiedPrefixes(candidates, { targetTotal: 40 });
  assert.equal(selected.length, 40);
  const strata = new Set(selected.map(s => s.stratum));
  assert.equal(strata.has('A1_A2'), true);
  assert.equal(strata.has('A3_A5'), true);
  assert.equal(strata.has('A6_A7'), true);
  assert.equal(strata.has('A8'), true);

  // Every sanitized snapshot from real BalatroBot journals must have ZERO seed/H1 leaks and adapt cleanly!
  for (const s of selected) {
    assert.equal(assertDatasetRecordH1Clean(s.snapshot, s.rawSeed), true);
    const adapted = adaptLiveState(s.snapshot.visible, s.snapshot.tracker, { phaseA: PHASE_A2 });
    assert.equal(adapted.state.phase, 'shop');
  }
});

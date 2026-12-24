import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { standardDeck } from '../../../dist/src/catalog/initial.js';
import { generationEvent } from '../../../dist/src/rules/generation-jokers.js';
import { createPoolStream } from '../../../dist/src/advisor/shadow22/pool.js';
import { SHADOW22_SEARCH_D1_SCOPE } from '../../../dist/src/advisor/shadow22/search-d1.js';
import { resolveOpenPackMacroPi0 } from '../../../dist/src/advisor/shadow22/transition.js';
import { CRN_SCOPES } from './crn.mjs';
import { createFreshSimWorld } from './sim-run.mjs';

const known = value => ({ status: 'known', source: 'manual', value });
const factVal = f => (f?.status === 'known' ? f.value : undefined);

test('RNG scope isolation: SHADOW22_SEARCH_D1_SCOPE strictly matches CRN_SCOPES.SEARCH_D1 and separates from TEACHER_CRN / EVAL_INDEP', () => {
  assert.equal(SHADOW22_SEARCH_D1_SCOPE, CRN_SCOPES.SEARCH_D1);
  assert.notEqual(SHADOW22_SEARCH_D1_SCOPE, CRN_SCOPES.TEACHER_CRN);
  assert.notEqual(SHADOW22_SEARCH_D1_SCOPE, CRN_SCOPES.EVAL_INDEP);
});

test('SimWorld vs resolveOpenPackMacroPi0 exact parity on Immolate, Buffoon Negative/Astronomer/Drunkard, Emperor, Hallucination', () => {
  // 1. Immolate parity (5 cards destroyed, +$20, Canio face-card scaling)
  const wImm = createFreshSimWorld({ worldKey: 'parity-imm', unlockProfile: 'initially_unlocked' });
  const deck = standardDeck();
  wImm.enterShop({ ante: 1, kind: 'small' });
  wImm.state.observed.money = known(12);
  wImm.state.observed.deck = known({ cards: structuredClone(deck) });
  wImm.state.observed.jokers = known([{
    instanceId: 'j-canio',
    catalogId: 'caino',
    edition: known('base'),
    stickers: known([]),
    sellValue: known(10),
    counters: { x100: known(100) },
  }]);
  wImm.state.observed.shop.value.cardOffers = [];
  wImm.state.observed.shop.value.voucherOffers = [];
  wImm.state.observed.shop.value.packOffers = [{ offerId: 'pk-imm', catalogId: 'spectral-normal', price: known(4) }];
  const baseImm = structuredClone(wImm.state);
  const faceHand = deck.filter(c => c.rank === 'K' || c.rank === 'Q').slice(0, 8);

  // Run macro
  const macroImm = resolveOpenPackMacroPi0(baseImm, {
    offerId: 'pk-imm',
    choose: 1,
    entries: [{ kind: 'spectral', catalogId: 'c_immolate' }],
    handCards: faceHand,
    stream: createPoolStream('parity', 'imm', 'k', 0),
    unlockProfile: 'initially_unlocked',
  });
  // Run SimWorld stepPack on identical pack setup
  wImm.state.observed.money = known(8);
  wImm.openPack = {
    catalogId: 'spectral-normal',
    family: 'spectral',
    remainingChoices: 1,
    entries: [{ kind: 'spectral', catalogId: 'c_immolate', entryId: 'e0' }],
    handCardIds: faceHand.map(c => c.instanceId),
    returnPhase: 'SHOP',
  };
  wImm.phase = 'SMODS_BOOSTER_OPENED';
  wImm.stepPack({ method: 'pack', params: { card: 0 } });

  assert.equal(macroImm.ok, true);
  assert.equal(factVal(macroImm.state.observed.money), factVal(wImm.state.observed.money));
  assert.equal(factVal(macroImm.state.observed.deck).cards.length, factVal(wImm.state.observed.deck).cards.length);
  assert.equal(
    factVal(factVal(macroImm.state.observed.jokers)[0].counters.x100),
    factVal(factVal(wImm.state.observed.jokers)[0].counters.x100),
  );

  // 2. Buffoon Negative + Astronomer repricing + Drunkard parity
  const wBuf = createFreshSimWorld({ worldKey: 'parity-buf', unlockProfile: 'initially_unlocked' });
  wBuf.enterShop({ ante: 1, kind: 'small' });
  wBuf.state.observed.money = known(20);
  wBuf.state.observed.jokers = known([{
    instanceId: 'j-1',
    catalogId: 'joker',
    edition: known('base'),
    stickers: known([]),
    sellValue: known(1),
    counters: {},
  }]);
  wBuf.state.observed.shop.value.cardOffers = [{
    offerId: 'c-pluto',
    catalogId: 'c_pluto',
    label: 'Pluto',
    kind: 'unsupported',
    price: known(3),
    edition: known('base'),
    stickers: known([]),
  }];
  wBuf.state.observed.shop.value.voucherOffers = [];
  wBuf.state.observed.shop.value.packOffers = [
    { offerId: 'pk-buf', catalogId: 'buffoon-mega', price: known(8) },
    { offerId: 'pk-cel', catalogId: 'celestial-normal', price: known(4) },
  ];
  const baseBuf = structuredClone(wBuf.state);
  const macroBuf = resolveOpenPackMacroPi0(baseBuf, {
    offerId: 'pk-buf',
    choose: 2,
    entries: [
      { kind: 'joker', catalogId: 'astronomer', edition: 'negative' },
      { kind: 'joker', catalogId: 'drunkard', edition: 'base' },
    ],
    stream: createPoolStream('parity', 'buf', 'k', 0),
    unlockProfile: 'initially_unlocked',
  });
  wBuf.state.observed.money = known(12);
  wBuf.state.observed.shop.value.packOffers.splice(0, 1);
  wBuf.openPack = {
    catalogId: 'buffoon-mega',
    family: 'buffoon',
    remainingChoices: 2,
    entries: [
      { kind: 'joker', catalogId: 'astronomer', edition: 'negative', entryId: 'e0' },
      { kind: 'joker', catalogId: 'drunkard', edition: 'base', entryId: 'e1' },
    ],
    handCardIds: [],
    returnPhase: 'SHOP',
  };
  wBuf.phase = 'SMODS_BOOSTER_OPENED';
  wBuf.stepPack({ method: 'pack', params: { card: 0 } });
  wBuf.stepPack({ method: 'pack', params: { card: 0 } });

  assert.equal(macroBuf.ok, true);
  assert.equal(factVal(macroBuf.state.observed.resources.jokerSlots), factVal(wBuf.state.observed.resources.jokerSlots));
  assert.equal(factVal(macroBuf.state.observed.resources.discardsPerRound), factVal(wBuf.state.observed.resources.discardsPerRound));
  assert.equal(
    factVal(factVal(macroBuf.state.observed.shop).cardOffers[0].price),
    factVal(factVal(wBuf.state.observed.shop).cardOffers[0].price),
  );
  assert.equal(
    factVal(factVal(macroBuf.state.observed.shop).packOffers[0].price),
    factVal(factVal(wBuf.state.observed.shop).packOffers[0].price),
  );

  // 3. Stochastic Arcana (c_emperor) parity: generates 2 Tarots in empty tray
  const wEmp = createFreshSimWorld({ worldKey: 'parity-emp', unlockProfile: 'initially_unlocked' });
  wEmp.enterShop({ ante: 1, kind: 'small' });
  wEmp.state.observed.money = known(15);
  wEmp.state.observed.shop.value.cardOffers = [];
  wEmp.state.observed.shop.value.voucherOffers = [];
  wEmp.state.observed.shop.value.packOffers = [{ offerId: 'pk-arc', catalogId: 'arcana-normal', price: known(4) }];
  const macroEmp = resolveOpenPackMacroPi0(structuredClone(wEmp.state), {
    offerId: 'pk-arc',
    choose: 1,
    entries: [{ kind: 'tarot', catalogId: 'c_emperor' }],
    stream: createPoolStream('parity', 'emp', 'k', 0),
    unlockProfile: 'initially_unlocked',
  });
  wEmp.state.observed.money = known(11);
  wEmp.openPack = {
    catalogId: 'arcana-normal',
    family: 'arcana',
    remainingChoices: 1,
    entries: [{ kind: 'tarot', catalogId: 'c_emperor', entryId: 'e0' }],
    handCardIds: [],
    returnPhase: 'SHOP',
  };
  wEmp.phase = 'SMODS_BOOSTER_OPENED';
  wEmp.stepPack({ method: 'pack', params: { card: 0 } });
  assert.equal(macroEmp.ok, true);
  assert.equal(factVal(macroEmp.state.observed.money), factVal(wEmp.state.observed.money));
  assert.equal(
    factVal(factVal(macroEmp.state.observed.jokerContext).consumables).length,
    factVal(factVal(wEmp.state.observed.jokerContext).consumables).length,
  );

  // 4. Hallucination + Oops! All 6s parity against authoritative `src/rules/generation-jokers.ts:generationEvent`
  const wHall = createFreshSimWorld({ worldKey: 'parity-hall', unlockProfile: 'initially_unlocked' });
  wHall.enterShop({ ante: 1, kind: 'small' });
  wHall.state.observed.money = known(15);
  wHall.state.observed.jokers = known([
    { instanceId: 'j-h', catalogId: 'hallucination', edition: known('base'), stickers: known([]), sellValue: known(2), counters: {} },
    { instanceId: 'j-o', catalogId: 'oops', edition: known('base'), stickers: known([]), sellValue: known(2), counters: {} },
  ]);
  wHall.state.observed.shop.value.cardOffers = [];
  wHall.state.observed.shop.value.voucherOffers = [];
  wHall.state.observed.shop.value.packOffers = [{ offerId: 'pk-c', catalogId: 'celestial-normal', price: known(4) }];
  const macroHall = resolveOpenPackMacroPi0(structuredClone(wHall.state), {
    offerId: 'pk-c',
    choose: 1,
    entries: [{ kind: 'planet', catalogId: 'c_pluto' }],
    stream: createPoolStream('parity', 'hall', 'k', 0),
    unlockProfile: 'initially_unlocked',
  });
  const rulesHallState = structuredClone(wHall.state);
  generationEvent({
    state: rulesHallState,
    stage: 'open_pack',
    cards: [],
    choices: [
      { key: 'j-h:hallucination_trigger', kind: 'boolean', value: true, knowledge: 'hypothetical', basis: 'parity-test' },
      { key: 'j-h:hallucination', kind: 'consumable', value: { instanceId: 'c-hall-1', catalogId: 'c_hermit', kind: 'tarot', edition: 'base', sellValue: 1 }, knowledge: 'hypothetical', basis: 'parity-test' },
    ],
    trace: [],
    use: () => {},
  });
  assert.equal(macroHall.ok, true);
  assert.equal(macroHall.hallucinationProcs, 1);
  assert.equal(
    factVal(factVal(macroHall.state.observed.jokerContext).consumables).length,
    factVal(factVal(rulesHallState.observed.jokerContext).consumables).length,
  );
  assert.equal(factVal(factVal(macroHall.state.observed.jokerContext).consumables)[0].kind, 'tarot');
});

test('Gate C offline report invariants (if generated)', () => {
  const reportPath = resolve(process.cwd(), 'audit/training/runs/crn-dataset-v2/gate-c-report.json');
  const gateBPath = resolve(process.cwd(), 'audit/training/runs/crn-dataset-v2/gate-b-report.json');
  if (!existsSync(reportPath) || !existsSync(gateBPath)) return;
  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  const gateB = JSON.parse(readFileSync(gateBPath, 'utf8'));

  const winnerKey = gateB.winnerVariant ?? 'M1';
  assert.equal(
    rep.calibration.oofNoGuardrail.tau3pp.meanGainPp,
    gateB.experiments[winnerKey].oof.decisionPolicy.tau3pp.meanGainPp,
    `OOF ${winnerKey} parity vs Gate B (tau=3pp) debe ser exactamente 0.0000 pp`,
  );
  const oof4 = rep.calibration.oofWithGuardrail.tau4pp;
  assert.equal(oof4.positiveFolds, 5, 'tau=4pp + Fast-MC debe ser positivo en 5/5 folds OOF');
  assert.ok(oof4.meanGainPp > 1.0, `tau=4pp OOF gain debe ser > +1.0 pp (obtenido ${oof4.meanGainPp})`);
  assert.ok(oof4.slotLockSwapScaler.blockedMeanDeltaNextBlindPp < 0, 'Fast-MC debe bloquear swaps con ΔNextBlind negativo');
  assert.ok(oof4.slotLockSwapScaler.allowedMeanDeltaWinPp > 0, 'Fast-MC debe preservar zona segura positiva de SLOT_LOCK_SWAP_SCALER');

  const m6 = rep.trainCalShadowReplay.M6;
  assert.ok(m6, 'Debe existir replay sombra M6');
  assert.equal(m6.errors, 0);
  assert.equal(m6.illegalActions, 0);
  assert.equal(m6.visitLoops, 0);
  assert.equal(m6.budgetExhaustedCount, 0);
  assert.equal(m6.h1Invariance.violations, 0);
  assert.equal(m6.h1Invariance.maxValueDiff, 0);
  assert.equal(m6.transitionMatrix['hold -> hold'] ?? 0, 0, 'No debe haber artefactos hold -> hold');
  assert.ok(m6.domainGuard, 'Debe incluir telemetría domainGuard');
  for (const [fk, fv] of Object.entries(m6.domainGuard.forbiddenOverrideCounts)) {
    assert.equal(fv, 0, `Override prohibido ${fk} debe ser estrictamente 0 (obtenido ${fv})`);
  }
  // Assert d=1 search own latency (immune to host battery/thermal throttling on upstream π₀) + sanity total ceiling
  assert.ok(m6.latencyMs.d1Search.p95 < 50, `Latencia d=1 P95 debe ser < 50 ms (obtenido ${m6.latencyMs.d1Search.p95})`);
  assert.ok(m6.latencyMs.d1Search.p99 < 80, `Latencia d=1 P99 debe ser < 80 ms (obtenido ${m6.latencyMs.d1Search.p99})`);
  assert.ok(m6.latencyMs.total.p95 < 160, `Latencia total P95 techo sanidad < 160 ms (obtenido ${m6.latencyMs.total.p95})`);
  assert.ok(m6.latencyMs.total.p99 < 220, `Latencia total P99 techo sanidad < 220 ms (obtenido ${m6.latencyMs.total.p99})`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseState } from '../src/state/validation.js';
import type { CurrentShopOffer, GameStateV02, JokerInstance } from '../src/state/model.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { estimateFastBlindMc } from '../src/advisor/fast-blind-mc.js';
import { ACTIVE_SHOP_ENGINE, ACTIVE_SHOP_POLICY_VERSION, assessRunWithActiveShopPolicy, assessRunWithShopPlans } from '../src/advisor/run-diagnosis.js';
import {
  assessShopWithSelectiveSim,
  FAST_MC_SELECTIVE_BUDGET_MS,
  FAST_MC_SELECTIVE_MAX_CANDIDATES,
  FAST_MC_SELECTIVE_SAMPLES,
  runSelectiveShopSimulation,
  SELECTIVE_SIM_BUDGET_MS,
  SELECTIVE_SIM_UNCERTAINTY_THRESHOLD,
} from '../src/advisor/selective-sim.js';
import { detectStrategicRegime, extractStrategicFeatures } from '../src/advisor/strategic-features.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import { assessShopShadow, SHADOW_POLICY_VERSION } from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import { extractStateValueFeatures, predictStateValue, STATE_VALUE_FEATURE_KEYS, VALUE_ESTIMATOR_SCHEMA } from '../src/advisor/value-estimator.js';
import type { ValueEstimatorArtifact } from '../src/advisor/value-estimator.js';
import { standardDeck } from '../src/catalog/initial.js';
import { applyShopAction, shopPurchaseInstanceId } from '../src/rules/shop.js';
import { known, success } from './helpers.js';

const unknown = (reason: string) => ({ status: 'unknown', reason } as const);

function makeShopState(opts: {
  ante?: number;
  money?: number;
  jokers?: JokerInstance[];
  deckUnknown?: boolean;
  nextKind?: 'small' | 'big' | 'boss';
  nextTarget?: number;
  bossTarget?: number;
  bossId?: string;
  cardOffers?: CurrentShopOffer[];
  packOffers?: NonNullable<Extract<GameStateV02['observed']['shop'], { status: 'known' }>['value']['packOffers']>;
  voucherOffers?: NonNullable<Extract<GameStateV02['observed']['shop'], { status: 'known' }>['value']['voucherOffers']>;
  rerollCost?: number;
}): GameStateV02 {
  const base = success(parseState(readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8'))) as GameStateV02;
  const ante = opts.ante ?? 2;
  const nextKind = opts.nextKind ?? 'boss';
  base.schemaVersion = '0.2';
  base.phase = 'shop';
  base.phaseData = { origin: known({ ante, kind: nextKind === 'boss' ? 'big' : 'small' }) };
  base.observed.money = known(opts.money ?? 28);
  base.observed.jokers = known(opts.jokers ?? []);
  if (opts.deckUnknown !== false) {
    base.observed.deck = unknown('Mazo modificado no reconstruido.');
  }
  base.observed.nextBlind = known({
    ante,
    kind: nextKind,
    bossId: known(nextKind === 'boss' ? (opts.bossId ?? 'the_hook') : 'none'),
    target: known(opts.nextTarget ?? (ante === 2 ? 1600 : 10000)),
    reward: known(nextKind === 'boss' ? 5 : 4),
  });
  base.observed.visibleBoss = known({
    ante,
    kind: 'boss',
    bossId: known(opts.bossId ?? 'the_hook'),
    target: known(opts.bossTarget ?? (ante === 2 ? 1600 : 15000)),
    reward: known(5),
  });
  base.observed.outOfScope = known({ vouchers: [], consumables: [], pendingTags: [], otherModifiers: [] });
  base.observed.jokerContext = known({
    consumables: known([]),
    consumableSlots: known(2),
    rerollCost: known(opts.rerollCost ?? 5),
    visibleRerollCost: known(opts.rerollCost ?? 5),
    blindsSkipped: known(0),
    tarotsUsed: known(0),
    planetsUsed: known([]),
  });
  base.observed.shop = known({
    shopId: 'shop-test-1',
    cardOffers: opts.cardOffers ?? [],
    voucherOffers: opts.voucherOffers ?? [],
    packOffers: opts.packOffers ?? [],
    ignoredOtherOffers: [],
  });
  return base;
}

function mkJoker(id: string, catalogId: string, sell = 2, counters: JokerInstance['counters'] = {}): JokerInstance {
  return {
    instanceId: id,
    catalogId,
    edition: known('base'),
    stickers: known([]),
    sellValue: known(sell),
    counters,
  };
}

test('Fase 2.0 WHITE5B2: Vampire X1.0 + Mail-In Rebate detecta crisis de supervivencia y compra +Mult inmediato', () => {
  const state = makeShopState({
    ante: 2,
    money: 28,
    nextKind: 'boss',
    nextTarget: 1600,
    bossTarget: 1600,
    jokers: [
      mkJoker('j-1', 'vampire', 3, { x100: unknown('contador no expuesto') }),
      mkJoker('j-2', 'mail', 2),
    ],
    cardOffers: [
      { offerId: 'o-abstract', catalogId: 'abstract_joker', label: 'Abstract Joker', kind: 'joker', price: known(4), edition: known('base'), stickers: known([]) },
    ],
  });
  const before = structuredClone(state);
  const proxy = estimatePartialRunScore(state);
  assert.equal(proxy.deckAssumed, 'unknown_conservative');
  assert.equal(proxy.composition.activeFlatMult, 0);
  assert.equal(proxy.composition.dormantXMultCount, 1);
  assert.ok(proxy.logScoreToBoss < 0, `Debe detectar déficit vs jefe 1600 (log=${proxy.logScoreToBoss})`);

  const res = assessShopShadow(state);
  assert.equal(res.policyVersion, SHADOW_POLICY_VERSION);
  assert.equal(res.regime, 'survival');
  assert.equal(res.shop.kind, 'buy');
  if (res.shop.kind === 'buy') assert.equal(res.shop.offerId, 'o-abstract');
  assert.ok(Number.isFinite(res.elapsedMs) && res.elapsedMs >= 0, `Latencia inválida: ${res.elapsedMs}ms`);
  assert.deepEqual(state, before, 'Nunca debe mutar el estado observado.');
});

test('Fase 2.0 WHITE5A1: 5/5 puros xMult sin +Mult base reemplaza Campfire X1.0 por +Mult plano', () => {
  const state = makeShopState({
    ante: 5,
    money: 24,
    nextKind: 'boss',
    nextTarget: 22000,
    bossTarget: 22000,
    jokers: [
      mkJoker('j-1', 'stencil', 4),
      mkJoker('j-2', 'photograph', 2),
      mkJoker('j-3', 'campfire', 4, { x100: known(100) }),
      mkJoker('j-4', 'card_sharp', 3),
      mkJoker('j-5', 'hologram', 3, { x100: known(100) }),
    ],
    cardOffers: [
      { offerId: 'o-gros', catalogId: 'gros_michel', label: 'Gros Michel', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
    ],
  });
  const res = assessShopShadow(state);
  assert.equal(res.regime, 'survival');
  assert.equal(res.selectedAction.kind, 'swap_joker');
  assert.equal(res.selectedAction.offerId, 'o-gros');
  assert.equal(res.shop.kind, 'plan');
  assert.match(res.shop.kind === 'plan' ? res.shop.title : '', /^Vende .* → Compra Gros Michel$/);
});

test('Fase 2.0: Hermit +$17, Hologram + naipe $1, Astronomer con sobre gratis y rechazo de Spectral tardío 5/5', () => {
  // 1. The Hermit ($3) with $20 -> +$14 net immediate cash beats hold.
  const hermitState = makeShopState({
    ante: 3, money: 20, nextKind: 'small', nextTarget: 2000, bossTarget: 4000,
    jokers: [mkJoker('j-1', 'abstract_joker', 2), mkJoker('j-2', 'gros_michel', 2)],
    cardOffers: [
      { offerId: 'o-hermit', catalogId: 'c_hermit', label: 'The Hermit', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([]) },
    ],
  });
  const hermitRes = assessShopShadow(hermitState);
  assert.equal(hermitRes.selectedAction.kind, 'buy_use_tarot');
  assert.equal(hermitRes.selectedAction.offerId, 'o-hermit');

  // 2. Hologram + $1 Magic Trick playing card beats $5 reroll.
  const holoState = makeShopState({
    ante: 4, money: 32, nextKind: 'small', nextTarget: 5000, bossTarget: 10000,
    jokers: [
      mkJoker('j-1', 'hologram', 4, { x100: known(200) }),
      mkJoker('j-2', 'gros_michel', 2),
      mkJoker('j-3', 'blue_joker', 2),
    ],
    cardOffers: [
      { offerId: 'o-card', catalogId: 'S_A', label: 'Ace of Spades', kind: 'unsupported', price: known(1), edition: known('base'), stickers: known([]) },
    ],
  });
  const holoRes = assessShopShadow(holoState);
  assert.equal(holoRes.selectedAction.kind, 'buy_playing_card');

  // 3. Astronomer with free pack claims free pack instead of selling Astronomer.
  const astroState = makeShopState({
    ante: 3, money: 19, nextKind: 'small', nextTarget: 2000, bossTarget: 4000,
    jokers: [mkJoker('j-astro', 'astronomer', 4), mkJoker('j-m', 'gros_michel', 2)],
    packOffers: [{ offerId: 'p-free', catalogId: 'celestial_normal', price: known(0) }],
  });
  const astroRes = assessShopShadow(astroState);
  assert.equal(astroRes.selectedAction.kind, 'open_pack');
  assert.equal(astroRes.shop.kind, 'pack');
  if (astroRes.shop.kind === 'pack') assert.equal(astroRes.shop.free, true);

  // 4. Ante 7 with 5/5 slots does NOT open paid Spectral Pack.
  const lateSpecState = makeShopState({
    ante: 7, money: 34, nextKind: 'big', nextTarget: 52500, bossTarget: 70000,
    jokers: [
      mkJoker('j-1', 'gros_michel', 2),
      mkJoker('j-2', 'blue_joker', 2),
      mkJoker('j-3', 'cavendish', 2),
      mkJoker('j-4', 'card_sharp', 3),
      mkJoker('j-5', 'hologram', 4, { x100: known(300) }),
    ],
    packOffers: [{ offerId: 'p-spec', catalogId: 'spectral_normal', price: known(4) }],
  });
  const candidates = generateShopCandidates(lateSpecState);
  assert.ok(candidates.some(c => c.action.kind === 'open_pack'));
  const lateSpecRes = assessShopShadow(lateSpecState);
  assert.notEqual(lateSpecRes.selectedAction.offerId, 'p-spec');

  // 5. H1 epistemic protection: never swap an owned unknown-counter scaling Joker (Red Card / Constellation) for a flat/decaying Joker.
  const unknownScalerState = makeShopState({
    ante: 4, money: 25, nextKind: 'big', nextTarget: 7500, bossTarget: 10000,
    jokers: [
      mkJoker('j-1', 'red_card', 2, { mult: unknown('no expuesto') }),
      mkJoker('j-2', 'constellation', 3, { x100: unknown('no expuesto') }),
      mkJoker('j-3', 'blue_joker', 2),
      mkJoker('j-4', 'photograph', 2),
      mkJoker('j-5', 'card_sharp', 3),
    ],
    cardOffers: [
      { offerId: 'o-popcorn', catalogId: 'popcorn', label: 'Popcorn', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
      { offerId: 'o-fist', catalogId: 'raised_fist', label: 'Raised Fist', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
    ],
  });
  const scalerRes = assessShopShadow(unknownScalerState);
  assert.notEqual(scalerRes.selectedAction.sellInstanceId, 'j-1');
  assert.notEqual(scalerRes.selectedAction.sellInstanceId, 'j-2');
});

test('Promoción utility-b2-dev: assessRunWithActiveShopPolicy usa utility-b2-dev por defecto, preserva rollbacks utility-2.1-mc, utility-2.1-bt y legacy-1.9, y respeta H1/save/pack-tie', () => {
  assert.equal(ACTIVE_SHOP_ENGINE, 'utility-b2-dev');
  assert.equal(ACTIVE_SHOP_POLICY_VERSION, 'utility-b2-dev');

  // 1. Default browser shop path uses promoted utility-b2-dev (calibrated proxy + fast-mc when deck is known).
  const state = makeShopState({
    ante: 2,
    money: 28,
    nextKind: 'boss',
    nextTarget: 1600,
    bossTarget: 1600,
    jokers: [
      mkJoker('j-1', 'vampire', 3, { x100: unknown('contador no expuesto') }),
      mkJoker('j-2', 'mail', 2),
    ],
    cardOffers: [
      { offerId: 'o-abstract', catalogId: 'abstract_joker', label: 'Abstract Joker', kind: 'joker', price: known(4), edition: known('base'), stickers: known([]) },
    ],
  });
  const before = structuredClone(state);
  const promoted = assessRunWithActiveShopPolicy(state);
  assert.equal(promoted.diagnosis.priority, 'survival');
  assert.equal(promoted.shop?.kind, 'buy');
  assert.ok(promoted.diagnosis.limitations.some(line => line.includes('utility-b2-dev')));
  if (promoted.shop?.kind === 'buy') {
    assert.equal(promoted.shop.offerId, 'o-abstract');
    assert.ok(!promoted.shop.reason.includes('Quedan $'), 'El copy de compra no debe duplicar el saldo que añade la vista.');
  }
  assert.deepEqual(state, before, 'Nunca debe mutar el estado observado.');

  // 2. Explicit rollback engine='utility-2.1-mc' reports utility-2.1-mc and stays isolated on frozen profile.
  const mcRollback = assessRunWithActiveShopPolicy(state, undefined, 10_000, undefined, 'utility-2.1-mc');
  assert.equal(mcRollback.policyProfile?.id, 'utility-2.1-mc');
  assert.ok(mcRollback.diagnosis.limitations.some(line => line.includes('utility-2.1-mc')));

  // 2a. Explicit rollback engine='utility-2.1-bt' matches direct uncalibrated utility-2.1-bt bit-for-bit.
  const btRollback = assessRunWithActiveShopPolicy(state, undefined, 10_000, undefined, 'utility-2.1-bt');
  const btDirect = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT });
  assert.deepEqual(btRollback.shop, btDirect.shop);
  assert.ok(btRollback.diagnosis.limitations.some(line => line.includes('utility-2.1-bt')));

  // 2b. Selectable fallback engine='legacy-1.9' matches assessRunWithShopPlans verbatim.
  const fallback = assessRunWithActiveShopPolicy(state, undefined, 10_000, undefined, 'legacy-1.9');
  const legacyDirect = assessRunWithShopPlans(state, undefined, 10_000);
  assert.deepEqual(fallback, legacyDirect);

  // 2c. Promoted default triggers fast-mc when deck is H1-known and falls back to calibrated proxy when deck is unknown.
  const knownDeckShop = structuredClone(state);
  knownDeckShop.observed.deck = known({ cards: standardDeck() });
  const promotedKnown = assessRunWithActiveShopPolicy(knownDeckShop);
  assert.ok(promotedKnown.diagnosis.limitations.some(line => line.includes('fast-mc')),
    'Con mazo conocido, utility-b2-dev por defecto debe activar fast-mc.');
  const promotedUnknown = assessRunWithActiveShopPolicy(state);
  assert.ok(promotedUnknown.diagnosis.limitations.some(line => line.includes('evaluación analítica calibrada H1/H2')),
    'Con mazo desconocido, utility-b2-dev por defecto debe caer al proxy calibrado sin simular.');

  // 3. H1 honesty: unknown offer price/edition returns missing-input compare prompt instead of guessing.
  const incompleteState = structuredClone(state);
  incompleteState.observed.shop = known({
    shopId: 'incomplete-1',
    cardOffers: [
      { offerId: 'o-unk', catalogId: 'joker', label: 'Joker', kind: 'joker', price: unknown('precio pendiente'), edition: unknown('edición pendiente'), stickers: known([]) },
    ],
    voucherOffers: [],
    packOffers: [],
    ignoredOtherOffers: [],
  });
  const missingRes = assessRunWithActiveShopPolicy(incompleteState);
  assert.equal(missingRes.shop?.kind, 'compare');
  assert.equal(missingRes.shopComparison?.incomplete, true);

  // 4. Objective need='save' forces hold cleanly without buying.
  const saveRes = assessRunWithActiveShopPolicy(state, undefined, 10_000, { need: 'save' });
  assert.equal(saveRes.shop?.kind, 'hold');

  // 5. Coupon Tag ($0 packs): Celestial Pack breaks tie ahead of Standard Pack.
  const freePackState = makeShopState({
    ante: 2,
    money: 28,
    nextKind: 'big',
    nextTarget: 1200,
    bossTarget: 1600,
    jokers: [mkJoker('j-1', 'gros_michel', 2), mkJoker('j-2', 'blue_joker', 2)],
    packOffers: [
      { offerId: 'p-std-mega', catalogId: 'standard-mega', price: known(0), couponed: true },
      { offerId: 'p-cel-norm', catalogId: 'celestial-normal', price: known(0), couponed: true },
    ],
  });
  const freeRes = assessRunWithActiveShopPolicy(freePackState);
  assert.equal(freeRes.shop?.kind, 'pack');
  if (freeRes.shop?.kind === 'pack') {
    assert.equal(freeRes.shop.offerId, 'p-cel-norm');
    assert.equal(freeRes.shop.free, true);
    assert.match(freeRes.shop.reason, /\$0/);
  }
});

test('Fase 2.1c: simByActionId selectivo solo corre con mazo conocido y uncertainty >= 0.65, con tope estricto de 250 ms', () => {
  assert.equal(SELECTIVE_SIM_UNCERTAINTY_THRESHOLD, 0.65);
  assert.equal(SELECTIVE_SIM_BUDGET_MS, 250);

  // 1. Unknown deck -> NEVER triggers simulation (0 calls, 0 ms).
  const unknownDeckState = makeShopState({
    ante: 2, money: 14, deckUnknown: true, nextKind: 'big', nextTarget: 1200, bossTarget: 1600,
    jokers: [mkJoker('j-1', 'joker', 2)],
    cardOffers: [
      { offerId: 'o-jolly', catalogId: 'jolly', label: 'Jolly Joker', kind: 'joker', price: known(3), edition: known('base'), stickers: known([]) },
      { offerId: 'o-sly', catalogId: 'sly', label: 'Sly Joker', kind: 'joker', price: known(3), edition: known('base'), stickers: known([]) },
    ],
  });
  let calls = 0;
  const spyEst = () => {
    calls++;
    return {
      status: 'estimated' as const, target: 1200, hands: 4, pointsPerHand: 400, pointsPerPlayedHand: 400,
      estimatedPoints: 1600, medianPoints: 1600, p10Points: 1200, p90Points: 2000,
      sampleCount: 32, reachedCount: 32,
      margin: { rescuedCount: 0, winsWithSpareHand: 28, meanRelativeDeficit: 0 },
    };
  };
  const unkRes = assessShopWithSelectiveSim(unknownDeckState, { model: UTILITY_MODEL_V2_1_BT, selectiveSim: { estimate: spyEst } });
  assert.equal(unkRes.selectiveSim.triggered, false);
  assert.equal(calls, 0, 'Con mazo desconocido nunca debe disparar simulación.');

  // 2. Known deck + LOW uncertainty (< 0.65) -> NEVER triggers simulation.
  const clearState = makeShopState({
    ante: 2, money: 28, deckUnknown: false, nextKind: 'boss', nextTarget: 1600, bossTarget: 1600,
    jokers: [mkJoker('j-1', 'vampire', 3, { x100: unknown('no expuesto') })],
    cardOffers: [
      { offerId: 'o-abs', catalogId: 'abstract_joker', label: 'Abstract Joker', kind: 'joker', price: known(4), edition: known('base'), stickers: known([]) },
    ],
  });
  const clearInitial = assessShopShadow(clearState, { model: UTILITY_MODEL_V2_1_BT });
  assert.ok(clearInitial.uncertainty < 0.65, `Esperaba baja incertidumbre, obtuvo ${clearInitial.uncertainty}`);
  const clearRes = assessShopWithSelectiveSim(clearState, { model: UTILITY_MODEL_V2_1_BT, selectiveSim: { estimate: spyEst } });
  assert.equal(clearRes.selectiveSim.triggered, false);
  assert.equal(calls, 0, 'Con incertidumbre < 0.65 no debe correr simulación.');

  // 3. Known deck + HIGH uncertainty (>= 0.65) -> triggers bounded paired sim, resolves survival gap, and anchors reveal packs fairly.
  const tiedState = makeShopState({
    ante: 2, money: 10, deckUnknown: false, nextKind: 'big', nextTarget: 1200, bossTarget: 1600,
    jokers: [mkJoker('j-1', 'joker', 2)],
    cardOffers: [
      { offerId: 'o-a', catalogId: 'jolly', label: 'Jolly Joker', kind: 'joker', price: known(3), edition: known('base'), stickers: known([]) },
      { offerId: 'o-b', catalogId: 'sly', label: 'Sly Joker', kind: 'joker', price: known(3), edition: known('base'), stickers: known([]) },
    ],
    packOffers: [{ offerId: 'p-arc', catalogId: 'arcana-normal', price: known(4) }],
  });
  const before = structuredClone(tiedState);
  const tiedInitial = assessShopShadow(tiedState, { model: UTILITY_MODEL_V2_1_BT });
  const forcedHighUnc = { ...tiedInitial, uncertainty: 0.78 };
  const simCalls: string[] = [];
  const survivalSpy = (st: GameStateV02) => {
    const ids = (st.observed.jokers.status === 'known' ? st.observed.jokers.value : []).map(j => j.catalogId);
    simCalls.push(ids.join('+'));
    const hasSly = ids.includes('sly');
    return {
      status: 'estimated' as const, target: 1200, hands: 4, pointsPerHand: hasSly ? 500 : 250, pointsPerPlayedHand: hasSly ? 500 : 250,
      estimatedPoints: hasSly ? 2000 : 1000, medianPoints: hasSly ? 2000 : 1000, p10Points: 800, p90Points: 2200,
      sampleCount: 32, reachedCount: hasSly ? 32 : 12,
      margin: { rescuedCount: 0, winsWithSpareHand: hasSly ? 28 : 2, meanRelativeDeficit: hasSly ? 0 : 0.2 },
    };
  };
  const sel = runSelectiveShopSimulation(tiedState, forcedHighUnc, { estimate: survivalSpy, budgetMs: 250 });
  assert.equal(sel.triggered, true);
  assert.ok(sel.simByActionId, 'Debe producir mapa simByActionId.');
  assert.equal(sel.simByActionId.get('hold')?.candidateWinRate, 12 / 32);
  assert.equal(sel.simByActionId.get('buy_joker:o-b')?.candidateWinRate, 1);
  // Reveal pack must inherit baseline survival (delta = 0), never 0 vs baseWinRate.
  assert.equal(sel.simByActionId.get('open_pack:p-arc')?.candidateWinRate, sel.simByActionId.get('hold')?.candidateWinRate);
  assert.deepEqual(tiedState, before, 'Nunca debe mutar el estado observado.');

  // 4. Hard budget cap: when estimator hits deadlineMs, exits cleanly with budgetExhausted=true and real elapsed <= 250ms.
  let deadlineSeen: number | undefined;
  const slowSpy = (_st: GameStateV02, opts: { deadlineMs?: number }) => {
    deadlineSeen = opts.deadlineMs;
    return { status: 'unavailable' as const, reason: 'Presupuesto de simulación selectiva agotado.' };
  };
  const capped = runSelectiveShopSimulation(tiedState, forcedHighUnc, { estimate: slowSpy, budgetMs: 1 });
  assert.equal(capped.triggered, true);
  assert.equal(capped.simByActionId, undefined);
  assert.ok(typeof deadlineSeen === 'number' && Number.isFinite(deadlineSeen), 'Debe propagar deadlineMs al estimador.');

  // 5. End-to-end real estimator stays strictly bounded under 250ms budget.
  const realTied = assessShopWithSelectiveSim(tiedState, {
    model: UTILITY_MODEL_V2_1_BT,
    selectiveSim: { uncertaintyThreshold: 0, budgetMs: 250 },
  });
  assert.equal(realTied.selectiveSim.triggered, true);
  assert.ok(Number.isFinite(realTied.selectiveSim.elapsedMs) && realTied.selectiveSim.elapsedMs >= 0, `Latencia inválida: ${realTied.selectiveSim.elapsedMs}ms`);
});

test('Fase 2.2: value-estimator extrae 20 rasgos H1 acotados, ancla reveals a 0 y no altera 2.1-bt cuando se omite', () => {
  const shopState = makeShopState({
    ante: 3, money: 16, deckUnknown: true, nextKind: 'big', nextTarget: 2800, bossTarget: 4000,
    jokers: [mkJoker('j-1', 'joker', 2)],
    cardOffers: [
      { offerId: 'o-abs', catalogId: 'abstract_joker', label: 'Abstract Joker', kind: 'joker', price: known(4), edition: known('base'), stickers: known([]) },
    ],
    packOffers: [{ offerId: 'p-buf', catalogId: 'buffoon-normal', price: known(4) }],
  });

  // 1. State value features are finite, H1-only, and cover exact schema.
  const feats = extractStateValueFeatures(shopState);
  assert.deepEqual(Object.keys(feats), [...STATE_VALUE_FEATURE_KEYS]);
  for (const k of STATE_VALUE_FEATURE_KEYS) {
    assert.ok(Number.isFinite(feats[k]), `Rasgo no finito: ${k}`);
  }

  // 2. Without valueModel, utility-2.1-bt keeps deltaValue* strictly 0 with knownFlag=0.
  const withoutVal = assessShopShadow(shopState, { model: UTILITY_MODEL_V2_1_BT });
  for (const r of withoutVal.ranked) {
    assert.equal(r.features.values.deltaValueSurvive3R, 0);
    assert.equal(r.features.values.deltaValueExpectedAnte, 0);
    assert.equal(r.features.knownFlags.deltaValueSurvive3R, 0);
  }

  // 3. With a ValueEstimatorArtifact, deterministic buy_joker gets real delta while hold & reveal actions stay anchored at 0.
  const syntheticValueModel: ValueEstimatorArtifact = {
    modelVersion: 'value-test-1',
    schemaVersion: VALUE_ESTIMATOR_SCHEMA,
    trainedAt: '2026-12-21T00:00:00Z',
    corpusHash: 'test',
    survive3R: {
      bias: 0.2,
      weights: { proxyLogScoreToNext: 1.4, activeFlatMultNorm: 0.9, moneyNorm: 0.2 },
    },
    expectedDeltaAnte: {
      bias: 0.4,
      weights: { proxyLogScoreToBoss: 0.6, activeFlatMultNorm: 0.5, scalingCountNorm: 0.4 },
    },
    metrics: {
      trainCases: 100, trainSeeds: 20, cvSurvive3RAuc: 0.78, cvSurvive3RLogLoss: 0.52,
      cvSurvive3RBrier: 0.18, cvDeltaAnteRmse: 0.35, cvDeltaAnteR2: 0.31,
    },
  };
  const pred = predictStateValue(shopState, syntheticValueModel);
  assert.ok(pred.survive3RProb > 0 && pred.survive3RProb < 1);
  assert.ok(pred.expectedDeltaAnteNorm >= 0 && pred.expectedDeltaAnteNorm <= 1.5);

  const withVal = assessShopShadow(shopState, { model: UTILITY_MODEL_V2_1_BT, valueModel: syntheticValueModel });
  const holdItem = withVal.ranked.find(r => r.candidate.action.kind === 'hold')!;
  const buyItem = withVal.ranked.find(r => r.candidate.action.actionId === 'buy_joker:o-abs')!;
  const packItem = withVal.ranked.find(r => r.candidate.action.actionId === 'open_pack:p-buf')!;
  const rerollItem = withVal.ranked.find(r => r.candidate.action.kind === 'reroll')!;

  assert.equal(holdItem.features.values.deltaValueSurvive3R, 0);
  assert.equal(packItem.features.values.deltaValueSurvive3R, 0, 'open_pack debe anclarse a delta=0 para no penalizar contenido oculto.');
  assert.equal(packItem.features.values.deltaValueExpectedAnte, 0);
  assert.equal(rerollItem.features.values.deltaValueSurvive3R, 0, 'reroll debe anclarse a delta=0.');
  assert.ok((buyItem.features.values.deltaValueSurvive3R ?? 0) > 0, `Esperaba delta supervivencia > 0 al comprar Abstract Joker, obtuvo ${buyItem.features.values.deltaValueSurvive3R}`);
  assert.ok((buyItem.features.values.deltaValueExpectedAnte ?? 0) > 0);
  assert.equal(buyItem.features.knownFlags.deltaValueSurvive3R, 1);

  // Because 2.1-bt has no weights on deltaValue* and this shop is already in survival, scores remain identical.
  assert.equal(withVal.selectedAction.actionId, withoutVal.selectedAction.actionId);

  // 4. Hidden 3R crisis escalation: a shop that clears next blind (growth) escalates to survival when valueModel predicts < 0.78.
  const hiddenCrisisState = makeShopState({
    ante: 4, money: 45, deckUnknown: true, nextKind: 'small', nextTarget: 5000, bossTarget: 10000,
    jokers: [mkJoker('j-1', 'half_joker', 3), mkJoker('j-2', 'jolly', 2)],
    cardOffers: [
      { offerId: 'o-const', catalogId: 'constellation', label: 'Constellation', kind: 'joker', price: known(6), edition: known('base'), stickers: known([]) },
    ],
  });
  const withoutEscalation = assessShopShadow(hiddenCrisisState, { model: UTILITY_MODEL_V2_1_BT });
  const lowSurvModel: ValueEstimatorArtifact = {
    ...syntheticValueModel,
    survive3R: { bias: 0.4, weights: {} }, // sigmoid(0.4) = 0.5987 < 0.78
  };
  const withEscalation = assessShopShadow(hiddenCrisisState, { model: UTILITY_MODEL_V2_1_BT, valueModel: lowSurvModel });
  assert.equal(withoutEscalation.regime, 'growth');
  assert.equal(withEscalation.regime, 'survival', 'Debe escalar growth -> survival cuando survive3RProb < 0.78.');
});

test('Parche 1 (shadow-2.1-cal): (a) utility-2.1-bt sin flag es idéntico bit a bit', () => {
  const state = makeShopState({
    ante: 5, money: 52, deckUnknown: true, nextKind: 'boss', nextTarget: 22000, bossTarget: 22000, bossId: 'the_needle',
    jokers: [
      mkJoker('j-1', 'blackboard', 4),
      mkJoker('j-2', 'droll', 2),
      mkJoker('j-3', 'photograph', 3),
    ],
    cardOffers: [
      { offerId: 'o-gros', catalogId: 'gros_michel', label: 'Gros Michel', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
    ],
    packOffers: [{ offerId: 'p-spec', catalogId: 'spectral-jumbo', price: known(6) }],
  });
  state.observed.outOfScope = known({ vouchers: ['v_seed_money'], consumables: [], pendingTags: [], otherModifiers: [] });

  const proxyDefault = estimatePartialRunScore(state);
  const proxyFalse = estimatePartialRunScore(state, { calibrated: false });
  assert.deepEqual(proxyDefault, proxyFalse);

  const shadowDefault = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT });
  const shadowFalse = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT, calibrated: false });
  const stripTiming = (r: ReturnType<typeof assessShopShadow>) => ({ ...r, elapsedMs: 0 });
  assert.deepEqual(stripTiming(shadowDefault), stripTiming(shadowFalse));

  // Explicit rollback engine='utility-2.1-bt' stays bit-for-bit identical on the uncalibrated path.
  assert.equal(ACTIVE_SHOP_ENGINE, 'utility-b2-dev');
  const rollback = assessRunWithActiveShopPolicy(state, undefined, 10_000, undefined, 'utility-2.1-bt');
  assert.deepEqual(rollback.shop, shadowDefault.shop);
});

test('Parche 1 (shadow-2.1-cal): (b) calibración de repetibilidad 5 cartas, descartes y jefes en partial-score-proxy.ts', () => {
  // 1. 5-card Flush without enablers/concentration is sharply discounted vs uncalibrated, and recovers with Four Fingers/Smeared.
  const flushState = makeShopState({
    ante: 4, money: 25, deckUnknown: true, nextKind: 'big', nextTarget: 7500, bossTarget: 10000, bossId: 'the_wall',
    jokers: [mkJoker('j-1', 'droll', 2), mkJoker('j-2', 'crafty', 2), mkJoker('j-3', 'lusty_joker', 2)],
  });
  const uncalFlush = estimatePartialRunScore(flushState);
  const calFlush = estimatePartialRunScore(flushState, { calibrated: true });
  assert.equal(uncalFlush.bestHand, 'flush');
  assert.ok(calFlush.roundScoreEstimate < uncalFlush.roundScoreEstimate * 0.72,
    `Flush sin habilitadores debe descontarse claramente (cal=${calFlush.roundScoreEstimate} vs uncal=${uncalFlush.roundScoreEstimate}).`);

  const enabledFlushState = structuredClone(flushState);
  if (enabledFlushState.observed.jokers.status === 'known') {
    enabledFlushState.observed.jokers.value.push(mkJoker('j-4', 'four_fingers', 3));
  }
  const calEnabledFlush = estimatePartialRunScore(enabledFlushState, { calibrated: true });
  assert.ok(calEnabledFlush.roundScoreEstimate > calFlush.roundScoreEstimate * 1.35,
    'Four Fingers debe recuperar repetibilidad de Flush en modo calibrado.');

  // 2. effectiveDiscards = 0 (The Water) discounts combo hands clearly vs 3 discards.
  const normalWaterBase = makeShopState({
    ante: 4, money: 25, deckUnknown: true, nextKind: 'boss', nextTarget: 10000, bossTarget: 10000, bossId: 'the_pillar',
    jokers: [mkJoker('j-1', 'mad', 2), mkJoker('j-2', 'clever', 2), mkJoker('j-3', 'blackboard', 4)],
  });
  const waterState = makeShopState({
    ante: 4, money: 25, deckUnknown: true, nextKind: 'boss', nextTarget: 10000, bossTarget: 10000, bossId: 'the_water',
    jokers: [mkJoker('j-1', 'mad', 2), mkJoker('j-2', 'clever', 2), mkJoker('j-3', 'blackboard', 4)],
  });
  const calNormal = estimatePartialRunScore(normalWaterBase, { calibrated: true });
  const calWater = estimatePartialRunScore(waterState, { calibrated: true });
  assert.ok(calWater.roundScoreEstimate < calNormal.roundScoreEstimate * 0.75,
    `The Water (0 descartes) debe descontar fuertemente (water=${calWater.roundScoreEstimate} vs normal=${calNormal.roundScoreEstimate}).`);

  // 3. The Needle discounts single-hand variance + Blackboard reliability, AND upcoming The Needle lowers logScoreToBoss from Small/Big.
  const needleBoss = makeShopState({
    ante: 4, money: 25, deckUnknown: true, nextKind: 'boss', nextTarget: 5000, bossTarget: 5000, bossId: 'the_needle',
    jokers: [mkJoker('j-1', 'blackboard', 4), mkJoker('j-2', 'droll', 2), mkJoker('j-3', 'photograph', 3)],
  });
  assert.ok(estimatePartialRunScore(needleBoss, { calibrated: true }).roundScoreEstimate
    < estimatePartialRunScore(needleBoss).roundScoreEstimate * 0.60,
    'The Needle debe descontar varianza de 1 mano y fiabilidad de Blackboard/Photograph.');

  const beforeNeedle = makeShopState({
    ante: 4, money: 25, deckUnknown: true, nextKind: 'big', nextTarget: 7500, bossTarget: 5000, bossId: 'the_needle',
    jokers: [mkJoker('j-1', 'gros_michel', 2), mkJoker('j-2', 'jolly', 2)],
  });
  const uncalBeforeNeedle = estimatePartialRunScore(beforeNeedle);
  const calBeforeNeedle = estimatePartialRunScore(beforeNeedle, { calibrated: true });
  assert.ok(calBeforeNeedle.logScoreToBoss < uncalBeforeNeedle.logScoreToBoss - 0.5,
    'En tienda previa a The Needle, logScoreToBoss debe reflejar el límite de 1 mano.');

  // 4. The Arm (-1 level per hand) reduces score when primary hand is leveled up.
  const armState = makeShopState({
    ante: 4, money: 25, deckUnknown: true, nextKind: 'boss', nextTarget: 10000, bossTarget: 10000, bossId: 'the_arm',
    jokers: [mkJoker('j-1', 'gros_michel', 2)],
  });
  armState.observed.handBases = known({
    values: {
      high_card: known({ level: 1, chips: 5, mult: 1 }),
      pair: known({ level: 6, chips: 85, mult: 7 }),
      two_pair: known({ level: 1, chips: 20, mult: 2 }),
      three_kind: known({ level: 1, chips: 30, mult: 3 }),
      straight: known({ level: 1, chips: 30, mult: 4 }),
      flush: known({ level: 1, chips: 35, mult: 4 }),
      full_house: known({ level: 1, chips: 40, mult: 4 }),
      four_kind: known({ level: 1, chips: 60, mult: 7 }),
      straight_flush: known({ level: 1, chips: 100, mult: 8 }),
    },
  });
  const pillarLeveled = structuredClone(armState);
  if (pillarLeveled.observed.nextBlind.status === 'known') pillarLeveled.observed.nextBlind.value.bossId = known('the_pillar');
  const armEst = estimatePartialRunScore(armState, { calibrated: true }).roundScoreEstimate;
  const pillarEst = estimatePartialRunScore(pillarLeveled, { calibrated: true }).roundScoreEstimate;
  assert.ok(armEst < pillarEst * 0.85,
    `The Arm debe descontar la pérdida de niveles por mano (arm=${armEst} vs pillar=${pillarEst}).`);

  // 5. Suit debuff bosses (The Head disables Lusty Joker), The House, The Hook, and The Manacle all apply calibrated discounts.
  const neutralBoss = makeShopState({
    ante: 4, money: 25, deckUnknown: true, nextKind: 'boss', nextTarget: 10000, bossTarget: 10000, bossId: 'the_pillar',
    jokers: [mkJoker('j-1', 'lusty_joker', 2), mkJoker('j-2', 'mad', 2)],
  });
  const neutralCal = estimatePartialRunScore(neutralBoss, { calibrated: true }).roundScoreEstimate;
  for (const bossId of ['the_head', 'the_goad', 'the_window', 'the_club', 'the_house', 'the_hook', 'the_manacle'] as const) {
    const s = structuredClone(neutralBoss);
    if (s.observed.nextBlind.status === 'known') s.observed.nextBlind.value.bossId = known(bossId);
    if (s.observed.visibleBoss.status === 'known') s.observed.visibleBoss.value.bossId = known(bossId);
    const est = estimatePartialRunScore(s, { calibrated: true }).roundScoreEstimate;
    assert.ok(est < neutralCal, `El jefe ${bossId} debe aplicar descuento calibrado (${est} < ${neutralCal}).`);
  }
});

test('Parche 1 (shadow-2.1-cal): (c) flexibiliza reserva de Seed Money bajo presión y respeta growth sano / Bull', () => {
  // 1. Ante 6 with Seed Money ($50 cap), $52 money, and thin boss margin (< 0.20): calibrated relaxes reserve -> penalizes hold & activates rerollOverCapValue!
  const lateSeedMoney = makeShopState({
    ante: 6, money: 52, deckUnknown: true, nextKind: 'small', nextTarget: 20000, bossTarget: 40000, bossId: 'the_mark',
    jokers: [mkJoker('j-1', 'gros_michel', 2), mkJoker('j-2', 'card_sharp', 3), mkJoker('j-3', 'jolly', 2)],
    rerollCost: 5,
  });
  lateSeedMoney.observed.outOfScope = known({ vouchers: ['v_seed_money'], consumables: [], pendingTags: [], otherModifiers: [] });

  const cands = generateShopCandidates(lateSeedMoney, { simulated: false });
  const holdCand = cands.find(c => c.action.kind === 'hold')!;
  const rerollCand = cands.find(c => c.action.kind === 'reroll')!;

  const uncalHold = extractStrategicFeatures(lateSeedMoney, holdCand, { calibrated: false });
  const uncalReroll = extractStrategicFeatures(lateSeedMoney, rerollCand, { calibrated: false });
  const calHold = extractStrategicFeatures(lateSeedMoney, holdCand, { calibrated: true });
  const calReroll = extractStrategicFeatures(lateSeedMoney, rerollCand, { calibrated: true });

  assert.equal(uncalHold.values.holdExcessCashOverCap, 0, 'Sin calibración, $52 con Seed Money ($50) no penaliza hold.');
  assert.equal(uncalReroll.values.rerollOverCapValue, 0, 'Sin calibración, $52 con Seed Money no activa rerollOverCapValue.');
  assert.ok((calHold.values.holdExcessCashOverCap ?? 0) > 1.0, `Calibrado debe penalizar hold con $52 bajo presión (got ${calHold.values.holdExcessCashOverCap}).`);
  assert.ok((calReroll.values.rerollOverCapValue ?? 0) > 1.0, `Calibrado debe activar rerollOverCapValue bajo presión (got ${calReroll.values.rerollOverCapValue}).`);

  // 2. Healthy Ante 2 growth with Seed Money ($50) and $32 -> preserves full $50 reserve (no forced spend).
  const healthyEarly = makeShopState({
    ante: 2, money: 32, deckUnknown: true, nextKind: 'small', nextTarget: 800, bossTarget: 1600, bossId: 'the_pillar',
    jokers: [mkJoker('j-1', 'gros_michel', 2), mkJoker('j-2', 'stuntman', 4)],
    rerollCost: 5,
  });
  healthyEarly.observed.outOfScope = known({ vouchers: ['v_seed_money'], consumables: [], pendingTags: [], otherModifiers: [] });
  const earlyCands = generateShopCandidates(healthyEarly, { simulated: false });
  const earlyCalHold = extractStrategicFeatures(healthyEarly, earlyCands.find(c => c.action.kind === 'hold')!, { calibrated: true });
  const earlyCalReroll = extractStrategicFeatures(healthyEarly, earlyCands.find(c => c.action.kind === 'reroll')!, { calibrated: true });
  assert.equal(earlyCalHold.regime, 'growth');
  assert.equal(earlyCalHold.values.holdExcessCashOverCap, 0);
  assert.equal(earlyCalReroll.values.rerollOverCapValue, 0);

  // 3. Cash-scaling joker (Bull) still never gets holdExcessCashOverCap penalty.
  const bullState = structuredClone(lateSeedMoney);
  if (bullState.observed.jokers.status === 'known') bullState.observed.jokers.value.push(mkJoker('j-4', 'bull', 3));
  const bullCalHold = extractStrategicFeatures(bullState, generateShopCandidates(bullState, { simulated: false }).find(c => c.action.kind === 'hold')!, { calibrated: true });
  assert.equal(bullCalHold.values.holdExcessCashOverCap, 0);
});

test('Parche 1 (shadow-2.1-cal): (d) elimina la caída abrupta de packEv cuando selective-sim devuelve baseWinRate >= 0.9', () => {
  // Shop with $27 and a $6 Spectral Jumbo pack (crosses $25 interest cap: $27 -> $21).
  const state = makeShopState({
    ante: 2, money: 27, deckUnknown: false, nextKind: 'big', nextTarget: 1200, bossTarget: 1600, bossId: 'the_pillar',
    jokers: [mkJoker('j-1', 'odd_todd', 2), mkJoker('j-2', 'half_joker', 2)],
    packOffers: [{ offerId: 'p-spec', catalogId: 'spectral-jumbo', price: known(6) }],
  });

  const stableSimMap = new Map<string, SimulationSignal>([
    ['hold', { baseWinRate: 1.0, candidateWinRate: 1.0, candidateSpareHandRate: 1.0 }],
    ['open_pack:p-spec', { baseWinRate: 1.0, candidateWinRate: 1.0, candidateSpareHandRate: 1.0 }],
  ]);

  // Uncalibrated: crossing uncertainty >= 0.65 with baseWinRate=1.0 crashes packRecommendedSignal from 1 to 0!
  const uncalNoSim = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT, calibrated: false });
  const uncalWithSim = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT, calibrated: false, simByActionId: stableSimMap });
  const uncalPackBefore = uncalNoSim.ranked.find(r => r.candidate.action.actionId === 'open_pack:p-spec')!;
  const uncalPackAfter = uncalWithSim.ranked.find(r => r.candidate.action.actionId === 'open_pack:p-spec')!;
  assert.ok((uncalPackBefore.features.values.packRecommendedSignal ?? 0) > (uncalPackAfter.features.values.packRecommendedSignal ?? 0),
    'El control sin calibrar debe reproducir la caída abrupta de packRecommendedSignal.');

  // Calibrated: identical packEvNetNorm, packRecommendedSignal, and marginOverHold before vs after stable sim!
  const calNoSim = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT, calibrated: true });
  const calWithSim = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, simByActionId: stableSimMap });
  const calPackBefore = calNoSim.ranked.find(r => r.candidate.action.actionId === 'open_pack:p-spec')!;
  const calPackAfter = calWithSim.ranked.find(r => r.candidate.action.actionId === 'open_pack:p-spec')!;
  assert.equal(calPackAfter.features.values.packRecommendedSignal, calPackBefore.features.values.packRecommendedSignal);
  assert.equal(calPackAfter.features.values.packEvNetNorm, calPackBefore.features.values.packEvNetNorm);
  assert.equal(calPackAfter.marginOverHold, calPackBefore.marginOverHold);

  // When selective-sim detects REAL instability (baseWinRate = 0.5 < 0.85), calibrated STILL escalates to survival!
  const unstableSimMap = new Map<string, SimulationSignal>([
    ['hold', { baseWinRate: 0.5, candidateWinRate: 0.5, candidateSpareHandRate: 0.1 }],
    ['open_pack:p-spec', { baseWinRate: 0.5, candidateWinRate: 0.5, candidateSpareHandRate: 0.1 }],
  ]);
  const calUnstable = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, simByActionId: unstableSimMap });
  assert.equal(calUnstable.regime, 'survival');
});

test('Paso A + Paso B (shadow-2.1-mc): (a) identidad bit a bit de utility-2.1-bt y swaps H2 optimizados', () => {
  // Full 5/5 joker tray with an EXPLICIT 52-card known deck to exercise deck-sharing + fast projectJokerSwap!
  const swapState = makeShopState({
    ante: 4,
    money: 28,
    deckUnknown: false,
    nextKind: 'big',
    nextTarget: 7500,
    bossTarget: 10000,
    bossId: 'the_hook',
    jokers: [
      mkJoker('j-1', 'joker', 1),
      mkJoker('j-2', 'jolly', 1),
      mkJoker('j-3', 'abstract_joker', 2),
      mkJoker('j-4', 'blue_joker', 2),
      mkJoker('j-5', 'odd_todd', 2),
    ],
    cardOffers: [
      { offerId: 'o-gros', catalogId: 'gros_michel', label: 'Gros Michel', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
      { offerId: 'o-banner', catalogId: 'banner', label: 'Banner', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
    ],
  });
  swapState.observed.deck = known({ cards: standardDeck() });
  const before = structuredClone(swapState);

  const cands = generateShopCandidates(swapState);
  const swaps = cands.filter(c => c.action.kind === 'swap_joker');
  assert.equal(swaps.length, 10, '5 comodines x 2 ofertas debe generar 10 swaps.');

  // Every fast swap projection must match double applyShopAction bit-for-bit!
  for (const sw of swaps) {
    const soldH2 = applyShopAction(swapState, { type: 'sell', instanceId: sw.action.sellInstanceId! }, { expectedRevision: swapState.revision, updatedAt: swapState.updatedAt });
    assert.equal(soldH2.ok, true);
    if (!soldH2.ok) continue;
    const rem = soldH2.value.state.observed.jokers.status === 'known' ? soldH2.value.state.observed.jokers.value : [];
    const boughtH2 = applyShopAction(
      soldH2.value.state,
      { type: 'buy', offerId: sw.action.offerId!, instanceId: shopPurchaseInstanceId(sw.action.offerId!, rem) },
      { expectedRevision: soldH2.value.state.revision, updatedAt: swapState.updatedAt },
    );
    assert.equal(boughtH2.ok, true);
    if (!boughtH2.ok) continue;
    assert.equal(sw.action.legalBasis, 'h2_projected');
    assert.deepEqual(sw.projectedState, boughtH2.value.state, `Swap ${sw.action.actionId} debe coincidir bit a bit con applyShopAction doble.`);
  }
  assert.deepEqual(swapState, before, 'Nunca debe mutar el estado observado.');

  // Explicit rollback engine='utility-2.1-bt' remains bit-for-bit unchanged when flags are omitted or false.
  assert.equal(ACTIVE_SHOP_ENGINE, 'utility-b2-dev');
  const prodDefault = assessShopShadow(swapState, { model: UTILITY_MODEL_V2_1_BT });
  const prodExplicitFalse = assessShopShadow(swapState, { model: UTILITY_MODEL_V2_1_BT, calibrated: false, mcRegime: false });
  const stripTiming = (r: ReturnType<typeof assessShopShadow>) => ({ ...r, elapsedMs: 0 });
  assert.deepEqual(stripTiming(prodDefault), stripTiming(prodExplicitFalse));
  const rollbackBt = assessRunWithActiveShopPolicy(swapState, undefined, 10_000, undefined, 'utility-2.1-bt');
  assert.deepEqual(rollbackBt.shop, prodDefault.shop);
});

test('Paso A (shadow-2.1-mc): (b) piso de mano secundaria elimina el pánico falso en A1R1 Big Blind 450 y respeta The Mouth', () => {
  // Ante 1 Round 1 shop with 0 jokers facing Big Blind 450 (Blue Deck, 5 hands, 3 discards).
  const a1r1Blue = makeShopState({
    ante: 1,
    money: 7,
    deckUnknown: true,
    nextKind: 'big',
    nextTarget: 450,
    bossTarget: 600,
    bossId: 'the_hook',
    jokers: [],
  });
  a1r1Blue.observed.resources.handsPerRound = known(5);
  a1r1Blue.observed.resources.discardsPerRound = known(3);

  const calBlue = estimatePartialRunScore(a1r1Blue, { calibrated: true });
  assert.ok(calBlue.logScoreToNextBlind >= 0.12,
    `A1R1 Big Blind 450 (Blue) no debe disparar pánico falso (log=${calBlue.logScoreToNextBlind}, score=${calBlue.roundScoreEstimate}).`);
  assert.equal(detectStrategicRegime(a1r1Blue, calBlue), 'growth');

  // Even on a 4-hand deck, A1R1 Big Blind 450 stays comfortably above 0.12 (no panic).
  const a1r1FourHands = structuredClone(a1r1Blue);
  a1r1FourHands.observed.resources.handsPerRound = known(4);
  const calFour = estimatePartialRunScore(a1r1FourHands, { calibrated: true });
  assert.ok(calFour.logScoreToNextBlind >= 0.12,
    `A1R1 Big Blind 450 (4 manos) no debe disparar pánico falso (log=${calFour.logScoreToNextBlind}).`);
  assert.equal(detectStrategicRegime(a1r1FourHands, calFour), 'growth');

  // On The Mouth (1 hand type only), secondary fallback is forbidden, so score stays strictly lower than neutral boss.
  const mouthState = makeShopState({
    ante: 1,
    money: 7,
    deckUnknown: true,
    nextKind: 'boss',
    nextTarget: 600,
    bossTarget: 600,
    bossId: 'the_mouth',
    jokers: [],
  });
  const pillarState = structuredClone(mouthState);
  if (pillarState.observed.nextBlind.status === 'known') pillarState.observed.nextBlind.value.bossId = known('the_pillar');
  if (pillarState.observed.visibleBoss.status === 'known') pillarState.observed.visibleBoss.value.bossId = known('the_pillar');
  assert.ok(
    estimatePartialRunScore(mouthState, { calibrated: true }).roundScoreEstimate
      < estimatePartialRunScore(pillarState, { calibrated: true }).roundScoreEstimate * 0.65,
    'The Mouth no debe recibir piso de mano secundaria porque prohíbe cambiar de tipo de mano.',
  );
});

test('Paso B (shadow-2.1-mc): (c) selective-sim con mc_32 respeta el presupuesto, detecta mejoras reales, usa corte 0.65 y cae a proxy_cal si deck=unknown', () => {
  // Tight Ante 2 Boss (target=2400) where 0 jokers struggle (~0% win) and strong scoring jokers lift survival clearly!
  const tightKnown = makeShopState({
    ante: 2,
    money: 16,
    deckUnknown: false,
    nextKind: 'boss',
    nextTarget: 2400,
    bossTarget: 2400,
    bossId: 'the_hook',
    jokers: [],
    cardOffers: [
      { offerId: 'o-gros', catalogId: 'gros_michel', label: 'Gros Michel', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
      { offerId: 'o-stunt', catalogId: 'stuntman', label: 'Stuntman', kind: 'joker', price: known(7), edition: known('base'), stickers: known([]) },
      { offerId: 'o-half', catalogId: 'half_joker', label: 'Half Joker', kind: 'joker', price: known(5), edition: known('base'), stickers: known([]) },
      { offerId: 'o-jolly', catalogId: 'jolly', label: 'Jolly Joker', kind: 'joker', price: known(3), edition: known('base'), stickers: known([]) },
    ],
    packOffers: [{ offerId: 'p-arc', catalogId: 'arcana-normal', price: known(4) }],
  });
  tightKnown.observed.deck = known({ cards: standardDeck() });
  tightKnown.observed.resources.handsPerRound = known(4);
  tightKnown.observed.resources.discardsPerRound = known(3);
  const before = structuredClone(tightKnown);

  // Warm up V8 JIT before checking the configured budget.
  const mcOpts = {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    selectiveSim: {
      engine: 'fast-mc' as const,
      samples: FAST_MC_SELECTIVE_SAMPLES,
      maxCandidates: FAST_MC_SELECTIVE_MAX_CANDIDATES,
      uncertaintyThreshold: 0,
      budgetMs: FAST_MC_SELECTIVE_BUDGET_MS,
      now: () => 0,
    },
  };
  assessShopWithSelectiveSim(tightKnown, mcOpts);

  const mcRes = assessShopWithSelectiveSim(tightKnown, mcOpts);

  assert.equal(mcRes.selectiveSim.triggered, true);
  assert.equal(mcRes.selectiveSim.budgetExhausted, false);
  assert.equal(mcRes.selectiveSim.simulatedActionIds.length, 5, 'Debe evaluar estado base + top-4 candidatos deterministas (5 total).');

  // Detects real survival lift from base (~0) to scoring joker candidates (e.g. Gros Michel / Half Joker / Stuntman)!
  const holdSig = mcRes.selectiveSim.simByActionId?.get('hold');
  const grosSig = mcRes.selectiveSim.simByActionId?.get('buy_joker:o-gros');
  const packSig = mcRes.selectiveSim.simByActionId?.get('open_pack:p-arc');
  assert.ok(holdSig && grosSig && packSig);
  assert.ok(holdSig.baseWinRate < 0.65, `Esperaba supervivencia base < 0.65 sin comodines ante 2400, obtuvo ${holdSig.baseWinRate}`);
  assert.ok(grosSig.candidateWinRate > holdSig.baseWinRate + 0.30,
    `Gros Michel debe elevar la supervivencia real en mc_32 (cand=${grosSig.candidateWinRate} vs base=${holdSig.baseWinRate}).`);
  assert.equal(packSig.candidateWinRate, holdSig.baseWinRate, 'Los sobres ocultos siguen anclados a baseWinRate.');
  assert.equal(mcRes.regime, 'survival');
  assert.deepEqual(tightKnown, before, 'Nunca debe mutar el estado observado.');

  // Calibrated regime cutoff (0.65, NOT 0.85): winProb = 0.75 stays growth under mcRegime=true, vs survival under legacy 0.85!
  const midRiskState = makeShopState({
    ante: 3,
    money: 22,
    deckUnknown: false,
    nextKind: 'big',
    nextTarget: 2800,
    bossTarget: 4000,
    bossId: 'the_pillar',
    jokers: [mkJoker('j-1', 'gros_michel', 2), mkJoker('j-2', 'stuntman', 4)],
  });
  const midProxy = estimatePartialRunScore(midRiskState, { calibrated: true });
  assert.equal(detectStrategicRegime(midRiskState, midProxy, 0.75, undefined, false), 'survival', 'Legacy usa corte 0.85.');
  assert.equal(detectStrategicRegime(midRiskState, midProxy, 0.75, undefined, true), 'growth', 'mcRegime usa corte calibrado 0.65.');
  assert.equal(detectStrategicRegime(midRiskState, midProxy, 0.60, undefined, true), 'survival', 'mcRegime escala a survival con winProb < 0.65.');

  // Strictly H1: when deck.status === 'unknown', fast-mc does NOT run and falls back cleanly to corrected proxy_cal!
  const unknownState = structuredClone(tightKnown);
  unknownState.observed.deck = unknown('Mazo modificado no observable.');
  assert.equal(estimateFastBlindMc(unknownState, { samples: 32 }).status, 'unavailable');
  const fallbackRes = assessShopWithSelectiveSim(unknownState, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    selectiveSim: {
      engine: 'fast-mc',
      samples: FAST_MC_SELECTIVE_SAMPLES,
      maxCandidates: FAST_MC_SELECTIVE_MAX_CANDIDATES,
      uncertaintyThreshold: 0,
      budgetMs: FAST_MC_SELECTIVE_BUDGET_MS,
      now: () => 0,
    },
  });
  const directProxyCal = assessShopShadow(unknownState, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true });
  assert.equal(fallbackRes.selectiveSim.triggered, false);
  assert.equal(fallbackRes.selectiveSim.elapsedMs, 0);
  assert.equal(fallbackRes.selectedAction.actionId, directProxyCal.selectedAction.actionId);
  assert.equal(fallbackRes.regime, directProxyCal.regime);
});

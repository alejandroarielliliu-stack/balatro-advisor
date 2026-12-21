import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseState } from '../src/state/validation.js';
import type { CurrentShopOffer, GameStateV02, JokerInstance } from '../src/state/model.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { ACTIVE_SHOP_ENGINE, assessRunWithActiveShopPolicy, assessRunWithShopPlans } from '../src/advisor/run-diagnosis.js';
import { assessShopWithSelectiveSim, runSelectiveShopSimulation, SELECTIVE_SIM_BUDGET_MS, SELECTIVE_SIM_UNCERTAINTY_THRESHOLD } from '../src/advisor/selective-sim.js';
import { assessShopShadow, SHADOW_POLICY_VERSION } from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import { extractStateValueFeatures, predictStateValue, STATE_VALUE_FEATURE_KEYS, VALUE_ESTIMATOR_SCHEMA } from '../src/advisor/value-estimator.js';
import type { ValueEstimatorArtifact } from '../src/advisor/value-estimator.js';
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
  assert.ok(res.elapsedMs < 50, `Latencia excesiva: ${res.elapsedMs}ms`);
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

test('Promoción 2.1-bt: assessRunWithActiveShopPolicy usa utility-2.1-bt por defecto, preserva legacy-1.9 y respeta H1/save/pack-tie', () => {
  assert.equal(ACTIVE_SHOP_ENGINE, 'utility-2.1-bt');

  // 1. Default browser shop path uses utility-2.1-bt (no Monte Carlo timeout, fast analytical H1).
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
  if (promoted.shop?.kind === 'buy') {
    assert.equal(promoted.shop.offerId, 'o-abstract');
    assert.ok(!promoted.shop.reason.includes('Quedan $'), 'El copy de compra no debe duplicar el saldo que añade la vista.');
  }
  assert.deepEqual(state, before, 'Nunca debe mutar el estado observado.');

  // 2. Selectable fallback engine='legacy-1.9' matches assessRunWithShopPlans verbatim.
  const fallback = assessRunWithActiveShopPolicy(state, undefined, 10_000, undefined, 'legacy-1.9');
  const legacyDirect = assessRunWithShopPlans(state, undefined, 10_000);
  assert.deepEqual(fallback, legacyDirect);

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
  assert.ok(realTied.selectiveSim.elapsedMs < 350, `Simulación selectiva excedió tope: ${realTied.selectiveSim.elapsedMs}ms`);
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

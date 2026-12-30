import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  assessShopWithSelectiveSim,
  buildDecisionAuditTrace,
  buildFastMcCacheKey,
  buildShopStateBaseKey,
  evaluateSubsetShopRetry,
  selectSelectiveSimScenario,
} from '../src/advisor/selective-sim.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  B2_DEV_SHOP_POLICY_PROFILE,
  V2_1_MC_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveShopPolicyProfile,
} from '../src/advisor/shop-policy-profile.js';
import { assessRunWithActiveShopPolicy } from '../src/advisor/run-diagnosis.js';
import { assessShopShadow, buildSpanishReason } from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known } from './helpers.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
  createLiveAdvisor: (options?: unknown) => {
    consult: (visible: unknown, tracker: unknown, opts?: unknown) => Promise<{
      status: string;
      advice: {
        shop: { kind: string; reason: string };
        shadow: { selectedActionId: string; regime: string };
      };
    }>;
    close: () => Promise<void>;
  };
}

async function loadAdviceMod(): Promise<LiveAdviceModule> {
  return import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as Promise<LiveAdviceModule>;
}

const BASE_HANDS = Object.fromEntries([
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
  'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
].map(n => [n, { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 }]));

function makeVisibleShop({
  ante = 4,
  money = 28,
  bigScore = 7500,
  bossScore = 10000,
  bossName = 'The Hook',
  jokers = [
    { id: 1, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+4 Mult' } },
    { id: 2, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
  ],
  shopCards = [
    { id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
    { id: 11, key: 'j_banner', label: 'Banner', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: '+30 Chips for each remaining discard' } },
    { id: 12, key: 'j_mystic_summit', label: 'Mystic Summit', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: '+15 Mult when 0 discards remaining' } },
    { id: 13, key: 'j_droll', label: 'Droll Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+10 Mult if played hand contains a Flush' } },
    { id: 14, key: 'j_sly', label: 'Sly Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: '+50 Chips if played hand contains a Pair' } },
    { id: 15, key: 'c_mercury', label: 'Mercury', set: 'PLANET', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Level up Pair' } },
  ],
} = {}) {
  return {
    state: 'SHOP',
    ante_num: ante,
    round_num: ante * 3 - 2,
    won: false,
    money,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: 0, cards: [] },
    packs: { count: 1, cards: [{ id: 20, key: 'p_arcana_normal_1', label: 'Arcana Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } }] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: Math.round(bigScore * 2 / 3) },
      big: { status: 'UPCOMING', score: bigScore },
      boss: { status: 'UPCOMING', name: bossName, score: bossScore },
    },
    hands: BASE_HANDS,
  };
}

function makeTracker(ante = 4, knownDeck = true) {
  return {
    runId: 'b2-contract',
    revision: 1,
    lastCleared: { ante, kind: 'small' },
    knownDeckUnmodified: knownDeck,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
}

test('PR B2.1 contrato: flags apagados preservan paridad exacta (utility-2.1-mc vs utility-b2-dev) y sin mutación H2', async () => {
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.id, 'utility-2.1-mc');
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.traceV2, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.nextBlindScenario, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.continuousDeficit, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.swapOpportunityCost, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.cashOnce, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.revealContinuation, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.btRecalibrated, false);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE, B2_DEV_SHOP_POLICY_PROFILE);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.id, 'utility-b2-dev');
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.extractorVersion, 'features-b2-5');
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.traceV2, true);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.nextBlindScenario, true);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.continuousDeficit, true);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.swapOpportunityCost, true);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.cashOnce, true);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.revealContinuation, false);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.btRecalibrated, true);

  const adviceMod = await loadAdviceMod();
  const state = adviceMod.adaptLiveState(makeVisibleShop(), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const snapshotBefore = JSON.stringify(state);
  const pMc = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
  const pB2Off = resolveShopPolicyProfile({
    policy: 'utility-b2-dev',
    b2Flags: {
      nextBlindScenario: false,
      continuousDeficit: false,
      swapOpportunityCost: false,
      cashOnce: false,
      revealContinuation: false,
      btRecalibrated: false,
    },
    consumer: 'sweep',
  });

  const resMc = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(pMc, { now: () => 0 }));
  const resB2 = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(pB2Off, { now: () => 0 }));

  assert.equal(JSON.stringify(state), snapshotBefore, 'H2: el estado de entrada nunca debe mutarse');
  assert.equal(resB2.selectedAction.actionId, resMc.selectedAction.actionId);
  assert.equal(resB2.regime, resMc.regime);
  assert.deepEqual(
    resB2.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
    resMc.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
  );

  // On-demand audit trace captures scenario, distance, detailed & compact candidates.
  const trace = buildDecisionAuditTrace(state, resB2, { model: UTILITY_MODEL_V2_1_BT });
  assert.equal(trace.schemaVersion, 'b2.1-trace-v1');
  assert.equal(trace.distance, 1); // Big Blind -> distance 1
  assert.equal(trace.selectedActionId, resB2.selectedAction.actionId);
  assert.ok(trace.detailedCandidates.some(c => c.actionId === 'hold' && c.hasOwnMC));
});

test('PR B2.1 contrato: separación hasOwnMC en knownFlags y explicaciones veraces (hold 0 MC, heredado y reserva táctica)', async () => {
  const adviceMod = await loadAdviceMod();
  const state = adviceMod.adaptLiveState(makeVisibleShop(), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const profile = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
  const res = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(profile));

  const holdEntry = res.ranked.find(r => r.candidate.action.actionId === 'hold')!;
  const rerollEntry = res.ranked.find(r => r.candidate.action.kind === 'reroll')!;
  assert.equal(holdEntry.features.knownFlags.simWinRate, 1);
  assert.equal(holdEntry.features.knownFlags.deltaSimWinRate, 1);
  assert.equal(rerollEntry.features.knownFlags.simWinRate, 0, 'heredado no debe marcar knownFlags=1');
  assert.equal(rerollEntry.features.knownFlags.deltaSimWinRate, 0);
  assert.equal(rerollEntry.features.values.deltaSimWinRate, 0);

  const inheritedSim = res.selectiveSim.simByActionId?.get(rerollEntry.candidate.action.actionId);
  assert.equal(inheritedSim?.provenance, 'inherited');
  const rerollReason = buildSpanishReason(rerollEntry, res.regime, res.baseProxy, inheritedSim, {
    baseInterestCapReserve: 25,
    tacticalReserve: 15,
  });
  assert.match(rerollReason, /Sin simulación propia/i);

  const zeroHoldReason = buildSpanishReason(holdEntry, 'survival', res.baseProxy, {
    baseWinRate: 0,
    candidateWinRate: 0,
    candidateSpareHandRate: 0,
    samples: 32,
    winCount: 0,
    provenance: 'simulated',
    scenario: { blindKind: 'boss', ante: 4, bossName: 'the_hook', targetChips: 10000 },
  });
  assert.match(zeroHoldReason, /0 de 32 simulaciones superadas/i);
  assert.match(zeroHoldReason, /ninguna alternativa evaluada superó el umbral/i);
  assert.doesNotMatch(zeroHoldReason, /ninguna oferta visible resuelve la ciega/i);

  const lowCashState = adviceMod.adaptLiveState(makeVisibleShop({ money: 20 }), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const lowShadow = assessShopShadow(lowCashState, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, shop2B: true });
  const lowReroll = lowShadow.ranked.find(r => r.candidate.action.kind === 'reroll')!;
  const underCapReason = buildSpanishReason(lowReroll, 'survival', lowShadow.baseProxy, undefined, {
    baseInterestCapReserve: 25,
    tacticalReserve: 15,
  });
  assert.match(underCapReason, /Reserva táctica 15; quedan 15\./);

  // Real assessShopShadow without manual objective reports real tactical reserve (<= 15 in survival, never 25!)
  const rerollOnlyState = adviceMod.adaptLiveState(makeVisibleShop({ money: 20, shopCards: [] }), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const realRerollAssess = assessShopWithSelectiveSim(rerollOnlyState, buildSelectiveSimOptionsForProfile(profile));
  if (realRerollAssess.selectedAction.kind === 'reroll') {
    assert.match(realRerollAssess.shop.reason, /Reserva táctica (0|5|10|15|20); quedan 15\./);
    assert.doesNotMatch(realRerollAssess.shop.reason, /Reserva táctica 25;/);
  }
  const traceReroll = buildDecisionAuditTrace(rerollOnlyState, realRerollAssess, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    shop2B: true,
  });
  assert.ok(traceReroll.tacticalReserve <= 25);
  assert.equal(traceReroll.interestCapReserve, 25);
});

test('PR B2.1 caché e invalidación: cualquier cambio relevante produce clave distinta', async () => {
  const adviceMod = await loadAdviceMod();
  const base = adviceMod.adaptLiveState(makeVisibleShop(), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const baseKey = buildShopStateBaseKey(base, 'utility-2.1-mc', 'A2-2b');
  const mcKey = buildFastMcCacheKey(base, { samples: 32, strictObservedCounters: true, shop2B: true });

  const diffAnte = adviceMod.adaptLiveState(makeVisibleShop({ ante: 5 }), makeTracker(5), { phaseA: 'A2-2b' }).state;
  const diffTarget = adviceMod.adaptLiveState(makeVisibleShop({ bigScore: 9000 }), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const diffBoss = adviceMod.adaptLiveState(makeVisibleShop({ bossName: 'The Wall' }), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const diffMoney = adviceMod.adaptLiveState(makeVisibleShop({ money: 20 }), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const diffJoker = adviceMod.adaptLiveState(makeVisibleShop({
    jokers: [{ id: 1, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: { edition: 'FOIL' }, cost: { sell: 3 }, value: { effect: '+4 Mult' } }],
  }), makeTracker(4), { phaseA: 'A2-2b' }).state;

  assert.notEqual(buildShopStateBaseKey(diffAnte, 'utility-2.1-mc', 'A2-2b'), baseKey);
  assert.notEqual(buildShopStateBaseKey(diffTarget, 'utility-2.1-mc', 'A2-2b'), baseKey);
  assert.notEqual(buildShopStateBaseKey(diffBoss, 'utility-2.1-mc', 'A2-2b'), baseKey);
  assert.notEqual(buildShopStateBaseKey(diffMoney, 'utility-2.1-mc', 'A2-2b'), baseKey);
  assert.notEqual(buildShopStateBaseKey(diffJoker, 'utility-2.1-mc', 'A2-2b'), baseKey);
  assert.notEqual(buildShopStateBaseKey(base, 'utility-b2-dev', 'A2-2b'), baseKey);

  assert.notEqual(buildFastMcCacheKey(diffAnte, { samples: 32, strictObservedCounters: true, shop2B: true }), mcKey);
  assert.notEqual(buildFastMcCacheKey(diffTarget, { samples: 32, strictObservedCounters: true, shop2B: true }), mcKey);
  assert.notEqual(buildFastMcCacheKey(diffBoss, { samples: 32, strictObservedCounters: true, shop2B: true }), mcKey);
  assert.notEqual(buildFastMcCacheKey(base, { samples: 16, strictObservedCounters: true, shop2B: true }), mcKey);
  assert.notEqual(buildFastMcCacheKey(base, { samples: 32, strictObservedCounters: false, shop2B: true }), mcKey);
});

test('PR B2.1 reintento por subconjunto: reloj inyectado, reutilizados vs promovidos y skippedCandidates disjuntos', async () => {
  const adviceMod = await loadAdviceMod();
  const fullState = adviceMod.adaptLiveState(makeVisibleShop(), makeTracker(4), { phaseA: 'A2-2b' }).state;
  const profile = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
  const fastMcCache = new Map<string, unknown>();
  let clock = 1000;
  const now = () => {
    clock += 1;
    return clock;
  };
  const opts = buildSelectiveSimOptionsForProfile(profile, { fastMcCache, now });
  const fullEval = assessShopWithSelectiveSim(fullState, opts);
  assert.equal(fullEval.selectiveSim.triggered, true);
  assert.ok(fullEval.selectiveSim.simulatedActionIds.length >= 2);

  const removedSimulatedActionId = fullEval.selectiveSim.simulatedActionIds.find(id => id !== 'hold')!;
  const removedOfferId = fullEval.ranked.find(r => r.candidate.action.actionId === removedSimulatedActionId)?.candidate.action.offerId;
  assert.ok(removedOfferId);

  const curShop = fullState.observed.shop.status === 'known' ? fullState.observed.shop.value : null;
  assert.ok(curShop);
  const subsetState: GameStateV02 = {
    ...fullState,
    observed: {
      ...fullState.observed,
      shop: known({
        ...curShop,
        cardOffers: curShop.cardOffers.filter(o => o.offerId !== removedOfferId),
      }),
    },
  };

  const { selectiveSim: _unused, ...shadowBaseOpts } = opts;
  const retryEval = evaluateSubsetShopRetry(fullEval, subsetState, shadowBaseOpts, {
    maxCandidates: profile.selectiveSimDefaults.maxCandidates,
    samples: profile.selectiveSimDefaults.samples,
    budgetMs: 60,
    isFastMc: true,
    prevState: fullState,
    fastMcCache,
    now,
  });
  assert.ok(retryEval);
  assert.ok((retryEval.selectiveSim.reusedSimulatedActionIds?.length ?? 0) >= 1);
  assert.ok((retryEval.selectiveSim.newlySimulatedActionIds?.length ?? 0) >= 1, 'debe promover y simular el candidato que entró al corte');
  const simSet = new Set(retryEval.selectiveSim.simulatedActionIds);
  for (const sk of retryEval.selectiveSim.skippedCandidates) {
    assert.equal(simSet.has(sk.actionId), false, `skippedCandidate ${sk.actionId} no puede solaparse con simulatedActionIds`);
  }
  assert.equal(simSet.has(removedSimulatedActionId), false);

  // Anti-false-cache-hit guard: mutating runId, shopId, or any surviving offer field with same offerIds MUST return null!
  const retryCfg = {
    maxCandidates: profile.selectiveSimDefaults.maxCandidates,
    samples: profile.selectiveSimDefaults.samples,
    budgetMs: 60,
    isFastMc: true,
    prevState: fullState,
    fastMcCache,
    now,
  };
  const diffRunId: GameStateV02 = { ...subsetState, runId: 'other-run-id' };
  assert.equal(evaluateSubsetShopRetry(fullEval, diffRunId, shadowBaseOpts, retryCfg), null);
  assert.notEqual(buildShopStateBaseKey(diffRunId, 'utility-2.1-mc', 'A2-2b'), buildShopStateBaseKey(subsetState, 'utility-2.1-mc', 'A2-2b'));

  const diffShopId = structuredClone(subsetState);
  if (diffShopId.observed.shop.status === 'known') diffShopId.observed.shop.value.shopId = 'other-shop-id';
  assert.equal(evaluateSubsetShopRetry(fullEval, diffShopId, shadowBaseOpts, retryCfg), null);
  assert.notEqual(buildShopStateBaseKey(diffShopId, 'utility-2.1-mc', 'A2-2b'), buildShopStateBaseKey(subsetState, 'utility-2.1-mc', 'A2-2b'));

  const mutateFirstSurviving = (mut: (o: Record<string, unknown>) => void) => {
    const copy = structuredClone(subsetState);
    if (copy.observed.shop.status === 'known') mut(copy.observed.shop.value.cardOffers[0] as unknown as Record<string, unknown>);
    assert.equal(evaluateSubsetShopRetry(fullEval, copy, shadowBaseOpts, retryCfg), null);
  };
  mutateFirstSurviving(o => { o.catalogId = 'blueprint'; });
  mutateFirstSurviving(o => { o.price = known(99); });
  mutateFirstSurviving(o => { o.edition = known('polychrome'); });
  mutateFirstSurviving(o => { o.stickers = known(['eternal']); });
  mutateFirstSurviving(o => { o.counters = { mult: known(12) }; });
  mutateFirstSurviving(o => { o.card = { instanceId: 'x', rank: 'A', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }; });
});

test('PR B2.1 edge cases: mazo desconocido, objetivo ahorro, reserva manual y paridad navegador/worker', async () => {
  const adviceMod = await loadAdviceMod();
  const vis = makeVisibleShop();
  const baseState = adviceMod.adaptLiveState(vis, makeTracker(4, true), { phaseA: 'A2-2b' }).state;

  const unknownDeckState: GameStateV02 = {
    ...baseState,
    observed: {
      ...baseState.observed,
      deck: { status: 'unknown', reason: 'Mazo no observado' },
    },
  };
  const unkRes = assessRunWithActiveShopPolicy(unknownDeckState, undefined, 60, undefined, 'utility-b2-dev');
  assert.equal(unkRes.selectiveSim?.triggered, false);
  assert.equal(unkRes.selectiveSim?.provenance, 'unavailable');

  const saveRes = assessRunWithActiveShopPolicy(baseState, undefined, 60, { need: 'save', purchaseReserve: 25 }, 'utility-b2-dev');
  assert.equal(saveRes.shop?.kind, 'hold');
  assert.match(saveRes.shop?.reason ?? '', /Plan activo de ahorro/i);

  const sel = selectSelectiveSimScenario(baseState, { logScoreToBoss: -0.2, logScoreToNextBlind: 0.1 }, { shop2B: true });
  assert.equal(sel.bindingBoss, true);
  assert.equal(sel.scenarioReason, 'binding_boss');
  assert.equal(sel.distance, 1);

  const advisor = adviceMod.createLiveAdvisor({ policy: 'utility-b2-dev' });
  try {
    const workerAns = await advisor.consult(vis, makeTracker(4, true), { selectiveSimBudgetMs: 500 });
    assert.equal(workerAns.status, 'ready');
    const browserAns = assessRunWithActiveShopPolicy(baseState, undefined, 60, undefined, 'utility-b2-dev');
    assert.equal(browserAns.shop?.kind, workerAns.advice.shop.kind);
    assert.equal(browserAns.regime, workerAns.advice.shadow.regime);
  } finally {
    await advisor.close();
  }
});

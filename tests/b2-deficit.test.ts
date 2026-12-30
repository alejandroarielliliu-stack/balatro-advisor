import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HAND_BASES } from '../src/catalog/initial.js';
import { evaluatePackOfferEv } from '../src/advisor/pack-ev.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { assessShopWithSelectiveSim, buildDecisionAuditTrace } from '../src/advisor/selective-sim.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  B2_DEV_SHOP_POLICY_PROFILE,
  V2_1_MC_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveShopPolicyProfile,
} from '../src/advisor/shop-policy-profile.js';
import {
  computeContinuousDeficit,
  computeDeficitRelief,
  computeSmoothGapClosure,
  computeSurvivalMix,
  computeTacticalCashReserve,
  extractStrategicFeatures,
} from '../src/advisor/strategic-features.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import {
  assessShopShadow,
  interpolateRegimeParams,
  scoreFeatureVectorWithParams,
} from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import type { GameStateV02 } from '../src/state/model.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
}

async function loadAdviceMod(): Promise<LiveAdviceModule> {
  return import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as Promise<LiveAdviceModule>;
}

const HAND_ID_TO_NAME: Record<string, string> = {
  high_card: 'High Card',
  pair: 'Pair',
  two_pair: 'Two Pair',
  three_kind: 'Three of a Kind',
  straight: 'Straight',
  flush: 'Flush',
  full_house: 'Full House',
  four_kind: 'Four of a Kind',
  straight_flush: 'Straight Flush',
  five_kind: 'Five of a Kind',
  flush_house: 'Flush House',
  flush_five: 'Flush Five',
};

const REAL_BASE_HANDS = Object.fromEntries(
  Object.entries(HAND_ID_TO_NAME).map(([id, name]) => {
    const [chips, mult] = HAND_BASES[id as keyof typeof HAND_BASES];
    return [name, { level: 1, chips, mult, played: 0, played_this_round: 0 }];
  }),
);

function makeSig({
  p = 0,
  D = 0.5,
  p10 = 3000,
  p50 = 5000,
  p90 = 7000,
  T = 10000,
  samples = 32,
  spare = 0,
  provenance = 'simulated' as SimulationSignal['provenance'],
  ante = 4,
  blindKind = 'boss' as 'small' | 'big' | 'boss',
  bossName = 'the_hook' as string | null,
  legalIntervention = undefined as SimulationSignal['legalIntervention'],
} = {}): SimulationSignal {
  return {
    baseWinRate: p,
    candidateWinRate: p,
    candidateSpareHandRate: spare,
    samples,
    winCount: Math.round(p * samples),
    relativeDeficit: D,
    quantiles: { p10, p50, p90 },
    scenario: { blindKind, ante, bossName, targetChips: T },
    provenance,
    ...(legalIntervention ? { legalIntervention } : {}),
  };
}

function makeVisibleShop({
  ante = 4,
  nextKind = 'big' as 'small' | 'big' | 'boss',
  money = 28,
  bossName = 'The Eye',
  jokers = [
    { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
  ] as Record<string, unknown>[],
  shopCards = [
    { id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
    { id: 11, key: 'j_jolly', label: 'Jolly Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: '+8 Mult if played hand contains a Pair' } },
    { id: 12, key: 'c_neptune', label: 'Neptune', set: 'PLANET', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Level up Straight Flush' } },
  ] as Record<string, unknown>[],
  packs = [
    { id: 20, key: 'p_buffoon_normal_1', label: 'Buffoon Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } },
  ] as Record<string, unknown>[],
  hands = {
    ...REAL_BASE_HANDS,
    Pair: { level: 3, chips: 40, mult: 4, played: 12, played_this_round: 0 },
  } as Record<string, unknown>,
} = {}) {
  const blinds = nextKind === 'small'
    ? {
        small: { status: 'UPCOMING', score: 5000 },
        big: { status: 'UPCOMING', score: 7500 },
        boss: { status: 'UPCOMING', name: bossName, score: 10000 },
      }
    : nextKind === 'big'
      ? {
          small: { status: 'DEFEATED', score: 5000 },
          big: { status: 'UPCOMING', score: 7500 },
          boss: { status: 'UPCOMING', name: bossName, score: 10000 },
        }
      : {
          small: { status: 'DEFEATED', score: 5000 },
          big: { status: 'DEFEATED', score: 7500 },
          boss: { status: 'UPCOMING', name: bossName, score: 10000 },
        };
  return {
    state: 'SHOP',
    ante_num: ante,
    round_num: ante * 3 - (nextKind === 'small' ? 3 : nextKind === 'big' ? 2 : 1),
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
    packs: { count: packs.length, cards: packs },
    used_vouchers: {},
    blinds,
    hands,
  };
}

function makeTracker(ante = 4, nextKind: 'small' | 'big' | 'boss' = 'big') {
  return {
    runId: `b2-deficit-${ante}-${nextKind}`,
    revision: 1,
    lastCleared: nextKind === 'small'
      ? { ante: Math.max(1, ante - 1), kind: 'boss' as const }
      : nextKind === 'big'
        ? { ante, kind: 'small' as const }
        : { ante, kind: 'big' as const },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
}

test('PR B2.3 déficit continuo L y relief: orden 0/32 (99% vs 30%), invarianza de escala, 32/32, inversión, heredado y sin NaN', () => {
  const hold = makeSig({ p: 0, D: 0.70, p10: 2000, p50: 3000, p90: 4000, T: 10000 });
  const near = makeSig({ p: 0, D: 0.05, p10: 9000, p50: 9900, p90: 9950, T: 10000 });
  const far = makeSig({ p: 0, D: 0.70, p10: 2000, p50: 3000, p90: 4000, T: 10000 });
  const worse = makeSig({ p: 0, D: 0.85, p10: 1000, p50: 1500, p90: 2000, T: 10000 });

  const lNear = computeContinuousDeficit(near)!;
  const lFar = computeContinuousDeficit(far)!;
  const lWorse = computeContinuousDeficit(worse)!;
  assert.ok(lNear < lFar && lFar < lWorse, 'menor déficit y mejores cuantiles deben dar menor L');

  const rNear = computeDeficitRelief(hold, near);
  const rFar = computeDeficitRelief(hold, far);
  const rWorse = computeDeficitRelief(hold, worse);
  assert.equal(rNear.known, 1);
  assert.ok(rNear.relief > 0.5, 'P50=99% de T debe producir relief fuerte frente a P50=30%');
  assert.equal(rFar.relief, 0, 'hold === far -> relief=0');
  assert.ok(rWorse.relief < 0, 'D y distribución peores nunca suman (relief negativo)');

  // Scale invariance: scaling T and P10/P50/P90 by 7.5 leaves L identical
  const scaled = makeSig({ p: 0, D: 0.05, p10: 9000 * 7.5, p50: 9900 * 7.5, p90: 9950 * 7.5, T: 10000 * 7.5 });
  assert.ok(Math.abs(computeContinuousDeficit(scaled)! - lNear) < 1e-12);

  // Equal quantiles
  const eqQ = makeSig({ p: 0, D: 0.4, p10: 6000, p50: 6000, p90: 6000, T: 10000 });
  assert.ok(Math.abs(computeContinuousDeficit(eqQ)! - 0.4) < 1e-12);

  // 32/32 with excess over target (truncated to 0) and spare hand rate preserved
  const fullWin = makeSig({ p: 1, D: 0, p10: 15000, p50: 25000, p90: 80000, T: 10000, spare: 0.75 });
  assert.equal(computeContinuousDeficit(fullWin), 0, '32/32 con exceso sobre meta debe truncarse a L=0');
  assert.equal(fullWin.candidateSpareHandRate, 0.75);

  // Hold vs hold = 0
  assert.equal(computeDeficitRelief(hold, hold).relief, 0);

  // Guardrails: inherited, 0 samples, N mismatch, incompatible scenario, NaN -> relief=0 & known=0
  assert.deepEqual(
    computeDeficitRelief(hold, makeSig({ provenance: 'inherited', D: 0.01, p50: 9900 })),
    { relief: 0, known: 0, holdLoss: lFar, candLoss: null },
  );
  assert.equal(computeDeficitRelief(hold, makeSig({ samples: 0 })).known, 0);
  assert.equal(computeDeficitRelief(hold, makeSig({ samples: 16 })).known, 0);
  assert.equal(computeDeficitRelief(hold, makeSig({ T: 20000 })).known, 0);
  assert.equal(computeDeficitRelief(hold, makeSig({ ante: 5 })).known, 0);
  assert.equal(computeDeficitRelief(hold, makeSig({ D: Number.NaN })).known, 0);
  assert.equal(computeDeficitRelief(hold, makeSig({ T: 0 })).known, 0);

  // Valid Luchador legal intervention uses effective reduced T!
  const wallHold = makeSig({ p: 0, D: 0.6, p10: 12000, p50: 16000, p90: 19000, T: 40000, bossName: 'the_wall' });
  const wallLuch = makeSig({ p: 0.5, D: 0.1, p10: 17000, p50: 20000, p90: 23000, T: 20000, bossName: null, legalIntervention: 'luchador_boss_disable' });
  const rLuch = computeDeficitRelief(wallHold, wallLuch);
  assert.equal(rLuch.known, 1);
  assert.ok(rLuch.relief > 0.4, 'intervención legal de Luchador debe usar su T efectivo reducido');
});

test('PR B2.3 continuidad (perturbación 1e-7 -> delta < 1e-4) en p=0.40/0.65, Δlog=0.08, mAntes=0.15, reserva R y sobres', async () => {
  const adviceMod = await loadAdviceMod();
  const state = adviceMod.adaptLiveState(makeVisibleShop({ ante: 4, nextKind: 'big', money: 28 }), makeTracker(4, 'big'), { phaseA: 'A2-2b' }).state;
  const baseProxy = estimatePartialRunScore(state, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  const eps = 1e-7;
  const tol = 1e-4;

  // 1) Sweep p around 0.30, 0.40, 0.50, 0.55, 0.65, 0.75: survival mix, interpolated params, tactical reserve R, pack EV, and unrounded score!
  const packOffer = state.observed.shop.status === 'known' ? state.observed.shop.value.packOffers![0]! : null;
  assert.ok(packOffer);

  const evalAtP = (p: number) => {
    const mix = computeSurvivalMix(state, baseProxy, p, true);
    const params = interpolateRegimeParams(UTILITY_MODEL_V2_1_BT, mix);
    const sig = makeSig({ p, D: Math.max(0, 1 - p) * 0.5, p10: 5000, p50: 7000, p90: 9000, T: 7500, blindKind: 'big', bossName: null });
    const reserve = computeTacticalCashReserve(state, baseProxy, p < 0.65 ? 'survival' : 'growth', sig, {
      calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: true, continuousDeficit: true,
    });
    const pack = evaluatePackOfferEv(state, packOffer, {
      simulated: mix.survival > 0,
      baseWinRate: p,
      baseStable: false,
      survivalMix: mix.survival,
    })!;
    const simMap = new Map<string, SimulationSignal>([
      ['hold', sig],
      ['buy_joker:api-card-10', { ...sig, candidateWinRate: Math.min(1, p + 0.05) }],
    ]);
    const sh = assessShopShadow(state, {
      model: UTILITY_MODEL_V2_1_BT,
      calibrated: true,
      mcRegime: true,
      strictObservedCounters: true,
      shop2B: true,
      nextBlindScenario: true,
      continuousDeficit: true,
      simByActionId: simMap,
    });
    const absEntry = sh.ranked.find(r => r.candidate.action.actionId === 'buy_joker:api-card-10')!;
    const holdEntry = sh.ranked.find(r => r.candidate.action.actionId === 'hold')!;
    const rawMargin = scoreFeatureVectorWithParams(absEntry.features, params, false)
      - scoreFeatureVectorWithParams(holdEntry.features, params, false);
    return { s: mix.survival, thr: params.holdThreshold, wDelta: params.weights.deltaSimWinRate!, reserve, packNet: pack.netUtilityScore, packRec: pack.recommendedSignal!, rawMargin };
  };

  for (const p0 of [0.30, 0.40, 0.50, 0.55, 0.65, 0.75]) {
    const lo = evalAtP(p0 - eps);
    const hi = evalAtP(p0 + eps);
    assert.ok(Math.abs(hi.s - lo.s) < tol, `s discontinuo en p=${p0}`);
    assert.ok(Math.abs(hi.thr - lo.thr) < tol, `holdThreshold discontinuo en p=${p0}`);
    assert.ok(Math.abs(hi.wDelta - lo.wDelta) < tol, `peso interpolado discontinuo en p=${p0}`);
    assert.ok(Math.abs(hi.reserve - lo.reserve) < tol, `reserva R discontinua en p=${p0}`);
    assert.ok(Math.abs(hi.packNet - lo.packNet) < tol, `pack netUtility discontinuo en p=${p0}`);
    assert.ok(Math.abs(hi.packRec - lo.packRec) < tol, `pack recommendedSignal discontinuo en p=${p0}`);
    assert.ok(Math.abs(hi.rawMargin - lo.rawMargin) < tol, `margen sin redondear discontinuo en p=${p0}`);
  }

  // Monotonicity of s and R across [0, 1]
  let prevS = 1;
  let prevR = 0;
  for (let i = 0; i <= 20; i++) {
    const p = i / 20;
    const cur = evalAtP(p);
    assert.ok(cur.s <= prevS + 1e-12, `s debe ser monótona decreciente en p=${p}`);
    assert.ok(cur.reserve >= prevR - 1e-12, `R debe ser monótona creciente en p=${p}`);
    prevS = cur.s;
    prevR = cur.reserve;
  }

  // 2) Smooth gap closure continuity around deltaLog = 0.08 and marginBefore = 0.15
  assert.ok(Math.abs(computeSmoothGapClosure(-0.1, 0.08 + eps) - computeSmoothGapClosure(-0.1, 0.08 - eps)) < tol);
  assert.ok(Math.abs(computeSmoothGapClosure(0.15 + eps, 0.12) - computeSmoothGapClosure(0.15 - eps, 0.12)) < tol);
  assert.ok(computeSmoothGapClosure(-0.1, 0.05) > 0, 'mejoras moderadas 0 < Δlog <= 0.08 deben recibir crédito continuo');
  assert.equal(computeSmoothGapClosure(0.15, 0.20), 0);

  // 3) Special cash reserve guards: Bull/Bootstraps keeps R0, final boss = 0, manual reserve = hard limit
  const bullState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      nextKind: 'big',
      money: 28,
      jokers: [{ id: 1, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +56 Chips)' } }],
    }),
    makeTracker(4, 'big'),
    { phaseA: 'A2-2b' },
  ).state;
  const bullProxy = estimatePartialRunScore(bullState, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  const lowSig = makeSig({ p: 0.1, D: 0.5, blindKind: 'big', T: 7500, bossName: null });
  assert.equal(
    computeTacticalCashReserve(bullState, bullProxy, 'survival', lowSig, { calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: true, continuousDeficit: true }),
    25,
    'con Bull debe mantener R0',
  );
  assert.equal(
    computeTacticalCashReserve(state, baseProxy, 'survival', lowSig, { calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: true, continuousDeficit: true, manualReserve: 22 }),
    22,
    'reserva manual debe aplicarse como límite duro',
  );
  const finalBossState = adviceMod.adaptLiveState(makeVisibleShop({ ante: 8, nextKind: 'boss', money: 28 }), makeTracker(8, 'boss'), { phaseA: 'A2-2b' }).state;
  const finalProxy = estimatePartialRunScore(finalBossState, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  assert.equal(
    computeTacticalCashReserve(finalBossState, finalProxy, 'endgame', lowSig, { calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: true, continuousDeficit: true }),
    0,
    'jefe final sin escaladores debe fijar R=0',
  );
});

test('PR B2.3 ordenación 0/32 en assessShopShadow, planeta fuera de intención separado, auditTrace y no-regresión control utility-2.1-mc', async () => {
  const adviceMod = await loadAdviceMod();
  const state = adviceMod.adaptLiveState(makeVisibleShop({ ante: 4, nextKind: 'big', money: 28 }), makeTracker(4, 'big'), { phaseA: 'A2-2b' }).state;

  // 1) Two 0/32 candidates on identical board/cost-adjusted comparison: P50=99% strictly beats P50=30% by 0.25*(wSim+wDelta)*relief!
  const baseHold = makeSig({ p: 0, D: 0.70, p10: 1500, p50: 2250, p90: 3000, T: 7500, blindKind: 'big', bossName: null });
  const simMap = new Map<string, SimulationSignal>([
    ['hold', baseHold],
    ['buy_joker:api-card-10', makeSig({ p: 0, D: 0.05, p10: 6800, p50: 7425, p90: 7480, T: 7500, blindKind: 'big', bossName: null })],
    ['buy_joker:api-card-11', makeSig({ p: 0, D: 0.70, p10: 1500, p50: 2250, p90: 3000, T: 7500, blindKind: 'big', bossName: null })],
  ]);
  const resWithRelief = assessShopShadow(state, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    simByActionId: simMap,
  });
  const resNoRelief = assessShopShadow(state, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: false,
    simByActionId: simMap,
  });
  const absB23 = resWithRelief.ranked.find(r => r.candidate.action.actionId === 'buy_joker:api-card-10')!;
  const jolB23 = resWithRelief.ranked.find(r => r.candidate.action.actionId === 'buy_joker:api-card-11')!;
  const absB22 = resNoRelief.ranked.find(r => r.candidate.action.actionId === 'buy_joker:api-card-10')!;
  assert.ok(absB23.marginOverHold > absB22.marginOverHold + 0.8, 'alivio de déficit 0/32 debe incrementar margen en 0.25*(wSim+wDelta)*relief');
  assert.ok(absB23.score > jolB23.score, 'candidato 0/32 con P50=99% de T debe superar al 0/32 con P50=30% de T');
  assert.equal(absB23.features.knownFlags.simDeficitRelief, 1);

  // 2) Dedicated `isOffBuildPlanet` feature without reusing `isPureUtilityEarly`, inheriting its weight!
  const nepCand = resWithRelief.ranked.find(r => r.candidate.action.actionId === 'buy_use_planet:api-card-12')!;
  assert.equal(nepCand.features.values.isOffBuildPlanet, 1, 'planeta fuera de intención debe emitir isOffBuildPlanet=1');
  assert.equal(nepCand.features.values.isPureUtilityEarly, 0, 'isPureUtilityEarly no debe reutilizarse para planetas en B2.3');
  const nepLegacy = extractStrategicFeatures(state, nepCand.candidate, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true, continuousDeficit: false,
  });
  assert.equal(nepLegacy.values.isPureUtilityEarly, 1);
  assert.equal(nepLegacy.values.isOffBuildPlanet, undefined);

  // 3) Audit trace exposes continuous regimeMix, interpolated holdThreshold, and deficitLoss/deficitRelief
  const pB2 = resolveShopPolicyProfile({ policy: 'utility-b2-dev', consumer: 'sweep' });
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE, B2_DEV_SHOP_POLICY_PROFILE);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.continuousDeficit, true);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.continuousDeficit, false);
  const fullB2 = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(pB2, { now: () => 0 }));
  const trace = buildDecisionAuditTrace(state, fullB2, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
  });
  assert.ok(Math.abs(trace.regimeMix.survival + trace.regimeMix.growth + trace.regimeMix.endgame - 1) < 1e-9);
  assert.ok(trace.detailedCandidates.some(c => c.actionId === 'hold' && c.deficitLoss !== null && c.deficitRelief === 0));

  // 4) Zero regression on control utility-2.1-mc (flags off)
  const pCtrl = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
  const pDevOff = resolveShopPolicyProfile({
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
  const rCtrl = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(pCtrl, { now: () => 0 }));
  const rOff = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(pDevOff, { now: () => 0 }));
  assert.equal(rCtrl.selectedAction.actionId, rOff.selectedAction.actionId);
  assert.equal(rCtrl.regime, rOff.regime);
  assert.deepEqual(
    rCtrl.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
    rOff.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
  );
});

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HAND_BASES } from '../src/catalog/initial.js';
import type { HandId } from '../src/catalog/initial.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { SHOP_REVEAL_TABLE_B2, SHOP_REVEAL_TABLE_VERSION } from '../src/advisor/models/shop-reveal-b2.js';
import type { ShopRevealTableArtifact, ShopRevealTableEntry } from '../src/advisor/models/shop-reveal-b2.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import { assessShopWithSelectiveSim, buildDecisionAuditTrace } from '../src/advisor/selective-sim.js';
import { choosePackPickPi0, resolveOpenPackMacroPi0 } from '../src/advisor/shadow22/transition.js';
import {
  buildRevealBucketKeys,
  evaluateRevealContinuationReference,
  lookupRevealTableEntry,
  projectRevealBaseState,
} from '../src/advisor/shop-continuation.js';
import { projectEconomicHorizonBreakdown } from '../src/advisor/shop-fallback.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  B2_DEV_SHOP_POLICY_PROFILE,
  V2_1_MC_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveShopPolicyProfile,
} from '../src/advisor/shop-policy-profile.js';
import {
  computeCashOnceLiquidity,
  extractStrategicFeatures,
  resolveLiquidityDeltaWeight,
} from '../src/advisor/strategic-features.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import { assessShopShadow } from '../src/advisor/utility-policy.js';
import type { GameStateV02 } from '../src/state/model.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
}

async function loadAdviceMod(): Promise<LiveAdviceModule> {
  return import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as Promise<LiveAdviceModule>;
}

const HAND_NAME_TO_ID: readonly (readonly [string, HandId])[] = [
  ['High Card', 'high_card'],
  ['Pair', 'pair'],
  ['Two Pair', 'two_pair'],
  ['Three of a Kind', 'three_kind'],
  ['Straight', 'straight'],
  ['Flush', 'flush'],
  ['Full House', 'full_house'],
  ['Four of a Kind', 'four_kind'],
  ['Straight Flush', 'straight_flush'],
  ['Five of a Kind', 'five_kind'],
  ['Flush House', 'flush_house'],
  ['Flush Five', 'flush_five'],
];

const BASE_HANDS = Object.fromEntries(
  HAND_NAME_TO_ID.map(([name, id]) => {
    const [chips, mult] = HAND_BASES[id];
    return [name, { level: 1, chips, mult, played: 0, played_this_round: 0 }];
  }),
);

function makeJoker(id: number, key: string, label: string, sell = 2, effect = '') {
  return { id, key, label, set: 'JOKER', state: [], modifier: {}, cost: { sell }, value: { effect } };
}

function makeVisibleShop({
  ante = 4,
  money = 28,
  rerollCost = 5,
  nextKind = 'big' as 'small' | 'big' | 'boss',
  smallScore = 5000,
  bigScore = 7500,
  bossScore = 10000,
  bossName = 'The Hook',
  jokers = [
    makeJoker(1, 'j_joker', 'Joker', 2, '+4 Mult'),
    makeJoker(2, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
  ],
  shopCards = [
    { id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
    { id: 11, key: 'j_golden', label: 'Golden Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 6, sell: 3 }, value: { effect: 'Earn $4 at end of round' } },
    { id: 12, key: 'j_mail', label: 'Mail-In Rebate', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Earn $5 for each discarded King' } },
  ],
  packs = [
    { id: 20, key: 'p_arcana_normal_1', label: 'Arcana Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } },
    { id: 21, key: 'p_celestial_mega_1', label: 'Mega Celestial Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 8, sell: 0 } },
  ],
  usedVouchers = {} as Record<string, string>,
  hands = BASE_HANDS,
} = {}) {
  const blinds = nextKind === 'small'
    ? {
        small: { status: 'UPCOMING', score: smallScore },
        big: { status: 'UPCOMING', score: bigScore },
        boss: { status: 'UPCOMING', name: bossName, score: bossScore },
      }
    : nextKind === 'big'
      ? {
          small: { status: 'DEFEATED', score: smallScore },
          big: { status: 'UPCOMING', score: bigScore },
          boss: { status: 'UPCOMING', name: bossName, score: bossScore },
        }
      : {
          small: { status: 'DEFEATED', score: smallScore },
          big: { status: 'DEFEATED', score: bigScore },
          boss: { status: 'UPCOMING', name: bossName, score: bossScore },
        };
  return {
    state: 'SHOP',
    ante_num: ante,
    round_num: ante * 3 - (nextKind === 'small' ? 3 : nextKind === 'big' ? 2 : 1),
    won: false,
    money,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: rerollCost },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: 0, cards: [] },
    packs: { count: packs.length, cards: packs },
    used_vouchers: usedVouchers,
    blinds,
    hands,
  };
}

function makeTracker(ante = 4, lastKind: 'small' | 'big' | 'boss' = 'small', runId = 'b2-cont') {
  return {
    runId,
    revision: 1,
    lastCleared: { ante: lastKind === 'boss' ? Math.max(1, ante - 1) : ante, kind: lastKind },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
}

function makeSim(winRate: number, baseWinRate: number, overrides: Partial<SimulationSignal> = {}): SimulationSignal {
  return {
    baseWinRate,
    candidateWinRate: winRate,
    candidateSpareHandRate: 0,
    samples: 32,
    winCount: Math.round(winRate * 32),
    relativeDeficit: Math.max(0, 1 - winRate),
    quantiles: { p10: 5000, p50: 8000, p90: 12000 },
    provenance: 'simulated',
    scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 },
    ...overrides,
  };
}

function makeMockRevealTable(entries: Record<string, ShopRevealTableEntry>, promoted = true): ShopRevealTableArtifact {
  return {
    tableVersion: SHOP_REVEAL_TABLE_VERSION,
    compiledAt: '2026-12-27T00:00:00Z',
    unlockProfile: 'initially_unlocked',
    minSeeds: 30,
    coveragePct: promoted ? 95 : 10,
    tableRegretVsRef: 0.05,
    b24RegretVsRef: 0.25,
    promoted,
    trainSeedCount: 90,
    corpusHash: 'test-corpus',
    tableHash: 'test-table-hash',
    entries,
  };
}

test('PR B2.5 cashOnce: liquidez única sin doble conteo, horizonte por rondas, Bull/Bootstraps y jefe final', async () => {
  const adviceMod = await loadAdviceMod();
  const state = adviceMod.adaptLiveState(makeVisibleShop({ money: 25 }), makeTracker(4, 'small'), { phaseA: 'A2-2b' }).state;
  const holdSim = makeSim(0.8, 0.8);
  const cands = generateShopCandidates(state);
  const buyGolden = cands.find(c => c.boughtJokerCatalogId === 'golden_joker')!;
  const buyMail = cands.find(c => c.boughtJokerCatalogId === 'mail')!;
  const holdCand = cands.find(c => c.action.kind === 'hold')!;

  const bdBase = projectEconomicHorizonBreakdown(state, 25, 3, false)!;
  assert.equal(bdBase.roundDeltas.length, bdBase.roundsProjected);
  assert.equal(bdBase.principal + bdBase.roundDeltas.reduce((a, b) => a + b, 0), bdBase.total);

  // Under cashOnce, all 8 legacy cash features are 0 and replaced by single liquidityDeltaNorm;
  // modeled econ (Golden Joker) is removed from addsEconEngine while unmodeled econ (Mail) is preserved.
  const simMap = new Map<string, SimulationSignal>([
    ['hold', holdSim],
    [buyGolden.action.actionId, makeSim(0.8, 0.8)],
    [buyMail.action.actionId, makeSim(0.8, 0.8)],
  ]);
  const fHold = extractStrategicFeatures(state, holdCand, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
    nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true, cashOnce: true,
    simByActionId: simMap,
  });
  const fGolden = extractStrategicFeatures(state, buyGolden, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
    nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true, cashOnce: true,
    simByActionId: simMap,
  });
  const fMail = extractStrategicFeatures(state, buyMail, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
    nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true, cashOnce: true,
    simByActionId: simMap,
  });

  const replacedCashKeys = [
    'moneyAfterNorm', 'interestLostNorm', 'staysAboveInterestCap', 'exceedsInterestCapBefore',
    'holdExcessCashOverCap', 'spendRatio', 'immediateNetCashGainNorm', 'deltaHorizonCash3RNorm',
  ];
  for (const k of replacedCashKeys) {
    assert.equal(fHold.values[k], 0, `${k} debe ser 0 bajo cashOnce (hold)`);
    assert.equal(fGolden.values[k], 0, `${k} debe ser 0 bajo cashOnce (Golden)`);
  }
  assert.equal(fHold.values.liquidityDeltaNorm, 0, 'hold tiene liquidez delta 0');
  assert.equal(fGolden.knownFlags.liquidityDeltaNorm, 1);
  assert.equal(fGolden.values.addsEconEngine, 0, 'Golden Joker ya proyectado en B(y) -> 0 en addsEconEngine');
  assert.ok((fMail.values.addsEconEngine ?? 0) > 0, 'Mail no modelado en horizonte -> se conserva en addsEconEngine');

  // Interest threshold & shortfall: dipping below R=$25 ($25 -> $21) costs more liquidity than spending surplus ($30 -> $26)
  const atCap = computeCashOnceLiquidity({
    moneyBefore: 25, moneyAfter: 21, reserve: 25, hasManualReserve: false,
    isFinalBoss: false, ownsCashScaler: false, holdSim, candSim: holdSim,
    baseBreakdown: bdBase, afterBreakdown: projectEconomicHorizonBreakdown(state, 21, 3, false),
  });
  const aboveCap = computeCashOnceLiquidity({
    moneyBefore: 30, moneyAfter: 26, reserve: 25, hasManualReserve: false,
    isFinalBoss: false, ownsCashScaler: false, holdSim, candSim: holdSim,
    baseBreakdown: projectEconomicHorizonBreakdown(state, 30, 3, false),
    afterBreakdown: projectEconomicHorizonBreakdown(state, 26, 3, false),
  });
  assert.ok(atCap.liquidityDeltaNorm < aboveCap.liquidityDeltaNorm, 'romper tope/reserva cuesta más liquidez que gastar excedente');
  assert.equal(atCap.deltaShortfall, 4);
  assert.equal(aboveCap.deltaShortfall, 0);

  // Losing an interest bracket below $25 ($6 -> $0) costs strictly more liquidity than keeping the bracket ($9 -> $5)
  const loseBracket = computeCashOnceLiquidity({
    moneyBefore: 6, moneyAfter: 0, reserve: 25, interestCap: 25, hasManualReserve: false,
    isFinalBoss: false, ownsCashScaler: false, holdSim, candSim: holdSim,
    baseBreakdown: projectEconomicHorizonBreakdown(state, 6, 3, false),
    afterBreakdown: projectEconomicHorizonBreakdown(state, 0, 3, false),
  });
  const keepBracket = computeCashOnceLiquidity({
    moneyBefore: 9, moneyAfter: 5, reserve: 25, interestCap: 25, hasManualReserve: false,
    isFinalBoss: false, ownsCashScaler: false, holdSim, candSim: holdSim,
    baseBreakdown: projectEconomicHorizonBreakdown(state, 9, 3, false),
    afterBreakdown: projectEconomicHorizonBreakdown(state, 5, 3, false),
  });
  assert.ok(loseBracket.liquidityDeltaNorm < keepBracket.liquidityDeltaNorm - 0.3, 'perder tramo de interés bajo $25 debe penalizar liquidez más que gastar dentro del mismo tramo');
  assert.ok((resolveLiquidityDeltaWeight(UTILITY_MODEL_V2_1_BT.regimes.growth.weights) ?? 0) > UTILITY_MODEL_V2_1_BT.regimes.growth.weights.deltaHorizonCash3RNorm!);
  assert.equal(resolveLiquidityDeltaWeight({ liquidityDeltaNorm: 1.23, deltaHorizonCash3RNorm: 1.0, interestLostNorm: -1.6 }), 1.23);

  // Without MC: compares only Δprincipal and sets known = 0
  const noMcLiq = computeCashOnceLiquidity({
    moneyBefore: 30, moneyAfter: 24, reserve: 25, hasManualReserve: false,
    isFinalBoss: false, ownsCashScaler: false, holdSim: undefined, candSim: undefined,
    baseBreakdown: bdBase, afterBreakdown: bdBase,
  });
  assert.equal(noMcLiq.known, 0);
  assert.ok(Math.abs(noMcLiq.liquidityDeltaNorm - (-7 / 20)) < 1e-9);

  // Final Boss without Bull/Bootstraps: post-round cash has 0 value (unless manual reserve); with Bull it is preserved!
  const finalNoBull = computeCashOnceLiquidity({
    moneyBefore: 30, moneyAfter: 10, reserve: 0, hasManualReserve: false,
    isFinalBoss: true, ownsCashScaler: false, holdSim, candSim: holdSim,
    baseBreakdown: bdBase, afterBreakdown: bdBase,
  });
  assert.equal(finalNoBull.liquidityDeltaNorm, 0);

  const finalManualRes = computeCashOnceLiquidity({
    moneyBefore: 30, moneyAfter: 10, reserve: 20, hasManualReserve: true,
    isFinalBoss: true, ownsCashScaler: false, holdSim, candSim: holdSim,
    baseBreakdown: bdBase, afterBreakdown: bdBase,
  });
  assert.ok(finalManualRes.liquidityDeltaNorm < 0, 'reserva manual en jefe final se respeta');

  const finalWithBull = computeCashOnceLiquidity({
    moneyBefore: 30, moneyAfter: 10, reserve: 25, hasManualReserve: false,
    isFinalBoss: true, ownsCashScaler: true, holdSim, candSim: holdSim,
    baseBreakdown: projectEconomicHorizonBreakdown(state, 30, 3, false),
    afterBreakdown: projectEconomicHorizonBreakdown(state, 10, 3, false),
  });
  assert.ok(finalWithBull.liquidityDeltaNorm < 0, 'Bull/Bootstraps conservan valor de caja en jefe final');
});

test('PR B2.5 referencia offline: identidad degenerada, esperanza exacta en pool enumerado, invarianza H1, Flash, Red Card, Mega y 5/5 Buffoon', async () => {
  const adviceMod = await loadAdviceMod();
  const visA = makeVisibleShop({
    ante: 3,
    money: 24,
    bigScore: 3000,
    bossScore: 4000,
    jokers: [
      makeJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      makeJoker(2, 'j_flash', 'Flash Card', 2, '+2 Mult per reroll (Currently +4 Mult)'),
    ],
    shopCards: [
      { id: 10, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'X3 Mult' } },
    ],
    packs: [
      { id: 20, key: 'p_buffoon_normal_1', label: 'Buffoon Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } },
      { id: 21, key: 'p_celestial_mega_1', label: 'Mega Celestial Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 8, sell: 0 } },
    ],
  });
  const stateA = adviceMod.adaptLiveState(visA, makeTracker(3, 'small', 'run-alpha'), { phaseA: 'A2-2b' }).state;
  // Identical public state with DIFFERENT runId and different revision (different hidden history)
  const stateB = adviceMod.adaptLiveState(visA, { ...makeTracker(3, 'small', 'run-beta'), revision: 77 }, { phaseA: 'A2-2b' }).state;

  const candsA = generateShopCandidates(stateA);
  const candsB = generateShopCandidates(stateB);
  const rerollA = candsA.find(c => c.action.kind === 'reroll')!;
  const rerollB = candsB.find(c => c.action.kind === 'reroll')!;
  const buffoonA = candsA.find(c => c.action.kind === 'open_pack' && c.action.metadata.packFamily === 'buffoon')!;
  const megaCelA = candsA.find(c => c.action.kind === 'open_pack' && c.action.metadata.packFamily === 'celestial')!;

  // 1) Flash Card safe effect in y₀ (+2 Mult applied once, no double-counted heuristic bonus)
  const y0Reroll = projectRevealBaseState(stateA, rerollA);
  const flashBefore = stateA.observed.jokers.status === 'known' ? stateA.observed.jokers.value.find(j => j.catalogId === 'flash') : undefined;
  const flashAfter = y0Reroll.observed.jokers.status === 'known' ? y0Reroll.observed.jokers.value.find(j => j.catalogId === 'flash') : undefined;
  assert.equal(flashBefore?.counters.mult?.status === 'known' ? flashBefore.counters.mult.value : -1, 4);
  assert.equal(flashAfter?.counters.mult?.status === 'known' ? flashAfter.counters.mult.value : -1, 6);

  // 2) H1 invariance: same public info + different runId/revision -> bit-for-bit identical reference output
  const refA = evaluateRevealContinuationReference(stateA, rerollA, { samples: 6, mcSamples: 16 });
  const refB = evaluateRevealContinuationReference(stateB, rerollB, { samples: 6, mcSamples: 16 });
  assert.equal(refA.ok, true);
  assert.equal(refB.ok, true);
  assert.deepEqual(refA.meanDeltaF, refB.meanDeltaF);
  assert.equal(refA.meanDeltaJ, refB.meanDeltaJ);
  assert.equal(refA.totalMargin, refB.totalMargin);

  // 3) Degenerate distribution exact identity: Buffoon Pack ($4) yielding Cavendish ($0 extra) === buying Cavendish ($4) directly!
  const buyCav = candsA.find(c => c.boughtJokerCatalogId === 'cavendish')!;
  const degBuffoon = evaluateRevealContinuationReference(stateA, buffoonA, {
    mcSamples: 32,
    enumeratedOutcomes: [
      { weight: 1, packEntries: [{ kind: 'joker', catalogId: 'cavendish', rarity: 3, edition: 'base', stickers: [] }] },
    ],
  });
  assert.equal(degBuffoon.ok, true);
  const degEntries: Record<string, ShopRevealTableEntry> = {};
  for (const p of [0.2, 0.5, 0.9]) {
    for (const c of candsA) {
      if (c.action.kind !== 'reroll' && c.action.kind !== 'open_pack') continue;
      const k = buildRevealBucketKeys(stateA, c, p)![2];
      degEntries[k] = c.action.actionId === buffoonA.action.actionId
        ? { meanDeltaF: degBuffoon.meanDeltaF, meanDeltaJ: degBuffoon.meanDeltaJ, seedCount: 40, stateCount: 40, standardErrorJ: 0, backoffLevel: 2 }
        : { meanDeltaF: {}, meanDeltaJ: 0, seedCount: 40, stateCount: 40, standardErrorJ: 0, backoffLevel: 2 };
    }
  }
  const directCavAssess = assessShopWithSelectiveSim(stateA, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
    nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true,
    cashOnce: true,
    revealContinuation: true,
    allowShadowRevealTable: true,
    revealTable: makeMockRevealTable(degEntries),
    selectiveSim: { engine: 'fast-mc', samples: 32, maxCandidates: 4, uncertaintyThreshold: 0, budgetMs: 200, strictObservedCounters: true, shop2B: true, nextBlindScenario: true, now: () => 0 },
  });
  assert.equal(directCavAssess.revealContinuationActive, true);
  assert.equal(directCavAssess.evFallback, false);
  // Verify Buffoon with degenerate Cavendish outcome matches BOTH degBuffoon.totalMargin AND direct buy Cavendish margin!
  const buffoonScored = directCavAssess.ranked.find(r => r.candidate.action.actionId === buffoonA.action.actionId)!;
  const cavScored = directCavAssess.ranked.find(r => r.candidate.action.actionId === buyCav.action.actionId)!;
  assert.ok(Math.abs(buffoonScored.marginOverHold - degBuffoon.totalMargin) < 0.005, `lookup (${buffoonScored.marginOverHold}) === ref (${degBuffoon.totalMargin})`);
  assert.ok(Math.abs(cavScored.marginOverHold - degBuffoon.totalMargin) < 0.005, `degenerada (${degBuffoon.totalMargin}) === compra directa (${cavScored.marginOverHold})`);

  // 4) Exact expectation on a small 2-outcome enumerated pool: E[ΔF] = 0.25*ΔF1 + 0.75*ΔF2
  const out1 = evaluateRevealContinuationReference(stateA, buffoonA, {
    mcSamples: 16,
    enumeratedOutcomes: [{ weight: 1, packEntries: [{ kind: 'joker', catalogId: 'cavendish', rarity: 3, edition: 'base', stickers: [] }] }],
  });
  const out2 = evaluateRevealContinuationReference(stateA, buffoonA, {
    mcSamples: 16,
    enumeratedOutcomes: [{ weight: 1, packEntries: [{ kind: 'joker', catalogId: 'joker', rarity: 1, edition: 'base', stickers: [] }] }],
  });
  const mixOut = evaluateRevealContinuationReference(stateA, buffoonA, {
    mcSamples: 16,
    enumeratedOutcomes: [
      { weight: 0.25, packEntries: [{ kind: 'joker', catalogId: 'cavendish', rarity: 3, edition: 'base', stickers: [] }] },
      { weight: 0.75, packEntries: [{ kind: 'joker', catalogId: 'joker', rarity: 1, edition: 'base', stickers: [] }] },
    ],
  });
  assert.equal(mixOut.ok, true);
  assert.ok(
    Math.abs(mixOut.totalMargin - (0.25 * out1.totalMargin + 0.75 * out2.totalMargin)) < 1e-4,
    'esperanza exacta en pool pequeño enumerado',
  );

  // 5) Mega Celestial Pack resolves 2 picks cleanly without duplicating the same card
  const megaMacro = resolveOpenPackMacroPi0(stateA, {
    offerId: megaCelA.action.offerId!,
    choose: 2,
    entries: [
      { kind: 'planet', catalogId: 'c_mercury' },
      { kind: 'planet', catalogId: 'c_uranus' },
      { kind: 'planet', catalogId: 'c_jupiter' },
    ],
  });
  assert.equal(megaMacro.ok, true);
  assert.equal(megaMacro.picks.length, 2);
  assert.equal(megaMacro.picks.every(p => p.action === 'pick'), true);
  const megaRef = evaluateRevealContinuationReference(stateA, megaCelA, {
    mcSamples: 16,
    enumeratedOutcomes: [{
      weight: 1,
      packEntries: [
        { kind: 'planet', catalogId: 'c_mercury' },
        { kind: 'planet', catalogId: 'c_uranus' },
        { kind: 'planet', catalogId: 'c_jupiter' },
      ],
    }],
  });
  assert.equal(megaRef.ok, true);
  assert.equal(megaRef.validSamples, 1);
  assert.ok(megaRef.expectedDeltaMargin > 0, 'Mega Celestial de 2 planetas útiles aporta ΔEV positivo');

  // 6) Reroll with zero affordable follow-up ($5 money, $5 reroll -> $0 left, all sampled jokers cost $4+) -> ΔF = 0, ΔJ = 0
  const brokeState = adviceMod.adaptLiveState(
    makeVisibleShop({ ante: 3, money: 5, rerollCost: 5, jokers: [makeJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult')], shopCards: [], packs: [] }),
    makeTracker(3, 'small'),
    { phaseA: 'A2-2b' },
  ).state;
  const brokeReroll = generateShopCandidates(brokeState).find(c => c.action.kind === 'reroll')!;
  const brokeRef = evaluateRevealContinuationReference(brokeState, brokeReroll, {
    mcSamples: 16,
    enumeratedOutcomes: [{
      weight: 1,
      rerollOffers: [
        { kind: 'joker', catalogId: 'cavendish', rarity: 3, edition: 'base', stickers: [], price: 4, sellValue: 2 },
        { kind: 'joker', catalogId: 'abstract_joker', rarity: 1, edition: 'base', stickers: [], price: 4, sellValue: 2 },
      ],
    }],
  });
  assert.equal(brokeRef.ok, true);
  assert.deepEqual(brokeRef.meanDeltaF, {});
  assert.equal(brokeRef.meanDeltaJ, 0);

  // 7) 5/5 Buffoon skips cleanly (no joker added) + Red Card skips off-build Celestial (+3 Mult)
  const full5Vis = makeVisibleShop({
    ante: 4,
    money: 25,
    jokers: [
      makeJoker(1, 'j_red_card', 'Red Card', 2, '+3 Mult per skipped pack (Currently +6 Mult)'),
      makeJoker(2, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      makeJoker(3, 'j_sly', 'Sly Joker', 2, '+50 Chips'),
      makeJoker(4, 'j_banner', 'Banner', 2, '+30 Chips'),
      makeJoker(5, 'j_joker', 'Joker', 2, '+4 Mult'),
    ],
    packs: [{ id: 20, key: 'p_buffoon_normal_1', label: 'Buffoon Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } }],
    hands: { ...BASE_HANDS, Pair: { level: 3, chips: 40, mult: 4, played: 10, played_this_round: 0 } },
  });
  const full5State = adviceMod.adaptLiveState(full5Vis, makeTracker(4, 'small'), { phaseA: 'A2-2b' }).state;
  const buffoonPick55 = choosePackPickPi0({
    state: full5State,
    entries: [{ kind: 'joker', catalogId: 'cavendish', rarity: 3, edition: 'base', stickers: [] }],
  });
  assert.equal(buffoonPick55.action, 'skip', 'a 5/5 no adjudicar comodín de Buffoon');

  const redCardOffBuildCel = choosePackPickPi0({
    state: full5State,
    entries: [
      { kind: 'planet', catalogId: 'c_neptune' },
      { kind: 'planet', catalogId: 'c_mars' },
    ],
  });
  assert.equal(redCardOffBuildCel.action, 'skip', 'Red Card omite Celestial fuera de intención');
});

test('PR B2.5 evFallback sin mezclar escalas, supervivencia s ∈ [0,1], trazabilidad y no-regresión de utility-2.1-mc', async () => {
  const adviceMod = await loadAdviceMod();
  const state = adviceMod.adaptLiveState(makeVisibleShop({ money: 26 }), makeTracker(4, 'small'), { phaseA: 'A2-2b' }).state;
  const cands = generateShopCandidates(state);
  const reroll = cands.find(c => c.action.kind === 'reroll')!;
  const packs = cands.filter(c => c.action.kind === 'open_pack');

  // 1) Shadow table (default SHOP_REVEAL_TABLE_B2 when promoted=false) or missing support -> whole-shop evFallback to B2.4!
  const b24Opts = {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
    nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true,
    selectiveSim: { engine: 'fast-mc' as const, samples: 32 as const, maxCandidates: 4, uncertaintyThreshold: 0, budgetMs: 200, strictObservedCounters: true, shop2B: true, nextBlindScenario: true, now: () => 0 },
  };
  const b24Res = assessShopWithSelectiveSim(state, b24Opts);

  const emptyTable = makeMockRevealTable({}, true);
  const fbRes = assessShopWithSelectiveSim(state, {
    ...b24Opts,
    cashOnce: true,
    revealContinuation: true,
    revealTable: emptyTable,
  });
  assert.equal(fbRes.evFallback, true);
  assert.equal(fbRes.evFallbackReason, 'insufficient_support');
  assert.equal(fbRes.revealContinuationActive, false);
  assert.deepEqual(
    fbRes.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
    b24Res.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
    'en evFallback toda la tienda usa exactamente el ranking B2.4 (cero mezcla de escalas)',
  );

  // Unknown deck -> evFallback: unknown_deck
  const unkDeckState: GameStateV02 = {
    ...state,
    observed: { ...state.observed, deck: { status: 'unknown', reason: 'mazo oculto' } },
  };
  const unkFb = assessShopShadow(unkDeckState, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
    nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true,
    cashOnce: true, revealContinuation: true, revealTable: emptyTable,
  });
  assert.equal(unkFb.evFallback, true);
  assert.equal(unkFb.evFallbackReason, 'unknown_deck');

  // 2) Full supported table across s = 0, s = 0.5, s = 1 -> unified B2.5 scale active, isHoldAction = 0, heuristic pack/reroll zeroed!
  const entriesForAllRisk: Record<string, ShopRevealTableEntry> = {};
  for (const p of [0.2, 0.55, 0.9]) {
    for (const r of [reroll, ...packs]) {
      const k2 = buildRevealBucketKeys(state, r, p)![2];
      entriesForAllRisk[k2] = {
        meanDeltaF: { deltaProxyLogScore: r.action.kind === 'reroll' ? 0.12 : 0.25 },
        meanDeltaJ: 0,
        seedCount: 45,
        stateCount: 90,
        standardErrorJ: 0.01,
        backoffLevel: 2,
      };
    }
  }
  const fullTable = makeMockRevealTable(entriesForAllRisk, true);
  for (const p of [0.2, 0.65, 0.9]) {
    const simMap = new Map<string, SimulationSignal>([['hold', makeSim(p, p)]]);
    for (const c of cands) {
      if (c.action.actionId !== 'hold') simMap.set(c.action.actionId, makeSim(p, p, { provenance: 'inherited' }));
    }
    const active = assessShopShadow(state, {
      model: UTILITY_MODEL_V2_1_BT,
      calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
      nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true,
      cashOnce: true, revealContinuation: true, revealTable: fullTable,
      simByActionId: simMap,
    });
    assert.equal(active.evFallback, false);
    assert.equal(active.revealContinuationActive, true);
    const holdItem = active.ranked.find(r => r.candidate.action.kind === 'hold')!;
    const rerollItem = active.ranked.find(r => r.candidate.action.kind === 'reroll')!;
    const packItem = active.ranked.find(r => r.candidate.action.kind === 'open_pack')!;
    assert.equal(holdItem.features.values.isHoldAction, 0, 'isHoldAction eliminado del margen centrado');
    assert.equal(rerollItem.features.values.rerollOverCapValue, 0);
    assert.equal(rerollItem.features.values.rerollCostPenalty, 0);
    assert.equal(rerollItem.features.values.revealsHiddenInfo, 0);
    assert.equal(packItem.features.values.packEvNetNorm, 0);
    assert.equal(packItem.features.values.packRecommendedSignal, 0);
    assert.equal(packItem.features.values.revealsHiddenInfo, 0);
  }

  // 3) Audit trace reports evFallback & reveal table metadata
  const trace = buildDecisionAuditTrace(state, fbRes, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true, mcRegime: true, shop2B: true,
    nextBlindScenario: true, continuousDeficit: true, swapOpportunityCost: true,
    cashOnce: true, revealContinuation: true,
  });
  assert.equal(trace.evFallback, true);
  assert.equal(trace.evFallbackReason, 'insufficient_support');
  assert.equal(trace.revealTableVersion, SHOP_REVEAL_TABLE_B2.tableVersion);
  assert.equal(trace.revealTableHash, SHOP_REVEAL_TABLE_B2.tableHash);

  // 4) Bucket backoff lookup prefers level 0 > 1 > 2 and enforces minSeeds >= 30
  const keys = buildRevealBucketKeys(state, reroll, 0.8)!;
  assert.equal(lookupRevealTableEntry(makeMockRevealTable({ [keys[0]]: { meanDeltaF: {}, meanDeltaJ: 0, seedCount: 29, stateCount: 50, standardErrorJ: 0, backoffLevel: 0 } }), keys), null);
  const hit2 = lookupRevealTableEntry(makeMockRevealTable({ [keys[2]]: { meanDeltaF: {}, meanDeltaJ: 0.1, seedCount: 35, stateCount: 70, standardErrorJ: 0, backoffLevel: 2 } }), keys);
  assert.equal(hit2?.backoffLevel, 2);

  // 5) Control profile (utility-2.1-mc, flags off) 100% zero regression
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.cashOnce, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.revealContinuation, false);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE, B2_DEV_SHOP_POLICY_PROFILE);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.cashOnce, true);
  const pCtrl = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
  const pDevOff = resolveShopPolicyProfile({
    policy: 'utility-b2-dev',
    b2Flags: { nextBlindScenario: false, continuousDeficit: false, swapOpportunityCost: false, cashOnce: false, revealContinuation: false, btRecalibrated: false },
    consumer: 'sweep',
  });
  const resCtrl = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(pCtrl, { now: () => 0 }));
  const resOff = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(pDevOff, { now: () => 0 }));
  assert.deepEqual(
    resCtrl.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
    resOff.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
  );
});

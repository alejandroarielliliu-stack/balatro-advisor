import test from 'node:test';
import assert from 'node:assert/strict';
import { standardDeck, HAND_BASES } from '../src/catalog/initial.js';
import type { HandId } from '../src/catalog/initial.js';
import { createNewRun } from '../src/run/start.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { HAND_LEVEL_DELTAS } from '../src/rules/random-jokers.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { resolveShopPolicyProfile, resolveModelForShopPolicyProfile } from '../src/advisor/shop-policy-profile.js';
import { assessBossScore } from '../src/advisor/skip-tag-strategy.js';
import { decideConfiguredSkipTag } from '../src/advisor/blind-tag-guidance.js';
import {
  computeTacticalCashReserve,
  extractStrategicFeatures,
} from '../src/advisor/strategic-features.js';
import { scoreFeatureVector } from '../src/advisor/utility-policy.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import type { BlindSurvivalEstimate } from '../src/advisor/next-blind-survival.js';
import { known, success } from './helpers.js';

const b2Profile = resolveShopPolicyProfile({ policy: 'utility-b2-dev', phaseA: 'A2-2b' });
const b2Model = resolveModelForShopPolicyProfile(b2Profile);

function makeHandBases(levels: Partial<Record<HandId, number>> = {}) {
  const values = Object.fromEntries(
    (Object.keys(HAND_BASES) as HandId[]).map(h => {
      const lvl = levels[h] ?? 1;
      const [bc, bm] = HAND_BASES[h];
      const [dc, dm] = HAND_LEVEL_DELTAS[h];
      return [h, known({ level: lvl, chips: bc + dc * (lvl - 1), mult: bm + dm * (lvl - 1) })];
    }),
  ) as Record<HandId, ReturnType<typeof known<{ level: number; chips: number; mult: number }>>>;
  return known({ values });
}

function makeShopState(opts: {
  ante: number;
  kind: 'small' | 'big' | 'boss';
  bossId: string;
  target: number;
  bossTarget?: number;
  money: number;
  rerollCost?: number;
  hands?: number;
  discards?: number;
  jokers: (s: GameStateV02) => JokerInstance[];
  handLevels?: Partial<Record<HandId, number>>;
}): GameStateV02 {
  const base = success(createNewRun({
    runId: 'paso4-test',
    deckId: 'blue',
    updatedAt: '2026-12-29T00:00:00.000Z',
    profileConfirmed: true,
  }));
  base.phase = 'shop';
  base.phaseData = { origin: known({ ante: opts.ante, kind: opts.kind === 'boss' ? 'big' : 'small' }) };
  base.observed.deck = known({ cards: standardDeck() });
  base.observed.money = known(opts.money);
  base.observed.resources.handsPerRound = known(opts.hands ?? 5);
  base.observed.resources.discardsPerRound = known(opts.discards ?? 3);
  base.observed.resources.handSize = known(8);
  base.observed.resources.jokerSlots = known(5);
  base.observed.handBases = makeHandBases(opts.handLevels);
  base.observed.nextBlind = known({
    ante: opts.ante,
    kind: opts.kind,
    bossId: known(opts.kind === 'boss' ? opts.bossId : 'none'),
    target: known(opts.target),
    reward: known(opts.kind === 'boss' ? 5 : 4),
  });
  base.observed.visibleBoss = known({
    ante: opts.ante,
    kind: 'boss',
    bossId: known(opts.bossId),
    target: known(opts.bossTarget ?? (opts.kind === 'boss' ? opts.target : opts.target * 2)),
    reward: known(5),
  });
  const rr = opts.rerollCost ?? 5;
  base.observed.jokerContext = known({
    rerollCost: known(rr),
    visibleRerollCost: known(rr),
    tarotsUsed: known(0),
    consumables: known([]),
    consumableSlots: known(2),
  });
  base.observed.jokers = known(opts.jokers(base));
  base.observed.shop = known({
    shopId: 'shop-paso4',
    cardOffers: [],
    voucherOffers: [],
    packOffers: [],
    ignoredOtherOffers: [],
  });
  return base;
}

function makeSig(p: number, blindKind: 'small' | 'big' | 'boss', ante: number, targetChips: number, bossName: string | null, nextBlindBaseWinRate?: number): SimulationSignal {
  return {
    baseWinRate: p,
    candidateWinRate: p,
    candidateSpareHandRate: p >= 0.8 ? 0.5 : 0,
    provenance: 'simulated',
    samples: 32,
    scenario: { blindKind, ante, bossName, targetChips },
    ...(nextBlindBaseWinRate !== undefined ? { nextBlindBaseWinRate } : {}),
  };
}

function evalRerollVsHold(state: GameStateV02, holdSim: SimulationSignal) {
  const cands = generateShopCandidates(state, { simulated: false });
  const rerollCand = cands.find(c => c.action.kind === 'reroll');
  const holdCand = cands.find(c => c.action.kind === 'hold')!;
  assert.ok(rerollCand, 'expected legal reroll candidate');
  const baseProxy = estimatePartialRunScore(state, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  const simMap = new Map<string, SimulationSignal>([
    ['hold', holdSim],
    [rerollCand.action.actionId, { ...holdSim, provenance: 'inherited' }],
  ]);
  const ctx = {
    baseProxy,
    simByActionId: simMap,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
    cashOnce: true,
  };
  const rFeat = extractStrategicFeatures(state, rerollCand, ctx);
  const hFeat = extractStrategicFeatures(state, holdCand, ctx);
  return {
    rFeat,
    hFeat,
    rScore: scoreFeatureVector(rFeat, b2Model),
    hScore: scoreFeatureVector(hFeat, b2Model),
  };
}

test('B-01 (Bull survival reroll): enables rerolls under crisis with surplus, freezes safe/low-cash/streak-capped runs', () => {
  const bullJokers = (s: GameStateV02) => [
    freshJokerInstance('bull', 'j-bull', 'base', s),
    freshJokerInstance('abstract_joker', 'j-abs', 'base', s),
    freshJokerInstance('fortune_teller', 'j-ft', 'base', s),
    freshJokerInstance('photograph', 'j-photo', 'base', s),
    freshJokerInstance('card_sharp', 'j-cs', 'base', s),
  ];

  // 1) Ante 8 Violet Vessel non-final shop, $110 cash, baseWin = 0%: reroll enabled & beats hold!
  const vvSmall = makeShopState({
    ante: 8, kind: 'small', bossId: 'violet_vessel', target: 50000, bossTarget: 300000, money: 110, jokers: bullJokers,
  });
  const vvSmallRes = evalRerollVsHold(vvSmall, makeSig(0, 'boss', 8, 300000, 'violet_vessel', 1.0));
  assert.ok((vvSmallRes.rFeat.values.rerollOverCapValue ?? 0) >= 0.75, `expected B-01 rerollOverCapValue >= 0.75, got ${vvSmallRes.rFeat.values.rerollOverCapValue}`);
  assert.ok(vvSmallRes.rScore > vvSmallRes.hScore, `expected Bull crisis reroll (${vvSmallRes.rScore}) > hold (${vvSmallRes.hScore})`);

  // 2) Ante 8 Violet Vessel final boss shop, $110 cash, baseWin = 0%: reroll enabled & beats hold!
  const vvFinal = makeShopState({
    ante: 8, kind: 'boss', bossId: 'violet_vessel', target: 300000, bossTarget: 300000, money: 110, jokers: bullJokers,
  });
  const vvFinalRes = evalRerollVsHold(vvFinal, makeSig(0, 'boss', 8, 300000, 'violet_vessel'));
  assert.ok((vvFinalRes.rFeat.values.rerollOverCapValue ?? 0) >= 0.75);
  assert.ok(vvFinalRes.rScore > vvFinalRes.hScore);

  // 3) 8DEAC8L3 case: Ante 8 Violet Vessel final shop, $23 cash, baseWin = 19% ($23 -> $18 >= $6): reroll beats hold!
  const lowFinal = makeShopState({
    ante: 8, kind: 'boss', bossId: 'violet_vessel', target: 300000, bossTarget: 300000, money: 23, jokers: bullJokers,
  });
  const lowFinalRes = evalRerollVsHold(lowFinal, makeSig(0.19, 'boss', 8, 300000, 'violet_vessel'));
  assert.ok((lowFinalRes.rFeat.values.rerollOverCapValue ?? 0) >= 0.75);
  assert.ok(lowFinalRes.rScore > lowFinalRes.hScore, `expected 8DEAC8L3 Bull final reroll (${lowFinalRes.rScore}) > hold (${lowFinalRes.hScore})`);

  // 4) Safe Bull runs stay strictly frozen (POL-02 preserved)
  const safeFinalRes = evalRerollVsHold(vvFinal, makeSig(0.94, 'boss', 8, 300000, 'violet_vessel'));
  assert.equal(safeFinalRes.rFeat.values.rerollOverCapValue, 0);
  assert.ok(safeFinalRes.hScore > safeFinalRes.rScore);

  const a7Safe = makeShopState({
    ante: 7, kind: 'big', bossId: 'the_needle', target: 52500, bossTarget: 35000, money: 120, jokers: bullJokers,
  });
  const safeA7Res = evalRerollVsHold(a7Safe, makeSig(0.80, 'boss', 7, 35000, 'the_needle', 1.0));
  assert.equal(safeA7Res.rFeat.values.rerollOverCapValue, 0);
  assert.ok(safeA7Res.hScore > safeA7Res.rScore);

  // 5) Low-cash Bull in Ante 4 ($28 -> $23 < $31) stays frozen even in crisis
  const a4LowBull = makeShopState({
    ante: 4, kind: 'big', bossId: 'the_wall', target: 7500, bossTarget: 20000, money: 28, jokers: bullJokers,
  });
  const a4LowRes = evalRerollVsHold(a4LowBull, makeSig(0.20, 'big', 4, 7500, null));
  assert.equal(a4LowRes.rFeat.values.rerollOverCapValue, 0);

  // 6) Streak cap stops excessive Bull rerolls after 4 in non-final and 6 in final shop
  const vvNonFinalCapped = makeShopState({
    ante: 8, kind: 'small', bossId: 'violet_vessel', target: 50000, bossTarget: 300000, money: 110, rerollCost: 9, jokers: bullJokers,
  });
  assert.equal(evalRerollVsHold(vvNonFinalCapped, makeSig(0, 'boss', 8, 300000, 'violet_vessel', 1.0)).rFeat.values.rerollOverCapValue, 0);

  const vvFinalCapped = makeShopState({
    ante: 8, kind: 'boss', bossId: 'violet_vessel', target: 300000, bossTarget: 300000, money: 110, rerollCost: 11, jokers: bullJokers,
  });
  assert.equal(evalRerollVsHold(vvFinalCapped, makeSig(0, 'boss', 8, 300000, 'violet_vessel')).rFeat.values.rerollOverCapValue, 0);

  // 7) Without MC (mcRegime: false, no simByActionId), Bull stays strictly frozen (POL-02 parity)
  const noMcCand = generateShopCandidates(vvSmall, { simulated: false }).find(c => c.action.kind === 'reroll')!;
  const noMcProxy = estimatePartialRunScore(vvSmall, { shop2B: true });
  const noMcFeat = extractStrategicFeatures(vvSmall, noMcCand, { baseProxy: noMcProxy, shop2B: true });
  assert.equal(noMcFeat.values.rerollOverCapValue, 0);
});

test('F-34 (computeTacticalCashReserve at d=0 & anti-F-20 guard): drops smoothly 10->0 at lethal d=0, keeps $10 on safe immediate blind', () => {
  const plainJokers = (s: GameStateV02) => [
    freshJokerInstance('abstract_joker', 'j-abs', 'base', s),
    freshJokerInstance('card_sharp', 'j-cs', 'base', s),
  ];
  const d0Boss = makeShopState({
    ante: 7, kind: 'boss', bossId: 'the_needle', target: 35000, bossTarget: 35000, money: 11, jokers: plainJokers,
  });
  const d0Proxy = estimatePartialRunScore(d0Boss, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  const rOpts = { calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: true, continuousDeficit: true };

  // At d = 0, reserve drops smoothly from 10 (p=0.25) -> 5 (p=0.125) -> 0 (p=0.0)
  const r0 = computeTacticalCashReserve(d0Boss, d0Proxy, 'survival', makeSig(0, 'boss', 7, 35000, 'the_needle'), rOpts);
  const rMid = computeTacticalCashReserve(d0Boss, d0Proxy, 'survival', makeSig(0.125, 'boss', 7, 35000, 'the_needle'), rOpts);
  const r25 = computeTacticalCashReserve(d0Boss, d0Proxy, 'survival', makeSig(0.25, 'boss', 7, 35000, 'the_needle'), rOpts);
  assert.equal(r0, 0);
  assert.ok(rMid > 4 && rMid < 6, `expected reserve ~5 at p=0.125, got ${rMid}`);
  assert.equal(r25, 10);

  // Monotonicity & continuity check across [0, 1]
  let prevR = -1;
  for (let i = 0; i <= 40; i++) {
    const p = i / 40;
    const cur = computeTacticalCashReserve(d0Boss, d0Proxy, p < 0.65 ? 'survival' : 'growth', makeSig(p, 'boss', 7, 35000, 'the_needle'), rOpts);
    assert.ok(cur >= prevR - 1e-12, `reserve must be monotonic non-decreasing at p=${p}`);
    prevR = cur;
  }

  // At d = 1 with distant Boss p = 0 and safe immediate Big (nextBlindBaseWinRate = 0.90): keeps $10
  const d1Big = makeShopState({
    ante: 7, kind: 'big', bossId: 'the_needle', target: 52500, bossTarget: 35000, money: 17, jokers: plainJokers,
  });
  const d1Proxy = estimatePartialRunScore(d1Big, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  const d1Reserve = computeTacticalCashReserve(d1Big, d1Proxy, 'survival', makeSig(0, 'boss', 7, 35000, 'the_needle', 0.90), rOpts);
  assert.equal(d1Reserve, 10);

  // Anti-F-20 guard for non-final F-34 rerolls: $8 with reroll $6 -> $2 (< $3 min buy) gets 0; $11 -> $5 (>= $3) gets > 0
  const unbuyable = makeShopState({
    ante: 7, kind: 'boss', bossId: 'the_needle', target: 35000, bossTarget: 35000, money: 8, rerollCost: 6, jokers: plainJokers,
  });
  assert.equal(evalRerollVsHold(unbuyable, makeSig(0, 'boss', 7, 35000, 'the_needle')).rFeat.values.rerollOverCapValue, 0);

  const buyable = makeShopState({
    ante: 7, kind: 'boss', bossId: 'the_needle', target: 35000, bossTarget: 35000, money: 11, rerollCost: 6, jokers: plainJokers,
  });
  assert.ok((evalRerollVsHold(buyable, makeSig(0, 'boss', 7, 35000, 'the_needle')).rFeat.values.rerollOverCapValue ?? 0) > 0);
});

test('F-23 (assessBossScore): requires winRate >= 80% in addition to mean >= target when sampleCount > 0', () => {
  const blindState = success(createNewRun({
    runId: 'paso4-f23',
    deckId: 'blue',
    updatedAt: '2026-12-29T00:00:00.000Z',
    profileConfirmed: true,
  }));
  blindState.phase = 'blind_select';
  blindState.observed.nextBlind = known({
    ante: 1, kind: 'big', bossId: known('none'), target: known(450), reward: known(4),
  });
  blindState.observed.visibleBoss = known({
    ante: 1, kind: 'boss', bossId: known('the_manacle'), target: known(600), reward: known(5),
  });

  const makeEst = (estimatedPoints: number, sampleCount: number, reachedCount: number, p10Points: number): BlindSurvivalEstimate => ({
    status: 'estimated',
    target: 600,
    hands: 5,
    pointsPerHand: estimatedPoints / 5,
    pointsPerPlayedHand: estimatedPoints / 5,
    estimatedPoints,
    medianPoints: estimatedPoints,
    p10Points,
    p90Points: estimatedPoints + 200,
    sampleCount,
    reachedCount,
  });

  // FR26EDYS case: mean 608 >= 600, but 21/32 (66%) -> insufficient with minWinRate=0.80, still sufficient by default (tag_investment compat)!
  const risky = assessBossScore(blindState, () => makeEst(608, 32, 21, 389), { minWinRate: 0.80 });
  assert.equal(risky.status, 'insufficient');
  assert.match(risky.reason, /66%|p10/i);
  const riskyDefault = assessBossScore(blindState, () => makeEst(608, 32, 21, 389));
  assert.equal(riskyDefault.status, 'sufficient');

  // Safe case: mean 680 >= 600 and 28/32 (87.5%) -> sufficient!
  const safe = assessBossScore(blindState, () => makeEst(680, 32, 28, 605), { minWinRate: 0.80 });
  assert.equal(safe.status, 'sufficient');

  // Synthetic mock with sampleCount = 0 stays sufficient
  const synth = assessBossScore(blindState, () => makeEst(700, 0, 0, 700), { minWinRate: 0.80 });
  assert.equal(synth.status, 'sufficient');

  // tag_coupon on Ante 1 Big Blind with 66% boss survival must PLAY (not skip into The Manacle)!
  if (blindState.phase === 'blind_select') {
    blindState.phaseData.skipTag = known('tag_coupon');
  }
  const nextBlind = blindState.observed.nextBlind.status === 'known' ? blindState.observed.nextBlind.value : null;
  const couponDecision = decideConfiguredSkipTag(blindState, nextBlind, 'tag_coupon', () => makeEst(608, 32, 21, 389));
  assert.equal(couponDecision?.preferred, 'play');
});

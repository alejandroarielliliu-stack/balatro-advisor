import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  diagnoseUnavailableJokerSwaps,
  generateShopCandidates,
} from '../src/advisor/candidate-generator.js';
import { shopDeckHygiene } from '../src/advisor/deck-hygiene.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import {
  assessShopWithSelectiveSim,
  buildDecisionAuditTrace,
  evaluateSubsetShopRetry,
} from '../src/advisor/selective-sim.js';
import {
  projectEconomicHorizon,
  projectEconomicHorizonBreakdown,
} from '../src/advisor/shop-fallback.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  B2_DEV_SHOP_POLICY_PROFILE,
  V2_1_MC_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveShopPolicyProfile,
} from '../src/advisor/shop-policy-profile.js';
import {
  computeSwapActionFriction,
  computeSwapActiveXMult,
  extractStrategicFeatures,
} from '../src/advisor/strategic-features.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import { assessShopShadow } from '../src/advisor/utility-policy.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { known } from './helpers.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
}

interface SweepModule {
  classifyBlockCategory: (code: string | null) => 'illegal' | 'bridgeUnsupported' | null;
  executeStructuredSwap: (args: Record<string, unknown>) => Promise<{ completed: boolean; orphanSell: boolean }>;
}

async function loadAdviceMod(): Promise<LiveAdviceModule> {
  return import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as Promise<LiveAdviceModule>;
}

async function loadSweepMod(): Promise<SweepModule> {
  return import(pathToFileURL(resolve('audit/live-policy/sweep.mjs')).href) as Promise<SweepModule>;
}

const BASE_HANDS = Object.fromEntries([
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
  'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
].map(n => [n, { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 }]));

function makeJokerCard(
  id: number,
  key: string,
  label: string,
  opts: {
    sell?: number;
    edition?: string;
    eternal?: boolean;
    effect?: string;
  } = {},
) {
  return {
    id,
    key,
    label,
    set: 'JOKER',
    state: opts.eternal ? ['ETERNAL'] : [],
    modifier: {
      ...(opts.edition ? { edition: opts.edition } : {}),
      ...(opts.eternal ? { eternal: true } : {}),
    },
    cost: { sell: opts.sell ?? 2 },
    value: { effect: opts.effect ?? '' },
  };
}

function makeShopJoker(
  id: number,
  key: string,
  label: string,
  buy: number,
  opts: { edition?: string; effect?: string } = {},
) {
  return {
    id,
    key,
    label,
    set: 'JOKER',
    state: [],
    modifier: { ...(opts.edition ? { edition: opts.edition } : {}) },
    cost: { buy, sell: Math.max(1, Math.floor(buy / 2)) },
    value: { effect: opts.effect ?? '' },
  };
}

function makeVisibleShop({
  ante = 5,
  money = 28,
  bigScore = 16500,
  bossScore = 22000,
  bossName = 'The Hook',
  jokerLimit = 5,
  jokers = [] as Record<string, unknown>[],
  shopCards = [] as Record<string, unknown>[],
  vouchers = [] as Record<string, unknown>[],
  stake = 'WHITE',
} = {}) {
  return {
    state: 'SHOP',
    ante_num: ante,
    round_num: ante * 3 - 2,
    won: false,
    money,
    deck: 'BLUE',
    stake,
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: jokerLimit, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: vouchers.length, cards: vouchers },
    packs: { count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: Math.round(bigScore * 2 / 3) },
      big: { status: 'UPCOMING', score: bigScore },
      boss: { status: 'UPCOMING', name: bossName, score: bossScore },
    },
    hands: BASE_HANDS,
  };
}

function makeTracker(ante = 5, knownDeck = true) {
  return {
    runId: 'b2-swaps',
    revision: 1,
    lastCleared: { ante, kind: 'small' },
    knownDeckUnmodified: knownDeck,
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
    quantiles: { p10: 10000, p50: 15000, p90: 20000 },
    provenance: 'simulated',
    scenario: { blindKind: 'big', ante: 5, bossName: null, targetChips: 16500 },
    ...overrides,
  };
}

test('PR B2.4 matemática pura: addsActiveXMult continuo e isSwapAction solo en 2ª pasada segura con MC propio', () => {
  // 1) Continuous known active xMult gain: x = clip(log2(max(1, X_after) / max(1, X_before)))
  assert.deepEqual(computeSwapActiveXMult(1, 1, false), { value: 0, known: 1 });
  assert.deepEqual(computeSwapActiveXMult(2, 1.5, false), { value: 0, known: 1 });
  const smallGain = computeSwapActiveXMult(2, 2.25, false);
  assert.equal(smallGain.known, 1);
  assert.ok(Math.abs(smallGain.value - Math.log2(2.25 / 2)) < 1e-9, 'sin escalón artificial en ΔX < 0.35');
  assert.deepEqual(computeSwapActiveXMult(1, 3, false), { value: 1, known: 1 }, 'clipped a [0, 1]');
  assert.deepEqual(computeSwapActiveXMult(1, 3, true), { value: 0, known: 0 }, 'incertidumbre -> x=0 y máscara 0');

  // 2) Structural swap friction relief: 1 - safe * clip(4g)
  const holdSim = makeSim(0.5, 0.5);
  // Safe clear survival upgrade (+0.25 winRate, +0.12 relief) -> g = 0.28 -> clip(4g)=1 -> isSwapAction = 0 (exempts class cost at most)
  const strongSafe = computeSwapActionFriction({
    isFullTraySwap: true,
    holdSim,
    candSim: makeSim(0.75, 0.5),
    deltaLogNext: 0.15,
    relief: 0.12,
    reliefKnown: 1,
    soldHasUnknownCounter: false,
  });
  assert.equal(strongSafe.safe, 1);
  assert.equal(strongSafe.isSwapAction, 0);

  // Moderate upgrade (+0.125 winRate, 0 relief) -> g = 0.125 -> 4g = 0.5 -> isSwapAction = 0.5
  const modSafe = computeSwapActionFriction({
    isFullTraySwap: true,
    holdSim,
    candSim: makeSim(0.625, 0.5),
    deltaLogNext: 0.04,
    relief: 0,
    reliefKnown: 1,
    soldHasUnknownCounter: false,
  });
  assert.equal(modSafe.safe, 1);
  assert.ok(Math.abs(modSafe.isSwapAction - 0.5) < 1e-9);

  // Marginal sidegrade (p_a = p_h = 1.0, relief = 0) -> g = 0 -> isSwapAction = 1 (no churn!)
  const marginal = computeSwapActionFriction({
    isFullTraySwap: true,
    holdSim: makeSim(1, 1),
    candSim: makeSim(1, 1),
    deltaLogNext: 0.02,
    relief: 0,
    reliefKnown: 1,
    soldHasUnknownCounter: false,
  });
  assert.equal(marginal.isSwapAction, 1);

  // Unsafe swap (p_a < p_h or deltaLogNext < 0) -> safe = 0 -> isSwapAction = 1
  const unsafeMc = computeSwapActionFriction({
    isFullTraySwap: true,
    holdSim,
    candSim: makeSim(0.25, 0.5),
    deltaLogNext: 0.20,
    relief: 0.20,
    reliefKnown: 1,
    soldHasUnknownCounter: false,
  });
  assert.equal(unsafeMc.safe, 0);
  assert.equal(unsafeMc.isSwapAction, 1);

  const unsafeProxy = computeSwapActionFriction({
    isFullTraySwap: true,
    holdSim: makeSim(0, 0),
    candSim: makeSim(0, 0),
    deltaLogNext: -0.01,
    relief: 0.30,
    reliefKnown: 1,
    soldHasUnknownCounter: false,
  });
  assert.equal(unsafeProxy.safe, 0);
  assert.equal(unsafeProxy.isSwapAction, 1);

  // 0/32 rescue with positive relief and deltaLogNext >= 0 -> partial relief
  const zeroRescue = computeSwapActionFriction({
    isFullTraySwap: true,
    holdSim: makeSim(0, 0),
    candSim: makeSim(0, 0),
    deltaLogNext: 0.10,
    relief: 0.40,
    reliefKnown: 1,
    soldHasUnknownCounter: false,
  });
  assert.equal(zeroRescue.safe, 1);
  assert.ok(Math.abs(zeroRescue.isSwapAction - 0.6) < 1e-9);

  // Guards: inherited MC, unknown sold counter, mismatched samples/scenarios, or open slot -> no relief
  assert.equal(
    computeSwapActionFriction({
      isFullTraySwap: true,
      holdSim,
      candSim: makeSim(0.9, 0.5, { provenance: 'inherited' }),
      deltaLogNext: 0.2,
      relief: 0.2,
      reliefKnown: 1,
      soldHasUnknownCounter: false,
    }).isSwapAction,
    1,
  );
  assert.equal(
    computeSwapActionFriction({
      isFullTraySwap: true,
      holdSim,
      candSim: makeSim(0.9, 0.5),
      deltaLogNext: 0.2,
      relief: 0.2,
      reliefKnown: 1,
      soldHasUnknownCounter: true,
    }).isSwapAction,
    1,
  );
  assert.equal(
    computeSwapActionFriction({
      isFullTraySwap: true,
      holdSim,
      candSim: makeSim(0.9, 0.5, { samples: 16 }),
      deltaLogNext: 0.2,
      relief: 0.2,
      reliefKnown: 1,
      soldHasUnknownCounter: false,
    }).isSwapAction,
    1,
  );
  assert.equal(
    computeSwapActionFriction({
      isFullTraySwap: false,
      holdSim,
      candSim: makeSim(0.9, 0.5),
      deltaLogNext: 0.2,
      relief: 0.2,
      reliefKnown: 1,
      soldHasUnknownCounter: false,
    }).isSwapAction,
    0,
  );
});

test('PR B2.4 bandeja 4/5 vs 5/5 vs 6/6, Negative, Eternal, Credit Card y diagnósticos separados', async () => {
  const adviceMod = await loadAdviceMod();

  // 1) 4/5 open slot -> generates buy_joker (isSwapAction = 0), NO swap_joker
  const open4of5 = adviceMod.adaptLiveState(
    makeVisibleShop({
      jokers: [
        makeJokerCard(1, 'j_joker', 'Joker', { effect: '+4 Mult' }),
        makeJokerCard(2, 'j_gros_michel', 'Gros Michel', { effect: '+15 Mult' }),
        makeJokerCard(3, 'j_sly', 'Sly Joker', { effect: '+50 Chips' }),
        makeJokerCard(4, 'j_banner', 'Banner', { effect: '+30 Chips per discard' }),
      ],
      shopCards: [makeShopJoker(10, 'j_cavendish', 'Cavendish', 4, { effect: 'X3 Mult' })],
    }),
    makeTracker(5),
    { phaseA: 'A2-2b' },
  ).state;
  const openCands = generateShopCandidates(open4of5);
  assert.ok(openCands.some(c => c.action.kind === 'buy_joker' && c.boughtJokerCatalogId === 'cavendish'));
  assert.equal(openCands.some(c => c.action.kind === 'swap_joker'), false);
  const buyCand = openCands.find(c => c.action.kind === 'buy_joker')!;
  const buyFeat = extractStrategicFeatures(open4of5, buyCand, { swapOpportunityCost: true, shop2B: true, calibrated: true });
  assert.equal(buyFeat.values.isSwapAction, 0);

  // 2) 6/6 with Negative joker + Eternal joker + Credit Card debt guard
  const full6of6 = adviceMod.adaptLiveState(
    makeVisibleShop({
      money: 0,
      jokerLimit: 6,
      jokers: [
        makeJokerCard(1, 'j_joker', 'Joker', { sell: 2, edition: 'NEGATIVE', effect: '+4 Mult' }),
        makeJokerCard(2, 'j_gros_michel', 'Gros Michel', { sell: 2, effect: '+15 Mult' }),
        makeJokerCard(3, 'j_credit_card', 'Credit Card', { sell: 1, effect: 'Go up to -$20 in debt' }),
        makeJokerCard(4, 'j_sly', 'Sly Joker', { sell: 2, effect: '+50 Chips' }),
        makeJokerCard(5, 'j_banner', 'Banner', { sell: 2, effect: '+30 Chips' }),
        makeJokerCard(6, 'j_droll', 'Droll Joker', { sell: 2, effect: '+10 Mult' }),
      ],
      shopCards: [
        makeShopJoker(10, 'j_cavendish', 'Cavendish', 6, { effect: 'X3 Mult' }),
        makeShopJoker(11, 'j_abstract', 'Abstract Joker', 4, { edition: 'NEGATIVE', effect: '+3 Mult per Joker' }),
      ],
    }),
    makeTracker(5),
    { phaseA: 'A2-2b' },
  ).state;
  full6of6.observed.stakeId = known('black');
  if (full6of6.observed.jokers.status === 'known') {
    full6of6.observed.jokers.value[1]!.stickers = known(['eternal']);
  }

  const fullCands = generateShopCandidates(full6of6);
  // Selling Negative joker (id 1) for normal Cavendish (id 10) is ILLEGAL (net 0 slots freed)
  assert.equal(fullCands.some(c => c.action.actionId === 'swap_joker:api-joker-1:api-card-10'), false);
  // Selling Eternal joker (id 2) is ILLEGAL
  assert.equal(fullCands.some(c => c.action.sellInstanceId === 'api-joker-2'), false);
  // Selling Credit Card (id 3, sell=1) at $0 to buy $6 Cavendish -> -$5 with 0 remaining credit -> ILLEGAL
  assert.equal(fullCands.some(c => c.action.actionId === 'swap_joker:api-joker-3:api-card-10'), false);
  // Selling normal Sly Joker (id 4, sell=2) while keeping Credit Card -> -$4 >= -$20 -> LEGAL swap
  assert.ok(fullCands.some(c => c.action.actionId === 'swap_joker:api-joker-4:api-card-10'));
  // Buying Negative Abstract (id 11, price 4) directly at $0 with Credit Card -> LEGAL H2 buy_joker (bridgeUnsupported in BalatroBot)
  assert.ok(fullCands.some(c => c.action.actionId === 'buy_joker:api-card-11'));

  const excl = diagnoseUnavailableJokerSwaps(full6of6);
  assert.ok(excl.some(e => e.actionId === 'swap_joker:api-joker-1:api-card-10' && e.category === 'illegal' && e.reason === 'no_slots_after_sell'));
  assert.ok(excl.some(e => e.actionId === 'swap_joker:api-joker-2:api-card-10' && e.category === 'illegal' && e.reason === 'eternal_joker'));
  assert.ok(excl.some(e => e.actionId === 'swap_joker:api-joker-3:api-card-10' && e.category === 'illegal' && e.reason === 'credit_card_loss_insufficient_money'));
  assert.ok(excl.some(e => e.actionId === 'buy_joker:api-card-11' && e.category === 'bridgeUnsupported' && e.reason === 'api_negative_full_slot'));
});

test('PR B2.4 5/5 decisiones: +Mult indispensable vs ×1 dormido, ×Mult activo, pérdida de Banner y sin regresión de control', async () => {
  const adviceMod = await loadAdviceMod();

  // Case A: 5/5 with indispensable +Mult (only +Mult source is Gros Michel) vs dormant ×1 Tier3 (Vampire X1.0)
  // Vampire must NOT get addsActiveXMult > 0 merely for being Tier3!
  const starvingState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      money: 24,
      bigScore: 7500,
      bossScore: 10000,
      jokers: [
        makeJokerCard(1, 'j_gros_michel', 'Gros Michel', { effect: '+15 Mult' }),
        makeJokerCard(2, 'j_sly', 'Sly Joker', { effect: '+50 Chips' }),
        makeJokerCard(3, 'j_banner', 'Banner', { effect: '+30 Chips' }),
        makeJokerCard(4, 'j_clever', 'Clever Joker', { effect: '+80 Chips' }),
        makeJokerCard(5, 'j_crafty', 'Crafty Joker', { effect: '+80 Chips' }),
      ],
      shopCards: [
        makeShopJoker(10, 'j_vampire', 'Vampire', 7, { effect: 'Currently X1 Mult' }),
        makeShopJoker(11, 'j_cavendish', 'Cavendish', 4, { effect: 'X3 Mult' }),
      ],
    }),
    makeTracker(4),
    { phaseA: 'A2-2b' },
  ).state;

  const starvCands = generateShopCandidates(starvingState);
  const swapGmToVampire = starvCands.find(c => c.action.actionId === 'swap_joker:api-joker-1:api-card-10')!;
  const swapSlyToCavendish = starvCands.find(c => c.action.actionId === 'swap_joker:api-joker-2:api-card-11')!;
  assert.ok(swapGmToVampire);
  assert.ok(swapSlyToCavendish);

  const vampFeat = extractStrategicFeatures(starvingState, swapGmToVampire, {
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
  });
  assert.equal(vampFeat.values.addsActiveXMult, 0, '×1 dormido Tier3 nunca recibe bono de addsActiveXMult');
  assert.equal(vampFeat.values.isSwapAction, 1, 'pasada 1 sin MC conserva isSwapAction = 1');

  const cavFeatPass1 = extractStrategicFeatures(starvingState, swapSlyToCavendish, {
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
  });
  assert.equal(cavFeatPass1.values.addsActiveXMult, 1, 'Cavendish ×3 activo con base suficiente -> clip(log2(3)) = 1');
  assert.equal(cavFeatPass1.values.isSwapAction, 1, 'pasada 1 mantiene el mismo corte sin rebaja de fricción');

  // Case B: Pass-2 directional effect: safe survival upgrade relieves isSwapAction; Banner-loss unsafe swap does NOT!
  const simMap = new Map<string, SimulationSignal>([
    ['hold', makeSim(0.40, 0.40, { relativeDeficit: 0.35, quantiles: { p10: 4000, p50: 6500, p90: 8000 }, scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 } })],
    [swapSlyToCavendish.action.actionId, makeSim(0.95, 0.40, { relativeDeficit: 0.01, quantiles: { p10: 12000, p50: 18000, p90: 25000 }, scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 } })],
    [swapGmToVampire.action.actionId, makeSim(0.05, 0.40, { relativeDeficit: 0.70, quantiles: { p10: 1000, p50: 2500, p90: 4000 }, scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 } })],
  ]);

  const b2WithSwap = assessShopShadow(starvingState, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
    simByActionId: simMap,
  });
  const b2WithoutSwap = assessShopShadow(starvingState, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: false,
    simByActionId: simMap,
  });

  const cavWith = b2WithSwap.ranked.find(r => r.candidate.action.actionId === swapSlyToCavendish.action.actionId)!;
  const cavWithout = b2WithoutSwap.ranked.find(r => r.candidate.action.actionId === swapSlyToCavendish.action.actionId)!;
  const vampWith = b2WithSwap.ranked.find(r => r.candidate.action.actionId === swapGmToVampire.action.actionId)!;

  assert.equal(cavWith.features.values.isSwapAction, 0, 'upgrade seguro con MC propio exime el coste estructural de swap');
  assert.equal(vampWith.features.values.isSwapAction, 1, 'swap inseguro mantiene isSwapAction = 1 sin rebaja');
  assert.ok(cavWith.marginOverHold > cavWithout.marginOverHold, 'la rebaja estructural mejora el margen del upgrade seguro');
  assert.equal(b2WithSwap.selectedAction.actionId, swapSlyToCavendish.action.actionId);

  // Banner chips loss (unsafe MC drop) never receives friction relief
  const swapBannerToVampire = starvCands.find(c => c.action.actionId === 'swap_joker:api-joker-3:api-card-10')!;
  const bannerDropSim = new Map<string, SimulationSignal>([
    ['hold', makeSim(0.90, 0.90, { scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 } })],
    [swapBannerToVampire.action.actionId, makeSim(0.20, 0.90, { scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 } })],
  ]);
  const bannerFeat = extractStrategicFeatures(starvingState, swapBannerToVampire, {
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
    simByActionId: bannerDropSim,
  });
  assert.equal(bannerFeat.values.isSwapAction, 1, 'pérdida de fichas tipo Banner con caída MC no recibe rebaja');

  // Unknown sold counter guard: selling a scaling joker with unknown counter gets x=0, knownFlags.addsActiveXMult=0, isSwapAction=1
  const unknownSoldState = structuredClone(starvingState);
  if (unknownSoldState.observed.jokers.status === 'known') {
    const j = unknownSoldState.observed.jokers.value[1] as JokerInstance;
    j.catalogId = 'green_joker';
    j.counters = { mult: { status: 'unknown', reason: 'no observado' } };
  }
  const unkCands = generateShopCandidates(unknownSoldState);
  const unkSwap = unkCands.find(c => c.action.actionId === 'swap_joker:api-joker-2:api-card-11')!;
  const unkFeat = extractStrategicFeatures(unknownSoldState, unkSwap, {
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
    simByActionId: new Map([
      ['hold', makeSim(0.4, 0.4, { scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 } })],
      [unkSwap.action.actionId, makeSim(0.95, 0.4, { scenario: { blindKind: 'big', ante: 4, bossName: null, targetChips: 7500 } })],
    ]),
  });
  assert.equal(unkFeat.values.addsActiveXMult, 0);
  assert.equal(unkFeat.knownFlags.addsActiveXMult, 0);
  assert.equal(unkFeat.values.isSwapAction, 1, 'contador incierto del vendido bloquea rebaja de fricción');
  assert.equal(unkFeat.values.sellsUnknownCounterScaler, 1);

  // Control profile (utility-2.1-mc, flags off) zero regression vs B2 flags off
  const pControl = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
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
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.swapOpportunityCost, false);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE, B2_DEV_SHOP_POLICY_PROFILE);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.swapOpportunityCost, true);
  const resCtrl = assessShopWithSelectiveSim(starvingState, buildSelectiveSimOptionsForProfile(pControl, { now: () => 0 }));
  const resOff = assessShopWithSelectiveSim(starvingState, buildSelectiveSimOptionsForProfile(pDevOff, { now: () => 0 }));
  assert.deepEqual(
    resCtrl.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
    resOff.ranked.map(r => [r.candidate.action.actionId, r.score, r.marginOverHold]),
  );

  // Hand-switch artifact guard: selling Half Joker (favors Pair) for non-xMult Golden Joker with Photograph
  // on board shifts bestHand from Pair to Two Pair with deltaLogNext <= 0 -> addsActiveXMult MUST remain 0!
  const halfPhotoState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      money: 40,
      jokers: [
        makeJokerCard(1, 'j_half', 'Half Joker', { effect: '+20 Mult if <= 3 cards' }),
        makeJokerCard(2, 'j_photograph', 'Photograph', { effect: 'First played face card gives X2 Mult' }),
        makeJokerCard(3, 'j_greedy_joker', 'Greedy Joker', { effect: '+3 Mult per Diamond' }),
        makeJokerCard(4, 'j_odd_todd', 'Odd Todd', { effect: '+31 Chips' }),
        makeJokerCard(5, 'j_green_joker', 'Green Joker', { effect: '+1 Mult per hand' }),
      ],
      shopCards: [makeShopJoker(10, 'j_golden', 'Golden Joker', 6, { effect: 'Earn $4 at end of round' })],
    }),
    makeTracker(4),
    { phaseA: 'A2-2b' },
  ).state;
  const halfGoldenSwap = generateShopCandidates(halfPhotoState).find(c => c.action.actionId === 'swap_joker:api-joker-1:api-card-10')!;
  assert.ok(halfGoldenSwap);
  const halfGoldenFeat = extractStrategicFeatures(halfPhotoState, halfGoldenSwap, {
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
  });
  assert.equal(halfGoldenFeat.values.addsActiveXMult, 0, 'cambio de mejor mano con deltaLogNext <= 0 no debe fabricar addsActiveXMult');
});

test('PR B2.4 higiene con motivos (Stencil activo/inactivo, Madness, conflictos, Seed Money), horizonte desglosado y trazas', async () => {
  const adviceMod = await loadAdviceMod();
  const sweepMod = await loadSweepMod();

  // 1) Deck hygiene vetoes & cost reasons (exact legacy permissions & penalties + explicit reasons)
  const hygState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 6,
      money: 30,
      jokers: [
        makeJokerCard(1, 'j_stencil', 'Joker Stencil', { effect: 'X1 Mult for each empty Joker slot' }),
        makeJokerCard(2, 'j_ride_the_bus', 'Ride the Bus', { effect: '+1 Mult per non-face hand' }),
        makeJokerCard(3, 'j_gros_michel', 'Gros Michel', { effect: '+15 Mult' }),
        makeJokerCard(4, 'j_sly', 'Sly Joker', { effect: '+50 Chips' }),
        makeJokerCard(5, 'j_banner', 'Banner', { effect: '+30 Chips' }),
      ],
      shopCards: [
        makeShopJoker(10, 'j_madness', 'Madness', 7, { effect: 'When Blind selected, +X0.5 Mult and destroy random Joker' }),
        makeShopJoker(11, 'j_photograph', 'Photograph', 5, { effect: 'First played face card gives X2 Mult' }),
        makeShopJoker(12, 'j_gift', 'Gift Card', 6, { effect: 'Add $1 sell value' }),
      ],
      vouchers: [
        { id: 30, key: 'v_seed_money', label: 'Seed Money', set: 'VOUCHER', state: [], modifier: {}, cost: { buy: 10, sell: 0 } },
      ],
    }),
    makeTracker(6),
    { phaseA: 'A2-2b' },
  ).state;

  const hyg = shopDeckHygiene(hygState);
  const cands = generateShopCandidates(hygState);
  const sellStencilSwap = cands.find(c => c.action.kind === 'swap_joker' && c.soldJokerCatalogId === 'stencil')!;
  const seedMoneyBuy = cands.find(c => c.action.kind === 'buy_voucher' && c.action.metadata.catalogId === 'v_seed_money')!;
  const madnessSwap = cands.find(c => c.action.actionId === 'swap_joker:api-joker-5:api-card-10')!;
  const conflictPhotoSwap = cands.find(c => c.action.actionId === 'swap_joker:api-joker-5:api-card-11')!;
  const resolvesConflictSwap = cands.find(c => c.action.actionId === 'swap_joker:api-joker-2:api-card-11')!;
  const giftSwap = cands.find(c => c.action.actionId === 'swap_joker:api-joker-5:api-card-12')!;

  assert.equal(hyg.permits(sellStencilSwap), false);
  assert.equal(hyg.vetoReason(sellStencilSwap), 'sell_stencil');
  assert.equal(hyg.permits(seedMoneyBuy), false);
  assert.equal(hyg.vetoReason(seedMoneyBuy), 'late_seed_money');

  const madEval = hyg.evaluate(madnessSwap);
  assert.equal(madEval.permitted, true);
  assert.equal(madEval.cost, 5);
  assert.deepEqual(madEval.costReasons, ['madness_white_stake']);

  const photoEval = hyg.evaluate(conflictPhotoSwap);
  assert.equal(photoEval.cost, 4);
  assert.deepEqual(photoEval.costReasons, ['joker_conflict']);

  const resolveEval = hyg.evaluate(resolvesConflictSwap);
  assert.equal(resolveEval.cost, 0, 'vender Ride the Bus para comprar Photograph no genera conflicto');

  const giftEval = hyg.evaluate(giftSwap);
  assert.equal(giftEval.cost, 2);
  assert.deepEqual(giftEval.costReasons, ['late_gift_card_no_swashbuckler']);

  // Inactive Stencil swap veto when replacing a scoring joker at 5/5 (0 free slots)
  const inactiveStencilState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      money: 25,
      jokers: [
        makeJokerCard(1, 'j_gros_michel', 'Gros Michel', { effect: '+15 Mult' }),
        makeJokerCard(2, 'j_sly', 'Sly Joker', { effect: '+50 Chips' }),
        makeJokerCard(3, 'j_banner', 'Banner', { effect: '+30 Chips' }),
        makeJokerCard(4, 'j_droll', 'Droll Joker', { effect: '+10 Mult' }),
        makeJokerCard(5, 'j_mail', 'Mail-In Rebate', { effect: 'Earn $5' }),
      ],
      shopCards: [makeShopJoker(10, 'j_stencil', 'Joker Stencil', 8, { effect: 'X1 Mult for each empty Joker slot' })],
    }),
    makeTracker(4),
    { phaseA: 'A2-2b' },
  ).state;
  const inactHyg = shopDeckHygiene(inactiveStencilState);
  const inactCands = generateShopCandidates(inactiveStencilState);
  const swapScoringForInactiveStencil = inactCands.find(c => c.action.actionId === 'swap_joker:api-joker-1:api-card-10')!;
  const swapEconForInactiveStencil = inactCands.find(c => c.action.actionId === 'swap_joker:api-joker-5:api-card-10')!;
  assert.equal(inactHyg.vetoReason(swapScoringForInactiveStencil), 'swap_scoring_for_inactive_stencil');
  assert.equal(inactHyg.permits(swapEconForInactiveStencil), true);
  assert.equal(inactHyg.evaluate(swapEconForInactiveStencil).cost, 2.5);
  assert.deepEqual(inactHyg.evaluate(swapEconForInactiveStencil).costReasons, ['inactive_stencil']);

  // Active Stencil with open slots (2/5 -> Stencil is X4) has 0 hygiene cost
  const activeStencilState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 2,
      money: 20,
      jokers: [makeJokerCard(1, 'j_gros_michel', 'Gros Michel', { effect: '+15 Mult' })],
      shopCards: [makeShopJoker(10, 'j_stencil', 'Joker Stencil', 8, { effect: 'X1 Mult for each empty Joker slot' })],
    }),
    makeTracker(2),
    { phaseA: 'A2-2b' },
  ).state;
  const actHyg = shopDeckHygiene(activeStencilState);
  const buyActiveStencil = generateShopCandidates(activeStencilState).find(c => c.boughtJokerCatalogId === 'stencil')!;
  assert.equal(actHyg.permits(buyActiveStencil), true);
  assert.equal(actHyg.penalty(buyActiveStencil), 0);

  // 2) Economic horizon breakdown + dual econ columns (addsEconEngine unchanged, addsUnmodeledEconEngine excludes modeled econ)
  const econState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 3,
      money: 19,
      jokers: [makeJokerCard(1, 'j_golden', 'Golden Joker', { sell: 2, effect: 'Earn $4 at end of round' })],
      shopCards: [makeShopJoker(10, 'j_mail', 'Mail-In Rebate', 4, { effect: 'Earn $5' })],
    }),
    makeTracker(3),
    { phaseA: 'A2-2b' },
  ).state;
  const bd = projectEconomicHorizonBreakdown(econState, 19, 3, false)!;
  assert.ok(bd);
  assert.equal(bd.total, projectEconomicHorizon(econState, 19, 3, false));
  assert.equal(bd.principal + bd.blindRewards + bd.interest + bd.netJokerFlow, bd.total);
  assert.equal(bd.principal, 19);
  assert.ok(bd.interest > 0);
  assert.equal(bd.jokerIncome, 12); // $4 * 3 rounds
  assert.ok(bd.modeledEconJokerIds.includes('golden_joker'));

  const econCands = generateShopCandidates(econState);
  const buyMail = econCands.find(c => c.boughtJokerCatalogId === 'mail')!;
  const sellGolden = econCands.find(c => c.action.kind === 'sell_joker' && c.soldJokerCatalogId === 'golden_joker')!;
  const mailFeat = extractStrategicFeatures(econState, buyMail, { swapOpportunityCost: true, shop2B: true, calibrated: true });
  assert.equal(mailFeat.values.addsEconEngine, 1.1);
  assert.equal(mailFeat.values.addsUnmodeledEconEngine, 1.1, 'Mail no está modelado en horizonte -> se conserva');
  const sellGoldenFeat = extractStrategicFeatures(econState, sellGolden, { swapOpportunityCost: true, shop2B: true, calibrated: true });
  assert.equal(sellGoldenFeat.values.addsEconEngine, -1.1, 'B2.4 no cambia aún addsEconEngine');
  assert.equal(sellGoldenFeat.values.addsUnmodeledEconEngine, 0, 'Golden Joker ya proyectado en horizonte -> 0 en columna sin doble conteo');

  // Unknown horizon -> addsUnmodeledEconEngine falls back to addsEconEngine
  const unkHorizonState = structuredClone(econState);
  unkHorizonState.observed.nextBlind = { status: 'unknown', reason: 'horizonte desconocido' };
  assert.equal(projectEconomicHorizonBreakdown(unkHorizonState, 20, 3, false), null);
  const sellGoldenUnk = extractStrategicFeatures(unkHorizonState, sellGolden, { swapOpportunityCost: true, shop2B: true, calibrated: true });
  assert.equal(sellGoldenUnk.values.addsUnmodeledEconEngine, sellGoldenUnk.values.addsEconEngine);

  // 3) Audit trace separates hygieneVetoes, illegal, bridgeUnsupported, cutoff, and margin + subset retry preserves legality
  const pDev = resolveShopPolicyProfile({ policy: 'utility-b2-dev', consumer: 'sweep' });
  const devOpts = buildSelectiveSimOptionsForProfile(pDev, { now: () => 0 });
  const hygAssess = assessShopWithSelectiveSim(hygState, devOpts);
  const trace = buildDecisionAuditTrace(hygState, hygAssess, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
  });
  assert.ok(trace.swapDiagnostics);
  assert.ok(trace.swapDiagnostics.hygieneVetoes.some(v => v.reason === 'sell_stencil'));
  assert.ok(trace.swapDiagnostics.hygieneVetoes.some(v => v.reason === 'late_seed_money'));

  // Subset retry after removing an offer reconstructs surviving legality cleanly
  const hygShop = hygState.observed.shop.status === 'known' ? hygState.observed.shop.value : null;
  assert.ok(hygShop);
  const subsetState: GameStateV02 = {
    ...hygState,
    observed: {
      ...hygState.observed,
      shop: known({ ...hygShop, cardOffers: hygShop.cardOffers.filter(o => o.offerId !== 'api-card-10') }),
    },
  };
  const { selectiveSim: _sim, ...shadowOpts } = devOpts;
  const retryRes = evaluateSubsetShopRetry(hygAssess, subsetState, shadowOpts, {
    maxCandidates: pDev.selectiveSimDefaults.maxCandidates,
    samples: pDev.selectiveSimDefaults.samples,
    budgetMs: 60,
    isFastMc: true,
    prevState: hygState,
    now: () => 0,
  });
  assert.ok(retryRes);
  assert.equal(retryRes.ranked.some(r => r.candidate.action.offerId === 'api-card-10'), false);

  // 4) Sweep block classification + partial orphan sell never counted as completed purchase
  assert.equal(sweepMod.classifyBlockCategory('api_negative_full_slot'), 'bridgeUnsupported');
  assert.equal(sweepMod.classifyBlockCategory('executor_negative_full_slot'), 'bridgeUnsupported');
  assert.equal(sweepMod.classifyBlockCategory('eternal_joker'), 'illegal');
  assert.equal(sweepMod.classifyBlockCategory('insufficient_money_after_sell'), 'illegal');

  const swapsCounter = { recommended: 1, executable: 1, completed: 0, orphanSells: 0, divergences: 0 };
  const afterSellMissingOffer = makeVisibleShop({
    money: 20,
    jokers: [makeJokerCard(2, 'j_sly', 'Sly Joker')],
    shopCards: [], // target offer disappeared after sell!
  });
  const partialRes = await sweepMod.executeStructuredSwap({
    mapped: {
      sell: { joker: 0, id: 1, offerId: 'api-joker-1', catalogId: 'joker' },
      buy: { card: 0, id: 10, offerId: 'api-card-10', catalogId: 'cavendish' },
    },
    title: 'Vende Joker → Compra Cavendish',
    execStep: async () => {},
    getVisible: () => afterSellMissingOffer,
    getTracker: () => makeTracker(5),
    phaseA: { arm: 'A2-2b', recoverCounters: true, structuredSwaps: true, shop2B: true },
    swaps: swapsCounter,
    step: 1,
  });
  assert.equal(partialRes.completed, false);
  assert.equal(partialRes.orphanSell, true);
  assert.equal(swapsCounter.completed, 0, 'una venta parcial nunca se contabiliza como compra completada');
  assert.equal(swapsCounter.orphanSells, 1);
});

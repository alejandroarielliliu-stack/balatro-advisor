import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HAND_BASES } from '../src/catalog/initial.js';
import { bossScenario, canSellLuchador, computeBossDistance } from '../src/advisor/boss-scenario.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import {
  assessShopWithSelectiveSim,
  evaluateSubsetShopRetry,
  selectSelectiveSimScenario,
} from '../src/advisor/selective-sim.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  B2_DEV_SHOP_POLICY_PROFILE,
  V2_1_MC_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveModelForShopPolicyProfile,
  resolveShopPolicyProfile,
} from '../src/advisor/shop-policy-profile.js';
import { computeTacticalCashReserve, isImmediateBossRescue } from '../src/advisor/strategic-features.js';
import { assessShopShadow, scoreFeatureVector } from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import { assessRunWithActiveShopPolicy } from '../src/advisor/run-diagnosis.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known } from './helpers.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
  createLiveAdvisor: (options?: unknown) => {
    policyProfile: typeof ACTIVE_SHOP_POLICY_PROFILE;
    consult: (visible: unknown, tracker: unknown, opts?: unknown) => Promise<{
      status: string;
      advice: {
        shop: { kind: string; reason: string };
        shadow: {
          regime: string;
          selectedActionId: string;
          selectiveSim: { scenario: { blindKind: string; targetChips: number | null } | null; nextScenario?: { blindKind: string; targetChips: number | null } | null; distance?: number | null; scenarioReason?: string };
        };
      };
    }>;
    close: () => Promise<void>;
  };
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

function makeVisibleShop({
  ante = 4,
  nextKind = 'big' as 'small' | 'big' | 'boss',
  money = 28,
  smallScore = 5000,
  bigScore = 7500,
  bossScore = 10000,
  bossName = 'The Hook',
  jokers = [] as Record<string, unknown>[],
  shopCards = [] as Record<string, unknown>[],
  vouchers = [] as Record<string, unknown>[],
  packs = [] as Record<string, unknown>[],
  hands = REAL_BASE_HANDS,
}: {
  ante?: number;
  nextKind?: 'small' | 'big' | 'boss';
  money?: number;
  smallScore?: number;
  bigScore?: number;
  bossScore?: number;
  bossName?: string;
  jokers?: Record<string, unknown>[];
  shopCards?: Record<string, unknown>[];
  vouchers?: Record<string, unknown>[];
  packs?: Record<string, unknown>[];
  hands?: Record<string, unknown>;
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
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: vouchers.length, cards: vouchers },
    packs: { count: packs.length, cards: packs },
    used_vouchers: {},
    blinds,
    hands,
  };
}

function makeTracker(ante = 4, nextKind: 'small' | 'big' | 'boss' = 'big', knownDeck = true) {
  const lastCleared = nextKind === 'small'
    ? { ante: Math.max(1, ante - 1), kind: 'boss' as const }
    : nextKind === 'big'
      ? { ante, kind: 'small' as const }
      : { ante, kind: 'big' as const };
  return {
    runId: `b2-scenario-${ante}-${nextKind}`,
    revision: 1,
    lastCleared,
    knownDeckUnmodified: knownDeck,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
}

test('PR B2.2b protección ciega inmediata (tipo KJYN9SC3 #200/#202): Boss-primary + guarda selectiva Big T=75.000 rechaza swap que desploma Big', async () => {
  const adviceMod = await loadAdviceMod();
  // Ante 8 Big Blind T=75,000 before Verdant Leaf Boss T=100,000.
  // Board relies on Banner (+90 chips) + Flat Mult + XMult to reliably clear Big (T=75,000),
  // while Verdant Leaf debuffs all cards and fails (0/32) on both hold and swap.
  // Swapping Banner -> Photograph improves distant Boss proxy/scaling, yet crashes immediate Big survival!
  const visOpts = {
    ante: 8,
    nextKind: 'big' as const,
    money: 25,
    smallScore: 50000,
    bigScore: 75000,
    bossScore: 100000,
    bossName: 'Verdant Leaf',
    jokers: [
      { id: 1, key: 'j_banner', label: 'Banner', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+30 Chips for each remaining discard' } },
      { id: 2, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
      { id: 3, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'X3 Mult' } },
      { id: 4, key: 'j_ramen', label: 'Ramen', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X2 Mult, loses X0.01 Mult per card discarded' } },
      { id: 5, key: 'j_duo', label: 'The Duo', set: 'JOKER', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'X2 Mult if played hand contains a Pair' } },
    ],
    shopCards: [
      { id: 10, key: 'j_photograph', label: 'Photograph', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'First played face card gives X2 Mult when scored' } },
    ],
    hands: {
      ...REAL_BASE_HANDS,
      Pair: { level: 3, chips: 40, mult: 4, played: 18, played_this_round: 0 },
    },
  };
  const vis = makeVisibleShop(visOpts);
  const baseState = adviceMod.adaptLiveState(vis, makeTracker(8, 'big', true), { phaseA: 'A2-2b' }).state;
  // Number-card deck (no face cards!) so Banner clears Big reliably while swapping Banner -> Photograph
  // drops chips heavily with 0 face triggers on Big!
  const numberDeckState: GameStateV02 = {
    ...baseState,
    observed: {
      ...baseState.observed,
      deck: known({
        cards: (['2', '3', '4', '5', '6', '7', '8', '9', '10'] as const).flatMap(rank =>
          (['S', 'H', 'D', 'C'] as const).map(suit => ({
            instanceId: `${rank}${suit}`,
            rank,
            suit,
            enhancement: 'none' as const,
            edition: 'base' as const,
            seal: 'none' as const,
            extraChips: 0,
          })),
        ),
      }),
    },
  };

  const pB1 = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
  const pB2 = resolveShopPolicyProfile({ policy: 'utility-b2-dev', consumer: 'sweep' });

  const resB1 = assessShopWithSelectiveSim(numberDeckState, buildSelectiveSimOptionsForProfile(pB1, { now: () => 0 }));
  const resB2 = assessShopWithSelectiveSim(numberDeckState, buildSelectiveSimOptionsForProfile(pB2, { now: () => 0 }));

  // Control (B1) simulated Verdant Leaf Boss instead of Big!
  assert.equal(resB1.selectiveSim.scenario?.blindKind, 'boss');
  assert.equal(resB1.selectiveSim.scenario?.targetChips, 100000);

  // B2.2b uses Boss-primary MC (`binding_boss`) so distant Boss urgency is preserved,
  // AND fires the selective `next_blind` survival guard on Big Blind T=75,000 when a swap loses immediate power!
  assert.equal(resB2.selectiveSim.scenario?.blindKind, 'boss');
  assert.equal(resB2.selectiveSim.scenario?.targetChips, 100000);
  assert.equal(resB2.selectiveSim.nextScenario?.blindKind, 'big');
  assert.equal(resB2.selectiveSim.nextScenario?.targetChips, 75000);
  assert.equal(resB2.selectiveSim.distance, 1);
  assert.equal(resB2.selectiveSim.scenarioReason, 'binding_boss');

  const bannerSwapId = 'swap_joker:api-joker-1:api-card-10';
  const holdSig = resB2.selectiveSim.simByActionId?.get('hold');
  const swapSig = resB2.selectiveSim.simByActionId?.get(bannerSwapId);
  assert.ok(holdSig && (holdSig.nextBlindBaseWinRate ?? 0) >= 0.85, `Guarda next_blind en Big con Banner debe sobrevivir alto; obtenido=${holdSig?.nextBlindBaseWinRate}`);
  assert.equal(swapSig?.provenance, 'simulated', 'Banner->Photograph debe ser simulado en top-4');
  assert.ok((swapSig?.nextBlindCandidateWinRate ?? 1) <= 0.15, `Guarda next_blind de Banner->Photograph debe detectar desplome en Big; obtenido=${swapSig?.nextBlindCandidateWinRate}`);
  assert.notEqual(resB2.selectedAction.actionId, bannerSwapId, 'B2.2b debe rechazar el swap que desploma Big Blind');

  // #202 guard: changing nextBlind (e.g. moving from Big -> Boss or skipping) MUST invalidate subset retry
  // and never relabel prior Big simulation as Boss.
  const bossState = adviceMod.adaptLiveState(
    makeVisibleShop({ ...visOpts, nextKind: 'boss' }),
    makeTracker(8, 'boss', true),
    { phaseA: 'A2-2b' },
  ).state;
  const { selectiveSim: _unused, ...b2ShadowOpts } = buildSelectiveSimOptionsForProfile(pB2);
  const invalidRetry = evaluateSubsetShopRetry(resB2, bossState, b2ShadowOpts, {
    maxCandidates: 4,
    samples: 32,
    budgetMs: 60,
    isFastMc: true,
    prevState: numberDeckState,
    now: () => 0,
  });
  assert.equal(invalidRetry, null, 'Nunca debe reutilizar ni reetiquetar simulación de otra ciega');
});

test('PR B2.2 distancia al jefe (d=0,1,2), jefe viejo/ausente (b=0) y candado de no-duplicación *Boss en d=0', async () => {
  const adviceMod = await loadAdviceMod();
  const buildState = (nextKind: 'small' | 'big' | 'boss') => adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 5,
      nextKind,
      money: 26,
      smallScore: 11000,
      bigScore: 16500,
      bossScore: 22000,
      bossName: 'The Plant',
      jokers: [
        { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
      ],
      shopCards: [
        { id: 10, key: 'j_photograph', label: 'Photograph', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'First played face card gives X2 Mult when scored' } },
        { id: 11, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'X3 Mult' } },
      ],
    }),
    makeTracker(5, nextKind, true),
    { phaseA: 'A2-2b' },
  ).state;

  const stSmall = buildState('small');
  const stBig = buildState('big');
  const stBoss = buildState('boss');

  assert.deepEqual(computeBossDistance(stSmall), { distance: 2, hasSameAnteBoss: true, bossDiscount: 1 / 3 });
  assert.deepEqual(computeBossDistance(stBig), { distance: 1, hasSameAnteBoss: true, bossDiscount: 1 / 2 });
  assert.deepEqual(computeBossDistance(stBoss), { distance: 0, hasSameAnteBoss: true, bossDiscount: 1 });

  const commonOpts = { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true };

  // 1) d = 0 (next === boss): *Boss features MUST be strictly 0 while next block stays intact!
  const bossRaw = assessShopShadow(stBoss, { ...commonOpts, nextBlindScenario: true, bossDistanceDiscount: false });
  const bossDisc = assessShopShadow(stBoss, { ...commonOpts, nextBlindScenario: true, bossDistanceDiscount: true });
  const cavRawD0 = bossRaw.ranked.find(r => r.candidate.boughtJokerCatalogId === 'cavendish')!;
  const cavDiscD0 = bossDisc.ranked.find(r => r.candidate.boughtJokerCatalogId === 'cavendish')!;
  assert.ok((cavRawD0.features.values.deltaProxyLogScore ?? 0) > 0.2);
  assert.ok((cavRawD0.features.values.deltaProxyLogBoss ?? 0) > 0.2, 'sin descuento, d=0 duplicaba deltaProxyLogBoss');
  assert.equal(cavDiscD0.features.values.proxyLogScoreToNext, cavRawD0.features.values.proxyLogScoreToNext);
  assert.equal(cavDiscD0.features.values.deltaProxyLogScore, cavRawD0.features.values.deltaProxyLogScore);
  assert.equal(cavDiscD0.features.values.closesNextBlindGap, cavRawD0.features.values.closesNextBlindGap);
  assert.equal(cavDiscD0.features.values.proxyLogScoreToBoss, 0, 'Candado d=0: proxyLogScoreToBoss debe ser 0');
  assert.equal(cavDiscD0.features.values.deltaProxyLogBoss, 0, 'Candado d=0: deltaProxyLogBoss debe ser 0');
  assert.equal(cavDiscD0.features.values.closesBossGap, 0, 'Candado d=0: closesBossGap debe ser 0');
  assert.equal(cavDiscD0.features.knownFlags.proxyLogScoreToBoss, 0);
  assert.equal(cavDiscD0.features.knownFlags.deltaProxyLogBoss, 0);

  // 2) d = 1 (Big) and d = 2 (Small): B2.2b preserves full Boss proxy sensitivity (scale = 1, NO 1/(1+d) cut!)
  //    for same-Ante Boss while keeping d = 0 locked at 0 and stale/absent Boss at 0!
  for (const st of [stBig, stSmall] as const) {
    const raw = assessShopShadow(st, { ...commonOpts, nextBlindScenario: true, bossDistanceDiscount: false });
    const disc = assessShopShadow(st, { ...commonOpts, nextBlindScenario: true, bossDistanceDiscount: true });
    const cavR = raw.ranked.find(r => r.candidate.boughtJokerCatalogId === 'cavendish')!;
    const cavD = disc.ranked.find(r => r.candidate.boughtJokerCatalogId === 'cavendish')!;
    assert.ok(Math.abs((cavD.features.values.proxyLogScoreToBoss ?? 0) - (cavR.features.values.proxyLogScoreToBoss ?? 0)) < 1e-9);
    assert.ok(Math.abs((cavD.features.values.deltaProxyLogBoss ?? 0) - (cavR.features.values.deltaProxyLogBoss ?? 0)) < 1e-9);
    assert.ok(Math.abs((cavD.features.values.closesBossGap ?? 0) - (cavR.features.values.closesBossGap ?? 0)) < 1e-9);

    // Photograph into The Plant triggers full bossCounterPenalty=1 on same-Ante Boss!
    const photoD = disc.ranked.find(r => r.candidate.boughtJokerCatalogId === 'photograph')!;
    assert.ok(Math.abs((photoD.features.values.bossCounterPenalty ?? 0) - 1) < 1e-9);
  }

  // 3) Stale boss (wrong Ante) or absent boss -> b = 0, all *Boss & bossCounterPenalty = 0!
  const staleBossState = structuredClone(stBig);
  if (staleBossState.observed.visibleBoss.status === 'known') {
    staleBossState.observed.visibleBoss.value.ante = 4; // stale Ante 4 boss while nextBlind is Ante 5!
  }
  assert.deepEqual(computeBossDistance(staleBossState), { distance: 1, hasSameAnteBoss: false, bossDiscount: 0 });
  const staleAss = assessShopShadow(staleBossState, { ...commonOpts, nextBlindScenario: true });
  const stalePhoto = staleAss.ranked.find(r => r.candidate.boughtJokerCatalogId === 'photograph')!;
  assert.equal(stalePhoto.features.values.proxyLogScoreToBoss, 0);
  assert.equal(stalePhoto.features.values.deltaProxyLogBoss, 0);
  assert.equal(stalePhoto.features.values.closesBossGap, 0);
  assert.equal(stalePhoto.features.values.bossCounterPenalty, 0);

  const missingBossState = structuredClone(stBig);
  missingBossState.observed.visibleBoss = { status: 'unknown', reason: 'Jefe no observado' };
  assert.deepEqual(computeBossDistance(missingBossState), { distance: 1, hasSameAnteBoss: false, bossDiscount: 0 });
  const missAss = assessShopShadow(missingBossState, { ...commonOpts, nextBlindScenario: true });
  const missCav = missAss.ranked.find(r => r.candidate.boughtJokerCatalogId === 'cavendish')!;
  assert.equal(missCav.features.values.proxyLogScoreToBoss, 0);
  assert.equal(missCav.features.values.deltaProxyLogBoss, 0);
  assert.equal(missCav.features.values.closesBossGap, 0);
});

test('PR B2.2 Luchador: sin doble conteo del +5 en d=0 con MC, empate, Wall/Violet solo tras venta, eternal/Chicot y rescate descontado en d>0', async () => {
  const adviceMod = await loadAdviceMod();
  const makeWallState = (nextKind: 'big' | 'boss', luchadorModifier: Record<string, unknown> = {}, extraJokers: Record<string, unknown>[] = []) =>
    adviceMod.adaptLiveState(
      makeVisibleShop({
        ante: 5,
        nextKind,
        money: 26,
        smallScore: 11000,
        bigScore: 16500,
        bossScore: 44000, // The Wall = 4x base
        bossName: 'The Wall',
        jokers: [
          { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
          { id: 2, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'X3 Mult' } },
          ...extraJokers,
        ],
        shopCards: [
          { id: 10, key: 'j_luchador', label: 'Luchador', set: 'JOKER', state: [], modifier: luchadorModifier, cost: { buy: 5, sell: 2 }, value: { effect: 'Sell this card to disable the current Boss Blind' } },
        ],
        hands: {
          ...REAL_BASE_HANDS,
          Pair: { level: 4, chips: 55, mult: 5, played: 12, played_this_round: 0 },
        },
      }),
      makeTracker(5, nextKind, true),
      { phaseA: 'A2-2b' },
    ).state;

  const pB2 = resolveShopPolicyProfile({ policy: 'utility-b2-dev', consumer: 'sweep' });
  const wallBossState = makeWallState('boss');
  const wallRes = assessShopWithSelectiveSim(wallBossState, buildSelectiveSimOptionsForProfile(pB2));

  // Even though at d=0 logScoreToBoss === logScoreToNextBlind (tie!), MC simulates legal Luchador sale via bossScenario(projected, true)!
  assert.equal(wallRes.baseProxy.logScoreToBoss, wallRes.baseProxy.logScoreToNextBlind);
  const holdSim = wallRes.selectiveSim.simByActionId?.get('hold');
  const luchadorEntry = wallRes.ranked.find(r => r.candidate.boughtJokerCatalogId === 'luchador')!;
  const luchadorSim = wallRes.selectiveSim.simByActionId?.get(luchadorEntry.candidate.action.actionId);

  assert.equal(holdSim?.scenario?.targetChips, 44000, 'hold debe mantener meta completa de The Wall (44.000)');
  assert.equal(luchadorSim?.provenance, 'simulated');
  assert.equal(luchadorSim?.legalIntervention, 'luchador_boss_disable');
  assert.equal(luchadorSim?.scenario?.targetChips, 22000, 'The Wall debe reducir meta a la mitad (22.000) SOLO tras venta de Luchador');
  assert.equal(luchadorSim?.scenario?.bossName, null);

  // Candado #2: score of Luchador in Pass 2 MUST equal pure linear score of the active model (NO extra +5 * luchadorGain)!
  const pureLinear = scoreFeatureVector(luchadorEntry.features, resolveModelForShopPolicyProfile(pB2));
  assert.equal(luchadorEntry.score, pureLinear, 'Candado Luchador d=0: prohibido sumar +5*luchadorGain cuando el MC ya simuló la venta');

  // Violet Vessel (T=300,000 -> T=100,000 only after sellable Luchador!)
  const violetState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 8,
      nextKind: 'boss',
      money: 26,
      smallScore: 50000,
      bigScore: 75000,
      bossScore: 300000,
      bossName: 'Violet Vessel',
      jokers: [
        { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
        { id: 2, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'X3 Mult' } },
      ],
      shopCards: [
        { id: 10, key: 'j_luchador', label: 'Luchador', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'Sell this card to disable the current Boss Blind' } },
      ],
    }),
    makeTracker(8, 'boss', true),
    { phaseA: 'A2-2b' },
  ).state;
  const violetRes = assessShopWithSelectiveSim(violetState, buildSelectiveSimOptionsForProfile(pB2));
  const violetLuchador = violetRes.ranked.find(r => r.candidate.boughtJokerCatalogId === 'luchador')!;
  const violetSim = violetRes.selectiveSim.simByActionId?.get(violetLuchador.candidate.action.actionId);
  assert.equal(violetRes.selectiveSim.simByActionId?.get('hold')?.scenario?.targetChips, 300000);
  assert.equal(violetSim?.legalIntervention, 'luchador_boss_disable');
  assert.equal(violetSim?.scenario?.targetChips, 100000, 'Violet Vessel debe dividir meta entre 3 tras venta legal de Luchador');

  // Non-sellable (eternal) Luchador MUST NOT disable boss or reduce Wall target!
  const eternalWallState = structuredClone(wallBossState);
  if (eternalWallState.observed.shop.status === 'known') {
    eternalWallState.observed.shop.value.cardOffers[0]!.stickers = known(['eternal']);
  }
  const eternalRes = assessShopWithSelectiveSim(eternalWallState, buildSelectiveSimOptionsForProfile(pB2));
  const eternalLuchador = eternalRes.ranked.find(r => r.candidate.boughtJokerCatalogId === 'luchador')!;
  assert.equal(canSellLuchador(eternalLuchador.candidate.projectedState), false);
  assert.equal(bossScenario(eternalLuchador.candidate.projectedState, true, true), undefined);
  const eternalSim = eternalRes.selectiveSim.simByActionId?.get(eternalLuchador.candidate.action.actionId);
  assert.equal(eternalSim?.legalIntervention, undefined);
  assert.equal(eternalSim?.scenario?.targetChips, 44000, 'Luchador eterno no puede reducir meta de The Wall');
  assert.equal(eternalLuchador.score, scoreFeatureVector(eternalLuchador.features, resolveModelForShopPolicyProfile(pB2)));

  // With Chicot already owned: Luchador does NOT get fake boss disable!
  const chicotWallState = makeWallState('boss', {}, [
    { id: 3, key: 'j_chicot', label: 'Chicot', set: 'JOKER', state: [], modifier: {}, cost: { sell: 10 }, value: { effect: 'Disables effect of every Boss Blind' } },
  ]);
  const chicotRes = assessShopWithSelectiveSim(chicotWallState, buildSelectiveSimOptionsForProfile(pB2));
  const chicotLuchador = chicotRes.ranked.find(r => r.candidate.boughtJokerCatalogId === 'luchador')!;
  assert.equal(canSellLuchador(chicotLuchador.candidate.projectedState), false);
  assert.equal(chicotRes.selectiveSim.simByActionId?.get(chicotLuchador.candidate.action.actionId)?.legalIntervention, undefined);

  // At d = 1 (Big before Wall): B2.2b runs Boss-primary MC (The Wall 44,000) without premature Luchador disable
  // (`legalIntervention === undefined`), and analytical Luchador rescue is weighted once by b = 0.5 (no double counting)!
  const wallBigState = makeWallState('big');
  const wallBigRes = assessShopWithSelectiveSim(wallBigState, buildSelectiveSimOptionsForProfile(pB2));
  const bigLuchador = wallBigRes.ranked.find(r => r.candidate.boughtJokerCatalogId === 'luchador')!;
  const bigLuchSim = wallBigRes.selectiveSim.simByActionId?.get(bigLuchador.candidate.action.actionId);
  assert.equal(wallBigRes.selectiveSim.scenario?.blindKind, 'boss');
  assert.equal(wallBigRes.selectiveSim.scenario?.targetChips, 44000);
  assert.equal(wallBigRes.selectiveSim.nextScenario?.blindKind, 'big');
  assert.equal(bigLuchSim?.legalIntervention, undefined);
  const fullProxyShadow = assessShopShadow(wallBigState, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    bossDistanceDiscount: false,
    simByActionId: wallBigRes.selectiveSim.simByActionId,
  });
  const bigLuchNoDisc = fullProxyShadow.ranked.find(r => r.candidate.boughtJokerCatalogId === 'luchador')!;
  const bonusFull = bigLuchNoDisc.score - scoreFeatureVector(bigLuchNoDisc.features, UTILITY_MODEL_V2_1_BT);
  const bonusDisc = bigLuchador.score - scoreFeatureVector(bigLuchador.features, resolveModelForShopPolicyProfile(pB2));
  assert.ok(bonusFull > 0.5, 'en d=1 ante Wall deficitario, Luchador debe tener rescate proxy positivo');
  assert.ok(Math.abs(bonusDisc - bonusFull * 0.5) < 1e-3, `rescate proxy en d=1 debe escalarse por b=0.5 (full=${bonusFull}, disc=${bonusDisc})`);
});

test('PR B2.2 reserva táctica (Big segura vs Big peligrosa, Bull/Bootstraps, reserva manual), Needle+Burglar, Verdant Leaf no ejecutable y Hieroglyph', async () => {
  const adviceMod = await loadAdviceMod();
  const pB2 = resolveShopPolicyProfile({ policy: 'utility-b2-dev', consumer: 'sweep' });

  // 1) Ante 7 Big safe (winRate=1.0) even with huge future Boss deficit -> NO survival regime, NO reserve cut below $25, NO bossRescue interest erasure!
  const ante7BigState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 7,
      nextKind: 'big',
      money: 28,
      smallScore: 35000,
      bigScore: 52500,
      bossScore: 280000, // huge boss deficit on proxy
      bossName: 'The Wall',
      jokers: [
        { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
        { id: 2, key: 'j_cavendish', label: 'Cavendish', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'X3 Mult' } },
        { id: 3, key: 'j_card_sharp', label: 'Card Sharp', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X3 Mult if played poker hand has already been played this round' } },
        { id: 4, key: 'j_duo', label: 'The Duo', set: 'JOKER', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'X2 Mult if played hand contains a Pair' } },
      ],
      shopCards: [
        { id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 6, sell: 3 }, value: { effect: '+3 Mult for each Joker card' } },
      ],
      hands: {
        ...REAL_BASE_HANDS,
        Pair: { level: 6, chips: 85, mult: 7, played: 20, played_this_round: 0 },
      },
    }),
    makeTracker(7, 'big', true),
    { phaseA: 'A2-2b' },
  ).state;

  const baseProxy7 = estimatePartialRunScore(ante7BigState, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  assert.ok(baseProxy7.logScoreToBoss < 0, 'el jefe futuro debe ser deficitario para probar la guarda');
  const safeBigSim = { baseWinRate: 1, candidateWinRate: 1, candidateSpareHandRate: 1, provenance: 'simulated' as const };
  const safeReserveB2 = computeTacticalCashReserve(ante7BigState, baseProxy7, 'endgame', safeBigSim, {
    calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: true, deltaLogBoss: 0.2, verifiableAction: true,
  });
  const safeReserveB1 = computeTacticalCashReserve(ante7BigState, baseProxy7, 'endgame', safeBigSim, {
    calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: false, deltaLogBoss: 0.2,
  });
  assert.equal(safeReserveB2, 25, 'Big segura con cero futuro en jefe lejano NO debe recortar la reserva táctica');
  assert.equal(safeReserveB1, 5, 'control B1 sí recortaba a $5 por bossRescue lejano');

  // Dangerous Big (baseWinRate < 0.40) DOES activate critical reserve ($10)!
  const dangerousBigSim = { baseWinRate: 0.25, candidateWinRate: 0.25, candidateSpareHandRate: 0, provenance: 'simulated' as const };
  const critReserve = computeTacticalCashReserve(ante7BigState, baseProxy7, 'survival', dangerousBigSim, {
    calibrated: true, mcRegime: true, shop2B: true, nextBlindScenario: true,
  });
  assert.equal(critReserve, 10, 'Big peligrosa (p<0.40) sí debe activar reserva crítica ($10)');

  // 2) At d = 0: bossRescue requires verifiable action and respects Bull/Bootstraps and manual reserve!
  const ante6BossBull = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 6,
      nextKind: 'boss',
      money: 28,
      smallScore: 20000,
      bigScore: 30000,
      bossScore: 80000,
      bossName: 'The Wall',
      jokers: [
        { id: 1, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +56 Chips)' } },
      ],
    }),
    makeTracker(6, 'boss', true),
    { phaseA: 'A2-2b' },
  ).state;
  const bullProxy = estimatePartialRunScore(ante6BossBull, { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true });
  assert.equal(
    isImmediateBossRescue(ante6BossBull, bullProxy, undefined, { shop2B: true, nextBlindScenario: true, deltaLogNext: 0.3, verifiableAction: true }),
    false,
    'con Bull en mesa, bossRescue en d=0 no debe recortar reserva ni borrar interés',
  );
  const noBullBoss = structuredClone(ante6BossBull);
  if (noBullBoss.observed.jokers.status === 'known') noBullBoss.observed.jokers.value = [];
  assert.equal(
    isImmediateBossRescue(noBullBoss, bullProxy, undefined, { shop2B: true, nextBlindScenario: true, deltaLogNext: 0.3, verifiableAction: false }),
    false,
    'acción no verificable (reroll/pack/hold) no activa bossRescue en d=0',
  );
  assert.equal(
    isImmediateBossRescue(noBullBoss, bullProxy, undefined, { shop2B: true, nextBlindScenario: true, deltaLogNext: 0.3, verifiableAction: true, manualReserve: 25 }),
    false,
    'reserva manual bloquea bossRescue en d=0',
  );
  assert.equal(
    isImmediateBossRescue(noBullBoss, bullProxy, undefined, { shop2B: true, nextBlindScenario: true, deltaLogNext: 0.3, verifiableAction: true }),
    true,
    'acción determinista verificable sin Bull ni reserva manual sí activa bossRescue en d=0',
  );

  // 3) Needle + Burglar (4 hands vs 1 hand) and no false bossCounterPenalty with Burglar!
  const needleWithBurglar = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      nextKind: 'boss',
      money: 20,
      bossScore: 10000,
      bossName: 'The Needle',
      jokers: [
        { id: 1, key: 'j_burglar', label: 'Burglar', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'When Blind is selected, gain +3 Hands and lose all discards' } },
        { id: 2, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
      ],
    }),
    makeTracker(4, 'boss', true),
    { phaseA: 'A2-2b' },
  ).state;
  const needleNoBurglar = structuredClone(needleWithBurglar);
  if (needleNoBurglar.observed.jokers.status === 'known') {
    needleNoBurglar.observed.jokers.value = needleNoBurglar.observed.jokers.value.filter(j => j.catalogId !== 'burglar');
  }
  const needleBurglarRes = assessShopWithSelectiveSim(needleWithBurglar, buildSelectiveSimOptionsForProfile(pB2));
  const needlePlainRes = assessShopWithSelectiveSim(needleNoBurglar, buildSelectiveSimOptionsForProfile(pB2));
  assert.equal(needleBurglarRes.selectiveSim.baseHandsPerRound, 4, 'Needle + Burglar debe simular 4 manos');
  assert.equal(needlePlainRes.selectiveSim.baseHandsPerRound, 1, 'Needle sin Burglar debe simular 1 mano');
  assert.equal(needleBurglarRes.baseProxy.composition.bossCounterPenalty, 0, 'Needle + Burglar (4 manos) no debe añadir bossCounterPenalty');
  assert.equal(needlePlainRes.baseProxy.composition.bossCounterPenalty, 0.7);

  // 4) Non-executable purchase at 5/5 with all eternal jokers against Verdant Leaf -> Luchador cannot be bought!
  const lockedLeaf = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 8,
      nextKind: 'boss',
      money: 30,
      smallScore: 50000,
      bigScore: 75000,
      bossScore: 100000,
      bossName: 'Verdant Leaf',
      jokers: [1, 2, 3, 4, 5].map(id => ({
        id, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+4 Mult' },
      })),
      shopCards: [
        { id: 10, key: 'j_luchador', label: 'Luchador', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'Sell this card to disable the current Boss Blind' } },
      ],
    }),
    makeTracker(8, 'boss', true),
    { phaseA: 'A2-2b' },
  ).state;
  if (lockedLeaf.observed.jokers.status === 'known') {
    for (const j of lockedLeaf.observed.jokers.value) j.stickers = known(['eternal']);
  }
  const lockedRes = assessShopWithSelectiveSim(lockedLeaf, buildSelectiveSimOptionsForProfile(pB2));
  assert.equal(lockedRes.ranked.some(r => r.candidate.boughtJokerCatalogId === 'luchador'), false, 'compra no ejecutable en 5/5 eternos no debe entrar al ranking');

  // 5) Unknown nextBlind target (Hieroglyph stale panel) -> NO MC, scenario_unavailable, calibrated proxy only!
  const unavailState = structuredClone(ante7BigState);
  if (unavailState.observed.nextBlind.status === 'known') {
    unavailState.observed.nextBlind.value.target = { status: 'unknown', reason: 'Meta no verificada tras Hieroglyph.' };
  }
  const unavailSel = selectSelectiveSimScenario(unavailState, { logScoreToBoss: -1, logScoreToNextBlind: 0.2 }, { shop2B: true, nextBlindScenario: true });
  assert.equal(unavailSel.bindingBoss, false);
  assert.equal(unavailSel.scenarioReason, 'scenario_unavailable');
  const unavailRes = assessShopWithSelectiveSim(unavailState, buildSelectiveSimOptionsForProfile(pB2));
  assert.equal(unavailRes.selectiveSim.triggered, false);
  assert.equal(unavailRes.selectiveSim.provenance, 'unavailable');
  assert.equal(unavailRes.selectiveSim.scenarioReason, 'scenario_unavailable');

  // 6) F-02: Hieroglyph voucher projects exact (ante - 1, hands - 1, scaled target). In Ante 1-4 it stays
  // skipped as 'scenario_change' (no early panic override over jokers); in Ante >= 5 it simulates on (ante - 1).
  const hieroShopState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      nextKind: 'big',
      money: 28,
      vouchers: [
        { id: 30, key: 'v_hieroglyph', label: 'Hieroglyph', set: 'VOUCHER', state: [], modifier: {}, cost: { buy: 10, sell: 5 }, value: { effect: '-1 Ante, -1 hand each round' } },
      ],
    }),
    makeTracker(4, 'big', true),
    { phaseA: 'A2-2b' },
  ).state;
  const hieroRes = assessShopWithSelectiveSim(hieroShopState, buildSelectiveSimOptionsForProfile(pB2));
  const hieroCand = hieroRes.ranked.find(r => r.candidate.action.kind === 'buy_voucher' && r.candidate.action.metadata.catalogId === 'v_hieroglyph');
  assert.ok(hieroCand, 'v_hieroglyph debe generarse como candidato en Ante 4');
  assert.equal(hieroCand.candidate.projectedState.observed.nextBlind.status, 'known');
  if (hieroCand.candidate.projectedState.observed.nextBlind.status === 'known') {
    assert.equal(hieroCand.candidate.projectedState.observed.nextBlind.value.ante, 3, 'v_hieroglyph proyecta Ante 4 -> Ante 3');
    assert.equal(hieroCand.candidate.projectedState.observed.nextBlind.value.target.status, 'known');
    if (hieroCand.candidate.projectedState.observed.nextBlind.value.target.status === 'known') {
      assert.equal(hieroCand.candidate.projectedState.observed.nextBlind.value.target.value, 3000, 'Ante 4 Big (7500) -> Ante 3 Big (3000)');
    }
  }
  assert.ok(
    hieroRes.selectiveSim.skippedCandidates.some(s => s.kind === 'buy_voucher' && s.reason === 'scenario_change'),
    'v_hieroglyph en Ante 4 debe seguir marcándose scenario_change para no crear pánico temprano sobre jokers',
  );

  // 6b) Subset retry with nextBlindScenario=true preserves immediate-blind scenario and matches fresh evaluation
  const multiShopState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      nextKind: 'big',
      money: 28,
      jokers: [{ id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } }],
      shopCards: [
        { id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
        { id: 11, key: 'j_banner', label: 'Banner', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: '+30 Chips for each remaining discard' } },
        { id: 12, key: 'j_jolly', label: 'Jolly Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: '+8 Mult if played hand contains a Pair' } },
        { id: 13, key: 'j_sly', label: 'Sly Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: '+50 Chips if played hand contains a Pair' } },
        { id: 14, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+10 Mult if played hand contains a Two Pair' } },
      ],
    }),
    makeTracker(4, 'big', true),
    { phaseA: 'A2-2b' },
  ).state;
  const b2Opts = buildSelectiveSimOptionsForProfile(pB2, { now: () => 0 });
  const fullB2 = assessShopWithSelectiveSim(multiShopState, b2Opts);
  const rmSimId = fullB2.selectiveSim.simulatedActionIds.find(id => id !== 'hold')!;
  const rmOfferId = fullB2.ranked.find(r => r.candidate.action.actionId === rmSimId)?.candidate.action.offerId!;
  const subB2State = structuredClone(multiShopState);
  if (subB2State.observed.shop.status === 'known') {
    subB2State.observed.shop.value.cardOffers = subB2State.observed.shop.value.cardOffers.filter(o => o.offerId !== rmOfferId);
  }
  const { selectiveSim: _simDrop, ...b2ShadowOnly } = b2Opts;
  const retryB2 = evaluateSubsetShopRetry(fullB2, subB2State, b2ShadowOnly, {
    maxCandidates: 4,
    samples: 32,
    budgetMs: 60,
    isFastMc: true,
    prevState: multiShopState,
    now: () => 0,
  });
  const freshB2 = assessShopWithSelectiveSim(subB2State, b2Opts);
  assert.ok(retryB2);
  assert.equal(retryB2.selectiveSim.scenario?.blindKind, freshB2.selectiveSim.scenario?.blindKind);
  assert.equal(retryB2.selectedAction.actionId, freshB2.selectedAction.actionId);

  // 7) Browser vs Worker parity on utility-b2-dev (with nextBlindScenario=true) and config/flag isolation on utility-2.1-mc
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.nextBlindScenario, false);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE, B2_DEV_SHOP_POLICY_PROFILE);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.nextBlindScenario, true);
  const sweepMod = await import(pathToFileURL(resolve('audit/live-policy/sweep.mjs')).href) as {
    versionManifest: (cfg: unknown) => { schemaVersion: string; configHash: string };
  };
  const mMc = sweepMod.versionManifest({
    policy: V2_1_MC_SHOP_POLICY_PROFILE.id,
    extractorVersion: V2_1_MC_SHOP_POLICY_PROFILE.extractorVersion,
    b2Flags: V2_1_MC_SHOP_POLICY_PROFILE.b2Flags,
  });
  const mB2 = sweepMod.versionManifest({
    policy: B2_DEV_SHOP_POLICY_PROFILE.id,
    extractorVersion: B2_DEV_SHOP_POLICY_PROFILE.extractorVersion,
    b2Flags: B2_DEV_SHOP_POLICY_PROFILE.b2Flags,
  });
  assert.equal(mMc.schemaVersion, 'b1.1-manifest-v1');
  assert.equal(mB2.schemaVersion, 'b1.1-manifest-v1');
  assert.notEqual(mMc.configHash, mB2.configHash, 'b2Flags/extractorVersion deben actualizar configHash en b1.1-manifest-v1');
  const advisor = adviceMod.createLiveAdvisor({ policy: 'utility-b2-dev' });
  try {
    // Warm worker V8 JIT on a separate state so cold-start worker timing never causes spurious budgetExhausted under parallel test load.
    await advisor.consult(makeVisibleShop({ ante: 2, nextKind: 'boss', money: 10, bossScore: 1600 }), makeTracker(2, 'boss', true), { selectiveSimBudgetMs: 500 });
    const visBig = makeVisibleShop({
      ante: 4,
      nextKind: 'big',
      money: 28,
      jokers: [{ id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } }],
      shopCards: [{ id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } }],
    });
    const tr = makeTracker(4, 'big', true);
    const workerAns = await advisor.consult(visBig, tr, { selectiveSimBudgetMs: 500 });
    const stBigPar = adviceMod.adaptLiveState(visBig, tr, { phaseA: 'A2-2b' }).state;
    const browserAns = assessRunWithActiveShopPolicy(stBigPar, undefined, 60, undefined, 'utility-b2-dev');
    assert.equal(workerAns.status, 'ready');
    assert.equal(workerAns.advice.shadow.selectiveSim.scenario?.blindKind, browserAns.selectiveSim?.scenario?.blindKind);
    assert.equal(workerAns.advice.shadow.selectiveSim.nextScenario?.blindKind, 'big');
    assert.equal(browserAns.shop?.kind, workerAns.advice.shop.kind);
    assert.equal(browserAns.regime, workerAns.advice.shadow.regime);
  } finally {
    await advisor.close();
  }
});

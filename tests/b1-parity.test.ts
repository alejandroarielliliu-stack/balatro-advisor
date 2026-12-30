import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { ACTIVE_SHOP_POLICY_PROFILE, HISTORICAL_SHOP_POLICY_PROFILES, resolveShopPolicyProfile } from '../src/advisor/shop-policy-profile.js';
import type { CompactSelectiveSimTelemetry, ShopPolicyProfile } from '../src/advisor/shop-policy-profile.js';
import { assessShopWithSelectiveSim, FAST_MC_CACHE_MAX_ENTRIES } from '../src/advisor/selective-sim.js';
import { assessRunWithActiveShopPolicy } from '../src/advisor/run-diagnosis.js';
import type { ShopRecommendation } from '../src/advisor/shop-fallback.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known } from './helpers.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
  createLiveAdvisor: (options?: unknown) => {
    policy: string;
    policyProfile: ShopPolicyProfile;
    phaseA: { arm: string; recoverCounters: boolean; structuredSwaps: boolean; shop2B?: true };
    consult: (visible: unknown, tracker: unknown, opts?: unknown) => Promise<{
      status: string;
      advice: {
        shop: ShopRecommendation;
        shadow: {
          regime: string;
          selectedActionKind: string;
          phaseA: { arm: string };
          selectiveSim: CompactSelectiveSimTelemetry;
        };
      };
    }>;
    close: () => Promise<void>;
  };
}

async function loadLiveAdviceModule(): Promise<LiveAdviceModule> {
  const url = pathToFileURL(resolve('audit/live-policy/advice.mjs')).href;
  return import(url) as Promise<LiveAdviceModule>;
}

const BASE_HANDS = Object.fromEntries([
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
  'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
].map(n => [n, { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 }]));

function makeVisibleShop({
  ante = 4,
  round = 10,
  money = 34,
  jokers = [] as Record<string, unknown>[],
  shopCards = [] as Record<string, unknown>[],
  packs = [] as Record<string, unknown>[],
  vouchers = [] as Record<string, unknown>[],
  bossName = 'The Hook',
  bigScore = 7500,
  bossScore = 10000,
  hands = BASE_HANDS,
} = {}) {
  return {
    state: 'SHOP',
    ante_num: ante,
    round_num: round,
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
    blinds: {
      small: { status: 'DEFEATED', score: Math.round(bigScore * 2 / 3) },
      big: { status: 'UPCOMING', score: bigScore },
      boss: { status: 'UPCOMING', name: bossName, score: bossScore },
    },
    hands,
  };
}

function makeTracker(ante = 4, knownDeck = true) {
  return {
    runId: 'parity-test',
    revision: 1,
    lastCleared: { ante, kind: 'small' },
    knownDeckUnmodified: knownDeck,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
}

test('PR B1.2 paridad: perfil activo compartido (A2-2b) e igualdad de acción y señales entre run-diagnosis.ts y advice.mjs', async () => {
  // 1) Profile registry: active is A2-2b with shop2B + strictObservedCounters + calibrated + mcRegime; historical profiles stay isolated.
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.id, 'utility-b2-dev');
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.b2Flags.btRecalibrated, true);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.phaseA.arm, 'A2-2b');
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.shop2B, true);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.strictObservedCounters, true);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.calibrated, true);
  assert.equal(ACTIVE_SHOP_POLICY_PROFILE.mcRegime, true);
  assert.equal(HISTORICAL_SHOP_POLICY_PROFILES['utility-2.1-mc-a0'].shop2B, false);
  assert.equal(HISTORICAL_SHOP_POLICY_PROFILES['utility-2.1-bt'].calibrated, false);
  assert.equal(resolveShopPolicyProfile({ policy: 'utility-2.1-mc', phaseA: 'A0' }).id, 'utility-2.1-mc-a0');

  const adviceMod = await loadLiveAdviceModule();
  const advisor = adviceMod.createLiveAdvisor();
  try {
    assert.equal(advisor.policyProfile.id, ACTIVE_SHOP_POLICY_PROFILE.id);
    assert.equal(advisor.phaseA.arm, 'A2-2b');
    assert.equal(advisor.phaseA.shop2B, true);
    assert.equal(advisor.phaseA.recoverCounters, true);

    const cases = [
      // Case A: Known deck + Needle + Burglar (shop2B must apply identically in browser & sweep!)
      {
        name: 'known-deck-needle-burglar',
        visible: makeVisibleShop({
          ante: 4,
          money: 28,
          bossName: 'The Needle',
          bigScore: 7500,
          bossScore: 10000,
          jokers: [
            { id: 1, key: 'j_burglar', label: 'Burglar', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'When Blind is selected, gain +3 Hands and lose all discards' } },
            { id: 2, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
          ],
          shopCards: [
            { id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
            { id: 11, key: 'c_neptune', label: 'Neptune', set: 'PLANET', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Level up Straight Flush' } },
          ],
          hands: {
            ...BASE_HANDS,
            Pair: { level: 3, chips: 40, mult: 4, played: 14, played_this_round: 0 },
            'Straight Flush': { level: 5, chips: 260, mult: 24, played: 0, played_this_round: 0 },
          },
        }),
        tracker: makeTracker(4, true),
      },
      // Case B: Known deck + Stencil dead-weight + off-build planet (tests shop2B Stencil + hand-intent parity)
      {
        name: 'known-deck-stencil-offbuild',
        visible: makeVisibleShop({
          ante: 3,
          money: 22,
          bigScore: 3000,
          bossScore: 4000,
          jokers: [
            { id: 3, key: 'j_stencil', label: 'Joker Stencil', set: 'JOKER', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'X1 Mult for each empty Joker slot' } },
            { id: 4, key: 'j_devious', label: 'Devious Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+100 Chips if played hand contains a Straight' } },
          ],
          shopCards: [
            { id: 12, key: 'c_neptune', label: 'Neptune', set: 'PLANET', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Level up Straight Flush' } },
          ],
          hands: {
            ...BASE_HANDS,
            'Two Pair': { level: 3, chips: 60, mult: 4, played: 12, played_this_round: 0 },
          },
        }),
        tracker: makeTracker(3, true),
      },
      // Case C: Unknown deck (browser & sweep both fall back cleanly to calibrated proxy without MC)
      {
        name: 'unknown-deck-fallback',
        visible: makeVisibleShop({
          ante: 2,
          money: 26,
          bigScore: 1200,
          bossScore: 1600,
          jokers: [
            { id: 5, key: 'j_mail', label: 'Mail-In Rebate', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Earn $5 for each discarded King' } },
          ],
          shopCards: [
            { id: 13, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
          ],
        }),
        tracker: makeTracker(2, false),
      },
    ];

    // Warm main-thread V8 JIT once so cold-start timing never triggers the 60ms browser cap in parity assertions.
    assessRunWithActiveShopPolicy(adviceMod.adaptLiveState(cases[0]!.visible, cases[0]!.tracker, { phaseA: advisor.phaseA }).state as GameStateV02);
    for (const c of cases) {
      const adapted = adviceMod.adaptLiveState(c.visible, c.tracker, { phaseA: advisor.phaseA });
      const browser = assessRunWithActiveShopPolicy(adapted.state as GameStateV02);
      const sweep = await advisor.consult(c.visible, c.tracker, { selectiveSimBudgetMs: 500 });
      assert.equal(sweep.status, 'ready', `${c.name}: sweep consult failed`);

      // Exact parity of shop recommendation, action kind, regime, and selectiveSim signals!
      assert.deepEqual(browser.shop, sweep.advice.shop, `${c.name}: shop recommendation mismatch`);
      assert.equal(browser.selectedActionKind, sweep.advice.shadow.selectedActionKind, `${c.name}: selectedActionKind mismatch`);
      assert.equal(browser.regime, sweep.advice.shadow.regime, `${c.name}: regime mismatch`);
      assert.equal(browser.policyProfile?.phaseA.arm, sweep.advice.shadow.phaseA.arm, `${c.name}: phaseA arm mismatch`);

      const bSim = browser.selectiveSim!;
      const sSim = sweep.advice.shadow.selectiveSim;
      assert.equal(bSim.engine, sSim.engine, `${c.name}: sim engine mismatch`);
      assert.equal(bSim.triggered, sSim.triggered, `${c.name}: sim triggered mismatch`);
      assert.equal(bSim.provenance, sSim.provenance, `${c.name}: sim provenance mismatch`);
      assert.equal(bSim.samples, sSim.samples, `${c.name}: sim samples mismatch`);
      assert.equal(bSim.baseWinRate, sSim.baseWinRate, `${c.name}: baseWinRate mismatch`);
      assert.equal(bSim.baseWinCount, sSim.baseWinCount, `${c.name}: baseWinCount mismatch`);
      assert.deepEqual(bSim.scenario, sSim.scenario, `${c.name}: scenario mismatch`);
      assert.deepEqual(bSim.baseQuantiles, sSim.baseQuantiles, `${c.name}: quantiles mismatch`);
      assert.equal(bSim.baseHandsPerRound, sSim.baseHandsPerRound, `${c.name}: handsPerRound mismatch`);
    }
  } finally {
    await advisor.close();
  }
});

test('PR B1.2 navegador: respeta abstención ante datos pendientes, objetivos manuales (save/reserve) y límites de tiempo en web', async () => {
  const adviceMod = await loadLiveAdviceModule();
  const vis = makeVisibleShop({
    ante: 2,
    money: 28,
    bigScore: 1200,
    bossScore: 1600,
    jokers: [],
    shopCards: [
      { id: 20, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
    ],
  });
  const adapted = adviceMod.adaptLiveState(vis, makeTracker(2, true), { phaseA: 'A2-2b' });
  const state = adapted.state as GameStateV02;

  // 1) Without manual objective, buys Abstract Joker to survive Ante 2.
  const freeBrowser = assessRunWithActiveShopPolicy(state);
  assert.equal(freeBrowser.shop?.kind, 'buy');
  assert.equal(freeBrowser.policyProfile?.consumerDifferences?.consumer, 'browser');
  assert.equal(freeBrowser.policyProfile?.consumerDifferences?.hasManualObjective, false);

  // 2) Manual save objective forces hold cleanly (intentional browser difference!).
  const saveBrowser = assessRunWithActiveShopPolicy(state, undefined, 10_000, { need: 'save', purchaseReserve: 25 });
  assert.equal(saveBrowser.shop?.kind, 'hold');
  assert.equal(saveBrowser.policyProfile?.consumerDifferences?.hasManualObjective, true);

  // 3) Tight browser timeBudgetMs = 0 skips MC cleanly without crashing and records budgetMs = 0.
  const zeroBudget = assessRunWithActiveShopPolicy(state, undefined, 0);
  assert.equal(zeroBudget.selectiveSim?.triggered, false);
  assert.equal(zeroBudget.selectiveSim?.provenance, 'unavailable');
  assert.equal(zeroBudget.policyProfile?.consumerDifferences?.budgetMs, 0);

  // 4) Incomplete observed shop offer (unknown price) -> honest abstention (compare + incomplete).
  const incomplete = structuredClone(state);
  if (incomplete.observed.shop.status === 'known') {
    incomplete.observed.shop.value.cardOffers[0]!.price = { status: 'unknown', reason: 'Precio no observado.' };
  }
  const abstained = assessRunWithActiveShopPolicy(incomplete);
  assert.equal(abstained.shop?.kind, 'compare');
  assert.equal(abstained.shopComparison?.incomplete, true);

  // 5) Explicit unknown deck falls back to calibrated proxy cleanly.
  const unknownDeck = structuredClone(state);
  unknownDeck.observed.deck = { status: 'unknown', reason: 'Mazo modificado no transcrito.' };
  const noDeck = assessRunWithActiveShopPolicy(unknownDeck);
  assert.equal(noDeck.selectiveSim?.triggered, false);
  assert.equal(noDeck.selectiveSim?.provenance, 'unavailable');
  assert.equal(noDeck.policyProfile?.consumerDifferences?.unknownDeckFallback, 'calibrated_proxy_no_sim');
  assert.ok(known(1).status === 'known');
});

test('PR B1.2 auditoría caché fast-mc y reconsulta: clave sin colisiones (glass/gold, steel/stone, orden, flags), tope LRU y evaluación de delta en top-4', async () => {
  const adviceMod = await loadLiveAdviceModule();
  const baseVis = makeVisibleShop({
    ante: 4,
    money: 30,
    bigScore: 7500,
    bossScore: 10000,
    jokers: [
      { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
      { id: 2, key: 'j_photograph', label: 'Photograph', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'First played face card gives X2 Mult when scored' } },
    ],
    shopCards: [],
  });
  const baseState = adviceMod.adaptLiveState(baseVis, makeTracker(4, true), { phaseA: 'A2-2b' }).state;

  // 1) Cache key sensitivity: glass vs gold, steel vs stone, joker order, money, target, shop2B, strictObservedCounters, samples -> distinct entries!
  const cache = new Map<string, unknown>();
  const runCached = (st: GameStateV02, opts: { shop2B?: boolean; strictObservedCounters?: boolean; samples?: 8 | 16 | 32 } = {}) =>
    assessShopWithSelectiveSim(st, {
      calibrated: true,
      mcRegime: true,
      shop2B: opts.shop2B ?? true,
      strictObservedCounters: opts.strictObservedCounters ?? true,
      selectiveSim: {
        engine: 'fast-mc',
        samples: opts.samples ?? 8,
        maxCandidates: 0,
        uncertaintyThreshold: 0,
        budgetMs: 60,
        now: () => 0,
        shop2B: opts.shop2B ?? true,
        strictObservedCounters: opts.strictObservedCounters ?? true,
        fastMcCache: cache,
      },
    });

  runCached(baseState);
  assert.equal(cache.size, 1);

  // Glass vs Gold on card 0 (both start with 'g') must NOT collide!
  const glassSt = structuredClone(baseState);
  const goldSt = structuredClone(baseState);
  if (glassSt.observed.deck.status === 'known' && 'cards' in glassSt.observed.deck.value) glassSt.observed.deck.value.cards[0]!.enhancement = 'glass';
  if (goldSt.observed.deck.status === 'known' && 'cards' in goldSt.observed.deck.value) goldSt.observed.deck.value.cards[0]!.enhancement = 'gold';
  runCached(glassSt);
  assert.equal(cache.size, 2);
  runCached(goldSt);
  assert.equal(cache.size, 3);

  // Steel vs Stone on card 0 (both start with 's') must NOT collide!
  const steelSt = structuredClone(baseState);
  const stoneSt = structuredClone(baseState);
  if (steelSt.observed.deck.status === 'known' && 'cards' in steelSt.observed.deck.value) steelSt.observed.deck.value.cards[0]!.enhancement = 'steel';
  if (stoneSt.observed.deck.status === 'known' && 'cards' in stoneSt.observed.deck.value) stoneSt.observed.deck.value.cards[0]!.enhancement = 'stone';
  runCached(steelSt);
  assert.equal(cache.size, 4);
  runCached(stoneSt);
  assert.equal(cache.size, 5);

  // Joker order, money, blind target, shop2B, strictObservedCounters, samples -> all distinct!
  const reordered = structuredClone(baseState);
  if (reordered.observed.jokers.status === 'known') reordered.observed.jokers.value.reverse();
  runCached(reordered);
  assert.equal(cache.size, 6);

  const diffMoney = structuredClone(baseState);
  diffMoney.observed.money = known(99);
  runCached(diffMoney);
  assert.equal(cache.size, 7);

  const diffTarget = structuredClone(baseState);
  if (diffTarget.observed.visibleBoss.status === 'known') diffTarget.observed.visibleBoss.value.target = known(12500);
  runCached(diffTarget);
  assert.equal(cache.size, 8);

  const diffHandLevel = structuredClone(baseState);
  if (diffHandLevel.observed.handBases.status === 'known' && 'values' in diffHandLevel.observed.handBases.value) {
    diffHandLevel.observed.handBases.value.values.pair = known({ level: 3, chips: 40, mult: 4 });
  }
  runCached(diffHandLevel);
  assert.equal(cache.size, 9);

  runCached(baseState, { shop2B: false });
  assert.equal(cache.size, 10);
  runCached(baseState, { strictObservedCounters: false });
  assert.equal(cache.size, 11);
  runCached(baseState, { samples: 16 });
  assert.equal(cache.size, 12);

  // Exact repeat hits cache (no growth).
  runCached(baseState);
  assert.equal(cache.size, 12);

  // Cap check: inserting > FAST_MC_CACHE_MAX_ENTRIES never exceeds FAST_MC_CACHE_MAX_ENTRIES!
  for (let m = 100; m < 100 + FAST_MC_CACHE_MAX_ENTRIES + 12; m++) {
    const st = structuredClone(baseState);
    st.observed.money = known(m);
    runCached(st);
  }
  assert.equal(cache.size, FAST_MC_CACHE_MAX_ENTRIES);

  // 2) Reconsult fast-path in advice.mjs: when removing a blocked consumable promotes an unsimulated
  //    5th deterministic candidate into top-4, advice.mjs MUST evaluate it (matching a fresh advisor).
  const fullShopVis = makeVisibleShop({
    ante: 4,
    money: 30,
    bigScore: 7500,
    bossScore: 10000,
    jokers: [
      { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
    ],
    shopCards: [
      { id: 10, key: 'c_uranus', label: 'Uranus', set: 'PLANET', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Level up Two Pair' } },
      { id: 11, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
      { id: 12, key: 'j_jolly', label: 'Jolly Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: '+8 Mult if played hand contains a Pair' } },
      { id: 13, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+10 Mult if played hand contains a Two Pair' } },
      { id: 14, key: 'j_sly', label: 'Sly Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: '+50 Chips if played hand contains a Pair' } },
      { id: 15, key: 'j_zany', label: 'Zany Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+12 Mult if played hand contains a Three of a Kind' } },
    ],
    hands: {
      ...BASE_HANDS,
      'Two Pair': { level: 3, chips: 60, mult: 4, played: 12, played_this_round: 0 },
    },
  });
  const filteredVis = structuredClone(fullShopVis);
  filteredVis.shop.cards = filteredVis.shop.cards.filter(c => c.id !== 10);
  filteredVis.shop.count = filteredVis.shop.cards.length;
  const tr = makeTracker(4, true);

  const reuseAdvisor = adviceMod.createLiveAdvisor();
  const freshAdvisor = adviceMod.createLiveAdvisor();
  try {
    await reuseAdvisor.consult(fullShopVis, tr, { selectiveSimBudgetMs: 500 });
    const reconsult = await reuseAdvisor.consult(filteredVis, tr, { selectiveSimBudgetMs: 500 });
    const fresh = await freshAdvisor.consult(filteredVis, tr, { selectiveSimBudgetMs: 500 });
    assert.equal(reconsult.status, 'ready');
    assert.equal(fresh.status, 'ready');
    assert.deepEqual(reconsult.advice.shop, fresh.advice.shop, 'Reconsulta con candidato promovido al top-4 debe coincidir con evaluación limpia.');
    assert.equal(reconsult.advice.shadow.selectedActionKind, fresh.advice.shadow.selectedActionKind);
    assert.equal(reconsult.advice.shadow.selectiveSim.simulatedCount, fresh.advice.shadow.selectiveSim.simulatedCount);
  } finally {
    await reuseAdvisor.close();
    await freshAdvisor.close();
  }
});

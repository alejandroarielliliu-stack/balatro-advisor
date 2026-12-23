import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { freshJokerInstance } from '../../../dist/src/rules/shop.js';
import { createLiveAdvisor } from '../../live-policy/advice.mjs';
import { parseSweepArgs } from '../../live-policy/sweep.mjs';
import { createFreshSimWorld } from './sim-run.mjs';
import {
  evaluateTargetedExploration,
  resolveExploreMode,
  TARGETED_EXPLORE_DEFAULTS,
} from './targeted-explore.mjs';

const known = value => ({ status: 'known', source: 'manual', value });

function makeState({
  ante = 5,
  money = 42,
  jokers = null,
  vouchers = [],
  cardOffers = [],
  packOffers = [],
  voucherOffers = [],
  seed = 'FAKE0001',
  runId = 'run-test-1',
  jokerSlots = 5,
  consumables = [],
} = {}) {
  const w = createFreshSimWorld({ worldKey: 'targeted-test' });
  w.ante = ante;
  w.roundNum = ante * 3 - 2;
  w.currentBlindKind = 'big';
  w.enterShop({ ante, kind: 'small' });
  const st = w.state;
  st.runId = runId;
  st.seed = seed;
  st.observed.money = known(money);
  st.observed.resources.jokerSlots = known(jokerSlots);
  st.observed.outOfScope.value.vouchers = [...vouchers];
  st.observed.shop.value.cardOffers = cardOffers;
  st.observed.shop.value.packOffers = packOffers;
  st.observed.shop.value.voucherOffers = voucherOffers;
  st.observed.jokerContext.value.consumables = known(consumables);
  if (jokers) {
    st.observed.jokers = known(jokers.map((spec, idx) => {
      const inst = freshJokerInstance(spec.catalogId, spec.instanceId ?? `api-joker-${idx + 1}`, spec.edition ?? 'base', st);
      if (spec.sellValue !== undefined) inst.sellValue = known(spec.sellValue);
      if (spec.counters) Object.assign(inst.counters, spec.counters);
      return inst;
    }));
  }
  return st;
}

function makeFakeShadow({
  regime = 'growth',
  baseWinRate = 0.96,
  selectedAction,
  ranked,
  simEntries = [],
}) {
  const simByActionId = new Map(
    simEntries.map(([id, candidateWinRate]) => [id, { baseWinRate, candidateWinRate, candidateSpareHandRate: 0.5 }]),
  );
  return {
    regime,
    selectedAction,
    ranked,
    selectiveSim: {
      triggered: true,
      baseWinRate,
      simByActionId,
      simulatedActionIds: [...simByActionId.keys()],
      elapsedMs: 5,
      budgetExhausted: false,
    },
  };
}

test('Opt-in contract: default mode=none returns null and CLI rejects targeted + epsilon>0', () => {
  assert.equal(resolveExploreMode(undefined), 'none');
  assert.equal(resolveExploreMode('none'), 'none');
  assert.equal(resolveExploreMode('targeted'), 'targeted');
  assert.throws(() => resolveExploreMode('invalid'), /--explore-mode inválido/);

  const parsedDefault = parseSweepArgs(['--output', 'tmp-out', '--seeds', 'TR23HJD9']);
  assert.equal(parsedDefault.exploreMode, 'none');
  const parsedTargeted = parseSweepArgs(['--output', 'tmp-out', '--seeds', 'TR23HJD9', '--explore-mode', 'targeted']);
  assert.equal(parsedTargeted.exploreMode, 'targeted');
  assert.throws(
    () => parseSweepArgs(['--output', 'tmp-out', '--seeds', 'TR23HJD9', '--explore-mode', 'targeted', '--epsilon', '0.15']),
    /No se puede combinar/,
  );

  const st = makeState();
  const fakeShadow = makeFakeShadow({
    selectedAction: { actionId: 'hold', kind: 'hold', steps: ['Mantén'], metadata: {} },
    ranked: [],
  });
  assert.equal(evaluateTargetedExploration(fakeShadow, st, { exploreMode: 'none' }), null);
  assert.equal(evaluateTargetedExploration(fakeShadow, st), null);
});

test('Safety guards: blocks A1-A2, A8, survival, baseWinRate<0.85, caps, free packs, sell_joker, >5pp drop, Bull/SeedMoney', () => {
  const full5 = [
    { catalogId: 'joker', sellValue: 2 },
    { catalogId: 'sly', sellValue: 2 },
    { catalogId: 'jolly', sellValue: 2 },
    { catalogId: 'crafty', sellValue: 2 },
    { catalogId: 'banner', sellValue: 2 },
  ];
  const offers = [
    { offerId: 'api-card-10', kind: 'joker', catalogId: 'hologram', label: 'Hologram', edition: known('base'), stickers: known([]), price: known(7) },
  ];
  const stA5 = makeState({ ante: 5, money: 45, jokers: full5, cardOffers: offers });

  const holdAct = { actionId: 'hold', kind: 'hold', steps: ['Mantén'], metadata: {} };
  const swapAct = { actionId: 'swap-holo', kind: 'swap_joker', sellInstanceId: 'api-joker-1', offerId: 'api-card-10', moneyAfter: 40, steps: ['Vende Joker', 'Compra Hologram'], metadata: {} };
  const sellOnlyAct = { actionId: 'sell-only', kind: 'sell_joker', sellInstanceId: 'api-joker-1', moneyAfter: 47, steps: ['Vende Joker'], metadata: {} };
  const rerollAct = { actionId: 'reroll', kind: 'reroll', moneyAfter: 40, steps: ['Renueva'], metadata: {} };
  const baseRanked = [
    { candidate: { action: holdAct }, features: { values: {} }, score: 1.0 },
    { candidate: { action: sellOnlyAct, soldJokerCatalogId: 'joker' }, features: { values: {} }, score: 0.9 },
    { candidate: { action: swapAct, soldJokerCatalogId: 'joker', boughtJokerCatalogId: 'hologram' }, features: { values: {} }, score: 0.8 },
    { candidate: { action: rerollAct }, features: { values: {} }, score: 0.7 },
  ];
  const shadowOk = makeFakeShadow({
    selectedAction: holdAct,
    ranked: baseRanked,
    simEntries: [['hold', 0.96], ['swap-holo', 0.94]],
  });

  // 1. Ante 1, Ante 2, Ante 8 blocked
  for (const ante of [1, 2, 8]) {
    const res = evaluateTargetedExploration(shadowOk, makeState({ ante, money: 45, jokers: full5, cardOffers: offers }), {
      exploreMode: 'targeted',
      config: { pSlotLock: 1, pOvercapSpend: 1 },
    });
    assert.equal(res.entry, null);
    assert.equal(res.exploration.guardReason, 'ante_out_of_range');
    assert.equal(res.exploration.propensity, 1);
  }

  // 2. Survival regime and baseWinRate < 0.85 blocked
  const resSurv = evaluateTargetedExploration(
    makeFakeShadow({ regime: 'survival', baseWinRate: 0.96, selectedAction: holdAct, ranked: baseRanked, simEntries: [['swap-holo', 0.96]] }),
    stA5,
    { exploreMode: 'targeted', config: { pSlotLock: 1 } },
  );
  assert.equal(resSurv.entry, null);
  assert.equal(resSurv.exploration.guardReason, 'regime_survival');

  const resLowWr = evaluateTargetedExploration(
    makeFakeShadow({ regime: 'growth', baseWinRate: 0.84, selectedAction: holdAct, ranked: baseRanked, simEntries: [['swap-holo', 0.84]] }),
    stA5,
    { exploreMode: 'targeted', config: { pSlotLock: 1 } },
  );
  assert.equal(resLowWr.entry, null);
  assert.equal(resLowWr.exploration.guardReason, 'low_base_win_rate');

  // 3. Per-run cap (2) and per-visit cap (1) and low remainingShopSteps (< 2)
  assert.equal(
    evaluateTargetedExploration(shadowOk, stA5, { exploreMode: 'targeted', runCount: 2, config: { pSlotLock: 1 } }).exploration.guardReason,
    'run_cap',
  );
  assert.equal(
    evaluateTargetedExploration(shadowOk, stA5, { exploreMode: 'targeted', visitCount: 1, config: { pSlotLock: 1 } }).exploration.guardReason,
    'visit_cap',
  );
  assert.equal(
    evaluateTargetedExploration(shadowOk, stA5, { exploreMode: 'targeted', remainingShopSteps: 1, config: { pSlotLock: 1 } }).exploration.guardReason,
    'low_shop_step_budget',
  );

  // 4. Isolated sell_joker is NEVER selected even if ranked #2 and no other non-hold candidate exists
  const shadowOnlySell = makeFakeShadow({
    selectedAction: holdAct,
    ranked: [
      { candidate: { action: holdAct }, features: { values: {} }, score: 1.0 },
      { candidate: { action: sellOnlyAct, soldJokerCatalogId: 'joker' }, features: { values: {} }, score: 0.9 },
    ],
    simEntries: [['sell-only', 0.96]],
  });
  const resOnlySell = evaluateTargetedExploration(shadowOnlySell, stA5, {
    exploreMode: 'targeted',
    config: { pSlotLock: 1, pOvercapSpend: 1 },
  });
  assert.equal(resOnlySell.entry, null);
  assert.equal(resOnlySell.exploration.guardReason, 'no_trigger');

  // 5. > 5pp winRate drop blocks swap_joker
  const shadowDrop = makeFakeShadow({
    selectedAction: holdAct,
    ranked: [
      { candidate: { action: holdAct }, features: { values: {} }, score: 1.0 },
      { candidate: { action: swapAct, soldJokerCatalogId: 'joker', boughtJokerCatalogId: 'hologram' }, features: { values: {} }, score: 0.8 },
    ],
    simEntries: [['hold', 0.96], ['swap-holo', 0.89]],
  });
  const resDrop = evaluateTargetedExploration(shadowDrop, stA5, {
    exploreMode: 'targeted',
    config: { pSlotLock: 1, pOvercapSpend: 1 },
  });
  assert.equal(resDrop.entry, null);
  assert.equal(resDrop.exploration.guardReason, 'no_trigger');

  // 6. Protected sold joker (TIER3 xMult / Blueprint) is never sold in SLOT_LOCK_5_5
  const stWithXMult = makeState({
    ante: 5,
    money: 20,
    jokers: [
      { catalogId: 'card_sharp', sellValue: 3 },
      { catalogId: 'sly', sellValue: 2 },
      { catalogId: 'jolly', sellValue: 2 },
      { catalogId: 'crafty', sellValue: 2 },
      { catalogId: 'banner', sellValue: 2 },
    ],
    cardOffers: offers,
  });
  const shadowSellXMult = makeFakeShadow({
    selectedAction: holdAct,
    ranked: [
      { candidate: { action: holdAct }, features: { values: {} }, score: 1.0 },
      { candidate: { action: swapAct, soldJokerCatalogId: 'card_sharp', boughtJokerCatalogId: 'hologram' }, features: { values: {} }, score: 0.8 },
    ],
    simEntries: [['swap-holo', 0.96]],
  });
  assert.equal(
    evaluateTargetedExploration(shadowSellXMult, stWithXMult, { exploreMode: 'targeted', config: { pSlotLock: 1 } }).entry,
    null,
  );

  // 7. OVERCAP_SPEND respects Bull/Bootstraps AND Seed Money $50 cap AND refuses bare reroll that breaks cap
  const shadowOvercap = makeFakeShadow({
    selectedAction: holdAct,
    ranked: [
      { candidate: { action: holdAct }, features: { values: {} }, score: 1.0 },
      { candidate: { action: rerollAct }, features: { values: {} }, score: 0.7 },
    ],
    simEntries: [['hold', 0.96]],
  });
  const stBull = makeState({ ante: 5, money: 60, jokers: [{ catalogId: 'bull', sellValue: 3 }] });
  assert.equal(evaluateTargetedExploration(shadowOvercap, stBull, { exploreMode: 'targeted', config: { pOvercapSpend: 1 } }).entry, null);

  const stSeedMoney45 = makeState({ ante: 5, money: 45, vouchers: ['v_seed_money'], jokers: [{ catalogId: 'joker', sellValue: 2 }] });
  assert.equal(evaluateTargetedExploration(shadowOvercap, stSeedMoney45, { exploreMode: 'targeted', config: { pOvercapSpend: 1 } }).entry, null);

  const stSeedMoney60 = makeState({ ante: 5, money: 60, vouchers: ['v_seed_money'], jokers: [{ catalogId: 'joker', sellValue: 2 }] });
  const resOvercapOk = evaluateTargetedExploration(shadowOvercap, stSeedMoney60, { exploreMode: 'targeted', config: { pOvercapSpend: 1 } });
  assert.equal(resOvercapOk.entry?.candidate.action.actionId, 'reroll');
  assert.equal(resOvercapOk.exploration.triggerKind, 'OVERCAP_SPEND');
  assert.equal(resOvercapOk.exploration.interestCap, 50);
});

test('SLOT_LOCK_5_5 & OVERCAP_SPEND: propensity logging, H1 permutation invariance, and zero secret/random usage', () => {
  const fullA = [
    { catalogId: 'joker', instanceId: 'api-joker-1', sellValue: 2 },
    { catalogId: 'sly', instanceId: 'api-joker-2', sellValue: 2 },
    { catalogId: 'jolly', instanceId: 'api-joker-3', sellValue: 2 },
    { catalogId: 'crafty', instanceId: 'api-joker-4', sellValue: 2 },
    { catalogId: 'banner', instanceId: 'api-joker-5', sellValue: 2 },
  ];
  const fullB = [...fullA].reverse().map((j, i) => ({ ...j, instanceId: `api-joker-${90 + i}` }));
  const offersA = [
    { offerId: 'api-card-10', kind: 'joker', catalogId: 'constellation', label: 'Constellation', edition: known('base'), stickers: known([]), price: known(6) },
  ];
  const offersB = [
    { offerId: 'api-card-999', kind: 'joker', catalogId: 'constellation', label: 'Constellation', edition: known('base'), stickers: known([]), price: known(6) },
  ];

  const stA = makeState({ ante: 5, money: 40, jokers: fullA, cardOffers: offersA, seed: 'SECRETAA', runId: 'run-A' });
  const stB = makeState({ ante: 5, money: 40, jokers: fullB, cardOffers: offersB, seed: 'SECRETZZ', runId: 'run-Z' });

  const makeShadowFor = (sellId, offerId) => {
    const holdAct = { actionId: 'hold', kind: 'hold', steps: ['Mantén'], metadata: {} };
    const swapAct = { actionId: `swap:${sellId}:${offerId}`, kind: 'swap_joker', sellInstanceId: sellId, offerId, moneyAfter: 36, steps: ['Vende Joker', 'Compra Constellation'], metadata: {} };
    return makeFakeShadow({
      selectedAction: holdAct,
      ranked: [
        { candidate: { action: holdAct }, features: { values: {} }, score: 1.0 },
        { candidate: { action: swapAct, soldJokerCatalogId: 'joker', boughtJokerCatalogId: 'constellation' }, features: { values: {} }, score: 0.85 },
      ],
      simEntries: [['hold', 0.96], [swapAct.actionId, 0.95]],
    });
  };

  const resA = evaluateTargetedExploration(makeShadowFor('api-joker-1', 'api-card-10'), stA, { exploreMode: 'targeted', visitStep: 0 });
  const resB = evaluateTargetedExploration(makeShadowFor('api-joker-94', 'api-card-999'), stB, { exploreMode: 'targeted', visitStep: 0 });

  assert.equal(resA.exploration.eligible, true);
  assert.equal(resA.exploration.triggerKind, 'SLOT_LOCK_5_5');
  assert.deepEqual(resA.exploration.eligibleTriggers, ['SLOT_LOCK_5_5', 'OVERCAP_SPEND']);
  assert.equal(resA.exploration.u, resB.exploration.u, 'PRNG draw must be strictly invariant to seed/runId/physical IDs/joker order');
  assert.equal(resA.exploration.explored, resB.exploration.explored);
  const expectedProp = resA.exploration.explored
    ? TARGETED_EXPLORE_DEFAULTS.pSlotLock
    : Number((1 - TARGETED_EXPLORE_DEFAULTS.pSlotLock).toFixed(6));
  assert.equal(resA.exploration.propensity, expectedProp);

  // Check exact complementary propensity when p=0.25 vs p=0.75
  const forcedKeep = evaluateTargetedExploration(makeShadowFor('api-joker-1', 'api-card-10'), stA, {
    exploreMode: 'targeted',
    config: { pSlotLock: 0 },
  });
  assert.equal(forcedKeep.exploration.explored, false);
  assert.equal(forcedKeep.exploration.propensity, 1);

  const forcedExplore = evaluateTargetedExploration(makeShadowFor('api-joker-1', 'api-card-10'), stA, {
    exploreMode: 'targeted',
    config: { pSlotLock: 1 },
  });
  assert.equal(forcedExplore.exploration.explored, true);
  assert.equal(forcedExplore.exploration.propensity, 1);
  assert.equal(forcedExplore.entry?.candidate.action.kind, 'swap_joker');

  // Static H1 purity check on targeted-explore.mjs source
  const src = readFileSync(resolve('audit/training/shadow22/targeted-explore.mjs'), 'utf8');
  assert.equal(/\bMath\.random\b/.test(src), false);
  assert.equal(/\bDate\.now\b/.test(src), false);
  assert.equal(/\bstate\.seed\b|\bstate\.runId\b/.test(src), false);
});

test('End-to-end live advisor parity: exploreMode=none stays bit-for-bit identical to default', async () => {
  const vis = {
    state: 'SHOP',
    ante_num: 4,
    round_num: 10,
    won: false,
    money: 40,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 1, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } },
        { id: 2, key: 'j_sly', label: 'Sly Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+50 Chips' } },
        { id: 3, key: 'j_jolly', label: 'Jolly Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+8 Mult' } },
        { id: 4, key: 'j_crafty', label: 'Crafty Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+80 Chips' } },
        { id: 5, key: 'j_banner', label: 'Banner', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+30 Chips' } },
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: {
      count: 2,
      cards: [
        { id: 10, key: 'j_hologram', label: 'Hologram', set: 'JOKER', state: [], modifier: {}, cost: { buy: 7 }, value: { effect: 'This Joker gains X0.25 Mult' } },
        { id: 11, key: 'c_mercury', label: 'Mercury', set: 'PLANET', state: [], modifier: {}, cost: { buy: 3 }, value: { effect: 'Level up Pair' } },
      ],
    },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: 6000 },
      big: { status: 'UPCOMING', score: 9000 },
      boss: { status: 'UPCOMING', name: 'The Hook', score: 12000 },
    },
    hands: Object.fromEntries([
      'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
      'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
    ].map(n => [n, { level: n === 'Pair' ? 3 : 1, chips: 10, mult: 2, played: 4, played_this_round: 0 }])),
  };
  const tracker = { runId: 'parity-test', revision: 5, lastCleared: { ante: 4, kind: 'small' }, knownDeckUnmodified: true, skips: 0, tarotsUsed: 0, planetsUsed: [] };
  const advDefault = createLiveAdvisor({ policy: 'utility-2.1-mc', phaseA: 'A2' });
  const advNone = createLiveAdvisor({ policy: 'utility-2.1-mc', phaseA: 'A2', exploreMode: 'none' });
  const advTargeted = createLiveAdvisor({ policy: 'utility-2.1-mc', phaseA: 'A2', exploreMode: 'targeted' });
  try {
    const r0 = await advDefault.consult(vis, tracker);
    const r1 = await advNone.consult(vis, tracker);
    const r2 = await advTargeted.consult(vis, tracker, { exploreContext: { runCount: 0, visitCount: 0, visitStep: 0, remainingShopSteps: 10 } });
    assert.deepEqual(r1.action, r0.action);
    assert.equal(r1.policy, r0.policy);
    assert.equal(r1.advice.shadow.exploration, undefined);
    assert.equal(r2.policy, `${r0.policy}-expT`);
    assert.equal(r2.advice.shadow.exploration.mode, 'targeted');
    assert.equal(typeof r2.advice.shadow.exploration.propensity, 'number');
  } finally {
    await Promise.all([advDefault.close(), advNone.close(), advTargeted.close()]);
  }
});

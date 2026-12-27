import assert from 'node:assert/strict';
import test from 'node:test';
import { planTrayRelease } from './consumables.mjs';
import { consultSweepShop, mapAdvisorShopAction } from './sweep.mjs';

function mkShopState({
  money = 24,
  consumables = [],
  consLimit = 2,
  shopCards = [],
  jokers = [],
  hands = {
    'Two Pair': { level: 3, played: 18 },
    Pair: { level: 1, played: 6 },
    Flush: { level: 1, played: 0 },
  },
} = {}) {
  return {
    state: 'SHOP',
    ante_num: 6,
    round_num: 16,
    money,
    round: { reroll_cost: 5 },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: consLimit, count: consumables.length, cards: consumables },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    hands,
  };
}

test('H4T6KY72 (Tower + Fool) y casos representativos de los 38 bloqueos consumables_full nunca venden destructivamente y registran imposibilidad verificada', async () => {
  const uranusOffer = { id: 301, set: 'PLANET', key: 'c_uranus', label: 'Uranus', cost: { buy: 3 } };
  const temperanceOffer = { id: 302, set: 'TAROT', key: 'c_temperance', label: 'Temperance', cost: { buy: 3 } };
  const dummyJokerOffer = { id: 303, set: 'JOKER', key: 'j_abstract', label: 'Abstract Joker', cost: { buy: 4 } };

  // 1) H4T6KY72 exact sanitized tray: [c_tower, c_fool] wanting Uranus (Two Pair L3, 18 uses).
  const h4Vis = mkShopState({
    money: 27,
    consumables: [
      { id: 10, set: 'TAROT', key: 'c_tower', label: 'The Tower', cost: { sell: 1 } },
      { id: 11, set: 'TAROT', key: 'c_fool', label: 'The Fool', cost: { sell: 1 } },
    ],
    shopCards: [uranusOffer, dummyJokerOffer],
    jokers: [
      { id: 1, key: 'j_sly', cost: { sell: 3 }, modifier: { edition: 'FOIL' } },
      { id: 2, key: 'j_abstract', cost: { sell: 2 }, modifier: { edition: 'BASE' } },
    ],
  });

  // 1a) Default uncertified bridge -> impossible with explicit bridge reason, < 1 ms.
  const relDefault = planTrayRelease(h4Vis, uranusOffer);
  assert.equal(relDefault.status, 'impossible');
  assert.equal(relDefault.releaseReason, 'bridge_consumable_sell_uncertified');
  assert.ok(relDefault.evaluatedMs < 1, `Evaluación local debe ser < 1 ms (fue ${relDefault.evaluatedMs} ms)`);

  // 1b) Even with certified bridge + proven benefit, Tower & Fool are BOTH conservatively protected!
  const relCertified = planTrayRelease(h4Vis, uranusOffer, {
    bridgeSupportsConsumableSell: true,
    demonstratedNetBenefit: true,
  });
  assert.equal(relCertified.status, 'impossible');
  assert.equal(relCertified.releaseReason, 'all_consumables_protected');
  assert.deepEqual(
    relCertified.protectedReasons,
    [
      { key: 'c_tower', reason: 'conservative_tower_protected' },
      { key: 'c_fool', reason: 'protected_consumable' },
    ],
  );

  // 1c) Full consultSweepShop on H4T6KY72 records blockedBy + releaseReason and selects next executable alternative.
  const blockedAdvice = {
    status: 'ready',
    elapsedMs: 14,
    action: { kind: 'buy_use', method: 'buy', area: 'card', id: 301, offerId: 'api-card-301' },
  };
  let calls = 0;
  const advisor = {
    async consult(v) {
      calls++;
      if (calls === 1) return blockedAdvice;
      assert.ok(v.shop.cards.every(c => c.set !== 'PLANET' && c.set !== 'TAROT'));
      return { status: 'ready', elapsedMs: 11, action: { kind: 'reroll', method: 'reroll' } };
    },
  };
  const res = await consultSweepShop(advisor, h4Vis, {}, undefined, undefined, {
    bridgeSupportsConsumableSell: false,
    releasedOfferIds: new Set(),
    executeRelease: async () => assert.fail('No debe ejecutar liberación cuando es imposible.'),
  });
  assert.equal(calls, 2);
  assert.equal(res.blocked, blockedAdvice);
  assert.equal(res.blockedBy, 'consumables_full');
  assert.equal(res.releaseReason, 'bridge_consumable_sell_uncertified');
  assert.equal(res.trayRelease.attempted, false);
  assert.equal(res.trayRelease.totalElapsedMs, 25);
  assert.equal(res.advice.action.method, 'reroll');

  // 2) Representative sanitized historical trays from the 38 Replay50 consumables_full blocks:
  //    protected consumables, hidden items, full-tray generators, and uncertain-target tarots.
  const protectedTrays = [
    [{ id: 20, set: 'TAROT', key: 'c_high_priestess', cost: { sell: 1 } }, { id: 21, set: 'TAROT', key: 'c_strength', cost: { sell: 1 } }],
    [{ id: 22, set: 'TAROT', key: 'c_tower', cost: { sell: 1 } }, { id: 23, set: 'TAROT', key: 'c_high_priestess', cost: { sell: 1 } }],
    [{ id: 24, set: 'TAROT', key: 'c_empress', cost: { sell: 1 } }, { id: 25, set: 'TAROT', key: 'c_magician', cost: { sell: 1 } }],
    [{ id: 26, set: 'TAROT', key: 'c_devil', cost: { sell: 1 } }, { id: 27, set: 'TAROT', key: 'c_justice', cost: { sell: 1 } }],
    [{ id: 28, set: 'TAROT', key: 'c_death', cost: { sell: 1 } }, { id: 29, set: 'TAROT', key: 'c_hanged_man', cost: { sell: 1 } }],
    [{ id: 30, set: 'TAROT', key: 'c_tower', cost: { sell: 1 } }, { id: 31, state: { hidden: true } }],
  ];
  for (const tray of protectedTrays) {
    const vis = mkShopState({ consumables: tray, shopCards: [temperanceOffer] });
    const plan = planTrayRelease(vis, temperanceOffer, {
      bridgeSupportsConsumableSell: true,
      demonstratedNetBenefit: true,
    });
    assert.equal(plan.status, 'impossible', `Bandeja ${tray.map(c => c.key ?? 'hidden').join('+')} debe permanecer protegida.`);
    assert.equal(plan.releaseReason, 'all_consumables_protected');
    assert.ok(plan.evaluatedMs < 1);
  }
});

test('planTrayRelease: bandeja libre, uso seguro previo (planSafeConsumableUse), venta certificada de suit-tarot sin sinergia y rechazo de venta no certificada', async () => {
  const uranusOffer = { id: 401, set: 'PLANET', key: 'c_uranus', label: 'Uranus', cost: { buy: 3 } };
  const hermitOffer = { id: 402, set: 'TAROT', key: 'c_hermit', label: 'The Hermit', cost: { buy: 3 } };

  // 1) Free tray (1/2): tray_has_room and mapAdvisorShopAction supports both buy(buy_use) and buy_and_use.
  const freeVis = mkShopState({
    consumables: [{ id: 10, set: 'TAROT', key: 'c_fool', cost: { sell: 1 } }],
    shopCards: [uranusOffer],
  });
  assert.equal(planTrayRelease(freeVis, uranusOffer).status, 'tray_has_room');
  assert.deepEqual(
    mapAdvisorShopAction({ status: 'ready', action: { kind: 'buy_use', method: 'buy_and_use', area: 'card', id: 401 } }, freeVis),
    { method: 'buy', params: { card: 0 }, followUpUse: true },
  );

  // 2) Full tray with safe-to-use Planet [c_pluto, c_fool]: reuses planSafeConsumableUse -> frees slot -> refreshes -> reconsults & buys!
  let safeVis = mkShopState({
    consumables: [
      { id: 10, set: 'PLANET', key: 'c_pluto', label: 'Pluto', cost: { sell: 1 } },
      { id: 11, set: 'TAROT', key: 'c_fool', label: 'The Fool', cost: { sell: 1 } },
    ],
    shopCards: [uranusOffer],
  });
  const safePlan = planTrayRelease(safeVis, uranusOffer);
  assert.equal(safePlan.status, 'release');
  assert.equal(safePlan.kind, 'safe_use');
  assert.deepEqual(safePlan.action.params, { consumable: 0 });

  const buyAdvice = { status: 'ready', elapsedMs: 12, action: { kind: 'buy_use', method: 'buy', area: 'card', id: 401 } };
  let calls = 0;
  const releasedOfferIds = new Set();
  const safeAdvisor = {
    async consult(v) {
      calls++;
      assert.equal(v.shop.cards[0].id, 401);
      return { ...buyAdvice, elapsedMs: calls === 1 ? 12 : 10 };
    },
  };
  let releaseExecuted = 0;
  const safeRes = await consultSweepShop(safeAdvisor, safeVis, { rev: 1 }, undefined, undefined, {
    releasedOfferIds,
    executeRelease: async (relAction) => {
      releaseExecuted++;
      assert.equal(relAction.method, 'use');
      assert.equal(relAction.params.consumable, 0);
      safeVis = structuredClone(safeVis);
      safeVis.consumables.cards.splice(0, 1);
      safeVis.consumables.count = 1;
      return { visible: safeVis, tracker: { rev: 2 } };
    },
  });
  assert.equal(releaseExecuted, 1);
  assert.equal(calls, 2);
  assert.equal(safeRes.blockedBy, 'consumables_full');
  assert.equal(safeRes.trayRelease.outcome, 'released_and_reconsulted');
  assert.equal(safeRes.trayRelease.offerStillPresent, true);
  assert.equal(safeRes.trayRelease.totalElapsedMs, 22);
  assert.deepEqual(mapAdvisorShopAction(safeRes.advice, safeRes.refreshedVisible), { method: 'buy', params: { card: 0 }, followUpUse: true });

  // 3) Certified sell on historical [c_lovers, c_world] (no flush build) + Hermit ($20 -> net +$14): sells c_lovers!
  const suitVis = mkShopState({
    money: 20,
    consumables: [
      { id: 50, set: 'TAROT', key: 'c_lovers', label: 'The Lovers', cost: { sell: 1 } },
      { id: 51, set: 'TAROT', key: 'c_world', label: 'The World', cost: { sell: 1 } },
    ],
    shopCards: [hermitOffer],
  });
  const uncertSell = mapAdvisorShopAction({ status: 'ready', action: { kind: 'sell_consumable', method: 'sell', area: 'consumable', id: 50 } }, suitVis);
  assert.equal(uncertSell, null, 'Sin certificación de puente, mapAdvisorShopAction no debe despachar venta de consumible.');
  const certSell = mapAdvisorShopAction(
    { status: 'ready', action: { kind: 'sell_consumable', method: 'sell', area: 'consumable', id: 50 } },
    suitVis,
    { bridgeSupportsConsumableSell: true },
  );
  assert.deepEqual(certSell, { method: 'sell', params: { consumable: 0 }, followUpUse: false });

  // Without proven benefit (money $6 -> Hermit only nets +$0) -> impossible!
  const lowMoneyHermit = planTrayRelease({ ...suitVis, money: 6 }, hermitOffer, { bridgeSupportsConsumableSell: true });
  assert.equal(lowMoneyHermit.status, 'impossible');
  assert.equal(lowMoneyHermit.releaseReason, 'target_net_benefit_unproven');

  // With Flush build -> suit tarots are protected!
  const flushSuitPlan = planTrayRelease(
    { ...suitVis, hands: { Flush: { level: 3, played: 10 }, Pair: { level: 1, played: 1 } } },
    hermitOffer,
    { bridgeSupportsConsumableSell: true },
  );
  assert.equal(flushSuitPlan.status, 'impossible');
  assert.equal(flushSuitPlan.releaseReason, 'all_consumables_protected');

  // With non-flush build + proven Hermit net gain + certified bridge -> certified_sell!
  const okSuitPlan = planTrayRelease(suitVis, hermitOffer, { bridgeSupportsConsumableSell: true });
  assert.equal(okSuitPlan.status, 'release');
  assert.equal(okSuitPlan.kind, 'certified_sell');
  assert.deepEqual(okSuitPlan.action.params, { consumable: 0 });
});

test('consultSweepShop maneja oferta desaparecida tras liberación y previene bucles con máximo 1 liberación por oferta', async () => {
  const uranusOffer = { id: 501, set: 'PLANET', key: 'c_uranus', label: 'Uranus', cost: { buy: 3 } };
  const baseVis = mkShopState({
    consumables: [
      { id: 60, set: 'PLANET', key: 'c_pluto', label: 'Pluto', cost: { sell: 1 } },
      { id: 61, set: 'TAROT', key: 'c_fool', label: 'The Fool', cost: { sell: 1 } },
    ],
    shopCards: [uranusOffer],
  });
  const buyUranus = { status: 'ready', elapsedMs: 11, action: { kind: 'buy_use', method: 'buy', area: 'card', id: 501 } };

  // 1) Offer disappears after release -> does NOT buy vanished offer, logs offer_disappeared_after_release, reconsults once.
  let calls = 0;
  const advVanish = {
    async consult() {
      calls++;
      return calls === 1
        ? buyUranus
        : { status: 'ready', elapsedMs: 9, action: { kind: 'hold', method: 'next_round' } };
    },
  };
  const vanishRes = await consultSweepShop(advVanish, baseVis, {}, undefined, undefined, {
    releasedOfferIds: new Set(),
    executeRelease: async () => {
      const next = structuredClone(baseVis);
      next.consumables.cards.splice(0, 1);
      next.consumables.count = 1;
      next.shop.cards = []; // Target offer disappeared!
      next.shop.count = 0;
      return { visible: next, tracker: {} };
    },
  });
  assert.equal(calls, 2);
  assert.equal(vanishRes.releaseReason, 'offer_disappeared_after_release');
  assert.equal(vanishRes.trayRelease.offerStillPresent, false);
  assert.equal(vanishRes.advice.action.method, 'next_round');

  // 2) Loop prevention: max 1 release per offerId! If offer 501 was already released once, never release again.
  const releasedOfferIds = new Set([501]);
  let execCount = 0;
  let loopCalls = 0;
  const advLoop = {
    async consult(v) {
      loopCalls++;
      if (loopCalls === 1) return buyUranus;
      assert.equal(v.shop.cards.length, 0, 'Al alcanzar el tope de 1 liberación por oferta debe filtrar consumibles y elegir alternativa.');
      return { status: 'ready', elapsedMs: 8, action: { kind: 'hold', method: 'next_round' } };
    },
  };
  const loopRes = await consultSweepShop(advLoop, baseVis, {}, undefined, undefined, {
    releasedOfferIds,
    executeRelease: async () => {
      execCount++;
      return { visible: baseVis, tracker: {} };
    },
  });
  assert.equal(execCount, 0, 'Nunca debe liberar una segunda vez la misma oferta.');
  assert.equal(loopCalls, 2);
  assert.equal(loopRes.releaseReason, 'max_release_per_offer_reached');
  assert.equal(loopRes.trayRelease.attempted, false);
  assert.equal(loopRes.advice.action.method, 'next_round');

  // 3) mapAdvisorShopAction onBlocked diagnostic hook surfaces consumables_full + planTrayRelease cleanly.
  let diag = null;
  const mapped = mapAdvisorShopAction(buyUranus, baseVis, { onBlocked: info => { diag = info; } });
  assert.equal(mapped, null);
  assert.equal(diag?.blockedBy, 'consumables_full');
  assert.equal(diag?.trayRelease?.kind, 'safe_use');
});

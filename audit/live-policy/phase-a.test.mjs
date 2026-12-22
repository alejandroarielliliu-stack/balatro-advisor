import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptLiveState, createLiveAdvisor } from './advice.mjs';
import { parseBalatroBotJokerTooltip, extractBalatroBotPublicCounters } from './public-counters-adapter.mjs';
import { confirmVisibleSwapPostBuy, executeStructuredSwap, mapAdvisorShopAction, snapshotVisiblePostSell, validateVisibleSwapPreSell } from './sweep.mjs';
import {
  assertNoH1OrSeedLeak,
  evaluateShopCases,
  extractShopExitCases,
  extractShopVisitCases,
} from './replay-shop.mjs';

const BASE_HANDS = Object.fromEntries([
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
  'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
].map(n => [n, { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 }]));

function makeShopVisible({ jokers = [], shopCards = [], money = 20, limit = 5, ante = 5, round = 13 } = {}) {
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
    jokers: { limit, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: 11000 },
      big: { status: 'UPCOMING', score: 16500 },
      boss: { status: 'UPCOMING', name: 'The Water', score: 22000 },
    },
    hands: BASE_HANDS,
  };
}

test('Fase A adapter: recupera todos los contadores públicos principales (incl. Square sin +, Castle, Trousers, Turtle Bean) e ignora ocultos/debuffeados', () => {
  const cases = [
    [{ id: 1, key: 'j_hologram', value: { effect: 'This Joker gains X0.25 Mult every time a playing card is added to your deck (Currently X2.25 Mult)' } }, 'hologram', { x100: 225 }],
    [{ id: 2, key: 'j_runner', value: { effect: 'Gains +15 Chips if played hand contains a Straight (Currently +30 Chips)' } }, 'runner', { chips: 30 }],
    [{ id: 3, key: 'j_ride_the_bus', value: { effect: 'This Joker gains +1 Mult per consecutive hand played without a scoring face card (Currently +7 Mult)' } }, 'ride_the_bus', { mult: 7 }],
    [{ id: 4, key: 'j_constellation', value: { effect: 'This Joker gains X0.1 Mult every time a Planet card is used (Currently X1.7 Mult)' } }, 'constellation', { x100: 170 }],
    [{ id: 5, key: 'j_red_card', value: { effect: 'This Joker gains +3 Mult when any Booster Pack is skipped (Currently +12 Mult)' } }, 'red_card', { mult: 12 }],
    [{ id: 6, key: 'j_flash', value: { effect: 'This Joker gains +2 Mult per reroll in the shop (Currently +14 Mult)' } }, 'flash', { mult: 14 }],
    [{ id: 7, key: 'j_castle', value: { effect: 'This Joker gains +3 Chips per discarded Heart card, suit changes every round (Currently +27 Chips)' } }, 'castle', { chips: 27, suit: 1 }],
    [{ id: 8, key: 'j_square', value: { effect: 'This Joker gains +4 Chips if played hand has exactly 4 cards (Currently 36 Chips)' } }, 'square', { chips: 36 }],
    [{ id: 9, key: 'j_trousers', value: { effect: 'This Joker gains +2 Mult if played hand contains a Two Pair (Currently +18 Mult)' } }, 'trousers', { mult: 18 }],
    [{ id: 10, key: 'j_green_joker', value: { effect: '+1 Mult per hand played -1 Mult per discard (Currently +9 Mult)' } }, 'green_joker', { greenMult: 9 }],
    [{ id: 11, key: 'j_ice_cream', value: { effect: '+75 Chips -5 Chips for every hand played' } }, 'ice_cream', { chips: 75 }],
    [{ id: 12, key: 'j_popcorn', value: { effect: '+12 Mult -4 Mult per round played' } }, 'popcorn', { mult: 12 }],
    [{ id: 13, key: 'j_loyalty_card', value: { effect: 'X4 Mult every 6 hands played 2 remaining' } }, 'loyalty_card', { hands: 3 }],
    [{ id: 14, key: 'j_turtle_bean', value: { effect: '+3 hand size, reduces by 1 every round' } }, 'turtle_bean', { hSize: 3 }],
    [{ id: 15, key: 'j_mail', value: { effect: 'Earn $5 for each discarded King, rank changes every round' } }, 'mail', { rank: 13 }],
    [{ id: 16, key: 'j_rocket', value: { effect: 'Earn $5 at end of round Payout increases by $2 when Boss Blind is defeated' } }, 'rocket', { dollars: 5 }],
  ];
  for (const [card, catId, expected] of cases) {
    const obs = parseBalatroBotJokerTooltip(card, `api-joker-${card.id}`, catId);
    const map = Object.fromEntries(obs.map(o => [o.counterKey, o.value]));
    assert.deepEqual(map, expected, `Tooltip mismatch para ${catId}`);
  }
  // Hidden and debuffed jokers MUST produce zero observations (H1).
  assert.deepEqual(parseBalatroBotJokerTooltip({ id: 99, key: 'j_hologram', state: { hidden: true }, value: { effect: '(Currently X3 Mult)' } }, 'api-joker-99', 'hologram'), []);
  assert.deepEqual(parseBalatroBotJokerTooltip({ id: 98, key: 'j_hologram', state: { debuff: true }, value: { effect: 'All abilities are disabled' } }, 'api-joker-98', 'hologram'), []);
  // Unknown / missing tooltip text MUST NOT invent any value.
  assert.deepEqual(parseBalatroBotJokerTooltip({ id: 97, key: 'j_hologram', value: { effect: 'This Joker gains X0.25 Mult' } }, 'api-joker-97', 'hologram'), []);

  // Turtle Bean hSize recovery reconciles handSize cleanly in A1/A2 while A0 leaves it unknown.
  const visBean = makeShopVisible({
    jokers: [{ id: 14, key: 'j_turtle_bean', label: 'Turtle Bean', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+3 hand size, reduces by 1 every round' } }],
  });
  const tr = { runId: 'bean-test', revision: 1, lastCleared: { ante: 5, kind: 'small' }, knownDeckUnmodified: true, skips: 0, tarotsUsed: 0, planetsUsed: [] };
  const a0 = adaptLiveState(visBean, tr, { phaseA: 'A0' });
  const a1 = adaptLiveState(visBean, tr, { phaseA: 'A1' });
  assert.equal(a0.state.observed.resources.handSize.status, 'unknown');
  assert.equal(a1.state.observed.resources.handSize.status, 'known');
  assert.equal(a1.state.observed.resources.handSize.value, 11);
  assert.equal(extractBalatroBotPublicCounters(visBean, a1.state.observed.jokers.value).length, 1);
});

test('Fase A regresión shop-a48-096: Hologram ×2,25, Runner +30 y Ride the Bus +7 se recuperan en A1/A2 y elevan fast-mc; A0 conserva control', async () => {
  const ex = extractShopExitCases('audit/competition/runs/val50-mc-p1-01', { minAnte: 4 });
  const c96 = ex.cases.find(c => c.caseId === 'shop-a48-096');
  assert.ok(c96, 'Debe existir shop-a48-096 en el banco histórico de 198 salidas');

  const pA0 = adaptLiveState(c96.visible, c96.tracker, { phaseA: 'A0' });
  const pA1 = adaptLiveState(c96.visible, c96.tracker, { phaseA: 'A1' });
  const jA0 = pA0.state.observed.jokers.value;
  const jA1 = pA1.state.observed.jokers.value;

  const byId = (arr, id) => arr.find(j => j.catalogId === id);
  assert.equal(byId(jA0, 'runner').counters.chips.status, 'unknown');
  assert.equal(byId(jA0, 'ride_the_bus').counters.mult.status, 'unknown');
  assert.equal(byId(jA0, 'hologram').counters.x100.status, 'unknown');

  assert.equal(byId(jA1, 'runner').counters.chips.value, 30);
  assert.equal(byId(jA1, 'ride_the_bus').counters.mult.value, 7);
  assert.equal(byId(jA1, 'hologram').counters.x100.value, 225);

  const resA0 = await evaluateShopCases([c96], { policy: 'utility-2.1-mc', phaseA: 'A0' });
  const resA1 = await evaluateShopCases([c96], { policy: 'utility-2.1-mc', phaseA: 'A1' });
  const resA2 = await evaluateShopCases([c96], { policy: 'utility-2.1-mc', phaseA: 'A2' });
  const resA0Again = await evaluateShopCases([c96], { policy: 'utility-2.1-mc', phaseA: 'A0' });

  // A0 stays low (~0.09) while A1/A2 reflect the recovered x2.25 Hologram +30 Runner +7 Bus (~1.00).
  assert.ok(resA0.rows[0].baseWinRate < 0.25, `A0 esperaba baja supervivencia sin contadores (visto=${resA0.rows[0].baseWinRate})`);
  assert.ok(resA1.rows[0].baseWinRate >= 0.90, `A1 debe reflejar Hologram x2.25 + Runner +30 + Bus +7 (visto=${resA1.rows[0].baseWinRate})`);
  assert.equal(resA2.rows[0].baseWinRate, resA1.rows[0].baseWinRate, 'A1 y A2 deben tener la misma observabilidad de contadores');
  // Zero contamination back to A0.
  assert.equal(resA0Again.rows[0].baseWinRate, resA0.rows[0].baseWinRate);
  assert.equal(resA0Again.rows[0].actionKind, resA0.rows[0].actionKind);
});

test('Fase A ejecutor de swaps: completa sell->revalidación->buy, soporta comodines duplicados y registra divergencia/venta huérfana', async () => {
  const visInitial = makeShopVisible({
    money: 4,
    limit: 5,
    jokers: [
      { id: 101, key: 'j_jolly', label: 'Jolly Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+8 Mult if played hand contains a Pair' } },
      { id: 102, key: 'j_jolly', label: 'Jolly Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+8 Mult if played hand contains a Pair' } },
      { id: 103, key: 'j_zany', label: 'Zany Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+12 Mult if played hand contains a Three of a Kind' } },
      { id: 104, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+10 Mult if played hand contains a Two Pair' } },
      { id: 105, key: 'j_sly', label: 'Sly Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+50 Chips if played hand contains a Pair' } },
    ],
    shopCards: [
      { id: 201, key: 'j_photograph', label: 'Photograph', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'First played face card gives X2 Mult when scored' } },
    ],
  });

  // Duplicate j_jolly: structured swap identifies exact instance id=102 without failing name disambiguation!
  const fakeAdvice = {
    status: 'ready',
    action: {
      kind: 'swap_joker',
      method: 'swap',
      sell: { offerId: 'api-joker-102', area: 'joker', id: 102, catalogId: 'jolly' },
      buy: { offerId: 'api-card-201', area: 'card', id: 201, catalogId: 'photograph' },
    },
  };
  const mapped = mapAdvisorShopAction(fakeAdvice, visInitial, { remainingShopSteps: 4 });
  assert.ok(mapped);
  assert.equal(mapped.method, 'swap');
  assert.equal(mapped.sell.joker, 1);
  assert.equal(mapped.buy.card, 0);

  // 1. Happy path: sell executes -> money rises to $6 -> buy revalidates and completes!
  let curVis = structuredClone(visInitial);
  const stepsRun = [];
  const swaps = { recommended: 1, executable: 1, completed: 0, rejectedPreSell: 0, orphanSells: 0, divergences: 0 };
  const logRows = [];
  const anomalies = [];
  const execStep = async (decision, origin) => {
    stepsRun.push({ origin, method: decision.method, params: decision.params });
    if (decision.method === 'sell') {
      const removed = curVis.jokers.cards.splice(decision.params.joker, 1)[0];
      curVis.jokers.count = curVis.jokers.cards.length;
      curVis.money += removed.cost.sell;
    } else if (decision.method === 'buy') {
      const bought = curVis.shop.cards.splice(decision.params.card, 1)[0];
      curVis.shop.count = curVis.shop.cards.length;
      curVis.money -= bought.cost.buy;
      curVis.jokers.cards.push(bought);
      curVis.jokers.count = curVis.jokers.cards.length;
    }
  };
  const okRes = await executeStructuredSwap({
    mapped, title: 'Vende Jolly -> Compra Photograph', execStep,
    getVisible: () => curVis, getTracker: null, phaseA: { arm: 'A2', recoverCounters: true, structuredSwaps: true },
    writeRow: r => logRows.push(r), anomalies, step: 5, swaps,
  });
  assert.equal(okRes.completed, true);
  assert.equal(swaps.completed, 1);
  assert.equal(swaps.orphanSells, 0);
  assert.deepEqual(stepsRun.map(s => s.origin), ['swap_sell', 'swap_buy']);
  assert.equal(curVis.money, 1);
  assert.equal(curVis.jokers.cards.some(j => j.key === 'j_photograph'), true);
  assert.equal(logRows.some(r => r.type === 'swap_confirmed'), true);

  // 2. Post-sell divergence (offer vanished after sell): MUST NOT send buy, MUST log orphan_sell + swap_divergence!
  let divVis = structuredClone(visInitial);
  const divSwaps = { recommended: 1, executable: 1, completed: 0, rejectedPreSell: 0, orphanSells: 0, divergences: 0 };
  const divRows = [];
  const divAnoms = [];
  const divSteps = [];
  const divExec = async (decision, origin) => {
    divSteps.push(origin);
    if (decision.method === 'sell') {
      divVis.jokers.cards.splice(decision.params.joker, 1);
      divVis.jokers.count = divVis.jokers.cards.length;
      divVis.money += 2;
      divVis.shop.cards = []; // Simulated divergence: target offer missing!
    }
  };
  const divRes = await executeStructuredSwap({
    mapped, title: 'Vende Jolly -> Compra Photograph', execStep: divExec,
    getVisible: () => divVis, getTracker: null, phaseA: { arm: 'A2', recoverCounters: true, structuredSwaps: true },
    writeRow: r => divRows.push(r), anomalies: divAnoms, step: 6, swaps: divSwaps,
  });
  assert.equal(divRes.completed, false);
  assert.equal(divRes.orphanSell, true);
  assert.equal(divSwaps.completed, 0);
  assert.equal(divSwaps.orphanSells, 1);
  assert.deepEqual(divSteps, ['swap_sell']);
  assert.equal(divAnoms.some(a => a.kind === 'orphan_sell'), true);
  assert.equal(divRows.some(r => r.type === 'swap_divergence' && r.code === 'missing_offer'), true);

  // 3. Pre-sell blocks step budget < 2 and Negative buy on full slot.
  assert.equal(validateVisibleSwapPreSell(visInitial, 102, 201, { remainingShopSteps: 1 }).code, 'insufficient_step_budget');
  const negSellVis = structuredClone(visInitial);
  negSellVis.jokers.cards[1].modifier = { edition: 'NEGATIVE' };
  assert.equal(validateVisibleSwapPreSell(negSellVis, 102, 201).code, 'no_slots_after_sell');

  // 4. Post-buy confirmation rejects silent buy failure (even with duplicate key) and money mismatch.
  let badBuyVis = structuredClone(visInitial);
  const badSwaps = { recommended: 1, executable: 1, completed: 0, rejectedPreSell: 0, orphanSells: 0, divergences: 0 };
  const badRows = [];
  const badAnoms = [];
  const badExec = async (decision) => {
    if (decision.method === 'sell') {
      const removed = badBuyVis.jokers.cards.splice(decision.params.joker, 1)[0];
      badBuyVis.jokers.count = badBuyVis.jokers.cards.length;
      badBuyVis.money += removed.cost.sell;
    } else if (decision.method === 'buy') {
      // Simulate silent money divergence after buy!
      const bought = badBuyVis.shop.cards.splice(decision.params.card, 1)[0];
      badBuyVis.shop.count = badBuyVis.shop.cards.length;
      badBuyVis.jokers.cards.push(bought);
      badBuyVis.jokers.count = badBuyVis.jokers.cards.length;
      // Forgot to deduct buy price ($5) -> money_mismatch!
    }
  };
  const badRes = await executeStructuredSwap({
    mapped, title: 'Vende Jolly -> Compra Photograph', execStep: badExec,
    getVisible: () => badBuyVis, getTracker: null, phaseA: { arm: 'A2', recoverCounters: true, structuredSwaps: true },
    writeRow: r => badRows.push(r), anomalies: badAnoms, step: 7, swaps: badSwaps,
  });
  assert.equal(badRes.completed, false);
  assert.equal(badSwaps.completed, 0);
  assert.equal(badSwaps.divergences, 1);
  assert.equal(badRes.postBuyCheck?.code, 'money_mismatch');
  assert.equal(badRows.some(r => r.type === 'swap_post_buy_divergence' && r.code === 'money_mismatch'), true);
  assert.equal(badAnoms.some(a => a.kind === 'swap_post_buy_divergence'), true);

  // Duplicate joker check: owning one j_jolly before buy requires a NEW id & count 1 -> 2.
  const dupAfterSell = {
    state: 'SHOP', money: 10,
    jokers: { count: 1, limit: 5, cards: [{ id: 101, key: 'j_jolly', set: 'JOKER' }] },
    shop: { count: 1, cards: [{ id: 205, key: 'j_jolly', set: 'JOKER', cost: { buy: 3 } }] },
  };
  const snapDup = snapshotVisiblePostSell(dupAfterSell);
  const dupUnchanged = { state: 'SHOP', money: 7, jokers: { count: 1, limit: 5, cards: [{ id: 101, key: 'j_jolly', set: 'JOKER' }] }, shop: { count: 0, cards: [] } };
  assert.equal(confirmVisibleSwapPostBuy(snapDup, dupUnchanged, { sellId: 102, buyId: 205, boughtCatalogId: 'jolly', buyPrice: 3 }).code, 'bought_joker_missing');
  const dupAdded = { state: 'SHOP', money: 7, jokers: { count: 2, limit: 5, cards: [{ id: 101, key: 'j_jolly', set: 'JOKER' }, { id: 205, key: 'j_jolly', set: 'JOKER' }] }, shop: { count: 0, cards: [] } };
  assert.equal(confirmVisibleSwapPostBuy(snapDup, dupAdded, { sellId: 102, buyId: 205, boughtCatalogId: 'jolly', buyPrice: 3 }).ok, true);
});

test('Fase A replay-shop.mjs: separa A1-A3 y A4-A8 con victorias y derrotas, cero fugas H1 y no cuenta ventas aisladas como swaps/gasto', async () => {
  const visits = extractShopVisitCases('audit/competition/runs/val50-mc-p1-01');
  assert.ok(visits.winsIncluded > 0 && visits.defeatsIncluded > 0, 'Debe incluir tanto victorias como derrotas');
  assert.ok(visits.earlyCases.length > 200, `Banco temprano A1-A3 esperado >200 (visto=${visits.earlyCases.length})`);
  assert.ok(visits.lateCases.length > 500, `Banco tardío A4-A8 esperado >500 (visto=${visits.lateCases.length})`);
  assert.ok(visits.earlyCases.every(c => c.context.shopAnte <= 3));
  assert.ok(visits.lateCases.every(c => c.context.shopAnte >= 4));
  // Every case must pass strict H1 & seed-leak check.
  for (const c of visits.allCases.slice(0, 40)) {
    assertNoH1OrSeedLeak({ visible: c.visible, tracker: c.tracker });
  }
  // Calibration must only use comparable factual exits (never intermediate decisions).
  const sampleExits = visits.lateCases.filter(c => c.context.isVisitExit && c.context.factualBlindOutcome !== null).slice(0, 6);
  const sampleIntermediates = visits.lateCases.filter(c => !c.context.isVisitExit).slice(0, 4);
  assert.ok(sampleIntermediates.every(c => c.context.factualBlindOutcome === null));
  const evalMix = await evaluateShopCases([...sampleExits, ...sampleIntermediates], { policy: 'utility-2.1-mc', phaseA: 'A0' });
  assert.equal(evalMix.all.calibration.comparableCount, sampleExits.length);
  assert.ok(Number.isFinite(evalMix.all.calibration.brierScore));
});

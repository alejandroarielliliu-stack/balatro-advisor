import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HAND_BASES, standardDeck } from '../src/catalog/initial.js';
import type { HandId } from '../src/catalog/initial.js';
import { parseState } from '../src/state/validation.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import { resolvePhaseAConfig } from '../src/advisor/shadow22/contract.js';
import { assessShopShadow } from '../src/advisor/utility-policy.js';
import type { CurrentShopOffer, Fact, GameStateV02, JokerInstance } from '../src/state/model.js';

const known = <T>(value: T): Fact<T> => ({ status: 'known', source: 'manual', value });

function makeJoker(
  catalogId: string,
  opts: { instanceId?: string; sell?: number; counters?: Record<string, Fact<number>> } = {},
): JokerInstance {
  return {
    instanceId: opts.instanceId ?? `j-${catalogId}`,
    catalogId,
    edition: known('base'),
    stickers: known([]),
    sellValue: known(opts.sell ?? 3),
    counters: opts.counters ?? {},
  };
}

function makeShopState(opts: {
  ante?: number;
  money?: number;
  jokers?: JokerInstance[];
  vouchers?: string[];
  cardOffers?: CurrentShopOffer[];
  rerollCost?: number;
  handLevels?: Partial<Record<HandId, number>>;
  handCounts?: Partial<Record<HandId, number>>;
  nextBlindTarget?: number;
  bossTarget?: number;
}): GameStateV02 {
  const ante = opts.ante ?? 4;
  const handBasesValues = Object.fromEntries(
    (Object.keys(HAND_BASES) as HandId[]).map(h => {
      const [c, m] = HAND_BASES[h];
      const lvl = opts.handLevels?.[h] ?? 1;
      return [h, known({ level: lvl, chips: c + (lvl - 1) * 15, mult: m + (lvl - 1) * 2 })];
    }),
  ) as Record<HandId, Fact<{ level: number; chips: number; mult: number }>>;
  const handCounts = Object.fromEntries(
    (Object.keys(HAND_BASES) as HandId[]).map(h => [h, known(opts.handCounts?.[h] ?? 0)]),
  ) as Record<HandId, Fact<number>>;

  const raw = readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8');
  const parsed = parseState(raw);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('Fixture shop-purchase.json inválido');
  const st = structuredClone(parsed.value) as GameStateV02;
  st.schemaVersion = '0.2';
  st.runId = 'test-bloque2b';
  st.revision = 1;
  st.phase = 'shop';
  st.phaseData = { origin: known({ ante, kind: 'small' }) };
  st.observed.money = known(opts.money ?? 30);
  st.observed.resources = {
    handsPerRound: known(5),
    discardsPerRound: known(3),
    handSize: known(8),
    jokerSlots: known(5),
  };
  st.observed.jokers = known(opts.jokers ?? []);
  st.observed.deck = known({ cards: standardDeck() });
  st.observed.handBases = known({ values: handBasesValues });
  st.observed.nextBlind = known({
    ante,
    kind: 'small',
    bossId: { status: 'unknown', reason: 'not_boss' },
    target: known(opts.nextBlindTarget ?? 5000),
    reward: known(3),
  });
  st.observed.visibleBoss = known({
    ante,
    kind: 'boss',
    bossId: known('the_hook'),
    target: known(opts.bossTarget ?? 10000),
    reward: known(5),
  });
  st.observed.shop = known({
    shopId: `shop-${ante}`,
    ignoredOtherOffers: [],
    cardOffers: opts.cardOffers ?? [],
    voucherOffers: [],
    packOffers: [],
  });
  st.observed.jokerContext = known({
    visibleRerollCost: known(opts.rerollCost ?? 5),
    rerollCost: known(opts.rerollCost ?? 5),
    consumables: known([]),
    consumableSlots: known(2),
    handCounts,
  });
  st.observed.outOfScope = known({
    vouchers: opts.vouchers ?? [],
    consumables: [],
    pendingTags: [],
    otherModifiers: [],
  });
  return st;
}

test('Bloque 2B: resolvePhaseAConfig expone A2-2b sin alterar A0/A1/A2/A2-cal y mantiene paridad bit a bit con shop2B=false', () => {
  assert.deepEqual(resolvePhaseAConfig('A0'), { arm: 'A0', recoverCounters: false, structuredSwaps: false });
  assert.deepEqual(resolvePhaseAConfig('A2'), { arm: 'A2', recoverCounters: true, structuredSwaps: true });
  assert.deepEqual(resolvePhaseAConfig('A2-2b'), { arm: 'A2-2b', recoverCounters: true, structuredSwaps: true, shop2B: true });

  const state = makeShopState({
    ante: 4,
    money: 40,
    jokers: [makeJoker('stencil'), makeJoker('devious')],
    cardOffers: [
      { offerId: 'o1', kind: 'unsupported', catalogId: 'c_neptune', label: 'Neptune', price: known(3), edition: known('base'), stickers: known([]) },
    ],
    handLevels: { pair: 5 },
    handCounts: { pair: 18 },
  });
  for (const arm of ['A0', 'A1', 'A2', 'A2-cal'] as const) {
    const config = resolvePhaseAConfig(arm);
    assert.equal(config.shop2B, undefined);
    assert.deepEqual(resolvePhaseAConfig({ arm, shop2B: false }), config);
    const options = {
      model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true,
      strictObservedCounters: config.recoverCounters, shopCal2B: Boolean(config.shopCal2B),
    };
    const baseline = assessShopShadow(state, options);
    const disabled = assessShopShadow(state, { ...options, shop2B: false });
    assert.deepEqual(disabled.selectedAction, baseline.selectedAction, arm);
    assert.deepEqual(disabled.ranked, baseline.ranked, arm);
  }
});

test('Bloque 2B (Stencil): vende peso muerto que sube la puntuacion proyectada, nunca vende stencil ni un motor superior', () => {
  const deadWeightState = makeShopState({
    ante: 3,
    money: 15,
    nextBlindTarget: 2000,
    bossTarget: 4000,
    jokers: [
      makeJoker('stencil', { instanceId: 'j-stencil' }),
      makeJoker('devious', { instanceId: 'j-devious', sell: 2 }),
      makeJoker('jolly', { instanceId: 'j-jolly', sell: 2 }),
    ],
    handLevels: { two_pair: 2 },
    handCounts: { two_pair: 8 },
  });
  const resDead = assessShopShadow(deadWeightState, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
  });
  const sellDevious = resDead.ranked.find(r => r.candidate.action.actionId === 'sell_joker:j-devious');
  const sellStencil = resDead.ranked.find(r => r.candidate.action.actionId === 'sell_joker:j-stencil');
  assert.ok(sellDevious, 'Debe evaluar sell_joker:j-devious');
  assert.ok(sellDevious.marginOverHold > 0.25, `Vender peso muerto con Stencil debe superar holdThreshold (got ${sellDevious.marginOverHold})`);
  assert.equal(resDead.selectedAction.actionId, 'sell_joker:j-devious');
  assert.ok(!sellStencil || sellStencil.marginOverHold < -1, 'Nunca debe recomendar vender stencil.');

  // Strong motor (Cavendish X3 + Supernova +24) must NOT be sold with Stencil
  const strongBoard = makeShopState({
    ante: 5,
    money: 20,
    nextBlindTarget: 100,
    bossTarget: 30000,
    jokers: [
      makeJoker('stencil', { instanceId: 'j-stencil' }),
      makeJoker('cavendish', { instanceId: 'j-cav', sell: 2 }),
      makeJoker('supernova', { instanceId: 'j-sup', sell: 2 }),
    ],
    handLevels: { pair: 6 },
    handCounts: { pair: 24 },
  });
  const resStrong = assessShopShadow(strongBoard, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
  });
  assert.notEqual(resStrong.selectedAction.kind, 'sell_joker', 'Nunca debe vender motores superiores (Cavendish/Supernova) con Stencil.');
});

test('Bloque 2B (planetas off-build): rechaza planetas fuera de build con caja $35-$65 sin Constellation y acepta on-build o con Constellation', () => {
  const mkPlanetOffer = (id: string, catalogId: string, price = 3): CurrentShopOffer => ({
    offerId: id, kind: 'unsupported', catalogId, label: catalogId, price: known(price), edition: known('base'), stickers: known([]),
  });

  // Off-build c_neptune (Straight Flush L1, 0x) on Pair L6 (25x) build with $45 cash -> rejected vs hold/reroll
  const offState = makeShopState({
    ante: 6,
    money: 45,
    jokers: [makeJoker('supernova'), makeJoker('blackboard')],
    cardOffers: [mkPlanetOffer('o-nep', 'c_neptune', 3)],
    handLevels: { pair: 6 },
    handCounts: { pair: 25 },
  });
  const offRes = assessShopShadow(offState, {
    model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
  });
  const nep = offRes.ranked.find(r => r.candidate.action.actionId === 'buy_use_planet:o-nep');
  assert.ok(nep && nep.marginOverHold < 0, `Planeta off-build c_neptune debe tener margen negativo (got ${nep?.marginOverHold})`);
  assert.notEqual(offRes.selectedAction.actionId, 'buy_use_planet:o-nep');

  // On-build c_mercury (Pair) -> still accepted!
  const onState = makeShopState({
    ante: 6,
    money: 45,
    jokers: [makeJoker('supernova'), makeJoker('blackboard')],
    cardOffers: [mkPlanetOffer('o-mer', 'c_mercury', 3)],
    handLevels: { pair: 6 },
    handCounts: { pair: 25 },
  });
  const onRes = assessShopShadow(onState, {
    model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
  });
  const mer = onRes.ranked.find(r => r.candidate.action.actionId === 'buy_use_planet:o-mer');
  assert.ok(mer && mer.marginOverHold > 0.25, `Planeta on-build c_mercury debe mantenerse positivo (got ${mer?.marginOverHold})`);

  // Off-build c_neptune WITH j_constellation -> accepted for +X0.1 Mult scaling!
  const constState = makeShopState({
    ante: 6,
    money: 45,
    jokers: [makeJoker('supernova'), makeJoker('constellation', { counters: { x100: known(150) } })],
    cardOffers: [mkPlanetOffer('o-nep', 'c_neptune', 3)],
    handLevels: { pair: 6 },
    handCounts: { pair: 25 },
  });
  const constRes = assessShopShadow(constState, {
    model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
  });
  const nepConst = constRes.ranked.find(r => r.candidate.action.actionId === 'buy_use_planet:o-nep');
  assert.ok(nepConst && nepConst.marginOverHold > 0.25, `Con Constellation debe aceptar planeta (got ${nepConst?.marginOverHold})`);
});

test('Bloque 2B (reroll suave): en A6 con $54 y tope $50 (Seed Money) no colapsa rerollOverCapValue a 0 y protege disciplina temprana en A2', () => {
  const a6SeedMoney = makeShopState({
    ante: 6,
    money: 54,
    vouchers: ['v_seed_money'],
    rerollCost: 5,
    nextBlindTarget: 100,
    bossTarget: 150,
    jokers: [makeJoker('sly'), makeJoker('ice_cream', { counters: { chips: known(20) } }), makeJoker('supernova'), makeJoker('half_joker'), makeJoker('blackboard')],
    handCounts: { pair: 23 },
  });
  a6SeedMoney.observed.deckId = known('blue');
  const resA2 = assessShopShadow(a6SeedMoney, {
    model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: false,
  });
  const res2B = assessShopShadow(a6SeedMoney, {
    model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
  });
  const rerollA2 = resA2.ranked.find(r => r.candidate.action.kind === 'reroll')!;
  const reroll2B = res2B.ranked.find(r => r.candidate.action.kind === 'reroll')!;
  assert.equal(rerollA2.features.values.rerollOverCapValue, 0);
  const val2B = reroll2B.features.values.rerollOverCapValue ?? 0;
  assert.ok(val2B > 0.5, `rerollOverCapValue en A6 $54/$50 debe ser > 0.5 (got ${val2B})`);
  assert.ok(reroll2B.marginOverHold > rerollA2.marginOverHold + 1.5, 'Debe eliminar el acantilado de reroll junto al tope.');

  // Ante 2 with $24 (below $25 cap, no expiring decaying joker) must keep rerollOverCapValue = 0
  const a2BelowCap = makeShopState({
    ante: 2,
    money: 24,
    rerollCost: 5,
    nextBlindTarget: 800,
    bossTarget: 1600,
    jokers: [makeJoker('gros_michel'), makeJoker('blue_joker')],
  });
  const resA2Early = assessShopShadow(a2BelowCap, {
    model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
  });
  const rerollEarly = resA2Early.ranked.find(r => r.candidate.action.kind === 'reroll')!;
  assert.equal(rerollEarly.features.values.rerollOverCapValue, 0, 'En A2 con $24 bajo tope $25 no debe abrir reroll.');
});

const closingOptions = {
  model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shop2B: true,
};

function closingShop(ante: number, money = 25) {
  return makeShopState({
    ante, money, nextBlindTarget: 75000, bossTarget: 100000,
    jokers: ['to_the_moon', 'abstract_joker', 'joker', 'blue_joker', 'gros_michel'].map(id => makeJoker(id)),
    cardOffers: [{ offerId: 'o-half', catalogId: 'half_joker', label: 'Half Joker', kind: 'joker',
      price: known(6), edition: known('base'), stickers: known([]) }],
    handCounts: { pair: 18 },
  });
}

test('2B: A8 trades income for score below the interest cap', () => {
  const state = closingShop(8);
  const result = assessShopShadow(state, { ...closingOptions, runGoal: 'ante8' });
  assert.equal(result.selectedAction.kind, 'swap_joker');
  assert.equal(result.selectedAction.sellInstanceId, 'j-to_the_moon');
  assert.equal(result.selectedAction.moneyAfter, 22);
  assert.deepEqual(assessShopShadow(state, closingOptions).ranked, result.ranked);
});

test('2B: endless and A9 retain income and interest protection', () => {
  for (const ante of [8, 9]) {
    const state = closingShop(ante);
    const result = assessShopShadow(state, { ...closingOptions, runGoal: ante === 8 ? 'endless' : 'ante8' });
    const swap = result.ranked.find(r => r.candidate.action.kind === 'swap_joker' && r.candidate.soldJokerCatalogId === 'to_the_moon')!;
    assert.equal(swap.features.values.addsEconEngine, -0.6);
    assert.equal(swap.features.values.interestLostNorm, 0.2);
    assert.notEqual(result.selectedAction.sellInstanceId, 'j-to_the_moon');
    const disabled = { ...closingOptions, shop2B: false };
    assert.deepEqual(assessShopShadow(state, disabled).ranked,
      assessShopShadow(state, { ...disabled, runGoal: 'endless' }).ranked);
  }
});

test('2B: A8 uses $17 to reroll with no offers', () => {
  const state = makeShopState({ ante: 8, money: 17, rerollCost: 5 });
  assert.equal(assessShopShadow(state, closingOptions).selectedAction.kind, 'reroll');
});

test('2B: A7 preserves interest with ample margin and releases it under pressure', () => {
  for (const tight of [false, true]) {
    const target = tight ? 100000 : 10;
    const state = makeShopState({ ante: 7, money: 25, nextBlindTarget: target, bossTarget: target,
      jokers: [makeJoker('joker'), makeJoker('to_the_moon')] });
    const result = assessShopShadow(state, closingOptions);
    const roll = result.ranked.find(r => r.candidate.action.kind === 'reroll')!;
    assert.equal(roll.features.values.interestLostNorm, tight ? 0 : 0.2);
  }
});

test('2B: endless still prices interest in the A8 boss shop', () => {
  const state = closingShop(8);
  state.observed.nextBlind = state.observed.visibleBoss;
  const result = assessShopShadow(state, { ...closingOptions, runGoal: 'endless' });
  const swap = result.ranked.find(r => r.candidate.action.kind === 'swap_joker' && r.candidate.soldJokerCatalogId === 'to_the_moon')!;
  assert.equal(swap.features.values.addsEconEngine, -0.6);
  assert.equal(swap.features.values.interestLostNorm, 0.2);
});

function fullSwapShop(ante: number, jokers: JokerInstance[], catalogId: string) {
  return makeShopState({
    ante, money: 25, nextBlindTarget: 75000, bossTarget: 100000, jokers,
    cardOffers: [{ offerId: 'swap', kind: 'joker', catalogId, label: catalogId,
      price: known(8), edition: known('base'), stickers: known([]) }],
    handCounts: { pair: 18 },
  });
}

test('2B: Baseball replaces Joker with an Uncommon, counting the factor only once', () => {
  for (const ante of [6, 7, 8]) {
    const board = ['baseball', 'joker', 'abstract_joker', 'blue_joker', 'gros_michel'].map(id => makeJoker(id));
    const state = fullSwapShop(ante, board, 'shortcut');
    const result = assessShopShadow(state, closingOptions);
    assert.equal(result.selectedAction.actionId, 'swap_joker:j-joker:swap');
    const swap = result.ranked.find(r => r.candidate.action.actionId === result.selectedAction.actionId)!;
    assert.equal(swap.features.values.addsActiveXMult, Math.log2(1.5));
    for (const arm of ['A0', 'A1', 'A2', 'A2-cal'] as const) {
      const config = resolvePhaseAConfig(arm);
      const options = { ...closingOptions, shop2B: undefined, strictObservedCounters: config.recoverCounters,
        shopCal2B: Boolean(config.shopCal2B) };
      const baseline = assessShopShadow(state, options);
      const disabled = assessShopShadow(state, { ...options, shop2B: false });
      assert.deepEqual(disabled.ranked, baseline.ranked);
      assert.deepEqual(disabled.selectedAction, baseline.selectedAction);
      assert.equal(disabled.ranked.find(r => r.candidate.action.actionId === swap.candidate.action.actionId)!
        .features.values.replacesWeakOrDecaying, 0);
    }
  }
});

test('2B: full flat board trades a Common for active Cavendish only in the late window', () => {
  for (const ante of [4, 5, 6, 7, 8, 9]) {
    const board = ['joker', 'jolly', 'sly', 'smiley', 'mad'].map(id => makeJoker(id));
    const result = assessShopShadow(fullSwapShop(ante, board, 'cavendish'), closingOptions);
    const swap = result.ranked.find(r => r.candidate.action.actionId === 'swap_joker:j-joker:swap')!;
    assert.equal(swap.features.values.replacesWeakOrDecaying, ante >= 5 && ante <= 8 ? 1 : 0);
    if (ante >= 5 && ante <= 8) assert.equal(result.selectedAction.kind, 'swap_joker');
  }
});

test('2B: The Duo cannot displace a built Hologram or superior Cavendish', () => {
  const board = [makeJoker('hologram', { counters: { x100: known(500) } }), makeJoker('cavendish'),
    makeJoker('joker'), makeJoker('blue_joker'), makeJoker('abstract_joker')];
  const result = assessShopShadow(fullSwapShop(7, board, 'duo'), closingOptions);
  for (const id of ['hologram', 'cavendish']) {
    const swap = result.ranked.find(r => r.candidate.action.kind === 'swap_joker' && r.candidate.soldJokerCatalogId === id)!;
    assert.ok(swap.features.values.deltaProxyLogScore! < 0);
    assert.notEqual(result.selectedAction.sellInstanceId, 'j-' + id);
  }
});

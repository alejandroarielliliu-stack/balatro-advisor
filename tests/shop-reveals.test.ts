import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {inspectShopReveals, projectShopConsumable, projectShopConsumablePurchase} from '../src/advisor/shop-reveals.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import {applyVoucherPurchase} from '../src/rules/voucher-shop.js';
import type {CurrentShopOffer, Fact, GameStateV01, GameStateV02} from '../src/state/model.js';
import {known, success} from './helpers.js';

const missing = {status: 'unknown', reason: 'No observado.'} as const;

function fixture(): GameStateV02 {
  const old = JSON.parse(readFileSync('examples/shop-purchase.json', 'utf8')) as GameStateV01;
  const state: GameStateV02 = {...old, schemaVersion: '0.2', phase: 'shop', phaseData: {origin: known({ante: 1, kind: 'small'})}};
  state.observed.money = known(30);
  state.observed.jokerContext = known({
    consumables: known([
      {instanceId: 'owned-1', catalogId: 'c_sun', kind: 'tarot', edition: 'base', sellValue: 1},
      {instanceId: 'owned-2', catalogId: 'c_pluto', kind: 'planet', edition: 'base', sellValue: 1},
    ]),
    consumableSlots: known(2), planetsUsed: known([]), tarotsUsed: known(0), tags: known([]),
    rerollCost: known(5), freeRerolls: known(0),
  });
  return state;
}

function observed<T>(fact: Fact<T> | undefined): T {
  assert.ok(fact?.status === 'known');
  return fact.value;
}

function consumable(catalogId: string, price = 3): CurrentShopOffer {
  return {offerId: 'card', catalogId, label: catalogId, kind: 'unsupported', price: known(price), edition: known('base'), stickers: known([])};
}

test('Presupuesto preserva el tramo de interés y describe lo que quedará por observar', () => {
  const state = fixture();
  observed(state.observed.shop).packOffers = [
    {offerId: 'pack-a', catalogId: 'buffoon-normal', price: known(4)},
    {offerId: 'pack-b', catalogId: 'arcana-mega', price: known(8)},
  ];
  const original = structuredClone(state);
  const [reroll, cheap, expensive] = inspectShopReveals(state);
  assert.deepEqual(state, original);
  assert.deepEqual(
    [reroll, cheap, expensive].map(option => [
      option?.kind, option?.price, option?.moneyAfter, option?.budget, option?.reserve, option?.conditional,
    ]),
    [
      ['reroll', 5, 25, 5, 25, true],
      ['pack', 4, 26, 5, 25, true],
      ['pack', 8, 22, 5, 25, false],
    ],
  );
  assert.match(reroll!.nextObservation, /cartas nuevas/);
  assert.match(expensive!.nextObservation, /5 opciones visibles y las cartas de la mano/);
  assert.match(expensive!.reason, /reserva de \$25/);
  assert.deepEqual(inspectShopReveals(state, {minimumReserve: 28}).map(option => option.conditional), [false, false, false]);
});

test('Distingue precio ausente, operación no implementada, fondos insuficientes y precio discrepante', () => {
  const state = fixture();
  state.observed.money = known(6);
  observed(state.observed.jokerContext).visibleRerollCost = missing;
  observed(state.observed.shop).packOffers = [
    {offerId: 'unknown', catalogId: 'arcana-normal', price: missing},
    {offerId: 'spectral', catalogId: 'spectral-normal', price: known(4)},
    {offerId: 'unsupported', catalogId: 'unidentified-pack', price: known(4)},
    {offerId: 'expensive', catalogId: 'buffoon-mega', price: known(8)},
    {offerId: 'mismatch', catalogId: 'buffoon-normal', price: known(3)},
  ];
  assert.deepEqual(inspectShopReveals(state).map(option => [option.status, option.moneyAfter, option.conditional]), [
    ['unknown', null, false],
    ['unknown', null, false],
    ['affordable', 2, false],
    ['unsupported', null, false],
    ['unaffordable', null, false],
    ['unsupported', null, false],
  ]);
});

test('Gratis con deuda se puede pagar, y gastar con crédito no preserva una reserva positiva', () => {
  const state = fixture();
  state.observed.money = known(-4);
  const context = observed(state.observed.jokerContext);
  context.visibleRerollCost = known(0);
  observed(state.observed.shop).packOffers = [{offerId: 'pack', catalogId: 'arcana-normal', price: known(4)}];
  state.observed.jokers = known([freshJokerInstance('credit_card', 'credit')]);
  assert.deepEqual(inspectShopReveals(state).map(option => [option.status, option.moneyAfter, option.conditional]), [
    ['affordable', -4, false],
    ['affordable', -8, false],
  ]);
  state.observed.jokers = missing;
  assert.equal(inspectShopReveals(state)[0]?.status, 'affordable');
});

test('Un resultado aleatorio de Hallucination se deja pendiente mientras se informa el gasto del sobre', () => {
  const state = fixture();
  state.observed.jokers = known([freshJokerInstance('hallucination', 'hallucination-instance')]);
  observed(state.observed.jokerContext).consumables = known([]);
  observed(state.observed.shop).packOffers = [{offerId: 'pack', catalogId: 'arcana-normal', price: known(4)}];
  const original = structuredClone(state);
  const pack = inspectShopReveals(state)[1];
  assert.equal(pack?.status, 'affordable');
  assert.equal(pack.moneyAfter, 26);
  assert.match(pack.nextObservation, /opciones visibles/);
  assert.deepEqual(state, original);
});

test('Comprar y usar un planeta cobra y mejora solamente su mano, con el inventario lleno', () => {
  const state = fixture();
  const shop = observed(state.observed.shop);
  shop.cardOffers[1] = consumable('c_mercury');
  state.observed.jokers = known([freshJokerInstance('constellation', 'growing')]);
  const original = structuredClone(state);
  const projected = success(projectShopConsumable(state, 'card'));
  assert.deepEqual(state, original);
  assert.equal(projected.kind, 'planet');
  assert.equal(projected.price, 3);
  assert.equal(projected.moneyAfter, 27);
  assert.deepEqual(observed(projected.state.observed.shop).cardOffers, [shop.cardOffers[0]]);
  assert.deepEqual(
    observed(projected.state.observed.jokerContext).consumables,
    observed(state.observed.jokerContext).consumables,
  );
  assert.deepEqual(observed(observed(projected.state.observed.jokerContext).planetsUsed), ['c_mercury']);
  assert.equal(observed(observed(projected.state.observed.jokers)[0]?.counters.x100), 110);
  const hands = observed(projected.state.observed.handBases);
  assert.ok('values' in hands);
  assert.deepEqual(observed(hands.values.pair), {level: 2, chips: 25, mult: 3});
  assert.deepEqual(observed(hands.values.high_card), {level: 1, chips: 5, mult: 1});
});

test('Astrónomo hace gratuito el planeta únicamente cuando coincide el precio observado', () => {
  const state = fixture();
  state.observed.money = known(0);
  state.observed.jokers = known([freshJokerInstance('astronomer', 'free')]);
  const shop = observed(state.observed.shop);
  shop.cardOffers = [consumable('c_pluto', 0)];
  assert.equal(success(projectShopConsumable(state, 'card')).moneyAfter, 0);
  shop.cardOffers[0]!.price = known(3);
  const result = projectShopConsumable(state, 'card');
  assert.equal(!result.ok && result.errors[0]?.code, 'unsupported_price');
});

test('Ermitaño calcula el ingreso después de pagar, y Templanza conserva los comodines', () => {
  const state = fixture();
  state.observed.money = known(10);
  const shop = observed(state.observed.shop);
  shop.cardOffers = [consumable('c_hermit')];
  const hermit = success(projectShopConsumable(state, 'card'));
  assert.equal(hermit.moneyAfter, 14);
  assert.equal(observed(observed(hermit.state.observed.jokerContext).tarotsUsed), 1);
  shop.cardOffers = [consumable('c_temperance')];
  const joker = freshJokerInstance('joker', 'keeper');
  joker.sellValue = known(11);
  state.observed.jokers = known([joker]);
  const temperance = success(projectShopConsumable(state, 'card'));
  assert.equal(temperance.moneyAfter, 18);
  assert.deepEqual(observed(temperance.state.observed.jokers), [joker]);
});

test('No proyecta efectos aleatorios, resultados sin datos ni pagos dependientes del ingreso futuro', () => {
  const state = fixture();
  const shop = observed(state.observed.shop);
  shop.cardOffers = [consumable('c_emperor')];
  const random = projectShopConsumable(state, 'card');
  assert.equal(!random.ok && random.errors[0]?.code, 'unsupported_consumable');
  shop.cardOffers = [consumable('c_temperance')];
  state.observed.money = known(2);
  const joker = freshJokerInstance('joker', 'unknown-sale');
  joker.sellValue = missing;
  state.observed.jokers = known([joker]);
  const poor = projectShopConsumable(state, 'card');
  assert.equal(!poor.ok && poor.errors[0]?.code, 'insufficient_money');
  state.observed.money = known(30);
  const unclear = projectShopConsumable(state, 'card');
  assert.equal(!unclear.ok && unclear.errors[0]?.code, 'unknown_data');
  assert.deepEqual(observed(state.observed.money), 30);
  assert.equal(shop.cardOffers.length, 1);
});

test('El modo de evidencia observada conserva la abstención de la regla provisional', () => {
  const state = fixture();
  observed(state.observed.shop).cardOffers = [consumable('c_pluto')];
  assert.equal(projectShopConsumable(state, 'card').ok, true);
  const strict = projectShopConsumable(state, 'card', {requireObserved: true});
  assert.equal(!strict.ok && strict.errors[0]?.code, 'pending_rule');
});

test('Comprar para guardar usa un identificador nuevo, conserva las bases y cobra la oferta', () => {
  const state = fixture();
  const context = observed(state.observed.jokerContext);
  context.consumables = known([{instanceId: 'new:card', catalogId: 'c_pluto', kind: 'planet', edition: 'base', sellValue: 1}]);
  observed(state.observed.shop).cardOffers = [consumable('c_mercury')];
  const projected = success(projectShopConsumablePurchase(state, 'card'));
  assert.equal(projected.mode, 'buy_and_store');
  assert.equal(projected.instanceId, '_new:card');
  assert.equal(projected.moneyAfter, 27);
  assert.deepEqual(projected.state.observed.handBases, state.observed.handBases);
  assert.deepEqual(observed(projected.state.observed.shop).cardOffers, []);
  assert.deepEqual(observed(observed(projected.state.observed.jokerContext).consumables).at(-1), {
    instanceId: '_new:card', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1,
  });
  assert.equal(observed(context.consumables).length, 1);
});

test('Guardar exige espacio salvo edición Negative y no consume el efecto del Tarot', () => {
  const state = fixture();
  const shop = observed(state.observed.shop);
  shop.cardOffers = [consumable('c_hermit')];
  const full = projectShopConsumablePurchase(state, 'card');
  assert.equal(!full.ok && full.errors[0]?.code, 'no_slots');
  shop.cardOffers = [{...consumable('c_hermit', 8), edition: known('negative')}];
  const stored = success(projectShopConsumablePurchase(state, 'card'));
  const context = observed(stored.state.observed.jokerContext);
  assert.equal(stored.moneyAfter, 22);
  assert.equal(observed(context.tarotsUsed), 0);
  assert.equal(observed(context.consumableSlots), 2);
  assert.deepEqual(observed(context.consumables).at(-1), {
    instanceId: 'new:card', catalogId: 'c_hermit', kind: 'tarot', edition: 'negative', sellValue: 4,
  });
});

test('El descuento ajusta el precio del consumible identificado y conserva la oferta ajena', () => {
  const state = fixture();
  const shop = observed(state.observed.shop);
  shop.cardOffers = [consumable('c_pluto'), {...consumable('otra-carta', 7), offerId: 'another'}];
  shop.voucherOffers = [{offerId: 'discount', catalogId: 'v_clearance_sale', price: known(10)}];
  const voucher = success(applyVoucherPurchase(state, {type: 'buy_voucher', offerId: 'discount'}, {
    expectedRevision: state.revision, updatedAt: state.updatedAt,
  }));
  assert.equal(voucher.state.schemaVersion, '0.2');
  const afterVoucher = observed(voucher.state.observed.shop).cardOffers;
  assert.deepEqual(afterVoucher.map(offer => observed(offer.price)), [2, 7]);
  assert.equal(success(projectShopConsumable(voucher.state, 'card')).moneyAfter, 18);
});

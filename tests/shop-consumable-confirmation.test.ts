import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {projectShopConsumable, projectShopConsumablePurchase} from '../src/advisor/shop-reveals.js';
import {analysisBinding, CONFIRMED_STORAGE_KEY, createConfirmedStore} from '../src/storage/confirmed-store.js';
import type {ConfirmedRecord} from '../src/storage/confirmed-store.js';
import type {Fact, GameState, GameStateV01, GameStateV02} from '../src/state/model.js';
import type {FullJokerContext} from '../src/rules/full-joker-contract.js';
import type {ShopConsumableAction} from '../src/state/shop-consumable-contract.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import {known, MemoryStorage, success} from './helpers.js';

const time = '2026-10-10T20:00:00Z';
const planet: ShopConsumableAction = {type: 'buy_consumable', offerId: 'consumable'};
const hermit: ShopConsumableAction = {type: 'buy_use_consumable', offerId: 'consumable'};

function observed<T>(fact: Fact<T> | undefined): T {
  assert.ok(fact?.status === 'known');
  return fact.value;
}

function fixture(catalogId = 'c_mercury'): GameStateV02 {
  const legacy = JSON.parse(readFileSync('examples/shop-purchase.json', 'utf8')) as GameStateV01;
  const state: GameStateV02 = {...legacy, schemaVersion: '0.2', phase: 'shop', phaseData: {origin: known({ante: 1, kind: 'small'})}};
  state.observed.money = known(10);
  state.observed.jokerContext = known({
    consumables: known([{instanceId: 'owned', catalogId: 'c_pluto', kind: 'planet', edition: 'base', sellValue: 1}]),
    consumableSlots: known(2), planetsUsed: known([]), tarotsUsed: known(0),
  });
  const shop = observed(state.observed.shop);
  shop.cardOffers = [{
    offerId: 'consumable', catalogId, label: catalogId, kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([]),
  }];
  return state;
}

function init(state: GameState) {
  const memory = new MemoryStorage();
  const store = createConfirmedStore(() => memory);
  success(store.initialize(state));
  return {memory, store};
}

function request(state: GameState, action: ShopConsumableAction, confirmationId = 'purchase') {
  return {confirmationId, confirmed: true, expected: analysisBinding(state), updatedAt: time, action};
}

test('Guardar un planeta registra descuento de saldo, inventario nuevo y un único paso recuperable', () => {
  const state = fixture();
  const original = structuredClone(state);
  const {memory, store} = init(state);
  const raw = memory.getItem(CONFIRMED_STORAGE_KEY);
  const preview = success(projectShopConsumablePurchase(state, planet.offerId));
  assert.equal(memory.getItem(CONFIRMED_STORAGE_KEY), raw);
  assert.deepEqual(state, original);
  const saved = success(store.confirm({...request(state, planet), observedAfter: {
    money: 7, jokerIds: [], offerIds: [], consumableIds: ['owned', 'new:consumable'], phase: 'shop',
  }}));
  assert.equal(memory.writes, 2);
  assert.equal(saved.schemaVersion, 'confirmed-2');
  assert.deepEqual(saved.state, {...preview.state, updatedAt: time});
  assert.deepEqual(saved.state.observed.handBases, state.observed.handBases);
  assert.equal(saved.history[0]?.kind, 'action');
  assert.deepEqual(saved.history[0]?.action, planet);
  assert.equal(saved.history[0]?.evidence?.verifiedAgainstGame, false);
  assert.match(saved.history[0]?.trace[0]?.label ?? '', /guardar/);
  assert.deepEqual(success(store.load()), saved);

  const unfolded = success(store.undoLatest({
    confirmationId: 'undo-purchase', confirmed: true, expected: analysisBinding(saved.state), updatedAt: time,
    targetEntryId: 'purchase', reason: 'La compra se registró por error.',
  }));
  assert.deepEqual(unfolded.state.observed, state.observed);
  assert.equal(unfolded.state.revision, state.revision + 2);
  assert.deepEqual(unfolded.history[0], saved.history[0]);
});

test('El uso directo confirma el efecto tras pagar y no crea una instancia en inventario', () => {
  const state = fixture('c_hermit');
  const {memory, store} = init(state);
  const raw = memory.getItem(CONFIRMED_STORAGE_KEY);
  const preview = success(projectShopConsumable(state, hermit.offerId));
  assert.equal(preview.moneyAfter, 14);
  const confirmation = {...request(state, hermit), observedAfter: {
    money: 14, jokerIds: [], offerIds: [], consumableIds: ['owned'],
  }};
  const mismatch = store.confirm({...confirmation, observedAfter: {...confirmation.observedAfter, consumableIds: ['owned', 'unregistered']}});
  assert.equal(!mismatch.ok && mismatch.errors[0]?.code, 'model_discrepancy');
  assert.equal(memory.getItem(CONFIRMED_STORAGE_KEY), raw);
  const saved = success(store.confirm(confirmation));
  assert.deepEqual(saved.state, {...preview.state, updatedAt: time});
  const context:FullJokerContext = observed(saved.state.observed.jokerContext);
  assert.equal(observed(context.tarotsUsed), 1);
  assert.deepEqual(observed(context.consumables).map(item => item.instanceId), ['owned']);
  assert.deepEqual(saved.history[0]?.action, hermit);
});

test('Comprar y usar Tierra conserva la bandeja y el historial desconocidos y aplica el nivel y Constelación',()=>{
 const state=fixture('c_earth');
 const context=observed(state.observed.jokerContext);
 const unresolved={status:'unknown',reason:'El resumen de ronda no determina este dato.'} as const;
 context.consumables=unresolved;
 context.planetsUsed=unresolved;
 state.observed.jokers=known([freshJokerInstance('constellation','owned','base',state)]);
 const before=structuredClone(state);
 const using:ShopConsumableAction={type:'buy_use_consumable',offerId:'consumable'};
 const {memory,store}=init(state);
 const raw=memory.getItem(CONFIRMED_STORAGE_KEY);
 const cannotStore=store.confirm(request(state,planet,'guardar'));
 assert.equal(!cannotStore.ok&&cannotStore.errors[0]?.path,'$.observed.jokerContext.consumables');
 assert.equal(memory.getItem(CONFIRMED_STORAGE_KEY),raw);
 const result=success(store.confirm(request(state,using,'usar')));
 const bases=observed(result.state.observed.handBases);
 assert.ok('values' in bases);
 assert.equal(observed(bases.values.full_house).level,2);
 assert.equal(observed(result.state.observed.money),7);
 assert.equal(observed(observed(result.state.observed.jokers)[0]!.counters.x100),110);
 const afterContext=observed(result.state.observed.jokerContext);
 assert.deepEqual(afterContext.consumables,unresolved);
 assert.deepEqual(afterContext.planetsUsed,unresolved);
 assert.deepEqual(state,before);
});

test('Guardar un Tarot no monetario o Espectral conserva las cartas previas y no ejecuta su efecto', () => {
  for (const [catalogId, kind, price] of [['c_emperor', 'tarot', 3], ['c_familiar', 'spectral', 4]] as const) {
    const state = fixture(catalogId);
    if(kind==='spectral')state.observed.deckId=known('ghost');
    observed(state.observed.shop).cardOffers[0]!.price = known(price);
    const {store} = init(state);
    const failed = store.confirm(request(state, hermit, 'try-direct-use'));
    assert.equal(!failed.ok && failed.errors[0]?.code, 'unsupported_consumable');
    const saved: ConfirmedRecord = success(store.confirm(request(state, planet)));
    const context:FullJokerContext = observed(saved.state.observed.jokerContext);
    assert.equal(observed(saved.state.observed.money), 10 - price);
    assert.deepEqual(observed(context.consumables).map(item => [item.catalogId, item.kind]), [
      ['c_pluto', 'planet'], [catalogId, kind],
    ]);
    assert.equal(observed(context.tarotsUsed), 0);
    assert.deepEqual(saved.state.observed.deck, state.observed.deck);
    assert.deepEqual(saved.state.observed.handBases, state.observed.handBases);
  }
});

test('La revisión antigua, la falta de confirmación y los reintentos no escriben otra compra', () => {
  const state = fixture();
  const {memory, store} = init(state);
  const raw = memory.getItem(CONFIRMED_STORAGE_KEY);
  const denied = store.confirm({...request(state, planet), confirmed: false});
  assert.equal(!denied.ok && denied.errors[0]?.code, 'confirmation_required');
  assert.equal(memory.getItem(CONFIRMED_STORAGE_KEY), raw);
  success(store.confirm(request(state, planet)));
  const written = memory.getItem(CONFIRMED_STORAGE_KEY);
  const stale = store.confirm(request(state, planet, 'stale'));
  assert.equal(!stale.ok && stale.errors[0]?.code, 'stale_revision');
  const duplicate = store.confirm(request(state, planet));
  assert.equal(!duplicate.ok && duplicate.errors[0]?.code, 'duplicate_confirmation');
  assert.equal(memory.getItem(CONFIRMED_STORAGE_KEY), written);
  assert.equal(memory.writes, 2);
});

test('El historial antiguo queda legible y exige migración para comprar consumibles', () => {
  const state = JSON.parse(readFileSync('examples/shop-purchase.json', 'utf8')) as GameStateV01;
  const {memory, store} = init(state);
  const raw = memory.getItem(CONFIRMED_STORAGE_KEY);
  const denied = store.confirm(request(state, planet));
  assert.equal(!denied.ok && denied.errors[0]?.code, 'unsupported_schema');
  assert.equal(memory.getItem(CONFIRMED_STORAGE_KEY), raw);
  assert.equal(success(store.load())?.schemaVersion, 'confirmed-1');
});

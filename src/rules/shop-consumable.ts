import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import type {CurrentShopOffer, GameStateV02} from '../state/model.js';
import {shopConsumableActionSchema} from '../state/shop-consumable-contract.js';
import type {ShopConsumableAction} from '../state/shop-consumable-contract.js';
import {checkJsonValue} from '../state/schema.js';
import {validateCurrentState} from '../state/validation.js';
import {fail, inventory, need, run, safe, stateInput, valueFact} from './core.js';
import type {EngineOptions, EngineResult} from './core.js';
import {bankBalance, creditLimit} from './economic-jokers.js';
import type {Consumable} from './full-joker-contract.js';
import {applyPlanetUse} from './planet.js';
import {quoteShopPrice} from './shop-pricing.js';
import type {Mutation} from './shop.js';
import {applyMoneyTarotUse, moneyTarotDefinition} from './tarot-money.js';

export interface ShopConsumableProjection {
  state: GameStateV02;
  kind: Consumable['kind'];
  mode: 'buy_and_use' | 'buy_and_store';
  offerId: string;
  catalogId: string;
  instanceId?: string;
  price: number;
  moneyBefore: number;
  moneyAfter: number;
  limitations: string[];
}

function consumableFromOffer(state: GameStateV02, offer: CurrentShopOffer, storing: boolean): {item: Consumable; price: number} {
  const kind = CONSUMABLE_KINDS[offer.catalogId];
  if (offer.kind !== 'unsupported' || !kind) {
    fail('$action.offerId', 'unsupported_consumable', 'La oferta no identifica un Planeta, Tarot o Espectral del catálogo.');
  }
  if(kind==='spectral'&&(need(state.observed.deckId,'$.observed.deckId')!=='ghost'||offer.catalogId==='c_soul'||offer.catalogId==='c_black_hole')){
    fail('$action.offerId','unsupported_consumable','Esta carta no pertenece a las ofertas directas de la Baraja fantasma.');
  }
  if (!storing && kind !== 'planet' && !(kind === 'tarot' && moneyTarotDefinition(offer.catalogId))) {
    fail('$action.offerId', 'unsupported_consumable', 'El uso directo admite planetas y los Tarot Ermitaño y Templanza.');
  }
  const path = '$.observed.shop.' + offer.offerId;
  const edition = need(offer.edition, path + '.edition');
  const stickers = need(offer.stickers, path + '.stickers');
  if ((edition !== 'base' && edition !== 'negative') || stickers.length) {
    fail(path, 'unsupported_modifier', 'La edición o las pegatinas de este consumible quedan fuera de cobertura.');
  }
  const price = need(offer.price, path + '.price');
  const quote = quoteShopPrice(state, {kind, catalogId: offer.catalogId, edition, stickers, couponed: offer.couponed ?? false});
  if (price !== need(quote.price, path + '.price')) {
    fail(path + '.price', 'unsupported_price', 'El precio observado del consumible discrepa del precio calculado.');
  }
  const item = {instanceId: offer.offerId, catalogId: offer.catalogId, kind, edition, sellValue: need(quote.sellValue, path + '.sellValue')} as const;
  return {item, price};
}

function storeConsumable(state: GameStateV02, item: Consumable): string {
  const path = '$.observed.jokerContext';
  const context = state.observed.jokerContext?.status==='known'?state.observed.jokerContext.value:undefined;
  if (!context?.consumables) fail(path+'.consumables', 'unknown_data', 'Falta el inventario de consumibles.');
  if (!context.consumableSlots) fail(path+'.consumableSlots', 'unknown_data', 'Falta la capacidad de la bandeja de consumibles.');
  const owned = need(context.consumables, path + '.consumables');
  const slots = need(context.consumableSlots, path + '.consumableSlots');
  const occupied = owned.filter(card => card.edition !== 'negative').length;
  if (occupied > slots) fail(path, 'unsupported_capacity', 'El inventario de consumibles supera su capacidad registrada.');
  if (item.edition !== 'negative' && occupied === slots) {
    fail(path + '.consumableSlots', 'no_slots', 'Falta un hueco para guardar el consumible.');
  }
  let instanceId = 'new:' + item.instanceId;
  while (owned.some(card => card.instanceId === instanceId)) instanceId = '_' + instanceId;
  context.consumables = valueFact([...owned, {...item, instanceId}]);
  return instanceId;
}

/** Pure Buy & Use projection for visible, target-free consumables.
 * Balatro 1.0.1o-FULL: button_callbacks.lua:77–89, 2404–2477;
 * card.lua:1385–1398, 1523–1532. Payment precedes use; no inventory slot is taken.
 */
export function projectShopConsumable(input: unknown, offerId: string, options: EngineOptions = {}): EngineResult<ShopConsumableProjection> {
  return projectConsumable(input, {type: 'buy_use_consumable', offerId}, options);
}

/** Buy for the observed inventory. Storage has no use effect. */
export function projectShopConsumablePurchase(input: unknown, offerId: string, options: EngineOptions = {}): EngineResult<ShopConsumableProjection> {
  return projectConsumable(input, {type: 'buy_consumable', offerId}, options);
}

/** Reproject the selected observed offer against the revision being confirmed. */
export function applyShopConsumableAction(input: unknown, action: ShopConsumableAction, mutation: Mutation, options: EngineOptions = {}): EngineResult<ShopConsumableProjection> {
  return projectConsumable(input, action, options, mutation);
}

function projectConsumable(input: unknown, action: ShopConsumableAction, options: EngineOptions, mutation?: Mutation): EngineResult<ShopConsumableProjection> {
  return run<ShopConsumableProjection>(['shop.actions', 'shop.prices'], options, (trace, use) => {
    const errors = checkJsonValue(action);
    if (!errors.length) shopConsumableActionSchema.check(action, '$action', errors);
    const invalid = errors[0];
    if (invalid) fail(invalid.path, invalid.code, invalid.message);
    const state = stateInput(input, use);
    if (state.schemaVersion !== '0.2') fail('$.schemaVersion', 'unsupported_schema', 'La compra de consumibles requiere el formato 0.2.');
    if (mutation && mutation.expectedRevision !== state.revision) {
      fail('$.revision', 'stale_revision', 'La partida cambió; recarga antes de registrar la compra.');
    }
    inventory(state, true);
    const {offerId} = action;
    const storing = action.type === 'buy_consumable';
    const shop = need(state.observed.shop, '$.observed.shop');
    const index = shop.cardOffers.findIndex(offer => offer.offerId === offerId);
    if (index < 0) fail('$action.offerId', 'missing_offer', 'La oferta ya no figura entre las cartas observadas.');
    const {item, price} = consumableFromOffer(state, shop.cardOffers[index]!, storing);
    const moneyBefore = bankBalance(need(state.observed.money, '$.observed.money'));
    const afterPayment = bankBalance(moneyBefore - price);
    if (price > 0 && afterPayment < -creditLimit(state)) {
      fail('$action.offerId', 'insufficient_money', 'Saldo y crédito insuficientes antes de aplicar el efecto del consumible.');
    }
    if (price > 0 && afterPayment < 0) use('jokers.economy');
    state.observed.money = valueFact(afterPayment);
    shop.cardOffers.splice(index, 1);
    const mode = storing ? 'buy_and_store' : 'buy_and_use';
    trace.push({ruleId: 'shop.actions', label: storing ? 'Compra para guardar' : 'Compra para uso directo', values: {
      offerId, catalogId: item.catalogId, before: moneyBefore, spent: price, after: afterPayment,
    }});

    const limitations = ['Proyección de una compra observada, basada en la inspección del ejecutable.'];
    let instanceId: string | undefined;
    if (storing) instanceId = storeConsumable(state, item);
    else if (item.kind === 'planet') applyPlanetUse(state, item, trace, use, limitations);
    else applyMoneyTarotUse(state, item, [], trace, use, limitations);

    state.revision = safe(state.revision + 1, '$.revision');
    if (mutation) state.updatedAt = mutation.updatedAt;
    const checked = validateCurrentState(state);
    if (!checked.ok) {
      const error = checked.errors[0]!;
      fail(error.path, error.code, error.message);
    }
    return {
      state: checked.value, kind: item.kind, mode, offerId, catalogId: item.catalogId, price, moneyBefore,
      ...(instanceId ? {instanceId} : {}),
      moneyAfter: need(checked.value.observed.money, '$.observed.money'), limitations,
    };
  });
}

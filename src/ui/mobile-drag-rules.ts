import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import {applyGameEvent} from '../rules/full-events.js';
import {applyPackAction} from '../rules/pack-shop.js';
import {applyShopAction} from '../rules/shop.js';
import {applyShopConsumableAction} from '../rules/shop-consumable.js';
import {applyShopPlayingCard} from '../rules/shop-playing-card.js';
import {quoteShopPrice} from '../rules/shop-pricing.js';
import {applyTarotAction,tarotDefinition} from '../rules/tarot.js';
import {moneyTarotDefinition} from '../rules/tarot-money.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import type {Fact,GameState} from '../state/model.js';

export type ShopDragOfferKind = 'joker' | 'consumable' | 'playing_card' | 'voucher' | 'pack';

export interface DragZoneSpec {
 readonly action: 'buy' | 'buy_and_use' | 'sell' | 'use';
 readonly label: string;
 readonly amountText: string;
 readonly enabled: boolean;
 readonly reason?: string;
 readonly hint?: string;
 readonly sellSide?: 'left' | 'right';
 readonly useMode?: 'direct_consumable' | 'money_tarot' | 'target_tarot';
}

export interface ShopDragEvaluation {
 readonly buy: DragZoneSpec;
 readonly buyAndUse?: DragZoneSpec;
}

export interface OwnedJokerDragEvaluation {
 readonly sell: DragZoneSpec;
 readonly canReorder: boolean;
}

export interface OwnedConsumableDragEvaluation {
 readonly sell: DragZoneSpec;
 readonly use?: DragZoneSpec;
 readonly canReorder: boolean;
}

const val = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

function shortReason(raw: string | undefined, fallback: string): string {
 if (!raw) return fallback;
 const lower = raw.toLocaleLowerCase();
 if (lower.includes('dinero') || lower.includes('saldo') || lower.includes('crédito') || lower.includes('insuficiente')) return 'Saldo insuficiente';
 if (lower.includes('espacio') || lower.includes('hueco') || lower.includes('ranura') || lower.includes('capacidad')) return 'Inventario lleno';
 if (lower.includes('eterno')) return 'Comodín eterno';
 if (lower.includes('lectura')) return 'Modo lectura';
 if (lower.includes('precio')) return 'Precio desconocido';
 return raw.length <= 44 ? raw : raw.slice(0, 41) + '…';
}

function formatPriceTag(price: number | undefined): string {
 return price === undefined ? '$?' : `$${price}`;
}

/**
 * Re-probes an engine shop action when an offer has a user-edited custom $X price (T10).
 * Preserves every non-price rule (money/credit card, slots, voucher prerequisites, unsupported effects).
 */
export function probeWithCustomOfferPrice<T extends {ok: true} | {ok: false; errors: ReadonlyArray<{code: string; message: string}>}>(
 state: GameState,
 offerKind: ShopDragOfferKind,
 offerId: string,
 runProbe: (candidateState: GameState) => T,
): T {
 const first = runProbe(state);
 if (first.ok || !first.errors.length || !first.errors.every(e => e.code === 'unsupported_price')) return first;
 if (state.schemaVersion !== '0.2' || state.observed.shop.status !== 'known' || state.observed.money.status !== 'known') return first;
 const clone = structuredClone(state);
 const shop = clone.observed.shop;
 if (shop.status !== 'known' || clone.observed.money.status !== 'known') return first;
 let actualPrice: number | undefined;
 let quotedPrice: number | undefined;
 if (offerKind === 'voucher') {
  const offer = shop.value.voucherOffers?.find(o => o.offerId === offerId);
  if (!offer || offer.price.status !== 'known') return first;
  const q = quoteShopPrice(clone, {kind: 'voucher', catalogId: offer.catalogId});
  if (q.price.status !== 'known') return first;
  actualPrice = offer.price.value;
  quotedPrice = q.price.value;
  offer.price = q.price;
 } else if (offerKind === 'pack') {
  const offer = shop.value.packOffers?.find(o => o.offerId === offerId);
  if (!offer || offer.price.status !== 'known') return first;
  const q = quoteShopPrice(clone, {kind: 'pack', catalogId: offer.catalogId, couponed: offer.couponed ?? false});
  if (q.price.status !== 'known') return first;
  actualPrice = offer.price.value;
  quotedPrice = q.price.value;
  offer.price = q.price;
 } else {
  const offer = shop.value.cardOffers.find(o => o.offerId === offerId);
  if (!offer || offer.price.status !== 'known') return first;
  const kind = offer.card ? 'playing_card' : offer.kind === 'joker' ? 'joker' : CONSUMABLE_KINDS[offer.catalogId];
  if (!kind) return first;
  const q = quoteShopPrice(clone, {
   kind,
   catalogId: offer.catalogId,
   edition: offer.card?.edition ?? val(offer.edition) ?? 'base',
   stickers: val(offer.stickers) ?? [],
   couponed: offer.couponed ?? false,
  });
  if (q.price.status !== 'known') return first;
  actualPrice = offer.price.value;
  quotedPrice = q.price.value;
  offer.price = q.price;
 }
 clone.observed.money = {status: 'known', source: 'manual', value: clone.observed.money.value + (quotedPrice - actualPrice)};
 return runProbe(clone);
}

/** Pure legality check for dragging a shop offer on PC/mobile, reusing engine rules verbatim. */
export function evaluateShopDragZones(
 state: GameState,
 writable: boolean,
 offerId: string,
 offerKind: ShopDragOfferKind,
): ShopDragEvaluation | null {
 if (state.phase !== 'shop' || state.observed.shop.status !== 'known') return null;
 const shop = state.observed.shop.value;
 const mutation = {expectedRevision: state.revision, updatedAt: state.updatedAt};

 if (offerKind === 'joker') {
  const offer = shop.cardOffers.find(item => item.offerId === offerId);
  if (!offer) return null;
  const price = val(offer.price);
  const probe = probeWithCustomOfferPrice(state, 'joker', offerId, s => applyShopAction(s, {type: 'buy', offerId, instanceId: 'mobile-drag-probe'}, mutation));
  const enabled = writable && probe.ok;
  const reason = !writable ? 'Esta tienda está en modo lectura.' : probe.ok ? undefined : probe.errors[0]?.message;
  return {
   buy: {
    action: 'buy',
    label: 'COMPRAR',
    amountText: formatPriceTag(price),
    enabled,
    ...(reason ? {reason, hint: shortReason(reason, 'No disponible')} : {}),
   },
  };
 }

 if (offerKind === 'voucher') {
  if (state.schemaVersion !== '0.2' || state.observed.shop.status !== 'known') return null;
  const offer = state.observed.shop.value.voucherOffers?.find(item => item.offerId === offerId);
  if (!offer) return null;
  const price = val(offer.price);
  const probe = probeWithCustomOfferPrice(state, 'voucher', offerId, s => applyVoucherPurchase(s, {type: 'buy_voucher', offerId}, mutation));
  const enabled = writable && probe.ok;
  const reason = !writable ? 'Esta tienda está en modo lectura.' : probe.ok ? undefined : probe.errors[0]?.message;
  return {
   buy: {
    action: 'buy',
    label: 'CANJEAR',
    amountText: formatPriceTag(price),
    enabled,
    ...(reason ? {reason, hint: shortReason(reason, 'No disponible')} : {}),
   },
  };
 }

 if (offerKind === 'pack') {
  if (state.schemaVersion !== '0.2' || state.observed.shop.status !== 'known') return null;
  const offer = state.observed.shop.value.packOffers?.find(item => item.offerId === offerId);
  if (!offer) return null;
  const price = val(offer.price);
  const probe = probeWithCustomOfferPrice(state, 'pack', offerId, s => applyPackAction(s, {type: 'buy_pack', offerId}, mutation));
  const enabled = writable && probe.ok;
  const reason = !writable ? 'Esta tienda está en modo lectura.' : probe.ok ? undefined : probe.errors[0]?.message;
  return {
   buy: {
    action: 'buy',
    label: 'ABRIR',
    amountText: formatPriceTag(price),
    enabled,
    ...(reason ? {reason, hint: shortReason(reason, 'No disponible')} : {}),
   },
  };
 }

 if (offerKind === 'playing_card') {
  const offer = shop.cardOffers.find(item => item.offerId === offerId);
  if (!offer) return null;
  const price = val(offer.price);
  const probe = probeWithCustomOfferPrice(state, 'playing_card', offerId, s => applyShopPlayingCard(s, {type: 'buy_playing_card', offerId}, mutation));
  const enabled = writable && probe.ok;
  const reason = !writable ? 'Esta tienda está en modo lectura.' : probe.ok ? undefined : probe.errors[0]?.message;
  return {
   buy: {
    action: 'buy',
    label: 'COMPRAR',
    amountText: formatPriceTag(price),
    enabled,
    ...(reason ? {reason, hint: shortReason(reason, 'No disponible')} : {}),
   },
  };
 }

 // Shop consumable (Tarot / Planet / Spectral)
 const offer = shop.cardOffers.find(item => item.offerId === offerId);
 if (!offer) return null;
 const price = val(offer.price);
 const kind = CONSUMABLE_KINDS[offer.catalogId];
 const buyProbe = probeWithCustomOfferPrice(state, 'consumable', offerId, s => applyShopConsumableAction(s, {type: 'buy_consumable', offerId}, mutation));
 const buyEnabled = writable && buyProbe.ok;
 const buyReason = !writable ? 'Esta tienda está en modo lectura.' : buyProbe.ok ? undefined : buyProbe.errors[0]?.message;

 const supportsBuyAndUse = kind === 'planet' || (kind === 'tarot' && Boolean(moneyTarotDefinition(offer.catalogId)));
 let buyAndUse: DragZoneSpec | undefined;
 if (supportsBuyAndUse) {
  const useProbe = probeWithCustomOfferPrice(state, 'consumable', offerId, s => applyShopConsumableAction(s, {type: 'buy_use_consumable', offerId}, mutation));
  const useEnabled = writable && useProbe.ok;
  const useReason = !writable ? 'Esta tienda está en modo lectura.' : useProbe.ok ? undefined : useProbe.errors[0]?.message;
  buyAndUse = {
   action: 'buy_and_use',
   label: 'COMPRAR\nY USAR',
   amountText: formatPriceTag(price),
   enabled: useEnabled,
   ...(useReason ? {reason: useReason, hint: shortReason(useReason, 'No disponible')} : {}),
  };
 }

 return {
  buy: {
   action: 'buy',
   label: 'COMPRAR',
   amountText: formatPriceTag(price),
   enabled: buyEnabled,
   ...(buyReason ? {reason: buyReason, hint: shortReason(buyReason, 'No disponible')} : {}),
  },
  ...(buyAndUse ? {buyAndUse} : {}),
 };
}

/** Pure legality check for dragging an owned Joker in the inventory tray on mobile. */
export function evaluateOwnedJokerDragZones(
 state: GameState,
 writable: boolean,
 instanceId: string,
): OwnedJokerDragEvaluation | null {
 const owned = val(state.observed.jokers);
 const joker = owned?.find(item => item.instanceId === instanceId);
 if (!owned || !joker) return null;

 const sellValue = val(joker.sellValue);
 const eternal = val(joker.stickers)?.includes('eternal') ?? false;
 const mutation = {expectedRevision: state.revision, updatedAt: state.updatedAt};

 let enabled = writable && state.phase !== 'finished' && !eternal && sellValue !== undefined;
 let reason: string | undefined;

 if (!writable || state.phase === 'finished') {
  enabled = false;
  reason = 'No se puede vender en modo lectura.';
 } else if (eternal) {
  enabled = false;
  reason = 'Un comodín Eterno no se puede vender.';
 } else if (sellValue === undefined) {
  enabled = false;
  reason = 'Guarda primero el valor de venta para venderlo.';
 } else if (state.phase === 'shop') {
  const probe = applyShopAction(state, {type: 'sell', instanceId}, mutation);
  enabled = probe.ok ? true : probe.errors.every(e => e.code === 'unsupported_price');
  if (!probe.ok && !enabled) reason = probe.errors[0]?.message;
 } else if (state.phase === 'open_pack') {
  const probe = applyPackAction(state, {type: 'sell_pack_joker', instanceId}, mutation);
  enabled = probe.ok ? true : probe.errors.every(e => e.code === 'unsupported_price');
  if (!probe.ok && !enabled) reason = probe.errors[0]?.message;
 }

 return {
  sell: {
   action: 'sell',
   label: 'VENDER',
   amountText: sellValue === undefined ? '$?' : `+$${sellValue}`,
   enabled,
   sellSide: 'right',
   ...(reason ? {reason, hint: shortReason(reason, 'No vendible')} : {}),
  },
  canReorder: writable && state.phase !== 'finished' && owned.length > 1,
 };
}

/** Pure legality check for dragging an owned Consumable in the inventory tray on mobile. */
export function evaluateOwnedConsumableDragZones(
 state: GameState,
 writable: boolean,
 instanceId: string,
): OwnedConsumableDragEvaluation | null {
 const ctx = val(state.observed.jokerContext);
 const items = val(ctx?.consumables);
 const item = items?.find(entry => entry.instanceId === instanceId);
 if (!items || !item) return null;

 const sellEnabled = writable && state.phase !== 'finished';
 const sellReason = sellEnabled ? undefined : 'No se puede vender en modo lectura.';
 const mutation = {expectedRevision: state.revision, updatedAt: state.updatedAt};

 let use: DragZoneSpec | undefined;
 const isMoneyTarot = item.kind === 'tarot' && Boolean(moneyTarotDefinition(item.catalogId));
 const isTargetTarot = item.kind === 'tarot' && Boolean(tarotDefinition(item.catalogId));

 if (item.kind === 'planet' && state.phase === 'shop') {
  const probe = applyGameEvent(state, {type: 'use_consumable', instanceId}, mutation);
  const useReason = !writable ? 'Modo lectura.' : probe.ok ? undefined : probe.errors[0]?.message ?? 'No disponible.';
  use = {
   action: 'use',
   label: 'USAR',
   amountText: 'Planeta',
   enabled: writable && probe.ok,
   useMode: 'direct_consumable',
   ...(useReason ? {reason: useReason, hint: shortReason(useReason, 'No disponible')} : {}),
  };
 } else if (isMoneyTarot && (state.phase === 'shop' || state.phase === 'in_round')) {
  const probe = applyTarotAction(state, {type: 'use_tarot', instanceId, targetCardIds: []}, mutation);
  const useReason = !writable ? 'Modo lectura.' : probe.ok ? undefined : probe.errors[0]?.message ?? 'No disponible.';
  use = {
   action: 'use',
   label: 'USAR',
   amountText: 'Tarot',
   enabled: writable && probe.ok,
   useMode: 'money_tarot',
   ...(useReason ? {reason: useReason, hint: shortReason(useReason, 'No disponible')} : {}),
  };
 } else if (isTargetTarot && state.phase === 'in_round') {
  const def = tarotDefinition(item.catalogId)!;
  use = {
   action: 'use',
   label: 'USAR',
   amountText: `1–${def.maxTargets} cartas`,
   enabled: writable,
   useMode: 'target_tarot',
   hint: writable ? 'Elegir cartas' : 'Solo lectura',
   ...(!writable ? {reason: 'Modo lectura.'} : {}),
  };
 }

 return {
  sell: {
   action: 'sell',
   label: 'VENDER',
   amountText: `+$${item.sellValue}`,
   enabled: sellEnabled,
   sellSide: 'left',
   ...(sellReason ? {reason: sellReason, hint: shortReason(sellReason, 'Solo lectura')} : {}),
  },
  ...(use ? {use} : {}),
  canReorder: writable && state.phase !== 'finished' && items.length > 1,
 };
}

/** Given an item's current index, pointer X, and all sibling midpoints (including itself),
 * return the final 0-based index after moving the item to that spot. */
export function computeReorderTargetIndex(
 sourceIndex: number,
 pointerX: number,
 itemMidpoints: readonly number[],
): number {
 const count = itemMidpoints.length;
 if (count <= 1 || sourceIndex < 0 || sourceIndex >= count) return sourceIndex;
 let beforeCount = 0;
 for (let i = 0; i < count; i++) {
  if (i === sourceIndex) continue;
  if (pointerX >= itemMidpoints[i]!) beforeCount++;
 }
 return Math.max(0, Math.min(count - 1, beforeCount));
}

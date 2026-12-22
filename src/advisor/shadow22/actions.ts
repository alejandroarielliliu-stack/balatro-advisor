import { jokerDefinition } from '../../catalog/initial.js';
import { applyShopAction, shopPurchaseInstanceId } from '../../rules/shop.js';
import type { Fact, GameStateV02, JokerInstance } from '../../state/model.js';
import type { CandidateAction } from '../decision-contract.js';
import {
  normalizeCanonicalJokerId,
  type ExecutorCapabilities,
  type StructuredShopPlan,
  type StructuredShopStep,
  type SwapPostBuyConfirmationResult,
  type SwapValidationResult,
} from './contract.js';

const factVal = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

/** Build a structured, title-independent shop plan directly from a CandidateAction.
 * Preserves sellInstanceId and offerId explicitly so executors never parse Spanish text or joker names. */
export function buildStructuredShopPlan(
  action: CandidateAction,
  meta: { soldCatalogId?: string | undefined; boughtCatalogId?: string | undefined } = {},
): StructuredShopPlan {
  const steps: StructuredShopStep[] = [];
  const boughtCatalogId = meta.boughtCatalogId ?? action.metadata.catalogId;
  const soldCatalogId = meta.soldCatalogId;

  switch (action.kind) {
    case 'hold':
      steps.push({ kind: 'hold' });
      break;
    case 'reroll':
      steps.push({ kind: 'reroll' });
      break;
    case 'sell_joker':
      if (action.sellInstanceId) {
        steps.push({
          kind: 'sell_joker',
          sellInstanceId: action.sellInstanceId,
          ...(soldCatalogId ? { catalogId: soldCatalogId } : {}),
        });
      }
      break;
    case 'swap_joker':
      if (action.sellInstanceId) {
        steps.push({
          kind: 'sell_joker',
          sellInstanceId: action.sellInstanceId,
          ...(soldCatalogId ? { catalogId: soldCatalogId } : {}),
        });
      }
      if (action.offerId) {
        steps.push({
          kind: 'buy_joker',
          offerId: action.offerId,
          ...(boughtCatalogId ? { catalogId: boughtCatalogId } : {}),
        });
      }
      break;
    case 'buy_joker':
      if (action.offerId) {
        steps.push({
          kind: 'buy_joker',
          offerId: action.offerId,
          ...(boughtCatalogId ? { catalogId: boughtCatalogId } : {}),
        });
      }
      break;
    case 'buy_voucher':
      if (action.offerId) {
        steps.push({
          kind: 'buy_voucher',
          offerId: action.offerId,
          ...(boughtCatalogId ? { catalogId: boughtCatalogId } : {}),
        });
      }
      break;
    case 'buy_playing_card':
      if (action.offerId) {
        steps.push({
          kind: 'buy_playing_card',
          offerId: action.offerId,
          ...(boughtCatalogId ? { catalogId: boughtCatalogId } : {}),
        });
      }
      break;
    case 'buy_use_planet':
    case 'buy_use_tarot':
      if (action.offerId) {
        steps.push({
          kind: 'buy_use_consumable',
          offerId: action.offerId,
          ...(boughtCatalogId ? { catalogId: boughtCatalogId } : {}),
        });
      }
      break;
    case 'buy_consumable':
      if (action.offerId) {
        steps.push({
          kind: 'buy_consumable',
          offerId: action.offerId,
          ...(boughtCatalogId ? { catalogId: boughtCatalogId } : {}),
        });
      }
      break;
    case 'open_pack':
      if (action.offerId) {
        steps.push({
          kind: 'open_pack',
          offerId: action.offerId,
          ...(boughtCatalogId ? { catalogId: boughtCatalogId } : {}),
        });
      }
      break;
  }

  return {
    actionId: action.actionId,
    actionKind: action.kind,
    steps,
    ...(action.sellInstanceId ? { sellInstanceId: action.sellInstanceId } : {}),
    ...(action.offerId ? { offerId: action.offerId } : {}),
    ...(soldCatalogId ? { soldCatalogId } : {}),
    ...(boughtCatalogId ? { boughtCatalogId } : {}),
    expectedMoneyAfter: action.moneyAfter,
  };
}

function remainingCreditLimit(jokers: readonly JokerInstance[]): number {
  return jokers.filter(j => normalizeCanonicalJokerId(j.catalogId) === 'credit_card').length * 20;
}

/** Validate full pre-sell legality, capacity, credit-card loss, Negative slot shifts,
 * step budget, and executor restrictions BEFORE selling a joker as step 1 of a swap. */
export function validateSwapPreSell(
  state: GameStateV02,
  sellInstanceId: string,
  offerId: string,
  caps: ExecutorCapabilities = {},
): SwapValidationResult {
  if (state.phase !== 'shop') {
    return { ok: false, code: 'not_in_shop', reason: 'Un reemplazo solo es legal en fase de tienda.' };
  }
  if (caps.remainingShopSteps !== undefined && caps.remainingShopSteps < 2) {
    return {
      ok: false,
      code: 'insufficient_step_budget',
      reason: `Presupuesto de pasos insuficiente para venta+compra (restan ${caps.remainingShopSteps}).`,
      sellInstanceId,
      offerId,
    };
  }
  if (state.observed.jokers.status !== 'known') {
    return { ok: false, code: 'hidden_inventory', reason: 'Inventario de comodines oculto o desconocido.', sellInstanceId, offerId };
  }
  const jokers = state.observed.jokers.value;
  const sellIndex = jokers.findIndex(j => j.instanceId === sellInstanceId);
  if (sellIndex < 0) {
    return { ok: false, code: 'missing_sell_joker', reason: `Comodín a vender no encontrado: ${sellInstanceId}.`, sellInstanceId, offerId };
  }
  const sold = jokers[sellIndex]!;
  const soldStickers = factVal(sold.stickers) ?? [];
  if (soldStickers.includes('eternal')) {
    return { ok: false, code: 'eternal_joker', reason: `No se puede vender el comodín Eternal ${sold.catalogId}.`, sellInstanceId, offerId, sellIndex };
  }
  const sellValue = factVal(sold.sellValue);
  if (sellValue === undefined || !Number.isSafeInteger(sellValue) || sellValue < 0) {
    return { ok: false, code: 'unknown_sell_value', reason: 'Valor de venta del comodín desconocido.', sellInstanceId, offerId, sellIndex };
  }

  const shop = factVal(state.observed.shop);
  if (!shop) {
    return { ok: false, code: 'not_in_shop', reason: 'Ofertas de tienda no observadas.', sellInstanceId, offerId, sellIndex };
  }
  const offerIndex = shop.cardOffers.findIndex(o => o.offerId === offerId);
  if (offerIndex < 0) {
    return { ok: false, code: 'missing_offer', reason: `Oferta destino no encontrada: ${offerId}.`, sellInstanceId, offerId, sellIndex };
  }
  const offer = shop.cardOffers[offerIndex]!;
  if (offer.kind !== 'joker' || !jokerDefinition(offer.catalogId)) {
    return { ok: false, code: 'unsupported_offer', reason: `Oferta ${offerId} no es un comodín compatible.`, sellInstanceId, offerId, sellIndex, offerIndex };
  }
  const buyPrice = factVal(offer.price);
  if (buyPrice === undefined || !Number.isSafeInteger(buyPrice) || buyPrice < 0) {
    return { ok: false, code: 'unknown_price', reason: `Precio de compra desconocido para ${offerId}.`, sellInstanceId, offerId, sellIndex, offerIndex };
  }
  const moneyNow = factVal(state.observed.money);
  const slotsNow = factVal(state.observed.resources.jokerSlots);
  if (moneyNow === undefined || slotsNow === undefined) {
    return { ok: false, code: 'unknown_price', reason: 'Saldo o capacidad de comodines no observados.', sellInstanceId, offerId, sellIndex, offerIndex };
  }

  const soldEdition = factVal(sold.edition) ?? 'base';
  const buyEdition = factVal(offer.edition) ?? 'base';
  const remaining = jokers.filter(j => j.instanceId !== sellInstanceId);
  // Selling a Negative joker removes BOTH the joker AND its +1 slot capacity -> net 0 free slots gained!
  const slotsAfterSell = slotsNow - (soldEdition === 'negative' ? 1 : 0);
  const occupiedAfterSell = remaining.length;

  // Real BalatroBot v1.5.2 buy.lua:134 restriction: cannot buy even a Negative joker if occupied >= slots.
  if (buyEdition === 'negative' && caps.rejectNegativeBuyWhenFull && occupiedAfterSell >= slotsAfterSell) {
    return {
      ok: false,
      code: 'executor_negative_full_slot',
      reason: `BalatroBot rechaza comprar el Negativo ${offer.catalogId} sin hueco libre tras vender (${occupiedAfterSell}/${slotsAfterSell}).`,
      sellInstanceId,
      offerId,
      sellIndex,
      offerIndex,
      slotsAfterSell,
      occupiedAfterSell,
    };
  }
  if (buyEdition !== 'negative' && occupiedAfterSell >= slotsAfterSell) {
    return {
      ok: false,
      code: 'no_slots_after_sell',
      reason: `Sin hueco libre tras vender ${sold.catalogId} (${soldEdition}): quedan ${occupiedAfterSell}/${slotsAfterSell}.`,
      sellInstanceId,
      offerId,
      sellIndex,
      offerIndex,
      slotsAfterSell,
      occupiedAfterSell,
    };
  }

  // Recompute credit limit AFTER removing the sold joker (selling Credit Card immediately removes -$20 debt room).
  const allowDebt = caps.allowCreditCardDebt !== false;
  const creditLimitAfterSell = allowDebt ? remainingCreditLimit(remaining) : 0;
  const moneyAfterSell = moneyNow + sellValue;
  const moneyAfterBuy = moneyAfterSell - buyPrice;
  if (moneyAfterBuy < -creditLimitAfterSell) {
    return {
      ok: false,
      code: 'insufficient_money_after_sell',
      reason: `Saldo insuficiente tras vender ($${moneyAfterSell} - $${buyPrice} = $${moneyAfterBuy} < límite -$${creditLimitAfterSell}).`,
      sellInstanceId,
      offerId,
      sellIndex,
      offerIndex,
      sellValue,
      buyPrice,
      moneyAfterSell,
      moneyAfterBuy,
      creditLimitAfterSell,
      slotsAfterSell,
      occupiedAfterSell,
    };
  }

  // Cross-check against rules/shop.ts H2 replace engine whenever full state is H2-compatible.
  // Note: if H2 fails due to strict price/outOfScope constraints while all observed preconditions pass,
  // reject on hard rule errors (no_slots, insufficient_money, eternal_joker, missing_offer, missing_joker).
  const instanceId = shopPurchaseInstanceId(offerId, remaining);
  const h2 = applyShopAction(
    state,
    { type: 'replace', sellInstanceId, offerId, instanceId },
    { expectedRevision: state.revision, updatedAt: state.updatedAt },
  );
  if (!h2.ok) {
    const hardError = h2.errors.find(e =>
      ['no_slots', 'insufficient_money', 'eternal_joker', 'missing_offer', 'missing_joker', 'unsupported_offer'].includes(e.code),
    );
    if (hardError) {
      return {
        ok: false,
        code: 'h2_rule_rejected',
        reason: `Regla H2 rechazó el reemplazo (${hardError.code}): ${hardError.message}`,
        sellInstanceId,
        offerId,
        sellIndex,
        offerIndex,
        sellValue,
        buyPrice,
        moneyAfterSell,
        moneyAfterBuy,
        creditLimitAfterSell,
        slotsAfterSell,
        occupiedAfterSell,
        h2Verified: false,
      };
    }
  }

  return {
    ok: true,
    sellInstanceId,
    offerId,
    sellIndex,
    offerIndex,
    sellValue,
    buyPrice,
    moneyAfterSell,
    moneyAfterBuy,
    creditLimitAfterSell,
    slotsAfterSell,
    occupiedAfterSell,
    h2Verified: h2.ok,
  };
}

/** Revalidate the committed buy step AFTER step 1 (sell) has executed and a fresh state is observed. */
export function revalidateSwapPostSell(
  stateAfterSell: GameStateV02,
  offerId: string,
  expectedCatalogId?: string,
  caps: ExecutorCapabilities = {},
): SwapValidationResult {
  if (stateAfterSell.phase !== 'shop') {
    return { ok: false, code: 'not_in_shop', reason: 'El estado tras la venta ya no está en tienda.', offerId };
  }
  const shop = factVal(stateAfterSell.observed.shop);
  if (!shop) {
    return { ok: false, code: 'not_in_shop', reason: 'Sin ofertas de tienda tras la venta.', offerId };
  }
  const offerIndex = shop.cardOffers.findIndex(o => o.offerId === offerId);
  if (offerIndex < 0) {
    return { ok: false, code: 'missing_offer', reason: `La oferta comprometida ${offerId} desapareció tras la venta.`, offerId };
  }
  const offer = shop.cardOffers[offerIndex]!;
  if (offer.kind !== 'joker' || !jokerDefinition(offer.catalogId)) {
    return { ok: false, code: 'unsupported_offer', reason: `La oferta ${offerId} ya no es un comodín válido.`, offerId, offerIndex };
  }
  if (expectedCatalogId && normalizeCanonicalJokerId(offer.catalogId) !== normalizeCanonicalJokerId(expectedCatalogId)) {
    return {
      ok: false,
      code: 'catalog_mismatch',
      reason: `La oferta ${offerId} cambió de identidad (${expectedCatalogId} -> ${offer.catalogId}).`,
      offerId,
      offerIndex,
    };
  }
  const buyPrice = factVal(offer.price);
  const moneyAfterSell = factVal(stateAfterSell.observed.money);
  const slotsAfterSell = factVal(stateAfterSell.observed.resources.jokerSlots);
  if (stateAfterSell.observed.jokers.status !== 'known' || buyPrice === undefined || moneyAfterSell === undefined || slotsAfterSell === undefined) {
    return { ok: false, code: 'unknown_price', reason: 'Estado incompleto tras la venta para confirmar la compra.', offerId, offerIndex };
  }
  const jokers = stateAfterSell.observed.jokers.value;
  const occupiedAfterSell = jokers.length;
  const buyEdition = factVal(offer.edition) ?? 'base';
  if (buyEdition === 'negative' && caps.rejectNegativeBuyWhenFull && occupiedAfterSell >= slotsAfterSell) {
    return {
      ok: false,
      code: 'executor_negative_full_slot',
      reason: `BalatroBot bloquea comprar el Negativo ${offer.catalogId} sin hueco (${occupiedAfterSell}/${slotsAfterSell}).`,
      offerId,
      offerIndex,
      slotsAfterSell,
      occupiedAfterSell,
    };
  }
  if (buyEdition !== 'negative' && occupiedAfterSell >= slotsAfterSell) {
    return {
      ok: false,
      code: 'no_slots_after_sell',
      reason: `Sin espacio libre tras la venta (${occupiedAfterSell}/${slotsAfterSell}).`,
      offerId,
      offerIndex,
      slotsAfterSell,
      occupiedAfterSell,
    };
  }
  const allowDebt = caps.allowCreditCardDebt !== false;
  const creditLimitAfterSell = allowDebt ? remainingCreditLimit(jokers) : 0;
  const moneyAfterBuy = moneyAfterSell - buyPrice;
  if (moneyAfterBuy < -creditLimitAfterSell) {
    return {
      ok: false,
      code: 'insufficient_money_after_sell',
      reason: `Saldo real tras la venta insuficiente ($${moneyAfterSell} < $${buyPrice}, crédito -$${creditLimitAfterSell}).`,
      offerId,
      offerIndex,
      buyPrice,
      moneyAfterSell,
      moneyAfterBuy,
      creditLimitAfterSell,
      slotsAfterSell,
      occupiedAfterSell,
    };
  }

  return {
    ok: true,
    offerId,
    offerIndex,
    buyPrice,
    moneyAfterSell,
    moneyAfterBuy,
    creditLimitAfterSell,
    slotsAfterSell,
    occupiedAfterSell,
  };
}

/** Verify post-buy state after step 2 (buy) of a swap:
 * (1) sold instanceId is absent from inventory,
 * (2) a new instanceId for the bought catalogId appeared AND count increased by +1 (safe with duplicates),
 * (3) buyOfferId disappeared from shop cardOffers,
 * (4) observed money matches exact `moneyAfterSell - buyPrice`. */
export function confirmSwapPostBuy(
  stateAfterSell: GameStateV02,
  stateAfterBuy: GameStateV02,
  expected: {
    sellInstanceId: string;
    buyOfferId: string;
    boughtCatalogId: string;
    buyPrice: number;
  },
): SwapPostBuyConfirmationResult {
  const { sellInstanceId, buyOfferId, boughtCatalogId, buyPrice } = expected;
  const base = { sellInstanceId, buyOfferId, boughtCatalogId };
  if (stateAfterBuy.phase !== 'shop') {
    return {
      ok: false,
      code: 'not_in_shop',
      reason: `El estado tras la compra ya no está en tienda (fase=${stateAfterBuy.phase}).`,
      ...base,
    };
  }
  const jokersBeforeBuy = factVal(stateAfterSell.observed.jokers);
  const jokersAfterBuy = factVal(stateAfterBuy.observed.jokers);
  const shopAfterBuy = factVal(stateAfterBuy.observed.shop);
  const moneyAfterSell = factVal(stateAfterSell.observed.money);
  const moneyAfterBuy = factVal(stateAfterBuy.observed.money);
  if (!jokersBeforeBuy || !jokersAfterBuy || !shopAfterBuy || moneyAfterSell === undefined || moneyAfterBuy === undefined) {
    return {
      ok: false,
      code: 'incomplete_state',
      reason: 'Estado incompleto tras la compra para confirmar inventario, oferta y saldo.',
      ...base,
    };
  }
  if (jokersAfterBuy.some(j => j.instanceId === sellInstanceId)) {
    return {
      ok: false,
      code: 'sold_joker_still_present',
      reason: `El comodín vendido (${sellInstanceId}) sigue presente tras la compra.`,
      ...base,
    };
  }
  const expectedCat = normalizeCanonicalJokerId(boughtCatalogId);
  const beforeIds = new Set(jokersBeforeBuy.map(j => j.instanceId));
  const addedMatching = jokersAfterBuy.filter(
    j => !beforeIds.has(j.instanceId) && normalizeCanonicalJokerId(j.catalogId) === expectedCat,
  );
  const countBefore = jokersBeforeBuy.filter(j => normalizeCanonicalJokerId(j.catalogId) === expectedCat).length;
  const countAfter = jokersAfterBuy.filter(j => normalizeCanonicalJokerId(j.catalogId) === expectedCat).length;
  if (addedMatching.length !== 1 || countAfter !== countBefore + 1) {
    return {
      ok: false,
      code: 'bought_joker_missing',
      reason: `No se confirmó una nueva instancia de ${boughtCatalogId} (añadidas=${addedMatching.length}, conteo ${countBefore} -> ${countAfter}).`,
      ...base,
    };
  }
  if (shopAfterBuy.cardOffers.some(o => o.offerId === buyOfferId)) {
    return {
      ok: false,
      code: 'offer_still_present',
      reason: `La oferta comprada (${buyOfferId}) sigue visible en tienda tras la compra.`,
      ...base,
      acquiredInstanceId: addedMatching[0]!.instanceId,
    };
  }
  const expectedMoneyAfterBuy = moneyAfterSell - buyPrice;
  if (moneyAfterBuy !== expectedMoneyAfterBuy) {
    return {
      ok: false,
      code: 'money_mismatch',
      reason: `Saldo posterior divergente: esperado $${expectedMoneyAfterBuy} ($${moneyAfterSell} - $${buyPrice}), observado $${moneyAfterBuy}.`,
      ...base,
      acquiredInstanceId: addedMatching[0]!.instanceId,
      expectedMoneyAfterBuy,
      actualMoneyAfterBuy: moneyAfterBuy,
    };
  }
  return {
    ok: true,
    ...base,
    acquiredInstanceId: addedMatching[0]!.instanceId,
    expectedMoneyAfterBuy,
    actualMoneyAfterBuy: moneyAfterBuy,
  };
}

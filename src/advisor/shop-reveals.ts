import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {creditLimit} from '../rules/economic-jokers.js';
import {applyPackAction,packDrawsHand} from '../rules/pack-shop.js';
import {observedRerollQuote} from '../rules/reroll-quote.js';
import type {Fact, GameStateV02} from '../state/model.js';

export {projectShopConsumable, projectShopConsumablePurchase} from '../rules/shop-consumable.js';
export type {ShopConsumableProjection} from '../rules/shop-consumable.js';

export interface ShopRevealOptions {
  minimumReserve?: number;
}

export type ShopRevealStatus = 'affordable' | 'unaffordable' | 'unknown' | 'unsupported';

export interface ShopReveal {
  id: string;
  kind: 'reroll' | 'pack';
  offerId?: string;
  title: string;
  status: ShopRevealStatus;
  price: number | null;
  moneyBefore: number | null;
  moneyAfter: number | null;
  reserve: number | null;
  budget: number | null;
  withinReserve: boolean | null;
  /** The present payment preserves the reserve. Future outcomes are unscored. */
  conditional: boolean;
  reason: string;
  nextObservation: string;
}

type Booster = typeof BOOSTER_CATALOG[number];
type RevealInfo = Pick<ShopReveal, 'id' | 'kind' | 'offerId' | 'title' | 'nextObservation'>;
type Payment = Pick<ShopReveal, 'status' | 'moneyAfter' | 'reason'>;

function value<T>(fact: Fact<T> | undefined): T | undefined {
  return fact?.status === 'known' ? fact.value : undefined;
}

function reserveFor(state: GameStateV02, money: number | null, explicit?: number): number | null {
  if (explicit !== undefined) return Number.isSafeInteger(explicit) && explicit >= 0 ? explicit : null;
  const deck = deckDefinition(value(state.observed.deckId) ?? '');
  if (!deck) return null;
  if (!deck.income.interest) return 0;
  const vouchers = value(state.observed.outOfScope)?.vouchers;
  if (money === null || !vouchers) return null;
  const currentInterestCapital = 5 * Math.max(0, Math.floor(money / 5));
  return Math.min(currentInterestCapital, 5 * interestCap(vouchers));
}

function payment(state: GameStateV02, price: number | null, money: number | null): Payment {
  if (price === null) return {status: 'unknown', moneyAfter: null, reason: 'Falta el precio actual.'};
  if (money === null) return {status: 'unknown', moneyAfter: null, reason: 'Falta el saldo antes de gastar.'};
  const after = money - price;
  if (!Number.isSafeInteger(after)) {
    return {status: 'unsupported', moneyAfter: null, reason: 'El saldo resultante supera el rango admitido.'};
  }
  // The game allows a free reroll/pack even if the balance is already negative.
  if (price !== 0 && after < 0) {
    if (state.observed.jokers.status !== 'known') {
      return {status: 'unknown', moneyAfter: null, reason: 'Falta el inventario para comprobar el crédito disponible.'};
    }
    if (after < -creditLimit(state)) {
      return {status: 'unaffordable', moneyAfter: null, reason: 'Saldo y crédito insuficientes.'};
    }
  }
  return {status: 'affordable', moneyAfter: after, reason: ''};
}

function reveal(info: RevealInfo, charge: Payment, price: number | null, moneyBefore: number | null, reserve: number | null): ShopReveal {
  const budget = reserve === null || moneyBefore === null ? null : Math.max(0, moneyBefore - reserve);
  const withinReserve = charge.moneyAfter === null || reserve === null ? null : charge.moneyAfter >= reserve;
  let reason = charge.reason;
  if (charge.status === 'affordable' && withinReserve === null) {
    reason += ' Faltan datos para fijar la reserva.';
  } else if (withinReserve === false) {
    reason += ` El saldo quedaría por debajo de la reserva de $${reserve}.`;
  }
  return {
    ...info, ...charge, reason, price, moneyBefore, reserve, budget, withinReserve,
    conditional: charge.status === 'affordable' && withinReserve === true,
  };
}

function observePack(pack: Booster | undefined): string {
  if (!pack) return 'Registra la identidad del sobre.';
  if (pack.family === 'standard') return `Después de abrirlo, registra sus ${pack.offered} naipes visibles y confirma los que elegiste.`;
  if (pack.family === 'spectral') return `Después de abrirlo, registra sus ${pack.offered} cartas Espectrales y la mano visible.`;
  const hand = packDrawsHand(pack.family) ? ' y las cartas de la mano del sobre' : '';
  return `Después de abrirlo, registra sus ${pack.offered} opciones visibles${hand} para comparar hasta ${pack.choose} elecciones.`;
}

function packPayment(state: GameStateV02, offerId: string, charge: Payment): Payment {
  if (charge.status !== 'affordable') return charge;
  const opened = applyPackAction(state, {type: 'buy_pack', offerId}, {
    expectedRevision: state.revision, updatedAt: state.updatedAt,
  });
  if (opened.ok || opened.errors.every(error => error.code === 'needs_outcome')) return charge;
  return {
    status: opened.errors.every(error => error.code === 'unknown_data') ? 'unknown' : 'unsupported',
    moneyAfter: null,
    reason: opened.errors.map(error => error.message).join(' '),
  };
}

/** Price and information value only. Neither offers nor pack contents are generated. */
export function inspectShopReveals(state: GameStateV02, options: ShopRevealOptions = {}): ShopReveal[] {
  if (state.phase !== 'shop') return [];
  const shop = value(state.observed.shop);
  const before = value(state.observed.money) ?? null;
  const reserve = reserveFor(state, before, options.minimumReserve);
  const rerollPrice = observedRerollQuote(state);
  const reroll = payment(state, rerollPrice, before);
  if (reroll.status === 'affordable') {
    reroll.reason = 'Renueva las cartas actuales y conserva los sobres y el vale. La calidad de las nuevas ofertas queda abierta.';
  }
  const choices = [reveal({
    id: 'reroll', kind: 'reroll', title: 'Renovar ofertas',
    nextObservation: 'Después de renovar, registra las cartas nuevas, el saldo y el próximo precio visible.',
  }, reroll, rerollPrice, before, reserve)];

  for (const offer of shop?.packOffers ?? []) {
    const pack = BOOSTER_CATALOG.find(entry => entry.id === offer.catalogId);
    const price = value(offer.price) ?? null;
    const charge: Payment = pack
      ? packPayment(state, offer.offerId, payment(state, price, before))
      : {status: 'unsupported', moneyAfter: null, reason: 'El tipo de sobre queda fuera de la apertura y comparación implementadas.'};
    if (charge.status === 'affordable') {
      charge.reason = price === 0
        ? 'Cuesta $0 y siempre puedes omitirlo gratis si su contenido no te ayuda.'
        : 'El precio paga el acceso a las cartas del sobre. El contenido y su aporte a la partida todavía se desconocen.';
    }
    choices.push(reveal({
      id: 'pack:' + offer.offerId, offerId: offer.offerId, kind: 'pack',
      title: pack?.name ?? offer.catalogId, nextObservation: observePack(pack),
    }, charge, price, before, reserve));
  }
  return choices;
}

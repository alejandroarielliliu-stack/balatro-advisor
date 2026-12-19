import assert from 'node:assert/strict';
import test from 'node:test';
import { assessRunWithShopPlans } from '../src/advisor/run-diagnosis.js';
import { blindRequirement } from '../src/catalog/blinds.js';
import { cardChips, standardDeck } from '../src/catalog/initial.js';
import type { Card } from '../src/catalog/initial.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { createNewRun } from '../src/run/start.js';
import type { CurrentShopOffer, GameStateV02 } from '../src/state/model.js';
import { known, success } from './helpers.js';

const updatedAt = '2026-11-29T12:00:00Z';

function offer(catalogId: string, price: number): CurrentShopOffer {
  return {
    offerId: catalogId, catalogId, label: catalogId, kind: 'joker', price: known(price),
    edition: known('base'), stickers: known([]),
  };
}

function shop(
  cards: Card[], money: number,
  { ante = 1, kind = 'big', boss = 'none', stakeId = 'white' }: {
    ante?: number; kind?: 'big' | 'boss'; boss?: string; stakeId?: 'black' | 'white';
  } = {},
): GameStateV02 {
  const newRun = success(createNewRun({ runId: 'shop-plan-ranking', deckId: 'red', stakeId, profileConfirmed: true, updatedAt }));
  const origin = known({ ante, kind: kind === 'boss' ? 'big' as const : 'small' as const });
  const requirement = blindRequirement(ante, kind, boss, 'red', stakeId);
  assert.ok(requirement.ok);
  const next = { ante, kind, bossId: known(boss), target: known(requirement.target), reward: known(requirement.reward) };
  return {
    ...newRun, phase: 'shop', phaseData: { origin },
    observed: {
      ...newRun.observed, lastCleared: origin, deck: known({ cards }), money: known(money),
      nextBlind: known(next), ...(kind === 'boss' ? { visibleBoss: known(next) } : {}),
      shop: known({ shopId: 'ranking-shop', cardOffers: [], voucherOffers: [], packOffers: [], ignoredOtherOffers: [] }),
    },
  };
}

function stock(state: GameStateV02, ...offers: CurrentShopOffer[]): void {
  assert.ok(state.observed.shop.status === 'known');
  state.observed.shop.value.cardOffers = offers;
}

function highCard(rank: Card['rank'], suit: Card['suit'], points: number): Card {
  const card = standardDeck().find(card => card.rank === rank && card.suit === suit)!;
  return { ...card, extraChips: points - 5 - cardChips(card) };
}

test('ranks selling Credit Card then buying Hanging Chad as the only winning route with a full inventory', () => {
  const queen = standardDeck().find(card => card.rank === 'Q' && card.suit === 'S')!;
  const state = shop(Array.from({ length: 5 }, (_, index) => ({ ...queen, instanceId: 'queen-' + index })), 3,
    { ante: 4, stakeId: 'black' });
  state.observed.jokers = known([
    ...['photograph', 'golden_joker', 'greedy_joker', 'jolly'].map(catalogId => ({
      ...freshJokerInstance(catalogId, catalogId), stickers: known(['eternal']),
    })),
    freshJokerInstance('credit_card', 'credit'),
  ]);
  stock(state, offer('hanging_chad', 4));
  const before = structuredClone(state);

  const result = assessRunWithShopPlans(state);

  assert.equal(result.diagnosis.next?.wins, 0);
  assert.ok(result.shop?.kind === 'plan');
  assert.equal(result.shop.partial, false);
  assert.deepEqual(result.shopComparison?.preferred?.steps, ['Vende Credit Card', 'Compra Hanging Chad']);
  assert.deepEqual(result.shopComparison?.preferred?.balances, [3, 4, 0]);
  assert.equal(result.shopComparison?.preferred?.next.wins, 32);
  assert.equal(result.shopComparison?.plans.filter(plan => plan.next.wins > 0).length, 1);
  assert.deepEqual(state, before);
});

test('conserves with the same survival margin and a better balance than the available Joker', () => {
  const state = shop([highCard('A', 'S', 1000)], 25);
  stock(state, offer('joker', 2));

  const result = assessRunWithShopPlans(state);

  assert.equal(result.shop?.kind, 'hold');
  assert.ok(result.shopComparison);
  assert.deepEqual(result.shopComparison.preferred?.steps, ['Conserva y sal']);
  assert.equal(result.shopComparison.incomplete, false);
  const preferred = result.shopComparison.preferred;
  const purchase = result.shopComparison.plans.find(plan => plan.steps.length === 1 && plan.steps[0] === 'Compra Joker');
  assert.ok(preferred && purchase);
  assert.equal(preferred.next.wins, 32);
  assert.equal(purchase.next.wins, preferred.next.wins);
  assert.equal(purchase.next.winsWithSpareHand, preferred.next.winsWithSpareHand);
  assert.equal(preferred.balance, 25);
  assert.equal(purchase.balance, 23);
  const roundTrip = result.shopComparison.plans.find(plan => plan.steps.join(',') === 'Compra Joker,Vende Joker');
  assert.equal(roundTrip, undefined, 'strictly dominated money-losing buy->sell round-trips are pruned before simulation');
});

test('equivalent sale and purchase orders count as one finalist', () => {
  const state = shop([highCard('A', 'S', 25)], 7);
  state.observed.jokers = known([freshJokerInstance('credit_card', 'credit')]);
  stock(state, offer('half_joker', 5));

  const result = assessRunWithShopPlans(state);

  assert.equal(result.shop?.kind, 'plan');
  const winningReplacement = result.shopComparison?.plans.filter(plan => plan.balance === 3 && plan.next.wins === 32);
  assert.equal(winningReplacement?.length, 1);
  assert.deepEqual(winningReplacement[0]?.steps, ['Vende Credit Card', 'Compra Half Joker']);
  assert.deepEqual(result.shopComparison?.preferred, winningReplacement[0]);
});

test('marks the comparison incomplete and withholds a winner when the relevant offer has no price', () => {
  const state = shop([highCard('A', 'S', 25)], 7);
  stock(state, { ...offer('half_joker', 5), price: { status: 'unknown', reason: 'Falta el precio visible de Half Joker.' } });

  const result = assessRunWithShopPlans(state);

  assert.equal(result.shop?.kind, 'compare');
  assert.equal(result.shopComparison?.incomplete, true);
  assert.equal(result.shopComparison?.preferred, null);
  assert.ok(result.shopComparison?.pending.some(reason => reason.includes('precio visible de Half Joker')));
});

test('can rank buying Luchador and selling it during The Wall', () => {
  const state = shop([
    highCard('A', 'S', 500), highCard('K', 'H', 500), highCard('9', 'D', 500), highCard('8', 'C', 500),
  ], 10, { ante: 2, kind: 'boss', boss: 'the_wall' });
  stock(state, offer('luchador', 5));

  const result = assessRunWithShopPlans(state);

  assert.equal(result.diagnosis.next?.wins, 0);
  assert.ok(result.shop?.kind === 'plan');
  assert.deepEqual(result.shopComparison?.preferred?.steps, ['Compra Luchador', 'Vende Luchador al entrar al jefe']);
  assert.equal(result.shopComparison?.preferred?.next.wins, 32);
});

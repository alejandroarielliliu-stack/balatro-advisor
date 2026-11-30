import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { enumerateShopSequences } from '../src/advisor/shop-sequences.js';
import type { ShopSequencePlan } from '../src/advisor/shop-sequences.js';
import { applyPackAction } from '../src/rules/pack-shop.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import type { Fact, GameStateV01, GameStateV02 } from '../src/state/model.js';
import { known, success } from './helpers.js';

const missing = { status: 'unknown', reason: 'No observado.' } as const;

function fixture(): GameStateV02 {
  const legacy = JSON.parse(readFileSync('examples/shop-purchase.json', 'utf8')) as GameStateV01;
  const state: GameStateV02 = { ...legacy, schemaVersion: '0.2', phase: 'shop', phaseData: { origin: known({ ante: 1, kind: 'small' }) } };
  fact(state.observed.shop).ignoredOtherOffers = [];
  state.observed.jokerContext = known({
    tags: known([]), consumables: known([]), consumableSlots: known(2),
    freeRerolls: known(0), planetsUsed: known([]), tarotsUsed: known(0),
  });
  return state;
}

function fact<T>(value: Fact<T>): T {
  assert.ok(value.status === 'known', JSON.stringify(value));
  return value.value;
}

function actionIds(plan: Pick<ShopSequencePlan, 'actions'>): string[] {
  return plan.actions.map(action => 'offerId' in action
    ? action.type + ':' + action.offerId
    : 'instanceId' in action ? action.type + ':' + action.instanceId
    : 'entryId' in action ? action.type + ':' + action.entryId : action.type);
}

function requiredPlan<P extends Pick<ShopSequencePlan, 'actions'>>(plans: readonly P[], ...actions: string[]): P {
  const plan = plans.find(plan => actionIds(plan).join(',') === actions.join(','));
  assert.ok(plan, actions.join(' → '));
  return plan;
}

test('recalculates sequential purchases in both orders without mutating the original or its siblings', () => {
  const state = fixture();
  const before = structuredClone(state);
  const report = enumerateShopSequences(state);
  const first = requiredPlan(report.plans, 'buy:o1', 'buy:o2');
  const reverse = requiredPlan(report.plans, 'buy:o2', 'buy:o1');

  assert.deepEqual(report.plans[0]?.actions, []);
  assert.deepEqual(report.plans[0]?.balances, [7]);
  assert.deepEqual(first.balances, [7, 5, 0]);
  assert.deepEqual(reverse.balances, [7, 2, 0]);
  assert.deepEqual(fact(first.state.observed.jokers).map(joker => joker.catalogId), ['joker', 'half_joker']);
  assert.deepEqual(fact(reverse.state.observed.jokers).map(joker => joker.catalogId), ['half_joker', 'joker']);
  assert.equal(first.state.revision, state.revision + 2);
  assert.deepEqual(fact(first.state.observed.shop).cardOffers, []);
  assert.ok(report.plans.every(plan => new Set(actionIds(plan).filter(id => id.startsWith('buy:'))).size === plan.actions.filter(action => action.type === 'buy').length));
  fact(first.state.observed.jokers).pop();
  assert.equal(fact(reverse.state.observed.jokers).length, 2);
  assert.deepEqual(state, before);
});

test('a sale can fund a replacement and free its slot, while Eternal is illegal', () => {
  const state = fixture();
  state.observed.money = known(4);
  const jokers = Array.from({ length: 5 }, (_, index) => freshJokerInstance('joker', 'owned-' + index));
  jokers[4]!.stickers = known(['eternal']);
  state.observed.jokers = known(jokers);
  const { blocked, plans } = enumerateShopSequences(state);
  const direct = requiredPlan(blocked, 'buy:o2');
  const eternal = requiredPlan(blocked, 'sell:owned-4');
  const replacement = requiredPlan(plans, 'sell:owned-0', 'buy:o2');
  const twoSales = requiredPlan(plans, 'sell:owned-0', 'sell:owned-1');

  assert.equal(direct.status, 'illegal');
  assert.equal(direct.errors[0]?.code, 'no_slots');
  assert.equal(eternal.status, 'illegal');
  assert.equal(eternal.errors[0]?.code, 'eternal_joker');
  assert.deepEqual(replacement.balances, [4, 5, 0]);
  assert.deepEqual(twoSales.balances, [4, 5, 6]);
  assert.equal(fact(replacement.state.observed.jokers).length, 5);
  assert.ok(fact(replacement.state.observed.jokers).some(joker => joker.catalogId === 'half_joker'));
});

test('a voucher can reprice the next purchase, with purchase-before-voucher kept separate', () => {
  const state = fixture();
  state.observed.money = known(11);
  fact(state.observed.shop).voucherOffers = [{ offerId: 'discount', catalogId: 'v_clearance_sale', price: known(10) }];
  const report = enumerateShopSequences(state);
  const repriced = requiredPlan(report.plans, 'buy_voucher:discount', 'buy:o1');
  const reverse = requiredPlan(report.blocked, 'buy:o1', 'buy_voucher:discount');

  assert.deepEqual(repriced.balances, [11, 1, 0]);
  assert.equal(reverse.errors[0]?.code, 'insufficient_money');
  assert.equal(fact(fact(state.observed.shop).cardOffers[0]!.price), 2);
});

test('packs and rerolls keep their costs and end the branch at the observation', () => {
  const state = fixture();
  state.observed.money = known(9);
  fact(state.observed.shop).packOffers = [{ offerId: 'pack', catalogId: 'buffoon-normal', price: known(4) }];
  fact(state.observed.jokerContext!).visibleRerollCost = known(5);
  const report = enumerateShopSequences(state);
  const pack = requiredPlan(report.observations, 'buy_pack:pack');
  const again = requiredPlan(report.observations, 'reroll');
  const buyThenReveal = requiredPlan(report.observations, 'buy:o1', 'buy_pack:pack');
  const buyThenReroll = requiredPlan(report.observations, 'buy:o1', 'reroll');

  assert.equal(pack.reason, 'pack_contents');
  assert.equal(pack.moneyAfter, 5);
  assert.ok(pack.state.phase === 'open_pack');
  assert.equal(pack.state.phaseData.context?.contents.status, 'unknown');
  assert.equal(again.reason, 'reroll_offers');
  assert.equal(again.moneyAfter, 4);
  assert.equal(again.state.observed.shop.status, 'unknown');
  assert.deepEqual(buyThenReveal.balances, [9, 7, 3]);
  assert.deepEqual(buyThenReroll.balances, [9, 7, 2]);
  assert.ok(report.plans.every(plan => plan.actions.every(action => action.type !== 'reroll' && action.type !== 'buy_pack')));
  assert.ok(report.observations.every(plan => plan.actions.slice(0, -1).every(action => action.type !== 'reroll' && action.type !== 'buy_pack')));
});

test('an observed pack can be skipped, or a slot can be freed before selecting an observed Joker', () => {
  const state = fixture();
  state.observed.jokers = known(Array.from({ length: 5 }, (_, index) => freshJokerInstance('joker', 'owned-' + index)));
  fact(state.observed.shop).packOffers = [{ offerId: 'pack', catalogId: 'buffoon-normal', price: known(4) }];
  const open = requiredPlan(enumerateShopSequences(state).observations, 'buy_pack:pack').state;
  const observed = success(applyPackAction(open, {
    type: 'observe_pack', contents: [
      { entryId: 'half', kind: 'joker', joker: freshJokerInstance('half_joker', 'from-pack') },
      { entryId: 'joker', kind: 'joker', joker: freshJokerInstance('joker', 'also-from-pack') },
    ],
  }, { expectedRevision: open.revision, updatedAt: open.updatedAt })).state;
  const report = enumerateShopSequences(observed);
  const skip = requiredPlan(report.plans, 'skip_open_pack');
  const direct = requiredPlan(report.blocked, 'choose_pack_item:half');
  const replace = requiredPlan(report.plans, 'sell_pack_joker:owned-0', 'choose_pack_item:half');

  assert.equal(skip.state.phase, 'shop');
  assert.equal(direct.errors[0]?.code, 'no_slots');
  assert.equal(replace.state.phase, 'shop');
  assert.deepEqual(replace.balances, [3, 4, 4]);
  assert.ok(fact(replace.state.observed.jokers).some(joker => joker.instanceId === 'from-pack'));
});

test('owned Hermit before a purchase changes the immediate income', () => {
  const state = fixture();
  fact(state.observed.jokerContext!).consumables = known([
    { instanceId: 'hermit', catalogId: 'c_hermit', kind: 'tarot', sellValue: 1, edition: 'base' },
  ]);
  const report = enumerateShopSequences(state);
  assert.deepEqual(requiredPlan(report.plans, 'use_tarot:hermit', 'buy:o2').balances, [7, 14, 9]);
  assert.deepEqual(requiredPlan(report.plans, 'buy:o2', 'use_tarot:hermit').balances, [7, 2, 4]);
  assert.deepEqual(requiredPlan(report.plans, 'sell_consumable:hermit', 'buy:o2').balances, [7, 8, 3]);
});

test('the same Planet levels its hand in either order and grows an already acquired Constellation', () => {
  const state = fixture();
  state.observed.money = known(9);
  const shop = fact(state.observed.shop);
  shop.cardOffers = [
    { ...shop.cardOffers[0]!, offerId: 'constellation', catalogId: 'constellation', price: known(6) },
    { ...shop.cardOffers[1]!, offerId: 'mercury', catalogId: 'c_mercury', kind: 'unsupported', price: known(3) },
  ];
  const report = enumerateShopSequences(state);
  const first = requiredPlan(report.plans, 'buy:constellation', 'buy_use_consumable:mercury');
  const reverse = requiredPlan(report.plans, 'buy_use_consumable:mercury', 'buy:constellation');
  const firstBases = fact(first.state.observed.handBases);
  const otherBases = fact(reverse.state.observed.handBases);

  assert.deepEqual(first.balances, [9, 3, 0]);
  assert.deepEqual(reverse.balances, [9, 6, 0]);
  assert.ok('values' in firstBases && 'values' in otherBases);
  assert.deepEqual(fact(firstBases.values.pair), { level: 2, chips: 25, mult: 3 });
  assert.deepEqual(fact(otherBases.values.pair), fact(firstBases.values.pair));
  assert.equal(fact(fact(first.state.observed.jokers)[0]!.counters.x100!), 110);
  assert.equal(fact(fact(reverse.state.observed.jokers)[0]!.counters.x100!), 100);
});

test('a visible Planet can be bought into inventory and its actual use is a separate operation', () => {
  const state = fixture();
  const shop = fact(state.observed.shop);
  shop.cardOffers = [{ ...shop.cardOffers[0]!, offerId: 'mercury', catalogId: 'c_mercury', kind: 'unsupported', price: known(3) }];
  const report = enumerateShopSequences(state);
  const stored = requiredPlan(report.plans, 'buy_consumable:mercury');
  const direct = requiredPlan(report.plans, 'buy_use_consumable:mercury');
  const item = fact(fact(stored.state.observed.jokerContext!).consumables!)[0];
  assert.ok(item);
  assert.equal(item.catalogId, 'c_mercury');
  assert.deepEqual(stored.state.observed.handBases, state.observed.handBases);
  assert.deepEqual(stored.balances, [7, 4]);

  const used = requiredPlan(report.plans, 'buy_consumable:mercury', 'use_consumable:' + item.instanceId);
  assert.deepEqual(used.state.observed.handBases, direct.state.observed.handBases);
  assert.deepEqual(used.balances, [7, 4, 4]);
  assert.deepEqual(fact(fact(used.state.observed.jokerContext!).consumables!), []);
});

test('distinguishes unknown observations and strict evidence from illegal purchases', () => {
  const state = fixture();
  fact(state.observed.shop).cardOffers[0]!.price = missing;
  fact(state.observed.shop).ignoredOtherOffers = ['Oferta ilegible'];
  const report = enumerateShopSequences(state);
  const unknown = requiredPlan(report.blocked, 'buy:o1');
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.errors[0]?.code, 'unknown_data');
  assert.equal(report.blocked[0]?.errors[0]?.code, 'incomplete_offers');
  assert.deepEqual(requiredPlan(report.plans, 'buy:o2').balances, [7, 2]);

  const strict = enumerateShopSequences(state, { requireObserved: true });
  assert.equal(strict.plans.length, 1);
  assert.equal(requiredPlan(strict.blocked, 'buy:o2').errors[0]?.code, 'pending_rule');
});

test('an explicit budget reports truncation and preserves direct plans first', () => {
  const state = fixture();
  const report = enumerateShopSequences(state, { maxAttempts: 2 });
  assert.equal(report.truncated, true);
  assert.deepEqual(report.plans.map(actionIds), [[], ['buy:o1'], ['buy:o2']]);
});

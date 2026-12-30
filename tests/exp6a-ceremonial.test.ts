import assert from 'node:assert/strict';
import test from 'node:test';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { extractStrategicFeatures } from '../src/advisor/strategic-features.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { createNewRun } from '../src/run/start.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { known, success } from './helpers.js';

function mkShopState({
  ante = 2,
  money = 20,
  owned = [] as JokerInstance[],
  offers = [] as Array<{ id: string; catalogId: string; price: number }>,
} = {}): GameStateV02 {
  const s = success(createNewRun({
    runId: 'exp6a-ceremonial-test',
    deckId: 'blue',
    profileConfirmed: true,
    updatedAt: '2026-12-29T12:00:00Z',
  })) as GameStateV02;
  s.phase = 'shop';
  s.phaseData = {
    origin: known({ ante, kind: 'small' }),
    enteredFrom: known('cash_out'),
    rerollsUsed: known(0),
  } as GameStateV02['phaseData'];
  s.observed.money = known(money);
  s.observed.nextBlind = known({ ante, kind: 'big', targetChips: known(1200) }) as GameStateV02['observed']['nextBlind'];
  s.observed.jokers = known(owned);
  s.observed.resources.jokerSlots = known(5);
  s.observed.jokerContext = known({
    consumables: known([]),
    consumableSlots: known(2),
    tarotsUsed: known(0),
    planetsUsed: known([]),
    visibleRerollCost: known(5),
  });
  s.observed.shop = known({
    shopId: 'shop-exp6a',
    ignoredOtherOffers: [],
    cardOffers: offers.map(o => ({
      offerId: o.id,
      catalogId: o.catalogId,
      label: o.catalogId,
      kind: 'joker' as const,
      price: known(o.price),
      edition: known('base' as const),
      stickers: known([]),
    })),
    voucherOffers: [],
    packOffers: [],
  });
  return s;
}

test('Exp 6A: buying ceremonial without feeder discounts addsScalingPotential from 0.8 to 0.15 under shop2B', () => {
  const s = mkShopState({
    ante: 2,
    owned: [freshJokerInstance('joker', 'jk-1')],
    offers: [{ id: 'offer-dag', catalogId: 'ceremonial', price: 6 }],
  });
  const cand = generateShopCandidates(s).find(c => c.action.kind === 'buy_joker' && c.boughtJokerCatalogId === 'ceremonial');
  assert.ok(cand, 'expected buy_joker candidate for ceremonial');

  const f2b = extractStrategicFeatures(s, cand, { shop2B: true });
  assert.equal(f2b.values.addsScalingPotential, 0.15);

  const fLegacy = extractStrategicFeatures(s, cand, { shop2B: false, shopCal2B: false });
  assert.equal(fLegacy.values.addsScalingPotential, 0.8);
});

test('Exp 6A: buying ceremonial with riff_raff, egg, or gift preserves full 0.8 credit', () => {
  for (const feeder of ['riff_raff', 'egg', 'gift'] as const) {
    const s = mkShopState({
      ante: 2,
      owned: [freshJokerInstance(feeder, `fd-${feeder}`)],
      offers: [{ id: 'offer-dag', catalogId: 'ceremonial', price: 6 }],
    });
    const cand = generateShopCandidates(s).find(c => c.action.kind === 'buy_joker' && c.boughtJokerCatalogId === 'ceremonial');
    assert.ok(cand, `expected buy_joker candidate with feeder ${feeder}`);
    const f = extractStrategicFeatures(s, cand, { shop2B: true });
    assert.equal(f.values.addsScalingPotential, 0.8, `expected full credit with feeder ${feeder}`);
  }
});

test('Exp 6A: selling owned ceremonial respects known mult >= 12, known mult = 0, and unknown mult (H1)', () => {
  const mkDagger = (multFact: JokerInstance['counters']['mult']): JokerInstance => {
    const d = freshJokerInstance('ceremonial', 'dag-1');
    d.counters.mult = multFact;
    d.sellValue = known(3);
    return d;
  };

  // mult = 16 -> full 0.8 credit (soldScalingVal = 0.8 => addsScalingPotential = -0.8)
  const sScaled = mkShopState({ ante: 3, money: 19, owned: [mkDagger(known(16)), freshJokerInstance('joker', 'jk-1')] });
  const sellScaled = generateShopCandidates(sScaled).find(c => c.action.kind === 'sell_joker' && c.action.sellInstanceId === 'dag-1');
  assert.ok(sellScaled);
  assert.equal(extractStrategicFeatures(sScaled, sellScaled, { shop2B: true }).values.addsScalingPotential, -0.8);

  // mult = 0, no feeder -> discounted 0.15 credit
  const sZero = mkShopState({ ante: 3, money: 19, owned: [mkDagger(known(0)), freshJokerInstance('joker', 'jk-1')] });
  const sellZero = generateShopCandidates(sZero).find(c => c.action.kind === 'sell_joker' && c.action.sellInstanceId === 'dag-1');
  assert.ok(sellZero);
  assert.equal(extractStrategicFeatures(sZero, sellZero, { shop2B: true }).values.addsScalingPotential, -0.15);

  // mult = unknown -> conservative H1 preserves full 0.8 credit
  const sUnk = mkShopState({ ante: 3, money: 19, owned: [mkDagger({ status: 'unknown', reason: 'not_observed' }), freshJokerInstance('joker', 'jk-1')] });
  const sellUnk = generateShopCandidates(sUnk).find(c => c.action.kind === 'sell_joker' && c.action.sellInstanceId === 'dag-1');
  assert.ok(sellUnk);
  assert.equal(extractStrategicFeatures(sUnk, sellUnk, { shop2B: true }).values.addsScalingPotential, -0.8);
});

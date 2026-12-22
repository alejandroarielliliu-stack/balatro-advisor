import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseState } from '../src/state/validation.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { ALL_JOKER_FACTS } from '../src/catalog/all-joker-facts.js';
import { jokerDefinition, standardDeck } from '../src/catalog/initial.js';
import { applyShopAction, shopPurchaseInstanceId } from '../src/rules/shop.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { extractStrategicFeatures } from '../src/advisor/strategic-features.js';
import {
  JOKER_CATALOG_ID_ALIASES,
  normalizeCanonicalJokerId,
  resolvePhaseAConfig,
} from '../src/advisor/shadow22/contract.js';
import { confirmSwapPostBuy } from '../src/advisor/shadow22/actions.js';
import { known, success } from './helpers.js';

function makeJoker(
  catalogId: string,
  opts: {
    instanceId?: string;
    edition?: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative';
    stickers?: ('eternal' | 'perishable' | 'rental')[];
    sellValue?: number;
    counters?: JokerInstance['counters'];
  } = {},
): JokerInstance {
  const def = jokerDefinition(catalogId);
  return {
    instanceId: opts.instanceId ?? `j-${catalogId}`,
    catalogId,
    edition: known(opts.edition ?? 'base'),
    stickers: known(opts.stickers ?? []),
    sellValue: known(opts.sellValue ?? def?.sell ?? 2),
    counters: opts.counters ?? {},
  };
}

function makeShopState(opts: {
  money?: number;
  slots?: number;
  ante?: number;
  nextKind?: 'small' | 'big' | 'boss';
  target?: number;
  jokers?: JokerInstance[];
  vouchersOwned?: string[];
  offers?: { offerId: string; catalogId: string; price: number; edition?: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative' }[];
  voucherOffers?: { offerId: string; catalogId: string; price: number }[];
} = {}): GameStateV02 {
  const s = success(parseState(readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8'))) as GameStateV02;
  const ante = opts.ante ?? 4;
  const nextKind = opts.nextKind ?? 'big';
  s.schemaVersion = '0.2';
  s.phase = 'shop';
  s.phaseData = { origin: known({ ante, kind: nextKind === 'boss' ? 'big' : 'small' }) };
  s.observed.money = known(opts.money ?? 20);
  s.observed.resources.jokerSlots = known(opts.slots ?? 5);
  s.observed.jokers = known(opts.jokers ?? []);
  s.observed.deck = known({ cards: standardDeck() });
  if (opts.vouchersOwned && s.observed.outOfScope.status === 'known') {
    s.observed.outOfScope = known({ ...s.observed.outOfScope.value, vouchers: opts.vouchersOwned });
  }
  s.observed.nextBlind = known({
    ante,
    kind: nextKind,
    bossId: known(nextKind === 'boss' ? 'the_psychic' : 'none'),
    target: known(opts.target ?? 10000),
    reward: known(nextKind === 'boss' ? 5 : 4),
  });
  s.observed.shop = known({
    shopId: 'shop-2b1-test',
    cardOffers: (opts.offers ?? []).map(o => ({
      offerId: o.offerId,
      catalogId: o.catalogId,
      label: o.catalogId,
      kind: 'joker' as const,
      price: known(o.price),
      edition: known(o.edition ?? 'base'),
      stickers: known([]),
    })),
    voucherOffers: (opts.voucherOffers ?? []).map(v => ({
      offerId: v.offerId,
      catalogId: v.catalogId,
      price: known(v.price),
    })),
    packOffers: [],
    ignoredOtherOffers: [],
  });
  return s;
}

test('2B.1 invariante de alias: todos los destinos de JOKER_CATALOG_ID_ALIASES existen en ALL_JOKER_FACTS', () => {
  for (const [alias, canonical] of Object.entries(JOKER_CATALOG_ID_ALIASES)) {
    assert.ok(
      Object.hasOwn(ALL_JOKER_FACTS, canonical),
      `El destino canónico "${canonical}" del alias "${alias}" debe existir en ALL_JOKER_FACTS`,
    );
  }
  assert.equal(normalizeCanonicalJokerId('golden'), 'golden_joker');
  assert.equal(normalizeCanonicalJokerId('j_golden'), 'golden_joker');
  assert.equal(normalizeCanonicalJokerId('golden_joker'), 'golden_joker');
  assert.equal(normalizeCanonicalJokerId('half'), 'half_joker');
  assert.equal(normalizeCanonicalJokerId('j_half'), 'half_joker');
  assert.equal(normalizeCanonicalJokerId('abstract'), 'abstract_joker');
  assert.equal(normalizeCanonicalJokerId('j_abstract'), 'abstract_joker');
  assert.equal(normalizeCanonicalJokerId('spare_trousers'), 'trousers');
  assert.equal(normalizeCanonicalJokerId('canio'), 'caino');

  assert.deepEqual(resolvePhaseAConfig('A2-cal'), {
    arm: 'A2-cal',
    recoverCounters: true,
    structuredSwaps: true,
    shopCal2B: true,
  });
  assert.deepEqual(resolvePhaseAConfig('A2'), {
    arm: 'A2',
    recoverCounters: true,
    structuredSwaps: true,
  });
});

test('2B.1 replacesWeakOrDecaying y conjuntos canónicos: aislados detrás de shopCal2B sin deriva en A2', () => {
  const activeEcons = ['mail', 'business', 'reserved_parking', 'faceless', 'todo_list', 'delayed_grat'] as const;
  for (const econId of activeEcons) {
    const midState = makeShopState({
      ante: 3,
      nextKind: 'boss',
      money: 30,
      slots: 5,
      jokers: [
        makeJoker(econId, { instanceId: 'j-econ' }),
        makeJoker('jolly', { instanceId: 'j-2' }),
        makeJoker('zany', { instanceId: 'j-3' }),
        makeJoker('mad', { instanceId: 'j-4' }),
        makeJoker('sly', { instanceId: 'j-5' }),
      ],
      offers: [{ offerId: 'o-photo', catalogId: 'photograph', price: 5 }],
    });
    const cands = generateShopCandidates(midState, { simulated: false });
    const swapEcon = cands.find(c => c.action.actionId === 'swap_joker:j-econ:o-photo');
    assert.ok(swapEcon, `Falta swap para ${econId}`);

    const fA2 = extractStrategicFeatures(midState, swapEcon, { calibrated: true, mcRegime: true, strictObservedCounters: true });
    const f2B = extractStrategicFeatures(midState, swapEcon, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
    // A2 preserves legacy behavior (1); A2-cal (shopCal2B) fixes active econ early mislabeling (0).
    assert.equal(fA2.values.replacesWeakOrDecaying, 1, `A2 debe permanecer sin deriva para ${econId}`);
    assert.equal(f2B.values.replacesWeakOrDecaying, 0, `2B.1 no debe marcar ${econId} como TIER0 desechable en Ante 3`);

    // On Ante 8 Final Boss shop, active econ IS disposable under 2B.1 (same as ECON_JOKERS).
    const finalBossState = makeShopState({
      ante: 8,
      nextKind: 'boss',
      money: 30,
      slots: 5,
      jokers: [
        makeJoker(econId, { instanceId: 'j-econ' }),
        makeJoker('jolly', { instanceId: 'j-2' }),
        makeJoker('zany', { instanceId: 'j-3' }),
        makeJoker('mad', { instanceId: 'j-4' }),
        makeJoker('sly', { instanceId: 'j-5' }),
      ],
      offers: [{ offerId: 'o-photo', catalogId: 'photograph', price: 5 }],
    });
    const fbSwap = generateShopCandidates(finalBossState, { simulated: false }, { shopCal2B: true })
      .find(c => c.action.actionId === 'swap_joker:j-econ:o-photo')!;
    const fFinal = extractStrategicFeatures(finalBossState, fbSwap, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
    assert.equal(fFinal.values.replacesWeakOrDecaying, 1, `2B.1 debe liberar ${econId} en tienda de Jefe Final Ante 8`);
  }

  // Canonical trousers / caino in sellsScalingOrEcon & proxy scalingCount behind shopCal2B.
  const trousersState = makeShopState({
    money: 12,
    slots: 5,
    jokers: [
      makeJoker('trousers', { instanceId: 'j-tr', sellValue: 3, counters: { mult: known(10) } }),
      makeJoker('caino', { instanceId: 'j-ca', sellValue: 10, counters: { x100: known(200) } }),
    ],
  });
  const cA2 = generateShopCandidates(trousersState, { simulated: false });
  const c2B = generateShopCandidates(trousersState, { simulated: false }, { shopCal2B: true });
  assert.equal(cA2.find(c => c.action.actionId === 'sell_joker:j-tr')?.action.metadata.sellsScalingOrEcon, false);
  assert.equal(c2B.find(c => c.action.actionId === 'sell_joker:j-tr')?.action.metadata.sellsScalingOrEcon, true);
  assert.equal(c2B.find(c => c.action.actionId === 'sell_joker:j-ca')?.action.metadata.sellsScalingOrEcon, true);

  const pA2 = estimatePartialRunScore(trousersState, { calibrated: true, strictObservedCounters: true });
  const p2B = estimatePartialRunScore(trousersState, { calibrated: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(pA2.composition.scalingCount, 0);
  assert.equal(p2B.composition.scalingCount, 2);
});

test('2B.1 matriz de legalidad en candidate-generator: Negative, Credit Card, Eternal y vales sin caída ilegal a h2_observed_partial', () => {
  // (a) Selling Negative at full slots (6/6) to buy a non-Negative joker -> ILLEGAL (must NOT be generated).
  const negToBase = makeShopState({
    money: 20,
    slots: 6,
    jokers: [
      makeJoker('joker', { instanceId: 'j-neg', edition: 'negative', sellValue: 4 }),
      makeJoker('jolly', { instanceId: 'j-2' }),
      makeJoker('zany', { instanceId: 'j-3' }),
      makeJoker('mad', { instanceId: 'j-4' }),
      makeJoker('sly', { instanceId: 'j-5' }),
      makeJoker('clever', { instanceId: 'j-6' }),
    ],
    offers: [{ offerId: 'o-photo', catalogId: 'photograph', price: 5, edition: 'base' }],
  });
  const candsA = generateShopCandidates(negToBase, { simulated: false });
  assert.equal(candsA.some(c => c.action.actionId === 'swap_joker:j-neg:o-photo'), false, '(a) Vender Negative en 6/6 por base debe ser ilegal');
  assert.equal(candsA.some(c => c.action.actionId === 'swap_joker:j-2:o-photo'), true, 'Vender normal en 6/6 por base sigue siendo legal');

  // Even with mismatched observed price (would normally try h2_observed_partial fallback), (a) MUST still be rejected!
  const negToBaseCustomPrice = makeShopState({
    money: 20,
    slots: 6,
    jokers: [
      makeJoker('joker', { instanceId: 'j-neg', edition: 'negative', sellValue: 9 }), // triggers unsupported_price in H2
      makeJoker('jolly', { instanceId: 'j-2' }),
      makeJoker('zany', { instanceId: 'j-3' }),
      makeJoker('mad', { instanceId: 'j-4' }),
      makeJoker('sly', { instanceId: 'j-5' }),
      makeJoker('clever', { instanceId: 'j-6' }),
    ],
    offers: [{ offerId: 'o-photo', catalogId: 'photograph', price: 5, edition: 'base' }],
  });
  assert.equal(
    generateShopCandidates(negToBaseCustomPrice, { simulated: false }).some(c => c.action.actionId === 'swap_joker:j-neg:o-photo'),
    false,
    '(a) Nunca caer a h2_observed_partial para emitir swap ilegal de Negative por base',
  );

  // (b) Selling Negative at full slots (6/6) to buy ANOTHER Negative joker -> LEGAL when affordable, ILLEGAL when unaffordable.
  // Canonical Negative Joker sell value = floor(($2 + $5)/2) = $3; Negative Photograph price = $5 + $5 = $10.
  const negToNegAffordable = makeShopState({
    money: 7, // cannot buy directly ($7 < $10), selling Negative Joker ($3) gives $10 -> $0!
    slots: 6,
    jokers: [
      makeJoker('joker', { instanceId: 'j-neg', edition: 'negative', sellValue: 3 }),
      makeJoker('jolly', { instanceId: 'j-2', sellValue: 1 }),
      makeJoker('zany', { instanceId: 'j-3', sellValue: 2 }),
      makeJoker('mad', { instanceId: 'j-4', sellValue: 2 }),
      makeJoker('sly', { instanceId: 'j-5', sellValue: 1 }),
      makeJoker('clever', { instanceId: 'j-6', sellValue: 2 }),
    ],
    offers: [{ offerId: 'o-neg-photo', catalogId: 'photograph', price: 10, edition: 'negative' }],
  });
  const candsB = generateShopCandidates(negToNegAffordable, { simulated: false });
  const swapNegToNeg = candsB.find(c => c.action.actionId === 'swap_joker:j-neg:o-neg-photo');
  assert.ok(swapNegToNeg, '(b) Vender Negative en 6/6 para costear otro Negative debe ser legal si alcanza saldo');
  assert.equal(swapNegToNeg.action.moneyAfter, 0);
  assert.equal(swapNegToNeg.action.legalBasis, 'h2_projected');
  // Selling jolly ($1) gives $7 < $10 -> must NOT be generated.
  assert.equal(candsB.some(c => c.action.actionId === 'swap_joker:j-2:o-neg-photo'), false);

  // (c) Selling Credit Card recalculates debtFloor with REMAINING jokers.
  const ccSingleIllegal = makeShopState({
    money: -10,
    slots: 5,
    jokers: [
      makeJoker('credit_card', { instanceId: 'j-cc', sellValue: 1 }),
      makeJoker('jolly', { instanceId: 'j-2', sellValue: 2 }),
      makeJoker('zany', { instanceId: 'j-3', sellValue: 2 }),
      makeJoker('mad', { instanceId: 'j-4', sellValue: 2 }),
      makeJoker('sly', { instanceId: 'j-5', sellValue: 1 }),
    ],
    offers: [{ offerId: 'o-photo', catalogId: 'photograph', price: 5 }],
  });
  const candsC1 = generateShopCandidates(ccSingleIllegal, { simulated: false });
  // Selling Credit Card drops debtFloor from -$20 to $0 -> -$10 + $1 - $5 = -$14 < $0 -> ILLEGAL!
  assert.equal(candsC1.some(c => c.action.actionId === 'swap_joker:j-cc:o-photo'), false, '(c) Vender único Credit Card en deuda debe ser ilegal');
  // Selling Jolly keeps Credit Card -> -$10 + $2 - $5 = -$13 >= -$20 -> LEGAL!
  assert.equal(candsC1.some(c => c.action.actionId === 'swap_joker:j-2:o-photo'), true, '(c) Vender otro comodín conservando Credit Card es legal');

  // Two Credit Cards: selling one still leaves -$20 debt room -> -$10 + $1 - $5 = -$14 >= -$20 -> LEGAL!
  const ccDoubleLegal = makeShopState({
    money: -10,
    slots: 5,
    jokers: [
      makeJoker('credit_card', { instanceId: 'j-cc1', sellValue: 1 }),
      makeJoker('credit_card', { instanceId: 'j-cc2', sellValue: 1 }),
      makeJoker('zany', { instanceId: 'j-3', sellValue: 2 }),
      makeJoker('mad', { instanceId: 'j-4', sellValue: 2 }),
      makeJoker('sly', { instanceId: 'j-5', sellValue: 1 }),
    ],
    offers: [{ offerId: 'o-photo', catalogId: 'photograph', price: 5 }],
  });
  assert.equal(
    generateShopCandidates(ccDoubleLegal, { simulated: false }).some(c => c.action.actionId === 'swap_joker:j-cc1:o-photo'),
    true,
    '(c) Con dos Credit Card, vender una conserva -$20 de deuda legal',
  );

  // Vouchers: already-owned and missing-prerequisite vouchers MUST be omitted (never h2_observed_partial),
  // while valid unimplemented vouchers (e.g. v_hieroglyph) stay allowed as h2_observed_partial.
  const voucherState = makeShopState({
    money: 30,
    vouchersOwned: ['v_seed_money'],
    voucherOffers: [
      { offerId: 'v-dup', catalogId: 'v_seed_money', price: 10 },     // already owned -> ILLEGAL
      { offerId: 'v-tier2', catalogId: 'v_nacho_tong', price: 10 },   // missing v_grabber -> ILLEGAL
      { offerId: 'v-ok', catalogId: 'v_money_tree', price: 10 },      // has v_seed_money -> LEGAL (h2_projected)
      { offerId: 'v-hiero', catalogId: 'v_hieroglyph', price: 10 },   // valid unimplemented -> LEGAL (h2_observed_partial)
    ],
  });
  const vCands = generateShopCandidates(voucherState, { simulated: false });
  assert.equal(vCands.some(c => c.action.actionId === 'buy_voucher:v-dup'), false);
  assert.equal(vCands.some(c => c.action.actionId === 'buy_voucher:v-tier2'), false);
  assert.equal(vCands.find(c => c.action.actionId === 'buy_voucher:v-ok')?.action.legalBasis, 'h2_projected');
  assert.equal(vCands.find(c => c.action.actionId === 'buy_voucher:v-hiero')?.action.legalBasis, 'h2_observed_partial');
});

test('2B.1 confirmSwapPostBuy: verifica ausencia vendido, nueva instancia + conteo con duplicados, oferta y saldo exacto', () => {
  const beforeSell = makeShopState({
    money: 10,
    slots: 5,
    jokers: [
      makeJoker('jolly', { instanceId: 'j-1' }), // already owns one Jolly (tests duplicate handling!)
      makeJoker('zany', { instanceId: 'j-sell' }),
      makeJoker('mad', { instanceId: 'j-3' }),
      makeJoker('sly', { instanceId: 'j-4' }),
      makeJoker('clever', { instanceId: 'j-5' }),
    ],
    offers: [{ offerId: 'o-jolly2', catalogId: 'jolly', price: jokerDefinition('jolly')!.price }],
  });

  const sellRes = applyShopAction(beforeSell, { type: 'sell', instanceId: 'j-sell' }, { expectedRevision: beforeSell.revision, updatedAt: beforeSell.updatedAt });
  assert.equal(sellRes.ok, true);
  const afterSell = sellRes.value.state as GameStateV02;
  const remaining = afterSell.observed.jokers.status === 'known' ? afterSell.observed.jokers.value : [];
  const buyRes = applyShopAction(
    afterSell,
    { type: 'buy', offerId: 'o-jolly2', instanceId: shopPurchaseInstanceId('o-jolly2', remaining) },
    { expectedRevision: afterSell.revision, updatedAt: afterSell.updatedAt },
  );
  assert.equal(buyRes.ok, true);
  const afterBuy = buyRes.value.state as GameStateV02;
  const buyPrice = jokerDefinition('jolly')!.price;

  // 1. Happy path WITH duplicate catalogId ('jolly' count 1 -> 2, new instanceId).
  const ok = confirmSwapPostBuy(afterSell, afterBuy, {
    sellInstanceId: 'j-sell',
    buyOfferId: 'o-jolly2',
    boughtCatalogId: 'jolly',
    buyPrice,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.acquiredInstanceId, 'new:o-jolly2');
  assert.equal(ok.expectedMoneyAfterBuy, ok.actualMoneyAfterBuy);

  // 2. Duplicate trap: buy never actually added the second Jolly (first Jolly still present, count stays 1 -> 1).
  const noAdd = structuredClone(afterSell);
  if (noAdd.observed.shop.status === 'known') noAdd.observed.shop.value.cardOffers = [];
  if (noAdd.observed.money.status === 'known') noAdd.observed.money = known(noAdd.observed.money.value - buyPrice);
  const failDup = confirmSwapPostBuy(afterSell, noAdd, {
    sellInstanceId: 'j-sell',
    buyOfferId: 'o-jolly2',
    boughtCatalogId: 'jolly',
    buyPrice,
  });
  assert.equal(failDup.ok, false);
  assert.equal(failDup.code, 'bought_joker_missing');

  // 3. Sold joker still present.
  const soldStill = structuredClone(afterBuy);
  if (soldStill.observed.jokers.status === 'known') soldStill.observed.jokers.value.push(makeJoker('zany', { instanceId: 'j-sell' }));
  assert.equal(
    confirmSwapPostBuy(afterSell, soldStill, { sellInstanceId: 'j-sell', buyOfferId: 'o-jolly2', boughtCatalogId: 'jolly', buyPrice }).code,
    'sold_joker_still_present',
  );

  // 4. Offer still present.
  const offerStill = structuredClone(afterBuy);
  if (offerStill.observed.shop.status === 'known' && afterSell.observed.shop.status === 'known') {
    offerStill.observed.shop.value.cardOffers = structuredClone(afterSell.observed.shop.value.cardOffers);
  }
  assert.equal(
    confirmSwapPostBuy(afterSell, offerStill, { sellInstanceId: 'j-sell', buyOfferId: 'o-jolly2', boughtCatalogId: 'jolly', buyPrice }).code,
    'offer_still_present',
  );

  // 5. Money mismatch.
  const badMoney = structuredClone(afterBuy);
  if (badMoney.observed.money.status === 'known') badMoney.observed.money = known(badMoney.observed.money.value + 1);
  assert.equal(
    confirmSwapPostBuy(afterSell, badMoney, { sellInstanceId: 'j-sell', buyOfferId: 'o-jolly2', boughtCatalogId: 'jolly', buyPrice }).code,
    'money_mismatch',
  );
});

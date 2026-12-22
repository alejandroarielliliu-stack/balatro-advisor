import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseState } from '../src/state/validation.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { jokerDefinition, standardDeck } from '../src/catalog/initial.js';
import { estimateFastBlindMc } from '../src/advisor/fast-blind-mc.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { assessShopShadow } from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import {
  normalizeCanonicalJokerId,
  resolvePhaseAConfig,
} from '../src/advisor/shadow22/contract.js';
import {
  buildPublicCounterObservation,
  reconcilePublicCounters,
} from '../src/advisor/shadow22/public-state.js';
import {
  buildStructuredShopPlan,
  revalidateSwapPostSell,
  validateSwapPreSell,
} from '../src/advisor/shadow22/actions.js';
import { previewSwapSequence } from '../src/advisor/shadow22/transition.js';
import { known, success } from './helpers.js';

const unknown = (reason: string) => ({ status: 'unknown', reason } as const);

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
  target?: number;
  jokers?: JokerInstance[];
  offers?: { offerId: string; catalogId: string; price: number; edition?: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative' }[];
} = {}): GameStateV02 {
  const s = success(parseState(readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8'))) as GameStateV02;
  const ante = opts.ante ?? 4;
  s.schemaVersion = '0.2';
  s.phase = 'shop';
  s.phaseData = { origin: known({ ante, kind: 'small' }) };
  s.observed.money = known(opts.money ?? 20);
  s.observed.resources.jokerSlots = known(opts.slots ?? 5);
  s.observed.jokers = known(opts.jokers ?? []);
  s.observed.deck = known({ cards: standardDeck() });
  s.observed.nextBlind = known({
    ante,
    kind: 'big',
    bossId: known('none'),
    target: known(opts.target ?? 5000),
    reward: known(4),
  });
  s.observed.shop = known({
    shopId: 'shop-phase-a-test',
    cardOffers: (opts.offers ?? []).map(o => ({
      offerId: o.offerId,
      catalogId: o.catalogId,
      label: o.catalogId,
      kind: 'joker' as const,
      price: known(o.price),
      edition: known(o.edition ?? 'base'),
      stickers: known([]),
    })),
    voucherOffers: [],
    packOffers: [],
    ignoredOtherOffers: [],
  });
  return s;
}

test('Fase A contrato: resolvePhaseAConfig aísla A0/A1/A2, fija A0 por defecto y rechaza brazos desconocidos', () => {
  assert.deepEqual(resolvePhaseAConfig(), { arm: 'A0', recoverCounters: false, structuredSwaps: false });
  assert.deepEqual(resolvePhaseAConfig('A0'), { arm: 'A0', recoverCounters: false, structuredSwaps: false });
  assert.deepEqual(resolvePhaseAConfig('A1'), { arm: 'A1', recoverCounters: true, structuredSwaps: false });
  assert.deepEqual(resolvePhaseAConfig('A2'), { arm: 'A2', recoverCounters: true, structuredSwaps: true });
  assert.throws(() => resolvePhaseAConfig('A9' as unknown as 'A0'), /desconocido/i);

  assert.equal(normalizeCanonicalJokerId('spare_trousers'), 'trousers');
  assert.equal(normalizeCanonicalJokerId('j_trousers'), 'trousers');
  assert.equal(normalizeCanonicalJokerId('canio'), 'caino');
  assert.equal(normalizeCanonicalJokerId('seltzer'), 'selzer');
});

test('Fase A public-state: recupera contadores válidos, rechaza fuera de rango, nunca inventa desconocidos ni sobrescribe confirmados', () => {
  const base = makeShopState({
    jokers: [
      makeJoker('hologram', { instanceId: 'j-holo', counters: { x100: unknown('No expuesto') } }),
      makeJoker('runner', { instanceId: 'j-run', counters: { chips: unknown('No expuesto') } }),
      makeJoker('ride_the_bus', { instanceId: 'j-bus', counters: { mult: known(12) } }),
      makeJoker('constellation', { instanceId: 'j-con', counters: { x100: unknown('No expuesto') } }),
    ],
  });
  const frozenBefore = JSON.stringify(base);

  const obsHolo = buildPublicCounterObservation({ instanceId: 'j-holo', catalogId: 'hologram', counterKey: 'x100', value: 225, provenance: 'public_tooltip' });
  const obsRun = buildPublicCounterObservation({ instanceId: 'j-run', catalogId: 'runner', counterKey: 'chips', value: 30, provenance: 'public_tooltip' });
  const obsBusConflict = buildPublicCounterObservation({ instanceId: 'j-bus', catalogId: 'ride_the_bus', counterKey: 'mult', value: 7, provenance: 'public_tooltip' });
  const obsInvalidRange = buildPublicCounterObservation({ instanceId: 'j-holo', catalogId: 'hologram', counterKey: 'x100', value: 80, provenance: 'public_tooltip' });

  assert.equal(obsHolo.ok, true);
  assert.equal(obsRun.ok, true);
  assert.equal(obsBusConflict.ok, true);
  assert.equal(obsInvalidRange.ok, false);

  const { state: after, report } = reconcilePublicCounters(base, [
    obsHolo.ok ? obsHolo.observation : null!,
    obsRun.ok ? obsRun.observation : null!,
    obsBusConflict.ok ? obsBusConflict.observation : null!,
  ]);

  // Input must never be mutated (H1 read-only).
  assert.equal(JSON.stringify(base), frozenBefore);

  const jokers = after.observed.jokers.status === 'known' ? after.observed.jokers.value : [];
  assert.equal(jokers[0]!.counters.x100?.status, 'known');
  assert.equal(jokers[0]!.counters.x100?.status === 'known' ? jokers[0]!.counters.x100.value : null, 225);
  assert.equal(jokers[1]!.counters.chips?.status, 'known');
  assert.equal(jokers[1]!.counters.chips?.status === 'known' ? jokers[1]!.counters.chips.value : null, 30);
  // Confirmed ride_the_bus=12 MUST NOT be overwritten by conflicting tooltip value 7.
  assert.equal(jokers[2]!.counters.mult?.status === 'known' ? jokers[2]!.counters.mult.value : null, 12);
  // Constellation had no observation -> MUST stay unknown (never invented).
  assert.equal(jokers[3]!.counters.x100?.status, 'unknown');

  assert.equal(report.recovered.length, 2);
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0]!.resolution, 'preserved_confirmed');
  assert.deepEqual(report.stillUnknown, ['constellation.x100']);
});

test('Fase A contadores en simulador/proxy + IDs canónicos (trousers/caino/madness) + paridad bit a bit de A0', () => {
  // Canonical 'trousers' with +24 Mult, 'madness' with x2.5, 'popcorn' with unknown mult.
  const stateTrousers = makeShopState({
    target: 999999,
    jokers: [makeJoker('trousers', { counters: { mult: known(24) } })],
  });
  const mcA0 = estimateFastBlindMc(stateTrousers, { samples: 8 });
  const mcA1 = estimateFastBlindMc(stateTrousers, { samples: 8, strictObservedCounters: true });
  assert.equal(mcA0.status, 'estimated');
  assert.equal(mcA1.status, 'estimated');
  // Under A0 ('trousers' missed 'spare_trousers' case), it fell back to default +6 Mult; under A1 it uses +24 Mult!
  assert.ok(mcA1.meanScore > mcA0.meanScore * 2.5, `trousers +24 en A1 (${mcA1.meanScore}) debe superar con holgura A0 (${mcA0.meanScore})`);

  const proxyA0 = estimatePartialRunScore(stateTrousers, { calibrated: true });
  const proxyA1 = estimatePartialRunScore(stateTrousers, { calibrated: true, strictObservedCounters: true });
  assert.ok(proxyA1.composition.activeFlatMult >= 24);
  assert.ok(proxyA1.roundScoreEstimate > proxyA0.roundScoreEstimate * 2);

  // Unknown popcorn/ice_cream MUST NOT invent +12 Mult / +60 Chips under strictObservedCounters (A1/A2),
  // while A0 control preserves exact 7f41dd1 behavior.
  const stateUnknownDecaying = makeShopState({
    target: 999999,
    jokers: [
      makeJoker('popcorn', { counters: { mult: unknown('No expuesto') } }),
      makeJoker('ice_cream', { counters: { chips: unknown('No expuesto') } }),
    ],
  });
  const unkMcA0 = estimateFastBlindMc(stateUnknownDecaying, { samples: 8 });
  const unkMcA1 = estimateFastBlindMc(stateUnknownDecaying, { samples: 8, strictObservedCounters: true });
  assert.equal(unkMcA0.status, 'estimated');
  assert.equal(unkMcA1.status, 'estimated');
  assert.ok(unkMcA0.meanScore > unkMcA1.meanScore * 3, 'A1 no debe inventar +12 Mult/+60 Chips para popcorn/ice_cream desconocidos');

  // Strict A0 determinism & zero cross-arm contamination: running A1 must not alter A0.
  const baseA0Before = assessShopShadow(stateTrousers, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true });
  const _runA1 = assessShopShadow(stateTrousers, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true });
  void _runA1;
  const baseA0After = assessShopShadow(stateTrousers, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true });
  assert.deepEqual(
    { action: baseA0After.selectedAction, scores: baseA0After.ranked.map(r => r.score) },
    { action: baseA0Before.selectedAction, scores: baseA0Before.ranked.map(r => r.score) },
  );
});

test('Fase A swaps ejecutables: contrato estructurado, Negativos, Eternos, pérdida de Credit Card, presupuesto y revalidación post-venta', () => {
  const full5 = makeShopState({
    money: 4,
    slots: 5,
    jokers: [
      makeJoker('joker', { instanceId: 'j-1' }),
      makeJoker('jolly', { instanceId: 'j-2' }),
      makeJoker('zany', { instanceId: 'j-3' }),
      makeJoker('mad', { instanceId: 'j-4' }),
      makeJoker('sly', { instanceId: 'j-5' }),
    ],
    offers: [{ offerId: 'offer-photo', catalogId: 'photograph', price: jokerDefinition('photograph')!.price }],
  });

  // 1. Valid swap: $4 + $1 (jolly canonical sell) - $5 (photograph canonical price) = $0, frees slot 4/5 -> 5/5.
  const okSeq = previewSwapSequence(full5, 'j-2', 'offer-photo', 'photograph', { remainingShopSteps: 4 });
  assert.equal(okSeq.ok, true);
  assert.equal(okSeq.preSell.ok, true);
  assert.equal(okSeq.postSell?.ok, true);
  assert.equal(okSeq.finalState?.observed.money.status === 'known' ? okSeq.finalState.observed.money.value : null, 4 + jokerDefinition('jolly')!.sell - jokerDefinition('photograph')!.price);

  // 2. Step budget < 2 MUST block pre-sell to prevent orphan sells on step 10.
  const budgetBlocked = validateSwapPreSell(full5, 'j-2', 'offer-photo', { remainingShopSteps: 1 });
  assert.equal(budgetBlocked.ok, false);
  assert.equal(budgetBlocked.code, 'insufficient_step_budget');

  // 3. Eternal joker MUST NOT be sold.
  const eternalState = structuredClone(full5);
  eternalState.observed.jokers.status === 'known' && (eternalState.observed.jokers.value[1]!.stickers = known(['eternal']));
  const eternalCheck = validateSwapPreSell(eternalState, 'j-2', 'offer-photo');
  assert.equal(eternalCheck.ok, false);
  assert.equal(eternalCheck.code, 'eternal_joker');

  // 4. Selling a NEGATIVE joker drops BOTH occupied and jokerSlots by 1 -> still full (5/5 -> 4/4) -> ILLEGAL!
  const negSellState = makeShopState({
    money: 10,
    slots: 6,
    jokers: [
      makeJoker('joker', { instanceId: 'j-neg', edition: 'negative', sellValue: 3 }),
      makeJoker('jolly', { instanceId: 'j-2', sellValue: 2 }),
      makeJoker('zany', { instanceId: 'j-3', sellValue: 2 }),
      makeJoker('mad', { instanceId: 'j-4', sellValue: 2 }),
      makeJoker('sly', { instanceId: 'j-5', sellValue: 2 }),
      makeJoker('clever', { instanceId: 'j-6', sellValue: 2 }),
    ],
    offers: [{ offerId: 'offer-photo', catalogId: 'photograph', price: 5 }],
  });
  const negSellCheck = validateSwapPreSell(negSellState, 'j-neg', 'offer-photo');
  assert.equal(negSellCheck.ok, false);
  assert.equal(negSellCheck.code, 'no_slots_after_sell');

  // 5. Selling Credit Card loses -$20 debt limit -> buying $6 joker from -$10 + $1 sell = -$9 becomes ILLEGAL!
  const creditLossState = makeShopState({
    money: -10,
    slots: 5,
    jokers: [
      makeJoker('credit_card', { instanceId: 'j-cc', sellValue: 1 }),
      makeJoker('jolly', { instanceId: 'j-2', sellValue: 2 }),
      makeJoker('zany', { instanceId: 'j-3', sellValue: 2 }),
      makeJoker('mad', { instanceId: 'j-4', sellValue: 2 }),
      makeJoker('sly', { instanceId: 'j-5', sellValue: 2 }),
    ],
    offers: [{ offerId: 'offer-photo', catalogId: 'photograph', price: 5 }],
  });
  const creditCheck = validateSwapPreSell(creditLossState, 'j-cc', 'offer-photo');
  assert.equal(creditCheck.ok, false);
  assert.equal(creditCheck.code, 'insufficient_money_after_sell');

  // 6. Post-sell revalidation catches disappeared offer and catalog mismatch cleanly.
  const afterSell = okSeq.afterSellState!;
  const disappeared = structuredClone(afterSell);
  if (disappeared.observed.shop.status === 'known') disappeared.observed.shop.value.cardOffers = [];
  const missCheck = revalidateSwapPostSell(disappeared, 'offer-photo', 'photograph');
  assert.equal(missCheck.ok, false);
  assert.equal(missCheck.code, 'missing_offer');

  const wrongCat = revalidateSwapPostSell(afterSell, 'offer-photo', 'constellation');
  assert.equal(wrongCat.ok, false);
  assert.equal(wrongCat.code, 'catalog_mismatch');

  // 7. Structured plan keeps sellInstanceId and offerId without relying on titles.
  const plan = buildStructuredShopPlan({
    actionId: 'swap_joker:j-2:offer-photo',
    kind: 'swap_joker',
    revealsHiddenInfo: false,
    sellInstanceId: 'j-2',
    offerId: 'offer-photo',
    price: 3,
    moneyAfter: 1,
    interestLost: 0,
    legalBasis: 'h2_projected',
    steps: ['Vende Comodín alegre', 'Compra Fotografía'],
    metadata: { catalogId: 'photograph' },
  }, { soldCatalogId: 'jolly', boughtCatalogId: 'photograph' });
  assert.equal(plan.sellInstanceId, 'j-2');
  assert.equal(plan.offerId, 'offer-photo');
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0]!.kind, 'sell_joker');
  assert.equal(plan.steps[1]!.kind, 'buy_joker');
});

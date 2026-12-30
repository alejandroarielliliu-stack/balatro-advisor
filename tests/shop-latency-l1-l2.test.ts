import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseState } from '../src/state/validation.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { jokerDefinition, standardDeck } from '../src/catalog/initial.js';
import { applyShopAction, shopPurchaseInstanceId } from '../src/rules/shop.js';
import { generateShopCandidates, refreshPackCandidatesEv } from '../src/advisor/candidate-generator.js';
import { assessShopWithSelectiveSim, FAST_MC_SELECTIVE_BUDGET_MS, FAST_MC_SELECTIVE_MAX_CANDIDATES, FAST_MC_SELECTIVE_SAMPLES } from '../src/advisor/selective-sim.js';
import { assessShopShadow } from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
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
  target?: number;
  handSize?: number;
  jokers?: JokerInstance[];
  offers?: { offerId: string; catalogId: string; price: number; edition?: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative' }[];
  packs?: { offerId: string; catalogId: string; label: string; price: number }[];
} = {}): GameStateV02 {
  const s = success(parseState(readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8'))) as GameStateV02;
  const ante = opts.ante ?? 6;
  s.schemaVersion = '0.2';
  s.phase = 'shop';
  s.phaseData = { origin: known({ ante, kind: 'big' }) };
  s.observed.money = known(opts.money ?? 19);
  s.observed.resources.jokerSlots = known(opts.slots ?? 5);
  if (opts.handSize !== undefined) s.observed.resources.handSize = known(opts.handSize);
  s.observed.jokers = known(opts.jokers ?? []);
  s.observed.deck = known({ cards: standardDeck() });
  s.observed.nextBlind = known({
    ante,
    kind: 'boss',
    bossId: known('the_wall'),
    target: known(opts.target ?? 100000),
    reward: known(5),
  });
  s.observed.shop = known({
    shopId: 'shop-l1-l2-test',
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
    packOffers: (opts.packs ?? []).map(p => ({
      offerId: p.offerId,
      catalogId: p.catalogId,
      label: p.label,
      kind: 'pack' as const,
      price: known(p.price),
    })),
    ignoredOtherOffers: [],
  });
  return s;
}

test('L2 equivalencia exacta: swaps y ventas con Campfire coinciden bit a bit con applyShopAction', () => {
  const state = makeShopState({
    money: 19,
    slots: 5,
    handSize: 9, // 8 base + 1 Juggler
    jokers: [
      makeJoker('campfire', { instanceId: 'j-camp', counters: { x100: known(150) } }),
      makeJoker('juggler', { instanceId: 'j-jug' }),
      makeJoker('jolly', { instanceId: 'j-jol' }),
      makeJoker('egg', { instanceId: 'j-egg', sellValue: 4, counters: { extraSell: known(2) } }),
      makeJoker('blue_joker', { instanceId: 'j-blue' }),
    ],
    offers: [
      { offerId: 'o-green', catalogId: 'green_joker', price: jokerDefinition('green_joker')!.price },
      { offerId: 'o-abs', catalogId: 'abstract_joker', price: jokerDefinition('abstract_joker')!.price },
    ],
  });

  const cands = generateShopCandidates(state, { simulated: false });
  const swaps = cands.filter(c => c.action.kind === 'swap_joker');
  const sells = cands.filter(c => c.action.kind === 'sell_joker');
  assert.ok(swaps.length >= 8, `Se esperaban swaps con Campfire, obtenidos=${swaps.length}`);
  assert.ok(sells.length >= 2, `Se esperaban ventas sueltas, obtenidas=${sells.length}`);

  for (const sw of swaps) {
    const owned = state.observed.jokers.status === 'known' ? state.observed.jokers.value : [];
    const remaining = owned.filter(j => j.instanceId !== sw.action.sellInstanceId);
    const ref = applyShopAction(
      state,
      {
        type: 'replace',
        sellInstanceId: sw.action.sellInstanceId!,
        offerId: sw.action.offerId!,
        instanceId: shopPurchaseInstanceId(sw.action.offerId!, remaining),
      },
      { expectedRevision: state.revision, updatedAt: state.updatedAt },
    );
    assert.equal(ref.ok, true, `applyShopAction debe aceptar swap ${sw.action.actionId}`);
    assert.equal(sw.action.legalBasis, 'h2_projected');
    assert.deepEqual(sw.projectedState, ref.value.state, `Divergencia en swap ${sw.action.actionId}`);
    // Verify Campfire x100 bumped 150 -> 175 whenever another joker was sold.
    if (sw.action.sellInstanceId !== 'j-camp') {
      const campAfter = sw.projectedState.observed.jokers.status === 'known'
        ? sw.projectedState.observed.jokers.value.find(j => j.instanceId === 'j-camp')
        : undefined;
      assert.equal(campAfter?.counters.x100?.status === 'known' ? campAfter.counters.x100.value : null, 175);
    }
  }

  for (const sell of sells) {
    const ref = applyShopAction(
      state,
      { type: 'sell', instanceId: sell.action.sellInstanceId! },
      { expectedRevision: state.revision, updatedAt: state.updatedAt },
    );
    assert.equal(ref.ok, true, `applyShopAction debe aceptar venta ${sell.action.actionId}`);
    assert.equal(sell.action.legalBasis, 'h2_projected');
    assert.deepEqual(sell.projectedState, ref.value.state, `Divergencia en sell ${sell.action.actionId}`);
  }
});

test('L2 salvaguarda de hooks propios: diet_cola, credit_card, turtle_bean y negative usan applyShopAction con equivalencia exacta', () => {
  const stateWithSelfHooks = makeShopState({
    money: 14,
    slots: 6, // 5 base + 1 negative
    handSize: 13, // 8 base + 5 turtle_bean
    jokers: [
      makeJoker('campfire', { instanceId: 'j-camp', counters: { x100: known(125) } }),
      makeJoker('diet_cola', { instanceId: 'j-cola' }),
      makeJoker('credit_card', { instanceId: 'j-cc' }),
      makeJoker('turtle_bean', { instanceId: 'j-bean', counters: { hSize: known(5) } }),
      makeJoker('jolly', { instanceId: 'j-neg', edition: 'negative', sellValue: 4 }),
      makeJoker('sly', { instanceId: 'j-sly' }),
    ],
    offers: [
      { offerId: 'o-photo', catalogId: 'photograph', price: jokerDefinition('photograph')!.price },
    ],
  });
  const prevCtx = stateWithSelfHooks.observed.jokerContext;
  stateWithSelfHooks.observed.jokerContext = known({
    ...(prevCtx?.status === 'known' ? prevCtx.value : {}),
    tags: known([]),
  });

  const cands = generateShopCandidates(stateWithSelfHooks, { simulated: false });
  // Selling Diet Cola adds tag_double AND bumps Campfire 125 -> 150 via full applyShopAction.
  const colaSwap = cands.find(c => c.action.actionId === 'swap_joker:j-cola:o-photo');
  assert.ok(colaSwap);
  const owned = stateWithSelfHooks.observed.jokers.status === 'known' ? stateWithSelfHooks.observed.jokers.value : [];
  const refCola = applyShopAction(
    stateWithSelfHooks,
    {
      type: 'replace',
      sellInstanceId: 'j-cola',
      offerId: 'o-photo',
      instanceId: shopPurchaseInstanceId('o-photo', owned.filter(j => j.instanceId !== 'j-cola')),
    },
    { expectedRevision: stateWithSelfHooks.revision, updatedAt: stateWithSelfHooks.updatedAt },
  );
  assert.equal(refCola.ok, true);
  assert.equal(colaSwap.action.legalBasis, 'h2_projected');
  assert.deepEqual(colaSwap.projectedState, refCola.value.state);

  // Selling standalone Diet Cola matches applyShopAction (tag_double + campfire +25).
  const colaSell = cands.find(c => c.action.actionId === 'sell_joker:j-cola');
  assert.ok(colaSell);
  const refColaSell = applyShopAction(
    stateWithSelfHooks,
    { type: 'sell', instanceId: 'j-cola' },
    { expectedRevision: stateWithSelfHooks.revision, updatedAt: stateWithSelfHooks.updatedAt },
  );
  assert.equal(refColaSell.ok, true);
  assert.deepEqual(colaSell.projectedState, refColaSell.value.state);
});

test('L1 refreshPackCandidatesEv: produce resultado idéntico a regenerar todos los candidatos en survival (bwr < 0.65)', () => {
  const state = makeShopState({
    money: 22,
    slots: 5,
    ante: 7,
    target: 150000,
    jokers: [
      makeJoker('campfire', { instanceId: 'j-camp', counters: { x100: known(100) } }),
      makeJoker('jolly', { instanceId: 'j-jol' }),
      makeJoker('sly', { instanceId: 'j-sly' }),
      makeJoker('mad', { instanceId: 'j-mad' }),
      makeJoker('zany', { instanceId: 'j-zan' }),
    ],
    offers: [
      { offerId: 'o-photo', catalogId: 'photograph', price: jokerDefinition('photograph')!.price },
      { offerId: 'o-black', catalogId: 'blackboard', price: jokerDefinition('blackboard')!.price },
    ],
    packs: [
      { offerId: 'p-arc', catalogId: 'arcana-normal', label: 'Arcana Pack', price: 4 },
      { offerId: 'p-cel', catalogId: 'celestial-jumbo', label: 'Jumbo Celestial Pack', price: 6 },
    ],
  });

  const baseCands = generateShopCandidates(state, { simulated: false });
  const survivalCtx = { simulated: true, baseWinRate: 0.125, baseStable: false };
  const refreshed = refreshPackCandidatesEv(state, baseCands, survivalCtx);
  const fullRegen = generateShopCandidates(state, survivalCtx);

  assert.equal(refreshed.length, fullRegen.length);
  for (let i = 0; i < refreshed.length; i++) {
    assert.deepEqual(refreshed[i]!.action, fullRegen[i]!.action);
    assert.deepEqual(refreshed[i]!.packEv, fullRegen[i]!.packEv);
  }

  // Full assessShopWithSelectiveSim must match manual two-pass assessShopShadow with full regen.
  const integrated = assessShopWithSelectiveSim(state, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    selectiveSim: {
      engine: 'fast-mc',
      samples: FAST_MC_SELECTIVE_SAMPLES,
      maxCandidates: FAST_MC_SELECTIVE_MAX_CANDIDATES,
      uncertaintyThreshold: 0,
      budgetMs: FAST_MC_SELECTIVE_BUDGET_MS,
      strictObservedCounters: true,
      now: () => 0,
    },
  });
  assert.ok(integrated.selectiveSim.simByActionId);
  assert.ok((integrated.selectiveSim.baseWinRate ?? 1) < 0.65);

  const manualPass2 = assessShopShadow(state, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    simByActionId: integrated.selectiveSim.simByActionId,
  });
  assert.equal(integrated.selectedAction.actionId, manualPass2.selectedAction.actionId);
  assert.deepEqual(
    integrated.ranked.map(r => [r.candidate.action.actionId, r.score]),
    manualPass2.ranked.map(r => [r.candidate.action.actionId, r.score]),
  );
});

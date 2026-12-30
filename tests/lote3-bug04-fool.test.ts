import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { generateShopCandidates, SHOP_INSTANT_TAROTS } from '../src/advisor/candidate-generator.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { createNewRun } from '../src/run/start.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known, success } from './helpers.js';

const loadSweep = () => import(pathToFileURL(resolve('audit/live-policy/sweep.mjs')).href) as Promise<{
  isDirectlyUsableShopConsumable: (card: unknown, visible: unknown) => boolean;
}>;

const loadSession = () => import(pathToFileURL(resolve('audit/live-policy/session.mjs')).href) as Promise<{
  initialTracker: (runId: string) => { tarotsUsed: number; planetsUsed: string[]; lastTarotPlanet: string | null };
  advanceTracker: (prev: unknown, visible: unknown, decision: unknown) => {
    tarotsUsed: number;
    planetsUsed: string[];
    lastTarotPlanet: string | null;
  };
}>;

const loadConsumables = () => import(pathToFileURL(resolve('audit/live-policy/consumables.mjs')).href) as Promise<{
  planSafeConsumableUse: (visible: unknown, options?: { lastTarotPlanet?: string | null }) => {
    method: string;
    params: { consumable: number };
    reason: string;
  } | null;
}>;

function mkShopStateWithFool(): GameStateV02 {
  const s = success(createNewRun({
    runId: 'lote3-fool-test',
    deckId: 'blue',
    profileConfirmed: true,
    updatedAt: '2026-12-29T12:00:00Z',
  })) as GameStateV02;
  s.phase = 'shop';
  s.observed.money = known(26);
  s.observed.jokers = known([freshJokerInstance('fortune_teller', 'ft-1', 'polychrome')]);
  s.observed.resources.jokerSlots = known(5);
  s.observed.jokerContext = known({
    consumables: known([]),
    consumableSlots: known(2),
    tarotsUsed: known(5),
    planetsUsed: known(['c_pluto']),
    visibleRerollCost: known(6),
  });
  s.observed.shop = known({
    shopId: 'shop-lote3-fool',
    ignoredOtherOffers: [],
    cardOffers: [{
      offerId: 'api-card-178',
      catalogId: 'c_fool',
      label: 'The Fool',
      kind: 'unsupported',
      price: known(3),
      edition: known('base'),
      stickers: known([]),
    }],
    voucherOffers: [],
    packOffers: [],
  });
  return s;
}

test('BUG-04: SHOP_INSTANT_TAROTS excludes c_fool and matches isDirectlyUsableShopConsumable', async () => {
  const { isDirectlyUsableShopConsumable } = await loadSweep();
  assert.equal(SHOP_INSTANT_TAROTS.has('c_fool'), false, 'c_fool must not be in SHOP_INSTANT_TAROTS');

  const eligibleVisible = {
    jokers: {
      limit: 5,
      count: 1,
      cards: [{ id: 1, key: 'j_joker', modifier: { edition: 'NONE' }, state: [] }],
    },
    consumables: { limit: 2, count: 0, cards: [] },
  };
  for (const key of SHOP_INSTANT_TAROTS) {
    assert.equal(
      isDirectlyUsableShopConsumable({ id: 10, set: 'TAROT', key, state: [] }, eligibleVisible),
      true,
      `Every instant tarot in SHOP_INSTANT_TAROTS (${key}) must be accepted by isDirectlyUsableShopConsumable`,
    );
  }
  assert.equal(
    isDirectlyUsableShopConsumable({ id: 99, set: 'TAROT', key: 'c_fool', state: [] }, eligibleVisible),
    false,
    'isDirectlyUsableShopConsumable must reject c_fool',
  );
});

test('BUG-04 (SDZEUPDH #138): generateShopCandidates emits zero buy_use_tarot/buy_consumable candidates for c_fool', () => {
  const s = mkShopStateWithFool();
  const cands = generateShopCandidates(s);
  const foolCands = cands.filter(c => c.action.offerId === 'api-card-178');
  assert.equal(foolCands.length, 0, 'c_fool must not produce buy_use_tarot or buy_consumable shop candidates');
});

test('BUG-04: advanceTracker tracks lastTarotPlanet across use/pack/buy_use, sets c_fool on Fool use, and ignores Spectrals', async () => {
  const { initialTracker, advanceTracker } = await loadSession();
  const t0 = initialTracker('fool-tracker');
  assert.equal(t0.lastTarotPlanet, null);

  // 1) buy({ card, use: true }) planet
  const t1 = advanceTracker(
    t0,
    { state: 'SHOP', shop: { cards: [{ id: 1, set: 'PLANET', key: 'c_pluto' }] } },
    { method: 'buy', params: { card: 0, use: true } },
  );
  assert.equal(t1.lastTarotPlanet, 'c_pluto');
  assert.deepEqual(t1.planetsUsed, ['c_pluto']);

  // 2) pack tarot
  const t2 = advanceTracker(
    t1,
    { state: 'SMODS_BOOSTER_OPENED', pack: { cards: [{ id: 2, set: 'TAROT', key: 'c_hermit' }] } },
    { method: 'pack', params: { card: 0 } },
  );
  assert.equal(t2.lastTarotPlanet, 'c_hermit');
  assert.equal(t2.tarotsUsed, 1);

  // 3) Spectral does NOT overwrite lastTarotPlanet
  const t3 = advanceTracker(
    t2,
    { state: 'SMODS_BOOSTER_OPENED', pack: { cards: [{ id: 3, set: 'SPECTRAL', key: 'c_immolate' }] } },
    { method: 'pack', params: { card: 0 } },
  );
  assert.equal(t3.lastTarotPlanet, 'c_hermit');

  // 4) use c_fool sets lastTarotPlanet = 'c_fool' (prevents consecutive Fool chains)
  const t4 = advanceTracker(
    t3,
    { state: 'SHOP', consumables: { cards: [{ id: 4, set: 'TAROT', key: 'c_fool' }] } },
    { method: 'use', params: { consumable: 0 } },
  );
  assert.equal(t4.lastTarotPlanet, 'c_fool');
  assert.equal(t4.tarotsUsed, 2);

  // 5) use c_temperance resets lastTarotPlanet to 'c_temperance'
  const t5 = advanceTracker(
    t4,
    { state: 'SELECTING_HAND', consumables: { cards: [{ id: 5, set: 'TAROT', key: 'c_temperance' }] } },
    { method: 'use', params: { consumable: 0 } },
  );
  assert.equal(t5.lastTarotPlanet, 'c_temperance');
  assert.equal(t5.tarotsUsed, 3);
});

test('BUG-04: planSafeConsumableUse enforces strict H1 rules for c_fool', async () => {
  const { planSafeConsumableUse } = await loadConsumables();
  const baseVis = (over: Record<string, unknown> = {}) => ({
    state: 'SHOP',
    money: 10,
    jokers: { limit: 5, count: 1, cards: [{ id: 1, key: 'j_joker', modifier: { edition: 'NONE' }, state: [] }] },
    consumables: { limit: 2, count: 1, cards: [{ id: 10, set: 'TAROT', key: 'c_fool', label: 'The Fool', state: [] }] },
    ...over,
  });

  // Never uses c_fool when lastTarotPlanet is omitted, null, c_fool, or unsafe/targeted
  assert.equal(planSafeConsumableUse(baseVis()), null);
  assert.equal(planSafeConsumableUse(baseVis(), { lastTarotPlanet: null }), null);
  assert.equal(planSafeConsumableUse(baseVis(), { lastTarotPlanet: 'c_fool' }), null);
  for (const unsafe of ['c_world', 'c_tower', 'c_death', 'c_justice']) {
    assert.equal(planSafeConsumableUse(baseVis(), { lastTarotPlanet: unsafe }), null, `Must skip unsafe ${unsafe}`);
  }

  // Uses c_fool for safe Planet even at 2/2 full tray and even with v_observatory
  const fullTrayPluto = baseVis({
    used_vouchers: { v_observatory: '' },
    consumables: {
      limit: 2,
      count: 2,
      cards: [
        { id: 10, set: 'TAROT', key: 'c_tower', label: 'The Tower', state: [] },
        { id: 11, set: 'TAROT', key: 'c_fool', label: 'The Fool', state: [] },
      ],
    },
  });
  assert.deepEqual(planSafeConsumableUse(fullTrayPluto, { lastTarotPlanet: 'c_pluto' })?.params, { consumable: 1 });

  // Hermit requires money >= 4; Temperance requires >= 1 joker
  assert.deepEqual(planSafeConsumableUse(baseVis({ money: 10 }), { lastTarotPlanet: 'c_hermit' })?.params, { consumable: 0 });
  assert.equal(planSafeConsumableUse(baseVis({ money: 0 }), { lastTarotPlanet: 'c_hermit' }), null);
  assert.deepEqual(planSafeConsumableUse(baseVis(), { lastTarotPlanet: 'c_temperance' })?.params, { consumable: 0 });
  assert.equal(planSafeConsumableUse(baseVis({ jokers: { limit: 5, count: 0, cards: [] } }), { lastTarotPlanet: 'c_temperance' }), null);

  // Emperor requires free consumable slot
  assert.deepEqual(planSafeConsumableUse(baseVis(), { lastTarotPlanet: 'c_emperor' })?.params, { consumable: 0 });
  assert.equal(
    planSafeConsumableUse(
      baseVis({
        consumables: {
          limit: 2,
          count: 2,
          cards: [
            { id: 10, set: 'TAROT', key: 'c_tower', label: 'The Tower', state: [] },
            { id: 11, set: 'TAROT', key: 'c_fool', label: 'The Fool', state: [] },
          ],
        },
      }),
      { lastTarotPlanet: 'c_emperor' },
    ),
    null,
  );

  // Judgement requires free joker slot; Wheel requires editionless joker
  assert.deepEqual(planSafeConsumableUse(baseVis(), { lastTarotPlanet: 'c_judgement' })?.params, { consumable: 0 });
  assert.equal(
    planSafeConsumableUse(
      baseVis({
        jokers: {
          limit: 1,
          count: 1,
          cards: [{ id: 1, key: 'j_joker', modifier: { edition: 'FOIL' }, state: [] }],
        },
      }),
      { lastTarotPlanet: 'c_judgement' },
    ),
    null,
  );
  assert.deepEqual(planSafeConsumableUse(baseVis(), { lastTarotPlanet: 'c_wheel_of_fortune' })?.params, { consumable: 0 });
  assert.equal(
    planSafeConsumableUse(
      baseVis({
        jokers: {
          limit: 5,
          count: 1,
          cards: [{ id: 1, key: 'j_joker', modifier: { edition: 'FOIL' }, state: [] }],
        },
      }),
      { lastTarotPlanet: 'c_wheel_of_fortune' },
    ),
    null,
  );

  // Perkeo in SHOP keeps last consumable (c_fool)
  assert.equal(
    planSafeConsumableUse(
      baseVis({ jokers: { limit: 5, count: 1, cards: [{ id: 1, key: 'j_perkeo', modifier: {}, state: [] }] } }),
      { lastTarotPlanet: 'c_pluto' },
    ),
    null,
  );

  // Prioritizes owned c_hermit before c_fool so c_fool can copy Hermit afterwards
  const hermitAndFool = baseVis({
    consumables: {
      limit: 2,
      count: 2,
      cards: [
        { id: 10, set: 'TAROT', key: 'c_fool', label: 'The Fool', state: [] },
        { id: 11, set: 'TAROT', key: 'c_hermit', label: 'The Hermit', state: [] },
      ],
    },
  });
  assert.deepEqual(planSafeConsumableUse(hermitAndFool, { lastTarotPlanet: 'c_emperor' })?.params, { consumable: 1 });
});

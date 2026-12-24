import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALL_JOKER_FACTS } from '../src/catalog/all-joker-facts.js';
import { standardDeck } from '../src/catalog/initial.js';
import type { Card, HandId } from '../src/catalog/initial.js';
import { VOUCHER_CATALOG } from '../src/catalog/voucher-catalog.js';
import { parseState } from '../src/state/validation.js';
import type { CurrentShopOffer, GameStateV02, JokerInstance } from '../src/state/model.js';
import type { Consumable } from '../src/rules/full-joker-contract.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { quoteShopPrice } from '../src/rules/shop-pricing.js';
import {
  buildEligibleConsumablePool,
  buildEligibleJokerPool,
  canonicalPublicPoolHash,
  canonicalValueStateHash,
  createPoolStream,
  eligibleBossesForAnte,
  eligibleVouchers,
  hasShowman,
  inShadow22JokerSet,
  isShadow22KnownCanonicalJoker,
  JOKER_ENHANCEMENT_GATES,
  LOCKED_JOKER_IDS,
  normalizeCanonicalConsumableId,
  POOL_RATE_CONSTANTS,
  requireExplicitUnlockProfile,
  sampleJokerEdition,
  sampleNextVoucher,
  samplePackContents,
  sampleShopCardOffers,
  sampleShopPacks,
  sampleUpcomingBoss,
  SHADOW22_ACTIVE_ECON_JOKERS,
  SHADOW22_TARGET_UNLOCK_PROFILE,
  shopCardTypeWeights,
} from '../src/advisor/shadow22/pool.js';
import type { Shadow22PoolContext } from '../src/advisor/shadow22/pool.js';
import {
  applyCanonicalShopConsumable,
  choosePackPickPi0,
  exitShop,
  planJokerOrderCanonical,
  planPreBlindJokerOrderCanonical,
  resolveOpenPackMacroPi0,
} from '../src/advisor/shadow22/transition.js';
import { TIER2_SCALING_JOKERS, TIER3_XMULT_JOKERS } from '../src/advisor/shop-fallback.js';
import { known } from './helpers.js';

interface Shadow22SplitsModule {
  loadShadow22Splits: (path?: string) => {
    version: string;
    integrityHash: string;
    sealPolicy: {
      groupBySeed: boolean;
      trainCalPurePi0Only: boolean;
      valNewSealed: boolean;
      examSealed: boolean;
    };
    splits: {
      train_core: string[];
      train_cal: string[];
      val_new: string[];
    };
    train_core_folds: Record<string, string[]>;
  };
  validateShadow22Splits: (payload: unknown) => { ok: boolean; errors: string[] };
  resolveShadow22Split: (seed: string, payload: unknown) => string | null;
}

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
  return {
    instanceId: opts.instanceId ?? `j-${catalogId}`,
    catalogId,
    edition: known(opts.edition ?? 'base'),
    stickers: known(opts.stickers ?? []),
    sellValue: known(opts.sellValue ?? 2),
    counters: opts.counters ?? {},
  };
}

function makeShopState(opts: {
  runId?: string;
  seed?: string;
  deckId?: 'blue' | 'ghost';
  money?: number;
  ante?: number;
  jokers?: JokerInstance[];
  consumables?: Consumable[];
  vouchersOwned?: string[];
  cardOffers?: CurrentShopOffer[];
  deckCards?: Card[];
  handCounts?: Partial<Record<HandId, number>>;
  handLevels?: Partial<Record<HandId, number>>;
  updatedAt?: string;
} = {}): GameStateV02 {
  const raw = readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8');
  const parsed = parseState(raw);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('Fixture shop-purchase.json inválido');
  const s = structuredClone(parsed.value) as GameStateV02;
  const ante = opts.ante ?? 2;
  s.schemaVersion = '0.2';
  s.phase = 'shop';
  s.phaseData = { origin: known({ ante, kind: 'small' }) };
  s.runId = opts.runId ?? 'pool-test-run';
  if (opts.seed !== undefined) s.seed = opts.seed;
  else delete s.seed;
  s.updatedAt = opts.updatedAt ?? '2026-12-22T00:00:00Z';
  s.observed.deckId = known(opts.deckId ?? 'blue');
  s.observed.stakeId = known('white');
  s.observed.money = known(opts.money ?? 25);
  s.observed.jokers = known(opts.jokers ?? []);
  s.observed.deck = known({ cards: opts.deckCards ?? standardDeck() });
  s.observed.outOfScope = known({
    vouchers: opts.vouchersOwned ?? [],
    consumables: [],
    pendingTags: [],
    otherModifiers: [],
  });
  s.observed.nextBlind = known({
    ante: opts.ante ?? 2,
    kind: 'small',
    target: known(800),
    reward: known(3),
    bossId: known('none'),
  });
  s.observed.shop = known({
    shopId: 'shop-1',
    cardOffers: opts.cardOffers ?? [],
    voucherOffers: [],
    packOffers: [],
    ignoredOtherOffers: [],
  });
  const handCounts: Record<string, ReturnType<typeof known<number>>> = {};
  for (const [hand, cnt] of Object.entries(opts.handCounts ?? {})) {
    if (cnt !== undefined) handCounts[hand] = known(cnt);
  }
  s.observed.jokerContext = known({
    consumables: known(opts.consumables ?? []),
    consumableSlots: known(2),
    tags: known([]),
    handCounts,
  });
  if (opts.handLevels) {
    const values: Partial<Record<HandId, ReturnType<typeof known<{ chips: number; mult: number; level: number }>>>> = {};
    for (const [hand, level] of Object.entries(opts.handLevels)) {
      if (level !== undefined) {
        values[hand as HandId] = known({ chips: 100, mult: 10, level });
      }
    }
    s.observed.handBases = known({ kind: 'custom', values }) as GameStateV02['observed']['handBases'];
  }
  s.assumptions.probes = [];
  s.assumptions.roundPlans = [];
  return s;
}

test('shadow22-splits.json: integrity hash, 5x20 folds, strict disjointness and zero sealed seed leaks', async () => {
  const mod = await import(pathToFileURL(resolve('audit/training/shadow22-splits.mjs')).href) as Shadow22SplitsModule;
  const manifest = mod.loadShadow22Splits();
  const check = mod.validateShadow22Splits(manifest);
  assert.equal(check.ok, true, check.errors.join('; '));
  assert.equal(manifest.version, 'shadow22-splits-1');
  assert.equal(manifest.splits.train_core.length, 100);
  assert.equal(manifest.splits.train_cal.length, 20);
  assert.equal(manifest.splits.val_new.length, 50);
  assert.equal(manifest.sealPolicy.valNewSealed, true);
  assert.equal(manifest.sealPolicy.trainCalPurePi0Only, true);
  assert.equal(manifest.sealPolicy.examSealed, true);

  // Verify 5x20 folds partition train_core exactly.
  const foldAll = Object.values(manifest.train_core_folds).flat();
  assert.equal(Object.keys(manifest.train_core_folds).length, 5);
  assert.equal(foldAll.length, 100);
  assert.equal(new Set(foldAll).size, 100);
  assert.deepEqual([...foldAll].sort(), [...manifest.splits.train_core].sort());

  // Verify strict disjointness against evaluation/seed-splits.json and phase22-train-seeds.json
  // without ever logging raw exam-100 or val_new seeds.
  const baseSplits = JSON.parse(readFileSync(resolve('evaluation/seed-splits.json'), 'utf8')) as {
    splits: Record<string, string[]>;
  };
  const phase22 = JSON.parse(readFileSync(resolve('audit/training/data/phase22-train-seeds.json'), 'utf8')) as {
    ports: Record<string, string[]>;
  };
  const external = new Set<string>([
    ...Object.values(baseSplits.splits).flat(),
    ...Object.values(phase22.ports).flat(),
  ]);
  const allNew = [
    ...manifest.splits.train_core,
    ...manifest.splits.train_cal,
    ...manifest.splits.val_new,
  ];
  assert.equal(new Set(allNew).size, 170);
  for (const seed of allNew) {
    assert.equal(external.has(seed), false, 'Semilla solapada detectada con conjuntos existentes.');
  }

  // Verify validator masks val_new and external seeds in error messages (no raw seed leak).
  const tampered = structuredClone(manifest);
  const leakedSample = baseSplits.splits.exam?.[0] ?? 'EX1A0000';
  const sealedSample = manifest.splits.val_new[0]!;
  tampered.splits.val_new[0] = leakedSample;
  const bad = mod.validateShadow22Splits(tampered);
  assert.equal(bad.ok, false);
  const joinedErrors = bad.errors.join('\n');
  assert.equal(joinedErrors.includes(leakedSample), false, 'El validador no debe filtrar semillas de exam-100 en mensajes.');
  assert.equal(joinedErrors.includes(sealedSample), false, 'El validador no debe filtrar semillas de val_new en mensajes.');
});

test('pool non-duplication without Showman covers owned jokers, owned consumables, visible shop offers, and batches', () => {
  const ownedJokers = [
    makeJoker('j_golden', { instanceId: 'j1' }), // alias -> golden_joker
    makeJoker('spare_trousers', { instanceId: 'j2' }), // alias -> trousers
    makeJoker('joker', { instanceId: 'j3' }),
  ];
  const ownedConsumables: Consumable[] = [
    { instanceId: 'c1', catalogId: 'c_hierophant', kind: 'tarot', edition: 'base', sellValue: 1 }, // alias -> c_heirophant
    { instanceId: 'c2', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1, handId: 'pair' },
    { instanceId: 'c3', catalogId: 'c_wraith', kind: 'spectral', edition: 'base', sellValue: 2 },
  ];
  const visibleOffers: CurrentShopOffer[] = [
    {
      offerId: 'o1',
      kind: 'joker',
      catalogId: 'banner',
      label: 'Banner',
      edition: known('base'),
      stickers: known([]),
      price: known(5),
    },
    {
      offerId: 'o2',
      kind: 'unsupported',
      catalogId: 'c_hermit',
      label: 'The Hermit',
      edition: known('base'),
      stickers: known([]),
      price: known(3),
    },
    {
      offerId: 'o3',
      kind: 'unsupported',
      catalogId: 'c_jupiter',
      label: 'Jupiter',
      edition: known('base'),
      stickers: known([]),
      price: known(3),
    },
  ];
  const state = makeShopState({ jokers: ownedJokers, consumables: ownedConsumables, cardOffers: visibleOffers });
  assert.equal(hasShowman(state), false);

  const fullCtx: Shadow22PoolContext = { unlockProfile: 'full_collection' };

  // Pool-level exclusions
  const commonPool = buildEligibleJokerPool(state, 1, fullCtx);
  const uncommonPool = buildEligibleJokerPool(state, 2, fullCtx);
  assert.equal(commonPool.includes('golden_joker'), false);
  assert.equal(commonPool.includes('joker'), false);
  assert.equal(commonPool.includes('banner'), false);
  assert.equal(uncommonPool.includes('trousers'), false);

  const tarotPool = buildEligibleConsumablePool(state, 'tarot', fullCtx);
  const planetPool = buildEligibleConsumablePool(state, 'planet', fullCtx);
  const spectralPool = buildEligibleConsumablePool(state, 'spectral', fullCtx);
  assert.equal(tarotPool.includes('c_heirophant'), false);
  assert.equal(tarotPool.includes('c_hermit'), false);
  assert.equal(planetPool.includes('c_mercury'), false);
  assert.equal(planetPool.includes('c_jupiter'), false);
  assert.equal(spectralPool.includes('c_wraith'), false);

  // Exclude-visible=false allows visible shop offers (e.g. next shop entry) while still excluding owned items.
  assert.equal(buildEligibleJokerPool(state, 1, fullCtx, { excludeVisibleOffers: false }).includes('banner'), true);
  assert.equal(buildEligibleJokerPool(state, 1, fullCtx, { excludeVisibleOffers: false }).includes('golden_joker'), false);
  assert.equal(buildEligibleConsumablePool(state, 'tarot', fullCtx, { excludeVisibleOffers: false }).includes('c_hermit'), true);
  assert.equal(buildEligibleConsumablePool(state, 'tarot', fullCtx, { excludeVisibleOffers: false }).includes('c_heirophant'), false);

  // Batch sampling never returns owned/visible items or intra-batch duplicates across 60 samples.
  const forbiddenJokers = new Set(['golden_joker', 'trousers', 'joker', 'banner']);
  const forbiddenCons = new Set(['c_heirophant', 'c_hermit', 'c_mercury', 'c_jupiter', 'c_wraith']);
  for (let s = 0; s < 60; s++) {
    const offers = sampleShopCardOffers(state, fullCtx, { count: 4, excludeVisibleOffers: true, sampleIndex: s });
    const seenJ = new Set<string>();
    const seenC = new Set<string>();
    for (const o of offers) {
      if (o.kind === 'joker') {
        assert.equal(forbiddenJokers.has(o.catalogId), false);
        assert.equal(seenJ.has(o.catalogId), false);
        seenJ.add(o.catalogId);
      } else if (o.kind !== 'playing_card') {
        assert.equal(forbiddenCons.has(o.catalogId), false);
        assert.equal(seenC.has(o.catalogId), false);
        seenC.add(o.catalogId);
      }
    }
    for (const packId of ['buffoon-mega', 'arcana-mega', 'celestial-mega', 'spectral-mega'] as const) {
      const entries = samplePackContents(state, packId, fullCtx, { sampleIndex: s });
      const ids = entries.map(e => e.catalogId);
      assert.equal(new Set(ids).size, ids.length, `Duplicado intra-sobre en ${packId}`);
      for (const e of entries) {
        if (e.kind === 'joker') assert.equal(forbiddenJokers.has(e.catalogId), false);
        else if (e.kind !== 'playing_card') assert.equal(forbiddenCons.has(e.catalogId), false);
      }
    }
  }

  // With Showman (`ring_master`), owned and visible jokers/consumables ARE eligible again.
  const showmanState = makeShopState({
    jokers: [...ownedJokers, makeJoker('ring_master', { instanceId: 'j-show' })],
    consumables: ownedConsumables,
    cardOffers: visibleOffers,
  });
  assert.equal(hasShowman(showmanState), true);
  assert.equal(buildEligibleJokerPool(showmanState, 1, fullCtx).includes('golden_joker'), true);
  assert.equal(buildEligibleJokerPool(showmanState, 1, fullCtx).includes('banner'), true);
  assert.equal(buildEligibleConsumablePool(showmanState, 'tarot', fullCtx).includes('c_heirophant'), true);
  assert.equal(buildEligibleConsumablePool(showmanState, 'planet', fullCtx).includes('c_mercury'), true);
});

test('poolRestrictions (7 gates) and unlockProfile (initially_unlocked vs full_collection)', () => {
  const cleanState = makeShopState();

  // Gros Michel vs Cavendish
  assert.equal(buildEligibleJokerPool(cleanState, 1, { unlockProfile: 'full_collection', grosMichelExtinct: false }).includes('gros_michel'), true);
  assert.equal(buildEligibleJokerPool(cleanState, 1, { unlockProfile: 'full_collection', grosMichelExtinct: false }).includes('cavendish'), false);
  assert.equal(buildEligibleJokerPool(cleanState, 1, { unlockProfile: 'full_collection', grosMichelExtinct: true }).includes('gros_michel'), false);
  assert.equal(buildEligibleJokerPool(cleanState, 1, { unlockProfile: 'full_collection', grosMichelExtinct: true }).includes('cavendish'), true);

  // All 5 enhancement-gated jokers excluded on a clean standard deck
  const allFull = [1, 2, 3].flatMap(r => buildEligibleJokerPool(cleanState, r as 1 | 2 | 3, { unlockProfile: 'full_collection' }));
  for (const jokerId of Object.keys(JOKER_ENHANCEMENT_GATES)) {
    assert.equal(allFull.includes(jokerId), false, `${jokerId} no debe ser elegible sin carta mejorada`);
  }

  // Adding each enhancement unlocks ONLY its matching joker in full_collection
  for (const [jokerId, enh] of Object.entries(JOKER_ENHANCEMENT_GATES)) {
    const deck = standardDeck();
    deck[0] = { ...deck[0]!, enhancement: enh };
    const s = makeShopState({ deckCards: deck });
    const eligible = [1, 2, 3].flatMap(r => buildEligibleJokerPool(s, r as 1 | 2 | 3, { unlockProfile: 'full_collection' }));
    assert.equal(eligible.includes(jokerId), true, `${jokerId} debe desbloquearse con carta ${enh}`);
    for (const [otherId] of Object.entries(JOKER_ENHANCEMENT_GATES)) {
      if (otherId !== jokerId) assert.equal(eligible.includes(otherId), false);
    }
  }

  // initially_unlocked profile excludes all 45 locked jokers AND all 16 Tier-2 vouchers
  const allEnhDeck = standardDeck();
  allEnhDeck[0] = { ...allEnhDeck[0]!, enhancement: 'steel' };
  allEnhDeck[1] = { ...allEnhDeck[1]!, enhancement: 'stone' };
  allEnhDeck[2] = { ...allEnhDeck[2]!, enhancement: 'lucky' };
  allEnhDeck[3] = { ...allEnhDeck[3]!, enhancement: 'gold' };
  allEnhDeck[4] = { ...allEnhDeck[4]!, enhancement: 'glass' };
  const richState = makeShopState({
    deckCards: allEnhDeck,
    vouchersOwned: ['v_overstock_norm', 'v_clearance_sale', 'v_hone'],
  });

  const unlockedPool = [1, 2, 3].flatMap(r => buildEligibleJokerPool(richState, r as 1 | 2 | 3, { unlockProfile: 'initially_unlocked' }));
  for (const locked of LOCKED_JOKER_IDS) {
    assert.equal(unlockedPool.includes(locked), false, `Comodín bloqueado ${locked} no debe aparecer en initially_unlocked`);
  }
  assert.equal(unlockedPool.includes('steel_joker'), true);
  assert.equal(unlockedPool.includes('stone'), true);
  assert.equal(unlockedPool.includes('lucky_cat'), true);
  assert.equal(unlockedPool.includes('glass'), false); // glass is also locked!
  assert.equal(unlockedPool.includes('ticket'), false); // golden ticket is also locked!

  const fullVouchers = eligibleVouchers(richState, { unlockProfile: 'full_collection' });
  const initVouchers = eligibleVouchers(richState, { unlockProfile: 'initially_unlocked' });
  assert.equal(fullVouchers.some(v => v.id === 'v_overstock_plus'), true);
  assert.equal(fullVouchers.some(v => v.id === 'v_liquidation'), true);
  assert.equal(initVouchers.every(v => v.requires.length === 0), true);
  assert.equal(VOUCHER_CATALOG.filter(v => v.requires.length === 0).length, 16);
});

test('shop rates, Telescope, Shop 1 Buffoon, secret planets, bosses, and exact quoteShopPrice pricing', () => {
  // Shop card type weights
  const baseState = makeShopState();
  assert.deepEqual(shopCardTypeWeights(baseState), {
    joker: 20, tarot: 4, planet: 4, playing_card: 0, spectral: 0,
  });
  const merchantState = makeShopState({ vouchersOwned: ['v_tarot_merchant', 'v_planet_tycoon', 'v_magic_trick'] });
  assert.deepEqual(shopCardTypeWeights(merchantState), {
    joker: 20, tarot: POOL_RATE_CONSTANTS.tarotRateMerchant, planet: POOL_RATE_CONSTANTS.planetRateTycoon, playing_card: 4, spectral: 0,
  });
  const ghostState = makeShopState({ deckId: 'ghost', vouchersOwned: ['v_tarot_tycoon', 'v_planet_merchant', 'v_illusion'] });
  assert.deepEqual(shopCardTypeWeights(ghostState), {
    joker: 20, tarot: 32, planet: 9.6, playing_card: 4, spectral: 2,
  });

  const fullCtx: Shadow22PoolContext = { unlockProfile: 'full_collection' };
  // Telescope forces most-played hand's planet into slot 0 (with tie-breaking favoring higher hand rank)
  const telescopeState = makeShopState({
    vouchersOwned: ['v_telescope'],
    handCounts: { pair: 4, flush: 4, high_card: 2 },
  });
  for (let i = 0; i < 20; i++) {
    const entries = samplePackContents(telescopeState, 'celestial-normal', fullCtx, { sampleIndex: i });
    assert.equal(entries.length, 3);
    assert.equal(entries[0]?.catalogId, 'c_jupiter'); // Flush beats Pair on 4-4 tie
  }

  // Shop 1 always forces buffoon-normal in slot 0
  for (let i = 0; i < 25; i++) {
    const packs = sampleShopPacks(baseState, { unlockProfile: 'initially_unlocked', shopIndexInRun: 1 }, { sampleIndex: i });
    assert.equal(packs.length, 2);
    assert.equal(packs[0]?.catalogId, 'buffoon-normal');
  }

  // Secret planets gated by handCounts / handLevels / unlockedSecretHands
  assert.equal(buildEligibleConsumablePool(baseState, 'planet', fullCtx).includes('c_planet_x'), false);
  assert.equal(buildEligibleConsumablePool(baseState, 'planet', fullCtx).includes('c_ceres'), false);
  assert.equal(buildEligibleConsumablePool(baseState, 'planet', fullCtx).includes('c_eris'), false);
  const unlockedSecretState = makeShopState({ handCounts: { five_kind: 1 }, handLevels: { flush_house: 2 } });
  const secretPlanets = buildEligibleConsumablePool(unlockedSecretState, 'planet', { unlockProfile: 'full_collection', unlockedSecretHands: ['flush_five'] });
  assert.equal(secretPlanets.includes('c_planet_x'), true);
  assert.equal(secretPlanets.includes('c_ceres'), true);
  assert.equal(secretPlanets.includes('c_eris'), true);

  // Eligible bosses respect minAnte, seenBossIds, and Showdown only at Ante 8
  const a1Bosses = eligibleBossesForAnte(1);
  assert.equal(a1Bosses.every(b => !b.showdown && b.minAnte <= 1), true);
  const a8Bosses = eligibleBossesForAnte(8);
  assert.equal(a8Bosses.length, 5);
  assert.equal(a8Bosses.every(b => b.showdown), true);
  const filteredA8 = eligibleBossesForAnte(8, ['amber_acorn', 'crimson_heart']);
  assert.equal(filteredA8.length, 3);
  assert.equal(filteredA8.some(b => b.id === 'amber_acorn'), false);

  // Astronomer + Clearance Sale + Liquidation + Coupon pricing parity with quoteShopPrice
  const astroState = makeShopState({
    jokers: [makeJoker('astronomer')],
    vouchersOwned: ['v_clearance_sale'],
  });
  const astroPack = sampleShopPacks(astroState, { unlockProfile: 'full_collection', shopIndexInRun: 2 }, { count: 20 });
  for (const p of astroPack) {
    const expected = quoteShopPrice(astroState, { kind: 'pack', catalogId: p.catalogId });
    assert.equal(expected.price.status, 'known');
    assert.equal(p.price, expected.price.value);
    if (p.family === 'celestial') assert.equal(p.price, 0);
  }

  const liqState = makeShopState({ vouchersOwned: ['v_liquidation'] });
  const voucherOffer = sampleNextVoucher(liqState, fullCtx);
  assert.ok(voucherOffer);
  assert.equal(voucherOffer.price, 5); // 50% off $10

  const couponCards = sampleShopCardOffers(liqState, { unlockProfile: 'full_collection', couponActive: true }, { count: 10 });
  for (const offer of couponCards) {
    assert.equal(offer.price, 0);
  }
  const normalCards = sampleShopCardOffers(liqState, fullCtx, { count: 40 });
  for (const offer of normalCards) {
    const q = quoteShopPrice(liqState, {
      kind: offer.kind,
      catalogId: offer.catalogId,
      edition: offer.edition,
      stickers: offer.stickers,
    });
    assert.equal(q.price.status, 'known');
    assert.equal(offer.price, q.price.value);
    if (offer.kind === 'joker') {
      assert.notEqual(offer.edition, 'holo'); // canonical 'holographic' for rules/shop.ts compatibility
      assert.equal(isShadow22KnownCanonicalJoker(offer.catalogId), true);
      assert.doesNotThrow(() => freshJokerInstance(offer.catalogId, `inst:${offer.catalogId}`, offer.edition, liqState));
    }
  }

  // Sampled joker editions use canonical 'holographic' and match Hone/Glow Up scaling.
  const honeState = makeShopState({ vouchersOwned: ['v_glow_up'] });
  const stream = createPoolStream('test', 'ed', 'ed', 0);
  const seenEd = new Set<string>();
  for (let i = 0; i < 2000; i++) seenEd.add(sampleJokerEdition(honeState, stream));
  assert.equal(seenEd.has('holographic'), true);
  assert.equal(seenEd.has('holo'), false);
  assert.equal(seenEd.has('foil'), true);
  assert.equal(seenEd.has('polychrome'), true);

  // Omen Globe enables ordinary spectral cards in Arcana packs; without it only c_soul can be spectral.
  const omenState = makeShopState({ vouchersOwned: ['v_omen_globe'] });
  let sawOmenSpectral = false;
  for (let i = 0; i < 60; i++) {
    const entries = samplePackContents(omenState, 'arcana-mega', fullCtx, { sampleIndex: i });
    if (entries.some(e => e.kind === 'spectral' && e.catalogId !== 'c_soul')) {
      sawOmenSpectral = true;
      break;
    }
  }
  assert.equal(sawOmenSpectral, true, 'Omen Globe debe habilitar cartas espectrales en sobres Arcana');
  for (let i = 0; i < 30; i++) {
    const entries = samplePackContents(baseState, 'arcana-mega', fullCtx, { sampleIndex: i });
    assert.equal(entries.every(e => e.kind === 'tarot' || e.catalogId === 'c_soul'), true);
  }

  // Native 2B.1 canonical catalog helpers absorbed inside shadow22/
  assert.equal(SHADOW22_ACTIVE_ECON_JOKERS.has('golden_joker'), true);
  assert.equal(SHADOW22_ACTIVE_ECON_JOKERS.has('mail'), true);
  assert.equal(inShadow22JokerSet('j_golden', SHADOW22_ACTIVE_ECON_JOKERS), true);
  assert.equal(inShadow22JokerSet('trousers', TIER2_SCALING_JOKERS), true);
  assert.equal(inShadow22JokerSet('caino', TIER3_XMULT_JOKERS), true);
  assert.equal(normalizeCanonicalConsumableId('c_hierophant'), 'c_heirophant');
  assert.equal(Object.keys(ALL_JOKER_FACTS).length, 150);
});

test('H1 purity: determinism, ID/order permutation invariance, and zero secret-seed/FS/Math.random usage', () => {
  const deckA = standardDeck();
  const deckB = [...deckA].reverse().map((c, idx) => ({ ...c, instanceId: `renamed-card-${idx}` }));
  const jokersA = [
    makeJoker('green_joker', { instanceId: 'real-id-1', counters: { greenMult: known(7) } }),
    makeJoker('golden_joker', { instanceId: 'real-id-2', edition: 'holographic' }),
  ];
  const jokersB = [
    makeJoker('j_golden', { instanceId: 'other-id-99', edition: 'holographic' }),
    makeJoker('green_joker', { instanceId: 'other-id-42', counters: { greenMult: known(7) } }),
  ];
  const offersA: CurrentShopOffer[] = [
    { offerId: 'shop-offer-a', kind: 'joker', catalogId: 'j_half', label: 'Half Joker', edition: known('base'), stickers: known([]), price: known(5) },
    { offerId: 'shop-offer-b', kind: 'unsupported', catalogId: 'c_hierophant', label: 'The Hierophant', edition: known('base'), stickers: known([]), price: known(3) },
  ];
  const offersB: CurrentShopOffer[] = [
    { offerId: 'totally-different-2', kind: 'unsupported', catalogId: 'c_heirophant', label: 'El Hierofante', edition: known('base'), stickers: known([]), price: known(3) },
    { offerId: 'totally-different-1', kind: 'joker', catalogId: 'half_joker', label: 'Medio Comodín', edition: known('base'), stickers: known([]), price: known(5) },
  ];

  const stateA = makeShopState({
    runId: 'run-AAA',
    seed: 'SECRET01',
    updatedAt: '2026-01-01T00:00:00Z',
    jokers: jokersA,
    cardOffers: offersA,
    deckCards: deckA,
    handCounts: { pair: 3 },
  });
  const stateB = makeShopState({
    runId: 'run-ZZZ',
    seed: 'DIFFERENT99',
    updatedAt: '2026-12-31T23:59:59Z',
    jokers: jokersB,
    cardOffers: offersB,
    deckCards: deckB,
    handCounts: { pair: 3 },
  });

  const ctx: Shadow22PoolContext = { unlockProfile: 'initially_unlocked', shopIndexInRun: 3, seenBossIds: ['the_hook'] };
  assert.equal(canonicalPublicPoolHash(stateA, ctx), canonicalPublicPoolHash(stateB, ctx));
  assert.deepEqual(
    sampleShopCardOffers(stateA, ctx, { sampleIndex: 7 }),
    sampleShopCardOffers(stateB, ctx, { sampleIndex: 7 }),
  );
  assert.deepEqual(
    sampleShopPacks(stateA, ctx, { sampleIndex: 7 }),
    sampleShopPacks(stateB, ctx, { sampleIndex: 7 }),
  );
  assert.deepEqual(
    samplePackContents(stateA, 'arcana-jumbo', ctx, { sampleIndex: 7 }),
    samplePackContents(stateB, 'arcana-jumbo', ctx, { sampleIndex: 7 }),
  );
  assert.deepEqual(
    sampleNextVoucher(stateA, ctx, { sampleIndex: 7 }),
    sampleNextVoucher(stateB, ctx, { sampleIndex: 7 }),
  );
  assert.deepEqual(
    sampleUpcomingBoss(stateA, 4, ctx, { sampleIndex: 7 }),
    sampleUpcomingBoss(stateB, 4, ctx, { sampleIndex: 7 }),
  );

  // Static H1 purity check on pool.ts source
  const source = readFileSync(resolve('src/advisor/shadow22/pool.ts'), 'utf8');
  assert.equal(/\bMath\.random\b/.test(source), false, 'pool.ts no debe usar Math.random');
  assert.equal(/\bDate\.now\b/.test(source), false, 'pool.ts no debe usar Date.now');
  assert.equal(/\bnode:fs\b|\bnode:crypto\b/.test(source), false, 'pool.ts debe ser puro y apto para navegador/Worker');
  assert.equal(/\bstate\.seed\b|\bstate\.runId\b/.test(source), false, 'pool.ts no debe leer state.seed ni state.runId');
});

test('B9/B10 & B7: explicit unlockProfile guard, canonicalValueStateHash separation, exitShop and open_pack macro', () => {
  const base = makeShopState({
    jokers: [makeJoker('joker', { instanceId: 'j1' }), makeJoker('card_sharp', { instanceId: 'j2' })],
    handLevels: { pair: 3 },
  });
  assert.equal(SHADOW22_TARGET_UNLOCK_PROFILE, 'initially_unlocked');
  // Omitting unlockProfile MUST throw (never silently default to full_collection)
  assert.throws(() => requireExplicitUnlockProfile({} as unknown as Shadow22PoolContext), /unlockProfile explícito/);
  assert.throws(() => buildEligibleJokerPool(base, 1, {} as unknown as Shadow22PoolContext), /unlockProfile explícito/);
  assert.throws(() => eligibleVouchers(base, {} as unknown as Shadow22PoolContext), /unlockProfile explícito/);

  const ctx = { unlockProfile: 'initially_unlocked' as const, remainingShopSteps: 8 };
  // canonicalValueStateHash MUST distinguish joker order, boss, hand levels, offer prices, and remaining shop steps
  const swappedOrder = makeShopState({
    jokers: [makeJoker('card_sharp', { instanceId: 'j99' }), makeJoker('joker', { instanceId: 'j98' })],
    handLevels: { pair: 3 },
  });
  assert.equal(canonicalPublicPoolHash(base, ctx), canonicalPublicPoolHash(swappedOrder, ctx), 'poolHash es invariante al orden');
  assert.notEqual(canonicalValueStateHash(base, ctx), canonicalValueStateHash(swappedOrder, ctx), 'valueHash distingue orden de comodines');

  const diffHandLevel = makeShopState({
    jokers: [makeJoker('joker', { instanceId: 'j1' }), makeJoker('card_sharp', { instanceId: 'j2' })],
    handLevels: { pair: 5 },
  });
  assert.notEqual(canonicalValueStateHash(base, ctx), canonicalValueStateHash(diffHandLevel, ctx), 'valueHash distingue niveles de mano');

  const diffBoss = structuredClone(base);
  diffBoss.observed.visibleBoss = known({ ante: 2, kind: 'boss', bossId: known('the_plant'), target: known(1600), reward: known(5) });
  assert.notEqual(canonicalValueStateHash(base, ctx), canonicalValueStateHash(diffBoss, ctx), 'valueHash distingue jefe visible');

  assert.notEqual(
    canonicalValueStateHash(base, { unlockProfile: 'initially_unlocked', remainingShopSteps: 8 }),
    canonicalValueStateHash(base, { unlockProfile: 'initially_unlocked', remainingShopSteps: 2 }),
    'valueHash distingue presupuesto de pasos en tienda',
  );

  // Invariant to seed, runId, physical IDs
  const clonedMeta = makeShopState({
    runId: 'other-run-id',
    seed: 'OTHERSEED',
    jokers: [makeJoker('joker', { instanceId: 'phys-999' }), makeJoker('card_sharp', { instanceId: 'phys-888' })],
    handLevels: { pair: 3 },
  });
  assert.equal(canonicalValueStateHash(base, ctx), canonicalValueStateHash(clonedMeta, ctx));

  // B7: canonical exitShop preserves anteVoucher, reorders Ceremonial Dagger rightmost, clears shop offers
  const shopWithDagger = makeShopState({
    jokers: [makeJoker('ceremonial', { instanceId: 'j-dag' }), makeJoker('joker', { instanceId: 'j-jimbo' })],
  });
  if (shopWithDagger.observed.shop.status === 'known') {
    shopWithDagger.observed.shop.value.voucherOffers = [{ offerId: 'v1', catalogId: 'v_grabber', price: known(10) }];
    shopWithDagger.observed.shop.value.packOffers = [{ offerId: 'pk1', catalogId: 'celestial-normal', price: known(4) }];
  }
  const exited = exitShop(shopWithDagger);
  assert.equal(exited.ok, true, JSON.stringify(exited.errors));
  assert.equal(exited.state?.phase, 'blind_select');
  assert.equal(exited.preBlindReordered, true);
  assert.equal(exited.preservedAnteVoucher, 'v_grabber');
  assert.equal(exited.state?.anteVoucher?.catalogId, 'v_grabber');
  assert.equal(exited.state?.observed.shop.status, 'unknown');
  const outJokers = exited.state?.observed.jokers.status === 'known' ? exited.state.observed.jokers.value : [];
  assert.equal(outJokers[outJokers.length - 1]?.catalogId, 'ceremonial');

  // B7: canonical open_pack macro applies π₀ Celestial pick and returns cleanly to SHOP
  const packRes = resolveOpenPackMacroPi0(shopWithDagger, {
    offerId: 'pk1',
    choose: 1,
    entries: [
      { kind: 'planet', catalogId: 'c_mercury' },
      { kind: 'planet', catalogId: 'c_pluto' },
      { kind: 'planet', catalogId: 'c_jupiter' },
    ],
  });
  assert.equal(packRes.ok, true, JSON.stringify(packRes.errors));
  assert.equal(packRes.state?.phase, 'shop');
  assert.equal(packRes.picks.length, 1);
  assert.equal(packRes.picks[0]?.action, 'pick');
  assert.equal(packRes.state?.observed.money.status === 'known' ? packRes.state.observed.money.value : -1, 21);
  const pickCheck = choosePackPickPi0({
    state: shopWithDagger,
    entries: [{ kind: 'spectral', catalogId: 'c_black_hole' }, { kind: 'planet', catalogId: 'c_pluto' }],
  });
  assert.equal(pickCheck.entryIndex, 0);
});

test('SHADOW22B-EXITSHOP-ANTEVOUCHER-ORDER: delete stale anteVoucher & Blueprint/Brainstorm/Ceremonial parity with joker_order.mjs', async () => {
  // 1. exitShop MUST delete stale anteVoucher when voucherOffers is empty (already redeemed) or on boss blind
  const redeemedShop = makeShopState({
    ante: 2,
    jokers: [makeJoker('joker', { instanceId: 'j1' })],
  });
  redeemedShop.anteVoucher = { ante: 2, catalogId: 'v_grabber', price: known(10) };
  if (redeemedShop.observed.shop.status === 'known') {
    redeemedShop.observed.shop.value.voucherOffers = [];
  }
  const exitedRedeemed = exitShop(redeemedShop);
  assert.equal(exitedRedeemed.ok, true);
  assert.equal(exitedRedeemed.preservedAnteVoucher, null);
  assert.equal(exitedRedeemed.state?.anteVoucher, undefined, 'anteVoucher previo ya canjeado debe borrarse');

  const bossShop = makeShopState({ ante: 2, jokers: [makeJoker('joker', { instanceId: 'j1' })] });
  bossShop.anteVoucher = { ante: 2, catalogId: 'v_grabber', price: known(10) };
  bossShop.observed.nextBlind = known({ ante: 2, kind: 'boss', bossId: known('the_hook'), target: known(1600), reward: known(5) });
  if (bossShop.observed.shop.status === 'known') {
    bossShop.observed.shop.value.voucherOffers = [{ offerId: 'v1', catalogId: 'v_grabber', price: known(10) }];
  }
  const exitedBoss = exitShop(bossShop);
  assert.equal(exitedBoss.ok, true);
  assert.equal(exitedBoss.preservedAnteVoucher, null);
  assert.equal(exitedBoss.state?.anteVoucher, undefined, 'anteVoucher no se arrastra al salir hacia ciega jefe');

  // 2. Exact parity of planPreBlindJokerOrderCanonical vs audit/live-policy/joker_order.mjs
  const liveMod = await import(pathToFileURL(resolve('audit/live-policy/joker_order.mjs')).href) as {
    planPreBlindJokerOrder: (visible: unknown) => { params: { jokers: number[] } } | null;
    planJokerOrder: (visible: unknown, opts?: { protectDagger?: boolean }) => { params: { jokers: number[] } } | null;
  };

  const toVisible = (jokers: JokerInstance[]) => ({
    money: 25,
    round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: jokers.map((j, idx) => {
        const fact = ALL_JOKER_FACTS[j.catalogId];
        const ed = j.edition.status === 'known' ? j.edition.value : 'base';
        return {
          id: idx + 1,
          key: fact?.artId ?? `j_${j.catalogId}`,
          modifier: { edition: ed === 'holographic' ? 'holo' : ed },
          value: { effect: '' },
          state: {},
        };
      }),
    },
  });

  const scenarios: { name: string; jokers: JokerInstance[] }[] = [
    {
      name: 'Blueprint + Brainstorm + Ceremonial + Cavendish',
      jokers: [
        makeJoker('ceremonial', { instanceId: 'j1' }),
        makeJoker('blueprint', { instanceId: 'j2' }),
        makeJoker('brainstorm', { instanceId: 'j3' }),
        makeJoker('cavendish', { instanceId: 'j4' }),
      ],
    },
    {
      name: 'Multi-Blueprint + Brainstorm + Ceremonial + Joker',
      jokers: [
        makeJoker('blueprint', { instanceId: 'j1' }),
        makeJoker('blueprint', { instanceId: 'j2' }),
        makeJoker('ceremonial', { instanceId: 'j3' }),
        makeJoker('joker', { instanceId: 'j4' }),
        makeJoker('brainstorm', { instanceId: 'j5' }),
      ],
    },
    {
      name: 'Two Ceremonial Daggers + Blueprint + Baron + Polychrome Joker',
      jokers: [
        makeJoker('ceremonial', { instanceId: 'j1' }),
        makeJoker('joker', { instanceId: 'j2', edition: 'polychrome' }),
        makeJoker('blueprint', { instanceId: 'j3' }),
        makeJoker('ceremonial', { instanceId: 'j4' }),
        makeJoker('baron', { instanceId: 'j5' }),
      ],
    },
    {
      name: 'Ceremonial + Brainstorm + Blueprint only (no non-copier target)',
      jokers: [
        makeJoker('ceremonial', { instanceId: 'j1' }),
        makeJoker('blueprint', { instanceId: 'j2' }),
        makeJoker('brainstorm', { instanceId: 'j3' }),
      ],
    },
  ];

  for (const sc of scenarios) {
    const idToIdx = new Map(sc.jokers.map((j, i) => [j.instanceId, i]));
    const identity = sc.jokers.map((_, i) => i);
    const vis = toVisible(sc.jokers);

    const livePre = liveMod.planPreBlindJokerOrder(vis);
    const livePrePerm = livePre ? livePre.params.jokers : identity;
    const canonPre = planPreBlindJokerOrderCanonical(sc.jokers, { money: 25, handsLeft: 4, discardsLeft: 3, jokerSlots: 5 });
    const canonPrePerm = canonPre.ordered.map(j => idToIdx.get(j.instanceId)!);
    assert.deepEqual(canonPrePerm, livePrePerm, `Paridad pre-blind falló en: ${sc.name}`);
    assert.equal(canonPre.changed, livePre !== null, `Flag changed pre-blind falló en: ${sc.name}`);
    // Verify all Ceremonial Daggers strictly rightmost
    const dagCount = sc.jokers.filter(j => j.catalogId === 'ceremonial').length;
    for (let k = 0; k < dagCount; k++) {
      assert.equal(canonPre.ordered[canonPre.ordered.length - 1 - k]?.catalogId, 'ceremonial');
    }

    const liveMain = liveMod.planJokerOrder(vis, { protectDagger: true });
    const liveMainPerm = liveMain ? liveMain.params.jokers : identity;
    const canonMain = planJokerOrderCanonical(sc.jokers, { protectDagger: true, context: { money: 25, handsLeft: 4, discardsLeft: 3, jokerSlots: 5 } });
    const canonMainPerm = canonMain.ordered.map(j => idToIdx.get(j.instanceId)!);
    assert.deepEqual(canonMainPerm, liveMainPerm, `Paridad planJokerOrder falló en: ${sc.name}`);
    assert.equal(canonMain.changed, liveMain !== null, `Flag changed planJokerOrder falló en: ${sc.name}`);
  }
});

test('SHADOW22B-OPENPACK-MACRO-EFFECTS: Immolate 5-card destroy, Buffoon Negative/Astronomer/resources, stochastic effects, Hallucination', () => {
  const ctx: Shadow22PoolContext = { unlockProfile: 'initially_unlocked' };

  // (a) c_immolate destroys 5 cards, updates Canio on destroyed face cards, and grants +$20
  const deck = standardDeck();
  const faceHand = deck.filter(c => c.rank === 'K' || c.rank === 'Q').slice(0, 8);
  const stImmolate = makeShopState({
    money: 12,
    deckCards: deck,
    jokers: [makeJoker('caino', { instanceId: 'j-canio', counters: { x100: known(100) } })],
  });
  if (stImmolate.observed.shop.status === 'known') {
    stImmolate.observed.shop.value.packOffers = [{ offerId: 'pk-spec', catalogId: 'spectral-normal', price: known(4) }];
  }
  const immRes = resolveOpenPackMacroPi0(stImmolate, {
    offerId: 'pk-spec',
    choose: 1,
    entries: [{ kind: 'spectral', catalogId: 'c_immolate' }, { kind: 'spectral', catalogId: 'c_aura' }],
    handCards: faceHand,
    stream: createPoolStream('test-pack', 'imm', 'k', 1),
    unlockProfile: 'initially_unlocked',
  });
  assert.equal(immRes.ok, true, JSON.stringify(immRes.errors));
  assert.equal(immRes.state?.observed.money.status === 'known' ? immRes.state.observed.money.value : -1, 12 - 4 + 20);
  const deckAfter = immRes.state?.observed.deck.status === 'known' && 'cards' in immRes.state.observed.deck.value
    ? immRes.state.observed.deck.value.cards : [];
  assert.equal(deckAfter.length, 47, 'c_immolate debe destruir exactamente 5 cartas del mazo');
  const canioAfter = immRes.state?.observed.jokers.status === 'known' ? immRes.state.observed.jokers.value[0] : null;
  assert.equal(canioAfter?.counters.x100?.status === 'known' ? canioAfter.counters.x100.value : 0, 600, 'Canio debe ganar +1x por cada una de las 5 figuras destruidas');

  // (b) Buffoon Pack: Negative slot +1, Drunkard +1 discard, Astronomer repricing, rotating counter preservation
  const stBuffoon = makeShopState({
    money: 15,
    jokers: [makeJoker('joker', { instanceId: 'j1' })],
    cardOffers: [
      { offerId: 'pl-1', kind: 'unsupported', catalogId: 'c_pluto', label: 'Pluto', edition: known('base'), stickers: known([]), price: known(3) },
    ],
  });
  if (stBuffoon.observed.shop.status === 'known') {
    stBuffoon.observed.shop.value.packOffers = [
      { offerId: 'pk-buf1', catalogId: 'buffoon-mega', price: known(8) },
      { offerId: 'pk-cel-after', catalogId: 'celestial-normal', price: known(4) },
    ];
  }
  const bufRes = resolveOpenPackMacroPi0(stBuffoon, {
    offerId: 'pk-buf1',
    choose: 2,
    entries: [
      { kind: 'joker', catalogId: 'astronomer', edition: 'negative' },
      { kind: 'joker', catalogId: 'drunkard', edition: 'base' },
    ],
    stream: createPoolStream('test-pack', 'buf', 'k', 2),
    unlockProfile: 'initially_unlocked',
  });
  assert.equal(bufRes.ok, true, JSON.stringify(bufRes.errors));
  assert.equal(bufRes.state?.observed.resources.jokerSlots.status === 'known' ? bufRes.state.observed.resources.jokerSlots.value : 0, 6, 'Buffoon Negative debe subir jokerSlots a 6');
  assert.equal(bufRes.state?.observed.resources.discardsPerRound.status === 'known' ? bufRes.state.observed.resources.discardsPerRound.value : 0, 4, 'Drunkard debe sumar +1 descarte');
  const repricedShop = bufRes.state?.observed.shop.status === 'known' ? bufRes.state.observed.shop.value : null;
  assert.equal(repricedShop?.cardOffers[0]?.price.status === 'known' ? repricedShop.cardOffers[0].price.value : -1, 0, 'Astronomer debe bajar planetas en tienda a $0');
  assert.equal(repricedShop?.packOffers?.[0]?.price.status === 'known' ? repricedShop.packOffers[0].price.value : -1, 0, 'Astronomer debe bajar sobres Celestiales a $0');

  // (c) Stochastic Tarots/Spectrals: c_emperor, c_high_priestess, c_judgement, c_wheel_of_fortune, c_aura, c_ectoplasm, c_soul, c_cryptid
  const stStoch = makeShopState({
    money: 20,
    jokers: [makeJoker('oops', { instanceId: 'j-o1' }), makeJoker('oops', { instanceId: 'j-o2' }), makeJoker('joker', { instanceId: 'j-base' })],
  });
  const sEmp = structuredClone(stStoch);
  assert.equal(applyCanonicalShopConsumable(sEmp, {
    consumable: { instanceId: 't1', catalogId: 'c_emperor', kind: 'tarot', edition: 'base', sellValue: 1 },
    stream: createPoolStream('test-pack', 'emp', 'k', 1),
    poolContext: ctx,
  }).ok, true);
  const sEmpJctx = sEmp.observed.jokerContext?.status === 'known' ? sEmp.observed.jokerContext.value : null;
  const empCons = sEmpJctx?.consumables?.status === 'known' ? sEmpJctx.consumables.value : [];
  assert.equal(empCons.length, 2, 'c_emperor debe generar 2 tarots en bandeja vacía');

  const sHp = structuredClone(stStoch);
  assert.equal(applyCanonicalShopConsumable(sHp, {
    consumable: { instanceId: 't2', catalogId: 'c_high_priestess', kind: 'tarot', edition: 'base', sellValue: 1 },
    stream: createPoolStream('test-pack', 'hp', 'k', 1),
    poolContext: ctx,
  }).ok, true);
  const sHpJctx = sHp.observed.jokerContext?.status === 'known' ? sHp.observed.jokerContext.value : null;
  const hpCons = sHpJctx?.consumables?.status === 'known' ? sHpJctx.consumables.value : [];
  assert.equal(hpCons.length, 2);
  assert.equal(hpCons.every(c => c.kind === 'planet'), true);

  const sWheel = structuredClone(stStoch); // 2x Oops => 4/4 guaranteed edition!
  assert.equal(applyCanonicalShopConsumable(sWheel, {
    consumable: { instanceId: 't3', catalogId: 'c_wheel_of_fortune', kind: 'tarot', edition: 'base', sellValue: 1 },
    stream: createPoolStream('test-pack', 'whl', 'k', 1),
    poolContext: ctx,
  }).ok, true);
  const wheelEds = sWheel.observed.jokers.status === 'known'
    ? sWheel.observed.jokers.value.map(j => (j.edition.status === 'known' ? j.edition.value : 'base')) : [];
  assert.equal(wheelEds.some(ed => ed === 'foil' || ed === 'holographic' || ed === 'polychrome'), true, 'Wheel con 2x Oops debe aplicar edición');

  const sJudge = structuredClone(stStoch);
  assert.equal(applyCanonicalShopConsumable(sJudge, {
    consumable: { instanceId: 't4', catalogId: 'c_judgement', kind: 'tarot', edition: 'base', sellValue: 1 },
    stream: createPoolStream('test-pack', 'jdg', 'k', 1),
    poolContext: ctx,
  }).ok, true);
  assert.equal(sJudge.observed.jokers.status === 'known' ? sJudge.observed.jokers.value.length : 0, 4);

  const sAura = structuredClone(stStoch);
  const auraTarget = sAura.observed.deck.status === 'known' && 'cards' in sAura.observed.deck.value ? sAura.observed.deck.value.cards[0]! : null;
  assert.ok(auraTarget);
  assert.equal(applyCanonicalShopConsumable(sAura, {
    consumable: { instanceId: 't5', catalogId: 'c_aura', kind: 'spectral', edition: 'base', sellValue: 2 },
    targetCardIds: [auraTarget.instanceId],
    availableHandCards: [structuredClone(auraTarget)],
    stream: createPoolStream('test-pack', 'aura', 'k', 1),
    poolContext: ctx,
  }).ok, true);
  const auraAfter = sAura.observed.deck.status === 'known' && 'cards' in sAura.observed.deck.value
    ? sAura.observed.deck.value.cards.find(c => c.instanceId === auraTarget.instanceId) : null;
  assert.notEqual(auraAfter?.edition, 'base', 'c_aura debe aplicar edición a carta objetivo');

  // (d) Hallucination trigger on pack open (with Oops! All 6s => 2-in-2 guaranteed Tarot)
  const stHall = makeShopState({
    money: 15,
    jokers: [makeJoker('hallucination', { instanceId: 'j-hall' }), makeJoker('oops', { instanceId: 'j-oops' })],
  });
  if (stHall.observed.shop.status === 'known') {
    stHall.observed.shop.value.packOffers = [{ offerId: 'pk-cel', catalogId: 'celestial-normal', price: known(4) }];
  }
  const hallRes = resolveOpenPackMacroPi0(stHall, {
    offerId: 'pk-cel',
    choose: 1,
    entries: [{ kind: 'planet', catalogId: 'c_mercury' }, { kind: 'planet', catalogId: 'c_pluto' }],
    stream: createPoolStream('test-pack', 'hall', 'k', 1),
    unlockProfile: 'initially_unlocked',
  });
  assert.equal(hallRes.ok, true);
  assert.equal(hallRes.hallucinationProcs, 1, 'Hallucination + Oops! All 6s debe disparar 1 tarot garantizado al abrir sobre');
  const hallJctx = hallRes.state?.observed.jokerContext?.status === 'known' ? hallRes.state.observed.jokerContext.value : null;
  const hallCons = hallJctx?.consumables?.status === 'known' ? hallJctx.consumables.value : [];
  assert.equal(hallCons.length, 1);
  assert.equal(hallCons[0]?.kind, 'tarot');
});

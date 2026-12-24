import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { HAND_BASES, standardDeck } from '../src/catalog/initial.js';
import type { Card, HandId } from '../src/catalog/initial.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { createNewRun } from '../src/run/start.js';
import type { Fact, GameStateV02, JokerInstance } from '../src/state/model.js';
import {
  extractShadow22Features,
  extractShadow22FeatureVector,
  SHADOW22_FEATURE_KEYS,
  SHADOW22_FEATURE_SCHEMA,
  SHOP_ONLY_FEATURE_KEYS,
} from '../src/advisor/shadow22/features.js';
import {
  predictShadow22Value,
  predictShadow22ValueFromVector,
  SHADOW22_GBDT_FORMAT_VERSION,
} from '../src/advisor/shadow22/gbdt-inference.js';
import { SHADOW22_GBDT_MODEL } from '../src/advisor/shadow22/gbdt-model.js';
import {
  PUBLIC_DECISION_STATE_VERSION,
  projectPublicDecisionStateFromGameState,
  projectPublicDecisionStateFromVisible,
} from '../src/advisor/shadow22/public-decision-state.js';
import type { PublicDecisionState } from '../src/advisor/shadow22/public-decision-state.js';
import { known } from './helpers.js';

const HAND_ORDER = Object.keys(HAND_BASES) as HandId[];

function newBaseState(runId = 'run-alpha-111'): GameStateV02 {
  const res = createNewRun({
    deckId: 'blue',
    stakeId: 'white',
    runId,
    updatedAt: '2026-12-23T00:00:00.000Z',
    profileConfirmed: true,
  });
  assert.ok(res.ok, 'createNewRun failed');
  return res.value;
}

function makeJoker(
  catalogId: string,
  instanceId: string,
  counters?: Record<string, number>,
): JokerInstance {
  const j = freshJokerInstance(catalogId, instanceId, 'base');
  if (counters) {
    for (const [k, v] of Object.entries(counters)) {
      j.counters[k] = known(v);
    }
  }
  return j;
}

function makeDeckCards(cards: readonly Card[]) {
  return known({
    cards: cards.map((c, idx) => ({
      instanceId: `c:${idx}`,
      rank: c.rank,
      suit: c.suit,
      enhancement: c.enhancement,
      edition: c.edition,
      seal: c.seal,
      extraChips: c.extraChips,
    })),
  });
}

function makeRichGameState(): GameStateV02 {
  const s = newBaseState('run-alpha-111');
  s.observed.money = known(34);
  s.observed.resources = {
    handsPerRound: known(5),
    discardsPerRound: known(3),
    handSize: known(8),
    jokerSlots: known(5),
  };
  s.observed.nextBlind = known({
    ante: 4,
    kind: 'big',
    bossId: known('none'),
    target: known(9000),
    reward: known(4),
  });
  s.observed.visibleBoss = known({
    ante: 4,
    kind: 'boss',
    bossId: known('the_house'),
    target: known(12000),
    reward: known(5),
  });
  s.observed.outOfScope = known({
    vouchers: ['v_grabber', 'v_seed_money'],
    consumables: [],
    pendingTags: [],
    otherModifiers: [],
    spectralEffects: [],
  });
  s.observed.jokers = known([
    makeJoker('flash', 'jk-101', { mult: 18 }),
    makeJoker('supernova', 'jk-102'),
    makeJoker('baseball', 'jk-103'),
    makeJoker('blueprint', 'jk-104'),
  ]);
  const handValues = {} as Record<HandId, Fact<{ level: number; chips: number; mult: number }>>;
  const handCounts = {} as Record<HandId, Fact<number>>;
  for (const h of HAND_ORDER) {
    const [chips, mult] = HAND_BASES[h];
    handValues[h] = known({ level: 1, chips, mult });
    handCounts[h] = known(0);
  }
  handValues.pair = known({ level: 5, chips: 70, mult: 6 });
  handCounts.pair = known(18);
  handValues.high_card = known({ level: 2, chips: 15, mult: 2 });
  handCounts.high_card = known(4);
  s.observed.handBases = known({ values: handValues });
  s.observed.jokerContext = known({
    consumables: known([
      { instanceId: 'con-1', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1, handId: 'pair' },
      { instanceId: 'con-2', catalogId: 'c_hermit', kind: 'tarot', edition: 'base', sellValue: 1 },
    ]),
    consumableSlots: known(2),
    tags: known([]),
    blindsSkipped: known(0),
    startingDeckSize: known(52),
    tarotsUsed: known(0),
    planetsUsed: known([]),
    handCounts,
    roundHandCounts: Object.fromEntries(HAND_ORDER.map(h => [h, known(0)])) as Record<HandId, Fact<number>>,
    rerollCost: known(5),
    freeRerolls: known(0),
  });
  s.observed.deck = makeDeckCards(standardDeck());
  s.observed.shop = known({
    shopId: 'shop-ante4-small',
    ignoredOtherOffers: [],
    cardOffers: [
      {
        offerId: 'off-1',
        label: 'Hologram',
        kind: 'joker',
        catalogId: 'hologram',
        price: known(7),
        edition: known('base'),
        stickers: known([]),
        counters: { x100: known(100) },
      },
      {
        offerId: 'off-2',
        label: 'Venus',
        kind: 'unsupported',
        catalogId: 'c_venus',
        price: known(3),
        edition: known('base'),
        stickers: known([]),
      },
    ],
    voucherOffers: [{ offerId: 'voff-1', catalogId: 'v_overstock_norm', price: known(10) }],
    packOffers: [{ offerId: 'poff-1', catalogId: 'arcana-jumbo', price: known(6), opened: false }],
  });
  s.anteVoucher = { ante: 4, catalogId: 'v_overstock_norm', price: known(10) };
  return s;
}

function makeRichVisibleAndTracker() {
  const deck = standardDeck().map((c, idx) => ({
    id: `deck-${idx}`,
    sort_id: idx + 1,
    rank: c.rank,
    suit: c.suit,
    enhancement: c.enhancement,
    edition: c.edition,
    seal: c.seal,
    bonus: c.extraChips,
  }));
  const hands: Record<string, { level: number; chips: number; mult: number; played: number }> = {
    'High Card': { level: 2, chips: 15, mult: 2, played: 4 },
    Pair: { level: 5, chips: 70, mult: 6, played: 18 },
    'Two Pair': { level: 1, chips: 20, mult: 2, played: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0 },
    'Full House': { level: 1, chips: 40, mult: 4, played: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0 },
  };
  const visible = {
    deck: 'BLUE',
    stake: 'WHITE',
    ante_num: 4,
    money: 34,
    used_vouchers: { v_grabber: true, v_seed_money: true } as Record<string, boolean>,
    round: { hands_left: 5, discards_left: 3, reroll_cost: 5 },
    hand: { limit: 8 },
    blinds: {
      small: { status: 'DEFEATED', score: 6000 },
      big: { status: 'SELECT', score: 9000 },
      boss: { status: 'UPCOMING', name: 'The House', score: 12000 },
    },
    jokers: {
      limit: 5,
      cards: [
        { id: 101, sort_id: 1, key: 'j_flash', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +18 Mult' } },
        { id: 102, sort_id: 2, key: 'j_supernova', cost: { sell: 2 }, modifier: {}, value: { effect: '' } },
        { id: 103, sort_id: 3, key: 'j_baseball', cost: { sell: 4 }, modifier: {}, value: { effect: '' } },
        { id: 104, sort_id: 4, key: 'j_blueprint', cost: { sell: 5 }, modifier: {}, value: { effect: '' } },
      ],
    },
    consumables: {
      limit: 2,
      cards: [
        { id: 201, key: 'c_mercury', set: 'PLANET', cost: { sell: 1 }, modifier: {} },
        { id: 202, key: 'c_hermit', set: 'TAROT', cost: { sell: 1 }, modifier: {} },
      ],
    },
    shop: {
      cards: [
        { id: 301, key: 'j_hologram', set: 'JOKER', cost: { buy: 7 }, modifier: {}, value: { effect: 'Currently X1 Mult' } },
        { id: 302, key: 'c_venus', set: 'PLANET', cost: { buy: 3 }, modifier: {}, value: {} },
      ],
    },
    vouchers: {
      cards: [{ id: 401, key: 'v_overstock_norm', cost: { buy: 10 } }],
    },
    packs: {
      cards: [{ id: 501, key: 'p_arcana_jumbo_1', cost: { buy: 6 } }],
    },
    hands,
    deckMultiset: deck,
  };
  const tracker = {
    runId: 'tracker-secret-run-001',
    lastCleared: { ante: 4, kind: 'small' },
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
    pendingTags: [],
    baseHands: 5,
    baseDiscards: 3,
    baseHandSize: 8,
  };
  return { visible, tracker };
}

test('B8 H1 purity: mutating/permuting IDs, runId, hidden deck order, shop order, and private metadata produces 0.0 exact diff', () => {
  const sA = makeRichGameState();
  const sB = makeRichGameState();
  // Mutate all physical IDs, runId, revision, timestamps, deck draw order, shop offer order, consumable order
  sB.runId = 'run-zeta-999-completely-different';
  sB.revision = 98765;
  sB.updatedAt = '2030-01-01T00:00:00.000Z';
  if (sB.observed.jokers.status === 'known') {
    sB.observed.jokers.value = sB.observed.jokers.value.map((j, i) => ({ ...j, instanceId: `mutated-joker-${999 - i}` }));
  }
  if (sB.observed.jokerContext?.status === 'known' && sB.observed.jokerContext.value.consumables?.status === 'known') {
    sB.observed.jokerContext.value.consumables.value = [...sB.observed.jokerContext.value.consumables.value]
      .reverse()
      .map((c, i) => ({ ...c, instanceId: `mutated-con-${i}` }));
  }
  if (sB.observed.shop?.status === 'known') {
    sB.observed.shop.value = {
      ...sB.observed.shop.value,
      shopId: 'mutated-shop-id-999',
      cardOffers: [...sB.observed.shop.value.cardOffers].reverse().map((o, i) => ({ ...o, offerId: `mutated-off-${i}` })),
      voucherOffers: (sB.observed.shop.value.voucherOffers ?? []).map(v => ({ ...v, offerId: 'mutated-voff-9' })),
      packOffers: (sB.observed.shop.value.packOffers ?? []).map(p => ({ ...p, offerId: 'mutated-poff-9' })),
    };
  }
  if (sB.observed.deck.status === 'known' && 'cards' in sB.observed.deck.value) {
    const rev = [...sB.observed.deck.value.cards].reverse();
    sB.observed.deck.value = {
      cards: [...rev.slice(17), ...rev.slice(0, 17)].map((c, i) => ({ ...c, instanceId: `card-perm-${i}` })),
    };
  }

  const pubA = projectPublicDecisionStateFromGameState(sA, { phase: 'SHOP', remainingShopSteps: 8 });
  const pubB = projectPublicDecisionStateFromGameState(sB, { phase: 'SHOP', remainingShopSteps: 8 });

  assert.equal(pubA.version, PUBLIC_DECISION_STATE_VERSION);
  assert.equal(JSON.stringify(pubA), JSON.stringify(pubB));

  const vecA = extractShadow22FeatureVector(pubA);
  const vecB = extractShadow22FeatureVector(pubB);
  assert.equal(vecA.length, SHADOW22_FEATURE_KEYS.length);
  for (let i = 0; i < vecA.length; i++) {
    assert.equal(vecA[i], vecB[i], `Feature ${SHADOW22_FEATURE_KEYS[i]} drifted on ID/order permutation`);
  }

  const predA = predictShadow22Value(pubA, SHADOW22_GBDT_MODEL);
  const predB = predictShadow22Value(pubB, SHADOW22_GBDT_MODEL);
  assert.equal(predA.rawLogit, predB.rawLogit);
  assert.equal(predA.calibratedLogit, predB.calibratedLogit);
  assert.equal(predA.winProb, predB.winProb);

  // Also test visible+tracker projection with private metadata injection & order permutation
  const { visible: visA, tracker: trA } = makeRichVisibleAndTracker();
  const { visible: visB, tracker: trB } = makeRichVisibleAndTracker();
  Object.assign(visB as Record<string, unknown>, {
    seed: 'SECRET_SEED_XYZ',
    prefixId: 'fake:prefix:999',
    runKey: 'fake_run_key',
    fold: 'fold_4',
    a2Score: 999.9,
    actionIndex: 7,
    selectionBucket: 'SLOT_LOCK_SWAP_SCALER',
    perWorldWins: [1, 1, 1, 0, 0, 1],
  });
  Object.assign(trB as Record<string, unknown>, {
    runId: 'completely-different-tracker-id',
    seed: 'ANOTHER_SECRET_SEED',
  });
  visB.deckMultiset = [...visB.deckMultiset].reverse().map((c, i) => ({ ...c, id: `v-card-${i}`, sort_id: 900 - i }));
  visB.shop.cards = [...visB.shop.cards].reverse().map((c, i) => ({ ...c, id: 800 + i }));
  visB.consumables.cards = [...visB.consumables.cards].reverse().map((c, i) => ({ ...c, id: 700 + i }));
  visB.jokers.cards = visB.jokers.cards.map((j, i) => ({ ...j, id: 600 + i, sort_id: 50 + i }));

  const vPubA = projectPublicDecisionStateFromVisible(visA, trA, { phase: 'SHOP', remainingShopSteps: 8 });
  const vPubB = projectPublicDecisionStateFromVisible(visB, trB, { phase: 'SHOP', remainingShopSteps: 8 });
  assert.equal(JSON.stringify(vPubA), JSON.stringify(vPubB));
  assert.deepEqual(extractShadow22FeatureVector(vPubA), extractShadow22FeatureVector(vPubB));
  assert.equal(
    predictShadow22Value(vPubA, SHADOW22_GBDT_MODEL).winProb,
    predictShadow22Value(vPubB, SHADOW22_GBDT_MODEL).winProb,
  );
  // Parity between GameStateV02 projection and visible+tracker projection
  assert.deepEqual(extractShadow22FeatureVector(pubA), extractShadow22FeatureVector(vPubA));
});

test('EXIT phase masks shop to null, zeros all SHOP_ONLY_FEATURE_KEYS, and preserves anteVoucher on non-boss blinds', () => {
  const s = makeRichGameState();
  const pubShop = projectPublicDecisionStateFromGameState(s, { phase: 'SHOP', remainingShopSteps: 6 });
  const pubExit = projectPublicDecisionStateFromGameState(s, { phase: 'EXIT' });

  assert.notEqual(pubShop.shop, null);
  assert.equal(pubExit.shop, null);
  assert.deepEqual(pubExit.anteVoucher, { catalogId: 'v_overstock_norm', price: 10 });

  const fShop = extractShadow22Features(pubShop);
  const fExit = extractShadow22Features(pubExit);
  assert.equal(fShop.isShopPhase, 1);
  assert.equal(fExit.isShopPhase, 0);
  for (const key of SHOP_ONLY_FEATURE_KEYS) {
    assert.equal(fExit[key], 0, `SHOP_ONLY feature ${key} must be strictly 0.0 on EXIT`);
  }
  assert.ok(fShop.shopRemainingStepsNorm > 0);
  assert.ok(fExit.anteVoucherValue > 0);
  assert.equal(fShop.anteVoucherValue, fExit.anteVoucherValue);

  // Boss blind next with no preserved voucher -> anteVoucher is null and anteVoucherValue === 0
  const sBoss = makeRichGameState();
  sBoss.observed.nextBlind = known({
    ante: 4,
    kind: 'boss',
    bossId: known('the_house'),
    target: known(12000),
    reward: known(5),
  });
  delete sBoss.anteVoucher;
  const pubBossExit = projectPublicDecisionStateFromGameState(sBoss, { phase: 'EXIT' });
  assert.equal(pubBossExit.anteVoucher, null);
  assert.equal(extractShadow22Features(pubBossExit).anteVoucherValue, 0);
});

test('Authoritative real boss ID handles Hieroglyph + The Serpent (never falls back to the_house)', () => {
  const { visible, tracker } = makeRichVisibleAndTracker();
  visible.ante_num = 4;
  visible.blinds.boss = { status: 'UPCOMING', name: 'The Serpent', score: 10000 };
  visible.used_vouchers = { v_hieroglyph: true };
  visible.jokers.cards = [
    { id: 1, sort_id: 1, key: 'j_baron', cost: { sell: 4 }, modifier: {}, value: { effect: '' } },
    { id: 2, sort_id: 2, key: 'j_blackboard', cost: { sell: 3 }, modifier: {}, value: { effect: '' } },
  ];

  const pubSerpent = projectPublicDecisionStateFromVisible(visible, tracker, { phase: 'SHOP' });
  assert.equal(pubSerpent.bossId, 'the_serpent');
  assert.equal(pubSerpent.ante, 4);
  assert.equal(pubSerpent.bossTarget, 10000);

  const visibleHouse = structuredClone(visible);
  visibleHouse.blinds.boss = { status: 'UPCOMING', name: 'The House', score: 10000 };
  const pubHouse = projectPublicDecisionStateFromVisible(visibleHouse, tracker, { phase: 'SHOP' });
  assert.equal(pubHouse.bossId, 'the_house');

  const fSerpent = extractShadow22Features(pubSerpent);
  const fHouse = extractShadow22Features(pubHouse);
  assert.ok(fHouse.bossCounterPenalty > fSerpent.bossCounterPenalty);

  // Also test GameStateV02 authoritative visibleBossId override
  const gs = makeRichGameState();
  const pubOverride = projectPublicDecisionStateFromGameState(gs, {
    phase: 'SHOP',
    visibleBossId: 'the_serpent',
    visibleBossTarget: 10000,
  });
  assert.equal(pubOverride.bossId, 'the_serpent');
  assert.equal(pubOverride.bossTarget, 10000);
});

test('Key mechanical synergies: Flash Card, Supernova, Baseball, Baron, Runner, Ancient Joker (exact suit), and Blueprint/Brainstorm', () => {
  const baseState = (): GameStateV02 => {
    const s = newBaseState('syn-test');
    s.observed.money = known(40);
    s.observed.nextBlind = known({ ante: 4, kind: 'big', bossId: known('none'), target: known(9000), reward: known(4) });
    s.observed.visibleBoss = known({ ante: 4, kind: 'boss', bossId: known('the_wall'), target: known(24000), reward: known(5) });
    s.observed.jokers = known([]);
    s.observed.deck = makeDeckCards(standardDeck());
    return s;
  };

  // 1. Flash Card
  const sFlashLow = baseState();
  sFlashLow.observed.jokers = known([makeJoker('flash', 'j1', { mult: 2 })]);
  sFlashLow.observed.money = known(8);
  const sFlashHigh = baseState();
  sFlashHigh.observed.jokers = known([makeJoker('flash', 'j1', { mult: 34 })]);
  sFlashHigh.observed.money = known(55);
  sFlashHigh.observed.outOfScope = known({ vouchers: ['v_reroll_surplus'], consumables: [], pendingTags: [], otherModifiers: [], spectralEffects: [] });
  const fFlashLow = extractShadow22Features(projectPublicDecisionStateFromGameState(sFlashLow, { phase: 'SHOP' }));
  const fFlashHigh = extractShadow22Features(projectPublicDecisionStateFromGameState(sFlashHigh, { phase: 'SHOP' }));
  assert.ok(fFlashHigh.flashCardSynergy > fFlashLow.flashCardSynergy + 0.35);

  // 2. Supernova
  const sSupLow = baseState();
  sSupLow.observed.jokers = known([makeJoker('supernova', 'j1')]);
  sSupLow.observed.jokerContext = known({
    handCounts: {
      ...Object.fromEntries(HAND_ORDER.map(h => [h, known(0)])),
      pair: known(2),
      flush: known(2),
    } as Record<HandId, Fact<number>>,
  });
  const sSupHigh = baseState();
  sSupHigh.observed.jokers = known([makeJoker('supernova', 'j1')]);
  sSupHigh.observed.jokerContext = known({
    handCounts: {
      ...Object.fromEntries(HAND_ORDER.map(h => [h, known(0)])),
      pair: known(24),
    } as Record<HandId, Fact<number>>,
  });
  assert.ok(
    extractShadow22Features(projectPublicDecisionStateFromGameState(sSupHigh, { phase: 'SHOP' })).supernovaSynergy
      > extractShadow22Features(projectPublicDecisionStateFromGameState(sSupLow, { phase: 'SHOP' })).supernovaSynergy + 0.4,
  );

  // 3. Baseball Card
  const sBase0 = baseState();
  sBase0.observed.jokers = known([makeJoker('baseball', 'j1'), makeJoker('joker', 'j2')]);
  const sBase3 = baseState();
  sBase3.observed.jokers = known([
    makeJoker('baseball', 'j1'),
    makeJoker('hologram', 'j2'),
    makeJoker('constellation', 'j3'),
    makeJoker('blackboard', 'j4'),
  ]);
  const fB0 = extractShadow22Features(projectPublicDecisionStateFromGameState(sBase0, { phase: 'SHOP' }));
  const fB3 = extractShadow22Features(projectPublicDecisionStateFromGameState(sBase3, { phase: 'SHOP' }));
  assert.equal(fB0.baseballSynergy, 0);
  assert.ok(fB3.baseballSynergy > 0.5);

  // 4. Baron (Kings density & The Plant vs The Hook)
  const sBaron = baseState();
  sBaron.observed.jokers = known([makeJoker('baron', 'j1'), makeJoker('mime', 'j2')]);
  sBaron.observed.resources.handSize = known(9);
  const deckWithKings: Card[] = standardDeck().map((c, idx) => (idx < 10 ? { ...c, rank: 'K', enhancement: 'steel' } : c));
  sBaron.observed.deck = makeDeckCards(deckWithKings);
  const fBaronSafe = extractShadow22Features(projectPublicDecisionStateFromGameState(sBaron, { phase: 'SHOP', visibleBossId: 'the_hook' }));
  const fBaronPlant = extractShadow22Features(projectPublicDecisionStateFromGameState(sBaron, { phase: 'SHOP', visibleBossId: 'the_plant' }));
  assert.ok(fBaronSafe.baronSynergy > 0.8);
  assert.ok(fBaronPlant.baronSynergy < fBaronSafe.baronSynergy * 0.25);

  // 5. Runner
  const sRunLow = baseState();
  sRunLow.observed.jokers = known([makeJoker('runner', 'j1', { chips: 15 })]);
  const sRunHigh = baseState();
  sRunHigh.observed.jokers = known([
    makeJoker('runner', 'j1', { chips: 180 }),
    makeJoker('shortcut', 'j2'),
  ]);
  assert.ok(
    extractShadow22Features(projectPublicDecisionStateFromGameState(sRunHigh, { phase: 'SHOP' })).runnerSynergy
      > extractShadow22Features(projectPublicDecisionStateFromGameState(sRunLow, { phase: 'SHOP' })).runnerSynergy + 0.4,
  );

  // 6. Ancient Joker: exact target-suit density + boss debuff + Blackboard conflict vs harmony
  const spadeHeavyDeck: Card[] = standardDeck().map((c, idx) => (idx < 28 ? { ...c, suit: 'S' } : { ...c, suit: 'H' }));
  const sAncSpade = baseState();
  sAncSpade.observed.deck = makeDeckCards(spadeHeavyDeck);
  sAncSpade.observed.jokers = known([
    makeJoker('ancient', 'j1', { suit: 0 }), // 0 = Spades
    makeJoker('blackboard', 'j2'),
  ]);
  const sAncHeart = baseState();
  sAncHeart.observed.deck = makeDeckCards(spadeHeavyDeck);
  sAncHeart.observed.jokers = known([
    makeJoker('ancient', 'j1', { suit: 1 }), // 1 = Hearts (red -> conflicts Blackboard & lower suit count)
    makeJoker('blackboard', 'j2'),
  ]);
  const fAncGood = extractShadow22Features(projectPublicDecisionStateFromGameState(sAncSpade, { phase: 'SHOP', visibleBossId: 'the_wall' }));
  const fAncGoad = extractShadow22Features(projectPublicDecisionStateFromGameState(sAncSpade, { phase: 'SHOP', visibleBossId: 'the_goad' }));
  const fAncRed = extractShadow22Features(projectPublicDecisionStateFromGameState(sAncHeart, { phase: 'SHOP', visibleBossId: 'the_wall' }));
  assert.ok(fAncGood.ancientSynergy > fAncRed.ancientSynergy + 0.25);
  assert.ok(fAncGoad.ancientSynergy < fAncGood.ancientSynergy * 0.35);

  // 7. Blueprint / Brainstorm copier synergy & fragility
  const sCopyStrong = baseState();
  sCopyStrong.observed.jokers = known([
    makeJoker('blueprint', 'j1'),
    makeJoker('hologram', 'j2', { x100: 425 }),
  ]);
  const sCopyWeak = baseState();
  sCopyWeak.observed.jokers = known([
    makeJoker('blueprint', 'j1'),
    makeJoker('golden_joker', 'j2'),
  ]);
  const fCopyStrong = extractShadow22Features(projectPublicDecisionStateFromGameState(sCopyStrong, { phase: 'SHOP' }));
  const fCopyWeak = extractShadow22Features(projectPublicDecisionStateFromGameState(sCopyWeak, { phase: 'SHOP' }));
  assert.ok(fCopyStrong.copierSynergy > fCopyWeak.copierSynergy + 0.4);
  assert.ok(fCopyStrong.copierFragility > 0);
});

test('Etapa 2.2d structural fixes: transient Campfire/HitTheRoad isolation, Laplace deck smoothing, xMult vs flat scaling, Ante 8 Boss econ=0, and interestCapDeficitNorm', () => {
  const baseState = (): GameStateV02 => {
    const s = newBaseState('fix-22d-test');
    s.observed.money = known(30);
    s.observed.nextBlind = known({ ante: 5, kind: 'small', bossId: known('none'), target: known(11000), reward: known(3) });
    s.observed.visibleBoss = known({ ante: 5, kind: 'boss', bossId: known('the_wall'), target: known(44000), reward: known(5) });
    s.observed.jokers = known([]);
    s.observed.deck = makeDeckCards(standardDeck());
    return s;
  };

  // 1. Transient xMult reset (Campfire & Hit the Road): current-Ante proxy sees x100, multi-Ante / permanent features ignore it!
  for (const transientId of ['campfire', 'hit_the_road'] as const) {
    const sReset = baseState();
    sReset.observed.jokers = known([makeJoker(transientId, 'j1', { x100: 100 }), makeJoker('blueprint', 'j2'), makeJoker('joker', 'j3')]);
    const sBoost = baseState();
    sBoost.observed.jokers = known([makeJoker(transientId, 'j1', { x100: 275 }), makeJoker('blueprint', 'j2'), makeJoker('joker', 'j3')]);
    const fReset = extractShadow22Features(projectPublicDecisionStateFromGameState(sReset, { phase: 'SHOP' }));
    const fBoost = extractShadow22Features(projectPublicDecisionStateFromGameState(sBoost, { phase: 'SHOP' }));

    assert.ok(fBoost.logScoreToNextBlind > fReset.logScoreToNextBlind + 0.25, `${transientId} must boost current-Ante score`);
    assert.ok(fBoost.logScoreToBoss > fReset.logScoreToBoss + 0.25, `${transientId} must boost current-Ante boss score`);
    assert.equal(fBoost.logScoreToNextAnteBoss, fReset.logScoreToNextAnteBoss, `${transientId} must NOT inflate next-Ante boss`);
    assert.equal(fBoost.logScoreToAnte8Boss, fReset.logScoreToAnte8Boss, `${transientId} must NOT inflate Ante 8 boss`);
    assert.equal(fBoost.activeXMultLog2, fReset.activeXMultLog2, `${transientId} must NOT inflate permanent activeXMultLog2`);
    assert.equal(fBoost.activeXMultCountNorm, fReset.activeXMultCountNorm);
    assert.equal(fBoost.dormantXMultCountNorm, fReset.dormantXMultCountNorm);
    assert.equal(fBoost.copierSynergy, fReset.copierSynergy, `${transientId} transient x100 must NOT inflate copierSynergy`);
    assert.equal(fBoost.scalerCurrentAccumLog, fReset.scalerCurrentAccumLog, `${transientId} must be excluded from scalerCurrentAccumLog`);
  }

  // 2. Laplace-smoothed deck concentration: 0.0 on 52-card deck AND 0.0 after +1 random Standard Pack card, >0 after Suit Tarot / rank dupes
  const s52 = baseState();
  const f52 = extractShadow22Features(projectPublicDecisionStateFromGameState(s52, { phase: 'SHOP' }));
  assert.equal(f52.deckSuitConcentration, 0);
  assert.equal(f52.deckRankConcentration, 0);

  const deck53: Card[] = [...standardDeck(), { instanceId: 'std-extra', rank: '7', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }];
  const s53 = baseState();
  s53.observed.deck = makeDeckCards(deck53);
  const f53 = extractShadow22Features(projectPublicDecisionStateFromGameState(s53, { phase: 'SHOP' }));
  assert.equal(f53.deckSuitConcentration, 0, '+1 random Standard Pack card must keep deckSuitConcentration at 0.0');
  assert.equal(f53.deckRankConcentration, 0, '+1 random Standard Pack card must keep deckRankConcentration at 0.0');

  const deckTarot: Card[] = standardDeck().map((c, idx) => (idx >= 13 && idx < 19 ? { ...c, suit: 'S', rank: 'K' } : c));
  const sTarot = baseState();
  sTarot.observed.deck = makeDeckCards(deckTarot);
  const fTarot = extractShadow22Features(projectPublicDecisionStateFromGameState(sTarot, { phase: 'SHOP' }));
  assert.ok(fTarot.deckSuitConcentration > 0.05, 'Suit Tarot shift must raise deckSuitConcentration');
  assert.ok(fTarot.deckRankConcentration > 0.05, 'Rank concentration shift must raise deckRankConcentration');

  // 3. Clean scaling split: rocket excluded, money-independent campfire/flash, xMult vs flat separated, 0.0 at Ante 8 Boss
  const sRocket = baseState();
  sRocket.observed.jokers = known([makeJoker('rocket', 'j1', { dollars: 3 })]);
  const fRocket = extractShadow22Features(projectPublicDecisionStateFromGameState(sRocket, { phase: 'SHOP' }));
  assert.equal(fRocket.scalingPotentialHorizon, 0, 'rocket must NOT contribute to scalingPotentialHorizon');
  assert.equal(fRocket.flatScalingHorizon, 0, 'rocket must NOT contribute to flatScalingHorizon');
  assert.ok(fRocket.econEnginePower > 0);

  const sMoneyLow = baseState();
  sMoneyLow.observed.money = known(5);
  sMoneyLow.observed.jokers = known([makeJoker('campfire', 'j1'), makeJoker('flash', 'j2')]);
  const sMoneyHigh = baseState();
  sMoneyHigh.observed.money = known(95);
  sMoneyHigh.observed.jokers = known([makeJoker('campfire', 'j1'), makeJoker('flash', 'j2')]);
  const fLow = extractShadow22Features(projectPublicDecisionStateFromGameState(sMoneyLow, { phase: 'SHOP' }));
  const fHigh = extractShadow22Features(projectPublicDecisionStateFromGameState(sMoneyHigh, { phase: 'SHOP' }));
  assert.equal(fLow.scalingPotentialHorizon, fHigh.scalingPotentialHorizon, 'campfire scaling must be independent of money');
  assert.equal(fLow.flatScalingHorizon, fHigh.flatScalingHorizon, 'flash scaling must be independent of money');

  const sHolo = baseState();
  sHolo.observed.jokers = known([makeJoker('hologram', 'j1')]);
  const sGreen = baseState();
  sGreen.observed.jokers = known([makeJoker('green_joker', 'j1')]);
  const fHolo = extractShadow22Features(projectPublicDecisionStateFromGameState(sHolo, { phase: 'SHOP' }));
  const fGreen = extractShadow22Features(projectPublicDecisionStateFromGameState(sGreen, { phase: 'SHOP' }));
  assert.ok(fHolo.scalingPotentialHorizon > 0 && fHolo.flatScalingHorizon === 0);
  assert.ok(fGreen.flatScalingHorizon > 0 && fGreen.scalingPotentialHorizon === 0);

  // 4. Ante 8 Boss: futureRoundsNorm === 0 -> econEnginePower, scalingPotentialHorizon, flatScalingHorizon, interestCapDeficitNorm all 0.0
  const sA8Boss = baseState();
  sA8Boss.observed.money = known(10);
  sA8Boss.observed.nextBlind = known({ ante: 8, kind: 'boss', bossId: known('violet_vessel'), target: known(300000), reward: known(8) });
  sA8Boss.observed.visibleBoss = known({ ante: 8, kind: 'boss', bossId: known('violet_vessel'), target: known(300000), reward: known(8) });
  sA8Boss.observed.jokers = known([
    makeJoker('golden_joker', 'j1'),
    makeJoker('mail', 'j2'),
    makeJoker('hologram', 'j3'),
    makeJoker('green_joker', 'j4'),
  ]);
  const fA8Boss = extractShadow22Features(projectPublicDecisionStateFromGameState(sA8Boss, { phase: 'SHOP' }));
  assert.equal(fA8Boss.econEnginePower, 0, 'econEnginePower must be strictly 0.0 at Ante 8 Boss');
  assert.equal(fA8Boss.scalingPotentialHorizon, 0, 'scalingPotentialHorizon must be strictly 0.0 at Ante 8 Boss');
  assert.equal(fA8Boss.flatScalingHorizon, 0, 'flatScalingHorizon must be strictly 0.0 at Ante 8 Boss');
  assert.equal(fA8Boss.interestCapDeficitNorm, 0, 'interestCapDeficitNorm must be strictly 0.0 at Ante 8 Boss');

  // 5. Explicit interestCapDeficitNorm: 0 at/above cap, positive below cap, respects Seed Money ($50 cap)
  const sBelowCap = baseState();
  sBelowCap.observed.money = known(15);
  const sAtCap = baseState();
  sAtCap.observed.money = known(25);
  const sSeedMoney = baseState();
  sSeedMoney.observed.money = known(35);
  sSeedMoney.observed.outOfScope = known({ vouchers: ['v_seed_money'], consumables: [], pendingTags: [], otherModifiers: [], spectralEffects: [] });
  assert.ok(Math.abs(extractShadow22Features(projectPublicDecisionStateFromGameState(sBelowCap, { phase: 'SHOP' })).interestCapDeficitNorm - 0.4) < 1e-9);
  assert.equal(extractShadow22Features(projectPublicDecisionStateFromGameState(sAtCap, { phase: 'SHOP' })).interestCapDeficitNorm, 0);
  assert.ok(Math.abs(extractShadow22Features(projectPublicDecisionStateFromGameState(sSeedMoney, { phase: 'SHOP' })).interestCapDeficitNorm - 0.6) < 1e-9);
});

test('Etapa 2.2e conditional deck scalers: 0-prerequisite Vampire/Steel/LuckyCat/Glass/DriversLicense/Canio get 0 scaling & 0 dormantXMult, unlocked by deck/Tarot engines', () => {
  const mkState = (jokers: JokerInstance[], deckCards: Card[] = standardDeck()): GameStateV02 => {
    const s = newBaseState('cond-22e-test');
    s.observed.money = known(15);
    s.observed.nextBlind = known({ ante: 2, kind: 'small', bossId: known('none'), target: known(800), reward: known(3) });
    s.observed.visibleBoss = known({ ante: 2, kind: 'boss', bossId: known('the_hook'), target: known(1600), reward: known(5) });
    s.observed.jokers = known(jokers);
    s.observed.deck = makeDeckCards(deckCards);
    return s;
  };

  // 1. Vampire with 0/52 enhanced cards & no Tarot engine -> scalingPotentialHorizon === 0 AND dormantXMultCountNorm === 0
  const fVamp0 = extractShadow22Features(projectPublicDecisionStateFromGameState(mkState([makeJoker('vampire', 'j1', { x100: 100 })]), { phase: 'SHOP' }));
  assert.equal(fVamp0.scalingPotentialHorizon, 0, 'Vampire with 0 enhanced cards & no Tarot engine must have 0 scalingPotentialHorizon');
  assert.equal(fVamp0.dormantXMultCountNorm, 0, 'Vampire with 0 enhanced cards & no Tarot engine must NOT count as viable dormant xMult');

  // Vampire with 6 enhanced cards -> positive scaling AND counts as dormant xMult
  const deckEnh6: Card[] = standardDeck().map((c, idx) => (idx < 6 ? { ...c, enhancement: 'bonus' } : c));
  const fVampEnh = extractShadow22Features(projectPublicDecisionStateFromGameState(mkState([makeJoker('vampire', 'j1', { x100: 100 })], deckEnh6), { phase: 'SHOP' }));
  assert.ok(fVampEnh.scalingPotentialHorizon > 0.2, 'Vampire with 6 enhanced cards must gain scalingPotentialHorizon');
  assert.ok(fVampEnh.dormantXMultCountNorm > 0, 'Vampire with 6 enhanced cards is a viable dormant xMult');

  // Vampire with 0 enhanced cards BUT Midas Mask on board -> unlocked scaling!
  const fVampMidas = extractShadow22Features(projectPublicDecisionStateFromGameState(
    mkState([makeJoker('vampire', 'j1', { x100: 100 }), makeJoker('midas_mask', 'j2')]),
    { phase: 'SHOP' },
  ));
  assert.ok(fVampMidas.scalingPotentialHorizon > 0.2, 'Vampire + Midas Mask must unlock scalingPotentialHorizon');

  // 2. Steel Joker, Lucky Cat, Glass Joker, Drivers License with 0 prerequisite -> 0 scaling & 0 dormantXMult
  for (const id of ['steel_joker', 'lucky_cat', 'glass', 'drivers_license'] as const) {
    const f0 = extractShadow22Features(projectPublicDecisionStateFromGameState(mkState([makeJoker(id, 'j1', { x100: 100 })]), { phase: 'SHOP' }));
    assert.equal(f0.scalingPotentialHorizon, 0, `${id} with 0 prerequisite must have 0 scalingPotentialHorizon`);
    assert.equal(f0.dormantXMultCountNorm, 0, `${id} with 0 prerequisite must have 0 dormantXMultCountNorm`);
  }

  // With Steel/Lucky/Glass cards present, they unlock cleanly
  const deckSpecial: Card[] = standardDeck().map((c, idx) =>
    idx < 4 ? { ...c, enhancement: 'steel' } : idx < 8 ? { ...c, enhancement: 'lucky' } : idx < 11 ? { ...c, enhancement: 'glass' } : c,
  );
  for (const id of ['steel_joker', 'lucky_cat', 'glass'] as const) {
    const fOk = extractShadow22Features(projectPublicDecisionStateFromGameState(mkState([makeJoker(id, 'j1', { x100: 100 })], deckSpecial), { phase: 'SHOP' }));
    assert.ok(fOk.scalingPotentialHorizon > 0.05, `${id} with prerequisite cards must have positive scalingPotentialHorizon`);
  }

  // 3. Canio with 0 face cards -> 0 scaling & 0 dormant; standard 12-face deck -> full scaling
  const noFaceDeck: Card[] = standardDeck().filter(c => !['J', 'Q', 'K'].includes(c.rank));
  const fCanio0 = extractShadow22Features(projectPublicDecisionStateFromGameState(mkState([makeJoker('caino', 'j1', { x100: 100 })], noFaceDeck), { phase: 'SHOP' }));
  const fCanio12 = extractShadow22Features(projectPublicDecisionStateFromGameState(mkState([makeJoker('caino', 'j1', { x100: 100 })]), { phase: 'SHOP' }));
  assert.equal(fCanio0.scalingPotentialHorizon, 0);
  assert.equal(fCanio0.dormantXMultCountNorm, 0);
  assert.ok(fCanio12.scalingPotentialHorizon > 0.3);

  // 4. Unconditional shop scalers (Hologram, Constellation) remain unaffected
  const fHolo = extractShadow22Features(projectPublicDecisionStateFromGameState(mkState([makeJoker('hologram', 'j1', { x100: 100 })]), { phase: 'SHOP' }));
  assert.ok(fHolo.scalingPotentialHorizon > 0.3 && fHolo.dormantXMultCountNorm > 0);
});

test('Exported TS GBDT model artifact integrity (< 60 KB, schema match, exact vector parity, valid probabilities)', () => {
  const modelPath = resolve(process.cwd(), 'src/advisor/shadow22/gbdt-model.ts');
  const sizeBytes = statSync(modelPath).size;
  assert.ok(sizeBytes < 60 * 1024, `Artifact size ${sizeBytes} bytes exceeds 60 KB cap`);

  assert.equal(SHADOW22_GBDT_MODEL.formatVersion, SHADOW22_GBDT_FORMAT_VERSION);
  assert.equal(SHADOW22_GBDT_MODEL.featureSchema, SHADOW22_FEATURE_SCHEMA);
  assert.ok(['M0', 'M1', 'M2'].includes(SHADOW22_GBDT_MODEL.variant), `Unexpected variant ${SHADOW22_GBDT_MODEL.variant}`);
  assert.deepEqual(SHADOW22_GBDT_MODEL.featureKeys, SHADOW22_FEATURE_KEYS);
  assert.equal(SHADOW22_GBDT_MODEL.trees.length, SHADOW22_GBDT_MODEL.hyperparams.numTrees);
  assert.ok(SHADOW22_GBDT_MODEL.trees.length > 0 && SHADOW22_GBDT_MODEL.trees.length <= 120);

  for (const [tIdx, tree] of SHADOW22_GBDT_MODEL.trees.entries()) {
    assert.equal(tree.f.length, tree.v.length, `Tree ${tIdx} f/v mismatch`);
    assert.equal(tree.f.length, tree.l.length, `Tree ${tIdx} f/l mismatch`);
    assert.equal(tree.f.length, tree.r.length, `Tree ${tIdx} f/r mismatch`);
    for (let i = 0; i < tree.f.length; i++) {
      const feat = tree.f[i]!;
      assert.ok(Number.isFinite(tree.v[i]), `Tree ${tIdx} node ${i} non-finite value`);
      if (feat === -1) {
        assert.equal(tree.l[i], -1);
        assert.equal(tree.r[i], -1);
      } else {
        assert.ok(feat >= 0 && feat < SHADOW22_FEATURE_KEYS.length, `Tree ${tIdx} invalid feature index ${feat}`);
        assert.ok(tree.l[i]! > i && tree.l[i]! < tree.f.length);
        assert.ok(tree.r[i]! > i && tree.r[i]! < tree.f.length);
      }
    }
  }

  const pubShop: PublicDecisionState = projectPublicDecisionStateFromGameState(makeRichGameState(), { phase: 'SHOP' });
  const pubExit: PublicDecisionState = projectPublicDecisionStateFromGameState(makeRichGameState(), { phase: 'EXIT' });
  for (const pub of [pubShop, pubExit]) {
    const vec = extractShadow22FeatureVector(pub);
    for (let i = 0; i < vec.length; i++) {
      assert.ok(Number.isFinite(vec[i]), `Non-finite feature ${SHADOW22_FEATURE_KEYS[i]}`);
    }
    const p1 = predictShadow22Value(pub, SHADOW22_GBDT_MODEL);
    const p2 = predictShadow22ValueFromVector(vec, pub.phase, SHADOW22_GBDT_MODEL);
    assert.deepEqual(p1, p2);
    assert.ok(Number.isFinite(p1.winProb) && p1.winProb > 0 && p1.winProb < 1);
  }
  assert.equal(Object.keys(pubShop.hands).length, Object.keys(HAND_BASES).length);
  for (const h of HAND_ORDER) {
    assert.ok(pubShop.hands[h].level >= 1);
  }
});

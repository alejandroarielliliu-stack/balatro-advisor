import assert from 'node:assert/strict';
import test from 'node:test';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import { assessShopShadow } from '../src/advisor/utility-policy.js';
import { assessRunWithActiveShopPolicy } from '../src/advisor/run-diagnosis.js';
import { createNewRun } from '../src/run/start.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { known, success } from './helpers.js';

type DeckCard = Extract<Extract<GameStateV02['observed']['deck'], { status: 'known' }>['value'], { cards: unknown[] }>['cards'][number];

function standard52(enhancement: DeckCard['enhancement'] = 'none'): DeckCard[] {
  const ranks: DeckCard['rank'][] = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  const suits: DeckCard['suit'][] = ['S', 'H', 'D', 'C'];
  const cards: DeckCard[] = [];
  for (const suit of suits) {
    for (const rank of ranks) {
      cards.push({ instanceId: `${rank}${suit}`, rank, suit, enhancement, edition: 'base', seal: 'none', extraChips: 0 });
    }
  }
  return cards;
}

function mkJoker(id: string, catalogId: string, edition: 'base' | 'foil' | 'holographic' | 'polychrome' = 'base', counters: Record<string, number> = {}): JokerInstance {
  const j = freshJokerInstance(catalogId, id, edition, { observed: { jokers: known([]) } } as unknown as GameStateV02);
  for (const [k, v] of Object.entries(counters)) {
    j.counters[k] = known(v);
  }
  return j;
}

function mkShopState(opts: {
  deckId?: 'blue' | 'plasma';
  ante?: number;
  kind?: 'small' | 'big' | 'boss';
  bossId?: string;
  target?: number;
  jokers?: JokerInstance[];
  cards?: DeckCard[];
  twoPairLevel?: { level: number; chips: number; mult: number };
}): GameStateV02 {
  const s = success(createNewRun({
    runId: 'lote2-proxy-test',
    deckId: opts.deckId ?? 'blue',
    profileConfirmed: true,
    updatedAt: '2026-12-29T18:00:00Z',
  })) as GameStateV02;
  s.phase = 'shop';
  (s as unknown as { phaseData: unknown }).phaseData = { origin: { status: 'unknown', reason: 'test' } };
  const ante = opts.ante ?? 8;
  const kind = opts.kind ?? 'boss';
  const bossId = opts.bossId ?? 'none';
  const target = opts.target ?? 100000;
  s.observed.money = known(18);
  s.observed.resources.handsPerRound = known(4);
  s.observed.resources.discardsPerRound = known(3);
  s.observed.jokers = known(opts.jokers ?? []);
  s.observed.deck = known({ cards: opts.cards ?? standard52() });
  s.observed.nextBlind = known({ ante, kind, bossId: known(kind === 'boss' ? bossId : 'none'), target: known(target), reward: known(5) });
  s.observed.visibleBoss = known({ ante, kind: 'boss', bossId: known(bossId), target: known(target), reward: known(5) });
  s.observed.shop = known({
    shopId: 'lote2-shop-1',
    cardOffers: [
      { offerId: 'o-joker', catalogId: 'joker', label: 'Joker', kind: 'joker', price: known(2), edition: known('base' as const), stickers: known([]) },
    ],
    packOffers: [],
    voucherOffers: [],
    rerollCost: known(5),
    ignoredOtherOffers: [],
  });
  if (opts.twoPairLevel) {
    s.observed.handBases = known({
      values: {
        two_pair: known(opts.twoPairLevel),
        high_card: known({ level: 1, chips: 5, mult: 1 }),
        pair: known({ level: 1, chips: 10, mult: 2 }),
        three_kind: known({ level: 1, chips: 30, mult: 3 }),
        straight: known({ level: 1, chips: 30, mult: 4 }),
        flush: known({ level: 1, chips: 35, mult: 4 }),
        full_house: known({ level: 1, chips: 40, mult: 4 }),
      },
    } as never);
  }
  return s;
}

test('BUG-01: HO26NCBZ exact shape — Erosion[POLYCHROME] beats Photograph with Red Card(+60) + Trousers(+22)', () => {
  const deck = standard52().slice(0, 48); // 4 cards removed -> Erosion = +16 Mult
  const shared = [
    mkJoker('rc', 'red_card', 'base', { mult: 60 }),
    mkJoker('tr', 'trousers', 'base', { mult: 22 }),
  ];
  const twoPairLevel = { level: 2, chips: 40, mult: 3 };
  const opts = { calibrated: true, shop2B: true, strictObservedCounters: true };

  const withPhoto = mkShopState({
    cards: deck,
    jokers: [...shared, mkJoker('ph', 'photograph', 'base')],
    twoPairLevel,
  });
  const withErosionPoly = mkShopState({
    cards: deck,
    jokers: [...shared, mkJoker('er', 'erosion', 'polychrome')],
    twoPairLevel,
  });

  const estPhoto = estimatePartialRunScore(withPhoto, opts);
  const estErosion = estimatePartialRunScore(withErosionPoly, opts);

  // Photograph (cardXMult ~1.75) only multiplies baseMult (3 or 4), NOT +82 slot mult:
  //   even on Full House (40+42=82 chips, baseMult=4): 82 * (4*1.75 + 82) = 7298
  // Erosion[POLY] (+16 slot, x1.5 slot) multiplies ALL of (baseMult + 82 + 16):
  //   82 * (4 + 82 + 16) * 1.5 = 12546 (+72% higher!)
  assert.ok(estErosion.perHandScore > estPhoto.perHandScore * 1.5,
    `Erosion[POLY] (${estErosion.perHandScore}) debe superar claramente a Photograph (${estPhoto.perHandScore})`);
  assert.ok(estPhoto.perHandScore < 8000,
    `Photograph NO debe multiplicar +82 slot mult (obtuvo ${estPhoto.perHandScore})`);
});

test('BUG-01: phase ordering — Smiley+Photo, Photo[POLY]+RedCard, Steel+ShootTheMoon vs RedCard, Plasma', () => {
  const opts = { calibrated: true, shop2B: true, strictObservedCounters: true };

  // 1. Smiley (scoredPlusMult) + Photograph (scoredXMult) > Red Card (+slot) with same +Mult
  const smPhoto = mkShopState({
    jokers: [mkJoker('sm', 'smiley'), mkJoker('ph', 'photograph')],
    twoPairLevel: { level: 1, chips: 20, mult: 2 },
  });
  const rcPhoto = mkShopState({
    jokers: [mkJoker('rc', 'red_card', 'base', { mult: 6 }), mkJoker('ph', 'photograph')],
    twoPairLevel: { level: 1, chips: 20, mult: 2 },
  });
  // smiley expected on 4 cards = 5 * 4 * 0.28 = 5.6 (scored, multiplied by photoX=1.75 -> 9.8),
  // whereas red_card +6 is slot (NOT multiplied by photoX=1.75 -> 6.0)!
  const eSm = estimatePartialRunScore(smPhoto, opts);
  const eRc = estimatePartialRunScore(rcPhoto, opts);
  assert.ok(eSm.perHandScore > eRc.perHandScore,
    `Smiley+Photograph (${eSm.perHandScore}) debe superar a RedCard(+6)+Photograph (${eRc.perHandScore})`);

  // 2. Photograph[POLY] + Red Card(+60): Polychrome x1.5 multiplies slot mult while Photo ability does not
  const photoBase = mkShopState({
    jokers: [mkJoker('rc', 'red_card', 'base', { mult: 60 }), mkJoker('ph', 'photograph', 'base')],
    twoPairLevel: { level: 2, chips: 40, mult: 3 },
  });
  const photoPoly = mkShopState({
    jokers: [mkJoker('rc', 'red_card', 'base', { mult: 60 }), mkJoker('ph', 'photograph', 'polychrome')],
    twoPairLevel: { level: 2, chips: 40, mult: 3 },
  });
  const eBase = estimatePartialRunScore(photoBase, opts);
  const ePoly = estimatePartialRunScore(photoPoly, opts);
  // Ratio must be exactly ~1.5x (Polychrome sits in slotXMult phase!)
  const ratio = ePoly.perHandScore / eBase.perHandScore;
  assert.ok(ratio > 1.48 && ratio < 1.52,
    `Polychrome en Photograph debe aplicar ~1.5x en fase slot (ratio=${ratio.toFixed(4)})`);

  // 3. Steel in hand (heldXMult) multiplies Shoot the Moon (heldPlusMult) but NOT Red Card (slotPlusMult)
  const steelDeck = standard52().map((c, i) => (i < 13 ? { ...c, enhancement: 'steel' as const } : c));
  const steelShoot = mkShopState({
    cards: steelDeck,
    jokers: [mkJoker('stm', 'shoot_the_moon')], // +8.45 held mult
    twoPairLevel: { level: 1, chips: 20, mult: 2 },
  });
  const steelRed = mkShopState({
    cards: steelDeck,
    jokers: [mkJoker('rc', 'red_card', 'base', { mult: 9 })], // +9 slot mult (>8.45 unmultiplied!)
    twoPairLevel: { level: 1, chips: 20, mult: 2 },
  });
  const eShoot = estimatePartialRunScore(steelShoot, opts);
  const eRed = estimatePartialRunScore(steelRed, opts);
  assert.ok(eShoot.perHandScore > eRed.perHandScore,
    `Steel debe multiplicar Shoot the Moon (${eShoot.perHandScore}) y NO Red Card (${eRed.perHandScore})`);

  // 4. Plasma Deck balances chips and phased finalMult (chooses Full House L1: 40+42=82 chips, 4*1.75+60=67 mult -> floor((82+67)/2)^2 = 74^2 = 5476)
  const plasma = mkShopState({
    deckId: 'plasma',
    jokers: [mkJoker('rc', 'red_card', 'base', { mult: 60 }), mkJoker('ph', 'photograph', 'base')],
    twoPairLevel: { level: 2, chips: 40, mult: 3 },
  });
  const ePlasma = estimatePartialRunScore(plasma, opts);
  assert.equal(ePlasma.bestHand, 'full_house');
  assert.equal(ePlasma.perHandScore, 5476);
});

test('BUG-03: FJ54AWCB shape — j_half yields +0 Mult vs The Psychic (including visibleBoss from Small/Big), +20 otherwise or with Chicot', () => {
  const opts = { calibrated: true, shop2B: true, strictObservedCounters: true };
  const makePairOnly = (kind: 'small' | 'big' | 'boss', bossId: string, withChicot = false) => mkShopState({
    kind,
    bossId,
    jokers: withChicot ? [mkJoker('h', 'half_joker'), mkJoker('c', 'chicot')] : [mkJoker('h', 'half_joker')],
    twoPairLevel: { level: 1, chips: 1, mult: 1 },
  });

  const noHalfPsychic = mkShopState({ kind: 'boss', bossId: 'the_psychic', jokers: [], twoPairLevel: { level: 1, chips: 1, mult: 1 } });
  const halfPsychic = makePairOnly('boss', 'the_psychic', false);
  const halfNeutral = makePairOnly('boss', 'the_wall', false);
  const halfChicot = makePairOnly('boss', 'the_psychic', true);
  const halfSmallBeforePsychic = makePairOnly('small', 'the_psychic', false);

  const eNoHalf = estimatePartialRunScore(noHalfPsychic, opts);
  const ePsychic = estimatePartialRunScore(halfPsychic, opts);
  const eNeutral = estimatePartialRunScore(halfNeutral, opts);
  const eChicot = estimatePartialRunScore(halfChicot, opts);
  const eSmall = estimatePartialRunScore(halfSmallBeforePsychic, opts);

  assert.equal(ePsychic.perHandScore, eNoHalf.perHandScore,
    'Half Joker debe aportar +0 Mult contra The Psychic');
  assert.ok(eNeutral.perHandScore > ePsychic.perHandScore * 3,
    'Half Joker debe seguir aportando +20 Mult contra jefe neutro');
  assert.ok(eChicot.perHandScore > ePsychic.perHandScore * 3,
    'Chicot debe reactivar Half Joker contra The Psychic');
  assert.ok(eSmall.logScoreToBoss < eSmall.logScoreToNextBlind - 0.5,
    'Desde Small Blind, logScoreToBoss contra The Psychic debe reflejar Half Joker desactivado');
});

test('Frozen rollback contract: utility-2.1-bt and uncalibrated proxy stay bit-for-bit identical', () => {
  const state = mkShopState({
    kind: 'boss',
    bossId: 'the_psychic',
    jokers: [
      mkJoker('rc', 'red_card', 'base', { mult: 60 }),
      mkJoker('ph', 'photograph', 'base'),
      mkJoker('h', 'half_joker'),
    ],
    twoPairLevel: { level: 2, chips: 40, mult: 3 },
  });

  const pDefault = estimatePartialRunScore(state);
  const pFalse = estimatePartialRunScore(state, { calibrated: false });
  assert.deepEqual(pDefault, pFalse);
  // Uncalibrated keeps flat mult * xmult (3 + 60) * 1.75 = 110.25 (NOT phased 3*1.75 + 60 = 65.25).
  assert.ok(pDefault.perHandScore > 7500, `Ruta no calibrada debe mantenerse intacta (obtuvo ${pDefault.perHandScore})`);

  const btDirect = assessShopShadow(state, { model: UTILITY_MODEL_V2_1_BT });
  const btRollback = assessRunWithActiveShopPolicy(state, undefined, 10_000, undefined, 'utility-2.1-bt');
  assert.deepEqual(btRollback.shop, btDirect.shop);
});

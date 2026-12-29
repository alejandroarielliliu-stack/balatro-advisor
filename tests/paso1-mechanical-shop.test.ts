import test from 'node:test';
import assert from 'node:assert/strict';
import { createNewRun } from '../src/run/start.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { extractStrategicFeatures } from '../src/advisor/strategic-features.js';
import { planJokerOrderCanonical } from '../src/advisor/shadow22/transition.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { known } from './helpers.js';

function makeShopState(opts: {
  ante: number;
  nextKind?: 'small' | 'big' | 'boss';
  money: number;
  jokers?: { id: string; edition?: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative'; counters?: Record<string, number> }[];
  cardOffers?: { offerId: string; catalogId: string; price: number; couponed?: boolean; stickers?: string[] }[];
  vouchers?: string[];
  rerollCost?: number;
  bossId?: string;
  target?: number;
}): GameStateV02 {
  const created = createNewRun({ runId: 'paso1-test', updatedAt: '2026-12-28T00:00:00Z', deckId: 'blue', stakeId: 'white', profileConfirmed: true });
  assert.equal(created.ok, true);
  const st = created.value;
  st.phase = 'shop';
  const nextKind = opts.nextKind ?? 'big';
  st.phaseData = { origin: known({ ante: opts.ante, kind: nextKind === 'boss' ? 'big' : 'small' }) };
  st.observed.money = known(opts.money);
  st.observed.nextBlind = known({
    ante: opts.ante,
    kind: nextKind,
    bossId: known(opts.bossId ?? (nextKind === 'boss' ? 'crimson_heart' : 'none')),
    target: known(opts.target ?? (opts.ante >= 8 ? 100000 : opts.ante >= 5 ? 16500 : 600)),
    reward: known(4),
  });
  st.observed.visibleBoss = known({
    ante: opts.ante,
    kind: 'boss',
    bossId: known(opts.bossId ?? 'crimson_heart'),
    target: known(opts.target ?? (opts.ante >= 8 ? 100000 : opts.ante >= 5 ? 22000 : 600)),
    reward: known(5),
  });
  st.observed.outOfScope = known({ vouchers: opts.vouchers ?? [], consumables: [], pendingTags: [], otherModifiers: [] });
  const jcPrev = st.observed.jokerContext?.status === 'known' ? st.observed.jokerContext.value : {};
  st.observed.jokerContext = known({
    ...jcPrev,
    rerollCost: known(opts.rerollCost ?? 5),
    visibleRerollCost: known(opts.rerollCost ?? 5),
    consumables: known([]),
    consumableSlots: known(2),
  });
  const jokers: JokerInstance[] = (opts.jokers ?? []).map((spec, idx) => {
    const inst = freshJokerInstance(spec.id, `j-${idx}`, spec.edition ?? 'base', st);
    if (spec.counters) {
      for (const [k, v] of Object.entries(spec.counters)) inst.counters[k] = known(v);
    }
    return inst;
  });
  st.observed.jokers = known(jokers);
  st.observed.shop = known({
    shopId: 'shop-paso1',
    ignoredOtherOffers: [],
    cardOffers: (opts.cardOffers ?? []).map(o => ({
      offerId: o.offerId,
      kind: 'joker' as const,
      catalogId: o.catalogId,
      label: o.catalogId,
      edition: known('base'),
      stickers: known(o.stickers ?? []),
      price: known(o.price),
      ...(o.couponed ? { couponed: true } : {}),
    })),
    voucherOffers: [],
    packOffers: [],
  });
  return st;
}

const B2_FEAT_OPTS = {
  calibrated: true,
  mcRegime: true,
  strictObservedCounters: true,
  shop2B: true,
  nextBlindScenario: true,
  continuousDeficit: true,
  swapOpportunityCost: true,
  cashOnce: true,
};

test('F-01 + F-29: addsActiveXMult excludes Campfire swap-sale ticks and Ancient Joker bestHand-switch artifacts, while preserving genuine xMult gains', () => {
  // 1) F-01: Campfire (X1.0) on board + swap Half Joker -> Droll Joker must NOT credit +0.25x Campfire bump as addsActiveXMult
  const campfireState = makeShopState({
    ante: 7,
    nextKind: 'small',
    money: 20,
    jokers: [
      { id: 'half_joker', counters: {} },
      { id: 'campfire', counters: { x100: 100 } },
      { id: 'abstract_joker', counters: {} },
      { id: 'odd_todd', counters: {} },
      { id: 'sly', counters: {} },
    ],
    cardOffers: [
      { offerId: 'off-droll', catalogId: 'droll', price: 4 },
      { offerId: 'off-cav', catalogId: 'cavendish', price: 4 },
    ],
  });
  const cands1 = generateShopCandidates(campfireState);
  const swapDroll = cands1.find(c => c.action.actionId === 'swap_joker:j-0:off-droll')!;
  const swapCav = cands1.find(c => c.action.actionId === 'swap_joker:j-0:off-cav')!;
  assert.ok(swapDroll && swapCav);
  const featDroll = extractStrategicFeatures(campfireState, swapDroll, B2_FEAT_OPTS);
  const featCav = extractStrategicFeatures(campfireState, swapCav, B2_FEAT_OPTS);
  assert.equal(featDroll.values.addsActiveXMult, 0, 'F-01: Campfire +0.25x temporal en swap a comodín plano no debe inflar addsActiveXMult');
  assert.equal(featCav.values.addsActiveXMult, 1, 'F-01: swap real a Cavendish X3 debe mantener addsActiveXMult = 1 incluso con Campfire en mesa');

  // 2) F-29: Ancient Joker on board + buy_joker Droll (+10 Mult Flush) OR swap Joker -> Gros Michel (+15 Mult)
  // flips bestHand three_kind -> flush, which must NOT credit addsActiveXMult!
  const ancientBuyState = makeShopState({
    ante: 5,
    nextKind: 'big',
    money: 19,
    jokers: [
      { id: 'banner' },
      { id: 'scholar' },
      { id: 'half_joker' },
      { id: 'ancient', counters: { suit: 2 } },
    ],
    cardOffers: [{ offerId: 'off-droll', catalogId: 'droll', price: 3 }],
  });
  const buyDroll = generateShopCandidates(ancientBuyState).find(c => c.action.actionId === 'buy_joker:off-droll')!;
  assert.ok(buyDroll);
  const featBuyDroll = extractStrategicFeatures(ancientBuyState, buyDroll, B2_FEAT_OPTS);
  assert.equal(featBuyDroll.values.addsActiveXMult, 0, 'F-29: comprar Droll Joker con Ancient en mesa no debe acreditar addsActiveXMult por cambio de bestHand');

  const ancientSwapState = makeShopState({
    ante: 4,
    nextKind: 'small',
    money: 17,
    jokers: [
      { id: 'scholar' },
      { id: 'half_joker' },
      { id: 'joker' },
      { id: 'ancient', counters: { suit: 1 } },
      { id: 'banner' },
    ],
    cardOffers: [{ offerId: 'off-gm', catalogId: 'gros_michel', price: 5 }],
  });
  const swapGm = generateShopCandidates(ancientSwapState).find(c => c.action.actionId === 'swap_joker:j-2:off-gm')!;
  assert.ok(swapGm);
  const featSwapGm = extractStrategicFeatures(ancientSwapState, swapGm, B2_FEAT_OPTS);
  assert.equal(featSwapGm.values.addsActiveXMult, 0, 'F-29: swap Joker -> Gros Michel con Ancient en mesa no debe acreditar addsActiveXMult');
});

test('F-20: final boss shop reroll respects exact 1.0.1o-FULL post-reroll purchasing power (minBuy..fullBuy, vouchers, Astronomer, Credit Card)', () => {
  // 1) Dead reroll to $0 or $2 (below $3 Planet/Tarot floor without discount) -> 0 rerollOverCapValue AND 0 revealsHiddenInfo
  for (const [money, rr] of [[8, 8], [7, 5], [1, 1]] as const) {
    const st = makeShopState({
      ante: 8,
      nextKind: 'boss',
      money,
      rerollCost: rr,
      vouchers: rr === 1 ? ['v_reroll_surplus', 'v_reroll_glut'] : [],
      jokers: [{ id: 'red_card', counters: { mult: 54 } }],
    });
    const reroll = generateShopCandidates(st).find(c => c.action.kind === 'reroll')!;
    assert.ok(reroll);
    const fv = extractStrategicFeatures(st, reroll, B2_FEAT_OPTS);
    assert.equal(fv.values.rerollOverCapValue, 0, `F-20: reroll $${money} -> $${money - rr} sin descuento no puede comprar ni Planeta/Tarot ($3)`);
    assert.equal(fv.values.revealsHiddenInfo, 0, `F-20: revelar cartas inasequibles en tienda final ($${money} -> $${money - rr}) tiene valor informativo 0`);
  }

  // 2) Partial purchasing power ($3..$5 standard: e.g. $12 rr=$7 -> $5) -> scaled positive value (0.6..0.9 < 1.2)
  const stFive = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 12,
    rerollCost: 7,
    jokers: [{ id: 'red_card', counters: { mult: 54 } }],
  });
  const fvFive = extractStrategicFeatures(stFive, generateShopCandidates(stFive).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS);
  assert.equal(fvFive.values.rerollOverCapValue, 0.9, 'F-20: $12 rr=$7 -> $5 permite comprar Planeta/Tarot/comodín barato (0.9)');

  const stThree = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 8,
    rerollCost: 5,
    jokers: [{ id: 'red_card', counters: { mult: 54 } }],
  });
  const fvThree = extractStrategicFeatures(stThree, generateShopCandidates(stThree).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS);
  assert.equal(fvThree.values.rerollOverCapValue, 0.6, 'F-20: $8 rr=$5 -> $3 permite comprar Planeta/Tarot ($3) con valor moderado (0.6)');

  // 3) Clearance Sale (-25%): minBuy=$2, fullBuy=$4; $1 -> 0, $2 -> 0.6, $4 -> 1.2
  const stClearLow = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 6,
    rerollCost: 5,
    vouchers: ['v_clearance_sale'],
    jokers: [{ id: 'red_card', counters: { mult: 54 } }],
  });
  assert.equal(
    extractStrategicFeatures(stClearLow, generateShopCandidates(stClearLow).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS).values.rerollOverCapValue,
    0,
    'F-20: con Clearance Sale, after=$1 < $2 debe dar 0',
  );

  const stClearTwo = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 6,
    rerollCost: 4,
    vouchers: ['v_clearance_sale', 'v_reroll_surplus'],
    jokers: [{ id: 'red_card', counters: { mult: 54 } }],
  });
  assert.equal(
    extractStrategicFeatures(stClearTwo, generateShopCandidates(stClearTwo).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS).values.rerollOverCapValue,
    0.6,
    'F-20: con Clearance Sale, after=$2 compra Planeta/Tarot ($2) -> 0.6',
  );

  const stClearFour = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 12,
    rerollCost: 8,
    vouchers: ['v_clearance_sale'],
    jokers: [{ id: 'red_card', counters: { mult: 54 } }],
  });
  assert.equal(
    extractStrategicFeatures(stClearFour, generateShopCandidates(stClearFour).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS).values.rerollOverCapValue,
    1.2,
    'F-20: con Clearance Sale, after=$4 alcanza presupuesto completo de comodín ($4) -> 1.2',
  );

  // 4) Astronomer ($0 Planets) allows after=$0 -> 0.6; Credit Card (+$20 credit) allows after=$0 -> 1.2 while maxed -$20 -> 0
  const stAstro = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 5,
    rerollCost: 5,
    jokers: [{ id: 'astronomer' }],
  });
  assert.equal(
    extractStrategicFeatures(stAstro, generateShopCandidates(stAstro).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS).values.rerollOverCapValue,
    0.6,
    'F-20: con Astronomer, after=$0 sigue permitiendo Planetas gratis ($0)',
  );

  const stCreditMaxed = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: -15,
    rerollCost: 5,
    jokers: [{ id: 'credit_card' }],
  });
  assert.equal(
    extractStrategicFeatures(stCreditMaxed, generateShopCandidates(stCreditMaxed).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS).values.rerollOverCapValue,
    0,
    'F-20: con Credit Card agotada (-$15 rr=$5 -> -$20, spendable=$0) debe dar 0',
  );

  // 5) Full standard budget ($6+) preserves exact 1.2
  const stEnough = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 15,
    rerollCost: 5,
    jokers: [{ id: 'red_card', counters: { mult: 54 } }],
  });
  const fvEnough = extractStrategicFeatures(stEnough, generateShopCandidates(stEnough).find(c => c.action.kind === 'reroll')!, B2_FEAT_OPTS);
  assert.equal(fvEnough.values.rerollOverCapValue, 1.2, 'F-20: reroll con moneyAfter >= 6 en tienda final A8 conserva rerollOverCapValue = 1.2');
});

test('F-32: $0 free safe utility joker (Burglar without Banner/Burnt) exempts isPureUtilityEarly, while paid or conflicting Burglar keeps penalty', () => {
  const freeBurglarState = makeShopState({
    ante: 1,
    nextKind: 'boss',
    money: 5,
    jokers: [{ id: 'crafty' }],
    cardOffers: [{ offerId: 'off-burg', catalogId: 'burglar', price: 0, couponed: true }],
  });
  const freeCand = generateShopCandidates(freeBurglarState).find(c => c.action.actionId === 'buy_joker:off-burg')!;
  assert.ok(freeCand);
  const fvFree = extractStrategicFeatures(freeBurglarState, freeCand, B2_FEAT_OPTS);
  assert.equal(fvFree.values.isPureUtilityEarly, 0, 'F-32: Burglar $0 sin conflictos y con huecos libres no debe recibir penalización isPureUtilityEarly');

  const conflictBurglarState = makeShopState({
    ante: 1,
    nextKind: 'boss',
    money: 5,
    jokers: [{ id: 'banner' }],
    cardOffers: [{ offerId: 'off-burg', catalogId: 'burglar', price: 0, couponed: true }],
  });
  const conflictCand = generateShopCandidates(conflictBurglarState).find(c => c.action.actionId === 'buy_joker:off-burg')!;
  const fvConflict = extractStrategicFeatures(conflictBurglarState, conflictCand, B2_FEAT_OPTS);
  assert.equal(fvConflict.values.isPureUtilityEarly, 1, 'F-32: Burglar $0 con Banner en mesa mantiene la penalización por conflicto');

  const paidBurglarState = makeShopState({
    ante: 1,
    nextKind: 'boss',
    money: 10,
    jokers: [{ id: 'crafty' }],
    cardOffers: [{ offerId: 'off-burg', catalogId: 'burglar', price: 6 }],
  });
  const paidCand = generateShopCandidates(paidBurglarState).find(c => c.action.actionId === 'buy_joker:off-burg')!;
  const fvPaid = extractStrategicFeatures(paidBurglarState, paidCand, B2_FEAT_OPTS);
  assert.equal(fvPaid.values.isPureUtilityEarly, 1, 'F-32: Burglar pagado ($6) en A1 conserva isPureUtilityEarly = 1');
});

test('F-10 canonical parity: planJokerOrderCanonical places SLOT_XMULT+HOLOGRAPHIC left of non-Holo xMult jokers', () => {
  const st = makeShopState({
    ante: 8,
    nextKind: 'big',
    money: 10,
    jokers: [
      { id: 'square', counters: { chips: 84 } },
      { id: 'ramen', counters: { x100: 200 } },
      { id: 'blackboard' },
      { id: 'constellation', edition: 'holographic', counters: { x100: 130 } },
    ],
  });
  const jokers = st.observed.jokers.status === 'known' ? st.observed.jokers.value : [];
  const res = planJokerOrderCanonical(jokers, { context: { money: 10, handsLeft: 5, discardsLeft: 3, jokerSlots: 5 } });
  assert.equal(res.changed, true, 'Debe proponer reordenamiento para mover Constellation[HOLO] a la izquierda de Ramen y Blackboard');
  const ids = res.ordered.map(j => j.catalogId);
  const posConst = ids.indexOf('constellation');
  const posRamen = ids.indexOf('ramen');
  const posBlack = ids.indexOf('blackboard');
  assert.ok(posConst < posRamen && posConst < posBlack, `Constellation[HOLO] debe ir antes de Ramen y Blackboard (order=${JSON.stringify(ids)})`);
});

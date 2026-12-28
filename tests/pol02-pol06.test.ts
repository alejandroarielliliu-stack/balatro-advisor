import test from 'node:test';
import assert from 'node:assert/strict';
import { createNewRun } from '../src/run/start.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { extractStrategicFeatures } from '../src/advisor/strategic-features.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { shopAnte } from '../src/advisor/shop-fallback.js';
import { shopDeckHygiene } from '../src/advisor/deck-hygiene.js';
import { assessSkipBudget } from '../src/advisor/skip-tag-budget.js';
import { decideConfiguredSkipTag } from '../src/advisor/blind-tag-guidance.js';
import { classifyHandIntentFromStats } from '../src/advisor/hand-intent.js';
import { evaluatePackOfferEv } from '../src/advisor/pack-ev.js';
import { estimateFastBlindMc } from '../src/advisor/fast-blind-mc.js';
import { assessShopWithSelectiveSim } from '../src/advisor/selective-sim.js';
import { UTILITY_MODEL_B2_BT } from '../src/advisor/models/utility-b2-bt.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known } from './helpers.js';

function makeShopState(opts: {
  ante: number;
  nextKind?: 'small' | 'big' | 'boss';
  originAnte?: number;
  originKind?: 'small' | 'big' | 'boss';
  money: number;
  jokers?: { id: string; counters?: Record<string, number> }[];
  cardOffers?: { offerId: string; catalogId: string; price: number }[];
  voucherOffers?: { offerId: string; catalogId: string; price: number }[];
  packOffers?: { offerId: string; catalogId: string; price: number }[];
  rerollCost?: number;
  vouchers?: string[];
  bossId?: string;
  target?: number;
}): GameStateV02 {
  const created = createNewRun({ runId: 'pol-test', updatedAt: '2026-12-28T00:00:00Z', deckId: 'red', stakeId: 'white', profileConfirmed: true });
  assert.equal(created.ok, true);
  const st = created.value;
  st.phase = 'shop';
  st.phaseData = {
    origin: known({ ante: opts.originAnte ?? opts.ante, kind: opts.originKind ?? 'small' }),
  };
  st.observed.money = known(opts.money);
  const nextKind = opts.nextKind ?? 'big';
  st.observed.nextBlind = known({
    ante: opts.ante,
    kind: nextKind,
    bossId: known(opts.bossId ?? (nextKind === 'boss' ? 'the_hook' : 'none')),
    target: known(opts.target ?? (opts.ante >= 7 ? 50000 : opts.ante >= 5 ? 15000 : 800)),
    reward: known(4),
  });
  st.observed.visibleBoss = known({
    ante: opts.ante,
    kind: 'boss',
    bossId: known(opts.bossId ?? 'the_hook'),
    target: known(opts.target ?? (opts.ante >= 7 ? 70000 : opts.ante >= 5 ? 20000 : 1200)),
    reward: known(5),
  });
  st.observed.outOfScope = known({
    vouchers: opts.vouchers ?? [],
    consumables: [],
    pendingTags: [],
    otherModifiers: [],
  });
  const jcPrev = st.observed.jokerContext?.status === 'known' ? st.observed.jokerContext.value : {};
  st.observed.jokerContext = known({
    ...jcPrev,
    rerollCost: known(opts.rerollCost ?? 5),
    visibleRerollCost: known(opts.rerollCost ?? 5),
    consumables: known([]),
    consumableSlots: known(2),
    tarotsUsed: known(1),
  });
  const jList = (opts.jokers ?? []).map((spec, idx) => {
    const inst = freshJokerInstance(spec.id, `j-${idx}`, 'base', st);
    if (spec.counters) {
      for (const [k, v] of Object.entries(spec.counters)) {
        inst.counters[k] = known(v);
      }
    }
    return inst;
  });
  st.observed.jokers = known(jList);
  st.observed.shop = known({
    shopId: `shop-${opts.ante}`,
    cardOffers: (opts.cardOffers ?? []).map(o => ({
      offerId: o.offerId,
      kind: 'joker' as const,
      catalogId: o.catalogId,
      label: o.catalogId,
      price: known(o.price),
      edition: known('base' as const),
      stickers: known([]),
    })),
    voucherOffers: (opts.voucherOffers ?? []).map(o => ({
      offerId: o.offerId,
      catalogId: o.catalogId,
      price: known(o.price),
    })),
    packOffers: (opts.packOffers ?? []).map(o => ({
      offerId: o.offerId,
      catalogId: o.catalogId,
      price: known(o.price),
    })),
    ignoredOtherOffers: [],
  });
  return st;
}

test('POL-02 (Bull/Bootstraps): rerollOverCapValue=0 y selective-sim simula el impacto real de gastar caja en reroll/pack', () => {
  const st = makeShopState({
    ante: 7,
    nextKind: 'big',
    money: 63,
    jokers: [{ id: 'bull' }, { id: 'joker' }],
    packOffers: [{ offerId: 'pk-1', catalogId: 'arcana-normal', price: 4 }],
    rerollCost: 5,
    target: 35000,
  });
  const baseProxy = estimatePartialRunScore(st, { shop2B: true });
  const cands = generateShopCandidates(st);
  const reroll = cands.find(c => c.action.kind === 'reroll');
  assert.ok(reroll);
  const fv = extractStrategicFeatures(st, reroll, { baseProxy, shop2B: true });
  assert.equal(fv.values.rerollOverCapValue, 0, 'Con Bull poseído, rerollOverCapValue debe ser 0 aunque haya superávit sobre el tope.');

  // Selective simulation must NOT skip paid reroll/open_pack as reason="reveal" when owning Bull.
  const simRes = assessShopWithSelectiveSim(st, {
    model: UTILITY_MODEL_B2_BT,
    shop2B: true,
    selectiveSim: {
      engine: 'fast-mc',
      shop2B: true,
      samples: 16,
      maxCandidates: 6,
      budgetMs: 250,
      uncertaintyThreshold: 0,
    },
  });
  const skippedReroll = simRes.selectiveSim.skippedCandidates.find(s => s.kind === 'reroll' && s.reason === 'reveal');
  assert.equal(skippedReroll, undefined, 'Con Bull poseído, reroll pagado no debe saltarse como reveal en selective-sim.');
});

test('POL-03 (B2.6 escalado tardío + Mystic Summit MC): decaimiento por Ante en escaladores +0 y activación de Mystic Summit en MC', () => {
  const stLate = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 30,
    jokers: [{ id: 'blue_joker' }],
    cardOffers: [
      { offerId: 'o-green', catalogId: 'green_joker', price: 4 },
      { offerId: 'o-cav', catalogId: 'cavendish', price: 4 },
    ],
  });
  const baseLate = estimatePartialRunScore(stLate, { shop2B: true });
  const candsLate = generateShopCandidates(stLate);
  const buyGreen = candsLate.find(c => c.boughtJokerCatalogId === 'green_joker');
  const buyCav = candsLate.find(c => c.boughtJokerCatalogId === 'cavendish');
  assert.ok(buyGreen && buyCav);
  const fGreen = extractStrategicFeatures(stLate, buyGreen, { baseProxy: baseLate, shop2B: true });
  const fCav = extractStrategicFeatures(stLate, buyCav, { baseProxy: baseLate, shop2B: true });
  assert.equal(fGreen.values.addsScalingPotential, 0, 'En Ante 8, comprar Green Joker en +0 debe tener addsScalingPotential = 0.');
  assert.ok((fCav.values.addsScalingPotential ?? 0) >= 1.0, 'En Ante 8, Cavendish inmediato conserva su crédito completo.');

  // Mystic Summit MC burns discards cleanly to activate +15 Mult.
  const stMystic = makeShopState({
    ante: 3,
    nextKind: 'big',
    money: 15,
    jokers: [{ id: 'mystic_summit' }],
    target: 2400,
  });
  const mc = estimateFastBlindMc(stMystic, { samples: 32 });
  assert.equal(mc.status, 'estimated');
  assert.ok(mc.winProb >= 0.7, `Mystic Summit con descartes disponibles debe activar +15 Mult en MC (winProb=${mc.winProb}).`);
});

test('POL-04 (shopAnte post-jefe + atenuación de reroll-manía en endgame)', () => {
  const postA6Boss = makeShopState({
    ante: 7,
    nextKind: 'small',
    originAnte: 6,
    originKind: 'boss',
    money: 50,
  });
  assert.equal(shopAnte(postA6Boss), 7, 'Tras vencer al Jefe de Ante 6, shopAnte debe devolver 7 (endgame), no 6.');

  // Endgame reroll streak attenuation when pBoss >= 95% and rerollCost=$9 (4 rerolls taken).
  const stStreak = makeShopState({
    ante: 7,
    nextKind: 'big',
    money: 60,
    jokers: [{ id: 'cavendish' }],
    rerollCost: 9,
  });
  const baseProxy = estimatePartialRunScore(stStreak, { shop2B: true });
  const reroll = generateShopCandidates(stStreak).find(c => c.action.kind === 'reroll');
  assert.ok(reroll);
  const holdSim: SimulationSignal = {
    baseWinRate: 0.96,
    candidateWinRate: 0.96,
    candidateSpareHandRate: 0.5,
    scenario: { ante: 7, blindKind: 'big', targetChips: 50000, bossName: null },
    samples: 32,
    provenance: 'simulated',
  };
  const simMap = new Map<string, SimulationSignal>([['hold', holdSim]]);
  const fv = extractStrategicFeatures(stStreak, reroll, {
    baseProxy,
    mcRegime: true,
    shop2B: true,
    simByActionId: simMap,
  });
  assert.equal(fv.values.rerollOverCapValue, 0, 'Con pBoss=96% y racha de 4 rerolls en endgame, rerollOverCapValue debe anularse.');
});

test('POL-05 (Vales con anti-sinergia, Money Tree tardío y skips de ciega fuera de contexto)', () => {
  // Wasteful with Burglar -> 0; with Green Joker in survival -> <= 0.15
  const stBurglar = makeShopState({
    ante: 5,
    money: 30,
    jokers: [{ id: 'burglar' }],
    voucherOffers: [{ offerId: 'v-w', catalogId: 'v_wasteful', price: 10 }],
  });
  const buyWasteful = generateShopCandidates(stBurglar).find(c => c.action.kind === 'buy_voucher');
  assert.ok(buyWasteful);
  const fBurglar = extractStrategicFeatures(stBurglar, buyWasteful, {
    baseProxy: estimatePartialRunScore(stBurglar, { shop2B: true }),
    shop2B: true,
  });
  assert.equal(fBurglar.values.voucherPersistentValue, 0, 'Wasteful con Burglar (0 descartes) debe valer 0.');

  const stGreen = makeShopState({
    ante: 5,
    money: 30,
    jokers: [{ id: 'green_joker' }],
    voucherOffers: [{ offerId: 'v-w', catalogId: 'v_wasteful', price: 10 }],
  });
  const buyWastefulG = generateShopCandidates(stGreen).find(c => c.action.kind === 'buy_voucher');
  assert.ok(buyWastefulG);
  const fGreen = extractStrategicFeatures(stGreen, buyWastefulG, {
    baseProxy: estimatePartialRunScore(stGreen, { shop2B: true }),
    shop2B: true,
  });
  assert.ok((fGreen.values.voucherPersistentValue ?? 1) <= 0.15, 'Wasteful con Green Joker en survival debe penalizarse.');

  // Paint Brush in survival with pBoss 0% -> 0%
  const stPaint = makeShopState({
    ante: 7,
    money: 30,
    jokers: [{ id: 'joker' }],
    voucherOffers: [{ offerId: 'v-p', catalogId: 'v_paint_brush', price: 10 }],
  });
  const buyPaint = generateShopCandidates(stPaint).find(c => c.action.kind === 'buy_voucher');
  assert.ok(buyPaint);
  const zeroSim: SimulationSignal = {
    baseWinRate: 0,
    candidateWinRate: 0,
    candidateSpareHandRate: 0,
    scenario: { ante: 7, blindKind: 'boss', targetChips: 70000, bossName: 'The Hook' },
    samples: 32,
    provenance: 'simulated',
  };
  const fPaint = extractStrategicFeatures(stPaint, buyPaint, {
    baseProxy: estimatePartialRunScore(stPaint, { shop2B: true }),
    mcRegime: true,
    simByActionId: new Map<string, SimulationSignal>([['hold', zeroSim], [buyPaint.action.actionId, zeroSim]]),
    shop2B: true,
  });
  assert.ok((fPaint.values.voucherPersistentValue ?? 1) <= 0.2, 'Paint Brush en survival con pBoss 0%->0% debe caer a <=0.2.');

  // Telescope in Ante 8 -> 0.15 (or 0 at final boss)
  const stTele = makeShopState({
    ante: 8,
    nextKind: 'big',
    money: 30,
    jokers: [{ id: 'joker' }],
    voucherOffers: [{ offerId: 'v-t', catalogId: 'v_telescope', price: 10 }],
  });
  const buyTele = generateShopCandidates(stTele).find(c => c.action.kind === 'buy_voucher');
  assert.ok(buyTele);
  const fTele = extractStrategicFeatures(stTele, buyTele, {
    baseProxy: estimatePartialRunScore(stTele, { shop2B: true }),
    shop2B: true,
  });
  assert.ok((fTele.values.voucherPersistentValue ?? 1) <= 0.2, 'Telescope en Ante 8 con <=2 tiendas debe atenuarse.');

  // Money Tree veto in Ante 6+
  const stTree = makeShopState({
    ante: 6,
    money: 40,
    vouchers: ['v_seed_money'],
    voucherOffers: [{ offerId: 'v-mt', catalogId: 'v_money_tree', price: 10 }],
  });
  const buyTree = generateShopCandidates(stTree).find(c => c.action.kind === 'buy_voucher');
  assert.ok(buyTree);
  const hygiene = shopDeckHygiene(stTree).evaluate(buyTree);
  assert.equal(hygiene.permitted, false, 'v_money_tree en Ante >= 6 debe ser vetado por deck-hygiene.');
  assert.equal(hygiene.vetoReason, 'late_money_tree');

  // Double Voucher Tag skip blocked on Big Blind when already carrying a pending tag_voucher with $45
  const created = createNewRun({ runId: 'skip-pol05', updatedAt: '2026-12-28T00:00:00Z', deckId: 'red', stakeId: 'white', profileConfirmed: true });
  assert.equal(created.ok, true);
  const bState = created.value;
  bState.phase = 'blind_select';
  bState.observed.money = known(45);
  bState.observed.nextBlind = known({ ante: 5, kind: 'big', bossId: known('none'), target: known(16500), reward: known(4) });
  bState.observed.visibleBoss = known({ ante: 5, kind: 'boss', bossId: known('the_eye'), target: known(22000), reward: known(5) });
  bState.observed.jokerContext = known({ tags: known(['tag_voucher']) });
  assert.equal(assessSkipBudget(bState, 'tag_voucher').skip, false, 'No debe doble-saltar Big Blind por un segundo Voucher Tag con $45.');

  // Boss Tag on Ante 7 Big Blind against The Eye when raw score is <45% of boss target -> play to keep pre-boss shop
  const bBoss = structuredClone(bState);
  bBoss.observed.nextBlind = known({ ante: 7, kind: 'big', bossId: known('none'), target: known(52500), reward: known(4) });
  bBoss.observed.visibleBoss = known({ ante: 7, kind: 'boss', bossId: known('the_eye'), target: known(70000), reward: known(5) });
  bBoss.observed.jokerContext = known({ handCounts: { pair: known(10) } });
  const decBoss = decideConfiguredSkipTag(
    bBoss,
    { ante: 7, kind: 'big', bossId: known('none'), target: known(52500), reward: known(4) },
    'tag_boss',
    () => ({ status: 'estimated', target: 70000, estimatedPoints: 18000, handsSimulated: 4, samples: 8, winRate: 0, handBreakdown: [] }) as never,
  );
  assert.equal(decBoss?.skip, false, 'Con <45% de la meta contra The Eye en A7 Big Blind, debe jugar para conservar la tienda pre-jefe.');
});

test('POL-06 (Túnel de planetas + Red Card triple conteo)', () => {
  // FR26SN2V: Straight L2 (uses=1) must NOT hijack primary over Pair L1 (uses=15) / High Card L1 (uses=15) / Two Pair L1 (uses=9)!
  const intent = classifyHandIntentFromStats([
    { handId: 'straight', level: 2, uses: 1 },
    { handId: 'pair', level: 1, uses: 15 },
    { handId: 'high_card', level: 1, uses: 15 },
    { handId: 'two_pair', level: 1, uses: 9 },
  ]);
  assert.equal(intent.antiLevelLoopActive, true);
  assert.ok(!intent.backed.some(s => s.handId === 'straight'), 'Straight L2/1 con maxUses=15 no debe estar en backed ni secuestrar primary.');
  assert.notEqual(intent.primary, 'straight');

  // Red Card pack-ev: modest positive (not inflated to +1.6+ before scalesRedCard)
  const stRed = makeShopState({
    ante: 4,
    money: 30,
    jokers: [{ id: 'red_card' }, { id: 'joker' }, { id: 'joker' }, { id: 'joker' }, { id: 'joker' }],
    packOffers: [{ offerId: 'pk-b', catalogId: 'buffoon-normal', price: 4 }],
  });
  const packOffer = stRed.observed.shop.status === 'known' ? stRed.observed.shop.value.packOffers?.[0] : null;
  assert.ok(packOffer);
  const ev = evaluatePackOfferEv(stRed, packOffer, { simulated: false });
  assert.ok(ev && ev.netUtilityScore > 0 && ev.netUtilityScore < 1.2, `Red Card en sobre $4 debe dar EV moderado (fue ${ev?.netUtilityScore}).`);
});

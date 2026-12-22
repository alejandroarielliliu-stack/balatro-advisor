import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseState } from '../src/state/validation.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { jokerDefinition, standardDeck } from '../src/catalog/initial.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { extractStrategicFeatures } from '../src/advisor/strategic-features.js';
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
  nextKind?: 'small' | 'big' | 'boss';
  target?: number;
  jokers?: JokerInstance[];
  vouchersOwned?: string[];
  offers?: { offerId: string; catalogId: string; price: number; edition?: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative' }[];
  voucherOffers?: { offerId: string; catalogId: string; price: number }[];
  deckEnhancement?: { kind: 'lucky' | 'steel' | 'glass' | 'bonus'; count: number };
  deckUnknown?: boolean;
} = {}): GameStateV02 {
  const s = success(parseState(readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8'))) as GameStateV02;
  const ante = opts.ante ?? 4;
  const nextKind = opts.nextKind ?? 'small';
  s.schemaVersion = '0.2';
  s.phase = 'shop';
  s.phaseData = { origin: known({ ante: Math.max(1, ante - (nextKind === 'small' ? 1 : 0)), kind: nextKind === 'small' ? 'boss' : nextKind === 'big' ? 'small' : 'big' }) };
  s.observed.money = known(opts.money ?? 40);
  s.observed.resources.jokerSlots = known(opts.slots ?? 5);
  s.observed.jokers = known(opts.jokers ?? []);
  if (opts.deckUnknown) {
    s.observed.deck = { status: 'unknown', reason: 'H1 deck unknown' };
  } else {
    const cards = standardDeck();
    if (opts.deckEnhancement) {
      for (let i = 0; i < Math.min(opts.deckEnhancement.count, cards.length); i++) {
        cards[i] = { ...cards[i]!, enhancement: opts.deckEnhancement.kind };
      }
    }
    s.observed.deck = known({ cards });
  }
  if (opts.vouchersOwned && s.observed.outOfScope.status === 'known') {
    s.observed.outOfScope = known({ ...s.observed.outOfScope.value, vouchers: opts.vouchersOwned });
  }
  s.observed.nextBlind = known({
    ante,
    kind: nextKind,
    bossId: known(nextKind === 'boss' ? 'the_psychic' : 'none'),
    target: known(opts.target ?? 4000),
    reward: known(nextKind === 'boss' ? 5 : 4),
  });
  s.observed.shop = known({
    shopId: 'shop-2b2-test',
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

test('2B.2 (a) isSwapAction continuo: alivia upgrades claros con piso 0.35 y bloquea laterales, núcleos xMult/copiadores, marginalLog>=0.30, escaladores tardíos y caídas MC', () => {
  const base5 = makeShopState({
    ante: 4,
    nextKind: 'small',
    money: 45,
    slots: 5,
    target: 4000,
    jokers: [
      makeJoker('joker', { instanceId: 'j-weak' }), // +4 Mult (baja contribución marginal)
      makeJoker('half_joker', { instanceId: 'j-half' }), // +20 Mult
      makeJoker('sly', { instanceId: 'j-sly' }), // +50 Chips
      makeJoker('blueprint', { instanceId: 'j-bp' }), // copiador activo
      makeJoker('blackboard', { instanceId: 'j-bb' }), // núcleo xMult activo
    ],
    offers: [
      { offerId: 'o-holo', catalogId: 'hologram', price: 7 },
      { offerId: 'o-green', catalogId: 'green_joker', price: 4 },
      { offerId: 'o-lusty', catalogId: 'lusty_joker', price: 5 },
      { offerId: 'o-vamp', catalogId: 'vampire', price: 7 },
    ],
  });
  const cands = generateShopCandidates(base5, { simulated: false }, { shopCal2B: true });
  const getF = (actionId: string, extraCtx: Parameters<typeof extractStrategicFeatures>[2] = {}) => {
    const c = cands.find(x => x.action.actionId === actionId);
    assert.ok(c, `Falta candidato ${actionId}`);
    return extractStrategicFeatures(base5, c, {
      calibrated: true,
      mcRegime: true,
      strictObservedCounters: true,
      shopCal2B: true,
      ...extraCtx,
    });
  };

  // 1. Weak flat (+4 Mult) -> Hologram (shop-action XMult in A4): friction reduced cleanly, >= 0.35 floor.
  const fWeakToHolo = getF('swap_joker:j-weak:o-holo');
  assert.ok(fWeakToHolo.values.isSwapAction! >= 0.35 && fWeakToHolo.values.isSwapAction! < 0.65, `Esperado [0.35, 0.65), visto=${fWeakToHolo.values.isSwapAction}`);

  // 2. Weak flat (+4 Mult) -> Green Joker in Ante 4: moderate friction relief.
  const fWeakToGreen = getF('swap_joker:j-weak:o-green');
  assert.ok(fWeakToGreen.values.isSwapAction! >= 0.50 && fWeakToGreen.values.isSwapAction! < 0.85, `Esperado [0.50, 0.85), visto=${fWeakToGreen.values.isSwapAction}`);

  // 3. Lateral flat -> flat (Joker -> Lusty Joker, no scaling and < +0.12 log10): full friction 1.0 (anti-churn!).
  const fLateral = getF('swap_joker:j-weak:o-lusty');
  assert.equal(fLateral.values.isSwapAction, 1.0);

  // 4. Selling active copier (Blueprint) or static xMult core (Blackboard): NEVER reduced (stays 1.0).
  assert.equal(getF('swap_joker:j-bp:o-holo').values.isSwapAction, 1.0);
  assert.equal(getF('swap_joker:j-bb:o-holo').values.isSwapAction, 1.0);

  // 5. Dormant deck-dependent Vampire with 0 enhanced cards -> NO swap relief (stays 1.0).
  assert.equal(getF('swap_joker:j-weak:o-vamp').values.isSwapAction, 1.0);

  // 6. MC survival ceiling guard: 1.00 -> 0.86 (< base - 0.10) AND 0.92 -> 0.86 (< min(base - 0.05, 0.90)) force 1.0!
  const simDrop1 = new Map([['swap_joker:j-weak:o-holo', { baseWinRate: 1.0, candidateWinRate: 0.86, candidateSpareHandRate: 0.5 }]]);
  assert.equal(getF('swap_joker:j-weak:o-holo', { simByActionId: simDrop1 }).values.isSwapAction, 1.0);
  const simDrop2 = new Map([['swap_joker:j-weak:o-holo', { baseWinRate: 0.92, candidateWinRate: 0.86, candidateSpareHandRate: 0.5 }]]);
  assert.equal(getF('swap_joker:j-weak:o-holo', { simByActionId: simDrop2 }).values.isSwapAction, 1.0);
  // Safe 1.00 -> 0.9688 keeps relief.
  const simSafe = new Map([['swap_joker:j-weak:o-holo', { baseWinRate: 1.0, candidateWinRate: 0.9688, candidateSpareHandRate: 0.8 }]]);
  assert.ok(getF('swap_joker:j-weak:o-holo', { simByActionId: simSafe }).values.isSwapAction! < 0.65);

  // 7. Load-bearing flat joker (soldMarginalLog >= 0.30) keeps full 1.0!
  const pillarState = makeShopState({
    ante: 4,
    nextKind: 'small',
    money: 40,
    slots: 5,
    target: 4000,
    jokers: [
      makeJoker('half_joker', { instanceId: 'j-pillar' }), // sole +Mult source -> removing drops > 0.5 log10!
      makeJoker('juggler', { instanceId: 'j-u1' }),
      makeJoker('drunkard', { instanceId: 'j-u2' }),
      makeJoker('splash', { instanceId: 'j-u3' }),
      makeJoker('four_fingers', { instanceId: 'j-u4' }),
    ],
    offers: [{ offerId: 'o-holo', catalogId: 'hologram', price: 7 }],
  });
  const pillarCand = generateShopCandidates(pillarState, { simulated: false }, { shopCal2B: true })
    .find(c => c.action.actionId === 'swap_joker:j-pillar:o-holo')!;
  const fPillar = extractStrategicFeatures(pillarState, pillarCand, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(fPillar.values.isSwapAction, 1.0, 'Pieza central con soldMarginalLog >= 0.30 debe mantener fricción 1.0');

  // 8. Polychrome flat joker (active x1.5 multiplicative core) keeps full 1.0!
  const polyState = makeShopState({
    ante: 4,
    nextKind: 'small',
    money: 40,
    slots: 5,
    target: 4000,
    jokers: [
      makeJoker('joker', { instanceId: 'j-poly', edition: 'polychrome', sellValue: 3 }),
      makeJoker('half_joker', { instanceId: 'j-2' }),
      makeJoker('sly', { instanceId: 'j-3' }),
      makeJoker('zany', { instanceId: 'j-4' }),
      makeJoker('mad', { instanceId: 'j-5' }),
    ],
    offers: [{ offerId: 'o-holo', catalogId: 'hologram', price: 7 }],
  });
  const polyCand = generateShopCandidates(polyState, { simulated: false }, { shopCal2B: true })
    .find(c => c.action.actionId === 'swap_joker:j-poly:o-holo')!;
  const fPoly = extractStrategicFeatures(polyState, polyCand, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(fPoly.values.isSwapAction, 1.0, 'Polychrome activo (x1.5) no debe recibir descuento de swap');

  // 9. Late additive scaler (Green Joker fresh in Ante 8 Boss, roundsToAnte8 = 0) gets NO relief (1.0)!
  const lateA8 = makeShopState({
    ante: 8,
    nextKind: 'boss',
    money: 40,
    slots: 5,
    target: 100000,
    jokers: [
      makeJoker('joker', { instanceId: 'j-weak' }),
      makeJoker('half_joker', { instanceId: 'j-2' }),
      makeJoker('sly', { instanceId: 'j-3' }),
      makeJoker('blackboard', { instanceId: 'j-4' }),
      makeJoker('cavendish', { instanceId: 'j-5' }),
    ],
    offers: [
      { offerId: 'o-green', catalogId: 'green_joker', price: 4 },
      { offerId: 'o-holo', catalogId: 'hologram', price: 7 },
    ],
  });
  const lateCands = generateShopCandidates(lateA8, { simulated: false }, { shopCal2B: true });
  const fLateGreen = extractStrategicFeatures(lateA8, lateCands.find(c => c.action.actionId === 'swap_joker:j-weak:o-green')!, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true,
  });
  const fLateHolo = extractStrategicFeatures(lateA8, lateCands.find(c => c.action.actionId === 'swap_joker:j-weak:o-holo')!, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true,
  });
  assert.equal(fLateGreen.values.isSwapAction, 1.0, 'Green Joker nuevo en Ante 8 Boss no debe recibir descuento');
  assert.equal(fLateHolo.values.isSwapAction, 1.0, 'Hologram X1.0 nuevo en Ante 8 Boss no debe recibir descuento');

  // 10. Strict A2 parity: with shopCal2B omitted/false, isSwapAction remains strictly 1.0.
  const fA2 = extractStrategicFeatures(base5, cands.find(c => c.action.actionId === 'swap_joker:j-weak:o-holo')!, {
    calibrated: true, mcRegime: true, strictObservedCounters: true,
  });
  assert.equal(fA2.values.isSwapAction, 1.0);
});

test('2B.2 (b) Opción 1 horizonte futuro: modula solo holdExcessCashOverCap sin inflar closesBossGap ni regresionar Golden/vales/escaladores', () => {
  // Ante 4 Small: current A4 Boss (12k) is covered (~20k proxy), but A5 Boss (25k) has deficit!
  const a4Covered = makeShopState({
    ante: 4,
    nextKind: 'small',
    money: 35,
    slots: 5,
    target: 6000,
    jokers: [
      makeJoker('half_joker', { instanceId: 'j-1' }),
      makeJoker('sly', { instanceId: 'j-2' }),
      makeJoker('jolly', { instanceId: 'j-3' }),
    ],
    offers: [{ offerId: 'o-bb', catalogId: 'blackboard', price: 6 }],
  });
  const c4 = generateShopCandidates(a4Covered, { simulated: false }, { shopCal2B: true });
  const holdC = c4.find(c => c.action.kind === 'hold')!;
  const buyBb = c4.find(c => c.action.actionId === 'buy_joker:o-bb')!;

  const fHoldA2 = extractStrategicFeatures(a4Covered, holdC, { calibrated: true, mcRegime: true, strictObservedCounters: true });
  const fHold2B = extractStrategicFeatures(a4Covered, holdC, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.ok(fHold2B.values.holdExcessCashOverCap! > fHoldA2.values.holdExcessCashOverCap!, 'Con $35 (> cap $25) y déficit ante+1, holdExcessCashOverCap debe aumentar suavemente');

  // Option 1 invariant: closesBossGap MUST NOT fire from Ante + 1 boss (stays strictly on current Ante boss).
  const fBuyA2 = extractStrategicFeatures(a4Covered, buyBb, { calibrated: true, mcRegime: true, strictObservedCounters: true });
  const fBuy2B = extractStrategicFeatures(a4Covered, buyBb, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(fBuy2B.values.closesBossGap, fBuyA2.values.closesBossGap, 'Opción 1: closesBossGap no debe activarse por el jefe de Ante + 1');

  // Respect interest caps $25 (base), $50 (Seed Money), $100 (Money Tree) in Ante 2-3 growth: NEVER pressure hold below cap!
  for (const [vouchersOwned, money] of [[[], 24], [['v_seed_money'], 48], [['v_seed_money', 'v_money_tree'], 95]] as const) {
    const capState = makeShopState({
      ante: 2,
      nextKind: 'small',
      money,
      slots: 5,
      target: 800,
      vouchersOwned: [...vouchersOwned],
      jokers: [makeJoker('half_joker', { instanceId: 'j-1' })],
    });
    const hCand = generateShopCandidates(capState, { simulated: false }, { shopCal2B: true }).find(c => c.action.kind === 'hold')!;
    const fCap = extractStrategicFeatures(capState, hCand, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
    assert.equal(fCap.values.holdExcessCashOverCap, 0, `Con vouchers=[${vouchersOwned.join(',')}] y $${money} bajo cap, holdExcessCashOverCap debe ser 0`);
  }

  // Regression guard 1 (DV2A88GJ #22 / DV2AENSZ #22 / DV2AL6RZ #24): early scalers & persistent vouchers keep priority over flat/foil jokers.
  const scalerVsFoil = makeShopState({
    ante: 2,
    nextKind: 'small',
    money: 12,
    slots: 5,
    target: 800,
    jokers: [
      makeJoker('sly', { instanceId: 'j-sly' }),
      makeJoker('wrathful_joker', { instanceId: 'j-wra' }),
      makeJoker('blackboard', { instanceId: 'j-bb' }),
    ],
    offers: [
      { offerId: 'o-super', catalogId: 'supernova', price: 5 },
      { offerId: 'o-8ball', catalogId: '8_ball', price: 7, edition: 'foil' },
    ],
  });
  const resScalerA2 = assessShopShadow(scalerVsFoil, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true });
  const resScaler2B = assessShopShadow(scalerVsFoil, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(resScalerA2.selectedAction.actionId, 'buy_joker:o-super');
  assert.equal(resScaler2B.selectedAction.actionId, 'buy_joker:o-super', 'A2-cal no debe preferir 8 Ball Foil sobre Supernova en Ante 2');

  const voucherVsFlat = makeShopState({
    ante: 2,
    nextKind: 'small',
    money: 18,
    slots: 5,
    target: 800,
    jokers: [makeJoker('ride_the_bus', { instanceId: 'j-bus', counters: { mult: known(6) } })],
    offers: [{ offerId: 'o-mystic', catalogId: 'mystic_summit', price: 5 }],
    voucherOffers: [{ offerId: 'v-grab', catalogId: 'v_grabber', price: 10 }],
  });
  const resVoucherA2 = assessShopShadow(voucherVsFlat, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true });
  const resVoucher2B = assessShopShadow(voucherVsFlat, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(resVoucher2B.selectedAction.actionId, resVoucherA2.selectedAction.actionId, 'A2-cal no debe desplazar v_grabber por un plano en Ante 2');

  // Regression guard 2 (DV2AQRM7 #81 / DV2ALXAS #181): buying Blackboard at 5/5 sells flat Abstract Joker, NEVER Golden Joker!
  const goldenVsFlatSwap = makeShopState({
    ante: 4,
    nextKind: 'small',
    money: 44,
    slots: 5,
    target: 6000,
    jokers: [
      makeJoker('golden_joker', { instanceId: 'j-gold' }),
      makeJoker('baseball', { instanceId: 'j-base' }),
      makeJoker('photograph', { instanceId: 'j-photo' }),
      makeJoker('trousers', { instanceId: 'j-tr', counters: { mult: known(16) } }),
      makeJoker('abstract_joker', { instanceId: 'j-abs' }),
    ],
    offers: [{ offerId: 'o-bb', catalogId: 'blackboard', price: 6 }],
  });
  const resGold2B = assessShopShadow(goldenVsFlatSwap, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(resGold2B.selectedAction.actionId, 'swap_joker:j-abs:o-bb', 'A2-cal debe vender Abstract Joker antes que sacrificar Golden Joker en Ante 4');

  // Ante 8: ZERO double-counting on closesBossGap (Ante 8 Small uses Ante 8 Boss only, no Ante 9!).
  const a8Small = makeShopState({
    ante: 8,
    nextKind: 'small',
    money: 35,
    slots: 5,
    target: 50000,
    jokers: [
      makeJoker('half_joker', { instanceId: 'j-1' }),
      makeJoker('sly', { instanceId: 'j-2' }),
      makeJoker('blackboard', { instanceId: 'j-3' }),
    ],
    offers: [{ offerId: 'o-cav', catalogId: 'cavendish', price: 4 }],
  });
  const buyCav = generateShopCandidates(a8Small, { simulated: false }, { shopCal2B: true }).find(c => c.action.actionId === 'buy_joker:o-cav')!;
  const fA8A2 = extractStrategicFeatures(a8Small, buyCav, { calibrated: true, mcRegime: true, strictObservedCounters: true });
  const fA82B = extractStrategicFeatures(a8Small, buyCav, { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  assert.equal(fA82B.values.closesBossGap, fA8A2.values.closesBossGap, 'En Ante 8 no debe existir doble conteo de closesBossGap');
});

test('2B.2 (c) isDormantXMultWhenStarving: separa escaladores de tienda vs dependientes de mazo H1 y preserva castigo en survival/endgame', () => {
  // Growth (covered immediate blind) with needsBaseMult=true (0 flat Mult, only Chips + Econ) and 0 enhanced cards.
  const starvingGrowthPlain = makeShopState({
    ante: 2,
    nextKind: 'small',
    money: 25,
    slots: 5,
    target: 800,
    jokers: [makeJoker('blue_joker', { instanceId: 'j-blue' })],
    offers: [
      { offerId: 'o-holo', catalogId: 'hologram', price: 7 },
      { offerId: 'o-vamp', catalogId: 'vampire', price: 7 },
      { offerId: 'o-cat', catalogId: 'lucky_cat', price: 6 },
    ],
  });
  const cPlain = generateShopCandidates(starvingGrowthPlain, { simulated: false }, { shopCal2B: true });
  const simGrowth = new Map([
    ['hold', { baseWinRate: 0.95, candidateWinRate: 0.95, candidateSpareHandRate: 0.8 }],
    ['buy_joker:o-holo', { baseWinRate: 0.95, candidateWinRate: 0.95, candidateSpareHandRate: 0.8 }],
    ['buy_joker:o-vamp', { baseWinRate: 0.95, candidateWinRate: 0.95, candidateSpareHandRate: 0.8 }],
    ['buy_joker:o-cat', { baseWinRate: 0.95, candidateWinRate: 0.95, candidateSpareHandRate: 0.8 }],
  ]);
  const fHolo = extractStrategicFeatures(starvingGrowthPlain, cPlain.find(c => c.action.actionId === 'buy_joker:o-holo')!, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true, simByActionId: simGrowth,
  });
  const fVamp0 = extractStrategicFeatures(starvingGrowthPlain, cPlain.find(c => c.action.actionId === 'buy_joker:o-vamp')!, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true, simByActionId: simGrowth,
  });
  const fCat0 = extractStrategicFeatures(starvingGrowthPlain, cPlain.find(c => c.action.actionId === 'buy_joker:o-cat')!, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true, simByActionId: simGrowth,
  });
  // Hologram (shop-action scaler with horizonFactor=1.0) -> 0.35; Vampire/Lucky Cat with 0 compatible cards -> 1.0!
  assert.ok(Math.abs(fHolo.values.isDormantXMultWhenStarving! - 0.35) < 1e-6);
  assert.equal(fVamp0.values.isDormantXMultWhenStarving, 1.0);
  assert.equal(fCat0.values.isDormantXMultWhenStarving, 1.0);

  // In survival (baseWinRate = 0.40), even Hologram keeps FULL penalty 1.0!
  const simSurv = new Map([
    ['hold', { baseWinRate: 0.40, candidateWinRate: 0.40, candidateSpareHandRate: 0.1 }],
    ['buy_joker:o-holo', { baseWinRate: 0.40, candidateWinRate: 0.40, candidateSpareHandRate: 0.1 }],
  ]);
  const fHoloSurv = extractStrategicFeatures(starvingGrowthPlain, cPlain.find(c => c.action.actionId === 'buy_joker:o-holo')!, {
    calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true, simByActionId: simSurv,
  });
  assert.equal(fHoloSurv.values.isDormantXMultWhenStarving, 1.0);

  // With 4 observed Lucky cards in H1 deck, Lucky Cat (and Vampire) attenuate to 0.50 in growth!
  const withLucky = makeShopState({
    ante: 2,
    nextKind: 'small',
    money: 25,
    slots: 5,
    target: 800,
    jokers: [makeJoker('blue_joker', { instanceId: 'j-blue' })],
    offers: [{ offerId: 'o-cat', catalogId: 'lucky_cat', price: 6 }],
    deckEnhancement: { kind: 'lucky', count: 4 },
  });
  const fCat4 = extractStrategicFeatures(
    withLucky,
    generateShopCandidates(withLucky, { simulated: false }, { shopCal2B: true }).find(c => c.action.actionId === 'buy_joker:o-cat')!,
    { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true, simByActionId: simGrowth },
  );
  assert.ok(Math.abs(fCat4.values.isDormantXMultWhenStarving! - 0.50) < 1e-6);

  // H1 unknown deck: Lucky Cat stays strictly conservative (1.0)!
  const unknownDeck = makeShopState({
    ante: 2,
    nextKind: 'small',
    money: 25,
    slots: 5,
    target: 800,
    jokers: [makeJoker('blue_joker', { instanceId: 'j-blue' })],
    offers: [{ offerId: 'o-cat', catalogId: 'lucky_cat', price: 6 }],
    deckUnknown: true,
  });
  const fCatUnk = extractStrategicFeatures(
    unknownDeck,
    generateShopCandidates(unknownDeck, { simulated: false }, { shopCal2B: true }).find(c => c.action.actionId === 'buy_joker:o-cat')!,
    { calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true, simByActionId: simGrowth },
  );
  assert.equal(fCatUnk.values.isDormantXMultWhenStarving, 1.0);

  // Zero cross-arm contamination: running shopCal2B leaves A2/A0 assessShopShadow bit-for-bit identical.
  const a2Before = assessShopShadow(starvingGrowthPlain, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true });
  void assessShopShadow(starvingGrowthPlain, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true, shopCal2B: true });
  const a2After = assessShopShadow(starvingGrowthPlain, { model: UTILITY_MODEL_V2_1_BT, calibrated: true, mcRegime: true, strictObservedCounters: true });
  assert.deepEqual(
    a2After.ranked.map(r => [r.candidate.action.actionId, r.score]),
    a2Before.ranked.map(r => [r.candidate.action.actionId, r.score]),
  );
});

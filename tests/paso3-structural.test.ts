import test from 'node:test';
import assert from 'node:assert/strict';
import { standardDeck, HAND_BASES } from '../src/catalog/initial.js';
import type { HandId } from '../src/catalog/initial.js';
import { createNewRun } from '../src/run/start.js';
import { freshJokerInstance } from '../src/rules/shop.js';
import { HAND_LEVEL_DELTAS } from '../src/rules/random-jokers.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { assessShopWithSelectiveSim } from '../src/advisor/selective-sim.js';
import { buildSelectiveSimOptionsForProfile, resolveShopPolicyProfile } from '../src/advisor/shop-policy-profile.js';
import { assessBossMatchup } from '../src/advisor/skip-tag-strategy.js';
import { decideConfiguredSkipTag } from '../src/advisor/blind-tag-guidance.js';
import { known, success } from './helpers.js';

const b2Profile = resolveShopPolicyProfile({ policy: 'utility-b2-dev', phaseA: 'A2-2b' });
const b2Opts = buildSelectiveSimOptionsForProfile(b2Profile);

function makeHandBases(levels: Partial<Record<HandId, number>> = {}) {
  const values = Object.fromEntries(
    (Object.keys(HAND_BASES) as HandId[]).map(h => {
      const lvl = levels[h] ?? 1;
      const [bc, bm] = HAND_BASES[h];
      const [dc, dm] = HAND_LEVEL_DELTAS[h];
      return [h, known({ level: lvl, chips: bc + dc * (lvl - 1), mult: bm + dm * (lvl - 1) })];
    }),
  ) as Record<HandId, ReturnType<typeof known<{ level: number; chips: number; mult: number }>>>;
  return known({ values });
}

function makeShopState(opts: {
  ante: number;
  kind: 'small' | 'big' | 'boss';
  bossId: string;
  target: number;
  bossTarget?: number;
  money: number;
  hands?: number;
  discards?: number;
  jokers: (s: GameStateV02) => JokerInstance[];
  shopCards?: { offerId: string; catalogId: string; price: number }[];
  vouchers?: { offerId: string; catalogId: string; price: number }[];
  handLevels?: Partial<Record<HandId, number>>;
  tarotsUsed?: number;
  handCounts?: Partial<Record<HandId, number>>;
}): GameStateV02 {
  const base = success(createNewRun({
    runId: 'paso3-test',
    deckId: 'blue',
    updatedAt: '2026-12-29T00:00:00.000Z',
    profileConfirmed: true,
  }));
  base.phase = 'shop';
  base.phaseData = { origin: known({ ante: opts.ante, kind: opts.kind === 'boss' ? 'big' : 'small' }) };
  base.observed.deck = known({ cards: standardDeck() });
  base.observed.money = known(opts.money);
  base.observed.resources.handsPerRound = known(opts.hands ?? 5);
  base.observed.resources.discardsPerRound = known(opts.discards ?? 3);
  base.observed.resources.handSize = known(8);
  base.observed.resources.jokerSlots = known(5);
  base.observed.handBases = makeHandBases(opts.handLevels);
  base.observed.nextBlind = known({
    ante: opts.ante,
    kind: opts.kind,
    bossId: known(opts.kind === 'boss' ? opts.bossId : 'none'),
    target: known(opts.target),
    reward: known(opts.kind === 'boss' ? 5 : 4),
  });
  base.observed.visibleBoss = known({
    ante: opts.ante,
    kind: 'boss',
    bossId: known(opts.bossId),
    target: known(opts.bossTarget ?? (opts.kind === 'boss' ? opts.target : opts.target * 2)),
    reward: known(5),
  });
  base.observed.jokerContext = known({
    rerollCost: known(5),
    visibleRerollCost: known(5),
    tarotsUsed: known(opts.tarotsUsed ?? 0),
    consumables: known([]),
    consumableSlots: known(2),
    ...(opts.handCounts
      ? {
          handCounts: Object.fromEntries(
            Object.entries(opts.handCounts).map(([k, v]) => [k, known(v!)]),
          ),
        }
      : {}),
  });
  base.observed.jokers = known(opts.jokers(base));
  base.observed.shop = known({
    shopId: 'shop-paso3',
    ignoredOtherOffers: [],
    cardOffers: (opts.shopCards ?? []).map(c => ({
      offerId: c.offerId,
      kind: 'joker' as const,
      catalogId: c.catalogId,
      label: c.catalogId,
      price: known(c.price),
      edition: known('base' as const),
      stickers: known([]),
    })),
    voucherOffers: (opts.vouchers ?? []).map(v => ({
      offerId: v.offerId,
      catalogId: v.catalogId,
      price: known(v.price),
    })),
    packOffers: [],
  });
  return base;
}

test('F-02 (v_hieroglyph): safe 100% Ante 6 run skips v_hieroglyph to keep 5th hand, while dying Ante 7 run buys v_hieroglyph via real (ante-1, hands-1) Fast-MC', () => {
  // 1) Safe Ante 6 Blue Deck (5 hands, $48) already crushing 40k Boss -> must NOT buy v_hieroglyph!
  const safeA6 = makeShopState({
    ante: 6,
    kind: 'big',
    bossId: 'the_hook',
    target: 30000,
    bossTarget: 40000,
    money: 48,
    hands: 5,
    handLevels: { pair: 6 },
    jokers: s => {
      const ab = freshJokerInstance('abstract_joker', 'j-1', 'base', s);
      const blue = freshJokerInstance('blue_joker', 'j-2', 'base', s);
      const ph = freshJokerInstance('photograph', 'j-3', 'base', s);
      const cs = freshJokerInstance('card_sharp', 'j-4', 'base', s);
      const cav = freshJokerInstance('cavendish', 'j-5', 'base', s);
      return [ab, blue, ph, cs, cav];
    },
    vouchers: [{ offerId: 'v-hiero', catalogId: 'v_hieroglyph', price: 10 }],
  });
  const safeRes = assessShopWithSelectiveSim(safeA6, b2Opts);
  assert.notEqual(
    safeRes.selectedAction.kind === 'buy_voucher' ? safeRes.selectedAction.metadata.catalogId : null,
    'v_hieroglyph',
    'En Ante 6 con 100% de supervivencia y 5 manos, no debe comprar v_hieroglyph y sacrificar su 5ª mano',
  );

  // 2) Dying Ante 7 Blue Deck (5 hands, $19, FR26DF9W shape) scoring ~50k vs 70k Boss -> buying v_hieroglyph drops to Ante 6 (40k) with 4 hands and rescues survival!
  const dyingA7 = makeShopState({
    ante: 7,
    kind: 'boss',
    bossId: 'the_hook',
    target: 70000,
    bossTarget: 70000,
    money: 19,
    hands: 5,
    handLevels: { pair: 8 },
    jokers: s => {
      const ab = freshJokerInstance('abstract_joker', 'j-1', 'base', s);
      const blue = freshJokerInstance('blue_joker', 'j-2', 'base', s);
      const ph = freshJokerInstance('photograph', 'j-3', 'base', s);
      const cs = freshJokerInstance('card_sharp', 'j-4', 'base', s);
      return [ab, blue, ph, cs];
    },
    vouchers: [{ offerId: 'v-hiero', catalogId: 'v_hieroglyph', price: 10 }],
  });
  const dyingRes = assessShopWithSelectiveSim(dyingA7, b2Opts);
  const hieroEntry = dyingRes.ranked.find(r => r.candidate.action.metadata.catalogId === 'v_hieroglyph');
  assert.ok(hieroEntry, 'v_hieroglyph debe aparecer en el ranking');
  const hieroSim = dyingRes.selectiveSim.simByActionId?.get(hieroEntry.candidate.action.actionId);
  assert.equal(hieroSim?.provenance, 'simulated', 'v_hieroglyph debe simularse en Fast-MC con Ante 6 y 4 manos');
  assert.equal(hieroSim?.scenario?.ante, 6);
  assert.ok((hieroSim?.candidateWinRate ?? 0) > (hieroSim?.baseWinRate ?? 0), 'simulación de v_hieroglyph en Ante 6 debe mejorar la supervivencia respecto a Ante 7');
  assert.equal(dyingRes.selectedAction.kind, 'buy_voucher');
  assert.equal(dyingRes.selectedAction.metadata.catalogId, 'v_hieroglyph');

  // 3) Early Ante 2 R3 ($16, FR26ATPF shape) with open joker slots and Spare Trousers ($6) in shop:
  // must buy Spare Trousers rather than panic-buying v_hieroglyph ($10, -1 permanent hand) in Ante 2!
  const earlyA2 = makeShopState({
    ante: 2,
    kind: 'big',
    bossId: 'the_hook',
    target: 1200,
    bossTarget: 1600,
    money: 16,
    hands: 5,
    jokers: s => [
      freshJokerInstance('blue_joker', 'j-1', 'base', s),
      freshJokerInstance('ceremonial', 'j-2', 'base', s),
    ],
    shopCards: [
      { offerId: 'o-tr', catalogId: 'trousers', price: 6 },
      { offerId: 'o-run', catalogId: 'runner', price: 5 },
    ],
    vouchers: [{ offerId: 'v-hiero', catalogId: 'v_hieroglyph', price: 10 }],
  });
  const earlyRes = assessShopWithSelectiveSim(earlyA2, b2Opts);
  assert.notEqual(
    earlyRes.selectedAction.kind === 'buy_voucher' ? earlyRes.selectedAction.metadata.catalogId : null,
    'v_hieroglyph',
    'En Ante 2 con huecos libres y jokers reales en tienda, no debe panic-comprar v_hieroglyph sobre Spare Trousers',
  );
});

test('F-03 (dual-horizon boss swap): never bribes destroying Photograph under The Plant or Card Sharp under The Eye', () => {
  // 1) Ante 5 Boss The Plant: Photograph (x2) must NOT be sacrificed before Abstract (+15) or sold for Even Steven / Odd Todd
  const plantState = makeShopState({
    ante: 5,
    kind: 'boss',
    bossId: 'the_plant',
    target: 22000,
    bossTarget: 22000,
    money: 20,
    handLevels: { pair: 4 },
    jokers: s => [
      freshJokerInstance('abstract_joker', 'j-ab', 'base', s),
      freshJokerInstance('jolly', 'j-jol', 'base', s),
      freshJokerInstance('blue_joker', 'j-bl', 'base', s),
      freshJokerInstance('photograph', 'j-ph', 'base', s),
      freshJokerInstance('card_sharp', 'j-cs', 'base', s),
    ],
    shopCards: [{ offerId: 'o-odd', catalogId: 'odd_todd', price: 4 }],
  });
  const plantRes = assessShopWithSelectiveSim(plantState, b2Opts);
  const swapPhoto = plantRes.ranked.find(r => r.candidate.soldJokerCatalogId === 'photograph' && r.candidate.boughtJokerCatalogId === 'odd_todd');
  const swapJolly = plantRes.ranked.find(r => r.candidate.soldJokerCatalogId === 'jolly' && r.candidate.boughtJokerCatalogId === 'odd_todd');
  const hold = plantRes.ranked.find(r => r.candidate.action.kind === 'hold');
  assert.ok(swapPhoto && swapJolly && hold);
  assert.equal(
    swapPhoto.features.values.bossCounterPenalty,
    hold.features.values.bossCounterPenalty,
    'vender Photograph bajo The Plant no debe recibir soborno por caída de bossCounterPenalty',
  );
  assert.ok(
    swapJolly.score > swapPhoto.score,
    `bajo The Plant, sacrificar Jolly (${swapJolly.score.toFixed(2)}) debe preferirse a destruir Photograph (${swapPhoto.score.toFixed(2)})`,
  );
  assert.notEqual(plantRes.selectedAction.sellInstanceId, 'j-ph', 'no debe destruir Photograph bajo The Plant');

  // 2) Ante 5 Boss The Eye (FR26MPRW shape): Card Sharp (x3) must NOT be sold for Sly Joker (+50 Chips)
  const eyeState = makeShopState({
    ante: 5,
    kind: 'boss',
    bossId: 'the_eye',
    target: 22000,
    bossTarget: 22000,
    money: 25,
    handLevels: { pair: 5 },
    jokers: s => [
      freshJokerInstance('abstract_joker', 'j-ab', 'base', s),
      freshJokerInstance('droll', 'j-dr', 'base', s),
      freshJokerInstance('blue_joker', 'j-bl', 'base', s),
      freshJokerInstance('photograph', 'j-ph', 'base', s),
      freshJokerInstance('card_sharp', 'j-cs', 'base', s),
    ],
    shopCards: [{ offerId: 'o-sly', catalogId: 'sly', price: 3 }],
  });
  const eyeRes = assessShopWithSelectiveSim(eyeState, b2Opts);
  assert.notEqual(eyeRes.selectedAction.sellInstanceId, 'j-cs', 'no debe destruir Card Sharp (x3) bajo The Eye por Sly Joker');
});

test('F-07 (stagnant owned ramp scalers): Runner +0 and Fortune Teller +4 in A7-A8 lose scaler shield, while scaled Fortune Teller +25 and Campfire keep protection', () => {
  const stagnantState = makeShopState({
    ante: 8,
    kind: 'big',
    bossId: 'violet_vessel',
    target: 75000,
    bossTarget: 300000,
    money: 30,
    tarotsUsed: 4,
    handLevels: { high_card: 6 },
    jokers: s => {
      const run = freshJokerInstance('runner', 'j-run', 'base', s);
      run.counters.chips = known(0);
      const ft = freshJokerInstance('fortune_teller', 'j-ft', 'base', s);
      const camp = freshJokerInstance('campfire', 'j-camp', 'base', s);
      camp.counters.x100 = known(100);
      const ph = freshJokerInstance('photograph', 'j-ph', 'base', s);
      const ab = freshJokerInstance('abstract_joker', 'j-ab', 'base', s);
      return [run, ft, camp, ph, ab];
    },
    shopCards: [{ offerId: 'o-cav', catalogId: 'cavendish', price: 4 }],
  });
  const res = assessShopWithSelectiveSim(stagnantState, b2Opts);
  const swapRun = res.ranked.find(r => r.candidate.soldJokerCatalogId === 'runner');
  const swapFt = res.ranked.find(r => r.candidate.soldJokerCatalogId === 'fortune_teller');
  const swapCamp = res.ranked.find(r => r.candidate.soldJokerCatalogId === 'campfire');
  assert.ok(swapRun && swapFt && swapCamp);
  assert.equal(swapRun.features.values.replacesWeakOrDecaying, 1, 'Runner +0 en Ante 8 debe contar como pieza débil reemplazable');
  assert.equal(swapFt.features.values.replacesWeakOrDecaying, 1, 'Fortune Teller +4 en Ante 8 debe contar como pieza débil reemplazable');
  assert.equal(swapCamp.features.values.replacesWeakOrDecaying, 0, 'Campfire X1.0 (que se resetea tras cada jefe) NO debe marcarse como scaler estancado');
  assert.ok(
    (swapRun.features.values.addsScalingPotential ?? 0) > (swapCamp.features.values.addsScalingPotential ?? 0),
    'vender Runner +0 en A8 no debe penalizar addsScalingPotential como si estuviera escalado',
  );

  // Contrast: Fortune Teller scaled to +25 tarots is NOT stagnant!
  const scaledFtState = makeShopState({
    ante: 8,
    kind: 'big',
    bossId: 'amber_acorn',
    target: 75000,
    bossTarget: 100000,
    money: 30,
    tarotsUsed: 25,
    handLevels: { pair: 6 },
    jokers: s => [
      freshJokerInstance('fortune_teller', 'j-ft', 'base', s),
      freshJokerInstance('blue_joker', 'j-bl', 'base', s),
      freshJokerInstance('photograph', 'j-ph', 'base', s),
      freshJokerInstance('card_sharp', 'j-cs', 'base', s),
      freshJokerInstance('abstract_joker', 'j-ab', 'base', s),
    ],
    shopCards: [{ offerId: 'o-cav', catalogId: 'cavendish', price: 4 }],
  });
  const scaledRes = assessShopWithSelectiveSim(scaledFtState, b2Opts);
  const swapScaledFt = scaledRes.ranked.find(r => r.candidate.soldJokerCatalogId === 'fortune_teller');
  assert.ok(swapScaledFt);
  assert.equal(swapScaledFt.features.values.replacesWeakOrDecaying, 0, 'Fortune Teller escalado (+25) no debe marcarse estancado');
});

test('F-26 (amber_acorn Boss Tag): flags Amber Acorn harmful when order-sensitive (+Mult + xMult) build drops sharply under shuffle, and ignores safe/non-order-sensitive builds', () => {
  const makeAcornBlindSelect = (buildJokers: (s: GameStateV02) => JokerInstance[], pairLevel: number): GameStateV02 => {
    const s = success(createNewRun({
      runId: 'acorn-test',
      deckId: 'blue',
      updatedAt: '2026-12-29T00:00:00.000Z',
      profileConfirmed: true,
    }));
    s.phase = 'blind_select';
    s.phaseData = { skipTag: known('tag_boss') };
    s.observed.deck = known({ cards: standardDeck() });
    s.observed.money = known(25);
    s.observed.resources.handsPerRound = known(5);
    s.observed.resources.discardsPerRound = known(3);
    s.observed.resources.handSize = known(8);
    s.observed.resources.jokerSlots = known(5);
    s.observed.handBases = makeHandBases({ pair: pairLevel });
    s.observed.nextBlind = known({ ante: 8, kind: 'small', bossId: known('none'), target: known(50000), reward: known(3) });
    s.observed.visibleBoss = known({ ante: 8, kind: 'boss', bossId: known('amber_acorn'), target: known(100000), reward: known(8) });
    s.observed.jokers = known(buildJokers(s));
    return s;
  };

  // Order-sensitive build: strong +Mult (Red Card +45 + Abstract +15) + slot xMult (Card Sharp x3 + Cavendish x3) on Pair L3.
  // Ordered: ~180k (100% clear); shuffled by Amber Acorn: x3 before +60 Mult crashes winrate!
  const fragile = makeAcornBlindSelect(s => {
    const rc = freshJokerInstance('red_card', 'j-rc', 'base', s);
    rc.counters.mult = known(45);
    const ab = freshJokerInstance('abstract_joker', 'j-ab', 'base', s);
    const bl = freshJokerInstance('blue_joker', 'j-bl', 'base', s);
    const cs = freshJokerInstance('card_sharp', 'j-cs', 'base', s);
    const cav = freshJokerInstance('cavendish', 'j-cav', 'base', s);
    return [rc, ab, bl, cs, cav];
  }, 2);
  const fragileMatchup = assessBossMatchup(fragile);
  assert.equal(fragileMatchup.harmful, true, `Amber Acorn debe marcarse perjudicial cuando barajar desploma la supervivencia (obtenido: ${fragileMatchup.reason})`);
  const tagDecision = decideConfiguredSkipTag(
    fragile,
    fragile.observed.nextBlind.status === 'known' ? fragile.observed.nextBlind.value : null,
    'tag_boss',
  );
  assert.equal(tagDecision?.skip, true, 'Boss Tag debe saltar ante Amber Acorn perjudicial');

  // Overpowered build (Pair L15 + huge xMult) crushes Amber Acorn at 100% even shuffled -> must NOT waste skip!
  const overkill = makeAcornBlindSelect(s => {
    const ab = freshJokerInstance('abstract_joker', 'j-ab', 'base', s);
    const cs = freshJokerInstance('card_sharp', 'j-cs', 'base', s);
    const cav = freshJokerInstance('cavendish', 'j-cav', 'base', s);
    const ram = freshJokerInstance('ramen', 'j-ram', 'base', s);
    ram.counters.x100 = known(200);
    return [ab, cs, cav, ram];
  }, 15);
  assert.notEqual(assessBossMatchup(overkill).harmful, true, 'Build sobrado que vence Amber Acorn >=85% barajado no debe desperdiciar el skip');
});

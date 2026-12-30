import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import {
  FLAT_MC_REGRESSION_CLAMP_MARGIN,
  FLAT_MC_REGRESSION_MIN_SAMPLES,
  FLAT_MC_REGRESSION_NEXT_BLIND_RESCUE_EPS,
  FLAT_MC_REGRESSION_P50_DROP_THRESHOLD,
  assessShopWithSelectiveSim,
  evaluateSubsetShopRetry,
  isFlatNonScalingJoker,
  isFlatNonScalingMcRegression,
} from '../src/advisor/selective-sim.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  V2_1_MC_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
} from '../src/advisor/shop-policy-profile.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import { assessShopShadow } from '../src/advisor/utility-policy.js';
import type { GameStateV02 } from '../src/state/model.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
}

async function loadAdviceMod(): Promise<LiveAdviceModule> {
  return import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as Promise<LiveAdviceModule>;
}

const BASE_HANDS = Object.fromEntries([
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
  'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
].map(n => [n, { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 }]));

const STD_DECK = ['S', 'H', 'D', 'C'].flatMap(suit =>
  ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'].map(rank => ({
    suit, rank, enhancement: 'none', edition: 'base', seal: 'none', bonus: 0,
  })),
);

function makeVisibleShop({
  ante = 6,
  money = 40,
  smallStatus = 'UPCOMING',
  bigStatus = 'UPCOMING',
  smallScore = 20000,
  bigScore = 30000,
  bossScore = 40000,
  bossName = 'The Arm',
  jokers = [] as Record<string, unknown>[],
  shopCards = [] as Record<string, unknown>[],
  packs = [] as Record<string, unknown>[],
  vouchers = [] as Record<string, unknown>[],
  hands = BASE_HANDS,
  rerollCost = 5,
  handsLeft = 5,
  discardsLeft = 3,
  usedVouchers = { v_grabber: '' } as Record<string, string>,
  deckMultiset = STD_DECK,
} = {}) {
  return {
    state: 'SHOP',
    ante_num: ante,
    round_num: ante * 3 - 2,
    won: false,
    money,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: handsLeft, hands_played: 3, discards_left: discardsLeft, discards_used: 0, chips: 0, reroll_cost: rerollCost },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: vouchers.length, cards: vouchers },
    packs: { count: packs.length, cards: packs },
    used_vouchers: usedVouchers,
    blinds: {
      small: { status: smallStatus, name: 'Small Blind', score: smallScore },
      big: { status: bigStatus, name: 'Big Blind', score: bigScore },
      boss: { status: 'UPCOMING', name: bossName, score: bossScore },
    },
    hands,
    deckMultiset,
  };
}

function makeTracker(ante = 6, runId = 'h3-lote4-test') {
  return {
    runId,
    revision: 1,
    lastCleared: { ante: Math.max(1, ante - 1), kind: 'boss' },
    activeBlind: { ante: Math.max(1, ante - 1), kind: 'boss' },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
}

function makeSim(overrides: Partial<SimulationSignal> = {}): SimulationSignal {
  return {
    baseWinRate: 0.5,
    candidateWinRate: 0.5,
    candidateSpareHandRate: 0,
    samples: 32,
    winCount: 16,
    relativeDeficit: 0.2,
    quantiles: { p10: 8000, p50: 10000, p90: 12000 },
    baseQuantiles: { p10: 8000, p50: 10000, p90: 12000 },
    scenario: { blindKind: 'boss', ante: 6, bossName: 'the_arm', targetChips: 40000 },
    provenance: 'simulated',
    ...overrides,
  };
}

function readJournalRow(relPath: string, predicate: (row: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  const full = resolve(relPath);
  if (!existsSync(full)) return null;
  const lines = readFileSync(full, 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    const row = JSON.parse(line) as Record<string, unknown>;
    if (predicate(row)) return row;
  }
  return null;
}

test('H3-LOG-06 clasificación: isFlatNonScalingJoker identifica planos puros y exime escaladores/xMult/econ/utilidad/ediciones', () => {
  assert.equal(FLAT_MC_REGRESSION_MIN_SAMPLES, 16);
  assert.equal(FLAT_MC_REGRESSION_P50_DROP_THRESHOLD, -0.20);
  assert.equal(FLAT_MC_REGRESSION_NEXT_BLIND_RESCUE_EPS, 0.05);

  // Flat non-scaling scoring jokers -> TRUE
  for (const id of ['joker', 'mad', 'devious', 'sly', 'jolly', 'zany', 'crazy', 'droll', 'half', 'abstract', 'gros_michel', 'stuntman', 'banner', 'mystic_summit', 'odd_todd', 'even_steven']) {
    assert.equal(isFlatNonScalingJoker(id), true, `Esperaba flat=true para ${id}`);
  }

  // Polychrome / Negative editions -> EXEMPT (FALSE)
  assert.equal(isFlatNonScalingJoker('mad', 'polychrome'), false);
  assert.equal(isFlatNonScalingJoker('devious', 'negative'), false);
  assert.equal(isFlatNonScalingJoker('mad', 'foil'), true);
  assert.equal(isFlatNonScalingJoker('devious', 'holographic'), true);

  // Scaling / xMult / Econ / Utility / Retrigger -> EXEMPT (FALSE)
  for (const id of [
    'obelisk', 'hologram', 'constellation', 'ramen', 'green_joker', 'ride_the_bus',
    'photograph', 'stencil', 'blueprint', 'brainstorm', 'blue_joker', 'bull',
    'swashbuckler', 'red_card', 'runner', 'square', 'campfire', 'vampire',
    'golden', 'mail', 'luchador', 'burglar', 'hanging_chad', 'selzer', 'seltzer', 'blackboard', 'card_sharp',
    'trousers', 'spare_trousers', 'canio', 'caino',
  ]) {
    assert.equal(isFlatNonScalingJoker(id), false, `Esperaba exención (flat=false) para ${id}`);
  }
});

test('H3-LOG-06 fronteras numéricas exactas: p50 (-20.0% vs -19.9%), bw empate, samples (16 vs 15/8), nextBlind (+0.05 vs +0.051)', async () => {
  const adviceMod = await loadAdviceMod();
  const state = adviceMod.adaptLiveState(makeVisibleShop({
    jokers: [
      { id: 1, key: 'j_runner', label: 'Runner', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Currently +45 Chips' } },
    ],
    shopCards: [
      { id: 10, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+10 Mult if played hand contains a Two Pair' } },
    ],
  }), makeTracker(6), { phaseA: 'A2-2b' }).state;

  const buyMad = generateShopCandidates(state).find(c => c.action.kind === 'buy_joker' && c.boughtJokerCatalogId === 'mad')!;
  const hold = makeSim({ candidateWinRate: 0.50, quantiles: { p10: 8000, p50: 10000, p90: 12000 } });

  // p50 -20.0% exact -> TRUE; -19.9% -> FALSE
  assert.equal(
    isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({ candidateWinRate: 0.46875, quantiles: { p10: 6000, p50: 8000, p90: 10000 } })),
    true,
    '-20.0% exacto con caída de bw debe disparar',
  );
  assert.equal(
    isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({ candidateWinRate: 0.46875, quantiles: { p10: 6000, p50: 8010, p90: 10000 } })),
    false,
    '-19.9% NO debe disparar',
  );

  // Exact win-rate tie -> FALSE; strict drop -> TRUE
  assert.equal(
    isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({ candidateWinRate: 0.50, quantiles: { p10: 5000, p50: 7000, p90: 9000 } })),
    false,
    'Empate exacto en candidateWinRate NO debe disparar',
  );

  // samples 16 -> TRUE; 15 and 8 -> FALSE
  assert.equal(
    isFlatNonScalingMcRegression(
      state, buyMad,
      makeSim({ samples: 16, candidateWinRate: 0.50, quantiles: { p10: 8000, p50: 10000, p90: 12000 } }),
      makeSim({ samples: 16, candidateWinRate: 0.4375, quantiles: { p10: 6000, p50: 8000, p90: 9000 } }),
    ),
    true,
    'samples=16 debe disparar',
  );
  for (const lowSamples of [15, 8]) {
    assert.equal(
      isFlatNonScalingMcRegression(
        state, buyMad,
        makeSim({ samples: lowSamples, candidateWinRate: 0.50, quantiles: { p10: 8000, p50: 10000, p90: 12000 } }),
        makeSim({ samples: lowSamples, candidateWinRate: 0.25, quantiles: { p10: 5000, p50: 7000, p90: 9000 } }),
      ),
      false,
      `samples=${lowSamples} (<16) NO debe disparar`,
    );
  }

  // Mismatched sample counts -> FALSE
  assert.equal(
    isFlatNonScalingMcRegression(
      state, buyMad,
      makeSim({ samples: 32, candidateWinRate: 0.50, quantiles: { p10: 8000, p50: 10000, p90: 12000 } }),
      makeSim({ samples: 16, candidateWinRate: 0.25, quantiles: { p10: 5000, p50: 7000, p90: 9000 } }),
    ),
    false,
    'samples distintos entre hold y candidato NO debe disparar',
  );

  // nextBlind rescue boundary: +0.05 exact -> STILL triggers; +0.051 -> EXEMPT
  assert.equal(
    isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({
      candidateWinRate: 0.40,
      quantiles: { p10: 6000, p50: 7500, p90: 9000 },
      nextBlindBaseWinRate: 0.50,
      nextBlindCandidateWinRate: 0.55,
    })),
    true,
    'nextBlind +0.05 exacto NO exime (guard sigue disparando)',
  );
  assert.equal(
    isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({
      candidateWinRate: 0.40,
      quantiles: { p10: 6000, p50: 7500, p90: 9000 },
      nextBlindBaseWinRate: 0.50,
      nextBlindCandidateWinRate: 0.551,
    })),
    false,
    'nextBlind +0.051 (> +0.05) SÍ exime',
  );

  // Provenance / legalIntervention / scenario mismatch -> FALSE
  assert.equal(isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({ provenance: 'inherited', candidateWinRate: 0, quantiles: { p10: 1000, p50: 2000, p90: 3000 } })), false);
  assert.equal(isFlatNonScalingMcRegression(state, buyMad, makeSim({ provenance: 'inherited' }), makeSim({ candidateWinRate: 0, quantiles: { p10: 1000, p50: 2000, p90: 3000 } })), false);
  assert.equal(isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({ provenance: 'unavailable', candidateWinRate: 0, quantiles: { p10: 1000, p50: 2000, p90: 3000 } })), false);
  assert.equal(isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({ legalIntervention: 'luchador_boss_disable', candidateWinRate: 0, quantiles: { p10: 1000, p50: 2000, p90: 3000 } })), false);
  assert.equal(isFlatNonScalingMcRegression(state, buyMad, makeSim({ legalIntervention: 'luchador_boss_disable' }), makeSim({ candidateWinRate: 0, quantiles: { p10: 1000, p50: 2000, p90: 3000 } })), false);
  assert.equal(isFlatNonScalingMcRegression(state, buyMad, hold, makeSim({
    candidateWinRate: 0,
    quantiles: { p10: 1000, p50: 2000, p90: 3000 },
    scenario: { blindKind: 'boss', ante: 6, bossName: 'the_wall', targetChips: 80000 },
  })), false);
});

test('H3-LOG-06 saliente perecedero / desgaste (H1 estricto) y saliente xMult / edición entrante', async () => {
  const adviceMod = await loadAdviceMod();
  const fullTrayCase = (soldJoker: Record<string, unknown>, shopModifier: Record<string, unknown> = {}) => {
    const state = adviceMod.adaptLiveState(makeVisibleShop({
      jokers: [
        soldJoker,
        { id: 2, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } },
        { id: 3, key: 'j_sly', label: 'Sly Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+50 Chips' } },
        { id: 4, key: 'j_droll', label: 'Droll Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+10 Mult' } },
        { id: 5, key: 'j_wily', label: 'Wily Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+100 Chips' } },
      ],
      shopCards: [
        { id: 10, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: shopModifier, cost: { buy: 4, sell: 2 }, value: { effect: '+10 Mult if played hand contains a Two Pair' } },
      ],
    }), makeTracker(6), { phaseA: 'A2-2b' }).state;
    const swapCand = generateShopCandidates(state).find(c => c.action.kind === 'swap_joker' && c.action.sellInstanceId === 'api-joker-1')!;
    return { state, swapCand };
  };

  const hold = makeSim({ candidateWinRate: 0.50, quantiles: { p10: 8000, p50: 10000, p90: 12000 } });
  const badCand = makeSim({ candidateWinRate: 0.25, quantiles: { p10: 5000, p50: 7000, p90: 9000 } });

  // Expiring perishables with KNOWN counter -> EXEMPT (FALSE)
  for (const expiring of [
    { id: 1, key: 'j_popcorn', label: 'Popcorn', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+4 Mult, -4 Mult per round played' } },
    { id: 1, key: 'j_ice_cream', label: 'Ice Cream', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+25 Chips, -5 Chips for every hand played' } },
    { id: 1, key: 'j_selzer', label: 'Seltzer', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Retrigger all cards played for the next 2 hands' } },
    { id: 1, key: 'j_turtle_bean', label: 'Turtle Bean', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+1 hand size, reduces by 1 every round' } },
  ]) {
    const { state, swapCand } = fullTrayCase(expiring);
    assert.equal(isFlatNonScalingMcRegression(state, swapCand, hold, badCand), false, `Esperaba exención al vender ${expiring.key} por expirar`);
  }

  // Non-expiring / unknown counter / Gros Michel / xMult / active scaler -> NOT exempt (TRUE)
  for (const keepable of [
    { id: 1, key: 'j_popcorn', label: 'Popcorn', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+8 Mult, -4 Mult per round played' } },
    { id: 1, key: 'j_popcorn', label: 'Popcorn', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Popcorn' } },
    { id: 1, key: 'j_ice_cream', label: 'Ice Cream', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+30 Chips, -5 Chips for every hand played' } },
    { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
    { id: 1, key: 'j_blackboard', label: 'Blackboard', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Blackboard' } },
    { id: 1, key: 'j_green_joker', label: 'Green Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Currently +12 Mult' } },
  ]) {
    const { state, swapCand } = fullTrayCase(keepable);
    assert.equal(isFlatNonScalingMcRegression(state, swapCand, hold, badCand), true, `Guard debe disparar al vender ${keepable.key} (${keepable.value.effect})`);
  }

  // Incoming Polychrome (swap) and Negative (buy — grants +1 slot!) -> EXEMPT even against Blackboard
  {
    const { state, swapCand } = fullTrayCase(
      { id: 1, key: 'j_blackboard', label: 'Blackboard', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Blackboard' } },
      { edition: 'POLYCHROME' },
    );
    assert.ok(swapCand, 'Debe existir swap_joker para j_mad POLYCHROME');
    assert.equal(isFlatNonScalingMcRegression(state, swapCand, hold, badCand), false, 'Edición entrante POLYCHROME debe quedar exenta');
  }
  {
    const { state } = fullTrayCase(
      { id: 1, key: 'j_blackboard', label: 'Blackboard', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Blackboard' } },
      { edition: 'NEGATIVE' },
    );
    const buyNeg = generateShopCandidates(state).find(c => c.action.kind === 'buy_joker' && c.boughtJokerCatalogId === 'mad');
    assert.ok(buyNeg, 'j_mad NEGATIVE debe generarse como buy_joker en bandeja 5/5');
    assert.equal(isFlatNonScalingMcRegression(state, buyNeg, hold, badCand), false, 'Edición entrante NEGATIVE debe quedar exenta');
  }
});

test('H3-LOG-06 reproducciones reales #39 (Burglar->Devious) y #46 (Stencil+Mad en Needle) + exención escaladores + paridad histórica', async () => {
  const adviceMod = await loadAdviceMod();

  // #39 H326PFF1 #167: always verify self-contained synthetic copy so CI and local execute the exact same path.
  const pff1SyntheticState = adviceMod.adaptLiveState(makeVisibleShop({
    ante: 7, money: 69, smallScore: 35000, bigScore: 52500, bossScore: 70000, bossName: 'The Arm',
    handsLeft: 6, discardsLeft: 3, usedVouchers: { v_grabber: '', v_seed_money: '' },
    hands: {
      ...BASE_HANDS,
      'Full House': { level: 1, chips: 40, mult: 4, played: 1, played_this_round: 0 },
      'Flush': { level: 1, chips: 35, mult: 4, played: 2, played_this_round: 0 },
      'Straight': { level: 2, chips: 60, mult: 7, played: 3, played_this_round: 0 },
      'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 2, played_this_round: 0 },
      'Two Pair': { level: 1, chips: 20, mult: 2, played: 6, played_this_round: 0 },
      'Pair': { level: 2, chips: 25, mult: 3, played: 14, played_this_round: 2 },
      'High Card': { level: 2, chips: 15, mult: 2, played: 17, played_this_round: 2 },
    },
    jokers: [
      { id: 58, key: 'j_runner', label: 'Runner', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Gains +15 Chips if played hand contains a Straight (Currently +45 Chips)' } },
      { id: 198, key: 'j_burglar', label: 'Burglar', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Burglar' } },
      { id: 54, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+3 Mult for each Joker card (Currently +15 Mult)' } },
      { id: 97, key: 'j_fortune_teller', label: 'Fortune Teller', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+1 Mult per Tarot card used this run (Currently +11)' } },
      { id: 149, key: 'j_blackboard', label: 'Blackboard', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Blackboard' } },
    ],
    shopCards: [
      { id: 210, key: 'j_pareidolia', label: 'Pareidolia', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'Pareidolia' } },
      { id: 211, key: 'j_devious', label: 'Devious Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Devious Joker' } },
    ],
  }), makeTracker(7, 'pff1-167'), { phaseA: 'A2-2b' }).state;

  const activeSimOpts = buildSelectiveSimOptionsForProfile(ACTIVE_SHOP_POLICY_PROFILE, { now: () => 0 });
  const verifyPff1 = (st: GameStateV02, label: string) => {
    const pff1Assess = assessShopWithSelectiveSim(st, activeSimOpts);
    const deviousSwap = pff1Assess.ranked.find(r => r.candidate.action.kind === 'swap_joker' && r.candidate.soldJokerCatalogId === 'burglar' && r.candidate.boughtJokerCatalogId === 'devious');
    assert.ok(deviousSwap, `Debe existir el swap j_burglar -> j_devious (${label})`);
    assert.notEqual(pff1Assess.selectedAction.actionId, deviousSwap.candidate.action.actionId, `${label} NO debe elegir swap j_burglar -> j_devious`);
    assert.ok(deviousSwap.marginOverHold <= -FLAT_MC_REGRESSION_CLAMP_MARGIN + 1e-4, `Esperaba marginOverHold <= -1.0 en ${label}, obtuvo ${deviousSwap.marginOverHold}`);

    // Historical profile (shop2B=true, continuousDeficit=false) MUST NOT clamp via Lote 4
    const pff1Hist = assessShopShadow(st, {
      ...buildSelectiveSimOptionsForProfile(V2_1_MC_SHOP_POLICY_PROFILE),
      simByActionId: pff1Assess.selectiveSim.simByActionId,
    });
    const deviousHist = pff1Hist.ranked.find(r => r.candidate.action.actionId === deviousSwap.candidate.action.actionId)!;
    assert.ok(deviousHist.marginOverHold > deviousSwap.marginOverHold, `Perfil histórico sin continuousDeficit no debe aplicar clamp Lote 4 (${label})`);
  };
  verifyPff1(pff1SyntheticState, '#39 synthetic');

  const pff1Row = readJournalRow(
    'audit/competition/runs/holdout3-200-cand-1ade434/w1/h3-145-H326PFF1/journal.jsonl',
    r => r.type === 'intent' && r.id === 167 && r.origin === 'swap_sell',
  );
  if (pff1Row) {
    verifyPff1(adviceMod.adaptLiveState(pff1Row.visible, pff1Row.tracker, { phaseA: 'A2-2b' }).state, '#39 journal');
  }

  // #46 H326OHCC #113 (Stencil 3/5 + buy j_mad vs The Needle 20k): always verify synthetic copy first.
  const ohccRemoved = new Set(['8H', 'KH', '8D', 'KD', '7C', '9C', 'KC']);
  const ohccDeck = [
    ...STD_DECK
      .filter(c => !ohccRemoved.has(`${c.rank}${c.suit}`))
      .map(c => ((c.rank === 'Q' && (c.suit === 'S' || c.suit === 'H')) ? { ...c, enhancement: 'lucky' } : c)),
    { suit: 'D', rank: 'A', enhancement: 'none', edition: 'base', seal: 'none', bonus: 0 },
    { suit: 'C', rank: 'A', enhancement: 'none', edition: 'base', seal: 'none', bonus: 0 },
  ];
  const ohccSyntheticState = adviceMod.adaptLiveState(makeVisibleShop({
    ante: 6, money: 132, smallScore: 20000, bigScore: 30000, bossScore: 20000, bossName: 'The Needle', rerollCost: 7,
    handsLeft: 6, discardsLeft: 4, usedVouchers: { v_grabber: '', v_wasteful: '' },
    deckMultiset: ohccDeck,
    hands: {
      ...BASE_HANDS,
      'Full House': { level: 2, chips: 65, mult: 6, played: 0, played_this_round: 0 },
      'Flush': { level: 2, chips: 50, mult: 6, played: 2, played_this_round: 0 },
      'Pair': { level: 3, chips: 40, mult: 4, played: 5, played_this_round: 0 },
      'High Card': { level: 5, chips: 45, mult: 5, played: 19, played_this_round: 4 },
    },
    jokers: [
      { id: 53, key: 'j_banner', label: 'Banner', set: 'JOKER', state: [], modifier: { edition: 'FOIL' }, cost: { sell: 3 }, value: { effect: 'Banner' } },
      { id: 99, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +264 Chips)' } },
      { id: 85, key: 'j_stencil', label: 'Joker Stencil', set: 'JOKER', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'X1 Mult for each empty Joker slot (Currently X2 Mult)' } },
    ],
    shopCards: [
      { id: 168, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Mad Joker' } },
      { id: 169, key: 'j_hologram', label: 'Hologram', set: 'JOKER', state: [], modifier: {}, cost: { buy: 7, sell: 3 }, value: { effect: 'Hologram' } },
    ],
  }), makeTracker(6, 'ohcc-113'), { phaseA: 'A2-2b' }).state;

  const verifyOhcc = (st: GameStateV02, label: string) => {
    const ohccAssess = assessShopWithSelectiveSim(st, activeSimOpts);
    const buyMad = ohccAssess.ranked.find(r => r.candidate.action.kind === 'buy_joker' && r.candidate.boughtJokerCatalogId === 'mad');
    assert.ok(buyMad, `Debe existir buy_joker j_mad en ${label}`);
    assert.notEqual(ohccAssess.selectedAction.actionId, buyMad.candidate.action.actionId, `${label} NO debe comprar j_mad con j_stencil`);
    assert.ok(buyMad.marginOverHold <= -FLAT_MC_REGRESSION_CLAMP_MARGIN + 1e-4, `Esperaba marginOverHold <= -1.0 en ${label}, obtuvo ${buyMad.marginOverHold}`);
  };
  verifyOhcc(ohccSyntheticState, '#46 synthetic');

  const ohccRow = readJournalRow(
    'audit/competition/runs/holdout3-200-cand-1ade434/w4/h3-164-H326OHCC/journal.jsonl',
    r => r.type === 'intent' && r.id === 113,
  );
  if (ohccRow) {
    verifyOhcc(adviceMod.adaptLiveState(ohccRow.visible, ohccRow.tracker, { phaseA: 'A2-2b' }).state, '#46 journal');
  }

  // Scalers MUST remain unclamped even with -35% p50 + winRate drop
  const obeliskState = adviceMod.adaptLiveState(makeVisibleShop({
    jokers: [
      { id: 1, key: 'j_banner', label: 'Banner', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'Banner' } },
    ],
    shopCards: [
      { id: 10, key: 'j_obelisk', label: 'Obelisk', set: 'JOKER', state: [], modifier: {}, cost: { buy: 8, sell: 4 }, value: { effect: 'Currently X1 Mult' } },
    ],
  }), makeTracker(6), { phaseA: 'A2-2b' }).state;
  const buyObelisk = generateShopCandidates(obeliskState).find(c => c.boughtJokerCatalogId === 'obelisk')!;
  const simHold = makeSim({ candidateWinRate: 0.90, quantiles: { p10: 15000, p50: 20000, p90: 25000 } });
  const simOb = makeSim({ candidateWinRate: 0.60, quantiles: { p10: 9000, p50: 12000, p90: 15000 }, baseQuantiles: simHold.quantiles });
  assert.equal(isFlatNonScalingMcRegression(obeliskState, buyObelisk, simHold, simOb), false);
});

test('H3-LOG-06 cascada de Pasada 2 (reroll / open_pack / hold) y evaluateSubsetShopRetry (baseQuantiles + parciales)', async () => {
  const adviceMod = await loadAdviceMod();
  const baseProfileOpts = buildSelectiveSimOptionsForProfile(ACTIVE_SHOP_POLICY_PROFILE);
  const { selectiveSim: _unused, ...shadowOpts } = baseProfileOpts;

  // Cascade to reroll (high surplus cash)
  const rerollState = adviceMod.adaptLiveState(makeVisibleShop({
    money: 80,
    jokers: [{ id: 1, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } }],
    shopCards: [{ id: 10, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Mad Joker' } }],
  }), makeTracker(6), { phaseA: 'A2-2b' }).state;
  const rerollHold = makeSim({ candidateWinRate: 0.50, quantiles: { p10: 8000, p50: 10000, p90: 12000 } });
  const rerollMad = makeSim({ candidateWinRate: 0.30, quantiles: { p10: 5000, p50: 7000, p90: 9000 }, baseQuantiles: rerollHold.quantiles });
  const rerollRes = assessShopShadow(rerollState, {
    ...shadowOpts,
    simByActionId: new Map([
      ['hold', rerollHold],
      ['buy_joker:api-card-10', rerollMad],
    ]),
  });
  assert.equal(rerollRes.selectedAction.kind, 'reroll');

  // Cascade to open_pack (free pack beats hold when cash is tight)
  const packState = adviceMod.adaptLiveState(makeVisibleShop({
    money: 4,
    jokers: [{ id: 1, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } }],
    shopCards: [{ id: 10, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Mad Joker' } }],
    packs: [{ id: 20, key: 'p_arcana_normal_1', label: 'Arcana Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 0, sell: 0 } }],
  }), makeTracker(6), { phaseA: 'A2-2b' }).state;
  const packRes = assessShopShadow(packState, {
    ...shadowOpts,
    simByActionId: new Map([
      ['hold', rerollHold],
      ['buy_joker:api-card-10', rerollMad],
    ]),
  });
  assert.equal(packRes.selectedAction.kind, 'open_pack');

  // Cascade to hold (no surplus, no free pack)
  const holdState = adviceMod.adaptLiveState(makeVisibleShop({
    money: 4,
    jokers: [{ id: 1, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } }],
    shopCards: [{ id: 10, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Mad Joker' } }],
  }), makeTracker(6), { phaseA: 'A2-2b' }).state;
  const holdRes = assessShopShadow(holdState, {
    ...shadowOpts,
    simByActionId: new Map([
      ['hold', rerollHold],
      ['buy_joker:api-card-10', rerollMad],
    ]),
  });
  assert.equal(holdRes.selectedAction.kind, 'hold');

  // evaluateSubsetShopRetry: (a) deltaToSim=0 keeps clamp, (b) deltaToSim>0 propagates baseQuantiles & clamps promoted flat joker
  const retryFullVisible = makeVisibleShop({
    ante: 6, money: 40, smallScore: 20000, bigScore: 30000, bossScore: 20000, bossName: 'The Needle',
    jokers: [
      { id: 53, key: 'j_banner', label: 'Banner', set: 'JOKER', state: [], modifier: { edition: 'FOIL' }, cost: { sell: 3 }, value: { effect: 'Banner' } },
      { id: 99, key: 'j_bull', label: 'Bull', set: 'JOKER', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently +80 Chips' } },
      { id: 85, key: 'j_stencil', label: 'Joker Stencil', set: 'JOKER', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Currently X2 Mult' } },
    ],
    shopCards: [
      { id: 168, key: 'j_mad', label: 'Mad Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Mad Joker' } },
      { id: 169, key: 'j_devious', label: 'Devious Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: 'Devious Joker' } },
    ],
    packs: [{ id: 170, key: 'p_arcana_normal_1', label: 'Arcana Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } }],
  });
  const retryFullState = adviceMod.adaptLiveState(retryFullVisible, makeTracker(6, 'retry-base'), { phaseA: 'A2-2b' }).state;
  const fullAssess = assessShopWithSelectiveSim(retryFullState, buildSelectiveSimOptionsForProfile(ACTIVE_SHOP_POLICY_PROFILE, { maxCandidates: 1, now: () => 0 }));
  assert.ok(fullAssess.selectiveSim.baseQuantiles, 'Prev assess debe tener baseQuantiles');

  // Case (a): exclude non-top offer -> deltaToSim === 0
  const sameTopVisible = {
    ...retryFullVisible,
    shop: { count: 1, cards: [retryFullVisible.shop.cards[0]!] },
  };
  const sameTopState = adviceMod.adaptLiveState(sameTopVisible, makeTracker(6, 'retry-base'), { phaseA: 'A2-2b' }).state;
  const retryNoDelta = evaluateSubsetShopRetry(fullAssess, sameTopState, shadowOpts, {
    maxCandidates: 1,
    samples: 32,
    budgetMs: 60,
    isFastMc: true,
    prevState: retryFullState,
    now: () => 0,
  });
  assert.ok(retryNoDelta, 'Retry sin delta debe retornar assessment');
  assert.equal(retryNoDelta.selectiveSim.newlySimulatedActionIds?.length ?? 0, 0);

  // Case (b): exclude the simulated offer so the second flat joker gets promoted (deltaToSim > 0)
  const topActionId = fullAssess.selectiveSim.simulatedActionIds.find(id => id !== 'hold');
  const excludedId = topActionId ? Number(topActionId.split('-').pop()) : 168;
  const promotedVisible = {
    ...retryFullVisible,
    shop: { count: 1, cards: retryFullVisible.shop.cards.filter(c => c.id !== excludedId) },
  };
  const promotedState = adviceMod.adaptLiveState(promotedVisible, makeTracker(6, 'retry-base'), { phaseA: 'A2-2b' }).state;
  const retryWithDelta = evaluateSubsetShopRetry(fullAssess, promotedState, shadowOpts, {
    maxCandidates: 1,
    samples: 32,
    budgetMs: 60,
    isFastMc: true,
    prevState: retryFullState,
    now: () => 0,
  });
  assert.ok(retryWithDelta, 'Retry con delta debe retornar assessment');
  const newlyId = retryWithDelta.selectiveSim.newlySimulatedActionIds?.[0];
  assert.ok(newlyId, 'Debe promover y simular la segunda carta plana');
  const promotedSig = retryWithDelta.selectiveSim.simByActionId?.get(newlyId);
  assert.deepEqual(promotedSig?.baseQuantiles, fullAssess.selectiveSim.baseQuantiles, 'evaluateSubsetShopRetry debe propagar baseQuantiles');
  const revealSig = retryWithDelta.selectiveSim.simByActionId?.get('open_pack:api-pack-170');
  assert.equal(revealSig?.provenance, 'inherited', 'La entrada reveal debe permanecer inherited');
});

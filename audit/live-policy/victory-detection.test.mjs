import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isTrueVictoryState,
  resolveSweepOutcome,
  summarizeSweepRun,
  renderSweepReport,
} from './sweep.mjs';
import {
  reconcileRunOutcome,
  loadPolicyRuns,
  comparePairedRuns,
  renderComparisonMarkdown,
  classifyDefeat,
  summarizeLossAutopsy,
  autopsyPolicyDirectory,
  renderAutopsyMarkdown,
  detectScoreMismatch,
} from '../competition/compare-policies.mjs';
import {
  assertNoH1OrSeedLeak,
  sanitizeShopExitCase,
  extractShopExitCases,
} from './replay-shop.mjs';
import { planVerdantLeafSell } from './verdant_leaf.mjs';
import { adaptLiveState } from './advice.mjs';

test('BUG-BALATROBOT-A8-WON-FLAG: GAME_OVER en Jefe de Ante 8 con visible.won=true y chips<target se registra como derrota', () => {
  // Exact shape emitted by BalatroBot on Violet Vessel (DV2AJ1E7) and Verdant Leaf (VL5AEM7D) A8 Boss losses.
  const violetVesselLoss = {
    state: 'GAME_OVER',
    ante_num: 8,
    round_num: 25,
    won: true,
    money: 2,
    round: { hands_left: 0, discards_left: 0, chips: 292197, hands_played: 5, discards_used: 3 },
    blinds: {
      boss: { name: 'Violet Vessel', type: 'BOSS', status: 'CURRENT', score: 300000 },
    },
  };
  assert.equal(isTrueVictoryState(violetVesselLoss), false);
  const resolved = resolveSweepOutcome(violetVesselLoss);
  assert.equal(resolved.outcome, 'lost');
  assert.equal(resolved.won, false);
  assert.equal(resolved.rawVisibleWon, true);
  assert.equal(resolved.finalState, 'GAME_OVER');
  assert.equal(resolved.finalChips, 292197);
  assert.equal(resolved.finalTarget, 300000);

  const summary = summarizeSweepRun({
    runId: 'sweep-06-DV2AJ1E7',
    seed: 'DV2AJ1E7',
    profile: { deck: 'BLUE', stake: 'WHITE', seed: 'DV2AJ1E7' },
    outcome: resolved.outcome,
    rawVisibleWon: resolved.rawVisibleWon,
    finalState: resolved.finalState,
    finalChips: resolved.finalChips,
    finalTarget: resolved.finalTarget,
    finalAnte: 8,
    finalRound: 25,
    finalMoney: 2,
    finalJokers: ['j_baseball', 'j_photograph', 'j_ramen'],
    decisions: [],
    hands: { total: 69, efhiii: 60, heuristic: 6 },
    anomalies: [{ kind: 'death_diagnostic', step: 276, ante: 8, money: 2, detail: 'Muerte en Violet Vessel (meta=300000, chips=292197) [rawVisibleWon=true]' }],
    elapsedSec: 124.7,
  });
  assert.equal(summary.outcome, 'lost');
  assert.equal(summary.won, false);
  assert.equal(summary.rawVisibleWon, true);
  assert.equal(summary.finalState, 'GAME_OVER');
  assert.equal(summary.finalChips, 292197);
  assert.equal(summary.finalTarget, 300000);

  const reportMd = renderSweepReport({ startedAt: '2026-12-22T00:00:00Z', deck: 'BLUE', stake: 'WHITE', runs: [summary] });
  assert.match(reportMd, /Victorias: \*\*0\/1\*\*/);
  assert.match(reportMd, /\| \*\*lost\*\* \|/);
});

test('Victoria real en Jefe de Ante 8 (ROUND_EVAL Ante 9, Mr. Bones en ROUND_EVAL A8 y Endless GAME_OVER A9+) se mantiene como won', () => {
  const cleanWin = {
    state: 'ROUND_EVAL',
    ante_num: 9,
    round_num: 24,
    won: true,
    round: { chips: 120750, hands_left: 2 },
    blinds: { boss: { name: 'Verdant Leaf', status: 'DEFEATED', score: 100000 } },
  };
  assert.equal(isTrueVictoryState(cleanWin), true);
  assert.equal(resolveSweepOutcome(cleanWin).outcome, 'won');

  const mrBonesWin = {
    state: 'ROUND_EVAL',
    ante_num: 8,
    round_num: 24,
    won: true,
    round: { chips: 30000, hands_left: 0 },
    blinds: { boss: { name: 'Crimson Heart', status: 'DEFEATED', score: 100000 } },
  };
  assert.equal(isTrueVictoryState(mrBonesWin), true);
  assert.equal(resolveSweepOutcome(mrBonesWin).outcome, 'won');

  const endlessDeath = {
    state: 'GAME_OVER',
    ante_num: 9,
    round_num: 26,
    won: true,
    round: { chips: 80000, hands_left: 0 },
    blinds: { small: { name: 'Small Blind', status: 'CURRENT', score: 110000 } },
  };
  assert.equal(isTrueVictoryState(endlessDeath), true);
  assert.equal(resolveSweepOutcome(endlessDeath).outcome, 'won');

  const midRoundBogus = {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 24,
    won: true,
    round: { chips: 50000, hands_left: 2 },
    blinds: { boss: { name: 'Verdant Leaf', status: 'CURRENT', score: 100000 } },
  };
  assert.equal(isTrueVictoryState(midRoundBogus), false);
});

test('compare-policies.mjs filtra falsas victorias A8 tanto en diarios historicos como en resumenes en memoria y preserva rawVisibleWon', () => {
  // 1. In-memory summary reconciliation
  const falseSummary = reconcileRunOutcome({
    seed: 'VL5AEM7D',
    outcome: 'won',
    rawVisibleWon: true,
    finalState: 'GAME_OVER',
    finalAnte: 8,
    finalChips: 82583,
    finalTarget: 100000,
  });
  assert.equal(falseSummary.outcome, 'lost');
  assert.equal(falseSummary.won, false);
  assert.equal(falseSummary.rawVisibleWon, true);
  assert.equal(falseSummary.falseWinCorrected, true);

  // 2. Historical directory with legacy sweep-summary.json (outcome='won', no finalState) + journal.jsonl
  const root = mkdtempSync(join(tmpdir(), 'balatro-won-fix-'));
  try {
    const falseRunDir = join(root, 'p1', 'sweep-01-VL5AEM7D');
    const trueRunDir = join(root, 'p1', 'sweep-02-VL5A11SK');
    mkdirSync(falseRunDir, { recursive: true });
    mkdirSync(trueRunDir, { recursive: true });

    writeFileSync(join(falseRunDir, 'sweep-summary.json'), JSON.stringify({
      runId: 'sweep-01-VL5AEM7D', seed: 'VL5AEM7D', outcome: 'won', finalAnte: 8, finalRound: 24,
      finalMoney: 0, anomalyCounts: {}, anomalies: [],
    }));
    writeFileSync(join(falseRunDir, 'journal.jsonl'), [
      JSON.stringify({ type: 'shop_advice', elapsedMs: 12.5 }),
      JSON.stringify({
        type: 'applied', id: 238,
        visible: {
          state: 'GAME_OVER', ante_num: 8, round_num: 24, won: true,
          round: { chips: 82583 },
          blinds: { boss: { name: 'Verdant Leaf', status: 'CURRENT', score: 100000 } },
        },
      }),
    ].join('\n') + '\n');

    writeFileSync(join(trueRunDir, 'sweep-summary.json'), JSON.stringify({
      runId: 'sweep-02-VL5A11SK', seed: 'VL5A11SK', outcome: 'won', finalAnte: 9, finalRound: 24,
      finalMoney: 14, anomalyCounts: {}, anomalies: [],
    }));
    writeFileSync(join(trueRunDir, 'journal.jsonl'), [
      JSON.stringify({ type: 'shop_advice', elapsedMs: 9.0 }),
      JSON.stringify({
        type: 'applied', id: 250,
        visible: {
          state: 'ROUND_EVAL', ante_num: 9, round_num: 24, won: true,
          round: { chips: 145000 },
          blinds: { boss: { name: 'Crimson Heart', status: 'DEFEATED', score: 100000 } },
        },
      }),
    ].join('\n') + '\n');

    const loaded = loadPolicyRuns(root);
    const rFalse = loaded.runsBySeed.get('VL5AEM7D');
    const rTrue = loaded.runsBySeed.get('VL5A11SK');
    assert.equal(rFalse.outcome, 'lost');
    assert.equal(rFalse.won, false);
    assert.equal(rFalse.rawVisibleWon, true);
    assert.equal(rFalse.falseWinCorrected, true);
    assert.equal(rTrue.outcome, 'won');
    assert.equal(rTrue.won, true);
    assert.equal(rTrue.rawVisibleWon, true);
    assert.equal(rTrue.falseWinCorrected, false);

    const cmp = comparePairedRuns([
      { seed: 'VL5AEM7D', baseline: rFalse, candidate: rTrue },
      { seed: 'VL5A11SK', baseline: rTrue, candidate: rTrue },
    ], { minRunsForPromote: 2, resamples: 200 });
    assert.equal(cmp.baseline.wins, 1);
    assert.equal(cmp.baseline.rawVisibleWins, 2);
    assert.equal(cmp.baseline.falseWinsFiltered, 1);
    assert.equal(cmp.candidate.wins, 2);
    assert.equal(cmp.candidate.falseWinsFiltered, 0);

    const md = renderComparisonMarkdown(cmp);
    assert.match(md, /1\/2 \(50\.0 %\)/);
    assert.match(md, /2\/2 \(100\.0 %\)/);
    assert.match(md, /1 falsas A8 filtradas/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Autopsia automática en compare-policies.mjs clasifica deterministamente las 7 etiquetas y recupera jokers previos a Amber Acorn', () => {
  const verdantLoss = classifyDefeat({
    seed: 'TEST0001', outcome: 'lost', finalAnte: 8, finalMoney: 4,
    fatalBlindName: 'Verdant Leaf', soldInFatalBlind: false,
    finalJokers: ['j_photograph', 'j_joker', 'j_misprint', 'j_sly', 'j_banner'],
    lastFastMcWin: 0.25,
  });
  assert.deepEqual(verdantLoss.tags, ['VERDANT_LEAF_UNSOLD', 'SLOT_LOCK_5_5', 'LOW_XMULT']);

  const soldVerdant = classifyDefeat({
    seed: 'TEST0002', outcome: 'lost', finalAnte: 8, finalMoney: 35,
    fatalBlindName: 'Verdant Leaf', soldInFatalBlind: true,
    finalJokers: ['j_photograph', 'j_constellation', 'j_ramen', 'j_card_sharp'],
    lastFastMcWin: 0.85,
  });
  assert.deepEqual(soldVerdant.tags, ['CASH_HOARDING', 'ORACLE_GAP']);

  const earlyLoss = classifyDefeat({
    seed: 'TEST0003', outcome: 'lost', finalAnte: 2, finalMoney: 5,
    fatalBlindName: 'Small Blind', finalJokers: ['j_mail'], lastFastMcWin: 0.75,
  });
  assert.deepEqual(earlyLoss.tags, ['EARLY_A1_A3', 'ORACLE_GAP']);

  const wallLoss = classifyDefeat({
    seed: 'TEST0004', outcome: 'lost', finalAnte: 5, finalMoney: 32,
    fatalBlindName: 'The Wall',
    finalJokers: ['j_square', 'j_crazy', 'j_jolly', 'j_abstract', 'j_banner'],
    lastFastMcWin: 0,
  });
  assert.deepEqual(wallLoss.tags, ['SLOT_LOCK_5_5', 'LOW_XMULT', 'CASH_HOARDING', 'BOSS_WALL_OX_ACORN']);

  assert.equal(classifyDefeat({ seed: 'WIN0001', outcome: 'won', finalAnte: 9 }), null);

  // Disk-level Amber Acorn pre-hidden joker recovery + autopsyPolicyDirectory
  const root = mkdtempSync(join(tmpdir(), 'balatro-autopsy-'));
  try {
    const runDir = join(root, 'p1', 'sweep-01-TESTACRN');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'sweep-summary.json'), JSON.stringify({
      runId: 'sweep-01-TESTACRN', seed: 'TESTACRN', outcome: 'won', finalAnte: 8, finalRound: 24,
      finalMoney: 10, anomalyCounts: {}, anomalies: [],
    }));
    writeFileSync(join(runDir, 'journal.jsonl'), [
      JSON.stringify({ type: 'shop_advice', elapsedMs: 14, shadow: { selectiveSim: { baseWinRate: 0.8438 } } }),
      JSON.stringify({
        type: 'applied', id: 200,
        visible: {
          state: 'SHOP', ante_num: 8, round_num: 23, won: false, money: 10,
          jokers: { limit: 5, cards: [{ key: 'j_banner' }, { key: 'j_supernova' }, { key: 'j_abstract' }, { key: 'j_splash' }, { key: 'j_blackboard' }] },
        },
      }),
      JSON.stringify({
        type: 'applied', id: 210,
        visible: {
          state: 'GAME_OVER', ante_num: 8, round_num: 24, won: true, money: 10,
          round: { chips: 91205 },
          jokers: { limit: 5, cards: [{ state: { hidden: true } }, { state: { hidden: true } }, { state: { hidden: true } }, { state: { hidden: true } }, { state: { hidden: true } }] },
          blinds: { boss: { name: 'Amber Acorn', status: 'CURRENT', score: 100000 } },
        },
      }),
    ].join('\n') + '\n');

    const report = autopsyPolicyDirectory(root);
    assert.equal(report.wins, 0);
    assert.equal(report.falseWinsFiltered, 1);
    assert.equal(report.lossAutopsy.totalLosses, 1);
    assert.equal(report.lossAutopsy.tagCounts.SLOT_LOCK_5_5, 1);
    assert.equal(report.lossAutopsy.tagCounts.LOW_XMULT, 1);
    assert.equal(report.lossAutopsy.tagCounts.ORACLE_GAP, 1);
    assert.equal(report.lossAutopsy.tagCounts.BOSS_WALL_OX_ACORN, 1);
    assert.equal(report.lossAutopsy.defeats[0].xMultCount, 1);
    const md = renderAutopsyMarkdown(report);
    assert.match(md, /SLOT_LOCK_5_5/);
    assert.match(md, /BOSS_WALL_OX_ACORN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('replay-shop.mjs sanitiza estados de salida de tienda sin fugas H1 ni de semilla y extrae solo derrotas Ante 4-8', () => {
  const root = mkdtempSync(join(tmpdir(), 'balatro-replay-shop-'));
  try {
    const d1 = join(root, 'p1', 'sweep-01-VL5A9999');
    const dEarly = join(root, 'p1', 'sweep-02-VL5A8888');
    mkdirSync(d1, { recursive: true });
    mkdirSync(dEarly, { recursive: true });

    writeFileSync(join(dEarly, 'sweep-summary.json'), JSON.stringify({
      runId: 'sweep-02-VL5A8888', seed: 'VL5A8888', outcome: 'lost', finalAnte: 2, finalRound: 5,
    }));
    writeFileSync(join(dEarly, 'journal.jsonl'), JSON.stringify({
      type: 'applied', id: 1, visible: { state: 'GAME_OVER', ante_num: 2, won: false },
    }) + '\n');

    writeFileSync(join(d1, 'sweep-summary.json'), JSON.stringify({
      runId: 'sweep-01-VL5A9999', seed: 'VL5A9999', outcome: 'lost', finalAnte: 6, finalRound: 17,
    }));
    const shopVisible = {
      state: 'SHOP', ante_num: 5, round_num: 16, won: false, money: 34, deck: 'BLUE', stake: 'WHITE',
      round: { hands_left: 5, discards_left: 3, reroll_cost: 5, chips: 0 },
      hand: { count: 0, limit: 8, cards: [] },
      jokers: { limit: 5, count: 5, cards: [
        { id: 1, key: 'j_jolly', cost: { sell: 2 } },
        { id: 2, key: 'j_sly', cost: { sell: 2 } },
        { id: 3, key: 'j_banner', cost: { sell: 2 } },
        { id: 4, key: 'j_mail', cost: { sell: 2 } },
        { id: 5, key: 'j_misprint', cost: { sell: 2 } },
      ] },
      consumables: { limit: 2, count: 0, cards: [] },
      shop: { cards: [{ id: 10, key: 'j_ramen', set: 'JOKER', cost: { buy: 6 } }] },
      vouchers: { cards: [] },
      packs: { cards: [] },
      used_vouchers: {},
      blinds: { boss: { name: 'The Wall', status: 'UPCOMING', score: 80000 } },
      hands: { Pair: { chips: 10, mult: 2, level: 1, played: 5, played_this_round: 0 } },
      seed: 'VL5A9999', // must be stripped by visibleState
    };
    writeFileSync(join(d1, 'journal.jsonl'), [
      JSON.stringify({
        type: 'intent', id: 50, origin: 'sweep_policy',
        visible: shopVisible,
        tracker: { runId: 'sweep-01-VL5A9999', revision: 49, lastCleared: { ante: 5, kind: 'big' }, knownDeckUnmodified: true },
        decision: { method: 'next_round', params: {} },
      }),
      JSON.stringify({
        type: 'applied', id: 60,
        visible: { state: 'GAME_OVER', ante_num: 6, round_num: 17, won: false, round: { chips: 20000 }, blinds: { boss: { name: 'The Wall', status: 'CURRENT', score: 80000 } } },
      }),
    ].join('\n') + '\n');

    const extracted = extractShopExitCases(root, { minAnte: 4 });
    assert.equal(extracted.defeatsIncluded, 1);
    assert.equal(extracted.totalCases, 1);
    assert.equal(extracted.fatalExitCases, 1);
    const c = extracted.cases[0];
    assert.equal(c.tracker.runId, 'shop-a48-001');
    assert.equal(c.context.isSlotLock55, true);
    assert.equal(c.context.hasAffordableXMultInShop, true);
    assert.equal(c.context.hasDeadCash30, true);
    assert.equal(c.context.isPreBoss, true);
    assert.equal(c.context.upcomingBoss, 'The Wall');
    assert.equal(assertNoH1OrSeedLeak({ visible: c.visible, tracker: c.tracker }, 'VL5A9999'), true);
    assert.throws(() => assertNoH1OrSeedLeak({ visible: c.visible, tracker: { runId: 'sweep-01-VL5A9999' } }, 'VL5A9999'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T-VERDANT-LEAF-SELL: vende el comodín de menor impacto en Verdant Leaf cuando levantar debuffs mejora la puntuación y respeta eternos/cierre seguro', () => {
  const baseHands = {
    'High Card': { level: 1, chips: 5, mult: 1, played: 5, played_this_round: 0 },
    Pair: { level: 4, chips: 55, mult: 5, played: 20, played_this_round: 0 },
    'Two Pair': { level: 2, chips: 40, mult: 3, played: 10, played_this_round: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
    'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
  };

  // VL5AMFNG-like Verdant Leaf setup: Photograph + Constellation + weak flat Joker (+4 Mult); all cards debuffed.
  const mkCard = (id, rank, suit, debuffed = true) => ({
    id, state: debuffed ? ['DEBUFF'] : [], label: 'Base Card', set: 'DEFAULT', modifier: {},
    value: { rank, suit, effect: '+10 chips' }, key: `${suit}_${rank}`, cost: { buy: 1, sell: 1 },
  });
  const makeVis = (jokers, { debuffed = true, target = 100000, chips = 0 } = {}) => ({
    state: 'SELECTING_HAND', ante_num: 8, round_num: 24, won: false, money: 8, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 4, discards_left: 3, chips, reroll_cost: 5, hands_played: 0, discards_used: 0 },
    blinds: { boss: { name: 'Verdant Leaf', type: 'BOSS', status: 'CURRENT', score: target } },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    used_vouchers: {},
    hands: baseHands,
    hand: {
      limit: 8, count: 5,
      cards: [
        mkCard(1, 'K', 'S', debuffed), mkCard(2, 'K', 'H', debuffed),
        mkCard(3, 'Q', 'D', debuffed), mkCard(4, 'J', 'C', debuffed), mkCard(5, '2', 'S', debuffed),
      ],
    },
  });

  const visSellable = makeVis([
    { id: 10, key: 'j_photograph', label: 'Photograph', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'First played face card gives X2 Mult when scored' } },
    { id: 11, key: 'j_joker', label: 'Joker', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+4 Mult' } },
    { id: 12, key: 'j_constellation', label: 'Constellation', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'Currently X3 Mult' } },
  ]);
  const sellPlan = planVerdantLeafSell(visSellable);
  assert.ok(sellPlan, 'Debe planificar venta en Verdant Leaf cuando levantar debuff mejora el puntaje');
  assert.equal(sellPlan.method, 'sell');
  assert.deepEqual(sellPlan.params, { joker: 1 }, 'Debe sacrificar j_joker (índice 1) y preservar Photograph + Constellation');
  assert.ok(sellPlan.diagnostics.afterScore > sellPlan.diagnostics.baseScore);

  // Also verify BalatroBot exact debuff shape (`state: { debuff: true }` + `value.effect: "Scores no chips and all abilities are disabled"`).
  const visBotShape = structuredClone(visSellable);
  for (const c of visBotShape.hand.cards) {
    c.state = { debuff: true };
    c.value.effect = 'Scores no chips and all abilities are disabled';
  }
  const botSellPlan = planVerdantLeafSell(visBotShape);
  assert.ok(botSellPlan, 'Debe limpiar también el texto debuff en value.effect al simular Verdant Leaf');
  assert.deepEqual(botSellPlan.params, { joker: 1 });

  // Hand 1 with Card Sharp (inactive on hand 1, ×3 on hands 2..N) + Foil Lusty Joker (no Hearts in pair):
  // selling Card Sharp would give higher Hand 1 (1,250 vs 750), but keeping Card Sharp wins the round (7,500 vs 5,000).
  const visCardSharp = makeVis([
    { id: 20, key: 'j_lusty_joker', label: 'Lusty Joker', state: [], modifier: { edition: 'FOIL' }, cost: { sell: 3 }, value: { effect: 'Played cards with Heart suit give +3 Mult when scored' } },
    { id: 21, key: 'j_card_sharp', label: 'Card Sharp', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X3 Mult if played poker hand has already been played this round' } },
    { id: 22, key: 'j_photograph', label: 'Photograph', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: 'First played face card gives X2 Mult when scored' } },
  ]);
  visCardSharp.hand.cards[1] = mkCard(2, 'K', 'C', true);
  for (const c of visCardSharp.hand.cards) {
    c.state = { debuff: true };
    c.value.effect = 'Scores no chips and all abilities are disabled';
  }
  const csPlan = planVerdantLeafSell(visCardSharp);
  assert.ok(csPlan);
  assert.deepEqual(csPlan.params, { joker: 0 }, 'Debe sacrificar Lusty Foil y conservar Card Sharp (×3 en manos 2..N)');

  // Must NOT sell eternal jokers even if all cards are debuffed.
  const visEternalOnly = makeVis([
    { id: 10, key: 'j_joker', label: 'Joker', state: [], modifier: { eternal: true }, cost: { sell: 1 }, value: { effect: '+4 Mult' } },
  ]);
  assert.equal(planVerdantLeafSell(visEternalOnly), null);

  // Must NOT sell if debuffs are already lifted or if debuffed hand already clears the blind.
  assert.equal(planVerdantLeafSell(makeVis(visSellable.jokers.cards, { debuffed: false })), null);
  assert.equal(planVerdantLeafSell(makeVis(visSellable.jokers.cards, { target: 500 })), null);
});

test('SCORE_MISMATCH detecta discrepancias >15% en manos deterministas y excluye Misprint, Lucky y The Flint', () => {
  const baseVis = {
    ante_num: 5, round_num: 14,
    blinds: { boss: { name: 'The Hook', status: 'CURRENT', score: 22000 } },
    jokers: { cards: [{ key: 'j_raised_fist', state: [] }, { key: 'j_photograph', state: [] }] },
    hand: { cards: [{ label: 'Base Card', modifier: {}, state: [] }, { label: 'Base Card', modifier: {}, state: [] }] },
  };
  const intent = { id: 191, visible: baseVis, decision: { method: 'play', mode: 'pilot-efhiii', params: { cards: [0, 1] }, best: { hand: 'pair', score: 13430 } } };
  const applied = { id: 191, scoreDelta: 3950 };
  const mm = detectScoreMismatch(intent, applied, 'VL5A2AJP');
  assert.ok(mm);
  assert.equal(mm.seed, 'VL5A2AJP');
  assert.ok(mm.relErr > 2.0);

  // Within 15% tolerance -> no mismatch.
  assert.equal(detectScoreMismatch(intent, { id: 191, scoreDelta: 12500 }, 'VL5A2AJP'), null);

  // Misprint -> excluded (pure RNG).
  const visMisprint = structuredClone(baseVis);
  visMisprint.jokers.cards.push({ key: 'j_misprint', state: [] });
  assert.equal(detectScoreMismatch({ ...intent, visible: visMisprint }, applied, 'VL5A2AJP'), null);

  // Lucky played card -> excluded (pure RNG).
  const visLucky = structuredClone(baseVis);
  visLucky.hand.cards[0].modifier = { enhancement: 'LUCKY' };
  assert.equal(detectScoreMismatch({ ...intent, visible: visLucky }, applied, 'VL5A2AJP'), null);

  // The Flint -> excluded.
  const visFlint = structuredClone(baseVis);
  visFlint.blinds.boss.name = 'The Flint';
  assert.equal(detectScoreMismatch({ ...intent, visible: visFlint }, applied, 'VL5A2AJP'), null);
});

test('adaptLiveState concilia contadores públicos de Ramen (x100) y Ancient Joker (suit) desde value.effect', () => {
  const hands = Object.fromEntries([
    'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
    'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
  ].map(n => [n, { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 }]));
  const vis = {
    state: 'SHOP', ante_num: 6, round_num: 16, won: false, money: 20, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: {
      limit: 5, count: 2,
      cards: [
        { id: 100, key: 'j_ramen', label: 'Ramen', state: [], modifier: {}, cost: { sell: 3 }, value: { effect: 'X1.54 Mult, loses X0.01 Mult per card discarded' } },
        { id: 101, key: 'j_ancient', label: 'Ancient Joker', state: [], modifier: {}, cost: { sell: 4 }, value: { effect: 'Each played card with Heart suit gives X1.5 Mult when scored, suit changes at end of round' } },
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { cards: [] }, vouchers: { cards: [] }, packs: { cards: [] }, used_vouchers: {},
    blinds: { small: { status: 'DEFEATED', score: 20000 }, big: { status: 'UPCOMING', score: 30000 }, boss: { status: 'UPCOMING', name: 'The Hook', score: 40000 } },
    hands,
  };
  const adapted = adaptLiveState(vis, { runId: 'counter-sync', revision: 1, lastCleared: { ante: 6, kind: 'small' }, knownDeckUnmodified: true, skips: 0, tarotsUsed: 0, planetsUsed: [] });
  const jokers = adapted.state.observed.jokers.value;
  assert.equal(jokers[0].counters.x100.status, 'known');
  assert.equal(jokers[0].counters.x100.value, 154);
  assert.equal(jokers[1].counters.suit.status, 'known');
  assert.equal(jokers[1].counters.suit.value, 1);
});

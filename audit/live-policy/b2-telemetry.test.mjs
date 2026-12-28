import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adaptLiveState, createLiveAdvisor } from './advice.mjs';
import { selectSelectiveSimScenario } from '../../dist/src/advisor/selective-sim.js';
import { inspectRunJournal, reconcileRunOutcome, classifyDefeat, detectScoreMismatch, RANDOM_SCORING_JOKERS } from '../competition/compare-policies.mjs';

const BASE_HANDS = Object.fromEntries([
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
  'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
].map(n => [n, { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 }]));

test('PR B2.1 Hieroglyph: reconstruye Ante desde panel vigente o marca scenarioUnavailable sin calibrar contra meta vieja', () => {
  const baseVis = {
    state: 'SHOP',
    ante_num: 3, // dropped from 4 -> 3 after buying v_hieroglyph
    round_num: 10,
    won: false,
    money: 18,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 4, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: 0, cards: [] },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: 0, cards: [] },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    used_vouchers: { v_hieroglyph: true },
    blinds: {
      small: { status: 'DEFEATED', score: 2000 },
      big: { status: 'UPCOMING', score: 3000 },
      boss: { status: 'UPCOMING', name: 'The Hook', score: 4000 },
    },
    hands: BASE_HANDS,
  };
  const tracker = {
    runId: 'hieroglyph-test',
    revision: 1,
    lastCleared: { ante: 4, kind: 'small' },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };

  // Consistent refreshed panel -> trusts ante 3 and target 3000
  const okProj = adaptLiveState(baseVis, tracker, { phaseA: 'A2-2b' });
  assert.equal(okProj.scenarioUnavailable, false);
  assert.equal(okProj.state.observed.nextBlind.status, 'known');
  if (okProj.state.observed.nextBlind.status === 'known') {
    assert.equal(okProj.state.observed.nextBlind.value.ante, 3);
    assert.equal(okProj.state.observed.nextBlind.value.target.status, 'known');
    if (okProj.state.observed.nextBlind.value.target.status === 'known') {
      assert.equal(okProj.state.observed.nextBlind.value.target.value, 3000);
    }
  }

  // Stale panel still showing old Ante 4 score (7500) while ante_num dropped to 3 -> must NOT calibrate against old target or preset!
  const staleScoreVis = {
    ...baseVis,
    blinds: {
      small: { status: 'DEFEATED', score: 5000 },
      big: { status: 'UPCOMING', score: 7500 },
      boss: { status: 'UPCOMING', name: 'The Hook', score: 10000 },
    },
  };
  const unavailProj = adaptLiveState(staleScoreVis, tracker, { phaseA: 'A2-2b' });
  assert.equal(unavailProj.scenarioUnavailable, true);
  assert.ok(unavailProj.limitations.some(l => /Hieroglyph/i.test(l)));
  assert.equal(unavailProj.state.observed.visibleBoss.status, 'unknown');
  if (unavailProj.state.observed.nextBlind.status === 'known') {
    assert.equal(unavailProj.state.observed.nextBlind.value.target.status, 'unknown');
  }
  const selUnavail = selectSelectiveSimScenario(unavailProj.state, { logScoreToBoss: 0, logScoreToNextBlind: 0 }, { shop2B: true });
  assert.equal(selUnavail.scenarioReason, 'scenario_unavailable');

  // Post-Boss Hieroglyph without refreshed panel -> scenarioUnavailable & target unknown (never old derivedAnte=5!)
  const postBossStale = {
    ...baseVis,
    ante_num: 4,
    blinds: {
      small: { status: 'DEFEATED', score: 5000 },
      big: { status: 'DEFEATED', score: 7500 },
      boss: { status: 'DEFEATED', name: 'The Hook', score: 10000 },
    },
  };
  const postBossProj = adaptLiveState(postBossStale, { ...tracker, lastCleared: { ante: 4, kind: 'boss' } }, { phaseA: 'A2-2b' });
  assert.equal(postBossProj.scenarioUnavailable, true);
  assert.equal(selectSelectiveSimScenario(postBossProj.state, { logScoreToBoss: 0, logScoreToNextBlind: 0 }, { shop2B: true }).scenarioReason, 'scenario_unavailable');
});

test('PR B2.1 telemetría worker: auditTrace solo bajo demanda (detailedTelemetry=true) y omitido en ruta normal', async () => {
  const visible = {
    state: 'SHOP', ante_num: 4, round_num: 10, won: false, money: 28, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: 1, cards: [{ id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } }] },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: 1, cards: [{ id: 10, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } }] },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: 5000 },
      big: { status: 'UPCOMING', score: 7500 },
      boss: { status: 'UPCOMING', name: 'The Hook', score: 10000 },
    },
    hands: BASE_HANDS,
  };
  const tracker = { runId: 'trace-optin', revision: 1, lastCleared: { ante: 4, kind: 'small' }, knownDeckUnmodified: true, skips: 0, tarotsUsed: 0, planetsUsed: [] };
  const advisor = createLiveAdvisor({ policy: 'utility-2.1-mc' });
  try {
    const normal = await advisor.consult(visible, tracker);
    assert.equal(normal.status, 'ready');
    assert.equal(normal.advice.shadow.auditTrace, undefined, 'ruta normal no debe serializar auditTrace');
    assert.equal(normal.advice.shadow.selectiveSim.distance, 1);

    const detailed = await advisor.consult(visible, tracker, { detailedTelemetry: true });
    assert.equal(detailed.status, 'ready');
    assert.equal(detailed.advice.shadow.auditTrace?.schemaVersion, 'b2.1-trace-v1');
    assert.equal(detailed.advice.shadow.auditTrace?.distance, 1);
    assert.ok(detailed.advice.shadow.auditTrace?.detailedCandidates.length >= 1);
  } finally {
    await advisor.close();
  }
});

test('PR B2.1 compare-policies: alineación de escenario (alignedDirect / alignedAfterSkip / different) y gapDirect', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b2-align-'));
  try {
    const writeJournal = (rows) => {
      writeFileSync(join(dir, 'journal.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      return inspectRunJournal(dir);
    };

    // 1) alignedDirect + p >= 0.70 + lost -> gapDirect = true, ORACLE_GAP preserved
    const directInfo = writeJournal([
      { type: 'session', profile: { seed: 'TESTSEED' } },
      {
        type: 'shop_advice', decisionId: 'shop-1-1', attempt: 1, elapsedMs: 12,
        executedAction: { method: 'next_round' },
        shadow: { selectiveSim: { baseWinRate: 0.85, scenario: { blindKind: 'boss', ante: 5, targetChips: 22000 } } },
      },
      {
        type: 'intent', id: 10,
        decision: { method: 'select' },
        visible: { ante_num: 5, round_num: 15, blinds: { boss: { status: 'SELECT', score: 22000, name: 'The Fish' } } },
      },
      {
        type: 'applied', id: 11,
        visible: { state: 'GAME_OVER', ante_num: 5, round_num: 15, won: false, round: { chips: 10000 }, blinds: { boss: { status: 'CURRENT', score: 22000, name: 'The Fish' } } },
      },
    ]);
    assert.equal(directInfo.lastScenarioAlignment, 'alignedDirect');
    const directRun = reconcileRunOutcome({ seed: 'TESTSEED', outcome: 'lost', finalAnte: 5, finalMoney: 10 }, directInfo);
    assert.equal(directRun.gapDirect, true);
    const directDefeat = classifyDefeat(directRun);
    assert.ok(directDefeat.tags.includes('ORACLE_GAP'));
    assert.equal(directDefeat.gapDirect, true);

    // 2) alignedAfterSkip -> gapDirect = false even if p >= 0.70
    const skipInfo = writeJournal([
      { type: 'session', profile: { seed: 'TESTSEED' } },
      {
        type: 'shop_advice', decisionId: 'shop-1-1', attempt: 1, elapsedMs: 10,
        executedAction: { method: 'next_round' },
        shadow: { selectiveSim: { baseWinRate: 0.90, scenario: { blindKind: 'boss', ante: 5, targetChips: 22000 } } },
      },
      { type: 'intent', id: 9, decision: { method: 'skip' }, visible: { ante_num: 5, blinds: { big: { status: 'SELECT', score: 16500 } } } },
      { type: 'intent', id: 10, decision: { method: 'select' }, visible: { ante_num: 5, blinds: { boss: { status: 'SELECT', score: 22000 } } } },
      { type: 'applied', id: 11, visible: { state: 'GAME_OVER', ante_num: 5, round_num: 15, won: false, blinds: { boss: { status: 'CURRENT', score: 22000 } } } },
    ]);
    assert.equal(skipInfo.lastScenarioAlignment, 'alignedAfterSkip');
    const skipRun = reconcileRunOutcome({ seed: 'TESTSEED', outcome: 'lost', finalAnte: 5, finalMoney: 10 }, skipInfo);
    assert.equal(skipRun.gapDirect, false);

    // 3) different (simulated Boss, played Big) -> gapDirect = false, ORACLE_GAP legacy preserved
    const diffInfo = writeJournal([
      { type: 'session', profile: { seed: 'TESTSEED' } },
      {
        type: 'shop_advice', decisionId: 'shop-1-1', attempt: 1, elapsedMs: 10,
        executedAction: { method: 'next_round' },
        shadow: { selectiveSim: { baseWinRate: 0.95, scenario: { blindKind: 'boss', ante: 3, targetChips: 4000 } } },
      },
      { type: 'intent', id: 10, decision: { method: 'select' }, visible: { ante_num: 3, blinds: { big: { status: 'SELECT', score: 3000 } } } },
      { type: 'applied', id: 11, visible: { state: 'GAME_OVER', ante_num: 3, round_num: 8, won: false, blinds: { big: { status: 'CURRENT', score: 3000 } } } },
    ]);
    assert.equal(diffInfo.lastScenarioAlignment, 'different');
    const diffRun = reconcileRunOutcome({ seed: 'TESTSEED', outcome: 'lost', finalAnte: 3, finalMoney: 10 }, diffInfo);
    assert.equal(diffRun.gapDirect, false);
    assert.ok(classifyDefeat(diffRun).tags.includes('ORACLE_GAP'));

    // 4) null ante or targetChips in scenario -> must classify as 'unknown', never 'aligned*'
    const nullTargetInfo = writeJournal([
      { type: 'session', profile: { seed: 'TESTSEED' } },
      {
        type: 'shop_advice', decisionId: 'shop-1-1', attempt: 1, elapsedMs: 10,
        executedAction: { method: 'next_round' },
        shadow: { selectiveSim: { baseWinRate: 0.90, scenario: { blindKind: 'boss', ante: 5, targetChips: null } } },
      },
      { type: 'intent', id: 10, decision: { method: 'select' }, visible: { ante_num: 5, blinds: { boss: { status: 'SELECT', score: 22000 } } } },
      { type: 'applied', id: 11, visible: { state: 'GAME_OVER', ante_num: 5, round_num: 15, won: false, blinds: { boss: { status: 'CURRENT', score: 22000 } } } },
    ]);
    assert.equal(nullTargetInfo.lastScenarioAlignment, 'unknown');
    assert.equal(reconcileRunOutcome({ seed: 'TESTSEED', outcome: 'lost', finalAnte: 5, finalMoney: 10 }, nullTargetInfo).gapDirect, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Filtro j_space: RANDOM_SCORING_JOKERS ignora varianza floor de Space Joker activo (sin ocultar mismatch si está debuff)', () => {
  assert.ok(RANDOM_SCORING_JOKERS.has('j_space'));
  const baseIntent = {
    id: 42,
    decision: {
      method: 'play',
      mode: 'pilot-efhiii',
      params: { cards: [0, 1] },
      best: { hand: 'pair', score: 2000 },
    },
    visible: {
      ante_num: 4,
      round_num: 11,
      blinds: { small: { status: 'CURRENT', name: 'Small Blind', score: 5000 } },
      hand: { cards: [{ key: 'S_K', state: [], modifier: {} }, { key: 'H_K', state: [], modifier: {} }] },
      jokers: { cards: [{ key: 'j_space', state: [] }] },
    },
  };
  const applied = { id: 42, scoreDelta: 3400 };
  assert.equal(detectScoreMismatch(baseIntent, applied, 'E6242SB2'), null);

  const debuffedIntent = {
    ...baseIntent,
    visible: {
      ...baseIntent.visible,
      jokers: { cards: [{ key: 'j_space', state: { debuff: true } }] },
    },
  };
  const mm = detectScoreMismatch(debuffedIntent, applied, 'E6242SB2');
  assert.ok(mm && mm.predicted === 2000 && mm.actual === 3400);
});

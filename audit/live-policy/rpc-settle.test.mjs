import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BossEntryDesyncError,
  DEFAULT_BOSS_REROLL_TIMEOUT_MS,
  assertNoBossEntryDesync,
  bossTagRerollExpectedFrom,
  detectBossEntryDesync,
  settleVisibleWithMeta,
  settledVisible,
} from './rpc-settle.mjs';
import { MANIFEST_DEPENDENCY_PATHS, renderSweepReport, summarizeSweepRun } from './sweep.mjs';

function mkBlindSelect({
  ante = 7,
  round = 18,
  smallStatus = 'DEFEATED',
  smallTag = 'Investment Tag',
  bigStatus = 'SELECT',
  bigTag = 'Boss Tag',
  bossStatus = 'UPCOMING',
  bossName = 'The Eye',
  bossScore = 70000,
  bossEffect = 'No repeat hand types this round',
} = {}) {
  return {
    state: 'BLIND_SELECT',
    ante_num: ante,
    round_num: round,
    won: false,
    money: 15,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 6, discards_left: 4, hands_played: 0, discards_used: 0, chips: 0, reroll_cost: 5 },
    blinds: {
      small: { type: 'SMALL', status: smallStatus, name: 'Small Blind', score: 35000, effect: '', tag_name: smallTag },
      big: { type: 'BIG', status: bigStatus, name: 'Big Blind', score: 52500, effect: '', tag_name: bigTag },
      boss: { type: 'BOSS', status: bossStatus, name: bossName, score: bossScore, effect: bossEffect, tag_name: '' },
    },
    hands: {},
  };
}

function mkSelectingHand({
  ante = 7,
  round = 19,
  bossName = 'The Goad',
  bossStatus = 'CURRENT',
  bossEffect = 'All Spade cards are debuffed',
  bossScore = 70000,
} = {}) {
  return {
    state: 'SELECTING_HAND',
    ante_num: ante,
    round_num: round,
    won: false,
    money: 15,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 6, discards_left: 4, hands_played: 0, discards_used: 0, chips: 0, reroll_cost: 5 },
    blinds: {
      small: { type: 'SMALL', status: 'DEFEATED', name: 'Small Blind', score: 35000, effect: '', tag_name: 'Investment Tag' },
      big: { type: 'BIG', status: 'SKIPPED', name: 'Big Blind', score: 52500, effect: '', tag_name: 'Boss Tag' },
      boss: { type: 'BOSS', status: bossStatus, name: bossName, score: bossScore, effect: bossEffect, tag_name: '' },
    },
    hands: {},
  };
}

function mkVirtualClock() {
  let now = 0;
  return {
    nowFn: () => now,
    sleepFn: async ms => { now += ms; },
    elapsed: () => now,
  };
}

test('bossTagRerollExpectedFrom solo activa espera al saltar Small/Big Blind con Boss Tag', () => {
  const bigBossTag = mkBlindSelect({ bigStatus: 'SELECT', bigTag: 'Boss Tag', bossName: 'The Eye' });
  assert.equal(bossTagRerollExpectedFrom(bigBossTag, { method: 'skip' }), 'The Eye');
  assert.equal(bossTagRerollExpectedFrom(bigBossTag, { method: 'select' }), null);

  const smallBossTag = mkBlindSelect({
    smallStatus: 'SELECT',
    smallTag: 'Boss Tag',
    bigStatus: 'UPCOMING',
    bigTag: 'D6 Tag',
    bossName: 'The Eye',
  });
  assert.equal(bossTagRerollExpectedFrom(smallBossTag, { method: 'skip' }), 'The Eye');

  // Non-Boss tags must return null so normal skips incur zero extra delay.
  for (const tag of ['Investment Tag', 'Buffoon Tag', 'D6 Tag', 'Economy Tag', 'Coupon Tag', '']) {
    const otherTag = mkBlindSelect({ bigStatus: 'SELECT', bigTag: tag, bossName: 'The Eye' });
    assert.equal(bossTagRerollExpectedFrom(otherTag, { method: 'skip' }), null, `No debe esperar para ${tag}`);
  }

  // Boss blind itself cannot be skipped; SHOP phase never triggers.
  const bossSelect = mkBlindSelect({ bigStatus: 'SKIPPED', bossStatus: 'SELECT', bossName: 'The Eye' });
  assert.equal(bossTagRerollExpectedFrom(bossSelect, { method: 'skip' }), null);
  assert.equal(bossTagRerollExpectedFrom({ ...bigBossTag, state: 'SHOP' }, { method: 'skip' }), null);
});

test('BUG-01 reroll lento (>4.5s bajo carga): espera hasta ver el jefe nuevo y estabiliza sus campos', async () => {
  const clock = mkVirtualClock();
  const stale = mkBlindSelect({ bigStatus: 'SKIPPED', bossStatus: 'SELECT', bossName: 'The Eye' });
  const wallPartial = mkBlindSelect({
    bigStatus: 'SKIPPED',
    bossStatus: 'SELECT',
    bossName: 'The Wall',
    bossScore: 70000,
    bossEffect: 'Extra large blind',
  });
  const wallFinal = mkBlindSelect({
    bigStatus: 'SKIPPED',
    bossStatus: 'SELECT',
    bossName: 'The Wall',
    bossScore: 140000,
    bossEffect: 'Extra large blind',
  });

  // 42 polls * 120ms = 5040ms (>4.5s observed under load) still on stale The Eye,
  // then poll 43 transitions boss name, poll 44 updates score, poll 45 confirms stability.
  let calls = 0;
  const rpc = async method => {
    assert.equal(method, 'gamestate');
    calls++;
    if (calls <= 42) return stale;
    if (calls === 43) return wallPartial;
    return wallFinal;
  };

  assert.ok(DEFAULT_BOSS_REROLL_TIMEOUT_MS > 4500, 'El timeout por defecto debe superar con margen los 4.5s observados.');
  const res = await settleVisibleWithMeta(rpc, stale, {
    expectBossChangeFrom: 'The Eye',
    pollIntervalMs: 120,
    nowFn: clock.nowFn,
    sleepFn: clock.sleepFn,
  });

  assert.equal(res.bossRerollExpected, true);
  assert.equal(res.bossRerollObserved, true);
  assert.equal(res.bossRerollTimedOut, false);
  assert.equal(res.bossBefore, 'The Eye');
  assert.equal(res.bossAfter, 'The Wall');
  assert.equal(res.visible.blinds.boss.name, 'The Wall');
  assert.equal(res.visible.blinds.boss.score, 140000);
  assert.equal(calls, 45);
  assert.equal(res.polls, 45);
  assert.equal(res.elapsedMs, 45 * 120);

  // Small Blind Boss Tag (FR26RAP9 pattern): boss rerolls from The Eye -> The Club before Big Blind advice runs.
  const clock2 = mkVirtualClock();
  const smallStale = mkBlindSelect({
    smallStatus: 'SKIPPED',
    smallTag: 'Boss Tag',
    bigStatus: 'SELECT',
    bigTag: 'Coupon Tag',
    bossStatus: 'UPCOMING',
    bossName: 'The Eye',
  });
  const smallClub = mkBlindSelect({
    smallStatus: 'SKIPPED',
    smallTag: 'Boss Tag',
    bigStatus: 'SELECT',
    bigTag: 'Coupon Tag',
    bossStatus: 'UPCOMING',
    bossName: 'The Club',
    bossEffect: 'All Club cards are debuffed',
  });
  let smallCalls = 0;
  const smallRes = await settleVisibleWithMeta(
    async () => (++smallCalls <= 3 ? smallStale : smallClub),
    smallStale,
    { expectBossChangeFrom: 'The Eye', pollIntervalMs: 120, nowFn: clock2.nowFn, sleepFn: clock2.sleepFn },
  );
  assert.equal(smallRes.bossRerollObserved, true);
  assert.equal(smallRes.bossRerollTimedOut, false);
  assert.equal(smallRes.visible.blinds.boss.name, 'The Club');
  assert.equal(smallCalls, 5);
});

test('Boss Tag con cambio inmediato en la primera respuesta RPC no añade polls extra', async () => {
  const clock = mkVirtualClock();
  const alreadyRerolled = mkBlindSelect({
    bigStatus: 'SKIPPED',
    bossStatus: 'SELECT',
    bossName: 'The Goad',
    bossEffect: 'All Spade cards are debuffed',
  });

  let calls = 0;
  const rpc = async method => {
    assert.equal(method, 'gamestate');
    calls++;
    return alreadyRerolled;
  };

  const res = await settleVisibleWithMeta(rpc, alreadyRerolled, {
    expectBossChangeFrom: 'The Eye',
    pollIntervalMs: 120,
    nowFn: clock.nowFn,
    sleepFn: clock.sleepFn,
  });

  assert.equal(res.bossRerollExpected, true);
  assert.equal(res.bossRerollObserved, true);
  assert.equal(res.bossRerollTimedOut, false);
  assert.equal(res.visible.blinds.boss.name, 'The Goad');
  // Exactly 1 confirming stability poll (same as normal settledVisible).
  assert.equal(calls, 1);
  assert.equal(res.elapsedMs, 120);
});

test('Boss Tag respeta timeout acotado si el jefe nunca cambia (sin bloqueo infinito)', async () => {
  const clock = mkVirtualClock();
  const stuck = mkBlindSelect({ bigStatus: 'SKIPPED', bossStatus: 'SELECT', bossName: 'The Eye' });

  let calls = 0;
  const rpc = async () => {
    calls++;
    return stuck;
  };

  const res = await settleVisibleWithMeta(rpc, stuck, {
    expectBossChangeFrom: 'The Eye',
    pollIntervalMs: 120,
    bossRerollTimeoutMs: 600,
    nowFn: clock.nowFn,
    sleepFn: clock.sleepFn,
  });

  assert.equal(res.bossRerollExpected, true);
  assert.equal(res.bossRerollObserved, false);
  assert.equal(res.bossRerollTimedOut, true);
  assert.equal(res.bossBefore, 'The Eye');
  assert.equal(res.bossAfter, 'The Eye');
  assert.equal(calls, 5);
  assert.equal(res.elapsedMs, 600);

  // Even with a frozen clock, hard iteration cap prevents infinite looping.
  let frozenCalls = 0;
  const frozenRes = await settleVisibleWithMeta(
    async () => { frozenCalls++; return stuck; },
    stuck,
    {
      expectBossChangeFrom: 'The Eye',
      pollIntervalMs: 120,
      bossRerollTimeoutMs: 600,
      nowFn: () => 0,
      sleepFn: async () => {},
    },
  );
  assert.equal(frozenRes.bossRerollTimedOut, true);
  assert.ok(frozenCalls <= 7, `El tope de iteraciones debe cortar el bucle (calls=${frozenCalls}).`);
});

test('Tags distintos a Boss Tag conservan el flujo rápido sin espera adicional', async () => {
  const clock = mkVirtualClock();
  const before = mkBlindSelect({ bigStatus: 'SELECT', bigTag: 'Investment Tag', bossName: 'The Eye' });
  const afterSkip = mkBlindSelect({ bigStatus: 'SKIPPED', bigTag: 'Investment Tag', bossStatus: 'SELECT', bossName: 'The Eye' });

  const expectFrom = bossTagRerollExpectedFrom(before, { method: 'skip' });
  assert.equal(expectFrom, null);

  let calls = 0;
  const vis = await settledVisible(
    async () => { calls++; return afterSkip; },
    afterSkip,
    { expectBossChangeFrom: expectFrom, pollIntervalMs: 120, nowFn: clock.nowFn, sleepFn: clock.sleepFn },
  );

  assert.equal(vis.blinds.boss.name, 'The Eye');
  assert.equal(calls, 1);
  assert.equal(clock.elapsed(), 120);
});

test('detectBossEntryDesync y assertNoBossEntryDesync disparan fail-loud ante mutación de jefe (FR26UTBS)', () => {
  const selectEye = mkBlindSelect({ bigStatus: 'SKIPPED', bossStatus: 'SELECT', bossName: 'The Eye' });
  const enteredGoad = mkSelectingHand({ bossName: 'The Goad', bossEffect: 'All Spade cards are debuffed' });

  const desync = detectBossEntryDesync(selectEye, { method: 'select' }, enteredGoad);
  assert.ok(desync, 'Debe detectar mutación The Eye -> The Goad al entrar en el jefe.');
  assert.equal(desync.kind, 'boss_entry_desync');
  assert.equal(desync.phase, 'boss_select_entry');
  assert.equal(desync.selectedBoss, 'The Eye');
  assert.equal(desync.observedBoss, 'The Goad');
  assert.equal(desync.ante, 7);
  assert.equal(desync.round, 19);

  assert.throws(
    () => assertNoBossEntryDesync(selectEye, { method: 'select' }, enteredGoad),
    err => err instanceof BossEntryDesyncError && err.code === 'BOSS_ENTRY_DESYNC' && err.desync.observedBoss === 'The Goad',
  );

  // Also catches mid-round mutation on the same active Boss round.
  const hand1Eye = mkSelectingHand({ bossName: 'The Eye', bossEffect: 'No repeat hand types this round' });
  const hand2Goad = mkSelectingHand({ bossName: 'The Goad', bossEffect: 'All Spade cards are debuffed' });
  const midRound = detectBossEntryDesync(hand1Eye, { method: 'play', params: { cards: [0] } }, hand2Goad);
  assert.ok(midRound);
  assert.equal(midRound.phase, 'in_boss_round');
  assert.throws(() => assertNoBossEntryDesync(hand1Eye, { method: 'play' }, hand2Goad), BossEntryDesyncError);

  // No false positives on normal Boss entry, Big Blind select, or same-name disabled Boss (Chicot).
  const enteredEye = mkSelectingHand({ bossName: 'The Eye', bossEffect: 'No repeat hand types this round' });
  assert.equal(detectBossEntryDesync(selectEye, { method: 'select' }, enteredEye), null);

  const selectBig = mkBlindSelect({ smallStatus: 'SKIPPED', bigStatus: 'SELECT', bossStatus: 'UPCOMING', bossName: 'The Eye' });
  const inBig = {
    ...mkSelectingHand({ bossName: 'The Club', bossStatus: 'UPCOMING', bossEffect: 'All Club cards are debuffed' }),
    blinds: {
      small: { type: 'SMALL', status: 'SKIPPED', name: 'Small Blind', score: 35000, effect: '', tag_name: 'Boss Tag' },
      big: { type: 'BIG', status: 'CURRENT', name: 'Big Blind', score: 52500, effect: '', tag_name: '' },
      boss: { type: 'BOSS', status: 'UPCOMING', name: 'The Club', score: 70000, effect: 'All Club cards are debuffed', tag_name: '' },
    },
  };
  assert.equal(detectBossEntryDesync(selectBig, { method: 'select' }, inBig), null);
});

test('sweep.mjs registra rpc-settle.mjs en el manifest y reporta anomalías boss_entry_desync', () => {
  assert.ok(MANIFEST_DEPENDENCY_PATHS.includes('audit/live-policy/rpc-settle.mjs'));
  const sum = summarizeSweepRun({
    runId: 'sweep-09-FR26UTBS',
    seed: 'FR26UTBS',
    port: 12346,
    profile: { deck: 'BLUE', stake: 'WHITE', seed: 'FR26UTBS' },
    outcome: 'error',
    finalAnte: 7,
    finalRound: 19,
    finalMoney: 15,
    finalJokers: [],
    decisions: [],
    hands: { total: 0, efhiii: 0, heuristic: 0 },
    anomalies: [{ kind: 'boss_entry_desync', step: 203, ante: 7, money: 15, detail: 'Desfase The Eye -> The Goad' }],
    elapsedSec: 12.3,
  });
  assert.equal(sum.anomalyCounts.boss_entry_desync, 1);
  const md = renderSweepReport({ startedAt: '2026-12-28T00:00:00Z', deck: 'BLUE', stake: 'WHITE', port: 12346, runs: [sum] });
  assert.match(md, /boss_entry_desync/);
});

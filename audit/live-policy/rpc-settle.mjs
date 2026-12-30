/** Shared RPC settlement and boss-identity desync guards for BalatroBot harnesses
 * (`sweep.mjs`, `live_step.mjs`, `session.mjs`).
 *
 * Fixes BUG-01: skipping a blind with `Boss Tag` triggers an asynchronous Balatro reroll
 * animation (`reroll_boss`) that can take several seconds under CPU load. Early-returning on
 * identical `BLIND_SELECT` polls lets `select` instantiate the old boss in `G.GAME.blind`
 * while the delayed reroll overwrites `G.GAME.round_resets.blind_choices.Boss`, causing
 * BalatroBot to report the wrong boss for the entire round. */
import { visibleState } from './advice.mjs';

export const DEFAULT_POLL_INTERVAL_MS = 120;
export const DEFAULT_MAX_STABLE_POLLS = 3;
export const DEFAULT_BOSS_REROLL_TIMEOUT_MS = 8000;

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class BossEntryDesyncError extends Error {
  constructor(desync) {
    super(desync?.message ?? 'Desfase de jefe detectado al entrar en la ciega jefe.');
    this.name = 'BossEntryDesyncError';
    this.code = 'BOSS_ENTRY_DESYNC';
    this.desync = desync;
  }
}

function activeBlindEntry(visible) {
  return Object.entries(visible?.blinds ?? {})
    .find(([, blind]) => blind?.status === 'SELECT' || blind?.status === 'CURRENT') ?? null;
}

function normalizedBossName(visible) {
  const name = visible?.blinds?.boss?.name;
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : null;
}

/** Return the pre-skip boss name when `decision` skips a Small/Big Blind carrying `Boss Tag`,
 * or `null` for any other action/tag so normal skips pay zero extra delay. */
export function bossTagRerollExpectedFrom(beforeVisible, decision) {
  if (beforeVisible?.state !== 'BLIND_SELECT' || decision?.method !== 'skip') return null;
  const active = activeBlindEntry(beforeVisible);
  if (!active || active[0] === 'boss') return null;
  const tagName = String(active[1]?.tag_name ?? '').trim().toLowerCase();
  const tagKey = String(active[1]?.tag_key ?? '').trim().toLowerCase();
  if (tagName !== 'boss tag' && tagKey !== 'tag_boss') return null;
  return normalizedBossName(beforeVisible);
}

/** Poll `gamestate` until the sanitized visible state stabilizes.
 * When `expectBossChangeFrom` is set (after skipping a `Boss Tag`), refuses to exit early while
 * `BLIND_SELECT` still displays the pre-reroll boss name, waiting up to `bossRerollTimeoutMs`
 * before falling through cleanly with `bossRerollTimedOut: true`. */
export async function settleVisibleWithMeta(rpc, initialRaw, options = {}) {
  if (options.fast === true) {
    const vis = visibleState(initialRaw);
    const bossBefore = typeof options.expectBossChangeFrom === 'string' && options.expectBossChangeFrom.trim().length > 0
      ? options.expectBossChangeFrom.trim()
      : null;
    const bossAfter = normalizedBossName(vis);
    return {
      visible: vis,
      bossRerollExpected: bossBefore !== null,
      bossRerollObserved: bossBefore !== null && bossAfter !== null && bossAfter !== bossBefore,
      bossRerollTimedOut: false,
      bossBefore,
      bossAfter,
      polls: 0,
      elapsedMs: 0,
    };
  }
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 0
    ? options.pollIntervalMs
    : DEFAULT_POLL_INTERVAL_MS;
  const maxStablePolls = Number.isSafeInteger(options.maxStablePolls) && options.maxStablePolls >= 0
    ? options.maxStablePolls
    : DEFAULT_MAX_STABLE_POLLS;
  const bossRerollTimeoutMs = Number.isFinite(options.bossRerollTimeoutMs) && options.bossRerollTimeoutMs >= 0
    ? options.bossRerollTimeoutMs
    : DEFAULT_BOSS_REROLL_TIMEOUT_MS;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : defaultSleep;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const bossBefore = typeof options.expectBossChangeFrom === 'string' && options.expectBossChangeFrom.trim().length > 0
    ? options.expectBossChangeFrom.trim()
    : null;

  const startMs = nowFn();
  let prev = visibleState(initialRaw);
  let prevJson = JSON.stringify(prev);
  let polls = 0;

  const hasBossChanged = vis => {
    const name = normalizedBossName(vis);
    return name !== null && name !== bossBefore;
  };

  let waitingForBoss = Boolean(bossBefore && prev.state === 'BLIND_SELECT' && !hasBossChanged(prev));
  let bossRerollTimedOut = false;

  if (waitingForBoss) {
    // Hard iteration cap protects against stalled virtual clocks as well as real deadlines.
    const maxBossPolls = bossRerollTimeoutMs === 0
      ? 0
      : Math.max(1, Math.ceil(bossRerollTimeoutMs / Math.max(1, pollIntervalMs)) + 1);
    let bossPolls = 0;
    while (bossPolls < maxBossPolls && (nowFn() - startMs) < bossRerollTimeoutMs) {
      await sleepFn(pollIntervalMs);
      polls++;
      bossPolls++;
      const next = visibleState(await rpc('gamestate'));
      const nextJson = JSON.stringify(next);
      prev = next;
      prevJson = nextJson;
      if (next.state !== 'BLIND_SELECT' || hasBossChanged(next)) {
        waitingForBoss = false;
        break;
      }
    }
    if (waitingForBoss) {
      bossRerollTimedOut = true;
    }
  }

  if (!bossRerollTimedOut) {
    for (let i = 0; i < maxStablePolls; i++) {
      await sleepFn(pollIntervalMs);
      polls++;
      const next = visibleState(await rpc('gamestate'));
      const nextJson = JSON.stringify(next);
      if (nextJson === prevJson) {
        prev = next;
        break;
      }
      prev = next;
      prevJson = nextJson;
    }
  }

  const bossAfter = normalizedBossName(prev);
  return {
    visible: prev,
    bossRerollExpected: bossBefore !== null,
    bossRerollObserved: bossBefore !== null && bossAfter !== null && bossAfter !== bossBefore,
    bossRerollTimedOut,
    bossBefore,
    bossAfter,
    polls,
    elapsedMs: Math.max(0, Math.round(nowFn() - startMs)),
  };
}

/** Drop-in settled visible snapshot helper returning only the settled visible state. */
export async function settledVisible(rpc, initialRaw, options = {}) {
  const { visible } = await settleVisibleWithMeta(rpc, initialRaw, options);
  return visible;
}

/** Detect unexpected mutation of the visible Boss Blind name when entering a Boss round
 * (or mid-round inside the same Boss round), which signals Balatro's live `G.GAME.blind`
 * diverged from `visible.blinds.boss`. */
export function detectBossEntryDesync(beforeVisible, decision, afterVisible) {
  if (!beforeVisible || !afterVisible) return null;

  // 1. Entering Boss Blind via `select` from `BLIND_SELECT`.
  if (beforeVisible.state === 'BLIND_SELECT' && decision?.method === 'select') {
    const selected = activeBlindEntry(beforeVisible);
    if (selected?.[0] !== 'boss') return null;
    const selectedBoss = typeof selected[1]?.name === 'string' && selected[1].name.trim().length > 0
      ? selected[1].name.trim()
      : null;
    if (!selectedBoss) return null;
    const enteredBoss = afterVisible.state === 'SELECTING_HAND'
      || afterVisible.blinds?.boss?.status === 'CURRENT';
    if (!enteredBoss) return null;
    const observedBoss = normalizedBossName(afterVisible);
    if (!observedBoss || observedBoss === selectedBoss) return null;
    return {
      kind: 'boss_entry_desync',
      phase: 'boss_select_entry',
      ante: Number.isSafeInteger(afterVisible.ante_num) ? afterVisible.ante_num : (beforeVisible.ante_num ?? null),
      round: Number.isSafeInteger(afterVisible.round_num) ? afterVisible.round_num : (beforeVisible.round_num ?? null),
      selectedBoss,
      observedBoss,
      selectedEffect: String(selected[1]?.effect ?? ''),
      observedEffect: String(afterVisible.blinds?.boss?.effect ?? ''),
      message: `Desfase de jefe al entrar en la ciega: select vio "${selectedBoss}" pero ${afterVisible.state ?? 'SELECTING_HAND'} reporta "${observedBoss}".`,
    };
  }

  // 2. Mid-round mutation inside the same active Boss round (`SELECTING_HAND` -> `SELECTING_HAND`).
  if (
    beforeVisible.state === 'SELECTING_HAND'
    && afterVisible.state === 'SELECTING_HAND'
    && beforeVisible.blinds?.boss?.status === 'CURRENT'
    && afterVisible.blinds?.boss?.status === 'CURRENT'
    && beforeVisible.ante_num === afterVisible.ante_num
    && beforeVisible.round_num === afterVisible.round_num
  ) {
    const beforeBoss = normalizedBossName(beforeVisible);
    const afterBoss = normalizedBossName(afterVisible);
    if (beforeBoss && afterBoss && beforeBoss !== afterBoss) {
      return {
        kind: 'boss_entry_desync',
        phase: 'in_boss_round',
        ante: afterVisible.ante_num ?? null,
        round: afterVisible.round_num ?? null,
        selectedBoss: beforeBoss,
        observedBoss: afterBoss,
        selectedEffect: String(beforeVisible.blinds?.boss?.effect ?? ''),
        observedEffect: String(afterVisible.blinds?.boss?.effect ?? ''),
        message: `Desfase de jefe en mitad de la ronda: pasó de "${beforeBoss}" a "${afterBoss}" en A${afterVisible.ante_num} R${afterVisible.round_num}.`,
      };
    }
  }

  return null;
}

/** Fail-loud assertion wrapper around `detectBossEntryDesync`. */
export function assertNoBossEntryDesync(beforeVisible, decision, afterVisible) {
  const desync = detectBossEntryDesync(beforeVisible, decision, afterVisible);
  if (desync) throw new BossEntryDesyncError(desync);
  return null;
}

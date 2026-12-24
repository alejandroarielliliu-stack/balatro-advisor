import type { Fact, GameStateV02 } from '../../state/model.js';
import type { CandidateAction, StrategicRegime } from '../decision-contract.js';
import { estimateFastBlindMc, FAST_BLIND_MC_DEFAULT_SAMPLES } from '../fast-blind-mc.js';
import { normalizeCanonicalJokerId } from './contract.js';

export const SHADOW22_GUARDRAIL_VERSION = 'shadow22-fastmc-guardrail-1' as const;

export type GuardrailBlockReason =
  | 'endgame_drop_exceeded'
  | 'safe_floor_breached'
  | 'high_band_drop_exceeded'
  | 'low_band_drop_exceeded'
  | 'fast_mc_unavailable_risky_override';

export interface FastMcGuardrailPolicy {
  /** Base win-rate boundary separating high-confidence band from fragile band (default `0.85`). */
  readonly highWinThreshold: number;
  /** Maximum allowed win-rate drop when `baseFastMcWin >= highWinThreshold` (default `0.08`). */
  readonly maxDropWhenHigh: number;
  /** Maximum allowed win-rate drop when `baseFastMcWin < highWinThreshold` (default `0.05`). */
  readonly maxDropWhenLow: number;
  /** Base win-rate trigger for absolute tactical floor (default `0.95`). */
  readonly safeFloorTrigger: number;
  /** Absolute minimum win-rate when `baseFastMcWin >= safeFloorTrigger` (default `0.85`). */
  readonly safeFloorMin: number;
  /** Ante at/above which endgame drop cap applies (default `8`). */
  readonly endgameAnte: number;
  /** Maximum allowed win-rate drop in endgame (default `0.03`). */
  readonly endgameMaxDrop: number;
}

/** Empirical Astra tactical no-suicide cuts (SHADOW22B-FASTMC-GUARDRAIL):
 * - base >= 0.85: reject if cand < base - 0.08
 * - base < 0.85:  reject if cand < base - 0.05
 * - base >= 0.95: absolute floor cand >= 0.85
 * - endgame (A8): tighten to cand >= base - 0.03
 * Zero artificial penalty inside the safe band. */
export const DEFAULT_FAST_MC_GUARDRAIL_POLICY: FastMcGuardrailPolicy = Object.freeze({
  highWinThreshold: 0.85,
  maxDropWhenHigh: 0.08,
  maxDropWhenLow: 0.05,
  safeFloorTrigger: 0.95,
  safeFloorMin: 0.85,
  endgameAnte: 8,
  endgameMaxDrop: 0.03,
});

export interface GuardrailDecisionInput {
  readonly baseFastMcWin: number | null;
  readonly candFastMcWin: number | null;
  readonly ante: number;
  readonly regime?: StrategicRegime | undefined;
  readonly actionKind?: CandidateAction['kind'] | undefined;
  readonly policy?: FastMcGuardrailPolicy | undefined;
}

export interface GuardrailEvaluation {
  readonly allowed: boolean;
  readonly baseFastMcWin: number | null;
  readonly candFastMcWin: number | null;
  readonly deltaFastMcWin: number | null;
  readonly effectiveMinWin: number | null;
  readonly blockedByGuardrail: boolean;
  readonly blockReason: GuardrailBlockReason | null;
}

const EPS = 1e-9;
const CASH_SCALING_JOKERS: ReadonlySet<string> = new Set(['bull', 'bootstraps', 'vagabond']);
const TACTICAL_VOUCHERS: ReadonlySet<string> = new Set([
  'v_grabber', 'v_nacho_tong', 'v_wasteful', 'v_recyclomancy',
  'v_paint_brush', 'v_palette', 'v_hieroglyph', 'v_petroglyph',
  'v_observatory', 'v_directors_cut', 'v_retcon',
]);

const factVal = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

/** Pure evaluation of the hard tactical Fast-MC guardrail.
 * Never adds any penalty to value estimates inside the safe band. */
export function evaluateFastMcGuardrail(input: GuardrailDecisionInput): GuardrailEvaluation {
  const policy = input.policy ?? DEFAULT_FAST_MC_GUARDRAIL_POLICY;
  const { baseFastMcWin, candFastMcWin, ante, regime, actionKind } = input;

  if (baseFastMcWin === null || candFastMcWin === null || !Number.isFinite(baseFastMcWin) || !Number.isFinite(candFastMcWin)) {
    // Under H1, if deck is unknown and Fast-MC is unavailable, conservatively block destructive overrides.
    const riskyUnknown = actionKind === 'swap_joker' || actionKind === 'sell_joker';
    return {
      allowed: !riskyUnknown,
      baseFastMcWin: baseFastMcWin !== null && Number.isFinite(baseFastMcWin) ? baseFastMcWin : null,
      candFastMcWin: candFastMcWin !== null && Number.isFinite(candFastMcWin) ? candFastMcWin : null,
      deltaFastMcWin: null,
      effectiveMinWin: null,
      blockedByGuardrail: riskyUnknown,
      blockReason: riskyUnknown ? 'fast_mc_unavailable_risky_override' : null,
    };
  }

  const isEndgame = ante >= policy.endgameAnte || regime === 'endgame';
  const dropCap = isEndgame
    ? policy.endgameMaxDrop
    : (baseFastMcWin >= policy.highWinThreshold ? policy.maxDropWhenHigh : policy.maxDropWhenLow);
  const dropFloor = Math.max(0, baseFastMcWin - dropCap);
  const absFloor = baseFastMcWin >= policy.safeFloorTrigger ? policy.safeFloorMin : 0;
  const effectiveMinWin = Math.max(dropFloor, absFloor);
  const deltaFastMcWin = Number((candFastMcWin - baseFastMcWin).toFixed(6));

  if (candFastMcWin + EPS < effectiveMinWin) {
    let blockReason: GuardrailBlockReason;
    if (isEndgame && candFastMcWin + EPS < baseFastMcWin - policy.endgameMaxDrop) {
      blockReason = 'endgame_drop_exceeded';
    } else if (baseFastMcWin >= policy.safeFloorTrigger && candFastMcWin + EPS < policy.safeFloorMin) {
      blockReason = 'safe_floor_breached';
    } else if (baseFastMcWin >= policy.highWinThreshold) {
      blockReason = 'high_band_drop_exceeded';
    } else {
      blockReason = 'low_band_drop_exceeded';
    }
    return {
      allowed: false,
      baseFastMcWin,
      candFastMcWin,
      deltaFastMcWin,
      effectiveMinWin: Number(effectiveMinWin.toFixed(6)),
      blockedByGuardrail: true,
      blockReason,
    };
  }

  return {
    allowed: true,
    baseFastMcWin,
    candFastMcWin,
    deltaFastMcWin,
    effectiveMinWin: Number(effectiveMinWin.toFixed(6)),
    blockedByGuardrail: false,
    blockReason: null,
  };
}

/** True when executing `action` cannot alter next-blind scoring state (same jokers, hand levels,
 * deck, resources, and boss, AND no cash-scaling joker is owned). Allows exact 0-cost Fast-MC reuse. */
export function isActionTacticallyInvariantForFastMc(
  rootState: GameStateV02,
  action: Pick<CandidateAction, 'kind' | 'metadata'>,
): boolean {
  if (action.kind === 'hold') return true;
  const jokers = factVal(rootState.observed.jokers) ?? [];
  const hasCashScaler = jokers.some(j => CASH_SCALING_JOKERS.has(normalizeCanonicalJokerId(j.catalogId)));
  if (hasCashScaler) return false;

  if (action.kind === 'reroll') return true;
  if (action.kind === 'buy_consumable') return true;
  if (action.kind === 'buy_voucher') {
    const vid = String(action.metadata.catalogId ?? '');
    return vid.length > 0 && !TACTICAL_VOUCHERS.has(vid);
  }
  return false;
}

/** Compute paired Fast-MC win probability for a candidate post-state (`strictObservedCounters: true`). */
export function estimateGuardrailFastMcWin(
  state: GameStateV02,
  options: { readonly samples?: number | undefined; readonly deadlineMs?: number | undefined } = {},
): { readonly winProb: number | null; readonly elapsedMs: number } {
  const started = performance.now();
  if (state.observed.deck.status !== 'known') {
    return { winProb: null, elapsedMs: 0 };
  }
  const est = estimateFastBlindMc(state, {
    samples: options.samples ?? FAST_BLIND_MC_DEFAULT_SAMPLES,
    strictObservedCounters: true,
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
  });
  const elapsedMs = Number((performance.now() - started).toFixed(3));
  return {
    winProb: est.status === 'estimated' ? est.winProb : null,
    elapsedMs,
  };
}

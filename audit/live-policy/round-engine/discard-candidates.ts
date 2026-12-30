/** Stage C: Deterministic discard candidate generation (<= 15 unique sets), draw-belief feasibility,
 * single fixed-selection re-evaluation (<= 15 auxiliary evaluations), and P1 renewal priority scoring. */
import { ALL_RANKS, ALL_SUITS, HAND_LABEL_ES } from './contract.ts';
import type { HandId, Rank, RoundInput, Suit } from './contract.ts';
import type { CardMarginalValue, StageBAnalysis } from './card-value.ts';
import {
  activeJokerSet,
  compareIndexArrays,
  effectiveDrawCount,
  matchesSuit,
  maxSelectionSize,
} from './legal-actions.ts';
import { createRoundScorer, estimateMouthOpeningHandScore, estimateProjectTargetScore, estimateTargetHandScore } from './scorer.ts';
import type { ProjectTargetCardInput, ScoredPlayRow } from './scorer.ts';
import { projectDiscardTransition } from './transitions.ts';
import type { DiscardResourceDelta } from './transitions.ts';

export const MAX_DISCARD_CANDIDATES = 15;

export type DiscardFamily =
  | 'core_prefix'
  | 'blackboard_clear_red'
  | 'alt_core'
  | 'mouth_project'
  | 'rank_project'
  | 'flush_project'
  | 'straight_project';

interface ProjectEvSpec {
  readonly targetHand: HandId;
  readonly missingToComplete: number;
  readonly knownOuts: number | null;
  readonly keptCoreIndices: readonly number[];
  readonly hint?: string | undefined;
  readonly flushSuit?: Suit | undefined;
  readonly targetRanks?: readonly Rank[] | undefined;
}

interface RawDiscardCandidate {
  readonly indices: readonly number[];
  readonly key: string;
  readonly family: DiscardFamily;
  readonly targetHand: HandId | null;
  readonly missingToComplete: number;
  readonly knownOuts: number | null;
  readonly keptCoreIndices: readonly number[];
  readonly hint: string;
  readonly targetEstimate?: number | undefined;
  projectSpec?: ProjectEvSpec | undefined;
}

export interface StageCDiscardOptions {
  readonly effectiveBaselineScore?: number | undefined;
  readonly mouthFragileHighCardOpening?: boolean | undefined;
  readonly mouthOpeningUnderPace?: boolean | undefined;
  readonly oxAvoidanceTarget?: HandId | null | undefined;
}

export interface EvaluatedDiscardCandidate {
  readonly indices: readonly number[];
  readonly family: DiscardFamily;
  readonly targetHand: HandId | null;
  readonly missingToComplete: number;
  readonly knownOuts: number | null;
  readonly drawnCount: number;
  readonly survivingRow: ScoredPlayRow | null;
  readonly preservedScore: number;
  readonly unaccountedMaxV: number;
  readonly discardedSynergyCount: number;
  readonly discardedBestScoreSum: number;
  readonly priority: number;
  readonly delta: DiscardResourceDelta;
  readonly limitedCoverage: boolean;
  readonly keptCoreIndices: readonly number[];
  readonly hint: string;
  readonly targetEstimate?: number | undefined;
}

export interface StageCDiscardEvaluation {
  readonly candidates: readonly EvaluatedDiscardCandidate[];
  readonly bestCandidate: EvaluatedDiscardCandidate | null;
  readonly reevaluations: number;
  readonly maxDrawnCount: number;
  readonly limitedCoverageNotes: readonly string[];
}

function visibleCard(input: RoundInput, idx: number) {
  const hc = input.hand[idx];
  return hc && hc.visibility === 'visible' ? hc : null;
}

/** Lower sort score = more expendable (preferred to discard first). */
function expendabilityCompare(
  a: number,
  b: number,
  stageB: StageBAnalysis,
  desperate: boolean,
): number {
  const va: CardMarginalValue | undefined = stageB.byIndex.get(a);
  const vb: CardMarginalValue | undefined = stageB.byIndex.get(b);
  if (!va || !vb) return a - b;

  // 1. Purple Seal with free consumable slot discards FIRST.
  const pa = va.purpleDiscardUseful ? 0 : 1;
  const pb = vb.purpleDiscardUseful ? 0 : 1;
  if (pa !== pb) return pa - pb;

  // 2. Active held multipliers/triggers (Baron K, Steel, Shoot Q, Mime) stay LAST.
  const ha = va.heldTriggerActive ? 1 : 0;
  const hb = vb.heldTriggerActive ? 1 : 0;
  if (ha !== hb) return ha - hb;
  if (va.holdMarginal !== vb.holdMarginal) return va.holdMarginal - vb.holdMarginal;

  // 3. Measured Stage B value V(i).
  if (va.V !== vb.V) return va.V - vb.V;

  // 4. Active scoring synergy (Gluttonous, Ancient, Scholar, Photograph, etc.), best made-hand score & above-baseline play score.
  const sa = va.scoringSynergyActive ? 1 : 0;
  const sb = vb.scoringSynergyActive ? 1 : 0;
  if (sa !== sb) return sa - sb;
  if (va.bestScoringRowScore !== vb.bestScoringRowScore) return va.bestScoringRowScore - vb.bestScoringRowScore;
  if (va.playAboveBaseline !== vb.playAboveBaseline) return va.playAboveBaseline - vb.playAboveBaseline;

  // 5. End-of-round & pure-econ held resources (Blue Seal / Gold / Reserved Parking) when not desperate.
  if (!desperate) {
    const ra = (va.endOfRoundResource || va.heldEconTrigger) ? 1 : 0;
    const rb = (vb.endOfRoundResource || vb.heldEconTrigger) ? 1 : 0;
    if (ra !== rb) return ra - rb;
  }

  // 6. Card modification tier (Glass, Red Seal, Editions, Bonus/Mult/Lucky).
  if (va.modifierTier !== vb.modifierTier) return va.modifierTier - vb.modifierTier;

  // 7. Base chips & deterministic index order.
  if (va.baseChips !== vb.baseChips) return va.baseChips - vb.baseChips;
  return a - b;
}

interface FeasibilityCheck {
  readonly feasible: boolean;
  readonly knownOuts: number | null;
}

function checkFlushProjectFeasibility(
  input: RoundInput,
  suit: Suit,
  needed: number,
  drawnCount: number,
  hasSmeared: boolean,
): FeasibilityCheck {
  if (needed <= 0) return { feasible: true, knownOuts: null };
  const db = input.drawBelief;
  if (db.kind === 'unknown') {
    if (db.drawCount !== null && drawnCount < needed) return { feasible: false, knownOuts: null };
    return { feasible: true, knownOuts: null };
  }
  if (drawnCount < needed) return { feasible: false, knownOuts: 0 };
  let outs = 0;
  for (const entry of db.pool) {
    if (matchesSuit(entry.card, suit, hasSmeared)) outs += entry.count;
  }
  if (outs < needed) return { feasible: false, knownOuts: db.kind === 'exact' ? outs : null };
  return { feasible: true, knownOuts: db.kind === 'exact' ? outs : null };
}

function checkRankProjectFeasibility(
  input: RoundInput,
  targetRanks: readonly Rank[],
  needed: number,
  drawnCount: number,
): FeasibilityCheck {
  if (needed <= 0) return { feasible: true, knownOuts: null };
  const db = input.drawBelief;
  if (db.kind === 'unknown') {
    if (db.drawCount !== null && drawnCount < needed) return { feasible: false, knownOuts: null };
    return { feasible: true, knownOuts: null };
  }
  if (drawnCount < needed) return { feasible: false, knownOuts: 0 };
  const rankSet = new Set<Rank>(targetRanks);
  let outs = 0;
  for (const entry of db.pool) {
    if (entry.card.enhancement !== 'stone' && rankSet.has(entry.card.rank)) outs += entry.count;
  }
  if (outs < needed) return { feasible: false, knownOuts: db.kind === 'exact' ? outs : null };
  return { feasible: true, knownOuts: db.kind === 'exact' ? outs : null };
}

function checkStraightProjectFeasibility(
  input: RoundInput,
  missingRanks: readonly Rank[],
  neededDistinct: number,
  drawnCount: number,
): FeasibilityCheck {
  if (neededDistinct <= 0) return { feasible: true, knownOuts: null };
  const db = input.drawBelief;
  if (db.kind === 'unknown') {
    if (db.drawCount !== null && drawnCount < neededDistinct) return { feasible: false, knownOuts: null };
    return { feasible: true, knownOuts: null };
  }
  if (drawnCount < neededDistinct) return { feasible: false, knownOuts: 0 };
  const missingSet = new Set<Rank>(missingRanks);
  const foundRanks = new Set<Rank>();
  let totalOuts = 0;
  for (const entry of db.pool) {
    if (entry.card.enhancement !== 'stone' && missingSet.has(entry.card.rank)) {
      foundRanks.add(entry.card.rank);
      totalOuts += entry.count;
    }
  }
  if (foundRanks.size < neededDistinct) {
    return { feasible: false, knownOuts: db.kind === 'exact' ? totalOuts : null };
  }
  return { feasible: true, knownOuts: db.kind === 'exact' ? totalOuts : null };
}

function probMissAll(N: number, K: number, draws: number): number {
  if (K <= 0 || draws <= 0 || N <= 0) return 1;
  if (K >= N || draws > N - K) return 0;
  let p = 1;
  for (let j = 0; j < draws; j++) {
    p *= (N - K - j) / (N - j);
  }
  return Math.max(0, Math.min(1, p));
}

function probExactOne(N: number, K: number, draws: number): number {
  if (K <= 0 || draws <= 0 || N <= 0 || draws - 1 > N - K) return 0;
  let p = draws * (K / N);
  for (let j = 0; j < draws - 1; j++) {
    p *= (N - K - j) / (N - 1 - j);
  }
  return Math.max(0, Math.min(1, p));
}

function estimateProjectOutsAndPool(
  input: RoundInput,
  spec: ProjectEvSpec,
  drawnCount: number,
  hasSmeared: boolean,
): { readonly N: number; readonly K: number } {
  const db = input.drawBelief;
  if (db.kind === 'exact') {
    return { N: Math.max(drawnCount, db.drawCount), K: Math.max(0, spec.knownOuts ?? 0) };
  }
  const N = Math.max(drawnCount, db.drawCount ?? Math.max(drawnCount, 52 - input.hand.length));
  if (spec.knownOuts !== null) {
    return { N, K: Math.max(0, spec.knownOuts) };
  }
  if (spec.targetHand === 'flush' && spec.flushSuit) {
    let heldSuit = 0;
    for (let i = 0; i < input.hand.length; i++) {
      const vc = visibleCard(input, i);
      if (vc && matchesSuit(vc.card, spec.flushSuit, hasSmeared, vc.debuffed)) heldSuit++;
    }
    const suitCap = hasSmeared ? 26 : 13;
    return { N, K: Math.max(0, suitCap - heldSuit) };
  }
  if (spec.targetRanks && spec.targetRanks.length > 0) {
    let K = 0;
    for (const rank of spec.targetRanks) {
      let heldRank = 0;
      for (let i = 0; i < input.hand.length; i++) {
        const vc = visibleCard(input, i);
        if (vc && vc.card.enhancement !== 'stone' && vc.card.rank === rank) heldRank++;
      }
      K += Math.max(0, 4 - heldRank);
    }
    return { N, K };
  }
  return { N, K: 0 };
}

/** Exact deterministic H1 hypergeometric completion probability over effective discard horizon `D_eff`.
 * - Restricts `D_eff = 1` whenever discarding incurs permanent or round resource loss (Ramen/Green/Banner/Blue/Delayed Grat).
 * - Uses `D_eff = min(D, 2)` on normal turns and `min(D, 3)` on terminal `H === 1` hands (e.g. The Needle). */
function computeProjectHitProb(
  input: RoundInput,
  spec: ProjectEvSpec,
  drawnCount: number,
  hasDiscardLoss: boolean,
  hasSmeared: boolean,
): number {
  if (spec.missingToComplete <= 0) return 1;
  if (drawnCount <= 0) return 0;
  const { N, K } = estimateProjectOutsAndPool(input, spec, drawnCount, hasSmeared);
  if (K < spec.missingToComplete || N <= 0) return 0;
  const dEff = hasDiscardLoss
    ? 1
    : input.handsLeft <= 1
      ? Math.min(Math.max(1, input.discardsLeft), 3)
      : Math.min(Math.max(1, input.discardsLeft), 2);
  if (spec.missingToComplete === 1) {
    const totalDraws = Math.min(N, drawnCount * dEff);
    return Math.max(0, Math.min(1, 1 - probMissAll(N, K, totalDraws)));
  }
  if (spec.missingToComplete === 2 && spec.targetHand === 'flush') {
    const p0 = probMissAll(N, K, drawnCount);
    const p1 = probExactOne(N, K, drawnCount);
    const pHit2Step1 = Math.max(0, 1 - p0 - p1);
    if (dEff <= 1 || N - drawnCount <= 0 || K - 1 <= 0) return pHit2Step1;
    const followDraws = Math.min(N - drawnCount, Math.max(1, drawnCount - 1) * (dEff - 1));
    const pFollow = Math.max(0, 1 - probMissAll(N - drawnCount, K - 1, followDraws));
    return Math.max(0, Math.min(1, pHit2Step1 + p1 * pFollow));
  }
  return 0;
}

/** Generate up to 15 unique legal discard candidates with family reservation and draw-belief filtering. */
export function generateDiscardCandidates(
  input: RoundInput,
  rows: readonly ScoredPlayRow[],
  bestPlay: ScoredPlayRow | null,
  stageB: StageBAnalysis,
  scoreRemaining: number,
  options: StageCDiscardOptions = {},
): RawDiscardCandidate[] {
  const limit = maxSelectionSize(input);
  const forced = input.blind.forcedIndices;
  const forcedSet = new Set<number>(forced);
  const active = activeJokerSet(input);
  const hasSmeared = active.has('smeared');
  const hasFourFingers = active.has('four_fingers');
  const hasShortcut = active.has('shortcut');
  const hasRideTheBus = active.has('ride_the_bus') && !active.has('pareidolia');
  const desperate = input.handsLeft <= 1;
  const pace = scoreRemaining / input.handsLeft;
  const boss = input.blind.bossId;
  const mouthLock = input.blind.mouthLock;
  const oxAvoidTarget = options.oxAvoidanceTarget ?? null;

  const visibleIndices: number[] = [];
  for (let i = 0; i < input.hand.length; i++) {
    if (input.hand[i]?.visibility === 'visible') visibleIndices.push(i);
  }

  const byFamily = new Map<DiscardFamily, RawDiscardCandidate[]>();
  const seenByKey = new Map<string, RawDiscardCandidate>();

  const register = (
    rawDiscards: readonly number[],
    family: DiscardFamily,
    targetHand: HandId | null,
    missingToComplete: number,
    knownOuts: number | null,
    keptCoreIndices: readonly number[],
    hint: string,
    targetEstimate?: number,
    projectSpec?: ProjectEvSpec,
  ): void => {
    if (oxAvoidTarget && targetHand === oxAvoidTarget) return;
    const merged = new Set<number>(forced);
    for (const idx of rawDiscards) {
      if (merged.size >= limit && !merged.has(idx)) continue;
      merged.add(idx);
    }
    if (merged.size === 0 || merged.size > limit) return;
    const sorted = [...merged].sort((a, b) => a - b);
    const key = sorted.join(',');
    const existing = seenByKey.get(key);
    if (existing) {
      // Preserve explicit project EV metadata when an identical discard key was registered earlier as core_prefix/alt_core.
      if (projectSpec && (!existing.projectSpec
        || projectSpec.missingToComplete < existing.projectSpec.missingToComplete
        || (projectSpec.missingToComplete === existing.projectSpec.missingToComplete
          && (projectSpec.knownOuts ?? -1) > (existing.projectSpec.knownOuts ?? -1)))) {
        existing.projectSpec = projectSpec;
      }
      return;
    }
    const cand: RawDiscardCandidate = {
      indices: sorted,
      key,
      family,
      targetHand,
      missingToComplete,
      knownOuts,
      keptCoreIndices: [...new Set(keptCoreIndices)].sort((a, b) => a - b),
      hint,
      ...(targetEstimate !== undefined ? { targetEstimate } : {}),
      ...(projectSpec !== undefined ? { projectSpec } : {}),
    };
    seenByKey.set(key, cand);
    const list = byFamily.get(family) ?? [];
    list.push(cand);
    byFamily.set(family, list);
  };

  const makeDiscardsKeeping = (keepList: readonly number[], maxCount = limit): number[] => {
    const keepSet = new Set<number>(keepList);
    // Forced indices cannot be kept out of a discard action.
    for (const f of forced) keepSet.delete(f);
    const expendables = visibleIndices
      .filter(i => !keepSet.has(i) && !forcedSet.has(i))
      .sort((a, b) => expendabilityCompare(a, b, stageB, desperate));
    const room = Math.max(0, maxCount - forced.length);
    return [...forced, ...expendables.slice(0, room)].sort((a, b) => a - b);
  };

  const mouthFragile = Boolean(options.mouthFragileHighCardOpening);
  const mouthLockBlocked = boss === 'the_mouth' && mouthLock !== null && bestPlay === null;
  const eyeLockBlocked = boss === 'the_eye' && bestPlay === null;
  const isEyeBanned = (h: HandId): boolean => boss === 'the_eye' && input.hands[h].playedRound > 0;
  const terminalLethal = input.handsLeft === 1 && bestPlay !== null && bestPlay.score < scoreRemaining && input.discardsLeft > 0;
  // Active held trigger cards (Baron K, Steel, Shoot Q, etc.) and non-desperate Blue Seal.
  const activeHeldProtect = visibleIndices.filter(i => {
    const v = stageB.byIndex.get(i);
    if (!v) return false;
    return v.heldTriggerActive || v.holdMarginal > 0 || (!desperate && v.endOfRoundResource);
  });
  // Per-card held scoring triggers (Steel/Baron/Shoot/Blue/Gold) without letting whole-hand holdMarginal
  // (e.g. Blackboard black cards) block chasing a boss lock or digging on a terminal lethal hand.
  const mouthProjectHeldProtect = visibleIndices.filter(i => {
    const v = stageB.byIndex.get(i);
    if (!v) return false;
    return v.heldTriggerActive || (!desperate && v.endOfRoundResource);
  });
  const mouthHeldProtect = (mouthFragile || mouthLockBlocked || eyeLockBlocked) ? mouthProjectHeldProtect : activeHeldProtect;

  // 1. Prefixes of 1..5 expendable cards outside bestPlay's core (scoring + active held triggers).
  //    Skipped on fragile Mouth High Card openings so we only consider genuine non-High-Card Mouth projects.
  if (bestPlay && !mouthFragile) {
    const coreSet = new Set<number>([...bestPlay.scoringIndices, ...activeHeldProtect]);
    for (const f of forced) coreSet.delete(f);
    const expendablesOutsideCore = visibleIndices
      .filter(i => !coreSet.has(i) && !forcedSet.has(i))
      .sort((a, b) => expendabilityCompare(a, b, stageB, desperate));
    const coreArr = [...coreSet].sort((a, b) => a - b);

    // Emit prefixes 1..min(limit, expendablesOutsideCore.length) so Ramen/Blue Joker can choose smaller discards!
    const room = Math.max(0, limit - forced.length);
    for (let k = 1; k <= Math.min(room, expendablesOutsideCore.length); k++) {
      register(
        [...forced, ...expendablesOutsideCore.slice(0, k)],
        'core_prefix',
        bestPlay.handId,
        1,
        null,
        coreArr,
        `Conserva el núcleo de ${HAND_LABEL_ES[bestPlay.handId]} y cambia ${k} carta${k === 1 ? '' : 's'} prescindible${k === 1 ? '' : 's'}.`,
      );
    }

    // Also include a strict zero-synergy discard (excludes any card with V>0 or active scoring synergy).
    const pureExpendables = expendablesOutsideCore.filter(i => {
      const v = stageB.byIndex.get(i);
      return !v || (v.V === 0 && !v.scoringSynergyActive && !v.heldTriggerActive);
    });
    if (pureExpendables.length > 0 && pureExpendables.length < expendablesOutsideCore.length) {
      const k = Math.min(room, pureExpendables.length);
      register(
        [...forced, ...pureExpendables.slice(0, k)],
        'core_prefix',
        bestPlay.handId,
        1,
        null,
        visibleIndices.filter(i => !pureExpendables.slice(0, k).includes(i)),
        `Conserva el núcleo de ${HAND_LABEL_ES[bestPlay.handId]} y las cartas de sinergia activa.`,
      );
    }

    // If all cards outside scoring were protected, OR on a terminal lethal hand (H === 1, S < scoreRemaining)
    // where holdMarginal locks (e.g. Blackboard black cards) shrank the discard below full draw capacity,
    // also offer relaxed discards keeping scoring + per-card held triggers (and scoring-only fallback).
    const maxNonCoreRoom = Math.min(room, visibleIndices.filter(i => !bestPlay.scoringIndices.includes(i) && !forcedSet.has(i)).length);
    if (expendablesOutsideCore.length === 0 || (terminalLethal && expendablesOutsideCore.length < maxNonCoreRoom)) {
      const relaxedKeep = [...new Set([...bestPlay.scoringIndices, ...mouthProjectHeldProtect])];
      const relaxedDisc = makeDiscardsKeeping(relaxedKeep);
      if (relaxedDisc.length > expendablesOutsideCore.length) {
        register(
          relaxedDisc,
          'core_prefix',
          bestPlay.handId,
          1,
          null,
          relaxedKeep,
          `Última mano bajo objetivo: conserva las cartas puntuables de ${HAND_LABEL_ES[bestPlay.handId]} y amplía el descarte a ${relaxedDisc.length} cartas.`,
        );
      }
      const minimalKeep = [...bestPlay.scoringIndices];
      const disc = makeDiscardsKeeping(minimalKeep);
      if (disc.length > 0 && (expendablesOutsideCore.length === 0 || disc.length > relaxedDisc.length)) {
        register(
          disc,
          'core_prefix',
          bestPlay.handId,
          1,
          null,
          minimalKeep,
          `Conserva las cartas puntuables de ${HAND_LABEL_ES[bestPlay.handId]} y renueva el resto.`,
        );
      }
    }
  }

  // 1b. Blackboard red/non-black purge candidate (H3-LOG-02):
  //     When Blackboard (X3 if all held cards are S/C or non-debuffed non-Stone Wild) is active,
  //     bestPlay can be a red-dump High Card whose scoringIndices block core_prefix from discarding reds.
  //     Offer an explicit candidate discarding incompatible red/Stone/debuffed cards while keeping black cards & pairs.
  if (active.has('blackboard') && !mouthFragile && terminalLethal) {
    const isBlackSafeIdx = (idx: number): boolean => {
      const vc = visibleCard(input, idx);
      if (!vc) return false;
      return vc.card.enhancement !== 'stone'
        && ((vc.card.enhancement === 'wild' && !vc.debuffed) || vc.card.suit === 'S' || vc.card.suit === 'C');
    };
    const breakingIndices = visibleIndices
      .filter(i => !forcedSet.has(i) && !isBlackSafeIdx(i))
      .sort((a, b) => expendabilityCompare(a, b, stageB, desperate));
    const blackSafeIndices = visibleIndices.filter(i => isBlackSafeIdx(i));
    if (breakingIndices.length > 0 && blackSafeIndices.length >= 1) {
      const bbDisc = [...new Set([...forced, ...breakingIndices])].slice(0, limit).sort((a, b) => a - b);
      const bbDiscSet = new Set<number>(bbDisc);
      const keptRow = rows
        .filter(r => r.allowed && r.indices.every(i => !bbDiscSet.has(i)))
        .sort((a, b) => b.score - a.score || compareIndexArrays(a.indices, b.indices))[0] ?? null;
      const keptCore = keptRow ? [...keptRow.scoringIndices] : blackSafeIndices;
      register(
        bbDisc,
        'blackboard_clear_red',
        keptRow?.handId ?? bestPlay?.handId ?? 'pair',
        0,
        null,
        keptCore,
        'Descarta cartas rojas/incompatibles para activar Blackboard (X3) conservando cartas negras.',
      );
    }
  }

  // 2. Competitive alternative cores from other hand categories in Stage A.
  if (!mouthFragile) {
  const bestByCat = new Map<HandId, ScoredPlayRow>();
  for (const r of rows) {
    if (!r.allowed) continue;
    const prev = bestByCat.get(r.handId);
    if (!prev || r.score > prev.score) bestByCat.set(r.handId, r);
  }
  const altCats = [...bestByCat.values()]
    .filter(r => !bestPlay || r.handId !== bestPlay.handId)
    .sort((a, b) => b.score - a.score || compareIndexArrays(a.indices, b.indices))
    .slice(0, 3);
  for (const alt of altCats) {
    const keep = [...alt.scoringIndices, ...activeHeldProtect];
    const disc = makeDiscardsKeeping(keep);
    if (disc.length > 0) {
      register(
        disc,
        'alt_core',
        alt.handId,
        1,
        null,
        alt.scoringIndices,
        `Conserva la alternativa de ${HAND_LABEL_ES[alt.handId]} y renueva las sobrantes.`,
      );
    }
  }
  }

  // Build rank groups for rank projects & Mouth lock.
  const byRank = new Map<Rank, number[]>();
  for (const idx of visibleIndices) {
    const vc = visibleCard(input, idx);
    if (!vc || vc.card.enhancement === 'stone') continue;
    if (!mouthLock && hasRideTheBus && (vc.card.rank === 'J' || vc.card.rank === 'Q' || vc.card.rank === 'K')) continue;
    const list = byRank.get(vc.card.rank) ?? [];
    list.push(idx);
    byRank.set(vc.card.rank, list);
  }
  const rankGroups = [...byRank.entries()].sort((a, b) => {
    if (b[1].length !== a[1].length) return b[1].length - a[1].length;
    const va = stageB.byIndex.get(a[1][0] ?? -1)?.bestScoringRowScore ?? 0;
    const vb = stageB.byIndex.get(b[1][0] ?? -1)?.bestScoringRowScore ?? 0;
    if (vb !== va) return vb - va;
    return ALL_RANKS.indexOf(b[0]) - ALL_RANKS.indexOf(a[0]);
  });

  // 3. The Mouth lock projects.
  if (mouthLock !== null) {
    if (bestPlay && bestPlay.handId === mouthLock) {
      const disc = makeDiscardsKeeping([...bestPlay.scoringIndices, ...activeHeldProtect]);
      if (disc.length > 0) {
        register(
          disc,
          'mouth_project',
          mouthLock,
          0,
          null,
          bestPlay.scoringIndices,
          `Conserva la mano válida para La Boca (${HAND_LABEL_ES[mouthLock]}) y cambia las sobrantes.`,
        );
      }
    } else if (
      mouthLock === 'pair' || mouthLock === 'two_pair' || mouthLock === 'three_kind'
      || mouthLock === 'full_house' || mouthLock === 'four_kind' || mouthLock === 'five_kind'
    ) {
      const g0 = rankGroups[0];
      const g1 = rankGroups[1];
      let keep: number[];
      let targetRanks: Rank[];
      if (mouthLock === 'pair' && g0 && g0[1].length === 1) {
        // Keep up to 3 top singleton ranks (without shrinking a full 5-card cycle on an 8-card hand) to maximize pair outs.
        const maxKeepSingletons = Math.max(1, Math.min(3, visibleIndices.length - limit));
        const keptGroups = rankGroups.slice(0, Math.min(maxKeepSingletons, rankGroups.length));
        keep = keptGroups.flatMap(g => g[1]);
        targetRanks = keptGroups.map(g => g[0]);
      } else if (mouthLock === 'two_pair' || mouthLock === 'full_house') {
        keep = [...(g0?.[1] ?? []), ...(g1 && g1[1].length >= 2 ? g1[1] : [])];
        targetRanks = [
          ...(g0 ? [g0[0]] : []),
          ...(g1 ? [g1[0]] : []),
        ];
      } else {
        keep = [...(g0?.[1] ?? [])];
        targetRanks = g0 ? [g0[0]] : [];
      }
      if (keep.length > 0) {
        const needed = mouthLock === 'three_kind' ? Math.max(1, 3 - (g0?.[1].length ?? 0))
          : mouthLock === 'four_kind' ? Math.max(1, 4 - (g0?.[1].length ?? 0))
            : mouthLock === 'five_kind' ? Math.max(1, 5 - (g0?.[1].length ?? 0))
              : 1;
        let disc = makeDiscardsKeeping([...keep, ...mouthHeldProtect]);
        if (mouthLockBlocked && disc.length < needed) {
          disc = makeDiscardsKeeping(keep);
        }
        if (disc.length > 0) {
          const drawN = effectiveDrawCount(input, disc.length);
          const feas = checkRankProjectFeasibility(input, targetRanks, needed, drawN);
          if (feas.feasible) {
            register(
              disc,
              'mouth_project',
              mouthLock,
              needed,
              feas.knownOuts,
              keep,
              `La Boca exige ${HAND_LABEL_ES[mouthLock]}; conserva el rango base y cambia el resto.`,
            );
          }
        }
      }
    }
  }

  // 4. Rank projects (Two Pair / Full House / Three of a Kind / Four of a Kind) + fragile Mouth opening rank locks.
  const bestScore = options.effectiveBaselineScore ?? (bestPlay?.score ?? 0);
  const twoPairEst = estimateTargetHandScore(input, 'two_pair');
  const fullHouseEst = estimateTargetHandScore(input, 'full_house');
  const flushEst = estimateTargetHandScore(input, 'flush');
  const straightEst = estimateTargetHandScore(input, 'straight');

  const mouthOpeningUnderPace = Boolean(options.mouthOpeningUnderPace)
    || (mouthFragile && (bestPlay?.score ?? 0) < pace && input.discardsLeft >= 1);
  if (mouthFragile && rankGroups.length > 0) {
    const g0 = rankGroups[0]!;
    const rawBestScoreForMouth = bestPlay?.score ?? 0;
    const mouthTargetViable = (est: number): boolean =>
      est > bestScore
      && est > rawBestScoreForMouth
      && (est >= pace || (mouthOpeningUnderPace && est >= Math.max(pace * 0.45, rawBestScoreForMouth * 1.35)));
    const mouthPairEst = estimateMouthOpeningHandScore(input, 'pair');
    const mouthTwoPairEst = estimateMouthOpeningHandScore(input, 'two_pair');
    const mouthThreeEst = estimateMouthOpeningHandScore(input, 'three_kind');

    if (g0[1].length >= 2 && mouthTargetViable(mouthThreeEst)) {
      const keep = [...g0[1], ...mouthProjectHeldProtect];
      const disc = makeDiscardsKeeping(keep);
      if (disc.length > 0) {
        const feas = checkRankProjectFeasibility(input, [g0[0]], 1, effectiveDrawCount(input, disc.length));
        if (feas.feasible) {
          register(
            disc,
            'mouth_project',
            'three_kind',
            1,
            feas.knownOuts,
            g0[1],
            'Evita fijar Carta alta frágil en La Boca: conserva el par y busca Trío sostenible.',
            mouthThreeEst,
          );
        }
      }
    }
    if (g0[1].length >= 2 && mouthTargetViable(mouthTwoPairEst)) {
      const keep = [...g0[1], ...mouthProjectHeldProtect];
      const disc = makeDiscardsKeeping(keep);
      if (disc.length > 0) {
        const feas = checkRankProjectFeasibility(input, [g0[0]], 1, effectiveDrawCount(input, disc.length));
        if (feas.feasible) {
          register(
            disc,
            'mouth_project',
            'two_pair',
            1,
            feas.knownOuts,
            g0[1],
            'Evita fijar Carta alta frágil en La Boca: conserva el par y busca Doble pareja sostenible.',
            mouthTwoPairEst,
          );
        }
      }
    }
    if (g0[1].length === 1 && mouthTargetViable(mouthPairEst)) {
      const keepGroups = rankGroups.slice(0, Math.min(3, rankGroups.length));
      const keepIndices = keepGroups.flatMap(g => g[1]);
      const targetRanks = keepGroups.map(g => g[0]);
      const disc = makeDiscardsKeeping([...keepIndices, ...mouthProjectHeldProtect]);
      const drawn = effectiveDrawCount(input, disc.length);
      if (disc.length > 0 && drawn >= 2) {
        const feas = checkRankProjectFeasibility(input, targetRanks, 1, drawn);
        if (feas.feasible && (feas.knownOuts === null || feas.knownOuts >= 3)) {
          register(
            disc,
            'mouth_project',
            'pair',
            1,
            feas.knownOuts,
            keepIndices,
            'Evita fijar Carta alta frágil en La Boca: busca Pareja sostenible antes de cerrar el tipo.',
            mouthPairEst,
          );
        }
      }
    }
  }

  // 4b. Non-High-Card Mouth opening under projected pace (e.g. weak Pair L1): offer rank upgrades to other hand types.
  if (boss === 'the_mouth' && input.handsUsed === 0 && mouthOpeningUnderPace && !mouthFragile && rankGroups.length > 0) {
    const g0 = rankGroups[0]!;
    const g1 = rankGroups[1];
    const currentId = bestPlay?.handId ?? null;
    if (g0[1].length >= 2 && g1 && g1[1].length >= 2 && currentId !== 'full_house') {
      const keepCore = [...g0[1], ...g1[1]];
      const disc = makeDiscardsKeeping([...keepCore, ...mouthProjectHeldProtect]);
      if (disc.length > 0 && fullHouseEst > bestScore) {
        const feas = checkRankProjectFeasibility(input, [g0[0], g1[0]], 1, effectiveDrawCount(input, disc.length));
        if (feas.feasible) {
          register(
            disc,
            'mouth_project',
            'full_house',
            1,
            feas.knownOuts,
            keepCore,
            'Evita fijar una mano débil en La Boca: conserva la doble pareja y busca Full.',
            fullHouseEst,
          );
        }
      }
    } else if (g0[1].length >= 2 && currentId !== 'three_kind') {
      const keepCore = g0[1];
      const disc = makeDiscardsKeeping([...keepCore, ...mouthProjectHeldProtect]);
      const estThree = estimateMouthOpeningHandScore(input, 'three_kind');
      const estTwoPair = estimateMouthOpeningHandScore(input, 'two_pair');
      if (disc.length > 0 && Math.max(estThree, estTwoPair) > bestScore) {
        const targetH: HandId = (estThree >= estTwoPair || currentId === 'two_pair') ? 'three_kind' : 'two_pair';
        const targetE = targetH === 'three_kind' ? estThree : estTwoPair;
        const feas = checkRankProjectFeasibility(input, [g0[0]], 1, effectiveDrawCount(input, disc.length));
        if (feas.feasible) {
          register(
            disc,
            'mouth_project',
            targetH,
            1,
            feas.knownOuts,
            keepCore,
            `Evita fijar ${currentId ? HAND_LABEL_ES[currentId] : 'mano débil'} en La Boca: busca ${HAND_LABEL_ES[targetH]} más sólido.`,
            targetE,
          );
        }
      }
    }
  }

  if (boss !== 'the_mouth' && rankGroups.length > 0) {
    const g0 = rankGroups[0]!;
    const g1 = rankGroups[1];
    const rankHeldProtect = eyeLockBlocked ? mouthProjectHeldProtect : activeHeldProtect;
    const cardsOfIndices = (idxs: readonly number[]): ProjectTargetCardInput[] => {
      const out: ProjectTargetCardInput[] = [];
      for (const idx of idxs) {
        const vc = visibleCard(input, idx);
        if (vc) out.push({ card: vc.card, debuffed: vc.debuffed });
      }
      return out;
    };
    if (g0[1].length === 2 && g1 && g1[1].length === 2 && !isEyeBanned('full_house')) {
      const keepCore = [...g0[1], ...g1[1]];
      const fhCandEst = estimateProjectTargetScore(input, 'full_house', { keptCards: cardsOfIndices(keepCore) });
      if (eyeLockBlocked || fhCandEst > bestScore) {
        let disc = makeDiscardsKeeping([...keepCore, ...rankHeldProtect]);
        if (eyeLockBlocked && disc.length < Math.min(limit, visibleIndices.length - keepCore.length)) {
          const relaxed = makeDiscardsKeeping(keepCore);
          if (relaxed.length > disc.length) disc = relaxed;
        }
        if (disc.length > 0) {
          const targetRanks: Rank[] = [g0[0], g1[0]];
          const feas = checkRankProjectFeasibility(input, targetRanks, 1, effectiveDrawCount(input, disc.length));
          if (feas.feasible) {
            register(
              disc,
              'rank_project',
              'full_house',
              1,
              feas.knownOuts,
              keepCore,
              'Conserva la doble pareja para buscar Full sin romper la mano base.',
              undefined,
              {
                targetHand: 'full_house',
                missingToComplete: 1,
                knownOuts: feas.knownOuts,
                keptCoreIndices: keepCore,
                hint: 'Conserva la doble pareja para buscar Full sin romper la mano base.',
                targetRanks,
              },
            );
          }
        }
      }
    }
    if (g0[1].length >= 2) {
      const desiredRankTarget: HandId | null = g0[1].length === 2
        ? (!isEyeBanned('two_pair') ? 'two_pair' : !isEyeBanned('three_kind') ? 'three_kind' : !isEyeBanned('full_house') ? 'full_house' : null)
        : (!isEyeBanned('full_house') ? 'full_house' : !isEyeBanned('four_kind') ? 'four_kind' : null);
      const keepCore = g0[1];
      const keepCards = cardsOfIndices(keepCore);
      const threeKindCandEst = estimateProjectTargetScore(input, 'three_kind', { keptCards: keepCards });
      const fourKindCandEst = estimateProjectTargetScore(input, 'four_kind', { keptCards: keepCards });
      const targetViable = desiredRankTarget !== null && (
        eyeLockBlocked
        || (desiredRankTarget === 'two_pair' && (twoPairEst > bestScore || threeKindCandEst > bestScore || fullHouseEst > bestScore))
        || (desiredRankTarget === 'full_house' && fullHouseEst > bestScore)
        || (desiredRankTarget === 'three_kind' && threeKindCandEst > bestScore)
        || (desiredRankTarget === 'four_kind' && fourKindCandEst > bestScore)
      );
      if (targetViable && desiredRankTarget) {
        let disc = makeDiscardsKeeping([...keepCore, ...rankHeldProtect]);
        if (eyeLockBlocked && disc.length < Math.min(limit, visibleIndices.length - keepCore.length)) {
          const relaxed = makeDiscardsKeeping(keepCore);
          if (relaxed.length > disc.length) disc = relaxed;
        }
        if (disc.length > 0) {
          const needed = desiredRankTarget === 'full_house' && g0[1].length === 2 ? 2 : 1;
          const feas = checkRankProjectFeasibility(input, [g0[0]], needed, effectiveDrawCount(input, disc.length));
          if (feas.feasible) {
            // Exact single-rank outs for Pair -> Three of a Kind (2 outs) or Trips -> Four of a Kind (1 out).
            const exactRankHand: HandId | null = g0[1].length === 2 && !isEyeBanned('three_kind')
              ? 'three_kind'
              : g0[1].length === 3 && !isEyeBanned('four_kind')
                ? 'four_kind'
                : null;
            const rankSpec: ProjectEvSpec | undefined = exactRankHand !== null && needed === 1
              ? {
                  targetHand: exactRankHand,
                  missingToComplete: 1,
                  knownOuts: feas.knownOuts,
                  keptCoreIndices: keepCore,
                  hint: 'Conserva el grupo de rango principal y cambia las cartas sobrantes.',
                  targetRanks: [g0[0]],
                }
              : undefined;
            register(
              disc,
              'rank_project',
              desiredRankTarget,
              needed,
              feas.knownOuts,
              keepCore,
              'Conserva el grupo de rango principal y cambia las cartas sobrantes.',
              undefined,
              rankSpec,
            );
          }
        }
      }
    } else if (eyeLockBlocked && g0[1].length === 1 && !isEyeBanned('pair')) {
      const maxKeepSingletons = Math.max(1, Math.min(3, visibleIndices.length - limit));
      const keptGroups = rankGroups.slice(0, Math.min(maxKeepSingletons, rankGroups.length));
      const keepCore = keptGroups.flatMap(g => g[1]);
      const targetRanks = keptGroups.map(g => g[0]);
      const disc = makeDiscardsKeeping(keepCore);
      if (disc.length > 0) {
        const feas = checkRankProjectFeasibility(input, targetRanks, 1, effectiveDrawCount(input, disc.length));
        if (feas.feasible) {
          register(
            disc,
            'rank_project',
            'pair',
            1,
            feas.knownOuts,
            keepCore,
            'Conserva los rangos más altos para buscar Pareja permitida en El Ojo.',
          );
        }
      }
    }
  }

  // 5. Flush projects (including Ancient / suit-synergy flushes & Mouth lock/opening).
  const flushLen = hasFourFingers ? 4 : 5;
  const mouthOpening = boss === 'the_mouth' && input.handsUsed === 0;
  const chaseFlush = mouthLock === 'flush' || mouthLock === 'straight_flush' || mouthLock === 'flush_house' || mouthLock === 'flush_five'
    || (mouthOpening && !mouthFragile && flushEst >= pace && flushEst > bestScore)
    || mouthFragile;
  const hasSuitJoker = active.has('ancient') || active.has('gluttenous_joker') || active.has('lusty_joker')
    || active.has('greedy_joker') || active.has('wrathful_joker') || active.has('arrowhead')
    || active.has('onyx_agate') || active.has('bloodstone') || active.has('droll') || active.has('crafty') || active.has('tribe');

  if (!isEyeBanned('flush') && (chaseFlush || boss !== 'the_mouth')) {
    const suitsToCheck: readonly Suit[] = hasSmeared ? ['H', 'S'] : ALL_SUITS;
    for (const suit of suitsToCheck) {
      const matching = visibleIndices.filter(i => {
        const vc = visibleCard(input, i);
        return vc !== null && matchesSuit(vc.card, suit, hasSmeared, vc.debuffed);
      });
      const minKeep = mouthLock !== null ? 2 : Math.max(2, flushLen - 2);
      if (matching.length < minKeep || matching.length >= flushLen) continue;
      const suitMouthEst = mouthFragile ? estimateMouthOpeningHandScore(input, 'flush', suit) : flushEst;
      const flushMouthThreshold = mouthOpeningUnderPace
        ? Math.max(pace * 0.45, (bestPlay?.score ?? 0) * 1.35)
        : pace;
      if (mouthFragile && (suitMouthEst < flushMouthThreshold || suitMouthEst <= bestScore)) continue;
      if (!chaseFlush && !eyeLockBlocked && !hasSuitJoker) {
        const keptCards: ProjectTargetCardInput[] = [];
        for (const idx of matching) {
          const vc = visibleCard(input, idx);
          if (vc) keptCards.push({ card: vc.card, debuffed: vc.debuffed });
        }
        const suitCandEst = estimateProjectTargetScore(input, 'flush', { keptCards, flushSuit: suit });
        if (suitCandEst <= bestScore) continue;
      }
      const needed = flushLen - matching.length;
      const keep = [...matching, ...mouthHeldProtect];
      let disc = makeDiscardsKeeping(keep);
      if (disc.length < needed && !mouthLockBlocked && !eyeLockBlocked) {
        // Whole-hand holdMarginal (e.g. Blackboard) must not shrink a viable Flush draw below `needed`.
        const relaxedHeld = makeDiscardsKeeping([...matching, ...mouthProjectHeldProtect]);
        if (relaxedHeld.length > disc.length) disc = relaxedHeld;
      }
      if ((mouthLockBlocked && disc.length < needed) || (eyeLockBlocked && disc.length < Math.min(limit, visibleIndices.length - matching.length))) {
        const relaxed = makeDiscardsKeeping(matching);
        if (relaxed.length > disc.length) disc = relaxed;
      }
      if (disc.length === 0) continue;
      const drawn = effectiveDrawCount(input, disc.length);
      const feas = checkFlushProjectFeasibility(input, suit, needed, drawn, hasSmeared);
      if (!feas.feasible) continue;
      const isMouthViableFlush = mouthLock !== null || (mouthOpening && chaseFlush && bestScore < pace);
      register(
        disc,
        isMouthViableFlush ? 'mouth_project' : 'flush_project',
        'flush',
        needed,
        feas.knownOuts,
        matching,
        mouthFragile
          ? `Evita fijar Carta alta frágil en La Boca: conserva ${matching.length} cartas del mismo palo para Color (${needed} faltante${needed === 1 ? '' : 's'}).`
          : `Conserva ${matching.length} cartas del mismo palo y busca Color (${needed} faltante${needed === 1 ? '' : 's'}).`,
        mouthFragile ? suitMouthEst : undefined,
        {
          targetHand: 'flush',
          missingToComplete: needed,
          knownOuts: feas.knownOuts,
          keptCoreIndices: matching,
          hint: mouthFragile
            ? `Evita fijar Carta alta frágil en La Boca: conserva ${matching.length} cartas del mismo palo para Color (${needed} faltante${needed === 1 ? '' : 's'}).`
            : `Conserva ${matching.length} cartas del mismo palo y busca Color (${needed} faltante${needed === 1 ? '' : 's'}).`,
          flushSuit: suit,
        },
      );
    }
  }

  // 6. Straight projects (Ace-low, standard, Four Fingers, Shortcut, Mouth opening/lock).
  // Group 1-card-missing windows sharing the exact same kept core so open-ended (8 outs)
  // and double-gutshot draws sum all completing ranks instead of dropping the 2nd window.
  const straightLen = hasFourFingers ? 4 : 5;
  const effectiveStraightEst = mouthFragile ? estimateMouthOpeningHandScore(input, 'straight') : straightEst;
  const straightMouthThreshold = mouthOpeningUnderPace
    ? Math.max(pace * 0.45, (bestPlay?.score ?? 0) * 1.35)
    : pace;
  const chaseStraight = mouthLock === 'straight' || mouthLock === 'straight_flush'
    || (mouthOpening && effectiveStraightEst >= straightMouthThreshold && effectiveStraightEst > bestScore);
  if (!isEyeBanned('straight') && (chaseStraight || boss !== 'the_mouth')) {
    const rankedVisible = visibleIndices.filter(i => {
      const vc = visibleCard(input, i);
      return vc !== null && vc.card.enhancement !== 'stone';
    });
    const presentSet = new Set<Rank>();
    for (const i of rankedVisible) {
      const vc = visibleCard(input, i);
      if (vc) presentSet.add(vc.card.rank);
    }

    const windows: Rank[][] = [];
    if (straightLen === 5) {
      windows.push(['A', '2', '3', '4', '5']);
      for (let i = 0; i <= ALL_RANKS.length - 5; i++) {
        windows.push([...ALL_RANKS.slice(i, i + 5)]);
      }
    } else {
      windows.push(['A', '2', '3', '4']);
      for (let i = 0; i <= ALL_RANKS.length - 4; i++) {
        windows.push([...ALL_RANKS.slice(i, i + 4)]);
      }
    }
    const orderedWindows = chaseStraight ? [...windows].reverse() : windows;
    const minMatched = mouthLock !== null ? 2 : chaseStraight ? Math.max(2, straightLen - 2) : straightLen - 1;

    interface GroupedStraightProject {
      readonly keep: number[];
      readonly matchedCount: number;
      readonly needed: number;
      readonly missingRanks: Rank[];
      readonly missingSet: Set<Rank>;
    }
    const groupedStraights: GroupedStraightProject[] = [];
    const singleMissingByKeep = new Map<string, GroupedStraightProject>();

    for (const win of orderedWindows) {
      const matched = win.filter(r => presentSet.has(r));
      const missing = win.filter(r => !presentSet.has(r));
      // With Shortcut, a 1-rank gap inside the run can also bridge, effectively needing fewer distinct ranks.
      const needed = hasShortcut ? Math.max(1, Math.min(missing.length, straightLen - matched.length)) : missing.length;
      if (matched.length < minMatched || needed <= 0) continue;

      const keep: number[] = [];
      for (const r of matched) {
        const bestIdx = rankedVisible
          .filter(i => visibleCard(input, i)?.card.rank === r)
          .sort((a, b) => {
            const da = visibleCard(input, a)?.debuffed ? 1 : 0;
            const db = visibleCard(input, b)?.debuffed ? 1 : 0;
            if (da !== db) return da - db;
            const va = stageB.byIndex.get(a);
            const vb = stageB.byIndex.get(b);
            if ((vb?.V ?? 0) !== (va?.V ?? 0)) return (vb?.V ?? 0) - (va?.V ?? 0);
            if ((vb?.modifierTier ?? 0) !== (va?.modifierTier ?? 0)) return (vb?.modifierTier ?? 0) - (va?.modifierTier ?? 0);
            return a - b;
          })[0];
        if (bestIdx !== undefined) keep.push(bestIdx);
      }
      const sortedKeep = [...new Set(keep)].sort((a, b) => a - b);
      if (needed === 1 && missing.length === 1) {
        const kKey = sortedKeep.join(',');
        const prev = singleMissingByKeep.get(kKey);
        if (prev) {
          for (const mr of missing) {
            if (!prev.missingSet.has(mr)) {
              prev.missingSet.add(mr);
              prev.missingRanks.push(mr);
            }
          }
          continue;
        }
        const entry: GroupedStraightProject = {
          keep: sortedKeep,
          matchedCount: matched.length,
          needed: 1,
          missingRanks: [...missing],
          missingSet: new Set(missing),
        };
        singleMissingByKeep.set(kKey, entry);
        groupedStraights.push(entry);
      } else {
        groupedStraights.push({
          keep: sortedKeep,
          matchedCount: matched.length,
          needed,
          missingRanks: [...missing],
          missingSet: new Set(missing),
        });
      }
    }

    for (const grp of groupedStraights) {
      if (!chaseStraight && !eyeLockBlocked) {
        const keptCards: ProjectTargetCardInput[] = [];
        for (const idx of grp.keep) {
          const vc = visibleCard(input, idx);
          if (vc) keptCards.push({ card: vc.card, debuffed: vc.debuffed });
        }
        const straightCandEst = estimateProjectTargetScore(input, 'straight', { keptCards });
        if (straightCandEst <= bestScore) continue;
      }
      let disc = makeDiscardsKeeping([...grp.keep, ...mouthHeldProtect]);
      if (disc.length < grp.needed && !mouthLockBlocked && !eyeLockBlocked) {
        const relaxedHeld = makeDiscardsKeeping([...grp.keep, ...mouthProjectHeldProtect]);
        if (relaxedHeld.length > disc.length) disc = relaxedHeld;
      }
      if ((mouthLockBlocked && disc.length < grp.needed) || (eyeLockBlocked && disc.length < Math.min(limit, visibleIndices.length - grp.keep.length))) {
        const relaxed = makeDiscardsKeeping(grp.keep);
        if (relaxed.length > disc.length) disc = relaxed;
      }
      if (disc.length === 0) continue;
      const drawn = effectiveDrawCount(input, disc.length);
      const feas = checkStraightProjectFeasibility(input, grp.missingRanks, grp.needed, drawn);
      if (!feas.feasible) continue;
      const isMouthViable = mouthLock !== null || (mouthOpening && chaseStraight && bestScore < pace);
      register(
        disc,
        isMouthViable ? 'mouth_project' : 'straight_project',
        'straight',
        grp.needed,
        feas.knownOuts,
        grp.keep,
        mouthFragile
          ? `Evita fijar Carta alta frágil en La Boca: conserva ${grp.matchedCount} rangos de Escalera sostenible.`
          : `Conserva ${grp.matchedCount} rangos de Escalera y renueva las cartas sobrantes.`,
        mouthFragile ? effectiveStraightEst : undefined,
        grp.needed === 1
          ? {
              targetHand: 'straight',
              missingToComplete: 1,
              knownOuts: feas.knownOuts,
              keptCoreIndices: grp.keep,
              hint: mouthFragile
                ? `Evita fijar Carta alta frágil en La Boca: conserva ${grp.matchedCount} rangos de Escalera sostenible.`
                : `Conserva ${grp.matchedCount} rangos de Escalera y renueva las cartas sobrantes.`,
              targetRanks: grp.missingRanks,
            }
          : undefined,
      );
    }
  }

  // Sort project families by closest completion -> most known/standard outs -> largest draw before top-15 reservation
  // so 4-card Flushes and 8-out open-ended Straights never get truncated out by 3-card Flushes or 4-out gutshots.
  for (const fam of ['flush_project', 'straight_project', 'rank_project'] as const) {
    const list = byFamily.get(fam);
    if (!list || list.length <= 1) continue;
    list.sort((a, b) => {
      if (a.missingToComplete !== b.missingToComplete) return a.missingToComplete - b.missingToComplete;
      const oa = a.knownOuts ?? (a.projectSpec ? estimateProjectOutsAndPool(input, a.projectSpec, a.indices.length, hasSmeared).K : -1);
      const ob = b.knownOuts ?? (b.projectSpec ? estimateProjectOutsAndPool(input, b.projectSpec, b.indices.length, hasSmeared).K : -1);
      if (ob !== oa) return ob - oa;
      if (b.indices.length !== a.indices.length) return b.indices.length - a.indices.length;
      return compareIndexArrays(a.indices, b.indices);
    });
  }

  // Reserve slots per viable family first before truncating at MAX_DISCARD_CANDIDATES (15).
  const familyOrder: readonly DiscardFamily[] = [
    'mouth_project',
    'blackboard_clear_red',
    'core_prefix',
    'rank_project',
    'flush_project',
    'straight_project',
    'alt_core',
  ];
  const selected: RawDiscardCandidate[] = [];
  const pickedKeys = new Set<string>();
  const addPicked = (c: RawDiscardCandidate): boolean => {
    if (pickedKeys.has(c.key)) return true;
    if (selected.length >= MAX_DISCARD_CANDIDATES) return false;
    pickedKeys.add(c.key);
    selected.push(c);
    return true;
  };

  // Round 1: top candidate from each viable family.
  for (const fam of familyOrder) {
    const list = byFamily.get(fam);
    if (list && list[0]) addPicked(list[0]);
  }
  // Round 2: remaining candidates in priority family order up to 15.
  for (const fam of familyOrder) {
    const list = byFamily.get(fam);
    if (!list) continue;
    for (const c of list) {
      if (!addPicked(c)) return selected;
    }
  }
  return selected;
}

/** Evaluate up to 15 discard candidates with at most 1 fixed-selection re-evaluation per candidate. */
export function evaluateDiscardCandidates(
  input: RoundInput,
  rows: readonly ScoredPlayRow[],
  bestPlay: ScoredPlayRow | null,
  stageB: StageBAnalysis,
  scoreRemaining: number,
  options: StageCDiscardOptions = {},
): StageCDiscardEvaluation {
  const rawCandidates = generateDiscardCandidates(input, rows, bestPlay, stageB, scoreRemaining, options);
  if (rawCandidates.length === 0) {
    return {
      candidates: [],
      bestCandidate: null,
      reevaluations: 0,
      maxDrawnCount: 1,
      limitedCoverageNotes: [],
    };
  }

  const mouthFragile = Boolean(options.mouthFragileHighCardOpening);
  const mouthOpeningUnderPace = Boolean(options.mouthOpeningUnderPace);
  const oxAvoidTarget = options.oxAvoidanceTarget ?? null;
  const rawBestScore = bestPlay?.score ?? 0;
  const S = options.effectiveBaselineScore ?? rawBestScore;
  const pace = scoreRemaining / input.handsLeft;
  const G = Math.max(0, pace - S);
  const allowedRows = rows.filter(r => r.allowed);
  const activeEval = activeJokerSet(input);
  const hasSmeared = activeEval.has('smeared');
  const hasSuitFlushEngine = activeEval.has('ancient') || activeEval.has('gluttenous_joker') || activeEval.has('lusty_joker')
    || activeEval.has('greedy_joker') || activeEval.has('wrathful_joker') || activeEval.has('arrowhead')
    || activeEval.has('onyx_agate') || activeEval.has('bloodstone') || activeEval.has('droll')
    || activeEval.has('crafty') || activeEval.has('tribe') || input.hands.flush.level >= 3;
  const hasStraightEngine = activeEval.has('crazy') || activeEval.has('devious') || activeEval.has('order')
    || activeEval.has('runner') || activeEval.has('shortcut') || activeEval.has('four_fingers')
    || activeEval.has('superposition') || input.hands.straight.level >= 2;
  const terminalLethal = input.handsLeft === 1 && S < scoreRemaining;

  const bestScoringSet = new Set<number>(bestPlay?.scoringIndices ?? []);
  const bestHeldSet = new Set<number>(bestPlay?.heldVisibleIndices ?? []);

  // Pre-compute drawn count for each candidate to get exact L = max(1, max k).
  const transitions = rawCandidates.map(c => ({
    raw: c,
    transition: projectDiscardTransition(input, c.indices),
  }));
  const L = Math.max(1, ...transitions.map(t => t.transition.delta.drawnCount));

  let reevaluations = 0;
  const limitedNotes = new Set<string>();
  const evaluated: EvaluatedDiscardCandidate[] = [];

  for (const { raw, transition } of transitions) {
    const discardSet = new Set<number>(raw.indices);
    // Find best allowed play row from Stage A completely disjoint from D.
    let survivingRow: ScoredPlayRow | null = null;
    for (const r of allowedRows) {
      if (oxAvoidTarget && r.handId === oxAvoidTarget) continue;
      if (r.indices.some(i => discardSet.has(i))) continue;
      if (!survivingRow || r.score > survivingRow.score
        || (r.score === survivingRow.score && compareIndexArrays(r.indices, survivingRow.indices) < 0)) {
        survivingRow = r;
      }
    }

    let preservedScore = 0;
    let limitedCoverage = false;
    let reevaluated = false;

    if (survivingRow) {
      // Map original surviving indices to indices inside transition.nextInput.hand.
      const indexMap = new Map<number, number>();
      let nextPos = 0;
      for (let orig = 0; orig < input.hand.length; orig++) {
        if (discardSet.has(orig)) continue;
        indexMap.set(orig, nextPos++);
      }
      const mappedPlay = survivingRow.indices
        .map(i => indexMap.get(i))
        .filter((x): x is number => x !== undefined);

      if (mappedPlay.length === survivingRow.indices.length && reevaluations < MAX_DISCARD_CANDIDATES) {
        reevaluations++;
        reevaluated = true;
        const nextScorer = createRoundScorer(transition.nextInput);
        const hiddenPad = transition.unknownWholeHandSensitive ? transition.delta.drawnCount : 0;
        if (transition.unknownWholeHandSensitive) {
          limitedCoverage = true;
          limitedNotes.add('No se acredita nueva activación de Blackboard o Raised Fist con reemplazos desconocidos.');
        }
        const reRow = nextScorer.evaluateSelection(mappedPlay, 0, { hiddenHeldPad: hiddenPad });
        if (reRow) {
          preservedScore = reRow.score;
          // Guard against Blackboard/Raised Fist gaining from unknown shrunk hand.
          if (transition.unknownWholeHandSensitive && transition.delta.castleChipsGain === 0
            && transition.delta.yorickX100Gain === 0 && transition.delta.hitTheRoadX100Gain === 0
            && !transition.delta.mysticSummitActivated && transition.delta.moneyGain === 0) {
            preservedScore = Math.min(preservedScore, survivingRow.score);
          }
        } else {
          preservedScore = survivingRow.score;
          limitedCoverage = true;
          limitedNotes.add('Revaluación post-descarte sin cobertura completa; se conserva el valor base como estimación.');
        }
      } else {
        preservedScore = survivingRow.score;
        limitedCoverage = true;
      }
    }

    // Subtract max V(i) among discarded cards ONLY when that card's role is NOT already reflected in S - A(D).
    let unaccountedMaxV = 0;
    let discardedSynergyCount = 0;
    let discardedBestScoreSum = 0;
    for (const idx of raw.indices) {
      const cv = stageB.byIndex.get(idx);
      if (!cv) continue;
      if (cv.scoringSynergyActive || cv.heldTriggerActive || cv.V > 0) discardedSynergyCount++;
      discardedBestScoreSum += cv.bestScoringRowScore;

      // If `idx` was a scoring card of bestPlay, dropping it is already reflected in S - A(D).
      const scoringReflected = bestScoringSet.has(idx);
      // If `idx` was a held card of bestPlay and we re-evaluated the surviving play without `idx`,
      // its held contribution is already reflected in S - A(D).
      const heldReflected = reevaluated && survivingRow !== null && bestHeldSet.has(idx);

      let unreflectedV = 0;
      if (!scoringReflected && cv.playMarginal > unreflectedV) {
        unreflectedV = cv.playMarginal;
      }
      if (!heldReflected && cv.holdMarginal > unreflectedV) {
        unreflectedV = cv.holdMarginal;
      }
      if (unreflectedV > unaccountedMaxV) unaccountedMaxV = unreflectedV;
    }

    const k = transition.delta.drawnCount;
    const isMouthOpeningProject = input.blind.bossId === 'the_mouth'
      && input.handsUsed === 0
      && (S < pace || mouthOpeningUnderPace)
      && raw.targetHand !== null
      && raw.targetHand !== bestPlay?.handId
      && (raw.family === 'mouth_project' || raw.family === 'flush_project' || raw.family === 'straight_project' || raw.family === 'rank_project');
    // On The Mouth opening when current best hand is below pace (or fragile High Card below repeatable pace),
    // locking into that dead hand loses the round; do not penalize a viable Mouth-opening project for dropping it,
    // EXCEPT reject projects that exhaust Ramen or rely on a low-odds 2-card hail-Mary on the final discard.
    const fragileRejected = mouthFragile && (
      raw.family !== 'mouth_project'
      || raw.targetHand === 'high_card'
      || transition.delta.ramenExhausted
      || (rawBestScore >= pace && raw.missingToComplete >= 2 && input.discardsLeft <= 1 && k < 4)
    );
    const effectiveLoss = isMouthOpeningProject ? 0 : Math.max(0, S - preservedScore);
    const effectiveUnaccounted = isMouthOpeningProject ? 0 : unaccountedMaxV;
    // POL-01: Modest bounded credit for real money gain on discard (Trading Card / Mail-In Rebate / Faceless)
    // when discarding does not destroy a permanent scaler or lose core hand score.
    const moneyBonus = (!fragileRejected && transition.delta.moneyGain > 0 && transition.delta.permanentLossRank === 0)
      ? Math.min(pace * 0.12, transition.delta.moneyGain * Math.max(1, pace * 0.02))
      : 0;
    const cyclePriority = (G * k) / L - effectiveLoss - effectiveUnaccounted;
    let projectPriority = -Infinity;
    let resolvedTargetEstimate = raw.targetEstimate;
    let resolvedHint = raw.hint;
    if (!fragileRejected && raw.family === 'blackboard_clear_red' && k > 0 && survivingRow) {
      // H3-LOG-02: Estimate exact probability that drawn cards can be kept/played without breaking Blackboard X3
      // (strictly H1/H2: probability-weighted, never claimed guaranteed).
      const playedAllKept = survivingRow.indices.every(idx => !discardSet.has(idx));
      if (playedAllKept) {
        const playedSet = new Set<number>(survivingRow.indices);
        const heldBreakingAfterDiscard = input.hand.filter((hc, idx) => {
          if (discardSet.has(idx) || playedSet.has(idx)) return false;
          if (hc.visibility !== 'visible') return true;
          return hc.card.enhancement === 'stone'
            || !((hc.card.enhancement === 'wild' && !hc.debuffed) || hc.card.suit === 'S' || hc.card.suit === 'C');
        }).length;
        if (heldBreakingAfterDiscard === 0) {
          // Estimate pool of black-safe cards from drawBelief (or standard 50/50 visible-minus-hand fallback).
          let poolN = 0;
          let blackK = 0;
          if (input.drawBelief.kind === 'exact' || input.drawBelief.kind === 'exchangeable') {
            for (const entry of input.drawBelief.pool) {
              poolN += entry.count;
              if (entry.card.enhancement !== 'stone'
                && (entry.card.enhancement === 'wild' || entry.card.suit === 'S' || entry.card.suit === 'C')) {
                blackK += entry.count;
              }
            }
          } else {
            const seenBlack = input.hand.filter(hc => hc.visibility === 'visible'
              && hc.card.enhancement !== 'stone'
              && ((hc.card.enhancement === 'wild' && !hc.debuffed) || hc.card.suit === 'S' || hc.card.suit === 'C')).length;
            const seenTotal = input.hand.filter(hc => hc.visibility === 'visible').length;
            poolN = Math.max(k, 52 - seenTotal);
            blackK = Math.max(0, Math.min(poolN, 26 - seenBlack));
          }
          // On a terminal lethal hand (H === 1), unused play slots can dump drawn red cards alongside the kept play!
          const maxDump = terminalLethal
            ? Math.max(0, maxSelectionSize(input) - survivingRow.indices.length)
            : 0;
          const redK = Math.max(0, poolN - blackK);
          const logChoose = (n: number, r: number): number => {
            if (r < 0 || r > n) return -Infinity;
            let acc = 0;
            const rr = Math.min(r, n - r);
            for (let i = 1; i <= rr; i++) acc += Math.log((n - rr + i) / i);
            return acc;
          };
          if (poolN >= k) {
            const denom = logChoose(poolN, k);
            let pBB = 0;
            const maxR = Math.min(maxDump, k, redK);
            for (let r = 0; r <= maxR; r++) {
              if (k - r > blackK) continue;
              pBB += Math.exp(logChoose(redK, r) + logChoose(blackK, k - r) - denom);
            }
            pBB = Math.max(0, Math.min(1, pBB));
            if (pBB > 0) {
              const nextScorerBB = createRoundScorer(transition.nextInput);
              const indexMapBB = new Map<number, number>();
              let nextPosBB = 0;
              for (let orig = 0; orig < input.hand.length; orig++) {
                if (!discardSet.has(orig)) indexMapBB.set(orig, nextPosBB++);
              }
              const mappedBB = survivingRow.indices.map(i => indexMapBB.get(i)).filter((x): x is number => x !== undefined);
              const bbRow = mappedBB.length === survivingRow.indices.length
                ? nextScorerBB.evaluateSelection(mappedBB, 0, { hiddenHeldPad: 0 })
                : null;
              if (bbRow && bbRow.score > survivingRow.score && bbRow.score > S) {
                resolvedTargetEstimate = bbRow.score;
                if (terminalLethal && bbRow.score >= scoreRemaining) {
                  projectPriority = pBB * scoreRemaining - effectiveUnaccounted;
                } else {
                  const effTarget = Math.min(bbRow.score, scoreRemaining);
                  projectPriority = pBB * Math.max(0, effTarget - preservedScore) - effectiveLoss - effectiveUnaccounted;
                }
              }
            }
          }
        }
      }
    }
    if (!fragileRejected && raw.projectSpec && k > 0) {
      const spec = raw.projectSpec;
      const keptCoreSet = new Set<number>(spec.keptCoreIndices);
      const keptCards: ProjectTargetCardInput[] = [];
      const retainedHeldCards: ProjectTargetCardInput[] = [];
      for (let idx = 0; idx < input.hand.length; idx++) {
        const vc = visibleCard(input, idx);
        if (!vc) continue;
        if (keptCoreSet.has(idx)) {
          keptCards.push({ card: vc.card, debuffed: vc.debuffed });
        } else if (!discardSet.has(idx)) {
          retainedHeldCards.push({ card: vc.card, debuffed: vc.debuffed });
        }
      }
      const targetScore = estimateProjectTargetScore(transition.nextInput, spec.targetHand, {
        keptCards,
        retainedHeldCards,
        flushSuit: spec.flushSuit,
      });
      if (resolvedTargetEstimate === undefined) resolvedTargetEstimate = targetScore;
      const hasDiscardLoss = transition.delta.permanentLossRank > 0 || transition.delta.roundLossRank > 0;
      const { N: estPool, K: estOuts } = estimateProjectOutsAndPool(input, spec, k, hasSmeared);
      const hasProjectEngine =
        (spec.targetHand === 'flush' && (hasSuitFlushEngine || input.hands.flush.level >= 2))
        || (spec.targetHand === 'straight' && hasStraightEngine)
        || (spec.targetHand === 'full_house' && input.hands.full_house.level >= 2);
      const pHit = computeProjectHitProb(input, spec, k, hasDiscardLoss, hasSmeared);
      if (pHit > 0) {
        if (terminalLethal) {
          // On a lethal final hand (H === 1, S < scoreRemaining), any score < scoreRemaining loses 100%;
          // maximize exact win-probability-weighted score for projects that can actually clear the blind.
          if (targetScore >= scoreRemaining) {
            projectPriority = pHit * scoreRemaining - effectiveUnaccounted;
          }
        } else if (targetScore > S) {
          // Without a dedicated build engine, do not chase low-probability 1-card draws (<=4 outs or <40% single-discard
          // hit rate, e.g. off-build gutshot Straights, depleted Flushes, or k<=2 small-hand draws).
          // Straight/Flush engine builds, 6-9 out draws with k>=3, Two Pair->Full House floor (core_prefix), and lethal H=1 are unaffected.
          const p1Single = spec.missingToComplete === 1 ? 1 - probMissAll(estPool, estOuts, k) : 0;
          const lowOddsOffBuild = spec.missingToComplete === 1 && !hasProjectEngine && (estOuts <= 4 || p1Single < 0.40);
          // A 2-card draw (3-card Flush) requires >=2 discards AND either a Flush/suit engine or zero preserved-score loss
          // (keeping 3 suited cards from High Card while still drawing k=5 is free; breaking a made Pair without a Flush engine is not).
          const allowSpeculativeTwoCard = spec.missingToComplete <= 1
            || (input.discardsLeft >= 2 && (hasSuitFlushEngine || effectiveLoss === 0));
          if (!lowOddsOffBuild && allowSpeculativeTwoCard) {
            // Full credit up to `pace`, with concave excess weight above `pace` (0.65 for 1-card draws, 0.25 for 2-card draws).
            const excessWeight = spec.missingToComplete <= 1 ? 0.65 : 0.25;
            const cappedTarget = Math.min(targetScore, scoreRemaining);
            const effectiveTarget = cappedTarget <= pace
              ? cappedTarget
              : pace + excessWeight * (cappedTarget - pace);
            const expectedGain = pHit * Math.max(0, effectiveTarget - preservedScore);
            projectPriority = expectedGain - effectiveLoss - effectiveUnaccounted;
          }
        }
      }
      if (projectPriority > cyclePriority && spec.hint) {
        resolvedHint = spec.hint;
      }
    }
    const basePriority = Math.max(cyclePriority, projectPriority);
    const oxRejected = Boolean(oxAvoidTarget) && (transition.delta.ramenExhausted || (transition.delta.permanentLossRank > 0 && !raw.projectSpec));
    const priority = (fragileRejected || oxRejected) ? -1 : basePriority + moneyBonus;

    evaluated.push({
      indices: raw.indices,
      family: raw.family,
      targetHand: raw.targetHand,
      missingToComplete: raw.missingToComplete,
      knownOuts: raw.knownOuts,
      drawnCount: k,
      survivingRow,
      preservedScore,
      unaccountedMaxV,
      discardedSynergyCount,
      discardedBestScoreSum,
      priority,
      delta: transition.delta,
      limitedCoverage,
      keptCoreIndices: raw.keptCoreIndices,
      hint: resolvedHint,
      ...(resolvedTargetEstimate !== undefined ? { targetEstimate: resolvedTargetEstimate } : {}),
    });
  }

  // Exact deterministic tie-breaking per Section 3C bullet 5:
  // 1. Higher priority
  // 2. Lower permanent resource loss
  // 3. Lower round resource loss
  // 4. Fewer discarded synergy cards (preserves non-core synergy cards like Ancient Clubs)
  // 5. Closest viable project (missingToComplete ascending)
  // 6. More known outs (descending)
  // 7. Fewer cards discarded (ascending — NEVER auto-tiebreak to more cards)
  // 8. Lexicographical indices
  const mouthOpeningActive = input.blind.bossId === 'the_mouth' && input.handsUsed === 0 && S < pace;
  const mouthLockBlocked = input.blind.bossId === 'the_mouth' && input.blind.mouthLock !== null && bestPlay === null;
  const eyeLockBlocked = input.blind.bossId === 'the_eye' && bestPlay === null;
  const EPS = 1e-9;
  evaluated.sort((a, b) => {
    if (mouthLockBlocked) {
      // When no legal play matches The Mouth's active lock (both D > 0 discard and D === 0 0-point play cycle),
      // prioritize completing the locked hand (`missingToComplete` ascending -> known outs -> draws) instead of
      // letting generic `G * k / L` throw away a 4-card Flush/Straight/Pair core just to discard 5 cards.
      const ma = a.family === 'mouth_project' ? 0 : 1;
      const mb = b.family === 'mouth_project' ? 0 : 1;
      if (ma !== mb) return ma - mb;
      if (ma === 0 && mb === 0) {
        if (a.missingToComplete !== b.missingToComplete) return a.missingToComplete - b.missingToComplete;
        const outsA = a.knownOuts ?? -1;
        const outsB = b.knownOuts ?? -1;
        if (outsB !== outsA) return outsB - outsA;
        if (b.drawnCount !== a.drawnCount) return b.drawnCount - a.drawnCount;
        // Resource discard penalties only apply when actually discarding (D > 0), not during a D === 0 play cycle.
        if (input.discardsLeft > 0) {
          if (a.delta.permanentLossRank !== b.delta.permanentLossRank) {
            return a.delta.permanentLossRank - b.delta.permanentLossRank;
          }
          if (a.delta.roundLossRank !== b.delta.roundLossRank) {
            return a.delta.roundLossRank - b.delta.roundLossRank;
          }
        }
        if (a.discardedSynergyCount !== b.discardedSynergyCount) {
          return a.discardedSynergyCount - b.discardedSynergyCount;
        }
        if (a.discardedBestScoreSum !== b.discardedBestScoreSum) {
          return a.discardedBestScoreSum - b.discardedBestScoreSum;
        }
        return compareIndexArrays(a.indices, b.indices);
      }
    }
    if (eyeLockBlocked) {
      // When no visible play is legal under The Eye (all current hands already played this round),
      // prioritize completing a legal unplayed hand (`missingToComplete` ascending -> `knownOuts` descending -> draws).
      const isLegalEyeProject = (c: EvaluatedDiscardCandidate): boolean =>
        c.targetHand !== null
        && input.hands[c.targetHand].playedRound === 0
        && (c.family === 'rank_project' || c.family === 'flush_project' || c.family === 'straight_project');
      const ea = isLegalEyeProject(a) ? 0 : 1;
      const eb = isLegalEyeProject(b) ? 0 : 1;
      if (ea !== eb) return ea - eb;
      if (ea === 0 && eb === 0) {
        if (a.missingToComplete !== b.missingToComplete) return a.missingToComplete - b.missingToComplete;
        const outsA = a.knownOuts ?? -1;
        const outsB = b.knownOuts ?? -1;
        if (outsB !== outsA) return outsB - outsA;
        if (b.drawnCount !== a.drawnCount) return b.drawnCount - a.drawnCount;
        if (input.discardsLeft > 0) {
          if (a.delta.permanentLossRank !== b.delta.permanentLossRank) {
            return a.delta.permanentLossRank - b.delta.permanentLossRank;
          }
          if (a.delta.roundLossRank !== b.delta.roundLossRank) {
            return a.delta.roundLossRank - b.delta.roundLossRank;
          }
        }
        if (a.discardedSynergyCount !== b.discardedSynergyCount) {
          return a.discardedSynergyCount - b.discardedSynergyCount;
        }
        return compareIndexArrays(a.indices, b.indices);
      }
    }
    if (mouthOpeningActive) {
      const va = a.priority > EPS ? 0 : 1;
      const vb = b.priority > EPS ? 0 : 1;
      if (va !== vb) return va - vb;
      const ma = a.family === 'mouth_project' ? 0 : 1;
      const mb = b.family === 'mouth_project' ? 0 : 1;
      if (ma !== mb) return ma - mb;
      if (ma === 0 && mb === 0) {
        const pa = (a.targetEstimate ?? 0) >= pace ? 0 : 1;
        const pb = (b.targetEstimate ?? 0) >= pace ? 0 : 1;
        if (pa !== pb) return pa - pb;
        if (a.missingToComplete !== b.missingToComplete) return a.missingToComplete - b.missingToComplete;
        if (mouthFragile && (a.targetEstimate ?? 0) !== (b.targetEstimate ?? 0)) {
          return (b.targetEstimate ?? 0) - (a.targetEstimate ?? 0);
        }
        if (a.delta.permanentLossRank !== b.delta.permanentLossRank) {
          return a.delta.permanentLossRank - b.delta.permanentLossRank;
        }
        if (b.drawnCount !== a.drawnCount) return b.drawnCount - a.drawnCount;
        // Preserve registration order among equal Mouth opening projects (higher straights before Ace-low wheel).
        return 0;
      }
    }
    if (Math.abs(b.priority - a.priority) > EPS) return b.priority - a.priority;
    if (a.delta.permanentLossRank !== b.delta.permanentLossRank) {
      return a.delta.permanentLossRank - b.delta.permanentLossRank;
    }
    if (a.delta.roundLossRank !== b.delta.roundLossRank) {
      return a.delta.roundLossRank - b.delta.roundLossRank;
    }
    if (a.discardedSynergyCount !== b.discardedSynergyCount) {
      return a.discardedSynergyCount - b.discardedSynergyCount;
    }
    if (a.missingToComplete !== b.missingToComplete) {
      return a.missingToComplete - b.missingToComplete;
    }
    const outsA = a.knownOuts ?? -1;
    const outsB = b.knownOuts ?? -1;
    if (outsB !== outsA) return outsB - outsA;
    if ((b.targetEstimate ?? 0) !== (a.targetEstimate ?? 0)) {
      return (b.targetEstimate ?? 0) - (a.targetEstimate ?? 0);
    }
    if (a.discardedBestScoreSum !== b.discardedBestScoreSum) {
      return a.discardedBestScoreSum - b.discardedBestScoreSum;
    }
    if (a.indices.length !== b.indices.length) return a.indices.length - b.indices.length;
    return compareIndexArrays(a.indices, b.indices);
  });

  return {
    candidates: evaluated,
    bestCandidate: evaluated[0] ?? null,
    reevaluations,
    maxDrawnCount: L,
    limitedCoverageNotes: [...limitedNotes],
  };
}

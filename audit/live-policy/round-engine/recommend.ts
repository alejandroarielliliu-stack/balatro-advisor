/** Public deterministic P1 blind-pilot decision engine (Stage A -> Stage B -> Stage C).
 * Pure function of RoundInput: zero RNG, zero clock, zero I/O, zero global state, zero scoreHand() calls. */
import { HAND_LABEL_ES, validateRoundInput } from './contract.ts';
import type {
  HandId,
  RoundDecision,
  RoundEngineTelemetry,
  RoundInput,
  RoundReason,
} from './contract.ts';
import { computeStageBCardValues } from './card-value.ts';
import type { StageBAnalysis } from './card-value.ts';
import { evaluateDiscardCandidates } from './discard-candidates.ts';
import type { EvaluatedDiscardCandidate } from './discard-candidates.ts';
import {
  explainBossRestriction,
  explainCycleHidden,
  explainDiscardResourceSaved,
  explainFishHandType,
  explainGuaranteedFinish,
  explainHeldTriggerPreserved,
  explainLastHandRisk,
  explainLimitedInfo,
  explainOnPace,
  explainScoringCorePreserved,
  formatPointsEs,
} from './explanations.ts';
import {
  activeJokerSet,
  canDiscard,
  compareIndexArrays,
  effectiveDrawCount,
  effectiveKnownJokers,
  enumerateLegalVisibleSelections,
  matchesSuit,
  maxSelectionSize,
  usesUnorderedJokerBelief,
} from './legal-actions.ts';
import { createRoundScorer, estimateTargetHandScore, resolveOxTargetHand, scoreMouthHighCardRepeatable } from './scorer.ts';
import type { ScoredPlayRow } from './scorer.ts';
import { projectDiscardTransition } from './transitions.ts';

const PLAIN_FILLER_RANK_VALUE: Readonly<Record<string, number>> = {
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10,
  J: 11, Q: 12, K: 13, A: 14,
};

const TERMINAL_UPSIDE_XMULT_JOKERS: ReadonlySet<string> = new Set([
  'photograph', 'blackboard', 'baron', 'triboulet', 'ancient', 'bloodstone', 'idol',
  'flower_pot', 'seeing_double', 'duo', 'trio', 'family', 'order', 'tribe',
  'card_sharp', 'glass', 'steel_joker', 'drivers_license',
]);

interface PlayFillerStats {
  readonly breaksHalf: number;
  readonly wastedValuable: number;
  readonly heldValuable: number;
  readonly wastedActiveScoring: number;
  readonly wastedNonPlain: number;
  readonly plainExpendableFiller: number;
  readonly plainExpendableFillerRankSum: number;
}

function computePlayFillerStats(
  row: ScoredPlayRow,
  input: RoundInput,
  stageB: StageBAnalysis,
): PlayFillerStats {
  const scoringSet = new Set<number>(row.scoringIndices);
  const playedSet = new Set<number>(row.indices);
  let wastedValuable = 0;
  let heldValuable = 0;
  let wastedActiveScoring = 0;
  let wastedNonPlain = 0;
  let plainExpendableFiller = 0;
  let plainExpendableFillerRankSum = 0;

  for (let i = 0; i < input.hand.length; i++) {
    const hc = input.hand[i];
    if (!hc || hc.visibility !== 'visible') continue;
    const cv = stageB.byIndex.get(i);
    const protectHeld = cv ? (cv.protectFromPlainFiller || cv.heldTriggerActive || cv.heldEconTrigger || cv.holdMarginal > 0) : false;
    const activeScoringRole = cv ? (cv.scoringSynergyActive || cv.playMarginal > 0 || cv.playAboveBaseline > 0) : false;
    const nonPlain = protectHeld
      || (hc.card.enhancement !== null && hc.card.enhancement !== 'none')
      || (hc.card.edition !== null && hc.card.edition !== 'base')
      || (hc.card.seal !== null && hc.card.seal !== 'none')
      || (hc.card.extraChips ?? 0) > 0;

    if (playedSet.has(i)) {
      if (!scoringSet.has(i)) {
        if (protectHeld) wastedValuable++;
        else if (activeScoringRole) wastedActiveScoring++;
        else if (nonPlain) wastedNonPlain++;
        else {
          plainExpendableFiller++;
          plainExpendableFillerRankSum += PLAIN_FILLER_RANK_VALUE[hc.card.rank] ?? 0;
        }
      }
    } else if (!hc.debuffed && protectHeld) {
      heldValuable++;
    }
  }

  return {
    breaksHalf: row.breaksHalf ? 1 : 0,
    wastedValuable,
    heldValuable,
    wastedActiveScoring,
    wastedNonPlain,
    plainExpendableFiller,
    plainExpendableFillerRankSum,
  };
}

function mouthOpeningPool(
  allowed: readonly ScoredPlayRow[],
  pace: number,
  isFragileHighCard: (row: ScoredPlayRow) => boolean,
): ScoredPlayRow[] {
  // Tier 0: sustainable Pair OR genuinely non-fragile High Card (never lets volatile High Card beat Pair/Two Pair/Flush).
  const tier0 = allowed.filter(r =>
    r.score >= pace && (r.handId === 'pair' || (r.handId === 'high_card' && !isFragileHighCard(r))),
  );
  if (tier0.length > 0) return tier0;
  const tiers: readonly (readonly HandId[])[] = [
    ['two_pair'],
    ['flush', 'straight', 'three_kind'],
  ];
  for (const tier of tiers) {
    const sustainable = allowed.filter(r => tier.includes(r.handId) && r.score >= pace);
    if (sustainable.length > 0) return sustainable;
  }
  const fragileHighCardOnPace = allowed.filter(r => r.handId === 'high_card' && r.score >= pace);
  if (fragileHighCardOnPace.length > 0) return fragileHighCardOnPace;
  const repeatable = allowed.filter(r =>
    r.handId === 'pair' || r.handId === 'high_card' || r.handId === 'two_pair' || r.handId === 'flush',
  );
  return repeatable.length > 0 ? repeatable : [...allowed];
}

function toBestVisiblePlay(row: ScoredPlayRow | null): RoundDecision['bestVisiblePlay'] {
  if (!row) return null;
  return {
    cardIndices: [...row.indices],
    scoringIndices: [...row.scoringIndices],
    handId: row.handId,
    score: row.score,
    scoreKind: row.scoreKind,
  };
}

function activeResourceJokerIndices(input: RoundInput): number[] {
  if (usesUnorderedJokerBelief(input)) return [];
  const out: number[] = [];
  for (let i = 0; i < input.jokers.length; i++) {
    const j = input.jokers[i];
    if (!j || j.debuffed) continue;
    if (
      j.catalogId === 'ramen' || j.catalogId === 'green_joker' || j.catalogId === 'banner'
      || j.catalogId === 'blue_joker' || j.catalogId === 'delayed_grat'
    ) {
      out.push(i);
    }
  }
  return out;
}

function scoringCreditJokerIndices(row: ScoredPlayRow, stageB: StageBAnalysis): number[] {
  const jokers = new Set<number>();
  for (const idx of row.scoringIndices) {
    const cv = stageB.byIndex.get(idx);
    if (cv) for (const ji of cv.creditedScoringJokers) jokers.add(ji);
  }
  for (const idx of row.heldVisibleIndices) {
    const cv = stageB.byIndex.get(idx);
    if (cv) for (const ji of cv.creditedHeldJokers) jokers.add(ji);
  }
  return [...jokers].sort((a, b) => a - b);
}

function buildResourcePreservedSecondary(
  input: RoundInput,
  chosenDiscardSampleCount: number,
): RoundReason | null {
  const knownJokers = effectiveKnownJokers(input);
  const jIdxs = activeResourceJokerIndices(input);
  const parts: string[] = [];
  for (const j of knownJokers) {
    if (!j || j.debuffed) continue;
    if (j.catalogId === 'blue_joker') {
      const drawn = effectiveDrawCount(input, chosenDiscardSampleCount);
      if (drawn > 0) parts.push(`cambiar ${chosenDiscardSampleCount} cartas reduciría Blue Joker en ${2 * drawn} fichas`);
    } else if (j.catalogId === 'ramen') {
      parts.push(`evita desgastar Ramen (-0,0${chosenDiscardSampleCount} XMult)`);
    } else if (j.catalogId === 'green_joker') {
      parts.push('evita perder 1 Mult en Green Joker');
    } else if (j.catalogId === 'banner') {
      parts.push('conserva +30 fichas de Banner');
    } else if (j.catalogId === 'delayed_grat' && input.discardsUsed === 0) {
      parts.push('mantiene la bonificación de Delayed Gratification');
    }
  }
  if (parts.length === 0) return null;
  return explainDiscardResourceSaved(
    `Preserva recursos de descarte: ${parts.join('; ')}.`,
    [],
    jIdxs,
  );
}

function buildDiscardReasons(
  input: RoundInput,
  bestPlay: ScoredPlayRow | null,
  cand: EvaluatedDiscardCandidate,
  stageB: StageBAnalysis,
  pace: number,
  isLastHand: boolean,
): { primary: RoundReason; secondary: RoundReason[] } {
  const secondary: RoundReason[] = [];
  const keptHeldCards = cand.keptCoreIndices.filter(i => {
    const cv = stageB.byIndex.get(i);
    return Boolean(cv && (cv.heldTriggerActive || cv.holdMarginal > 0));
  });
  const keptHeldJokers = new Set<number>();
  for (const idx of keptHeldCards) {
    const cv = stageB.byIndex.get(idx);
    if (cv) for (const ji of cv.creditedHeldJokers) keptHeldJokers.add(ji);
  }

  let primary: RoundReason;
  if (isLastHand) {
    primary = explainLastHandRisk(
      `Última mano bajo objetivo (${formatPointsEs(bestPlay?.score ?? 0)} frente a cuota ${formatPointsEs(pace)}). ${cand.hint}`,
      cand.indices,
      cand.delta.affectedJokerIndices,
    );
  } else if (cand.family === 'mouth_project') {
    primary = explainBossRestriction(cand.hint, cand.indices, cand.delta.affectedJokerIndices);
  } else if (cand.family === 'flush_project' || cand.family === 'straight_project' || cand.family === 'rank_project') {
    const outsSuffix = cand.knownOuts !== null ? ` (${cand.knownOuts} salidas conocidas en el mazo).` : '';
    primary = explainFishHandType(
      `${cand.hint}${outsSuffix}`,
      cand.indices,
      cand.delta.affectedJokerIndices,
    );
  } else {
    primary = explainPreserveOrFish(bestPlay, cand, pace);
  }

  if (keptHeldCards.length > 0 && secondary.length < 2) {
    secondary.push(explainHeldTriggerPreserved(
      `Mantiene en mano cartas con efecto retenido activo (${keptHeldCards.length}).`,
      keptHeldCards,
      [...keptHeldJokers],
    ));
  }
  if (cand.delta.ramenLossX100 > 0 || cand.delta.blueJokerChipsLoss > 0 || cand.delta.greenMultLoss > 0 || cand.delta.bannerChipsLoss > 0) {
    if (secondary.length < 2) {
      const costParts: string[] = [];
      if (cand.delta.ramenLossX100 > 0) costParts.push(`Ramen -0,${String(cand.delta.ramenLossX100).padStart(2, '0')}`);
      if (cand.delta.blueJokerChipsLoss > 0) costParts.push(`Blue Joker -${cand.delta.blueJokerChipsLoss} fichas`);
      if (cand.delta.greenMultLoss > 0) costParts.push(`Green Joker -${cand.delta.greenMultLoss} Mult`);
      if (cand.delta.bannerChipsLoss > 0) costParts.push(`Banner -${cand.delta.bannerChipsLoss} fichas`);
      secondary.push(explainDiscardResourceSaved(
        `Coste contabilizado del descarte: ${costParts.join(', ')} (valor preservado ${formatPointsEs(cand.preservedScore)}).`,
        cand.indices,
        cand.delta.affectedJokerIndices,
      ));
    }
  }
  if (cand.limitedCoverage && secondary.length < 2) {
    secondary.push(explainLimitedInfo(
      'Cobertura parcial en efectos de mano completa tras el robo; no se asume mejora gratuita.',
      cand.indices,
      [],
    ));
  }

  return { primary, secondary: secondary.slice(0, 2) };
}

function explainPreserveOrFish(
  bestPlay: ScoredPlayRow | null,
  cand: EvaluatedDiscardCandidate,
  pace: number,
): RoundReason {
  const s = bestPlay?.score ?? 0;
  return explainScoringCorePreserved(
    `Bajo cuota (${formatPointsEs(s)} frente a ${formatPointsEs(pace)}). ${cand.hint}`,
    cand.indices,
    cand.delta.affectedJokerIndices,
  );
}

/** Project realistic multi-hand round score on The Mouth opening (handsUsed === 0).
 * Accounts for repeat Card Sharp (x3 on hands 2..H), Acrobat (x3 on final hand), Dusk retrigger upside,
 * and one-shot / decaying contributions (Glass break risk, Ice Cream, Popcorn, Blue Joker per-hand decay). */
function projectMouthOpeningRoundScore(
  input: RoundInput,
  row: ScoredPlayRow,
  highCardRepeatable: number | null,
): number {
  let total = row.score;
  if (input.handsLeft <= 1) return total;

  const known = effectiveKnownJokers(input);
  let cardSharpCount = 0;
  let acrobatCount = 0;
  let duskCount = 0;
  let iceCreamChips = 0;
  let popcornMult = 0;
  let blueJokerChips = 0;
  for (const j of known) {
    if (j.debuffed) continue;
    if (j.catalogId === 'card_sharp') cardSharpCount++;
    else if (j.catalogId === 'acrobat') acrobatCount++;
    else if (j.catalogId === 'dusk') duskCount++;
    else if (j.catalogId === 'ice_cream' && typeof j.counters.chips === 'number') iceCreamChips += j.counters.chips;
    else if (j.catalogId === 'popcorn' && typeof j.counters.mult === 'number') popcornMult += j.counters.mult;
    else if (j.catalogId === 'blue_joker' && typeof j.counters.chips === 'number') blueJokerChips += j.counters.chips;
  }

  let repeatBase = row.score;
  let cardSharpAlreadyApplied = false;
  if (row.handId === 'high_card' && highCardRepeatable !== null) {
    // scoreMouthHighCardRepeatable already bakes in Card Sharp (x3) for repeat hands 2..H.
    repeatBase = highCardRepeatable;
    cardSharpAlreadyApplied = true;
  } else {
    let glassCount = 0;
    for (const idx of row.scoringIndices) {
      const hc = input.hand[idx];
      if (hc?.visibility === 'visible' && !hc.debuffed && hc.card.enhancement === 'glass') glassCount++;
    }
    if (glassCount > 0) repeatBase = Math.floor(row.score / (2 ** glassCount));
  }

  for (let t = 1; t < input.handsLeft; t++) {
    const chipDecay = Math.min(iceCreamChips, 5 * t) + Math.min(blueJokerChips, 2 * Math.max(1, row.indices.length) * t);
    const chipRatio = row.chips > 0 ? Math.max(0.1, (row.chips - chipDecay) / row.chips) : 1;
    const multDecay = Math.min(popcornMult, 4 * t);
    const multRatio = row.mult > 0 ? Math.max(0.1, (row.mult - multDecay) / row.mult) : 1;
    const repeatMult = cardSharpAlreadyApplied ? 1 : (3 ** cardSharpCount);
    const isFinalHand = t === input.handsLeft - 1;
    const finalHandMult = isFinalHand ? (3 ** acrobatCount) * (duskCount > 0 ? 1 + 0.5 * duskCount : 1) : 1;
    total += Math.floor(repeatBase * chipRatio * multRatio * repeatMult * finalHandMult);
  }
  return total;
}

/** Guard against burning Ramen too close to its floor on a speculative Mouth-opening discard. */
function isRamenSafeForMouthDiscard(
  input: RoundInput,
  cand: EvaluatedDiscardCandidate | null,
  scoreRemaining: number,
): boolean {
  if (!cand || cand.delta.ramenLossX100 === 0) return true;
  if (cand.delta.ramenExhausted) return false;
  const known = effectiveKnownJokers(input);
  let minCurX100: number | null = null;
  let cardSharpCount = 0;
  let acrobatCount = 0;
  for (const j of known) {
    if (j.debuffed) continue;
    if (j.catalogId === 'ramen' && typeof j.counters.x100 === 'number') {
      minCurX100 = minCurX100 === null ? j.counters.x100 : Math.min(minCurX100, j.counters.x100);
    } else if (j.catalogId === 'card_sharp') {
      cardSharpCount++;
    } else if (j.catalogId === 'acrobat') {
      acrobatCount++;
    }
  }
  if (minCurX100 === null) return true;
  const nextX100 = minCurX100 - cand.indices.length;
  if (nextX100 <= 105) return false;
  if (nextX100 < 120) {
    const targetEst = cand.targetEstimate ?? (cand.targetHand ? estimateTargetHandScore(input, cand.targetHand) : 0);
    const sharpMult = 3 ** cardSharpCount;
    const acrobatMult = 3 ** acrobatCount;
    const handsMult = input.handsLeft <= 1
      ? 1
      : 1 + (input.handsLeft - 1) * sharpMult + (acrobatMult - 1) * sharpMult;
    const postRamenRound = Math.floor(targetEst * (nextX100 / minCurX100)) * handsMult;
    if (postRamenRound < scoreRemaining) return false;
  }
  return true;
}

/** Pure P1 round engine with deterministic structural telemetry separated from the public RoundDecision. */
export function recommendRoundActionWithTelemetry(input: RoundInput): {
  readonly decision: RoundDecision;
  readonly telemetry: RoundEngineTelemetry;
} {
  const valid = validateRoundInput(input);
  const scoreRemaining = Math.max(0, valid.blind.target - valid.blind.scored);
  const pace = scoreRemaining / valid.handsLeft;
  const limit = maxSelectionSize(valid);
  const boss = valid.blind.bossId;
  const isBoss = valid.blind.kind === 'boss';
  const active = activeJokerSet(valid);

  // Single root enumeration (Stage A.2).
  const rootEnum = enumerateLegalVisibleSelections(valid);
  const { visibleIndices, hiddenIndices } = rootEnum;
  const limitations: string[] = [];
  if (rootEnum.truncated) {
    limitations.push('Mano con más de 12 cartas visibles: enumeración acotada a 1.585 subconjuntos representativos.');
  }

  // Case 0: Zero visible cards (e.g. The House opening hand or all cards face-down).
  if (visibleIndices.length === 0) {
    limitations.push('Todas las cartas de la mano están boca abajo; no se infiere identidad alguna.');
    const forced = valid.blind.forcedIndices;
    if (canDiscard(valid)) {
      const sel = [...new Set([...forced, ...hiddenIndices])].slice(0, limit).sort((a, b) => a - b);
      const decision: RoundDecision = {
        schemaVersion: 1,
        action: 'discard',
        cardIndices: sel,
        bestVisiblePlay: null,
        projection: {
          scoreRemaining,
          pace,
          immediateScore: null,
          immediateMargin: null,
          projectedRoundScore: null,
          projectedRoundMargin: null,
          survivalProbability: null,
          samples: 0,
        },
        primaryReason: explainCycleHidden(
          `Descarta ${sel.length} cartas boca abajo para revelar mano visible sin gastar manos.`,
          sel,
        ),
        secondaryReasons: [],
        evaluation: 'visible-fallback',
        needsReview: false,
        limitations,
      };
      return {
        decision,
        telemetry: {
          rootEnumerated: 0,
          rootRows: 0,
          rootEfhiiiCount: 0,
          rootFallbackCount: 0,
          rootBossDisallowedCount: 0,
          stageBEvaluations: 0,
          stageCReevaluations: 0,
          discardCandidatesEvaluated: 0,
          truncated: false,
          scoreHandCalls: 0,
          chosenChips: null,
          chosenMult: null,
          chosenMoneyDelta: null,
          chosenEngine: null,
          reviewReason: null,
        },
      };
    }

    const sel = [...new Set([...forced, ...hiddenIndices])].slice(0, limit).sort((a, b) => a - b);
    const needsReview = isBoss || valid.handsLeft <= 2;
    const reviewReason = needsReview ? 'Cartas boca abajo en turno crítico sin descartes.' : null;
    const decision: RoundDecision = {
      schemaVersion: 1,
      action: 'play',
      cardIndices: sel,
      bestVisiblePlay: null,
      projection: {
        scoreRemaining,
        pace,
        immediateScore: null,
        immediateMargin: null,
        projectedRoundScore: null,
        projectedRoundMargin: null,
        survivalProbability: null,
        samples: 0,
      },
      primaryReason: explainCycleHidden(
        'Sin descartes y sin cartas visibles; juega posiciones boca abajo sin asumir identidad.',
        sel,
      ),
      secondaryReasons: [explainLimitedInfo('Resultado inmediato desconocido por cartas boca abajo.', sel)],
      evaluation: 'visible-fallback',
      needsReview,
      limitations,
    };
    return {
      decision,
      telemetry: {
        rootEnumerated: 0,
        rootRows: 0,
        rootEfhiiiCount: 0,
        rootFallbackCount: 0,
        rootBossDisallowedCount: 0,
        stageBEvaluations: 0,
        stageCReevaluations: 0,
        discardCandidatesEvaluated: 0,
        truncated: false,
        scoreHandCalls: 0,
        chosenChips: null,
        chosenMult: null,
        chosenMoneyDelta: null,
        chosenEngine: null,
        reviewReason,
      },
    };
  }

  // Stage A: Compile scorer once and score every root selection once.
  const scorer = createRoundScorer(valid);
  for (const lim of scorer.limitations) limitations.push(lim);

  const rows: ScoredPlayRow[] = [];
  let rootEfhiiiCount = 0;
  let rootFallbackCount = 0;
  let rootBossDisallowedCount = 0;

  for (let i = 0; i < rootEnum.selections.length; i++) {
    const sel = rootEnum.selections[i];
    if (!sel) continue;
    const row = scorer.evaluateSelection(sel, rows.length);
    if (!row) continue;
    rows.push(row);
    if (row.engine === 'efhiii') rootEfhiiiCount++;
    else if (row.engine === 'visible-fallback') rootFallbackCount++;
    else rootBossDisallowedCount++;
  }

  const allowedRows = rows.filter(r => r.allowed);
  const evaluationMode: 'deterministic' | 'visible-fallback' =
    scorer.hasEfhiii && rootEfhiiiCount > 0 && hiddenIndices.length === 0
      ? 'deterministic'
      : 'visible-fallback';

  // Stage B: Marginal per-card values strictly from Stage A rows (0 scorer/classifier calls).
  const stageB = computeStageBCardValues(valid, rows);

  // Helper to return a hidden-hand cycle (discard hidden, padding expendable visible cards when safe, or risky play adding hidden cards).
  const buildHiddenCycleResult = (
    visibleBest: ScoredPlayRow | null,
    stageCReevals: number,
    discardCandsEval: number,
  ): { decision: RoundDecision; telemetry: RoundEngineTelemetry } => {
    const forced = valid.blind.forcedIndices;
    if (canDiscard(valid)) {
      const baseSet = new Set<number>([...forced, ...hiddenIndices].slice(0, limit));
      const perCardDiscardCost = active.has('ramen') || active.has('blue_joker');
      let paddedCount = 0;
      if (baseSet.size < limit && hiddenIndices.length <= 2 && valid.hand.length >= 6 && (!perCardDiscardCost || valid.handsLeft === 1)) {
        const protectedVisible = new Set<number>();
        if (visibleBest) {
          if (visibleBest.handId !== 'high_card' || visibleBest.score >= pace * 0.5) {
            for (const i of visibleBest.scoringIndices) protectedVisible.add(i);
          }
        }
        for (const i of visibleIndices) {
          const v = stageB.byIndex.get(i);
          if (!v) continue;
          const hc = valid.hand[i];
          const isBlackSafe = active.has('blackboard')
            && hc?.visibility === 'visible'
            && hc.card.enhancement !== 'stone'
            && ((hc.card.enhancement === 'wild' && !hc.debuffed) || hc.card.suit === 'S' || hc.card.suit === 'C');
          if (
            isBlackSafe
            || v.heldTriggerActive
            || v.holdMarginal > 0
            || v.scoringSynergyActive
            || (valid.handsLeft > 1 && v.endOfRoundResource)
          ) {
            protectedVisible.add(i);
          }
        }
        const extraPool = visibleIndices
          .filter(i => !baseSet.has(i) && !protectedVisible.has(i))
          .sort((a, b) => {
            const va = stageB.byIndex.get(a);
            const vb = stageB.byIndex.get(b);
            if ((va?.V ?? 0) !== (vb?.V ?? 0)) return (va?.V ?? 0) - (vb?.V ?? 0);
            if ((va?.bestScoringRowScore ?? 0) !== (vb?.bestScoringRowScore ?? 0)) {
              return (va?.bestScoringRowScore ?? 0) - (vb?.bestScoringRowScore ?? 0);
            }
            if ((va?.baseChips ?? 0) !== (vb?.baseChips ?? 0)) return (va?.baseChips ?? 0) - (vb?.baseChips ?? 0);
            return a - b;
          });
        for (const i of extraPool) {
          if (baseSet.size >= limit) break;
          baseSet.add(i);
          paddedCount++;
        }
      }
      const disc = [...baseSet].sort((a, b) => a - b);
      const hiddenMsg = paddedCount > 0
        ? `Cambia ${disc.length} cartas (${hiddenIndices.length} boca abajo y ${paddedCount} prescindible${paddedCount === 1 ? '' : 's'}) para revelar opciones sin gastar manos.`
        : `Cambia ${disc.length} cartas boca abajo para revelar opciones visibles sin gastar manos.`;
      const decision: RoundDecision = {
        schemaVersion: 1,
        action: 'discard',
        cardIndices: disc,
        bestVisiblePlay: toBestVisiblePlay(visibleBest),
        projection: {
          scoreRemaining,
          pace,
          immediateScore: null,
          immediateMargin: null,
          projectedRoundScore: null,
          projectedRoundMargin: null,
          survivalProbability: null,
          samples: 0,
        },
        primaryReason: explainCycleHidden(hiddenMsg, disc),
        secondaryReasons: visibleBest
          ? [explainLimitedInfo(`La mejor jugada visible actual da ${formatPointsEs(visibleBest.score)} frente a cuota ${formatPointsEs(pace)}.`, visibleBest.indices)]
          : [],
        evaluation: 'visible-fallback',
        needsReview: false,
        limitations,
      };
      return {
        decision,
        telemetry: {
          rootEnumerated: rootEnum.selections.length,
          rootRows: rows.length,
          rootEfhiiiCount,
          rootFallbackCount,
          rootBossDisallowedCount,
          stageBEvaluations: 0,
          stageCReevaluations: stageCReevals,
          discardCandidatesEvaluated: discardCandsEval,
          truncated: rootEnum.truncated,
          scoreHandCalls: 0,
          chosenChips: visibleBest?.chips ?? null,
          chosenMult: visibleBest?.mult ?? null,
          chosenMoneyDelta: visibleBest?.moneyDelta ?? null,
          chosenEngine: visibleBest?.engine ?? null,
          reviewReason: null,
        },
      };
    }

    const baseVisible = visibleBest
      ? visibleBest.indices
      : [...visibleIndices].sort((a, b) => (stageB.byIndex.get(b)?.baseChips ?? 0) - (stageB.byIndex.get(a)?.baseChips ?? 0) || a - b);
    const sel = [...new Set([...forced, ...baseVisible, ...hiddenIndices])].slice(0, limit).sort((a, b) => a - b);
    const needsReview = isBoss || valid.handsLeft <= 2;
    const reviewReason = needsReview ? 'Cartas boca abajo en turno crítico sin descartes.' : null;
    const decision: RoundDecision = {
      schemaVersion: 1,
      action: 'play',
      cardIndices: sel,
      bestVisiblePlay: toBestVisiblePlay(visibleBest),
      projection: {
        scoreRemaining,
        pace,
        immediateScore: null,
        immediateMargin: null,
        projectedRoundScore: null,
        projectedRoundMargin: null,
        survivalProbability: null,
        samples: 0,
      },
      primaryReason: explainCycleHidden(
        'Sin descartes ni jugada visible suficiente; arriesga posiciones boca abajo sin asumir identidad.',
        sel,
      ),
      secondaryReasons: [explainLimitedInfo('El puntaje inmediato total queda desconocido al incluir cartas ocultas.', sel)],
      evaluation: 'visible-fallback',
      needsReview,
      limitations,
    };
    return {
      decision,
      telemetry: {
        rootEnumerated: rootEnum.selections.length,
        rootRows: rows.length,
        rootEfhiiiCount,
        rootFallbackCount,
        rootBossDisallowedCount,
        stageBEvaluations: 0,
        stageCReevaluations: stageCReevals,
        discardCandidatesEvaluated: discardCandsEval,
        truncated: rootEnum.truncated,
        scoreHandCalls: 0,
        chosenChips: visibleBest?.chips ?? null,
        chosenMult: visibleBest?.mult ?? null,
        chosenMoneyDelta: visibleBest?.moneyDelta ?? null,
        chosenEngine: visibleBest?.engine ?? null,
        reviewReason,
      },
    };
  };

  // Case 1: No allowed visible plays exist (e.g. Mouth/Eye lock or Psychic with <5 visible cards).
  if (allowedRows.length === 0) {
    if (hiddenIndices.length > 0 && (rootEnum.psychicShortHand || rows.length === 0)) {
      return buildHiddenCycleResult(null, 0, 0);
    }

    const stageC = evaluateDiscardCandidates(valid, rows, null, stageB, scoreRemaining);
    for (const note of stageC.limitedCoverageNotes) limitations.push(note);
    const fallbackIndices = stageC.bestCandidate?.indices
      ?? [...new Set([...valid.blind.forcedIndices, ...visibleIndices])].slice(0, limit).sort((a, b) => a - b);
    const action: 'discard' | 'play' = canDiscard(valid) ? 'discard' : 'play';
    const lastHandBlocked = action === 'play' && valid.handsLeft <= 1;
    const lockLabel = valid.blind.mouthLock ? HAND_LABEL_ES[valid.blind.mouthLock] : 'una categoría permitida';
    const msg = lastHandBlocked
      ? `Sin descartes ni jugada visible válida para el jefe (${lockLabel}) en la última mano.`
      : `Ninguna mano visible cumple la restricción del jefe (${lockLabel}); ${action === 'discard' ? 'descarta' : 'juega sin puntuar'} para buscarla.`;
    const decision: RoundDecision = {
      schemaVersion: 1,
      action,
      cardIndices: [...fallbackIndices],
      bestVisiblePlay: null,
      projection: {
        scoreRemaining,
        pace,
        immediateScore: action === 'play' ? 0 : null,
        immediateMargin: action === 'play' ? -scoreRemaining : null,
        projectedRoundScore: null,
        projectedRoundMargin: null,
        survivalProbability: null,
        samples: 0,
      },
      primaryReason: explainBossRestriction(msg, fallbackIndices),
      secondaryReasons: [],
      evaluation: evaluationMode,
      needsReview: lastHandBlocked || (boss === 'the_mouth' && valid.handsUsed > 0 && valid.blind.mouthLock === null),
      limitations,
    };
    return {
      decision,
      telemetry: {
        rootEnumerated: rootEnum.selections.length,
        rootRows: rows.length,
        rootEfhiiiCount,
        rootFallbackCount,
        rootBossDisallowedCount,
        stageBEvaluations: 0,
        stageCReevaluations: stageC.reevaluations,
        discardCandidatesEvaluated: stageC.candidates.length,
        truncated: rootEnum.truncated,
        scoreHandCalls: 0,
        chosenChips: 0,
        chosenMult: 0,
        chosenMoneyDelta: 0,
        chosenEngine: 'boss-disallowed',
        reviewReason: lastHandBlocked ? 'La última mano no puede cumplir la restricción del jefe.' : null,
      },
    };
  }

function mostPlayedHandIds(input: RoundInput): ReadonlySet<HandId> {
  let maxPlayed = 0;
  for (const stat of Object.values(input.hands)) {
    if (stat && stat.playedRun > maxPlayed) maxPlayed = stat.playedRun;
  }
  const set = new Set<HandId>();
  if (maxPlayed <= 0) return set;
  for (const [id, stat] of Object.entries(input.hands) as [HandId, { playedRun: number }][]) {
    if (stat.playedRun === maxPlayed) set.add(id);
  }
  return set;
}

function getObeliskMaxPlayedAndNextMult(input: RoundInput): {
  readonly maxPlayed: number;
  readonly obeliskNextMult: number;
} {
  let maxPlayed = 0;
  for (const stat of Object.values(input.hands)) {
    if (stat && stat.playedRun > maxPlayed) maxPlayed = stat.playedRun;
  }
  let obeliskNextMult = 1;
  const known = effectiveKnownJokers(input);
  for (const j of known) {
    if (j.catalogId === 'obelisk' && !j.debuffed) {
      const x100 = typeof j.counters.x100 === 'number' ? j.counters.x100 : 100;
      obeliskNextMult *= (x100 + 20) / 100;
    }
  }
  return { maxPlayed, obeliskNextMult };
}

function hasActiveObelisk(input: RoundInput, active: ReadonlySet<string>): boolean {
  if (!active.has('obelisk')) return false;
  const known = effectiveKnownJokers(input);
  for (const j of known) {
    if (j.catalogId === 'obelisk' && !j.debuffed) {
      const x100 = typeof j.counters.x100 === 'number' ? j.counters.x100 : 100;
      if (x100 > 100) return true;
    }
  }
  // Even at X1.0, once a primary hand has >= 2 plays, avoid resetting the Obelisk streak if a safe alternative exists.
  return Object.values(input.hands).some(h => h && h.playedRun >= 2);
}

/** POL-01: Strictly safe, H1-clean farming discard when we already hold a guaranteed finish or on-pace play.
 * Never discards any card used by `targetPlay`, never hurts Green Joker / Ramen / Delayed Gratification,
 * and re-verifies with `createRoundScorer` that `targetPlay` still meets `minRequiredScore` after the discard. */
function selectSafeFarmingDiscard(
  input: RoundInput,
  targetPlay: ScoredPlayRow,
  stageB: StageBAnalysis,
  active: ReadonlySet<string>,
  minRequiredScore: number,
  hiddenIndices: readonly number[],
  limit: number,
): { readonly indices: readonly number[]; readonly label: string } | null {
  if (!canDiscard(input)) return null;
  if (hiddenIndices.length > 0) return null;
  if (input.blind.bossId === 'the_hook') return null;
  if (input.blind.forcedIndices.length > 0 || input.blind.bossId === 'cerulean_bell') return null;
  if (active.has('green_joker') || active.has('ramen') || active.has('delayed_grat')) return null;

  const known = effectiveKnownJokers(input);
  const hasSmeared = active.has('smeared');
  const tradingActive = active.has('trading') && input.discardsUsed === 0;
  const mailRanks = new Set<string>();
  const castleSuits = new Set<import('./contract.ts').Suit>();
  for (const j of known) {
    if (j.debuffed) continue;
    if (j.catalogId === 'mail' && j.targetRank !== null) mailRanks.add(j.targetRank);
    if (j.catalogId === 'castle' && j.targetSuit !== null) castleSuits.add(j.targetSuit);
  }
  const canFarmPurple = input.freeConsumableSlots > 0;
  if (!tradingActive && mailRanks.size === 0 && castleSuits.size === 0 && !canFarmPurple) return null;

  const targetSet = new Set<number>(targetPlay.indices);
  const isExpendableForFarm = (idx: number, allowPurple = false): boolean => {
    if (targetSet.has(idx)) return false;
    const hc = input.hand[idx];
    if (!hc || hc.visibility !== 'visible') return false;
    if (allowPurple && !hc.debuffed && hc.card.seal === 'purple') return true;
    const cv = stageB.byIndex.get(idx);
    if (!cv) return false;
    if (cv.protectFromPlainFiller || cv.endOfRoundResource || cv.heldTriggerActive || cv.heldEconTrigger) return false;
    if (hc.card.seal !== 'none' || hc.card.edition !== 'base') return false;
    if (hc.card.enhancement === 'steel' || hc.card.enhancement === 'gold' || hc.card.enhancement === 'glass') return false;
    return true;
  };

  const candidates: { readonly indices: number[]; readonly label: string }[] = [];

  // 1. Trading Card (first discard of round, exact 1 card -> +$3 + deck thinning).
  if (tradingActive) {
    const plainList: { idx: number; score: number }[] = [];
    for (let i = 0; i < input.hand.length; i++) {
      if (!isExpendableForFarm(i, false)) continue;
      const hc = input.hand[i]!;
      if (hc.visibility !== 'visible') continue;
      if (hc.card.enhancement !== 'none') continue;
      const cv = stageB.byIndex.get(i);
      plainList.push({ idx: i, score: (cv?.modifierTier ?? 0) * 100 + (cv?.baseChips ?? 0) });
    }
    plainList.sort((a, b) => a.score - b.score || a.idx - b.idx);
    if (plainList.length > 0) {
      candidates.push({ indices: [plainList[0]!.idx], label: 'Trading Card (+$3 y adelgaza mazo)' });
    }
  }

  // 2. Mail-In Rebate (+$5 per matching rank discarded).
  if (mailRanks.size > 0) {
    const mailIdx: number[] = [];
    for (let i = 0; i < input.hand.length; i++) {
      if (!isExpendableForFarm(i, true)) continue;
      const hc = input.hand[i]!;
      if (hc.visibility === 'visible' && !hc.debuffed && hc.card.enhancement !== 'stone' && mailRanks.has(hc.card.rank)) {
        mailIdx.push(i);
      }
    }
    if (mailIdx.length > 0) {
      candidates.push({ indices: mailIdx.slice(0, limit), label: `Mail-In Rebate (+$${5 * Math.min(limit, mailIdx.length)})` });
    }
  }

  // 3. Purple Seal (free Tarot with open consumable slot).
  if (canFarmPurple) {
    const purpleIdx: number[] = [];
    for (let i = 0; i < input.hand.length; i++) {
      if (targetSet.has(i)) continue;
      const hc = input.hand[i];
      if (hc?.visibility === 'visible' && !hc.debuffed && hc.card.seal === 'purple') {
        purpleIdx.push(i);
      }
    }
    if (purpleIdx.length > 0) {
      const cap = Math.min(limit, Math.max(1, input.freeConsumableSlots));
      candidates.push({ indices: purpleIdx.slice(0, cap), label: 'Sello Púrpura (Tarot gratis)' });
    }
  }

  // 4. Castle (+3 chips per matching suit discarded).
  if (castleSuits.size > 0 && (input.drawBelief.drawCount ?? 0) > 0) {
    const castleIdx: number[] = [];
    for (let i = 0; i < input.hand.length; i++) {
      if (!isExpendableForFarm(i, true)) continue;
      const hc = input.hand[i]!;
      if (hc.visibility === 'visible' && !hc.debuffed) {
        for (const s of castleSuits) {
          if (matchesSuit(hc.card, s, hasSmeared, hc.debuffed)) {
            castleIdx.push(i);
            break;
          }
        }
      }
    }
    if (castleIdx.length > 0) {
      candidates.push({ indices: castleIdx.slice(0, limit), label: `Castle (+${3 * Math.min(limit, castleIdx.length)} fichas)` });
    }
  }

  for (const cand of candidates) {
    const transition = projectDiscardTransition(input, cand.indices);
    if (transition.delta.permanentLossRank > 0) continue;
    const discardSet = new Set<number>(cand.indices);
    const indexMap = new Map<number, number>();
    let nextPos = 0;
    for (let orig = 0; orig < input.hand.length; orig++) {
      if (discardSet.has(orig)) continue;
      indexMap.set(orig, nextPos++);
    }
    const mappedPlay = targetPlay.indices
      .map(i => indexMap.get(i))
      .filter((x): x is number => x !== undefined);
    if (mappedPlay.length !== targetPlay.indices.length) continue;

    const nextScorer = createRoundScorer(transition.nextInput);
    const hiddenPad = transition.unknownWholeHandSensitive ? transition.delta.drawnCount : 0;
    const reRow = nextScorer.evaluateSelection(mappedPlay, 0, { hiddenHeldPad: hiddenPad });
    if (!reRow || !reRow.allowed) continue;
    // Also reject if unknown whole-hand sensitivity (Blackboard / Raised Fist) could break the preserved finish.
    if (transition.unknownWholeHandSensitive && reRow.score < minRequiredScore) continue;
    if (reRow.score >= minRequiredScore) {
      return cand;
    }
  }
  return null;
}

  // Stage C Step 1: Guaranteed finish (`exact` or `floor` covering `scoreRemaining`).
  const hasSpace = active.has('space');
  const hasRideTheBus = active.has('ride_the_bus') && !active.has('pareidolia');
  const obeliskGuard = hasActiveObelisk(valid, active);
  const obeliskMostPlayed = obeliskGuard ? mostPlayedHandIds(valid) : new Set<HandId>();
  const { maxPlayed: obeliskMaxPlayed, obeliskNextMult } = obeliskGuard
    ? getObeliskMaxPlayedAndNextMult(valid)
    : { maxPlayed: 0, obeliskNextMult: 1 };
  const safePlaysBeforeTie = (handId: HandId): number =>
    Math.max(0, obeliskMaxPlayed - (valid.hands[handId]?.playedRun ?? 0));
  const projectObeliskRoundScore = (r: ScoredPlayRow): number => {
    const safePlays = safePlaysBeforeTie(r.handId);
    const scaledHands = Math.min(valid.handsLeft, safePlays);
    const resetHands = Math.max(0, valid.handsLeft - scaledHands);
    const postResetPerHand = obeliskNextMult > 1 ? Math.floor(r.score / obeliskNextMult) : r.score;
    return scaledHands * r.score + resetHands * postResetPerHand;
  };
  const hasSquare = active.has('square') && boss !== 'the_tooth' && !active.has('half_joker');
  const hasVampire = active.has('vampire');
  const hasCashScaler = active.has('bull') || active.has('bootstraps');
  const oxTargetHand = resolveOxTargetHand(valid);
  const oxGuardActive = oxTargetHand !== null
    && (valid.money >= 15 || (hasCashScaler && valid.money >= 5));
  const oxHighBankroll = oxGuardActive
    && valid.handsLeft >= 2
    && (valid.money >= 25 || (hasCashScaler && valid.money >= 15));
  const reachableNonOxPace = oxGuardActive && oxTargetHand !== null
    ? (['high_card', 'pair', 'two_pair', 'three_kind', 'straight', 'flush', 'full_house', 'four_kind'] as const)
        .some(h => h !== oxTargetHand && estimateTargetHandScore(valid, h) >= pace)
    : false;
  const hasSafeNonOxPlayOnPace = oxHighBankroll && allowedRows.some(r =>
    r.handId !== oxTargetHand
    && r.score * valid.handsLeft >= scoreRemaining
    && (!hasRideTheBus || !r.triggersFace)
    && (!obeliskGuard || !obeliskMostPlayed.has(r.handId)),
  );
  const canSafelyDeferOxFinish = oxHighBankroll
    && (hasSafeNonOxPlayOnPace || (canDiscard(valid) && valid.discardsLeft >= 2 && reachableNonOxPace));

  const guaranteedFinishes = allowedRows
    .filter(r => (r.scoreKind === 'exact' || r.scoreKind === 'floor') && r.score >= scoreRemaining)
    .sort((a, b) => {
      // POL-01: Never reset Ride the Bus or Obelisk on a guaranteed finish when a safe finish exists.
      if (hasRideTheBus && a.triggersFace !== b.triggersFace) return a.triggersFace ? 1 : -1;
      if (obeliskGuard) {
        const ra = obeliskMostPlayed.has(a.handId) ? 1 : 0;
        const rb = obeliskMostPlayed.has(b.handId) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        if (ra === 0 && rb === 0) {
          const ta = safePlaysBeforeTie(a.handId) <= 1 ? 1 : 0;
          const tb = safePlaysBeforeTie(b.handId) <= 1 ? 1 : 0;
          if (ta !== tb) return ta - tb;
        }
      }
      if (oxGuardActive) {
        const oa = a.handId === oxTargetHand ? 1 : 0;
        const ob = b.handId === oxTargetHand ? 1 : 0;
        if (oa !== ob) return oa - ob;
      }
      if (b.heldBlueSeals !== a.heldBlueSeals) return b.heldBlueSeals - a.heldBlueSeals;
      if (b.heldGoldCards !== a.heldGoldCards) return b.heldGoldCards - a.heldGoldCards;
      if (a.playedGlass !== b.playedGlass) return a.playedGlass - b.playedGlass;
      if (b.moneyDelta !== a.moneyDelta) return b.moneyDelta - a.moneyDelta;
      if (hasVampire && b.scoredEnhancedCount !== a.scoredEnhancedCount) return b.scoredEnhancedCount - a.scoredEnhancedCount;
      if (hasSquare && a.triggersSquare !== b.triggersSquare) return a.triggersSquare ? -1 : 1;
      const spaceA = hasSpace ? valid.hands[a.handId].playedRun : 0;
      const spaceB = hasSpace ? valid.hands[b.handId].playedRun : 0;
      if (spaceB !== spaceA) return spaceB - spaceA;
      if (a.indices.length !== b.indices.length) return a.indices.length - b.indices.length;
      if (b.score !== a.score) return b.score - a.score;
      return compareIndexArrays(a.indices, b.indices);
    });

  const guaranteed = guaranteedFinishes[0] ?? null;
  if (guaranteed && !(guaranteed.handId === oxTargetHand && canSafelyDeferOxFinish)) {
    // POL-01: Take strictly safe, non-destructive farming discard (Trading Card / Mail / Purple Seal / Castle)
    // before closing out the blind when our guaranteed finish remains 100% preserved.
    const farmDiscard = selectSafeFarmingDiscard(valid, guaranteed, stageB, active, scoreRemaining, hiddenIndices, limit);
    if (farmDiscard) {
      const primary = explainDiscardResourceSaved(
        `Granjeo seguro antes del cierre (${farmDiscard.label}): conserva mano ganadora garantizada (${formatPointsEs(guaranteed.score)} >= ${formatPointsEs(scoreRemaining)}).`,
        farmDiscard.indices,
        activeResourceJokerIndices(valid),
      );
      const decision: RoundDecision = {
        schemaVersion: 1,
        action: 'discard',
        cardIndices: [...farmDiscard.indices],
        bestVisiblePlay: toBestVisiblePlay(guaranteed),
        projection: {
          scoreRemaining,
          pace,
          immediateScore: null,
          immediateMargin: null,
          projectedRoundScore: null,
          projectedRoundMargin: null,
          survivalProbability: null,
          samples: 0,
        },
        primaryReason: primary,
        secondaryReasons: [],
        evaluation: evaluationMode,
        needsReview: false,
        limitations,
      };
      return {
        decision,
        telemetry: {
          rootEnumerated: rootEnum.selections.length,
          rootRows: rows.length,
          rootEfhiiiCount,
          rootFallbackCount,
          rootBossDisallowedCount,
          stageBEvaluations: 0,
          stageCReevaluations: 1,
          discardCandidatesEvaluated: 1,
          truncated: rootEnum.truncated,
          scoreHandCalls: 0,
          chosenChips: guaranteed.chips,
          chosenMult: guaranteed.mult,
          chosenMoneyDelta: guaranteed.moneyDelta,
          chosenEngine: guaranteed.engine,
          reviewReason: null,
        },
      };
    }
    const jokerCredits = scoringCreditJokerIndices(guaranteed, stageB);
    const secondary: RoundReason[] = [];
    if (guaranteed.heldBlueSeals > 0 || guaranteed.heldGoldCards > 0) {
      secondary.push(explainHeldTriggerPreserved(
        `Retiene al cerrar ${guaranteed.heldBlueSeals} sello(s) azul(es) y ${guaranteed.heldGoldCards} carta(s) de oro.`,
        guaranteed.heldVisibleIndices.filter(i => {
          const hc = valid.hand[i];
          return hc?.visibility === 'visible' && !hc.debuffed && (hc.card.seal === 'blue' || hc.card.enhancement === 'gold');
        }),
        [],
      ));
    }
    const decision: RoundDecision = {
      schemaVersion: 1,
      action: 'play',
      cardIndices: [...guaranteed.indices],
      bestVisiblePlay: toBestVisiblePlay(guaranteed),
      projection: {
        scoreRemaining,
        pace,
        immediateScore: guaranteed.score,
        immediateMargin: guaranteed.score - scoreRemaining,
        projectedRoundScore: null,
        projectedRoundMargin: null,
        survivalProbability: null,
        samples: 0,
      },
      primaryReason: explainGuaranteedFinish(
        guaranteed.handId,
        guaranteed.score,
        scoreRemaining,
        guaranteed.indices,
        jokerCredits,
      ),
      secondaryReasons: secondary,
      evaluation: evaluationMode,
      needsReview: false,
      limitations,
    };
    return {
      decision,
      telemetry: {
        rootEnumerated: rootEnum.selections.length,
        rootRows: rows.length,
        rootEfhiiiCount,
        rootFallbackCount,
        rootBossDisallowedCount,
        stageBEvaluations: 0,
        stageCReevaluations: 0,
        discardCandidatesEvaluated: 0,
        truncated: rootEnum.truncated,
        scoreHandCalls: 0,
        chosenChips: guaranteed.chips,
        chosenMult: guaranteed.mult,
        chosenMoneyDelta: guaranteed.moneyDelta,
        chosenEngine: guaranteed.engine,
        reviewReason: null,
      },
    };
  }

  // Stage C Step 2: Best visible play ranking with non-destructive Stage B filler protection.
  const faceDownBoss = hiddenIndices.length > 0 || boss === 'the_fish' || boss === 'the_mark';
  const allowPlainFiller = !faceDownBoss
    && boss !== 'the_tooth'
    && valid.discardsLeft === 0
    && valid.handsLeft > 1
    && !active.has('half_joker');

  const fillerStatsCache = new Map<number, PlayFillerStats>();
  const getFillerStats = (r: ScoredPlayRow): PlayFillerStats => {
    let cached = fillerStatsCache.get(r.rowIndex);
    if (!cached) {
      cached = computePlayFillerStats(r, valid, stageB);
      fillerStatsCache.set(r.rowIndex, cached);
    }
    return cached;
  };

  const rankedPlays = [...allowedRows].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const la = getFillerStats(a);
    const lb = getFillerStats(b);
    if (la.breaksHalf !== lb.breaksHalf) return la.breaksHalf - lb.breaksHalf;
    if (la.wastedValuable !== lb.wastedValuable) return la.wastedValuable - lb.wastedValuable;
    if (lb.heldValuable !== la.heldValuable) return lb.heldValuable - la.heldValuable;
    if (la.wastedActiveScoring !== lb.wastedActiveScoring) return la.wastedActiveScoring - lb.wastedActiveScoring;
    if (la.wastedNonPlain !== lb.wastedNonPlain) return la.wastedNonPlain - lb.wastedNonPlain;
    if (b.moneyDelta !== a.moneyDelta) return b.moneyDelta - a.moneyDelta;
    if (allowPlainFiller && a.score < scoreRemaining) {
      if (lb.plainExpendableFiller !== la.plainExpendableFiller) {
        return lb.plainExpendableFiller - la.plainExpendableFiller;
      }
      if (la.plainExpendableFillerRankSum !== lb.plainExpendableFillerRankSum) {
        return la.plainExpendableFillerRankSum - lb.plainExpendableFillerRankSum;
      }
    }
    if (a.indices.length !== b.indices.length) return a.indices.length - b.indices.length;
    return compareIndexArrays(a.indices, b.indices);
  });

  // Also check if an estimate row already reaches scoreRemaining (e.g. Amber Acorn / The Flint / hidden hand):
  // never emit GUARANTEED_FINISH for estimate, and NEVER sacrifice raw score for fewer cards or minor utility
  // when the finish is uncertain (`scoreKind === 'estimate'`). Fewer-card / utility-first tie-breaks stay
  // strictly reserved for confirmed `exact`/`floor` finishes in `guaranteedFinishes`.
  const estimatedFinishes = rankedPlays
    .filter(r => r.score >= scoreRemaining)
    .sort((a, b) => {
      if (hasRideTheBus && a.triggersFace !== b.triggersFace) return a.triggersFace ? 1 : -1;
      if (obeliskGuard) {
        const ra = obeliskMostPlayed.has(a.handId) ? 1 : 0;
        const rb = obeliskMostPlayed.has(b.handId) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        if (ra === 0 && rb === 0) {
          const ta = safePlaysBeforeTie(a.handId) <= 1 ? 1 : 0;
          const tb = safePlaysBeforeTie(b.handId) <= 1 ? 1 : 0;
          if (ta !== tb) return ta - tb;
        }
      }
      if (oxGuardActive) {
        const oa = a.handId === oxTargetHand ? 1 : 0;
        const ob = b.handId === oxTargetHand ? 1 : 0;
        if (oa !== ob) return oa - ob;
      }
      if (b.score !== a.score) return b.score - a.score;
      if (b.heldBlueSeals !== a.heldBlueSeals) return b.heldBlueSeals - a.heldBlueSeals;
      if (b.heldGoldCards !== a.heldGoldCards) return b.heldGoldCards - a.heldGoldCards;
      if (a.playedGlass !== b.playedGlass) return a.playedGlass - b.playedGlass;
      if (b.moneyDelta !== a.moneyDelta) return b.moneyDelta - a.moneyDelta;
      if (hasVampire && b.scoredEnhancedCount !== a.scoredEnhancedCount) return b.scoredEnhancedCount - a.scoredEnhancedCount;
      if (hasSquare && a.triggersSquare !== b.triggersSquare) return a.triggersSquare ? -1 : 1;
      if (a.indices.length !== b.indices.length) return a.indices.length - b.indices.length;
      return compareIndexArrays(a.indices, b.indices);
    });

  const rawEstimatedFinish = estimatedFinishes[0] ?? null;
  const estimatedFinish = (rawEstimatedFinish && rawEstimatedFinish.handId === oxTargetHand && canSafelyDeferOxFinish)
    ? null
    : rawEstimatedFinish;
  const isFragileMouthHighCardRow = (row: ScoredPlayRow): boolean => {
    if (row.handId !== 'high_card' || row.score >= scoreRemaining) return false;
    const rep = scoreMouthHighCardRepeatable(valid, row.indices);
    return row.score + (valid.handsLeft - 1) * rep < scoreRemaining;
  };
  const mouthPool = (boss === 'the_mouth' && valid.handsUsed === 0 && !estimatedFinish)
    ? mouthOpeningPool(rankedPlays, pace, isFragileMouthHighCardRow)
    : rankedPlays;
  const mouthBest = mouthPool[0] ?? rankedPlays[0]!;
  const bestNonFace = (!estimatedFinish && hasRideTheBus)
    ? mouthPool.find(r => !r.triggersFace && (r.score * valid.handsLeft >= scoreRemaining || r.score >= mouthBest.score * 0.65)) ?? null
    : null;
  const baseChosen = estimatedFinish ?? bestNonFace ?? mouthBest;
  // POL-01 + H3-LOG-03: Obelisk protection with honest runway projection and tie-max guard.
  const isViableNonObeliskReset = (r: ScoredPlayRow): boolean => {
    if (obeliskMostPlayed.has(r.handId)) return false;
    if (hasRideTheBus && r.triggersFace) return false;
    const obeliskProj = projectObeliskRoundScore(r);
    if (obeliskProj >= scoreRemaining) return true;
    if (r.score < baseChosen.score * 0.65) return false;
    // Do not tie maxPlayed on a sub-pace play when discarding isn't available (or <=2 hands left)
    // and baseChosen already covers pace even after resetting Obelisk.
    const tiesMax = safePlaysBeforeTie(r.handId) <= 1;
    if (tiesMax && baseChosen.score >= pace && (valid.discardsLeft === 0 || valid.handsLeft <= 2)) {
      return false;
    }
    return true;
  };
  const obeliskSafeCandidates = (!estimatedFinish && obeliskGuard && obeliskMostPlayed.has(baseChosen.handId))
    ? mouthPool.filter(isViableNonObeliskReset)
    : [];
  // Prefer a candidate that stays on projected pace without tying maxPlayed, then highest score.
  const bestNonObeliskReset = obeliskSafeCandidates.find(r =>
    projectObeliskRoundScore(r) >= scoreRemaining && safePlaysBeforeTie(r.handId) > 1,
  ) ?? obeliskSafeCandidates[0] ?? null;
  let chosen = bestNonObeliskReset ?? baseChosen;
  // LOG-01 Level 2: The Ox protection — prefer any non-Ox play on pace over wiping bankroll.
  const bestNonOx = (!estimatedFinish && oxGuardActive && chosen.handId === oxTargetHand)
    ? mouthPool.find(r =>
        r.handId !== oxTargetHand
        && (!hasRideTheBus || !r.triggersFace)
        && (!obeliskGuard || !obeliskMostPlayed.has(r.handId))
        && r.score * valid.handsLeft >= scoreRemaining)
      ?? mouthPool.find(r => r.handId !== oxTargetHand && r.score * valid.handsLeft >= scoreRemaining)
      ?? null
    : null;
  if (bestNonOx) chosen = bestNonOx;

  // POL-01: Safe farming upgrade while on pace (Square Joker 4-card play, Vampire enhanced scoring cards).
  if (!estimatedFinish && chosen.score * valid.handsLeft >= scoreRemaining) {
    const safeFarmPred = (r: ScoredPlayRow): boolean =>
      r.score * valid.handsLeft >= scoreRemaining
      && r.score >= chosen.score * 0.85
      && (!hasRideTheBus || !r.triggersFace)
      && (!obeliskGuard || !obeliskMostPlayed.has(r.handId))
      && (!oxGuardActive || r.handId !== oxTargetHand)
      && r.heldBlueSeals >= chosen.heldBlueSeals
      && r.heldGoldCards >= chosen.heldGoldCards
      && r.playedGlass <= chosen.playedGlass
      && getFillerStats(r).wastedValuable <= getFillerStats(chosen).wastedValuable;
    if (hasVampire) {
      const bestVamp = mouthPool
        .filter(r => r.scoredEnhancedCount > chosen.scoredEnhancedCount && safeFarmPred(r))
        .sort((a, b) => (b.scoredEnhancedCount - a.scoredEnhancedCount) || (b.score - a.score))[0];
      if (bestVamp) chosen = bestVamp;
    }
    if (hasSquare && !chosen.triggersSquare && valid.handsLeft >= 2) {
      const bestSq = mouthPool
        .filter(r => r.triggersSquare && safeFarmPred(r) && (!hasVampire || r.scoredEnhancedCount >= chosen.scoredEnhancedCount))
        .sort((a, b) => b.score - a.score)[0];
      if (bestSq) chosen = bestSq;
    }
  }

  // Stage C Step 3: Exact pace check (NO weak < need * 0.65 branch!).
  // On The Mouth opening (handsUsed === 0), project realistic H-hand score accounting for
  // repeat Card Sharp / Acrobat / Dusk and one-shot/decaying Glass, Ice Cream, Popcorn, Blue Joker.
  const isMouthOpening = boss === 'the_mouth' && valid.handsUsed === 0 && !estimatedFinish;
  const mouthHighCardRepeatable = (
    isMouthOpening
    && chosen.handId === 'high_card'
    && chosen.score < scoreRemaining
  )
    ? scoreMouthHighCardRepeatable(valid, chosen.indices)
    : null;
  const mouthProjectedRoundScore = isMouthOpening
    ? projectMouthOpeningRoundScore(valid, chosen, mouthHighCardRepeatable)
    : null;
  const mouthOpeningUnderPace = mouthProjectedRoundScore !== null && mouthProjectedRoundScore < scoreRemaining;
  const isFragileMouthHighCard = mouthHighCardRepeatable !== null && mouthOpeningUnderPace;
  const onPace = isMouthOpening
    ? !mouthOpeningUnderPace
    : (chosen.score * valid.handsLeft >= scoreRemaining);
  const oxDiscardProtect = oxHighBankroll
    && onPace
    && !estimatedFinish
    && chosen.handId === oxTargetHand
    && canDiscard(valid)
    && reachableNonOxPace;
  const bestNonOxPlay = oxDiscardProtect
    ? (mouthPool.find(r => r.handId !== oxTargetHand) ?? null)
    : null;
  const unknownMouthLock = boss === 'the_mouth' && valid.handsUsed > 0 && valid.blind.mouthLock === null;

  // Hidden cards in hand when under pace -> discard hidden cards (never mix useful visible cards) or risk on last hand / high_card.
  if (hiddenIndices.length > 0 && !onPace) {
    if (canDiscard(valid)) {
      return buildHiddenCycleResult(chosen, 0, 0);
    }
    if (chosen.indices.length < limit && (valid.handsLeft === 1 || chosen.handId === 'high_card')) {
      return buildHiddenCycleResult(chosen, 0, 0);
    }
  }

  const buildPlayDecision = (
    primary: RoundReason,
    secondary: readonly RoundReason[],
    stageCReevals: number,
    discardCandsEval: number,
  ): { decision: RoundDecision; telemetry: RoundEngineTelemetry } => {
    const lethalFallback = evaluationMode === 'visible-fallback'
      && chosen.score < scoreRemaining
      && (valid.handsLeft === 1 || (isBoss && valid.ante >= 6 && valid.handsLeft <= 2));
    const needsReview = unknownMouthLock || lethalFallback;
    const reviewReason = unknownMouthLock
      ? 'No consta qué tipo de mano fijó La Boca.'
      : lethalFallback
        ? `Riesgo letal con evaluación visible de respaldo (H=${valid.handsLeft}, best=${chosen.score} < need=${scoreRemaining}).`
        : null;
    const decision: RoundDecision = {
      schemaVersion: 1,
      action: 'play',
      cardIndices: [...chosen.indices],
      bestVisiblePlay: toBestVisiblePlay(chosen),
      projection: {
        scoreRemaining,
        pace,
        immediateScore: chosen.score,
        immediateMargin: chosen.score - scoreRemaining,
        projectedRoundScore: null,
        projectedRoundMargin: null,
        survivalProbability: null,
        samples: 0,
      },
      primaryReason: primary,
      secondaryReasons: secondary.slice(0, 2),
      evaluation: evaluationMode,
      needsReview,
      limitations,
    };
    return {
      decision,
      telemetry: {
        rootEnumerated: rootEnum.selections.length,
        rootRows: rows.length,
        rootEfhiiiCount,
        rootFallbackCount,
        rootBossDisallowedCount,
        stageBEvaluations: 0,
        stageCReevaluations: stageCReevals,
        discardCandidatesEvaluated: discardCandsEval,
        truncated: rootEnum.truncated,
        scoreHandCalls: 0,
        chosenChips: chosen.chips,
        chosenMult: chosen.mult,
        chosenMoneyDelta: chosen.moneyDelta,
        chosenEngine: chosen.engine,
        reviewReason,
      },
    };
  };

  if (onPace && !oxDiscardProtect) {
    // POL-01: Safe farming discard (Trading Card / Mail-In Rebate / Purple Seal / Castle) when on pace
    // and the preserved play remains cleanly on pace after discarding disjoint expendable cards.
    const farmDiscard = selectSafeFarmingDiscard(valid, chosen, stageB, active, pace, hiddenIndices, limit);
    if (farmDiscard) {
      const primary = explainDiscardResourceSaved(
        `Granjeo seguro en ritmo (${farmDiscard.label}): conserva jugada en cuota (${formatPointsEs(chosen.score)} >= ${formatPointsEs(pace)}).`,
        farmDiscard.indices,
        activeResourceJokerIndices(valid),
      );
      const decision: RoundDecision = {
        schemaVersion: 1,
        action: 'discard',
        cardIndices: [...farmDiscard.indices],
        bestVisiblePlay: toBestVisiblePlay(chosen),
        projection: {
          scoreRemaining,
          pace,
          immediateScore: null,
          immediateMargin: null,
          projectedRoundScore: null,
          projectedRoundMargin: null,
          survivalProbability: null,
          samples: 0,
        },
        primaryReason: primary,
        secondaryReasons: [],
        evaluation: evaluationMode,
        needsReview: false,
        limitations,
      };
      return {
        decision,
        telemetry: {
          rootEnumerated: rootEnum.selections.length,
          rootRows: rows.length,
          rootEfhiiiCount,
          rootFallbackCount,
          rootBossDisallowedCount,
          stageBEvaluations: 0,
          stageCReevaluations: 1,
          discardCandidatesEvaluated: 1,
          truncated: rootEnum.truncated,
          scoreHandCalls: 0,
          chosenChips: chosen.chips,
          chosenMult: chosen.mult,
          chosenMoneyDelta: chosen.moneyDelta,
          chosenEngine: chosen.engine,
          reviewReason: null,
        },
      };
    }
    const jokerCredits = scoringCreditJokerIndices(chosen, stageB);
    const primary = explainOnPace(chosen.handId, chosen.score, pace, chosen.indices, jokerCredits);
    const secondary: RoundReason[] = [];
    if (canDiscard(valid)) {
      const resSec = buildResourcePreservedSecondary(valid, Math.min(limit, Math.max(1, valid.hand.length - chosen.scoringIndices.length)));
      if (resSec) secondary.push(resSec);
    }
    if (chosen.score >= scoreRemaining && chosen.scoreKind === 'estimate' && secondary.length < 2) {
      secondary.push(explainLimitedInfo(
        'La estimación cubre el objetivo, pero no se presenta como cierre garantizado por falta de cobertura exacta.',
        chosen.indices,
      ));
    }
    return buildPlayDecision(primary, secondary, 0, 0);
  }

  // Under pace with zero legal discards or zero available draws -> play best visible legal option.
  const maxPossibleDraw = effectiveDrawCount(valid, Math.min(limit, valid.hand.length));
  if (!canDiscard(valid) || maxPossibleDraw <= 0) {
    const jokerCredits = scoringCreditJokerIndices(chosen, stageB);
    const primary = valid.handsLeft === 1
      ? explainLastHandRisk(
          `Última mano sin descartes útiles. Juega ${HAND_LABEL_ES[chosen.handId]} (${formatPointsEs(chosen.score)} frente a ${formatPointsEs(scoreRemaining)}).`,
          chosen.indices,
          jokerCredits,
        )
      : explainScoringCorePreserved(
          `Sin descartes disponibles. Juega ${HAND_LABEL_ES[chosen.handId]} por ${formatPointsEs(chosen.score)} puntos (cuota ${formatPointsEs(pace)}).`,
          chosen.indices,
          jokerCredits,
        );
    const secondary: RoundReason[] = [];
    if (maxPossibleDraw <= 0 && canDiscard(valid)) {
      secondary.push(explainLimitedInfo('No quedan cartas robables en el mazo para mejorar mediante descarte.'));
    }
    return buildPlayDecision(primary, secondary, 0, 0);
  }

  // Stage C Step 4: Under pace (or Mouth opening under projected pace / Ox bankroll protect) & legal discards exist -> evaluate up to 15 candidates deterministically.
  const stageC = evaluateDiscardCandidates(
    valid,
    rows,
    oxDiscardProtect ? bestNonOxPlay : chosen,
    stageB,
    scoreRemaining,
    isFragileMouthHighCard
      ? { effectiveBaselineScore: mouthHighCardRepeatable!, mouthFragileHighCardOpening: true, mouthOpeningUnderPace: true }
      : mouthOpeningUnderPace
        ? { mouthOpeningUnderPace: true }
        : oxDiscardProtect
          ? { effectiveBaselineScore: bestNonOxPlay?.score ?? 0, oxAvoidanceTarget: oxTargetHand }
          : undefined,
  );
  for (const note of stageC.limitedCoverageNotes) limitations.push(note);
  const bestCand = stageC.bestCandidate;

  const isLastHand = valid.handsLeft === 1;
  // EXP6A-BUG-01: On a confirmed `exact` losing last hand (`H === 1`, `score < scoreRemaining`),
  // playing guarantees 100% GAME_OVER, so preserving permanent scalers (Ramen/Green/Blue) or
  // special cards for a non-existent next round has zero value. Keep `estimate` hands guarded
  // (e.g. Amber Acorn in BUG-05) so uncertain hands never trigger suicidal discards.
  const exactLethalLoss = isLastHand && chosen.scoreKind === 'exact' && chosen.score < scoreRemaining;
  // BUG-05: Never discard to destroy permanent scalers (Ramen, Green Joker, Blue Joker) when
  // discarding drops preservedScore AND no reachable standard hand type can even beat `chosen.score`.
  const effectiveChosenScore = oxDiscardProtect ? (bestNonOxPlay?.score ?? 0) : chosen.score;
  const fallbackReachableHands: readonly HandId[] = ['pair', 'two_pair', 'three_kind', 'straight', 'flush', 'full_house', 'four_kind'];
  const reachableTargetHands: readonly HandId[] = (bestCand?.targetHand && bestCand.targetHand !== chosen.handId)
    ? [bestCand.targetHand]
    : (oxDiscardProtect ? fallbackReachableHands.filter(h => h !== oxTargetHand) : fallbackReachableHands);
  const maxReachableTargetScore = bestCand
    ? Math.max(...reachableTargetHands.map(h => estimateTargetHandScore(valid, h)))
    : 0;
  const ramenSafeForMouth = isRamenSafeForMouthDiscard(valid, bestCand ?? null, scoreRemaining);
  const mouthAvoidDeadLock = mouthOpeningUnderPace
    && valid.discardsLeft >= 1
    && bestCand !== null
    && bestCand.targetHand !== null
    && bestCand.targetHand !== chosen.handId
    && bestCand.priority > -0.5
    && ramenSafeForMouth;
  const mouthRamenFloorBlocked = mouthOpeningUnderPace
    && !isLastHand
    && bestCand !== null
    && !ramenSafeForMouth;
  const destructiveDominatedDiscard = !exactLethalLoss
    && !mouthAvoidDeadLock
    && bestCand !== null
    && bestCand.delta.permanentLossRank > 0
    && bestCand.preservedScore < effectiveChosenScore
    && maxReachableTargetScore <= effectiveChosenScore;
  const hasTerminalConditionalUpside = [...active].some(id => TERMINAL_UPSIDE_XMULT_JOKERS.has(id));
  const lastHandDesperationAllowed = bestCand !== null
    && isLastHand
    && chosen.score < scoreRemaining
    && !isFragileMouthHighCard
    && !destructiveDominatedDiscard
    && (
      exactLethalLoss
      || bestCand.delta.permanentLossRank === 0
      || maxReachableTargetScore >= scoreRemaining
      || (bestCand.targetHand !== null
          && (bestCand.targetEstimate ?? estimateTargetHandScore(valid, bestCand.targetHand)) >= scoreRemaining)
      || (chosen.scoreKind === 'exact' && (hasTerminalConditionalUpside || maxReachableTargetScore > chosen.score))
    );
  const shouldDiscard = bestCand !== null
    && bestCand.drawnCount > 0
    && !destructiveDominatedDiscard
    && !mouthRamenFloorBlocked
    && (
      bestCand.priority > 1e-9
      || lastHandDesperationAllowed
      || mouthAvoidDeadLock
    );

  if (shouldDiscard && bestCand) {
    const { primary, secondary } = buildDiscardReasons(valid, chosen, bestCand, stageB, pace, isLastHand);
    const decision: RoundDecision = {
      schemaVersion: 1,
      action: 'discard',
      cardIndices: [...bestCand.indices],
      bestVisiblePlay: toBestVisiblePlay(chosen),
      projection: {
        scoreRemaining,
        pace,
        immediateScore: null,
        immediateMargin: null,
        projectedRoundScore: null,
        projectedRoundMargin: null,
        survivalProbability: null,
        samples: 0,
      },
      primaryReason: primary,
      secondaryReasons: secondary,
      evaluation: evaluationMode,
      needsReview: unknownMouthLock,
      limitations,
    };
    return {
      decision,
      telemetry: {
        rootEnumerated: rootEnum.selections.length,
        rootRows: rows.length,
        rootEfhiiiCount,
        rootFallbackCount,
        rootBossDisallowedCount,
        stageBEvaluations: 0,
        stageCReevaluations: stageC.reevaluations,
        discardCandidatesEvaluated: stageC.candidates.length,
        truncated: rootEnum.truncated,
        scoreHandCalls: 0,
        chosenChips: chosen.chips,
        chosenMult: chosen.mult,
        chosenMoneyDelta: chosen.moneyDelta,
        chosenEngine: chosen.engine,
        reviewReason: unknownMouthLock ? 'No consta qué tipo de mano fijó La Boca.' : null,
      },
    };
  }

  // No discard candidate beat playing (priority <= 0) -> play now preserving resources.
  const jokerCredits = scoringCreditJokerIndices(chosen, stageB);
  const primary = (isFragileMouthHighCard && chosen.score * valid.handsLeft >= scoreRemaining)
    ? explainOnPace(chosen.handId, chosen.score, pace, chosen.indices, jokerCredits)
    : explainDiscardResourceSaved(
        `Juega ${HAND_LABEL_ES[chosen.handId]} (${formatPointsEs(chosen.score)} frente a cuota ${formatPointsEs(pace)}): descartar pierde más valor o recursos de lo que compensa.`,
        chosen.indices,
        jokerCredits.length > 0 ? jokerCredits : activeResourceJokerIndices(valid),
      );
  const secondary: RoundReason[] = [];
  if (isFragileMouthHighCard && chosen.score * valid.handsLeft >= scoreRemaining) {
    secondary.push(explainLimitedInfo(
      `Carta alta depende de disparadores volátiles (base repetible ${formatPointsEs(mouthHighCardRepeatable!)}), pero ningún proyecto viable de descarte superó jugarla en La Boca.`,
      chosen.indices,
    ));
  }
  if (bestCand && secondary.length < 2) {
    const resSec = buildResourcePreservedSecondary(valid, bestCand.indices.length);
    if (resSec) secondary.push(resSec);
  }
  return buildPlayDecision(primary, secondary, stageC.reevaluations, stageC.candidates.length);
}

/** Public pure P1 contract entry point. */
export function recommendRoundAction(input: RoundInput): RoundDecision {
  return recommendRoundActionWithTelemetry(input).decision;
}

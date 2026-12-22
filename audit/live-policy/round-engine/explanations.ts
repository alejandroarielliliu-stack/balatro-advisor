/** Deterministic Spanish explanations built solely from observed numerical evidence and active indices.
 * Never emits internal instance IDs, seeds, timestamps, or uncomputed win probabilities. */
import { HAND_LABEL_ES } from './contract.ts';
import type { HandId, ReasonCode, RoundReason } from './contract.ts';

export function formatPointsEs(n: number): string {
  const rounded = Math.round(n);
  const abs = Math.abs(rounded);
  const s = String(abs);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += '.';
    out += s[i] ?? '';
  }
  return rounded < 0 ? `-${out}` : out;
}

export function makeReason(
  reasonCode: ReasonCode,
  message: string,
  cardIndices: readonly number[] = [],
  jokerIndices: readonly number[] = [],
): RoundReason {
  const uniqueCards = [...new Set(cardIndices)].sort((a, b) => a - b);
  const uniqueJokers = [...new Set(jokerIndices)].sort((a, b) => a - b);
  return {
    reasonCode,
    message,
    cardIndices: uniqueCards,
    jokerIndices: uniqueJokers,
  };
}

export function explainGuaranteedFinish(
  handId: HandId,
  score: number,
  scoreRemaining: number,
  cardIndices: readonly number[],
  jokerIndices: readonly number[],
): RoundReason {
  const name = HAND_LABEL_ES[handId];
  return makeReason(
    'GUARANTEED_FINISH',
    `Juega ${name}. Da ${formatPointsEs(score)} puntos y cubre los ${formatPointsEs(scoreRemaining)} pendientes.`,
    cardIndices,
    jokerIndices,
  );
}

export function explainOnPace(
  handId: HandId,
  score: number,
  pace: number,
  cardIndices: readonly number[],
  jokerIndices: readonly number[],
): RoundReason {
  const name = HAND_LABEL_ES[handId];
  return makeReason(
    'ON_PACE',
    `Juega ${name}. Da ${formatPointsEs(score)} puntos y la cuota es ${formatPointsEs(pace)}.`,
    cardIndices,
    jokerIndices,
  );
}

export function explainDiscardResourceSaved(
  summaryText: string,
  cardIndices: readonly number[],
  jokerIndices: readonly number[],
): RoundReason {
  return makeReason('PRESERVE_DISCARD_RESOURCE', summaryText, cardIndices, jokerIndices);
}

export function explainHeldTriggerPreserved(
  summaryText: string,
  cardIndices: readonly number[],
  jokerIndices: readonly number[],
): RoundReason {
  return makeReason('PRESERVE_HELD_TRIGGER', summaryText, cardIndices, jokerIndices);
}

export function explainScoringCorePreserved(
  summaryText: string,
  cardIndices: readonly number[],
  jokerIndices: readonly number[],
): RoundReason {
  return makeReason('PRESERVE_SCORING_CORE', summaryText, cardIndices, jokerIndices);
}

export function explainFishHandType(
  summaryText: string,
  cardIndices: readonly number[],
  jokerIndices: readonly number[],
): RoundReason {
  return makeReason('FISH_HAND_TYPE', summaryText, cardIndices, jokerIndices);
}

export function explainCycleHidden(
  summaryText: string,
  cardIndices: readonly number[],
  jokerIndices: readonly number[] = [],
): RoundReason {
  return makeReason('CYCLE_HIDDEN', summaryText, cardIndices, jokerIndices);
}

export function explainBossRestriction(
  summaryText: string,
  cardIndices: readonly number[],
  jokerIndices: readonly number[] = [],
): RoundReason {
  return makeReason('BOSS_RESTRICTION', summaryText, cardIndices, jokerIndices);
}

export function explainLastHandRisk(
  summaryText: string,
  cardIndices: readonly number[],
  jokerIndices: readonly number[] = [],
): RoundReason {
  return makeReason('LAST_HAND_RISK', summaryText, cardIndices, jokerIndices);
}

export function explainLimitedInfo(
  summaryText: string,
  cardIndices: readonly number[] = [],
  jokerIndices: readonly number[] = [],
): RoundReason {
  return makeReason('LIMITED_INFORMATION', summaryText, cardIndices, jokerIndices);
}

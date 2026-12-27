import type {GameStateV02} from '../state/model.js';

/** Frozen Phase 1.10 / Advisor 2.0 contracts shared between production
 * advisor modules and offline decision-bank / training / competition tools. */
export const DECISION_CONTRACT_VERSION = 'decision-contract-1' as const;
export const FEATURE_SCHEMA_VERSION = 'features-1' as const;
export type FeatureExtractorVersion = 'features-1' | 'features-b2-1' | 'features-b2-2' | 'features-b2-3' | 'features-b2-4' | 'features-b2-5';
export type ShopManifestSchemaVersion = 'b1.1-manifest-v1' | 'b2.1-trace-v1';

/** Independent opt-in switches for Bloque 2 (all default to false on utility-2.1-mc). */
export interface B2FeatureFlags {
 readonly traceV2: boolean;
 readonly nextBlindScenario: boolean;
 readonly continuousDeficit: boolean;
 readonly swapOpportunityCost: boolean;
 readonly cashOnce: boolean;
 readonly revealContinuation: boolean;
 readonly btRecalibrated: boolean;
}

export const DEFAULT_B2_FEATURE_FLAGS: Readonly<B2FeatureFlags> = Object.freeze({
 traceV2: false,
 nextBlindScenario: false,
 continuousDeficit: false,
 swapOpportunityCost: false,
 cashOnce: false,
 revealContinuation: false,
 btRecalibrated: false,
});

export type DecisionPhase = 'shop' | 'blind_select';
export type DatasetSplit = 'train' | 'dev' | 'val' | 'exam';
export type DecisionCaseSource = 'tier0_sweep' | 'tier1_blind' | 'manual_fixture';
export type StrategicRegime = 'survival' | 'growth' | 'endgame';

export type CandidateActionKind =
 | 'hold'
 | 'buy_joker'
 | 'sell_joker'
 | 'swap_joker'
 | 'buy_use_planet'
 | 'buy_use_tarot'
 | 'buy_consumable'
 | 'buy_playing_card'
 | 'buy_voucher'
 | 'open_pack'
 | 'reroll'
 | 'play_blind'
 | 'skip_blind'
 | 'other';

export interface CandidateActionMetadata {
 sellsAstronomer?: boolean;
 sellsScalingOrEcon?: boolean;
 isFree?: boolean;
 packFamily?: 'buffoon' | 'arcana' | 'celestial' | 'spectral' | 'standard';
 catalogId?: string;
}

export interface CandidateAction {
 actionId: string;
 kind: CandidateActionKind;
 revealsHiddenInfo: boolean;
 offerId?: string;
 sellInstanceId?: string;
 price: number;
 moneyAfter: number | null;
 interestLost: number;
 legalBasis: 'h2_projected' | 'h2_observed_partial';
 steps: string[];
 metadata: CandidateActionMetadata;
}

/** Normalized H1 feature vector shared verbatim between offline training and browser inference. */
export interface StrategicFeatureVector {
 schemaVersion: typeof FEATURE_SCHEMA_VERSION;
 regime: StrategicRegime;
 values: Readonly<Record<string, number>>;
 knownFlags: Readonly<Record<string, 0 | 1>>;
}

/** Strictly ex-ante decision snapshot (NEVER contains seeds or post-decision outcomes). */
export interface DecisionCase {
 contractVersion: typeof DECISION_CONTRACT_VERSION;
 caseId: string;
 source: DecisionCaseSource;
 split: DatasetSplit;
 /** Pseudonymized run identifier (never embeds raw seed or file path). */
 runId: string;
 stepId: number;
 policyVersion: string;
 phase: DecisionPhase;
 ante: number;
 round: number;
 deckTrackingMode: 'unmodified_standard' | 'incremental_h1' | 'unknown_fallback';
 state: GameStateV02;
 legalActions: CandidateAction[];
 selectedActionId: string;
 advisorActionId: string | null;
 candidateScores?: ReadonlyArray<{ actionId: string; score: number }>;
 uncertainty?: number;
 exAnteReason?: string;
}

/** Strictly ex-post record stored in a separate file (outcomes.jsonl), linked only by caseId. */
export interface OutcomeRecord {
 contractVersion: typeof DECISION_CONTRACT_VERSION;
 caseId: string;
 runId: string;
 seedHash: string;
 split: DatasetSplit;
 immediateMoneyDelta: number | null;
 clearedNextBlind: boolean | null;
 clearedNextBoss: boolean | null;
 survivedNext3Rounds: boolean | null;
 finalAnte: number;
 finalRound: number;
 finalOutcome: 'won' | 'lost' | 'aborted' | 'open';
}

/** Selective LLM + efhiii teacher ranking stored separately (teacher.jsonl), verified ex-ante. */
export interface TeacherPreference {
 contractVersion: typeof DECISION_CONTRACT_VERSION;
 caseId: string;
 teacherModel: string;
 usedEfhiii: boolean;
 rankedActionIds: string[];
 confidence: 'high' | 'medium' | 'low';
 keyFactors: string[];
 rationale: string;
 missingInfo: string[];
 h2Validated: boolean;
}

/** Versioned pure-JSON utility model artifact loaded with zero browser dependencies. */
export interface UtilityModelArtifact {
 modelVersion: string;
 featureSchema: typeof FEATURE_SCHEMA_VERSION;
 trainedAt: string;
 trainingCorpusHash: string;
 regimes: Record<StrategicRegime, {
  weights: Record<string, number>;
  bias: number;
  holdThreshold: number;
 }>;
 metrics: {
  valTeacherTop1: number;
  val50MeanAnteDelta: number;
  val50AnteCi95: [number, number];
  val50WinRate: number;
 };
}

/** Keys strictly forbidden anywhere inside an ex-ante DecisionCase payload. */
export const EX_POST_FORBIDDEN_KEYS: readonly string[] = Object.freeze([
 'seed',
 'seedHash',
 'finalAnte',
 'finalRound',
 'finalOutcome',
 'clearedNextBlind',
 'clearedNextBoss',
 'survivedNext3Rounds',
 'immediateMoneyDelta',
 'scoreDelta',
 'won',
]);

/** Inspect a serialized or in-memory DecisionCase for ex-post fields or raw seed leakage. */
export function findDecisionCaseLeaks(
 record: unknown,
 forbiddenTokens: readonly string[] = [],
): string[] {
 const leaks: string[] = [];
 const forbiddenKeys = new Set(EX_POST_FORBIDDEN_KEYS);
 const normalizedTokens = forbiddenTokens
  .map(token => token.trim())
  .filter(token => token.length >= 4)
  .map(token => ({ raw: token, upper: token.toUpperCase() }));

 const walk = (node: unknown, path: string) => {
  if (node === null || node === undefined) return;
  if (typeof node === 'string') {
   const upper = node.toUpperCase();
   for (const token of normalizedTokens) {
    if (upper.includes(token.upper)) {
     leaks.push(`seed_token:${path}:${token.raw}`);
    }
   }
   return;
  }
  if (Array.isArray(node)) {
   for (let i = 0; i < node.length; i++) walk(node[i], `${path}[${i}]`);
   return;
  }
  if (typeof node === 'object') {
   for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
    if (forbiddenKeys.has(key)) leaks.push(`forbidden_key:${path}.${key}`);
    walk(val, `${path}.${key}`);
   }
  }
 };

 walk(record, '$');
 return leaks;
}

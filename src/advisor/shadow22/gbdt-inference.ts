import { extractShadow22FeatureVector, SHADOW22_FEATURE_KEYS, SHADOW22_FEATURE_SCHEMA } from './features.js';
import type { Shadow22FeatureKey } from './features.js';
import type { DecisionPhase, PublicDecisionState } from './public-decision-state.js';

export const SHADOW22_GBDT_FORMAT_VERSION = 'shadow22-gbdt-1' as const;

export interface CompactGbdtTree {
  /** Feature index (`0..F-1`) for internal split nodes, or `-1` for leaf nodes. */
  readonly f: readonly number[];
  /** Split threshold (`x <= v[i]` goes left) for internal nodes, or leaf logit delta when `f[i] === -1`. */
  readonly v: readonly number[];
  /** Left child node index (`-1` for leaf). */
  readonly l: readonly number[];
  /** Right child node index (`-1` for leaf). */
  readonly r: readonly number[];
}

export interface Shadow22GbdtModelArtifact {
  readonly formatVersion: typeof SHADOW22_GBDT_FORMAT_VERSION;
  readonly modelVersion: string;
  readonly featureSchema: typeof SHADOW22_FEATURE_SCHEMA;
  readonly variant: 'M0' | 'M1' | 'M2';
  readonly trainedAt: string;
  readonly datasetVersion: string;
  readonly corpusHash: string;
  readonly featureKeys: readonly Shadow22FeatureKey[];
  readonly baseLogit: number;
  readonly learningRate: number;
  /** Phase-specific calibration offsets in logit space (`M1`/`M2`; `0` for `M0`). */
  readonly shopLogitOffset: number;
  readonly exitLogitOffset: number;
  readonly temperature: number;
  readonly trees: readonly CompactGbdtTree[];
  readonly hyperparams: {
    readonly numTrees: number;
    readonly maxDepth: number;
    readonly learningRate: number;
    readonly lambdaL2: number;
    readonly minChildWeight: number;
    readonly deltaAuxLambda: number;
  };
  readonly metrics: {
    readonly trainCorePrefixes: number;
    readonly trainCoreRuns: number;
    readonly trainCoreRows: number;
    readonly oofBrierH: number;
    readonly oofBrierB: number;
    readonly oofLogLossH: number;
    readonly oofLogLossB: number;
    readonly oofPairedBiasHB_pp: number;
    readonly oofDeltaMse: number;
    readonly oofDeltaMseZero: number;
    readonly oofDeltaCorr: number;
    readonly oofDecisionGainPp: number;
    readonly oofDecisionGainClusterSePp: number;
    readonly calBrierH: number;
    readonly calBrierB: number;
    readonly calDeltaCorr: number;
    readonly calDecisionGainPp: number;
  };
}

export interface Shadow22ValuePrediction {
  readonly phase: DecisionPhase;
  readonly rawLogit: number;
  readonly calibratedLogit: number;
  /** Predicted terminal win probability P(clear Ante 8 Boss | PublicDecisionState, π₀) in (0, 1). */
  readonly winProb: number;
}

export function sigmoidExact(z: number): number {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

/** Evaluate one compact decision tree on a feature vector (O(maxDepth), zero allocations). */
export function evalCompactGbdtTree(tree: CompactGbdtTree, x: readonly number[]): number {
  const { f, v, l, r } = tree;
  let node = 0;
  while (true) {
    const feat = f[node]!;
    if (feat < 0) return v[node]!;
    const xv = x[feat]!;
    node = xv <= v[node]! ? l[node]! : r[node]!;
  }
}

/** Predict calibrated win probability from a pre-extracted feature vector aligned with `SHADOW22_FEATURE_KEYS`. */
export function predictShadow22ValueFromVector(
  x: readonly number[],
  phase: DecisionPhase,
  model: Pick<
    Shadow22GbdtModelArtifact,
    'baseLogit' | 'learningRate' | 'shopLogitOffset' | 'exitLogitOffset' | 'temperature' | 'trees'
  >,
): Shadow22ValuePrediction {
  let rawLogit = model.baseLogit;
  const lr = model.learningRate;
  const trees = model.trees;
  for (let t = 0; t < trees.length; t++) {
    rawLogit += lr * evalCompactGbdtTree(trees[t]!, x);
  }
  const phaseOffset = phase === 'EXIT' ? model.exitLogitOffset : model.shopLogitOffset;
  const temp = model.temperature > 0 ? model.temperature : 1;
  const calibratedLogit = (rawLogit / temp) + phaseOffset;
  return {
    phase,
    rawLogit,
    calibratedLogit,
    winProb: sigmoidExact(calibratedLogit),
  };
}

/** End-to-end pure TS leaf evaluation: `PublicDecisionState -> features.ts -> calibrated win probability`.
 * Strictly obeys the B8 H1 purity contract (never accepts CRN records, IDs, or private metadata). */
export function predictShadow22Value(
  publicState: PublicDecisionState,
  model: Shadow22GbdtModelArtifact,
): Shadow22ValuePrediction {
  if (model.featureKeys.length !== SHADOW22_FEATURE_KEYS.length) {
    throw new Error(`Model feature count mismatch: expected ${SHADOW22_FEATURE_KEYS.length}, got ${model.featureKeys.length}.`);
  }
  const vec = extractShadow22FeatureVector(publicState);
  return predictShadow22ValueFromVector(vec, publicState.phase, model);
}

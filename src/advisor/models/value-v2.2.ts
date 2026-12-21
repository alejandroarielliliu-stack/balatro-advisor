import {VALUE_ESTIMATOR_SCHEMA} from '../value-estimator.js';
import type {ValueEstimatorArtifact} from '../value-estimator.js';

/** Offline-trained Phase 2.2 short-horizon state value estimator (value-v2.2).
 * Trained strictly on completed split=train runs with seed-grouped 5-fold CV; zero runtime deps. */
export const VALUE_MODEL_V2_2:ValueEstimatorArtifact = {
  ...{
  "modelVersion": "value-v2.2",
  "schemaVersion": "state-value-1",
  "trainedAt": "2026-12-21T04:00:51.162Z",
  "corpusHash": "5a02e867c7150725",
  "survive3R": {
    "bias": 1.3723,
    "weights": {
      "anteNorm": -2.5889,
      "anteSqNorm": 0.4501,
      "blindProgressInAnte": -0.0719,
      "proxyLogScoreToNext": 1.3073,
      "proxyLogScoreToBoss": 0.3275,
      "proxyDeficitNext": 0,
      "proxyDeficitBoss": 0,
      "activeFlatMultNorm": 0,
      "activeChipsNorm": 0.2085,
      "activeXMultLog": 0,
      "scalingCountNorm": 1.0807,
      "econCountNorm": 0,
      "decayingRatio": 0,
      "bossCounterPenalty": -0.7165,
      "moneyNorm": 0,
      "interestCapProgress": 0,
      "horizonCash3RNorm": 0,
      "voucherPowerNorm": 0,
      "topHandLevelNorm": 0.2311,
      "unknownCounterFlag": 0.2881
    }
  },
  "expectedDeltaAnte": {
    "bias": 0.9529,
    "weights": {
      "anteNorm": -2.1222,
      "anteSqNorm": 0.2961,
      "blindProgressInAnte": 0.2052,
      "proxyLogScoreToNext": 0,
      "proxyLogScoreToBoss": 0.0447,
      "proxyDeficitNext": 0,
      "proxyDeficitBoss": 0,
      "activeFlatMultNorm": 0,
      "activeChipsNorm": 0.0764,
      "activeXMultLog": 0,
      "scalingCountNorm": 0.4254,
      "econCountNorm": 0,
      "decayingRatio": 0,
      "bossCounterPenalty": -0.1001,
      "moneyNorm": 0,
      "interestCapProgress": 0,
      "horizonCash3RNorm": 0,
      "voucherPowerNorm": 0.1905,
      "topHandLevelNorm": 0.1429,
      "unknownCounterFlag": 0.0407
    }
  },
  "metrics": {
    "trainCases": 4422,
    "trainSeeds": 87,
    "cvSurvive3RAuc": 0.6767,
    "cvSurvive3RLogLoss": 0.3785,
    "cvSurvive3RBrier": 0.1142,
    "cvDeltaAnteRmse": 0.4379,
    "cvDeltaAnteR2": 0.2555
  }
},
  schemaVersion: VALUE_ESTIMATOR_SCHEMA,
};

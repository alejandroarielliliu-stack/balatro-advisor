import type {Fact,GameStateV02} from '../state/model.js';
import {estimatePartialRunScore} from './partial-score-proxy.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import {effectiveInterestReserve,projectEconomicHorizon,shopAnte} from './shop-fallback.js';

export const VALUE_ESTIMATOR_SCHEMA='state-value-1' as const;

export const STATE_VALUE_FEATURE_KEYS=[
 'anteNorm',
 'anteSqNorm',
 'blindProgressInAnte',
 'proxyLogScoreToNext',
 'proxyLogScoreToBoss',
 'proxyDeficitNext',
 'proxyDeficitBoss',
 'activeFlatMultNorm',
 'activeChipsNorm',
 'activeXMultLog',
 'scalingCountNorm',
 'econCountNorm',
 'decayingRatio',
 'bossCounterPenalty',
 'moneyNorm',
 'interestCapProgress',
 'horizonCash3RNorm',
 'voucherPowerNorm',
 'topHandLevelNorm',
 'unknownCounterFlag',
] as const;

export type StateValueFeatureKey=(typeof STATE_VALUE_FEATURE_KEYS)[number];

export interface ValueHead {
 bias:number;
 weights:Readonly<Record<string,number>>;
}

export interface ValueEstimatorArtifact {
 modelVersion:string;
 schemaVersion:typeof VALUE_ESTIMATOR_SCHEMA;
 trainedAt:string;
 corpusHash:string;
 survive3R:ValueHead;
 expectedDeltaAnte:ValueHead;
 metrics:{
  trainCases:number;
  trainSeeds:number;
  cvSurvive3RAuc:number;
  cvSurvive3RLogLoss:number;
  cvSurvive3RBrier:number;
  cvDeltaAnteRmse:number;
  cvDeltaAnteR2:number;
 };
}

export interface StateValuePrediction {
 /** Calibrated probability P(survive next 3 rounds) in (0, 1). */
 survive3RProb:number;
 /** Predicted normalized remaining Antes gained: E[(won ? 9 : min(8, finalAnte)) - ante] / 4, clamped to [0, 2]. */
 expectedDeltaAnteNorm:number;
 features:Record<StateValueFeatureKey,number>;
}

const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;
const clamp=(x:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,x));

function sigmoid(z:number):number {
 if(z>=0){const e=Math.exp(-z);return 1/(1+e);}
 const e=Math.exp(z);return e/(1+e);
}

function dotHead(head:ValueHead,features:Readonly<Record<string,number>>):number {
 let total=head.bias;
 for(const key of STATE_VALUE_FEATURE_KEYS){
  const w=head.weights[key];
  const x=features[key]??0;
  if(w!==undefined&&x!==0)total+=w*x;
 }
 return total;
}

function maxObservedHandLevel(state:GameStateV02):number {
 const hb=value(state.observed.handBases);
 if(!hb||!('values' in hb))return 1;
 let best=1;
 for(const fact of Object.values(hb.values)){
  const lv=value(fact)?.level;
  if(lv!==undefined&&lv>best)best=lv;
 }
 return best;
}

/** Extract strictly H1 state-only features (no action leakage, no future outcomes)
 * for short-horizon (3-round survival + expected Ante progress) value estimation. */
export function extractStateValueFeatures(
 state:GameStateV02,
 precomputed?:{proxy?:PartialScoreProxyEstimate|undefined;horizonCash3R?:number|null|undefined},
):Record<StateValueFeatureKey,number> {
 const proxy=precomputed?.proxy??estimatePartialRunScore(state);
 const ante=shopAnte(state)??value(state.observed.nextBlind)?.ante??1;
 const nextKind=value(state.observed.nextBlind)?.kind??'small';
 const blindProgressInAnte=nextKind==='boss'?1:nextKind==='big'?0.5:0;
 const jokers=value(state.observed.jokers)??[];
 const money=value(state.observed.money)??0;
 const reserve=effectiveInterestReserve(state)??25;
 const horizonCash3R=precomputed?.horizonCash3R!==undefined
  ?precomputed.horizonCash3R
  :projectEconomicHorizon(state,money,3,false);
 const vouchers=value(state.observed.outOfScope)?.vouchers??[];
 const topLevel=maxObservedHandLevel(state);
 const anteNorm=clamp(ante/8,0.125,1.25);

 const out:Record<StateValueFeatureKey,number>={
  anteNorm,
  anteSqNorm:anteNorm*anteNorm,
  blindProgressInAnte,
  proxyLogScoreToNext:clamp(proxy.logScoreToNextBlind,-2,2),
  proxyLogScoreToBoss:clamp(proxy.logScoreToBoss,-2,2),
  proxyDeficitNext:clamp(Math.max(0,-proxy.logScoreToNextBlind),0,2),
  proxyDeficitBoss:clamp(Math.max(0,-proxy.logScoreToBoss),0,2),
  activeFlatMultNorm:clamp(Math.log1p(Math.max(0,proxy.composition.activeFlatMult))/4,0,1.5),
  activeChipsNorm:clamp(Math.log1p(Math.max(0,proxy.composition.activeChips))/6,0,1.5),
  activeXMultLog:clamp(Math.log2(Math.max(1,proxy.composition.activeXMultProduct))/4,0,2.0),
  scalingCountNorm:clamp(proxy.composition.scalingCount/3,0,1.5),
  econCountNorm:clamp(proxy.composition.econCount/2,0,1.5),
  decayingRatio:jokers.length>0?proxy.composition.decayingCount/jokers.length:0,
  bossCounterPenalty:proxy.composition.bossCounterPenalty,
  moneyNorm:clamp(money/50,-0.4,2.5),
  interestCapProgress:reserve>0?clamp(money/reserve,0,1.2):0,
  horizonCash3RNorm:horizonCash3R!==null?clamp(horizonCash3R/60,-0.5,2.5):clamp(money/50,-0.4,2.5),
  voucherPowerNorm:clamp(vouchers.length/5,0,1.5),
  topHandLevelNorm:clamp((topLevel-1)/8,0,1.5),
  unknownCounterFlag:proxy.composition.unknownCounterCount>0?1:0,
 };

 for(const key of STATE_VALUE_FEATURE_KEYS){
  if(!Number.isFinite(out[key]))out[key]=0;
 }
 return out;
}

/** Predict short-horizon state value P(survive 3 rounds) and E[deltaAnte]/4 in <0.05 ms. */
export function predictStateValue(
 state:GameStateV02,
 model:ValueEstimatorArtifact,
 precomputed?:{proxy?:PartialScoreProxyEstimate|undefined;horizonCash3R?:number|null|undefined},
):StateValuePrediction {
 const features=extractStateValueFeatures(state,precomputed);
 const ante=shopAnte(state)??value(state.observed.nextBlind)?.ante??1;
 const maxRemainingNorm=Math.max(0.25,(9-ante)/4);
 const survive3RProb=Number(sigmoid(dotHead(model.survive3R,features)).toFixed(4));
 const rawDelta=dotHead(model.expectedDeltaAnte,features);
 const expectedDeltaAnteNorm=Number(clamp(rawDelta,0,maxRemainingNorm).toFixed(4));
 return {survive3RProb,expectedDeltaAnteNorm,features};
}

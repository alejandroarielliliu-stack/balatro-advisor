import type {GameStateV02} from '../state/model.js';
import {estimateBlindSurvival} from './next-blind-survival.js';
import type {BlindSurvivalEstimate,BlindSurvivalOptions} from './next-blind-survival.js';
import {projectUpcomingRound} from './shop-joker-survival.js';
import type {SimulationSignal} from './strategic-features.js';
import {assessShopShadow} from './utility-policy.js';
import type {ShadowShopAssessment,ShadowShopOptions} from './utility-policy.js';

export const SELECTIVE_SIM_UNCERTAINTY_THRESHOLD=0.65;
export const SELECTIVE_SIM_BUDGET_MS=250;
export const SELECTIVE_SIM_SAMPLES=8 as const;
export const SELECTIVE_SIM_MAX_CANDIDATES=3;

export type SelectiveEstimateFn=(
 state:GameStateV02,
 options:{sampling:'comparison';comparisonSamples:8|16|32|64|128;enteringFromShop:boolean;bossSale?:string;deadlineMs?:number},
)=>BlindSurvivalEstimate;

export interface SelectiveSimOptions {
 estimate?:SelectiveEstimateFn|undefined;
 uncertaintyThreshold?:number|undefined;
 budgetMs?:number|undefined;
 maxCandidates?:number|undefined;
 samples?:8|16|32|64|128|undefined;
}

export interface SelectiveSimResult {
 triggered:boolean;
 simByActionId:ReadonlyMap<string,SimulationSignal>|undefined;
 simulatedActionIds:string[];
 baseWinRate:number|null;
 elapsedMs:number;
 budgetExhausted:boolean;
}

export interface SelectiveShopAssessment extends ShadowShopAssessment {
 selectiveSim:SelectiveSimResult;
}

function ratesFromEstimate(est:Extract<BlindSurvivalEstimate,{status:'estimated'}>):{winRate:number;spareHandRate:number} {
 const samples=Math.max(1,est.sampleCount);
 const rescued=est.margin?.rescuedCount??0;
 const spare=est.margin?.winsWithSpareHand??0;
 return {
  winRate:Math.min(1,(est.reachedCount+rescued)/samples),
  spareHandRate:Math.min(1,spare/samples),
 };
}

/** Run bounded paired Monte Carlo ONLY when the deck is H1-known AND the analytical
 * utility model has high uncertainty (`>= 0.65`), strictly capped at `budgetMs` (default 250 ms).
 * Preserves fairness vs unsimulated/reveal actions by anchoring them to baseline survival (`deltaSimWinRate = 0`). */
export function runSelectiveShopSimulation(
 state:GameStateV02,
 initial:ShadowShopAssessment,
 options:SelectiveSimOptions={},
):SelectiveSimResult {
 const threshold=options.uncertaintyThreshold??SELECTIVE_SIM_UNCERTAINTY_THRESHOLD;
 const budgetMs=options.budgetMs??SELECTIVE_SIM_BUDGET_MS;
 const maxCandidates=options.maxCandidates??SELECTIVE_SIM_MAX_CANDIDATES;
 const samples=options.samples??SELECTIVE_SIM_SAMPLES;

 if(state.observed.deck.status!=='known'||initial.uncertainty<threshold||budgetMs<=0){
  return {
   triggered:false,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:0,
   budgetExhausted:false,
  };
 }

 const started=performance.now();
 const deadlineMs=started+budgetMs;
 const estimate:SelectiveEstimateFn=options.estimate
  ??((s,opts)=>estimateBlindSurvival(s,opts as BlindSurvivalOptions));

 const baseRound=projectUpcomingRound(state);
 if(typeof baseRound==='string'){
  return {
   triggered:true,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:Number((performance.now()-started).toFixed(2)),
   budgetExhausted:false,
  };
 }

 const baseEst=estimate(baseRound,{
  sampling:'comparison',
  comparisonSamples:samples,
  enteringFromShop:true,
  deadlineMs,
 });
 if(baseEst.status!=='estimated'){
  return {
   triggered:true,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:Number((performance.now()-started).toFixed(2)),
   budgetExhausted:performance.now()>=deadlineMs,
  };
 }

 const baseRates=ratesFromEstimate(baseEst);
 const baseSignal:SimulationSignal={
  baseWinRate:baseRates.winRate,
  candidateWinRate:baseRates.winRate,
  candidateSpareHandRate:baseRates.spareHandRate,
 };

 const map=new Map<string,SimulationSignal>();
 // Anchor every candidate to baseline survival so reveal/unsimulated actions incur zero artificial penalty.
 for(const item of initial.ranked){
  map.set(item.candidate.action.actionId,baseSignal);
 }
 map.set('hold',baseSignal);

 const simulatedActionIds:string[]=['hold'];
 let budgetExhausted=false;

 const topDeterministic=initial.ranked
  .filter(item=>item.candidate.action.kind!=='hold'&&!item.candidate.action.revealsHiddenInfo)
  .slice(0,maxCandidates);

 for(const item of topDeterministic){
  if(performance.now()>=deadlineMs){
   budgetExhausted=true;
   break;
  }
  const candRound=projectUpcomingRound(item.candidate.projectedState);
  if(typeof candRound==='string')continue;
  const candEst=estimate(candRound,{
   sampling:'comparison',
   comparisonSamples:samples,
   enteringFromShop:true,
   deadlineMs,
  });
  if(candEst.status!=='estimated'){
   if(performance.now()>=deadlineMs){
    budgetExhausted=true;
    break;
   }
   continue;
  }
  const candRates=ratesFromEstimate(candEst);
  map.set(item.candidate.action.actionId,{
   baseWinRate:baseRates.winRate,
   candidateWinRate:candRates.winRate,
   candidateSpareHandRate:candRates.spareHandRate,
  });
  simulatedActionIds.push(item.candidate.action.actionId);
 }

 return {
  triggered:true,
  simByActionId:map,
  simulatedActionIds,
  baseWinRate:baseRates.winRate,
  elapsedMs:Number((performance.now()-started).toFixed(2)),
  budgetExhausted,
 };
}

/** Run `assessShopShadow` and, if H1 deck is known and uncertainty >= 0.65, refine
 * top close deterministic candidates with bounded paired simulation (<= 250 ms). */
export function assessShopWithSelectiveSim(
 state:GameStateV02,
 options:ShadowShopOptions&{selectiveSim?:SelectiveSimOptions|false|undefined}={},
):SelectiveShopAssessment {
 const initial=assessShopShadow(state,options);
 if(options.selectiveSim===false||options.simByActionId){
  return {
   ...initial,
   selectiveSim:{
    triggered:false,
    simByActionId:options.simByActionId,
    simulatedActionIds:[],
    baseWinRate:options.simByActionId?.get('hold')?.baseWinRate??null,
    elapsedMs:0,
    budgetExhausted:false,
   },
  };
 }

 const selectiveSim=runSelectiveShopSimulation(state,initial,options.selectiveSim);
 if(!selectiveSim.simByActionId){
  return {
   ...initial,
   elapsedMs:Number((initial.elapsedMs+selectiveSim.elapsedMs).toFixed(2)),
   selectiveSim,
  };
 }

 const refined=assessShopShadow(state,{
  ...options,
  simByActionId:selectiveSim.simByActionId,
 });
 return {
  ...refined,
  elapsedMs:Number((initial.elapsedMs+selectiveSim.elapsedMs+refined.elapsedMs).toFixed(2)),
  selectiveSim,
 };
}

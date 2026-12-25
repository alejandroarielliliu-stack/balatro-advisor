import {bossScenario} from './boss-scenario.js';
import type {GameStateV02} from '../state/model.js';
import {generateShopCandidates,refreshPackCandidatesEv} from './candidate-generator.js';
import {estimateFastBlindMc,FAST_BLIND_MC_DEFAULT_SAMPLES} from './fast-blind-mc.js';
import {estimateBlindSurvival} from './next-blind-survival.js';
import type {BlindSurvivalEstimate,BlindSurvivalOptions} from './next-blind-survival.js';
import type {PackEvContext} from './pack-ev.js';
import {projectUpcomingRound} from './shop-joker-survival.js';
import type {SimulationSignal} from './strategic-features.js';
import {assessShopShadow} from './utility-policy.js';
import type {ShadowShopAssessment,ShadowShopOptions} from './utility-policy.js';

export const SELECTIVE_SIM_UNCERTAINTY_THRESHOLD=0.65;
export const SELECTIVE_SIM_BUDGET_MS=250;
export const SELECTIVE_SIM_SAMPLES=8 as const;
export const SELECTIVE_SIM_MAX_CANDIDATES=3;
export const FAST_MC_SELECTIVE_SAMPLES=FAST_BLIND_MC_DEFAULT_SAMPLES;
export const FAST_MC_SELECTIVE_MAX_CANDIDATES=4;
export const FAST_MC_SELECTIVE_BUDGET_MS=60;

export type SelectiveSimEngine='legacy'|'fast-mc';

export type SelectiveEstimateFn=(
 state:GameStateV02,
 options:{sampling:'comparison';comparisonSamples:8|16|32|64|128;enteringFromShop:boolean;bossSale?:string;deadlineMs?:number},
)=>BlindSurvivalEstimate;

export interface SelectiveSimOptions {
 shop2B?:boolean|undefined;
 engine?:SelectiveSimEngine|undefined;
 estimate?:SelectiveEstimateFn|undefined;
 uncertaintyThreshold?:number|undefined;
 budgetMs?:number|undefined;
 maxCandidates?:number|undefined;
 samples?:8|16|32|64|128|undefined;
 /** Fase A (A1/A2): forward strictObservedCounters to fast-mc. Defaults to false (A0 control parity). */
 strictObservedCounters?:boolean|undefined;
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
 const isFastMc=options.engine==='fast-mc';
 const threshold=options.uncertaintyThreshold??(isFastMc?0:SELECTIVE_SIM_UNCERTAINTY_THRESHOLD);
 const budgetMs=options.budgetMs??(isFastMc&&options.shop2B===true?9:undefined)??(isFastMc?FAST_MC_SELECTIVE_BUDGET_MS:SELECTIVE_SIM_BUDGET_MS);
 const maxCandidates=options.maxCandidates??(isFastMc&&options.shop2B===true?2:undefined)??(isFastMc?FAST_MC_SELECTIVE_MAX_CANDIDATES:SELECTIVE_SIM_MAX_CANDIDATES);
 const samples=options.samples??(isFastMc&&options.shop2B===true?16:undefined)??(isFastMc?FAST_MC_SELECTIVE_SAMPLES:SELECTIVE_SIM_SAMPLES);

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

 // Simulate only the binding blind. The proxy still measures the other one.
 const bindingBoss=isFastMc&&!options.estimate&&options.shop2B===true&&initial.baseProxy.logScoreToBoss<initial.baseProxy.logScoreToNextBlind
  &&!!bossScenario(state);
 const bossCompared=bindingBoss||(isFastMc&&!options.estimate&&options.shop2B===true
  &&state.observed.nextBlind.status==='known'&&state.observed.nextBlind.value.kind==='boss');
 let baseRates:{winRate:number;spareHandRate:number};
 const evaluateOne=(candState:GameStateV02,losesBoss=false):{winRate:number;spareHandRate:number}|null=>{
  if(isFastMc&&!options.estimate){
   const est=estimateFastBlindMc(bossCompared?(bossScenario(candState,losesBoss)??candState):candState,{
    samples,
    deadlineMs,
    ...(options.strictObservedCounters?{strictObservedCounters:true}:{}),
   });
   if(est.status!=='estimated')return null;
   return {winRate:est.winProb,spareHandRate:est.spareHandRate};
  }
  const estimate:SelectiveEstimateFn=options.estimate
   ??((s,opts)=>estimateBlindSurvival(s,opts as BlindSurvivalOptions));
  const round=projectUpcomingRound(candState);
  if(typeof round==='string')return null;
  const est=estimate(round,{
   sampling:'comparison',
   comparisonSamples:samples as 8|16|32|64|128,
   enteringFromShop:true,
   deadlineMs,
  });
  if(est.status!=='estimated')return null;
  return ratesFromEstimate(est);
 };

 const baseEval=evaluateOne(state);
 if(!baseEval){
  return {
   triggered:true,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:Number((performance.now()-started).toFixed(2)),
   budgetExhausted:performance.now()>=deadlineMs,
  };
 }
 baseRates=baseEval;

 const baseSignal:SimulationSignal={
  ...(bossCompared?{bossWinRate:baseRates.winRate}:{}),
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
  const candRates=evaluateOne(item.candidate.projectedState,item.candidate.boughtJokerCatalogId==='luchador');
  if(!candRates){
   if(performance.now()>=deadlineMs){
    budgetExhausted=true;
    break;
   }
   continue;
  }
  map.set(item.candidate.action.actionId,{
   baseWinRate:baseRates.winRate,
   candidateWinRate:candRates.winRate,
   ...(bossCompared?{bossWinRate:baseRates.winRate,candidateBossWinRate:candRates.winRate}:{}),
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

/** Run `assessShopShadow` and, if H1 deck is known and uncertainty >= threshold, refine
 * top close deterministic candidates with bounded paired simulation. */
export function assessShopWithSelectiveSim(
 state:GameStateV02,
 options:ShadowShopOptions&{selectiveSim?:SelectiveSimOptions|false|undefined}={},
):SelectiveShopAssessment {
 if(options.selectiveSim===false||options.simByActionId){
  const initial=assessShopShadow(state,options);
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

 const started=performance.now();
 const basePackCtx:PackEvContext=options.packContext??{
  simulated:false,
  ...(options.objective?{objective:options.objective}:{}),
 };
 const baseCandidates=options.pregeneratedCandidates??generateShopCandidates(state,basePackCtx,options.shopCal2B?{shopCal2B:true}:undefined);
 const proxyCache=options.shop2B===true?{bossProxyCache:new WeakMap()}:{};
 const initial=assessShopShadow(state,{...options,...proxyCache,pregeneratedCandidates:baseCandidates});

 const selectiveSim=runSelectiveShopSimulation(state,initial,{
  ...options.selectiveSim,
  ...(options.shop2B===true?{shop2B:true}:{}),
  ...(options.strictObservedCounters&&options.selectiveSim?.strictObservedCounters===undefined
   ?{strictObservedCounters:true}
   :{}),
 });
 if(!selectiveSim.simByActionId){
  return {
   ...initial,
   elapsedMs:Number((performance.now()-started).toFixed(2)),
   selectiveSim,
  };
 }

 const useMcRegime=Boolean(options.mcRegime||(options.selectiveSim&&options.selectiveSim.engine==='fast-mc'));
 const simCutoff=useMcRegime?0.65:0.85;
 const simHold=selectiveSim.simByActionId.get('hold');
 const packCtxUnchanged=Boolean(options.packContext||(options.calibrated&&simHold&&simHold.baseWinRate>=simCutoff));
 const pass2Candidates=packCtxUnchanged
  ?baseCandidates
  :refreshPackCandidatesEv(
   state,
   baseCandidates,
   options.calibrated
    ?{
      simulated:Boolean(simHold&&simHold.baseWinRate<simCutoff),
      ...(simHold&&simHold.baseWinRate<simCutoff?{baseWinRate:simHold.baseWinRate,baseStable:false}:{}),
      ...(options.objective?{objective:options.objective}:{}),
     }
    :{
      simulated:Boolean(simHold),
      ...(simHold?{baseWinRate:simHold.baseWinRate,baseStable:simHold.baseWinRate>=0.9}:{}),
      ...(options.objective?{objective:options.objective}:{}),
     },
  );
 const refined=assessShopShadow(state,{
  ...options,
  ...proxyCache,
  simByActionId:selectiveSim.simByActionId,
  ...(useMcRegime?{mcRegime:true}:{}),
  pregeneratedCandidates:pass2Candidates,
 });
 return {
  ...refined,
  elapsedMs:Number((performance.now()-started).toFixed(2)),
  selectiveSim,
 };
}

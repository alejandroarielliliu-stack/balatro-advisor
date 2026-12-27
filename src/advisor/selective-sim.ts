import {bossScenario} from './boss-scenario.js';
import type {GameStateV02} from '../state/model.js';
import {generateShopCandidates,refreshPackCandidatesEv} from './candidate-generator.js';
import {estimateFastBlindMc,FAST_BLIND_MC_DEFAULT_SAMPLES} from './fast-blind-mc.js';
import {estimateBlindSurvival} from './next-blind-survival.js';
import type {BlindSurvivalEstimate,BlindSurvivalOptions} from './next-blind-survival.js';
import type {PackEvContext} from './pack-ev.js';
import {projectUpcomingRound} from './shop-joker-survival.js';
import type {SimulationProvenance,SimulationQuantiles,SimulationScenarioMeta,SimulationSignal} from './strategic-features.js';
import {assessShopShadow} from './utility-policy.js';
import type {ShadowShopAssessment,ShadowShopOptions} from './utility-policy.js';

export const SELECTIVE_SIM_UNCERTAINTY_THRESHOLD=0.65;
export const SELECTIVE_SIM_BUDGET_MS=250;
export const SELECTIVE_SIM_SAMPLES=8 as const;
export const SELECTIVE_SIM_MAX_CANDIDATES=3;
export const FAST_MC_SELECTIVE_SAMPLES=FAST_BLIND_MC_DEFAULT_SAMPLES;
export const FAST_MC_SELECTIVE_MAX_CANDIDATES=4;
export const FAST_MC_SELECTIVE_BUDGET_MS=60;
export const FAST_MC_CACHE_MAX_ENTRIES=64;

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
 /** Optional session-scoped deterministic cache for fast-mc evaluations (mirrors `cachedRunEstimator` for reconsults). */
 fastMcCache?:Map<string,unknown>|undefined;
}

export type SkippedSimCandidateReason='reveal'|'cutoff'|'budget'|'error';

export interface SkippedSimCandidate {
 actionId:string;
 kind:string;
 reason:SkippedSimCandidateReason;
}

export interface SelectiveSimResult {
 triggered:boolean;
 simByActionId:ReadonlyMap<string,SimulationSignal>|undefined;
 simulatedActionIds:string[];
 baseWinRate:number|null;
 elapsedMs:number;
 budgetExhausted:boolean;
 scenario:SimulationScenarioMeta|null;
 samples:number;
 baseWinCount:number|null;
 baseRelativeDeficit:number|null;
 baseQuantiles:SimulationQuantiles|null;
 baseHandsPerRound:number|null;
 provenance:SimulationProvenance;
 skippedCandidates:SkippedSimCandidate[];
}

export interface SelectiveShopAssessment extends ShadowShopAssessment {
 selectiveSim:SelectiveSimResult;
}

interface EvaluatedSim {
 winRate:number;
 spareHandRate:number;
 samples:number;
 winCount:number;
 relativeDeficit?:number|undefined;
 quantiles?:SimulationQuantiles|undefined;
 handsPerRound?:number|undefined;
 scenario:SimulationScenarioMeta;
}

function extractScenarioMeta(
 scenarioState:GameStateV02,
 targetOverride?:number,
 bossIdOverride?:string|null,
):SimulationScenarioMeta {
 const nb=scenarioState.observed.nextBlind.status==='known'?scenarioState.observed.nextBlind.value:null;
 const blindKind:SimulationScenarioMeta['blindKind']=nb?.kind??'unknown';
 const ante=nb?.ante??null;
 const rawBoss=bossIdOverride!==undefined
  ?bossIdOverride
  :(nb?.kind==='boss'&&nb.bossId.status==='known'?nb.bossId.value:null);
 const bossName=blindKind==='boss'&&rawBoss&&rawBoss!=='none'?rawBoss:null;
 const targetChips=targetOverride!==undefined
  ?targetOverride
  :(nb?.target.status==='known'?nb.target.value:null);
 return {blindKind,ante,bossName,targetChips};
}

function ratesFromEstimate(est:Extract<BlindSurvivalEstimate,{status:'estimated'}>):{winRate:number;spareHandRate:number;samples:number;winCount:number} {
 const samples=Math.max(1,est.sampleCount);
 const rescued=est.margin?.rescuedCount??0;
 const spare=est.margin?.winsWithSpareHand??0;
 const winCount=Math.min(samples,est.reachedCount+rescued);
 return {
  winRate:Math.min(1,winCount/samples),
  spareHandRate:Math.min(1,spare/samples),
  samples,
  winCount,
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
 const budgetMs=options.budgetMs??(isFastMc&&options.shop2B===true?12:undefined)??(isFastMc?FAST_MC_SELECTIVE_BUDGET_MS:SELECTIVE_SIM_BUDGET_MS);
 const maxCandidates=options.maxCandidates??(isFastMc&&options.shop2B===true?2:undefined)??(isFastMc?FAST_MC_SELECTIVE_MAX_CANDIDATES:SELECTIVE_SIM_MAX_CANDIDATES);
 const samples=options.samples??(isFastMc?FAST_MC_SELECTIVE_SAMPLES:SELECTIVE_SIM_SAMPLES);

 const fastMcCache=options.fastMcCache as Map<string,EvaluatedSim>|undefined;
 const cacheOnlyRetry=isFastMc&&!options.estimate&&Boolean(fastMcCache)&&budgetMs<=0;
 if(state.observed.deck.status!=='known'||initial.uncertainty<threshold||(budgetMs<=0&&!cacheOnlyRetry)){
  return {
   triggered:false,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:0,
   budgetExhausted:false,
   scenario:extractScenarioMeta(state),
   samples:0,
   baseWinCount:null,
   baseRelativeDeficit:null,
   baseQuantiles:null,
   baseHandsPerRound:null,
   provenance:'unavailable',
   skippedCandidates:[],
  };
 }

 const started=performance.now();
 const deadlineMs=started+budgetMs;

 // Simulate only the binding blind. The proxy still measures the other one.
 const bindingBoss=options.shop2B===true&&initial.baseProxy.logScoreToBoss<initial.baseProxy.logScoreToNextBlind
  &&!!bossScenario(state);
 const fastMcCacheKey=(evalState:GameStateV02):string=>{
  const obs=evalState.observed;
  const deckSig=obs.deck.status==='known'
   ?('cards' in obs.deck.value
     ?obs.deck.value.cards.map(c=>`${c.rank}${c.suit}:${c.enhancement}:${c.edition}:${c.seal}:${c.extraChips}:${c.debuff?1:0}`).join(',')
     :JSON.stringify(obs.deck.value))
   :'U';
  const {shop:_shop,deck:_deck,...rest}=obs;
  return `${evalState.rulesetId}|${samples}|${options.strictObservedCounters?1:0}|${options.shop2B===true?1:0}|${deckSig}|${JSON.stringify(rest)}`;
 };
 const evaluateOne=(candState:GameStateV02,losesBoss=false):EvaluatedSim|null=>{
  if(isFastMc&&!options.estimate){
   const evalState=bindingBoss?(bossScenario(candState,losesBoss)??candState):candState;
   const cKey=fastMcCache?fastMcCacheKey(evalState):null;
   if(cKey!==null&&fastMcCache!.has(cKey)){
    const hit=fastMcCache!.get(cKey)!;
    fastMcCache!.delete(cKey);
    fastMcCache!.set(cKey,hit);
    return hit;
   }
   if(performance.now()>=deadlineMs)return null;
   const est=estimateFastBlindMc(evalState,{
    samples,
    deadlineMs,
    ...(options.strictObservedCounters?{strictObservedCounters:true}:{}),
    ...(options.shop2B===true?{shop2B:true}:{}),
   });
   if(est.status!=='estimated')return null;
   const evaluated:EvaluatedSim={
    winRate:est.winProb,
    spareHandRate:est.spareHandRate,
    samples:est.samples,
    winCount:est.winCount,
    relativeDeficit:est.meanRelativeDeficit,
    quantiles:{p10:est.p10Score,p50:est.medianScore,p90:est.p90Score},
    handsPerRound:est.handsPerRound,
    scenario:extractScenarioMeta(evalState,est.target,est.bossId),
   };
   if(cKey!==null&&fastMcCache){
    fastMcCache.set(cKey,evaluated);
    while(fastMcCache.size>FAST_MC_CACHE_MAX_ENTRIES){
     fastMcCache.delete(fastMcCache.keys().next().value!);
    }
   }
   return evaluated;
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
  const rates=ratesFromEstimate(est);
  return {
   ...rates,
   scenario:extractScenarioMeta(candState),
  };
 };

 const baseEval=evaluateOne(state);
 if(!baseEval){
  const baseScenarioState=bindingBoss?(bossScenario(state)??state):state;
  return {
   triggered:true,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:Number((performance.now()-started).toFixed(2)),
   budgetExhausted:performance.now()>=deadlineMs,
   scenario:extractScenarioMeta(baseScenarioState),
   samples:0,
   baseWinCount:null,
   baseRelativeDeficit:null,
   baseQuantiles:null,
   baseHandsPerRound:null,
   provenance:'unavailable',
   skippedCandidates:[],
  };
 }

 const holdSignal:SimulationSignal={
  baseWinRate:baseEval.winRate,
  candidateWinRate:baseEval.winRate,
  candidateSpareHandRate:baseEval.spareHandRate,
  scenario:baseEval.scenario,
  samples:baseEval.samples,
  winCount:baseEval.winCount,
  ...(baseEval.relativeDeficit!==undefined?{relativeDeficit:baseEval.relativeDeficit}:{}),
  ...(baseEval.quantiles!==undefined?{quantiles:baseEval.quantiles}:{}),
  ...(baseEval.handsPerRound!==undefined?{handsPerRound:baseEval.handsPerRound}:{}),
  provenance:'simulated',
 };
 const inheritedSignal:SimulationSignal={
  ...holdSignal,
  provenance:'inherited',
 };

 const map=new Map<string,SimulationSignal>();
 // Anchor every candidate to baseline survival so reveal/unsimulated actions incur zero artificial penalty.
 for(const item of initial.ranked){
  map.set(item.candidate.action.actionId,inheritedSignal);
 }
 map.set('hold',holdSignal);

 const simulatedActionIds:string[]=['hold'];
 const skippedCandidates:SkippedSimCandidate[]=[];
 let budgetExhausted=false;

 const deterministicAll=[];
 for(const item of initial.ranked){
  const act=item.candidate.action;
  if(act.kind==='hold')continue;
  if(act.revealsHiddenInfo){
   skippedCandidates.push({actionId:act.actionId,kind:act.kind,reason:'reveal'});
   continue;
  }
  deterministicAll.push(item);
 }
 const topDeterministic=deterministicAll.slice(0,maxCandidates);
 for(const item of deterministicAll.slice(maxCandidates)){
  const act=item.candidate.action;
  skippedCandidates.push({actionId:act.actionId,kind:act.kind,reason:'cutoff'});
 }

 for(let i=0;i<topDeterministic.length;i++){
  const item=topDeterministic[i]!;
  if(performance.now()>=deadlineMs&&!cacheOnlyRetry){
   // Still allow zero-cost cache hits when fastMcCache is active; only break on cache miss past deadline.
   if(!fastMcCache){
    budgetExhausted=true;
    for(let j=i;j<topDeterministic.length;j++){
     const rem=topDeterministic[j]!.candidate.action;
     skippedCandidates.push({actionId:rem.actionId,kind:rem.kind,reason:'budget'});
    }
    break;
   }
  }
  const candEval=evaluateOne(item.candidate.projectedState,item.candidate.boughtJokerCatalogId==='luchador');
  if(!candEval){
   if(performance.now()>=deadlineMs){
    budgetExhausted=true;
    skippedCandidates.push({actionId:item.candidate.action.actionId,kind:item.candidate.action.kind,reason:'budget'});
    if(!fastMcCache){
     for(let j=i+1;j<topDeterministic.length;j++){
      const rem=topDeterministic[j]!.candidate.action;
      skippedCandidates.push({actionId:rem.actionId,kind:rem.kind,reason:'budget'});
     }
     break;
    }
    continue;
   }
   skippedCandidates.push({actionId:item.candidate.action.actionId,kind:item.candidate.action.kind,reason:'error'});
   continue;
  }
  map.set(item.candidate.action.actionId,{
   baseWinRate:baseEval.winRate,
   candidateWinRate:candEval.winRate,
   candidateSpareHandRate:candEval.spareHandRate,
   scenario:candEval.scenario,
   samples:candEval.samples,
   winCount:candEval.winCount,
   ...(candEval.relativeDeficit!==undefined?{relativeDeficit:candEval.relativeDeficit}:{}),
   ...(candEval.quantiles!==undefined?{quantiles:candEval.quantiles}:{}),
   ...(candEval.handsPerRound!==undefined?{handsPerRound:candEval.handsPerRound}:{}),
   provenance:'simulated',
  });
  simulatedActionIds.push(item.candidate.action.actionId);
 }

 return {
  triggered:true,
  simByActionId:map,
  simulatedActionIds,
  baseWinRate:baseEval.winRate,
  elapsedMs:Number((performance.now()-started).toFixed(2)),
  budgetExhausted,
  scenario:baseEval.scenario,
  samples:baseEval.samples,
  baseWinCount:baseEval.winCount,
  baseRelativeDeficit:baseEval.relativeDeficit??null,
  baseQuantiles:baseEval.quantiles??null,
  baseHandsPerRound:baseEval.handsPerRound??null,
  provenance:'simulated',
  skippedCandidates,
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
  const holdSig=options.simByActionId?.get('hold');
  return {
   ...initial,
   selectiveSim:{
    triggered:false,
    simByActionId:options.simByActionId,
    simulatedActionIds:[],
    baseWinRate:holdSig?.baseWinRate??null,
    elapsedMs:0,
    budgetExhausted:false,
    scenario:holdSig?.scenario??extractScenarioMeta(state),
    samples:holdSig?.samples??0,
    baseWinCount:holdSig?.winCount??null,
    baseRelativeDeficit:holdSig?.relativeDeficit??null,
    baseQuantiles:holdSig?.quantiles??null,
    baseHandsPerRound:holdSig?.handsPerRound??null,
    provenance:holdSig?.provenance??'unavailable',
    skippedCandidates:[],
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

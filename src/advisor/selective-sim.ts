import {bossScenario,canSellLuchador} from './boss-scenario.js';
import type {GameStateV02} from '../state/model.js';
import {diagnoseUnavailableJokerSwaps,generateShopCandidates,refreshPackCandidatesEv} from './candidate-generator.js';
import type {SwapExclusionDiagnostic} from './candidate-generator.js';
import type {ShopHygieneVetoEntry} from './deck-hygiene.js';
import type {UtilityModelArtifact} from './decision-contract.js';
import {estimateFastBlindMc,FAST_BLIND_MC_DEFAULT_SAMPLES} from './fast-blind-mc.js';
import {classifyHandIntent} from './hand-intent.js';
import {estimateBlindSurvival} from './next-blind-survival.js';
import type {BlindSurvivalEstimate,BlindSurvivalOptions} from './next-blind-survival.js';
import type {PackEvContext} from './pack-ev.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import {effectiveInterestReserve,isFinalBossShop,ownsCashScalingJoker} from './shop-fallback.js';
import {projectUpcomingRound} from './shop-joker-survival.js';
import {inferPrimaryHand} from './skip-tag-strategy.js';
import {computeContinuousDeficit,computeDeficitRelief,computeSurvivalMix,computeTacticalCashReserve,effectiveSimBaseWinRate} from './strategic-features.js';
import type {HorizonCashCacheEntry,LegalSimIntervention,SimulationProvenance,SimulationQuantiles,SimulationScenarioMeta,SimulationSignal} from './strategic-features.js';
import {
 FLAT_MC_REGRESSION_CLAMP_MARGIN,
 FLAT_MC_REGRESSION_MIN_SAMPLES,
 FLAT_MC_REGRESSION_NEXT_BLIND_RESCUE_EPS,
 FLAT_MC_REGRESSION_P50_DROP_THRESHOLD,
 assessShopShadow,
 buildSpanishReason,
 computeEffectiveHoldThreshold,
 interpolateRegimeParams,
 isFlatNonScalingJoker,
 isFlatNonScalingMcRegression,
 toShopRecommendation,
 topPositiveContributions,
 topPositiveContributionsWithWeights,
} from './utility-policy.js';
export {
 FLAT_MC_REGRESSION_CLAMP_MARGIN,
 FLAT_MC_REGRESSION_MIN_SAMPLES,
 FLAT_MC_REGRESSION_NEXT_BLIND_RESCUE_EPS,
 FLAT_MC_REGRESSION_P50_DROP_THRESHOLD,
 isFlatNonScalingJoker,
 isFlatNonScalingMcRegression,
};
import type {FeatureContribution,ScoredShadowCandidate,ShadowShopAssessment,ShadowShopOptions} from './utility-policy.js';
import {UTILITY_MODEL_V2_0_SEED} from './models/utility-v2.0-seed.js';
import {SHOP_REVEAL_TABLE_B2} from './models/shop-reveal-b2.js';
import type {RevealFallbackReason} from './shop-continuation.js';

export const SELECTIVE_SIM_UNCERTAINTY_THRESHOLD=0.65;
export const SELECTIVE_SIM_BUDGET_MS=250;
export const SELECTIVE_SIM_SAMPLES=8 as const;
export const SELECTIVE_SIM_MAX_CANDIDATES=3;
export const FAST_MC_SELECTIVE_SAMPLES=FAST_BLIND_MC_DEFAULT_SAMPLES;
export const FAST_MC_SELECTIVE_MAX_CANDIDATES=4;
export const FAST_MC_SELECTIVE_BUDGET_MS=60;
export const FAST_MC_CACHE_MAX_ENTRIES=64;

export type SelectiveSimEngine='legacy'|'fast-mc';
export type SelectiveSimScenarioReason='binding_boss'|'next_blind'|'scenario_unavailable';

export type SelectiveEstimateFn=(
 state:GameStateV02,
 options:{sampling:'comparison';comparisonSamples:8|16|32|64|128;enteringFromShop:boolean;bossSale?:string;deadlineMs?:number},
)=>BlindSurvivalEstimate;

export interface SelectiveSimOptions {
 shop2B?:boolean|undefined;
 /** PR B2.2: always simulate `observed.nextBlind` as primary scenario (no distant-boss override). */
 nextBlindScenario?:boolean|undefined;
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
 /** Optional injectable monotonic clock (defaults to `performance.now`). */
 now?:(()=>number)|undefined;
}

export type SkippedSimCandidateReason='reveal'|'cutoff'|'budget'|'error'|'scenario_change';

export interface SkippedSimCandidate {
 actionId:string;
 kind:string;
 reason:SkippedSimCandidateReason;
}

export interface SelectiveSimScenarioSelection {
 evalState:GameStateV02;
 bindingBoss:boolean;
 next:SimulationScenarioMeta;
 visibleBoss:SimulationScenarioMeta|null;
 evaluated:SimulationScenarioMeta;
 distance:number|null;
 scenarioReason:SelectiveSimScenarioReason;
}

export interface SelectiveSimResult {
 triggered:boolean;
 simByActionId:ReadonlyMap<string,SimulationSignal>|undefined;
 simulatedActionIds:string[];
 reusedSimulatedActionIds?:string[]|undefined;
 newlySimulatedActionIds?:string[]|undefined;
 baseWinRate:number|null;
 elapsedMs:number;
 budgetExhausted:boolean;
 scenario:SimulationScenarioMeta|null;
 nextScenario?:SimulationScenarioMeta|null|undefined;
 visibleBossScenario?:SimulationScenarioMeta|null|undefined;
 distance?:number|null|undefined;
 scenarioReason?:SelectiveSimScenarioReason|undefined;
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

export interface EvaluatedSim {
 winRate:number;
 spareHandRate:number;
 samples:number;
 winCount:number;
 relativeDeficit?:number|undefined;
 quantiles?:SimulationQuantiles|undefined;
 handsPerRound?:number|undefined;
 scenario:SimulationScenarioMeta;
}

export interface FastMcCacheKeyOptions {
 samples:number;
 strictObservedCounters?:boolean|undefined;
 shop2B?:boolean|undefined;
}

const DECK_SIGNATURE_CACHE=new WeakMap<object,string>();

/** Compute a collision-free deck signature, cached by deck object/array identity. */
export function computeDeckSignature(state:GameStateV02):string {
 const deck=state.observed.deck;
 if(deck.status!=='known')return 'U';
 const val=deck.value;
 if('cards' in val){
  const cached=DECK_SIGNATURE_CACHE.get(val.cards);
  if(cached!==undefined)return cached;
  const sig=val.cards.map(c=>`${c.rank}${c.suit}:${c.enhancement}:${c.edition}:${c.seal}:${c.extraChips}:${c.debuff?1:0}`).join(',');
  DECK_SIGNATURE_CACHE.set(val.cards,sig);
  return sig;
 }
 const cached=DECK_SIGNATURE_CACHE.get(val);
 if(cached!==undefined)return cached;
 const sig=JSON.stringify(val);
 DECK_SIGNATURE_CACHE.set(val,sig);
 return sig;
}

/** Deterministic Fast-MC cache key covering ruleset, samples, flags, deck, and all non-shop observed state. */
export function buildFastMcCacheKey(evalState:GameStateV02,options:FastMcCacheKeyOptions):string {
 const obs=evalState.observed;
 const deckSig=computeDeckSignature(evalState);
 const {shop:_shop,deck:_deck,...rest}=obs;
 return `${evalState.rulesetId}|${options.samples}|${options.strictObservedCounters?1:0}|${options.shop2B===true?1:0}|${deckSig}|${JSON.stringify(rest)}`;
}

/** Deterministic base state key for subset retry invalidation.
 * Any change in runId, shopId, Ante, target, boss, counters, composition, inventory, vouchers/packs, rules, or profile yields a distinct key. */
export function buildShopStateBaseKey(
 state:GameStateV02,
 profileId:string,
 arm:string,
 extraKey='',
):string {
 const obs=state.observed;
 const shopVal=obs.shop.status==='known'?obs.shop.value:null;
 const deckSig=computeDeckSignature(state);
 const {shop:_shop,deck:_deck,...rest}=obs;
 const vouchersPacks=shopVal?{id:shopVal.shopId,v:shopVal.voucherOffers??[],p:shopVal.packOffers??[],pt:shopVal.pricingTags??[],rt:shopVal.rarityTagsSpentOnEntry??false}:null;
 return `${state.runId}|${profileId}|${arm}|${extraKey}|${state.rulesetId}|${deckSig}|${JSON.stringify(rest)}|${JSON.stringify(vouchersPacks)}`;
}

export function extractScenarioMeta(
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

export function blindDistance(kind:SimulationScenarioMeta['blindKind']):number|null {
 if(kind==='small')return 2;
 if(kind==='big')return 1;
 if(kind==='boss')return 0;
 return null;
}

/** Pure scenario selector shared by primary evaluation and subset retries. */
export function selectSelectiveSimScenario(
 state:GameStateV02,
 baseProxy:Pick<PartialScoreProxyEstimate,'logScoreToBoss'|'logScoreToNextBlind'>,
 options:{shop2B?:boolean|undefined;nextBlindScenario?:boolean|undefined}={},
):SelectiveSimScenarioSelection {
 const next=extractScenarioMeta(state);
 const bossState=bossScenario(state);
 const visibleBoss=bossState?extractScenarioMeta(bossState):null;
 const distance=blindDistance(next.blindKind);
 if(options.nextBlindScenario===true){
  const unavailable=next.blindKind==='unknown'||next.ante===null||next.targetChips===null;
  if(unavailable){
   return {
    evalState:state,
    bindingBoss:false,
    next,
    visibleBoss,
    evaluated:next,
    distance,
    scenarioReason:'scenario_unavailable',
   };
  }
  // PR B2.2b: Boss-primary MC when d > 0 and same-Ante Boss is binding (harder than Small/Big),
  // paired with the selective immediate `next_blind` survival guard in `runSelectiveShopSimulation`.
  const bindingBoss=options.shop2B===true
   &&distance!==null
   &&distance>0
   &&bossState!==null
   &&visibleBoss!==null
   &&visibleBoss.targetChips!==null
   &&baseProxy.logScoreToBoss<baseProxy.logScoreToNextBlind;
  const evalState=bindingBoss&&bossState?bossState:state;
  const evaluated=bindingBoss&&visibleBoss?visibleBoss:next;
  const scenarioReason:SelectiveSimScenarioReason=bindingBoss?'binding_boss':'next_blind';
  return {
   evalState,
   bindingBoss,
   next,
   visibleBoss,
   evaluated,
   distance,
   scenarioReason,
  };
 }
 const bindingBoss=options.shop2B===true
  &&baseProxy.logScoreToBoss<baseProxy.logScoreToNextBlind
  &&bossState!==null;
 const evalState=bindingBoss&&bossState?bossState:state;
 const evaluated=bindingBoss&&visibleBoss?visibleBoss:next;
 const scenarioReason:SelectiveSimScenarioReason=next.blindKind==='unknown'||evaluated.targetChips===null
  ?'scenario_unavailable'
  :(bindingBoss?'binding_boss':'next_blind');
 return {evalState,bindingBoss,next,visibleBoss,evaluated,distance,scenarioReason};
}

function isAnteChangingVoucherAction(action:{kind:string;metadata:{catalogId?:string}}):boolean {
 return action.kind==='buy_voucher'
  &&(action.metadata.catalogId==='v_hieroglyph'||action.metadata.catalogId==='v_petroglyph');
}

/** F-02: Allow real Fast-MC simulation of Hieroglyph / Petroglyph in mid/late game (`ante >= 5`)
 * when projectedState cleanly models `(ante - 1, hands - 1 / discards - 1)` with an exact target;
 * in Ante 1-4 (where dropping to Ante 1-3 creates a mirage rescue over buying real jokers) or when
 * the post-voucher target cannot be resolved, keep `scenario_change`. */
function isUnsimulatableAnteVoucher(
 state:GameStateV02,
 candidate:{action:{kind:string;metadata:{catalogId?:string}};projectedState:GameStateV02},
):boolean {
 if(!isAnteChangingVoucherAction(candidate.action))return false;
 const baseNb=state.observed.nextBlind.status==='known'?state.observed.nextBlind.value:null;
 const projNb=candidate.projectedState.observed.nextBlind.status==='known'?candidate.projectedState.observed.nextBlind.value:null;
 if(!baseNb||!projNb||baseNb.ante<5)return true;
 return projNb.ante!==baseNb.ante-1||projNb.target.status!=='known';
}

function resolveFastMcCandidateState(
 candState:GameStateV02,
 boughtJokerCatalogId:string|undefined,
 scenarioSel:SelectiveSimScenarioSelection,
 nextBlindScenario:boolean,
 baseCanSellLuchador:boolean,
 shop2B=false,
):{evalState:GameStateV02;legalIntervention?:LegalSimIntervention|undefined} {
 // BUG-06c: When the player ALREADY owns a sellable Luchador and we are evaluating the Boss Blind,
 // any state that retains a sellable Luchador (including `hold`) can legally sacrifice it on turn 0;
 // states that sell/swap away Luchador face the full undisabled Boss!
 if(shop2B&&baseCanSellLuchador&&scenarioSel.evaluated.blindKind==='boss'&&canSellLuchador(candState)){
  const disabled=bossScenario(candState,true,true);
  if(disabled)return {evalState:disabled,legalIntervention:'luchador_boss_disable'};
 }
 if(nextBlindScenario){
  // At d = 0 (immediate boss), simulate legal Luchador sale via bossScenario(projected, true, true)
  // even when initial margins tie (`logScoreToBoss === logScoreToNextBlind`), only if sellable.
  if(scenarioSel.distance===0&&boughtJokerCatalogId==='luchador'&&!baseCanSellLuchador){
   const disabled=bossScenario(candState,true,true);
   if(disabled)return {evalState:disabled,legalIntervention:'luchador_boss_disable'};
  }
  // At d > 0 with Boss-primary MC (B2.2b), project candidate onto the same Boss scenario
  // without disabling the distant boss for Luchador (avoiding double counting with analytical rescue).
  if(scenarioSel.bindingBoss){
   return {evalState:bossScenario(candState,false)??candState};
  }
  return {evalState:candState};
 }
 if(scenarioSel.bindingBoss){
  if(boughtJokerCatalogId==='luchador'&&canSellLuchador(candState)){
   const disabled=bossScenario(candState,true,true);
   if(disabled)return {evalState:disabled,legalIntervention:'luchador_boss_disable'};
  }
  return {evalState:bossScenario(candState,false)??candState};
 }
 return {evalState:candState};
}

function needsNextBlindGuardCandidate(item:ScoredShadowCandidate,baseBossWinRate:number):boolean {
 const act=item.candidate.action;
 const deltaLogNext=item.features.values.deltaProxyLogScore??0;
 const afterLogNext=item.features.values.proxyLogScoreToNext??0;
 if(deltaLogNext<-0.05&&afterLogNext<0.20)return true;
 if((act.kind==='swap_joker'||act.kind==='sell_joker')&&((deltaLogNext<-0.03&&afterLogNext<0.15)||(baseBossWinRate<=0.15&&afterLogNext<0.35)))return true;
 return false;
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

function evaluateFastMcWithCache(
 evalState:GameStateV02,
 options:{
  samples:8|16|32|64|128;
  deadlineMs:number;
  strictObservedCounters?:boolean|undefined;
  shop2B?:boolean|undefined;
  fastMcCache?:Map<string,EvaluatedSim>|undefined;
  now:()=>number;
 },
):EvaluatedSim|null {
 const cKey=options.fastMcCache
  ?buildFastMcCacheKey(evalState,{
    samples:options.samples,
    strictObservedCounters:options.strictObservedCounters,
    shop2B:options.shop2B,
   })
  :null;
 if(cKey!==null&&options.fastMcCache!.has(cKey)){
  const hit=options.fastMcCache!.get(cKey)!;
  options.fastMcCache!.delete(cKey);
  options.fastMcCache!.set(cKey,hit);
  return hit;
 }
 if(options.now()>=options.deadlineMs)return null;
 const remainingMs=Math.max(0,options.deadlineMs-options.now());
 const est=estimateFastBlindMc(evalState,{
  samples:options.samples,
  deadlineMs:performance.now()+remainingMs,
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
 if(cKey!==null&&options.fastMcCache){
  options.fastMcCache.set(cKey,evaluated);
  while(options.fastMcCache.size>FAST_MC_CACHE_MAX_ENTRIES){
   options.fastMcCache.delete(options.fastMcCache.keys().next().value!);
  }
 }
 return evaluated;
}

/** Run bounded paired Monte Carlo ONLY when the deck is H1-known AND the analytical
 * utility model has high uncertainty (`>= 0.65`), strictly capped at `budgetMs` (default 250 ms).
 * Preserves fairness vs unsimulated/reveal actions by anchoring them to baseline survival (`deltaSimWinRate = 0`). */
export function runSelectiveShopSimulation(
 state:GameStateV02,
 initial:ShadowShopAssessment,
 options:SelectiveSimOptions={},
):SelectiveSimResult {
 const now=options.now??(()=>performance.now());
 const isFastMc=options.engine==='fast-mc';
 const threshold=options.uncertaintyThreshold??(isFastMc?0:SELECTIVE_SIM_UNCERTAINTY_THRESHOLD);
 const budgetMs=options.budgetMs??(isFastMc&&options.shop2B===true?12:undefined)??(isFastMc?FAST_MC_SELECTIVE_BUDGET_MS:SELECTIVE_SIM_BUDGET_MS);
 const maxCandidates=options.maxCandidates??(isFastMc&&options.shop2B===true?2:undefined)??(isFastMc?FAST_MC_SELECTIVE_MAX_CANDIDATES:SELECTIVE_SIM_MAX_CANDIDATES);
 const samples=options.samples??(isFastMc?FAST_MC_SELECTIVE_SAMPLES:SELECTIVE_SIM_SAMPLES);
 const nextBlindScenario=options.nextBlindScenario===true;
 const scenarioSel=selectSelectiveSimScenario(state,initial.baseProxy,{
  shop2B:options.shop2B,
  nextBlindScenario,
 });

 const fastMcCache=options.fastMcCache as Map<string,EvaluatedSim>|undefined;
 const cacheOnlyRetry=isFastMc&&!options.estimate&&Boolean(fastMcCache)&&budgetMs<=0;
 const scenarioUnavailable=nextBlindScenario&&scenarioSel.scenarioReason==='scenario_unavailable';
 if(state.observed.deck.status!=='known'||scenarioUnavailable||initial.uncertainty<threshold||(budgetMs<=0&&!cacheOnlyRetry)){
  return {
   triggered:false,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:0,
   budgetExhausted:false,
   scenario:scenarioSel.next,
   nextScenario:scenarioSel.next,
   visibleBossScenario:scenarioSel.visibleBoss,
   distance:scenarioSel.distance,
   scenarioReason:scenarioSel.scenarioReason,
   samples:0,
   baseWinCount:null,
   baseRelativeDeficit:null,
   baseQuantiles:null,
   baseHandsPerRound:null,
   provenance:'unavailable',
   skippedCandidates:[],
  };
 }

 const started=now();
 const deadlineMs=started+budgetMs;
 const baseCanSellLuchador=(nextBlindScenario||options.shop2B===true)?canSellLuchador(state):false;

 const evaluateOne=(
  candState:GameStateV02,
  boughtJokerCatalogId?:string,
 ):{evaluated:EvaluatedSim;legalIntervention?:LegalSimIntervention|undefined}|null=>{
  if(isFastMc&&!options.estimate){
   const resolved=resolveFastMcCandidateState(candState,boughtJokerCatalogId,scenarioSel,nextBlindScenario,baseCanSellLuchador,options.shop2B===true);
   const evaluated=evaluateFastMcWithCache(resolved.evalState,{
    samples,
    deadlineMs,
    strictObservedCounters:options.strictObservedCounters,
    shop2B:options.shop2B,
    fastMcCache,
    now,
   });
   return evaluated?{evaluated,...(resolved.legalIntervention?{legalIntervention:resolved.legalIntervention}:{})}:null;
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
   evaluated:{
    ...rates,
    scenario:extractScenarioMeta(candState),
   },
  };
 };

 const baseEvalPack=evaluateOne(state);
 const baseEval=baseEvalPack?.evaluated??null;
 if(!baseEval){
  return {
   triggered:true,
   simByActionId:undefined,
   simulatedActionIds:[],
   baseWinRate:null,
   elapsedMs:Number((now()-started).toFixed(2)),
   budgetExhausted:now()>=deadlineMs,
   scenario:scenarioSel.evaluated,
   nextScenario:scenarioSel.next,
   visibleBossScenario:scenarioSel.visibleBoss,
   distance:scenarioSel.distance,
   scenarioReason:scenarioSel.scenarioReason,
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
  ...(baseEval.quantiles!==undefined?{quantiles:baseEval.quantiles,baseQuantiles:baseEval.quantiles}:{}),
  ...(baseEval.handsPerRound!==undefined?{handsPerRound:baseEval.handsPerRound}:{}),
  ...(baseEvalPack?.legalIntervention?{legalIntervention:baseEvalPack.legalIntervention}:{}),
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

 const cashScalerOwned=ownsCashScalingJoker(state);
 const deterministicAll=[];
 for(const item of initial.ranked){
  const act=item.candidate.action;
  if(act.kind==='hold')continue;
  if(act.revealsHiddenInfo){
   // POL-02: When owning Bull/Bootstraps, spending money on reroll/open_pack directly reduces
   // deterministic scoring (chips/mult) on the upcoming blind — simulate its projected cash drop instead of inheriting hold.
   if(!(cashScalerOwned&&act.price>0&&(act.kind==='reroll'||act.kind==='open_pack'))){
    skippedCandidates.push({actionId:act.actionId,kind:act.kind,reason:'reveal'});
    continue;
   }
  }
  if(nextBlindScenario&&isUnsimulatableAnteVoucher(state,item.candidate)){
   skippedCandidates.push({actionId:act.actionId,kind:act.kind,reason:'scenario_change'});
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
  if(now()>=deadlineMs&&!cacheOnlyRetry){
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
  const candEvalPack=evaluateOne(item.candidate.projectedState,item.candidate.boughtJokerCatalogId);
  const candEval=candEvalPack?.evaluated??null;
  if(!candEval){
   if(now()>=deadlineMs){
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
   ...(baseEval.quantiles!==undefined?{baseQuantiles:baseEval.quantiles}:{}),
   ...(candEval.handsPerRound!==undefined?{handsPerRound:candEval.handsPerRound}:{}),
   ...(candEvalPack?.legalIntervention?{legalIntervention:candEvalPack.legalIntervention}:{}),
   provenance:'simulated',
  });
  simulatedActionIds.push(item.candidate.action.actionId);
 }

 // PR B2.2b: selective immediate `next_blind` survival guard when primary MC ran on a harder distant Boss (d > 0).
 // Only triggers when `next_blind` itself is in proxy deficit (`logScoreToNextBlind < 0` with `pBoss < 0.85`)
 // OR a top-K candidate loses meaningful immediate power into a tight `next_blind` (`deltaLogNext < -0.05 && afterLogNext < 0.20`).
 // Uses bounded `guardSamples = min(samples, 16)` on at most 2 risky candidates to protect P95 latency.
 const nextBlindNotTrivial=baseEval.winRate===0&&initial.baseProxy.logScoreToNextBlind<0;
 const guardedTopItems=nextBlindScenario&&scenarioSel.bindingBoss&&isFastMc&&!options.estimate
  ?topDeterministic
   .filter(item=>map.get(item.candidate.action.actionId)?.provenance==='simulated'&&needsNextBlindGuardCandidate(item,baseEval.winRate))
   .slice(0,2)
  :[];
 if(nextBlindScenario&&scenarioSel.bindingBoss&&isFastMc&&!options.estimate&&(nextBlindNotTrivial||guardedTopItems.length>0)){
  const guardSamples=(samples>8?8:samples) as 8|16|32|64|128;
  const baseNextEval=evaluateFastMcWithCache(state,{
   samples:guardSamples,
   deadlineMs,
   strictObservedCounters:options.strictObservedCounters,
   shop2B:options.shop2B,
   fastMcCache,
   now,
  });
  if(baseNextEval){
   const baseNextP=baseNextEval.winRate;
   for(const [actionId,sig] of map.entries()){
    map.set(actionId,{
     ...sig,
     nextBlindBaseWinRate:baseNextP,
     nextBlindCandidateWinRate:baseNextP,
    });
   }
   const itemsForNextMc=baseNextP<0.85&&guardedTopItems.length===0
    ?topDeterministic.filter(item=>map.get(item.candidate.action.actionId)?.provenance==='simulated').slice(0,2)
    :guardedTopItems;
   for(const item of itemsForNextMc){
    const candNextEval=evaluateFastMcWithCache(item.candidate.projectedState,{
     samples:guardSamples,
     deadlineMs,
     strictObservedCounters:options.strictObservedCounters,
     shop2B:options.shop2B,
     fastMcCache,
     now,
    });
    if(!candNextEval)continue;
    const prevSig=map.get(item.candidate.action.actionId)!;
    map.set(item.candidate.action.actionId,{
     ...prevSig,
     nextBlindBaseWinRate:baseNextP,
     nextBlindCandidateWinRate:candNextEval.winRate,
    });
   }
  }
 }

 return {
  triggered:true,
  simByActionId:map,
  simulatedActionIds,
  reusedSimulatedActionIds:[],
  newlySimulatedActionIds:[...simulatedActionIds],
  baseWinRate:baseEval.winRate,
  elapsedMs:Number((now()-started).toFixed(2)),
  budgetExhausted,
  scenario:baseEval.scenario,
  nextScenario:scenarioSel.next,
  visibleBossScenario:scenarioSel.visibleBoss,
  distance:scenarioSel.distance,
  scenarioReason:scenarioSel.scenarioReason,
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
 options:ShadowShopOptions&{
  selectiveSim?:SelectiveSimOptions|false|undefined;
  /** PR B2.6: optional frozen prior model used strictly on pass-1 to keep the top-K MC candidate set invariant. */
  pass1Model?:UtilityModelArtifact|undefined;
 }={},
):SelectiveShopAssessment {
 const now=options.selectiveSim&&typeof options.selectiveSim==='object'&&options.selectiveSim.now
  ?options.selectiveSim.now
  :(()=>performance.now());
 if(options.selectiveSim===false||options.simByActionId){
  const initial=assessShopShadow(state,options);
  const holdSig=options.simByActionId?.get('hold');
  const scenarioSel=selectSelectiveSimScenario(state,initial.baseProxy,{
   shop2B:options.shop2B,
   nextBlindScenario:options.nextBlindScenario,
  });
  return {
   ...initial,
   selectiveSim:{
    triggered:false,
    simByActionId:options.simByActionId,
    simulatedActionIds:[],
    baseWinRate:holdSig?.baseWinRate??null,
    elapsedMs:0,
    budgetExhausted:false,
    scenario:holdSig?.scenario??scenarioSel.next,
    nextScenario:scenarioSel.next,
    visibleBossScenario:scenarioSel.visibleBoss,
    distance:scenarioSel.distance,
    scenarioReason:scenarioSel.scenarioReason,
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

 const started=now();
 const packLegalCache=new Map<string,boolean>();
 const basePackCtx:PackEvContext=options.packContext??{
  simulated:false,
  packLegalCache,
  ...(options.objective?{objective:options.objective}:{}),
 };
 const baseCandidates=options.pregeneratedCandidates??generateShopCandidates(state,basePackCtx,options.shopCal2B?{shopCal2B:true}:undefined);
 const bossProxyCache=options.bossProxyCache??new WeakMap<GameStateV02,PartialScoreProxyEstimate>();
 const horizonCashCache=options.horizonCashCache??new WeakMap<GameStateV02,HorizonCashCacheEntry>();
 const sharedHandIntent=options.handIntent??(()=>{
  const baseIntent=classifyHandIntent(state);
  return (baseIntent.backed.length===0||baseIntent.status==='tie')
   ?classifyHandIntent(state,{deckPrimary:inferPrimaryHand(state)})
   :baseIntent;
 })();
 const sharedCaches={bossProxyCache,horizonCashCache,handIntent:sharedHandIntent};
 const initial=assessShopShadow(state,{
  ...options,
  ...(options.pass1Model?{model:options.pass1Model}:{}),
  ...sharedCaches,
  computeContributions:'none',
  pregeneratedCandidates:baseCandidates,
 });

 const selectiveSim=runSelectiveShopSimulation(state,initial,{
  ...options.selectiveSim,
  ...(options.shop2B===true?{shop2B:true}:{}),
  ...(options.nextBlindScenario===true&&options.selectiveSim?.nextBlindScenario===undefined
   ?{nextBlindScenario:true}
   :{}),
  ...(options.strictObservedCounters&&options.selectiveSim?.strictObservedCounters===undefined
   ?{strictObservedCounters:true}
   :{}),
 });
 if(!selectiveSim.simByActionId){
  const finalNoSim=options.computeContributions==='none'
   ?initial
   :assessShopShadow(state,{
     ...options,
     ...sharedCaches,
     computeContributions:options.computeContributions??'chosen',
     pregeneratedCandidates:baseCandidates,
    });
  return {
   ...finalNoSim,
   elapsedMs:Number((now()-started).toFixed(2)),
   selectiveSim,
  };
 }

 const useMcRegime=Boolean(options.mcRegime||(options.selectiveSim&&options.selectiveSim.engine==='fast-mc'));
 const simCutoff=useMcRegime?0.65:0.85;
 const simHold=selectiveSim.simByActionId.get('hold');
 const effHoldWinRate=effectiveSimBaseWinRate(simHold);
 const survivalMix=options.continuousDeficit===true&&options.calibrated&&effHoldWinRate!==undefined
  ?computeSurvivalMix(state,initial.baseProxy,effHoldWinRate,useMcRegime)
  :undefined;
 const packCtxUnchanged=Boolean(
  options.packContext
  ||(survivalMix
    ?survivalMix.survival<=0
    :(options.calibrated&&effHoldWinRate!==undefined&&effHoldWinRate>=simCutoff)),
 );
 const pass2Candidates=packCtxUnchanged
  ?baseCandidates
  :refreshPackCandidatesEv(
   state,
   baseCandidates,
   options.calibrated
    ?(survivalMix
      ?{
        simulated:survivalMix.survival>0,
        ...(survivalMix.survival>0?{baseWinRate:effHoldWinRate!,baseStable:false}:{}),
        survivalMix:survivalMix.survival,
        packLegalCache,
        ...(options.objective?{objective:options.objective}:{}),
       }
      :{
        simulated:Boolean(effHoldWinRate!==undefined&&effHoldWinRate<simCutoff),
        ...(effHoldWinRate!==undefined&&effHoldWinRate<simCutoff?{baseWinRate:effHoldWinRate,baseStable:false}:{}),
        packLegalCache,
        ...(options.objective?{objective:options.objective}:{}),
       })
    :{
      simulated:Boolean(simHold),
      ...(effHoldWinRate!==undefined?{baseWinRate:effHoldWinRate,baseStable:effHoldWinRate>=0.9}:{}),
      packLegalCache,
      ...(options.objective?{objective:options.objective}:{}),
     },
  );
 const refined=assessShopShadow(state,{
  ...options,
  ...sharedCaches,
  computeContributions:options.computeContributions??'chosen',
  simByActionId:selectiveSim.simByActionId,
  ...(useMcRegime?{mcRegime:true}:{}),
  pregeneratedCandidates:pass2Candidates,
 });
 return {
  ...refined,
  elapsedMs:Number((now()-started).toFixed(2)),
  selectiveSim,
 };
}

const CARD_OFFER_ACTION_KINDS=new Set([
 'buy_joker','swap_joker','buy_playing_card','buy_use_planet','buy_use_tarot','buy_consumable',
]);

export interface SubsetShopRetryOptions {
 maxCandidates:number;
 samples:8|16|32|64|128;
 budgetMs:number;
 isFastMc:boolean;
 prevState?:GameStateV02|undefined;
 fastMcCache?:Map<string,unknown>|undefined;
 now?:(()=>number)|undefined;
}

function offerContentSignature(offer:{
 offerId:string;
 catalogId:string;
 kind:string;
 price:unknown;
 edition:unknown;
 stickers:unknown;
 couponed?:boolean|undefined;
 counters?:unknown;
 card?:unknown;
}):string {
 return JSON.stringify([
  offer.offerId,
  offer.catalogId,
  offer.kind,
  offer.price,
  offer.edition,
  offer.stickers,
  Boolean(offer.couponed),
  offer.counters??null,
  offer.card??null,
 ]);
}

/** Pure subset-offer retry evaluator unified from `advice.mjs`:
 * removes excluded card offers, validates surviving offer payloads against `prevState`,
 * reuses prior MC simulations, simulates only newly promoted top-K
 * candidates within remaining budget, keeps `skippedCandidates` strictly disjoint from `simulatedActionIds`,
 * and finalizes ranking + Spanish reason consistently with `assessShopWithSelectiveSim`.
 * Returns `null` if a full re-evaluation is required. */
export function evaluateSubsetShopRetry(
 prev:SelectiveShopAssessment,
 currentState:GameStateV02,
 shadowOptions:ShadowShopOptions,
 retryOptions:SubsetShopRetryOptions,
):SelectiveShopAssessment|null {
 const now=retryOptions.now??(()=>performance.now());
 const curShop=currentState.observed.shop.status==='known'?currentState.observed.shop.value:null;
 if(!curShop)return null;
 if(retryOptions.prevState){
  const prevState=retryOptions.prevState;
  const prevShop=prevState.observed.shop.status==='known'?prevState.observed.shop.value:null;
  if(!prevShop||prevState.runId!==currentState.runId||prevShop.shopId!==curShop.shopId)return null;
  const prevNext=extractScenarioMeta(prevState);
  const curNext=extractScenarioMeta(currentState);
  if(prevNext.blindKind!==curNext.blindKind||prevNext.ante!==curNext.ante||prevNext.bossName!==curNext.bossName||prevNext.targetChips!==curNext.targetChips){
   return null;
  }
  const prevById=new Map(prevShop.cardOffers.map(o=>[o.offerId,offerContentSignature(o)]));
  for(const offer of curShop.cardOffers){
   const prevSig=prevById.get(offer.offerId);
   if(prevSig===undefined||prevSig!==offerContentSignature(offer))return null;
  }
 }
 const nextBlindScenario=shadowOptions.nextBlindScenario===true;
 const curCardOfferIds=new Set(curShop.cardOffers.map(c=>c.offerId));
 const filteredRanked=prev.ranked.filter(entry=>{
  const act=entry.candidate.action;
  if(!CARD_OFFER_ACTION_KINDS.has(act.kind))return true;
  return Boolean(act.offerId&&curCardOfferIds.has(act.offerId));
 });
 if(filteredRanked.length===0)return null;

 const prevSimulatedSet=new Set(prev.selectiveSim.simulatedActionIds);
 const remainingDetAll=filteredRanked.filter(r=>
  r.candidate.action.kind!=='hold'
  &&!r.candidate.action.revealsHiddenInfo
  &&!(nextBlindScenario&&isUnsimulatableAnteVoucher(currentState,r.candidate)),
 );
 const remainingTopDet=remainingDetAll.slice(0,retryOptions.maxCandidates);
 const deltaToSim=prev.selectiveSim.triggered
  ?remainingTopDet.filter(r=>!prevSimulatedSet.has(r.candidate.action.actionId))
  :[];

 const filteredIds=new Set(filteredRanked.map(r=>r.candidate.action.actionId));
 const reusedSimulatedIds=prev.selectiveSim.simulatedActionIds.filter(id=>filteredIds.has(id));

 const buildDisjointSkipped=(
  simulatedSet:ReadonlySet<string>,
  extraSkipped:readonly SkippedSimCandidate[]=[],
 ):SkippedSimCandidate[]=>{
  const seen=new Set<string>();
  const out:SkippedSimCandidate[]=[];
  const pushUnique=(entry:SkippedSimCandidate)=>{
   if(simulatedSet.has(entry.actionId)||seen.has(entry.actionId))return;
   seen.add(entry.actionId);
   out.push(entry);
  };
  for(const r of filteredRanked){
   if(r.candidate.action.revealsHiddenInfo){
    pushUnique({actionId:r.candidate.action.actionId,kind:r.candidate.action.kind,reason:'reveal'});
   } else if(nextBlindScenario&&isUnsimulatableAnteVoucher(currentState,r.candidate)){
    pushUnique({actionId:r.candidate.action.actionId,kind:r.candidate.action.kind,reason:'scenario_change'});
   }
  }
  for(const r of remainingDetAll.slice(retryOptions.maxCandidates)){
   pushUnique({actionId:r.candidate.action.actionId,kind:r.candidate.action.kind,reason:'cutoff'});
  }
  for(const ex of extraSkipped)pushUnique(ex);
  return out;
 };

 if(deltaToSim.length===0){
  const model=shadowOptions.model??UTILITY_MODEL_V2_0_SEED;
  const holdScored=filteredRanked.find(r=>r.candidate.action.kind==='hold')??filteredRanked[0]!;
  const objective=shadowOptions.objective;
  const reserve=objective?.purchaseReserve;
  const fitsObjective=(item:ScoredShadowCandidate)=>{
   if(objective?.need==='save')return false;
   if(reserve===undefined)return true;
   const act=item.candidate.action;
   if(act.price===0||(item.candidate.immediateNetCashGain??-1)>=0)return true;
   return act.moneyAfter===null||act.moneyAfter>=reserve;
  };
  const bestNonHold=filteredRanked.find(r=>r.candidate.action.kind!=='hold'&&fitsObjective(r));
  const baseHoldThreshold=prev.effectiveHoldThreshold??model.regimes[prev.regime]?.holdThreshold??0.25;
  const activeHoldWeight=prev.regimeMix
   ?interpolateRegimeParams(model,{survival:prev.regimeMix.survival,otherRegime:prev.regimeMix.endgame>0?'endgame':'growth'}).weights.isHoldAction??0
   :(model.regimes[prev.regime]?.weights.isHoldAction??0);
  const effHoldWin=effectiveSimBaseWinRate(prev.selectiveSim.simByActionId?.get('hold'));
  const holdThreshold=computeEffectiveHoldThreshold({
   baseThreshold:baseHoldThreshold,
   holdActionWeight:activeHoldWeight,
   isFinalBoss:isFinalBossShop(currentState),
   ownsCashScaler:ownsCashScalingJoker(currentState),
   effHoldWinRate:effHoldWin,
   bestNonHold,
   shop2B:shadowOptions.shop2B===true,
  });
  const chosen=bestNonHold&&bestNonHold.marginOverHold>=holdThreshold?bestNonHold:holdScored;
  if(chosen.topContributions.length===0){
   if(prev.regimeMix){
    const otherRegime:'growth'|'endgame'=prev.regimeMix.endgame>0?'endgame':'growth';
    const eff=interpolateRegimeParams(model,{survival:prev.regimeMix.survival,otherRegime});
    chosen.topContributions=topPositiveContributionsWithWeights(chosen.features,holdScored.features,eff.weights);
   } else {
    chosen.topContributions=topPositiveContributions(chosen.features,holdScored.features,model);
   }
  }
  const mergedSim=prev.selectiveSim.simByActionId
   ?new Map([...prev.selectiveSim.simByActionId.entries()].filter(([k])=>filteredIds.has(k)))
   :undefined;
  const chosenSim=mergedSim?.get(chosen.candidate.action.actionId);
  const baseInterestCapReserve=effectiveInterestReserve(currentState)??25;
  const chosenIsVerifiable=chosen.candidate.action.kind!=='hold'&&!chosen.candidate.action.revealsHiddenInfo;
  const tacticalReserve=reserve??computeTacticalCashReserve(currentState,prev.baseProxy,prev.regime,chosenSim,{
   calibrated:shadowOptions.calibrated,
   mcRegime:shadowOptions.mcRegime,
   shop2B:shadowOptions.shop2B,
   nextBlindScenario,
   continuousDeficit:shadowOptions.continuousDeficit,
   deltaLogNext:chosen.features.values.deltaProxyLogScore,
   deltaLogBoss:chosen.features.values.deltaProxyLogBoss,
   verifiableAction:chosenIsVerifiable,
   manualReserve:reserve,
  });
  const chosenReason=objective?.need==='save'&&chosen.candidate.action.kind==='hold'
   ?`Plan activo de ahorro: conserva ${chosen.candidate.action.moneyAfter??0} para una compra posterior.`
   :buildSpanishReason(chosen,prev.regime,prev.baseProxy,chosenSim,{baseInterestCapReserve,tacticalReserve});
  const reusedSet=new Set(reusedSimulatedIds);
  const nextSkipped=buildDisjointSkipped(reusedSet);
  return {
   ...prev,
   ranked:filteredRanked,
   selectedAction:chosen.candidate.action,
   shop:toShopRecommendation(chosen,chosenReason),
   elapsedMs:0,
   selectiveSim:{
    ...prev.selectiveSim,
    simByActionId:mergedSim,
    simulatedActionIds:reusedSimulatedIds,
    reusedSimulatedActionIds:reusedSimulatedIds,
    newlySimulatedActionIds:[],
    skippedCandidates:nextSkipped,
    elapsedMs:0,
    budgetExhausted:false,
   },
  };
 }

 if(!retryOptions.isFastMc||!prev.selectiveSim.simByActionId||prev.selectiveSim.baseWinRate===null){
  return null;
 }

 const deltaStarted=now();
 const deltaDeadline=deltaStarted+Math.max(0,retryOptions.budgetMs);
 const fastMcCache=retryOptions.fastMcCache as Map<string,EvaluatedSim>|undefined;
 const scenarioSel=selectSelectiveSimScenario(currentState,prev.baseProxy,{
  shop2B:shadowOptions.shop2B,
  nextBlindScenario,
 });
 const baseCanSellLuchador=(nextBlindScenario||shadowOptions.shop2B===true)?canSellLuchador(currentState):false;

 const mergedSim=new Map<string,SimulationSignal>();
 for(const [k,v] of prev.selectiveSim.simByActionId.entries()){
  if(filteredIds.has(k))mergedSim.set(k,v);
 }
 const nextSimulatedIds=[...reusedSimulatedIds];
 const newlySimulatedIds:string[]=[];
 const extraSkipped:SkippedSimCandidate[]=[];
 let deltaBudgetExhausted=false;

 const prevHoldNextP=mergedSim.get('hold')?.nextBlindBaseWinRate;
 let baseNextPForDelta:number|undefined=prevHoldNextP;
 for(const entry of deltaToSim){
  const candState=entry.candidate.projectedState;
  const resolved=resolveFastMcCandidateState(
   candState,
   entry.candidate.boughtJokerCatalogId,
   scenarioSel,
   nextBlindScenario,
   baseCanSellLuchador,
   shadowOptions.shop2B===true,
  );
  const evaluated=evaluateFastMcWithCache(resolved.evalState,{
   samples:retryOptions.samples,
   deadlineMs:deltaDeadline,
   strictObservedCounters:shadowOptions.strictObservedCounters,
   shop2B:shadowOptions.shop2B,
   fastMcCache,
   now,
  });
  if(evaluated){
   let nextBlindFields:{nextBlindBaseWinRate:number;nextBlindCandidateWinRate:number}|undefined;
   if(nextBlindScenario&&scenarioSel.bindingBoss){
    const guardSamples=(retryOptions.samples>8?8:retryOptions.samples) as 8|16|32|64|128;
    const needGuard=(prev.selectiveSim.baseWinRate===0&&prev.baseProxy.logScoreToNextBlind<0)
     ||needsNextBlindGuardCandidate(entry,prev.selectiveSim.baseWinRate)
     ||(baseNextPForDelta!==undefined&&baseNextPForDelta<0.85);
    if(needGuard){
     if(baseNextPForDelta===undefined){
      const baseNextEval=evaluateFastMcWithCache(currentState,{
       samples:guardSamples,
       deadlineMs:deltaDeadline,
       strictObservedCounters:shadowOptions.strictObservedCounters,
       shop2B:shadowOptions.shop2B,
       fastMcCache,
       now,
      });
      if(baseNextEval){
       baseNextPForDelta=baseNextEval.winRate;
       for(const [k,v] of mergedSim.entries()){
        if(v.nextBlindBaseWinRate===undefined){
         mergedSim.set(k,{...v,nextBlindBaseWinRate:baseNextPForDelta,nextBlindCandidateWinRate:baseNextPForDelta});
        }
       }
      }
     }
     if(baseNextPForDelta!==undefined){
      const candNextEval=evaluateFastMcWithCache(candState,{
       samples:guardSamples,
       deadlineMs:deltaDeadline,
       strictObservedCounters:shadowOptions.strictObservedCounters,
       shop2B:shadowOptions.shop2B,
       fastMcCache,
       now,
      });
      nextBlindFields={
       nextBlindBaseWinRate:baseNextPForDelta,
       nextBlindCandidateWinRate:candNextEval?candNextEval.winRate:baseNextPForDelta,
      };
     }
    } else if(baseNextPForDelta!==undefined){
     nextBlindFields={nextBlindBaseWinRate:baseNextPForDelta,nextBlindCandidateWinRate:baseNextPForDelta};
    }
   }
   mergedSim.set(entry.candidate.action.actionId,{
    baseWinRate:prev.selectiveSim.baseWinRate,
    candidateWinRate:evaluated.winRate,
    candidateSpareHandRate:evaluated.spareHandRate,
    ...(nextBlindFields??{}),
    scenario:evaluated.scenario,
    samples:evaluated.samples,
    winCount:evaluated.winCount,
    ...(evaluated.relativeDeficit!==undefined?{relativeDeficit:evaluated.relativeDeficit}:{}),
    ...(evaluated.quantiles!==undefined?{quantiles:evaluated.quantiles}:{}),
    ...(prev.selectiveSim.baseQuantiles?{baseQuantiles:prev.selectiveSim.baseQuantiles}:{}),
    ...(evaluated.handsPerRound!==undefined?{handsPerRound:evaluated.handsPerRound}:{}),
    ...(resolved.legalIntervention?{legalIntervention:resolved.legalIntervention}:{}),
    provenance:'simulated',
   });
   nextSimulatedIds.push(entry.candidate.action.actionId);
   newlySimulatedIds.push(entry.candidate.action.actionId);
  } else {
   const hitBudget=now()>=deltaDeadline;
   if(hitBudget)deltaBudgetExhausted=true;
   extraSkipped.push({
    actionId:entry.candidate.action.actionId,
    kind:entry.candidate.action.kind,
    reason:hitBudget?'budget':'error',
   });
  }
 }

 const nextSimulatedSet=new Set(nextSimulatedIds);
 const nextSkipped=buildDisjointSkipped(nextSimulatedSet,extraSkipped);
 const rescored=assessShopShadow(currentState,{
  ...shadowOptions,
  computeContributions:shadowOptions.computeContributions??'chosen',
  simByActionId:mergedSim,
  pregeneratedCandidates:filteredRanked.map(r=>r.candidate),
 });
 const deltaElapsed=Number((now()-deltaStarted).toFixed(2));
 return {
  ...rescored,
  elapsedMs:deltaElapsed,
  selectiveSim:{
   ...prev.selectiveSim,
   simByActionId:mergedSim,
   simulatedActionIds:nextSimulatedIds,
   reusedSimulatedActionIds:reusedSimulatedIds,
   newlySimulatedActionIds:newlySimulatedIds,
   elapsedMs:deltaElapsed,
   budgetExhausted:deltaBudgetExhausted,
   skippedCandidates:nextSkipped,
   nextScenario:scenarioSel.next,
   visibleBossScenario:scenarioSel.visibleBoss,
   distance:scenarioSel.distance,
   scenarioReason:scenarioSel.scenarioReason,
  },
 };
}

export interface AuditTraceCandidateDetail {
 actionId:string;
 kind:string;
 rank:number;
 marginOverHold:number;
 hygieneCost?:number|undefined;
 swapActionValue?:number|undefined;
 provenance:SimulationProvenance;
 hasOwnMC:boolean;
 targetChips:number|null;
 samples:number|null;
 winCount:number|null;
 relativeDeficit:number|null;
 deficitLoss?:number|null|undefined;
 deficitRelief?:number|null|undefined;
 quantiles:SimulationQuantiles|null;
 spareHandRate:number|null;
 topContributions:FeatureContribution[];
}

export interface AuditTraceCompactCandidate {
 actionId:string;
 kind:string;
 rank:number;
 marginOverHold:number;
 hygieneCost?:number|undefined;
 skipReason:SkippedSimCandidateReason|null;
}

export interface AuditTraceMissedSwapBeforeMc {
 actionId:string;
 rank:number;
 marginOverHold:number;
 deltaProxyLogScore:number;
 addsActiveXMult:number;
}

export interface AuditTraceSwapDiagnostics {
 illegal:SwapExclusionDiagnostic[];
 bridgeUnsupported:SwapExclusionDiagnostic[];
 hygieneVetoes:readonly ShopHygieneVetoEntry[];
 missedPromisingBeforeMc:AuditTraceMissedSwapBeforeMc[];
}

export interface DecisionAuditTrace {
 schemaVersion:'b2.1-trace-v1';
 next:SimulationScenarioMeta|null;
 visibleBoss:SimulationScenarioMeta|null;
 evaluated:SimulationScenarioMeta|null;
 distance:number|null;
 scenarioReason:SelectiveSimScenarioReason;
 selectedActionId:string;
 regime:ShadowShopAssessment['regime'];
 regimeMix:{survival:number;growth:number;endgame:number};
 holdThreshold:number;
 marginBeforeThreshold:number;
 passedThreshold:boolean;
 moneyBefore:number|null;
 moneyAfter:number|null;
 tacticalReserve:number;
 interestCapReserve:number|null;
 interestLost:number;
 elapsedMs:number;
 simElapsedMs:number;
 detailedCandidates:AuditTraceCandidateDetail[];
 otherCandidates:AuditTraceCompactCandidate[];
 swapDiagnostics?:AuditTraceSwapDiagnostics|undefined;
 evFallback?:boolean|undefined;
 evFallbackReason?:RevealFallbackReason|undefined;
 revealContinuationActive?:boolean|undefined;
 revealTableVersion?:string|undefined;
 revealTableHash?:string|undefined;
}

/** On-demand detailed decision audit trace (kept strictly off the normal hot path unless requested). */
export function buildDecisionAuditTrace(
 state:GameStateV02,
 assessment:SelectiveShopAssessment,
 options:{
  model?:ShadowShopOptions['model'];
  calibrated?:boolean|undefined;
  mcRegime?:boolean|undefined;
  shop2B?:boolean|undefined;
  nextBlindScenario?:boolean|undefined;
  continuousDeficit?:boolean|undefined;
  swapOpportunityCost?:boolean|undefined;
  cashOnce?:boolean|undefined;
  revealContinuation?:boolean|undefined;
 }={},
):DecisionAuditTrace {
 const model=options.model??UTILITY_MODEL_V2_0_SEED;
 const holdThreshold=assessment.effectiveHoldThreshold??model.regimes[assessment.regime].holdThreshold;
 const holdEntry=assessment.ranked.find(r=>r.candidate.action.kind==='hold')??assessment.ranked[0]!;
 const chosenEntry=assessment.ranked.find(r=>r.candidate.action.actionId===assessment.selectedAction.actionId)??holdEntry;
 const bestAlt=assessment.ranked.find(r=>r.candidate.action.kind!=='hold')??null;
 const simMap=assessment.selectiveSim.simByActionId;
 const holdSim=simMap?.get('hold');
 const simulatedSet=new Set(assessment.selectiveSim.simulatedActionIds);
 const skipById=new Map(assessment.selectiveSim.skippedCandidates.map(s=>[s.actionId,s.reason]));

 const detailIds=new Set<string>(['hold',chosenEntry.candidate.action.actionId,...simulatedSet]);
 if(bestAlt)detailIds.add(bestAlt.candidate.action.actionId);

 const activeWeights=assessment.regimeMix
  ?interpolateRegimeParams(model,{
    survival:assessment.regimeMix.survival,
    otherRegime:assessment.regimeMix.endgame>0?'endgame':'growth',
   }).weights
  :model.regimes[assessment.regime].weights;

 const detailedCandidates:AuditTraceCandidateDetail[]=[];
 const otherCandidates:AuditTraceCompactCandidate[]=[];
 for(let i=0;i<assessment.ranked.length;i++){
  const item=assessment.ranked[i]!;
  const act=item.candidate.action;
  if(detailIds.has(act.actionId)){
   const sig=simMap?.get(act.actionId);
   const provenance:SimulationProvenance=sig?.provenance??'unavailable';
   const hasOwnMC=provenance==='simulated';
   const contribs=item.topContributions.length>0||act.kind==='hold'
    ?item.topContributions
    :topPositiveContributionsWithWeights(item.features,holdEntry.features,activeWeights);
   const deficitLoss=options.continuousDeficit?computeContinuousDeficit(sig):undefined;
   const deficitRelief=options.continuousDeficit?(act.kind==='hold'?0:computeDeficitRelief(holdSim,sig).relief):undefined;
   detailedCandidates.push({
    actionId:act.actionId,
    kind:act.kind,
    rank:i+1,
    marginOverHold:item.marginOverHold,
    ...(options.swapOpportunityCost?{
     hygieneCost:item.hygieneCost??0,
     ...(act.kind==='swap_joker'?{swapActionValue:item.features.values.isSwapAction??1}:{}),
    }:{}),
    provenance,
    hasOwnMC,
    targetChips:sig?.scenario?.targetChips??null,
    samples:sig?.samples??null,
    winCount:sig?.winCount??null,
    relativeDeficit:sig?.relativeDeficit??null,
    ...(options.continuousDeficit?{deficitLoss:deficitLoss??null,deficitRelief:deficitRelief??null}:{}),
    quantiles:sig?.quantiles??null,
    spareHandRate:sig?.candidateSpareHandRate??null,
    topContributions:contribs.slice(0,8),
   });
  } else {
   otherCandidates.push({
    actionId:act.actionId,
    kind:act.kind,
    rank:i+1,
    marginOverHold:item.marginOverHold,
    ...(options.swapOpportunityCost?{hygieneCost:item.hygieneCost??0}:{}),
    skipReason:skipById.get(act.actionId)??null,
   });
  }
 }

 const moneyBefore=state.observed.money.status==='known'?state.observed.money.value:null;
 const chosenSim=simMap?.get(chosenEntry.candidate.action.actionId);
 const chosenIsVerifiable=chosenEntry.candidate.action.kind!=='hold'&&!chosenEntry.candidate.action.revealsHiddenInfo;
 const tacticalReserve=computeTacticalCashReserve(state,assessment.baseProxy,assessment.regime,chosenSim,{
  calibrated:options.calibrated??true,
  mcRegime:options.mcRegime??true,
  shop2B:options.shop2B??true,
  ...(options.nextBlindScenario?{nextBlindScenario:true}:{}),
  ...(options.continuousDeficit?{continuousDeficit:true}:{}),
  deltaLogNext:chosenEntry.features.values.deltaProxyLogScore,
  deltaLogBoss:chosenEntry.features.values.deltaProxyLogBoss,
  verifiableAction:chosenIsVerifiable,
 });
 let swapDiagnostics:AuditTraceSwapDiagnostics|undefined;
 if(options.swapOpportunityCost){
  const unavailable=diagnoseUnavailableJokerSwaps(state);
  const illegal=unavailable.filter(u=>u.category==='illegal');
  const bridgeUnsupported=unavailable.filter(u=>u.category==='bridgeUnsupported');
  const missedPromisingBeforeMc:AuditTraceMissedSwapBeforeMc[]=[];
  for(let i=0;i<assessment.ranked.length;i++){
   const item=assessment.ranked[i]!;
   const act=item.candidate.action;
   if(act.kind!=='swap_joker')continue;
   if(skipById.get(act.actionId)!=='cutoff')continue;
   const deltaProxy=item.features.values.deltaProxyLogScore??0;
   const addX=item.features.values.addsActiveXMult??0;
   if(item.marginOverHold>0||deltaProxy>0.05||addX>0){
    missedPromisingBeforeMc.push({
     actionId:act.actionId,
     rank:i+1,
     marginOverHold:item.marginOverHold,
     deltaProxyLogScore:deltaProxy,
     addsActiveXMult:addX,
    });
   }
  }
  swapDiagnostics={
   illegal,
   bridgeUnsupported,
   hygieneVetoes:assessment.hygieneVetoes??[],
   missedPromisingBeforeMc,
  };
 }
 return {
  schemaVersion:'b2.1-trace-v1',
  next:assessment.selectiveSim.nextScenario??extractScenarioMeta(state),
  visibleBoss:assessment.selectiveSim.visibleBossScenario??null,
  evaluated:assessment.selectiveSim.scenario,
  distance:assessment.selectiveSim.distance??null,
  scenarioReason:assessment.selectiveSim.scenarioReason??'next_blind',
  selectedActionId:assessment.selectedAction.actionId,
  regime:assessment.regime,
  regimeMix:assessment.regimeMix??{
   survival:assessment.regime==='survival'?1:0,
   growth:assessment.regime==='growth'?1:0,
   endgame:assessment.regime==='endgame'?1:0,
  },
  holdThreshold,
  marginBeforeThreshold:bestAlt?bestAlt.marginOverHold:0,
  passedThreshold:Boolean(bestAlt&&bestAlt.marginOverHold>=holdThreshold&&chosenEntry.candidate.action.kind!=='hold'),
  moneyBefore,
  moneyAfter:chosenEntry.candidate.action.moneyAfter,
  tacticalReserve,
  interestCapReserve:effectiveInterestReserve(state),
  interestLost:chosenEntry.candidate.action.interestLost,
  elapsedMs:assessment.elapsedMs,
  simElapsedMs:assessment.selectiveSim.elapsedMs,
  detailedCandidates,
  otherCandidates,
  ...(swapDiagnostics?{swapDiagnostics}:{}),
  ...(options.revealContinuation||assessment.evFallback!==undefined?{
   evFallback:assessment.evFallback??false,
   ...(assessment.evFallbackReason?{evFallbackReason:assessment.evFallbackReason}:{}),
   revealContinuationActive:assessment.revealContinuationActive??false,
   revealTableVersion:SHOP_REVEAL_TABLE_B2.tableVersion,
   revealTableHash:SHOP_REVEAL_TABLE_B2.tableHash,
  }:{}),
 };
}

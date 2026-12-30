import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import type {HandId} from '../catalog/initial.js';
import {inspectDeckMaterial} from '../state/deck-material.js';
import type {Fact,GameStateV02,JokerInstance} from '../state/model.js';
import {computeBossDistance,currentAnteBoss} from './boss-scenario.js';
import type {BossDistanceInfo} from './boss-scenario.js';
import type {GeneratedShopCandidate} from './candidate-generator.js';
import {FEATURE_SCHEMA_VERSION} from './decision-contract.js';
import type {StrategicFeatureVector,StrategicRegime} from './decision-contract.js';
import {estimatePartialRunScore} from './partial-score-proxy.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import {
 ECON_JOKERS,ECON_VOUCHERS,PERSISTENT_RESOURCE_VOUCHERS,SURPLUS_SCALING_VOUCHERS,
 TIER0_UTILITY_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,UNMODELED_ACTIVE_ECON_JOKERS,
 effectiveInterestReserve,isFinalBossShop,ownsCashScalingJoker,projectEconomicHorizon,projectEconomicHorizonBreakdown,shopAnte,
} from './shop-fallback.js';
import type {EconomicHorizonBreakdown} from './shop-fallback.js';
import {inferPrimaryHand} from './skip-tag-strategy.js';
import {classifyHandIntent} from './hand-intent.js';
import type {HandIntentClassification} from './hand-intent.js';
import {normalizeCanonicalJokerId} from './shadow22/contract.js';
import {predictStateValue} from './value-estimator.js';
import type {StateValuePrediction,ValueEstimatorArtifact} from './value-estimator.js';

const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;
const clamp=(x:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,x));

const DECAYING_LATE_JOKERS=new Set(['popcorn','ice_cream','selzer']);
const UNIVERSAL_SCALING_XMULT=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard',
 'card_sharp','ramen','photograph','baseball','steel_joker','drivers_license',
 'triboulet','canio','caino','yorick',
]);
const DECK_DEPENDENT_XMULT_JOKERS=new Set([
 'baron','steel_joker','drivers_license','blackboard','photograph','triboulet',
 'flower_pot','seeing_double','bloodstone','ancient','idol',
]);
/** F-03: 1-round debuff/restriction bosses that temporarily mask a permanent Joker's scoring power. */
const TEMPORARY_COUNTER_BOSSES=new Set([
 'the_plant','the_head','the_goad','the_window','the_club','the_pillar',
 'the_eye','the_needle','the_mouth','the_psychic','the_water','crimson_heart',
]);
const CHIPS_RAMP_SCALERS=new Set(['runner','square','castle','wee']);
const MULT_RAMP_SCALERS=new Set(['green_joker','ride_the_bus','trousers','spare_trousers','flash','ceremonial','red_card']);
const XMULT_RAMP_SCALERS=new Set(['hologram','constellation','vampire','obelisk','lucky_cat','glass','caino','canio','yorick','madness']);

function stripBossForNeutralHorizon(state:GameStateV02):GameStateV02 {
 const nb=state.observed.nextBlind;
 const vb=state.observed.visibleBoss;
 const neutralNb=nb.status==='known'&&nb.value.kind==='boss'
  ?{...nb,value:{...nb.value,bossId:{status:'known' as const,source:'manual' as const,value:'none'}}}
  :nb;
 const neutralVb=vb.status==='known'&&vb.value.kind==='boss'
  ?{...vb,value:{...vb.value,bossId:{status:'known' as const,source:'manual' as const,value:'none'}}}
  :vb;
 return {
  ...state,
  observed:{
   ...state.observed,
   nextBlind:neutralNb,
   visibleBoss:neutralVb,
  },
 };
}

/** F-07: Strictly H1 check for an owned ramp scaler that remained near its base counter into Ante 5+.
 * Never fires on unknown counters and excludes Campfire (which resets to X1.0 after every boss). */
function isStagnantOwnedRampScaler(
 inst:JokerInstance|undefined,
 normId:string,
 ante:number,
 ctx:Extract<NonNullable<GameStateV02['observed']['jokerContext']>,{status:'known'}>['value']|undefined,
 handIntent?:HandIntentClassification|undefined,
):boolean {
 if(!inst||ante<5||normId==='campfire')return false;
 if(CHIPS_RAMP_SCALERS.has(normId)){
  const chips=value(inst.counters.chips);
  return chips!==undefined&&chips<=15;
 }
 if(MULT_RAMP_SCALERS.has(normId)){
  const mult=value(inst.counters.mult)??value(inst.counters.greenMult);
  return mult!==undefined&&mult<=(ante>=7?6:4);
 }
 if(normId==='fortune_teller'){
  const tarots=value(ctx?.tarotsUsed);
  return tarots!==undefined&&tarots<=4;
 }
 if(normId==='supernova'){
  const maxUses=handIntent?.maxUses;
  return maxUses!==undefined&&maxUses<=4;
 }
 if(XMULT_RAMP_SCALERS.has(normId)){
  const x100=value(inst.counters.x100);
  return x100!==undefined&&x100<=(ante>=6?110:100);
 }
 return false;
}

export type SimulationProvenance='simulated'|'inherited'|'unavailable';
export type LegalSimIntervention='luchador_boss_disable';

export interface SimulationScenarioMeta {
 blindKind:'small'|'big'|'boss'|'unknown';
 ante:number|null;
 bossName:string|null;
 targetChips:number|null;
}

export interface SimulationQuantiles {
 p10:number;
 p50:number;
 p90:number;
}

export interface SimulationSignal {
 baseWinRate:number;
 candidateWinRate:number;
 candidateSpareHandRate:number;
 /** PR B2.2b: optional selective immediate-blind guard winRates when primary MC simulated a harder distant Boss (d > 0). */
 nextBlindBaseWinRate?:number|undefined;
 nextBlindCandidateWinRate?:number|undefined;
 scenario?:SimulationScenarioMeta|undefined;
 samples?:number|undefined;
 winCount?:number|undefined;
 relativeDeficit?:number|undefined;
 quantiles?:SimulationQuantiles|undefined;
 baseQuantiles?:SimulationQuantiles|undefined;
 handsPerRound?:number|undefined;
 provenance?:SimulationProvenance|undefined;
 legalIntervention?:LegalSimIntervention|undefined;
}

/** Effective baseline MC survival for regime/reserve: `min(pPrimary, pNextBlind)` when selective next-blind guard ran. */
export function effectiveSimBaseWinRate(sim?:SimulationSignal|undefined):number|undefined {
 if(!sim||!Number.isFinite(sim.baseWinRate))return undefined;
 if(sim.nextBlindBaseWinRate!==undefined&&Number.isFinite(sim.nextBlindBaseWinRate)){
  return Math.min(sim.baseWinRate,sim.nextBlindBaseWinRate);
 }
 return sim.baseWinRate;
}

/** PR B2.5b: resolve explicit or pre-B2.6 inherited weight for `liquidityDeltaNorm` without modifying `utility-v2.1-bt.ts`.
 * Combines `deltaHorizonCash3RNorm` with `0.3 * |interestLostNorm|` so cash/interest scale matches legacy regimes
 * linearly across `survival`/`growth`/`endgame` until B2.6 fits a dedicated weight. */
export function resolveLiquidityDeltaWeight(weights:Readonly<Record<string,number>>):number|undefined {
 if(weights.liquidityDeltaNorm!==undefined)return weights.liquidityDeltaNorm;
 const base=weights.deltaHorizonCash3RNorm;
 if(base===undefined)return undefined;
 return base+0.3*Math.abs(weights.interestLostNorm??0);
}

export interface HorizonCashCacheEntry {
 money:number;
 value:number|null;
 breakdown?:EconomicHorizonBreakdown|null|undefined;
}

export interface FeatureExtractionContext {
 baseProxy?:PartialScoreProxyEstimate|undefined;
 baseHorizonCash?:number|null|undefined;
 baseHorizonBreakdown?:EconomicHorizonBreakdown|null|undefined;
 horizonCashCache?:WeakMap<GameStateV02,HorizonCashCacheEntry>|undefined;
 simByActionId?:ReadonlyMap<string,SimulationSignal>|undefined;
 valueModel?:ValueEstimatorArtifact|undefined;
 baseValue?:StateValuePrediction|undefined;
 /** Enable shadow-2.1-cal proxy calibration and pressure-adaptive cash reserve.
  * Defaults to `false` (exact parity with production `utility-2.1-bt`). */
 calibrated?:boolean|undefined;
 /** Use calibrated MC winProb cutoff (`< 0.65`) for regime detection when `baseSimWinRate` is known (`shadow-2.1-mc`).
  * Defaults to `false` (exact parity with production `utility-2.1-bt`). */
 mcRegime?:boolean|undefined;
 /** Fase A (A1/A2): canonical joker ID parity + no invented unknown counters in proxy/features.
  * Defaults to `false` for bit-for-bit A0 control parity. */
 strictObservedCounters?:boolean|undefined;
 /** Paso 2B (`A2-cal`): 2B.1 fidelity fixes (active econ exclusion from early replacesWeakOrDecaying,
  * canonical ID lookup in sets). Defaults to `false` so A0/A1/A2 remain strictly without drift. */
 shopCal2B?:boolean|undefined;
 /** Bloque 2B (`A2-2b`): opt-in analytical improvements (Stencil dead-weight sell, off-build planet guard,
  * smooth reroll over-cap curve). Defaults to `false` so A0/A1/A2/A2-cal remain strictly bit-for-bit identical. */
 shop2B?:boolean|undefined;
 /** PR B2.2: single immediate-blind MC scenario + boss-distance reserve guards. */
 nextBlindScenario?:boolean|undefined;
 /** PR B2.3: continuous MC deficit relief, smooth gap closure, smooth survival blend & reserve, dedicated off-build planet feature. */
 continuousDeficit?:boolean|undefined;
 /** PR B2.4: continuous swap xMult ratio, pass-2 structural swap friction relief, and unmodeled econ column. */
 swapOpportunityCost?:boolean|undefined;
 /** PR B2.5: replace the 8 cash features with one unified liquidity feature `liquidityDeltaNorm` and deduplicate modeled econ. */
 cashOnce?:boolean|undefined;
 /** PR B2.5: when reveal continuation table is active, drop `isHoldAction` class bias and heuristic reveal bonuses in `F₀`. */
 revealZeroBase?:boolean|undefined;
 /** PR B2.2 ablation switch: discount boss proxy terms by `1/(1+d)` and zero `*Boss` at `d=0` (defaults to `nextBlindScenario`). */
 bossDistanceDiscount?:boolean|undefined;
 /** Optional precomputed boss distance info (1 pass per shop state). */
 bossDistance?:BossDistanceInfo|undefined;
 /** Optional explicit user manual cash reserve (from `objective.purchaseReserve`). */
 manualReserve?:number|undefined;
 luchadorGain?:number|undefined;
 afterProxy?:PartialScoreProxyEstimate|undefined;
 /** Optional precomputed shared hand-intent classification (1 pass per state). */
 handIntent?:HandIntentClassification|undefined;
}

function topHandsByLevel(state:GameStateV02,precomputed?:HandIntentClassification):{primary:HandId|null;tiedTop:Set<HandId>;mostPlayed:HandId|null;intent:HandIntentClassification} {
 if(precomputed){
  return {
   primary:precomputed.primary,
   tiedTop:new Set(precomputed.tiedTop),
   mostPlayed:precomputed.mostPlayed,
   intent:precomputed,
  };
 }
 // Run unified hand-intent classifier once; only scan deck for fallback when there is no backed hand or a tie.
 const baseIntent=classifyHandIntent(state);
 const needsDeckFallback=baseIntent.backed.length===0||baseIntent.status==='tie';
 const intent=needsDeckFallback
  ?classifyHandIntent(state,{deckPrimary:inferPrimaryHand(state)})
  :baseIntent;
 return {
  primary:intent.primary,
  tiedTop:new Set(intent.tiedTop),
  mostPlayed:intent.mostPlayed,
  intent,
 };
}

/** Determine the active strategic regime strictly from observed H1 facts.
 * When `mcRegime` is enabled and `baseSimWinRate` is known (H1 deck known), uses
 * calibrated MC survival cutoff (`< 0.65`) instead of proxy thresholds; otherwise
 * falls back cleanly to proxy thresholds (calibrated or uncalibrated).
 * When a calibrated Phase 2.2 `baseSurvive3RProb` is supplied, escalate hidden
 * 3-round survival crises (< 0.78) from growth -> survival before Ante 7. */
export function detectStrategicRegime(
 state:GameStateV02,
 baseProxy:PartialScoreProxyEstimate,
 baseSimWinRate?:number,
 baseSurvive3RProb?:number,
 mcRegime=false,
):StrategicRegime {
 const ante=shopAnte(state)??1;
 const nextBlind=value(state.observed.nextBlind);
 if(mcRegime&&baseSimWinRate!==undefined){
  if(baseSimWinRate<0.65)return 'survival';
  if(ante>=2&&baseProxy.composition.activeFlatMult===0&&baseProxy.composition.activeXMultCount===0&&baseProxy.composition.unknownCounterCount===0){
   return 'survival';
  }
  if(ante>=7||isFinalBossShop(state))return 'endgame';
  if(baseSurvive3RProb!==undefined&&baseSurvive3RProb<0.78)return 'survival';
  return 'growth';
 }
 if(baseSimWinRate!==undefined&&baseSimWinRate<0.85)return 'survival';
 if(baseProxy.logScoreToNextBlind<0.12)return 'survival';
 if(nextBlind?.kind==='boss'&&baseProxy.logScoreToBoss<0.15)return 'survival';
 if(ante>=2&&baseProxy.composition.activeFlatMult===0&&baseProxy.composition.activeXMultCount===0&&baseProxy.composition.unknownCounterCount===0){
  return 'survival';
 }
 if(ante>=7||isFinalBossShop(state))return 'endgame';
 if(baseSurvive3RProb!==undefined&&baseSurvive3RProb<0.78)return 'survival';
 return 'growth';
}

const clip01=(x:number)=>Math.min(1,Math.max(0,x));
const clipSigned=(v:number,k:number)=>Math.max(-k,Math.min(k,v));

export interface CashOnceLiquidityOptions {
 moneyBefore:number;
 moneyAfter:number;
 reserve:number;
 /** Effective interest cap ($25 base, $50 Seed Money, $100 Money Tree) — constant in `p` for Lipschitz continuity. */
 interestCap?:number|undefined;
 hasManualReserve:boolean;
 isFinalBoss:boolean;
 ownsCashScaler:boolean;
 holdSim?:SimulationSignal|undefined;
 candSim?:SimulationSignal|undefined;
 baseBreakdown:EconomicHorizonBreakdown|null;
 afterBreakdown:EconomicHorizonBreakdown|null;
}

export interface CashOnceLiquidityResult {
 liquidityDeltaNorm:number;
 known:0|1;
 bBefore:number;
 bAfter:number;
 deltaShortfall:number;
}

/** PR B2.5 (`cashOnce`): single unified liquidity feature `clipSigned((B(y) - B(h) - deltaShortfall) / 20, 2)`
 * replacing the 8 redundant cash/interest/spend/horizon features without double counting.
 * - Uses `p_y^t` discounting on per-round cash deltas `C_t - C_{t-1}` up to 3 cashable rounds before Ante 8 Boss.
 * - Inherited MC uses `p_h`; absent MC or missing horizon flow compares principal only (`known = 0`).
 * - At Ante 8 final boss without Bull/Bootstraps, eliminates post-round cash value while keeping manual reserve shortfall. */
export function computeCashOnceLiquidity(options:CashOnceLiquidityOptions):CashOnceLiquidityResult {
 const M=options.moneyBefore;
 const MPrime=options.moneyAfter;
 const R=options.reserve;
 const deltaShortfall=Math.max(0,R-MPrime)-Math.max(0,R-M);

 if(options.isFinalBoss&&!options.ownsCashScaler){
  const effShortfall=options.hasManualReserve?deltaShortfall:0;
  // Positive net cash creation (e.g. The Hermit / Temperance) is immediately spendable inside the final shop;
  // only post-round cash hoarding (spending down) is zeroed out.
  const immediateGain=Math.max(0,MPrime-M);
  const val=clipSigned((immediateGain-effShortfall)/20,2);
  return {
   liquidityDeltaNorm:Object.is(val,-0)?0:val,
   known:1,
   bBefore:0,
   bAfter:immediateGain,
   deltaShortfall:effShortfall,
  };
 }

 const holdSim=options.holdSim;
 const hasHoldMc=Boolean(holdSim&&holdSim.provenance==='simulated'&&Number.isFinite(holdSim.candidateWinRate));
 if(!hasHoldMc||!options.baseBreakdown||!options.afterBreakdown){
  const diff=(MPrime-M)-deltaShortfall;
  const val=clipSigned(diff/20,2);
  return {
   liquidityDeltaNorm:Object.is(val,-0)?0:val,
   known:0,
   bBefore:M,
   bAfter:MPrime,
   deltaShortfall,
  };
 }

 const pH=clip01(holdSim!.candidateWinRate);
 const candSim=options.candSim;
 const pY=(candSim&&candSim.provenance==='simulated'&&Number.isFinite(candSim.candidateWinRate))
  ?clip01(candSim.candidateWinRate)
  :pH;
 const rounds=Math.min(3,options.baseBreakdown.roundDeltas.length,options.afterBreakdown.roundDeltas.length);
 let bBefore=M;
 let bAfter=MPrime;
 let pHPow=1;
 let pYPow=1;
 for(let i=0;i<rounds;i++){
  pHPow*=pH;
  pYPow*=pY;
  bBefore+=pHPow*options.baseBreakdown.roundDeltas[i]!;
  bAfter+=pYPow*options.afterBreakdown.roundDeltas[i]!;
 }
 const cap=Math.max(0,options.interestCap??25);
 const interestBracketsLost=Math.max(0,Math.floor(Math.min(M,cap)/5)-Math.floor(Math.min(MPrime,cap)/5));
 const belowReserveFrac=M>MPrime?clip01(deltaShortfall/(M-MPrime)):0;
 const interestPenalty=6*interestBracketsLost*belowReserveFrac;
 const val=clipSigned((bAfter-bBefore-deltaShortfall-interestPenalty)/20,2);
 return {
  liquidityDeltaNorm:Object.is(val,-0)?0:val,
  known:1,
  bBefore,
  bAfter,
  deltaShortfall,
 };
}

export interface SurvivalMix {
 survival:number;
 growth:number;
 endgame:number;
 otherRegime:'growth'|'endgame';
}

/** PR B2.3: continuous survival blend `s = clip((0.75 - p) / 0.20)` with no-Mult safeguard forcing `s = 1`.
 * When MC is absent (`baseSimWinRate === undefined`), falls back to discrete B1 proxy regime. */
export function computeSurvivalMix(
 state:GameStateV02,
 baseProxy:PartialScoreProxyEstimate,
 baseSimWinRate?:number,
 mcRegime=false,
):SurvivalMix {
 const ante=shopAnte(state)??1;
 const otherRegime:'growth'|'endgame'=(ante>=7||isFinalBossShop(state))?'endgame':'growth';
 if(mcRegime&&baseSimWinRate!==undefined&&Number.isFinite(baseSimWinRate)){
  const noMultSafeguard=ante>=2
   &&baseProxy.composition.activeFlatMult===0
   &&baseProxy.composition.activeXMultCount===0
   &&baseProxy.composition.unknownCounterCount===0;
  const s=noMultSafeguard?1:clip01((0.75-baseSimWinRate)/0.20);
  return {
   survival:s,
   growth:otherRegime==='growth'?1-s:0,
   endgame:otherRegime==='endgame'?1-s:0,
   otherRegime,
  };
 }
 const legacy=detectStrategicRegime(state,baseProxy,baseSimWinRate,undefined,mcRegime);
 return {
  survival:legacy==='survival'?1:0,
  growth:legacy==='growth'?1:0,
  endgame:legacy==='endgame'?1:0,
  otherRegime,
 };
}

/** PR B2.3: continuous deficit loss `L = 0.5*D + 0.125*q10 + 0.25*q50 + 0.125*q90` for a complete own MC result. */
export function computeContinuousDeficit(sim?:SimulationSignal|undefined):number|null {
 if(!sim||sim.provenance!=='simulated')return null;
 const samples=sim.samples??0;
 const T=sim.scenario?.targetChips;
 const D=sim.relativeDeficit;
 const q=sim.quantiles;
 if(
  !Number.isFinite(samples)||samples<=0
  ||T===undefined||T===null||!Number.isFinite(T)||T<=0
  ||D===undefined||!Number.isFinite(D)||D<0
  ||!q||!Number.isFinite(q.p10)||!Number.isFinite(q.p50)||!Number.isFinite(q.p90)
 ){
  return null;
 }
 const q10=clip01(1-q.p10/T);
 const q50=clip01(1-q.p50/T);
 const q90=clip01(1-q.p90/T);
 return 0.5*clip01(D)+0.125*q10+0.25*q50+0.125*q90;
}

export interface DeficitReliefResult {
 relief:number;
 known:0|1;
 holdLoss:number|null;
 candLoss:number|null;
}

/** PR B2.3: compare candidate `a` against `hold` via `relief = L(h) - L(a)`.
 * Returns `relief = 0, known = 0` if either signal is inherited/missing, sample counts differ, or scenarios are incompatible. */
export function computeDeficitRelief(
 holdSim?:SimulationSignal|undefined,
 candSim?:SimulationSignal|undefined,
):DeficitReliefResult {
 const holdLoss=computeContinuousDeficit(holdSim);
 const candLoss=computeContinuousDeficit(candSim);
 if(holdLoss===null||candLoss===null||!holdSim||!candSim){
  return {relief:0,known:0,holdLoss,candLoss};
 }
 if(holdSim.samples!==candSim.samples){
  return {relief:0,known:0,holdLoss,candLoss};
 }
 const hSc=holdSim.scenario;
 const cSc=candSim.scenario;
 if(!hSc||!cSc||hSc.blindKind==='unknown'||cSc.blindKind==='unknown'||hSc.ante===null||cSc.ante===null){
  return {relief:0,known:0,holdLoss,candLoss};
 }
 const sameSlot=hSc.ante===cSc.ante&&hSc.blindKind===cSc.blindKind;
 const sameTargetAndBoss=hSc.targetChips===cSc.targetChips&&hSc.bossName===cSc.bossName;
 const validIntervention=sameSlot&&candSim.legalIntervention==='luchador_boss_disable';
 if(!sameSlot||(!sameTargetAndBoss&&!validIntervention)){
  return {relief:0,known:0,holdLoss,candLoss};
 }
 const diff=holdLoss-candLoss;
 return {relief:Object.is(diff,-0)?0:diff,known:1,holdLoss,candLoss};
}

/** PR B2.3: smooth gap-closure curve replacing the discrete `deltaLog > 0.08` step. */
export function computeSmoothGapClosure(marginBefore:number,deltaLog:number):number {
 const need=clip01((0.15-marginBefore)/0.15);
 if(need<=0||deltaLog<=0||!Number.isFinite(marginBefore)||!Number.isFinite(deltaLog))return 0;
 const denom=Math.max(0.15,0.15-marginBefore);
 return need*Math.min(1.5,deltaLog/denom);
}

/** PR B2.4: continuous known active xMult gain `x = clip(log2(max(1, X_after) / max(1, X_before)))` for swaps.
 * Returns `{ value: 0, known: 0 }` when activation or relevant counters are uncertain. */
export function computeSwapActiveXMult(
 beforeX:number,
 afterX:number,
 uncertain:boolean,
):{value:number;known:0|1} {
 if(uncertain||!Number.isFinite(beforeX)||!Number.isFinite(afterX)){
  return {value:0,known:0};
 }
 const ratio=Math.max(1,afterX)/Math.max(1,beforeX);
 return {value:clip01(Math.log2(ratio)),known:1};
}

export interface SwapFrictionOptions {
 isFullTraySwap:boolean;
 holdSim?:SimulationSignal|undefined;
 candSim?:SimulationSignal|undefined;
 deltaLogNext:number;
 nextBlindGuardDrop?:number|undefined;
 relief:number;
 reliefKnown:0|1;
 soldHasUnknownCounter:boolean;
}

export interface SwapFrictionResult {
 isSwapAction:number;
 g:number;
 safe:0|1;
 applied:boolean;
}

function hasComparableOwnMc(holdSim?:SimulationSignal|undefined,candSim?:SimulationSignal|undefined):boolean {
 if(!holdSim||!candSim||holdSim.provenance!=='simulated'||candSim.provenance!=='simulated')return false;
 const samples=holdSim.samples??0;
 if(!Number.isFinite(samples)||samples<=0||candSim.samples!==samples)return false;
 if(!Number.isFinite(holdSim.candidateWinRate)||!Number.isFinite(candSim.candidateWinRate))return false;
 const hSc=holdSim.scenario;
 const cSc=candSim.scenario;
 if(!hSc||!cSc||hSc.blindKind==='unknown'||cSc.blindKind==='unknown'||hSc.ante===null||cSc.ante===null)return false;
 const sameSlot=hSc.ante===cSc.ante&&hSc.blindKind===cSc.blindKind;
 const sameTargetAndBoss=hSc.targetChips===cSc.targetChips&&hSc.bossName===cSc.bossName;
 const validIntervention=sameSlot&&candSim.legalIntervention==='luchador_boss_disable';
 return sameSlot&&(sameTargetAndBoss||validIntervention);
}

/** PR B2.4: relieve only BT's structural `isSwapAction` class penalty on pass 2 for full-tray swaps
 * with own comparable MC signal and no unknown counter on the sold joker.
 * `g = clip((p_a - p_h) + 0.25 * relief)`, `safe = 1` iff `p_a >= p_h && deltaLogNext >= 0`,
 * `isSwapAction = 1 - safe * clip(4 * g)` (bounded in [0, 1]). */
export function computeSwapActionFriction(options:SwapFrictionOptions):SwapFrictionResult {
 if(!options.isFullTraySwap)return {isSwapAction:0,g:0,safe:0,applied:false};
 if(
  options.soldHasUnknownCounter
  ||!Number.isFinite(options.deltaLogNext)
  ||!hasComparableOwnMc(options.holdSim,options.candSim)
 ){
  return {isSwapAction:1,g:0,safe:0,applied:false};
 }
 const pH=options.holdSim!.candidateWinRate;
 const pA=options.candSim!.candidateWinRate;
 const relief=options.reliefKnown===1&&Number.isFinite(options.relief)?options.relief:0;
 const g=clip01((pA-pH)+0.25*relief);
 const safe:0|1=(pA>=pH&&options.deltaLogNext>=0&&(options.nextBlindGuardDrop??0)<=0.03)?1:0;
 const isSwapAction=1-safe*clip01(4*g);
 return {isSwapAction:Object.is(isSwapAction,-0)?0:isSwapAction,g,safe,applied:true};
}

export interface TacticalCashReserveOptions {
 calibrated?:boolean|undefined;
 mcRegime?:boolean|undefined;
 shop2B?:boolean|undefined;
 nextBlindScenario?:boolean|undefined;
 continuousDeficit?:boolean|undefined;
 bossDistance?:BossDistanceInfo|undefined;
 deltaLogNext?:number|undefined;
 deltaLogBoss?:number|undefined;
 luchadorGain?:number|undefined;
 verifiableAction?:boolean|undefined;
 manualReserve?:number|undefined;
}

/** Determine whether a candidate qualifies for immediate boss-rescue cash/interest relief.
 * Under B2.2 (`nextBlindScenario=true`), disabled for distant bosses (`d > 0`), respects Bull/Bootstraps
 * and manual reserves, and requires a verifiable deterministic rescue action at `d = 0`. */
export function isImmediateBossRescue(
 state:GameStateV02,
 baseProxy:PartialScoreProxyEstimate,
 sim:SimulationSignal|undefined,
 options:TacticalCashReserveOptions={},
):boolean {
 if(options.shop2B!==true)return false;
 if(!options.nextBlindScenario){
  return baseProxy.logScoreToBoss<0
   &&((options.deltaLogBoss??0)>0.05||(options.luchadorGain!==undefined&&options.luchadorGain>0));
 }
 const dist=options.bossDistance??computeBossDistance(state);
 if(dist.distance!==0)return false;
 if(ownsCashScalingJoker(state))return false;
 if(options.manualReserve!==undefined)return false;
 if(options.verifiableAction===false)return false;
 if(baseProxy.logScoreToNextBlind>=0)return false;
 if(sim?.provenance==='simulated'&&sim.candidateWinRate<sim.baseWinRate)return false;
 const deltaImmediate=options.deltaLogNext??options.deltaLogBoss??0;
 const luchadorRescue=(options.luchadorGain!==undefined&&options.luchadorGain>0)
  ||(sim?.legalIntervention==='luchador_boss_disable'&&sim.candidateWinRate>sim.baseWinRate);
 return deltaImmediate>0.05||luchadorRescue;
}

/** Pure tactical cash reserve (0/5/10/15/20 or interest cap reserve) shared across feature extraction,
 * Spanish explanations, and audit traces. */
export function computeTacticalCashReserve(
 state:GameStateV02,
 baseProxy:PartialScoreProxyEstimate,
 regime:StrategicRegime,
 sim?:SimulationSignal|undefined,
 options:TacticalCashReserveOptions={},
):number {
 const baseReserve=effectiveInterestReserve(state)??25;
 const ownsCashScaler=ownsCashScalingJoker(state);
 const ante=shopAnte(state)??1;
 const dist=options.nextBlindScenario?(options.bossDistance??computeBossDistance(state)):undefined;
 if(options.continuousDeficit){
  if(options.manualReserve!==undefined)return options.manualReserve;
  if(ownsCashScaler)return baseReserve;
  if(isFinalBossShop(state))return 0;
  let reserve=baseReserve;
  if(options.calibrated){
   if(options.mcRegime&&sim!==undefined&&Number.isFinite(sim.baseWinRate)){
    const p=effectiveSimBaseWinRate(sim)??sim.baseWinRate;
    const s=computeSurvivalMix(state,baseProxy,p,true).survival;
    // F-34: At d = 0 (or lethal immediate Small/Big), smoothly relax the $10 rCrit floor toward $0
    // as immediate win probability drops below 25% so doomed runs can spend instead of dying with cash.
    const pImmediate=dist?.distance===0
     ?p
     :(sim.nextBlindBaseWinRate!==undefined&&Number.isFinite(sim.nextBlindBaseWinRate))
      ?sim.nextBlindBaseWinRate
      :(sim.scenario?.blindKind!==undefined&&sim.scenario.blindKind!=='boss'&&sim.scenario.blindKind!=='unknown')
       ?p
       :1;
    const rCrit=10*clip01(pImmediate/0.25)+5*clip01((p-0.30)/0.20);
    reserve=(1-s)*baseReserve+s*Math.min(baseReserve,rCrit);
   } else if(regime==='survival'){
    reserve=baseProxy.logScoreToNextBlind<0.05?Math.min(baseReserve,10):Math.min(baseReserve,15);
   } else if(ante>=6&&(!options.nextBlindScenario?baseProxy.logScoreToBoss<0.20:(dist!.distance===0&&baseProxy.logScoreToNextBlind<0.20))){
    reserve=Math.min(baseReserve,ante>=7?15:20);
   }
  }
  if(isImmediateBossRescue(state,baseProxy,sim,options))reserve=Math.min(reserve,5);
  return reserve;
 }
 let reserve=baseReserve;
 if(options.calibrated&&!ownsCashScaler){
  if(isFinalBossShop(state)){
   reserve=0;
  } else if(regime==='survival'){
   const effBaseP=effectiveSimBaseWinRate(sim);
   const criticalDanger=options.mcRegime&&effBaseP!==undefined?effBaseP<0.40:baseProxy.logScoreToNextBlind<0.05;
   reserve=criticalDanger?Math.min(baseReserve,10):Math.min(baseReserve,15);
  } else if(ante>=6&&(!options.nextBlindScenario?baseProxy.logScoreToBoss<0.20:(dist!.distance===0&&baseProxy.logScoreToNextBlind<0.20))){
   reserve=Math.min(baseReserve,ante>=7?15:20);
  }
 }
 if(isImmediateBossRescue(state,baseProxy,sim,options))reserve=Math.min(reserve,5);
 return reserve;
}

/** Single shared H1 feature extractor (`features-1`) reused verbatim by browser
 * inference and offline Bradley-Terry / Ridge training (zero training-serving skew). */
export function extractStrategicFeatures(
 state:GameStateV02,
 candidate:GeneratedShopCandidate,
 context:FeatureExtractionContext={},
):StrategicFeatureVector {
 const calibrated=Boolean(context.calibrated);
 const mcRegime=Boolean(context.mcRegime);
 const strictObservedCounters=Boolean(context.strictObservedCounters);
 const shopCal2B=Boolean(context.shopCal2B);
 const shop2B=context.shop2B===true;
 const nextBlindScenario=context.nextBlindScenario===true;
 const continuousDeficit=context.continuousDeficit===true;
 const swapOpportunityCost=context.swapOpportunityCost===true;
 const cashOnce=context.cashOnce===true;
 const revealZeroBase=context.revealZeroBase===true;
 const needHorizonBreakdown=swapOpportunityCost||cashOnce;
 const applyBossDistance=context.bossDistanceDiscount??nextBlindScenario;
 const bossDist=(nextBlindScenario||applyBossDistance)?(context.bossDistance??computeBossDistance(state)):undefined;
 const proxyOpts=(calibrated||strictObservedCounters||shopCal2B||shop2B||nextBlindScenario)
  ?{
    ...(calibrated?{calibrated:true}:{}),
    ...(strictObservedCounters?{strictObservedCounters:true}:{}),
    ...(shopCal2B?{shopCal2B:true}:{}),
    ...(shop2B?{shop2B:true}:{}),
    ...(nextBlindScenario?{nextBlindScenario:true}:{}),
   }
  :undefined;
 const baseProxy=context.baseProxy??estimatePartialRunScore(state,proxyOpts);
 const afterProxy=candidate.action.kind==='hold'?baseProxy:context.afterProxy??estimatePartialRunScore(candidate.projectedState,proxyOpts);
 const sim=context.simByActionId?.get(candidate.action.actionId);
 const inSet=(id:string|undefined,set:ReadonlySet<string>):boolean=>{
  if(!id)return false;
  if(set.has(id))return true;
  if(!strictObservedCounters&&!shopCal2B&&!shop2B)return false;
  const norm=normalizeCanonicalJokerId(id);
  if(set.has(norm))return true;
  if(norm==='trousers'&&set.has('spare_trousers'))return true;
  if(norm==='caino'&&set.has('canio'))return true;
  return false;
 };

 const ante=shopAnte(state)??1;
 const moneyBefore=value(state.observed.money)??0;
 const moneyAfter=candidate.action.moneyAfter??moneyBefore;
 const owned=value(state.observed.jokers)??[];
 const slots=value(state.observed.resources.jokerSlots)??5;
 const openSlots=Math.max(0,slots-owned.length);
 const shop=value(state.observed.shop);
 const ctx=value(state.observed.jokerContext);
 const rerollCost=value(ctx?.visibleRerollCost)??value(ctx?.rerollCost)??5;
 const consumables=value(ctx?.consumables)??[];
 const consSlots=value(ctx?.consumableSlots)??2;
 const hasConsRoom=consumables.length<consSlots;
 const hasFreeOfferInShop=!!(
  shop?.packOffers?.some(p=>value(p.price)===0)
  ||shop?.cardOffers.some(c=>value(c.price)===0)
 );

 let baseHorizonBreakdown:EconomicHorizonBreakdown|null|undefined=context.baseHorizonBreakdown;
 let baseHorizon:number|null;
 if(needHorizonBreakdown){
  if(baseHorizonBreakdown===undefined){
   baseHorizonBreakdown=projectEconomicHorizonBreakdown(state,moneyBefore,3,false);
  }
  baseHorizon=context.baseHorizonCash!==undefined
   ?context.baseHorizonCash
   :(baseHorizonBreakdown?baseHorizonBreakdown.total:null);
 } else {
  baseHorizon=context.baseHorizonCash!==undefined?context.baseHorizonCash:projectEconomicHorizon(state,moneyBefore,3,false);
 }
 let afterHorizonBreakdown:EconomicHorizonBreakdown|null=null;
 let afterHorizon:number|null;
 if(candidate.action.kind==='hold'){
  afterHorizon=baseHorizon;
  afterHorizonBreakdown=baseHorizonBreakdown??null;
 } else {
  const cachedH=context.horizonCashCache?.get(candidate.projectedState);
  if(cachedH&&cachedH.money===moneyAfter&&(!needHorizonBreakdown||cachedH.breakdown!==undefined)){
   afterHorizon=cachedH.value;
   afterHorizonBreakdown=cachedH.breakdown??null;
  } else if(needHorizonBreakdown){
   afterHorizonBreakdown=projectEconomicHorizonBreakdown(candidate.projectedState,moneyAfter,3,false);
   afterHorizon=afterHorizonBreakdown?afterHorizonBreakdown.total:null;
   context.horizonCashCache?.set(candidate.projectedState,{money:moneyAfter,value:afterHorizon,breakdown:afterHorizonBreakdown});
  } else {
   afterHorizon=projectEconomicHorizon(candidate.projectedState,moneyAfter,3,false);
   context.horizonCashCache?.set(candidate.projectedState,{money:moneyAfter,value:afterHorizon});
  }
 }
 const deltaHorizon=baseHorizon!==null&&afterHorizon!==null?afterHorizon-baseHorizon:null;

 // Short-horizon learned state-value delta (Phase 2.2).
 // Anchored to 0 for `hold` and hidden-info reveals (`open_pack`/`reroll`) so deterministic
 // board upgrades cannot artificially penalize unopened packs/rerolls before their contents are observed.
 // Scaled x5 (clamped [-2, 2]) so +10% 3R survival or +0.4 Ante lives on unit feature scale.
 const valueModel=context.valueModel;
 const baseVal=valueModel
  ?(context.baseValue??predictStateValue(state,valueModel,{proxy:baseProxy,horizonCash3R:baseHorizon}))
  :undefined;
 const regime=detectStrategicRegime(state,baseProxy,effectiveSimBaseWinRate(sim),baseVal?.survive3RProb,mcRegime);
 let deltaValueSurvive3R=0;
 let deltaValueExpectedAnte=0;
 const valueKnown:0|1=valueModel?1:0;
 if(valueModel&&baseVal&&candidate.action.kind!=='hold'&&!candidate.action.revealsHiddenInfo){
  const afterVal=predictStateValue(candidate.projectedState,valueModel,{proxy:afterProxy,horizonCash3R:afterHorizon});
  deltaValueSurvive3R=clamp((afterVal.survive3RProb-baseVal.survive3RProb)*5,-2,2);
  deltaValueExpectedAnte=clamp((afterVal.expectedDeltaAnteNorm-baseVal.expectedDeltaAnteNorm)*5,-2,2);
 }

 const deltaLogNext=afterProxy.logScoreToNextBlind-baseProxy.logScoreToNextBlind;
 const deltaLogBoss=afterProxy.logScoreToBoss-baseProxy.logScoreToBoss;
 const closesNextGap=continuousDeficit
  ?computeSmoothGapClosure(baseProxy.logScoreToNextBlind,deltaLogNext)
  :(baseProxy.logScoreToNextBlind<0.15&&deltaLogNext>0.08
    ?clamp(deltaLogNext/Math.max(0.15,-baseProxy.logScoreToNextBlind+0.15),0,1.5)
    :0);
 const closesBossGap=continuousDeficit
  ?computeSmoothGapClosure(baseProxy.logScoreToBoss,deltaLogBoss)
  :(baseProxy.logScoreToBoss<0.15&&deltaLogBoss>0.08
    ?clamp(deltaLogBoss/Math.max(0.15,-baseProxy.logScoreToBoss+0.15),0,1.5)
    :0);

 // Composition balance features (directly addresses WHITE5A1 5x-xMult-0-flatMult and WHITE5B2 Vampire X1.0!).
 const needsBaseMult=baseProxy.composition.activeFlatMult<6&&baseProxy.composition.unknownCounterCount===0;
 const needsChips=baseProxy.composition.activeChips<40;
 const deltaFlatMult=afterProxy.composition.activeFlatMult-baseProxy.composition.activeFlatMult;
 const deltaChips=afterProxy.composition.activeChips-baseProxy.composition.activeChips;
 const deltaXMult=afterProxy.composition.activeXMultProduct-baseProxy.composition.activeXMultProduct;

 const boughtId=candidate.boughtJokerCatalogId;
 const soldId=candidate.soldJokerCatalogId;
 const isBuyOrSwap=candidate.action.kind==='buy_joker'||candidate.action.kind==='swap_joker';
 const isSellOrSwap=candidate.action.kind==='sell_joker'||candidate.action.kind==='swap_joker';
 const soldJokerInstance=candidate.action.sellInstanceId
  ?owned.find(j=>j.instanceId===candidate.action.sellInstanceId)
  :undefined;
 const soldHasUnknownCounter=!!soldJokerInstance&&Object.values(soldJokerInstance.counters).some(f=>f.status==='unknown')
  &&!Object.values(soldJokerInstance.counters).some(f=>f.status==='known');
 const soldHasAnyUnknownCounter=candidate.action.kind==='swap_joker'
  &&(!soldJokerInstance||Object.values(soldJokerInstance.counters).some(f=>f.status==='unknown'));

 const boughtIsRental=candidate.boughtJokerStickers?.includes('rental')??false;
 const boughtIsUniversalXMult=inSet(boughtId,UNIVERSAL_SCALING_XMULT);
 const conditionalScalingCheck=shop2B||shopCal2B;
 const deckMat=conditionalScalingCheck?inspectDeckMaterial(state):null;
 const projectedOwned=value(candidate.projectedState.observed.jokers)??owned;
 const effectiveScalingCredit=(rawId:string|undefined,roster:readonly JokerInstance[]):number=>{
  if(!rawId)return 0;
  const isUniv=inSet(rawId,UNIVERSAL_SCALING_XMULT);
  const base=isUniv?1.2:(inSet(rawId,TIER2_SCALING_JOKERS)||inSet(rawId,TIER3_XMULT_JOKERS)?0.8:0);
  if(base===0||!conditionalScalingCheck)return base;
  const norm=normalizeCanonicalJokerId(rawId);
  const hasPareidolia=roster.some(j=>normalizeCanonicalJokerId(j.catalogId)==='pareidolia');
  const hasSmeared=roster.some(j=>normalizeCanonicalJokerId(j.catalogId)==='smeared');
  if(norm==='baseball'){
   const uncommons=roster.filter(j=>{
    const id=normalizeCanonicalJokerId(j.catalogId);
    return id!=='baseball'&&ALL_JOKER_FACTS[id]?.rarity===2;
   }).length;
   return uncommons>=2?1.2:uncommons===1?0.6:0;
  }
  if(norm==='erosion'){
   const startSize=value(ctx?.startingDeckSize)??52;
   if(deckMat){
    if(deckMat.full.total>=startSize)return 0;
    if(deckMat.full.total>=startSize-4)return 0.3;
   }
   return base;
  }
  if(norm==='steel_joker'){
   if(!deckMat)return base;
   const steels=deckMat.full.enhancements.steel??0;
   return steels>=2?1.2:steels===1?0.55:(ante>=5?0:0.25);
  }
  if(norm==='drivers_license'){
   if(!deckMat)return base;
   const enhanced=Object.entries(deckMat.full.enhancements).reduce((s,[k,n])=>s+(k!=='none'?n:0),0);
   return enhanced>=16?1.2:enhanced>=10?0.65:(ante>=5?0:0.3);
  }
  if(norm==='glass'){
   if(!deckMat)return base;
   return (deckMat.full.enhancements.glass??0)>0?base:(ante>=5?0:0.2);
  }
  if(norm==='lucky_cat'){
   if(!deckMat)return base;
   return (deckMat.full.enhancements.lucky??0)>0?base:(ante>=5?0:0.2);
  }
  if(norm==='stone'){
   if(!deckMat)return base;
   return (deckMat.full.enhancements.stone??0)>0?base:(ante>=5?0:0.15);
  }
  if(norm==='vampire'){
   if(!deckMat)return base;
   const enhanced=Object.entries(deckMat.full.enhancements).reduce((s,[k,n])=>s+(k!=='none'?n:0),0);
   return enhanced>0?base:(ante>=5?0:0.35);
  }
  if(norm==='baron'){
   if(!deckMat)return base;
   const kings=deckMat.full.ranks.K??0;
   return kings>=6?base:(kings===0?0:(ante>=5?0.25:0.55));
  }
  if(norm==='blackboard'){
   if(!deckMat||deckMat.full.total<=0)return base;
   const dark=(deckMat.full.suits.S??0)+(deckMat.full.suits.C??0)+(deckMat.full.enhancements.wild??0);
   const darkRatio=dark/deckMat.full.total;
   return darkRatio<0.25?0:(darkRatio<0.40?0.5:base);
  }
  if(norm==='photograph'||norm==='caino'||norm==='canio'){
   if(!deckMat||hasPareidolia)return base;
   const faces=(deckMat.full.ranks.J??0)+(deckMat.full.ranks.Q??0)+(deckMat.full.ranks.K??0);
   return faces===0?0:base;
  }
  if(norm==='triboulet'){
   if(!deckMat)return base;
   const kq=(deckMat.full.ranks.K??0)+(deckMat.full.ranks.Q??0);
   return kq===0?0:base;
  }
  if(norm==='wee'){
   if(!deckMat)return base;
   return (deckMat.full.ranks['2']??0)===0?0:base;
  }
  if(norm==='bloodstone'){
   if(!deckMat)return base;
   const hearts=(deckMat.full.suits.H??0)+(hasSmeared?(deckMat.full.suits.D??0):0)+(deckMat.full.enhancements.wild??0);
   return hearts<6?0:base;
  }
  if(norm==='flower_pot'){
   if(!deckMat)return base;
   const wilds=deckMat.full.enhancements.wild??0;
   const present=(['S','H','D','C'] as const).filter(s=>(deckMat.full.suits[s]??0)>0).length;
   return present+wilds<4?0:base;
  }
  if(norm==='seeing_double'){
   if(!deckMat)return base;
   const clubs=(deckMat.full.suits.C??0)+(hasSmeared?(deckMat.full.suits.S??0):0)+(deckMat.full.enhancements.wild??0);
   return clubs===0?0:base;
  }
  if(norm==='hit_the_road'){
   if(!deckMat)return base;
   return (deckMat.full.ranks.J??0)===0?0:base;
  }
  if(norm==='throwback'){
   const skips=value(ctx?.blindsSkipped)??0;
   return skips===0&&ante>=6?0.15:base;
  }
  if(norm==='ceremonial'){
   const ownedDagger=roster.find(j=>normalizeCanonicalJokerId(j.catalogId)==='ceremonial');
   const multFact=ownedDagger?.counters.mult;
   if(multFact?.status==='unknown')return base;
   const daggerMult=multFact?.status==='known'?multFact.value:0;
   if(daggerMult>=12)return base;
   const hasFeeder=roster.some(j=>{
    const id=normalizeCanonicalJokerId(j.catalogId);
    return id==='riff_raff'||id==='egg'||id==='gift';
   });
   return hasFeeder?base:0.15;
  }
  return base;
 };
 const RAMP_FROM_ZERO_SCALERS=new Set<string>([
  'green_joker','ride_the_bus','square','runner','trousers','spare_trousers',
  'flash','wee','castle','ceremonial','red_card','hologram','constellation',
  'vampire','obelisk','lucky_cat','glass','caino','canio','yorick','madness','campfire',
 ]);
 const lateAnteRampDecay=(rawId:string):number=>{
  if(!conditionalScalingCheck||ante<=4)return 1;
  const norm=normalizeCanonicalJokerId(rawId);
  let isRamp=RAMP_FROM_ZERO_SCALERS.has(norm);
  if(!isRamp&&norm==='fortune_teller'){
   const tarots=value(ctx?.tarotsUsed)??0;
   if(tarots<=4)isRamp=true;
  }
  if(!isRamp&&norm==='supernova'){
   const topUses=context.handIntent?.maxUses??0;
   if(topUses<=4)isRamp=true;
  }
  if(!isRamp)return 1;
  if(ante===5)return 0.65;
  if(ante===6)return 0.35;
  if(ante===7)return 0.15;
  return 0;
 };
 const soldNormId=soldId?normalizeCanonicalJokerId(soldId):'';
 const soldIsStagnantRamp=conditionalScalingCheck&&isSellOrSwap&&!!soldId
  &&isStagnantOwnedRampScaler(soldJokerInstance,soldNormId,ante,ctx,context.handIntent);
 const boughtScalingVal=isBuyOrSwap&&!!boughtId&&!boughtIsRental
  ?Number((effectiveScalingCredit(boughtId,projectedOwned)*lateAnteRampDecay(boughtId)).toFixed(3))
  :0;
 const soldScalingVal=isSellOrSwap&&!!soldId
  ?Number((effectiveScalingCredit(soldId,owned)*(soldIsStagnantRamp?lateAnteRampDecay(soldId):1)).toFixed(3))
  :0;
 const boughtIsActiveUniversalXMult=conditionalScalingCheck
  ?(boughtIsUniversalXMult&&boughtScalingVal>=0.9)
  :boughtIsUniversalXMult;
 const boughtEconVal=isBuyOrSwap&&!!boughtId&&!boughtIsRental&&!isFinalBossShop(state)
  &&(inSet(boughtId,ECON_JOKERS)||inSet(boughtId,UNMODELED_ACTIVE_ECON_JOKERS))
  ?(ante<=3?1.1:0.6)
  :0;
 const soldEconVal=isSellOrSwap&&!!soldId&&!isFinalBossShop(state)
  &&(inSet(soldId,ECON_JOKERS)||inSet(soldId,UNMODELED_ACTIVE_ECON_JOKERS))
  ?(ante<=3?1.1:0.6)
  :0;

 const boughtIsDecayingLate=shopCal2B
  ?(inSet(boughtId,DECAYING_LATE_JOKERS)&&ante>=4)
  :(!!boughtId&&DECAYING_LATE_JOKERS.has(boughtId)&&ante>=4);
 const boughtIsPureUtility=shopCal2B
  ?(inSet(boughtId,TIER0_UTILITY_JOKERS)&&!inSet(boughtId,ECON_JOKERS)&&!inSet(boughtId,UNMODELED_ACTIVE_ECON_JOKERS))
  :(!!boughtId&&TIER0_UTILITY_JOKERS.has(boughtId)&&!ECON_JOKERS.has(boughtId)&&!UNMODELED_ACTIVE_ECON_JOKERS.has(boughtId));
 const isDormantXMultBought=isBuyOrSwap&&inSet(boughtId,TIER3_XMULT_JOKERS)&&deltaXMult<=0.05&&deltaFlatMult<=0;
 const sellsUnknownCounterScaler=isSellOrSwap&&soldHasUnknownCounter&&(soldScalingVal>0||soldEconVal>0)?1:0;

 const ownsStencil=owned.some(j=>j.catalogId==='stencil');
 const nerfsStencil=ownsStencil&&candidate.action.kind==='buy_joker'&&boughtId!=='stencil'
  &&(candidate.boughtJokerEdition??'base')!=='negative'&&openSlots<=1&&!boughtIsUniversalXMult;

 const soldIsActiveEcon2B=shopCal2B&&(inSet(soldId,ECON_JOKERS)||inSet(soldId,UNMODELED_ACTIVE_ECON_JOKERS));
 const soldIsPolychrome=soldJokerInstance?value(soldJokerInstance.edition)==='polychrome':false;
 const soldIsProtectedLuchador=conditionalScalingCheck
  &&soldNormId==='luchador'
  &&!owned.some(j=>normalizeCanonicalJokerId(j.catalogId)==='chicot')
  &&Boolean(currentAnteBoss(state))
  &&(value(currentAnteBoss(state)?.value.bossId)??'none')!=='none';
 const replacesWeakOrDecaying=candidate.action.kind==='swap_joker'&&!!soldId
  &&!soldHasUnknownCounter
  &&!soldIsProtectedLuchador
  &&(shopCal2B
   ?(inSet(soldId,DECAYING_LATE_JOKERS)||(inSet(soldId,TIER0_UTILITY_JOKERS)&&!soldIsActiveEcon2B)||(soldIsActiveEcon2B&&isFinalBossShop(state))||(soldIsStagnantRamp&&ante>=6&&!soldIsPolychrome))
   :(DECAYING_LATE_JOKERS.has(soldId)||TIER0_UTILITY_JOKERS.has(soldId)||(ECON_JOKERS.has(soldId)&&isFinalBossShop(state))||(soldIsStagnantRamp&&ante>=6&&!soldIsPolychrome)))
  &&(deltaLogNext>0.05||boughtIsActiveUniversalXMult);

 const sellsAstronomerWithFree=Boolean(candidate.action.metadata.sellsAstronomer)&&hasFreeOfferInShop;
 let sellsScalingOrEconOpenSlot=candidate.action.kind==='sell_joker'&&Boolean(candidate.action.metadata.sellsScalingOrEcon)&&openSlots>0;

 // Bloque 2B (opt-in): Stencil dead-weight sell exemption when selling a non-Stencil joker
 // produces a genuine net projected score / blind-margin gain without hurting simulated survival.
 let isStandaloneSellVal=candidate.action.kind==='sell_joker'?1:0;
 if(shop2B&&ownsStencil&&candidate.action.kind==='sell_joker'&&!!soldId&&soldId!=='stencil'&&!soldHasUnknownCounter){
  const soldNorm=normalizeCanonicalJokerId(soldId);
  const simBaseP50=sim?.provenance==='simulated'?sim.baseQuantiles?.p50:undefined;
  const simCandP50=sim?.provenance==='simulated'?sim.quantiles?.p50:undefined;
  const simP50Drops=simBaseP50!==undefined&&simBaseP50>0&&simCandP50!==undefined
   &&simCandP50<simBaseP50*0.90
   &&sim!.candidateWinRate<=sim!.baseWinRate+0.02;
  const simSafe=(!sim||sim.candidateWinRate>=sim.baseWinRate-0.02)&&!simP50Drops;
  const stencilNetGain=deltaLogNext>0.03&&deltaLogBoss>=0&&simSafe;
  if(stencilNetGain){
   isStandaloneSellVal=0;
   const cMult=soldJokerInstance?(value(soldJokerInstance.counters.mult)??value(soldJokerInstance.counters.greenMult)):undefined;
   const cChips=soldJokerInstance?value(soldJokerInstance.counters.chips):undefined;
   const cX100=soldJokerInstance?value(soldJokerInstance.counters.x100):undefined;
   const isZeroCounterScaler=(cMult!==undefined&&cMult<=0)||(cChips!==undefined&&cChips<=0)||(cX100!==undefined&&cX100<=100);
   const isWeakOrNonCore=soldScalingVal===0||isZeroCounterScaler;
   if(isWeakOrNonCore&&!inSet(soldNorm,UNIVERSAL_SCALING_XMULT)){
    sellsScalingOrEconOpenSlot=false;
   }
  }
 }

 // Synergies & catalog hooks.
 const ownsHologram=owned.some(j=>j.catalogId==='hologram');
 const ownsConstellation=owned.some(j=>j.catalogId==='constellation');
 const ownsRedCard=owned.some(j=>j.catalogId==='red_card');
 const ownsHallucination=owned.some(j=>j.catalogId==='hallucination')&&hasConsRoom;
 const ownsChaos=owned.some(j=>j.catalogId==='chaos');
 const ownsFlashCard=owned.some(j=>j.catalogId==='flash');
 const ownsCashScaler=ownsCashScalingJoker(state);

 const handsInfo=topHandsByLevel(state,context.handIntent);
 const upgradesPrimaryHand=candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&candidate.targetHand===handsInfo.primary?1:0;
 const upgradesTiedTopHand=candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&handsInfo.tiedTop.has(candidate.targetHand)&&!upgradesPrimaryHand?1:0;

 // Bloque 2B (opt-in): detect clearly off-build loose shop planet purchases (no Constellation, not $0 Astronomer)
 // using the shared hand-intent classification (respecting anti-level-loop when maxUses >= 4).
 let isOffBuildPlanet2B=false;
 if(shop2B&&candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&!ownsConstellation&&!owned.some(j=>j.catalogId==='astronomer')&&!candidate.action.metadata.isFree){
  const intent=handsInfo.intent;
  const targetStat=intent.ranked.find(e=>e.handId===candidate.targetHand);
  const targetPlayed=targetStat?.uses??0;
  const targetLevel=targetStat?.level??1;
  const onBuildSet=new Set(intent.onBuild);
  const onBuild=upgradesPrimaryHand===1||upgradesTiedTopHand===1
   ||onBuildSet.has(candidate.targetHand)
   ||(candidate.targetHand===handsInfo.mostPlayed&&intent.maxUses>=2)
   ||targetPlayed>=3;
  const hasConsolidatedBuild=intent.maxUses>=2||intent.maxLevel>=2;
  if(hasConsolidatedBuild&&!onBuild&&(targetPlayed===0||(targetPlayed<=1&&targetLevel===1&&(intent.maxUses>=4||intent.maxLevel>=3)))){
   isOffBuildPlanet2B=true;
  }
 }

 const scalesHologram=(ownsHologram&&(candidate.action.kind==='buy_playing_card'||candidate.action.metadata.packFamily==='standard'))?1:0;
 const scalesConstellation=(ownsConstellation&&(candidate.action.kind==='buy_use_planet'||candidate.action.metadata.packFamily==='celestial'))?1:0;
 const scalesRedCard=(ownsRedCard&&candidate.action.kind==='open_pack'&&!isFinalBossShop(state)&&candidate.action.price<=4)?1:0;
 const triggersHallucination=(ownsHallucination&&candidate.action.kind==='open_pack')?1:0;

 // Voucher value (reusing exact catalog sets, plus Telescope alignment & Hieroglyph with >=5 hands).
 // POL-05: Guard persistent resource vouchers against anti-synergies (Burglar/Green/Ramen/Delayed Grat),
 // survival 0%->0% dead spend on Paint Brush, and late-Ante Telescope with <=2 shops left.
 let voucherPersistentValue=0;
 let telescopeAligned=0;
 if(candidate.action.kind==='buy_voucher'){
  const vid=candidate.action.metadata.catalogId??'';
  const ownsBurglar=owned.some(j=>normalizeCanonicalJokerId(j.catalogId)==='burglar');
  const ownsDiscardHostile=owned.some(j=>{
   const nid=normalizeCanonicalJokerId(j.catalogId);
   return nid==='green_joker'||nid==='ramen'||nid==='delayed_grat'||nid==='delayed_gratification';
  });
  if(vid==='v_antimatter')voucherPersistentValue=1.4;
  else if(vid==='v_wasteful'||vid==='v_recyclomancy'){
   if(ownsBurglar){
    voucherPersistentValue=0;
   } else if(ownsDiscardHostile){
    voucherPersistentValue=(regime==='survival'||ante>=5)?0.1:0.25;
   } else if(isFinalBossShop(state)&&sim?.provenance==='simulated'&&sim.baseWinRate>=0.85){
    voucherPersistentValue=0.2;
   } else {
    voucherPersistentValue=1.0;
   }
  } else if(vid==='v_paint_brush'||vid==='v_palette'){
   const survivalZeroNoHelp=regime==='survival'
    &&sim?.provenance==='simulated'
    &&sim.baseWinRate<=0.15
    &&sim.candidateWinRate<=sim.baseWinRate+0.03;
   voucherPersistentValue=survivalZeroNoHelp?0.15:1.0;
  } else if(PERSISTENT_RESOURCE_VOUCHERS.has(vid))voucherPersistentValue=1.0;
  else if(ECON_VOUCHERS.has(vid))voucherPersistentValue=isFinalBossShop(state)?0:0.95;
  else if(vid==='v_telescope'){
   const aligned=handsInfo.primary!==null&&handsInfo.mostPlayed!==null&&handsInfo.primary===handsInfo.mostPlayed;
   if(isFinalBossShop(state)){
    telescopeAligned=0;
    voucherPersistentValue=0;
   } else if(ante>=8){
    telescopeAligned=0;
    voucherPersistentValue=0.15;
   } else if(ante===7&&value(state.observed.nextBlind)?.kind==='boss'){
    telescopeAligned=aligned?1:0;
    voucherPersistentValue=aligned?0.35:0.15;
   } else {
    telescopeAligned=aligned?1:0;
    voucherPersistentValue=aligned?0.9:0.25;
   }
  } else if(vid==='v_hieroglyph'||vid==='v_petroglyph'){
   const handsPerRound=value(state.observed.resources.handsPerRound)??4;
   const discardsPerRound=value(state.observed.resources.discardsPerRound)??3;
   const holdSimVoucher=context.simByActionId?.get('hold');
   const holdWinVoucher=effectiveSimBaseWinRate(holdSimVoucher);
   const ownsBannerVoucher=owned.some(j=>normalizeCanonicalJokerId(j.catalogId)==='banner');
   if(conditionalScalingCheck){
    const safeFromDeficit=holdWinVoucher!==undefined
     ?holdWinVoucher>=0.70
     :(regime!=='survival'&&baseProxy.logScoreToNextBlind>=0.12&&baseProxy.logScoreToBoss>=0.10);
    if(vid==='v_hieroglyph'){
     if(!safeFromDeficit&&ante>=5){
      // F-02: Under real survival threat in Ante 5-8, -1 Ante + 3 extra shops saves dying runs (paired with real Fast-MC).
      voucherPersistentValue=handsPerRound>=5?0.50:(handsPerRound===4?0.20:-0.30);
     } else if(handsPerRound>=6&&ante<=6){
      // With 6+ hands (Grabber/Burglar), dropping 6->5 still keeps 5 hands while gaining 3 extra shops.
      voucherPersistentValue=0.35;
     } else {
      // Early Ante <= 4 (spend $10 on jokers instead of sacrificing 5th hand) or safe 4-5 hand run:
      // permanent -20%/-25% Ante 8 ceiling & -$1/round cashout outweighs 3 extra shops.
      voucherPersistentValue=handsPerRound===5?-0.35:-0.75;
     }
    } else {
     // v_petroglyph (-1 Ante, -1 discard/round): free with Burglar, cheaper than -1 hand with >=3 discards.
     if(ownsBurglar){
      voucherPersistentValue=(!safeFromDeficit||ante<=7)?0.85:0.10;
     } else if(!safeFromDeficit&&ante>=5){
      voucherPersistentValue=discardsPerRound>=2?0.50:0.15;
     } else if(discardsPerRound>=3&&ante<=6&&!ownsBannerVoucher){
      voucherPersistentValue=0.25;
     } else {
      voucherPersistentValue=-0.35;
     }
    }
   } else if(vid==='v_hieroglyph'){
    voucherPersistentValue=handsPerRound>=5&&ante<=6?0.95:0.15;
   }
  } else if(SURPLUS_SCALING_VOUCHERS.has(vid)){
   voucherPersistentValue=isFinalBossShop(state)?0.1:0.75;
  }
 }

 // Pack EV and Buffoon open-slot signal from pack-ev.ts.
 const packEvNetNorm=candidate.packEv?clamp(candidate.packEv.netUtilityScore/4,-1.5,2.5):0;
 const packRecommendedSignal=candidate.packEv?.recommendedSignal!==undefined
  ?candidate.packEv.recommendedSignal
  :(candidate.packEv?.recommended
    ?(candidate.packEv.tier==='strong'?1.0:0.65)
    :0);
 const isLateFullSlotSpectral=candidate.action.kind==='open_pack'
  &&candidate.action.metadata.packFamily==='spectral'&&ante>=6&&openSlots===0?1:0;
 const packBuffoonOpenSlotValue=candidate.action.kind==='open_pack'
  &&candidate.action.metadata.packFamily==='buffoon'&&openSlots>=1
  ?(openSlots>=2?1.0:(candidate.action.price<=rerollCost?0.85:0.45))
  :0;

 // Economy & surplus reroll signals.
 // Created cash (Hermit / Temperance) creates net wealth; selling a Joker merely liquidates an existing asset.
 // Under calibrated mode, soften rigid interest reserves ($50 Seed Money / $25 cap) when survival is threatened
 // or in Ante 6+ with thin boss margin (< 0.20 log10), while still respecting cash-scaling jokers (Bull/Bootstraps).
 const isVerifiableAction=candidate.action.kind!=='hold'&&!candidate.action.revealsHiddenInfo;
 const reserveOpts:TacticalCashReserveOptions={
  calibrated,
  mcRegime,
  shop2B,
  ...(nextBlindScenario?{nextBlindScenario:true}:{}),
  ...(continuousDeficit?{continuousDeficit:true}:{}),
  ...(bossDist?{bossDistance:bossDist}:{}),
  deltaLogNext,
  deltaLogBoss,
  luchadorGain:context.luchadorGain,
  verifiableAction:isVerifiableAction,
  manualReserve:context.manualReserve,
 };
 const bossRescue=isImmediateBossRescue(state,baseProxy,sim,reserveOpts);
 const reserve=computeTacticalCashReserve(state,baseProxy,regime,sim,reserveOpts);
 const surplusBefore=Math.max(0,moneyBefore-reserve);
 const holdExcessCashBase=!ownsCashScaler
  ?(isFinalBossShop(state)?clamp(moneyBefore/20,0,2.5):clamp(Math.max(0,moneyBefore-reserve-4)/20,0,2.5))
  :0;
 const holdExcessCashOverCap=(candidate.action.kind==='hold'||isOffBuildPlanet2B)?holdExcessCashBase:0;
 const immediateNetCashGainNorm=candidate.action.kind==='buy_use_tarot'
  ?clamp((candidate.immediateNetCashGain??0)/10,-1.5,3.0)
  :0;

 // Bloque 2B (opt-in): smooth rerollOverCapValue near the interest cap, allowing up to 1 interest tier ($5)
 // of tolerance in Ante >= 4 or when a decaying joker is near expiry (ice_cream <= 25, popcorn <= 8, ramen <= 1.25).
 // POL-02: Never award over-cap reroll bonus when owning Bull/Bootstraps (`!ownsCashScaler`).
 // POL-04: Attenuate rerollOverCapValue on high winrate (>=90% in endgame) and consecutive reroll streaks.
 const ownedVouchers=value(state.observed.outOfScope)?.vouchers??[];
 const baseRerollCost=Math.max(1,5-(ownedVouchers.includes('v_reroll_surplus')?2:0)-(ownedVouchers.includes('v_reroll_glut')?2:0));
 const effectiveRerollPrice=candidate.action.kind==='reroll'?Math.max(candidate.action.price,rerollCost):rerollCost;
 const rerollsTakenThisShop=effectiveRerollPrice>0?Math.max(0,effectiveRerollPrice-baseRerollCost):0;
 const holdSimForReroll=context.simByActionId?.get('hold');
 const holdWinRateForReroll=holdSimForReroll?.provenance==='simulated'
  ?holdSimForReroll.candidateWinRate
  :(sim?.provenance==='simulated'?sim.baseWinRate:undefined);

 const finalBossDiscountPct=ownedVouchers.includes('v_liquidation')?50:(ownedVouchers.includes('v_clearance_sale')?25:0);
 const ownsAstronomerForReroll=owned.some(j=>normalizeCanonicalJokerId(j.catalogId)==='astronomer');
 const creditAvailForReroll=owned.filter(j=>normalizeCanonicalJokerId(j.catalogId)==='credit_card').length*20;
 const spendableAfterReroll=moneyAfter+creditAvailForReroll;
 // Exact 1.0.1o-FULL card.lua:369-383 price of cheapest useful shop card (Planet/Tarot base $3, $0 with Astronomer)
 // vs full Joker search budget (base $6), applying Liquidation (50%) / Clearance Sale (25%).
 const minFinalShopBuy=ownsAstronomerForReroll?0:Math.max(1,Math.floor((3+0.5)*(100-finalBossDiscountPct)/100));
 const fullFinalShopBuy=Math.max(2,Math.floor((6+0.5)*(100-finalBossDiscountPct)/100));
 const finalBossRerollValue=spendableAfterReroll<minFinalShopBuy
  ?0
  :spendableAfterReroll>=fullFinalShopBuy
    ?1.2
    :Number((0.60+0.45*((spendableAfterReroll-minFinalShopBuy)/Math.max(1,fullFinalShopBuy-minFinalShopBuy))).toFixed(3));
 const isUnbuyableFinalReroll=candidate.action.kind==='reroll'
  &&isFinalBossShop(state)
  &&!ownsFlashCard
  &&spendableAfterReroll<minFinalShopBuy;

 let staysAboveReserve=moneyAfter>=reserve?1:0;
 let rerollOverCapValue=candidate.action.kind==='reroll'&&!ownsCashScaler
  ?(isFinalBossShop(state)?finalBossRerollValue
    :surplusBefore>=rerollCost&&(moneyAfter>=reserve+(rerollCost>=6?5:0))?clamp((moneyAfter-reserve)/10,0.45,1.6)
    :0)
  :0;
 if(shop2B&&candidate.action.kind==='reroll'&&!ownsCashScaler){
  if(isFinalBossShop(state)){
   rerollOverCapValue=finalBossRerollValue;
  } else {
   const hasExpiringDecaying2B=owned.some(j=>{
    const id=normalizeCanonicalJokerId(j.catalogId);
    if(id==='ice_cream'){const c=value(j.counters.chips);return c!==undefined&&c<=25;}
    if(id==='popcorn'){const m=value(j.counters.mult);return m!==undefined&&m<=8;}
    if(id==='ramen'){const x=value(j.counters.x100);return x!==undefined&&x<=125;}
    return false;
   });
   const tolerance=ante>=4||hasExpiringDecaying2B?5:0;
   const effReserve=Math.max(0,reserve-tolerance);
   const effSurplusBefore=Math.max(0,moneyBefore-effReserve);
   const effMoneyAfter=moneyAfter-effReserve;
   const unbuyableLowReserveReroll=effReserve<minFinalShopBuy&&!ownsFlashCard&&spendableAfterReroll<minFinalShopBuy;
   if(effSurplusBefore>0&&effMoneyAfter>=0&&!unbuyableLowReserveReroll){
    const costScale=rerollCost>=6?0.85:1.0;
    if(moneyAfter>=reserve){
     rerollOverCapValue=clamp((0.45+(moneyAfter-reserve)/10)*costScale,0.45,1.6);
    } else if(tolerance>0&&effMoneyAfter>=0){
     rerollOverCapValue=clamp((0.45+effMoneyAfter/10)*costScale,0.45,1.2);
     staysAboveReserve=1;
    } else {
     rerollOverCapValue=0;
    }
   } else {
    rerollOverCapValue=0;
   }
  }
 }
 // B-01: Allow Bull/Bootstraps builds facing MC-confirmed survival risk to search via rerolls instead of
 // freezing at rerollOverCapValue=0 with $23-$205 unspent cash against Violet Vessel / The Needle.
 // Safe/growth Bull runs and non-MC proxy fallbacks remain strictly frozen (POL-02).
 if(conditionalScalingCheck&&mcRegime&&holdWinRateForReroll!==undefined&&candidate.action.kind==='reroll'&&ownsCashScaler){
  if(isFinalBossShop(state)){
   const bullFinalCrisis=holdWinRateForReroll<0.85;
   if(bullFinalCrisis&&spendableAfterReroll>=fullFinalShopBuy&&rerollsTakenThisShop<6){
    const deficitScale=clip01((0.85-holdWinRateForReroll)/0.50);
    const streakScale=rerollsTakenThisShop>=4?0.65:1.0;
    rerollOverCapValue=Number(clamp(finalBossRerollValue*Math.max(0.85,deficitScale)*streakScale,0.75,1.35).toFixed(3));
   }
  } else {
   const bullSurvivalCrisis=holdWinRateForReroll<0.55;
   if(bullSurvivalCrisis&&moneyAfter>=reserve+fullFinalShopBuy&&rerollsTakenThisShop<4){
    const deficitScale=clip01((0.65-holdWinRateForReroll)/0.45);
    const costScale=rerollCost>=7?0.80:1.0;
    const streakScale=rerollsTakenThisShop===3?0.5:1.0;
    rerollOverCapValue=Number(clamp((0.85+(moneyAfter-reserve-fullFinalShopBuy)/25)*costScale*Math.max(0.85,deficitScale)*streakScale,0.75,1.45).toFixed(3));
   }
  }
 }
 if(candidate.action.kind==='reroll'&&rerollOverCapValue>0){
  if(isFinalBossShop(state)){
   if(holdWinRateForReroll!==undefined&&holdWinRateForReroll>=0.90&&rerollsTakenThisShop>=2){
    rerollOverCapValue*=0.2;
   }
  } else {
   if(holdWinRateForReroll!==undefined&&holdWinRateForReroll>=0.90&&(ante>=7||regime==='endgame')){
    rerollOverCapValue*=holdWinRateForReroll>=0.95?0.25:0.5;
   }
   const safeFromSurvival=holdWinRateForReroll!==undefined?holdWinRateForReroll>=0.75:regime!=='survival';
   if(rerollsTakenThisShop>=2&&safeFromSurvival){
    const streakScale=rerollsTakenThisShop>=4?0:(rerollsTakenThisShop===3?0.2:0.5);
    rerollOverCapValue*=streakScale;
   }
  }
  rerollOverCapValue=Number(rerollOverCapValue.toFixed(3));
 }
 const rerollPenaltyCap=rerollsTakenThisShop>=3&&regime!=='survival'?4.0:2.5;
 const rerollCostPenalty=candidate.action.kind==='reroll'
  ?clamp(candidate.action.price/5,0,rerollPenaltyCap)+(ownsChaos&&candidate.action.price>=6&&regime!=='survival'?0.6:0)
  :0;

 const isNetPositiveCashTarot=cashOnce
  &&candidate.action.kind==='buy_use_tarot'
  &&(candidate.immediateNetCashGain??0)>0;
 const freeUtilityTarot=isNetPositiveCashTarot
  ?clamp((candidate.immediateNetCashGain??0)/8,0.4,2.0)
  :(candidate.action.kind==='buy_use_tarot'
    &&(candidate.action.metadata.catalogId==='c_emperor'||candidate.action.metadata.catalogId==='c_high_priestess')
    &&candidate.action.price<=2&&hasConsRoom?1:0);

 const isSafeAnteVoucher=conditionalScalingCheck
  &&candidate.action.kind==='buy_voucher'
  &&(candidate.action.metadata.catalogId==='v_hieroglyph'||candidate.action.metadata.catalogId==='v_petroglyph')
  &&(()=>{
   if(ante<5)return true;
   const hv=effectiveSimBaseWinRate(context.simByActionId?.get('hold'));
   return hv!==undefined
    ?hv>=0.70
    :(regime!=='survival'&&baseProxy.logScoreToNextBlind>=0.12&&baseProxy.logScoreToBoss>=0.10);
  })();
 // F-03: Dual-horizon boss swap guard — never bribe selling an already-owned countered joker via
 // bossCounterPenalty drop (0 - 1 = +1.8..+2.2 utility), and account for permanent neutral-boss power loss
 // when a temporary 1-round debuff/restriction boss (The Plant, The Eye, The Needle, suit debuffs) hides it.
 const activeBossId=value(currentAnteBoss(state)?.value.bossId)??'none';
 const ownsChicot=owned.some(j=>normalizeCanonicalJokerId(j.catalogId)==='chicot');
 let dualHorizonHiddenLoss=0;
 if(conditionalScalingCheck&&isSellOrSwap&&!isFinalBossShop(state)&&!ownsChicot&&TEMPORARY_COUNTER_BOSSES.has(activeBossId)){
  const neutralBase=estimatePartialRunScore(stripBossForNeutralHorizon(state),proxyOpts);
  const neutralAfter=estimatePartialRunScore(stripBossForNeutralHorizon(candidate.projectedState),proxyOpts);
  const neutralDelta=neutralAfter.logScoreToNextBlind-neutralBase.logScoreToNextBlind;
  const activeBossDelta=bossDist?.distance===0?deltaLogNext:deltaLogBoss;
  dualHorizonHiddenLoss=Math.max(0,activeBossDelta-neutralDelta);
 }
 const adjDeltaLogNext=isSafeAnteVoucher
  ?Math.min(0,deltaLogNext)
  :(dualHorizonHiddenLoss>0.03&&bossDist?.distance===0?deltaLogNext-0.60*dualHorizonHiddenLoss:deltaLogNext);
 const adjDeltaLogBoss=isSafeAnteVoucher
  ?Math.min(0,deltaLogBoss)
  :(dualHorizonHiddenLoss>0.03&&bossDist?.distance!==0?deltaLogBoss-0.60*dualHorizonHiddenLoss:deltaLogBoss);

 const rawProxyLogBoss=clamp(afterProxy.logScoreToBoss,-2,2);
 const rawDeltaLogBoss=isOffBuildPlanet2B?Math.min(0,clamp(adjDeltaLogBoss,-1.5,2.0)):clamp(adjDeltaLogBoss,-1.5,2.0);
 const rawClosesBossGap=(isOffBuildPlanet2B||isSafeAnteVoucher)?0:closesBossGap;
 const rawBossCounter=conditionalScalingCheck&&isSellOrSwap
  ?Math.max(afterProxy.composition.bossCounterPenalty,baseProxy.composition.bossCounterPenalty)
  :afterProxy.composition.bossCounterPenalty;
 // PR B2.2b: at d = 0 (next === boss), zero out *Boss features so the immediate boss is never
 // double-counted with the `next` block; at d > 0, preserve full boss proxy sensitivity (1.0)
 // when same-Ante boss is valid, and 0 when stale/absent.
 const bossSignalScale=applyBossDistance&&bossDist
  ?(bossDist.distance===0?0:(bossDist.hasSameAnteBoss?1:0))
  :1;
 const bossCounterScale=applyBossDistance&&bossDist
  ?(bossDist.hasSameAnteBoss?1:0)
  :1;

 const holdSim=context.simByActionId?.get('hold');
 const reliefInfo=(continuousDeficit||swapOpportunityCost)
  ?computeDeficitRelief(holdSim,sim)
  :{relief:0,known:0 as const,holdLoss:null,candLoss:null};
 const reliefBoost=continuousDeficit?0.25*reliefInfo.relief:0;
 const nextBlindGuardDrop=(
  nextBlindScenario
  &&sim?.provenance==='simulated'
  &&sim.nextBlindBaseWinRate!==undefined
  &&sim.nextBlindCandidateWinRate!==undefined
 )
  ?Math.max(0,sim.nextBlindBaseWinRate-sim.nextBlindCandidateWinRate)
  :0;
 const nextBlindRescueGain=(
  nextBlindScenario
  &&sim?.provenance==='simulated'
  &&sim.nextBlindBaseWinRate!==undefined
  &&sim.nextBlindCandidateWinRate!==undefined
  &&sim.nextBlindBaseWinRate<0.85
 )
  ?Math.max(0,sim.nextBlindCandidateWinRate-sim.nextBlindBaseWinRate)
  :0;

 // PR B2.4 + F-01/F-29: continuous known active xMult ratio evaluated on the SAME hand
 // (eliminating hand-switch artifacts like Ancient Joker on buy_joker or deltaLogNext > 0 swaps)
 // and excluding temporary Campfire sale-tick bumps on kept Campfire jokers.
 const useOwnXMultGuard=strictObservedCounters||shop2B||swapOpportunityCost;
 const evalXHand=afterProxy.bestHand;
 let campfireSaleBumpFactor=1;
 if(useOwnXMultGuard&&candidate.action.kind==='swap_joker'){
  for(const j of owned){
   if(j.instanceId===candidate.action.sellInstanceId)continue;
   if(normalizeCanonicalJokerId(j.catalogId)!=='campfire')continue;
   const afterInst=projectedOwned.find(p=>p.instanceId===j.instanceId);
   const beforeC=value(j.counters.x100);
   const afterC=afterInst?value(afterInst.counters.x100):undefined;
   if(beforeC!==undefined&&afterC!==undefined&&beforeC>=100&&afterC>beforeC){
    campfireSaleBumpFactor*=afterC/beforeC;
   }
  }
 }
 const effectiveBeforeX=useOwnXMultGuard
  ?(baseProxy.xmultByHand?.[evalXHand]??baseProxy.composition.activeXMultProduct)
  :baseProxy.composition.activeXMultProduct;
 const effectiveAfterXRaw=useOwnXMultGuard
  ?(afterProxy.xmultByHand?.[evalXHand]??afterProxy.composition.activeXMultProduct)
  :afterProxy.composition.activeXMultProduct;
 const effectiveAfterX=campfireSaleBumpFactor>1?effectiveAfterXRaw/campfireSaleBumpFactor:effectiveAfterXRaw;
 const effectiveDeltaXMult=effectiveAfterX-effectiveBeforeX;

 let addsActiveXMultVal=isBuyOrSwap&&effectiveDeltaXMult>=0.35
  ?clamp(Math.log2(Math.max(1,effectiveAfterX)/Math.max(1,effectiveBeforeX)),0,2.0)
  :0;
 let swapXMultKnown:0|1=1;
 if(swapOpportunityCost&&candidate.action.kind==='swap_joker'){
  const projectedJokers=value(candidate.projectedState.observed.jokers);
  const boughtInst=projectedJokers&&projectedJokers.length>0?projectedJokers[projectedJokers.length-1]:undefined;
  const boughtHasUnknownCounter=Boolean(
   boughtInst
   &&Object.values(boughtInst.counters).some(f=>f.status==='unknown'),
  );
  const boughtNorm=boughtId?normalizeCanonicalJokerId(boughtId):'';
  const ownsOops=owned.some(j=>normalizeCanonicalJokerId(j.catalogId)==='oops'&&j.instanceId!==candidate.action.sellInstanceId);
  const boughtUncertainActivation=
   boughtNorm==='idol'
   ||(boughtNorm==='ancient'&&boughtInst?.counters.suit?.status!=='known')
   ||(boughtNorm==='bloodstone'&&!ownsOops)
   ||(boughtNorm==='throwback'&&ctx?.blindsSkipped?.status!=='known')
   ||(DECK_DEPENDENT_XMULT_JOKERS.has(boughtNorm)&&afterProxy.deckAssumed==='unknown_conservative')
   ||((boughtNorm==='blueprint'||boughtNorm==='brainstorm')&&baseProxy.composition.unknownCounterCount>0);
  const handSwitchArtifact=afterProxy.bestHand!==baseProxy.bestHand&&deltaLogNext<=0;
  const swapX=handSwitchArtifact
   ?{value:0,known:1 as const}
   :computeSwapActiveXMult(
     effectiveBeforeX,
     effectiveAfterX,
     soldHasAnyUnknownCounter||boughtHasUnknownCounter||boughtUncertainActivation,
    );
  addsActiveXMultVal=swapX.value;
  swapXMultKnown=swapX.known;
 }

 const isFullTraySwap=candidate.action.kind==='swap_joker'&&owned.length>=slots;
 const isSwapActionVal=candidate.action.kind==='swap_joker'
  ?(swapOpportunityCost
    ?computeSwapActionFriction({
      isFullTraySwap,
      holdSim,
      candSim:sim,
      deltaLogNext,
      nextBlindGuardDrop,
      relief:reliefInfo.relief,
      reliefKnown:reliefInfo.known,
      soldHasUnknownCounter:soldHasAnyUnknownCounter,
     }).isSwapAction
    :1)
  :0;

 let addsUnmodeledEconEngineVal:number|undefined;
 if(needHorizonBreakdown){
  if(baseHorizonBreakdown&&afterHorizonBreakdown){
   const boughtNorm=boughtId?normalizeCanonicalJokerId(boughtId):'';
   const soldNorm=soldId?normalizeCanonicalJokerId(soldId):'';
   const boughtAlreadyModeled=Boolean(boughtNorm&&afterHorizonBreakdown.modeledEconJokerIds.includes(boughtNorm));
   const soldAlreadyModeled=Boolean(soldNorm&&baseHorizonBreakdown.modeledEconJokerIds.includes(soldNorm));
   const boughtUnmodeled=boughtAlreadyModeled?0:boughtEconVal;
   const soldUnmodeled=soldAlreadyModeled?0:soldEconVal;
   addsUnmodeledEconEngineVal=Number((boughtUnmodeled-soldUnmodeled).toFixed(3));
  } else {
   addsUnmodeledEconEngineVal=Number((boughtEconVal-soldEconVal).toFixed(3));
  }
 }

 const cashOnceLiq=cashOnce
  ?computeCashOnceLiquidity({
    moneyBefore,
    moneyAfter,
    reserve,
    interestCap:effectiveInterestReserve(state)??25,
    hasManualReserve:context.manualReserve!==undefined,
    isFinalBoss:isFinalBossShop(state),
    ownsCashScaler,
    holdSim,
    candSim:sim,
    baseBreakdown:baseHorizonBreakdown??null,
    afterBreakdown:afterHorizonBreakdown,
   })
  :undefined;
 const isRevealBaseAction=revealZeroBase&&(candidate.action.kind==='reroll'||candidate.action.kind==='open_pack');
 const effectiveAddsEconEngine=cashOnce&&addsUnmodeledEconEngineVal!==undefined
  ?addsUnmodeledEconEngineVal
  :Number((boughtEconVal-soldEconVal).toFixed(3));

 const rawDeltaSim=sim?clamp(sim.candidateWinRate-sim.baseWinRate,-1,1):0;
 const guardedDeltaSim=nextBlindGuardDrop>0
  ?clamp(Math.min(rawDeltaSim,-nextBlindGuardDrop),-1,1)
  :(nextBlindRescueGain>0?clamp(Math.max(rawDeltaSim,nextBlindRescueGain),-1,1):rawDeltaSim);
 const guardedSimWinRate=sim
  ?clamp(sim.candidateWinRate-nextBlindGuardDrop+(nextBlindRescueGain>rawDeltaSim?nextBlindRescueGain-Math.max(0,rawDeltaSim):0),0,1)
  :0;

 const boughtNormForFree=boughtId?normalizeCanonicalJokerId(boughtId):'';
 const boughtIsFreeSafeUtility=Boolean(candidate.action.metadata.isFree)
  &&candidate.action.kind==='buy_joker'
  &&!boughtIsRental
  &&!(candidate.boughtJokerStickers?.includes('eternal')??false)
  &&boughtNormForFree!=='stencil'
  &&boughtNormForFree!=='madness'
  &&boughtNormForFree!=='ceremonial'
  &&!(boughtNormForFree==='burglar'&&owned.some(j=>{
   const id=normalizeCanonicalJokerId(j.catalogId);
   return id==='banner'||id==='burnt'||id==='delayed_grat'||id==='delayed_gratification';
  }));
 const pureUtilityEarlyFlag=isBuyOrSwap&&boughtIsPureUtility&&!boughtIsFreeSafeUtility&&ante<=2&&openSlots>=3;

 const values:Record<string,number>={
  // 1. Exact MC survival (knownFlag=1 only when MC actually simulated this candidate).
  // Under B2.3 (`continuousDeficit`), adds `0.25 * relief` to both centered probability features so the linear
  // margin receives `0.25 * (wSim + wDelta) * relief` while raw `p` stays untouched on `SimulationSignal`.
  // Under B2.2b (`nextBlindScenario`), enforces the selective immediate-blind guard against crashes/rescues.
  simWinRate:sim?guardedSimWinRate+reliefBoost:0,
  deltaSimWinRate:sim?guardedDeltaSim+reliefBoost:0,
  simSpareHandRate:sim?sim.candidateSpareHandRate:0,

  // 1b. Learned 3-round state value delta (Phase 2.2; 0 when no valueModel or reveal action).
  deltaValueSurvive3R,
  deltaValueExpectedAnte,

  // 2. Analytical H1 partial-deck score proxy (ALWAYS available, zero hidden draws).
  proxyLogScoreToNext:clamp(afterProxy.logScoreToNextBlind,-2,2),
  deltaProxyLogScore:isOffBuildPlanet2B?Math.min(0,clamp(adjDeltaLogNext,-1.5,2.0)):clamp(adjDeltaLogNext,-1.5,2.0),
  proxyLogScoreToBoss:bossSignalScale===0?0:rawProxyLogBoss*bossSignalScale,
  deltaProxyLogBoss:bossSignalScale===0?0:rawDeltaLogBoss*bossSignalScale,
  closesNextBlindGap:(isOffBuildPlanet2B||isSafeAnteVoucher)?0:closesNextGap,
  closesBossGap:bossSignalScale===0?0:rawClosesBossGap*bossSignalScale,
  bossCounterPenalty:bossCounterScale===0?0:rawBossCounter*bossCounterScale,

  // 3. Composition balance.
  addsMissingBaseMult:isBuyOrSwap&&needsBaseMult&&deltaFlatMult>=4?clamp(deltaFlatMult/15,0.4,1.5):0,
  addsMissingChips:isBuyOrSwap&&needsChips&&deltaChips>=30?clamp(deltaChips/80,0.4,1.5):0,
  addsActiveXMult:addsActiveXMultVal,
  addsScalingPotential:Number((boughtScalingVal-soldScalingVal).toFixed(3)),
  addsEconEngine:effectiveAddsEconEngine,
  ...(addsUnmodeledEconEngineVal!==undefined?{addsUnmodeledEconEngine:addsUnmodeledEconEngineVal}:{}),
  isDormantXMultWhenStarving:isDormantXMultBought&&needsBaseMult?1:0,
  sellsUnknownCounterScaler,
  replacesWeakOrDecaying:replacesWeakOrDecaying?1:0,
  isDecayingLate:isBuyOrSwap&&boughtIsDecayingLate?1:0,
  isPureUtilityEarly:continuousDeficit
   ?(pureUtilityEarlyFlag?1:0)
   :((pureUtilityEarlyFlag||isOffBuildPlanet2B)?1:0),
  ...(continuousDeficit?{isOffBuildPlanet:isOffBuildPlanet2B?1:0}:{}),
  boughtIsRental:isBuyOrSwap&&boughtIsRental?1:0,
  nerfsStencil:nerfsStencil?1:0,
  sellsAstronomerWithFreeOffers:sellsAstronomerWithFree?1:0,
  sellsScalingOrEconWithOpenSlot:sellsScalingOrEconOpenSlot?1:0,

  // 4. Economy & 3-round horizon (replaced by single `liquidityDeltaNorm` when `cashOnce` is active).
  moneyAfterNorm:cashOnce?0:clamp(moneyAfter/50,-0.5,2.5),
  interestLostNorm:cashOnce?0:(bossRescue?0:clamp(candidate.action.interestLost/5,0,2)),
  staysAboveInterestCap:cashOnce?0:staysAboveReserve,
  exceedsInterestCapBefore:cashOnce?0:(surplusBefore>=4?1:0),
  holdExcessCashOverCap:cashOnce?0:holdExcessCashOverCap,
  immediateNetCashGainNorm:cashOnce?0:immediateNetCashGainNorm,
  deltaHorizonCash3RNorm:cashOnce?0:(deltaHorizon!==null?clamp(deltaHorizon/20,-2,2):0),
  ...(cashOnceLiq!==undefined?{liquidityDeltaNorm:cashOnceLiq.liquidityDeltaNorm}:{}),
  isFreeOffer:isRevealBaseAction?0:(candidate.action.metadata.isFree?1:0),
  spendRatio:cashOnce?0:(moneyBefore>0?clamp(candidate.action.price/moneyBefore,0,1.5):0),

  // 5. Catalog synergies, packs, vouchers & info (heuristic reveal bonuses zeroed in `F₀` when `revealZeroBase` is active).
  scalesHologram:isRevealBaseAction?0:scalesHologram,
  scalesConstellation:isRevealBaseAction?0:scalesConstellation,
  scalesRedCard:isRevealBaseAction?0:scalesRedCard,
  triggersHallucination:isRevealBaseAction?0:triggersHallucination,
  upgradesPrimaryHand,
  upgradesTiedTopHand,
  voucherPersistentValue,
  telescopeAligned,
  packEvNetNorm:isRevealBaseAction?0:packEvNetNorm,
  packRecommendedSignal:isRevealBaseAction?0:packRecommendedSignal,
  packBuffoonOpenSlotValue:isRevealBaseAction?0:packBuffoonOpenSlotValue,
  freeUtilityTarot,
  revealsHiddenInfo:(isRevealBaseAction||isUnbuyableFinalReroll)?0:(candidate.action.revealsHiddenInfo?1:0),
  rerollOverCapValue:isRevealBaseAction?0:rerollOverCapValue,
  rerollCostPenalty:isRevealBaseAction?0:rerollCostPenalty,
  hasFlashCardReroll:isRevealBaseAction?0:(candidate.action.kind==='reroll'&&ownsFlashCard?1:0),
  isLateFullSlotSpectral:isRevealBaseAction?0:isLateFullSlotSpectral,
  isHoldAction:revealZeroBase?0:(candidate.action.kind==='hold'?1:0),
  isSwapAction:isSwapActionVal,
  isStandaloneSell:isStandaloneSellVal,
  openSlotRatio:slots>0?openSlots/slots:0,
  anteProgress:clamp(ante/8,0.125,1.25),
 };

 // Ensure every value is finite (strict NaN/Infinity guard).
 for(const key of Object.keys(values)){
  if(!Number.isFinite(values[key]))values[key]=0;
 }

 // Separate own MC simulation from inherited imputation anchor:
 // inherited signals keep deltaSimWinRate = 0 and knownFlags = 0 while preserving exact score parity.
 const hasOwnMc=Boolean(sim&&(sim.provenance==='simulated'||sim.provenance===undefined));
 const bossProxyKnown:0|1=applyBossDistance&&bossDist
  ?(bossDist.hasSameAnteBoss&&bossDist.distance!==0?1:0)
  :1;
 const knownFlags:Record<string,0|1>={
  simWinRate:hasOwnMc?1:0,
  deltaSimWinRate:hasOwnMc?1:0,
  simSpareHandRate:hasOwnMc?1:0,
  ...(continuousDeficit?{simDeficitRelief:reliefInfo.known}:{}),
  ...(swapOpportunityCost?{addsActiveXMult:swapXMultKnown}:{}),
  deltaValueSurvive3R:valueKnown,
  deltaValueExpectedAnte:valueKnown,
  deltaHorizonCash3RNorm:cashOnceLiq!==undefined?cashOnceLiq.known:(deltaHorizon!==null?1:0),
  ...(cashOnceLiq!==undefined?{liquidityDeltaNorm:cashOnceLiq.known}:{}),
  packEvNetNorm:candidate.packEv?1:0,
  proxyLogScoreToNext:1,
  deltaProxyLogScore:1,
  proxyLogScoreToBoss:bossProxyKnown,
  deltaProxyLogBoss:bossProxyKnown,
  moneyAfterNorm:1,
  interestLostNorm:1,
 };

 return {
  schemaVersion:FEATURE_SCHEMA_VERSION,
  regime,
  values,
  knownFlags,
 };
}

export function jokerRarity(catalogId:string):number {
 return ALL_JOKER_FACTS[catalogId]?.rarity??1;
}

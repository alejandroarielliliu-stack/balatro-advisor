import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {shopDeckHygiene} from './deck-hygiene.js';
import type {ShopHygieneVetoEntry} from './deck-hygiene.js';
import {bossScenario,canSellLuchador,computeBossDistance} from './boss-scenario.js';
import type {Fact,GameStateV02,JokerInstance} from '../state/model.js';
import {generateShopCandidates} from './candidate-generator.js';
import type {GeneratedShopCandidate} from './candidate-generator.js';
import type {CandidateAction,StrategicFeatureVector,StrategicRegime,UtilityModelArtifact} from './decision-contract.js';
import {FIT_PROFILES} from './fit-profiles.js';
import {classifyHandIntent} from './hand-intent.js';
import type {HandIntentClassification} from './hand-intent.js';
import {UTILITY_MODEL_V2_0_SEED} from './models/utility-v2.0-seed.js';
import {estimatePartialRunScore} from './partial-score-proxy.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import type {PackEvContext} from './pack-ev.js';
import {normalizeCanonicalJokerId} from './shadow22/contract.js';
import type {ShopPlan} from './shop-context.js';
import type {ShopRecommendation,VisiblePurchaseKind} from './shop-fallback.js';
import {SHOP_REVEAL_TABLE_B2} from './models/shop-reveal-b2.js';
import type {ShopRevealTableArtifact} from './models/shop-reveal-b2.js';
import {buildRevealBucketKeys,lookupRevealTableEntry,projectRevealBaseState,scoreRevealDelta} from './shop-continuation.js';
import type {RevealFallbackReason,RevealTableLookupHit} from './shop-continuation.js';
import {
 ECON_JOKERS,TIER0_UTILITY_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,UNMODELED_ACTIVE_ECON_JOKERS,
 effectiveInterestReserve,isFinalBossShop,ownsCashScalingJoker,projectEconomicHorizon,projectEconomicHorizonBreakdown,
} from './shop-fallback.js';
import {inferPrimaryHand} from './skip-tag-strategy.js';
import {computeSurvivalMix,computeTacticalCashReserve,effectiveSimBaseWinRate,extractStrategicFeatures,resolveLiquidityDeltaWeight} from './strategic-features.js';
import type {HorizonCashCacheEntry,SimulationScenarioMeta,SimulationSignal,SurvivalMix} from './strategic-features.js';
import {predictStateValue} from './value-estimator.js';
import type {ValueEstimatorArtifact} from './value-estimator.js';

export const SHADOW_POLICY_VERSION='shadow-utility-2.0-seed';
export const FLAT_MC_REGRESSION_MIN_SAMPLES=16;
export const FLAT_MC_REGRESSION_P50_DROP_THRESHOLD=-0.20;
export const FLAT_MC_REGRESSION_NEXT_BLIND_RESCUE_EPS=0.05;
export const FLAT_MC_REGRESSION_CLAMP_MARGIN=1.0;

const knownNum=(fact:Fact<number>|undefined):number|undefined=>fact?.status==='known'&&Number.isFinite(fact.value)?fact.value:undefined;

function isInCatalogSet(rawId:string,normId:string,set:ReadonlySet<string>):boolean {
 if(set.has(rawId)||set.has(normId))return true;
 if(normId==='trousers'&&set.has('spare_trousers'))return true;
 if(normId==='caino'&&set.has('canio'))return true;
 return false;
}

/** H3-LOG-06: Identify strictly flat, non-scaling scoring jokers (chips/mult only, zero growth/xMult/retrigger/econ/utility).
 * Polychrome and Negative editions are exempt because they carry persistent multiplicative or slot-free value. */
export function isFlatNonScalingJoker(catalogId:string|undefined,edition?:string|undefined):boolean {
 if(!catalogId)return false;
 if(edition==='polychrome'||edition==='negative')return false;
 const norm=normalizeCanonicalJokerId(catalogId);
 if(
  isInCatalogSet(catalogId,norm,TIER3_XMULT_JOKERS)
  ||isInCatalogSet(catalogId,norm,TIER2_SCALING_JOKERS)
  ||isInCatalogSet(catalogId,norm,ECON_JOKERS)
  ||isInCatalogSet(catalogId,norm,UNMODELED_ACTIVE_ECON_JOKERS)
  ||isInCatalogSet(catalogId,norm,TIER0_UTILITY_JOKERS)
 ){
  return false;
 }
 const artId=ALL_JOKER_FACTS[norm]?.artId??`j_${norm}`;
 const profile=FIT_PROFILES[artId];
 return Boolean(profile&&profile.roles.length>0&&profile.roles.every(r=>r==='chips'||r==='mult'));
}

function isSoldExpiringDecayingJoker(state:GameStateV02,candidate:GeneratedShopCandidate):boolean {
 if(candidate.action.kind!=='swap_joker'||!candidate.action.sellInstanceId)return false;
 if(state.observed.jokers.status!=='known')return false;
 const soldInst:JokerInstance|undefined=state.observed.jokers.value.find(j=>j.instanceId===candidate.action.sellInstanceId);
 if(!soldInst)return false;
 const soldNorm=normalizeCanonicalJokerId(soldInst.catalogId);
 if(soldNorm==='popcorn'){
  const mult=knownNum(soldInst.counters.mult);
  return mult!==undefined&&mult<=4;
 }
 if(soldNorm==='ice_cream'){
  const chips=knownNum(soldInst.counters.chips);
  return chips!==undefined&&chips<=25;
 }
 if(soldNorm==='selzer'){
  const hands=knownNum(soldInst.counters.hands);
  return hands!==undefined&&hands<=2;
 }
 if(soldNorm==='turtle_bean'){
  const hSize=knownNum(soldInst.counters.hSize);
  return hSize!==undefined&&hSize<=1;
 }
 return false;
}

/** H3-LOG-06: Guard against buying/swapping into a flat non-scaling joker when CRN-paired own Fast-MC
 * simultaneously shows `>= 20%` median score drop AND strict win-rate drop on the same scenario. */
export function isFlatNonScalingMcRegression(
 state:GameStateV02,
 candidate:GeneratedShopCandidate,
 holdSim?:SimulationSignal|undefined,
 candSim?:SimulationSignal|undefined,
):boolean {
 if(candidate.action.kind!=='buy_joker'&&candidate.action.kind!=='swap_joker')return false;
 if(!isFlatNonScalingJoker(candidate.boughtJokerCatalogId,candidate.boughtJokerEdition))return false;
 if(isSoldExpiringDecayingJoker(state,candidate))return false;
 if(!holdSim||!candSim)return false;
 if(holdSim.provenance!=='simulated'||candSim.provenance!=='simulated')return false;
 if(holdSim.legalIntervention!==undefined||candSim.legalIntervention!==undefined)return false;
 const samples=holdSim.samples??0;
 if(!Number.isFinite(samples)||samples<FLAT_MC_REGRESSION_MIN_SAMPLES||candSim.samples!==samples)return false;
 const hSc=holdSim.scenario;
 const cSc=candSim.scenario;
 if(!hSc||!cSc||hSc.blindKind==='unknown'||cSc.blindKind==='unknown'||hSc.ante===null||cSc.ante===null)return false;
 if(hSc.ante!==cSc.ante||hSc.blindKind!==cSc.blindKind||hSc.targetChips!==cSc.targetChips||hSc.bossName!==cSc.bossName){
  return false;
 }
 if(!Number.isFinite(holdSim.candidateWinRate)||!Number.isFinite(candSim.candidateWinRate))return false;
 if(!(candSim.candidateWinRate<holdSim.candidateWinRate))return false;
 const baseP50=holdSim.quantiles?.p50??candSim.baseQuantiles?.p50;
 const candP50=candSim.quantiles?.p50;
 if(baseP50===undefined||candP50===undefined||!Number.isFinite(baseP50)||!Number.isFinite(candP50)||baseP50<=0){
  return false;
 }
 if((candP50-baseP50)/baseP50>FLAT_MC_REGRESSION_P50_DROP_THRESHOLD+1e-12)return false;
 if(
  candSim.nextBlindBaseWinRate!==undefined
  &&candSim.nextBlindCandidateWinRate!==undefined
  &&Number.isFinite(candSim.nextBlindBaseWinRate)
  &&Number.isFinite(candSim.nextBlindCandidateWinRate)
  &&candSim.nextBlindCandidateWinRate-candSim.nextBlindBaseWinRate>FLAT_MC_REGRESSION_NEXT_BLIND_RESCUE_EPS+1e-12
 ){
  return false;
 }
 return true;
}

export interface FeatureContribution {
 feature:string;
 deltaValue:number;
 weight:number;
 contribution:number;
}

export interface ScoredShadowCandidate {
 candidate:GeneratedShopCandidate;
 features:StrategicFeatureVector;
 score:number;
 marginOverHold:number;
 hygieneCost?:number|undefined;
 topContributions:FeatureContribution[];
}

export interface ShadowShopAssessment {
 policyVersion:string;
 modelVersion:string;
 regime:StrategicRegime;
 regimeMix?:{survival:number;growth:number;endgame:number}|undefined;
 effectiveHoldThreshold?:number|undefined;
 hygieneVetoes?:readonly ShopHygieneVetoEntry[]|undefined;
 /** PR B2.5: true when `revealContinuation` fell back to full B2.4 ranking (never mixes two scales in one shop). */
 evFallback?:boolean|undefined;
 evFallbackReason?:RevealFallbackReason|undefined;
 revealContinuationActive?:boolean|undefined;
 baseProxy:PartialScoreProxyEstimate;
 shop:ShopRecommendation;
 selectedAction:CandidateAction;
 ranked:ScoredShadowCandidate[];
 /** 0 = decisive margin, approaches 1 when top-2 options are tightly tied. */
 uncertainty:number;
 elapsedMs:number;
}

const FEATURE_LABELS_ES:Readonly<Record<string,string>>={
 deltaSimWinRate:'sube la supervivencia simulada',
 deltaValueSurvive3R:'sube la supervivencia estimada a 3 rondas',
 deltaValueExpectedAnte:'mejora el avance esperado de Antes',
 deltaProxyLogScore:'mejora la puntuación proyectada para la ciega',
 deltaProxyLogBoss:'refuerza el margen frente al jefe',
 closesNextBlindGap:'cubre el déficit de puntuación inmediato',
 closesBossGap:'acerca la puntuación a la meta del jefe',
 addsMissingBaseMult:'añade +Mult base que faltaba en la mesa',
 addsMissingChips:'añade +Fichas base necesarias',
 addsActiveXMult:'aporta multiplicador ×Mult activo inmediato',
 addsScalingPotential:'incorpora escalado para los siguientes Antes',
 addsEconEngine:'fortalece la generación de ingresos por ronda',
 replacesWeakOrDecaying:'reemplaza una pieza débil o en desgaste',
 immediateNetCashGainNorm:'genera ganancia neta de efectivo inmediata',
 deltaHorizonCash3RNorm:'mejora el saldo proyectado a 3 rondas',
 liquidityDeltaNorm:'mejora la liquidez proyectada neta',
 staysAboveInterestCap:'conserva el tramo de interés',
 isFreeOffer:'aprovecha una oferta gratuita ($0)',
 scalesHologram:'escala Hologram (+×0,25 Mult permanente)',
 scalesConstellation:'escala Constellation (+×0,1 Mult permanente)',
 scalesRedCard:'escala Red Card (+3 Mult por sobre)',
 triggersHallucination:'activa probabilidad de Tarot extra con Hallucination',
 upgradesPrimaryHand:'mejora el nivel de tu mano principal',
 upgradesTiedTopHand:'sube una de tus manos principales empatadas',
 voucherPersistentValue:'añade mejora permanente de vale',
 telescopeAligned:'alinea Telescopio con tu mano más jugada',
 packEvNetNorm:'EV positivo del sobre según catálogo 1.0.1o',
 packBuffoonOpenSlotValue:'busca comodín útil con espacio libre',
 freeUtilityTarot:'Tarot de alto retorno con espacio de consumibles',
 rerollOverCapValue:'usa excedente sobre el tope de interés para buscar mejoras',
 hasFlashCardReroll:'escala Flash Card al renovar',
};

export interface EffectiveRegimeParams {
 weights:Record<string,number>;
 bias:number;
 holdThreshold:number;
}

/** PR B2.3: interpolate regime weights, bias, and holdThreshold once per state from `s in [0, 1]`.
 * Inherits `isOffBuildPlanet` weight from `isPureUtilityEarly` when not explicitly present in the model. */
export function interpolateRegimeParams(
 model:UtilityModelArtifact,
 mix:Pick<SurvivalMix,'survival'|'otherRegime'>,
):EffectiveRegimeParams {
 const surv=model.regimes.survival;
 const other=model.regimes[mix.otherRegime];
 const s=mix.survival;
 if(s<=0)return other;
 if(s>=1)return surv;
 const o=1-s;
 const weights:Record<string,number>={};
 for(const key in surv.weights){
  weights[key]=s*(surv.weights[key]??0)+o*(other.weights[key]??0);
 }
 for(const key in other.weights){
  if(!(key in weights))weights[key]=o*(other.weights[key]??0);
 }
 if(weights.isOffBuildPlanet===undefined&&weights.isPureUtilityEarly!==undefined){
  weights.isOffBuildPlanet=weights.isPureUtilityEarly;
 }
 if(weights.liquidityDeltaNorm===undefined){
  const liqW=resolveLiquidityDeltaWeight(weights);
  if(liqW!==undefined)weights.liquidityDeltaNorm=liqW;
 }
 return {
  weights,
  bias:s*surv.bias+o*other.bias,
  holdThreshold:s*surv.holdThreshold+o*other.holdThreshold,
 };
}

export function scoreFeatureVectorWithParams(
 features:StrategicFeatureVector,
 params:Pick<EffectiveRegimeParams,'weights'|'bias'>,
 round=true,
):number {
 let total=params.bias;
 const vals=features.values;
 const weights=params.weights;
 for(const key in vals){
  const val=vals[key]!;
  if(val===0)continue;
  const w=weights[key]
   ??(key==='liquidityDeltaNorm'
     ?resolveLiquidityDeltaWeight(weights)
     :key==='isOffBuildPlanet'
       ?weights.isPureUtilityEarly
       :undefined);
  if(w!==undefined)total+=w*val;
 }
 return round?Number(total.toFixed(4)):total;
}

export function scoreFeatureVector(
 features:StrategicFeatureVector,
 model:UtilityModelArtifact=UTILITY_MODEL_V2_0_SEED,
):number {
 return scoreFeatureVectorWithParams(features,model.regimes[features.regime],true);
}

export function topPositiveContributionsWithWeights(
 chosen:StrategicFeatureVector,
 hold:StrategicFeatureVector,
 weights:Readonly<Record<string,number>>,
):FeatureContribution[] {
 const items:FeatureContribution[]=[];
 const seen=new Set<string>();
 for(const [feature,w] of Object.entries(weights)){
  seen.add(feature);
  if(w===0)continue;
  const deltaValue=(chosen.values[feature]??0)-(hold.values[feature]??0);
  if(Math.abs(deltaValue)<1e-6)continue;
  const contribution=w*deltaValue;
  items.push({feature,deltaValue:Number(deltaValue.toFixed(3)),weight:w,contribution:Number(contribution.toFixed(3))});
 }
 if(!seen.has('isOffBuildPlanet')&&weights.isPureUtilityEarly!==undefined&&weights.isPureUtilityEarly!==0){
  const deltaValue=(chosen.values.isOffBuildPlanet??0)-(hold.values.isOffBuildPlanet??0);
  if(Math.abs(deltaValue)>=1e-6){
   const w=weights.isPureUtilityEarly;
   items.push({feature:'isOffBuildPlanet',deltaValue:Number(deltaValue.toFixed(3)),weight:w,contribution:Number((w*deltaValue).toFixed(3))});
  }
 }
 const inheritedLiqW=seen.has('liquidityDeltaNorm')?undefined:resolveLiquidityDeltaWeight(weights);
 if(inheritedLiqW!==undefined&&inheritedLiqW!==0){
  const deltaValue=(chosen.values.liquidityDeltaNorm??0)-(hold.values.liquidityDeltaNorm??0);
  if(Math.abs(deltaValue)>=1e-6){
   items.push({feature:'liquidityDeltaNorm',deltaValue:Number(deltaValue.toFixed(3)),weight:inheritedLiqW,contribution:Number((inheritedLiqW*deltaValue).toFixed(3))});
  }
 }
 return items.sort((a,b)=>b.contribution-a.contribution);
}

export function topPositiveContributions(
 chosen:StrategicFeatureVector,
 hold:StrategicFeatureVector,
 model:UtilityModelArtifact,
):FeatureContribution[] {
 return topPositiveContributionsWithWeights(chosen,hold,model.regimes[chosen.regime].weights);
}

const REGIME_LABELS_ES:Readonly<Record<StrategicRegime,string>>={
 survival:'Supervivencia',
 growth:'Crecimiento',
 endgame:'Tramo final',
};

const FREE_PACK_TIE_PRIORITY:Readonly<Record<string,number>>={
 celestial:0,
 buffoon:1,
 arcana:2,
 spectral:3,
 standard:4,
};

function formatScenarioLabelEs(scenario?:SimulationScenarioMeta|undefined):string {
 if(!scenario)return 'ciega siguiente';
 const blindEs=scenario.blindKind==='boss'
  ?(scenario.bossName?`jefe ${scenario.bossName}`:'ciega jefe')
  :scenario.blindKind==='big'?'ciega grande'
  :scenario.blindKind==='small'?'ciega pequeña'
  :'ciega siguiente';
 const parts:string[]=[];
 if(scenario.ante!==null)parts.push(`Ante ${scenario.ante}`);
 parts.push(blindEs);
 if(scenario.targetChips!==null)parts.push(`meta ${scenario.targetChips}`);
 return parts.join(', ');
}

function zeroMcSummaryEs(sim?:SimulationSignal|undefined):string|null {
 if(!sim||sim.provenance==='unavailable')return null;
 const samples=sim.samples??0;
 if(samples<=0)return null;
 const isZero=sim.winCount!==undefined?sim.winCount===0:sim.candidateWinRate<=0;
 if(!isZero)return null;
 return `0 de ${samples} simulaciones superadas (${formatScenarioLabelEs(sim.scenario)})`;
}

export interface SpanishReasonContext {
 baseInterestCapReserve?:number|undefined;
 tacticalReserve?:number|undefined;
}

export function buildSpanishReason(
 chosen:ScoredShadowCandidate,
 regime:StrategicRegime,
 baseProxy:PartialScoreProxyEstimate,
 sim?:SimulationSignal|undefined,
 reasonCtx?:SpanishReasonContext|undefined,
):string {
 const action=chosen.candidate.action;
 const regimeLabel=REGIME_LABELS_ES[regime];
 const isInherited=sim?.provenance==='inherited';
 const ownZeroMc=!isInherited?zeroMcSummaryEs(sim):null;
 const anyZeroMc=zeroMcSummaryEs(sim);
 if(action.kind==='hold'){
  if(anyZeroMc){
   return `${regimeLabel}: ${anyZeroMc}; ninguna alternativa evaluada superó el umbral; conviene conservar ${action.moneyAfter??0}.`;
  }
  const marginNote=baseProxy.logScoreToNextBlind>=0.12
   ?'tu mesa mantiene margen estimado frente a la ciega'
   :'ninguna alternativa evaluada superó el umbral';
  return `${regimeLabel}: ${marginNote}; conviene conservar ${action.moneyAfter??0}.`;
 }
 const reasons=chosen.topContributions
  .filter(c=>c.contribution>0.12&&Object.hasOwn(FEATURE_LABELS_ES,c.feature))
  .slice(0,3)
  .map(c=>FEATURE_LABELS_ES[c.feature]!);
 const summary=reasons.length?reasons.join('; '):'mejor balance utilidad/coste entre las alternativas legales';
 // `buy` and `plan` recommendations already receive balance text from the shop speech UI;
 // keep balance explicit for `reroll` and `open_pack` where the UI prints `reason` as-is.
 const appendsOwnBalance=action.kind==='reroll'||action.kind==='open_pack';
 const underCapReroll=action.kind==='reroll'
  &&action.moneyAfter!==null
  &&reasonCtx?.baseInterestCapReserve!==undefined
  &&action.moneyAfter<reasonCtx.baseInterestCapReserve;
 const moneySuffix=underCapReroll
  ?` Reserva táctica ${reasonCtx.tacticalReserve??reasonCtx.baseInterestCapReserve}; quedan ${action.moneyAfter}.`
  :(appendsOwnBalance&&action.moneyAfter!==null?` Quedan ${action.moneyAfter}.`:'');
 const freePrefix=action.metadata.isFree&&!summary.includes('$0')?'Oferta gratuita ($0): ':'';
 const revealNote=action.revealsHiddenInfo?' Contenido oculto (EV de catálogo H1).':'';
 const inheritedNote=isInherited?' Sin simulación propia.':'';
 const zeroMcSuffix=ownZeroMc?` Alerta MC: ${ownZeroMc}.`:'';
 return `${regimeLabel}: ${freePrefix}${summary}.${zeroMcSuffix}${inheritedNote}${moneySuffix}${revealNote}`;
}

export function toShopRecommendation(
 chosen:ScoredShadowCandidate,
 reason:string,
):ShopRecommendation {
 const action=chosen.candidate.action;
 const moneyAfter=action.moneyAfter??0;
 if(action.kind==='hold')return {kind:'hold',reason};
 if(action.kind==='reroll')return {kind:'reroll',reason};
 if(action.kind==='open_pack'&&action.offerId){
  return {
   kind:'pack',
   offerId:action.offerId,
   ...(action.metadata.isFree?{free:true,basis:'free' as const}:{basis:'pool_ev' as const}),
   reason,
  };
 }
 if((action.kind==='buy_joker'||action.kind==='buy_voucher'||action.kind==='buy_playing_card')&&action.offerId){
  const offerKind:VisiblePurchaseKind=action.kind==='buy_joker'?'joker':action.kind==='buy_voucher'?'voucher':'playing_card';
  return {kind:'buy',offerKind,offerId:action.offerId,moneyAfter,reason};
 }
 if((action.kind==='buy_use_planet'||action.kind==='buy_use_tarot'||action.kind==='buy_consumable')&&action.offerId){
  return {
   kind:'plan',
   title:action.steps.join(' → '),
   moneyAfter:action.moneyAfter,
   partial:false,
   reason,
   visiblePurchase:{offerId:action.offerId,kind:'consumable'},
  };
 }
 // swap_joker or standalone sell_joker -> structured plan starting with `Vende <Joker>`.
 return {
  kind:'plan',
  title:action.steps.join(' → '),
  moneyAfter:action.moneyAfter,
  partial:false,
  reason,
 };
}

export interface ShadowShopOptions {
 model?:UtilityModelArtifact|undefined;
 valueModel?:ValueEstimatorArtifact|undefined;
 simByActionId?:ReadonlyMap<string,SimulationSignal>|undefined;
 packContext?:PackEvContext|undefined;
 objective?:ShopPlan|undefined;
 /** Enable shadow-2.1-cal proxy calibration, adaptive cash reserve, and smooth selective-sim packEv.
  * Defaults to `false` so production `utility-2.1-bt` remains bit-for-bit identical. */
 calibrated?:boolean|undefined;
 /** Use calibrated MC winProb cutoff (`< 0.65`) for regime detection and packEv when `simByActionId` is present (`shadow-2.1-mc`).
  * Defaults to `false` so production `utility-2.1-bt` remains bit-for-bit identical. */
 mcRegime?:boolean|undefined;
 /** Fase A (A1/A2): enforce canonical joker IDs and avoid invented unknown counters in proxy/features/MC.
  * Defaults to `false` so production and A0 control remain bit-for-bit identical to 7f41dd1. */
 strictObservedCounters?:boolean|undefined;
 /** Paso 2B (`A2-cal`): opt-in 2B shop fidelity/calibration flag. Defaults to `false` (A0/A1/A2 zero drift). */
 shopCal2B?:boolean|undefined;
 /** Bloque 2B (`A2-2b`): opt-in analytical shop improvements. Defaults to `false` (A0/A1/A2/A2-cal zero drift). */
 shop2B?:boolean|undefined;
 /** PR B2.2: single immediate-blind MC scenario + boss-distance discount and Luchador no-double-count lock. */
 nextBlindScenario?:boolean|undefined;
 /** PR B2.3: continuous MC deficit relief, smooth gap closure, smooth survival blend & reserve, pack stability interpolation. */
 continuousDeficit?:boolean|undefined;
 /** PR B2.4: continuous swap xMult ratio, pass-2 structural swap friction relief, and hygiene/unmodeled econ diagnostics. */
 swapOpportunityCost?:boolean|undefined;
 /** PR B2.5: single unified liquidity feature `liquidityDeltaNorm` + deduplicated econ engine (zero cash double counting). */
 cashOnce?:boolean|undefined;
 /** PR B2.5: evaluate reveals (`reroll`, `open_pack`) via precompiled continuation table; falls back cleanly to B2.4 on whole shop if unsupported. */
 revealContinuation?:boolean|undefined;
 /** Optional explicit reveal continuation table (defaults to preloaded `SHOP_REVEAL_TABLE_B2`). */
 revealTable?:ShopRevealTableArtifact|undefined;
 /** Allow evaluating a shadow (non-promoted) reveal table in unit tests / offline ablations. */
 allowShadowRevealTable?:boolean|undefined;
 /** PR B2.2 ablation switch: discount boss proxy terms by `1/(1+d)` and zero `*Boss` at `d=0` (defaults to `nextBlindScenario`). */
 bossDistanceDiscount?:boolean|undefined;
 /** Shared only between the two ranking passes of one shop assessment. */
 bossProxyCache?:WeakMap<GameStateV02,PartialScoreProxyEstimate>|undefined;
 /** Shared 3-round horizon cash cache per immutable GameStateV02 across ranking passes. */
 horizonCashCache?:WeakMap<GameStateV02,HorizonCashCacheEntry>|undefined;
 /** Precomputed shared hand-intent classification reused across all candidates and passes. */
 handIntent?:HandIntentClassification|undefined;
 /** Control explanatory contribution computation: 'all' (default), 'chosen' (hot-path), or 'none' (pass-1). */
 computeContributions?:'all'|'chosen'|'none'|undefined;
 /** Internal optimization: reuse pre-generated candidates when `packCtx` is unchanged (e.g. second pass of `assessShopWithSelectiveSim`). */
 pregeneratedCandidates?:readonly GeneratedShopCandidate[]|undefined;
}

function candidateTieOrder(a:ScoredShadowCandidate,b:ScoredShadowCandidate):number {
 if(b.score!==a.score)return b.score-a.score;
 if(a.candidate.action.price!==b.candidate.action.price)return a.candidate.action.price-b.candidate.action.price;
 // Break exact ties between $0 packs by general Balatro non-dilution priority (Celestial > Buffoon > Arcana > Spectral > Standard).
 if(a.candidate.action.kind==='open_pack'&&b.candidate.action.kind==='open_pack'){
  const pa=FREE_PACK_TIE_PRIORITY[a.candidate.action.metadata.packFamily??'']??9;
  const pb=FREE_PACK_TIE_PRIORITY[b.candidate.action.metadata.packFamily??'']??9;
  if(pa!==pb)return pa-pb;
 }
 return 0;
}

/** Compute the effective hold hysteresis threshold for the best non-hold candidate (BUG-07).
 * - Preserves exact legacy `baseThreshold` when `shop2B === false` (bit-for-bit `utility-2.1-bt` parity).
 * - Removes hold hysteresis for `$0` free offers, net-cash-creating tarots (Hermit/Temperance),
 *   Ante 8 final boss shop without Bull/Bootstraps, and critical survival (`effHoldWinRate <= 0.15`).
 * - Eliminates double hysteresis by subtracting positive `isHoldAction` weight already embedded in `marginOverHold`. */
export function computeEffectiveHoldThreshold(options:{
 baseThreshold:number;
 holdActionWeight:number;
 isFinalBoss:boolean;
 ownsCashScaler:boolean;
 effHoldWinRate?:number|undefined;
 bestNonHold?:ScoredShadowCandidate|undefined;
 shop2B:boolean;
}):number {
 if(!options.shop2B)return options.baseThreshold;
 const act=options.bestNonHold?.candidate.action;
 if(act&&(act.price===0||(options.bestNonHold?.candidate.immediateNetCashGain??-1)>0)){
  return 0;
 }
 if(options.isFinalBoss&&!options.ownsCashScaler){
  return 0;
 }
 if(options.effHoldWinRate!==undefined&&options.effHoldWinRate<=0.15){
  return 0;
 }
 const positiveHoldBias=Math.max(0,options.holdActionWeight);
 const deduped=Math.max(0.02,options.baseThreshold-positiveHoldBias);
 if(options.effHoldWinRate!==undefined&&options.effHoldWinRate<0.50){
  const t=Math.max(0,(options.effHoldWinRate-0.15)/0.35);
  return Number((deduped*t).toFixed(4));
 }
 return Number(deduped.toFixed(4));
}

/** Run the unified Advisor 2.0/2.1 utility policy on a shop state.
 * Completely side-effect-free, <2 ms typical latency, strictly H1/H2.
 * Never mutates `state`. */
export function assessShopShadow(
 state:GameStateV02,
 options:ShadowShopOptions={},
):ShadowShopAssessment {
 const started=performance.now();
 const model=options.model??UTILITY_MODEL_V2_0_SEED;
 const objective=options.objective;
 const calibrated=Boolean(options.calibrated);
 const mcRegime=Boolean(options.mcRegime);
 const strictObservedCounters=Boolean(options.strictObservedCounters);
 const shopCal2B=Boolean(options.shopCal2B);
 const shop2B=options.shop2B===true;
 const nextBlindScenario=options.nextBlindScenario===true;
 const continuousDeficit=options.continuousDeficit===true;
 const swapOpportunityCost=options.swapOpportunityCost===true;
 const requestedCashOnce=options.cashOnce===true;
 const requestedRevealContinuation=options.revealContinuation===true;
 const applyBossDistance=options.bossDistanceDiscount??nextBlindScenario;
 const bossDist=(nextBlindScenario||applyBossDistance)?computeBossDistance(state):undefined;
 const baseAlreadyCanSellLuchador=(nextBlindScenario||shop2B)?canSellLuchador(state):false;
 const holdSimAlreadyDisabledBoss=options.simByActionId?.get('hold')?.legalIntervention==='luchador_boss_disable';
 const manualReserve=objective?.purchaseReserve;
 const simSurvivalCutoff=mcRegime?0.65:0.85;
 const proxyOpts=(calibrated||strictObservedCounters||shopCal2B||shop2B||nextBlindScenario)
  ?{
    ...(calibrated?{calibrated:true}:{}),
    ...(strictObservedCounters?{strictObservedCounters:true}:{}),
    ...(shopCal2B?{shopCal2B:true}:{}),
    ...(shop2B?{shop2B:true}:{}),
    ...(nextBlindScenario?{nextBlindScenario:true}:{}),
   }
  :undefined;
 const cachedProxy=(projected:GameStateV02)=>{
  const cache=options.bossProxyCache;
  const old=cache?.get(projected);
  if(old)return old;
  const estimate=estimatePartialRunScore(projected,proxyOpts);
  cache?.set(projected,estimate);
  return estimate;
 };
 const baseProxy=options.bossProxyCache?cachedProxy(state):estimatePartialRunScore(state,proxyOpts);
 const moneyNow=state.observed.money.status==='known'?state.observed.money.value:0;
 const needHorizonBreakdown=swapOpportunityCost||requestedCashOnce||requestedRevealContinuation;
 const baseHorizonBreakdown=needHorizonBreakdown?projectEconomicHorizonBreakdown(state,moneyNow,3,false):undefined;
 const baseHorizonCash=needHorizonBreakdown
  ?(baseHorizonBreakdown?baseHorizonBreakdown.total:null)
  :projectEconomicHorizon(state,moneyNow,3,false);
 const baseValue=options.valueModel
  ?predictStateValue(state,options.valueModel,{proxy:baseProxy,horizonCash3R:baseHorizonCash})
  :undefined;
 const simHold=options.simByActionId?.get('hold');
 const effHoldWinRate=effectiveSimBaseWinRate(simHold);
 const survivalMix=continuousDeficit&&mcRegime&&effHoldWinRate!==undefined
  ?computeSurvivalMix(state,baseProxy,effHoldWinRate,true)
  :undefined;
 const interpolatedParams=survivalMix?interpolateRegimeParams(model,survivalMix):undefined;
 const sharedHandIntent=options.handIntent??(()=>{
  const baseIntent=classifyHandIntent(state);
  return (baseIntent.backed.length===0||baseIntent.status==='tie')
   ?classifyHandIntent(state,{deckPrimary:inferPrimaryHand(state)})
   :baseIntent;
 })();
 // Under calibrated mode, avoid the abrupt packEv cliff when selective-sim triggers
 // with a stable board (baseWinRate >= cutoff): only pass simulated instability when baseWinRate < cutoff.
 // Under B2.3 (`continuousDeficit`), interpolate pack stability smoothly via `survivalMix` (s in [0, 1]).
 const packCtx:PackEvContext=options.packContext??(calibrated
  ?(survivalMix
    ?{
      simulated:survivalMix.survival>0,
      ...(survivalMix.survival>0?{baseWinRate:effHoldWinRate!,baseStable:false}:{}),
      survivalMix:survivalMix.survival,
      ...(objective?{objective}:{}),
     }
    :{
      simulated:Boolean(effHoldWinRate!==undefined&&effHoldWinRate<simSurvivalCutoff),
      ...(effHoldWinRate!==undefined&&effHoldWinRate<simSurvivalCutoff?{baseWinRate:effHoldWinRate,baseStable:false}:{}),
      ...(objective?{objective}:{}),
     })
  :{
    simulated:Boolean(simHold),
    ...(effHoldWinRate!==undefined?{baseWinRate:effHoldWinRate,baseStable:effHoldWinRate>=0.9}:{}),
    ...(objective?{objective}:{}),
   });

 const candidates=options.pregeneratedCandidates??generateShopCandidates(state,packCtx,shopCal2B?{shopCal2B:true}:undefined);
 const hygiene=shop2B?shopDeckHygiene(state):undefined;
 let eligible:readonly GeneratedShopCandidate[]=candidates;
 let hygieneVetoes:ShopHygieneVetoEntry[]|undefined;
 if(hygiene){
  const kept:GeneratedShopCandidate[]=[];
  for(let i=0;i<candidates.length;i++){
   const c=candidates[i]!;
   const veto=hygiene.vetoReason(c);
   if(veto===null){
    kept.push(c);
   } else {
    if(!hygieneVetoes)hygieneVetoes=[];
    hygieneVetoes.push({actionId:c.action.actionId,kind:c.action.kind,reason:veto});
   }
  }
  eligible=kept;
 }
 // PR B2.5: decide whole-shop reveal continuation mode before scoring ANY candidate
 // (never mix two utility scales inside one shop decision).
 let evFallback:boolean|undefined;
 let evFallbackReason:RevealFallbackReason|undefined;
 let revealContinuationActive=false;
 let revealLookupHits:Map<string,RevealTableLookupHit>|undefined;
 if(requestedRevealContinuation){
  const table=options.revealTable??SHOP_REVEAL_TABLE_B2;
  if(state.observed.deck.status!=='known'){
   evFallback=true;
   evFallbackReason='unknown_deck';
  } else if(!simHold||simHold.provenance!=='simulated'){
   evFallback=true;
   evFallbackReason='no_mc';
  } else if(!table.promoted&&options.allowShadowRevealTable!==true){
   evFallback=true;
   evFallbackReason='table_shadow';
  } else {
   const hits=new Map<string,RevealTableLookupHit>();
   let allSupported=true;
   for(let i=0;i<eligible.length;i++){
    const c=eligible[i]!;
    if(c.action.kind!=='reroll'&&c.action.kind!=='open_pack')continue;
    const keys=buildRevealBucketKeys(state,c,simHold.baseWinRate,{
     unlockProfile:table.unlockProfile,
     handIntent:sharedHandIntent,
    });
    const hit=lookupRevealTableEntry(table,keys);
    if(!hit){
     allSupported=false;
     break;
    }
    hits.set(c.action.actionId,hit);
   }
   if(allSupported){
    revealContinuationActive=true;
    revealLookupHits=hits;
    evFallback=false;
   } else {
    evFallback=true;
    evFallbackReason='insufficient_support';
   }
  }
 }
 // When `revealContinuation` falls back, use full B2.4 ranking cleanly for the entire decision;
 // when `cashOnce` is tested standalone (`revealContinuation=false`), keep `cashOnce` active.
 const effectiveCashOnce=revealContinuationActive
  ?true
  :(requestedRevealContinuation&&evFallback?false:requestedCashOnce);
 const effectiveRevealZeroBase=revealContinuationActive;

 const extracted=eligible.map(candidate=>{
  const revealHit=revealContinuationActive?revealLookupHits?.get(candidate.action.actionId):undefined;
  const evalCandidate=revealHit
   ?{...candidate,projectedState:projectRevealBaseState(state,candidate)}
   :candidate;
  let luchadorGain:number|undefined;
  let luchadorLoss:number|undefined;
  const afterProxy=options.bossProxyCache&&evalCandidate.action.kind!=='hold'?cachedProxy(evalCandidate.projectedState):undefined;
  const candSim=options.simByActionId?.get(candidate.action.actionId);
  const mcSimulatedLuchador=Boolean(
   candSim?.provenance==='simulated'
   &&candSim.legalIntervention==='luchador_boss_disable',
  );
  const allowLuchadorProxy=shop2B
   &&!mcSimulatedLuchador
   &&evalCandidate.boughtJokerCatalogId==='luchador'
   &&baseProxy.logScoreToBoss<0
   &&!baseAlreadyCanSellLuchador
   &&(!nextBlindScenario||Boolean(bossDist?.hasSameAnteBoss));
  if(allowLuchadorProxy){
   const disabled=bossScenario(evalCandidate.projectedState,true,true);
   if(disabled){
    const rescued=estimatePartialRunScore(disabled,proxyOpts);
    const confidence=(margin:number)=>1/(1+Math.exp(-6*margin));
    luchadorGain=Math.max(0,confidence(rescued.logScoreToNextBlind)-confidence((afterProxy??baseProxy).logScoreToBoss));
   }
  }
  const sellsLastLuchador=shop2B
   &&baseAlreadyCanSellLuchador
   &&!holdSimAlreadyDisabledBoss
   &&evalCandidate.action.kind!=='hold'
   &&!canSellLuchador(evalCandidate.projectedState)
   &&baseProxy.logScoreToBoss<0
   &&(!nextBlindScenario||Boolean(bossDist?.hasSameAnteBoss));
  if(sellsLastLuchador){
   const disabledBase=bossScenario(state,true,true);
   if(disabledBase){
    const rescued=estimatePartialRunScore(disabledBase,proxyOpts);
    const confidence=(margin:number)=>1/(1+Math.exp(-6*margin));
    luchadorLoss=Math.max(0,confidence(rescued.logScoreToNextBlind)-confidence((afterProxy??baseProxy).logScoreToBoss));
   }
  }
  const features=extractStrategicFeatures(state,evalCandidate,{
   baseProxy,
   baseHorizonCash,
   ...(baseHorizonBreakdown!==undefined?{baseHorizonBreakdown}:{}),
   ...(options.horizonCashCache?{horizonCashCache:options.horizonCashCache}:{}),
   handIntent:sharedHandIntent,
   simByActionId:options.simByActionId,
   valueModel:options.valueModel,
   baseValue,
   ...(calibrated?{calibrated:true}:{}),
   ...(mcRegime?{mcRegime:true}:{}),
   ...(strictObservedCounters?{strictObservedCounters:true}:{}),
   ...(shopCal2B?{shopCal2B:true}:{}),
   ...(shop2B?{shop2B:true,luchadorGain}:{}),
   ...(nextBlindScenario?{nextBlindScenario:true}:{}),
   ...(continuousDeficit?{continuousDeficit:true}:{}),
   ...(swapOpportunityCost?{swapOpportunityCost:true}:{}),
   ...(effectiveCashOnce?{cashOnce:true}:{}),
   ...(effectiveRevealZeroBase?{revealZeroBase:true}:{}),
   ...(options.bossDistanceDiscount!==undefined?{bossDistanceDiscount:options.bossDistanceDiscount}:{}),
   ...(bossDist?{bossDistance:bossDist}:{}),
   ...(manualReserve!==undefined?{manualReserve}:{}),
   ...(afterProxy?{afterProxy}:{}),
  });
  const baseUtility=interpolatedParams
   ?scoreFeatureVectorWithParams(features,interpolatedParams,false)
   :scoreFeatureVectorWithParams(features,model.regimes[features.regime],false);
  const revealDelta=revealHit
   ?scoreRevealDelta(
     interpolatedParams?interpolatedParams.weights:model.regimes[features.regime].weights,
     revealHit.entry.meanDeltaF,
     revealHit.entry.meanDeltaJ,
    )
   :0;
  const utility=Number((baseUtility+revealDelta).toFixed(4));
  // PR B2.2 lock: omit analytical +5 * luchadorGain when d = 0 and MC already simulated legal Luchador sale;
  // when d > 0 (distant boss), weight analytical rescue once by b = 1 / (1 + d).
  const luchadorScale=applyBossDistance&&bossDist?bossDist.bossDiscount:1;
  const luchadorBonus=luchadorGain===undefined||mcSimulatedLuchador?0:5*luchadorScale*luchadorGain;
  const luchadorPenalty=luchadorLoss===undefined?0:5*luchadorScale*luchadorLoss;
  const adjusted=utility+luchadorBonus-luchadorPenalty;
  const hygieneCost=hygiene?hygiene.penalty(candidate):0;
  const score=hygiene?adjusted-hygieneCost:adjusted;
  return {candidate,features,score,hygieneCost,luchadorGain};
 });

 const holdEntry=extracted.find(e=>e.candidate.action.kind==='hold')??extracted[0]!;
 // H3-LOG-06: When paired CRN Fast-MC flags a flat non-scaling joker regression (`p50 <= -20%` and `bw < hold`),
 // clamp its Pass-2 score below `hold` so heuristic proxy blind spots cannot override empirical MC while keeping it visible in traces.
 if(shop2B&&continuousDeficit&&options.simByActionId&&simHold){
  for(const entry of extracted){
   if(entry===holdEntry)continue;
   const candSim=options.simByActionId.get(entry.candidate.action.actionId);
   if(isFlatNonScalingMcRegression(state,entry.candidate,simHold,candSim)){
    entry.score=Number(Math.min(entry.score,holdEntry.score-FLAT_MC_REGRESSION_CLAMP_MARGIN).toFixed(4));
   }
  }
 }
 const regime=holdEntry.features.regime;
 const holdThreshold=interpolatedParams?interpolatedParams.holdThreshold:model.regimes[regime].holdThreshold;
 const activeWeights=interpolatedParams?interpolatedParams.weights:model.regimes[regime].weights;

 const contribMode=options.computeContributions??'all';
 const scored:ScoredShadowCandidate[]=extracted.map(entry=>({
  candidate:entry.candidate,
  features:entry.features,
  score:entry.score,
  marginOverHold:Number((entry.score-holdEntry.score).toFixed(4)),
  ...(hygiene&&entry.hygieneCost!==0?{hygieneCost:entry.hygieneCost}:{}),
  topContributions:contribMode==='all'?topPositiveContributionsWithWeights(entry.features,holdEntry.features,activeWeights):[],
 })).sort(candidateTieOrder);

 const holdScored=scored.find(s=>s.candidate.action.kind==='hold')??scored[0]!;
 const reserve=objective?.purchaseReserve;
 const fitsObjective=(item:ScoredShadowCandidate)=>{
  if(objective?.need==='save')return false;
  if(reserve===undefined)return true;
  const act=item.candidate.action;
  if(act.price===0||(item.candidate.immediateNetCashGain??-1)>=0)return true;
  return act.moneyAfter===null||act.moneyAfter>=reserve;
 };

 // Respect explicit holdThreshold (deduped for BUG-07 under shop2B) and optional user shop plan objective.
 const bestNonHold=scored.find(s=>s.candidate.action.kind!=='hold'&&fitsObjective(s));
 const effectiveDecisionHoldThreshold=computeEffectiveHoldThreshold({
  baseThreshold:holdThreshold,
  holdActionWeight:activeWeights.isHoldAction??0,
  isFinalBoss:isFinalBossShop(state),
  ownsCashScaler:ownsCashScalingJoker(state),
  effHoldWinRate,
  bestNonHold,
  shop2B,
 });
 const chosen=bestNonHold&&bestNonHold.marginOverHold>=effectiveDecisionHoldThreshold?bestNonHold:holdScored;
 if(contribMode==='chosen'){
  chosen.topContributions=topPositiveContributionsWithWeights(chosen.features,holdEntry.features,activeWeights);
  if(bestNonHold&&bestNonHold!==chosen){
   bestNonHold.topContributions=topPositiveContributionsWithWeights(bestNonHold.features,holdEntry.features,activeWeights);
  }
 }

 const runnerUp=scored.find(s=>s.candidate.action.actionId!==chosen.candidate.action.actionId);
 const gap=runnerUp?Math.max(0,chosen.score-runnerUp.score):2.0;
 const uncertainty=Number((1/(1+gap)).toFixed(4));
 const chosenSim=options.simByActionId?.get(chosen.candidate.action.actionId);
 const saveZeroMc=objective?.need==='save'&&chosen.candidate.action.kind==='hold'?zeroMcSummaryEs(chosenSim):null;
 const baseInterestCapReserve=effectiveInterestReserve(state)??25;
 const chosenExtracted=extracted.find(e=>e.candidate.action.actionId===chosen.candidate.action.actionId);
 const chosenIsVerifiable=chosen.candidate.action.kind!=='hold'&&!chosen.candidate.action.revealsHiddenInfo;
 const tacticalReserve=reserve??computeTacticalCashReserve(state,baseProxy,regime,chosenSim,{
  calibrated,
  mcRegime,
  shop2B,
  ...(nextBlindScenario?{nextBlindScenario:true}:{}),
  ...(continuousDeficit?{continuousDeficit:true}:{}),
  ...(bossDist?{bossDistance:bossDist}:{}),
  deltaLogNext:chosen.features.values.deltaProxyLogScore,
  deltaLogBoss:chosen.features.values.deltaProxyLogBoss,
  luchadorGain:chosenExtracted?.luchadorGain,
  verifiableAction:chosenIsVerifiable,
  manualReserve:reserve,
 });
 const reason=objective?.need==='save'&&chosen.candidate.action.kind==='hold'
  ?`Plan activo de ahorro: conserva ${chosen.candidate.action.moneyAfter??0} para una compra posterior.${saveZeroMc?` Alerta MC: ${saveZeroMc}.`:''}`
  :buildSpanishReason(chosen,regime,baseProxy,chosenSim,{baseInterestCapReserve,tacticalReserve});
 const shop=toShopRecommendation(chosen,reason);

 return {
  policyVersion:SHADOW_POLICY_VERSION,
  modelVersion:model.modelVersion,
  regime,
  ...(survivalMix?{regimeMix:{survival:survivalMix.survival,growth:survivalMix.growth,endgame:survivalMix.endgame}}:{ }),
  ...(interpolatedParams?{effectiveHoldThreshold:holdThreshold}:{}),
  ...(hygieneVetoes?{hygieneVetoes}:{}),
  ...(evFallback!==undefined?{evFallback}:{}),
  ...(evFallbackReason!==undefined?{evFallbackReason}:{}),
  ...(requestedRevealContinuation?{revealContinuationActive}:{}),
  baseProxy,
  shop,
  selectedAction:chosen.candidate.action,
  ranked:scored,
  uncertainty,
  elapsedMs:Number((performance.now()-started).toFixed(2)),
 };
}

import type {GameStateV02} from '../state/model.js';
import {generateShopCandidates} from './candidate-generator.js';
import type {GeneratedShopCandidate} from './candidate-generator.js';
import type {CandidateAction,StrategicFeatureVector,StrategicRegime,UtilityModelArtifact} from './decision-contract.js';
import {UTILITY_MODEL_V2_0_SEED} from './models/utility-v2.0-seed.js';
import {estimatePartialRunScore} from './partial-score-proxy.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import type {PackEvContext} from './pack-ev.js';
import type {ShopRecommendation,VisiblePurchaseKind} from './shop-fallback.js';
import {projectEconomicHorizon} from './shop-fallback.js';
import {extractStrategicFeatures} from './strategic-features.js';
import type {SimulationSignal} from './strategic-features.js';

export const SHADOW_POLICY_VERSION='shadow-utility-2.0-seed';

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
 topContributions:FeatureContribution[];
}

export interface ShadowShopAssessment {
 policyVersion:string;
 modelVersion:string;
 regime:StrategicRegime;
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

export function scoreFeatureVector(
 features:StrategicFeatureVector,
 model:UtilityModelArtifact=UTILITY_MODEL_V2_0_SEED,
):number {
 const params=model.regimes[features.regime];
 let total=params.bias;
 for(const [key,val] of Object.entries(features.values)){
  const w=params.weights[key];
  if(w!==undefined&&val!==0)total+=w*val;
 }
 return Number(total.toFixed(4));
}

function topPositiveContributions(
 chosen:StrategicFeatureVector,
 hold:StrategicFeatureVector,
 model:UtilityModelArtifact,
):FeatureContribution[] {
 const weights=model.regimes[chosen.regime].weights;
 const items:FeatureContribution[]=[];
 for(const [feature,w] of Object.entries(weights)){
  if(w===0)continue;
  const deltaValue=(chosen.values[feature]??0)-(hold.values[feature]??0);
  if(Math.abs(deltaValue)<1e-6)continue;
  const contribution=w*deltaValue;
  items.push({feature,deltaValue:Number(deltaValue.toFixed(3)),weight:w,contribution:Number(contribution.toFixed(3))});
 }
 return items.sort((a,b)=>b.contribution-a.contribution);
}

function buildSpanishReason(
 chosen:ScoredShadowCandidate,
 regime:StrategicRegime,
 baseProxy:PartialScoreProxyEstimate,
):string {
 const action=chosen.candidate.action;
 if(action.kind==='hold'){
  const marginNote=baseProxy.logScoreToNextBlind>=0.12
   ?'tu mesa actual mantiene margen estimado frente a la ciega'
   :'ninguna oferta visible supera el coste de oportunidad';
  return `Pasa a la siguiente ronda (régimen ${regime}): ${marginNote} y conviene conservar $${action.moneyAfter??0}.`;
 }
 const reasons=chosen.topContributions
  .filter(c=>c.contribution>0.12&&Object.hasOwn(FEATURE_LABELS_ES,c.feature))
  .slice(0,3)
  .map(c=>FEATURE_LABELS_ES[c.feature]!);
 const summary=reasons.length?reasons.join('; '):'mejor balance utilidad/coste entre las alternativas legales';
 const moneySuffix=action.moneyAfter!==null?` Quedan $${action.moneyAfter}.`:'';
 const revealNote=action.revealsHiddenInfo?' Contenido oculto (EV de catálogo H1).':'';
 return `Modelo 2.0 (${regime}): ${summary}.${moneySuffix}${revealNote}`;
}

function toShopRecommendation(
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
 simByActionId?:ReadonlyMap<string,SimulationSignal>|undefined;
 packContext?:PackEvContext|undefined;
}

/** Run the unified Advisor 2.0 shadow utility policy on a shop state.
 * Completely side-effect-free, <2 ms typical latency, strictly H1/H2.
 * Never mutates `state` and never modifies production `run-diagnosis-1.9`. */
export function assessShopShadow(
 state:GameStateV02,
 options:ShadowShopOptions={},
):ShadowShopAssessment {
 const started=performance.now();
 const model=options.model??UTILITY_MODEL_V2_0_SEED;
 const baseProxy=estimatePartialRunScore(state);
 const moneyNow=state.observed.money.status==='known'?state.observed.money.value:0;
 const baseHorizonCash=projectEconomicHorizon(state,moneyNow,3,false);
 const simHold=options.simByActionId?.get('hold');
 const packCtx:PackEvContext=options.packContext??{
  simulated:Boolean(simHold),
  ...(simHold?{baseWinRate:simHold.baseWinRate,baseStable:simHold.baseWinRate>=0.9}:{}),
 };

 const candidates=generateShopCandidates(state,packCtx);
 const extracted=candidates.map(candidate=>{
  const features=extractStrategicFeatures(state,candidate,{
   baseProxy,
   baseHorizonCash,
   simByActionId:options.simByActionId,
  });
  const score=scoreFeatureVector(features,model);
  return {candidate,features,score};
 });

 const holdEntry=extracted.find(e=>e.candidate.action.kind==='hold')??extracted[0]!;
 const regime=holdEntry.features.regime;
 const holdThreshold=model.regimes[regime].holdThreshold;

 const scored:ScoredShadowCandidate[]=extracted.map(entry=>({
  candidate:entry.candidate,
  features:entry.features,
  score:entry.score,
  marginOverHold:Number((entry.score-holdEntry.score).toFixed(4)),
  topContributions:topPositiveContributions(entry.features,holdEntry.features,model),
 })).sort((a,b)=>b.score-a.score||a.candidate.action.price-b.candidate.action.price);

 // Respect explicit holdThreshold: only act if the best non-hold option beats hold by >= holdThreshold.
 const bestNonHold=scored.find(s=>s.candidate.action.kind!=='hold');
 const chosen=bestNonHold&&bestNonHold.marginOverHold>=holdThreshold
  ?bestNonHold
  :scored.find(s=>s.candidate.action.kind==='hold')??scored[0]!;

 const runnerUp=scored.find(s=>s.candidate.action.actionId!==chosen.candidate.action.actionId);
 const gap=runnerUp?Math.max(0,chosen.score-runnerUp.score):2.0;
 const uncertainty=Number((1/(1+gap)).toFixed(4));
 const reason=buildSpanishReason(chosen,regime,baseProxy);
 const shop=toShopRecommendation(chosen,reason);

 return {
  policyVersion:SHADOW_POLICY_VERSION,
  modelVersion:model.modelVersion,
  regime,
  baseProxy,
  shop,
  selectedAction:chosen.candidate.action,
  ranked:scored,
  uncertainty,
  elapsedMs:Number((performance.now()-started).toFixed(2)),
 };
}

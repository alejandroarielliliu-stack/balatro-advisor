import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {nextBlindAfter} from '../run/progress.js';
import {valueFact} from '../rules/core.js';
import {creditLimit} from '../rules/economic-jokers.js';
import {applyPackAction} from '../rules/pack-shop.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {applyShopAction,shopPurchaseInstanceId} from '../rules/shop.js';
import {selectionScenarioState} from '../rules/tags.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import type {Fact,GameState,GameStateV02} from '../state/model.js';
import {canonical} from '../storage/confirmed-record.js';
import {estimateBlindSurvival} from './next-blind-survival.js';
import type {BlindSurvivalEstimate,BlindSurvivalTrial} from './next-blind-survival.js';
import {projectUpcomingRound} from './shop-joker-survival.js';
import {enumerateShopSequences} from './shop-sequences.js';
import type {ShopSequencePlan,ShopSequenceAction} from './shop-sequences.js';
import {inspectShopReveals} from './shop-reveals.js';
import type {ShopReveal} from './shop-reveals.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {MISPRINT_MAX_MULT} from '../catalog/random-jokers.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {bestPackEvRecommendation} from './pack-ev.js';
import type {PackEvContext} from './pack-ev.js';
import type {ShopPlan} from './shop-context.js';
import {FIT_PROFILES} from './fit-profiles.js';
import {QUICK_SHOP_POLICY} from './quick-shop-policy.js';
import {
 ECON_JOKERS,ECON_VOUCHERS,SIM_IMPACT_VOUCHERS,TIER0_UTILITY_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,
 UNMODELED_ACTIVE_ECON_JOKERS,effectiveInterestReserve,freePack,freeShelfOffer,interestLost,isFinalBossShop,
 jokerName,missingShopInput,ownsCashScalingJoker,packEvShopChoice,projectEconomicHorizon,recommendVisibleShop,
} from './shop-fallback.js';
import {estimatePartialRunScore} from './partial-score-proxy.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import {
 assessShopWithSelectiveSim,
} from './selective-sim.js';
import type {SelectiveEstimateFn} from './selective-sim.js';
import {
 buildSelectiveSimOptionsForProfile,
 compactSelectiveSimTelemetry,
 resolveShopPolicyProfile,
} from './shop-policy-profile.js';
import type {CompactSelectiveSimTelemetry,ShopPolicyProfile} from './shop-policy-profile.js';
import type {StrategicRegime} from './decision-contract.js';
import type {ShopRecommendation} from './shop-fallback.js';
export {projectEconomicHorizon} from './shop-fallback.js';
export type {ShopRecommendation} from './shop-fallback.js';

export const RUN_DIAGNOSIS_POLICY='run-diagnosis-1.9';
export const LEGACY_UTILITY_SHOP_POLICY_VERSION='utility-2.1-bt';
export const LEGACY_MC_SHOP_POLICY_VERSION='utility-2.1-mc';
export type ShopDiagnosisEngine='utility-b2-dev'|'utility-2.1-mc'|'utility-2.1-bt'|'legacy-1.9';
export const ACTIVE_SHOP_ENGINE:ShopDiagnosisEngine='utility-b2-dev';
export const ACTIVE_SHOP_POLICY_VERSION='utility-b2-dev';
export type RunPriority='survival'|'consistency'|'economy'|'scaling'|'optimization';
type Samples=32|64|128;
type CacheSamples=8|16|32|64|128;
type Estimate=Extract<BlindSurvivalEstimate,{status:'estimated'}>;

export interface RoundDiagnosis {
 samples:number;
 wins:number;
 rescues:number;
 winsWithSpareHand:number;
 meanDeficit:number;
 meanHandsLeft:number|null;
 meanCashoutBalance:number|null;
 cashouts:number;
}

export interface RunDiagnosis {
 priority:RunPriority|null;
 reason:string;
 next:RoundDiagnosis|null;
 later:{ante:number;kind:'small'|'big'|'boss';estimate:RoundDiagnosis}|null;
 limitations:string[];
}

export interface RankedShopPlan {
 steps:string[];
 balances:(number|null)[];
 balance:number|null;
 next:RoundDiagnosis;
 threat:RoundDiagnosis|null;
}

export interface ShopPlanComparison {
 plans:RankedShopPlan[];
 reveals:ShopReveal[];
 pending:string[];
 incomplete:boolean;
 threatLabel:string|null;
 preferred:RankedShopPlan|null;
}

export interface RunAssessment {
 diagnosis:RunDiagnosis;
 shop:ShopRecommendation|null;
 shopComparison?:ShopPlanComparison;
 policyProfile?:ShopPolicyProfile;
 regime?:StrategicRegime;
 selectedActionKind?:string;
 selectiveSim?:CompactSelectiveSimTelemetry;
}

type EstimateRound=(state:GameStateV02,options:{sampling:'comparison';comparisonSamples:Samples;enteringFromShop:boolean;bossSale?:string;deadlineMs?:number})=>BlindSurvivalEstimate;
type Candidate={kind:'hold';state:GameStateV02}|{kind:'joker'|'voucher';offerId:string;state:GameStateV02};
type RoundRating={candidate:{state:GameStateV02};estimate:Estimate;metrics:RoundDiagnosis};
type Evaluated=RoundRating&{candidate:Candidate};
const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;
const mean=(numbers:readonly number[])=>numbers.length?numbers.reduce((sum,n)=>sum+n,0)/numbers.length:null;
const survived=(metrics:RoundDiagnosis)=>metrics.wins+metrics.rescues;
const stable=(metrics:RoundDiagnosis)=>metrics.wins===metrics.samples&&metrics.winsWithSpareHand>=metrics.samples*.75;

function summarize(estimate:Estimate):RoundDiagnosis {
 const trials=estimate.trials??[];
 const wins=trials.filter(trial=>trial.outcome==='win');
 const cashouts=wins.flatMap(trial=>trial.balanceAfter===null?[]:[trial.balanceAfter]);
 return {samples:estimate.sampleCount,wins:estimate.reachedCount,rescues:estimate.margin?.rescuedCount??0,
  winsWithSpareHand:estimate.margin?.winsWithSpareHand??0,meanDeficit:estimate.margin?.meanRelativeDeficit??0,
  meanHandsLeft:mean(wins.map(trial=>trial.handsLeft)),
  meanCashoutBalance:cashouts.length===wins.length?mean(cashouts):null,cashouts:cashouts.length};
}

function priority(state:GameStateV02,next:RoundDiagnosis,later:RunDiagnosis['later']):Pick<RunDiagnosis,'priority'|'reason'> {
 if(survived(next)<next.samples*.75)return {priority:'survival',reason:`La próxima ciega se supera en ${survived(next)} de ${next.samples} pruebas.`};
 if(!stable(next))return {priority:'consistency',reason:'La próxima ciega todavía depende de robos favorables o de gastar todas las manos.'};
 if(later&&!stable(later.estimate))return {priority:'scaling',reason:'Con el equipo actual, la ciega posterior tiene menos margen.'};
 const deck=deckDefinition(value(state.observed.deckId)??''),money=value(state.observed.money),vouchers=value(state.observed.outOfScope)?.vouchers;
 const reserve=vouchers&&deck?.income.interest?interestCap(vouchers)*5:undefined;
 if(money!==undefined&&(money<5||reserve!==undefined&&money<reserve)){
  return {priority:'economy',reason:'Hay margen para ganar y conservar dinero para las próximas tiendas.'};
 }
 return {priority:'optimization',reason:'La próxima ciega se supera con margen en la simulación.'};
}

/** Current-build stress test. Each assessment starts a fresh blind with the
 * registered build. Future effects, cashouts and upgrades are not presumed. */
function followingBlind(state:GameStateV02,estimate:EstimateRound,limitations:string[]):RunDiagnosis['later'] {
 const blind=value(state.observed.nextBlind);
 if(!blind)return null;
 const following=nextBlindAfter(state,blind);
 if(!following)return null;
 const projected=projectUpcomingRound({...state,observed:{...state.observed,nextBlind:valueFact(following)}});
 if(typeof projected==='string'){limitations.push('La ciega posterior todavía no se puede evaluar.');return null;}
 const result=estimate(projected,{sampling:'comparison',comparisonSamples:32,enteringFromShop:false});
 if(result.status==='unavailable'){limitations.push('La ciega posterior todavía no se puede evaluar.');return null;}
 return {ante:following.ante,kind:following.kind,estimate:summarize(result)};
}

function enumerate(state:GameStateV02):{candidates:Candidate[];unresolved:boolean} {
 const shop=value(state.observed.shop);
 const candidates:Candidate[]=[{kind:'hold',state}];
 if(!shop)return {candidates,unresolved:false};
 const owned=value(state.observed.jokers)??[];
 const money=value(state.observed.money);
 const limit=money!==undefined&&state.observed.jokers.status==='known'?money+creditLimit(state):undefined;
 const mutation={expectedRevision:state.revision,updatedAt:state.updatedAt};
 const tooExpensive=(price:Fact<number>)=>limit!==undefined&&price.status==='known'&&price.value>limit;
 let unresolved=shop.cardOffers.some(offer=>offer.kind!=='joker'&&!tooExpensive(offer.price));
 for(const offer of shop.cardOffers){
  if(offer.kind!=='joker'||tooExpensive(offer.price))continue;
  const result=applyShopAction(state,{type:'buy',offerId:offer.offerId,instanceId:shopPurchaseInstanceId(offer.offerId,owned)},mutation);
  if(result.ok&&result.value.state.schemaVersion==='0.2')candidates.push({kind:'joker',offerId:offer.offerId,state:result.value.state});
  else if(!result.ok&&!result.errors.every(error=>['insufficient_money','no_slots'].includes(error.code)))unresolved=true;
 }
 for(const offer of shop.voucherOffers??[]){
  if(tooExpensive(offer.price))continue;
  const result=applyVoucherPurchase(state,{type:'buy_voucher',offerId:offer.offerId},mutation);
  if(result.ok&&result.value.state.schemaVersion==='0.2')candidates.push({kind:'voucher',offerId:offer.offerId,state:result.value.state});
  else if(!result.ok&&!result.errors.every(error=>['insufficient_money','voucher_already_owned','missing_prerequisite'].includes(error.code)))unresolved=true;
 }
 return {candidates,unresolved};
}

const winsNormally=(trial:BlindSurvivalTrial)=>trial.outcome==='win';
const reachesNext=(trial:BlindSurvivalTrial)=>trial.outcome!=='loss';
const hasSpareHand=(trial:BlindSurvivalTrial)=>winsNormally(trial)&&trial.handsLeft>0;

/** Use paired draws and withhold narrow advantages. This is a comparison
 * rule for the simulator, not a calibrated confidence level for human play. */
function pairedGap(a:Estimate,b:Estimate,signal:(trial:BlindSurvivalTrial)=>boolean):number {
 const trialsA=a.trials??[],trialsB=b.trials??[];
 if(trialsA.length!==a.sampleCount||trialsB.length!==b.sampleCount||trialsA.length!==trialsB.length)return 0;
 let difference=0,disagreements=0;
 for(const [index,trial] of trialsA.entries()){
  const other=trialsB[index]!;
  if(trial.trial!==other.trial)return 0;
  const step=Number(signal(trial))-Number(signal(other));
  difference+=step;
  disagreements+=Math.abs(step);
 }
 if(!disagreements)return 0;
 return Math.abs(difference)>=Math.max(2,2*Math.sqrt(disagreements))?difference:0;
}

function safetyGap(a:RoundDiagnosis,b:RoundDiagnosis):number {
 return survived(a)-survived(b)||a.wins-b.wins||a.winsWithSpareHand-b.winsWithSpareHand;
}

function isNonSimVoucher(initialState:GameStateV02,action:ShopSequenceAction):boolean {
 if(action.type!=='buy_voucher')return false;
 const voucher=value(initialState.observed.shop)?.voucherOffers?.find(item=>item.offerId===action.offerId);
 return voucher!==undefined&&!SIM_IMPACT_VOUCHERS.has(voucher.catalogId);
}

function candidateSimulationPriority(plan:PlanCandidate):number {
 if(!plan.actions.length)return 0;
 const types=plan.actions.map(a=>a.type);
 if(plan.actions.length===1){
  if(types[0]==='buy'||types[0]==='buy_use_consumable'||types[0]==='buy_voucher')return 1;
  if(types[0]==='use_consumable'||types[0]==='use_tarot')return 2;
  if(types[0]==='sell')return 5;
  return 6; // buy_consumable (store unused)
 }
 if(types[0]==='sell'&&types[1]==='buy')return 2;
 if((types[0]==='buy_use_consumable'&&types[1]==='buy')||(types[0]==='buy'&&types[1]==='buy_use_consumable'))return 3;
 if(types.includes('buy_consumable'))return 7;
 return 4;
}

function threatScoringKey(state:GameStateV02,threat:NonNullable<ReturnType<typeof nextThreat>>):string {
 const {shop:_shop,money:_money,outOfScope:_oos,jokerContext:_jc,...rest}=state.observed;
 const jokers=value(state.observed.jokers)??[];
 const cashSensitive=jokers.some(j=>j.catalogId==='bull'||j.catalogId==='bootstraps'||j.catalogId==='vagabond')
  ||value(threat.bossId)==='the_tooth';
 const vouchers=value(state.observed.outOfScope)?.vouchers??[];
 const hasObservatory=vouchers.includes('v_observatory');
 const jc=value(state.observed.jokerContext);
 const slimContext=jc?{
  handCounts:jc.handCounts,
  roundHandCounts:jc.roundHandCounts,
  blindsSkipped:jc.blindsSkipped,
  ...(jokers.some(j=>j.catalogId==='fortune_teller')?{tarotsUsed:jc.tarotsUsed}:{}),
  ...(jokers.some(j=>j.catalogId==='constellation')?{planetsUsed:jc.planetsUsed}:{}),
  ...(hasObservatory?{consumables:jc.consumables}:{}),
 }:null;
 return JSON.stringify(canonical([
  rest,
  threat,
  cashSensitive?state.observed.money:null,
  hasObservatory,
  slimContext,
 ]));
}

function economySignature(state:GameStateV02):string {
 const vouchers=(value(state.observed.outOfScope)?.vouchers??[]).filter(id=>ECON_VOUCHERS.has(id)).sort();
 const jokers=(value(state.observed.jokers)??[]).flatMap(joker=>{
  const stickers=value(joker.stickers)??[];
  const rental=stickers.includes('rental')?'R':'';
  const perish=stickers.includes('perishable')?String(value(joker.counters.perishTally)??'?'):'';
  if(!ECON_JOKERS.has(joker.catalogId)&&!rental)return [];
  const rocket=joker.catalogId==='rocket'?String(value(joker.counters.dollars)??'?'):'';
  return [`${joker.catalogId}:${rocket}:${perish}:${rental}`];
 }).sort();
 return `${vouchers.join(',')}|${jokers.join(',')}`;
}

function horizonBalance(item:RoundRating):number|null {
 if(!stable(item.metrics)||item.metrics.meanCashoutBalance===null)return null;
 return projectEconomicHorizon(item.candidate.state,item.metrics.meanCashoutBalance,3,true);
}

function needsMore(a:RoundRating,b:RoundRating):boolean {
 for(const [difference,signal] of [
  [survived(a.metrics)-survived(b.metrics),reachesNext],
  [a.metrics.wins-b.metrics.wins,winsNormally],
  [a.metrics.winsWithSpareHand-b.metrics.winsWithSpareHand,hasSpareHand]
 ] as const){
  if(difference)return pairedGap(a.estimate,b.estimate,signal)===0;
 }
 // Equal totals can hide a meaningful disagreement on the paired deals.
 const first=a.estimate.trials,second=b.estimate.trials;
 if(!first||!second)return false;
 if(first.some((trial,index)=>{
  const other=second[index];
  return !other||trial.outcome!==other.outcome||hasSpareHand(trial)!==hasSpareHand(other);
 }))return true;
 if(a.metrics.wins!==a.metrics.samples||a.metrics.meanCashoutBalance===null||b.metrics.meanCashoutBalance===null)return false;
 const useHorizon=stable(a.metrics)&&stable(b.metrics)&&economySignature(a.candidate.state)!==economySignature(b.candidate.state);
 const deltas=first.map((trial,index)=>{
  const balA=trial.balanceAfter!,balB=second[index]!.balanceAfter!;
  if(useHorizon){
   const hA=projectEconomicHorizon(a.candidate.state,balA,3,true);
   const hB=projectEconomicHorizon(b.candidate.state,balB,3,true);
   if(hA!==null&&hB!==null)return hA-hB;
  }
  return balA-balB;
 });
 const difference=mean(deltas)??0;
 if(!difference)return false;
 const error=Math.sqrt(deltas.reduce((sum,delta)=>sum+(delta-difference)**2,0)/(deltas.length*(deltas.length-1)));
 return Math.abs(difference)<=2*error;
}

function rank(a:RoundRating,b:RoundRating):number {
 const x=a.metrics,y=b.metrics;
 const safety=safetyGap(x,y);
 if(safety)return safety;
 if(x.wins===x.samples&&y.wins===y.samples&&x.meanCashoutBalance!==null&&y.meanCashoutBalance!==null){
  if(stable(x)&&stable(y)&&economySignature(a.candidate.state)!==economySignature(b.candidate.state)){
   const hA=horizonBalance(a),hB=horizonBalance(b);
   if(hA!==null&&hB!==null&&hA!==hB)return hA-hB;
  }
  return x.meanCashoutBalance-y.meanCashoutBalance||(value(a.candidate.state.observed.money)??0)-(value(b.candidate.state.observed.money)??0);
 }
 if(survived(x)===0)return y.meanDeficit-x.meanDeficit;
 return (value(a.candidate.state.observed.money)??0)-(value(b.candidate.state.observed.money)??0);
}

function conditionalPack(state:GameStateV02,objective?:ShopPlan):ShopRecommendation|null {
 const shop=value(state.observed.shop);
 const mutation={expectedRevision:state.revision,updatedAt:state.updatedAt};
 for(const offer of shop?.packOffers??[]){
  const definition=BOOSTER_CATALOG.find(pack=>pack.id===offer.catalogId);
  if(objective?.purchaseReserve!==undefined){
   const price=value(offer.price),money=value(state.observed.money);
   if(price===undefined||money===undefined||money-price<objective.purchaseReserve)continue;
  }
  if(definition?.family!=='celestial'||!applyPackAction(state,{type:'buy_pack',offerId:offer.offerId},mutation).ok)continue;
  return {kind:'pack',offerId:offer.offerId,reason:'Puede ayudarte si trae un planeta para una mano que juegas con frecuencia.'};
 }
 return null;
}

function recommend(state:GameStateV02,baseline:Evaluated,all:Evaluated[],unresolved:boolean,later:RunDiagnosis['later']):ShopRecommendation {
 if(unresolved)return missingShopInput(state)??freePack(state)??{kind:'compare',title:'Espera antes de gastar',reason:'Revisa los datos de las ofertas que quedaron pendientes antes de elegir.'};
 const buys=all.filter(item=>item.candidate.kind!=='hold').sort((a,b)=>rank(b,a));
 const [best,second]=buys;
 const base=baseline.metrics;
 if(!best||rank(best,baseline)<=0){
  if(!stable(base))return freePack(state)??conditionalPack(state)??{kind:'compare',reason:'Las ofertas evaluadas no aportan el refuerzo que pide la próxima ciega.'};
  if(later&&!stable(later.estimate))return freePack(state)??{kind:'compare',reason:'Tienes margen para esta ciega. Con el equipo actual, la posterior todavía pide un refuerzo.'};
  return freePack(state)??{kind:'hold',reason:'Con tu equipo actual ya tienes margen para ganar. Conserva el dinero.'};
 }
 if(best.candidate.kind==='hold')return freePack(state)??{kind:'hold',reason:'Conserva el saldo para otra tienda.'};
 const metrics=best.metrics;
 if((second&&(!rank(best,second)||needsMore(best,second)))||needsMore(best,baseline))
  return {kind:'compare',reason:'La simulación deja las opciones muy parejas.'};
 if(!survived(metrics))return freePack(state)??conditionalPack(state)??{kind:'compare',reason:'La mejor mejora de la tienda todavía queda por debajo de la meta.'};
 const hBest=horizonBalance(best),hBase=horizonBalance(baseline);
 const wonByHorizon=hBest!==null&&hBase!==null&&hBest>hBase&&(metrics.meanCashoutBalance===null||base.meanCashoutBalance===null||metrics.meanCashoutBalance<=base.meanCashoutBalance);
 const reason=survived(metrics)>survived(base)
  ?`Superas la próxima ciega en ${survived(metrics)} de ${metrics.samples} pruebas, frente a ${survived(base)} sin comprar.`
  :safetyGap(metrics,base)>0?'La compra da más margen para ganar la próxima ciega.'
  :wonByHorizon?`Proyección económica conservadora a 3 rondas (sin manos sobrantes): llega a $${Math.round(hBest!)} frente a $${Math.round(hBase!)} al conservar, manteniendo el margen para ganar.`
  :'El cobro simulado queda mejor con esta compra y mantienes el margen para ganar.';
 return {kind:'buy',offerKind:best.candidate.kind,offerId:best.candidate.offerId,
  moneyAfter:value(best.candidate.state.observed.money)!,reason};
}

export function assessRun(state:GameState,estimate:EstimateRound=estimateBlindSurvival,timeBudgetMs=Infinity):RunAssessment {
 const unavailable=(reason:string):RunAssessment=>({diagnosis:{priority:null,reason,next:null,later:null,limitations:[reason]},shop:null});
 if(state.schemaVersion!=='0.2'||state.phase!=='shop'&&state.phase!=='blind_select')return unavailable('La estimación necesita una próxima ciega registrada.');
 const fromShop=state.phase==='shop',initial=fromShop?state:selectionScenarioState(state);
 const projected=projectUpcomingRound(initial);
 if(typeof projected==='string')return unavailable(projected);
 const {candidates,unresolved:initialUnresolved}=fromShop?enumerate(initial):{candidates:[{kind:'hold',state:initial} as const],unresolved:false};
 let baseline:Evaluated|undefined,evaluated:Evaluated[]=[],unresolved=initialUnresolved;
 const started=performance.now();
 for(const samples of [32,64,128] as const){
  const held=estimate(projected,{sampling:'comparison',comparisonSamples:samples,enteringFromShop:fromShop});
  if(held.status==='unavailable')return unavailable(held.reason);
  baseline={candidate:candidates[0]!,estimate:held,metrics:summarize(held)};
  evaluated=[baseline];
  for(const candidate of candidates.slice(1)){
   const round=projectUpcomingRound(candidate.state);
   const result=typeof round==='string'?null:estimate(round,{sampling:'comparison',comparisonSamples:samples,enteringFromShop:true});
   if(!result||result.status==='unavailable'){unresolved=true;continue;}
   evaluated.push({candidate,estimate:result,metrics:summarize(result)});
  }
  const [first,second]=[...evaluated].sort((a,b)=>rank(b,a));
  if(unresolved||!first||!second||(!needsMore(first,second)&&!needsMore(first,baseline)))break;
  if(samples===64&&evaluated.length>3)break;
  // Doubling the sample count adds no more trials than we just accumulated.
  // Keep sufficient space for the already usable comparison and its display.
  if(2*(performance.now()-started)>timeBudgetMs)break;
 }
 const metrics=baseline!.metrics,limitations:string[]=[];
 if(unresolved)limitations.push('Hay ofertas o efectos sin una simulación comparable.');
 if(metrics.cashouts<metrics.wins)limitations.push('Falta calcular el cobro de algunas victorias.');
 if(value(state.observed.shop)?.packOffers?.length)limitations.push('El contenido de los sobres cerrados todavía es desconocido.');
 const later=stable(metrics)?followingBlind(projected,estimate,limitations):null;
 return {diagnosis:{...priority(state,metrics,later),next:metrics,later,limitations},
  shop:fromShop?recommend(state,baseline!,evaluated,unresolved,later):null};
}

type PlanCandidate=ShopSequencePlan&{bossSale?:string};
type RatedPlan=RoundRating&{candidate:PlanCandidate;threat:RoundRating|null};
const heldName=(state:GameStateV02,id:string)=>{
 const joker=value(state.observed.jokers)?.find(item=>item.instanceId===id);
 return joker?jokerName(joker.catalogId):id;
};

function labelStep(state:GameStateV02,action:ShopSequenceAction):string {
 const shop=value(state.observed.shop);
 const id='offerId'in action?action.offerId:undefined;
 const card=shop?.cardOffers.find(item=>item.offerId===id);
 if(action.type==='buy')return 'Compra '+(card?jokerName(card.catalogId):action.offerId);
 if(action.type==='sell')return 'Vende '+heldName(state,action.instanceId);
 if(action.type==='buy_voucher'){
  const voucher=shop?.voucherOffers?.find(item=>item.offerId===id);
  return 'Compra '+(VOUCHER_CATALOG.find(item=>item.id===voucher?.catalogId)?.name??'el vale');
 }
 if(action.type==='buy_pack'){
  const pack=shop?.packOffers?.find(item=>item.offerId===id);
  return 'Abre '+(BOOSTER_CATALOG.find(item=>item.id===pack?.catalogId)?.name??'el sobre');
 }
 if(action.type==='buy_consumable')return 'Compra '+(card?.label??'el consumible')+' para guardar';
 if(action.type==='buy_use_consumable')return 'Compra y usa '+(card?.label??'el consumible');
 if(action.type==='buy_playing_card')return 'Compra '+(card?.label??'el naipe');
 if(action.type==='use_consumable'||action.type==='use_tarot'||action.type==='sell_consumable'){
  const instanceId='instanceId'in action?action.instanceId:undefined;
  const consumable=value(value(state.observed.jokerContext)?.consumables)?.find(item=>item.instanceId===instanceId);
  return (action.type==='sell_consumable'?'Vende ':'Usa ')+(consumable?.catalogId??'el consumible');
 }
 if(action.type==='reroll')return 'Renueva la tienda';
 return 'Resuelve el sobre';
}

function planLabels(state:GameStateV02,candidate:PlanCandidate):string[] {
 const steps=candidate.actions.map((action,index)=>{
  if(action.type==='sell'){
   const acquisition=candidate.actions.slice(0,index).find(step=>step.type==='buy'&&step.instanceId===action.instanceId);
   if(acquisition?.type==='buy'){
    const offer=value(state.observed.shop)?.cardOffers.find(item=>item.offerId===acquisition.offerId);
    if(offer)return 'Vende '+jokerName(offer.catalogId);
   }
  }
  return labelStep(state,action);
 });
 if(candidate.bossSale)steps.push('Vende Luchador al entrar al jefe');
 return steps.length?steps:['Conserva y sal'];
}

function ratePlan(candidate:PlanCandidate,estimate:EstimateRound,samples:Samples):RatedPlan|string {
 const round=projectUpcomingRound(candidate.state);
 if(typeof round==='string')return round;
 const result=estimate(round,{
  sampling:'comparison',comparisonSamples:samples,enteringFromShop:true,
  ...(candidate.bossSale?{bossSale:candidate.bossSale}:{}),
 });
 return result.status==='estimated'?{candidate,estimate:result,metrics:summarize(result),threat:null}:result.reason;
}

function nextThreat(state:GameStateV02){
 const next=value(state.observed.nextBlind),boss=value(state.observed.visibleBoss);
 if(!next||next.kind==='boss'&&next.ante===8)return null;
 if(boss?.ante===next.ante&&next.kind!=='boss'&&value(boss.bossId))return boss;
 return nextBlindAfter(state,next);
}

function rateThreat(rated:RatedPlan,threat:NonNullable<ReturnType<typeof nextThreat>>,estimate:EstimateRound):RoundRating|null {
 const {state}=rated.candidate;
 const projected=projectUpcomingRound({...state,observed:{...state.observed,nextBlind:valueFact(threat)}});
 if(typeof projected==='string')return null;
 const result=estimate(projected,{sampling:'comparison',comparisonSamples:32,enteringFromShop:false});
 return result.status==='estimated'?{candidate:{state},estimate:result,metrics:summarize(result)}:null;
}

function rankPlan(a:RatedPlan,b:RatedPlan):number {
 return safetyGap(a.metrics,b.metrics)
  ||(a.threat&&b.threat?safetyGap(a.threat.metrics,b.threat.metrics):0)
  ||rank(a,b);
}

function wellSeparated(a:RatedPlan,b:RatedPlan):boolean {
 if(safetyGap(a.metrics,b.metrics))return !needsMore(a,b);
 if(a.threat&&b.threat&&safetyGap(a.threat.metrics,b.threat.metrics))return !needsMore(a.threat,b.threat);
 return !needsMore(a,b);
}

function toShopPlan(state:GameStateV02,rated:RatedPlan):RankedShopPlan {
 return {steps:planLabels(state,rated.candidate),balances:rated.candidate.balances,balance:value(rated.candidate.state.observed.money)??null,
  next:rated.metrics,threat:rated.threat?.metrics??null};
}

function comparablePlans(a:RatedPlan,b:RatedPlan):boolean {
 return rankPlan(a,b)===0||!wellSeparated(a,b);
}

function saleCount(item:RatedPlan):number {
 return Number(!!item.candidate.bossSale)
  +item.candidate.actions.filter(action=>action.type==='sell'||action.type==='sell_consumable'||action.type==='sell_pack_joker').length;
}

function interestTier(money:number|undefined):number {
 return money===undefined?Number.MIN_SAFE_INTEGER:Math.floor(money/5);
}

function preferFewerSalesAndMoreCash(a:RatedPlan,b:RatedPlan):number {
 const balA=value(a.candidate.state.observed.money),balB=value(b.candidate.state.observed.money);
 return saleCount(a)-saleCount(b)
  ||interestTier(balB)-interestTier(balA)
  ||safetyGap(b.metrics,a.metrics)
  ||(balB??Number.MIN_SAFE_INTEGER)-(balA??Number.MIN_SAFE_INTEGER)
  ||a.candidate.actions.length-b.candidate.actions.length;
}

function packContextFromSimulation(base:RatedPlan,objective?:ShopPlan):PackEvContext {
 return {
  simulated:true,
  baseWinRate:base.metrics.samples>0?survived(base.metrics)/base.metrics.samples:undefined,
  baseStable:stable(base.metrics),
  laterUnstable:base.threat!==null&&!stable(base.threat.metrics),
  objective,
 };
}

function shouldPreferBuffoonOverMarginalOffer(state:GameStateV02,base:RatedPlan,best:RatedPlan,close:boolean,wonByHorizon:boolean):boolean {
 const origin=state.phase==='shop'?value(state.phaseData.origin):undefined;
 const ante=origin?.ante??value(state.observed.nextBlind)?.ante??value(state.observed.lastCleared)?.ante??null;
 const owned=value(state.observed.jokers);
 const shelf=value(state.observed.shop);
 if(ante!==1||!owned||owned.length>0||!shelf)return false;
 if(survived(base.metrics)<base.metrics.samples*.75)return false;
 if(wonByHorizon||best.candidate.bossSale||best.candidate.actions.length===0)return false;
 const findCard=(offerId:string)=>shelf.cardOffers.find(item=>item.offerId===offerId);
 if(best.candidate.actions.every(action=>action.type==='buy_use_consumable'&&Object.hasOwn(PLANET_HANDS,findCard(action.offerId)?.catalogId??''))){
  return true;
 }
 if(best.candidate.actions.length!==1)return false;
 const [only]=best.candidate.actions;
 if(only?.type!=='buy')return false;
 const card=findCard(only.offerId);
 if(!card||card.kind!=='joker')return false;
 if(value(card.stickers)?.includes('rental'))return true;
 // Expensive pure utility jokers (e.g. Shortcut $7) add zero Chips/Mult in Shop 1; prefer a $4 Buffoon Pack when baseline clears >=85%.
 if(TIER0_UTILITY_JOKERS.has(card.catalogId)&&!ECON_JOKERS.has(card.catalogId)
  &&(value(card.price)??0)>=5&&survived(base.metrics)>=base.metrics.samples*.85){
  return true;
 }
 if(close&&survived(base.metrics)>=base.metrics.samples*.85&&best.metrics.winsWithSpareHand<best.metrics.samples*.95){
  return true;
 }
 return false;
}

function actionSetKey(candidate:PlanCandidate):string {
 const steps=candidate.actions.map(action=>JSON.stringify(canonical(action))).sort();
 return JSON.stringify([candidate.bossSale??null,steps]);
}

/** A solo Hologram can still be sold after seeing a Standard pack. Keep that
 * choice open when the sale adds cash but changes neither interest nor safety. */
function deferHologramSale(liquidate:RatedPlan,ranked:RatedPlan[],objective?:ShopPlan):{shop:ShopRecommendation;keep:RatedPlan}|null {
 if(objective&&objective.need!=='score'||liquidate.candidate.bossSale)return null;
 const actions=liquidate.candidate.actions;
 const sale=actions.at(-1),buy=actions.length===2?actions[0]:undefined;
 if(sale?.type!=='sell'||actions.length>2||buy&&!(buy.type==='buy'&&buy.instanceId===sale.instanceId))return null;
 const keep=ranked.find(item=>!item.candidate.bossSale&&item.candidate.actions.length===actions.length-1
  &&(!buy||item.candidate.actions[0]?.type==='buy'&&item.candidate.actions[0].instanceId===sale.instanceId));
 if(!keep)return null;
 const state=keep.candidate.state,owned=value(state.observed.jokers),joker=owned?.[0];
 const stickers=value(joker?.stickers),salePrice=value(joker?.sellValue);
 const slots=value(state.observed.resources.jokerSlots);
 if(owned?.length!==1||joker?.instanceId!==sale.instanceId||joker.catalogId!=='hologram'
  ||!stickers||stickers.length||salePrice===undefined||salePrice<=0||slots===undefined||slots<=owned.length)return null;
 const cash=value(state.observed.money),soldCash=value(liquidate.candidate.state.observed.money);
 if(cash===undefined||soldCash!==cash+salePrice||buy&&keep.candidate.balances[0]!==cash)return null;
 const deck=deckDefinition(value(state.observed.deckId)??''),vouchers=value(state.observed.outOfScope)?.vouchers;
 if(!deck||!vouchers)return null;
 const cap=deck.income.interest?interestCap(vouchers):0;
 const interest=(balance:number)=>Math.min(cap,Math.max(0,interestTier(balance)));
 if(interest(cash)!==interest(soldCash))return null;
 if(safetyGap(keep.metrics,liquidate.metrics)<0
  ||keep.threat&&liquidate.threat&&safetyGap(keep.threat.metrics,liquidate.threat.metrics)<0)return null;
 const keepCashout=keep.metrics.meanCashoutBalance,soldCashout=liquidate.metrics.meanCashoutBalance;
 if(keepCashout!==null&&soldCashout!==null&&soldCashout-keepCashout>salePrice)return null;
 const canOpenStandard=value(state.observed.shop)?.packOffers?.some(offer=>{
  const cost=value(offer.price);
  return cost!==undefined&&cash-cost>=(objective?.purchaseReserve??0)
   &&BOOSTER_CATALOG.some(pack=>pack.id===offer.catalogId&&pack.family==='standard')
   &&applyPackAction(state,{type:'buy_pack',offerId:offer.offerId},{expectedRevision:state.revision,updatedAt:state.updatedAt}).ok;
 });
 if(!canOpenStandard)return null;
 const reason='Conserva Hologram. Gana ×0,25 por cada carta que añadas. Si abres el sobre Estándar, puedes decidir después si prefieres vender por $'+salePrice+'.';
 const shop:ShopRecommendation=buy?.type==='buy'
  ?{kind:'buy',offerKind:'joker',offerId:buy.offerId,moneyAfter:cash,reason:'Cuesta $0. '+reason}
  :{kind:'hold',reason};
 return {shop,keep};
}

/** Selling a Joker converts an existing asset to cash. If the entire
 * advantage is that conversion, avoid irreversible sales just to display a
 * higher balance. Retain plans with better survival, interest, or income. */
function cashOnlySale(state:GameStateV02,base:RatedPlan,best:RatedPlan):boolean {
 const {actions,bossSale}=best.candidate;
 const [sale,buy]=actions;
 if(bossSale||sale?.type!=='sell'||actions.length>2||!stable(base.metrics)
  ||safetyGap(best.metrics,base.metrics)>0
  ||best.threat&&base.threat&&safetyGap(best.threat.metrics,base.threat.metrics)>0)return false;
 const shelf=value(state.observed.shop),before=value(state.observed.money);
 const after=value(best.candidate.state.observed.money);
 const sold=value(state.observed.jokers)?.find(j=>j.instanceId===sale.instanceId);
 const stickers=value(sold?.stickers),price=value(sold?.sellValue);
 if(!shelf||effectiveInterestReserve(state)===null||before===undefined||after===undefined||price===undefined||!stickers||stickers.length
  ||before<0||after<=before||after>before+price||interestLost(state,after,before)>0)return false;
 if(buy){
  if(buy.type!=='buy')return false;
  const offer=shelf.cardOffers.find(c=>c.offerId===buy.offerId);
  const extras=value(offer?.stickers);
  if(offer?.catalogId!=='credit_card'||value(offer.edition)!=='base'||!extras||extras.length
   ||(value(offer.price)??0)<=0)return false;
 }else{
  // A stand-alone sale could fund an otherwise inaccessible purchase.
  const prices=[...shelf.cardOffers,...(shelf.voucherOffers??[]),...(shelf.packOffers??[])].map(c=>value(c.price));
  if(prices.some(p=>p===undefined||(p>before&&p<=after)))return false;
 }
 const a=base.metrics.meanCashoutBalance,b=best.metrics.meanCashoutBalance;
 return a!==null&&b!==null&&b-a<=after-before;
}

/** Avoid liquidating a scaling/xMult or unmodeled per-round econ Joker (or the only Joker while unstable)
 * with empty slots just to nudge 1-round cashout/interest without improving simulated survival. */
function prematureScalingSale(state:GameStateV02,base:RatedPlan,best:RatedPlan):boolean {
 const {actions,bossSale}=best.candidate;
 if(bossSale||!actions.some(a=>a.type==='sell'))return false;
 if(safetyGap(best.metrics,base.metrics)>0
  ||best.threat&&base.threat&&safetyGap(best.threat.metrics,base.threat.metrics)>0)return false;
 const owned=value(state.observed.jokers),slots=value(state.observed.resources.jokerSlots);
 if(!owned||slots===undefined||owned.length>=slots)return false;
 const soldJokers=actions.flatMap(a=>a.type==='sell'?owned.filter(j=>j.instanceId===a.instanceId):[]);
 if(!soldJokers.length)return false;
 const hasBuy=actions.some(a=>a.type==='buy'||a.type==='buy_voucher');
 if(hasBuy){
  if(isFinalBossShop(state))return false;
  const money=value(state.observed.money),shelf=value(state.observed.shop);
  if(money===undefined||!shelf)return false;
  const buyCost=actions.reduce((sum,a)=>{
   if(a.type==='buy')return sum+(value(shelf.cardOffers.find(c=>c.offerId===a.offerId)?.price)??Infinity);
   if(a.type==='buy_voucher')return sum+(value(shelf.voucherOffers?.find(v=>v.offerId===a.offerId)?.price)??Infinity);
   return sum;
  },0);
  if(buyCost>money)return false;
  return soldJokers.some(j=>!value(j.stickers)?.includes('rental')&&UNMODELED_ACTIVE_ECON_JOKERS.has(j.catalogId));
 }
 return soldJokers.some(j=>{
  if(value(j.stickers)?.includes('rental'))return false;
  if(TIER2_SCALING_JOKERS.has(j.catalogId)||TIER3_XMULT_JOKERS.has(j.catalogId))return true;
  if(!isFinalBossShop(state)&&UNMODELED_ACTIVE_ECON_JOKERS.has(j.catalogId))return true;
  return owned.length===1&&!stable(base.metrics);
 });
}

function recommendedPlan(state:GameStateV02,base:RatedPlan,ranked:RatedPlan[],incomplete:boolean,budgetExhausted=false,objective?:ShopPlan):{shop:ShopRecommendation;preferred:RankedShopPlan|null;selectedCandidate?:PlanCandidate}{
 const [leader]=ranked;
 const leaderKey=leader?actionSetKey(leader.candidate):'';
 const other=ranked.find(item=>item!==leader&&(actionSetKey(item.candidate)!==leaderKey||rankPlan(leader!,item)!==0));
 const compare=(title:string,reason:string):{shop:ShopRecommendation;preferred:null}=>({shop:{kind:'compare',title,reason},preferred:null});
 const hold=(reason:string):{shop:ShopRecommendation;preferred:RankedShopPlan}=>({
  shop:{kind:'hold',reason},preferred:toShopPlan(state,base),
 });
 const packCtx=packContextFromSimulation(base,objective);
 if(!leader||!survived(leader.metrics))return compare(
  incomplete?'Espera antes de gastar':'Busca un refuerzo',
  'Los planes simulados quedan por debajo de la meta. Revisa las ofertas antes de gastar o salir.');
 const keepingIsClose=leader===base||comparablePlans(leader,base);
 if(keepingIsClose&&stable(base.metrics)){
  if(budgetExhausted){
   // An opening Buffoon does not require selling or replacing the shelf.
   // Keep the time limit visible and never imply the pack contents are known.
   const last=value(state.observed.lastCleared);
   if(last?.ante===1&&last.kind==='small'&&value(state.observed.jokers)?.length===0
    &&!missingShopInput(state)&&objective?.need!=='economy'&&objective?.need!=='save'){
    const opening=bestPackEvRecommendation(state,packCtx);
    const shelf=value(state.observed.shop);
    const ready=shelf?.cardOffers.some(c=>{
     if(c.kind!=='joker')return false;
     const profile=FIT_PROFILES[ALL_JOKER_FACTS[c.catalogId]?.artId??''];
     return value(c.price)===0||!profile||profile.condition==='always'
      &&profile.roles.some(role=>QUICK_SHOP_POLICY.scoringRoles.includes(role));
    });
    if(opening?.family==='buffoon'&&!ready){
     return {shop:{kind:'pack',offerId:opening.offerId,basis:'pool_ev',
      reason:`Cálculo incompleto. Empiezas sin comodines. Puedes buscar uno en el sobre por $${opening.price} sin retirar las ofertas. Quedarían $${opening.moneyAfter}. El contenido es desconocido.`},preferred:null};
    }
   }
   return compare('Cálculo incompleto','Quedaron planes sin simular dentro del tiempo de cálculo. Revisa las ofertas visibles antes de pasar.');
  }
  const evPack=packEvShopChoice(state,packCtx);
  if(evPack)return {shop:evPack,preferred:null};
  const {winsWithSpareHand,samples}=base.metrics;
  return hold('Pasa a la siguiente ronda. Tu equipo ganó con manos de sobra en '+winsWithSpareHand+' de '+samples+' pruebas y las ofertas evaluadas no muestran una mejora clara.');
 }
 if(leader===base){
  // When stable(base.metrics) is true, the keepingIsClose && stable(base.metrics) branch above already returned.
  const evPack=packEvShopChoice(state,packCtx);
  if(evPack)return {shop:evPack,preferred:null};
  return compare('Falta consistencia antes de pasar',
   'Tu equipo aún falla en algunas pruebas ('+survived(base.metrics)+' de '+base.metrics.samples+') y ninguna carta visible mejora claramente el margen.');
 }
 const close=keepingIsClose||!!other&&comparablePlans(leader,other);
 // With a fragile baseline, break close calls among viable upgrades. Avoid
 // selling existing effects first, then retain interest tiers and safety margin.
 const closePeers=close
  ?ranked.filter(item=>item!==base&&survived(item.metrics)>0&&rankPlan(item,base)>0&&comparablePlans(leader,item)).sort(preferFewerSalesAndMoreCash)
  :[];
 const best=closePeers[0]??leader;
 const deferred=deferHologramSale(best,ranked,objective);
 if(deferred)return {shop:deferred.shop,preferred:toShopPlan(state,deferred.keep),selectedCandidate:deferred.keep.candidate};
 if(cashOnlySale(state,base,best)){
  if(budgetExhausted)return compare('Cálculo incompleto','Faltan planes por simular. Evita vender solo para convertir el valor de reventa en efectivo.');
  return hold('Conserva tus comodines. La venta solo adelanta efectivo y no mejora el interés ni el margen simulado.');
 }
 if(prematureScalingSale(state,base,best)){
  const nonSelling=ranked.filter(item=>item!==base&&!item.candidate.bossSale
   &&!item.candidate.actions.some(a=>a.type==='sell')
   &&survived(item.metrics)>0&&rankPlan(item,base)>0);
  if(nonSelling[0]){
   const alt=nonSelling[0],altPref=toShopPlan(state,alt),firstAlt=alt.candidate.actions[0];
   const altKinds={buy:'joker',buy_voucher:'voucher',buy_playing_card:'playing_card',buy_consumable:'consumable',buy_use_consumable:'consumable'} as const;
   const altKind=firstAlt&&Object.hasOwn(altKinds,firstAlt.type)?altKinds[firstAlt.type as keyof typeof altKinds]:undefined;
   const altPurchase=firstAlt&&altKind&&'offerId' in firstAlt?{offerId:firstAlt.offerId,kind:altKind}:undefined;
   return {shop:{kind:'plan',title:altPref.steps.join(' → '),moneyAfter:altPref.balance,partial:incomplete,
    reason:'Conserva tus comodines escalables con espacio libre; ejecuta la mejora sin liquidarlos.',
    ...(altPurchase?{visiblePurchase:altPurchase}:{})},preferred:altPref,selectedCandidate:alt.candidate};
  }
  const evPack=packEvShopChoice(state,packCtx);
  if(evPack)return {shop:evPack,preferred:null};
  return hold('Conserva tus comodines escalables mientras haya ranuras libres: venderlos solo por efectivo a corto plazo reduce el techo de la partida.');
 }
 const tiedOnSalesAndCash=closePeers.length>1&&preferFewerSalesAndMoreCash(best,closePeers[1]!)===0;
 const before=base.metrics,after=best.metrics,preferred=toShopPlan(state,best);
 const hAfter=horizonBalance(best),hBefore=horizonBalance(base);
 const wonByHorizon=hAfter!==null&&hBefore!==null&&hAfter>hBefore&&(after.meanCashoutBalance===null||before.meanCashoutBalance===null||after.meanCashoutBalance<=before.meanCashoutBalance);
 if(shouldPreferBuffoonOverMarginalOffer(state,base,best,close,wonByHorizon)){
  const ev=bestPackEvRecommendation(state,packCtx);
  if(ev&&ev.family==='buffoon')return {shop:{kind:'pack',offerId:ev.offerId,basis:'pool_ev',reason:ev.reason},preferred:null};
 }
 const reason=close
  ?(saleCount(best)
    ?'Entre los refuerzos parejos, prioriza vender menos y guardar saldo. '
    :tiedOnSalesAndCash
    ?'Entre los refuerzos parejos con igual margen y saldo, esta opción no requiere vender. '
    :'Entre los refuerzos parejos, este deja mejor saldo o margen sin vender. ')
    +'Pasas la ciega en '+survived(after)+' de '+after.samples+' pruebas, frente a '+survived(before)+' al conservar.'
  :survived(after)>survived(before)
  ?'Pasa la próxima ciega en '+survived(after)+' de '+after.samples+' pruebas, frente a '+survived(before)+' al conservar.'
  :safetyGap(after,before)>0?'Da más margen para superar la próxima ciega.'
  :best.threat&&base.threat&&safetyGap(best.threat.metrics,base.threat.metrics)>0?'El equipo proyectado tiene más margen frente a la ciega posterior.'
  :wonByHorizon?`Proyección económica conservadora a 3 rondas (sin manos sobrantes): alcanza $${Math.round(hAfter!)} frente a $${Math.round(hBefore!)} al conservar, manteniendo el margen para ganar.`
  :after.meanCashoutBalance!==null&&before.meanCashoutBalance!==null&&after.meanCashoutBalance>before.meanCashoutBalance?'Deja más dinero después del cobro simulado con margen comparable.'
  :'Conserva más saldo con una supervivencia comparable.';
 const first=best.candidate.actions[0];
 const purchaseKinds={buy:'joker',buy_voucher:'voucher',buy_playing_card:'playing_card',buy_consumable:'consumable',buy_use_consumable:'consumable'} as const;
 const purchaseKind=first&&Object.hasOwn(purchaseKinds,first.type)?purchaseKinds[first.type as keyof typeof purchaseKinds]:undefined;
 const visiblePurchase=!best.candidate.bossSale&&first&&purchaseKind&&'offerId' in first
  ?{offerId:first.offerId,kind:purchaseKind}:undefined;
 if(visiblePurchase&&best.candidate.actions.length===1&&!incomplete&&!close&&preferred.balance!==null&&visiblePurchase.kind!=='consumable'){
  return {shop:{kind:'buy',offerKind:visiblePurchase.kind,offerId:visiblePurchase.offerId,moneyAfter:preferred.balance,reason},preferred,selectedCandidate:best.candidate};
 }
 return {shop:{kind:'plan',title:preferred.steps.join(' → '),moneyAfter:preferred.balance,partial:incomplete||close,reason,
  ...(visiblePurchase?{visiblePurchase}:{})},preferred,selectedCandidate:best.candidate};
}

const POSITION_SENSITIVE_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','ceremonial','madness','swashbuckler',
 'baseball','constellation','hologram','lucky_cat','campfire','card_sharp','obelisk',
 'ramen','hit_the_road','yorick','steel_joker','drivers_license','stencil','blackboard',
 'acrobat','cavendish','throwback','vampire','glass','duo','trio','family','order','tribe',
 'flower_pot','seeing_double','idol','triboulet','canio','baron','photograph','ancient',
 'bloodstone','loyalty_card','perkeo'
]);

function isOrderInvariantRoster(state:GameStateV02):boolean {
 const jokers=value(state.observed.jokers);
 if(!jokers)return false;
 return jokers.every(j=>!POSITION_SENSITIVE_JOKERS.has(j.catalogId)&&value(j.edition)!=='polychrome');
}

function storesUnusedPlanet(initialState:GameStateV02,plan:PlanCandidate):boolean {
 if(!plan.actions.some(action=>action.type==='buy_consumable'))return false;
 const vouchers=value(plan.state.observed.outOfScope)?.vouchers;
 if(vouchers?.includes('v_observatory'))return false;
 const shop=value(initialState.observed.shop);
 if(!shop)return false;
 return plan.actions.some(action=>{
  if(action.type!=='buy_consumable')return false;
  const offer=shop.cardOffers.find(item=>item.offerId===action.offerId);
  return offer!==undefined&&Object.hasOwn(PLANET_HANDS,offer.catalogId);
 });
}

function collapseEquivalentPlans(initialState:GameStateV02,candidates:PlanCandidate[]):PlanCandidate[] {
 if(!candidates.length)return [];
 const baseline=candidates[0]!;
 const boardKey=(plan:PlanCandidate)=>{
  const {shop:_shop,money:_money,...observed}=plan.state.observed;
  const jokers=value(observed.jokers);
  const normalizedJokers=jokers&&isOrderInvariantRoster(plan.state)
   ?canonical([...jokers].map(({instanceId:_id,...rest})=>rest).sort((a,b)=>JSON.stringify(canonical(a)).localeCompare(JSON.stringify(canonical(b)))))
   :observed.jokers;
  const hasVagabond=jokers?.some(j=>j.catalogId==='vagabond')??false;
  const moneyValue=value(plan.state.observed.money);
  const vagabondBand=hasVagabond?(moneyValue!==undefined&&moneyValue<=4):false;
  return JSON.stringify(canonical([{...observed,jokers:normalizedJokers},plan.state.phase,plan.state.phaseData,plan.bossSale??null,vagabondBand]));
 };
 const bestByBoard=new Map<string,{plan:PlanCandidate;money:number}>();
 const baselineKey=boardKey(baseline),baselineMoney=value(baseline.state.observed.money)??Number.MIN_SAFE_INTEGER;
 bestByBoard.set(baselineKey,{plan:baseline,money:baselineMoney});
 const nonBaseline=new Map<string,{plan:PlanCandidate;money:number}>();
 for(const plan of candidates.slice(1)){
  if(storesUnusedPlanet(initialState,plan))continue;
  // A sequence buying a non-scoring, non-interest voucher (e.g. v_blank / v_magic_trick)
  // produces the exact same 1-round board with $10 less money and bloats the 10s simulation budget.
  if(plan.actions.some(action=>isNonSimVoucher(initialState,action)))continue;
  const key=boardKey(plan),money=value(plan.state.observed.money)??Number.MIN_SAFE_INTEGER;
  // Prune any non-baseline plan with the exact same board as baseline and <= money
  // (e.g., buy->sell round-trips that only lose money without triggering Campfire/Diet Cola/etc.).
  if(key===baselineKey&&money<=baselineMoney)continue;
  const current=nonBaseline.get(key);
  if(!current||money>current.money||(money===current.money&&plan.actions.length<current.plan.actions.length)){
   nonBaseline.set(key,{plan,money});
  }
 }
 const sorted=[...nonBaseline.values()].map(entry=>entry.plan)
  .sort((a,b)=>candidateSimulationPriority(a)-candidateSimulationPriority(b)||(value(b.state.observed.money)??0)-(value(a.state.observed.money)??0));
 return [baseline,...sorted];
}

function bestSearch(reveals:ShopReveal[],objective:ShopPlan|undefined):ShopRecommendation|null {
 const renewal=reveals.find(reveal=>reveal.kind==='reroll'&&reveal.conditional);
 if(!renewal||!objective||objective.need==='save'||renewal.price!==0&&objective.purchaseReserve===undefined)return null;
 return {kind:'reroll',reason:renewal.reason+' '+renewal.nextObservation};
}

/** Compare executable shop plans without saving their hypothetical results. */
export function assessRunWithShopPlans(state:GameState,estimate:EstimateRound=estimateBlindSurvival,timeBudgetMs=Infinity,objective?:ShopPlan):RunAssessment {
 if(state.schemaVersion!=='0.2'||state.phase!=='shop')return assessRun(state,estimate,timeBudgetMs);
 const started=performance.now(),hasTime=()=>performance.now()-started<timeBudgetMs;
 const report=enumerateShopSequences(state);
 const reveals=inspectShopReveals(state,objective?.purchaseReserve===undefined?{}:{minimumReserve:objective.purchaseReserve});
 const next=value(state.observed.nextBlind),recorded=value(state.observed.shop);
 const candidates=collapseEquivalentPlans(state,report.plans.flatMap(plan=>{
  const luchador=next?.kind==='boss'&&value(next.bossId)&&value(plan.state.observed.jokers)?.find(joker=>joker.catalogId==='luchador');
  return luchador?[plan,{...plan,bossSale:luchador.instanceId}]:[plan];
 }));
 const pending=new Set(report.blocked.filter(branch=>branch.status==='unknown').flatMap(branch=>branch.errors.map(error=>error.message)));
 if(!recorded||recorded.ignoredOtherOffers.length)pending.add('Completa el registro de las ofertas visibles.');
 for(const branch of report.observations.filter(option=>option.actions.length>1)){
  const step=branch.actions.map(action=>labelStep(state,action)).join(' → ');
  pending.add(step+': vuelve a comparar tras registrar '+(branch.reason==='pack_contents'?'el contenido del sobre':'las nuevas ofertas')+'.');
 }
 // Missing tray data belongs to the branch that would store/use owned items.
 // The independent hold, direct-use and other visible purchases still compare.
 const isUnknownStorage=(path:string)=>path==='$.observed.jokerContext.consumables'||path==='$.observed.jokerContext.consumableSlots';
 const storagePending=report.blocked.some(branch=>branch.actions.at(-1)?.type==='buy_consumable'&&branch.errors.some(error=>
  isUnknownStorage(error.path)&&error.code==='unknown_data'));
 let incomplete=report.truncated||!recorded||!!recorded.ignoredOtherOffers.length
  ||report.blocked.some(branch=>branch.status==='unknown'&&branch.errors.some(error=>
   !isUnknownStorage(error.path)||error.code!=='unknown_data'||
   (branch.actions.length>0&&branch.actions.at(-1)?.type!=='buy_consumable')));
 let evaluated:RatedPlan[]=[];
 let budgetExhausted=false;
 const baselinePlan=candidates[0]??{actions:[],state,balances:[]};
 for(const candidate of candidates.length?candidates:[baselinePlan]){
  if(evaluated.length&&!hasTime()){
   pending.add('Quedan planes sin simular dentro del tiempo de cálculo.');
   incomplete=true;
   if(candidateSimulationPriority(candidate)<=3)budgetExhausted=true;
   break;
  }
  const rating=ratePlan(candidate,estimate,32);
  if(typeof rating==='string'){pending.add(rating);incomplete=true;}
  else evaluated.push(rating);
  if(candidate===baselinePlan&&typeof rating==='string'){
   const fallbackShop=recommendVisibleShop(state,report.plans,reveals,objective);
   const fallbackLimitations=[...pending];
   if(fallbackShop.kind==='pack'&&fallbackShop.basis==='pool_ev'){
    fallbackLimitations.push('El contenido del sobre cerrado sigue siendo desconocido; la sugerencia se basa en probabilidades del catálogo base 1.0.1o.');
   }
   const shopComparison={plans:[],reveals,pending:fallbackLimitations,incomplete:true,threatLabel:null,preferred:null};
   const reason=rating.startsWith('Falta un resultado explícito')
    ?'Un efecto aleatorio del equipo aún queda fuera de la simulación.'
    :rating;
   return {diagnosis:{priority:null,reason,next:null,later:null,limitations:fallbackLimitations},
    shop:fallbackShop,shopComparison};
  }
 }
 if(evaluated.length<=4&&!report.truncated){
  for(const samples of [64,128] as const){
   const base=evaluated[0]!, [best,second]=[...evaluated].sort((a,b)=>rank(b,a));
   if(!best||!second||!hasTime()||!needsMore(best,second)&&!needsMore(best,base))break;
   const refined:RatedPlan[]=[];
   for(const item of evaluated){
    if(!hasTime())break;
    const next=ratePlan(item.candidate,estimate,samples);
    if(typeof next==='string')break;
    refined.push(next);
   }
   if(refined.length!==evaluated.length)break;
   evaluated=refined;
  }
 }
 const base=evaluated[0]!;
 const threat=nextThreat(state);
 if(threat&&stable(base.metrics)&&hasTime()){
  const threatCache=new Map<string,RoundRating|null>();
  for(const item of evaluated){
   if(!stable(item.metrics))continue;
   const tKey=threatScoringKey(item.candidate.state,threat);
   if(threatCache.has(tKey)){
    item.threat=threatCache.get(tKey)!;
    continue;
   }
   if(!hasTime()){
    pending.add('Quedan planes sin contrastar con la ciega posterior.');
    incomplete=true;
    budgetExhausted=true;
    break;
   }
   const ratedThreat=rateThreat(item,threat,estimate);
   threatCache.set(tKey,ratedThreat);
   item.threat=ratedThreat;
  }
  const peers=evaluated.filter(item=>stable(item.metrics));
  if(peers.some(item=>!item.threat)){
   pending.add('La ciega posterior no se pudo comparar para todos los planes con margen.');
   for(const item of peers)item.threat=null;
  }else pending.add('La ciega posterior usa el equipo de cada plan sin compras posteriores ni crecimiento futuro supuesto.');
 }
 if(report.truncated)pending.add('Hay secuencias legales fuera del límite de búsqueda.');
 const ranked=[...evaluated].sort((a,b)=>rankPlan(b,a)||a.candidate.actions.length-b.candidate.actions.length);
 const later=threat&&base.threat?{ante:threat.ante,kind:threat.kind,estimate:base.threat.metrics}:null;
 const comparisonIncomplete=incomplete||storagePending;
 const result=recommendedPlan(state,base,ranked,comparisonIncomplete,budgetExhausted,objective);
 const missing=incomplete?missingShopInput(state):null;
 if(result.shop.kind==='compare'&&missing)result.shop=missing;
 if(result.shop.kind==='plan'&&incomplete)result.shop.reason+=' '+(missing?.reason??'Quedan ofertas o efectos pendientes de registrar.');
 const freeBooster=freePack(state);
 const sellsAstronomer=result.shop.kind==='plan'&&!!result.selectedCandidate?.actions.some(action=>
  action.type==='sell'
  &&value(state.observed.jokers)?.find(joker=>joker.instanceId===action.instanceId)?.catalogId==='astronomer');
 if(freeBooster&&(result.shop.kind==='hold'||result.shop.kind==='compare'&&!missing||sellsAstronomer||result.shop.kind==='pack'&&!result.shop.free)){
  result.shop=freeBooster;
  result.preferred=null;
 }
 if((result.shop.kind==='hold'||(result.shop.kind==='compare'&&!missing))&&!freeBooster){
  const freeCard=freeShelfOffer(state);
  if(freeCard){
   result.shop=freeCard;
   result.preferred=null;
  }
 }
 if(result.shop.kind==='compare'&&!incomplete&&!survived(ranked[0]!.metrics)&&objective?.need!=='save'){
  const option=bestSearch(reveals,objective)??packEvShopChoice(state,packContextFromSimulation(base,objective))??conditionalPack(state,objective);
  if(option)result.shop=option;
 }
 if(result.shop.kind==='compare'&&!incomplete&&!stable(base.metrics)&&objective?.need!=='save'){
  const money=value(state.observed.money);
  const owned=value(state.observed.jokers)??[];
  const slots=value(state.observed.resources.jokerSlots);
  const hasSlot=slots===undefined||owned.length<slots;
  const reroll=reveals.find(r=>r.kind==='reroll'&&r.status==='affordable'&&r.price!==null);
  const canSearch=isFinalBossShop(state)?!ownsCashScalingJoker(state):hasSlot;
  if(canSearch&&money!==undefined&&reroll?.price!==null&&reroll!==undefined&&money>=reroll.price+6
   &&(objective?.purchaseReserve===undefined||money-reroll.price>=objective.purchaseReserve)){
   result.shop={
    kind:'reroll',
    reason:`Tu equipo aún no asegura la próxima ciega (${survived(base.metrics)} de ${base.metrics.samples}) y ninguna oferta visible resuelve el déficit: renueva por $${reroll.price} (quedan $${money-reroll.price}) buscando un refuerzo.`,
   };
  }
 }
 const limitations=[...pending];
 if(result.shop.kind==='pack'&&result.shop.basis==='pool_ev'){
  limitations.push('El contenido del sobre cerrado sigue siendo desconocido; la sugerencia se basa en probabilidades del catálogo base 1.0.1o.');
 }
 if(evaluated.some(item=>value(item.candidate.state.observed.jokers)?.some(joker=>joker.catalogId==='misprint')))
  limitations.push('Mala impresión se evaluó con tiradas simuladas de +0 a +'+MISPRINT_MAX_MULT+' Mult por mano.');
 if(reveals.some(item=>item.conditional))limitations.push('Renovar o abrir un sobre cambia las opciones. Los resultados de esa revelación quedan pendientes.');
 return {diagnosis:{...priority(state,base.metrics,later),next:base.metrics,later,limitations},
  shop:result.shop,shopComparison:{plans:ranked.map(item=>toShopPlan(state,item)),reveals,pending:limitations,incomplete:comparisonIncomplete,
   threatLabel:threat&&base.threat?'Ante '+threat.ante+' · '+(threat.kind==='boss'?'Jefe':threat.kind==='big'?'Ciega grande':'Ciega pequeña'):null,
   preferred:result.preferred}};
}

function proxyPriority(state:GameStateV02,baseProxy:PartialScoreProxyEstimate,regime:StrategicRegime):Pick<RunDiagnosis,'priority'|'reason'> {
 if(baseProxy.logScoreToNextBlind<0||regime==='survival'){
  return {priority:'survival',reason:'Con el equipo actual la puntuación estimada queda por debajo o justa para la próxima ciega.'};
 }
 if(baseProxy.logScoreToNextBlind<0.15){
  return {priority:'consistency',reason:'La próxima ciega queda justa según la estimación analítica del equipo actual.'};
 }
 if(baseProxy.logScoreToBoss<0.10){
  return {priority:'scaling',reason:'La próxima ciega parece accesible, pero el próximo jefe exige más escalado.'};
 }
 const reserve=effectiveInterestReserve(state),money=value(state.observed.money);
 if(money!==undefined&&(money<5||reserve!==null&&money<reserve)){
  return {priority:'economy',reason:'Hay margen estimado para ganar y conservar saldo para intereses.'};
 }
 return {priority:'optimization',reason:'Tu mesa actual mantiene margen estimado frente a la próxima ciega.'};
}

/** Active browser shop engine dispatcher. Defaults to the shared active `utility-b2-dev`
 * (`UTILITY_MODEL_B2_BT` + `features-b2-5` + `A2-2b`) profile via `shop-policy-profile.ts` while
 * preserving `utility-2.1-mc`, `utility-2.1-bt`, and `run-diagnosis-1.9` as explicit reproducible
 * rollbacks and honoring intentional browser bounds (time budget, manual objectives, and
 * unknown-deck fallback). Strictly read-only (H1/H2). */
export function assessRunWithActiveShopPolicy(
 state:GameState,
 estimate:EstimateRound=estimateBlindSurvival,
 timeBudgetMs=Infinity,
 objective?:ShopPlan,
 engine:ShopDiagnosisEngine=ACTIVE_SHOP_ENGINE,
):RunAssessment {
 if(engine==='legacy-1.9'||state.schemaVersion!=='0.2'||state.phase!=='shop'){
  return assessRunWithShopPlans(state,estimate,timeBudgetMs,objective);
 }
 const profile=resolveShopPolicyProfile({
  policy:engine,
  consumer:'browser',
  timeBudgetMs,
  hasManualObjective:Boolean(objective),
 });
 const isMc=profile.selectiveSimEngine==='fast-mc';
 const reveals=inspectShopReveals(state,objective?.purchaseReserve===undefined?{}:{minimumReserve:objective.purchaseReserve});
 const missing=missingShopInput(state);
 if(missing){
  const baseProxy=estimatePartialRunScore(state,{
   calibrated:profile.calibrated,
   ...(profile.strictObservedCounters?{strictObservedCounters:true}:{}),
   ...(profile.shop2B?{shop2B:true}:{}),
   ...(profile.b2Flags.nextBlindScenario?{nextBlindScenario:true}:{}),
  });
  const regime:StrategicRegime=baseProxy.logScoreToNextBlind<0?'survival':'growth';
  const limitations=[missing.reason];
  return {
   diagnosis:{...proxyPriority(state,baseProxy,regime),next:null,later:null,limitations},
   shop:missing,
   shopComparison:{plans:[],reveals,pending:limitations,incomplete:true,threatLabel:null,preferred:null},
   policyProfile:profile,
   regime,
  };
 }
 const shadow=assessShopWithSelectiveSim(
  state,
  buildSelectiveSimOptionsForProfile(profile,{
   timeBudgetMs,
   objective,
   estimate:estimate as SelectiveEstimateFn,
  }),
 );
 const simSummary=compactSelectiveSimTelemetry(shadow.selectiveSim,isMc?'fast-mc':'legacy');
 const limitations:string[]=[
  isMc
   ?(shadow.selectiveSim.simByActionId
    ?`Modelo estratégico ${profile.policyVersion} (${profile.phaseA.arm}) con simulación selectiva fast-mc (${shadow.selectiveSim.simulatedActionIds.length} opciones en ${shadow.selectiveSim.elapsedMs} ms).`
    :`Modelo estratégico ${profile.policyVersion} (${profile.phaseA.arm}, evaluación analítica calibrada H1/H2).`)
   :(shadow.selectiveSim.simByActionId
    ?`Modelo estratégico ${profile.policyVersion} con simulación selectiva (${shadow.selectiveSim.simulatedActionIds.length} opciones en ${shadow.selectiveSim.elapsedMs} ms).`
    :`Modelo estratégico ${profile.policyVersion} (evaluación analítica H1/H2).`),
 ];
 if(shadow.shop.kind==='pack'&&shadow.shop.basis==='pool_ev'){
  limitations.push('El contenido del sobre cerrado sigue siendo desconocido; la sugerencia se basa en probabilidades del catálogo base 1.0.1o.');
 }
 if(reveals.some(item=>item.conditional)){
  limitations.push('Renovar o abrir un sobre cambia las opciones. Los resultados de esa revelación quedan pendientes.');
 }
 return {
  diagnosis:{...proxyPriority(state,shadow.baseProxy,shadow.regime),next:null,later:null,limitations},
  shop:shadow.shop,
  shopComparison:{plans:[],reveals,pending:limitations,incomplete:false,threatLabel:null,preferred:null},
  policyProfile:profile,
  regime:shadow.regime,
  selectedActionKind:shadow.selectedAction.kind,
  selectiveSim:simSummary,
 };
}

/** The scoring cache is separate from the offer list. Preserve the original
 * facts in the key when they carry information about engine coverage. */
export function cachedRunEstimator():EstimateRound {
 const cache=new Map<string,Map<CacheSamples,BlindSurvivalEstimate>>();
 return ((state:GameStateV02,options:{sampling:'comparison';comparisonSamples:CacheSamples;enteringFromShop:boolean;bossSale?:string;deadlineMs?:number})=>{
  const {shop:_offers,...observed}=state.observed;
  const key=JSON.stringify(canonical([RUN_DIAGNOSIS_POLICY,state.rulesetId,state.schemaVersion,state.phase,observed,options.enteringFromShop,options.bossSale??null]));
  const series=cache.get(key)??new Map<CacheSamples,BlindSurvivalEstimate>();
  const saved=series.get(options.comparisonSamples);
  if(saved)return saved;
  // Each comparison batch starts with the same deterministic draws, so an
  // earlier batch is a valid prefix and does not need to be simulated again.
  const prefix=([128,64,32,16,8] as const).map(samples=>series.get(samples)).find(estimate=>estimate?.status==='estimated');
  const result=estimateBlindSurvival(state,options,prefix?.trials);
  // Never poison the cache with an early deadline timeout from bounded selective simulation.
  if(result.status==='estimated'||options.deadlineMs===undefined){
   series.set(options.comparisonSamples,result);
   cache.set(key,series);
   if(cache.size>24)cache.delete(cache.keys().next().value!);
  }
  return result;
 }) as EstimateRound;
}

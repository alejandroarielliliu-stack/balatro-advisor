import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {HAND_NAMES} from '../catalog/initial.js';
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
import {evaluateShopContext,recordedShopSnapshot} from './shop-context.js';
import type {ShopOption,ShopPlan} from './shop-context.js';

export const RUN_DIAGNOSIS_POLICY='run-diagnosis-1.3';
export type RunPriority='survival'|'consistency'|'economy'|'scaling'|'optimization';
type Samples=32|64|128;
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

type VisiblePurchaseKind='joker'|'voucher'|'playing_card'|'consumable';
export type ShopRecommendation=
 |{kind:'buy';offerKind:VisiblePurchaseKind;offerId:string;moneyAfter:number;reason:string}
 |{kind:'hold';reason:string}
 |{kind:'compare';title?:string;reason:string}
 |{kind:'pack';offerId:string;free?:boolean;reason:string}
 |{kind:'reroll';reason:string}
 |{kind:'plan';title:string;moneyAfter:number|null;partial:boolean;reason:string;visiblePurchase?:{offerId:string;kind:VisiblePurchaseKind}};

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
}

type EstimateRound=(state:GameStateV02,options:{sampling:'comparison';comparisonSamples:Samples;enteringFromShop:boolean;bossSale?:string})=>BlindSurvivalEstimate;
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
 const deltas=first.map((trial,index)=>trial.balanceAfter!-second[index]!.balanceAfter!);
 const difference=mean(deltas)??0;
 if(!difference)return false;
 const error=Math.sqrt(deltas.reduce((sum,delta)=>sum+(delta-difference)**2,0)/(deltas.length*(deltas.length-1)));
 return Math.abs(difference)<=2*error;
}

function rank(a:RoundRating,b:RoundRating):number {
 const x=a.metrics,y=b.metrics;
 const safety=safetyGap(x,y);
 if(safety)return safety;
 if(x.wins===x.samples&&y.wins===y.samples&&x.meanCashoutBalance!==null&&y.meanCashoutBalance!==null)
  return x.meanCashoutBalance-y.meanCashoutBalance||(value(a.candidate.state.observed.money)??0)-(value(b.candidate.state.observed.money)??0);
 if(survived(x)===0)return y.meanDeficit-x.meanDeficit;
 return (value(a.candidate.state.observed.money)??0)-(value(b.candidate.state.observed.money)??0);
}

const FREE_PACK_FAMILY_PRIORITY:Readonly<Record<string,number>>={celestial:0,arcana:1,buffoon:2,spectral:3,standard:4};
const FREE_PACK_SIZE_PRIORITY:Readonly<Record<string,number>>={mega:0,jumbo:1,normal:2};

/** Any legal $0 booster pack is strictly non-negative because it spends $0 and
 * can always be skipped for free (Celestial also never dilutes the deck). */
function freePack(state:GameStateV02):Extract<ShopRecommendation,{kind:'pack'}>|null {
 const shop=value(state.observed.shop);
 const mutation={expectedRevision:state.revision,updatedAt:state.updatedAt};
 const freeOffers=(shop?.packOffers??[]).flatMap((offer,index)=>{
  if(offer.price.status!=='known'||offer.price.value!==0)return [];
  const definition=BOOSTER_CATALOG.find(pack=>pack.id===offer.catalogId);
  if(!definition||!applyPackAction(state,{type:'buy_pack',offerId:offer.offerId},mutation).ok)return [];
  return [{offer,definition,index}];
 });
 if(!freeOffers.length)return null;
 freeOffers.sort((a,b)=>
  (FREE_PACK_FAMILY_PRIORITY[a.definition.family]??9)-(FREE_PACK_FAMILY_PRIORITY[b.definition.family]??9)
  ||(FREE_PACK_SIZE_PRIORITY[a.definition.size]??9)-(FREE_PACK_SIZE_PRIORITY[b.definition.size]??9)
  ||a.index-b.index
 );
 const {offer,definition}=freeOffers[0]!;
 const reason=definition.family==='celestial'
  ?'Cuesta $0 y nunca te perjudica: puedes subir una mano sin gastar ni alterar el mazo, u omitirlo gratis.'
  :'Cuesta $0 y no afecta tu saldo ni interés: puedes ver su contenido y omitirlo gratis si nada mejora tu equipo.';
 return {kind:'pack',offerId:offer.offerId,free:true,reason};
}

function conditionalPack(state:GameStateV02):ShopRecommendation|null {
 const shop=value(state.observed.shop);
 const mutation={expectedRevision:state.revision,updatedAt:state.updatedAt};
 for(const offer of shop?.packOffers??[]){
  const definition=BOOSTER_CATALOG.find(pack=>pack.id===offer.catalogId);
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
 const reason=survived(metrics)>survived(base)
  ?`Superas la próxima ciega en ${survived(metrics)} de ${metrics.samples} pruebas, frente a ${survived(base)} sin comprar.`
  :safetyGap(metrics,base)>0?'La compra da más margen para ganar la próxima ciega.'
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
type ShopFollowUp=Extract<ShopRecommendation,{kind:'compare'}>;
const jokerName=(id:string)=>ALL_JOKER_FACTS[id]?.name??id;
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

function preferFewerSalesAndMoreCash(a:RatedPlan,b:RatedPlan):number {
 return saleCount(a)-saleCount(b)
  ||(value(b.candidate.state.observed.money)??Number.MIN_SAFE_INTEGER)-(value(a.candidate.state.observed.money)??Number.MIN_SAFE_INTEGER)
  ||a.candidate.actions.length-b.candidate.actions.length;
}

function missingShopInput(state:GameStateV02):ShopFollowUp|null {
 const {money,jokers}=state.observed;
 if(money.status==='unknown')return {kind:'compare',title:'Actualiza el saldo',reason:'Registra el dinero que tienes para comparar qué puedes comprar.'};
 if(jokers.status==='unknown')return {kind:'compare',title:'Registra tus comodines',reason:'Confirma cuáles tienes o que sus espacios están vacíos.'};
 const shelf=value(state.observed.shop);
 if(!shelf||shelf.ignoredOtherOffers.length)return {kind:'compare',title:'Completa las ofertas',reason:'Añade las cartas, los vales y los sobres que ves en la tienda.'};
 const card=shelf.cardOffers.find(offer=>offer.price.status==='unknown');
 if(card&&card.kind!=='joker')return {kind:'compare',title:'Confirma el precio',reason:'Registra el precio visible de '+card.label+'.'};
 const voucher=shelf.voucherOffers?.find(offer=>offer.price.status==='unknown');
 const pack=shelf.packOffers?.find(offer=>offer.price.status==='unknown');
 const price=(card??voucher??pack)?.price;
 if(price?.status==='unknown'){
  const name=card?jokerName(card.catalogId):voucher?VOUCHER_CATALOG.find(item=>item.id===voucher.catalogId)?.name??'el vale'
   :BOOSTER_CATALOG.find(item=>item.id===pack?.catalogId)?.name??'el sobre';
  const reason=card&&(card.edition.status==='unknown'||card.stickers.status==='unknown')
   ?'Abre '+name+' y confirma su edición y pegatinas.'
   :'Falta calcular el precio de '+name+'. '+price.reason;
  return {kind:'compare',title:'Revisa el precio',reason};
 }
 return null;
}

function recommendedPlan(state:GameStateV02,base:RatedPlan,ranked:RatedPlan[],incomplete:boolean):{shop:ShopRecommendation;preferred:RankedShopPlan|null}{
 const [leader,other]=ranked;
 const compare=(title:string,reason:string):{shop:ShopRecommendation;preferred:null}=>({shop:{kind:'compare',title,reason},preferred:null});
 const hold=(reason:string):{shop:ShopRecommendation;preferred:RankedShopPlan}=>({
  shop:{kind:'hold',reason},preferred:toShopPlan(state,base),
 });
 if(!leader||!survived(leader.metrics))return compare(
  incomplete?'Espera antes de gastar':'Busca un refuerzo',
  'Los planes simulados quedan por debajo de la meta. Revisa las ofertas antes de gastar o salir.');
 const keepingIsClose=leader===base||comparablePlans(leader,base);
 if(keepingIsClose&&base.metrics.winsWithSpareHand>=base.metrics.samples*.75){
  const {winsWithSpareHand,samples}=base.metrics;
  return hold('Pasa a la siguiente ronda. Tu equipo ganó con manos de sobra en '+winsWithSpareHand+' de '+samples+' pruebas y las ofertas evaluadas no muestran una mejora clara.');
 }
 if(leader===base)return incomplete
  ?compare('Guarda el dinero por ahora','Conservar el saldo fue la mejor opción entre las simuladas.')
  :hold('Conserva el dinero. Ningún plan comparable mejora el margen y el saldo.');
 const close=keepingIsClose||!!other&&comparablePlans(leader,other);
 // With a fragile baseline, break close calls among viable upgrades. Avoid
 // selling existing effects first, then retain as much purchasing power as possible.
 const best=close
  ?ranked.filter(item=>item!==base&&survived(item.metrics)>0&&rankPlan(item,base)>0&&comparablePlans(leader,item)).sort(preferFewerSalesAndMoreCash)[0]??leader
  :leader;
 const before=base.metrics,after=best.metrics,preferred=toShopPlan(state,best);
 const reason=close
  ?(saleCount(best)?'Entre los refuerzos parejos, prioriza vender menos y guardar saldo. ':'Entre los refuerzos parejos, este deja más saldo sin vender. ')
    +'Pasas la ciega en '+survived(after)+' de '+after.samples+' pruebas, frente a '+survived(before)+' al conservar.'
  :survived(after)>survived(before)
  ?'Pasa la próxima ciega en '+survived(after)+' de '+after.samples+' pruebas, frente a '+survived(before)+' al conservar.'
  :safetyGap(after,before)>0?'Da más margen para superar la próxima ciega.'
  :best.threat&&base.threat&&safetyGap(best.threat.metrics,base.threat.metrics)>0?'El equipo proyectado tiene más margen frente a la ciega posterior.'
  :after.meanCashoutBalance!==null&&before.meanCashoutBalance!==null&&after.meanCashoutBalance>before.meanCashoutBalance?'Deja más dinero después del cobro simulado con margen comparable.'
  :'Conserva más saldo con una supervivencia comparable.';
 const first=best.candidate.actions[0];
 const purchaseKinds={buy:'joker',buy_voucher:'voucher',buy_playing_card:'playing_card',buy_consumable:'consumable',buy_use_consumable:'consumable'} as const;
 const purchaseKind=first&&Object.hasOwn(purchaseKinds,first.type)?purchaseKinds[first.type as keyof typeof purchaseKinds]:undefined;
 const visiblePurchase=!best.candidate.bossSale&&best.candidate.actions.length===1&&first&&purchaseKind&&'offerId' in first
  ?{offerId:first.offerId,kind:purchaseKind}:undefined;
 if(visiblePurchase&&!incomplete&&!close&&preferred.balance!==null&&visiblePurchase.kind!=='consumable'){
  return {shop:{kind:'buy',offerKind:visiblePurchase.kind,offerId:visiblePurchase.offerId,moneyAfter:preferred.balance,reason},preferred};
 }
 return {shop:{kind:'plan',title:preferred.steps.join(' → '),moneyAfter:preferred.balance,partial:incomplete||close,reason,
  ...(visiblePurchase?{visiblePurchase}:{})},preferred};
}

function collapseEquivalentPlans(candidates:PlanCandidate[]):PlanCandidate[] {
 const unique=new Map<string,PlanCandidate>();
 for(const plan of candidates){
  const {shop:_shop,...observed}=plan.state.observed;
  // The next round reads the current build, not the stock left on exit.
  // Keep ordered physical cards, effects, counters, balance and the sale.
  const key=JSON.stringify(canonical([observed,plan.state.phase,plan.state.phaseData,plan.bossSale??null]));
  const current=unique.get(key);
  if(!current||plan.actions.length<current.actions.length)unique.set(key,plan);
 }
 return [...unique.values()];
}

function bestSearch(reveals:ShopReveal[],objective:ShopPlan|undefined):ShopRecommendation|null {
 const renewal=reveals.find(reveal=>reveal.kind==='reroll'&&reveal.conditional);
 if(!renewal||!objective||objective.need==='save'||renewal.price!==0&&objective.purchaseReserve===undefined)return null;
 return {kind:'reroll',reason:renewal.reason+' '+renewal.nextObservation};
}

function availableDirectUses(state:GameStateV02,plans:ShopSequencePlan[],objective:ShopPlan|undefined){
 const shelf=value(state.observed.shop);
 return plans.flatMap(plan=>{
  const [action]=plan.actions,balance=plan.balances.at(-1);
  if(plan.actions.length!==1||action?.type!=='buy_use_consumable'||typeof balance!=='number')return [];
  if(objective?.purchaseReserve!==undefined&&balance<objective.purchaseReserve)return [];
  const offer=shelf?.cardOffers.find(item=>item.offerId===action.offerId),price=value(offer?.price);
  if(!offer||price===undefined)return [];
  return [{id:offer.offerId,title:offer.label,hand:PLANET_HANDS[offer.catalogId],price,balance}];
 });
}

/** Keep the purchase advice usable when the next blind can't be simulated. */
function recommendVisibleShop(state:GameStateV02,plans:ShopSequencePlan[],reveals:ShopReveal[],objective?:ShopPlan):ShopRecommendation {
 const missing=missingShopInput(state),shelf=value(state.observed.shop);
 if(objective?.need==='save')return freePack(state)??{kind:'hold',reason:'Pasa a la siguiente ronda y conserva el saldo para otra tienda.'};
 if(state.observed.money.status==='unknown'||state.observed.jokers.status==='unknown'||!shelf)
  return missing??{kind:'compare',title:'Completa las ofertas',reason:'Registra los artículos visibles para comparar la tienda.'};

 const money=state.observed.money.value,direct=availableDirectUses(state,plans,objective);
 // Immediate net income is measurable even when the boss or its effect is unknown.
 const income=direct.filter(offer=>offer.balance>money).sort((a,b)=>b.balance-a.balance);
 const bestIncome=income[0];
 if(objective?.need!=='score'&&bestIncome&&income[1]?.balance!==bestIncome.balance){
  return {kind:'plan',title:'Compra y usa '+bestIncome.title,moneyAfter:bestIncome.balance,partial:true,
   reason:`Pagas $${bestIncome.price} y ganas $${bestIncome.balance-money} netos al usarla directamente.`,
   visiblePurchase:{offerId:bestIncome.id,kind:'consumable'}};
 }

 const purchases=new Map(plans.flatMap(plan=>{
  const action=plan.actions[0],balance=plan.balances.at(-1);
  return plan.actions.length===1&&(action?.type==='buy'||action?.type==='buy_voucher')&&typeof balance==='number'?
   [[action.offerId,balance] as const]:[];
 }));
 const snapshot=recordedShopSnapshot(state,shelf.shopId);
 const {options,recommendation}=evaluateShopContext(state,snapshot,objective?{shopPlan:objective}:{});
 const acceptable=(option:ShopOption)=>purchases.has(option.id)&&option.price!==null
  &&(objective?.purchaseReserve===undefined||purchases.get(option.id)!>=objective.purchaseReserve)
  &&(option.kind==='voucher'||option.kind==='joker'&&snapshot.jokers.some(offer=>offer.offerId===option.id&&!offer.stickers.includes('rental'))
   &&!option.fit?.signals.some(signal=>signal.kind==='conflict'));
 const available=options.filter(acceptable);
 const preferred=recommendation.status==='conditional'&&recommendation.offerIds.length===1?
  available.find(option=>option.id===recommendation.offerIds[0]):undefined;
 const free=available.filter(option=>option.kind==='joker'&&option.price===0&&
  (option.fit?.readiness==='ready'||option.fit?.readiness==='potential'&&option.fit.axes.some(axis=>axis.key==='readiness'&&(axis.value??0)>=2)));
 const readyFree=free.filter(option=>option.fit?.readiness==='ready');
 const bestFree=free.length===1?free[0]:preferred&&free.includes(preferred)?preferred:readyFree.length===1?readyFree[0]:undefined;
 const selected=bestFree??preferred;
 if(selected&&(selected.kind==='joker'||selected.kind==='voucher')){
  const preparation=selected.fit?.signals.find(signal=>signal.id==='preparation')?.text;
  const benefit=preparation??recommendation.planReason;
  const price=selected.price===0?'Cuesta $0.':`Cuesta $${selected.price}.`;
  return {kind:'plan',title:'Compra '+selected.title,moneyAfter:purchases.get(selected.id)!,partial:true,
   reason:[price,benefit].filter(Boolean).join(' '),visiblePurchase:{offerId:selected.id,kind:selected.kind}};
 }
 if(free.length>1)return {kind:'compare',title:'Toma un comodín gratis',reason:'Puedes elegir '+free.map(option=>option.title).join(' o ')+' sin gastar. Elige el efecto que puedas activar con tu mano.'};
 if(missing)return missing;
 const freeBooster=freePack(state);
 if(freeBooster)return freeBooster;
 const freeReroll=reveals.find(reveal=>reveal.kind==='reroll'&&reveal.price===0&&reveal.conditional);
 if(freeReroll)return {kind:'reroll',reason:'Renueva por $0 y registra las cartas nuevas para volver a comparar.'};
 const planets=direct.filter(offer=>offer.hand!==undefined),planet=planets[0];
 if(objective?.need!=='economy'&&planets.length===1&&planet?.hand){
  return {kind:'hold',reason:`Guarda los $${money}. Si juegas ${HAND_NAMES[planet.hand]}, compra y usa ${planet.title} por $${planet.price}. Te quedan $${planet.balance}.`};
 }
 return {kind:'hold',reason:'Pasa a la siguiente ronda con tu saldo. Las compras visibles todavía no justifican gastar por su efecto y coste.'};
}

/** Compare executable shop plans without saving their hypothetical results. */
export function assessRunWithShopPlans(state:GameState,estimate:EstimateRound=estimateBlindSurvival,timeBudgetMs=Infinity,objective?:ShopPlan):RunAssessment {
 if(state.schemaVersion!=='0.2'||state.phase!=='shop')return assessRun(state,estimate,timeBudgetMs);
 const started=performance.now(),hasTime=()=>performance.now()-started<timeBudgetMs;
 const report=enumerateShopSequences(state);
 const reveals=inspectShopReveals(state,objective?.purchaseReserve===undefined?{}:{minimumReserve:objective.purchaseReserve});
 const next=value(state.observed.nextBlind),recorded=value(state.observed.shop);
 const candidates=collapseEquivalentPlans(report.plans.flatMap(plan=>{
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
 const baselinePlan=candidates[0]??{actions:[],state,balances:[]};
 for(const candidate of candidates.length?candidates:[baselinePlan]){
  if(evaluated.length&&!hasTime()){
   pending.add('Quedan planes sin simular dentro del tiempo de cálculo.');
   incomplete=true;
   break;
  }
  const rating=ratePlan(candidate,estimate,32);
  if(typeof rating==='string'){pending.add(rating);incomplete=true;}
  else evaluated.push(rating);
  if(candidate===baselinePlan&&typeof rating==='string'){
   const shopComparison={plans:[],reveals,pending:[...pending],incomplete:true,threatLabel:null,preferred:null};
   const reason=rating.startsWith('Falta un resultado explícito')
    ?'Un efecto aleatorio del equipo aún queda fuera de la simulación.'
    :rating;
   return {diagnosis:{priority:null,reason,next:null,later:null,limitations:[...pending]},
    shop:recommendVisibleShop(state,report.plans,reveals,objective),shopComparison};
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
  for(const item of evaluated){
   if(!stable(item.metrics))continue;
   if(!hasTime()){
    pending.add('Quedan planes sin contrastar con la ciega posterior.');
    incomplete=true;
    break;
   }
   item.threat=rateThreat(item,threat,estimate);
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
 const result=recommendedPlan(state,base,ranked,comparisonIncomplete);
 const missing=incomplete?missingShopInput(state):null;
 if(result.shop.kind==='compare'&&missing)result.shop=missing;
 if(result.shop.kind==='plan'&&incomplete)result.shop.reason+=' '+(missing?.reason??'Quedan ofertas o efectos pendientes de registrar.');
 const freeBooster=freePack(state);
 const planTitle=result.shop.kind==='plan'?result.shop.title:null;
 const sellsAstronomer=planTitle!==null&&ranked.some(plan=>
  planLabels(state,plan.candidate).join(' → ')===planTitle
  &&plan.candidate.actions.some(action=>action.type==='sell'
   &&value(state.observed.jokers)?.find(joker=>joker.instanceId===action.instanceId)?.catalogId==='astronomer'));
 if(freeBooster&&(result.shop.kind==='hold'||result.shop.kind==='compare'&&!missing||sellsAstronomer)){
  result.shop=freeBooster;
  result.preferred=null;
 }
 if(result.shop.kind==='compare'&&!incomplete&&!survived(ranked[0]!.metrics)){
  const option=bestSearch(reveals,objective)??conditionalPack(state);
  if(option)result.shop=option;
 }
 const limitations=[...pending];
 if(evaluated.some(item=>value(item.candidate.state.observed.jokers)?.some(joker=>joker.catalogId==='misprint')))
  limitations.push('Mala impresión se evaluó con tiradas simuladas de +0 a +'+MISPRINT_MAX_MULT+' Mult por mano.');
 if(reveals.some(item=>item.conditional))limitations.push('Renovar o abrir un sobre cambia las opciones. Los resultados de esa revelación quedan pendientes.');
 return {diagnosis:{...priority(state,base.metrics,later),next:base.metrics,later,limitations},
  shop:result.shop,shopComparison:{plans:ranked.map(item=>toShopPlan(state,item)),reveals,pending:limitations,incomplete:comparisonIncomplete,
   threatLabel:threat&&base.threat?'Ante '+threat.ante+' · '+(threat.kind==='boss'?'Jefe':threat.kind==='big'?'Ciega grande':'Ciega pequeña'):null,
   preferred:result.preferred}};
}

/** The scoring cache is separate from the offer list. Preserve the original
 * facts in the key when they carry information about engine coverage. */
export function cachedRunEstimator():EstimateRound {
 const cache=new Map<string,Map<Samples,BlindSurvivalEstimate>>();
 return (state,options)=>{
  const {shop:_offers,...observed}=state.observed;
  const key=JSON.stringify(canonical([RUN_DIAGNOSIS_POLICY,state.rulesetId,state.schemaVersion,state.phase,observed,options.enteringFromShop,options.bossSale??null]));
  const series=cache.get(key)??new Map<Samples,BlindSurvivalEstimate>();
  const saved=series.get(options.comparisonSamples);
  if(saved)return saved;
  // Each comparison batch starts with the same deterministic draws, so an
  // earlier batch is a valid prefix and does not need to be simulated again.
  const prefix=([128,64,32] as const).map(samples=>series.get(samples)).find(estimate=>estimate?.status==='estimated');
  const result=estimateBlindSurvival(state,options,prefix?.trials);
  series.set(options.comparisonSamples,result);
  cache.set(key,series);
  if(cache.size>24)cache.delete(cache.keys().next().value!);
  return result;
 };
}

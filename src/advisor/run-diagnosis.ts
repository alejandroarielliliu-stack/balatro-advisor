import {blindRequirement} from '../catalog/blinds.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {HAND_NAMES} from '../catalog/initial.js';
import {RENTAL_ROUND_COST,stakeDefinition} from '../catalog/stakes.js';
import {nextBlindAfter} from '../run/progress.js';
import {valueFact} from '../rules/core.js';
import {creditLimit} from '../rules/economic-jokers.js';
import {GOLDEN_ROUND_INCOME} from '../rules/economy.js';
import {applyPackAction} from '../rules/pack-shop.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {applyShopAction,shopPurchaseInstanceId} from '../rules/shop.js';
import {selectionScenarioState} from '../rules/tags.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import {currentDeckCards} from '../state/deck-material.js';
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
import {evaluateShopContext,recordedShopSnapshot} from './shop-context.js';
import type {ShopOption,ShopPlan} from './shop-context.js';
import {FIT_PROFILES} from './fit-profiles.js';
import {QUICK_SHOP_POLICY} from './quick-shop-policy.js';
import {inferPrimaryHand} from './skip-tag-strategy.js';

export const RUN_DIAGNOSIS_POLICY='run-diagnosis-1.8';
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
 |{kind:'pack';offerId:string;free?:boolean;basis?:'free'|'pool_ev';reason:string}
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

const ECON_JOKERS:ReadonlySet<string>=new Set(['golden_joker','cloud_9','rocket','to_the_moon']);
const ECON_VOUCHERS:ReadonlySet<string>=new Set(['v_seed_money','v_money_tree']);
const PERSISTENT_RESOURCE_VOUCHERS:ReadonlySet<string>=new Set([
 'v_paint_brush','v_palette','v_grabber','v_nacho_tong','v_wasteful','v_recyclomancy'
]);
const SURPLUS_SCALING_VOUCHERS:ReadonlySet<string>=new Set([
 'v_reroll_surplus','v_reroll_glut','v_overstock_norm','v_overstock_plus',
 'v_clearance_sale','v_liquidation','v_telescope'
]);
const SIM_IMPACT_VOUCHERS:ReadonlySet<string>=new Set([
 ...PERSISTENT_RESOURCE_VOUCHERS,...ECON_VOUCHERS,'v_antimatter','v_observatory'
]);
const FREE_OFFER_AVOID_JOKERS:ReadonlySet<string>=new Set(['stencil']);
const TIER3_XMULT_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard','card_sharp',
 'ramen','photograph','steel_joker','drivers_license','campfire','baseball','canio','yorick','triboulet',
 'baron','bloodstone','ancient','idol','lucky_cat','vampire','glass','hit_the_road','obelisk',
 'throwback','acrobat','duo','trio','family','order','tribe'
]);
const LATE_UPGRADE_XMULT_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard','card_sharp',
 'ramen','baseball','triboulet','canio','yorick'
]);
const SCALING_MULT_JOKERS:ReadonlySet<string>=new Set([
 'supernova','fortune_teller','red_card','green_joker','ride_the_bus','spare_trousers','flash'
]);
const TIER2_SCALING_JOKERS:ReadonlySet<string>=new Set([
 'supernova','fortune_teller','red_card','green_joker','ride_the_bus','spare_trousers',
 'flash','square','runner','wee','castle','blue_joker','bull','bootstraps','swashbuckler',
 'ceremonial','erosion','stone'
]);
const TIER0_UTILITY_JOKERS:ReadonlySet<string>=new Set([
 'juggler','pareidolia','riff_raff','todo_list','chaos','hallucination','space',
 'credit_card','drunkard','troubadour','splash','four_fingers','shortcut','smeared',
 'faceless','business','mail','reserved_parking','delayed_grat','egg','gift',
 'diet_cola','luchador','mr_bones','sixth_sense','seance','superposition','vagabond',
 'cartomancer','astronomer','burglar','dna','turtle_bean','merry_andy'
]);

function isFinalBossShop(state:GameStateV02):boolean {
 const next=value(state.observed.nextBlind);
 return next?.ante===8&&next.kind==='boss';
}

function ownsCashScalingJoker(state:GameStateV02):boolean {
 return (value(state.observed.jokers)??[]).some(j=>CASH_SCALING_JOKERS.has(j.catalogId));
}

function shopAnte(state:GameStateV02):number|null {
 const origin=state.phase==='shop'?value(state.phaseData.origin):undefined;
 return origin?.ante??value(state.observed.nextBlind)?.ante??value(state.observed.lastCleared)?.ante??null;
}

function hasMultOrXMultJoker(owned:readonly {catalogId:string}[]):boolean {
 return owned.some(j=>{
  if(TIER3_XMULT_JOKERS.has(j.catalogId)||SCALING_MULT_JOKERS.has(j.catalogId))return true;
  const artId=ALL_JOKER_FACTS[j.catalogId]?.artId;
  const profile=artId?FIT_PROFILES[artId]:undefined;
  return profile?.roles.some(role=>role==='mult'||role==='xmult')??false;
 });
}

function jokerFallbackTier(catalogId:string,state:GameStateV02,ante:number|null):number {
 if(catalogId==='stencil'){
  const owned=value(state.observed.jokers),slots=value(state.observed.resources.jokerSlots);
  if(owned&&slots!==undefined&&owned.length>=slots)return 0;
  return 2;
 }
 if(TIER3_XMULT_JOKERS.has(catalogId))return 3;
 if(TIER2_SCALING_JOKERS.has(catalogId))return 2;
 if(ECON_JOKERS.has(catalogId))return isFinalBossShop(state)?0:1;
 if(TIER0_UTILITY_JOKERS.has(catalogId))return 0;
 // Temporary decaying jokers (Popcorn/Ice Cream/Seltzer) drop to tier 0 by Ante 4+.
 if((catalogId==='popcorn'||catalogId==='ice_cream'||catalogId==='selzer')&&ante!==null&&ante>=4)return 0;
 return 1;
}

function effectiveInterestReserve(state:GameStateV02):number|null {
 if(isFinalBossShop(state)&&!ownsCashScalingJoker(state))return 0;
 const deck=deckDefinition(value(state.observed.deckId)??'');
 const ownedVouchers=value(state.observed.outOfScope)?.vouchers;
 return deck?.income.interest&&ownedVouchers?5*interestCap(ownedVouchers):null;
}

function interestLost(state:GameStateV02,before:number,after:number):number {
 if(isFinalBossShop(state)&&!ownsCashScalingJoker(state))return 0;
 const deck=deckDefinition(value(state.observed.deckId)??'');
 const ownedVouchers=value(state.observed.outOfScope)?.vouchers;
 if(!deck?.income.interest||!ownedVouchers)return 0;
 const cap=interestCap(ownedVouchers);
 const b=Math.min(cap,Math.max(0,Math.floor(before/5)));
 const a=Math.min(cap,Math.max(0,Math.floor(after/5)));
 return Math.max(0,b-a);
}

function observedPrimaryHand(state:GameStateV02):keyof typeof HAND_NAMES|null {
 const fromDeck=inferPrimaryHand(state);
 if(fromDeck)return fromDeck;
 const bases=value(state.observed.handBases);
 const counts=value(state.observed.jokerContext)?.handCounts;
 const hands=Object.keys(HAND_NAMES) as Array<keyof typeof HAND_NAMES>;
 const ranked=hands.map(hand=>{
  const entry=bases&&'values' in bases?(bases.values as Record<string,Fact<{level:number}>|undefined>)[hand]:undefined;
  const level=value(entry)?.level??1;
  const played=value(counts?.[hand])??0;
  return {hand,level,played};
 }).sort((a,b)=>(b.level-a.level)||(b.played-a.played));
 const top=ranked[0],second=ranked[1];
 if(!top)return null;
 if(top.level>=2&&(!second||top.level>second.level))return top.hand;
 const byPlayed=[...ranked].sort((a,b)=>(b.played-a.played)||(b.level-a.level));
 const pTop=byPlayed[0],pSecond=byPlayed[1];
 if(pTop&&pTop.played>=4&&(!pSecond||pTop.played>=pSecond.played+2))return pTop.hand;
 return null;
}

const CASH_SCALING_JOKERS:ReadonlySet<string>=new Set(['bull','bootstraps']);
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

function freeShelfOffer(state:GameStateV02,available?:ShopOption[],purchases?:Map<string,number>):ShopRecommendation|null {
 const shelf=value(state.observed.shop);
 const money=value(state.observed.money);
 const owned=value(state.observed.jokers);
 const slots=value(state.observed.resources.jokerSlots);
 if(!shelf||money===undefined||!owned)return null;
 // 1. $0 direct-use Planet (strictly free permanent hand upgrade, zero slot cost).
 for(const offer of shelf.cardOffers){
  if(offer.kind==='joker')continue;
  const hand=PLANET_HANDS[offer.catalogId];
  if(!hand||value(offer.price)!==0)continue;
  return {
   kind:'plan',
   title:'Compra y usa '+offer.label,
   moneyAfter:money,
   partial:true,
   reason:`Cuesta $0 y mejora permanentemente ${HAND_NAMES[hand]} sin ocupar ranura ni gastar saldo.`,
   visiblePurchase:{offerId:offer.offerId,kind:'consumable'},
  };
 }
 // 2. $0 non-rental, non-eternal Joker into a free slot (strictly free scoring + sell value).
 const hasSlot=slots===undefined||owned.length<slots;
 if(!hasSlot)return null;
 const mutation={expectedRevision:state.revision,updatedAt:state.updatedAt};
 const freeJokers:Array<{offerId:string;title:string;rank:number}>=[];
 for(const offer of shelf.cardOffers){
  if(offer.kind!=='joker'||value(offer.price)!==0)continue;
  if(FREE_OFFER_AVOID_JOKERS.has(offer.catalogId))continue;
  const stickers=value(offer.stickers);
  if(!stickers||stickers.includes('rental')||stickers.includes('eternal'))continue;
  const legal=purchases
   ?purchases.has(offer.offerId)
   :applyShopAction(state,{type:'buy',offerId:offer.offerId,instanceId:shopPurchaseInstanceId(offer.offerId,owned)},mutation).ok;
  if(!legal)continue;
  const opt=available?.find(o=>o.id===offer.offerId);
  if(opt?.fit?.signals.some(s=>s.kind==='conflict'))continue;
  const readinessRank=opt?.fit?.readiness==='ready'?3:opt?.fit?.readiness==='potential'?2:1;
  freeJokers.push({offerId:offer.offerId,title:opt?.title??jokerName(offer.catalogId),rank:readinessRank*100+(opt?.fit?.score??0)});
 }
 if(!freeJokers.length)return null;
 freeJokers.sort((a,b)=>b.rank-a.rank);
 const pick=freeJokers[0]!;
 return {
  kind:'plan',
  title:'Compra '+pick.title,
  moneyAfter:money,
  partial:true,
  reason:`Cuesta $0 con espacio libre en el equipo: aporta efecto o valor de venta sin riesgo ni pérdida de interés.`,
  visiblePurchase:{offerId:pick.offerId,kind:'joker'},
 };
}

const UNIVERSAL_CORE_XMULT_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard','card_sharp',
 'ramen','photograph','baseball','steel_joker','drivers_license','throwback','acrobat','duo',
 'triboulet','canio','yorick'
]);
function isUniversalCoreXMult(catalogId:string,balanceAfter:number):boolean {
 return UNIVERSAL_CORE_XMULT_JOKERS.has(catalogId)||(catalogId==='campfire'&&balanceAfter>=20);
}

const STENCIL_LAST_SLOT_OVERRIDE_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','cavendish','hologram','constellation','triboulet','canio','yorick'
]);

function telescopeAlignedWithBuild(state:GameStateV02):boolean {
 const counts=value(state.observed.jokerContext)?.handCounts;
 const bases=value(state.observed.handBases);
 if(!counts)return true;
 const hands=Object.keys(HAND_NAMES) as Array<keyof typeof HAND_NAMES>;
 const levelOf=(hand:keyof typeof HAND_NAMES)=>{
  const entry=bases&&'values' in bases?(bases.values as Record<string,Fact<{level:number}>|undefined>)[hand]:undefined;
  return value(entry)?.level??1;
 };
 let maxPlayed=0,maxLevel=1;
 let mostPlayed:Array<keyof typeof HAND_NAMES>=[];
 for(const hand of hands){
  const lv=levelOf(hand);
  if(lv>maxLevel)maxLevel=lv;
  const played=value(counts[hand])??0;
  if(played>maxPlayed){maxPlayed=played;mostPlayed=[hand];}
  else if(played>0&&played===maxPlayed){mostPlayed.push(hand);}
 }
 if(maxPlayed===0||maxLevel<=1)return true;
 return mostPlayed.some(hand=>levelOf(hand)>=maxLevel);
}

function findCoreShelfJoker(
 state:GameStateV02,
 options:ShopOption[],
 purchases:Map<string,number>,
 interestReserve:number|null,
 objective?:ShopPlan
):ShopRecommendation|null {
 if(objective?.need==='save')return null;
 const shelf=value(state.observed.shop);
 const owned=value(state.observed.jokers)??[];
 const slots=value(state.observed.resources.jokerSlots);
 if(!shelf||(slots!==undefined&&owned.length>=slots))return null;
 const money=value(state.observed.money);
 if(money===undefined)return null;
 const ante=shopAnte(state);
 const finalBoss=isFinalBossShop(state)&&!ownsCashScalingJoker(state);
 const primaryHand=observedPrimaryHand(state);
 const primaryPlayed=primaryHand?value(value(state.observed.jokerContext)?.handCounts?.[primaryHand])??0:0;
 const tarotsUsed=value(value(state.observed.jokerContext)?.tarotsUsed)??0;
 const ownsStencil=owned.some(j=>j.catalogId==='stencil');
 const fillsLastStencilSlot=ownsStencil&&slots!==undefined&&slots-owned.length===1;
 const ranked:Array<{option:ShopOption;catalogId:string;balanceAfter:number;priority:number}>=[];
 for(const option of options){
  if(option.kind!=='joker'||option.price===null||!purchases.has(option.id))continue;
  // Core xMult jokers (e.g. Photograph, Blackboard) are still worth buying when owning Bull/Bootstraps.
  if(option.fit?.signals.some(s=>s.kind==='conflict'&&s.id!=='spending-money-scalers'))continue;
  const offer=shelf.cardOffers.find(c=>c.offerId===option.id);
  if(!offer||offer.kind!=='joker'||value(offer.stickers)?.includes('rental'))continue;
  // Filling the final open slot drops Joker Stencil from X2 -> X1 (-50% Mult); only override for
  // unconditional/permanent >=X2 scaling cores (never Campfire/conditional xMults).
  if(fillsLastStencilSlot&&!STENCIL_LAST_SLOT_OVERRIDE_JOKERS.has(offer.catalogId))continue;
  const balanceAfter=purchases.get(option.id);
  if(balanceAfter===undefined||balanceAfter<0)continue;
  if(objective?.purchaseReserve!==undefined&&balanceAfter<objective.purchaseReserve)continue;
  const isCoreXMult=isUniversalCoreXMult(offer.catalogId,balanceAfter)
   ||(offer.catalogId==='supernova'&&primaryPlayed>=8)
   ||(offer.catalogId==='fortune_teller'&&tarotsUsed>=8);
  if(!isCoreXMult)continue;
  const loss=interestLost(state,money,balanceAfter);
  const fitsBudget=finalBoss||(interestReserve!==null&&balanceAfter>=interestReserve)
   ||(ante!==null&&ante<=2&&balanceAfter>=10&&loss<=1)
   ||(balanceAfter>=15&&loss<=1)
   ||(loss===0);
  if(!fitsBudget)continue;
  const prio=(LATE_UPGRADE_XMULT_JOKERS.has(offer.catalogId)?100:80)+(option.fit?.score??0)-option.price;
  ranked.push({option,catalogId:offer.catalogId,balanceAfter,priority:prio});
 }
 if(!ranked.length)return null;
 ranked.sort((a,b)=>b.priority-a.priority);
 const best=ranked[0]!;
 return {
  kind:'plan',
  title:'Compra '+best.option.title,
  moneyAfter:best.balanceAfter,
  partial:true,
  reason:`Comodín núcleo de escalado/xMult (${best.option.title}, $${best.option.price}; quedan $${best.balanceAfter}) con espacio libre en el equipo.`,
  visiblePurchase:{offerId:best.option.id,kind:'joker'},
 };
}

function findFallbackJokerSwap(
 state:GameStateV02,
 _plans:ShopSequencePlan[],
 options:ShopOption[],
 interestReserve:number|null,
 objective?:ShopPlan
):ShopRecommendation|null {
 if(objective?.need==='save')return null;
 const shelf=value(state.observed.shop);
 const owned=value(state.observed.jokers);
 const slots=value(state.observed.resources.jokerSlots);
 const money=value(state.observed.money);
 const ante=shopAnte(state);
 if(!shelf||!owned||slots===undefined||owned.length<slots||money===undefined||(ante!==null&&ante<2))return null;
 const finalBoss=isFinalBossShop(state)&&!ownsCashScalingJoker(state);
 const primaryHand=observedPrimaryHand(state);
 const primaryPlayed=primaryHand?value(value(state.observed.jokerContext)?.handCounts?.[primaryHand])??0:0;
 const tarotsUsed=value(value(state.observed.jokerContext)?.tarotsUsed)??0;
 const optionById=new Map(options.map(o=>[o.id,o]));
 const mutation={expectedRevision:state.revision,updatedAt:state.updatedAt};
 let bestSwap:{soldName:string;boughtName:string;balanceAfter:number;gain:number;price:number}|null=null;
 // Evaluate all legal owned x shelf joker pairs directly so sequence-enumeration truncation never biases toward jokers[0].
 for(const sold of owned){
  if(value(sold.stickers)?.includes('eternal')||value(sold.edition)==='negative')continue;
  const sellCash=value(sold.sellValue);
  if(sellCash===undefined)continue;
  const sellRes=applyShopAction(state,{type:'sell',instanceId:sold.instanceId},mutation);
  const onlyPriceGap=!sellRes.ok&&sellRes.errors.every(e=>e.code==='unsupported_price'||e.path.includes('extraSell'));
  if(!sellRes.ok&&!onlyPriceGap)continue;
  const afterSell=sellRes.ok&&sellRes.value.state.schemaVersion==='0.2'?sellRes.value.state:null;
  const afterOwned=afterSell?(value(afterSell.observed.jokers)??[]):owned.filter(j=>j.instanceId!==sold.instanceId);
  const soldTier=jokerFallbackTier(sold.catalogId,state,ante);
  for(const boughtOffer of shelf.cardOffers){
   if(boughtOffer.kind!=='joker')continue;
   if(value(boughtOffer.stickers)?.includes('rental'))continue;
   if(afterOwned.some(j=>j.catalogId===boughtOffer.catalogId))continue;
   const opt=optionById.get(boughtOffer.offerId);
   if(opt?.fit?.signals.some(s=>s.kind==='conflict'&&s.id!=='spending-money-scalers'))continue;
   const price=value(boughtOffer.price);
   if(price===undefined)continue;
   let balanceAfter:number|undefined;
   if(afterSell){
    const buyRes=applyShopAction(afterSell,{type:'buy',offerId:boughtOffer.offerId,instanceId:shopPurchaseInstanceId(boughtOffer.offerId,afterOwned)},{expectedRevision:afterSell.revision,updatedAt:afterSell.updatedAt});
    if(!buyRes.ok||buyRes.value.state.schemaVersion!=='0.2')continue;
    balanceAfter=value(buyRes.value.state.observed.money);
   }else{
    balanceAfter=money+sellCash-price;
   }
   if(typeof balanceAfter!=='number'||balanceAfter<0)continue;
   if(objective?.purchaseReserve!==undefined&&balanceAfter<objective.purchaseReserve)continue;
   const boughtTier=jokerFallbackTier(boughtOffer.catalogId,state,ante);
   // Keep 2-step sell->buy swaps strictly time-consistent with findCoreShelfJoker so step 2 never abandons the buy.
   const coreUpgrade=isUniversalCoreXMult(boughtOffer.catalogId,balanceAfter);
   const strongScalingBuy=boughtTier===2&&((boughtOffer.catalogId==='supernova'&&primaryPlayed>=10)
    ||(boughtOffer.catalogId==='fortune_teller'&&tarotsUsed>=8));
   const qualifies=(coreUpgrade&&soldTier<=1)
    ||(coreUpgrade&&soldTier===2&&ante!==null&&ante>=7&&LATE_UPGRADE_XMULT_JOKERS.has(boughtOffer.catalogId))
    ||(strongScalingBuy&&soldTier===0);
   if(!qualifies)continue;
   const loss=interestLost(state,money,balanceAfter);
   const fitsBudget=finalBoss||(interestReserve!==null&&balanceAfter>=interestReserve)
    ||(loss===0)||(ante!==null&&ante>=7&&balanceAfter>=15);
   if(!fitsBudget)continue;
   const sellBonus=soldTier===0?Math.min(12,sellCash):-sellCash;
   const gain=(boughtTier-soldTier)*100+(LATE_UPGRADE_XMULT_JOKERS.has(boughtOffer.catalogId)?25:0)+(opt?.fit?.score??0)-(soldTier*10)+sellBonus-price;
   if(!bestSwap||gain>bestSwap.gain){
    bestSwap={soldName:jokerName(sold.catalogId),boughtName:jokerName(boughtOffer.catalogId),balanceAfter,gain,price};
   }
  }
 }
 if(!bestSwap)return null;
 return {
  kind:'plan',
  title:`Vende ${bestSwap.soldName} → Compra ${bestSwap.boughtName}`,
  moneyAfter:bestSwap.balanceAfter,
  partial:true,
  reason:`Con las ranuras llenas, sustituir ${bestSwap.soldName} por ${bestSwap.boughtName} ($${bestSwap.price}; quedan $${bestSwap.balanceAfter}) mejora claramente el escalado del equipo.`,
 };
}

function findDirectPlanetPurchase(
 state:GameStateV02,
 direct:ReturnType<typeof availableDirectUses>,
 interestReserve:number|null,
 objective?:ShopPlan
):ShopRecommendation|null {
 if(objective?.need==='economy'||objective?.need==='save')return null;
 const money=value(state.observed.money);
 const shelf=value(state.observed.shop);
 if(money===undefined||!shelf)return null;
 const minReserve=objective?.purchaseReserve??0;
 const byId=new Map<string,{id:string;title:string;hand:keyof typeof HAND_NAMES;price:number;balance:number}>();
 for(const item of direct){
  if(item.hand!==undefined)byId.set(item.id,{id:item.id,title:item.title,hand:item.hand,price:item.price,balance:item.balance});
 }
 // Also inspect visible shelf Planet offers directly so unknown scaling counters (e.g. Constellation x100)
 // never hide an affordable direct Planet purchase.
 for(const offer of shelf.cardOffers){
  if(byId.has(offer.offerId)||offer.kind==='joker')continue;
  const hand=PLANET_HANDS[offer.catalogId];
  const price=value(offer.price);
  if(!hand||price===undefined)continue;
  const bal=money-price;
  if(bal<0||bal<minReserve)continue;
  byId.set(offer.offerId,{id:offer.offerId,title:offer.label,hand,price,balance:bal});
 }
 const planets=[...byId.values()];
 if(!planets.length)return null;
 const owned=value(state.observed.jokers)??[];
 const hasConstellation=owned.some(j=>j.catalogId==='constellation');
 const primaryHand=observedPrimaryHand(state);
 const ante=shopAnte(state);
 const finalBoss=isFinalBossShop(state)&&!ownsCashScalingJoker(state);

 if(hasConstellation){
  const sorted=[...planets].sort((a,b)=>
   (Number(b.hand===primaryHand)-Number(a.hand===primaryHand))||a.price-b.price);
  const pick=sorted.find(p=>{
   const loss=interestLost(state,money,p.balance);
   return finalBoss||(interestReserve!==null&&p.balance>=interestReserve)||(loss===0)||(money>=15&&p.price<=3&&loss<=1);
  });
  if(pick){
   return {
    kind:'plan',
    title:'Compra y usa '+pick.title,
    moneyAfter:pick.balance,
    partial:true,
    reason:`Constelación suma +0,1x Mult permanente al usar ${pick.title} ($${pick.price}; quedan $${pick.balance}).`,
    visiblePurchase:{offerId:pick.id,kind:'consumable'},
   };
  }
 }

 if(primaryHand){
  const primaryPlayed=value(value(state.observed.jokerContext)?.handCounts?.[primaryHand])??0;
  const handBases=value(state.observed.handBases);
  const handEntry=handBases&&'values' in handBases?(handBases.values as Record<string,Fact<{level:number}>|undefined>)[primaryHand]:undefined;
  const primaryLevel=value(handEntry)?.level??1;
  const committed=(primaryPlayed>=4||primaryLevel>=2)&&!(ante===1&&owned.length===0);
  if(committed){
   const match=planets.find(p=>p.hand===primaryHand);
   if(match){
    const loss=interestLost(state,money,match.balance);
    const affordable=finalBoss||(interestReserve!==null&&match.balance>=interestReserve)
     ||(loss===0)||(ante!==null&&ante>=2&&money>=15&&match.price<=4&&loss<=1);
    if(affordable){
     return {
      kind:'plan',
      title:'Compra y usa '+match.title,
      moneyAfter:match.balance,
      partial:true,
      reason:`${match.title} mejora tu mano principal (${HAND_NAMES[primaryHand]}) por $${match.price} (quedan $${match.balance}).`,
      visiblePurchase:{offerId:match.id,kind:'consumable'},
     };
    }
   }
  }
 }else if(!(ante===1&&owned.length===0)){
  // When two or more hands tie for the highest upgraded level (e.g. Pair L3 & Two Pair L3),
  // still buy a cheap matching Planet if it costs zero interest above the cap.
  const handBases=value(state.observed.handBases);
  const handCounts=value(state.observed.jokerContext)?.handCounts;
  if(handBases&&'values' in handBases){
   const levelOf=(h:keyof typeof HAND_NAMES)=>value((handBases.values as Record<string,Fact<{level:number}>|undefined>)[h])?.level??1;
   const maxLevel=Math.max(1,...(Object.keys(HAND_NAMES) as Array<keyof typeof HAND_NAMES>).map(levelOf));
   if(maxLevel>=2){
    const tiedMatches=planets
     .filter(p=>levelOf(p.hand)===maxLevel&&interestLost(state,money,p.balance)===0
      &&(finalBoss||(interestReserve!==null&&p.balance>=interestReserve)))
     .sort((a,b)=>(value(handCounts?.[b.hand])??0)-(value(handCounts?.[a.hand])??0)||a.price-b.price);
    const pick=tiedMatches[0];
    if(pick){
     return {
      kind:'plan',
      title:'Compra y usa '+pick.title,
      moneyAfter:pick.balance,
      partial:true,
      reason:`${pick.title} sube ${HAND_NAMES[pick.hand]} (ya en nivel ${maxLevel}) por $${pick.price} sin perder interés (quedan $${pick.balance}).`,
      visiblePurchase:{offerId:pick.id,kind:'consumable'},
     };
    }
   }
  }
 }
 return null;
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

/** Deterministic multi-round cash projection (0 unused hands in projected rounds, stopping before Ante 8 Boss win).
 * Never invents unknown deck cards, Rocket counters or perishable remaining rounds. */
export function projectEconomicHorizon(state:GameStateV02,startBalance:number,totalRounds:number,startAfterCurrent:boolean):number|null {
 const blind=value(state.observed.nextBlind),deckId=value(state.observed.deckId),stakeId=value(state.observed.stakeId);
 const deck=deckDefinition(deckId??''),stake=stakeDefinition(stakeId??'');
 const vouchers=value(state.observed.outOfScope)?.vouchers,jokers=value(state.observed.jokers);
 if(!blind||!deckId||!stakeId||!deck||!stake||!vouchers||!jokers)return null;
 const cards=jokers.some(j=>j.catalogId==='cloud_9')?currentDeckCards(state):null;
 if(jokers.some(j=>j.catalogId==='cloud_9')&&!cards)return null;
 const nines=cards?cards.filter(card=>card.rank==='9').length:0;
 const tracked=jokers.map(joker=>{
  const stickers=value(joker.stickers);
  if(!stickers)return null;
  const perishable=stickers.includes('perishable');
  const perishLeft=perishable?value(joker.counters.perishTally):undefined;
  if(perishable&&perishLeft===undefined)return null;
  const rocketDollars=joker.catalogId==='rocket'?value(joker.counters.dollars):undefined;
  if(joker.catalogId==='rocket'&&rocketDollars===undefined)return null;
  return {
   id:joker.catalogId,
   rental:stake.rental&&stickers.includes('rental'),
   perishLeft:perishLeft===undefined?Infinity:perishLeft-(startAfterCurrent?1:0),
   rocketDollars:rocketDollars??0,
  };
 });
 if(tracked.some(item=>item===null))return null;
 const roster=tracked as NonNullable<typeof tracked[number]>[];
 // If round 1 was a boss and already simulated, Rocket already increased by +$2 at its end.
 if(startAfterCurrent&&blind.kind==='boss'){
  for(const item of roster)if(item.id==='rocket'&&item.perishLeft>0)item.rocketDollars+=2;
 }
 const steps=startAfterCurrent?Math.max(0,totalRounds-1):totalRounds;
 let cur=startAfterCurrent?nextBlindAfter(state,blind):blind;
 let balance=startBalance;
 const cap=deck.income.interest?interestCap(vouchers):0;
 for(let step=0;step<steps&&cur;step++){
  if(cur.ante===8&&cur.kind==='boss')break;
  const req=blindRequirement(cur.ante,cur.kind,cur.kind==='boss'?'the_psychic':'none',deckId,stakeId);
  if(!req.ok)break;
  const rentals=roster.filter(item=>item.rental).length*RENTAL_ROUND_COST;
  balance-=rentals;
  const active=roster.filter(item=>item.perishLeft>1);
  const moons=active.filter(item=>item.id==='to_the_moon').length;
  const interest=cap?Math.min(cap,Math.max(0,Math.floor(balance/5)))*(1+moons):0;
  let jokerIncome=0;
  for(const item of active){
   if(item.id==='golden_joker')jokerIncome+=GOLDEN_ROUND_INCOME;
   else if(item.id==='cloud_9')jokerIncome+=nines;
   else if(item.id==='rocket'){
    if(cur.kind==='boss')item.rocketDollars+=2;
    jokerIncome+=item.rocketDollars;
   }
  }
  for(const item of roster)if(Number.isFinite(item.perishLeft)&&item.perishLeft>0)item.perishLeft--;
  balance+=req.reward+interest+jokerIncome;
  cur=nextBlindAfter(state,cur);
 }
 return balance;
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
 return {kind:'pack',offerId:offer.offerId,free:true,basis:'free',reason};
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

function packContextFromSimulation(base:RatedPlan,objective?:ShopPlan):PackEvContext {
 return {
  simulated:true,
  baseWinRate:base.metrics.samples>0?survived(base.metrics)/base.metrics.samples:undefined,
  baseStable:stable(base.metrics),
  laterUnstable:base.threat!==null&&!stable(base.threat.metrics),
  objective,
 };
}

function packEvShopChoice(state:GameStateV02,context:PackEvContext):Extract<ShopRecommendation,{kind:'pack'}>|null {
 const best=bestPackEvRecommendation(state,context);
 return best?{kind:'pack',offerId:best.offerId,basis:'pool_ev',reason:best.reason}:null;
}

function shouldPreferBuffoonOverMarginalOffer(state:GameStateV02,base:RatedPlan,best:RatedPlan,close:boolean,wonByHorizon:boolean):boolean {
 const origin=state.phase==='shop'?value(state.phaseData.origin):undefined;
 const ante=origin?.ante??value(state.observed.nextBlind)?.ante??value(state.observed.lastCleared)?.ante??null;
 const owned=value(state.observed.jokers);
 const shelf=value(state.observed.shop);
 if(ante!==1||!owned||owned.length>0||!shelf)return false;
 // Never override a survival rescue when baseline is genuinely at risk of losing the next blind.
 if(survived(base.metrics)<base.metrics.samples*.75)return false;
 if(wonByHorizon||best.candidate.bossSale||best.candidate.actions.length===0)return false;
 const findCard=(offerId:string)=>shelf.cardOffers.find(item=>item.offerId===offerId);
 // 1. Buying only loose Planets ($3) before owning any Joker locks into a hand prematurely vs a Buffoon Pack.
 if(best.candidate.actions.every(action=>action.type==='buy_use_consumable'&&Object.hasOwn(PLANET_HANDS,findCard(action.offerId)?.catalogId??''))){
  return true;
 }
 if(best.candidate.actions.length!==1)return false;
 const [only]=best.candidate.actions;
 if(only?.type!=='buy')return false;
 const card=findCard(only.offerId);
 if(!card||card.kind!=='joker')return false;
 // 2. Avoid trapping $3/round into a Gold Stake Rental Joker as the very first joker when a Buffoon Pack is open.
 if(value(card.stickers)?.includes('rental'))return true;
 // 3. When baseline already clears >= 85% and the visible shelf joker is a marginal close call without locking spare-hand stability.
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

/** Avoid liquidating a scaling/xMult Joker (or the only Joker while unstable)
 * with empty slots just to nudge 1-round cashout/interest without buying a
 * replacement or improving simulated survival. */
function prematureScalingSale(state:GameStateV02,base:RatedPlan,best:RatedPlan):boolean {
 const {actions,bossSale}=best.candidate;
 if(bossSale||!actions.some(a=>a.type==='sell')||actions.some(a=>a.type==='buy'))return false;
 if(safetyGap(best.metrics,base.metrics)>0
  ||best.threat&&base.threat&&safetyGap(best.threat.metrics,base.threat.metrics)>0)return false;
 const owned=value(state.observed.jokers),slots=value(state.observed.resources.jokerSlots);
 if(!owned||slots===undefined||owned.length>=slots)return false;
 const soldJokers=actions.flatMap(a=>a.type==='sell'?owned.filter(j=>j.instanceId===a.instanceId):[]);
 if(!soldJokers.length)return false;
 return soldJokers.some(j=>{
  if(value(j.stickers)?.includes('rental'))return false;
  if(TIER2_SCALING_JOKERS.has(j.catalogId)||TIER3_XMULT_JOKERS.has(j.catalogId))return true;
  return owned.length===1&&!stable(base.metrics);
 });
}

function recommendedPlan(state:GameStateV02,base:RatedPlan,ranked:RatedPlan[],incomplete:boolean,budgetExhausted=false,objective?:ShopPlan):{shop:ShopRecommendation;preferred:RankedShopPlan|null}{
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
  if(!stable(base.metrics)){
   const evPack=packEvShopChoice(state,packCtx);
   if(evPack)return {shop:evPack,preferred:null};
   return compare('Falta consistencia antes de pasar',
    'Tu equipo aún falla en algunas pruebas ('+survived(base.metrics)+' de '+base.metrics.samples+') y ninguna carta visible mejora claramente el margen.');
  }
  if(!incomplete){
   const evPack=packEvShopChoice(state,packCtx);
   if(evPack)return {shop:evPack,preferred:null};
  }
  return incomplete
   ?compare('Guarda el dinero por ahora','Conservar el saldo fue la mejor opción entre las simuladas.')
   :hold('Conserva el dinero. Ningún plan comparable mejora el margen y el saldo.');
 }
 const close=keepingIsClose||!!other&&comparablePlans(leader,other);
 // With a fragile baseline, break close calls among viable upgrades. Avoid
 // selling existing effects first, then retain interest tiers and safety margin.
 const closePeers=close
  ?ranked.filter(item=>item!==base&&survived(item.metrics)>0&&rankPlan(item,base)>0&&comparablePlans(leader,item)).sort(preferFewerSalesAndMoreCash)
  :[];
 const best=closePeers[0]??leader;
 const deferred=deferHologramSale(best,ranked,objective);
 if(deferred)return {shop:deferred.shop,preferred:toShopPlan(state,deferred.keep)};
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
    ...(altPurchase?{visiblePurchase:altPurchase}:{})},preferred:altPref};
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
  return {shop:{kind:'buy',offerKind:visiblePurchase.kind,offerId:visiblePurchase.offerId,moneyAfter:preferred.balance,reason},preferred};
 }
 return {shop:{kind:'plan',title:preferred.steps.join(' → '),moneyAfter:preferred.balance,partial:incomplete||close,reason,
  ...(visiblePurchase?{visiblePurchase}:{})},preferred};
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

/** Only consider direct purchases that already passed the legal sequence,
 * sticker, budget and conflict checks. Do not spend on a utility role solely
 * because it is first on the shelf. */
function surplusScorer(state:GameStateV02,available:ShopOption[],purchases:Map<string,number>,
 reserve:number,objective?:ShopPlan,allowZeroLossEmergency=false):ShopRecommendation|null {
 const owned=value(state.observed.jokers),slots=value(state.observed.resources.jokerSlots);
 const shelf=value(state.observed.shop),money=value(state.observed.money);
 if(!owned||slots===undefined||slots<=owned.length||!shelf||money===undefined||objective?.need==='economy'
  ||owned.some(j=>j.catalogId==='stencil'))return null;
 const needsMult=!hasMultOrXMultJoker(owned);
 const picks=available.flatMap(option=>{
  const {fit,price}=option,after=purchases.get(option.id);
  if(option.kind!=='joker'||!fit||price===null||price<=0||after===undefined
   ||!fit.roles.some(role=>QUICK_SHOP_POLICY.scoringRoles.includes(role)))return [];
  const offer=shelf.cardOffers.find(card=>card.offerId===option.id);
  const stickers=value(offer?.stickers),profile=FIT_PROFILES[fit.id];
  if(!stickers||stickers.includes('eternal')||stickers.includes('rental')||!profile)return [];
  const inSurplus=after>=reserve;
  const nextKind=value(state.observed.nextBlind)?.kind;
  const loss=interestLost(state,money,after);
  const zeroLossNeed=allowZeroLossEmergency&&objective?.purchaseReserve===undefined
   &&after>=15
   &&fit.roles.some(role=>role==='mult'||role==='xmult')
   &&(loss===0||(nextKind==='boss'&&owned.length<=2&&price<=5&&loss<=1));
  if(!inSurplus&&!zeroLossNeed)return [];
  const ready=fit.readiness==='ready';
  const scalingMult=inSurplus&&offer!==undefined&&SCALING_MULT_JOKERS.has(offer.catalogId)&&fit.readiness!=='unavailable';
  // For a missing deck, a cheap, reversible bet on common ranks/pairs can
  // use a spare slot. Never claim the required cards are present.
  const trial=inSurplus&&fit.readiness==='unknown'&&['odd','even','pair','faces'].includes(profile.condition)
   &&slots-owned.length>=2&&price<=4&&(shopAnte(state)??Infinity)<=4;
  if(!ready&&!scalingMult&&!trial)return [];
  const multBoost=needsMult&&fit.roles.some(role=>role==='mult'||role==='xmult')?1:0;
  return [{option,after,price,ready:ready||scalingMult,multBoost,detail:profile.detail,score:fit.score??0}];
 });
 const best=picks.sort((a,b)=>b.multBoost-a.multBoost||Number(b.ready)-Number(a.ready)||b.score-a.score||a.price-b.price
  ||a.option.id.localeCompare(b.option.id))[0];
 if(!best)return null;
 const caution=best.ready?'':' No está confirmado que puedas activarlo en la próxima mano.';
 return {kind:'plan',title:'Compra '+best.option.title,moneyAfter:best.after,partial:true,
  visiblePurchase:{offerId:best.option.id,kind:'joker'},
  reason:`${best.detail}${caution} Cuesta $${best.price} y quedan $${best.after}.`};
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
 const freeCard=freeShelfOffer(state,available,purchases);
 if(freeCard)return freeCard;
 const rawInterestReserve=effectiveInterestReserve(state);
 const ownedNow=state.observed.jokers.value;
 const anteNow=shopAnte(state);
 const lacksMult=!hasMultOrXMultJoker(ownedNow);
 // Never let Seed Money / Money Tree ($50/$100) starve an Ante 2+ build that still has zero Mult/xMult jokers.
 const interestReserve=rawInterestReserve!==null&&rawInterestReserve>25&&anteNow!==null&&anteNow>=2&&lacksMult
  ?25:rawInterestReserve;
 const finalBoss=isFinalBossShop(state)&&!ownsCashScalingJoker(state);
 // P4 fallback: evaluate visible shelf economy jokers BEFORE $0 reroll so rerolling never deletes them.
 let bestEconVoucher:{offerId:string;title:string;moneyAfter:number;horizon:number;baseHorizon:number}|null=null;
 if(objective?.need!=='score'){
  const baseHorizon=projectEconomicHorizon(state,money,3,false);
  if(baseHorizon!==null){
   let bestEconJoker:{offerId:string;title:string;moneyAfter:number;horizon:number}|null=null;
   for(const plan of plans){
    const action=plan.actions[0],balanceAfter=plan.balances.at(-1);
    if(plan.actions.length!==1||typeof balanceAfter!=='number')continue;
    if(objective?.purchaseReserve!==undefined&&balanceAfter<objective.purchaseReserve)continue;
    if(action?.type==='buy'){
     const card=shelf.cardOffers.find(item=>item.offerId===action.offerId);
     if(!card||card.kind!=='joker'||!ECON_JOKERS.has(card.catalogId))continue;
     if(value(card.stickers)?.includes('rental'))continue;
     const h=projectEconomicHorizon(plan.state,balanceAfter,3,false);
     if(h!==null&&h>baseHorizon&&(!bestEconJoker||h>bestEconJoker.horizon)){
      bestEconJoker={offerId:card.offerId,title:jokerName(card.catalogId),moneyAfter:balanceAfter,horizon:h};
     }
    }else if(action?.type==='buy_voucher'){
     const v=shelf.voucherOffers?.find(item=>item.offerId===action.offerId);
     if(!v||!ECON_VOUCHERS.has(v.catalogId))continue;
     const h=projectEconomicHorizon(plan.state,balanceAfter,3,false);
     // Don't lock into a $50/$100 interest cap in Ante 1-2 for a marginal gain while carrying zero Mult/xMult jokers.
     const prematureCapJump=anteNow!==null&&anteNow<=2&&lacksMult&&(h!==null&&h-baseHorizon<=3);
     if(h!==null&&h>baseHorizon&&!prematureCapJump&&(!bestEconVoucher||h>bestEconVoucher.horizon)){
      const title=VOUCHER_CATALOG.find(item=>item.id===v.catalogId)?.name??v.catalogId;
      bestEconVoucher={offerId:v.offerId,title,moneyAfter:balanceAfter,horizon:h,baseHorizon};
     }
    }
   }
   if(bestEconJoker){
    return {
     kind:'plan',title:'Compra '+bestEconJoker.title,moneyAfter:bestEconJoker.moneyAfter,partial:true,
     reason:`Inversión económica conservadora a 3 rondas (sin manos sobrantes): proyecta $${bestEconJoker.horizon} frente a $${baseHorizon} al conservar.`,
     visiblePurchase:{offerId:bestEconJoker.offerId,kind:'joker'}
    };
   }
  }
 }
 // Evaluate core shelf jokers, full-slot sell->buy upgrades, and synergistic Planets BEFORE $0 reroll & packs.
 const coreShelf=findCoreShelfJoker(state,options,purchases,interestReserve,objective);
 if(coreShelf)return coreShelf;
 const jokerSwap=findFallbackJokerSwap(state,plans,options,interestReserve,objective);
 if(jokerSwap)return jokerSwap;
 const directPlanet=findDirectPlanetPurchase(state,direct,interestReserve,objective);
 if(directPlanet)return directPlanet;
 // Only reroll for $0 once no desirable visible shelf card would be wiped out.
 const freeReroll=reveals.find(reveal=>reveal.kind==='reroll'&&reveal.price===0&&reveal.conditional);
 if(freeReroll)return {kind:'reroll',reason:'Renueva por $0 y registra las cartas nuevas para volver a comparar.'};
 if(bestEconVoucher){
  return {
   kind:'plan',title:'Compra '+bestEconVoucher.title,moneyAfter:bestEconVoucher.moneyAfter,partial:true,
   reason:`Inversión económica conservadora a 3 rondas (sin manos sobrantes): proyecta $${bestEconVoucher.horizon} frente a $${bestEconVoucher.baseHorizon} al conservar.`,
   visiblePurchase:{offerId:bestEconVoucher.offerId,kind:'voucher'}
  };
 }
 const evPack=packEvShopChoice(state,{simulated:false,objective});
 if(evPack)return evPack;
 // P7a: buy high-impact persistent resource vouchers directly when strictly inside interest-cap surplus
 // (inspecting visible offers directly so unknown pendingTags never hides a legal voucher purchase);
 // otherwise surface them as compare when recommendation tied and balance stays >= $15.
 const ownedVouchers=value(state.observed.outOfScope)?.vouchers??[];
 const handsPerRoundNow=value(state.observed.resources.handsPerRound)??0;
 const hieroglyphStrong=anteNow!==null&&anteNow>=2&&anteNow<=6&&handsPerRoundNow>=5;
 const resourceVouchers=(shelf.voucherOffers??[]).flatMap(v=>{
  const isResource=PERSISTENT_RESOURCE_VOUCHERS.has(v.catalogId)||v.catalogId==='v_antimatter'
   ||(v.catalogId==='v_hieroglyph'&&hieroglyphStrong);
  if(!isResource||ownedVouchers.includes(v.catalogId))return [];
  const def=VOUCHER_CATALOG.find(item=>item.id===v.catalogId);
  const price=value(v.price);
  if(!def||!def.requires.every(req=>ownedVouchers.includes(req))||price===undefined)return [];
  const moneyAfter=money-price;
  if(moneyAfter<0||(objective?.purchaseReserve!==undefined&&moneyAfter<objective.purchaseReserve))return [];
  return [{id:v.offerId,title:def.name,price,moneyAfter}];
 });
 const scalingVouchers=(shelf.voucherOffers??[]).flatMap(v=>{
  if(!SURPLUS_SCALING_VOUCHERS.has(v.catalogId)||ownedVouchers.includes(v.catalogId))return [];
  if(v.catalogId==='v_telescope'&&((anteNow!==null&&anteNow>=7)||!telescopeAlignedWithBuild(state)))return [];
  const def=VOUCHER_CATALOG.find(item=>item.id===v.catalogId);
  const price=value(v.price);
  if(!def||!def.requires.every(req=>ownedVouchers.includes(req))||price===undefined)return [];
  const moneyAfter=money-price;
  if(moneyAfter<0||(objective?.purchaseReserve!==undefined&&moneyAfter<objective.purchaseReserve))return [];
  return [{id:v.offerId,title:def.name,price,moneyAfter}];
 });
 if(interestReserve!==null){
  const voucherReserve=Math.max(interestReserve,objective?.purchaseReserve??0);
  const surplusVoucher=resourceVouchers.find(rv=>rv.moneyAfter>=voucherReserve)
   ??(!finalBoss?scalingVouchers.find(sv=>sv.moneyAfter>=voucherReserve+5):undefined);
  if(surplusVoucher){
   return {
    kind:'plan',
    title:'Compra '+surplusVoucher.title,
    moneyAfter:surplusVoucher.moneyAfter,
    partial:true,
    reason:`${surplusVoucher.title} aporta una mejora permanente por $${surplusVoucher.price} sin perder interés (quedan $${surplusVoucher.moneyAfter}).`,
    visiblePurchase:{offerId:surplusVoucher.id,kind:'voucher'},
   };
  }
 }
 // P7b. Never delegate the choice to a pilot guessing from display text.
 // Paid packs have already been evaluated above using their unopened pool.
 const nextIsBoss=value(state.observed.nextBlind)?.kind==='boss';
 const emergencyMultNeed=anteNow!==null&&anteNow>=2&&(lacksMult||ownedNow.length<=1||(nextIsBoss&&ownedNow.length<=2));
 if(interestReserve!==null){
  const reserve=Math.max(interestReserve,objective?.purchaseReserve??0);
  const surplus=money-reserve;
  if(surplus>0||emergencyMultNeed){
   const scorer=surplusScorer(state,available,purchases,reserve,objective,emergencyMultNeed);
   if(scorer)return scorer;
  }
  if(surplus>0){
   // A reroll would erase both offers. Keep a genuine tradeoff visible
   // when no scoring effect is ready and there is room for alternatives.
   const slots=value(state.observed.resources.jokerSlots),owned=state.observed.jokers.value;
   if(slots!==undefined&&owned.length<slots&&!owned.some(j=>j.catalogId==='stencil')){
    const offers=available.filter(o=>o.kind==='joker'&&o.price!==null&&o.price<=surplus
     &&o.fit&&o.fit.readiness!=='unavailable'&&!['j_credit_card','j_seance','j_sixth_sense'].includes(o.fit.id)
     &&o.fit.roles.some(role=>role!=='utility'));
    if(offers.length>1){
     const limit=finalBoss?'para el jefe final':reserve>interestReserve?'sobre tu reserva de $'+reserve:'sobre el tope de interés de $'+reserve;
     return {kind:'compare',title:'Compara los comodines antes de renovar',
      reason:`Tienes $${surplus} ${limit} y ${owned.length}/${slots} comodines. Renovar elimina ${offers.map(o=>o.title+' ($'+o.price+')').join(' y ')}. Revisa qué efecto puedes activar.`};
    }
   }
   const renewal=reveals.find(r=>r.kind==='reroll'&&r.status==='affordable'&&r.price!==null
    &&r.price>0&&r.moneyAfter!==null&&r.moneyAfter>=reserve);
   if(renewal&&renewal.price!==null&&renewal.moneyAfter!==null){
    const {price,moneyAfter}=renewal;
    if(finalBoss&&moneyAfter>=4){
     return {kind:'reroll',reason:`Última tienda antes del jefe final del Ante 8. Renueva por $${price} y conserva $${moneyAfter} para comprar un refuerzo.`};
    }
    if(isFinalBossShop(state)&&ownsCashScalingJoker(state)){
     return {kind:'hold',reason:'Tu puntuación depende del saldo. Conserva el dinero mientras no haya una mejora concreta que compense la pérdida.'};
    }
    const hasFlash=ownedNow.some(j=>j.catalogId==='flash');
    const hasChaos=ownedNow.some(j=>j.catalogId==='chaos');
    const maxSurplusReroll=hasFlash?10
     :hasChaos?(surplus>=25?8:surplus>=20?6:5)
     :(surplus>=25?9:surplus>=18?8:7);
    const postRerollFloor=reserve+(hasFlash?(price>7?5:0):(price>=7?10:price===6?5:0));
    if(!finalBoss&&price<=maxSurplusReroll&&moneyAfter>=postRerollFloor){
     const margin=reserve>interestReserve?'sobre tu reserva':'sobre el tope de interés';
     return {kind:'reroll',reason:`Tienes $${surplus} ${margin} de $${reserve}. Renueva por $${price} y busca un refuerzo con los $${moneyAfter} que quedan.`};
    }
   }
  }
 }
 if(recommendation.status==='tie'){
  const compareVouchers=resourceVouchers.filter(rv=>rv.moneyAfter>=15);
  if(compareVouchers.length===1){
   const rv=compareVouchers[0]!;
   return {kind:'compare',title:`Valora ${rv.title}`,
    reason:`${rv.title} aporta una mejora permanente de recursos por $${rv.price} (te quedan $${rv.moneyAfter}). Compáralo con conservar el saldo.`};
  }
 }
 // Only append conditional off-build Planet hint when no primary hand is confirmed and no surplus spend applies.
 const primaryHand=observedPrimaryHand(state);
 const hasConstellation=state.observed.jokers.value.some(j=>j.catalogId==='constellation');
 const planets=direct.filter(offer=>offer.hand!==undefined),planet=planets[0];
 if(objective?.need!=='economy'&&!primaryHand&&!hasConstellation&&!finalBoss&&planets.length===1&&planet?.hand){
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
 const planTitle=result.shop.kind==='plan'?result.shop.title:null;
 const sellsAstronomer=planTitle!==null&&ranked.some(plan=>
  planLabels(state,plan.candidate).join(' → ')===planTitle
  &&plan.candidate.actions.some(action=>action.type==='sell'
   &&value(state.observed.jokers)?.find(joker=>joker.instanceId===action.instanceId)?.catalogId==='astronomer'));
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

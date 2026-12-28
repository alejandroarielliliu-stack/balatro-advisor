import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {blindRequirement} from '../catalog/blinds.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {HAND_NAMES} from '../catalog/initial.js';
import {RENTAL_ROUND_COST,stakeDefinition} from '../catalog/stakes.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {nextBlindAfter} from '../run/progress.js';
import {GOLDEN_ROUND_INCOME} from '../rules/economy.js';
import {applyPackAction} from '../rules/pack-shop.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {applyShopAction,shopPurchaseInstanceId} from '../rules/shop.js';
import {currentDeckCards} from '../state/deck-material.js';
import type {CurrentShopOffer,Fact,GameStateV02} from '../state/model.js';
import {FIT_PROFILES} from './fit-profiles.js';
import {bestPackEvRecommendation} from './pack-ev.js';
import type {PackEvContext} from './pack-ev.js';
import {QUICK_SHOP_POLICY} from './quick-shop-policy.js';
import {evaluateShopContext,recordedShopSnapshot} from './shop-context.js';
import type {ShopOption,ShopPlan} from './shop-context.js';
import type {ShopReveal} from './shop-reveals.js';
import type {ShopSequencePlan} from './shop-sequences.js';
import {inferPrimaryHand} from './skip-tag-strategy.js';

export type VisiblePurchaseKind='joker'|'voucher'|'playing_card'|'consumable';
export type ShopRecommendation=
 |{kind:'buy';offerKind:VisiblePurchaseKind;offerId:string;moneyAfter:number;reason:string}
 |{kind:'hold';reason:string}
 |{kind:'compare';title?:string;reason:string}
 |{kind:'pack';offerId:string;free?:boolean;basis?:'free'|'pool_ev';reason:string}
 |{kind:'reroll';reason:string}
 |{kind:'plan';title:string;moneyAfter:number|null;partial:boolean;reason:string;visiblePurchase?:{offerId:string;kind:VisiblePurchaseKind}};

type ShopFollowUp=Extract<ShopRecommendation,{kind:'compare'}>;
interface ScoredCandidate {score:number;rec:ShopRecommendation}

const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;

export const ECON_JOKERS:ReadonlySet<string>=new Set(['golden_joker','cloud_9','rocket','to_the_moon']);
export const UNMODELED_ACTIVE_ECON_JOKERS:ReadonlySet<string>=new Set([
 'mail','business','reserved_parking','faceless','todo_list','delayed_grat',
 'trading','satellite','rough_gem','midas_mask'
]);
export const ECON_VOUCHERS:ReadonlySet<string>=new Set(['v_seed_money','v_money_tree']);
export const PERSISTENT_RESOURCE_VOUCHERS:ReadonlySet<string>=new Set([
 'v_paint_brush','v_palette','v_grabber','v_nacho_tong','v_wasteful','v_recyclomancy'
]);
export const SURPLUS_SCALING_VOUCHERS:ReadonlySet<string>=new Set([
 'v_reroll_surplus','v_reroll_glut','v_overstock_norm','v_overstock_plus',
 'v_clearance_sale','v_liquidation','v_telescope'
]);
export const SIM_IMPACT_VOUCHERS:ReadonlySet<string>=new Set([
 ...PERSISTENT_RESOURCE_VOUCHERS,...ECON_VOUCHERS,'v_antimatter','v_observatory'
]);
const FREE_OFFER_AVOID_JOKERS:ReadonlySet<string>=new Set(['stencil']);
const DECAYING_FLAT_JOKERS:ReadonlySet<string>=new Set(['popcorn','ice_cream','selzer']);
const CHIPS_SCALING_JOKERS:ReadonlySet<string>=new Set([
 'blue_joker','runner','wee','square','castle','bull','stone','stuntman','hiker'
]);
export const TIER3_XMULT_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard','card_sharp',
 'ramen','photograph','steel_joker','drivers_license','campfire','baseball','canio','yorick','triboulet',
 'baron','bloodstone','ancient','idol','lucky_cat','vampire','glass','hit_the_road','obelisk',
 'throwback','acrobat','duo','trio','family','order','tribe'
]);
const LATE_UPGRADE_XMULT_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard','card_sharp',
 'ramen','baseball','triboulet','canio','caino','yorick'
]);
const SCALING_MULT_JOKERS:ReadonlySet<string>=new Set([
 'supernova','fortune_teller','red_card','green_joker','ride_the_bus','spare_trousers','trousers','flash'
]);
export const TIER2_SCALING_JOKERS:ReadonlySet<string>=new Set([
 'supernova','fortune_teller','red_card','green_joker','ride_the_bus','spare_trousers',
 'flash','square','runner','wee','castle','blue_joker','bull','bootstraps','swashbuckler',
 'ceremonial','erosion','stone'
]);
export const TIER0_UTILITY_JOKERS:ReadonlySet<string>=new Set([
 'juggler','pareidolia','riff_raff','todo_list','chaos','hallucination','space',
 'credit_card','drunkard','troubadour','splash','four_fingers','shortcut','smeared',
 'faceless','business','mail','reserved_parking','delayed_grat','egg','gift',
 'diet_cola','luchador','mr_bones','sixth_sense','seance','superposition','vagabond',
 'cartomancer','astronomer','burglar','dna','turtle_bean','merry_andy'
]);
const CASH_SCALING_JOKERS:ReadonlySet<string>=new Set(['bull','bootstraps']);
const UNIVERSAL_CORE_XMULT_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard','card_sharp',
 'ramen','photograph','baseball','steel_joker','drivers_license','throwback','acrobat','duo',
 'triboulet','canio','caino','yorick'
]);
const STENCIL_LAST_SLOT_OVERRIDE_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','cavendish','hologram','constellation','triboulet','canio','caino','yorick'
]);
const FREE_PACK_FAMILY_PRIORITY:Readonly<Record<string,number>>={celestial:0,arcana:1,buffoon:2,spectral:3,standard:4};
const FREE_PACK_SIZE_PRIORITY:Readonly<Record<string,number>>={mega:0,jumbo:1,normal:2};
const PLAYING_CARD_CODE=/^[SHDC]_(?:[2-9]|10|[JQKA])$/;

export const jokerName=(id:string)=>ALL_JOKER_FACTS[id]?.name??id;

export function isFinalBossShop(state:GameStateV02):boolean {
 const next=value(state.observed.nextBlind);
 return next?.ante===8&&next.kind==='boss';
}

export function ownsCashScalingJoker(state:GameStateV02):boolean {
 return (value(state.observed.jokers)??[]).some(j=>CASH_SCALING_JOKERS.has(j.catalogId));
}

export function shopAnte(state:GameStateV02):number|null {
 const origin=state.phase==='shop'?value(state.phaseData.origin):undefined;
 const next=value(state.observed.nextBlind);
 // POL-04: After clearing a Boss Blind, the transition shop prepares for the next Ante (`nextBlind.ante`), not the cleared Ante.
 if(origin?.kind==='boss'&&next?.ante!==undefined&&next.ante>origin.ante)return next.ante;
 return origin?.ante??next?.ante??value(state.observed.lastCleared)?.ante??null;
}

export function hasMultOrXMultJoker(owned:readonly {catalogId:string}[]):boolean {
 return owned.some(j=>{
  if(TIER3_XMULT_JOKERS.has(j.catalogId)||SCALING_MULT_JOKERS.has(j.catalogId)||j.catalogId==='stencil')return true;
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
 if(DECAYING_FLAT_JOKERS.has(catalogId)&&ante!==null&&ante>=4)return 0;
 return 1;
}

export function effectiveInterestReserve(state:GameStateV02):number|null {
 if(isFinalBossShop(state)&&!ownsCashScalingJoker(state))return 0;
 const deck=deckDefinition(value(state.observed.deckId)??'');
 const ownedVouchers=value(state.observed.outOfScope)?.vouchers;
 return deck?.income.interest&&ownedVouchers?5*interestCap(ownedVouchers):null;
}

export function interestLost(state:GameStateV02,before:number,after:number):number {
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

function isUniversalCoreXMult(catalogId:string,balanceAfter:number):boolean {
 return UNIVERSAL_CORE_XMULT_JOKERS.has(catalogId)||(catalogId==='campfire'&&balanceAfter>=20);
}

function isPlayingCardOffer(offer:CurrentShopOffer):boolean {
 return offer.card!==undefined
  ||(offer.kind==='unsupported'&&PLAYING_CARD_CODE.test(offer.catalogId));
}

function isPackOpenLegalIgnoringHallucination(state:GameStateV02,offerId:string):boolean {
 const res=applyPackAction(state,{type:'buy_pack',offerId},{expectedRevision:state.revision,updatedAt:state.updatedAt});
 if(res.ok)return true;
 return res.errors.every(err=>
  (err.code==='needs_outcome'&&err.path.includes('hallucination'))
  ||(err.code==='unknown_data'
   &&(err.path==='$.observed.jokerContext.consumables'||err.path==='$.observed.jokerContext.consumableSlots')));
}

export function missingShopInput(state:GameStateV02):ShopFollowUp|null {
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

/** Any legal $0 booster pack is strictly non-negative because it spends $0 and
 * can always be skipped for free (Celestial also never dilutes the deck). */
export function freePack(state:GameStateV02):Extract<ShopRecommendation,{kind:'pack'}>|null {
 const shop=value(state.observed.shop);
 const freeOffers=(shop?.packOffers??[]).flatMap((offer,index)=>{
  if(offer.price.status!=='known'||offer.price.value!==0)return [];
  const definition=BOOSTER_CATALOG.find(pack=>pack.id===offer.catalogId);
  if(!definition||!isPackOpenLegalIgnoringHallucination(state,offer.offerId))return [];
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

export function freeShelfOffer(state:GameStateV02,available?:ShopOption[],purchases?:Map<string,number>):ShopRecommendation|null {
 const shelf=value(state.observed.shop);
 const money=value(state.observed.money);
 const owned=value(state.observed.jokers);
 const slots=value(state.observed.resources.jokerSlots);
 if(!shelf||money===undefined||!owned)return null;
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
  reason:'Cuesta $0 con espacio libre en el equipo: aporta efecto o valor de venta sin riesgo ni pérdida de interés.',
  visiblePurchase:{offerId:pick.offerId,kind:'joker'},
 };
}

export function packEvShopChoice(state:GameStateV02,context:PackEvContext):Extract<ShopRecommendation,{kind:'pack'}>|null {
 const best=bestPackEvRecommendation(state,context);
 return best?{kind:'pack',offerId:best.offerId,basis:'pool_ev',reason:best.reason}:null;
}

export interface EconomicHorizonBreakdown {
 readonly principal:number;
 readonly blindRewards:number;
 readonly interest:number;
 readonly jokerIncome:number;
 readonly rentalCost:number;
 readonly netJokerFlow:number;
 readonly total:number;
 readonly roundsProjected:number;
 /** Per-round net balance increments `C_t - C_{t-1}` for t = 1..roundsProjected (before Ante 8 Boss win). */
 readonly roundDeltas:readonly number[];
 readonly modeledEconJokerIds:readonly string[];
}

/** Deterministic multi-round cash projection with explicit breakdown of principal, blind rewards,
 * interest, and modeled joker cash flow (stopping before Ante 8 Boss win).
 * Never invents unknown deck cards, Rocket counters or perishable remaining rounds. */
export function projectEconomicHorizonBreakdown(
 state:GameStateV02,
 startBalance:number,
 totalRounds:number,
 startAfterCurrent:boolean,
):EconomicHorizonBreakdown|null {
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
 if(startAfterCurrent&&blind.kind==='boss'){
  for(const item of roster)if(item.id==='rocket'&&item.perishLeft>0)item.rocketDollars+=2;
 }
 const steps=startAfterCurrent?Math.max(0,totalRounds-1):totalRounds;
 let cur=startAfterCurrent?nextBlindAfter(state,blind):blind;
 let balance=startBalance;
 let blindRewards=0;
 let interestTotal=0;
 let jokerIncomeTotal=0;
 let rentalCostTotal=0;
 let roundsProjected=0;
 const roundDeltas:number[]=[];
 const modeledIds=new Set<string>();
 const cap=deck.income.interest?interestCap(vouchers):0;
 for(let step=0;step<steps&&cur;step++){
  if(cur.ante===8&&cur.kind==='boss')break;
  const req=blindRequirement(cur.ante,cur.kind,cur.kind==='boss'?'the_psychic':'none',deckId,stakeId);
  if(!req.ok)break;
  const prevBalance=balance;
  const rentals=roster.filter(item=>item.rental).length*RENTAL_ROUND_COST;
  balance-=rentals;
  rentalCostTotal+=rentals;
  const active=roster.filter(item=>item.perishLeft>1);
  const moons=active.filter(item=>item.id==='to_the_moon').length;
  if(moons>0&&cap>0)modeledIds.add('to_the_moon');
  const interest=cap?Math.min(cap,Math.max(0,Math.floor(balance/5)))*(1+moons):0;
  interestTotal+=interest;
  let jokerIncome=0;
  for(const item of active){
   if(item.id==='golden_joker'){jokerIncome+=GOLDEN_ROUND_INCOME;modeledIds.add('golden_joker');}
   else if(item.id==='cloud_9'){jokerIncome+=nines;modeledIds.add('cloud_9');}
   else if(item.id==='rocket'){
    if(cur.kind==='boss')item.rocketDollars+=2;
    jokerIncome+=item.rocketDollars;
    modeledIds.add('rocket');
   }
  }
  jokerIncomeTotal+=jokerIncome;
  blindRewards+=req.reward;
  for(const item of roster)if(Number.isFinite(item.perishLeft)&&item.perishLeft>0)item.perishLeft--;
  balance+=req.reward+interest+jokerIncome;
  roundDeltas.push(balance-prevBalance);
  roundsProjected++;
  cur=nextBlindAfter(state,cur);
 }
 return {
  principal:startBalance,
  blindRewards,
  interest:interestTotal,
  jokerIncome:jokerIncomeTotal,
  rentalCost:rentalCostTotal,
  netJokerFlow:jokerIncomeTotal-rentalCostTotal,
  total:balance,
  roundsProjected,
  roundDeltas,
  modeledEconJokerIds:[...modeledIds],
 };
}

/** Deterministic multi-round cash projection (0 unused hands in projected rounds, stopping before Ante 8 Boss win).
 * Never invents unknown deck cards, Rocket counters or perishable remaining rounds. */
export function projectEconomicHorizon(state:GameStateV02,startBalance:number,totalRounds:number,startAfterCurrent:boolean):number|null {
 const breakdown=projectEconomicHorizonBreakdown(state,startBalance,totalRounds,startAfterCurrent);
 return breakdown?breakdown.total:null;
}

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

function isDecayingFlatSkippedLate(state:GameStateV02,catalogId:string,ante:number|null):boolean {
 if(!DECAYING_FLAT_JOKERS.has(catalogId)||ante===null||ante<4)return false;
 const owned=value(state.observed.jokers)??[];
 if(catalogId==='ice_cream'){
  return owned.some(j=>CHIPS_SCALING_JOKERS.has(j.catalogId))
   ||(owned.length>=3&&hasMultOrXMultJoker(owned));
 }
 return owned.length>=3&&hasMultOrXMultJoker(owned);
}

/** Score core xMult / scaling jokers (including early Stencil X3-X5) with an open slot. */
function scoreCoreShelfJoker(
 state:GameStateV02,
 options:ShopOption[],
 purchases:Map<string,number>,
 interestReserve:number|null,
 objective?:ShopPlan
):ScoredCandidate|null {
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
 const lacksMult=!hasMultOrXMultJoker(owned);
 const ranked:Array<{option:ShopOption;catalogId:string;balanceAfter:number;priority:number;stencilEarly:boolean}>=[];
 for(const option of options){
  if(option.kind!=='joker'||option.price===null||!purchases.has(option.id))continue;
  if(option.fit?.signals.some(s=>s.kind==='conflict'&&s.id!=='spending-money-scalers'))continue;
  const offer=shelf.cardOffers.find(c=>c.offerId===option.id);
  if(!offer||offer.kind!=='joker'||value(offer.stickers)?.includes('rental'))continue;
  if(fillsLastStencilSlot&&!STENCIL_LAST_SLOT_OVERRIDE_JOKERS.has(offer.catalogId))continue;
  const balanceAfter=purchases.get(option.id);
  if(balanceAfter===undefined||balanceAfter<0)continue;
  if(objective?.purchaseReserve!==undefined&&balanceAfter<objective.purchaseReserve)continue;
  const earlyStencil=offer.catalogId==='stencil'&&ante!==null&&ante<=2&&owned.length<=2&&(slots===undefined||slots-owned.length>=3);
  const isCoreXMult=isUniversalCoreXMult(offer.catalogId,balanceAfter)
   ||earlyStencil
   ||(offer.catalogId==='supernova'&&primaryPlayed>=8)
   ||(offer.catalogId==='fortune_teller'&&tarotsUsed>=8);
  if(!isCoreXMult)continue;
  const loss=interestLost(state,money,balanceAfter);
  const fitsBudget=finalBoss||(interestReserve!==null&&balanceAfter>=interestReserve)
   ||(ante!==null&&ante<=2&&balanceAfter>=10&&loss<=1)
   ||(earlyStencil&&lacksMult&&balanceAfter>=5)
   ||(balanceAfter>=15&&loss<=1)
   ||(loss===0);
  if(!fitsBudget)continue;
  const prio=(LATE_UPGRADE_XMULT_JOKERS.has(offer.catalogId)?100:earlyStencil?92:80)+(option.fit?.score??0)-option.price;
  ranked.push({option,catalogId:offer.catalogId,balanceAfter,priority:prio,stencilEarly:earlyStencil});
 }
 if(!ranked.length)return null;
 ranked.sort((a,b)=>b.priority-a.priority);
 const best=ranked[0]!;
 const stencilMult=slots!==undefined?Math.max(1,slots-owned.length):null;
 const reason=best.stencilEarly&&stencilMult!==null
  ?`Joker Stencil aporta X${stencilMult} Mult inmediato ($${best.option.price}; quedan $${best.balanceAfter}) con ranuras libres.`
  :`Comodín núcleo de escalado/xMult (${best.option.title}, $${best.option.price}; quedan $${best.balanceAfter}) con espacio libre en el equipo.`;
 return {
  score:150+Math.min(60,Math.max(0,best.priority/2)),
  rec:{
   kind:'plan',
   title:'Compra '+best.option.title,
   moneyAfter:best.balanceAfter,
   partial:true,
   reason,
   visiblePurchase:{offerId:best.option.id,kind:'joker'},
  },
 };
}

/** Score full-slot sell->buy core xMult upgrades (time-consistent with scoreCoreShelfJoker). */
function scoreFallbackJokerSwap(
 state:GameStateV02,
 options:ShopOption[],
 interestReserve:number|null,
 objective?:ShopPlan
):ScoredCandidate|null {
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
  score:135+Math.min(50,Math.max(0,bestSwap.gain/10)),
  rec:{
   kind:'plan',
   title:`Vende ${bestSwap.soldName} → Compra ${bestSwap.boughtName}`,
   moneyAfter:bestSwap.balanceAfter,
   partial:true,
   reason:`Con las ranuras llenas, sustituir ${bestSwap.soldName} por ${bestSwap.boughtName} ($${bestSwap.price}; quedan $${bestSwap.balanceAfter}) mejora claramente el escalado del equipo.`,
  },
 };
}

/** Score Magic Trick / Illusion shelf playing cards when Hologram converts each card into permanent +0.25x Mult. */
function scoreHologramPlayingCard(
 state:GameStateV02,
 interestReserve:number|null,
 objective?:ShopPlan
):ScoredCandidate|null {
 if(objective?.need==='economy'||objective?.need==='save')return null;
 const owned=value(state.observed.jokers)??[];
 if(!owned.some(j=>j.catalogId==='hologram'))return null;
 const shelf=value(state.observed.shop);
 const money=value(state.observed.money);
 if(!shelf||money===undefined)return null;
 const finalBoss=isFinalBossShop(state)&&!ownsCashScalingJoker(state);
 const minReserve=objective?.purchaseReserve??0;
 const hasBlue=owned.some(j=>j.catalogId==='blue_joker');
 const picks=shelf.cardOffers.flatMap(offer=>{
  if(!isPlayingCardOffer(offer))return [];
  const price=value(offer.price);
  if(price===undefined||price<=0||price>3)return [];
  const balanceAfter=money-price;
  if(balanceAfter<0||balanceAfter<minReserve)return [];
  const loss=interestLost(state,money,balanceAfter);
  const affordable=finalBoss||(interestReserve!==null&&balanceAfter>=interestReserve)||(loss===0);
  if(!affordable)return [];
  return [{offer,price,balanceAfter}];
 }).sort((a,b)=>a.price-b.price);
 const best=picks[0];
 if(!best)return null;
 const blueNote=hasBlue?' y +2 Fichas en Blue Joker':'';
 return {
  score:118-best.price*3,
  rec:{
   kind:'plan',
   title:'Compra '+best.offer.label,
   moneyAfter:best.balanceAfter,
   partial:true,
   reason:`Holograma suma +0,25x Mult permanente${blueNote} por solo $${best.price} sin perder interés (quedan $${best.balanceAfter}).`,
   visiblePurchase:{offerId:best.offer.offerId,kind:'playing_card'},
  },
 };
}

/** Score zero-risk discounted generator Tarots (Emperor/High Priestess at <=$2 with >=2 free consumable slots). */
function scoreZeroRiskGeneratorTarot(
 state:GameStateV02,
 interestReserve:number|null,
 objective?:ShopPlan
):ScoredCandidate|null {
 if(objective?.need==='save')return null;
 const shelf=value(state.observed.shop);
 const money=value(state.observed.money);
 const jc=value(state.observed.jokerContext);
 const knownCons=value(jc?.consumables);
 const consSlots=value(jc?.consumableSlots);
 if(!shelf||money===undefined||knownCons===undefined||consSlots===undefined)return null;
 if(consSlots-knownCons.length<2)return null;
 const minReserve=objective?.purchaseReserve??0;
 const pick=shelf.cardOffers.find(offer=>{
  if(offer.catalogId!=='c_emperor'&&offer.catalogId!=='c_high_priestess')return false;
  const price=value(offer.price);
  if(price===undefined||price>2)return false;
  const after=money-price;
  if(after<0||after<minReserve)return false;
  return interestLost(state,money,after)===0&&(interestReserve===null||after>=interestReserve);
 });
 if(!pick)return null;
 const price=value(pick.price)!;
 const after=money-price;
 return {
  score:110-price,
  rec:{
   kind:'plan',
   title:'Compra y usa '+pick.label,
   moneyAfter:after,
   partial:true,
   reason:`${pick.label} cuesta $${price} con 2 huecos libres: genera 2 consumibles con valor mínimo de reventa $2 (coste neto $0 y EV positivo).`,
   visiblePurchase:{offerId:pick.offerId,kind:'consumable'},
  },
 };
}

function scoreDirectPlanetPurchase(
 state:GameStateV02,
 direct:ReturnType<typeof availableDirectUses>,
 interestReserve:number|null,
 objective?:ShopPlan
):ScoredCandidate|null {
 if(objective?.need==='economy'||objective?.need==='save')return null;
 const money=value(state.observed.money);
 const shelf=value(state.observed.shop);
 if(money===undefined||!shelf)return null;
 const minReserve=objective?.purchaseReserve??0;
 const byId=new Map<string,{id:string;title:string;hand:keyof typeof HAND_NAMES;price:number;balance:number}>();
 for(const item of direct){
  if(item.hand!==undefined)byId.set(item.id,{id:item.id,title:item.title,hand:item.hand,price:item.price,balance:item.balance});
 }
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
    score:112+(pick.hand===primaryHand?8:0)-pick.price,
    rec:{
     kind:'plan',
     title:'Compra y usa '+pick.title,
     moneyAfter:pick.balance,
     partial:true,
     reason:`Constelación suma +0,1x Mult permanente al usar ${pick.title} ($${pick.price}; quedan $${pick.balance}).`,
     visiblePurchase:{offerId:pick.id,kind:'consumable'},
    },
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
      score:104-match.price,
      rec:{
       kind:'plan',
       title:'Compra y usa '+match.title,
       moneyAfter:match.balance,
       partial:true,
       reason:`${match.title} mejora tu mano principal (${HAND_NAMES[primaryHand]}) por $${match.price} (quedan $${match.balance}).`,
       visiblePurchase:{offerId:match.id,kind:'consumable'},
      },
     };
    }
   }
  }
 }else if(!(ante===1&&owned.length===0)){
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
      score:100-pick.price,
      rec:{
       kind:'plan',
       title:'Compra y usa '+pick.title,
       moneyAfter:pick.balance,
       partial:true,
       reason:`${pick.title} sube ${HAND_NAMES[pick.hand]} (ya en nivel ${maxLevel}) por $${pick.price} sin perder interés (quedan $${pick.balance}).`,
       visiblePurchase:{offerId:pick.id,kind:'consumable'},
      },
     };
    }
   }
  }
 }
 return null;
}

/** Score direct surplus/emergency scoring jokers (after core xMults and swaps in the unified pool). */
function scoreSurplusScorer(
 state:GameStateV02,
 available:ShopOption[],
 purchases:Map<string,number>,
 reserve:number,
 objective?:ShopPlan,
 allowZeroLossEmergency=false
):ScoredCandidate|null {
 const owned=value(state.observed.jokers),slots=value(state.observed.resources.jokerSlots);
 const shelf=value(state.observed.shop),money=value(state.observed.money);
 if(!owned||slots===undefined||slots<=owned.length||!shelf||money===undefined||objective?.need==='economy'
  ||owned.some(j=>j.catalogId==='stencil'))return null;
 const ante=shopAnte(state);
 const needsMult=!hasMultOrXMultJoker(owned);
 const picks=available.flatMap(option=>{
  const {fit,price}=option,after=purchases.get(option.id);
  if(option.kind!=='joker'||!fit||price===null||price<=0||after===undefined
   ||!fit.roles.some(role=>QUICK_SHOP_POLICY.scoringRoles.includes(role)))return [];
  const offer=shelf.cardOffers.find(card=>card.offerId===option.id);
  if(!offer||isDecayingFlatSkippedLate(state,offer.catalogId,ante))return [];
  const stickers=value(offer.stickers),profile=FIT_PROFILES[fit.id];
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
  const scalingMult=inSurplus&&SCALING_MULT_JOKERS.has(offer.catalogId)&&fit.readiness!=='unavailable';
  const trial=inSurplus&&fit.readiness==='unknown'&&['odd','even','pair','faces'].includes(profile.condition)
   &&slots-owned.length>=2&&price<=4&&(ante??Infinity)<=4;
  if(!ready&&!scalingMult&&!trial)return [];
  const multBoost=needsMult&&fit.roles.some(role=>role==='mult'||role==='xmult')?1:0;
  return [{option,after,price,ready:ready||scalingMult,multBoost,detail:profile.detail,score:fit.score??0}];
 });
 const best=picks.sort((a,b)=>b.multBoost-a.multBoost||Number(b.ready)-Number(a.ready)||b.score-a.score||a.price-b.price
  ||a.option.id.localeCompare(b.option.id))[0];
 if(!best)return null;
 const caution=best.ready?'':' No está confirmado que puedas activarlo en la próxima mano.';
 return {
  score:60+(best.multBoost?15:0)+(best.ready?8:0)+Math.min(10,best.score/5),
  rec:{
   kind:'plan',
   title:'Compra '+best.option.title,
   moneyAfter:best.after,
   partial:true,
   visiblePurchase:{offerId:best.option.id,kind:'joker'},
   reason:`${best.detail}${caution} Cuesta $${best.price} y quedan $${best.after}.`,
  },
 };
}

/** Unified utility-ranked shop advice when the next blind cannot be simulated completely.
 * Separates shelf-card candidates (which $0 reroll would wipe) from persistent offers (packs/vouchers)
 * and evaluates shelf cards on one comparable utility scale so decaying jokers never preempt core xMults. */
export function recommendVisibleShop(
 state:GameStateV02,
 plans:ShopSequencePlan[],
 reveals:ShopReveal[],
 objective?:ShopPlan
):ShopRecommendation {
 const missing=missingShopInput(state),shelf=value(state.observed.shop);
 if(objective?.need==='save')return freePack(state)??{kind:'hold',reason:'Pasa a la siguiente ronda y conserva el saldo para otra tienda.'};
 if(state.observed.money.status==='unknown'||state.observed.jokers.status==='unknown'||!shelf)
  return missing??{kind:'compare',title:'Completa las ofertas',reason:'Registra los artículos visibles para comparar la tienda.'};

 const money=state.observed.money.value,direct=availableDirectUses(state,plans,objective);
 // Immediate guaranteed net cash (Hermit / Temperance) is measurable even when boss/deck are unknown.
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

 // Strictly $0 free jokers / free packs / missing-price guards resolve before any paid ranking.
 if(bestFree){
  const preparation=bestFree.fit?.signals.find(signal=>signal.id==='preparation')?.text;
  const benefit=preparation??recommendation.planReason;
  return {kind:'plan',title:'Compra '+bestFree.title,moneyAfter:purchases.get(bestFree.id)!,partial:true,
   reason:['Cuesta $0.',benefit].filter(Boolean).join(' '),visiblePurchase:{offerId:bestFree.id,kind:'joker'}};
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
 const interestReserve=rawInterestReserve!==null&&rawInterestReserve>25&&anteNow!==null&&anteNow>=2&&lacksMult
  ?25:rawInterestReserve;
 const finalBoss=isFinalBossShop(state)&&!ownsCashScalingJoker(state);

 // Project 3-round economy horizon once for both shelf economy jokers and economy vouchers.
 let bestEconJoker:ScoredCandidate|null=null;
 let bestEconVoucher:{offerId:string;title:string;moneyAfter:number;horizon:number;baseHorizon:number}|null=null;
 if(objective?.need!=='score'){
  const baseHorizon=projectEconomicHorizon(state,money,3,false);
  if(baseHorizon!==null){
   let econJokerBest:{offerId:string;title:string;moneyAfter:number;horizon:number}|null=null;
   for(const plan of plans){
    const action=plan.actions[0],balanceAfter=plan.balances.at(-1);
    if(plan.actions.length!==1||typeof balanceAfter!=='number')continue;
    if(objective?.purchaseReserve!==undefined&&balanceAfter<objective.purchaseReserve)continue;
    if(action?.type==='buy'){
     const card=shelf.cardOffers.find(item=>item.offerId===action.offerId);
     if(!card||card.kind!=='joker'||!ECON_JOKERS.has(card.catalogId))continue;
     if(value(card.stickers)?.includes('rental'))continue;
     const h=projectEconomicHorizon(plan.state,balanceAfter,3,false);
     if(h!==null&&h>baseHorizon&&(!econJokerBest||h>econJokerBest.horizon)){
      econJokerBest={offerId:card.offerId,title:jokerName(card.catalogId),moneyAfter:balanceAfter,horizon:h};
     }
    }else if(action?.type==='buy_voucher'){
     const v=shelf.voucherOffers?.find(item=>item.offerId===action.offerId);
     if(!v||!ECON_VOUCHERS.has(v.catalogId))continue;
     const h=projectEconomicHorizon(plan.state,balanceAfter,3,false);
     const prematureCapJump=anteNow!==null&&anteNow<=2&&lacksMult&&(h!==null&&h-baseHorizon<=3);
     if(h!==null&&h>baseHorizon&&!prematureCapJump&&(!bestEconVoucher||h>bestEconVoucher.horizon)){
      const title=VOUCHER_CATALOG.find(item=>item.id===v.catalogId)?.name??v.catalogId;
      bestEconVoucher={offerId:v.offerId,title,moneyAfter:balanceAfter,horizon:h,baseHorizon};
     }
    }
   }
   if(econJokerBest){
    bestEconJoker={
     score:130+Math.min(20,econJokerBest.horizon-baseHorizon),
     rec:{
      kind:'plan',title:'Compra '+econJokerBest.title,moneyAfter:econJokerBest.moneyAfter,partial:true,
      reason:`Inversión económica conservadora a 3 rondas (sin manos sobrantes): proyecta $${econJokerBest.horizon} frente a $${baseHorizon} al conservar.`,
      visiblePurchase:{offerId:econJokerBest.offerId,kind:'joker'},
     },
    };
   }
  }
 }

 // Stage 1: Unified utility pool of shelf-card actions (must be evaluated BEFORE $0 reroll wipes them).
 const shelfCandidates:ScoredCandidate[]=[];
 const push=(c:ScoredCandidate|null)=>{if(c)shelfCandidates.push(c);};
 push(scoreCoreShelfJoker(state,options,purchases,interestReserve,objective));
 push(scoreFallbackJokerSwap(state,options,interestReserve,objective));
 push(bestEconJoker);
 push(scoreHologramPlayingCard(state,interestReserve,objective));
 push(scoreDirectPlanetPurchase(state,direct,interestReserve,objective));
 push(scoreZeroRiskGeneratorTarot(state,interestReserve,objective));

 // Context-preferred paid joker competes cleanly inside the unified pool (never preempts core xMults
 // and ignores decaying flat jokers like Ice Cream/Popcorn in Ante 4+ when already covered).
 if(preferred&&preferred.kind==='joker'&&preferred.price!==null&&preferred.price>0){
  const prefOffer=shelf.cardOffers.find(c=>c.offerId===preferred.id);
  const skipDecaying=prefOffer?isDecayingFlatSkippedLate(state,prefOffer.catalogId,anteNow):false;
  if(!skipDecaying){
   const preparation=preferred.fit?.signals.find(signal=>signal.id==='preparation')?.text;
   const benefit=preparation??recommendation.planReason;
   push({
    score:75+(preferred.fit?.readiness==='ready'?10:0),
    rec:{
     kind:'plan',
     title:'Compra '+preferred.title,
     moneyAfter:purchases.get(preferred.id)!,
     partial:true,
     reason:[`Cuesta $${preferred.price}.`,benefit].filter(Boolean).join(' '),
     visiblePurchase:{offerId:preferred.id,kind:'joker'},
    },
   });
  }
 }

 if(shelfCandidates.length){
  shelfCandidates.sort((a,b)=>b.score-a.score);
  return shelfCandidates[0]!.rec;
 }

 // Stage 2: Free $0 reroll once no valuable shelf card would be wiped out (packs & vouchers stay on shelf).
 const freeReroll=reveals.find(reveal=>reveal.kind==='reroll'&&reveal.price===0&&reveal.conditional);
 if(freeReroll)return {kind:'reroll',reason:'Renueva por $0 y registra las cartas nuevas para volver a comparar.'};

 // Stage 3: Persistent shop offers (economy/context/resource/scaling vouchers & booster packs).
 if(bestEconVoucher){
  return {
   kind:'plan',title:'Compra '+bestEconVoucher.title,moneyAfter:bestEconVoucher.moneyAfter,partial:true,
   reason:`Inversión económica conservadora a 3 rondas (sin manos sobrantes): proyecta $${bestEconVoucher.horizon} frente a $${bestEconVoucher.baseHorizon} al conservar.`,
   visiblePurchase:{offerId:bestEconVoucher.offerId,kind:'voucher'},
  };
 }
 if(preferred&&preferred.kind==='voucher'&&preferred.price!==null){
  const benefit=recommendation.planReason;
  const price=preferred.price===0?'Cuesta $0.':`Cuesta $${preferred.price}.`;
  return {
   kind:'plan',title:'Compra '+preferred.title,moneyAfter:purchases.get(preferred.id)!,partial:true,
   reason:[price,benefit].filter(Boolean).join(' '),visiblePurchase:{offerId:preferred.id,kind:'voucher'},
  };
 }
 const evPack=packEvShopChoice(state,{simulated:false,objective});
 if(evPack)return evPack;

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

 const nextIsBoss=value(state.observed.nextBlind)?.kind==='boss';
 const emergencyMultNeed=anteNow!==null&&anteNow>=2&&(lacksMult||ownedNow.length<=1||(nextIsBoss&&ownedNow.length<=2));
 if(interestReserve!==null){
  const reserve=Math.max(interestReserve,objective?.purchaseReserve??0);
  const surplus=money-reserve;
  if(surplus>0||emergencyMultNeed){
   const scorer=scoreSurplusScorer(state,available,purchases,reserve,objective,emergencyMultNeed);
   if(scorer)return scorer.rec;
  }
  if(surplus>0){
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
 const primaryHand=observedPrimaryHand(state);
 const hasConstellation=state.observed.jokers.value.some(j=>j.catalogId==='constellation');
 const planets=direct.filter(offer=>offer.hand!==undefined),planet=planets[0];
 if(objective?.need!=='economy'&&!primaryHand&&!hasConstellation&&!finalBoss&&planets.length===1&&planet?.hand){
  return {kind:'hold',reason:`Guarda los $${money}. Si juegas ${HAND_NAMES[planet.hand]}, compra y usa ${planet.title} por $${planet.price}. Te quedan $${planet.balance}.`};
 }
 return {kind:'hold',reason:'Pasa a la siguiente ronda con tu saldo. Las compras visibles todavía no justifican gastar por su efecto y coste.'};
}

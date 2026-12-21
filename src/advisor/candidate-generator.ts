import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {counterSpecs} from '../catalog/joker-counters.js';
import {voucherResources} from '../catalog/vouchers.js';
import {valueFact} from '../rules/core.js';
import {creditLimit} from '../rules/economic-jokers.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {HAND_LEVEL_DELTAS} from '../rules/random-jokers.js';
import {applyShopAction,shopPurchaseInstanceId} from '../rules/shop.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import type {CurrentShopOffer,Fact,GameStateV02,JokerInstance} from '../state/model.js';
import type {CandidateAction} from './decision-contract.js';
import {evaluatePackOfferEv} from './pack-ev.js';
import type {PackEvAssessment,PackEvContext,PackFamily} from './pack-ev.js';
import {
 ECON_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,UNMODELED_ACTIVE_ECON_JOKERS,
 interestLost,jokerName,
} from './shop-fallback.js';

const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;
const PLAYING_CARD_CODE=/^[SHDC]_(?:[2-9]|10|[JQKA]|T)$/;
const INSTANT_TAROTS=new Set([
 'c_fool','c_high_priestess','c_emperor','c_hermit',
 'c_wheel_of_fortune','c_temperance','c_judgement',
]);
const REVEAL_TAROTS=new Set(['c_emperor','c_high_priestess','c_judgement','c_wheel_of_fortune']);

export interface GeneratedShopCandidate {
 action:CandidateAction;
 projectedState:GameStateV02;
 packEv?:PackEvAssessment|undefined;
 immediateNetCashGain?:number|undefined;
 targetHand?:HandId|undefined;
 offerLabel?:string|undefined;
 boughtJokerCatalogId?:string|undefined;
 boughtJokerEdition?:string|undefined;
 boughtJokerStickers?:readonly string[]|undefined;
 soldJokerCatalogId?:string|undefined;
}

function defaultFreshCounters(catalogId:string):Record<string,Fact<number>> {
 const specs=counterSpecs(catalogId);
 const out:Record<string,Fact<number>>={};
 for(const [key,spec] of Object.entries(specs)){
  out[key]=valueFact(spec.initial);
 }
 if(catalogId==='green_joker')out.greenMult=valueFact(0);
 return out;
}

function makeBoughtJokerInstance(offer:CurrentShopOffer):JokerInstance {
 const price=value(offer.price)??ALL_JOKER_FACTS[offer.catalogId]?.price??4;
 const baseSell=ALL_JOKER_FACTS[offer.catalogId]?.sell??Math.max(1,Math.floor(price/2));
 return {
  instanceId:`shadow-${offer.offerId}`,
  catalogId:offer.catalogId,
  edition:offer.edition,
  stickers:offer.stickers,
  sellValue:valueFact(baseSell),
  counters:offer.counters?structuredClone(offer.counters):defaultFreshCounters(offer.catalogId),
 };
}

function projectJokerPurchase(state:GameStateV02,offer:CurrentShopOffer,price:number):{state:GameStateV02;basis:'h2_projected'|'h2_observed_partial'} {
 const owned=value(state.observed.jokers)??[];
 const h2=applyShopAction(state,{type:'buy',offerId:offer.offerId,instanceId:shopPurchaseInstanceId(offer.offerId,owned)},{expectedRevision:state.revision,updatedAt:state.updatedAt});
 if(h2.ok)return {state:h2.value.state as GameStateV02,basis:'h2_projected'};
 const next=structuredClone(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money-price);
 const jokers=[...(value(next.observed.jokers)??[])];
 jokers.push(makeBoughtJokerInstance(offer));
 next.observed.jokers=valueFact(jokers);
 if(value(offer.edition)==='negative'){
  const slots=value(next.observed.resources.jokerSlots);
  if(slots!==undefined)next.observed.resources.jokerSlots=valueFact(slots+1);
 }
 return {state:next,basis:'h2_observed_partial'};
}

function projectJokerSwap(
 state:GameStateV02,
 sellJoker:JokerInstance,
 sellValue:number,
 buyOffer:CurrentShopOffer,
 price:number,
):{state:GameStateV02;basis:'h2_projected'|'h2_observed_partial'} {
 const soldH2=applyShopAction(state,{type:'sell',instanceId:sellJoker.instanceId},{expectedRevision:state.revision,updatedAt:state.updatedAt});
 if(soldH2.ok){
  const remaining=value(soldH2.value.state.observed.jokers)??[];
  const boughtH2=applyShopAction(soldH2.value.state,{type:'buy',offerId:buyOffer.offerId,instanceId:shopPurchaseInstanceId(buyOffer.offerId,remaining)},{expectedRevision:soldH2.value.state.revision,updatedAt:state.updatedAt});
  if(boughtH2.ok)return {state:boughtH2.value.state as GameStateV02,basis:'h2_projected'};
 }
 const next=structuredClone(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money+sellValue-price);
 const jokers=(value(next.observed.jokers)??[]).filter(j=>j.instanceId!==sellJoker.instanceId);
 jokers.push(makeBoughtJokerInstance(buyOffer));
 next.observed.jokers=valueFact(jokers);
 return {state:next,basis:'h2_observed_partial'};
}

function projectPlanetBuyUse(state:GameStateV02,hand:HandId,price:number):GameStateV02 {
 const next=structuredClone(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money-price);
 const hb=value(next.observed.handBases);
 const [baseC,baseM]=HAND_BASES[hand];
 const [dC,dM]=HAND_LEVEL_DELTAS[hand];
 if(hb&&'values' in hb){
  const cur=value(hb.values[hand])??{level:1,chips:baseC,mult:baseM};
  hb.values[hand]=valueFact({level:cur.level+1,chips:cur.chips+dC,mult:cur.mult+dM});
 } else {
  const values=Object.fromEntries(
   (Object.keys(HAND_BASES) as HandId[]).map(h=>{
    const [c,m]=HAND_BASES[h];
    const bump=h===hand;
    return [h,valueFact({level:bump?2:1,chips:bump?c+dC:c,mult:bump?m+dM:m})];
   }),
  );
  next.observed.handBases=valueFact({values} as Extract<typeof next.observed.handBases,{status:'known'}>['value']);
 }
 // Constellation gains +X0.1 Mult per Planet used.
 const jokers=value(next.observed.jokers);
 if(jokers){
  for(const j of jokers){
   if(j.catalogId==='constellation'&&j.counters.x100?.status==='known'){
    j.counters.x100=valueFact(j.counters.x100.value+10);
   }
  }
 }
 return next;
}

function projectVoucherBuy(state:GameStateV02,offerId:string,catalogId:string,price:number):{state:GameStateV02;basis:'h2_projected'|'h2_observed_partial'} {
 const h2=applyVoucherPurchase(state,{type:'buy_voucher',offerId},{expectedRevision:state.revision,updatedAt:state.updatedAt});
 if(h2.ok)return {state:h2.value.state as GameStateV02,basis:'h2_projected'};
 const next=structuredClone(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money-price);
 const extra=value(next.observed.outOfScope);
 if(extra&&!extra.vouchers.includes(catalogId)){
  const beforeRes=voucherResources('blue',extra.vouchers);
  extra.vouchers=[...extra.vouchers,catalogId];
  const afterRes=voucherResources('blue',extra.vouchers);
  const hands=value(next.observed.resources.handsPerRound);
  const discards=value(next.observed.resources.discardsPerRound);
  const handSize=value(next.observed.resources.handSize);
  const slots=value(next.observed.resources.jokerSlots);
  if(hands!==undefined)next.observed.resources.handsPerRound=valueFact(Math.max(1,hands+(afterRes.hands-beforeRes.hands)));
  if(discards!==undefined)next.observed.resources.discardsPerRound=valueFact(Math.max(0,discards+(afterRes.discards-beforeRes.discards)));
  if(handSize!==undefined)next.observed.resources.handSize=valueFact(Math.max(1,handSize+(afterRes.handSize-beforeRes.handSize)));
  if(slots!==undefined&&catalogId==='v_antimatter')next.observed.resources.jokerSlots=valueFact(slots+1);
 }
 return {state:next,basis:'h2_observed_partial'};
}

function projectCashDeltaState(state:GameStateV02,deltaMoney:number):GameStateV02 {
 const next=structuredClone(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money+deltaMoney);
 return next;
}

function isScalingOrEcon(catalogId:string):boolean {
 return TIER2_SCALING_JOKERS.has(catalogId)||TIER3_XMULT_JOKERS.has(catalogId)
  ||ECON_JOKERS.has(catalogId)||UNMODELED_ACTIVE_ECON_JOKERS.has(catalogId);
}

/** Generate a single unified set of legal, affordable CandidateActions for a shop state.
 * Every category (buy joker, swap joker, planet, tarot, playing card, voucher, pack, reroll,
 * meaningful sell, hold) enters the same list so they compete on one normalized utility scale. */
export function generateShopCandidates(
 state:GameStateV02,
 packContext:PackEvContext={simulated:false},
):GeneratedShopCandidate[] {
 if(state.phase!=='shop')return [];
 const money=value(state.observed.money);
 const shop=value(state.observed.shop);
 if(money===undefined||!shop)return [];

 const owned=value(state.observed.jokers)??[];
 const slots=value(state.observed.resources.jokerSlots)??5;
 const hasSlot=owned.length<slots;
 const debtFloor=-creditLimit(state);
 const canAfford=(cost:number)=>money-cost>=debtFloor;
 const ctx=value(state.observed.jokerContext);
 const consumables=value(ctx?.consumables)??[];
 const consumableSlots=value(ctx?.consumableSlots)??2;
 const hasConsRoom=consumables.length<consumableSlots;
 const ownedSellSum=owned.reduce((s,j)=>s+Math.max(0,value(j.sellValue)??0),0);

 const candidates:GeneratedShopCandidate[]=[{
  action:{
   actionId:'hold',
   kind:'hold',
   revealsHiddenInfo:false,
   price:0,
   moneyAfter:money,
   interestLost:0,
   legalBasis:'h2_projected',
   steps:['Siguiente ronda'],
   metadata:{},
  },
  projectedState:structuredClone(state),
 }];

 // 1. Shelf card offers (Jokers, Planets, Tarots, Playing Cards).
 for(const offer of shop.cardOffers){
  const price=value(offer.price);
  if(price===undefined)continue;

  if(offer.kind==='joker'){
   const ed=value(offer.edition)??'base';
   const stickers=value(offer.stickers)??[];
   const fitsDirectly=hasSlot||ed==='negative';
   if(fitsDirectly&&canAfford(price)){
    const proj=projectJokerPurchase(state,offer,price);
    candidates.push({
     action:{
      actionId:`buy_joker:${offer.offerId}`,
      kind:'buy_joker',
      revealsHiddenInfo:false,
      offerId:offer.offerId,
      price,
      moneyAfter:money-price,
      interestLost:interestLost(state,money,money-price),
      legalBasis:proj.basis,
      steps:[`Compra ${offer.label||jokerName(offer.catalogId)}`],
      metadata:{isFree:price===0,catalogId:offer.catalogId},
     },
     projectedState:proj.state,
     offerLabel:offer.label||jokerName(offer.catalogId),
     boughtJokerCatalogId:offer.catalogId,
     boughtJokerEdition:ed,
     boughtJokerStickers:stickers,
    });
   } else if(!fitsDirectly&&owned.length>=slots){
    // Atomic sell -> buy swaps for full joker trays (skip eternal jokers and identical no-upgrade swaps).
    for(const held of owned){
     const heldStickers=value(held.stickers)??[];
     if(heldStickers.includes('eternal'))continue;
     if(held.catalogId===offer.catalogId&&(value(held.edition)??'base')===ed)continue;
     const sellVal=value(held.sellValue)??0;
     const netCost=price-sellVal;
     if(!canAfford(netCost))continue;
     const proj=projectJokerSwap(state,held,sellVal,offer,price);
     const sellLabel=jokerName(held.catalogId);
     const buyLabel=offer.label||jokerName(offer.catalogId);
     candidates.push({
      action:{
       actionId:`swap_joker:${held.instanceId}:${offer.offerId}`,
       kind:'swap_joker',
       revealsHiddenInfo:false,
       offerId:offer.offerId,
       sellInstanceId:held.instanceId,
       price:Math.max(0,netCost),
       moneyAfter:money-netCost,
       interestLost:interestLost(state,money,money-netCost),
       legalBasis:proj.basis,
       steps:[`Vende ${sellLabel}`,`Compra ${buyLabel}`],
       metadata:{
        isFree:price===0,
        catalogId:offer.catalogId,
        sellsAstronomer:held.catalogId==='astronomer',
        sellsScalingOrEcon:isScalingOrEcon(held.catalogId),
       },
      },
      projectedState:proj.state,
      offerLabel:buyLabel,
      boughtJokerCatalogId:offer.catalogId,
      boughtJokerEdition:ed,
      boughtJokerStickers:stickers,
      soldJokerCatalogId:held.catalogId,
     });
    }
   }
   continue;
  }

  if(!canAfford(price))continue;

  // Planet direct buy+use.
  const planetHand=PLANET_HANDS[offer.catalogId];
  if(planetHand){
   const proj=projectPlanetBuyUse(state,planetHand,price);
   candidates.push({
    action:{
     actionId:`buy_use_planet:${offer.offerId}`,
     kind:'buy_use_planet',
     revealsHiddenInfo:false,
     offerId:offer.offerId,
     price,
     moneyAfter:money-price,
     interestLost:interestLost(state,money,money-price),
     legalBasis:'h2_observed_partial',
     steps:[`Compra y usa ${offer.label||offer.catalogId}`],
     metadata:{isFree:price===0,catalogId:offer.catalogId},
    },
    projectedState:proj,
    targetHand:planetHand,
    offerLabel:offer.label||offer.catalogId,
   });
   continue;
  }

  // Instant usable Tarots (Hermit, Temperance, Emperor, High Priestess, Judgement, Wheel, Fool).
  if(INSTANT_TAROTS.has(offer.catalogId)){
   if((offer.catalogId==='c_emperor'||offer.catalogId==='c_high_priestess')&&!hasConsRoom)continue;
   if(offer.catalogId==='c_judgement'&&!hasSlot)continue;
   if(offer.catalogId==='c_wheel_of_fortune'&&owned.length===0)continue;
   let netCashGain=-price;
   if(offer.catalogId==='c_hermit'){
    netCashGain=Math.min(20,Math.max(0,money-price))-price;
   } else if(offer.catalogId==='c_temperance'){
    netCashGain=Math.min(50,ownedSellSum)-price;
   }
   const moneyAfter=money+netCashGain;
   candidates.push({
    action:{
     actionId:`buy_use_tarot:${offer.offerId}`,
     kind:'buy_use_tarot',
     revealsHiddenInfo:REVEAL_TAROTS.has(offer.catalogId),
     offerId:offer.offerId,
     price,
     moneyAfter,
     interestLost:interestLost(state,money,moneyAfter),
     legalBasis:'h2_observed_partial',
     steps:[`Compra y usa ${offer.label||offer.catalogId}`],
     metadata:{isFree:price===0,catalogId:offer.catalogId},
    },
    projectedState:projectCashDeltaState(state,netCashGain),
    immediateNetCashGain:netCashGain,
    offerLabel:offer.label||offer.catalogId,
   });
   continue;
  }

  // Magic Trick / Illusion playing card purchase.
  if(PLAYING_CARD_CODE.test(offer.catalogId)){
   const proj=projectCashDeltaState(state,-price);
   // Hologram gains +X0.25 Mult when a playing card is added to the deck.
   const jokers=value(proj.observed.jokers);
   if(jokers){
    for(const j of jokers){
     if(j.catalogId==='hologram'&&j.counters.x100?.status==='known'){
      j.counters.x100=valueFact(j.counters.x100.value+25);
     }
    }
   }
   candidates.push({
    action:{
     actionId:`buy_playing_card:${offer.offerId}`,
     kind:'buy_playing_card',
     revealsHiddenInfo:false,
     offerId:offer.offerId,
     price,
     moneyAfter:money-price,
     interestLost:interestLost(state,money,money-price),
     legalBasis:'h2_observed_partial',
     steps:[`Compra ${offer.label||offer.catalogId}`],
     metadata:{isFree:price===0,catalogId:offer.catalogId},
    },
    projectedState:proj,
    offerLabel:offer.label||offer.catalogId,
   });
  }
 }

 // 2. Voucher offers.
 for(const offer of shop.voucherOffers??[]){
  const price=value(offer.price);
  if(price===undefined||!canAfford(price))continue;
  const proj=projectVoucherBuy(state,offer.offerId,offer.catalogId,price);
  candidates.push({
   action:{
    actionId:`buy_voucher:${offer.offerId}`,
    kind:'buy_voucher',
    revealsHiddenInfo:false,
    offerId:offer.offerId,
    price,
    moneyAfter:money-price,
    interestLost:interestLost(state,money,money-price),
    legalBasis:proj.basis,
    steps:[`Compra vale ${offer.catalogId}`],
    metadata:{isFree:price===0,catalogId:offer.catalogId},
   },
   projectedState:proj.state,
   offerLabel:offer.catalogId,
  });
 }

 // 3. Booster Pack offers (always reveals hidden contents; attaches closed-form pool EV).
 for(const offer of shop.packOffers??[]){
  const price=value(offer.price);
  if(price===undefined||!canAfford(price))continue;
  const packDef=BOOSTER_CATALOG.find(p=>p.id===offer.catalogId);
  const family=packDef?.family as PackFamily|undefined;
  const packEv=price>0?evaluatePackOfferEv(state,offer,packContext)??undefined:undefined;
  candidates.push({
   action:{
    actionId:`open_pack:${offer.offerId}`,
    kind:'open_pack',
    revealsHiddenInfo:true,
    offerId:offer.offerId,
    price,
    moneyAfter:money-price,
    interestLost:interestLost(state,money,money-price),
    legalBasis:'h2_observed_partial',
    steps:[`Abre ${packDef?.name??offer.catalogId}`],
    metadata:{
     isFree:price===0,
     catalogId:offer.catalogId,
     ...(family?{packFamily:family}:{}),
    },
   },
   projectedState:projectCashDeltaState(state,-price),
   packEv,
   offerLabel:packDef?.name??offer.catalogId,
  });
 }

 // 4. Reroll.
 const rerollCost=value(ctx?.visibleRerollCost)??value(ctx?.rerollCost);
 if(rerollCost!==undefined&&canAfford(rerollCost)){
  candidates.push({
   action:{
    actionId:'reroll',
    kind:'reroll',
    revealsHiddenInfo:true,
    price:rerollCost,
    moneyAfter:money-rerollCost,
    interestLost:interestLost(state,money,money-rerollCost),
    legalBasis:'h2_observed_partial',
    steps:['Renueva la tienda'],
    metadata:{isFree:rerollCost===0},
   },
   projectedState:projectCashDeltaState(state,-rerollCost),
  });
 }

 // 5. Strategic standalone Joker sales (only when freeing Stencil slot, clearing Rental/Egg/Diet Cola, or crossing an interest threshold).
 const ownsStencil=owned.some(j=>j.catalogId==='stencil');
 for(const held of owned){
  const stickers=value(held.stickers)??[];
  if(stickers.includes('eternal'))continue;
  const sellVal=value(held.sellValue)??0;
  const crossesInterest=Math.floor((money+sellVal)/5)>Math.floor(money/5)&&money<25;
  const specialSale=stickers.includes('rental')||held.catalogId==='egg'||held.catalogId==='diet_cola'||(ownsStencil&&held.catalogId!=='stencil');
  if(!specialSale&&!crossesInterest)continue;
  const soldH2=applyShopAction(state,{type:'sell',instanceId:held.instanceId},{expectedRevision:state.revision,updatedAt:state.updatedAt});
  const projState=soldH2.ok?soldH2.value.state as GameStateV02:(()=>{
   const next=structuredClone(state);
   next.observed.money=valueFact(money+sellVal);
   next.observed.jokers=valueFact(owned.filter(j=>j.instanceId!==held.instanceId));
   return next;
  })();
  candidates.push({
   action:{
    actionId:`sell_joker:${held.instanceId}`,
    kind:'sell_joker',
    revealsHiddenInfo:false,
    sellInstanceId:held.instanceId,
    price:0,
    moneyAfter:money+sellVal,
    interestLost:0,
    legalBasis:soldH2.ok?'h2_projected':'h2_observed_partial',
    steps:[`Vende ${jokerName(held.catalogId)}`],
    metadata:{
     catalogId:held.catalogId,
     sellsAstronomer:held.catalogId==='astronomer',
     sellsScalingOrEcon:isScalingOrEcon(held.catalogId),
    },
   },
   projectedState:projState,
   immediateNetCashGain:sellVal,
   soldJokerCatalogId:held.catalogId,
  });
 }

 return candidates;
}

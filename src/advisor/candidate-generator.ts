import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {deckDefinition} from '../catalog/decks.js';
import {ENGINE_RULESET,GAME_VERSION,HAND_BASES,jokerDefinition} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {counterSpecs} from '../catalog/joker-counters.js';
import {stakeDefinition} from '../catalog/stakes.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {supportedOwnedVouchers,voucherResources,voucherShopSlots} from '../catalog/vouchers.js';
import {synchronizeResourceFacts,valueFact} from '../rules/core.js';
import {creditLimit} from '../rules/economic-jokers.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {HAND_LEVEL_DELTAS} from '../rules/random-jokers.js';
import {applyShopAction,freshJokerInstance,shopPurchaseInstanceId} from '../rules/shop.js';
import {quoteShopPrice} from '../rules/shop-pricing.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import type {CurrentShopOffer,Fact,GameStateV02,JokerInstance} from '../state/model.js';
import type {CandidateAction} from './decision-contract.js';
import {evaluatePackOfferEv} from './pack-ev.js';
import type {PackEvAssessment,PackEvContext,PackFamily} from './pack-ev.js';
import {normalizeCanonicalJokerId} from './shadow22/contract.js';
import {
 ECON_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,UNMODELED_ACTIVE_ECON_JOKERS,
 effectiveInterestReserve,interestLost,isFinalBossShop,jokerName,
} from './shop-fallback.js';

const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;
const PLAYING_CARD_CODE=/^[SHDC]_(?:[2-9]|10|[JQKA]|T)$/;
const INSTANT_TAROTS=new Set([
 'c_fool','c_high_priestess','c_emperor','c_hermit',
 'c_wheel_of_fortune','c_temperance','c_judgement',
]);
const REVEAL_TAROTS=new Set(['c_emperor','c_high_priestess','c_judgement','c_wheel_of_fortune']);
const ALLOWED_SHOP_EDITIONS=new Set(['base','foil','holographic','polychrome','negative']);
const ALLOWED_SHOP_STICKERS=new Set(['eternal','perishable','rental']);
const SPECIAL_SWAP_JOKERS=new Set(['astronomer','chaos','diet_cola','invisible','campfire','turtle_bean']);
const SELL_SELF_HOOK_JOKERS=new Set([...SPECIAL_SWAP_JOKERS,'credit_card']);
const HARD_H2_SHOP_ERROR_CODES=new Set([
 'no_slots','insufficient_money','eternal_joker','missing_offer','missing_joker','unsupported_offer',
 'voucher_already_owned','missing_prerequisite',
]);
const DECK_SHARE_STUB:GameStateV02['observed']['deck']={status:'unknown',reason:'shop-projection-share'};

function hasHardH2Error(errors:readonly {code:string}[]):boolean {
 return errors.some(e=>HARD_H2_SHOP_ERROR_CODES.has(e.code));
}

function remainingCreditLimit(jokers:readonly JokerInstance[]):number {
 return jokers.filter(j=>normalizeCanonicalJokerId(j.catalogId)==='credit_card').length*20;
}

function stripHeavyDeck(state:GameStateV02):{light:GameStateV02;deck:GameStateV02['observed']['deck'];stripped:boolean} {
 const deck=state.observed.deck;
 if(deck.status==='known'&&'cards' in deck.value){
  return {light:{...state,observed:{...state.observed,deck:DECK_SHARE_STUB}},deck,stripped:true};
 }
 return {light:state,deck,stripped:false};
}

function cloneStateSharingDeck(state:GameStateV02):GameStateV02 {
 const {light,deck,stripped}=stripHeavyDeck(state);
 const cloned=structuredClone(light);
 if(stripped)cloned.observed.deck=deck;
 return cloned;
}

/** Pre-check state-level H2 preconditions once per shop call so fast swaps avoid repeated full validateState passes. */
function isShopH2SwapBaseValid(state:GameStateV02):boolean {
 const obs=state.observed;
 if(state.phase!=='shop'||state.rulesetId!==ENGINE_RULESET)return false;
 if(value(obs.gameVersion)!==GAME_VERSION||value(obs.gamePlatform)!=='pc-steam')return false;
 if(value(obs.modsPresent)!==false)return false;
 const deckId=value(obs.deckId);
 const stakeId=value(obs.stakeId);
 if(!deckId||!deckDefinition(deckId)||!stakeId)return false;
 const stake=stakeDefinition(stakeId);
 if(!stake)return false;
 const extra=value(obs.outOfScope);
 if(!extra||!supportedOwnedVouchers(extra.vouchers)||extra.consumables.length||extra.pendingTags.length||extra.otherModifiers.length)return false;
 const shop=value(obs.shop);
 if(!shop||shop.cardOffers.length>voucherShopSlots(extra.vouchers))return false;
 const jokers=value(obs.jokers);
 const slots=value(obs.resources.jokerSlots);
 const money=value(obs.money);
 if(!jokers||slots===undefined||money===undefined||!Number.isSafeInteger(money))return false;
 let negatives=0;
 for(const j of jokers){
  if(!jokerDefinition(j.catalogId))return false;
  const ed=value(j.edition);
  const stickers=value(j.stickers);
  if(!ed||!ALLOWED_SHOP_EDITIONS.has(ed)||!stickers||stickers.some(s=>!ALLOWED_SHOP_STICKERS.has(s)))return false;
  if(ed==='negative')negatives++;
  if(stake.level>1&&(stickers.includes('rental')&&!stake.rental||stickers.includes('perishable')&&!stake.perishable||stickers.includes('eternal')&&!stake.eternal))return false;
  if(stickers.includes('eternal')&&stickers.includes('perishable')&&stake.level>1)return false;
  if(stickers.includes('perishable')&&j.counters.perishTally?.status==='known'){
   const rounds=j.counters.perishTally.value;
   if(!Number.isSafeInteger(rounds)||rounds<=0||rounds>5)return false;
  }
  const specs=counterSpecs(j.catalogId);
  for(const key of Object.keys(j.counters)){
   if(!(key==='greenMult'&&j.catalogId==='green_joker')&&key!=='extraSell'&&!(key==='perishTally'&&stickers.includes('perishable'))&&!Object.hasOwn(specs,key))return false;
  }
 }
 const expectedSlots=voucherResources(deckId,extra.vouchers,stakeId).jokerSlots+negatives;
 if(slots!==expectedSlots||jokers.length>slots)return false;
 return true;
}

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

function projectJokerPurchase(state:GameStateV02,offer:CurrentShopOffer,price:number):{state:GameStateV02;basis:'h2_projected'|'h2_observed_partial'}|null {
 const owned=value(state.observed.jokers)??[];
 const {light,deck,stripped}=stripHeavyDeck(state);
 const h2=applyShopAction(light,{type:'buy',offerId:offer.offerId,instanceId:shopPurchaseInstanceId(offer.offerId,owned)},{expectedRevision:state.revision,updatedAt:state.updatedAt});
 if(h2.ok){
  const out=h2.value.state as GameStateV02;
  if(stripped)out.observed.deck=deck;
  return {state:out,basis:'h2_projected'};
 }
 if(hasHardH2Error(h2.errors))return null;
 const next=cloneStateSharingDeck(state);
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
 h2BaseValid:boolean,
 hasTurtleBeanOwned:boolean,
 hasOwnedCampfire:boolean,
 campfiresFastEligible:boolean,
):{state:GameStateV02;basis:'h2_projected'|'h2_observed_partial'}|null {
 const owned=value(state.observed.jokers)??[];
 const buyEd=value(buyOffer.edition);
 const buyStickers=value(buyOffer.stickers);
 const sellEd=value(sellJoker.edition);
 const sellStickers=value(sellJoker.stickers);
 const stakeId=value(state.observed.stakeId);
 const stake=stakeId?stakeDefinition(stakeId):undefined;
 const soldHasSelfHook=SELL_SELF_HOOK_JOKERS.has(sellJoker.catalogId)||sellEd==='negative';
 const campfireFastOk=!hasOwnedCampfire||(!hasTurtleBeanOwned&&campfiresFastEligible&&!soldHasSelfHook);
 const needsFullShopHook=hasTurtleBeanOwned
  ||!campfireFastOk
  ||SPECIAL_SWAP_JOKERS.has(sellJoker.catalogId)
  ||SPECIAL_SWAP_JOKERS.has(buyOffer.catalogId)
  ||Boolean(stake?.perishable&&buyStickers?.includes('perishable'));

 if(needsFullShopHook){
  const {light,deck,stripped}=stripHeavyDeck(state);
  const remaining=owned.filter(j=>j.instanceId!==sellJoker.instanceId);
  const h2=applyShopAction(
   light,
   {
    type:'replace',
    sellInstanceId:sellJoker.instanceId,
    offerId:buyOffer.offerId,
    instanceId:shopPurchaseInstanceId(buyOffer.offerId,remaining),
   },
   {expectedRevision:state.revision,updatedAt:state.updatedAt},
  );
  if(h2.ok){
   const out=h2.value.state as GameStateV02;
   if(stripped)out.observed.deck=deck;
   return {state:out,basis:'h2_projected'};
  }
  if(hasHardH2Error(h2.errors))return null;
 } else if(h2BaseValid&&sellEd&&sellStickers&&buyEd&&buyStickers){
  const money=value(state.observed.money);
  const slots=value(state.observed.resources.jokerSlots);
  const extraSellFact=sellJoker.counters.extraSell;
  const extraSell=extraSellFact?(extraSellFact.status==='known'?extraSellFact.value:undefined):0;
  const sellQuote=extraSell!==undefined
   ?quoteShopPrice(state,{kind:'joker',catalogId:sellJoker.catalogId,edition:sellEd,stickers:sellStickers,extraSell})
   :undefined;
  const buyQuote=jokerDefinition(buyOffer.catalogId)&&buyOffer.kind==='joker'
   &&ALLOWED_SHOP_EDITIONS.has(buyEd)&&!buyStickers.some(s=>!ALLOWED_SHOP_STICKERS.has(s))
   ?quoteShopPrice(state,{kind:'joker',catalogId:buyOffer.catalogId,edition:buyEd,stickers:buyStickers,couponed:'couponed' in buyOffer&&buyOffer.couponed===true})
   :undefined;
  const sellValKnown=value(sellJoker.sellValue);
  const sellMatches=sellValKnown!==undefined&&sellQuote?.sellValue.status==='known'&&sellValKnown===sellQuote.sellValue.value&&!sellStickers.includes('eternal');
  const buyMatches=buyQuote?.price.status==='known'&&buyQuote.sellValue.status==='known'&&price===buyQuote.price.value;
  if(sellMatches&&buyMatches&&money!==undefined&&slots!==undefined){
   const moneyAfterSell=money+sellValKnown;
   const moneyAfterBuy=moneyAfterSell-price;
   const slotsAfterSell=slots-(sellEd==='negative'?1:0);
   const remaining=owned.filter(j=>j.instanceId!==sellJoker.instanceId);
   const creditAfterSell=remainingCreditLimit(remaining);
   const fitsAfterSell=buyEd==='negative'||remaining.length<slotsAfterSell;
   if(!fitsAfterSell||moneyAfterBuy<-creditAfterSell)return null;
   if(Number.isSafeInteger(moneyAfterSell)&&Number.isSafeInteger(moneyAfterBuy)){
    const next=cloneStateSharingDeck(state);
    const nextJokers=value(next.observed.jokers)!;
    const sellIdx=nextJokers.findIndex(j=>j.instanceId===sellJoker.instanceId);
    const nextShop=value(next.observed.shop);
    const offerIdx=nextShop?nextShop.cardOffers.findIndex(o=>o.offerId===buyOffer.offerId):-1;
    if(sellIdx>=0&&nextShop&&offerIdx>=0){
     try {
      nextJokers.splice(sellIdx,1);
      if(hasOwnedCampfire){
       for(const j of nextJokers){
        if(j.catalogId==='campfire'&&j.counters.x100?.status==='known'){
         j.counters.x100=valueFact(j.counters.x100.value+25);
        }
       }
      }
      const instanceId=shopPurchaseInstanceId(buyOffer.offerId,nextJokers);
      const created=freshJokerInstance(buyOffer.catalogId,instanceId,buyEd,next);
      created.sellValue=structuredClone(buyQuote.sellValue);
      if('counters' in buyOffer&&buyOffer.counters)Object.assign(created.counters,structuredClone(buyOffer.counters));
      created.stickers=structuredClone(buyOffer.stickers);
      nextJokers.push(created);
      nextShop.cardOffers.splice(offerIdx,1);
      next.observed.money=valueFact(moneyAfterBuy);
      synchronizeResourceFacts(next);
      next.revision=state.revision+2;
      next.updatedAt=state.updatedAt;
      return {state:next,basis:'h2_projected'};
     } catch {
      // Fall through cleanly to h2_observed_partial on any H2 rule precondition failure.
     }
    }
   }
  }
 }

 // Guard observed legality before partial fallback (never fabricate illegal swaps).
 const moneyObs=value(state.observed.money)??0;
 const slotsObs=value(state.observed.resources.jokerSlots);
 const remainingObs=owned.filter(j=>j.instanceId!==sellJoker.instanceId);
 const effSellEd=sellEd??'base';
 const effBuyEd=buyEd??'base';
 if(sellStickers?.includes('eternal'))return null;
 if(slotsObs!==undefined){
  const slotsAfterSell=slotsObs-(effSellEd==='negative'?1:0);
  if(effBuyEd!=='negative'&&remainingObs.length>=slotsAfterSell)return null;
 }
 if(moneyObs+sellValue-price<-remainingCreditLimit(remainingObs))return null;

 const next=cloneStateSharingDeck(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money+sellValue-price);
 const jokers=(value(next.observed.jokers)??[]).filter(j=>j.instanceId!==sellJoker.instanceId);
 jokers.push(makeBoughtJokerInstance(buyOffer));
 next.observed.jokers=valueFact(jokers);
 if(slotsObs!==undefined){
  const slotDelta=(effBuyEd==='negative'?1:0)-(effSellEd==='negative'?1:0);
  if(slotDelta!==0)next.observed.resources.jokerSlots=valueFact(slotsObs+slotDelta);
 }
 return {state:next,basis:'h2_observed_partial'};
}

function projectJokerSell(
 state:GameStateV02,
 held:JokerInstance,
 sellValue:number,
 h2BaseValid:boolean,
 hasTurtleBeanOwned:boolean,
 hasOwnedCampfire:boolean,
 campfiresFastEligible:boolean,
):{state:GameStateV02;basis:'h2_projected'|'h2_observed_partial'}|null {
 const sellEd=value(held.edition);
 const sellStickers=value(held.stickers);
 if(sellStickers?.includes('eternal'))return null;
 const soldHasSelfHook=SELL_SELF_HOOK_JOKERS.has(held.catalogId)||sellEd==='negative';
 const campfireFastOk=!hasOwnedCampfire||(!hasTurtleBeanOwned&&campfiresFastEligible&&!soldHasSelfHook);
 const canFastSell=h2BaseValid&&!hasTurtleBeanOwned&&!soldHasSelfHook&&campfireFastOk&&Boolean(sellEd&&sellStickers);
 if(canFastSell&&sellEd&&sellStickers){
  const money=value(state.observed.money);
  const extraSellFact=held.counters.extraSell;
  const extraSell=extraSellFact?(extraSellFact.status==='known'?extraSellFact.value:undefined):0;
  const sellQuote=extraSell!==undefined
   ?quoteShopPrice(state,{kind:'joker',catalogId:held.catalogId,edition:sellEd,stickers:sellStickers,extraSell})
   :undefined;
  const sellValKnown=value(held.sellValue);
  const sellMatches=sellValKnown!==undefined&&sellQuote?.sellValue.status==='known'&&sellValKnown===sellQuote.sellValue.value&&!sellStickers.includes('eternal');
  if(sellMatches&&money!==undefined&&Number.isSafeInteger(money+sellValKnown)){
   const next=cloneStateSharingDeck(state);
   const nextJokers=value(next.observed.jokers)!;
   const sellIdx=nextJokers.findIndex(j=>j.instanceId===held.instanceId);
   if(sellIdx>=0){
    try {
     nextJokers.splice(sellIdx,1);
     if(hasOwnedCampfire){
      for(const j of nextJokers){
       if(j.catalogId==='campfire'&&j.counters.x100?.status==='known'){
        j.counters.x100=valueFact(j.counters.x100.value+25);
       }
      }
     }
     next.observed.money=valueFact(money+sellValKnown);
     synchronizeResourceFacts(next);
     next.revision=state.revision+1;
     next.updatedAt=state.updatedAt;
     return {state:next,basis:'h2_projected'};
    } catch {
     // Fall through cleanly to applyShopAction below.
    }
   }
  }
 }
 const {light,deck,stripped}=stripHeavyDeck(state);
 const soldH2=applyShopAction(light,{type:'sell',instanceId:held.instanceId},{expectedRevision:state.revision,updatedAt:state.updatedAt});
 if(soldH2.ok){
  const out=soldH2.value.state as GameStateV02;
  if(stripped)out.observed.deck=deck;
  return {state:out,basis:'h2_projected'};
 }
 if(hasHardH2Error(soldH2.errors))return null;
 const next=cloneStateSharingDeck(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money+sellValue);
 next.observed.jokers=valueFact((value(next.observed.jokers)??[]).filter(j=>j.instanceId!==held.instanceId));
 if(sellEd==='negative'){
  const slotsObs=value(next.observed.resources.jokerSlots);
  if(slotsObs!==undefined)next.observed.resources.jokerSlots=valueFact(slotsObs-1);
 }
 return {state:next,basis:'h2_observed_partial'};
}

function projectPlanetBuyUse(state:GameStateV02,hand:HandId,price:number):GameStateV02 {
 const next=cloneStateSharingDeck(state);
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

function projectVoucherBuy(state:GameStateV02,offerId:string,catalogId:string,price:number):{state:GameStateV02;basis:'h2_projected'|'h2_observed_partial'}|null {
 const extraObs=value(state.observed.outOfScope);
 if(extraObs){
  if(extraObs.vouchers.includes(catalogId))return null;
  const def=VOUCHER_CATALOG.find(v=>v.id===catalogId);
  if(def&&!def.requires.every(req=>extraObs.vouchers.includes(req)))return null;
 }
 const {light,deck,stripped}=stripHeavyDeck(state);
 const h2=applyVoucherPurchase(light,{type:'buy_voucher',offerId},{expectedRevision:state.revision,updatedAt:state.updatedAt});
 if(h2.ok){
  const out=h2.value.state as GameStateV02;
  if(stripped)out.observed.deck=deck;
  return {state:out,basis:'h2_projected'};
 }
 if(hasHardH2Error(h2.errors))return null;
 const next=cloneStateSharingDeck(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money-price);
 const extra=value(next.observed.outOfScope);
 if(extra&&!extra.vouchers.includes(catalogId)){
  const deckId=value(next.observed.deckId)??'blue';
  const stakeId=value(next.observed.stakeId)??'white';
  const beforeRes=voucherResources(deckId,extra.vouchers,stakeId);
  extra.vouchers=[...extra.vouchers,catalogId];
  const afterRes=voucherResources(deckId,extra.vouchers,stakeId);
  const hands=value(next.observed.resources.handsPerRound);
  const discards=value(next.observed.resources.discardsPerRound);
  const handSize=value(next.observed.resources.handSize);
  const slots=value(next.observed.resources.jokerSlots);
  if(hands!==undefined)next.observed.resources.handsPerRound=valueFact(Math.max(1,hands+(afterRes.hands-beforeRes.hands)));
  if(discards!==undefined)next.observed.resources.discardsPerRound=valueFact(Math.max(0,discards+(afterRes.discards-beforeRes.discards)));
  if(handSize!==undefined)next.observed.resources.handSize=valueFact(Math.max(1,handSize+(afterRes.handSize-beforeRes.handSize)));
  if(slots!==undefined&&catalogId==='v_antimatter')next.observed.resources.jokerSlots=valueFact(slots+1);
  // F-02: Project exact (-1 Ante) target reduction for Hieroglyph / Petroglyph so Fast-MC and proxy
  // evaluate the true (ante - 1, hands - 1 / discards - 1) scenario instead of the old Ante target.
  if(catalogId==='v_hieroglyph'||catalogId==='v_petroglyph'){
   const stakeDef=stakeDefinition(stakeId);
   type KnownBlind=Extract<GameStateV02['observed']['nextBlind'],{status:'known'}>['value'];
   const scaleAnteBlind=(blind:KnownBlind):KnownBlind=>{
    if(blind.ante<2||!stakeDef)return blind;
    const prevBase=stakeDef.blindBases[blind.ante-1];
    const nextAnte=blind.ante-1;
    const nextBase=stakeDef.blindBases[nextAnte-1];
    if(prevBase===undefined||nextBase===undefined||prevBase<=0)return blind;
    const curTarget=value(blind.target);
    const scaledTarget=curTarget!==undefined?Math.max(1,Math.round(curTarget*(nextBase/prevBase))):undefined;
    return {
     ...blind,
     ante:nextAnte,
     ...(scaledTarget!==undefined?{target:valueFact(scaledTarget)}:{}),
    };
   };
   const nb=value(next.observed.nextBlind);
   if(nb&&nb.ante>=2)next.observed.nextBlind=valueFact(scaleAnteBlind(nb));
   const vb=value(next.observed.visibleBoss);
   if(vb&&vb.ante>=2)next.observed.visibleBoss=valueFact(scaleAnteBlind(vb));
  }
 }
 return {state:next,basis:'h2_observed_partial'};
}

function projectCashDeltaState(state:GameStateV02,deltaMoney:number):GameStateV02 {
 const next=cloneStateSharingDeck(state);
 const money=value(next.observed.money)??0;
 next.observed.money=valueFact(money+deltaMoney);
 return next;
}

export interface GenerateShopCandidatesOptions {
 /** Paso 2B (`A2-cal`): canonical joker ID matching in `isScalingOrEcon` (`trousers`, `caino`, `golden_joker`).
  * Defaults to `false` so A0/A1/A2 remain strictly without drift. */
 shopCal2B?:boolean|undefined;
}

function isScalingOrEcon(catalogId:string,shopCal2B=false):boolean {
 if(TIER2_SCALING_JOKERS.has(catalogId)||TIER3_XMULT_JOKERS.has(catalogId)
  ||ECON_JOKERS.has(catalogId)||UNMODELED_ACTIVE_ECON_JOKERS.has(catalogId))return true;
 if(!shopCal2B)return false;
 const norm=normalizeCanonicalJokerId(catalogId);
 return TIER2_SCALING_JOKERS.has(norm)||TIER3_XMULT_JOKERS.has(norm)
  ||ECON_JOKERS.has(norm)||UNMODELED_ACTIVE_ECON_JOKERS.has(norm)
  ||norm==='trousers'||norm==='caino';
}

/** Generate a single unified set of legal, affordable CandidateActions for a shop state.
 * Every category (buy joker, swap joker, planet, tarot, playing card, voucher, pack, reroll,
 * meaningful sell, hold) enters the same list so they compete on one normalized utility scale. */
export function generateShopCandidates(
 state:GameStateV02,
 packContext:PackEvContext={simulated:false},
 options:GenerateShopCandidatesOptions={},
):GeneratedShopCandidate[] {
 if(state.phase!=='shop')return [];
 const shopCal2B=Boolean(options.shopCal2B);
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
 const h2SwapBaseValid=isShopH2SwapBaseValid(state);
 const hasTurtleBeanOwned=owned.some(j=>j.catalogId==='turtle_bean');
 const ownedCampfires=owned.filter(j=>j.catalogId==='campfire');
 const hasOwnedCampfire=ownedCampfires.length>0;
 const campfiresFastEligible=ownedCampfires.every(j=>
  j.counters.x100?.status==='known'
  &&!(value(j.stickers)?.includes('perishable')&&((value(j.counters.perishTally)??0)<=0)),
 );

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
  projectedState:cloneStateSharingDeck(state),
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
    if(!proj)continue;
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
   } else if((!fitsDirectly&&owned.length>=slots)||(ed==='negative'&&!canAfford(price)&&owned.length>=slots)){
    // Atomic sell -> buy swaps for full joker trays (skip eternal jokers, illegal post-sell slot/debt states, and identical no-upgrade swaps).
    for(const held of owned){
     const heldStickers=value(held.stickers)??[];
     if(heldStickers.includes('eternal'))continue;
     const heldEd=value(held.edition)??'base';
     if(held.catalogId===offer.catalogId&&heldEd===ed)continue;
     const remaining=owned.filter(j=>j.instanceId!==held.instanceId);
     // Selling a Negative joker drops both occupied count AND jokerSlots by 1 -> net 0 free slots gained.
     // Still legal if the bought offer itself is Negative (adds its own +1 slot) and post-sell balance covers price.
     const slotsAfterSell=slots-(heldEd==='negative'?1:0);
     const fitsAfterSell=ed==='negative'||remaining.length<slotsAfterSell;
     if(!fitsAfterSell)continue;
     const sellVal=value(held.sellValue)??0;
     const netCost=price-sellVal;
     const moneyAfterBuy=money-netCost;
     // Recompute debt floor with remaining jokers AFTER selling (selling Credit Card removes -$20 immediately).
     const creditAfterSell=remainingCreditLimit(remaining);
     if(moneyAfterBuy<-creditAfterSell)continue;
     const proj=projectJokerSwap(state,held,sellVal,offer,price,h2SwapBaseValid,hasTurtleBeanOwned,hasOwnedCampfire,campfiresFastEligible);
     if(!proj)continue;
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
       moneyAfter:moneyAfterBuy,
       interestLost:interestLost(state,money,moneyAfterBuy),
       legalBasis:proj.basis,
       steps:[`Vende ${sellLabel}`,`Compra ${buyLabel}`],
       metadata:{
        isFree:price===0,
        catalogId:offer.catalogId,
        sellsAstronomer:held.catalogId==='astronomer',
        sellsScalingOrEcon:isScalingOrEcon(held.catalogId,shopCal2B),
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
   if(offer.catalogId==='c_fool'){
    const priorTarots=value(ctx?.tarotsUsed)??0;
    const priorPlanets=value(ctx?.planetsUsed)?.length??0;
    if(!hasConsRoom||(priorTarots===0&&priorPlanets===0))continue;
   }
   if(offer.catalogId==='c_judgement'&&!hasSlot)continue;
   if(offer.catalogId==='c_wheel_of_fortune'&&owned.length===0)continue;
   let netCashGain=-price;
   if(offer.catalogId==='c_hermit'){
    netCashGain=Math.min(20,Math.max(0,money-price))-price;
   } else if(offer.catalogId==='c_temperance'){
    netCashGain=Math.min(50,ownedSellSum)-price;
   }
   const moneyAfter=money+netCashGain;
   const tarotProj=projectCashDeltaState(state,netCashGain);
   const projCtx=value(tarotProj.observed.jokerContext);
   const prevTarots=projCtx?.tarotsUsed;
   if(projCtx&&prevTarots?.status==='known'){
    projCtx.tarotsUsed=valueFact(prevTarots.value+1);
   }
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
    projectedState:tarotProj,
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
  if(!proj)continue;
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
  const interestCapDollars=effectiveInterestReserve(state)??25;
  const crossesInterest=!isFinalBossShop(state)&&Math.floor((money+sellVal)/5)>Math.floor(money/5)&&money<interestCapDollars;
  const specialSale=stickers.includes('rental')||held.catalogId==='egg'||held.catalogId==='diet_cola'||(ownsStencil&&held.catalogId!=='stencil');
  if(!specialSale&&!crossesInterest)continue;
  const proj=projectJokerSell(state,held,sellVal,h2SwapBaseValid,hasTurtleBeanOwned,hasOwnedCampfire,campfiresFastEligible);
  if(!proj)continue;
  candidates.push({
   action:{
    actionId:`sell_joker:${held.instanceId}`,
    kind:'sell_joker',
    revealsHiddenInfo:false,
    sellInstanceId:held.instanceId,
    price:0,
    moneyAfter:money+sellVal,
    interestLost:0,
    legalBasis:proj.basis,
    steps:[`Vende ${jokerName(held.catalogId)}`],
    metadata:{
     catalogId:held.catalogId,
     sellsAstronomer:held.catalogId==='astronomer',
     sellsScalingOrEcon:isScalingOrEcon(held.catalogId,shopCal2B),
    },
   },
   projectedState:proj.state,
   immediateNetCashGain:sellVal,
   soldJokerCatalogId:held.catalogId,
  });
 }

 return candidates;
}

/** Re-evaluate only paid booster pack EV against an updated `PackEvContext`,
 * reusing all other pre-generated shop candidates without mutating inputs (L1). */
export function refreshPackCandidatesEv(
 state:GameStateV02,
 candidates:readonly GeneratedShopCandidate[],
 packContext:PackEvContext,
):GeneratedShopCandidate[] {
 const packOffers=value(state.observed.shop)?.packOffers;
 if(!packOffers?.length)return [...candidates];
 return candidates.map(candidate=>{
  if(candidate.action.kind!=='open_pack'||candidate.action.price<=0||!candidate.action.offerId)return candidate;
  const offer=packOffers.find(o=>o.offerId===candidate.action.offerId);
  if(!offer)return candidate;
  const packEv=evaluatePackOfferEv(state,offer,packContext)??undefined;
  return {...candidate,packEv};
 });
}

export type SwapIllegalReason=
 |'eternal_joker'
 |'no_slots_after_sell'
 |'insufficient_money_after_sell'
 |'credit_card_loss_insufficient_money'
 |'duplicate_same_edition';

export type SwapBridgeUnsupportedReason=
 |'api_negative_full_slot'
 |'executor_negative_full_slot';

export interface SwapExclusionDiagnostic {
 actionId:string;
 offerId:string;
 sellInstanceId?:string|undefined;
 boughtCatalogId:string;
 soldCatalogId?:string|undefined;
 category:'illegal'|'bridgeUnsupported';
 reason:SwapIllegalReason|SwapBridgeUnsupportedReason;
}

/** On-demand diagnostic classifying illegal vs bridge-unsupported joker swaps/purchases at full capacity.
 * Strictly off the normal scoring hot path (called only by opt-in audit traces and tests). */
export function diagnoseUnavailableJokerSwaps(state:GameStateV02):SwapExclusionDiagnostic[] {
 if(state.phase!=='shop')return [];
 const money=value(state.observed.money);
 const shop=value(state.observed.shop);
 if(money===undefined||!shop)return [];
 const owned=value(state.observed.jokers)??[];
 const slots=value(state.observed.resources.jokerSlots)??5;
 if(owned.length<slots)return [];
 const creditBefore=creditLimit(state);
 const out:SwapExclusionDiagnostic[]=[];

 for(const offer of shop.cardOffers){
  if(offer.kind!=='joker')continue;
  const price=value(offer.price);
  if(price===undefined)continue;
  const ed=value(offer.edition)??'base';
  const canAffordDirect=money-price>=-creditBefore;
  if(ed==='negative'&&canAffordDirect){
   // Legal in H2 (`buy_joker`), but rejected by BalatroBot v1.5.2 buy.lua:134 when joker tray is full.
   out.push({
    actionId:`buy_joker:${offer.offerId}`,
    offerId:offer.offerId,
    boughtCatalogId:offer.catalogId,
    category:'bridgeUnsupported',
    reason:'api_negative_full_slot',
   });
   continue;
  }
  for(const held of owned){
   const actionId=`swap_joker:${held.instanceId}:${offer.offerId}`;
   const heldStickers=value(held.stickers)??[];
   if(heldStickers.includes('eternal')){
    out.push({
     actionId,
     offerId:offer.offerId,
     sellInstanceId:held.instanceId,
     boughtCatalogId:offer.catalogId,
     soldCatalogId:held.catalogId,
     category:'illegal',
     reason:'eternal_joker',
    });
    continue;
   }
   const heldEd=value(held.edition)??'base';
   if(held.catalogId===offer.catalogId&&heldEd===ed){
    out.push({
     actionId,
     offerId:offer.offerId,
     sellInstanceId:held.instanceId,
     boughtCatalogId:offer.catalogId,
     soldCatalogId:held.catalogId,
     category:'illegal',
     reason:'duplicate_same_edition',
    });
    continue;
   }
   const remaining=owned.filter(j=>j.instanceId!==held.instanceId);
   const slotsAfterSell=slots-(heldEd==='negative'?1:0);
   const fitsAfterSell=ed==='negative'||remaining.length<slotsAfterSell;
   if(!fitsAfterSell){
    out.push({
     actionId,
     offerId:offer.offerId,
     sellInstanceId:held.instanceId,
     boughtCatalogId:offer.catalogId,
     soldCatalogId:held.catalogId,
     category:'illegal',
     reason:'no_slots_after_sell',
    });
    continue;
   }
   const sellVal=value(held.sellValue)??0;
   const moneyAfterBuy=money+sellVal-price;
   const creditAfterSell=remainingCreditLimit(remaining);
   if(moneyAfterBuy<-creditAfterSell){
    const lostCreditCard=moneyAfterBuy>=-creditBefore&&creditAfterSell<creditBefore;
    out.push({
     actionId,
     offerId:offer.offerId,
     sellInstanceId:held.instanceId,
     boughtCatalogId:offer.catalogId,
     soldCatalogId:held.catalogId,
     category:'illegal',
     reason:lostCreditCard?'credit_card_loss_insufficient_money':'insufficient_money_after_sell',
    });
    continue;
   }
   if(ed==='negative'&&remaining.length>=slotsAfterSell){
    // Legal in H2 (buying Negative after selling Negative), but blocked by BalatroBot v1.5.2 buy.lua:134.
    out.push({
     actionId,
     offerId:offer.offerId,
     sellInstanceId:held.instanceId,
     boughtCatalogId:offer.catalogId,
     soldCatalogId:held.catalogId,
     category:'bridgeUnsupported',
     reason:'executor_negative_full_slot',
    });
   }
  }
 }
 return out;
}

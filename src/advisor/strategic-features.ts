import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {blindRequirement} from '../catalog/blinds.js';
import type {HandId} from '../catalog/initial.js';
import {inspectDeckMaterial} from '../state/deck-material.js';
import type {DeckMaterial} from '../state/deck-material.js';
import type {Fact,GameStateV02} from '../state/model.js';
import type {GeneratedShopCandidate} from './candidate-generator.js';
import {FEATURE_SCHEMA_VERSION} from './decision-contract.js';
import type {StrategicFeatureVector,StrategicRegime} from './decision-contract.js';
import {estimatePartialRunScore} from './partial-score-proxy.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import {
 ECON_JOKERS,ECON_VOUCHERS,PERSISTENT_RESOURCE_VOUCHERS,SURPLUS_SCALING_VOUCHERS,
 TIER0_UTILITY_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,UNMODELED_ACTIVE_ECON_JOKERS,
 effectiveInterestReserve,isFinalBossShop,ownsCashScalingJoker,projectEconomicHorizon,shopAnte,
} from './shop-fallback.js';
import {inferPrimaryHand} from './skip-tag-strategy.js';
import {normalizeCanonicalJokerId} from './shadow22/contract.js';
import {predictStateValue} from './value-estimator.js';
import type {StateValuePrediction,ValueEstimatorArtifact} from './value-estimator.js';

const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;
const clamp=(x:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,x));

const DECAYING_LATE_JOKERS=new Set(['popcorn','ice_cream','selzer']);
const UNIVERSAL_SCALING_XMULT=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard',
 'card_sharp','ramen','photograph','baseball','steel_joker','drivers_license',
 'triboulet','canio','yorick',
]);
/** Fresh X1.0 scalers driven by future shop actions independent of current deck enhancements. */
const SHOP_ACTION_XMULT_SCALERS=new Set(['hologram','constellation','campfire']);
/** Fresh X1.0 scalers requiring observed compatible cards in the H1 deck to scale/activate. */
const DECK_DEPENDENT_XMULT_SCALERS=new Set(['vampire','lucky_cat','steel_joker','glass']);

function deckCompatCards(normId:string,deckSummary:DeckMaterial|undefined):number {
 if(!deckSummary)return 0;
 const enh=deckSummary.full.enhancements;
 if(normId==='vampire'){
  let total=0;
  for(const [k,n] of Object.entries(enh))if(k!=='none')total+=n;
  return total;
 }
 if(normId==='lucky_cat')return enh.lucky??0;
 if(normId==='steel_joker')return enh.steel??0;
 if(normId==='glass')return enh.glass??0;
 return 0;
}

export interface SimulationSignal {
 baseWinRate:number;
 candidateWinRate:number;
 candidateSpareHandRate:number;
}

export interface FeatureExtractionContext {
 baseProxy?:PartialScoreProxyEstimate|undefined;
 baseHorizonCash?:number|null|undefined;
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
 /** Paso 2B (`A2-cal`): 2B.1 fidelity + 2B.2 strategic calibration (continuous swap friction,
  * horizon boss propagation, dormant xMult separation). Defaults to `false` so A0/A1/A2 remain without drift. */
 shopCal2B?:boolean|undefined;
 /** Internal per-shop cache for leave-one-out proxy estimates (<= 5 entries/shop, zero state mutation). */
 leaveOneOutProxyCache?:Map<string,PartialScoreProxyEstimate>|undefined;
 /** Internal per-shop cached H1 deck material summary (avoids rescanning deck per candidate). */
 baseDeckSummary?:DeckMaterial|null|undefined;
}

function topHandsByLevel(state:GameStateV02):{primary:HandId|null;tiedTop:Set<HandId>;mostPlayed:HandId|null} {
 const fromDeck=inferPrimaryHand(state);
 const hb=value(state.observed.handBases);
 const counts=value(state.observed.jokerContext)?.handCounts;
 let bestPlayed=0;
 let mostPlayed:HandId|null=null;
 if(counts){
  for(const [hand,fact] of Object.entries(counts)){
   const n=value(fact)??0;
   if(n>bestPlayed){bestPlayed=n;mostPlayed=hand as HandId;}
  }
 }
 if(!hb||!('values' in hb)){
  return {primary:fromDeck,tiedTop:new Set(fromDeck?[fromDeck]:[]),mostPlayed};
 }
 const entries=Object.entries(hb.values)
  .map(([hand,fact])=>({hand:hand as HandId,level:value(fact)?.level??1,played:value(counts?.[hand])??0}))
  .filter(e=>e.level>=2)
  .sort((a,b)=>b.level-a.level||b.played-a.played);
 if(!entries.length){
  const fallback=fromDeck??(bestPlayed>=4?mostPlayed:null);
  return {primary:fallback,tiedTop:new Set(fallback?[fallback]:[]),mostPlayed};
 }
 const topLevel=entries[0]!.level;
 const tied=new Set(entries.filter(e=>e.level===topLevel).map(e=>e.hand));
 const strictPrimary=entries.length===1||entries[0]!.level>entries[1]!.level?entries[0]!.hand:(fromDeck??(entries[0]!.played>=4?entries[0]!.hand:null));
 return {primary:strictPrimary,tiedTop:tied,mostPlayed};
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
 const proxyOpts=(calibrated||strictObservedCounters||shopCal2B)
  ?{...(calibrated?{calibrated:true}:{}),...(strictObservedCounters?{strictObservedCounters:true}:{}),...(shopCal2B?{shopCal2B:true}:{})}
  :undefined;
 const baseProxy=context.baseProxy??estimatePartialRunScore(state,proxyOpts);
 const afterProxy=candidate.action.kind==='hold'?baseProxy:estimatePartialRunScore(candidate.projectedState,proxyOpts);
 const sim=context.simByActionId?.get(candidate.action.actionId);
 const inSet=(id:string|undefined,set:ReadonlySet<string>):boolean=>{
  if(!id)return false;
  if(set.has(id))return true;
  if(!strictObservedCounters&&!shopCal2B)return false;
  const norm=normalizeCanonicalJokerId(id);
  if(set.has(norm))return true;
  if(norm==='trousers'&&set.has('spare_trousers'))return true;
  if(norm==='caino'&&set.has('canio'))return true;
  return false;
 };

 const ante=shopAnte(state)??1;
 const moneyBefore=value(state.observed.money)??0;
 const moneyAfter=candidate.action.moneyAfter??moneyBefore;
 const baseReserve=effectiveInterestReserve(state)??25;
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

 const baseHorizon=context.baseHorizonCash!==undefined?context.baseHorizonCash:projectEconomicHorizon(state,moneyBefore,3,false);
 const afterHorizon=candidate.action.kind==='hold'?baseHorizon:projectEconomicHorizon(candidate.projectedState,moneyAfter,3,false);
 const deltaHorizon=baseHorizon!==null&&afterHorizon!==null?afterHorizon-baseHorizon:null;

 // Short-horizon learned state-value delta (Phase 2.2).
 // Anchored to 0 for `hold` and hidden-info reveals (`open_pack`/`reroll`) so deterministic
 // board upgrades cannot artificially penalize unopened packs/rerolls before their contents are observed.
 // Scaled x5 (clamped [-2, 2]) so +10% 3R survival or +0.4 Ante lives on unit feature scale.
 const valueModel=context.valueModel;
 const baseVal=valueModel
  ?(context.baseValue??predictStateValue(state,valueModel,{proxy:baseProxy,horizonCash3R:baseHorizon}))
  :undefined;
 const regime=detectStrategicRegime(state,baseProxy,sim?.baseWinRate,baseVal?.survive3RProb,mcRegime);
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
 const closesNextGap=baseProxy.logScoreToNextBlind<0.15&&deltaLogNext>0.08
  ?clamp(deltaLogNext/Math.max(0.15,-baseProxy.logScoreToNextBlind+0.15),0,1.5)
  :0;
 const closesBossGap=baseProxy.logScoreToBoss<0.15&&deltaLogBoss>0.08
  ?clamp(deltaLogBoss/Math.max(0.15,-baseProxy.logScoreToBoss+0.15),0,1.5)
  :0;

 // Paso 2B.2 (Opción 1): continuous horizon-boss target (Ante + 1 standard 1x boss when ante < 8)
 // used ONLY to modulate surplus cash holding (`holdExcessCashOverCap`) without double-counting `deltaLogNext` in `closesBossGap`.
 const nextBlindObs=value(state.observed.nextBlind);
 const effectiveAnte=nextBlindObs?.ante??ante;
 const nextKindObs=nextBlindObs?.kind??'small';
 const roundsToAnte8=Math.max(0,(8-effectiveAnte)*3+(nextKindObs==='small'?2:nextKindObs==='big'?1:0));
 const horizonFactor=clamp(roundsToAnte8/12,0,1);
 let baseLogHorizon:number|null=null;
 if(shopCal2B&&effectiveAnte<8){
  const deckIdObs=value(state.observed.deckId)??'blue';
  const stakeIdObs=value(state.observed.stakeId)??'white';
  const horizonReq=blindRequirement(effectiveAnte+1,'boss','the_psychic',deckIdObs,stakeIdObs);
  if(horizonReq.ok){
   const horizonTarget=Math.max(1,horizonReq.target);
   baseLogHorizon=Math.log10(Math.max(1,baseProxy.roundScoreEstimate)/horizonTarget);
  }
 }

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

 const boughtIsRental=candidate.boughtJokerStickers?.includes('rental')??false;
 const boughtIsUniversalXMult=inSet(boughtId,UNIVERSAL_SCALING_XMULT);
 const boughtScalingVal=isBuyOrSwap&&!!boughtId&&!boughtIsRental
  ?(boughtIsUniversalXMult?1.2:(inSet(boughtId,TIER2_SCALING_JOKERS)||inSet(boughtId,TIER3_XMULT_JOKERS)?0.8:0))
  :0;
 const soldScalingVal=isSellOrSwap&&!!soldId
  ?(inSet(soldId,UNIVERSAL_SCALING_XMULT)?1.2:(inSet(soldId,TIER2_SCALING_JOKERS)||inSet(soldId,TIER3_XMULT_JOKERS)?0.8:0))
  :0;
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
 const replacesWeakOrDecaying=candidate.action.kind==='swap_joker'&&!!soldId
  &&!soldHasUnknownCounter
  &&(shopCal2B
   ?(inSet(soldId,DECAYING_LATE_JOKERS)||(inSet(soldId,TIER0_UTILITY_JOKERS)&&!soldIsActiveEcon2B)||(soldIsActiveEcon2B&&isFinalBossShop(state)))
   :(DECAYING_LATE_JOKERS.has(soldId)||TIER0_UTILITY_JOKERS.has(soldId)||(ECON_JOKERS.has(soldId)&&isFinalBossShop(state))))
  &&(deltaLogNext>0.05||boughtIsUniversalXMult);

 const sellsAstronomerWithFree=Boolean(candidate.action.metadata.sellsAstronomer)&&hasFreeOfferInShop;
 const sellsScalingOrEconOpenSlot=candidate.action.kind==='sell_joker'&&Boolean(candidate.action.metadata.sellsScalingOrEcon)&&openSlots>0;

 // Synergies & catalog hooks.
 const ownsHologram=owned.some(j=>j.catalogId==='hologram');
 const ownsConstellation=owned.some(j=>j.catalogId==='constellation');
 const ownsRedCard=owned.some(j=>j.catalogId==='red_card');
 const ownsHallucination=owned.some(j=>j.catalogId==='hallucination')&&hasConsRoom;
 const ownsChaos=owned.some(j=>j.catalogId==='chaos');
 const ownsFlashCard=owned.some(j=>j.catalogId==='flash');
 const ownsCashScaler=ownsCashScalingJoker(state);

 const handsInfo=topHandsByLevel(state);
 const upgradesPrimaryHand=candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&candidate.targetHand===handsInfo.primary?1:0;
 const upgradesTiedTopHand=candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&handsInfo.tiedTop.has(candidate.targetHand)&&!upgradesPrimaryHand?1:0;

 const scalesHologram=(ownsHologram&&(candidate.action.kind==='buy_playing_card'||candidate.action.metadata.packFamily==='standard'))?1:0;
 const scalesConstellation=(ownsConstellation&&(candidate.action.kind==='buy_use_planet'||candidate.action.metadata.packFamily==='celestial'))?1:0;
 const scalesRedCard=(ownsRedCard&&candidate.action.kind==='open_pack'&&!isFinalBossShop(state)&&candidate.action.price<=4)?1:0;
 const triggersHallucination=(ownsHallucination&&candidate.action.kind==='open_pack')?1:0;

 // Voucher value (reusing exact catalog sets, plus Telescope alignment & Hieroglyph with >=5 hands).
 let voucherPersistentValue=0;
 let telescopeAligned=0;
 if(candidate.action.kind==='buy_voucher'){
  const vid=candidate.action.metadata.catalogId??'';
  if(vid==='v_antimatter')voucherPersistentValue=1.4;
  else if(PERSISTENT_RESOURCE_VOUCHERS.has(vid))voucherPersistentValue=1.0;
  else if(ECON_VOUCHERS.has(vid))voucherPersistentValue=isFinalBossShop(state)?0:0.95;
  else if(vid==='v_telescope'){
   const aligned=handsInfo.primary!==null&&handsInfo.mostPlayed!==null&&handsInfo.primary===handsInfo.mostPlayed;
   telescopeAligned=aligned?1:0;
   voucherPersistentValue=aligned?0.9:0.25;
  } else if(vid==='v_hieroglyph'){
   const handsPerRound=value(state.observed.resources.handsPerRound)??4;
   voucherPersistentValue=handsPerRound>=5&&ante<=6?0.95:0.15;
  } else if(SURPLUS_SCALING_VOUCHERS.has(vid)){
   voucherPersistentValue=isFinalBossShop(state)?0.1:0.75;
  }
 }

 // Pack EV and Buffoon open-slot signal from pack-ev.ts.
 const packEvNetNorm=candidate.packEv?clamp(candidate.packEv.netUtilityScore/4,-1.5,2.5):0;
 const packRecommendedSignal=candidate.packEv?.recommended
  ?(candidate.packEv.tier==='strong'?1.0:0.65)
  :0;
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
 let reserve=baseReserve;
 if(calibrated&&!ownsCashScaler){
  if(isFinalBossShop(state)){
   reserve=0;
  } else if(regime==='survival'){
   const criticalDanger=mcRegime&&sim?sim.baseWinRate<0.40:baseProxy.logScoreToNextBlind<0.05;
   reserve=criticalDanger?Math.min(baseReserve,10):Math.min(baseReserve,15);
  } else if(ante>=6&&baseProxy.logScoreToBoss<0.20){
   reserve=Math.min(baseReserve,ante>=7?15:20);
  }
 }
 const surplusBefore=Math.max(0,moneyBefore-reserve);
 const staysAboveReserve=moneyAfter>=reserve?1:0;
 let holdExcessCashOverCap=candidate.action.kind==='hold'&&!ownsCashScaler
  ?(isFinalBossShop(state)?clamp(moneyBefore/20,0,2.5):clamp(Math.max(0,moneyBefore-reserve-4)/20,0,2.5))
  :0;
 if(shopCal2B&&candidate.action.kind==='hold'&&!ownsCashScaler&&!isFinalBossShop(state)&&moneyBefore>reserve){
  const horizonLog=baseLogHorizon!==null?Math.min(baseProxy.logScoreToBoss,baseLogHorizon):baseProxy.logScoreToBoss;
  const horizonPressure=clamp((0.15-horizonLog)/0.45,0,1);
  const excessOverReserve=Math.max(0,moneyBefore-reserve);
  holdExcessCashOverCap=clamp(
   (Math.max(0,excessOverReserve-4*(1-horizonPressure))/20)*(1+0.5*horizonPressure),
   0,
   2.5,
  );
 }

 // Paso 2B.2 (c): separate shop-action scalers vs deck-dependent scalers in `isDormantXMultWhenStarving`.
 const deckSummary=shopCal2B
  ?(context.baseDeckSummary===undefined?inspectDeckMaterial(state):context.baseDeckSummary??undefined)
  :undefined;
 let isDormantXMultWhenStarvingVal=isDormantXMultBought&&needsBaseMult?1:0;
 if(shopCal2B&&isDormantXMultBought&&needsBaseMult&&regime==='growth'&&roundsToAnte8>0){
  const boughtNorm=normalizeCanonicalJokerId(boughtId??'');
  if(SHOP_ACTION_XMULT_SCALERS.has(boughtNorm)){
   isDormantXMultWhenStarvingVal=clamp(1-0.65*horizonFactor,0.35,1.0);
  } else if(DECK_DEPENDENT_XMULT_SCALERS.has(boughtNorm)){
   const compat=deckCompatCards(boughtNorm,deckSummary);
   if(compat>0){
    isDormantXMultWhenStarvingVal=clamp(1-0.50*horizonFactor*clamp(compat/4,0,1),0.50,1.0);
   }
  }
 }

 // Paso 2B.2 (a): continuous `isSwapAction` friction with 0.35 floor, core-joker protection,
 // leave-one-out marginality guard (>= 0.30 cutoff), late additive-scaler discount, and MC survival ceiling.
 let isSwapActionVal=candidate.action.kind==='swap_joker'?1:0;
 if(shopCal2B&&candidate.action.kind==='swap_joker'&&soldJokerInstance&&soldId){
  const normSold=normalizeCanonicalJokerId(soldId);
  const soldStaticOrActiveCore=soldScalingVal>0
   ||soldEconVal>0
   ||soldHasUnknownCounter
   ||inSet(soldId,TIER3_XMULT_JOKERS)
   ||normSold==='blueprint'
   ||normSold==='brainstorm'
   ||normSold==='madness';
  const simDropBlocked=Boolean(
   sim&&(
    sim.candidateWinRate<sim.baseWinRate-0.10
    ||sim.candidateWinRate<Math.min(sim.baseWinRate-0.05,0.90)
   ),
  );
  const survivalProxyBlocked=regime==='survival'
   &&deltaLogNext<0
   &&(!sim||(sim.candidateWinRate-sim.baseWinRate)<=0.02);

  if(!soldStaticOrActiveCore&&!simDropBlocked&&!survivalProxyBlocked){
   const cache=context.leaveOneOutProxyCache;
   let withoutSoldProxy=cache?.get(soldJokerInstance.instanceId);
   if(!withoutSoldProxy){
    const withoutState:GameStateV02={
     ...state,
     observed:{
      ...state.observed,
      jokers:{status:'known',source:'manual',value:owned.filter(j=>j.instanceId!==soldJokerInstance.instanceId)},
     },
    };
    withoutSoldProxy=estimatePartialRunScore(withoutState,proxyOpts);
    cache?.set(soldJokerInstance.instanceId,withoutSoldProxy);
   }
   const soldMarginalLog=Math.max(0,baseProxy.logScoreToNextBlind-withoutSoldProxy.logScoreToNextBlind);
   const soldProvidesActiveXMult=(baseProxy.composition.activeXMultProduct/Math.max(1,withoutSoldProxy.composition.activeXMultProduct))>1.20;
   if(!soldProvidesActiveXMult&&soldMarginalLog<0.30){
    const soldReplaceability=clamp(1-soldMarginalLog/0.25,0,1);
    let effectiveBoughtScaling=boughtScalingVal;
    if(isDormantXMultBought){
     const boughtNorm=normalizeCanonicalJokerId(boughtId??'');
     if(SHOP_ACTION_XMULT_SCALERS.has(boughtNorm)){
      effectiveBoughtScaling=boughtScalingVal*horizonFactor;
     } else if(DECK_DEPENDENT_XMULT_SCALERS.has(boughtNorm)){
      const compat=deckCompatCards(boughtNorm,deckSummary);
      effectiveBoughtScaling=compat>0?boughtScalingVal*horizonFactor*clamp(compat/4,0,1):0;
     } else {
      effectiveBoughtScaling=0;
     }
    } else if(boughtScalingVal>0&&!inSet(boughtId,TIER3_XMULT_JOKERS)&&deltaLogNext<=0.05){
     effectiveBoughtScaling=boughtScalingVal*horizonFactor;
    }
    const scalingStep=clamp(effectiveBoughtScaling/1.2,0,1);
    const scoreStep=clamp((deltaLogNext-0.12)/0.25,0,1);
    const upgradeStrength=Math.max(scalingStep,scoreStep);
    if(upgradeStrength>0){
     const relief=0.65*upgradeStrength*(0.15+0.85*soldReplaceability);
     isSwapActionVal=clamp(1-relief,0.35,1.0);
    }
   }
  }
 }
 const immediateNetCashGainNorm=candidate.action.kind==='buy_use_tarot'
  ?clamp((candidate.immediateNetCashGain??0)/10,-1.5,3.0)
  :0;
 const rerollOverCapValue=candidate.action.kind==='reroll'
  ?(isFinalBossShop(state)&&!ownsCashScaler&&moneyAfter>=6?1.2
    :surplusBefore>=rerollCost&&(moneyAfter>=reserve+(rerollCost>=6?5:0))?clamp((moneyAfter-reserve)/10,0.45,1.6)
    :0)
  :0;
 const rerollCostPenalty=candidate.action.kind==='reroll'
  ?clamp(candidate.action.price/5,0,2.5)+(ownsChaos&&candidate.action.price>=6&&regime!=='survival'?0.6:0)
  :0;

 const freeUtilityTarot=candidate.action.kind==='buy_use_tarot'
  &&(candidate.action.metadata.catalogId==='c_emperor'||candidate.action.metadata.catalogId==='c_high_priestess')
  &&candidate.action.price<=2&&hasConsRoom?1:0;

 const values:Record<string,number>={
  // 1. Exact MC survival (knownFlag=1 only when MC actually simulated this candidate).
  simWinRate:sim?sim.candidateWinRate:0,
  deltaSimWinRate:sim?clamp(sim.candidateWinRate-sim.baseWinRate,-1,1):0,
  simSpareHandRate:sim?sim.candidateSpareHandRate:0,

  // 1b. Learned 3-round state value delta (Phase 2.2; 0 when no valueModel or reveal action).
  deltaValueSurvive3R,
  deltaValueExpectedAnte,

  // 2. Analytical H1 partial-deck score proxy (ALWAYS available, zero hidden draws).
  proxyLogScoreToNext:clamp(afterProxy.logScoreToNextBlind,-2,2),
  deltaProxyLogScore:clamp(deltaLogNext,-1.5,2.0),
  proxyLogScoreToBoss:clamp(afterProxy.logScoreToBoss,-2,2),
  deltaProxyLogBoss:clamp(deltaLogBoss,-1.5,2.0),
  closesNextBlindGap:closesNextGap,
  closesBossGap:closesBossGap,
  bossCounterPenalty:afterProxy.composition.bossCounterPenalty,

  // 3. Composition balance.
  addsMissingBaseMult:isBuyOrSwap&&needsBaseMult&&deltaFlatMult>=4?clamp(deltaFlatMult/15,0.4,1.5):0,
  addsMissingChips:isBuyOrSwap&&needsChips&&deltaChips>=30?clamp(deltaChips/80,0.4,1.5):0,
  addsActiveXMult:isBuyOrSwap&&deltaXMult>=0.35?clamp(Math.log2(Math.max(1,afterProxy.composition.activeXMultProduct/Math.max(1,baseProxy.composition.activeXMultProduct))),0,2.0):0,
  addsScalingPotential:Number((boughtScalingVal-soldScalingVal).toFixed(3)),
  addsEconEngine:Number((boughtEconVal-soldEconVal).toFixed(3)),
  isDormantXMultWhenStarving:isDormantXMultWhenStarvingVal,
  sellsUnknownCounterScaler,
  replacesWeakOrDecaying:replacesWeakOrDecaying?1:0,
  isDecayingLate:isBuyOrSwap&&boughtIsDecayingLate?1:0,
  isPureUtilityEarly:isBuyOrSwap&&boughtIsPureUtility&&ante<=2&&openSlots>=3?1:0,
  boughtIsRental:isBuyOrSwap&&boughtIsRental?1:0,
  nerfsStencil:nerfsStencil?1:0,
  sellsAstronomerWithFreeOffers:sellsAstronomerWithFree?1:0,
  sellsScalingOrEconWithOpenSlot:sellsScalingOrEconOpenSlot?1:0,

  // 4. Economy & 3-round horizon.
  moneyAfterNorm:clamp(moneyAfter/50,-0.5,2.5),
  interestLostNorm:clamp(candidate.action.interestLost/5,0,2),
  staysAboveInterestCap:staysAboveReserve,
  exceedsInterestCapBefore:surplusBefore>=4?1:0,
  holdExcessCashOverCap,
  immediateNetCashGainNorm,
  deltaHorizonCash3RNorm:deltaHorizon!==null?clamp(deltaHorizon/20,-2,2):0,
  isFreeOffer:candidate.action.metadata.isFree?1:0,
  spendRatio:moneyBefore>0?clamp(candidate.action.price/moneyBefore,0,1.5):0,

  // 5. Catalog synergies, packs, vouchers & info.
  scalesHologram,
  scalesConstellation,
  scalesRedCard,
  triggersHallucination,
  upgradesPrimaryHand,
  upgradesTiedTopHand,
  voucherPersistentValue,
  telescopeAligned,
  packEvNetNorm,
  packRecommendedSignal,
  packBuffoonOpenSlotValue,
  freeUtilityTarot,
  revealsHiddenInfo:candidate.action.revealsHiddenInfo?1:0,
  rerollOverCapValue,
  rerollCostPenalty,
  hasFlashCardReroll:candidate.action.kind==='reroll'&&ownsFlashCard?1:0,
  isLateFullSlotSpectral,
  isHoldAction:candidate.action.kind==='hold'?1:0,
  isSwapAction:isSwapActionVal,
  isStandaloneSell:candidate.action.kind==='sell_joker'?1:0,
  openSlotRatio:slots>0?openSlots/slots:0,
  anteProgress:clamp(ante/8,0.125,1.25),
 };

 // Ensure every value is finite (strict NaN/Infinity guard).
 for(const key of Object.keys(values)){
  if(!Number.isFinite(values[key]))values[key]=0;
 }

 const knownFlags:Record<string,0|1>={
  simWinRate:sim?1:0,
  deltaSimWinRate:sim?1:0,
  simSpareHandRate:sim?1:0,
  deltaValueSurvive3R:valueKnown,
  deltaValueExpectedAnte:valueKnown,
  deltaHorizonCash3RNorm:deltaHorizon!==null?1:0,
  packEvNetNorm:candidate.packEv?1:0,
  proxyLogScoreToNext:1,
  deltaProxyLogScore:1,
  proxyLogScoreToBoss:1,
  deltaProxyLogBoss:1,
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

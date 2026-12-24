import {evaluateBoardConflicts} from './joker-synergies.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import type {HandId} from '../catalog/initial.js';
import type {Fact,GameStateV02} from '../state/model.js';
import type {GeneratedShopCandidate} from './candidate-generator.js';
import {FEATURE_SCHEMA_VERSION} from './decision-contract.js';
import type {StrategicFeatureVector,StrategicRegime} from './decision-contract.js';
import {estimatePartialRunScore} from './partial-score-proxy.js';
import type {PartialScoreProxyEstimate} from './partial-score-proxy.js';
import {
 ECON_JOKERS,ECON_VOUCHERS,PERSISTENT_RESOURCE_VOUCHERS,SURPLUS_SCALING_VOUCHERS,
 TIER0_UTILITY_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,UNMODELED_ACTIVE_ECON_JOKERS,
 effectiveInterestReserve,interestLost,isFinalBossShop,ownsCashScalingJoker,projectEconomicHorizon,shopAnte,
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

export interface SimulationSignal {
 baseWinRate:number;
 candidateWinRate:number;
 candidateSpareHandRate:number;
}

const FLAT_COMMONS=new Set([
 'joker','sly','wily','clever','devious','crafty','jolly','zany','mad','crazy','droll','smiley',
]);
const PURE_INCOME=new Set([...ECON_JOKERS,...UNMODELED_ACTIVE_ECON_JOKERS,'egg','gift']);
export function shopHorizon(state:GameStateV02,goal:'ante8'|'endless'='ante8',proxy:PartialScoreProxyEstimate,winRate?:number){
 const next=value(state.observed.nextBlind);
 const ante=next?.ante??shopAnte(state)??1;
 const isEndless=goal==='endless'||ante>8;
 // Future shops after this one, assuming no further skips. The boss has no usable payout.
 const remaining=isEndless?Infinity:(8-ante)*3+(next?.kind==='boss'?0:next?.kind==='big'?1:2);
 const tight=proxy.logScoreToNextBlind<0.12||proxy.logScoreToBoss<0.20||(winRate!==undefined&&winRate<0.85);
 const slots=value(state.observed.resources.jokerSlots);
 const lateFull=ante>=5&&ante<=8&&slots!==undefined&&(value(state.observed.jokers)?.length??0)>=slots;
 return {ante,isEndless,remaining,remainingRounds:remaining+1,lateFull,spend:remaining<=5&&(remaining<=2||tight)&&!ownsCashScalingJoker(state)};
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
 /** Paso 2B (`A2-cal`): 2B.1 fidelity fixes (active econ exclusion from early replacesWeakOrDecaying,
  * canonical ID lookup in sets). Defaults to `false` so A0/A1/A2 remain strictly without drift. */
 shopCal2B?:boolean|undefined;
 /** Bloque 2B (`A2-2b`): opt-in analytical improvements (Stencil dead-weight sell, off-build planet guard,
  * smooth reroll over-cap curve). Defaults to `false` so A0/A1/A2/A2-cal remain strictly bit-for-bit identical. */
 shop2B?:boolean|undefined;
 horizon?:ReturnType<typeof shopHorizon>|undefined;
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
 const shop2B=context.shop2B===true;
 const proxyOpts=(calibrated||strictObservedCounters||shopCal2B||shop2B)
  ?{...(calibrated?{calibrated:true}:{}),...(strictObservedCounters?{strictObservedCounters:true}:{}),...(shopCal2B?{shopCal2B:true}:{}),...(shop2B?{shop2B:true}:{})}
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
 const horizon=shop2B?context.horizon??shopHorizon(state,'ante8',baseProxy,sim?.baseWinRate):undefined;
 const finalShop=!horizon?.isEndless&&isFinalBossShop(state);
 const baseReserve=effectiveInterestReserve(state,horizon?.isEndless)??25;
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
 const remaining=horizon?.remaining??Infinity;
 const closing=remaining<=5;
 const retention=clamp((remaining-2)/4,0,1);
 const income=(id:string|undefined)=>!!id&&PURE_INCOME.has(normalizeCanonicalJokerId(id));
 const supportsSwash=closing&&owned.some(j=>j.catalogId==='swashbuckler')&&(soldId==='egg'||soldId==='gift');
 const upgrade=!supportsSwash&&closing&&candidate.action.kind==='swap_joker'&&income(soldId)
  &&(sim?sim.candidateWinRate>sim.baseWinRate||(sim.candidateWinRate===sim.baseWinRate&&deltaLogNext>0):deltaLogNext>0);
 const boughtEconVal=closing&&income(boughtId)?(isBuyOrSwap&&!boughtIsRental?0.6*retention:0):isBuyOrSwap&&!!boughtId&&!boughtIsRental&&!finalShop
  &&(inSet(boughtId,ECON_JOKERS)||inSet(boughtId,UNMODELED_ACTIVE_ECON_JOKERS))
  ?(ante<=3?1.1:0.6)
  :0;
 const soldEconVal=supportsSwash?0.6:closing&&income(soldId)?(upgrade?0:0.6*retention):isSellOrSwap&&!!soldId&&!finalShop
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
 // Baseball is already in the projected product. Its factor grows without adding a new XMult source.
 const flatUpgrade=horizon?.lateFull&&candidate.action.kind==='swap_joker'&&!!soldId&&!!boughtId
  &&FLAT_COMMONS.has(normalizeCanonicalJokerId(soldId))&&value(soldJokerInstance?.edition)==='base'
  &&baseProxy.composition.activeXMultCount<=1&&deltaXMult>0.05
  &&(afterProxy.composition.activeXMultCount>baseProxy.composition.activeXMultCount
   ||(ALL_JOKER_FACTS[normalizeCanonicalJokerId(boughtId)]?.rarity===2&&owned.some(j=>j.catalogId==='baseball')))
  &&deltaLogNext>0&&deltaLogBoss>=0&&(!sim||sim.candidateWinRate>=sim.baseWinRate);
 const replacesWeakOrDecaying=!supportsSwash&&candidate.action.kind==='swap_joker'&&!!soldId
  &&!soldHasUnknownCounter
  &&(shopCal2B
   ?(inSet(soldId,DECAYING_LATE_JOKERS)||(inSet(soldId,TIER0_UTILITY_JOKERS)&&!soldIsActiveEcon2B)||(soldIsActiveEcon2B&&finalShop))
   :(DECAYING_LATE_JOKERS.has(soldId)||TIER0_UTILITY_JOKERS.has(soldId)||(ECON_JOKERS.has(soldId)&&finalShop)))
  &&(deltaLogNext>0.05||boughtIsUniversalXMult);

 const sellsAstronomerWithFree=Boolean(candidate.action.metadata.sellsAstronomer)&&hasFreeOfferInShop;
 let sellsScalingOrEconOpenSlot=candidate.action.kind==='sell_joker'&&Boolean(candidate.action.metadata.sellsScalingOrEcon)&&openSlots>0;

 // Bloque 2B (opt-in): Stencil dead-weight sell exemption when selling a non-Stencil joker
 // produces a genuine net projected score / blind-margin gain without hurting simulated survival.
 let isStandaloneSellVal=candidate.action.kind==='sell_joker'?1:0;
 if(shop2B&&isStandaloneSellVal&&deltaLogNext>=0&&deltaLogBoss>=0&&!soldHasUnknownCounter
  &&(!context.simByActionId||(sim&&sim!==context.simByActionId.get('hold')&&sim.candidateWinRate>=sim.baseWinRate))
  &&evaluateBoardConflicts(owned).length>evaluateBoardConflicts(value(candidate.projectedState.observed.jokers)??owned).length){
  isStandaloneSellVal=0;
  sellsScalingOrEconOpenSlot=false;
 }
 if(shop2B&&ownsStencil&&candidate.action.kind==='sell_joker'&&!!soldId&&soldId!=='stencil'&&!soldHasUnknownCounter){
  const soldNorm=normalizeCanonicalJokerId(soldId);
  const simSafe=!sim||sim.candidateWinRate>=sim.baseWinRate-0.02;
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

 const handsInfo=topHandsByLevel(state);
 const upgradesPrimaryHand=candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&candidate.targetHand===handsInfo.primary?1:0;
 const upgradesTiedTopHand=candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&handsInfo.tiedTop.has(candidate.targetHand)&&!upgradesPrimaryHand?1:0;

 // Bloque 2B (opt-in): detect clearly off-build loose shop planet purchases (no Constellation, not $0 Astronomer).
 let isOffBuildPlanet2B=false;
 if(shop2B&&candidate.action.kind==='buy_use_planet'&&!!candidate.targetHand&&!ownsConstellation&&!owned.some(j=>j.catalogId==='astronomer')&&!candidate.action.metadata.isFree){
  const hb=value(state.observed.handBases);
  const counts=value(state.observed.jokerContext)?.handCounts;
  const allHandStats=(Object.keys(hb&&'values' in hb?hb.values:{}) as HandId[]).map(h=>({
   hand:h,
   level:hb&&'values' in hb?(value(hb.values[h])?.level??1):1,
   played:value(counts?.[h])??0,
  }));
  const maxPlayed=allHandStats.reduce((m,e)=>Math.max(m,e.played),0);
  const maxLevel=allHandStats.reduce((m,e)=>Math.max(m,e.level),1);
  const targetEntry=allHandStats.find(e=>e.hand===candidate.targetHand);
  const targetPlayed=targetEntry?.played??(value(counts?.[candidate.targetHand])??0);
  const targetLevel=targetEntry?.level??1;
  const rankedByBuild=[...allHandStats]
   .filter(e=>e.level>=2||e.played>=2)
   .sort((a,b)=>(b.played-a.played)||(b.level-a.level));
  const top2Build=new Set(rankedByBuild.slice(0,2).map(e=>e.hand));
  const onBuild=upgradesPrimaryHand===1||upgradesTiedTopHand===1
   ||(candidate.targetHand===handsInfo.mostPlayed&&maxPlayed>=2)
   ||top2Build.has(candidate.targetHand)
   ||targetPlayed>=3;
  const hasConsolidatedBuild=maxPlayed>=2||maxLevel>=2;
  if(hasConsolidatedBuild&&!onBuild&&(targetPlayed===0||(targetPlayed<=1&&targetLevel===1&&(maxPlayed>=4||maxLevel>=3)))){
   isOffBuildPlanet2B=true;
  }
 }

 const scalesHologram=(ownsHologram&&(candidate.action.kind==='buy_playing_card'||candidate.action.metadata.packFamily==='standard'))?1:0;
 const scalesConstellation=(ownsConstellation&&(candidate.action.kind==='buy_use_planet'||candidate.action.metadata.packFamily==='celestial'))?1:0;
 const scalesRedCard=(ownsRedCard&&candidate.action.kind==='open_pack'&&!finalShop&&candidate.action.price<=4)?1:0;
 const triggersHallucination=(ownsHallucination&&candidate.action.kind==='open_pack')?1:0;

 // Voucher value (reusing exact catalog sets, plus Telescope alignment & Hieroglyph with >=5 hands).
 let voucherPersistentValue=0;
 let telescopeAligned=0;
 if(candidate.action.kind==='buy_voucher'){
  const vid=candidate.action.metadata.catalogId??'';
  if(vid==='v_antimatter')voucherPersistentValue=1.4;
  else if(PERSISTENT_RESOURCE_VOUCHERS.has(vid))voucherPersistentValue=1.0;
  else if(ECON_VOUCHERS.has(vid))voucherPersistentValue=finalShop?0:0.95;
  else if(vid==='v_telescope'){
   const aligned=handsInfo.primary!==null&&handsInfo.mostPlayed!==null&&handsInfo.primary===handsInfo.mostPlayed;
   telescopeAligned=aligned?1:0;
   voucherPersistentValue=aligned?0.9:0.25;
  } else if(vid==='v_hieroglyph'){
   const handsPerRound=value(state.observed.resources.handsPerRound)??4;
   voucherPersistentValue=handsPerRound>=5&&ante<=6?0.95:0.15;
  } else if(SURPLUS_SCALING_VOUCHERS.has(vid)){
   voucherPersistentValue=finalShop?0.1:0.75;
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
  if(finalShop){
   reserve=0;
  } else if(regime==='survival'){
   const criticalDanger=mcRegime&&sim?sim.baseWinRate<0.40:baseProxy.logScoreToNextBlind<0.05;
   reserve=criticalDanger?Math.min(baseReserve,10):Math.min(baseReserve,15);
  } else if(ante>=6&&baseProxy.logScoreToBoss<0.20){
   reserve=Math.min(baseReserve,ante>=7?15:20);
  }
 }
 const spend=horizon?.spend===true;
 if(spend)reserve=0;
 const waiveInterest=spend||upgrade;
 const lost=horizon?.isEndless&&isFinalBossShop(state)?interestLost(state,moneyBefore,moneyAfter,true):candidate.action.interestLost;
 const surplusBefore=Math.max(0,moneyBefore-reserve);
 const holdExcessCashBase=!ownsCashScaler
  ?(finalShop?clamp(moneyBefore/20,0,2.5):clamp(Math.max(0,moneyBefore-reserve-4)/20,0,2.5))
  :0;
 const holdExcessCashOverCap=(candidate.action.kind==='hold'||isOffBuildPlanet2B)?holdExcessCashBase:0;
 const immediateNetCashGainNorm=candidate.action.kind==='buy_use_tarot'
  ?clamp((candidate.immediateNetCashGain??0)/10,-1.5,3.0)
  :0;

 // Bloque 2B (opt-in): smooth rerollOverCapValue near the interest cap, allowing up to 1 interest tier ($5)
 // of tolerance in Ante >= 4 or when a decaying joker is near expiry (ice_cream <= 25, popcorn <= 8, ramen <= 1.25).
 let staysAboveReserve=moneyAfter>=reserve?1:0;
 let rerollOverCapValue=candidate.action.kind==='reroll'
  ?(finalShop&&!ownsCashScaler&&moneyAfter>=6?1.2
    :surplusBefore>=rerollCost&&(moneyAfter>=reserve+(rerollCost>=6?5:0))?clamp((moneyAfter-reserve)/10,0.45,1.6)
    :0)
  :0;
 if(shop2B&&candidate.action.kind==='reroll'&&!ownsCashScaler){
  if(finalShop&&moneyAfter>=6){
   rerollOverCapValue=1.2;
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
   if(effSurplusBefore>0&&effMoneyAfter>=0){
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
 // Keep enough to buy the find. A zero reserve must not turn a speculative roll into a premium upgrade.
 if(spend&&candidate.action.kind==='reroll')rerollOverCapValue=moneyAfter>=6?Math.min(0.45,rerollOverCapValue):0;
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
  deltaProxyLogScore:isOffBuildPlanet2B?Math.min(0,clamp(deltaLogNext,-1.5,2.0)):clamp(deltaLogNext,-1.5,2.0),
  proxyLogScoreToBoss:clamp(afterProxy.logScoreToBoss,-2,2),
  deltaProxyLogBoss:isOffBuildPlanet2B?Math.min(0,clamp(deltaLogBoss,-1.5,2.0)):clamp(deltaLogBoss,-1.5,2.0),
  closesNextBlindGap:isOffBuildPlanet2B?0:closesNextGap,
  closesBossGap:isOffBuildPlanet2B?0:closesBossGap,
  bossCounterPenalty:afterProxy.composition.bossCounterPenalty,

  // 3. Composition balance.
  addsMissingBaseMult:isBuyOrSwap&&needsBaseMult&&deltaFlatMult>=4?clamp(deltaFlatMult/15,0.4,1.5):0,
  addsMissingChips:isBuyOrSwap&&needsChips&&deltaChips>=30?clamp(deltaChips/80,0.4,1.5):0,
  addsActiveXMult:isBuyOrSwap&&deltaXMult>=0.35?clamp(Math.log2(Math.max(1,afterProxy.composition.activeXMultProduct/Math.max(1,baseProxy.composition.activeXMultProduct))),0,2.0):0,
  addsScalingPotential:Number((boughtScalingVal-soldScalingVal).toFixed(3)),
  addsEconEngine:Number((boughtEconVal-soldEconVal).toFixed(3)),
  isDormantXMultWhenStarving:isDormantXMultBought&&needsBaseMult?1:0,
  sellsUnknownCounterScaler,
  replacesWeakOrDecaying:flatUpgrade||upgrade||replacesWeakOrDecaying?1:0,
  isDecayingLate:isBuyOrSwap&&boughtIsDecayingLate?1:0,
  isPureUtilityEarly:(isBuyOrSwap&&boughtIsPureUtility&&ante<=2&&openSlots>=3)||isOffBuildPlanet2B?1:0,
  boughtIsRental:isBuyOrSwap&&boughtIsRental?1:0,
  nerfsStencil:nerfsStencil?1:0,
  sellsAstronomerWithFreeOffers:sellsAstronomerWithFree?1:0,
  sellsScalingOrEconWithOpenSlot:sellsScalingOrEconOpenSlot?1:0,

  // 4. Economy & 3-round horizon.
  moneyAfterNorm:clamp(moneyAfter/50,-0.5,2.5),
  interestLostNorm:waiveInterest?0:clamp(lost/5,0,2),
  staysAboveInterestCap:upgrade&&moneyBefore>=reserve?1:staysAboveReserve,
  exceedsInterestCapBefore:surplusBefore>=4?1:0,
  holdExcessCashOverCap,
  immediateNetCashGainNorm,
  deltaHorizonCash3RNorm:waiveInterest?0:deltaHorizon!==null?clamp(deltaHorizon/20,-2,2):0,
  isFreeOffer:candidate.action.metadata.isFree?1:0,
  spendRatio:flatUpgrade||upgrade?0:moneyBefore>0?clamp(candidate.action.price/moneyBefore,0,1.5):0,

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
  isSwapAction:candidate.action.kind==='swap_joker'?1:0,
  isStandaloneSell:isStandaloneSellVal,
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

import {bossScenario} from './boss-scenario.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {blindRequirement,SUIT_DEBUFF_BOSSES} from '../catalog/blinds.js';
import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {inspectDeckMaterial} from '../state/deck-material.js';
import type {Fact,GameStateV02,JokerInstance} from '../state/model.js';
import {FIT_PROFILES} from './fit-profiles.js';
import {normalizeCanonicalJokerId} from './shadow22/contract.js';
import {ECON_JOKERS,TIER2_SCALING_JOKERS,TIER3_XMULT_JOKERS,UNMODELED_ACTIVE_ECON_JOKERS} from './shop-fallback.js';

const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;

export interface ProxyCompositionSummary {
 activeChips:number;
 activeFlatMult:number;
 activeXMultProduct:number;
 activeXMultCount:number;
 dormantXMultCount:number;
 scalingCount:number;
 econCount:number;
 decayingCount:number;
 unknownCounterCount:number;
 bossCounterPenalty:number;
}

export interface PartialScoreProxyEstimate {
 bestHand:HandId;
 perHandScore:number;
 effectiveHands:number;
 roundScoreEstimate:number;
 nextBlindTarget:number;
 bossTarget:number;
 /** log10(roundScoreEstimate / nextBlindTarget); 0 = exact clear, +0.30 = 2x safe margin. */
 logScoreToNextBlind:number;
 /** log10(roundScoreEstimate / bossTarget). */
 logScoreToBoss:number;
 deckAssumed:'observed'|'unknown_conservative';
 composition:ProxyCompositionSummary;
 xmultByHand?:Readonly<Partial<Record<HandId,number>>>|undefined;
}

export interface PartialScoreProxyOptions {
 shop2B?:boolean|undefined;
 /** Enable calibrated H1 repeatability, discard, and boss-modifier discounts (`shadow-2.1-cal`).
  * Defaults to `false` so production `utility-2.1-bt` remains bit-for-bit identical. */
 calibrated?:boolean|undefined;
 /** Fase A (A1/A2): canonical joker IDs (`trousers`, `caino`, `madness`) + no invented unknown counters.
  * Defaults to `false` so production and A0 control remain bit-for-bit identical to 7f41dd1. */
 strictObservedCounters?:boolean|undefined;
 /** Paso 2B (`A2-cal`): canonical ID matching in scaling/econ composition sets (`trousers`, `caino`, `golden_joker`).
  * Defaults to `false` so A0/A1/A2 remain strictly without drift. */
 shopCal2B?:boolean|undefined;
 /** PR B2.2: propagate same-Ante bossCounterPenalty (raw, discounted once in features) and honor Burglar vs The Needle. */
 nextBlindScenario?:boolean|undefined;
}

const DECAYING_IDS=new Set(['popcorn','ice_cream','selzer','gros_michel']);
const FACE_RELIANT_IDS=new Set(['photograph','scary_face','smiley','sock_and_buskin','baron','triboulet','midas_mask','business','reserved_parking']);
const EVALUATED_HANDS:readonly HandId[]=['high_card','pair','two_pair','three_kind','straight','flush','full_house'];

interface HandEvaluation {
 hand:HandId;
 perHand:number;
 roundScore:number;
 activeChips:number;
 activeFlatMult:number;
 activeXMultProduct:number;
 activeXMultCount:number;
 dormantXMultCount:number;
}

function handBaseFor(state:GameStateV02,hand:HandId):{level:number;chips:number;mult:number} {
 const hb=value(state.observed.handBases);
 if(hb&&'values' in hb){
  const entry=value(hb.values[hand]);
  if(entry)return entry;
 }
 const [chips,mult]=HAND_BASES[hand];
 return {level:1,chips,mult};
}

function expectedCardChips(hand:HandId):number {
 // Conservative average scoring card chips (without inventing enhanced/foil cards).
 switch(hand){
  case 'high_card': return 10;
  case 'pair': return 18;
  case 'two_pair': return 32;
  case 'three_kind': return 26;
  case 'straight': return 40;
  case 'flush': return 38;
  case 'full_house': return 42;
  default: return 32;
 }
}

function scoringCardsCount(hand:HandId):number {
 switch(hand){
  case 'high_card': return 1;
  case 'pair': return 2;
  case 'three_kind': return 3;
  case 'two_pair': return 4;
  default: return 5;
 }
}

function calibratedDiscardFactor(hand:HandId,effectiveDiscards:number):number {
 if(effectiveDiscards>=3)return 1.0;
 if(effectiveDiscards===2){
  if(hand==='high_card'||hand==='pair')return 1.0;
  if(hand==='two_pair'||hand==='three_kind')return 0.94;
  return 0.90;
 }
 if(effectiveDiscards===1){
  if(hand==='high_card')return 1.0;
  if(hand==='pair')return 0.95;
  if(hand==='two_pair')return 0.86;
  if(hand==='three_kind')return 0.82;
  return 0.76;
 }
 // 0 discards (e.g. The Water): drawing multi-card combos is sharply constrained.
 if(hand==='high_card')return 1.0;
 if(hand==='pair')return 0.90;
 if(hand==='two_pair')return 0.72;
 if(hand==='three_kind')return 0.68;
 return 0.55;
}

function calibratedHandRepeatabilityFactor(
 hand:HandId,
 jokers:readonly JokerInstance[],
 handCounts:Record<string,Fact<number>>|undefined,
 level:number,
 deckSuitsMaxRatio:number,
 deckRankMaxRatio:number,
 effectiveDiscards:number,
 nextBlindBossId:string,
 hasChicot:boolean,
):number {
 const has=new Set(jokers.map(j=>j.catalogId));
 const played=value(handCounts?.[hand])??0;
 const historyBoost=played>=8?0.08:played>=4?0.04:0;
 const levelBoost=level>=4?0.06:level>=2?0.03:0;
 let base:number;
 let hasEnabler=false;
 switch(hand){
  case 'high_card': base=1.0; hasEnabler=true; break;
  case 'pair': base=0.98; hasEnabler=true; break;
  case 'two_pair': base=Math.min(0.95,0.80+historyBoost+levelBoost); hasEnabler=true; break;
  case 'three_kind': {
   const rankBoost=deckRankMaxRatio>=0.14?0.16:deckRankMaxRatio>=0.11?0.08:0;
   hasEnabler=rankBoost>0;
   base=Math.min(0.90,0.48+rankBoost+historyBoost+levelBoost);
   break;
  }
  case 'flush': {
   const utility=(has.has('four_fingers')||has.has('smeared')?0.24:0)
    +(deckSuitsMaxRatio>=0.42?0.26:deckSuitsMaxRatio>=0.34?0.15:0);
   hasEnabler=utility>0;
   base=Math.min(0.92,0.40+utility+historyBoost+levelBoost);
   break;
  }
  case 'straight': {
   const utility=(has.has('shortcut')?0.28:0)+(has.has('four_fingers')?0.18:0);
   hasEnabler=utility>0;
   base=Math.min(0.90,0.34+utility+historyBoost+levelBoost);
   break;
  }
  case 'full_house': {
   const rankBoost=deckRankMaxRatio>=0.14?0.20:deckRankMaxRatio>=0.11?0.10:0;
   hasEnabler=rankBoost>0;
   base=Math.min(0.86,0.32+rankBoost+historyBoost+levelBoost);
   break;
  }
  default: base=0.30; break;
 }
 let factor=base*calibratedDiscardFactor(hand,effectiveDiscards);
 if(!hasChicot){
  if(nextBlindBossId==='the_needle'){
   // Single-hand variance: missing one draw on a combo hand is immediately lethal.
   if(hand==='flush'||hand==='straight'||hand==='full_house')factor*=hasEnabler?0.88:0.74;
   else if(hand==='three_kind'||hand==='two_pair')factor*=0.88;
   else factor*=0.95;
  } else if(nextBlindBossId==='the_manacle'){
   if(hand==='flush'||hand==='straight'||hand==='full_house')factor*=0.82;
   else if(hand==='three_kind'||hand==='two_pair')factor*=0.88;
   else if(hand==='pair')factor*=0.94;
   else factor*=0.97;
  } else if(nextBlindBossId==='the_hook'){
   if(hand==='flush'||hand==='straight'||hand==='full_house'||hand==='three_kind'||hand==='two_pair')factor*=0.84;
   else factor*=0.92;
  } else if(nextBlindBossId==='the_mouth'){
   if(hand==='flush'||hand==='straight'||hand==='full_house')factor*=0.72;
   else if(hand==='three_kind')factor*=0.82;
   else if(hand==='two_pair')factor*=0.90;
   else factor*=0.96;
  } else if(nextBlindBossId==='the_house'){
   factor*=0.86;
  }
 }
 return Math.max(0.15,Math.min(1.0,factor));
}

function handRepeatabilityFactor(
 hand:HandId,
 jokers:readonly JokerInstance[],
 handCounts:Record<string,Fact<number>>|undefined,
 level:number,
 deckSuitsMaxRatio:number,
):number {
 const has=new Set(jokers.map(j=>j.catalogId));
 const played=value(handCounts?.[hand])??0;
 const historyBoost=played>=6?0.08:played>=3?0.04:0;
 const levelBoost=level>=3?0.06:level>=2?0.03:0;
 switch(hand){
  case 'high_card': return 1.0;
  case 'pair': return 1.0;
  case 'two_pair': return Math.min(1.0,0.92+historyBoost+levelBoost);
  case 'three_kind': return Math.min(0.95,0.78+historyBoost+levelBoost);
  case 'flush': {
   const utility=(has.has('four_fingers')||has.has('smeared')?0.14:0)+(deckSuitsMaxRatio>=0.38?0.12:0);
   return Math.min(0.96,0.76+utility+historyBoost+levelBoost);
  }
  case 'straight': {
   const utility=(has.has('shortcut')?0.16:0)+(has.has('four_fingers')?0.10:0);
   return Math.min(0.94,0.68+utility+historyBoost+levelBoost);
  }
  case 'full_house': return Math.min(0.90,0.62+historyBoost+levelBoost);
  default: return 0.55;
 }
}

function knownCounter(joker:JokerInstance,...keys:string[]):number|undefined {
 for(const key of keys){
  const v=value(joker.counters[key]);
  if(v!==undefined)return v;
 }
 return undefined;
}

interface JokerHandBonus {
 chips:number;
 mult:number;
 xmult:number;
 scoredPlusMult:number;
 heldPlusMult:number;
 slotPlusMult:number;
 scoredXMult:number;
 heldXMult:number;
 slotXMult:number;
 isActiveXMult:boolean;
 isDormantXMult:boolean;
 hasUnknownCounter:boolean;
}

interface CalibratedJokerContext {
 calibrated:boolean;
 strictObservedCounters:boolean;
 repeatFactor:number;
 debuffedSuit:'S'|'H'|'D'|'C'|undefined;
 debuffedSuitRatio:number;
 darkSuitRatio:number;
}

const SUIT_JOKER_TARGET:Readonly<Record<string,'S'|'H'|'D'|'C'>>={
 greedy_joker:'D',
 lusty_joker:'H',
 wrathful_joker:'S',
 gluttenous_joker:'C',
 arrowhead:'S',
 onyx_agate:'C',
};

function evaluateSingleJokerForHand(
 joker:JokerInstance,
 state:GameStateV02,
 jokers:readonly JokerInstance[],
 hand:HandId,
 handsPerRound:number,
 discardsPerRound:number,
 bossId:string,
 deckSummary:ReturnType<typeof inspectDeckMaterial>,
 cal?:CalibratedJokerContext,
):JokerHandBonus {
 const strict=Boolean(cal?.strictObservedCounters);
 const id=strict?normalizeCanonicalJokerId(joker.catalogId):joker.catalogId;
 const ed=value(joker.edition)??'base';
 let chips=ed==='foil'?50:0;
 let scoredPlusMult=0;
 let heldPlusMult=0;
 let slotPlusMult=ed==='holographic'?10:0;
 let scoredXMult=1;
 let heldXMult=1;
 let slotXMult=ed==='polychrome'?1.5:1;
 let isDormantXMult=false;
 let hasUnknownCounter=false;

 const calibrated=Boolean(cal?.calibrated);
 const hasChicot=jokers.some(j=>j.catalogId==='chicot');
 const faceDebuffed=bossId==='the_plant'&&!hasChicot;
 const isNeedle=calibrated&&bossId==='the_needle'&&!hasChicot;
 const isPsychic=calibrated&&bossId==='the_psychic'&&!hasChicot;
 const activeSuitRatio=calibrated&&cal?.debuffedSuit?Math.max(0.05,1-cal.debuffedSuitRatio):1;
 const suitDebuffedThisJoker=Boolean(calibrated&&cal?.debuffedSuit&&SUIT_JOKER_TARGET[id]===cal.debuffedSuit);
 const hasPareidolia=jokers.some(j=>j.catalogId==='pareidolia');
 const hasSmeared=jokers.some(j=>j.catalogId==='smeared');
 const cards=scoringCardsCount(hand);
 const money=value(state.observed.money)??0;
 const slots=value(state.observed.resources.jokerSlots)??5;
 const ctx=value(state.observed.jokerContext);
 const hasKnownCounter=Object.values(joker.counters).some(f=>f.status==='known');
 const hasAnyUnknownCounter=Object.values(joker.counters).some(f=>f.status==='unknown');
 if(hasAnyUnknownCounter&&!hasKnownCounter)hasUnknownCounter=true;

 const cMult=knownCounter(joker,'mult','greenMult');
 const cChips=knownCounter(joker,'chips');
 const cX100=knownCounter(joker,'x100');

 switch(id){
  // Unconditional flat +Mult / +Chips
  case 'joker': slotPlusMult+=4; break;
  case 'half_joker': case 'half': if(!isPsychic&&cards<=3)slotPlusMult+=20; break;
  case 'abstract_joker': case 'abstract': slotPlusMult+=3*jokers.length; break;
  case 'gros_michel': slotPlusMult+=15; break;
  case 'popcorn': slotPlusMult+=cMult!==undefined?Math.max(0,cMult):(strict?0:12); break;
  case 'ice_cream': chips+=cChips!==undefined?Math.max(0,cChips):(strict?0:60); break;
  case 'mystic_summit': slotPlusMult+=isNeedle?10:15; break;
  case 'misprint': slotPlusMult+=11.5; break;
  case 'raised_fist': heldPlusMult+=8; break;
  case 'banner': chips+=30*Math.max(0,discardsPerRound-1); break;
  case 'stuntman': chips+=250; break;
  case 'blue_joker': {
   const deckCount=deckSummary?.full.total??52;
   const handSize=value(state.observed.resources.handSize)??8;
   chips+=2*Math.max(10,deckCount-handSize);
   break;
  }
  case 'bull':
  case 'bootstraps': {
   let effMoney=money;
   if(calibrated&&!hasChicot){
    if(bossId==='the_tooth'){
     effMoney=money-cards;
    } else if(bossId==='the_ox'){
     let oxHand:HandId='high_card';
     let maxPlayed=-1;
     const oxOrder:readonly HandId[]=[
      'flush_five','flush_house','five_kind','straight_flush','four_kind',
      'full_house','flush','straight','three_kind','two_pair','pair','high_card',
     ];
     for(const h of oxOrder){
      const p=value(ctx?.handCounts?.[h])??0;
      if(p>maxPlayed){maxPlayed=p;oxHand=h;}
     }
     if(hand===oxHand)effMoney=0;
    }
   }
   if(id==='bull')chips+=2*Math.max(0,effMoney);
   else slotPlusMult+=2*Math.floor(Math.max(0,effMoney)/5);
   break;
  }
  case 'swashbuckler': {
   let sellSum=0;
   for(const other of jokers){
    if(other.instanceId===joker.instanceId)continue;
    sellSum+=value(other.sellValue)??0;
   }
   slotPlusMult+=sellSum;
   break;
  }
  case 'erosion': {
   const startSize=value(ctx?.startingDeckSize)??52;
   const curSize=deckSummary?.full.total;
   if(curSize!==undefined&&curSize<startSize)slotPlusMult+=4*(startSize-curSize);
   break;
  }
  case 'stone': {
   const stones=deckSummary?.full.enhancements.stone??0;
   chips+=25*stones;
   break;
  }

  // Hand-type flat +Mult / +Chips
  case 'jolly': if(['pair','two_pair','three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))slotPlusMult+=8; break;
  case 'mad': if(['two_pair','full_house'].includes(hand))slotPlusMult+=10; break;
  case 'zany': if(['three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))slotPlusMult+=12; break;
  case 'crazy': if(['straight','straight_flush'].includes(hand))slotPlusMult+=12; break;
  case 'droll': if(['flush','straight_flush','flush_house','flush_five'].includes(hand))slotPlusMult+=10; break;
  case 'sly': if(['pair','two_pair','three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))chips+=50; break;
  case 'clever': if(['two_pair','full_house'].includes(hand))chips+=80; break;
  case 'wily': if(['three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))chips+=100; break;
  case 'devious': if(['straight','straight_flush'].includes(hand))chips+=100; break;
  case 'crafty': if(['flush','straight_flush','flush_house','flush_five'].includes(hand))chips+=80; break;

  // Card-triggered +Mult / +Chips (conservative expectation from scoring count)
  case 'greedy_joker': case 'lusty_joker': case 'wrathful_joker': case 'gluttenous_joker': {
   if(!suitDebuffedThisJoker){
    const suitHits=hand==='flush'?(hasSmeared?4:3.5):cards*(hasSmeared?0.45:0.25);
    scoredPlusMult+=3*suitHits*activeSuitRatio;
   }
   break;
  }
  case 'even_steven': scoredPlusMult+=4*cards*0.38*activeSuitRatio; break;
  case 'odd_todd': chips+=31*cards*0.38*activeSuitRatio; break;
  case 'scholar': chips+=20*Math.min(2,cards*0.18)*activeSuitRatio; scoredPlusMult+=4*Math.min(2,cards*0.18)*activeSuitRatio; break;
  case 'fibonacci': scoredPlusMult+=8*cards*0.35*activeSuitRatio; break;
  case 'walkie_talkie': chips+=10*cards*0.20*activeSuitRatio; scoredPlusMult+=4*cards*0.20*activeSuitRatio; break;
  case 'scary_face': if(!faceDebuffed)chips+=30*cards*(hasPareidolia?1:0.28)*activeSuitRatio; break;
  case 'smiley': if(!faceDebuffed)scoredPlusMult+=5*cards*(hasPareidolia?1:0.28)*activeSuitRatio; break;
  case 'shoot_the_moon': if(!faceDebuffed)heldPlusMult+=13*0.65*activeSuitRatio; break;
  case 'onyx_agate': if(!suitDebuffedThisJoker)scoredPlusMult+=7*(hand==='flush'?2.5:cards*0.25)*activeSuitRatio; break;
  case 'arrowhead': if(!suitDebuffedThisJoker)chips+=50*(hand==='flush'?2.5:cards*0.25)*activeSuitRatio; break;
  case 'wee': chips+=cChips??0; break;

  // Observed-history & counter-scaling +Mult / +Chips (honest floor if counter unknown!)
  case 'supernova': slotPlusMult+=Math.max(1,value(ctx?.handCounts?.[hand])??1); break;
  case 'fortune_teller': slotPlusMult+=value(ctx?.tarotsUsed)??0; break;
  case 'trousers':
   if(!strict){
    const artId=ALL_JOKER_FACTS[id]?.artId;
    const profile=artId?FIT_PROFILES[artId]:undefined;
    if(profile){
     if(profile.roles.includes('mult')&&profile.condition==='always')slotPlusMult+=6;
     else if(profile.roles.includes('chips')&&profile.condition==='always')chips+=40;
    }
    break;
   }
   slotPlusMult+=cMult!==undefined?Math.max(0,cMult):0;
   break;
  case 'green_joker': case 'ride_the_bus': case 'red_card': case 'spare_trousers': case 'flash': case 'ceremonial':
   slotPlusMult+=cMult!==undefined?Math.max(0,cMult):0;
   break;
  case 'runner': case 'square': case 'castle':
   chips+=cChips!==undefined?Math.max(0,cChips):0;
   break;

  // Active & conditional xMult jokers
  case 'cavendish': slotXMult*=3; break;
  case 'stencil': {
   const nonStencils=jokers.filter(j=>j.catalogId!=='stencil').length;
   const factor=Math.max(1,slots-nonStencils);
   slotXMult*=factor;
   if(factor<=1)isDormantXMult=true;
   break;
  }
  case 'photograph': {
   if(!faceDebuffed){
    const faceCount=deckSummary?((deckSummary.full.ranks.J??0)+(deckSummary.full.ranks.Q??0)+(deckSummary.full.ranks.K??0)):null;
    if(calibrated&&!hasPareidolia&&faceCount===0){
     isDormantXMult=true;
    } else {
     const hasChad=jokers.some(j=>j.catalogId==='hanging_chad');
     const baseFaceProb=hasPareidolia?1.0:(cards>=4?0.75:cards>=2?0.55:0.35);
     const deckFaceScale=(calibrated&&!hasPareidolia&&deckSummary&&deckSummary.full.total>0)
      ?Math.min(1.25,(faceCount!/deckSummary.full.total)/(12/52))
      :1.0;
     const faceProb=Math.min(1,baseFaceProb*deckFaceScale)*(isNeedle?0.75:1.0)*activeSuitRatio;
     const eff=hasChad?1+(Math.pow(2,3)-1)*faceProb:1+faceProb;
     scoredXMult*=eff;
     if(eff<=1.05)isDormantXMult=true;
    }
   } else {
    isDormantXMult=true;
   }
   break;
  }
  case 'card_sharp': {
   if(bossId==='the_eye'||handsPerRound<=1){
    isDormantXMult=true;
   } else if(calibrated){
    // Scale expected Card Sharp repeats by the hand's repeatability (Flush/Straight repeat less than Pair).
    const repeatsAfterFirst=Math.max(0,handsPerRound*(cal?.repeatFactor??1)-1);
    slotXMult*=(1+repeatsAfterFirst*3)/Math.max(1,1+repeatsAfterFirst);
   } else {
    // Active on hands 2..N of the round; effective average multiplier across the round.
    slotXMult*=(1+(handsPerRound-1)*3)/handsPerRound;
   }
   break;
  }
  case 'blackboard': {
   if(!calibrated){
    slotXMult*=2.1;
   } else {
    const darkRatio=cal?.darkSuitRatio??0.5;
    if(deckSummary&&darkRatio<=0.05){
     isDormantXMult=true;
    } else {
     let factor=darkRatio>=0.65?2.2:darkRatio>=0.40?1.65:(1+1.5*darkRatio);
     if(isNeedle)factor=Math.min(factor,1.35);
     if(discardsPerRound===0)factor=Math.min(factor,1.35);
     slotXMult*=factor;
     if(factor<=1.1)isDormantXMult=true;
    }
   }
   break;
  }
  case 'ramen': slotXMult*=cX100!==undefined?Math.max(1,cX100/100):(strict?1:1.85); break;
  case 'acrobat': slotXMult*=(handsPerRound<=1?3:(handsPerRound-1+3)/handsPerRound); break;
  case 'baseball': {
   const uncommons=jokers.filter(j=>ALL_JOKER_FACTS[j.catalogId]?.rarity===2).length;
   if(uncommons>0)slotXMult*=Math.pow(1.5,uncommons);
   else isDormantXMult=true;
   break;
  }
  case 'duo': if(['pair','two_pair','three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))slotXMult*=2; else isDormantXMult=true; break;
  case 'trio': if(['three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))slotXMult*=3; else isDormantXMult=true; break;
  case 'family': if(['four_kind','five_kind','flush_five'].includes(hand))slotXMult*=4; else isDormantXMult=true; break;
  case 'order': if(['straight','straight_flush'].includes(hand))slotXMult*=3; else isDormantXMult=true; break;
  case 'tribe': if(['flush','straight_flush','flush_house','flush_five'].includes(hand))slotXMult*=2; else isDormantXMult=true; break;
  case 'throwback': {
   const skips=value(ctx?.blindsSkipped)??0;
   const factor=1+0.25*skips;
   slotXMult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'constellation': {
   const factor=cX100!==undefined?Math.max(1,cX100/100):1;
   slotXMult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'steel_joker': {
   const steels=deckSummary?.full.enhancements.steel??0;
   const factor=1+0.2*steels;
   slotXMult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'drivers_license': {
   const enhanced=deckSummary
    ?Object.entries(deckSummary.full.enhancements).reduce((s,[k,n])=>s+(k!=='none'?n:0),0)
    :0;
   if(enhanced>=16)slotXMult*=3;
   else isDormantXMult=true;
   break;
  }
  case 'madness': case 'caino':
   if(!strict){
    const artId=ALL_JOKER_FACTS[id]?.artId;
    const profile=artId?FIT_PROFILES[artId]:undefined;
    if(profile){
     if(profile.roles.includes('mult')&&profile.condition==='always')slotPlusMult+=6;
     else if(profile.roles.includes('chips')&&profile.condition==='always')chips+=40;
     else if(profile.roles.includes('xmult')&&(scoredXMult*heldXMult*slotXMult)<=1)isDormantXMult=true;
    }
    break;
   }
   {
    const factor=cX100!==undefined?Math.max(1,cX100/100):1;
    slotXMult*=factor;
    if(factor<=1.01)isDormantXMult=true;
   }
   break;
  case 'hologram': case 'vampire': case 'campfire': case 'obelisk': case 'lucky_cat':
  case 'glass': case 'hit_the_road': case 'canio': case 'yorick': {
   const factor=cX100!==undefined?Math.max(1,cX100/100):1;
   slotXMult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'triboulet': {
   if(!faceDebuffed){
    const kqCount=deckSummary?((deckSummary.full.ranks.K??0)+(deckSummary.full.ranks.Q??0)):null;
    if(calibrated&&kqCount===0){
     isDormantXMult=true;
    } else {
     const kqScale=(calibrated&&deckSummary&&deckSummary.full.total>0)
      ?Math.min(1.4,(kqCount!/deckSummary.full.total)/(8/52))
      :1.0;
     scoredXMult*=1+(1.8-1)*kqScale*(isNeedle?0.75:1.0)*activeSuitRatio;
    }
   } else {
    isDormantXMult=true;
   }
   break;
  }
  case 'baron': {
   if(!faceDebuffed&&deckSummary){
    const kings=deckSummary.full.ranks.K??0;
    const heldKings=Math.min(3,(kings/Math.max(1,deckSummary.full.total))*5)*activeSuitRatio;
    const factor=Math.pow(1.5,heldKings);
    heldXMult*=factor;
    if(factor<=1.1)isDormantXMult=true;
   } else {
    isDormantXMult=true;
   }
   break;
  }
  case 'bloodstone': {
   if(calibrated&&deckSummary&&deckSummary.full.total>0){
    const heartCount=(deckSummary.full.suits.H??0)+(hasSmeared?(deckSummary.full.suits.D??0):0)+(deckSummary.full.enhancements.wild??0);
    if(heartCount===0){
     isDormantXMult=true;
    } else {
     const heartScale=Math.min(1.5,(heartCount/deckSummary.full.total)/0.25);
     const baseGain=(hand==='flush'?(isNeedle?0.45:0.75):0.15)*heartScale;
     scoredXMult*=1+baseGain*activeSuitRatio;
    }
   } else {
    scoredXMult*=hand==='flush'?(isNeedle?1.45:1.75):1.15;
   }
   break;
  }
  case 'ancient': {
   if(calibrated&&deckSummary&&deckSummary.full.total>0){
    const rawSuit=knownCounter(joker,'suit');
    const suitKey=rawSuit===0?'S':rawSuit===1?'H':rawSuit===2?'D':rawSuit===3?'C':undefined;
    if(suitKey){
     const matchCount=(deckSummary.full.suits[suitKey]??0)+(deckSummary.full.enhancements.wild??0);
     if(matchCount===0){
      isDormantXMult=true;
     } else {
      const suitScale=Math.min(1.5,(matchCount/deckSummary.full.total)/0.25);
      scoredXMult*=1+(hand==='flush'?(isNeedle?0.45:0.8):0.15)*suitScale*activeSuitRatio;
     }
    } else {
     scoredXMult*=hand==='flush'?(isNeedle?1.45:1.8):1.15;
    }
   } else {
    scoredXMult*=hand==='flush'?(isNeedle?1.45:1.8):1.15;
   }
   break;
  }
  case 'flower_pot': {
   if(cards<4){
    isDormantXMult=true;
   } else if(calibrated&&deckSummary){
    const wilds=deckSummary.full.enhancements.wild??0;
    const present=(['S','H','D','C'] as const).filter(s=>(deckSummary.full.suits[s]??0)>0).length;
    if(present+wilds<4)isDormantXMult=true;
    else slotXMult*=(isNeedle?1.25:1.5);
   } else {
    slotXMult*=(isNeedle?1.25:1.5);
   }
   break;
  }
  case 'seeing_double': {
   if(cards<4){
    isDormantXMult=true;
   } else if(calibrated&&deckSummary){
    const clubs=(deckSummary.full.suits.C??0)+(hasSmeared?(deckSummary.full.suits.S??0):0)+(deckSummary.full.enhancements.wild??0);
    if(clubs===0)isDormantXMult=true;
    else slotXMult*=(isNeedle?1.35:1.6);
   } else {
    slotXMult*=(isNeedle?1.35:1.6);
   }
   break;
  }
  case 'idol': isDormantXMult=true; break;
  default: {
   // Generic fallback from FIT_PROFILES for lesser-used flat scoring jokers.
   if(!(strict&&hasUnknownCounter)){
    const artId=ALL_JOKER_FACTS[id]?.artId;
    const profile=artId?FIT_PROFILES[artId]:undefined;
    if(profile){
     if(profile.roles.includes('mult')&&profile.condition==='always')slotPlusMult+=6;
     else if(profile.roles.includes('chips')&&profile.condition==='always')chips+=40;
     else if(profile.roles.includes('xmult')&&(scoredXMult*heldXMult*slotXMult)<=1)isDormantXMult=true;
    }
   }
  }
 }

 const mult=scoredPlusMult+heldPlusMult+slotPlusMult;
 const xmult=scoredXMult*heldXMult*slotXMult;
 const isActiveXMult=xmult>1.05;
 return {
  chips,mult,xmult,
  scoredPlusMult,heldPlusMult,slotPlusMult,
  scoredXMult,heldXMult,slotXMult,
  isActiveXMult,isDormantXMult:!isActiveXMult&&(isDormantXMult||TIER3_XMULT_JOKERS.has(id)),hasUnknownCounter,
 };
}

/** Analytical H1 round-score estimator for partial or unknown decks.
 * Never invents hidden cards or RNG; strictly reflects observed hand bases,
 * jokers, editions, known counters, vouchers, resources, and boss modifiers. */
export function estimatePartialRunScore(
 state:GameStateV02,
 options:PartialScoreProxyOptions={},
):PartialScoreProxyEstimate {
 const bossAware=options.shop2B===true;
 const calibrated=Boolean(options.calibrated);
 const strictObservedCounters=Boolean(options.strictObservedCounters);
 const shopCal2B=Boolean(options.shopCal2B);
 const nextBlindScenario=options.nextBlindScenario===true;
 const jokers=value(state.observed.jokers)??[];
 const nextBlind=value(state.observed.nextBlind);
 const visibleBoss=value(state.observed.visibleBoss);
 const ante=nextBlind?.ante??1;
 const bossId=bossAware&&nextBlind?.kind!=='boss'?'none':nextBlind?.kind==='boss'
  ?(value(nextBlind.bossId)??(bossAware&&visibleBoss?.ante===ante?value(visibleBoss.bossId):undefined)??'none')
  :(value(visibleBoss?.bossId)??'none');
 const nextBlindBossId=bossAware&&jokers.some(j=>j.catalogId==='chicot')?'none':nextBlind?.kind==='boss'?(value(nextBlind.bossId)??(bossAware&&visibleBoss?.ante===ante?value(visibleBoss.bossId):undefined)??'none'):'none';
 const deckId=value(state.observed.deckId)??'blue';
 const vouchers=value(state.observed.outOfScope)?.vouchers??[];
 const ctx=value(state.observed.jokerContext);
 const handCounts=ctx?.handCounts;
 const consumables=value(ctx?.consumables)??[];
 const deckSummary=inspectDeckMaterial(state);

 const hasObservatory=vouchers.includes('v_observatory');
 const hasChicot=jokers.some(j=>j.catalogId==='chicot');

 const rawHands=value(state.observed.resources.handsPerRound)??(deckId==='blue'?5:4);
 const rawDiscards=value(state.observed.resources.discardsPerRound)??3;
 const burglars=bossAware?jokers.filter(j=>j.catalogId==='burglar').length:0;
 const effectiveHands=nextBlindBossId==='the_needle'&&(!calibrated||!hasChicot)?1+3*burglars:Math.max(1,rawHands+3*burglars);
 const effectiveDiscards=burglars>0?0:(nextBlindBossId==='the_water'&&(!calibrated||!hasChicot))
  ?0
  :(calibrated&&nextBlindBossId==='the_house'&&!hasChicot?Math.max(0,rawDiscards-1):Math.max(0,rawDiscards));

 const fallbackNextTarget=blindRequirement(ante,nextBlind?.kind??'small',nextBlindBossId,'blue');
 const nextBlindTarget=value(nextBlind?.target)??(bossAware&&nextBlind?.kind==='boss'&&visibleBoss?.ante===ante?value(visibleBoss.target):undefined)??(fallbackNextTarget.ok?fallbackNextTarget.target:300);
 const fallbackBossTarget=blindRequirement(ante,'boss',bossId,'blue');
 let bossTarget=(bossAware&&visibleBoss?.ante!==ante?undefined:value(visibleBoss?.target))??(nextBlind?.kind==='boss'?nextBlindTarget:(fallbackBossTarget.ok?fallbackBossTarget.target:nextBlindTarget*2));

 let deckSuitsMaxRatio=0.25;
 let deckRankMaxRatio=4/52;
 let darkSuitRatio=0.50;
 if(deckSummary&&deckSummary.full.total>0){
  const maxSuit=Math.max(deckSummary.full.suits.S,deckSummary.full.suits.H,deckSummary.full.suits.D,deckSummary.full.suits.C);
  deckSuitsMaxRatio=maxSuit/deckSummary.full.total;
  const maxRank=Math.max(0,...Object.values(deckSummary.full.ranks));
  deckRankMaxRatio=maxRank/deckSummary.full.total;
  darkSuitRatio=(deckSummary.full.suits.S+deckSummary.full.suits.C)/deckSummary.full.total;
 }

 const debuffedSuit=(calibrated||bossAware)&&!hasChicot?SUIT_DEBUFF_BOSSES[nextBlindBossId]:undefined;
 const debuffedSuitRatio=debuffedSuit
  ?(deckSummary&&deckSummary.full.total>0
    ?Math.max(0.05,Math.min(0.95,(deckSummary.full.suits[debuffedSuit]??0)/deckSummary.full.total))
    :0.25)
  :0;

 const hasBlueprint=jokers.filter(j=>j.catalogId==='blueprint'||j.catalogId==='brainstorm').length;
 const physicalScoring=jokers.filter(j=>j.catalogId!=='blueprint'&&j.catalogId!=='brainstorm');

 interface RawHandEval {
  hand:HandId;
  perHandRaw:number;
  repeat:number;
  eyeFactor:number;
  suitBossFactor:number;
  activeChips:number;
  activeFlatMult:number;
  xmult:number;
  activeXMultCount:number;
  dormantXMultCount:number;
  handUnknownCounters:number;
 }

 const rawEvals:RawHandEval[]=[];

 for(const hand of EVALUATED_HANDS){
  const base=handBaseFor(state,hand);
  const repeat=calibrated
   ?calibratedHandRepeatabilityFactor(hand,jokers,handCounts,base.level,deckSuitsMaxRatio,deckRankMaxRatio,effectiveDiscards,nextBlindBossId,hasChicot)
   :handRepeatabilityFactor(hand,jokers,handCounts,base.level,deckSuitsMaxRatio);

  let baseChips=base.chips;
  let baseMult=base.mult;
  if(calibrated&&nextBlindBossId==='the_arm'&&!hasChicot&&base.level>1&&effectiveHands>1){
   let levelSum=0;
   for(let h=0;h<effectiveHands;h++)levelSum+=Math.max(1,base.level-h);
   const avgLevel=levelSum/effectiveHands;
   const [l1Chips,l1Mult]=HAND_BASES[hand];
   const frac=(avgLevel-1)/(base.level-1);
   baseChips=l1Chips+(base.chips-l1Chips)*frac;
   baseMult=l1Mult+(base.mult-l1Mult)*frac;
  }

  const usePhasedMult=calibrated||bossAware;
  const cardChipsScale=(calibrated||bossAware)&&debuffedSuit?Math.max(0.1,1-debuffedSuitRatio):bossAware&&nextBlindBossId==='the_plant'?0.77:1;
  let chips=(nextBlindBossId==='the_flint'&&(!calibrated||!hasChicot)?Math.max(1,Math.floor(baseChips/2)):baseChips)+expectedCardChips(hand)*cardChipsScale;
  const baseHandMult=nextBlindBossId==='the_flint'&&(!calibrated||!hasChicot)?Math.max(1,Math.floor(baseMult/2)):baseMult;
  let mult=baseHandMult;
  let xmult=1;
  let scoredPlusMult=0,heldPlusMult=0,slotPlusMult=0;
  let scoredXMult=1,heldXMult=1,slotXMult=1;
  let activeChips=0,activeFlatMult=0,activeXMultCount=0,dormantXMultCount=0;
  let bestCopyableValue=0;
  let bestCopyBonus:JokerHandBonus|null=null;
  let handUnknownCounters=0;

  const calCtx:CalibratedJokerContext|undefined=(calibrated||strictObservedCounters||bossAware)
   ?{calibrated:calibrated||bossAware,strictObservedCounters,repeatFactor:repeat,debuffedSuit,debuffedSuitRatio,darkSuitRatio}
   :undefined;

  for(const joker of physicalScoring){
   const b=evaluateSingleJokerForHand(joker,state,jokers,hand,effectiveHands,effectiveDiscards,nextBlindBossId,deckSummary,calCtx);
   chips+=b.chips;
   mult+=b.mult;
   xmult*=b.xmult;
   scoredPlusMult+=b.scoredPlusMult;
   heldPlusMult+=b.heldPlusMult;
   slotPlusMult+=b.slotPlusMult;
   scoredXMult*=b.scoredXMult;
   heldXMult*=b.heldXMult;
   slotXMult*=b.slotXMult;
   activeChips+=b.chips;
   activeFlatMult+=b.mult;
   if(b.isActiveXMult)activeXMultCount++;
   if(b.isDormantXMult)dormantXMultCount++;
   if(b.hasUnknownCounter)handUnknownCounters++;
   if(ALL_JOKER_FACTS[joker.catalogId]?.blueprint){
    const copyScore=(b.xmult-1)*40+b.mult*2+b.chips*0.25;
    if(copyScore>bestCopyableValue){bestCopyableValue=copyScore;bestCopyBonus=b;}
   }
  }

  // Blueprint / Brainstorm mirror the strongest blueprint-compatible joker on board.
  for(let copy=0;copy<hasBlueprint;copy++){
   if(bestCopyBonus){
    chips+=bestCopyBonus.chips;
    mult+=bestCopyBonus.mult;
    xmult*=bestCopyBonus.xmult;
    scoredPlusMult+=bestCopyBonus.scoredPlusMult;
    heldPlusMult+=bestCopyBonus.heldPlusMult;
    slotPlusMult+=bestCopyBonus.slotPlusMult;
    scoredXMult*=bestCopyBonus.scoredXMult;
    heldXMult*=bestCopyBonus.heldXMult;
    slotXMult*=bestCopyBonus.slotXMult;
    activeChips+=bestCopyBonus.chips;
    activeFlatMult+=bestCopyBonus.mult;
    if(bestCopyBonus.isActiveXMult)activeXMultCount++;
   }
  }

  // Steel cards in observed deck contribute conservative held-in-hand x1.5 expectation.
  if(deckSummary&&deckSummary.full.total>0&&(deckSummary.full.enhancements.steel??0)>0){
   const steelActiveScale=(calibrated||bossAware)&&debuffedSuit?Math.max(0.25,1-debuffedSuitRatio):1;
   const heldSteels=Math.min(3,((deckSummary.full.enhancements.steel??0)/deckSummary.full.total)*4)*steelActiveScale;
   const steelFactor=Math.pow(1.5,heldSteels);
   xmult*=steelFactor;
   heldXMult*=steelFactor;
  }

  // Observatory voucher: x1.5 per matching Planet held in consumable tray.
  if(hasObservatory){
   for(const item of consumables){
    if(item.kind!=='planet')continue;
    const key=item.catalogId.startsWith('c_')?item.catalogId:`c_${item.catalogId}`;
    if(PLANET_HANDS[key]===hand){
     xmult*=1.5;
     slotXMult*=1.5;
    }
   }
  }

  const finalMult=usePhasedMult
   ?(((baseHandMult+scoredPlusMult)*scoredXMult+heldPlusMult)*heldXMult+slotPlusMult)*slotXMult
   :mult*xmult;
  const perHandRaw=deckId==='plasma'
   ?Math.floor(Math.pow(Math.floor((chips+finalMult)/2),2))
   :Math.floor(chips*finalMult);

  const eyeFactor=nextBlindBossId==='the_eye'&&!hasChicot?0.68:1.0;
  const suitBossFactor=(calibrated||bossAware)&&debuffedSuit
   ?(hand==='flush'?Math.max(0.2,1-debuffedSuitRatio*0.9):Math.max(0.5,1-debuffedSuitRatio*0.5))
   :1.0;
  rawEvals.push({hand,perHandRaw,repeat,eyeFactor,suitBossFactor,activeChips,activeFlatMult,xmult,activeXMultCount,dormantXMultCount,handUnknownCounters});
 }

 // Under calibrated mode, hands where the primary combo misses (the `1 - repeat` fraction)
 // still play a reliable secondary fallback hand (`pair` / `two_pair`, or `high_card` for `pair`),
 // except under The Mouth where switching hand types is forbidden.
 let highCardFloor=0;
 let pairFloor=0;
 let twoPairFloor=0;
 const secondaryAllowed=calibrated&&!(nextBlindBossId==='the_mouth'&&!hasChicot);
 if(secondaryAllowed){
  for(const e of rawEvals){
   const reliable=e.perHandRaw*e.repeat*e.suitBossFactor;
   if(e.hand==='high_card')highCardFloor=reliable;
   else if(e.hand==='pair')pairFloor=reliable;
   else if(e.hand==='two_pair')twoPairFloor=reliable;
  }
 }

 let bestEval:HandEvaluation|null=null;
 let unknownCounterCount=0;
 for(const e of rawEvals){
  let roundScore:number;
  if(!calibrated){
   roundScore=Math.max(1,Math.floor(e.perHandRaw*effectiveHands*e.repeat*e.eyeFactor*e.suitBossFactor));
  } else {
   const primaryPart=e.perHandRaw*e.repeat*e.suitBossFactor;
   let secondaryPerHand=0;
   if(secondaryAllowed&&e.repeat<1){
    if(e.hand==='pair')secondaryPerHand=highCardFloor;
    else if(e.hand==='two_pair')secondaryPerHand=pairFloor;
    else if(e.hand!=='high_card')secondaryPerHand=Math.max(pairFloor,twoPairFloor);
    secondaryPerHand=Math.min(e.perHandRaw*e.suitBossFactor,secondaryPerHand);
   }
   const effectivePerHand=primaryPart+secondaryPerHand*(1-e.repeat);
   roundScore=Math.max(1,Math.floor(effectivePerHand*effectiveHands*e.eyeFactor));
  }
  if(!bestEval||roundScore>bestEval.roundScore){
   bestEval={
    hand:e.hand,
    perHand:e.perHandRaw,
    roundScore,
    activeChips:e.activeChips,
    activeFlatMult:e.activeFlatMult,
    activeXMultProduct:e.xmult,
    activeXMultCount:e.activeXMultCount,
    dormantXMultCount:e.dormantXMultCount,
   };
   unknownCounterCount=e.handUnknownCounters;
  }
 }

 const chosen=bestEval!;
 let bossRoundScore=chosen.roundScore;
 let projectedBossCounterPenalty:number|undefined;
 if(bossAware&&nextBlind?.kind!=='boss'){
  const scenario=bossScenario(state);
  if(scenario){
   const projection=estimatePartialRunScore(scenario,options);
   bossRoundScore=projection.roundScoreEstimate;
   bossTarget=projection.nextBlindTarget;
   if(nextBlindScenario)projectedBossCounterPenalty=projection.composition.bossCounterPenalty;
  }
 } else if(calibrated&&nextBlind?.kind!=='boss'&&bossId!=='none'&&!hasChicot){
  if(bossId==='the_needle')bossRoundScore=Math.max(1,Math.floor(chosen.perHand*0.80));
  else if(bossId==='the_flint')bossRoundScore=Math.max(1,Math.floor(chosen.roundScore*0.45));
  else if(bossId==='the_eye')bossRoundScore=Math.max(1,Math.floor(chosen.roundScore*0.68));
  else if(bossId==='the_water')bossRoundScore=Math.max(1,Math.floor(chosen.roundScore*0.72));
  else if(bossId==='the_arm')bossRoundScore=Math.max(1,Math.floor(chosen.roundScore*0.80));
  else if(SUIT_DEBUFF_BOSSES[bossId])bossRoundScore=Math.max(1,Math.floor(chosen.roundScore*0.82));
  else if(bossId==='the_house'||bossId==='the_hook'||bossId==='the_manacle'||bossId==='the_mouth'){
   bossRoundScore=Math.max(1,Math.floor(chosen.roundScore*0.85));
  } else if(bossId==='amber_acorn'&&chosen.activeXMultCount>0&&chosen.activeFlatMult>0){
   bossRoundScore=Math.max(1,Math.floor(chosen.roundScore*0.78));
  }
 }

 const needleSingleHand=nextBlindScenario?effectiveHands<=1:true;
 const bossCounterPenalty=projectedBossCounterPenalty!==undefined
  ?projectedBossCounterPenalty
  :(bossId==='the_plant'&&!hasChicot&&jokers.some(j=>FACE_RELIANT_IDS.has(j.catalogId)))?1
  :(bossId==='the_eye'&&!hasChicot&&jokers.some(j=>j.catalogId==='card_sharp'))?0.8
  :(bossId==='the_needle'&&!hasChicot&&needleSingleHand&&chosen.perHand<bossTarget)?0.7
  :0;

 const inSet2B=(id:string,set:ReadonlySet<string>):boolean=>{
  if(set.has(id))return true;
  if(!shopCal2B&&!options?.shop2B)return false;
  const norm=normalizeCanonicalJokerId(id);
  if(set.has(norm))return true;
  if(norm==='trousers'&&set.has('spare_trousers'))return true;
  if(norm==='caino'&&set.has('canio'))return true;
  return false;
 };
 const scalingCount=jokers.filter(j=>inSet2B(j.catalogId,TIER2_SCALING_JOKERS)||inSet2B(j.catalogId,TIER3_XMULT_JOKERS)).length;
 const econCount=jokers.filter(j=>inSet2B(j.catalogId,ECON_JOKERS)||inSet2B(j.catalogId,UNMODELED_ACTIVE_ECON_JOKERS)).length;
 const decayingCount=jokers.filter(j=>DECAYING_IDS.has(j.catalogId)).length;

 const xmultByHand:Partial<Record<HandId,number>>={};
 for(const e of rawEvals){
  xmultByHand[e.hand]=Number(e.xmult.toFixed(4));
 }

 return {
  bestHand:chosen.hand,
  perHandScore:chosen.perHand,
  effectiveHands,
  roundScoreEstimate:chosen.roundScore,
  nextBlindTarget,
  bossTarget,
  logScoreToNextBlind:Number(Math.log10(Math.max(1,chosen.roundScore)/Math.max(1,nextBlindTarget)).toFixed(4)),
  logScoreToBoss:Number(Math.log10(Math.max(1,bossRoundScore)/Math.max(1,bossTarget)).toFixed(4)),
  deckAssumed:deckSummary?'observed':'unknown_conservative',
  xmultByHand,
  composition:{
   activeChips:chosen.activeChips,
   activeFlatMult:chosen.activeFlatMult,
   activeXMultProduct:Number(chosen.activeXMultProduct.toFixed(3)),
   activeXMultCount:chosen.activeXMultCount,
   dormantXMultCount:chosen.dormantXMultCount,
   scalingCount,
   econCount,
   decayingCount,
   unknownCounterCount,
   bossCounterPenalty,
  },
 };
}

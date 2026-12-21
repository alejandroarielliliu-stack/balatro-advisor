import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {blindRequirement} from '../catalog/blinds.js';
import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {inspectDeckMaterial} from '../state/deck-material.js';
import type {Fact,GameStateV02,JokerInstance} from '../state/model.js';
import {FIT_PROFILES} from './fit-profiles.js';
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
 isActiveXMult:boolean;
 isDormantXMult:boolean;
 hasUnknownCounter:boolean;
}

function evaluateSingleJokerForHand(
 joker:JokerInstance,
 state:GameStateV02,
 jokers:readonly JokerInstance[],
 hand:HandId,
 handsPerRound:number,
 discardsPerRound:number,
 bossId:string,
 deckSummary:ReturnType<typeof inspectDeckMaterial>,
):JokerHandBonus {
 const id=joker.catalogId;
 const ed=value(joker.edition)??'base';
 let chips=ed==='foil'?50:0;
 let mult=ed==='holographic'?10:0;
 let xmult=ed==='polychrome'?1.5:1;
 let isDormantXMult=false;
 let hasUnknownCounter=false;

 const hasChicot=jokers.some(j=>j.catalogId==='chicot');
 const faceDebuffed=bossId==='the_plant'&&!hasChicot;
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
  case 'joker': mult+=4; break;
  case 'half_joker': case 'half': if(cards<=3)mult+=20; break;
  case 'abstract_joker': case 'abstract': mult+=3*jokers.length; break;
  case 'gros_michel': mult+=15; break;
  case 'popcorn': mult+=cMult!==undefined?Math.max(0,cMult):12; break;
  case 'ice_cream': chips+=cChips!==undefined?Math.max(0,cChips):60; break;
  case 'mystic_summit': mult+=15; break;
  case 'misprint': mult+=11.5; break;
  case 'raised_fist': mult+=8; break;
  case 'banner': chips+=30*Math.max(0,discardsPerRound-1); break;
  case 'stuntman': chips+=250; break;
  case 'blue_joker': {
   const deckCount=deckSummary?.full.total??52;
   const handSize=value(state.observed.resources.handSize)??8;
   chips+=2*Math.max(10,deckCount-handSize);
   break;
  }
  case 'bull': chips+=2*Math.max(0,money); break;
  case 'bootstraps': mult+=2*Math.floor(Math.max(0,money)/5); break;
  case 'swashbuckler': {
   let sellSum=0;
   for(const other of jokers){
    if(other.instanceId===joker.instanceId)continue;
    sellSum+=value(other.sellValue)??0;
   }
   mult+=sellSum;
   break;
  }
  case 'erosion': {
   const startSize=value(ctx?.startingDeckSize)??52;
   const curSize=deckSummary?.full.total;
   if(curSize!==undefined&&curSize<startSize)mult+=4*(startSize-curSize);
   break;
  }
  case 'stone': {
   const stones=deckSummary?.full.enhancements.stone??0;
   chips+=25*stones;
   break;
  }

  // Hand-type flat +Mult / +Chips
  case 'jolly': if(['pair','two_pair','three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))mult+=8; break;
  case 'mad': if(['two_pair','full_house'].includes(hand))mult+=10; break;
  case 'zany': if(['three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))mult+=12; break;
  case 'crazy': if(['straight','straight_flush'].includes(hand))mult+=12; break;
  case 'droll': if(['flush','straight_flush','flush_house','flush_five'].includes(hand))mult+=10; break;
  case 'sly': if(['pair','two_pair','three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))chips+=50; break;
  case 'clever': if(['two_pair','full_house'].includes(hand))chips+=80; break;
  case 'wily': if(['three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))chips+=100; break;
  case 'devious': if(['straight','straight_flush'].includes(hand))chips+=100; break;
  case 'crafty': if(['flush','straight_flush','flush_house','flush_five'].includes(hand))chips+=80; break;

  // Card-triggered +Mult / +Chips (conservative expectation from scoring count)
  case 'greedy_joker': case 'lusty_joker': case 'wrathful_joker': case 'gluttenous_joker': {
   const suitHits=hand==='flush'?(hasSmeared?4:3.5):cards*(hasSmeared?0.45:0.25);
   mult+=3*suitHits;
   break;
  }
  case 'even_steven': mult+=4*cards*0.38; break;
  case 'odd_todd': chips+=31*cards*0.38; break;
  case 'scholar': chips+=20*Math.min(2,cards*0.18); mult+=4*Math.min(2,cards*0.18); break;
  case 'fibonacci': mult+=8*cards*0.35; break;
  case 'walkie_talkie': chips+=10*cards*0.20; mult+=4*cards*0.20; break;
  case 'scary_face': if(!faceDebuffed)chips+=30*cards*(hasPareidolia?1:0.28); break;
  case 'smiley': if(!faceDebuffed)mult+=5*cards*(hasPareidolia?1:0.28); break;
  case 'shoot_the_moon': if(!faceDebuffed)mult+=13*0.65; break;
  case 'onyx_agate': mult+=7*(hand==='flush'?2.5:cards*0.25); break;
  case 'arrowhead': chips+=50*(hand==='flush'?2.5:cards*0.25); break;
  case 'wee': chips+=cChips??0; break;

  // Observed-history & counter-scaling +Mult / +Chips (honest floor if counter unknown!)
  case 'supernova': mult+=Math.max(1,value(ctx?.handCounts?.[hand])??1); break;
  case 'fortune_teller': mult+=value(ctx?.tarotsUsed)??0; break;
  case 'green_joker': case 'ride_the_bus': case 'red_card': case 'spare_trousers': case 'flash': case 'ceremonial':
   mult+=cMult!==undefined?Math.max(0,cMult):0;
   break;
  case 'runner': case 'square': case 'castle':
   chips+=cChips!==undefined?Math.max(0,cChips):0;
   break;

  // Active & conditional xMult jokers
  case 'cavendish': xmult*=3; break;
  case 'stencil': {
   const nonStencils=jokers.filter(j=>j.catalogId!=='stencil').length;
   const factor=Math.max(1,slots-nonStencils);
   xmult*=factor;
   if(factor<=1)isDormantXMult=true;
   break;
  }
  case 'photograph': {
   if(!faceDebuffed){
    const hasChad=jokers.some(j=>j.catalogId==='hanging_chad');
    const faceProb=hasPareidolia?1.0:(cards>=4?0.75:cards>=2?0.55:0.35);
    const eff=hasChad?1+(Math.pow(2,3)-1)*faceProb:1+faceProb;
    xmult*=eff;
   } else {
    isDormantXMult=true;
   }
   break;
  }
  case 'card_sharp': {
   if(bossId==='the_eye'||handsPerRound<=1){
    isDormantXMult=true;
   } else {
    // Active on hands 2..N of the round; effective average multiplier across the round.
    xmult*=(1+(handsPerRound-1)*3)/handsPerRound;
   }
   break;
  }
  case 'blackboard': xmult*=2.1; break; // conservative reliability without assuming black-only deck
  case 'ramen': xmult*=cX100!==undefined?Math.max(1,cX100/100):1.85; break;
  case 'acrobat': xmult*=(handsPerRound<=1?3:(handsPerRound-1+3)/handsPerRound); break;
  case 'baseball': {
   const uncommons=jokers.filter(j=>ALL_JOKER_FACTS[j.catalogId]?.rarity===2).length;
   if(uncommons>0)xmult*=Math.pow(1.5,uncommons);
   else isDormantXMult=true;
   break;
  }
  case 'duo': if(['pair','two_pair','three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))xmult*=2; else isDormantXMult=true; break;
  case 'trio': if(['three_kind','full_house','four_kind','five_kind','flush_house','flush_five'].includes(hand))xmult*=3; else isDormantXMult=true; break;
  case 'family': if(['four_kind','five_kind','flush_five'].includes(hand))xmult*=4; else isDormantXMult=true; break;
  case 'order': if(['straight','straight_flush'].includes(hand))xmult*=3; else isDormantXMult=true; break;
  case 'tribe': if(['flush','straight_flush','flush_house','flush_five'].includes(hand))xmult*=2; else isDormantXMult=true; break;
  case 'throwback': {
   const skips=value(ctx?.blindsSkipped)??0;
   const factor=1+0.25*skips;
   xmult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'constellation': {
   const factor=cX100!==undefined?Math.max(1,cX100/100):1;
   xmult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'steel_joker': {
   const steels=deckSummary?.full.enhancements.steel??0;
   const factor=1+0.2*steels;
   xmult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'drivers_license': {
   const enhanced=deckSummary
    ?Object.entries(deckSummary.full.enhancements).reduce((s,[k,n])=>s+(k!=='none'?n:0),0)
    :0;
   if(enhanced>=16)xmult*=3;
   else isDormantXMult=true;
   break;
  }
  case 'hologram': case 'vampire': case 'campfire': case 'obelisk': case 'lucky_cat':
  case 'glass': case 'hit_the_road': case 'canio': case 'yorick': {
   const factor=cX100!==undefined?Math.max(1,cX100/100):1;
   xmult*=factor;
   if(factor<=1.01)isDormantXMult=true;
   break;
  }
  case 'triboulet': {
   if(!faceDebuffed)xmult*=1.8;
   else isDormantXMult=true;
   break;
  }
  case 'baron': {
   if(!faceDebuffed&&deckSummary){
    const kings=deckSummary.full.ranks.K??0;
    const heldKings=Math.min(3,(kings/Math.max(1,deckSummary.full.total))*5);
    const factor=Math.pow(1.5,heldKings);
    xmult*=factor;
    if(factor<=1.1)isDormantXMult=true;
   } else {
    isDormantXMult=true;
   }
   break;
  }
  case 'bloodstone': xmult*=hand==='flush'?1.75:1.15; break;
  case 'ancient': xmult*=hand==='flush'?1.8:1.15; break;
  case 'flower_pot': xmult*=cards>=4?1.5:1; if(cards<4)isDormantXMult=true; break;
  case 'seeing_double': xmult*=cards>=4?1.6:1; if(cards<4)isDormantXMult=true; break;
  case 'idol': isDormantXMult=true; break;
  default: {
   // Generic fallback from FIT_PROFILES for lesser-used flat scoring jokers.
   const artId=ALL_JOKER_FACTS[id]?.artId;
   const profile=artId?FIT_PROFILES[artId]:undefined;
   if(profile){
    if(profile.roles.includes('mult')&&profile.condition==='always')mult+=6;
    else if(profile.roles.includes('chips')&&profile.condition==='always')chips+=40;
    else if(profile.roles.includes('xmult')&&xmult<=1)isDormantXMult=true;
   }
  }
 }

 const isActiveXMult=xmult>1.05;
 return {chips,mult,xmult,isActiveXMult,isDormantXMult:!isActiveXMult&&(isDormantXMult||TIER3_XMULT_JOKERS.has(id)),hasUnknownCounter};
}

/** Analytical H1 round-score estimator for partial or unknown decks.
 * Never invents hidden cards or RNG; strictly reflects observed hand bases,
 * jokers, editions, known counters, vouchers, resources, and boss modifiers. */
export function estimatePartialRunScore(state:GameStateV02):PartialScoreProxyEstimate {
 const jokers=value(state.observed.jokers)??[];
 const nextBlind=value(state.observed.nextBlind);
 const visibleBoss=value(state.observed.visibleBoss);
 const ante=nextBlind?.ante??1;
 const bossId=nextBlind?.kind==='boss'
  ?(value(nextBlind.bossId)??'none')
  :(value(visibleBoss?.bossId)??'none');
 const nextBlindBossId=nextBlind?.kind==='boss'?(value(nextBlind.bossId)??'none'):'none';
 const deckId=value(state.observed.deckId)??'blue';
 const vouchers=value(state.observed.outOfScope)?.vouchers??[];
 const ctx=value(state.observed.jokerContext);
 const handCounts=ctx?.handCounts;
 const consumables=value(ctx?.consumables)??[];
 const deckSummary=inspectDeckMaterial(state);

 const rawHands=value(state.observed.resources.handsPerRound)??(deckId==='blue'?5:4);
 const rawDiscards=value(state.observed.resources.discardsPerRound)??3;
 const effectiveHands=nextBlindBossId==='the_needle'?1:Math.max(1,rawHands);
 const effectiveDiscards=nextBlindBossId==='the_water'?0:Math.max(0,rawDiscards);

 const fallbackNextTarget=blindRequirement(ante,nextBlind?.kind??'small',nextBlindBossId,'blue');
 const nextBlindTarget=value(nextBlind?.target)??(fallbackNextTarget.ok?fallbackNextTarget.target:300);
 const fallbackBossTarget=blindRequirement(ante,'boss',bossId,'blue');
 const bossTarget=value(visibleBoss?.target)??(nextBlind?.kind==='boss'?nextBlindTarget:(fallbackBossTarget.ok?fallbackBossTarget.target:nextBlindTarget*2));

 let deckSuitsMaxRatio=0.25;
 if(deckSummary&&deckSummary.full.total>0){
  const maxSuit=Math.max(deckSummary.full.suits.S,deckSummary.full.suits.H,deckSummary.full.suits.D,deckSummary.full.suits.C);
  deckSuitsMaxRatio=maxSuit/deckSummary.full.total;
 }

 const hasObservatory=vouchers.includes('v_observatory');
 const hasChicot=jokers.some(j=>j.catalogId==='chicot');
 const hasBlueprint=jokers.filter(j=>j.catalogId==='blueprint'||j.catalogId==='brainstorm').length;
 const physicalScoring=jokers.filter(j=>j.catalogId!=='blueprint'&&j.catalogId!=='brainstorm');

 let bestEval:HandEvaluation|null=null;
 let unknownCounterCount=0;

 for(const hand of EVALUATED_HANDS){
  const base=handBaseFor(state,hand);
  let chips=(nextBlindBossId==='the_flint'?Math.max(1,Math.floor(base.chips/2)):base.chips)+expectedCardChips(hand);
  let mult=nextBlindBossId==='the_flint'?Math.max(1,Math.floor(base.mult/2)):base.mult;
  let xmult=1;
  let activeChips=0,activeFlatMult=0,activeXMultCount=0,dormantXMultCount=0;
  let bestCopyableValue=0;
  let bestCopyBonus:JokerHandBonus|null=null;
  let handUnknownCounters=0;

  for(const joker of physicalScoring){
   const b=evaluateSingleJokerForHand(joker,state,jokers,hand,effectiveHands,effectiveDiscards,nextBlindBossId,deckSummary);
   chips+=b.chips;
   mult+=b.mult;
   xmult*=b.xmult;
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
    activeChips+=bestCopyBonus.chips;
    activeFlatMult+=bestCopyBonus.mult;
    if(bestCopyBonus.isActiveXMult)activeXMultCount++;
   }
  }

  // Steel cards in observed deck contribute conservative held-in-hand x1.5 expectation.
  if(deckSummary&&deckSummary.full.total>0&&(deckSummary.full.enhancements.steel??0)>0){
   const heldSteels=Math.min(3,((deckSummary.full.enhancements.steel??0)/deckSummary.full.total)*4);
   xmult*=Math.pow(1.5,heldSteels);
  }

  // Observatory voucher: x1.5 per matching Planet held in consumable tray.
  if(hasObservatory){
   for(const item of consumables){
    if(item.kind!=='planet')continue;
    const key=item.catalogId.startsWith('c_')?item.catalogId:`c_${item.catalogId}`;
    if(PLANET_HANDS[key]===hand)xmult*=1.5;
   }
  }

  const perHandRaw=deckId==='plasma'
   ?Math.floor(Math.pow(Math.floor((chips+mult*xmult)/2),2))
   :Math.floor(chips*mult*xmult);

  const repeat=handRepeatabilityFactor(hand,jokers,handCounts,base.level,deckSuitsMaxRatio);
  const eyeFactor=nextBlindBossId==='the_eye'&&!hasChicot?0.68:1.0;
  const roundScore=Math.max(1,Math.floor(perHandRaw*effectiveHands*repeat*eyeFactor));

  if(!bestEval||roundScore>bestEval.roundScore){
   bestEval={hand,perHand:perHandRaw,roundScore,activeChips,activeFlatMult,activeXMultProduct:xmult,activeXMultCount,dormantXMultCount};
   unknownCounterCount=handUnknownCounters;
  }
 }

 const chosen=bestEval!;
 const bossCounterPenalty=
  (bossId==='the_plant'&&!hasChicot&&jokers.some(j=>FACE_RELIANT_IDS.has(j.catalogId)))?1
  :(bossId==='the_eye'&&!hasChicot&&jokers.some(j=>j.catalogId==='card_sharp'))?0.8
  :(bossId==='the_needle'&&!hasChicot&&chosen.perHand<bossTarget)?0.7
  :0;

 const scalingCount=jokers.filter(j=>TIER2_SCALING_JOKERS.has(j.catalogId)||TIER3_XMULT_JOKERS.has(j.catalogId)).length;
 const econCount=jokers.filter(j=>ECON_JOKERS.has(j.catalogId)||UNMODELED_ACTIVE_ECON_JOKERS.has(j.catalogId)).length;
 const decayingCount=jokers.filter(j=>DECAYING_IDS.has(j.catalogId)).length;

 return {
  bestHand:chosen.hand,
  perHandScore:chosen.perHand,
  effectiveHands,
  roundScoreEstimate:chosen.roundScore,
  nextBlindTarget,
  bossTarget,
  logScoreToNextBlind:Number(Math.log10(Math.max(1,chosen.roundScore)/Math.max(1,nextBlindTarget)).toFixed(4)),
  logScoreToBoss:Number(Math.log10(Math.max(1,chosen.roundScore)/Math.max(1,bossTarget)).toFixed(4)),
  deckAssumed:deckSummary?'observed':'unknown_conservative',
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

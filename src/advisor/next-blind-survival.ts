import {HAND_BASES,cardChips,rankValue} from '../catalog/initial.js';
import {SUIT_DEBUFF_BOSSES,handCapacityForBoss} from '../catalog/blinds.js';
import type {Card,HandId} from '../catalog/initial.js';
import {simpleJoker} from '../catalog/simple-jokers.js';
import {MISPRINT_MAX_MULT} from '../catalog/random-jokers.js';
import {blindInfo,deckCards,run} from '../rules/core.js';
import type {Cashout} from '../rules/economy.js';
import {effectKey} from '../rules/effect-choices.js';
import type {EffectChoice} from '../rules/full-joker-contract.js';
import {suitMatches} from '../rules/hand-patterns.js';
import {effectiveJokers,face} from '../rules/joker-context.js';
import {applyRoundEvent,beginRound,finishRound,previewProjectedRoundPlay} from '../rules/round.js';
import type {RoundEvent,RoundState} from '../rules/round.js';
import {classifyHand,scoreInternal} from '../rules/scoring.js';
import type {HandScore} from '../rules/scoring.js';
import {cardMatches} from '../rules/simple-jokers.js';
import {currentDeckCards} from '../state/deck-material.js';
import type {GameStateV02} from '../state/model.js';

export interface BlindSurvivalTrial {
 trial:number;
 outcome:'win'|'rescued'|'loss';
 score:number;
 target:number;
 relativeDeficit:number;
 handsLeft:number;
 initialHands:number;
 discardsLeft:number;
 initialDiscards:number;
 settlement:'settled'|'unavailable'|'not_applicable';
 settlementReason:string|null;
 balanceAfter:number|null;
 cashout:Cashout|null;
}

export type BlindSurvivalEstimate={status:'estimated';target:number;hands:number;pointsPerHand:number;pointsPerPlayedHand:number|null;
 estimatedPoints:number;medianPoints:number;p10Points:number;p90Points:number;sampleCount:number;reachedCount:number;
 margin?:{rescuedCount:number;winsWithSpareHand:number;meanRelativeDeficit:number};trials?:BlindSurvivalTrial[]}
 |{status:'unavailable';reason:string};

export interface BlindSurvivalOptions {
 sampling?:'adaptive'|'comparison';
 comparisonSamples?:8|16|32|64|128;
 enteringFromShop?:boolean;
 /** Optional projected Luchador sale just after entering a known boss. */
 bossSale?:string;
 /** Optional hard wall-clock deadline (`performance.now()` ms) for bounded selective simulation. */
 deadlineMs?:number;
}

const samples=8,initialAdaptiveSamples=32,maxAdaptiveSamples=128,maxHandSize=10,maxActions=18;
const unavailable=(reason:string):BlindSurvivalEstimate=>({status:'unavailable',reason});

function shuffledIds(ids:readonly string[],seed:number):string[]{
 const order=[...ids];
 seed=seed>>>0||0x9e3779b9;
 for(let i=order.length-1;i>0;i--){
  seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
  const j=Math.floor((seed>>>0)/0x100000000*(i+1));
  [order[i],order[j]]=[order[j]!,order[i]!];
 }
 return order;
}

/** Fixed, independent shuffles for repeatable comparisons. Never reads the run's seed. */
function shuffledDeck(cards:readonly Card[],sample:number):string[]{
 return shuffledIds(cards.map(card=>card.instanceId),Math.imul(sample+1,0x9e3779b9));
}

function cardSeed(id:string):number {
 let seed=0x811c9dc5;
 for(let index=0;index<id.length;index++)seed=Math.imul(seed^id.charCodeAt(index),0x01000193);
 return seed;
}

function mixedWord(word:number):number {
 word=Math.imul(word^(word>>>16),0x85ebca6b);
 word=Math.imul(word^(word>>>13),0xc2b2ae35);
 return (word^(word>>>16))>>>0;
}

function misprintKeys(round:RoundState):string[]{
 const {jokers}=round.game.observed;
 if(jokers.status!=='known'||!jokers.value.some(joker=>joker.catalogId==='misprint'))return [];
 return effectiveJokers(jokers.value).flatMap(joker=>joker.catalogId==='misprint'
  ?[effectKey('main',joker.catalogId,joker.instanceId)]:[]);
}

function misprintChoices(keys:readonly string[],trial:number,hand:number,preview=false):EffectChoice[]{
 const salt=Math.imul(trial+1,0xb5297a4d)^Math.imul(hand+1,0x68e31da4);
 return keys.map(key=>({
  key,kind:'integer',knowledge:'hypothetical',
  value:preview?Math.round(MISPRINT_MAX_MULT/2):Math.floor(mixedWord(cardSeed(key)^salt)/0x100000000*(MISPRINT_MAX_MULT+1)),
  basis:preview?'Valor intermedio para elegir jugada sin conocer la tirada.':'Tirada uniforme simulada por comodín y mano jugada.',
 }));
}

/** Use the same random priority for the same physical card in every branch. */
function comparisonDeckOrder(cards:readonly {id:string;seed:number}[],trial:number):string[]{
 const salt=Math.imul(trial+1,0x9e3779b9);
 return cards.map(({id,seed})=>({id,priority:mixedWord(seed^salt)}))
  .sort((a,b)=>a.priority-b.priority||(a.id<b.id?-1:a.id>b.id?1:0)).map(card=>card.id);
}

function hookDiscardOrder(hand:readonly string[],sample:number,action:number,stream:number):string[]{
 const seed=Math.imul(sample+1,0x85ebca6b)^Math.imul(action+1,0xc2b2ae35)^Math.imul(stream+1,0x27d4eb2f);
 return shuffledIds(hand,seed);
}

function hookDiscarded(order:readonly string[],played:readonly string[]):string[]{
 return order.filter(id=>!played.includes(id)).slice(0,2);
}

interface Candidate {ids:string[];hand:string;priority:number}

function cardDebuffedInRound(round:RoundState,card:Card,smeared:boolean):boolean {
 if(card.debuff)return true;
 const boss=blindInfo(round.game).boss;
 const bossSuit=SUIT_DEBUFF_BOSSES[boss];
 if(bossSuit!==undefined)return suitMatches(card,bossSuit,smeared);
 if(boss==='the_plant'){
  const jokers=round.game.observed.jokers;
  const pareidolia=jokers.status==='known'&&jokers.value.some(j=>j.catalogId==='pareidolia');
  return pareidolia||(card.enhancement!=='stone'&&['J','Q','K'].includes(card.rank));
 }
 return false;
}

function handAllowedByBoss(round:RoundState,hand:HandId):boolean {
 const boss=blindInfo(round.game).boss;
 const played=round.playedHandTypes??[];
 if(boss==='the_eye')return !played.includes(hand);
 if(boss==='the_mouth')return played.length===0||played[0]===hand;
 return true;
}

/** Cap subset enumeration pool when The Serpent grows the hand past 10 cards. */
function shortlistPool(held:readonly Card[],smeared:boolean):readonly Card[] {
 if(held.length<=maxHandSize)return held;
 const rankCounts=new Map<string,number>(),suitCounts=new Map<string,number>();
 for(const card of held){
  if(card.enhancement!=='stone')rankCounts.set(card.rank,(rankCounts.get(card.rank)??0)+1);
  for(const suit of ['S','H','D','C'] as const)if(suitMatches(card,suit,smeared))suitCounts.set(suit,(suitCounts.get(suit)??0)+1);
 }
 return [...held].sort((a,b)=>{
  const score=(c:Card)=>(rankCounts.get(c.rank)??0)*40+Math.max(0,...(['S','H','D','C'] as const).map(s=>suitMatches(c,s,smeared)?(suitCounts.get(s)??0):0))*10+cardChips(c)+(c.enhancement!=='none'?25:0)+(c.edition!=='base'?25:0);
  return score(b)-score(a);
 }).slice(0,maxHandSize);
}

/** A cheap shortlist hint only. H2 evaluates the real Mult and joker order. */
function adaptiveCardModifiers(round:RoundState,held:readonly Card[]){
 const physical=round.game.observed.jokers;
 const jokers=physical.status==='known'?physical.value:[];
 const definitions=jokers.flatMap(joker=>{
  const definition=simpleJoker(joker.catalogId);
  return definition?.stage==='card'?[definition]:[];
 });
 const mime=jokers.some(joker=>joker.catalogId==='mime');
 const baron=jokers.some(joker=>joker.catalogId==='baron');
 const smeared=jokers.some(joker=>joker.catalogId==='smeared');
 return new Map(held.map(card=>{
  let chips=0,mult=0,xmult=1,heldXmult=1;
  if(!cardDebuffedInRound(round,card,smeared)){
   for(const definition of definitions){
    const matches=['Scary Face','Smiley Face'].includes(definition.name)?face(card,jokers):cardMatches(definition,card,smeared);
    if(matches){chips+=definition.chips;mult+=definition.mult;}
   }
   if(card.enhancement==='mult')mult+=4;
   if(card.enhancement==='glass')xmult*=2;
   if(card.edition==='foil')chips+=50;
   if(['holo','holographic'].includes(card.edition))mult+=10;
   if(card.edition==='polychrome')xmult*=1.5;
   const heldTriggers=Number(card.enhancement==='steel')+Number(baron&&card.rank==='K');
   heldXmult=1.5**(heldTriggers*(1+Number(card.seal==='red')+Number(mime)));
  }
  return [card,{chips,mult,xmult,heldXmult}] as const;
 }));
}

/** Rough ordering only. Every shortlisted play is scored by H2 with the actual held cards. */
function shortlist(round:RoundState,held:readonly Card[],psychic:boolean,adaptive:boolean):Candidate[]{
 const jokers=round.game.observed.jokers;
 const jokerIds=jokers.status==='known'?jokers.value.map(joker=>joker.catalogId):[];
 const smeared=jokerIds.includes('smeared');
 const pool=shortlistPool(held,smeared);
 const bases=round.game.observed.handBases,options=new Map<string,Candidate>(),blockedOptions=new Map<string,Candidate>();
 const expanded:Candidate[]=[],blockedExpanded:Candidate[]=[];
 const modifiers=adaptive&&pool.length>4?adaptiveCardModifiers(round,pool):null;
 const alternatives=new Map<string,Candidate>();
 const cards:Card[]=[];
 const enumerate=(start:number)=>{
  if(cards.length>0&&(!psychic||cards.length===5)){
   const {hand,scoring}=classifyHand(cards,jokerIds);
   const allowed=handAllowedByBoss(round,hand);
   const base=bases.status==='known'&&'values'in bases.value?bases.value.values[hand]:undefined;
   const [chips,mult]=base?.status==='known'?[base.value.chips,base.value.mult]:HAND_BASES[hand];
   const hits=jokerIds.includes('splash')?cards:scoring;
   const totalChips=chips+hits.reduce((sum,card)=>sum+(cardDebuffedInRound(round,card,smeared)?0:cardChips(card)),0);
   const priority=totalChips*mult;
   // Retain alternatives of different sizes; Half Joker and Square Joker
   // can favour a smaller play, and surplus cards can be used to dig.
   const key=hand+':'+cards.length;
   const targetMap=allowed?options:blockedOptions;
   const old=targetMap.get(key);
   if(adaptive&&pool.length<=4)(allowed?expanded:blockedExpanded).push({ids:cards.map(card=>card.instanceId),hand,priority});
   if(!old||priority>old.priority)targetMap.set(key,{ids:cards.map(card=>card.instanceId),hand,priority});
   if(modifiers&&allowed){
    let scoreChips=totalChips,scoreMult=mult,xmult=1;
    for(const card of hits){
     const bonus=modifiers.get(card)!;
     scoreChips+=bonus.chips;scoreMult+=bonus.mult;xmult*=bonus.xmult;
    }
    for(const card of pool)if(!cards.includes(card))xmult*=modifiers.get(card)!.heldXmult;
    const effectPriority=scoreChips*scoreMult*xmult,previous=alternatives.get(key);
    if(!previous||effectPriority>previous.priority)alternatives.set(key,{ids:cards.map(card=>card.instanceId),hand,priority:effectPriority});
   }
  }
  if(cards.length===5)return;
  for(let i=start;i<pool.length;i++){
   cards.push(pool[i]!);enumerate(i+1);cards.pop();
  }
 };
 enumerate(0);
 if(expanded.length)return expanded;
 const sourceOptions=options.size?options:blockedOptions;
 if(!sourceOptions.size&&blockedExpanded.length)return blockedExpanded;
 const ranked=[...sourceOptions.values()].sort((a,b)=>b.priority-a.priority||b.ids.length-a.ids.length);
 const selected:Candidate[]=[];
 // Try several categories as well as the best size variants; a developed
 // Pair can outscore a superficially stronger hand.
 for(const candidate of ranked){
  if(!selected.some(item=>item.hand===candidate.hand))selected.push(candidate);
  if(selected.length===4)break;
 }
 for(const candidate of ranked){
  if(selected.length===6)break;
  if(!selected.includes(candidate))selected.push(candidate);
 }
 if(adaptive)for(const candidate of [...alternatives.values()].sort((a,b)=>b.priority-a.priority)){
  if(selected.length===12)break;
  if(!selected.some(play=>play.ids.length===candidate.ids.length&&play.ids.every((id,index)=>id===candidate.ids[index])))selected.push(candidate);
 }
 return selected;
}

interface RankedPlay { hand:HandScore; expectedScore:number }

function rankPlays(round:RoundState,candidates:readonly Candidate[],hookOrders:readonly string[][],comparison:boolean,choices:EffectChoice[]){
 return run<RankedPlay>([],{},()=>{
  let best:RankedPlay|undefined;
  for(const candidate of candidates){
   const cardIds=candidate.ids;
   let hand:HandScore,expectedScore:number;
   if(hookOrders.length){
    const scores=hookOrders.map(order=>previewProjectedRoundPlay(round,{cardIds,bossDiscardedCardIds:hookDiscarded(order,cardIds),choices},[],()=>{}));
    hand=scores[0]!;
    expectedScore=scores.reduce((total,outcome)=>total+outcome.score/scores.length,0);
   }else{
    // The selected action is applied with H2's full round validation and events.
    hand=scoreInternal(round.game,{cardIds,discardsRemaining:round.discardsLeft,
     heldCardIds:round.hand.filter(id=>!cardIds.includes(id)),remainingCardIds:round.remaining,
     handsRemaining:round.handsLeft-1,handsUsed:round.initialHands-round.handsLeft,
     discardsUsed:round.initialDiscards-round.discardsLeft,roundInitialHands:round.initialHands,
     roundInitialDiscards:round.initialDiscards,generatedHandIds:round.generatedHandIds,
     capacityOverflow:round.capacityOverflow,roundPlayedHands:round.playedHandTypes??[],choices},[],()=>{},false,true);
    expectedScore=hand.score;
   }
   const otherSize=best?.hand.playedCardIds.length??0;
   // Once the deck is exhausted, conserve equally scoring cards for later hands.
   const betterTie=round.remaining.length>0?cardIds.length>otherSize:comparison&&cardIds.length<otherSize;
   if(!best||expectedScore>best.expectedScore||expectedScore===best.expectedScore&&betterTie)
    best={hand,expectedScore};
  }
  return best!; // Only used when the shortlist has at least one candidate.
 });
}

const STRAIGHT_WINDOWS:readonly (readonly number[])[]=[
 [14,2,3,4,5],[2,3,4,5,6],[3,4,5,6,7],[4,5,6,7,8],[5,6,7,8,9],
 [6,7,8,9,10],[7,8,9,10,11],[8,9,10,11,12],[9,10,11,12,13],[10,11,12,13,14]
];
const FOUR_FINGER_WINDOWS:readonly (readonly number[])[]=[
 [14,2,3,4],[2,3,4,5],[3,4,5,6],[4,5,6,7],[5,6,7,8],[6,7,8,9],
 [7,8,9,10],[8,9,10,11],[9,10,11,12],[10,11,12,13],[11,12,13,14]
];

function bestStraightDraw(held:readonly Card[],required:number,debuffed:(card:Card)=>boolean):{group:Card[];missing:Set<number>}[]{
 const byRank=new Map<number,Card>();
 for(const card of held){
  if(card.enhancement==='stone')continue;
  const val=rankValue(card),prev=byRank.get(val);
  if(!prev||(debuffed(prev)&&!debuffed(card))||(!debuffed(card)&&cardChips(card)>cardChips(prev)))byRank.set(val,card);
 }
 const windows=required===4?FOUR_FINGER_WINDOWS:STRAIGHT_WINDOWS;
 const byKey=new Map<string,{group:Card[];missing:Set<number>}>();
 for(const win of windows){
  const present:Card[]=[],absent:number[]=[];
  for(const r of win){
   const card=byRank.get(r);
   if(card)present.push(card);
   else absent.push(r);
  }
  if(absent.length===1){
   const key=present.map(c=>c.instanceId).sort().join(',');
   const entry=byKey.get(key)??{group:present,missing:new Set<number>()};
   entry.missing.add(absent[0]!);
   byKey.set(key,entry);
  }
 }
 return [...byKey.values()];
}

/** Retain the best made hand or a promising visible flush/straight draw, without knowing the next card. */
function discardCards(round:RoundState,held:readonly Card[],best:HandScore):string[]{
 const jokers=round.game.observed.jokers;
 const ids=jokers.status==='known'?jokers.value.map(joker=>joker.catalogId):[];
 const smeared=ids.includes('smeared');
 const debuffed=(card:Card)=>cardDebuffedInRound(round,card,smeared);
 const suited=(['S','H','D','C'] as const).map(suit=>held.filter(card=>!debuffed(card)&&suitMatches(card,suit,smeared)))
  .sort((a,b)=>b.length-a.length)[0]!;
 const keep=new Set(best.scoringCardIds);
 const straightReq=ids.includes('four_fingers')?4:5;
 const flushReq=straightReq;
 if(suited.length>=3&&suited.length<flushReq&&suited.length>=keep.size){
  keep.clear();for(const card of suited)keep.add(card.instanceId);
 }else if(suited.length<4&&keep.size<=2){
  const openDraw=bestStraightDraw(held,straightReq,debuffed).find(draw=>draw.missing.size>=2);
  if(openDraw){keep.clear();for(const card of openDraw.group)keep.add(card.instanceId);}
 }
 for(const card of held)if(card.enhancement==='steel'&&!debuffed(card))keep.add(card.instanceId);
 return round.hand.filter(id=>!keep.has(id)).slice(0,Math.min(5,round.remaining.length));
}

function chanceToDrawEnough(total:number,hits:number,draws:number,needed:number):number {
 if(needed===0)return 1;
 if(Math.min(hits,draws)<needed)return 0;
 let distribution=[1];
 for(let draw=0;draw<draws;draw++){
  const next=Array<number>(distribution.length+1).fill(0);
  for(const [found,probability]of distribution.entries())if(probability){
   const match=(hits-found)/(total-draw);
   next[found]=next[found]!+probability*(1-match);
   next[found+1]=next[found+1]!+probability*match;
  }
  distribution=next;
 }
 return distribution.slice(needed).reduce((sum,p)=>sum+p,0);
}

/** Choose which group to keep using the unseen card counts, never trial order.
 * Ranks, suits, two-pair full-house draws and straight draws compete at their recorded hand levels. */
function adaptiveDiscardCards(round:RoundState,held:readonly Card[],best:HandScore,deck:ReadonlyMap<string,Card>):string[]{
 const jokers=round.game.observed.jokers,bases=round.game.observed.handBases;
 const ids=jokers.status==='known'?jokers.value.map(joker=>joker.catalogId):[];
 const smeared=ids.includes('smeared'),fourFingers=ids.includes('four_fingers');
 const debuffed=(card:Card)=>cardDebuffedInRound(round,card,smeared);
 const remaining=round.remaining.map(id=>deck.get(id)!);
 const steel=held.filter(card=>card.enhancement==='steel'&&!debuffed(card));
 const modifiers=adaptiveCardModifiers(round,held);
 const discard=(keep:readonly Card[])=>round.hand.filter(id=>!keep.some(card=>card.instanceId===id)&&!steel.some(card=>card.instanceId===id))
  .slice(0,Math.min(5,remaining.length));
 const chips=(card:Card)=>debuffed(card)?0:cardChips(card);
 const hint=(hand:HandId,cards:readonly Card[],extraChips=0)=>{
  const base=bases.status==='known'&&'values'in bases.value?bases.value.values[hand]:undefined;
  const [baseChips,baseMult]=base?.status==='known'?[base.value.chips,base.value.mult]:HAND_BASES[hand];
  let totalChips=baseChips+extraChips,mult=baseMult,xmult=1;
  for(const card of cards){
   const bonus=modifiers.get(card)!;
   totalChips+=chips(card)+bonus.chips;mult+=bonus.mult;xmult*=bonus.xmult;
  }
  for(const card of steel)if(!cards.includes(card))xmult*=modifiers.get(card)!.heldXmult;
  return totalChips*mult*xmult;
 };
 const made=held.filter(card=>best.scoringCardIds.includes(card.instanceId));
 let choice=discard(made),priority=handAllowedByBoss(round,best.hand)?hint(best.hand,made):0;
 const consider=(group:Card[],support:Card[],hand:HandId,required:number)=>{
  if(!handAllowedByBoss(round,hand))return;
  const discarded=discard(group),needed=required-group.length;
  if(!discarded.length||needed<0)return;
  const chance=chanceToDrawEnough(remaining.length,support.length,discarded.length,needed);
  if(!chance)return;
  const fallback=classifyHand(group,ids);
  const futureChips=needed?support.reduce((sum,card)=>sum+chips(card),0)/support.length*needed:0;
  const fallbackScore=handAllowedByBoss(round,fallback.hand)?hint(fallback.hand,fallback.scoring):0;
  const expected=chance*hint(hand,group,futureChips)+(1-chance)*fallbackScore;
  if(expected>priority){choice=discarded;priority=expected;}
 };
 for(const suit of ['S','H','D','C']as const){
  const group=held.filter(card=>suitMatches(card,suit,smeared));
  if(group.length>=2)consider(group,remaining.filter(card=>suitMatches(card,suit,smeared)),'flush',fourFingers?4:5);
 }
 for(const draw of bestStraightDraw(held,fourFingers?4:5,debuffed)){
  const support=remaining.filter(card=>card.enhancement!=='stone'&&draw.missing.has(rankValue(card)));
  consider(draw.group,support,'straight',fourFingers?4:5);
 }
 const rankGroups=new Map<Card['rank'],Card[]>();
 for(const card of held)if(card.enhancement!=='stone'){
  const group=rankGroups.get(card.rank)??[];
  group.push(card);rankGroups.set(card.rank,group);
 }
 const sets=[['pair',2],['three_kind',3],['four_kind',4],['five_kind',5]]as const;
 for(const [rank,group]of rankGroups){
  const support=remaining.filter(card=>card.rank===rank&&card.enhancement!=='stone');
  for(const [hand,count]of sets)consider(group,support,hand,count);
 }
 const pairs=[...rankGroups.entries()].filter(([,group])=>group.length===2).sort((a,b)=>rankValue(b[1][0]!)-rankValue(a[1][0]!));
 if(pairs.length>=2){
  const [firstRank,firstGroup]=pairs[0]!, [secondRank,secondGroup]=pairs[1]!;
  const support=remaining.filter(card=>card.enhancement!=='stone'&&(card.rank===firstRank||card.rank===secondRank));
  consider([...firstGroup,...secondGroup],support,'full_house',5);
 }
 return choice;
}

function quantile(sorted:readonly number[],p:number):number {
 const index=(sorted.length-1)*p,lower=Math.floor(index),upper=Math.ceil(index);
 return sorted[lower]!+(sorted[upper]!-sorted[lower]!)*(index-lower);
}

/** Expand a close or mixed sample. This selects a computation budget, not a
 * confidence claim or a second condition on the decision. */
function needsMoreSamples(totals:readonly number[],reachedCount:number,target:number):boolean {
 const count=totals.length,mean=totals.reduce((sum,score)=>sum+score/count,0);
 const meanError=Math.sqrt(totals.reduce((sum,score)=>sum+(score-mean)**2,0)/(count*(count-1)));
 return Math.abs(mean-target)<=Math.max(target*.05,2*meanError)||count===initialAdaptiveSamples&&reachedCount>0&&reachedCount<count;
}

function compareTrial(round:RoundState,trial:number,target:number,hasNextCashout:boolean):BlindSurvivalTrial {
 const outcome=round.score>=target?'win':round.status==='rescued'?'rescued':'loss';
 const result=outcome!=='loss'&&hasNextCashout
  ?finishRound(round,{expectedRevision:round.game.revision,updatedAt:round.game.updatedAt})
  :null;
 // A missing end-of-round outcome affects the cash projection only. The
 // simulator already observed whether this projected round reached its target.
 const cashout=result?.ok?result.value.cashout:null;
 return {trial,outcome,score:round.score,target,relativeDeficit:Math.max(0,1-round.score/target),
  handsLeft:round.handsLeft,initialHands:round.initialHands,discardsLeft:round.discardsLeft,initialDiscards:round.initialDiscards,
  settlement:cashout?'settled':result&&!result.ok?'unavailable':'not_applicable',
  settlementReason:result&&!result.ok?result.errors[0]!.message:null,balanceAfter:cashout?.balanceAfter??null,cashout};
}

/** Compare legal rounds from a scoring-ready, hypothetical shop-shaped state.
 * Samples stop on a win, at budget exhaustion or when no legal play remains.
 * The points per hand are normalized by all available hands, including hands
 * saved on early wins, so multiplying yields the sampled mean total. */
export function estimateBlindSurvival(state:GameStateV02,options:BlindSurvivalOptions={},comparisonPrefix:readonly BlindSurvivalTrial[]=[]):BlindSurvivalEstimate {
 const comparison=options.sampling==='comparison',adaptive=options.sampling!==undefined;
 const sampleLimit=comparison?(options.comparisonSamples??initialAdaptiveSamples):adaptive?maxAdaptiveSamples:samples;
 const cards=currentDeckCards(state);
 if(!cards?.length)return unavailable('Registra el mazo actual para estimar los robos de la siguiente ciega.');
 if(cards.some(card=>card.debuff))return unavailable('Confirma qué cartas estarán activas en la siguiente ciega; el mazo registra debilitamientos.');
 const {handSize}=state.observed.resources;
 if(handSize.status!=='known')return unavailable('Registra el tamaño de mano para estimar la siguiente ciega.');
 if(handSize.value<1||handSize.value>maxHandSize)return unavailable(`La estimación admite tamaños de mano entre 1 y ${maxHandSize}.`);
 const next=state.observed.nextBlind,jokers=state.observed.jokers;
 const bossId=next.status==='known'&&next.value.bossId.status==='known'?next.value.bossId.value:'none';
 const disablesBoss=jokers.status==='known'&&jokers.value.some(joker=>joker.catalogId==='chicot');
 const initialSize=handCapacityForBoss(handSize.value,disablesBoss?'none':bossId);
 const trials=comparison?comparisonPrefix.slice(0,sampleLimit):[];
 let target=trials[0]?.target??0,hands=trials[0]?.initialHands??0,reachedCount=0,playedHands=0,rescuedCount=0,winsWithSpareHand=0,relativeDeficit=0;
 for(const trial of trials){
  playedHands+=trial.initialHands-trial.handsLeft;
  if(trial.outcome==='win'){
   reachedCount++;
   if(trial.handsLeft>0)winsWithSpareHand++;
  }else if(trial.outcome==='rescued')rescuedCount++;
  else relativeDeficit+=trial.relativeDeficit;
 }
 const totals=trials.map(trial=>trial.score);
 const comparisonCards=comparison?cards.map(card=>({id:card.instanceId,seed:cardSeed(card.instanceId)})):null;
 for(let trial=trials.length;trial<sampleLimit;trial++){
  if(options.deadlineMs!==undefined&&performance.now()>=options.deadlineMs){
   return unavailable('Presupuesto de simulación selectiva agotado.');
  }
  const order=comparisonCards?comparisonDeckOrder(comparisonCards,trial):shuffledDeck(cards,trial);
  const started=beginRound(state,order.slice(0,initialSize),{enteringFromShop:options.enteringFromShop??false});
  if(!started.ok)return unavailable(started.errors[0]!.message);
  let round=started.value;
  if(options.bossSale){
   const owned=round.game.observed.jokers;
   if(blindInfo(round.game).kind!=='boss'||owned.status!=='known'||
      !owned.value.some(joker=>joker.instanceId===options.bossSale&&joker.catalogId==='luchador'))
    return unavailable('La venta prevista requiere un Luchador en la ciega jefe.');
   const sold=applyRoundEvent(round,{type:'sell_joker',instanceId:options.bossSale,cardIds:[],drawnCardIds:[]},
    {expectedRevision:round.game.revision,updatedAt:round.game.updatedAt});
   if(!sold.ok)return unavailable(sold.errors[0]!.message);
   round=sold.value.round;
  }
  const blind=blindInfo(round.game);
  if(trial===0){target=blind.target;hands=round.handsLeft;}
  if(target!==blind.target||hands!==round.handsLeft||hands<1||hands+round.discardsLeft>maxActions)
   return unavailable('El objetivo o los recursos cambian entre rondas o exceden el límite de la estimación.');
  const faceDown=new Set<string>(blind.boss==='the_house'?round.hand:[]);
  for(let action=0;round.status==='active'&&round.hand.length&&action<maxActions;action++){
   if(options.deadlineMs!==undefined&&performance.now()>=options.deadlineMs){
    return unavailable('Presupuesto de simulación selectiva agotado.');
   }
   const boss=blindInfo(round.game).boss;
   if(boss!=='the_house'&&faceDown.size)faceDown.clear();
   const maxAllowedHand=boss==='the_serpent'?20:maxHandSize;
   if(round.hand.length>maxAllowedHand)return unavailable('Un efecto supera el tamaño de mano admitido por la estimación.');
   const deck=new Map(deckCards(round.game).map(card=>[card.instanceId,card]));
   const held=round.hand.map(id=>deck.get(id)!);
   const visibleHeld=faceDown.size?held.filter(card=>!faceDown.has(card.instanceId)):held;
   let cardIds:string[],type:'play'|'discard',bossDiscardedCardIds:string[]|undefined,choices:EffectChoice[]=[],playScore=0;
   if(boss==='the_house'&&visibleHeld.length===0){
    // The House deals the initial hand face down: act without peeking at hidden cards.
    if(round.discardsLeft>0&&round.remaining.length>0){
     type='discard';
     cardIds=round.hand.slice(0,Math.min(5,round.hand.length,round.remaining.length));
    }else{
     type='play';
     cardIds=round.hand.slice(0,Math.min(5,round.hand.length));
    }
   }else{
    const playPool=visibleHeld.length>0?visibleHeld:held;
    const candidates=shortlist(round,playPool,boss==='the_psychic',adaptive);
    if(!candidates.length)break; // A minimum-card requirement prevents any further legal play.
    // Compare hypothetical discards independently of the actual Hook outcome.
    const hook=boss==='the_hook';
    const inventory=round.game.observed.jokers;
    // With no jokers or held effects, the random discard cannot change this
    // hand's score. The boss event still removes the actual cards below.
    const plainHook=hook&&inventory.status==='known'&&inventory.value.length===0&&held.every(card=>card.enhancement!=='steel'&&card.seal!=='purple');
    const hookOrders=hook?[hookDiscardOrder(round.hand,trial,action,0)]:[];
    if(hook&&!plainHook)hookOrders.push(hookDiscardOrder(round.hand,trial,action,1));
    const keys=comparison&&state.phase==='shop'?misprintKeys(round):[],handNumber=round.initialHands-round.handsLeft;
    // Choose the play without seeing the sampled multiplier.
    const preview=rankPlays(round,candidates,hookOrders,comparison,misprintChoices(keys,trial,handNumber,true));
    if(!preview.ok)return unavailable(preview.errors[0]!.message);
    const {hand:best,expectedScore}=preview.value;
    const pace=(target-round.score)/round.handsLeft;
    let discarded=round.discardsLeft>0&&round.remaining.length>0&&expectedScore<pace
     ?adaptive?adaptiveDiscardCards(round,playPool,best,deck):discardCards(round,playPool,best):[];
    if(faceDown.size&&round.discardsLeft>0&&round.remaining.length>0&&expectedScore<pace){
     // Prioritize discarding remaining face-down cards alongside weak visible cards.
     const hiddenIds=round.hand.filter(id=>faceDown.has(id));
     discarded=[...new Set([...hiddenIds,...discarded])].slice(0,Math.min(5,round.remaining.length));
    }
    cardIds=discarded.length?discarded:best.playedCardIds;
    type=discarded.length?'discard':'play';
    bossDiscardedCardIds=hook&&type==='play'?hookDiscarded(hookDiscardOrder(round.hand,trial,action,2),cardIds):undefined;
    choices=type==='play'?misprintChoices(keys,trial,handNumber):[];
    playScore=best.score;
    if(choices.length||bossDiscardedCardIds&&!plainHook){
     const outcome=run([],{},(trace,use)=>previewProjectedRoundPlay(round,{cardIds,choices,
      ...(bossDiscardedCardIds?{bossDiscardedCardIds}:{})},trace,use));
     if(!outcome.ok)return unavailable(outcome.errors[0]!.message);
     playScore=outcome.value.score;
    }
   }
   if(boss==='the_house'&&type==='play'&&visibleHeld.length===0){
    const outcome=run([],{},(trace,use)=>previewProjectedRoundPlay(round,{cardIds,choices},trace,use));
    if(!outcome.ok)return unavailable(outcome.errors[0]!.message);
    playScore=outcome.value.score;
   }
   const terminal=type==='play'&&(round.score+playScore>=target||round.handsLeft===1);
   const size=round.game.observed.resources.handSize;
   if(size.status!=='known')return unavailable(size.reason);
   const capacity=handCapacityForBoss(size.value,boss);
   const removedCount=cardIds.length+(bossDiscardedCardIds?.length??0);
   const draws=terminal?0:boss==='the_serpent'
    ?Math.min(3,round.remaining.length)
    :Math.max(0,Math.min(round.remaining.length,capacity-round.hand.length+removedCount));
   const remaining=new Set(round.remaining);
   const event:RoundEvent={type,cardIds,drawnCardIds:order.filter(id=>remaining.has(id)).slice(0,draws),
    ...(choices.length?{choices}:{}),
    ...(bossDiscardedCardIds?{bossDiscardedCardIds}:{})};
   const applied=applyRoundEvent(round,event,{expectedRevision:round.game.revision,updatedAt:round.game.updatedAt});
   if(!applied.ok)return unavailable(applied.errors[0]!.code==='invalid_draws'
    ?'Un efecto cambia las cartas o el tamaño de mano durante la ronda; esta estimación no puede resolver sus robos.'
    :applied.errors[0]!.message);
   for(const id of cardIds)faceDown.delete(id);
   if(bossDiscardedCardIds)for(const id of bossDiscardedCardIds)faceDown.delete(id);
   round=applied.value.round;
   if(type==='play')playedHands++;
   if(round.remaining.some(id=>!order.includes(id)))return unavailable('Un efecto añade cartas en una posición que la estimación no puede resolver.');
  }
  if(round.score>=target){
   reachedCount++;
   if(round.handsLeft>0)winsWithSpareHand++;
  }else if(round.status==='rescued')rescuedCount++;
  else relativeDeficit+=Math.max(0,1-round.score/target);
  totals.push(round.score);
  if(comparison)trials.push(compareTrial(round,trial,target,blind.kind!=='boss'||blind.ante!==8));
  if(options.sampling==='adaptive'&&(totals.length===initialAdaptiveSamples||totals.length===2*initialAdaptiveSamples)&&
     !needsMoreSamples(totals,reachedCount,target))break;
 }
 const sampleCount=totals.length,estimatedPoints=totals.reduce((sum,score)=>sum+score/sampleCount,0);
 const sorted=[...totals].sort((a,b)=>a-b);
 return {status:'estimated',target,hands,pointsPerHand:estimatedPoints/hands,
  pointsPerPlayedHand:playedHands?estimatedPoints/(playedHands/sampleCount):null,estimatedPoints,
  medianPoints:quantile(sorted,.5),p10Points:quantile(sorted,.1),p90Points:quantile(sorted,.9),sampleCount,reachedCount,
  ...(comparison?{margin:{rescuedCount,winsWithSpareHand,meanRelativeDeficit:relativeDeficit/sampleCount},trials}:{})};
}

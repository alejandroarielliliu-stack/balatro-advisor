/** Lightweight, strictly H1 in-memory Monte Carlo oracle for the upcoming blind.
 *
 * Reuses Balatro 1.0.1o-FULL catalog/rules constants in memory and simulates real
 * deck draws, hand/discard loops, joker interactions, and boss rules without
 * `structuredClone` or `validateState` overhead.
 * Strictly H1: never invents cards when `state.observed.deck.status !== 'known'`. */
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {SUIT_DEBUFF_BOSSES,blindRequirement,handCapacityForBoss} from '../catalog/blinds.js';
import {HAND_BASES,cardChips,rankValue} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {MISPRINT_MAX_MULT} from '../catalog/random-jokers.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {HAND_LEVEL_DELTAS} from '../rules/random-jokers.js';
import {currentDeckCards} from '../state/deck-material.js';
import type {Fact,GameStateV02,JokerInstance} from '../state/model.js';
import {FIT_PROFILES} from './fit-profiles.js';
import type {BlindSurvivalEstimate} from './next-blind-survival.js';
import {normalizeCanonicalJokerId} from './shadow22/contract.js';

export const FAST_BLIND_MC_DEFAULT_SAMPLES=32 as const;

export interface FastBlindMcDecisionEvent {
 trial:number;
 step:number;
 action:'play'|'discard';
 playCardIndices:number[];
 previewScore:number|null;
 resolvedScore:number|null;
 moneyBefore:number;
 moneyAfter:number;
 hiddenCount:number;
 ancientSuitUsed:number|null;
}

export interface FastBlindMcOptions {
 shop2B?:boolean|undefined;
 clearBossCardDebuffs?:boolean|undefined;
 samples?:number|undefined;
 deadlineMs?:number|undefined;
 onDecision?:((event:FastBlindMcDecisionEvent)=>void)|undefined;
 /** Fase A (A1/A2): enforce canonical joker IDs (`trousers`, `caino`, `madness`) and never invent
  * fixed constants for unknown joker counters. Defaults to `false` for bit-for-bit A0 control parity. */
 strictObservedCounters?:boolean|undefined;
}

export interface FastBlindMcEstimated {
 status:'estimated';
 samples:number;
 winCount:number;
 winProb:number;
 smoothedWinProb:number;
 spareHandRate:number;
 meanRelativeDeficit:number;
 meanScore:number;
 medianScore:number;
 p10Score:number;
 p90Score:number;
 target:number;
 logMeanScoreToTarget:number;
 logMedianScoreToTarget:number;
 elapsedMs:number;
 bossId:string;
 handsPerRound?:number;
}

export type FastBlindMcEstimate=
 |FastBlindMcEstimated
 |{status:'unavailable';reason:string;elapsedMs:number};

const factVal=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;

const HAND_ORDER:readonly HandId[]=[
 'high_card','pair','two_pair','three_kind','straight',
 'flush','full_house','four_kind','straight_flush',
 'five_kind','flush_house','flush_five',
];
const HAND_IDX:Readonly<Record<string,number>>=Object.fromEntries(HAND_ORDER.map((h,i)=>[h,i]));
const SUIT_IDX:Readonly<Record<string,number>>={S:0,H:1,D:2,C:3};

const ENH_NONE=0,ENH_BONUS=1,ENH_MULT=2,ENH_WILD=3,ENH_GLASS=4,ENH_STEEL=5,ENH_STONE=6,ENH_GOLD=7,ENH_LUCKY=8;
const ENH_MAP:Readonly<Record<string,number>>={
 none:ENH_NONE,bonus:ENH_BONUS,mult:ENH_MULT,wild:ENH_WILD,glass:ENH_GLASS,
 steel:ENH_STEEL,stone:ENH_STONE,gold:ENH_GOLD,lucky:ENH_LUCKY,
};
const ED_BASE=0,ED_FOIL=1,ED_HOLO=2,ED_POLY=3;
const ED_MAP:Readonly<Record<string,number>>={
 base:ED_BASE,foil:ED_FOIL,holo:ED_HOLO,holographic:ED_HOLO,polychrome:ED_POLY,
};
const SEAL_NONE=0,SEAL_RED=1,SEAL_GOLD=2,SEAL_BLUE=3,SEAL_PURPLE=4;
const SEAL_MAP:Readonly<Record<string,number>>={
 none:SEAL_NONE,red:SEAL_RED,gold:SEAL_GOLD,blue:SEAL_BLUE,purple:SEAL_PURPLE,
};

const CONTAINED_PAIR_MASK=(1<<1)|(1<<2)|(1<<3)|(1<<6)|(1<<7)|(1<<9)|(1<<10)|(1<<11);
const CONTAINED_TWO_PAIR_MASK=(1<<2)|(1<<6)|(1<<10);
const CONTAINED_THREE_MASK=(1<<3)|(1<<6)|(1<<7)|(1<<9)|(1<<10)|(1<<11);
const CONTAINED_FOUR_MASK=(1<<7)|(1<<9)|(1<<11);
const CONTAINED_STRAIGHT_MASK=(1<<4)|(1<<8);
const CONTAINED_FLUSH_MASK=(1<<5)|(1<<8)|(1<<10)|(1<<11);

const VERDANT_STRONG_XMULT=new Set([
 'cavendish','card_sharp','blackboard','baseball','ramen','photograph','baron','triboulet',
 'duo','trio','family','order','tribe','acrobat','drivers_license','stencil','constellation','hologram',
]);

// Reusable scratch buffers for synchronous classifyPlay (zero per-call heap allocations).
const RANK_COUNT_SCRATCH=new Int8Array(15);
const UNIQUE_RANKS_SCRATCH=new Int8Array(15);
const CHOSEN_RANKS_SCRATCH=new Int8Array(5);

interface CompiledCard {
 idx:number;
 rv:number;
 suit:number;
 enh:number;
 ed:number;
 seal:number;
 isFace:boolean;
 debuffed:boolean;
 chips:number;
 priorityVal:number;
}

interface CompiledJoker {
 id:string;
 ed:number;
 sellVal:number;
 cMult:number|undefined;
 cChips:number|undefined;
 cX100:number|undefined;
 cSuit:number|undefined;
 cHands:number|undefined;
 hasUnknownCounter:boolean;
 fallbackMult:number;
 fallbackChips:number;
 eternal:boolean;
 disabled:boolean;
 rarity:number;
}

interface CompiledBlindState {
 ok:true;
 strictObservedCounters:boolean;
 boss:string;
 target:number;
 oxTargetHand:number;
 isPlasma:boolean;
 handsPerRound:number;
 discardsPerRound:number;
 handSize:number;
 jokerSlots:number;
 money:number;
 startingDeckSize:number;
 tarotsUsed:number;
 blindsSkipped:number;
 nonStencils:number;
 totalSellSum:number;
 totalStones:number;
 totalSteels:number;
 totalEnhanced:number;
 hasSmeared:boolean;
 hasFourFingers:boolean;
 hasShortcut:boolean;
 hasSplash:boolean;
 hasSquare:boolean;
 hasBaron:boolean;
 hasShootMoon:boolean;
 hasBlackboard:boolean;
 wantsMysticBurn:boolean;
 baseLevels:Int16Array;
 baseChips:Float64Array;
 baseMult:Float64Array;
 baseL1Chips:Float64Array;
 baseL1Mult:Float64Array;
 levelDeltaChips:Float64Array;
 levelDeltaMult:Float64Array;
 playedHistory:Int32Array;
 observatoryCount:Int8Array;
 cards:CompiledCard[];
 jokers:CompiledJoker[];
}

interface RolloutRuntime {
 jokers:CompiledJoker[];
 effIdx:Int8Array;
 handLevels:Int16Array;
 handChips:Float64Array;
 handMult:Float64Array;
 playedHandCounts:Int8Array;
 playedHandsMask:number;
 mouthHand:number;
 handsLeft:number;
 discardsLeft:number;
 remainingCount:number;
 money:number;
 greenDelta:number;
 busDelta:number;
 trousersDelta:number;
 runnerDelta:number;
 squareDelta:number;
 vampireDelta:number;
 discardedCardsCount:number;
 ancientSuit:number;
}

interface PlayEvaluation {
 score:number;
 handIdx:number;
 scoringMask:number;
 scoredFace:boolean;
 moneyAfter:number;
 vampireStripped:number;
}

interface BestPlayChoice extends PlayEvaluation {
 play:CompiledCard[];
}

function makeRng(seed:number):()=>number {
 let a=seed>>>0;
 return ()=>{
  a=(a+0x6d2b79f5)|0;
  let t=Math.imul(a^(a>>>15),1|a);
  t=(t+Math.imul(t^(t>>>7),61|t))^t;
  return ((t^(t>>>14))>>>0)/4294967296;
 };
}

function knownCounter(joker:JokerInstance,...keys:string[]):number|undefined {
 for(const key of keys){
  const v=factVal(joker.counters[key]);
  if(v!==undefined)return v;
 }
 return undefined;
}

function suitMatchesIdx(card:CompiledCard,suitIdx:number,smeared:boolean):boolean {
 if(card.enh===ENH_STONE)return false;
 if(card.enh===ENH_WILD&&!card.debuffed)return true;
 if(!smeared)return card.suit===suitIdx;
 const cRed=card.suit===1||card.suit===2;
 const tRed=suitIdx===1||suitIdx===2;
 return cRed===tRed;
}

function resolveCopyIndex(jokers:readonly CompiledJoker[],idx:number,depth=0):number {
 if(depth>6)return -1;
 const j=jokers[idx];
 if(!j||j.disabled)return -1;
 if(j.id==='blueprint')return idx+1<jokers.length?resolveCopyIndex(jokers,idx+1,depth+1):-1;
 if(j.id==='brainstorm')return idx>0?resolveCopyIndex(jokers,0,depth+1):-1;
 return idx;
}

function precompileState(state:GameStateV02,strictObservedCounters=false,shop2B=false,clearBossCardDebuffs=false):CompiledBlindState|{ok:false;reason:string} {
 if(state.observed.deck.status!=='known'){
  return {ok:false,reason:'Mazo desconocido en el estado H1.'};
 }
 const rawCards=currentDeckCards(state);
 if(!rawCards?.length){
  return {ok:false,reason:'Mazo vacío o no disponible en el estado H1.'};
 }

 const nextBlind=factVal(state.observed.nextBlind);
 if(!nextBlind)return {ok:false,reason:'Falta la próxima ciega en el estado.'};
 const visibleBoss=factVal(state.observed.visibleBoss);
 const deckId=factVal(state.observed.deckId)??'blue';
 const stakeId=factVal(state.observed.stakeId)??'white';
 const ante=nextBlind.ante??1;
 const sameBoss=nextBlind.kind==='boss'&&visibleBoss?.kind==='boss'&&visibleBoss.ante===ante?visibleBoss:null;
 const rawBoss=nextBlind.kind==='boss'
  ?(factVal(nextBlind.bossId)??factVal(sameBoss?.bossId)??'none')
  :'none';

 const rawJokers=factVal(state.observed.jokers)??[];
 const hasChicot=rawJokers.some(j=>j.catalogId==='chicot');
 const boss=hasChicot?'none':rawBoss;

 const req=blindRequirement(ante,nextBlind.kind,rawBoss,deckId,stakeId);
 const target=factVal(nextBlind.target)??factVal(sameBoss?.target)??(req.ok?req.target:300);

 const rawHands=factVal(state.observed.resources.handsPerRound)??(deckId==='blue'?5:4);
 const rawDiscards=factVal(state.observed.resources.discardsPerRound)??3;
 const rawHandSize=factVal(state.observed.resources.handSize)??8;
 const jokerSlots=factVal(state.observed.resources.jokerSlots)??5;
 const money=factVal(state.observed.money)??0;
 const vouchers=factVal(state.observed.outOfScope)?.vouchers??[];
 const ctx=factVal(state.observed.jokerContext);
 const consumables=factVal(ctx?.consumables)??[];
 const handCounts=ctx?.handCounts;

 const burglars=rawJokers.filter(j=>j.catalogId==='burglar').length;
 const handsPerRound=boss==='the_needle'?1+(shop2B?3*burglars:0):Math.max(1,rawHands+3*burglars);
 const discardsPerRound=(boss==='the_water'||burglars>0)?0:Math.max(0,rawDiscards);
 const handSize=Math.max(1,handCapacityForBoss(rawHandSize,boss));

 const jokerIdSet=new Set(rawJokers.map(j=>j.catalogId));
 const hasSmeared=jokerIdSet.has('smeared');
 const hasFourFingers=jokerIdSet.has('four_fingers');
 const hasShortcut=jokerIdSet.has('shortcut');
 const hasSplash=jokerIdSet.has('splash');
 const hasPareidolia=jokerIdSet.has('pareidolia');
 const hasSquare=jokerIdSet.has('square');
 const hasBaron=jokerIdSet.has('baron');
 const hasShootMoon=jokerIdSet.has('shoot_the_moon');
 const hasBlackboard=jokerIdSet.has('blackboard');

 const bossDebuffSuitStr=SUIT_DEBUFF_BOSSES[boss];
 const bossDebuffSuit=bossDebuffSuitStr!==undefined?(SUIT_IDX[bossDebuffSuitStr]??-1):-1;

 const hb=factVal(state.observed.handBases);
 const baseLevels=new Int16Array(HAND_ORDER.length);
 const baseChips=new Float64Array(HAND_ORDER.length);
 const baseMult=new Float64Array(HAND_ORDER.length);
 const levelDeltaChips=new Float64Array(HAND_ORDER.length);
 const levelDeltaMult=new Float64Array(HAND_ORDER.length);
 const baseL1Chips=new Float64Array(HAND_ORDER.length);
 const baseL1Mult=new Float64Array(HAND_ORDER.length);
 const playedHistory=new Int32Array(HAND_ORDER.length);
 for(let i=0;i<HAND_ORDER.length;i++){
  const h=HAND_ORDER[i]!;
  const [l1c,l1m]=HAND_BASES[h];
  const [dc,dm]=HAND_LEVEL_DELTAS[h]??[10,1];
  baseL1Chips[i]=l1c;
  baseL1Mult[i]=l1m;
  levelDeltaChips[i]=dc;
  levelDeltaMult[i]=dm;
  const entry=hb&&'values' in hb?factVal(hb.values[h]):undefined;
  baseLevels[i]=entry?.level??1;
  baseChips[i]=entry?.chips??l1c;
  baseMult[i]=entry?.mult??l1m;
  playedHistory[i]=factVal(handCounts?.[h])??0;
 }

 const observatoryCount=new Int8Array(HAND_ORDER.length);
 if(vouchers.includes('v_observatory')){
  for(const item of consumables){
   if(item.kind!=='planet')continue;
   const key=item.catalogId.startsWith('c_')?item.catalogId:`c_${item.catalogId}`;
   const targetHand=PLANET_HANDS[key];
   if(targetHand){
    const hi=HAND_IDX[targetHand];
    if(hi!==undefined)observatoryCount[hi]=(observatoryCount[hi]??0)+1;
   }
  }
 }

 let totalStones=0;
 let totalSteels=0;
 let totalEnhanced=0;
 const cards:CompiledCard[]=rawCards.map((c,idx)=>{
  const enh=ENH_MAP[c.enhancement??'none']??ENH_NONE;
  const ed=ED_MAP[c.edition??'base']??ED_BASE;
  const seal=SEAL_MAP[c.seal??'none']??SEAL_NONE;
  if(enh===ENH_STONE)totalStones++;
  if(enh===ENH_STEEL)totalSteels++;
  if(enh!==ENH_NONE)totalEnhanced++;
  const rv=rankValue(c);
  const suit=SUIT_IDX[c.suit]??0;
  const isFace=enh!==ENH_STONE&&(hasPareidolia||rv===11||rv===12||rv===13);
  let debuffed=!(shop2B&&clearBossCardDebuffs)&&Boolean(c.debuff);
  if(!debuffed&&bossDebuffSuit>=0){
   if(enh===ENH_WILD)debuffed=true;
   else if(enh!==ENH_STONE){
    if(!hasSmeared)debuffed=suit===bossDebuffSuit;
    else debuffed=((suit===1||suit===2)===(bossDebuffSuit===1||bossDebuffSuit===2));
   }
  }
  if(!debuffed&&boss==='the_plant'&&isFace)debuffed=true;
  const chips=cardChips(c);
  const priorityVal=(debuffed?0:chips)
   +(enh===ENH_GLASS?60:enh===ENH_MULT?20:enh===ENH_BONUS?15:enh===ENH_STONE?10:0)
   +(ed===ED_POLY?45:ed===ED_HOLO?30:ed===ED_FOIL?20:0)
   +(seal===SEAL_RED?25:0);
  return {idx,rv,suit,enh,ed,seal,isFace,debuffed,chips,priorityVal};
 });

 const startingDeckSize=factVal(ctx?.startingDeckSize)??52;
 const tarotsUsed=factVal(ctx?.tarotsUsed)??0;
 const blindsSkipped=factVal(ctx?.blindsSkipped)??0;
 const nonStencils=rawJokers.filter(j=>j.catalogId!=='stencil').length;
 const totalSellSum=rawJokers.reduce((s,j)=>s+Math.max(0,factVal(j.sellValue)??0),0);

 let jokers:CompiledJoker[]=rawJokers.map(j=>{
  const id=strictObservedCounters?normalizeCanonicalJokerId(j.catalogId):j.catalogId;
  const ed=ED_MAP[factVal(j.edition)??'base']??ED_BASE;
  const sellVal=Math.max(0,factVal(j.sellValue)??0);
  const cMult=knownCounter(j,'mult','greenMult');
  const cChips=knownCounter(j,'chips');
  const cX100=knownCounter(j,'x100');
  const rawSuit=knownCounter(j,'suit');
  const cSuit=rawSuit!==undefined&&Number.isInteger(rawSuit)&&rawSuit>=0&&rawSuit<=3?rawSuit:undefined;
  const cHands=knownCounter(j,'hands');
  const hasUnknownCounter=Object.values(j.counters).some(f=>f.status==='unknown');
  const facts=ALL_JOKER_FACTS[id];
  const artId=facts?.artId;
  const profile=artId?FIT_PROFILES[artId]:undefined;
  const suppressFallback=strictObservedCounters&&hasUnknownCounter;
  const fallbackMult=!suppressFallback&&profile&&profile.roles.includes('mult')&&profile.condition==='always'?6:0;
  const fallbackChips=!suppressFallback&&profile&&profile.roles.includes('chips')&&profile.condition==='always'?40:0;
  const eternal=(factVal(j.stickers)??[]).includes('eternal');
  return {
   id,
   ed,
   sellVal,
   cMult,
   cChips,
   cX100,
   cSuit,
   cHands,
   hasUnknownCounter,
   fallbackMult,
   fallbackChips,
   eternal,
   disabled:false,
   rarity:facts?.rarity??1,
  };
 });

 // The Ox locks onto the player's most-played hand at blind start (highest tier wins ties; High Card if all 0).
 let oxTargetHand=0;
 if(boss==='the_ox'){
  let maxPlayed=-1;
  for(let i=HAND_ORDER.length-1;i>=0;i--){
   const played=playedHistory[i]??0;
   if(played>maxPlayed){maxPlayed=played;oxTargetHand=i;}
  }
  if(maxPlayed<=0)oxTargetHand=0;
 }

 // Verdant Leaf: all cards are debuffed until 1 joker is sold.
 if(boss==='verdant_leaf'){
  const sellableIdx=jokers
   .map((j,i)=>({j,i}))
   .filter(x=>!x.j.eternal&&x.j.id!=='blueprint'&&x.j.id!=='brainstorm');
  if(jokers.length>=2&&sellableIdx.length>0){
   const rankWeak=(j:CompiledJoker)=>{
    if(j.id==='luchador')return 0;
    if(j.cX100&&j.cX100>120)return 100;
    if(VERDANT_STRONG_XMULT.has(j.id)){
     if(j.id==='baseball'){
      const uncommons=jokers.filter(x=>x!==j&&ALL_JOKER_FACTS[x.id]?.rarity===2).length;
      if(uncommons===0)return 10+j.sellVal;
     }
     return 80;
    }
    if((j.cMult??0)>=12||(j.cChips??0)>=80)return 50;
    return 10+j.sellVal;
   };
   sellableIdx.sort((a,b)=>rankWeak(a.j)-rankWeak(b.j));
   const drop=sellableIdx[0]!.i;
   jokers=jokers.filter((_,i)=>i!==drop);
  } else {
   for(const c of cards)c.debuffed=true;
  }
 }

 return {
  ok:true,
  strictObservedCounters,
  boss,
  target,
  oxTargetHand,
  isPlasma:deckId==='plasma',
  handsPerRound,
  discardsPerRound,
  handSize,
  jokerSlots,
  money,
  startingDeckSize,
  tarotsUsed,
  blindsSkipped,
  nonStencils,
  totalSellSum,
  totalStones,
  totalSteels,
  totalEnhanced,
  hasSmeared,
  hasFourFingers,
  hasShortcut,
  hasSplash,
  hasSquare,
  hasBaron,
  hasShootMoon,
  hasBlackboard,
  wantsMysticBurn:jokers.some(j=>j.id==='mystic_summit')
   &&!jokers.some(j=>j.id==='banner'||j.id==='green_joker'||j.id==='ramen'||j.id==='delayed_grat'||j.id==='delayed_gratification'),
  baseLevels,
  baseChips,
  baseMult,
  baseL1Chips,
  baseL1Mult,
  levelDeltaChips,
  levelDeltaMult,
  playedHistory,
  observatoryCount,
  cards,
  jokers,
 };
}

/** Fast structural classifier for a 1..5-card play. */
function classifyPlay(
 play:readonly CompiledCard[],
 hasFourFingers:boolean,
 hasShortcut:boolean,
 hasSmeared:boolean,
):{handIdx:number;scoringMask:number} {
 const n=play.length;
 if(n===0)return {handIdx:0,scoringMask:0};

 const rankCount=RANK_COUNT_SCRATCH;
 rankCount.fill(0);
 let nonStoneCount=0;
 for(let i=0;i<n;i++){
  const card=play[i]!;
  if(card.enh!==ENH_STONE){
   rankCount[card.rv]=(rankCount[card.rv]??0)+1;
   nonStoneCount++;
  }
 }

 let r1=0,c1=0,r2=0,c2=0;
 for(let r=14;r>=2;r--){
  const c=rankCount[r]??0;
  if(c>c1){r2=r1;c2=c1;r1=r;c1=c;}
  else if(c>c2){r2=r;c2=c;}
 }

 const req=hasFourFingers?4:5;
 let flushSuit=-1;
 let flushMask=0;
 if(nonStoneCount>=req){
  for(let s=0;s<4;s++){
   let cnt=0,mask=0;
   for(let i=0;i<n;i++){
    if(suitMatchesIdx(play[i]!,s,hasSmeared)){cnt++;mask|=(1<<i);}
   }
   if(cnt>=req){flushSuit=s;flushMask=mask;break;}
  }
 }

 let straightMask=0;
 if(nonStoneCount>=req){
  let uLen=0;
  for(let r=14;r>=2;r--)if((rankCount[r]??0)>0)UNIQUE_RANKS_SCRATCH[uLen++]=r;
  if((rankCount[14]??0)>0)UNIQUE_RANKS_SCRATCH[uLen++]=1;
  if(uLen>=req){
   const maxGap=hasShortcut?2:1;
   for(let start=0;start<=uLen-req;start++){
    let len=1;
    let prev=UNIQUE_RANKS_SCRATCH[start]!;
    CHOSEN_RANKS_SCRATCH[0]=prev;
    for(let k=start+1;k<uLen&&len<req;k++){
     const cur=UNIQUE_RANKS_SCRATCH[k]!;
     const diff=prev-cur;
     if(diff>=1&&diff<=maxGap){
      CHOSEN_RANKS_SCRATCH[len++]=cur;
      prev=cur;
     } else if(diff>maxGap)break;
    }
    if(len>=req){
     let mask=0;
     for(let ci=0;ci<len;ci++){
      const cr=CHOSEN_RANKS_SCRATCH[ci]!;
      const targetR=cr===1?14:cr;
      for(let i=0;i<n;i++){
       const card=play[i]!;
       if(card.enh!==ENH_STONE&&card.rv===targetR){mask|=(1<<i);break;}
      }
     }
     straightMask=mask;
     break;
    }
   }
  }
 }

 const isFlush=flushSuit>=0;
 const isStraight=straightMask!==0;

 let handIdx=0;
 if(isFlush&&c1===5)handIdx=11;
 else if(isFlush&&c1===3&&c2===2)handIdx=10;
 else if(c1===5)handIdx=9;
 else if(isStraight&&isFlush)handIdx=8;
 else if(c1===4)handIdx=7;
 else if(c1===3&&c2===2)handIdx=6;
 else if(isFlush)handIdx=5;
 else if(isStraight)handIdx=4;
 else if(c1===3)handIdx=3;
 else if(c1===2&&c2===2)handIdx=2;
 else if(c1===2)handIdx=1;
 else handIdx=0;

 let scoringMask=0;
 if(handIdx===8)scoringMask=straightMask|flushMask;
 else if(handIdx===5)scoringMask=flushMask;
 else if(handIdx===4)scoringMask=straightMask;
 else if(handIdx>=6){
  for(let i=0;i<n;i++)if(play[i]!.enh!==ENH_STONE)scoringMask|=(1<<i);
 } else if(handIdx===0){
  let bestI=-1,bestR=-1;
  for(let i=0;i<n;i++){
   const card=play[i]!;
   if(card.enh!==ENH_STONE&&card.rv>bestR){bestR=card.rv;bestI=i;}
  }
  if(bestI>=0)scoringMask=1<<bestI;
 } else {
  for(let i=0;i<n;i++){
   const card=play[i]!;
   if(card.enh!==ENH_STONE&&(card.rv===r1||(handIdx===2&&card.rv===r2))){
    scoringMask|=(1<<i);
   }
  }
 }
 for(let i=0;i<n;i++)if(play[i]!.enh===ENH_STONE)scoringMask|=(1<<i);
 return {handIdx,scoringMask};
}

/** Fast in-memory hand scorer matching Balatro 1.0.1o-FULL evaluation stages. */
function scorePlay(
 cfg:CompiledBlindState,
 rt:RolloutRuntime,
 play:readonly CompiledCard[],
 held:readonly CompiledCard[],
 rng:()=>number,
 preview:boolean,
 hasHiddenHeld=false,
 blindJokerOrder=false,
 hookDroppedHeld=false,
):PlayEvaluation {
 const {handIdx,scoringMask}=classifyPlay(play,cfg.hasFourFingers,cfg.hasShortcut,cfg.hasSmeared);

 let effectiveMoney=rt.money;
 if(cfg.boss==='the_tooth')effectiveMoney-=play.length;
 if(cfg.boss==='the_ox'&&handIdx===cfg.oxTargetHand)effectiveMoney=0;

 if(cfg.boss==='the_psychic'&&play.length<5)return {score:0,handIdx,scoringMask,scoredFace:false,moneyAfter:effectiveMoney,vampireStripped:0};
 if(cfg.boss==='the_eye'&&(rt.playedHandsMask&(1<<handIdx)))return {score:0,handIdx,scoringMask,scoredFace:false,moneyAfter:effectiveMoney,vampireStripped:0};
 if(cfg.boss==='the_mouth'&&rt.mouthHand>=0&&rt.mouthHand!==handIdx)return {score:0,handIdx,scoringMask,scoredFace:false,moneyAfter:effectiveMoney,vampireStripped:0};

 const lvl=rt.handLevels[handIdx]??1;
 let chips=rt.handChips[handIdx]??5;
 let mult=rt.handMult[handIdx]??1;
 if(cfg.boss==='the_arm'&&lvl>1){
  const newLvl=lvl-1;
  chips=(cfg.baseL1Chips[handIdx]??5)+(newLvl-1)*(cfg.levelDeltaChips[handIdx]??10);
  mult=(cfg.baseL1Mult[handIdx]??1)+(newLvl-1)*(cfg.levelDeltaMult[handIdx]??1);
 }
 if(cfg.boss==='the_flint'){
  chips=Math.max(1,Math.round(chips/2));
  mult=Math.max(1,Math.round(mult/2));
 }

 // BUG-05: during Amber Acorn Hand-1 preview (`blindJokerOrder = true`), evaluate plays using
 // public unshuffled `cfg.jokers` instead of peeking at the secret shuffled `rt.jokers` order.
 const jokers=blindJokerOrder?cfg.jokers:rt.jokers;
 const nJokers=jokers.length;

 let chadCount=0,sockCount=0,hackCount=0,seltzerCount=0,duskCount=0,mimeCount=0,hasVampire=false;
 const effIdx=rt.effIdx;
 for(let i=0;i<nJokers;i++){
  const ei=resolveCopyIndex(jokers,i);
  effIdx[i]=ei;
  if(ei<0)continue;
  const id=jokers[ei]!.id;
  if(id==='hanging_chad')chadCount++;
  else if(id==='sock_and_buskin')sockCount++;
  else if(id==='hack')hackCount++;
  else if(id==='selzer'||id==='seltzer'){
   if(!cfg.strictObservedCounters){
    seltzerCount++;
   } else {
    const handsLeftInSeltzer=jokers[ei]!.cHands;
    const handsPlayedThisRound=cfg.handsPerRound-rt.handsLeft;
    if(handsLeftInSeltzer!==undefined&&handsPlayedThisRound<handsLeftInSeltzer)seltzerCount++;
   }
  }
  else if(id==='dusk'&&rt.handsLeft===1)duskCount++;
  else if(id==='mime')mimeCount++;
  else if(id==='vampire')hasVampire=true;
 }

 // Stage 1: Scoring cards + per-card joker triggers
 const fullMask=cfg.hasSplash?((1<<play.length)-1):scoringMask;
 let firstFaceIdx=-1;
 let firstScoringSeen=false;
 let scoredFace=false;
 let suitMaskScored=0;
 let wildScoredCount=0;
 let vampireStripped=0;

 for(let i=0;i<play.length;i++){
  if(!(fullMask&(1<<i)))continue;
  const c=play[i]!;
  if(c.debuffed)continue;
  const isFirstScoring=!firstScoringSeen;
  firstScoringSeen=true;
  if(c.isFace){
   scoredFace=true;
   if(firstFaceIdx<0)firstFaceIdx=i;
  }
  const strippedByVampire=hasVampire&&c.enh!==ENH_NONE;
  if(strippedByVampire)vampireStripped++;
  const effEnh=strippedByVampire?ENH_NONE:c.enh;
  const effChips=strippedByVampire
   ?(c.enh===ENH_BONUS?Math.max(0,c.chips-30):c.enh===ENH_STONE?Math.max(0,c.chips-50):c.chips)
   :c.chips;
  if(effEnh===ENH_WILD)wildScoredCount++;
  else if(effEnh!==ENH_STONE)suitMaskScored|=(1<<c.suit);

  let triggers=1;
  if(c.seal===SEAL_RED)triggers++;
  if(isFirstScoring&&chadCount>0)triggers+=2*chadCount;
  if(c.isFace&&sockCount>0)triggers+=sockCount;
  if(effEnh!==ENH_STONE&&c.rv>=2&&c.rv<=5&&hackCount>0)triggers+=hackCount;
  if(seltzerCount>0)triggers+=seltzerCount;
  if(duskCount>0)triggers+=duskCount;

  for(let t=0;t<triggers;t++){
   chips+=effChips;
   if(c.seal===SEAL_GOLD)effectiveMoney+=3;
   if(effEnh===ENH_MULT)mult+=4;
   else if(effEnh===ENH_GLASS)mult*=2;
   else if(effEnh===ENH_LUCKY){
    if(preview)mult+=4;
    else if(rng()<0.2)mult+=20;
   }
   if(c.ed===ED_FOIL)chips+=50;
   else if(c.ed===ED_HOLO)mult+=10;
   else if(c.ed===ED_POLY)mult*=1.5;

   for(let ji=0;ji<nJokers;ji++){
    const ei=effIdx[ji]??-1;
    if(ei<0)continue;
    const j=jokers[ei]!;
    switch(j.id){
     case 'photograph': if(i===firstFaceIdx)mult*=2; break;
     case 'scary_face': if(c.isFace)chips+=30; break;
     case 'smiley': if(c.isFace)mult+=5; break;
     case 'scholar': if(c.enh!==ENH_STONE&&c.rv===14){chips+=20;mult+=4;} break;
     case 'fibonacci': if(c.enh!==ENH_STONE&&(c.rv===14||c.rv===2||c.rv===3||c.rv===5||c.rv===8))mult+=8; break;
     case 'even_steven': if(c.enh!==ENH_STONE&&c.rv<=10&&(c.rv&1)===0)mult+=4; break;
     case 'odd_todd': if(c.enh!==ENH_STONE&&(c.rv===14||(c.rv<=9&&(c.rv&1)===1)))chips+=31; break;
     case 'walkie_talkie': if(c.enh!==ENH_STONE&&(c.rv===10||c.rv===4)){chips+=10;mult+=4;} break;
     case 'greedy_joker': if(suitMatchesIdx(c,2,cfg.hasSmeared))mult+=3; break;
     case 'lusty_joker': if(suitMatchesIdx(c,1,cfg.hasSmeared))mult+=3; break;
     case 'wrathful_joker': if(suitMatchesIdx(c,0,cfg.hasSmeared))mult+=3; break;
     case 'gluttenous_joker': if(suitMatchesIdx(c,3,cfg.hasSmeared))mult+=3; break;
     case 'arrowhead': if(suitMatchesIdx(c,0,cfg.hasSmeared))chips+=50; break;
     case 'onyx_agate': if(suitMatchesIdx(c,3,cfg.hasSmeared))mult+=7; break;
     case 'triboulet': if(c.enh!==ENH_STONE&&(c.rv===13||c.rv===12))mult*=2; break;
     case 'bloodstone':
      if(suitMatchesIdx(c,1,cfg.hasSmeared)){
       if(preview)mult*=1.25;
       else if(rng()<0.5)mult*=1.5;
      }
      break;
     case 'ancient': {
      const targetSuit=j.cSuit!==undefined?j.cSuit:rt.ancientSuit;
      if(suitMatchesIdx(c,targetSuit,cfg.hasSmeared))mult*=1.5;
      break;
     }
    }
   }
  }
 }

 // Stage 2: Held-in-hand card triggers
 let lowestHeldIdx=-1,lowestHeldRv=99;
 for(let i=0;i<held.length;i++){
  const c=held[i]!;
  if(c.enh===ENH_STONE)continue;
  if(c.rv<=lowestHeldRv){lowestHeldRv=c.rv;lowestHeldIdx=i;}
 }
 for(let i=0;i<held.length;i++){
  const c=held[i]!;
  if(c.debuffed)continue;
  const triggers=1+(c.seal===SEAL_RED?1:0)+mimeCount;
  for(let t=0;t<triggers;t++){
   if(c.enh===ENH_STEEL)mult*=1.5;
   for(let ji=0;ji<nJokers;ji++){
    const ei=effIdx[ji]??-1;
    if(ei<0)continue;
    const id=jokers[ei]!.id;
    if(id==='baron'&&c.enh!==ENH_STONE&&c.rv===13)mult*=1.5;
    else if(id==='shoot_the_moon'&&c.enh!==ENH_STONE&&c.rv===12)mult+=13;
    else if(id==='raised_fist'&&i===lowestHeldIdx){
     const val=c.rv===14?11:Math.min(10,c.rv);
     mult+=2*val;
    }
   }
  }
 }

 let blackboardOk=!(preview&&hasHiddenHeld);
 if(cfg.hasBlackboard&&blackboardOk){
  for(let i=0;i<held.length;i++){
   const c=held[i]!;
   if(c.enh===ENH_WILD&&!c.debuffed)continue;
   if(c.enh===ENH_STONE){blackboardOk=false;break;}
   if(c.suit!==0&&c.suit!==3){blackboardOk=false;break;}
  }
 }

 const distinctSuits=((suitMaskScored&1)?1:0)+((suitMaskScored&2)?1:0)
  +((suitMaskScored&4)?1:0)+((suitMaskScored&8)?1:0)+wildScoredCount;
 const hasClubScored=Boolean((suitMaskScored&8)||wildScoredCount>0);
 const hasOtherSuitScored=Boolean((suitMaskScored&7)||wildScoredCount>=2||(wildScoredCount>=1&&(suitMaskScored&8)));

 // Stage 3: Main joker triggers left-to-right + joker editions
 for(let ji=0;ji<nJokers;ji++){
  const own=jokers[ji]!;
  if(!own.disabled){
   if(own.ed===ED_FOIL)chips+=50;
   else if(own.ed===ED_HOLO)mult+=10;
  }
  const ei=effIdx[ji]??-1;
  if(ei>=0){
   const j=jokers[ei]!;
   switch(j.id){
    case 'joker': mult+=4; break;
    case 'half_joker': case 'half': if(play.length<=3)mult+=20; break;
    case 'abstract_joker': case 'abstract': mult+=3*nJokers; break;
    case 'gros_michel': mult+=15; break;
    case 'cavendish': mult*=3; break;
    case 'popcorn': mult+=j.cMult!==undefined?Math.max(0,j.cMult):(cfg.strictObservedCounters?0:12); break;
    case 'ice_cream': chips+=j.cChips!==undefined?Math.max(0,j.cChips):(cfg.strictObservedCounters?0:60); break;
    case 'mystic_summit': if(rt.discardsLeft===0)mult+=15; break;
    case 'misprint':
     mult+=preview?(MISPRINT_MAX_MULT/2):Math.floor(rng()*(MISPRINT_MAX_MULT+1));
     break;
    case 'banner': chips+=30*rt.discardsLeft; break;
    case 'stuntman': chips+=250; break;
    case 'blue_joker': chips+=2*rt.remainingCount; break;
    case 'bull': chips+=2*Math.max(0,effectiveMoney); break;
    case 'bootstraps': mult+=2*Math.floor(Math.max(0,effectiveMoney)/5); break;
    case 'swashbuckler': mult+=Math.max(0,cfg.totalSellSum-j.sellVal); break;
    case 'erosion': if(cfg.cards.length<cfg.startingDeckSize)mult+=4*(cfg.startingDeckSize-cfg.cards.length); break;
    case 'stone': chips+=25*cfg.totalStones; break;
    case 'jolly': if(CONTAINED_PAIR_MASK&(1<<handIdx))mult+=8; break;
    case 'mad': if(CONTAINED_TWO_PAIR_MASK&(1<<handIdx))mult+=10; break;
    case 'zany': if(CONTAINED_THREE_MASK&(1<<handIdx))mult+=12; break;
    case 'crazy': if(CONTAINED_STRAIGHT_MASK&(1<<handIdx))mult+=12; break;
    case 'droll': if(CONTAINED_FLUSH_MASK&(1<<handIdx))mult+=10; break;
    case 'sly': if(CONTAINED_PAIR_MASK&(1<<handIdx))chips+=50; break;
    case 'clever': if(CONTAINED_TWO_PAIR_MASK&(1<<handIdx))chips+=80; break;
    case 'wily': if(CONTAINED_THREE_MASK&(1<<handIdx))chips+=100; break;
    case 'devious': if(CONTAINED_STRAIGHT_MASK&(1<<handIdx))chips+=100; break;
    case 'crafty': if(CONTAINED_FLUSH_MASK&(1<<handIdx))chips+=80; break;
    case 'duo': if(CONTAINED_PAIR_MASK&(1<<handIdx))mult*=2; break;
    case 'trio': if(CONTAINED_THREE_MASK&(1<<handIdx))mult*=3; break;
    case 'family': if(CONTAINED_FOUR_MASK&(1<<handIdx))mult*=4; break;
    case 'order': if(CONTAINED_STRAIGHT_MASK&(1<<handIdx))mult*=3; break;
    case 'tribe': if(CONTAINED_FLUSH_MASK&(1<<handIdx))mult*=2; break;
    case 'supernova': mult+=(cfg.playedHistory[handIdx]??0)+(rt.playedHandCounts[handIdx]??0)+1; break;
    case 'fortune_teller': mult+=cfg.tarotsUsed; break;
    case 'green_joker': {
     const hookDrops=preview?(cfg.boss==='the_hook'&&held.length>0):hookDroppedHeld;
     mult+=Math.max(0,(j.cMult??0)+rt.greenDelta+(hookDrops?0:1));
     break;
    }
    case 'ride_the_bus': mult+=scoredFace?0:Math.max(0,(j.cMult??0)+rt.busDelta+1); break;
    case 'red_card': case 'flash': case 'ceremonial': mult+=Math.max(0,j.cMult??0); break;
    case 'trousers':
     if(!cfg.strictObservedCounters){chips+=j.fallbackChips;mult+=j.fallbackMult;break;}
     mult+=Math.max(0,(j.cMult??0)+rt.trousersDelta+((CONTAINED_TWO_PAIR_MASK&(1<<handIdx))?2:0));
     break;
    case 'spare_trousers': mult+=Math.max(0,(j.cMult??0)+rt.trousersDelta+((CONTAINED_TWO_PAIR_MASK&(1<<handIdx))?2:0)); break;
    case 'runner': chips+=Math.max(0,(j.cChips??0)+rt.runnerDelta+((CONTAINED_STRAIGHT_MASK&(1<<handIdx))?15:0)); break;
    case 'square': chips+=Math.max(0,(j.cChips??0)+rt.squareDelta+(play.length===4?4:0)); break;
    case 'castle': case 'wee': chips+=Math.max(0,j.cChips??0); break;
    case 'card_sharp': if(rt.playedHandsMask&(1<<handIdx))mult*=3; break;
    case 'blackboard': if(blackboardOk)mult*=3; break;
    case 'acrobat': if(rt.handsLeft===1)mult*=3; break;
    case 'stencil': mult*=Math.max(1,cfg.jokerSlots-cfg.nonStencils); break;
    case 'ramen': {
     // Never invent an optimistic ×1.85 when x100 is unknown; apply conservative ×1.0 floor until observed/tracked.
     if(j.cX100!==undefined){
      const baseX=j.cX100/100;
      mult*=Math.max(1,baseX-0.01*rt.discardedCardsCount);
     }
     break;
    }
    case 'throwback': mult*=1+0.25*cfg.blindsSkipped; break;
    case 'steel_joker': mult*=1+0.2*cfg.totalSteels; break;
    case 'drivers_license': if(cfg.totalEnhanced>=16)mult*=3; break;
    case 'madness':
     if(!cfg.strictObservedCounters){chips+=j.fallbackChips;mult+=j.fallbackMult;break;}
     mult*=Math.max(1,(j.cX100??100)/100);
     break;
    case 'loyalty_card':
     if(!cfg.strictObservedCounters){chips+=j.fallbackChips;mult+=j.fallbackMult;break;}
     if(j.cHands!==undefined){
      const nextHands=j.cHands+(cfg.handsPerRound-rt.handsLeft)+1;
      if(nextHands>0&&nextHands%6===0)mult*=4;
     }
     break;
    case 'vampire':
     mult*=Math.max(1,((j.cX100??100)+rt.vampireDelta+vampireStripped*10)/100);
     break;
    case 'constellation': case 'hologram': case 'campfire': case 'obelisk':
    case 'lucky_cat': case 'glass': case 'hit_the_road': case 'canio': case 'caino': case 'yorick':
     mult*=Math.max(1,(j.cX100??100)/100);
     break;
    case 'flower_pot': if(distinctSuits>=4)mult*=3; break;
    case 'seeing_double': if(hasClubScored&&hasOtherSuitScored)mult*=2; break;
    case 'baseball': break;
    default:
     chips+=j.fallbackChips;
     mult+=j.fallbackMult;
     break;
   }
  }
  if(!own.disabled&&own.ed===ED_POLY)mult*=1.5;
  // B2.1a (SLYYLEGV): Baseball Card triggers X1.5 on each Uncommon joker slot even if that joker is debuffed.
  if(own.rarity===2){
   for(let bi=0;bi<nJokers;bi++){
    const bei=effIdx[bi]??-1;
    if(bei>=0&&jokers[bei]!.id==='baseball')mult*=1.5;
   }
  }
 }

 const obsCount=cfg.observatoryCount[handIdx]??0;
 if(obsCount>0)mult*=Math.pow(1.5,obsCount);

 let score:number;
 if(cfg.isPlasma){
  const avg=Math.floor((chips+mult)/2);
  score=avg*avg;
 } else {
  score=Math.floor(chips*mult);
 }
 return {score,handIdx,scoringMask,scoredFace,moneyAfter:effectiveMoney,vampireStripped};
}

/** Generate high-value legal plays from visible hand cards (fast, structural). */
function generateCandidatePlays(
 cfg:CompiledBlindState,
 visibleHand:readonly CompiledCard[],
 forcedCard:CompiledCard|null,
):CompiledCard[][] {
 const candidates:CompiledCard[][]=[];
 const useBitDedup=visibleHand.length<=30;
 const seenMasks:number[]=[];
 const seenStrings=useBitDedup?null:new Set<string>();
 const addPlay=(arr:CompiledCard[])=>{
  let list=arr;
  if(forcedCard&&!list.includes(forcedCard)){
   if(list.length<5)list=[...list,forcedCard];
   else list=[...list.slice(0,4),forcedCard];
  }
  if(cfg.boss==='the_psychic'&&list.length<5){
   const extras=visibleHand
    .filter(c=>!list.includes(c))
    .sort((a,b)=>{
     const keepA=(a.enh===ENH_STEEL?100:0)+(cfg.hasBaron&&a.rv===13?80:0)+(cfg.hasShootMoon&&a.rv===12?60:0);
     const keepB=(b.enh===ENH_STEEL?100:0)+(cfg.hasBaron&&b.rv===13?80:0)+(cfg.hasShootMoon&&b.rv===12?60:0);
     return (keepA-keepB)||(a.priorityVal-b.priorityVal);
    });
   list=[...list,...extras.slice(0,5-list.length)];
   if(list.length<5)return;
  }
  if(!list.length)return;
  if(useBitDedup){
   let mask=0;
   for(let i=0;i<list.length;i++){
    const pos=visibleHand.indexOf(list[i]!);
    if(pos>=0)mask|=(1<<pos);
   }
   for(let i=0;i<seenMasks.length;i++)if(seenMasks[i]===mask)return;
   seenMasks.push(mask);
  } else {
   const key=list.map(c=>c.idx).sort((a,b)=>a-b).join(',');
   if(seenStrings!.has(key))return;
   seenStrings!.add(key);
  }
  candidates.push(list);
 };

 const sorted=[...visibleHand].sort((a,b)=>b.priorityVal-a.priorityVal||b.rv-a.rv);
 const stones=sorted.filter(c=>c.enh===ENH_STONE);
 const nonStones=sorted.filter(c=>c.enh!==ENH_STONE);

 const byRank=new Map<number,CompiledCard[]>();
 for(const c of nonStones){
  let g=byRank.get(c.rv);
  if(!g){g=[];byRank.set(c.rv,g);}
  g.push(c);
 }
 const rankGroups=[...byRank.values()].sort((a,b)=>b.length-a.length||b[0]!.priorityVal-a[0]!.priorityVal);

 if(sorted.length>0){
  const top=sorted[0]!;
  addPlay([top]);
  if(stones.length>0&&top.enh!==ENH_STONE)addPlay([top,...stones.slice(0,4)]);
  if(cfg.hasSquare&&sorted.length>=4)addPlay([top,...sorted.slice(-3)]);
  if(cfg.hasSplash&&sorted.length>=5)addPlay(sorted.slice(0,5));
 }

 const pairs=rankGroups.filter(g=>g.length>=2);
 const trips=rankGroups.filter(g=>g.length>=3);
 const quads=rankGroups.filter(g=>g.length>=4);
 const fives=rankGroups.filter(g=>g.length>=5);

 if(fives.length)addPlay(fives[0]!.slice(0,5));
 if(quads.length){
  const q=quads[0]!.slice(0,4);
  addPlay(q);
  if(stones.length)addPlay([...q,stones[0]!]);
 }
 if(trips.length&&pairs.length>=2){
  const t=trips[0]!.slice(0,3);
  const p=pairs.find(g=>g[0]!.rv!==t[0]!.rv);
  if(p)addPlay([...t,...p.slice(0,2)]);
 }
 if(trips.length){
  const t=trips[0]!.slice(0,3);
  addPlay(t);
  if(stones.length)addPlay([...t,...stones.slice(0,2)]);
 }
 if(pairs.length>=2){
  const tp=[...pairs[0]!.slice(0,2),...pairs[1]!.slice(0,2)];
  addPlay(tp);
  if(stones.length)addPlay([...tp,stones[0]!]);
 }
 if(pairs.length>=1){
  const p0=pairs[0]!.slice(0,2);
  addPlay(p0);
  if(pairs.length>=2)addPlay(pairs[1]!.slice(0,2));
  if(stones.length)addPlay([...p0,...stones.slice(0,3)]);
  if(cfg.hasSquare&&sorted.length>=4){
   const rest=sorted.filter(c=>!p0.includes(c)).slice(-2);
   if(rest.length===2)addPlay([...p0,...rest]);
  }
 }

 const req=cfg.hasFourFingers?4:5;
 for(let s=0;s<4;s++){
  const suited=nonStones.filter(c=>suitMatchesIdx(c,s,cfg.hasSmeared));
  if(suited.length>=req){
   addPlay(suited.slice(0,Math.min(5,suited.length)));
   if(req===4&&suited.length>=4)addPlay(suited.slice(0,4));
  }
 }

 if(byRank.size>=req){
  const uniq=[...byRank.keys()].sort((a,b)=>b-a);
  if(byRank.has(14))uniq.push(1);
  const maxGap=cfg.hasShortcut?2:1;
  let foundStraights=0;
  for(let start=0;start<=uniq.length-req&&foundStraights<2;start++){
   const win=[uniq[start]!];
   let prev=uniq[start]!;
   for(let k=start+1;k<uniq.length&&win.length<req;k++){
    const cur=uniq[k]!;
    const d=prev-cur;
    if(d>=1&&d<=maxGap){win.push(cur);prev=cur;}
    else if(d>maxGap)break;
   }
   if(win.length>=req){
    const pick=win.map(r=>byRank.get(r===1?14:r)![0]!);
    addPlay(pick);
    foundStraights++;
   }
  }
 }

 if(cfg.hasBlackboard){
  const reds=nonStones.filter(c=>c.suit===1||c.suit===2);
  if(reds.length>0&&reds.length<=5){
   addPlay(reds);
   if(pairs.length>=1){
    const pairCards=pairs[0]!.slice(0,2);
    const extraReds=reds.filter(c=>!pairCards.includes(c)).slice(0,5-pairCards.length);
    if(extraReds.length)addPlay([...pairCards,...extraReds]);
   }
  }
 }

 return candidates;
}

/** Choose cards to discard when behind pace (strictly H1: never peeks at face-down cards or draw pile). */
function chooseDiscard(
 cfg:CompiledBlindState,
 rt:RolloutRuntime,
 hand:readonly CompiledCard[],
 faceDownSet:ReadonlySet<number>,
 bestPlay:BestPlayChoice|null,
 forcedCard:CompiledCard|null,
):CompiledCard[] {
 const maxDisc=Math.min(5,rt.remainingCount);
 if(maxDisc<=0)return [];
 const visible=hand.filter(c=>!faceDownSet.has(c.idx));
 const hidden=hand.filter(c=>faceDownSet.has(c.idx));

 if(visible.length===0)return hidden.slice(0,maxDisc);

 const keep=new Set<number>();
 for(const c of visible){
  if(!c.debuffed&&(c.enh===ENH_STEEL||(cfg.hasBaron&&c.rv===13)||(cfg.hasShootMoon&&c.rv===12))){
   keep.add(c.idx);
  }
 }

 const flushReq=cfg.hasFourFingers?4:5;
 let bestSuitGroup:CompiledCard[]=[];
 for(let s=0;s<4;s++){
  const g=visible.filter(c=>!c.debuffed&&suitMatchesIdx(c,s,cfg.hasSmeared));
  if(g.length>bestSuitGroup.length)bestSuitGroup=g;
 }

 const byRank=new Map<number,CompiledCard[]>();
 for(const c of visible){
  if(c.enh===ENH_STONE)continue;
  let g=byRank.get(c.rv);
  if(!g){g=[];byRank.set(c.rv,g);}
  g.push(c);
 }
 const rankGroups=[...byRank.values()].sort((a,b)=>b.length-a.length||b[0]!.priorityVal-a[0]!.priorityVal);

 const flushAllowed=!(cfg.boss==='the_eye'&&(rt.playedHandsMask&(1<<5)))
  &&!(cfg.boss==='the_mouth'&&rt.mouthHand>=0&&rt.mouthHand!==5);
 if(flushAllowed&&bestSuitGroup.length>=3&&bestSuitGroup.length<flushReq){
  for(const c of bestSuitGroup)keep.add(c.idx);
 } else if(bestPlay&&bestPlay.score>0&&bestPlay.scoringMask){
  for(let i=0;i<bestPlay.play.length;i++){
   if(bestPlay.scoringMask&(1<<i))keep.add(bestPlay.play[i]!.idx);
  }
 } else if(rankGroups.length&&rankGroups[0]!.length>=2){
  for(const c of rankGroups[0]!)keep.add(c.idx);
 }

 const toDiscard:CompiledCard[]=[];
 if(forcedCard&&!keep.has(forcedCard.idx))toDiscard.push(forcedCard);
 for(const c of hidden){
  if(toDiscard.length>=maxDisc)break;
  if(!toDiscard.includes(c))toDiscard.push(c);
 }
 const visDiscard=visible
  .filter(c=>!keep.has(c.idx)&&!toDiscard.includes(c))
  .sort((a,b)=>a.priorityVal-b.priorityVal);
 for(const c of visDiscard){
  if(toDiscard.length>=maxDisc)break;
  toDiscard.push(c);
 }
 if(forcedCard&&toDiscard.length>0&&!toDiscard.includes(forcedCard)){
  toDiscard[toDiscard.length-1]=forcedCard;
 }
 return toDiscard;
}

function quantile(sorted:readonly number[],p:number):number {
 if(!sorted.length)return 0;
 const idx=(sorted.length-1)*p;
 const lo=Math.floor(idx),hi=Math.ceil(idx);
 return sorted[lo]!+(sorted[hi]!-sorted[lo]!)*(idx-lo);
}

/** Run lightweight H1 Monte Carlo survival estimation for the upcoming blind (default 32 rollouts).
 * Uses paired deterministic RNG seeds per trial index so base vs candidate comparisons share draws. */
export function estimateFastBlindMc(
 state:GameStateV02,
 options:FastBlindMcOptions={},
):FastBlindMcEstimate {
 const started=performance.now();
 const samples=Math.max(1,Math.floor(options.samples??FAST_BLIND_MC_DEFAULT_SAMPLES));
 const deadlineMs=options.deadlineMs;
 const onDecision=options.onDecision;

 const cfg=precompileState(state,Boolean(options.strictObservedCounters),options.shop2B===true,options.clearBossCardDebuffs===true);
 if(!cfg.ok){
  return {status:'unavailable',reason:cfg.reason,elapsedMs:Number((performance.now()-started).toFixed(3))};
 }

 const nCards=cfg.cards.length;
 const deckOrder=new Int16Array(nCards);
 for(let i=0;i<nCards;i++)deckOrder[i]=i;

 const totals=new Float64Array(samples);
 let winCount=0;
 let winsWithSpareHand=0;
 let relativeDeficitSum=0;
 const busBaseMult=cfg.jokers.find(j=>j.id==='ride_the_bus')?.cMult??0;

 const rt:RolloutRuntime={
  jokers:cfg.jokers.map(j=>({...j})),
  effIdx:new Int8Array(cfg.jokers.length),
  handLevels:new Int16Array(HAND_ORDER.length),
  handChips:new Float64Array(HAND_ORDER.length),
  handMult:new Float64Array(HAND_ORDER.length),
  playedHandCounts:new Int8Array(HAND_ORDER.length),
  playedHandsMask:0,
  mouthHand:-1,
  handsLeft:cfg.handsPerRound,
  discardsLeft:cfg.discardsPerRound,
  remainingCount:0,
  money:cfg.money,
  greenDelta:0,
  busDelta:0,
  trousersDelta:0,
  runnerDelta:0,
  squareDelta:0,
  vampireDelta:0,
  discardedCardsCount:0,
  ancientSuit:0,
 };

 const needsJokerReset=cfg.boss==='amber_acorn'||cfg.boss==='crimson_heart';
 const heldScratch:CompiledCard[]=[];
 const hand:CompiledCard[]=[];
 const faceDownSet=new Set<number>();

 for(let trial=0;trial<samples;trial++){
  if(deadlineMs!==undefined&&trial>0&&performance.now()>=deadlineMs){
   return {
    status:'unavailable',
    reason:'Presupuesto de simulación rápida agotado.',
    elapsedMs:Number((performance.now()-started).toFixed(3)),
   };
  }
  const rng=makeRng(Math.imul(trial+1,0x9e3779b9)^0x517cc1b7);

  for(let i=0;i<nCards;i++)deckOrder[i]=i;
  for(let i=nCards-1;i>0;i--){
   const j=Math.floor(rng()*(i+1));
   const tmp=deckOrder[i]!;deckOrder[i]=deckOrder[j]!;deckOrder[j]=tmp;
  }

  rt.handLevels.set(cfg.baseLevels);
  rt.handChips.set(cfg.baseChips);
  rt.handMult.set(cfg.baseMult);
  rt.playedHandCounts.fill(0);
  rt.playedHandsMask=0;
  rt.mouthHand=-1;
  rt.handsLeft=cfg.handsPerRound;
  rt.discardsLeft=cfg.discardsPerRound;
  rt.money=cfg.money;
  rt.greenDelta=0;
  rt.busDelta=0;
  rt.trousersDelta=0;
  rt.runnerDelta=0;
  rt.squareDelta=0;
  rt.vampireDelta=0;
  rt.discardedCardsCount=0;
  const knownAncientSuit=cfg.jokers.find(j=>j.id==='ancient'&&j.cSuit!==undefined)?.cSuit;
  rt.ancientSuit=knownAncientSuit!==undefined?knownAncientSuit:Math.floor(rng()*4);

  if(needsJokerReset){
   for(let i=0;i<cfg.jokers.length;i++){
    const src=cfg.jokers[i]!;
    rt.jokers[i]={...src,disabled:false};
   }
   if(cfg.boss==='amber_acorn'&&rt.jokers.length>1){
    for(let i=rt.jokers.length-1;i>0;i--){
     const j=Math.floor(rng()*(i+1));
     const tmp=rt.jokers[i]!;rt.jokers[i]=rt.jokers[j]!;rt.jokers[j]=tmp;
    }
   }
  }

  let drawCursor=0;
  hand.length=0;
  faceDownSet.clear();

  const drawCards=(count:number,afterPlay:'initial'|'discard'|'play')=>{
   const take=Math.min(count,nCards-drawCursor);
   for(let i=0;i<take;i++){
    const card=cfg.cards[deckOrder[drawCursor++]!]!;
    hand.push(card);
    if(cfg.boss==='the_house'&&afterPlay==='initial')faceDownSet.add(card.idx);
    else if(cfg.boss==='the_fish'&&afterPlay==='play')faceDownSet.add(card.idx);
    else if(cfg.boss==='the_wheel'&&rng()<(1/7))faceDownSet.add(card.idx);
    else if(cfg.boss==='the_mark'&&card.isFace)faceDownSet.add(card.idx);
   }
   rt.remainingCount=nCards-drawCursor;
  };

  drawCards(cfg.handSize,'initial');

  let score=0;
  let guard=0;
  // Crimson Heart disables one random joker per hand played; discards preserve the currently disabled joker.
  let crimsonNeedsRoll=cfg.boss==='crimson_heart'&&rt.jokers.length>0;
  while(rt.handsLeft>0&&score<cfg.target&&hand.length>0&&guard++<16){
   if(crimsonNeedsRoll){
    for(const j of rt.jokers)j.disabled=false;
    rt.jokers[Math.floor(rng()*rt.jokers.length)]!.disabled=true;
    crimsonNeedsRoll=false;
   }

   const forcedCard=cfg.boss==='cerulean_bell'&&hand.length>0
    ?hand[Math.floor(rng()*hand.length)]!
    :null;

   const visibleHand=faceDownSet.size===0?hand:hand.filter(c=>!faceDownSet.has(c.idx));

   let bestPlay:BestPlayChoice|null=null;
   if(visibleHand.length>0){
    const cands=generateCandidatePlays(cfg,visibleHand,forcedCard);
    const hasHiddenHeld=faceDownSet.size>0;
    const hideOrderInPreview=cfg.boss==='amber_acorn'&&rt.handsLeft===cfg.handsPerRound;
    for(let ci=0;ci<cands.length;ci++){
     const play=cands[ci]!;
     // Strictly H1: ex-ante play comparison only inspects visible held cards, never face-down identities,
     // and on Amber Acorn Hand 1 never peeks at the secret shuffled joker order.
     heldScratch.length=0;
     for(let hi=0;hi<visibleHand.length;hi++){
      const hc=visibleHand[hi]!;
      if(!play.includes(hc))heldScratch.push(hc);
     }
     const res=scorePlay(cfg,rt,play,heldScratch,rng,true,hasHiddenHeld,hideOrderInPreview);
     if(!bestPlay||res.score>bestPlay.score){
      bestPlay={...res,play};
     }
    }
   }

   const pace=(cfg.target-score)/rt.handsLeft;
   // POL-03: Model human Mystic Summit activation — when holding Mystic Summit without discard-hostile jokers,
   // burn remaining discards before playing so +15 Mult applies on all hands (using 1-card discards if already on pace).
   const mysticBurn=cfg.wantsMysticBurn
    &&rt.discardsLeft>0
    &&rt.remainingCount>0
    &&cfg.boss!=='the_serpent'
    &&bestPlay!==null
    &&bestPlay.score<cfg.target-score;
   const shouldDiscard=rt.discardsLeft>0&&rt.remainingCount>0&&(
    visibleHand.length===0
    ||(bestPlay!==null&&bestPlay.score<pace&&(cfg.boss!=='the_serpent'||bestPlay.score<pace*0.6))
    ||mysticBurn
    ||bestPlay===null
   );

   if(shouldDiscard){
    const rawDisc=chooseDiscard(cfg,rt,hand,faceDownSet,bestPlay,forcedCard);
    const disc=(mysticBurn&&bestPlay!==null&&bestPlay.score>=pace&&rawDisc.length>1)
     ?rawDisc.slice(0,1)
     :rawDisc;
    if(disc.length>0){
     if(onDecision){
      onDecision({
       trial,
       step:guard,
       action:'discard',
       playCardIndices:disc.map(c=>c.idx),
       previewScore:bestPlay?.score??null,
       resolvedScore:null,
       moneyBefore:rt.money,
       moneyAfter:rt.money,
       hiddenCount:faceDownSet.size,
       ancientSuitUsed:cfg.jokers.some(j=>j.id==='ancient')?rt.ancientSuit:null,
      });
     }
     for(let i=hand.length-1;i>=0;i--){
      const hc=hand[i]!;
      if(disc.includes(hc)){
       if(faceDownSet.size>0)faceDownSet.delete(hc.idx);
       hand.splice(i,1);
      }
     }
     rt.discardsLeft--;
     rt.greenDelta--;
     rt.discardedCardsCount+=disc.length;
     const needDraw=cfg.boss==='the_serpent'?3:Math.max(0,cfg.handSize-hand.length);
     drawCards(needDraw,'discard');
     continue;
    }
   }

   const chosenPlay=bestPlay?.play??(
    forcedCard
     ?[forcedCard,...hand.filter(c=>c!==forcedCard).slice(0,Math.min(4,hand.length-1))]
     :hand.slice(0,Math.min(5,hand.length))
   );

   for(let i=hand.length-1;i>=0;i--){
    const hc=hand[i]!;
    if(chosenPlay.includes(hc)){
     if(faceDownSet.size>0)faceDownSet.delete(hc.idx);
     hand.splice(i,1);
    }
   }

   let hookDropped=false;
   if(cfg.boss==='the_hook'&&hand.length>0){
    const dropN=Math.min(2,hand.length);
    hookDropped=dropN>0;
    for(let k=0;k<dropN;k++){
     const idx=Math.floor(rng()*hand.length);
     if(faceDownSet.size>0)faceDownSet.delete(hand[idx]!.idx);
     hand.splice(idx,1);
    }
   }

   const moneyBefore=rt.money;
   const hiddenBefore=faceDownSet.size;
   const outcome=scorePlay(cfg,rt,chosenPlay,hand,rng,false,false,false,hookDropped);
   score+=outcome.score;
   rt.money=outcome.moneyAfter;
   if(onDecision){
    onDecision({
     trial,
     step:guard,
     action:'play',
     playCardIndices:chosenPlay.map(c=>c.idx),
     previewScore:bestPlay?.score??null,
     resolvedScore:outcome.score,
     moneyBefore,
     moneyAfter:rt.money,
     hiddenCount:hiddenBefore,
     ancientSuitUsed:cfg.jokers.some(j=>j.id==='ancient')?rt.ancientSuit:null,
    });
   }
   rt.handsLeft--;
   if(cfg.boss==='crimson_heart'&&rt.jokers.length>0)crimsonNeedsRoll=true;

   const hIdx=outcome.handIdx;
   rt.playedHandsMask|=(1<<hIdx);
   rt.playedHandCounts[hIdx]=(rt.playedHandCounts[hIdx]??0)+1;
   if(rt.mouthHand<0)rt.mouthHand=hIdx;
   if(cfg.boss==='the_arm'&&(rt.handLevels[hIdx]??1)>1){
    const nl=(rt.handLevels[hIdx]??2)-1;
    rt.handLevels[hIdx]=nl;
    rt.handChips[hIdx]=(cfg.baseL1Chips[hIdx]??5)+(nl-1)*(cfg.levelDeltaChips[hIdx]??10);
    rt.handMult[hIdx]=(cfg.baseL1Mult[hIdx]??1)+(nl-1)*(cfg.levelDeltaMult[hIdx]??1);
   }
   if(!hookDropped)rt.greenDelta++;
   if(outcome.scoredFace)rt.busDelta=-busBaseMult;
   else rt.busDelta++;
   if(CONTAINED_TWO_PAIR_MASK&(1<<hIdx))rt.trousersDelta+=2;
   if(CONTAINED_STRAIGHT_MASK&(1<<hIdx))rt.runnerDelta+=15;
   if(chosenPlay.length===4)rt.squareDelta+=4;
   if(outcome.vampireStripped>0)rt.vampireDelta+=outcome.vampireStripped*10;

   if(score>=cfg.target||rt.handsLeft<=0)break;

   const needDraw=cfg.boss==='the_serpent'?3:Math.max(0,cfg.handSize-hand.length);
   drawCards(needDraw,'play');
  }

  totals[trial]=score;
  if(score>=cfg.target){
   winCount++;
   if(rt.handsLeft>0)winsWithSpareHand++;
  } else {
   relativeDeficitSum+=Math.max(0,1-score/Math.max(1,cfg.target));
  }
 }

 const sorted=Array.from(totals).sort((a,b)=>a-b);
 let sum=0;
 for(let i=0;i<samples;i++)sum+=totals[i]!;
 const meanScore=sum/samples;
 const medianScore=quantile(sorted,0.5);
 const p10Score=quantile(sorted,0.1);
 const p90Score=quantile(sorted,0.9);
 const winProb=winCount/samples;
 const smoothedWinProb=(winCount+0.5)/(samples+1);
 const elapsedMs=Number((performance.now()-started).toFixed(3));

 return {
  status:'estimated',
  samples,
  winCount,
  winProb:Number(winProb.toFixed(4)),
  smoothedWinProb:Number(smoothedWinProb.toFixed(4)),
  spareHandRate:Number((winsWithSpareHand/samples).toFixed(4)),
  meanRelativeDeficit:Number((relativeDeficitSum/samples).toFixed(4)),
  meanScore:Math.round(meanScore),
  medianScore:Math.round(medianScore),
  p10Score:Math.round(p10Score),
  p90Score:Math.round(p90Score),
  target:cfg.target,
  logMeanScoreToTarget:Number(Math.log10(Math.max(1,meanScore)/Math.max(1,cfg.target)).toFixed(4)),
  logMedianScoreToTarget:Number(Math.log10(Math.max(1,medianScore)/Math.max(1,cfg.target)).toFixed(4)),
  elapsedMs,
  bossId:cfg.boss,
  ...(options.shop2B===true?{handsPerRound:cfg.handsPerRound}:{}),
 };
}

/** Adapter matching `SelectiveEstimateFn` / `BlindSurvivalEstimate` for drop-in use in `selective-sim.ts`. */
export function estimateBlindSurvivalFastMc(
 state:GameStateV02,
 options:{comparisonSamples?:number;deadlineMs?:number}={},
):BlindSurvivalEstimate {
 const res=estimateFastBlindMc(state,{
  samples:options.comparisonSamples??FAST_BLIND_MC_DEFAULT_SAMPLES,
  deadlineMs:options.deadlineMs,
 });
 if(res.status!=='estimated')return {status:'unavailable',reason:res.reason};
 const hands=Math.max(1,factVal(state.observed.resources.handsPerRound)??4);
 const perHand=Math.round(res.meanScore/hands);
 return {
  status:'estimated',
  target:res.target,
  hands,
  pointsPerHand:perHand,
  pointsPerPlayedHand:perHand,
  estimatedPoints:res.meanScore,
  medianPoints:res.medianScore,
  p10Points:res.p10Score,
  p90Points:res.p90Score,
  sampleCount:res.samples,
  reachedCount:res.winCount,
  margin:{
   rescuedCount:0,
   winsWithSpareHand:Math.round(res.spareHandRate*res.samples),
   meanRelativeDeficit:res.meanRelativeDeficit,
  },
 };
}

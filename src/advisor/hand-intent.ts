import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {PLANET_HANDS} from '../rules/planet.js';
import type {Fact,GameStateV02} from '../state/model.js';

const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;

export const HAND_IDS:readonly HandId[]=Object.freeze(Object.keys(HAND_BASES) as HandId[]);

export const HAND_ID_TO_BALATRO_NAME:Readonly<Record<HandId,string>>=Object.freeze({
 high_card:'High Card',
 pair:'Pair',
 two_pair:'Two Pair',
 three_kind:'Three of a Kind',
 straight:'Straight',
 flush:'Flush',
 full_house:'Full House',
 four_kind:'Four of a Kind',
 straight_flush:'Straight Flush',
 five_kind:'Five of a Kind',
 flush_house:'Flush House',
 flush_five:'Flush Five',
});

export const BALATRO_NAME_TO_HAND_ID:Readonly<Record<string,HandId>>=Object.freeze(
 Object.fromEntries(
  (Object.entries(HAND_ID_TO_BALATRO_NAME) as [HandId,string][]).flatMap(([id,name])=>[
   [name,id],
   [name.toLowerCase(),id],
   [id,id],
  ]),
 ),
);

export const PLANET_CATALOG_TO_HAND_ID:Readonly<Record<string,HandId>>=Object.freeze({
 ...PLANET_HANDS,
});

export const ANTI_LEVEL_LOOP_MIN_USES=4;

export interface ObservedHandStat {
 readonly handId:HandId;
 readonly level:number;
 readonly uses:number;
}

export interface HandIntentOptions {
 readonly intendedHand?:HandId|null|undefined;
 readonly deckPrimary?:HandId|null|undefined;
}

export interface HandIntentClassification {
 readonly source:'declared'|'observed'|'deck_inferred'|'none';
 readonly status:'resolved'|'tie'|'abstain';
 readonly primary:HandId|null;
 readonly tiedTop:readonly HandId[];
 readonly mostPlayed:HandId|null;
 readonly maxUses:number;
 readonly maxLevel:number;
 readonly antiLevelLoopActive:boolean;
 /** Backed candidates ordered by level DESC, tiebroken by uses DESC.
  * When `antiLevelLoopActive` (`maxUses >= 4`), 0-use hands are excluded here even at high level. */
 readonly backed:readonly ObservedHandStat[];
 /** Primary + secondary build hands (for Red Card pack skipping and off-build planet checks). */
 readonly onBuild:readonly HandId[];
 /** Complete deterministic ranking: backed candidates first, then remaining hands by level DESC, uses DESC. */
 readonly ranked:readonly ObservedHandStat[];
}

function compareByLevelThenUses(a:ObservedHandStat,b:ObservedHandStat):number {
 return (b.level-a.level)||(b.uses-a.uses);
}

/** Single shared H1 hand-intent classifier.
 * Priority 1: Explicit declared intent (`intendedHand`).
 * Priority 2: Observed hands (`uses > 0`) and level development, with the anti-level-loop rule:
 *   when any hand has >= 4 observed uses, a 0-use hand NEVER acquires priority over used hands
 *   solely by having a higher level (fixes Neptune L5/0 overriding Mercury L1/9 and Uranus L3/5).
 * Orders backed candidates by level DESC, tiebreaking by uses DESC.
 * Preserves legitimate ties and abstention when no evidence exists. */
export function classifyHandIntentFromStats(
 rawStats:readonly ObservedHandStat[],
 options:HandIntentOptions={},
):HandIntentClassification {
 const byId=new Map<HandId,ObservedHandStat>();
 for(const id of HAND_IDS){
  byId.set(id,{handId:id,level:1,uses:0});
 }
 for(const item of rawStats){
  if(!byId.has(item.handId))continue;
  const level=Number.isFinite(item.level)?Math.max(1,Math.floor(item.level)):1;
  const uses=Number.isFinite(item.uses)?Math.max(0,Math.floor(item.uses)):0;
  byId.set(item.handId,{handId:item.handId,level,uses});
 }
 const all=[...byId.values()];

 let maxUses=0;
 let maxLevel=1;
 let mostPlayed:HandId|null=null;
 let mostPlayedTied=false;
 for(const stat of all){
  if(stat.level>maxLevel)maxLevel=stat.level;
  if(stat.uses>maxUses){
   maxUses=stat.uses;
   mostPlayed=stat.handId;
   mostPlayedTied=false;
  } else if(stat.uses>0&&stat.uses===maxUses){
   mostPlayedTied=true;
  }
 }
 if(mostPlayedTied){
  // Keep deterministic highest-level leader among maxUses ties for telemetry, never inventing priority.
  const topUsed=all.filter(s=>s.uses===maxUses).sort(compareByLevelThenUses);
  mostPlayed=topUsed[0]?.handId??mostPlayed;
 }

 const antiLevelLoopActive=maxUses>=ANTI_LEVEL_LOOP_MIN_USES;
 const isBackedStat=(stat:ObservedHandStat):boolean=>{
  if(!antiLevelLoopActive)return stat.uses>0||stat.level>=2;
  if(stat.uses<=0)return false;
  // POL-06: Prevent a fluke 1-use early planet (e.g. Straight L2/1) from hijacking primary over a workhorse hand (Pair L1/15).
  if(stat.level>=2&&maxUses>=6&&stat.uses<=1)return false;
  if(stat.level>=2&&maxUses>=10&&stat.uses<=2&&stat.uses*5<maxUses)return false;
  return true;
 };
 const backed=all
  .filter(isBackedStat)
  .sort(compareByLevelThenUses);
 const backedIds=new Set(backed.map(s=>s.handId));
 const unbacked=all
  .filter(stat=>!backedIds.has(stat.handId))
  .sort(compareByLevelThenUses);

 // Priority 1: Explicit declared hand intent always wins.
 const declared=options.intendedHand??null;
 if(declared&&byId.has(declared)){
  const declaredStat=byId.get(declared)!;
  const restBacked=backed.filter(s=>s.handId!==declared);
  const restUnbacked=unbacked.filter(s=>s.handId!==declared);
  return {
   source:'declared',
   status:'resolved',
   primary:declared,
   tiedTop:[declared],
   mostPlayed,
   maxUses,
   maxLevel,
   antiLevelLoopActive,
   backed:[declaredStat,...restBacked],
   onBuild:[declared],
   ranked:[declaredStat,...restBacked,...restUnbacked],
  };
 }

 // No observed hand evidence (all hands L1 with 0 uses).
 if(backed.length===0){
  const deckPrimary=options.deckPrimary&&byId.has(options.deckPrimary)?options.deckPrimary:null;
  if(deckPrimary){
   const deckStat=byId.get(deckPrimary)!;
   return {
    source:'deck_inferred',
    status:'resolved',
    primary:deckPrimary,
    tiedTop:[deckPrimary],
    mostPlayed,
    maxUses,
    maxLevel,
    antiLevelLoopActive,
    backed:[],
    onBuild:[deckPrimary],
    ranked:[deckStat,...all.filter(s=>s.handId!==deckPrimary).sort(compareByLevelThenUses)],
   };
  }
  return {
   source:'none',
   status:'abstain',
   primary:null,
   tiedTop:[],
   mostPlayed,
   maxUses,
   maxLevel,
   antiLevelLoopActive,
   backed:[],
   onBuild:[],
   ranked:unbacked,
  };
 }

 const top=backed[0]!;
 const tiedTop=backed
  .filter(s=>s.level===top.level&&s.uses===top.uses)
  .map(s=>s.handId);
 const tiedTopSet=new Set(tiedTop);
 const isTie=tiedTop.length>1;
 const deckBreak=isTie&&options.deckPrimary&&tiedTopSet.has(options.deckPrimary)?options.deckPrimary:null;
 const primary=isTie?deckBreak:top.handId;
 const status:HandIntentClassification['status']=isTie&&!deckBreak?'tie':'resolved';

 // Build hands (primary + secondary backed hands) for Red Card & off-build planet checks.
 const onBuildSet=new Set<HandId>();
 if(top.level>=2||top.uses>=2){
  for(const id of tiedTop)onBuildSet.add(id);
 }
 const nextBacked=backed.find(s=>!tiedTopSet.has(s.handId));
 if(nextBacked&&(nextBacked.level>=2||nextBacked.uses>=4||(top.level<=2&&nextBacked.uses>=3))){
  for(const s of backed){
   if(s.level===nextBacked.level&&s.uses===nextBacked.uses)onBuildSet.add(s.handId);
  }
 }

 return {
  source:'observed',
  status,
  primary,
  tiedTop,
  mostPlayed,
  maxUses,
  maxLevel,
  antiLevelLoopActive,
  backed,
  onBuild:[...onBuildSet],
  ranked:[...backed,...unbacked],
 };
}

/** Classify observed hand intent from a canonical GameStateV02 (H1-strict, 1 pass over 12 hands). */
export function classifyHandIntent(
 state:GameStateV02,
 options:HandIntentOptions={},
):HandIntentClassification {
 const hb=value(state.observed.handBases);
 const counts=value(state.observed.jokerContext)?.handCounts;
 const stats:ObservedHandStat[]=HAND_IDS.map(handId=>({
  handId,
  level:hb&&'values' in hb?(value(hb.values[handId])?.level??1):1,
  uses:value(counts?.[handId])??0,
 }));
 return classifyHandIntentFromStats(stats,options);
}

/** Classify observed hand intent from a live BalatroBot visible state (`visible.hands`). */
export function classifyVisibleHandIntent(
 visible:{hands?:Record<string,{level?:number;played?:number}>|null}|null|undefined,
 options:HandIntentOptions={},
):HandIntentClassification {
 const handsObj=visible?.hands??{};
 const stats:ObservedHandStat[]=[];
 for(const [rawKey,h] of Object.entries(handsObj)){
  const handId=BALATRO_NAME_TO_HAND_ID[rawKey]??BALATRO_NAME_TO_HAND_ID[rawKey.toLowerCase()];
  if(!handId)continue;
  stats.push({
   handId,
   level:Number(h?.level??1),
   uses:Number(h?.played??0),
  });
 }
 return classifyHandIntentFromStats(stats,options);
}

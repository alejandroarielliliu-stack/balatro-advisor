import {normalizeCanonicalJokerId as canonical} from './shadow22/contract.js';

type Joker = string | {readonly catalogId:string};
type Board = readonly Joker[];
const id = (j:Joker) => canonical(typeof j==='string'?j:j.catalogId);
const keepDiscards = ['banner','delayed_grat','green_joker','ramen'];
const useDiscards = ['mystic_summit','mail','trading','yorick'];
const conflicts:ReadonlyArray<[string,readonly string[]]> = [
 ['burglar',['banner','delayed_grat','mail','burnt','trading','castle','merry_andy','yorick']],
 ['pareidolia',['ride_the_bus']],
 ['vagabond',['bull','bootstraps','to_the_moon','trading']],
 ['erosion',['marble','certificate','dna','hologram']],
 ['vampire',['lucky_cat','glass','stone','steel_joker']],
 ['half_joker',['square']],
 ['riff_raff',['baseball']],
];

export function blocksMysticSummit(jokers:Board):boolean {
 const ids=new Set(jokers.map(id));
 return !ids.has('burglar')&&keepDiscards.some(j=>ids.has(j));
}

export function evaluateBoardConflicts(jokers:Board):[string,string][] {
 const ids=new Set(jokers.map(id));
 const pairs:[string,string][]=[];
 for(const [a,others] of conflicts){
  if(ids.has(a))for(const b of others)if(ids.has(b))pairs.push([a,b]);
 }
 for(const a of keepDiscards){
  if(!ids.has(a))continue;
  for(const b of useDiscards){
   if(b==='mystic_summit'&&ids.has('burglar'))continue;
   if(ids.has(b))pairs.push([a,b]);
  }
 }
 return pairs;
}

interface Context {
 ante:number;
 remainingRounds:number;
 isEndless:boolean;
 slots:number;
 safe?:boolean;
}

function growth(board:string[],ctx:Context):number {
 const ids=new Set(board);
 const count=(...others:string[])=>others.filter(j=>ids.has(j)).length;
 let n=0;
 if(ids.has('hologram'))n+=count('certificate','marble','dna');
 if(ids.has('midas_mask')&&ids.has('vampire'))n+=1+0.5*count('pareidolia');
 // Only the incremental probability synergy, not Bloodstone's base XMult.
 if(ids.has('oops'))n+=count('bloodstone','lucky_cat','space','hallucination');
 if(ids.has('burglar'))n+=count('mystic_summit','ramen','green_joker','ride_the_bus','supernova','trousers');
 if(ids.has('swashbuckler'))n+=count('egg','gift');
 if((ctx.ante<=5||ctx.isEndless)&&board.length<ctx.slots&&ids.has('riff_raff'))n+=count('ceremonial','campfire');
 return n;
}

/** Utility delta only. Never add chips or multiply the proxy score here. */
export function evaluateSynergyDelta(currentJokers:Board,candidateId:string|null|undefined,removeId:string|null|undefined,context:Context):number {
 const before=currentJokers.map(id);
 const after=before.slice();
 const index=removeId?after.indexOf(canonical(removeId)):-1;
 if(index>=0)after.splice(index,1);
 if(candidateId)after.push(canonical(candidateId));
 const old=evaluateBoardConflicts(before);
 const next=evaluateBoardConflicts(after);
 const added=next.some(([a,b])=>!old.some(([x,y])=>a===x&&b===y));
 if(added)return -5;
 const relief=next.length<old.length?1.5:0;
 const horizon=context.isEndless?1:Math.min(1,Math.max(0,context.remainingRounds)/6);
 const bonus=Math.max(-0.9,Math.min(0.9,(growth(after,context)-growth(before,context))*0.6))*horizon;
 const delta=relief+bonus;
 return context.safe===false?Math.min(0,delta):delta;
}

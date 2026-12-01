import {TAG_EFFECTS} from '../catalog/tag-effects.js';
import type {Fact,GameStateV02,Result} from '../state/model.js';

const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;

type SkipMoneyQuote=
 |{status:'none'|'needs_observation'}
 |{status:'exact';balance:number;gain:number}
 |{status:'out_of_range'};

/** Money tags need lifetime observations, including the current skip for Veloz. */
export function quoteSkipMoney(state:GameStateV02,tagId:string):SkipMoneyQuote {
 const economy=tagId===TAG_EFFECTS.economy.id;
 const counts=state.skipTagTotals;
 const context=value(state.observed.jokerContext);
 let reward:number|undefined;
 switch(tagId){
  case TAG_EFFECTS.economy.id:break;
  case 'tag_skip':{
   const skipped=value(context?.blindsSkipped);
   if(skipped!==undefined)reward=5*(skipped+1);
   break;
  }
  case 'tag_handy':reward=value(counts?.handsPlayed);break;
  case 'tag_garbage':reward=value(counts?.unusedDiscards);break;
  default:return {status:'none'};
 }
 const balance=value(state.observed.money),queue=value(context?.tags);
 if(balance===undefined||!queue||(!economy&&reward===undefined))return {status:'needs_observation'};
 const copies=1+queue.filter(tag=>tag==='tag_double').length;
 let after=balance;
 if(economy){
  for(let i=0;i<copies;i++)after+=Math.min(TAG_EFFECTS.economy.cap,Math.max(0,after));
 }else after+=(reward??0)*copies;
 const gain=after-balance;
 if(!Number.isSafeInteger(after)||!Number.isSafeInteger(gain))return {status:'out_of_range'};
 return {status:'exact',balance:after,gain};
}

/** An omitted round makes its respective lifetime total unknown. */
export function recordSkipTagRound(state:GameStateV02,handsPlayed?:number,discardsRemaining?:number):Result<true>{
 const previous=state.skipTagTotals;
 if(!previous)return {ok:true,value:true};
 const add=(total:Fact<number>,count:number|undefined):Fact<number>=>{
  if(total.status==='unknown')return total;
  return count===undefined?{status:'unknown',reason:'Falta este dato en al menos una ronda.'}:
   {status:'known',source:'manual',value:total.value+count};
 };
 const totals={handsPlayed:add(previous.handsPlayed,handsPlayed),unusedDiscards:add(previous.unusedDiscards,discardsRemaining)};
 if(Object.values(totals).some(total=>total.status==='known'&&!Number.isSafeInteger(total.value)))
  return {ok:false,errors:[{code:'numeric_range',path:'$.skipTagTotals',message:'El total de la partida supera el rango de enteros seguros.'}]};
 state.skipTagTotals=totals;
 return {ok:true,value:true};
}

import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {jokerResourceDelta} from '../catalog/joker-resources.js';
import {generationAllowsDuplicatePool} from '../rules/generation-jokers.js';
import {freshJokerInstance} from '../rules/shop.js';
import type {Fact,GameState,Result} from '../state/model.js';

export const TOP_UP_TAG='tag_top_up';
export const TOP_UP_EDITIONS=['base','foil','holographic','polychrome','negative'] as const;
export interface TopUpJokerObservation {catalogId:string;edition:typeof TOP_UP_EDITIONS[number]}

const observed=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;
const known=<T>(value:T):Fact<T>=>({status:'known',source:'manual',value});
const issue=(code:string,message:string):Result<number>=>({ok:false,errors:[{path:'$command.topUpJokers',code,message}]});

export function topUpRoom(state:GameState):number|undefined{
 const occupied=observed(state.observed.jokers)?.length,slots=observed(state.observed.resources.jokerSlots);
 return occupied===undefined||slots===undefined?undefined:Math.max(0,slots-occupied);
}

export function topUpLimit(state:GameState):number|undefined{
 const queue=observed(observed(state.observed.jokerContext)?.tags);
 return queue===undefined?undefined:2*(1+queue.filter(tag=>tag==='tag_double').length);
}

const commonIds=Object.entries(ALL_JOKER_FACTS).filter(([,joker])=>joker.rarity===1).map(([id])=>id);

/** Store the actual creations in game order, so a Negative keeps space available for the next creation. */
export function recordObservedTopUp(state:GameState,results:TopUpJokerObservation[]|undefined,limit:number|undefined):Result<number>{
 const owned=observed(state.observed.jokers);
 const initialRoom=topUpRoom(state);
 let room=initialRoom;
 if(room===0&&!results?.length)return {ok:true,value:0};
 if(!results)return issue('missing_top_up','Registra los comodines comunes que aparecieron con Recarga.');
 if(results.length&&owned===undefined)return issue('missing_inventory','Registra primero los comodines que tenías antes del salto.');
 if(limit!==undefined&&results.length>limit)return issue('top_up_limit','La etiqueta concede dos comodines por copia como máximo.');
 const duplicates=owned!==undefined&&generationAllowsDuplicatePool(state);
 const catalogIds=new Set(owned?.map(joker=>joker.catalogId));
 for(const entry of results){
  if(room===0)return issue('no_slots','Los comodines de Recarga no caben en ese orden.');
  if(ALL_JOKER_FACTS[entry.catalogId]?.rarity!==1)return issue('invalid_top_up_joker','Recarga solo genera comodines comunes.');
  const poolExhausted=entry.catalogId==='joker'&&commonIds.every(id=>catalogIds.has(id));
  if(catalogIds.has(entry.catalogId)&&!duplicates&&!poolExhausted)return issue('duplicate_top_up_joker','Este comodín ya está registrado. Showman permite recibir copias.');
  catalogIds.add(entry.catalogId);
  if(entry.edition!=='negative'&&room!==undefined)room--;
 }
 const minExpected=initialRoom===undefined?0:Math.min(initialRoom,limit??2);
 if(results.length<minExpected){
  const remaining=minExpected-results.length;
  return issue('incomplete_top_up',`Queda espacio para ${remaining} ${remaining===1?'comodín':'comodines'} de Recarga. Revisa qué salió en Balatro.`);
 }
 if(!results.length||!owned)return {ok:true,value:0};

 const delta=jokerResourceDelta(results.map(entry=>entry.catalogId));
 const negatives=results.filter(entry=>entry.edition==='negative').length;
 for(const [key,amount] of [['handSize',delta.handSize],['discardsPerRound',delta.discards],['handsPerRound',delta.hands],['jokerSlots',negatives]] as const){
  const before=observed(state.observed.resources[key]);
  if(before===undefined||!amount)continue;
  const after=before+amount;
  if(!Number.isSafeInteger(after)||after<0)return issue('numeric_range','Los recursos tras Recarga quedan fuera de rango.');
  state.observed.resources[key]=known(after);
 }
 const instances=new Set(owned.map(joker=>joker.instanceId));
 for(const [index,entry] of results.entries()){
  let instanceId=`top-up:${state.revision+1}:${index+1}`;
  while(instances.has(instanceId))instanceId='_'+instanceId;
  instances.add(instanceId);
  owned.push(freshJokerInstance(entry.catalogId,instanceId,entry.edition,state));
 }
 state.observed.jokers=known(owned);
 return {ok:true,value:results.length};
}

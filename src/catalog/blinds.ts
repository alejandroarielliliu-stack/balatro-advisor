import {deckDefinition} from './decks.js';
import {bossDefinition} from './bosses.js';
import {stakeDefinition} from './stakes.js';

/** Suit-debuff bosses in 1.0.1o-FULL (debuff cards matching the suit, including Wild and Smeared). */
export const SUIT_DEBUFF_BOSSES:Readonly<Record<string,'S'|'H'|'D'|'C'>>={
 the_club:'C',the_goad:'S',the_window:'D',the_head:'H'
};

/** Numerical metadata does not establish implementation of the boss's effects. */
export const implementedBossEffects=(id:string):boolean=>[
 'the_psychic','the_water','the_wall','violet_vessel','the_needle','the_manacle','the_flint','the_hook',
 'the_club','the_goad','the_window','the_head',
 'the_plant','the_eye','the_mouth','the_arm','the_tooth','the_serpent','the_house'
].includes(id);

/** The recorded hand size is the base; Manacle changes capacity only for its active round. */
export const handCapacityForBoss=(base:number,bossId:string):number=>bossId==='the_manacle'?Math.max(0,base-1):base;

/** Ante 1–8 targets and base rewards in 1.0.1o-FULL.
 * Exact scoring callers must separately check implementedBossEffects. */
export function blindRequirement(ante:number,kind:string,boss:string,deckId:string,stakeId='white'){
 const invalid=(code:string,message:string,path:string)=>({ok:false as const,error:{code,message,path}});
 const stake=stakeDefinition(stakeId);
 if(!stake)return invalid('unsupported_context','Registra una dificultad admitida para calcular la ciega.','$.observed.stakeId');
 const base=stake.blindBases[ante-1];
 if(!Number.isInteger(ante)||base===undefined)return invalid('outside_goal','Solo antes 1–8.','$.observed.nextBlind.ante');
 const deck=deckDefinition(deckId);
 if(!deck)return invalid('unsupported_context','Baraja fuera del cálculo compatible.','$.observed.deckId');
 let multiplier:number,reward:number;
 if(kind==='boss'){
  const definition=bossDefinition(boss);
  if(!definition)return invalid('unsupported_blind','Selecciona un jefe del catálogo compatible o introduce el objetivo manualmente.','$.observed.nextBlind.bossId');
  if(definition.showdown?ante!==8:ante<definition.minAnte||ante===8)return invalid('invalid_blind','Este jefe no aparece en el ante indicado dentro del recorrido normal de antes 1–8.','$.observed.nextBlind');
  multiplier=definition.multiplier;reward=definition.reward;
 }else if(kind==='small'||kind==='big'){
  if(boss!=='none')return invalid('invalid_blind','Small/Big deben indicar bossId=none.','$.observed.nextBlind.bossId');
  multiplier=kind==='small'?1:1.5;reward=kind==='small'?stake.smallBlindReward:4;
 }else return invalid('unknown_blind','Selecciona la próxima ciega.','$.observed.nextBlind.kind');
 return {ok:true as const,target:base*multiplier*deck.blindMultiplier,reward,base,multiplier,deckMultiplier:deck.blindMultiplier};
}

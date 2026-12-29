import {TAG_EFFECTS} from '../catalog/tag-effects.js';
import {tagDefinition} from '../catalog/tags.js';
import type {TagId} from '../catalog/tags.js';
import {HAND_NAMES} from '../catalog/initial.js';
import {observedOrbitalHand} from '../run/progress.js';
import type {BlindInfo} from '../run/progress.js';
import type {Fact,GameStateV02} from '../state/model.js';
import {assessSkipBudget} from './skip-tag-budget.js';
import {assessBossMatchup,assessBossScore,inferPrimaryHand} from './skip-tag-strategy.js';
import type {EvaluateBlindSurvival} from './skip-tag-strategy.js';
import type {BlindSurvivalEstimate} from './next-blind-survival.js';

const fixedPlayReasons:Readonly<Partial<Record<TagId,string>>>={
 tag_foil:'Juega y conserva la tienda. La etiqueta laminada solo añade fichas a un joker futuro.',
 tag_polychrome:'Juega y conserva la tienda. La edición polícroma llega con un joker futuro.',
 tag_handy:'Handy solo aporta dinero. Juega para cobrar y visitar la tienda.',
 tag_rare:'El joker raro llegará en otra tienda y su efecto es incierto. Juega esta ciega.',
 tag_meteor:'Los planetas del sobre son inciertos. Juega para cobrar y elegir qué comprar.',
 tag_juggle:'Las tres cartas extra duran una ronda. Juega para conservar la tienda.',
 tag_standard:'Juega para cobrar y ver la tienda. El salto solo da un sobre de cartas.',
 tag_charm:'Juega para cobrar y ver la tienda. El contenido del sobre de tarot es incierto.'
};

/** Tags whose effect requires a future shop or subsequent skip; unusable when skipping Ante 8 Big Blind under an Ante 8 goal. */
const ANTE8_BIG_NO_SHOP_TAGS:ReadonlySet<TagId>=new Set([
 'tag_voucher','tag_coupon','tag_d_six','tag_uncommon','tag_rare',
 'tag_foil','tag_holo','tag_polychrome','tag_negative','tag_double'
]);

/** Speed and Garbage keep their automatic play fallback when observed counters do not beat playing. */
export const AUTO_PLAY_BLIND_TAGS:ReadonlySet<TagId>=new Set(['tag_skip','tag_garbage']);

export function isAutomaticPlayTag(tagId:string|null):boolean {
 const definition=tagId?tagDefinition(tagId):undefined;
 return definition!==undefined&&AUTO_PLAY_BLIND_TAGS.has(definition.id);
}

/** Observed counter-based immediate payout for Handy, Garbage and Speed tags. Never invents unknown counters. */
export function immediateMoneyTagIncome(state:GameStateV02,tagId:string|null):{dollars:number;label:string;counterNote:string}|null {
 if(tagId==='tag_handy'){
  const hands=value(state.skipTagTotals?.handsPlayed);
  if(hands===null||hands<=0)return null;
  return {dollars:hands,label:'Etiqueta manual',counterNote:`${hands} manos jugadas registradas`};
 }
 if(tagId==='tag_garbage'){
  const discards=value(state.skipTagTotals?.unusedDiscards);
  if(discards===null||discards<=0)return null;
  return {dollars:discards,label:'Etiqueta de basura',counterNote:`${discards} descartes sin usar registrados`};
 }
 if(tagId==='tag_skip'){
  const skips=value(value(state.observed.jokerContext)?.blindsSkipped);
  if(skips===null)return null;
  const total=skips+1;
  return {dollars:5*total,label:'Etiqueta veloz',counterNote:`${total} saltos incluidos este`};
 }
 return null;
}

export interface ConfiguredSkipTagDecision {
 skip:boolean;
 preferred?:'play'|'skip'|null;
 status?:'conditional'|'tradeoff';
 reason:string;
 bossEstimate?:BlindSurvivalEstimate;
}

const value=<T>(fact:Fact<T>|undefined):T|null=>fact?.status==='known'?fact.value:null;
const play=(reason:string):ConfiguredSkipTagDecision=>({skip:false,preferred:'play',status:'conditional',reason});
const skip=(reason:string):ConfiguredSkipTagDecision=>({skip:true,preferred:'skip',status:'conditional',reason});
const tradeoff=(reason:string):ConfiguredSkipTagDecision=>({skip:false,preferred:null,status:'tradeoff',reason});
const early=(blind:BlindInfo)=>blind.ante===1||blind.ante===2&&blind.kind==='small';
const timingUnknown='Registra el ante y la ciega para saber si la etiqueta está en su ventana de salto.';

function decideDouble(state:GameStateV02,blind:BlindInfo|null,evaluate?:EvaluateBlindSurvival):ConfiguredSkipTagDecision {
 // Only plan around a reward already visible on the upcoming Big Blind; never presume a future roll.
 const upcoming=blind?.kind==='small'&&blind.ante<8?state.blindTags?.find(tag=>tag.ante===blind.ante&&tag.kind==='big'):undefined;
 const nextTag=value(upcoming?.tag);
 if(nextTag==='tag_investment'&&blind&&blind.ante<=2){
  const boss=assessBossScore(state,evaluate);
  if(boss.status==='sufficient'){
   return {
    ...skip(`Duplicar Inversión en la Grande visible aporta $${TAG_EFFECTS.investment.dollars*2} al vencer al jefe, y tu puntuación ya lo cubre.`),
    ...(boss.estimate?{bossEstimate:boss.estimate}:{})
   };
  }
 }
 if(nextTag==='tag_voucher'&&blind&&blind.ante<8){
  const budget=assessSkipBudget(state,'tag_voucher',45);
  if(budget.skip){
   return skip(`Duplicar el Vale visible en la Grande añade dos vales extra. ${budget.reason}`);
  }
 }
 if(value(state.observed.deckId)!=='anaglyph')return play('Double exige otro salto. Conserva el cobro y la tienda.');
 const tags=value(value(state.observed.jokerContext)?.tags);
 if(tags===null)return play('Confirma tus etiquetas dobles antes de decidir si te conviene acumular otra.');
 const doubles=tags.filter(tag=>tag==='tag_double').length;
 if(nextTag==='tag_negative'&&doubles===1&&blind&&blind.ante<8){
  return skip('Pasas a dos Double Tags para la Negativa visible en la siguiente ciega.');
 }
 if(upcoming&&nextTag==='tag_orbital'){
  const orbital=observedOrbitalHand(state,upcoming);
  if(orbital&&inferPrimaryHand(state)===orbital)return skip(`Otra etiqueta doble añade tres niveles de ${HAND_NAMES[orbital]} con la Orbital visible.`);
 }
 return play('Anaglifo gana una Double al vencer al jefe. Conserva la tienda hasta ver cómo aprovechar otra.');
}

/** User policy. Explicit tag rules apply structural guards (such as Ante 8 Big Blind
 * having no shop before the final boss) and reuse boss/budget projections where relevant. */
export function decideConfiguredSkipTag(state:GameStateV02,blind:BlindInfo|null,tagId:string|null,evaluate?:EvaluateBlindSurvival):ConfiguredSkipTagDecision|null {
 if(!tagId||blind?.kind==='boss')return null;
 const tag=tagDefinition(tagId);
 if(!tag)return null;
 if(blind?.ante===8&&blind.kind==='big'&&ANTE8_BIG_NO_SHOP_TAGS.has(tag.id)){
  return play('En la Ciega grande del ante 8 no hay otra tienda antes del jefe final. Juega esta ciega.');
 }
 if(tag.id==='tag_handy'&&immediateMoneyTagIncome(state,'tag_handy')!==null){
  // Defer to contextual cashflow comparison in guideBlindChoice when handsPlayed is observed.
  return null;
 }
 const fixed=Object.hasOwn(fixedPlayReasons,tag.id)?fixedPlayReasons[tag.id]:undefined;
 if(fixed)return play(fixed);

 switch(tag.id){
  case 'tag_coupon': {
   if(!blind)return play(timingUnknown);
   if(blind.ante>2)return play('El Cupón se reserva para los antes 1 y 2. Juega para conservar esta tienda.');
   if(blind.ante===1&&blind.kind==='small')return skip('El Cupón hace gratis las cartas y los sobres iniciales de la próxima tienda.');
   const boss=assessBossScore(state,evaluate,blind.kind==='big'?{minWinRate:0.80}:undefined);
   if(boss.status==='sufficient'){
    return {
     ...skip(blind.kind==='big'
      ?'Tu puntuación cubre al jefe; el Cupón hará gratis las cartas y sobres iniciales de la siguiente tienda.'
      :'Tu puntuación cubre al jefe del ante 2; saltar lleva el Cupón a la tienda tras la Ciega grande.'),
     ...(boss.estimate?{bossEstimate:boss.estimate}:{})
    };
   }
   if(boss.status==='insufficient'){
    return {
     ...play(blind.kind==='big'
      ?'Te falta puntuación para el jefe y el Cupón solo llegaría después de vencerlo. Juega para reforzarte en esta tienda.'
      :'Te falta puntuación para el jefe del ante 2. Juega para conservar esta tienda intermedia.'),
     ...(boss.estimate?{bossEstimate:boss.estimate}:{})
    };
   }
   return {
    ...tradeoff(blind.kind==='big'
     ?'El Cupón llega tras el jefe. Registra el jefe para comprobar si puedes saltarla.'
     :'El Cupón deja cartas y sobres gratis. Registra el jefe para valorar si saltarla.'),
    ...(boss.estimate?{bossEstimate:boss.estimate}:{})
   };
  }
  case 'tag_buffoon':
   if(!blind)return play(timingUnknown);
   return early(blind)?skip('El Mega Bufón ofrece jokers para reforzarte antes de la siguiente ciega.')
    :play('Ya pasó la Pequeña del ante 2. Conserva el cobro y busca jokers en la tienda.');
  case 'tag_top_up':
   if(!blind)return play(timingUnknown);
   return early(blind)?skip('Top-up puede dar hasta dos jokers comunes antes de la siguiente ciega.')
    :play('Ya pasó la Pequeña del ante 2. Juega para cobrar y visitar la tienda.');
  case 'tag_uncommon':
   if(!blind)return play(timingUnknown);
   return blind.ante===1&&blind.kind==='small'?skip('Un joker inusual gratis en la próxima tienda puede arrancar tu partida.')
    :play('Solo se salta por Uncommon en la Pequeña del ante 1. Conserva esta tienda.');
  case 'tag_investment': {
   if(!blind)return play(timingUnknown);
   if(blind.ante>2)return play('La ventana de Inversión termina en el ante 2. Conserva esta tienda.');
   const boss=assessBossScore(state,evaluate);
   if(boss.status==='unknown'){
    return {
     ...tradeoff(`Inversión da $${TAG_EFFECTS.investment.dollars} al vencer al jefe. Registra el jefe para confirmar si tu equipo ya lo cubre.`),
     ...(boss.estimate?{bossEstimate:boss.estimate}:{})
    };
   }
   const decision=boss.status==='sufficient'
    ?skip(`Tu puntuación alcanza para el jefe. Si lo vences, cobras $${TAG_EFFECTS.investment.dollars}.`)
    :play(`Tu puntuación queda corta para el jefe. Refuérzate antes de buscar los $${TAG_EFFECTS.investment.dollars}.`);
   return {...decision,...(boss.estimate?{bossEstimate:boss.estimate}:{})};
  }
  case 'tag_holo': {
   if(!blind)return play(timingUnknown);
   if(!early(blind))return play('La ventana de Holográfica termina en la Pequeña del ante 2. Conserva esta tienda.');
   const boss=assessBossScore(state,evaluate);
   if(boss.status==='unknown'){
    const emptyJokers=value(state.observed.jokers)?.length===0;
    return {
     ...play(emptyJokers?'Cobra y busca tu primer comodín en la tienda.':'Aprovecha esta tienda para reforzarte antes del jefe.'),
     ...(boss.estimate?{bossEstimate:boss.estimate}:{})
    };
   }
   if(boss.status==='insufficient'){
    const decision=blind.kind==='big'
     ?play('Te falta puntuación para el jefe y la edición holográfica solo llegaría después de vencerlo. Juega para reforzarte en esta tienda.')
     :skip('Te falta puntuación para el jefe. La edición holográfica aporta +10 multi en la próxima tienda.');
    return {...decision,...(boss.estimate?{bossEstimate:boss.estimate}:{})};
   }
   return {...play('Tu puntuación alcanza para el jefe. Juega para conservar el cobro y la tienda.'),...(boss.estimate?{bossEstimate:boss.estimate}:{})};
  }
  case 'tag_voucher': {
   // POL-05: On Big Blind (last shop before Boss), never skip for a random Voucher if score is already known insufficient for the Boss.
   if(blind?.kind==='big'){
    const boss=assessBossScore(state,evaluate,{minWinRate:0.80});
    if(boss.status==='insufficient'){
     return {
      ...play('Te falta puntuación para el jefe; conserva esta tienda pre-jefe en lugar de saltar por un vale.'),
      ...(boss.estimate?{bossEstimate:boss.estimate}:{})
     };
    }
   }
   return assessSkipBudget(state,tag.id);
  }
  case 'tag_d_six':
   return assessSkipBudget(state,tag.id);
  case 'tag_orbital': {
   const target=observedOrbitalHand(state),primary=inferPrimaryHand(state);
   if(!target)return play('Registra qué mano sube Orbital para comprobar si le sirve a tu mazo.');
   if(!primary)return play('Faltan jugadas o niveles que identifiquen tu mano principal. Conserva la tienda.');
   if(primary===target)return skip(`Orbital sube tres niveles de ${HAND_NAMES[target]}, tu mano principal.`);
   return play(`Orbital sube ${HAND_NAMES[target]}. Tu mano principal es ${HAND_NAMES[primary]}.`);
  }
  case 'tag_boss': {
   const matchup=assessBossMatchup(state,evaluate);
   if(matchup.harmful===true&&blind?.kind==='big'&&blind.ante>=6){
    const bossId=value(value(state.observed.visibleBoss)?.bossId);
    const maneuverableBoss=bossId==='the_eye'||bossId==='the_hook'||bossId==='the_water'||bossId==='the_manacle';
    if(maneuverableBoss){
     const boss=assessBossScore(state,evaluate);
     if(boss.status==='insufficient'&&boss.estimate?.status==='estimated'&&boss.estimate.estimatedPoints<boss.estimate.target*0.45){
      return {
       ...play('Aunque el jefe incomoda, te falta más de la mitad de la meta: conserva la tienda pre-jefe en lugar de gastar el salto en Boss Tag.'),
       bossEstimate:boss.estimate,
      };
     }
    }
   }
   return {skip:matchup.harmful===true,reason:matchup.reason};
  }
  case 'tag_negative': {
   const tags=value(value(state.observed.jokerContext)?.tags);
   if(tags===null)return play('Confirma cuántas Double Tags tienes acumuladas antes de saltar por Negativa.');
   const doubles=tags.filter(tag=>tag==='tag_double').length;
   return doubles>=2?skip(`Tienes ${doubles} Double Tags. Puedes multiplicar la recompensa de Negativa.`)
    :play(`Tienes ${doubles} Double Tags. Negativa requiere al menos dos para recomendar el salto.`);
  }
  case 'tag_double':
   return decideDouble(state,blind,evaluate);
  default:
   return null;
 }
}

/** Previous contextual behavior for the two remaining tags. */
export function assessBlindTag(state:GameStateV02,tagId:string):{reason:string;conditions:string[];preferPlay:boolean}|null {
 const blind=value(state.observed.nextBlind);
 if(state.phase!=='blind_select'||!blind||blind.kind==='boss')return null;
 if(tagId==='tag_ethereal')return {
  reason:'Abre un Sobre Espectral. Valóralo si puedes aprovechar una modificación fuerte del mazo o de la composición antes de la próxima ciega.',
  conditions:['Es una elección entre dos cartas desconocidas; algunas pueden tener costes para el mazo o el saldo.'],preferPlay:false
 };
 if(tagId!=='tag_economy')return null;
 const money=value(state.observed.money);
 const total=money===null?null:Math.min(TAG_EFFECTS.economy.cap,Math.max(0,money));
 if(total===null)return {
  reason:'Economía aporta un ingreso inmediato ligado al saldo. Registra el saldo para compararlo con el cobro de jugar.',
  conditions:['El dinero del salto no abre una tienda.'],preferPlay:false
 };
 if(total===0)return {reason:'Economía aportaría $0 con el saldo registrado.',conditions:[],preferPlay:true};
 return {
  reason:`Economía aportaría $${total} inmediatamente. Compáralo con el cobro al ganar y el valor de pasar por la tienda.`,
  conditions:['La cifra corresponde a una sola copia de la etiqueta.'],preferPlay:false
 };
}

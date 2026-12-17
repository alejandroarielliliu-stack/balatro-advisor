import {blindRequirement} from '../catalog/blinds.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {tagDefinition} from '../catalog/tags.js';
import type {Fact,GameState,GameStateV02,Result,VoucherOffer} from '../state/model.js';
import {createUnknownState,orbitalHandSchema} from '../state/model.js';
import type {PackContext} from '../state/pack-contract.js';
import {validateCurrentState,validateState} from '../state/validation.js';
import {array,boolean,checkJsonValue,enumeration,fact,integer,object,record as recordSchema,text,union} from '../state/schema.js';
import type {Infer,Schema} from '../state/schema.js';
import {counterSpecs} from '../catalog/joker-counters.js';
import {HISTORY_TARGET_KEYS} from '../catalog/history-jokers.js';
import {observationCounterSpecs} from '../state/observations.js';
import type {Trace} from '../rules/core.js';
import {grantBossDefeatTag,pricingTagsForShop,SHOP_ENTRY_RARITY_TAGS,tagsAfterObservedSkip} from '../rules/price-tags.js';
import {D6_TAG,initializeShopRerolls,observedRerollQuote,rerollContextAfterObservation} from '../rules/reroll-quote.js';
import {quoteShopPrice} from '../rules/shop-pricing.js';
import {creditLimit} from '../rules/economic-jokers.js';
import {packDrawsHand} from '../rules/pack-shop.js';
import {HAND_LEVEL_DELTAS} from '../rules/random-jokers.js';
import {stakeDefinition} from '../catalog/stakes.js';
import {recordObservedTopUp,TOP_UP_TAG,topUpLimit} from './record-top-up.js';
import {quoteSkipMoney,recordSkipTagRound} from './skip-money.js';

const refSchema=object({ante:integer(1,8),kind:enumeration('small','big','boss')});
export const progressBlindSchema=object({ante:integer(1,8),kind:enumeration('small','big','boss'),bossId:fact(text()),target:fact(integer(1)),reward:fact(integer(0))});
export type BlindInfo=Infer<typeof progressBlindSchema>;
export type BlindRef=Infer<typeof refSchema>;
const patchFields=['deck','jokers','handBases','outOfScope','resources','jokerContext','money'] as const;
export type ObservedPatch=Partial<Pick<GameState['observed'],typeof patchFields[number]>>;
const patchSchema:Schema<ObservedPatch>={check(v,p,e){
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!patchFields.includes(k as typeof patchFields[number]))){e.push({path:p,code:'invalid_patch',message:'Solo se admiten datos observados de cartas, comodines, bases, vales, recursos, contexto y saldo.'});return false;}
  const draft=createUnknownState('patch-validation','2026-10-16T00:00:00Z');
  draft.observed={...draft.observed,...v};const checked=validateCurrentState(draft);
  if(!checked.ok)e.push(...checked.errors.map(x=>({...x,path:p+x.path.replace('$.observed','')})));
  return checked.ok;
}};
const literalTrue:Schema<true>={check:(v,p,e)=>v===true||(e.push({path:p,code:'confirmation_required',message:'Confirma que el inventario no cambió o transcribe sus datos observados.'}),false)};
export const inventoryGroups=['deck','jokers','handBases','outOfScope','resources','jokerContext'] as const;
export type InventoryGroup=typeof inventoryGroups[number];
const changedGroupsSchema:Schema<InventoryGroup[]>={check(value,path,errors){
 if(!array(enumeration(...inventoryGroups),6).check(value,path,errors))return false;
 const groups=value as InventoryGroup[];
 if(!groups.length||new Set(groups).size!==groups.length){errors.push({path,code:'invalid_groups',message:'Indica al menos un grupo que cambió, sin repetirlo.'});return false;}return true;
}};
export const inventoryConfirmationSchema=union(union(object({unchanged:literalTrue}),object({patch:patchSchema})),
  object({reconcile:object({changedGroups:changedGroupsSchema})}));
export type InventoryConfirmation=Infer<typeof inventoryConfirmationSchema>;
const cycleCommandSchema=union(
  union(object({type:enumeration('locate'),phase:enumeration('blind_select','in_round','shop'),blind:progressBlindSchema},{money:integer()}),
    object({type:enumeration('enter_round')},{blind:progressBlindSchema})),
  union(object({type:enumeration('report_result'),outcome:enumeration('won','lost')},{score:integer(0),handsUsed:integer(0,100),discardsUsed:integer(0,100),discardsRemaining:integer(0,100)}),
    union(object({type:enumeration('collect_cashout'),money:integer()},{nextBlind:progressBlindSchema}),
      union(object({type:enumeration('leave_shop')},{nextBlind:progressBlindSchema}),object({type:enumeration('end_run'),reason:text(2000)})))));
const roundHandsPlayedSchema:Schema<Partial<Record<HandId,number>>>={check(value,path,errors){
 if(!value||typeof value!=='object'||Array.isArray(value)){errors.push({path,code:'object',message:'Indica las manos jugadas en la ronda.'});return false;}
 const validHands=new Set(Object.keys(HAND_BASES));
 let ok=true;
 for(const [k,v] of Object.entries(value)){
  if(!validHands.has(k)){errors.push({path:`${path}.${k}`,code:'invalid_hand',message:'Tipo de mano fuera del catálogo: '+k});ok=false;}
  else if(!integer(0,100).check(v,`${path}.${k}`,errors))ok=false;
 }
 return ok;
}};
const cashoutJokerUpdateSchema=object({instanceId:text(),counters:recordSchema(fact(integer()))},{sellValue:fact(integer(0)),removed:boolean});
const recordCashoutCommandSchema=object({type:enumeration('record_cashout'),amount:integer(0),jokerUpdates:array(cashoutJokerUpdateSchema,100)},
 {money:integer(),nextBlind:progressBlindSchema,handsPlayed:integer(0,100),discardsRemaining:integer(0,100),roundHandsPlayed:roundHandsPlayedSchema});
const recordRerollCommandSchema=object({type:enumeration('record_reroll')},{money:integer(),nextPrice:integer(0)});
const recordSkipCommandSchema=object({type:enumeration('record_skip')},
 {tag:text(),orbitalHand:enumeration(...Object.keys(HAND_BASES) as HandId[]),observedMoneyAfter:integer(),
  topUpJokers:array(object({catalogId:text(),edition:enumeration('base','foil','holographic','polychrome','negative')}),100)});
export type CashoutJokerUpdate=Infer<typeof cashoutJokerUpdateSchema>;
export type RecordCashoutCommand=Infer<typeof recordCashoutCommandSchema>;
export type RecordSkipCommand=Infer<typeof recordSkipCommandSchema>;
export type SkipObservations=Pick<RecordSkipCommand,'observedMoneyAfter'|'topUpJokers'>;
export const runProgressCommandSchema=union(recordSkipCommandSchema,union(recordRerollCommandSchema,union(recordCashoutCommandSchema,union(cycleCommandSchema,union(
 object({type:enumeration('observe_skip_tag'),tag:fact(text())},{blind:object({ante:integer(1,8),kind:enumeration('small','big')}),orbitalHand:orbitalHandSchema}),
 union(object({type:enumeration('observe_tag_queue'),tags:fact(array(text(),100))}),
 object({type:enumeration('skip_blind'),atNextSelection:{check:(v,p,e)=>v===true||(e.push({path:p,code:'confirmation_required',message:'Confirma que resolviste los efectos del salto y estás en la siguiente selección.'}),false)} as Schema<true>},{money:integer(),nextBlind:progressBlindSchema,tags:fact(array(text(),100))})))))));
export type RunProgressCommand=Infer<typeof runProgressCommandSchema>;
export interface ProgressOptions {expectedRevision:number;updatedAt:string;inventory:InventoryConfirmation}
export interface ProgressResult {state:GameStateV02;trace:Trace[];limitations:string[]}
const known=<T>(value:T):Fact<T>=>({status:'known',source:'manual',value});
const unknown=<T>(reason:string):Fact<T>=>({status:'unknown',reason});
const issue=<T>(code:string,message:string,path='$progress'):Result<T>=>({ok:false,errors:[{path,code,message}]});
const sameRef=(a:BlindRef,b:BlindRef)=>a.ante===b.ante&&a.kind===b.kind;
const observedProgressLimitations=['El avance es declarado por el usuario; no verifica las reglas mediante una partida ni calcula efectos de manos omitidas.','El ciclo Small → Big → Boss y el final en ante 8 corresponden al alcance documentado, sin endless ni desafíos; no se infiere compatibilidad del perfil desconocido.'];

/** Read the target of the visible Orbital reward, independent of other blinds. */
export function observedOrbitalHand(state:GameState,blind?:BlindRef):HandId|undefined {
  if(state.schemaVersion!=='0.2'||state.phase!=='blind_select')return undefined;
  const current=state.observed.nextBlind;
  if(current.status!=='known')return undefined;
  const ref=blind??current.value;
  if(ref.ante!==current.value.ante||ref.kind==='boss'||current.value.kind==='boss'||current.value.kind==='big'&&ref.kind==='small')return undefined;
  if(sameRef(ref,current.value)&&(state.phaseData.skipTag.status!=='known'||state.phaseData.skipTag.value!=='tag_orbital'))return undefined;
  const observation=state.blindTags?.find(entry=>sameRef(entry,ref));
  if(observation?.tag.status!=='known'||observation.tag.value!=='tag_orbital')return undefined;
  return observation.orbitalHand?.status==='known'?observation.orbitalHand.value:undefined;
}

/** Cycle order only. No tag effects, boss lottery, payout or scoring is performed. */
export function advanceBlindRef(blind:BlindRef):BlindRef|null {
  if(!Number.isSafeInteger(blind.ante)||blind.ante<1||blind.ante>8)return null;
  if(blind.kind==='small')return {ante:blind.ante,kind:'big'};
  if(blind.kind==='big')return {ante:blind.ante,kind:'boss'};
  return blind.ante<8?{ante:blind.ante+1,kind:'small'}:null;
}
/** An upcoming reference is derived; its unobserved target, reward and new boss stay unknown. */
export function nextBlindAfter(state:GameState,blind:BlindRef):BlindInfo|null {
  const next=advanceBlindRef(blind);if(!next)return null;
  const boss=state.observed.visibleBoss;
  if(next.kind==='boss'&&boss.status==='known'&&sameRef(next,boss.value))return structuredClone(boss.value);
  return {...next,bossId:next.kind==='boss'?unknown('Todavía no se registró este jefe.'):known('none'),target:unknown('Confirma el objetivo de la siguiente ciega.'),reward:unknown('Confirma el premio de la siguiente ciega.')};
}
const dynamicContext=['tags','visibleHands','tarotsUsed','planetsUsed','grosMichelExtinct','consumables','rerollCost','freeRerolls','visibleRerollCost','bossDisabled'] as const;
// These grow through shop/pack decisions, not through a played round by itself.
const shopOnlyCounters=new Set(['red_card','flash']);

function invalidateDynamic(state:GameStateV02,scope:'gap'|'selection'|'round'|'shop'|'shop_entry',limitations:string[]){
  const reason=scope==='gap'?'El tramo anterior no fue registrado. Transcribe el valor actual.':scope==='selection'?'Seleccionar la ciega puede cambiar este dato; no se ejecutaron sus efectos.':scope==='round'?'El resumen de ronda no determina este dato. Transcribe su valor final.':scope==='shop_entry'?'El precio y los usos de renovación de esta nueva tienda no se registraron.':'La salida de tienda puede activar efectos; no se simuló su resultado.';
  if(scope==='gap'){delete state.skipTagTotals;delete state.anteVoucher;}
  const inventory=state.observed.jokers;
  if(inventory.status==='known'){
    const gift=inventory.value.some(j=>j.catalogId==='gift');
    for(const j of inventory.value){
      const keys=new Set([...Object.keys(j.counters),...Object.keys(counterSpecs(j.catalogId)),...(j.catalogId==='green_joker'?['greenMult']:[])]);
      if(j.stickers.status==='known'&&j.stickers.value.includes('perishable'))keys.add('perishTally');
      for(const key of keys){
        if(key==='perishTally'){
          const tally=j.counters[key];
          if(scope==='gap')j.counters[key]=unknown(reason);
          if(scope==='round')j.counters[key]=tally?.status==='known'?known(Math.max(0,tally.value-1)):unknown('Registra cuántas rondas le quedan a este Perecedero.');
          continue;
        }
        const target=HISTORY_TARGET_KEYS[j.catalogId]?.includes(key)||j.catalogId==='todo_list'&&key==='handIndex';
        const selection=['madness','ceremonial'].includes(j.catalogId)||target;
        const boss=state.observed.nextBlind.status==='known'&&state.observed.nextBlind.value.kind==='boss';
        const roundChanges=!shopOnlyCounters.has(j.catalogId)&&!['ceremonial','madness'].includes(j.catalogId)&&(j.catalogId!=='rocket'||boss);
        if(scope==='gap'||scope==='round'&&(roundChanges||key==='extraSell'&&gift)||scope==='selection'&&selection)j.counters[key]=unknown(reason);
      }
      if((scope==='round'||scope==='gap')&&(gift||j.catalogId==='egg'))j.sellValue=unknown('El valor de venta pudo cambiar al terminar la ronda; transcribe el observado.');
    }
  }
  const context=state.observed.jokerContext;
  if(context?.status==='known'){
    const ctx=context.value;
    const renewalFields=['rerollCost','freeRerolls','visibleRerollCost'] as const;
    const fields=scope==='shop_entry'?renewalFields:scope==='shop'?[...renewalFields,...(inventory.status==='known'&&inventory.value.some(j=>j.catalogId==='perkeo')?['consumables' as const]:[])] as const:dynamicContext;
    const preservePriceQueue=scope!=='gap'&&ctx.tags?.status==='known';
    if(preservePriceQueue&&ctx.tags?.status==='known')ctx.tags.value=ctx.tags.value.filter(id=>!(scope==='selection'&&tagDefinition(id)?.trigger==='round_start_bonus')&&!(scope==='round'&&state.observed.nextBlind.status==='known'&&state.observed.nextBlind.value.kind==='boss'&&id==='tag_investment'));
    for(const field of fields)if(ctx[field]&&!(field==='tags'&&preservePriceQueue)&&!(field==='grosMichelExtinct'&&ctx.grosMichelExtinct?.status==='known'&&ctx.grosMichelExtinct.value===true))ctx[field]=unknown(reason) as never;
    if(scope==='round'||scope==='gap')if(ctx.roundHandCounts)for(const key of Object.keys(ctx.roundHandCounts))ctx.roundHandCounts[key]=unknown(reason);
  }
  // A saved debuff boolean cannot express "unknown". Retaining it would apply an old boss to a new blind.
  if(scope!=='shop_entry'&&state.observed.deck.status==='known'&&'cards' in state.observed.deck.value&&state.observed.deck.value.cards.some(c=>c.debuff)){
    state.observed.deck=unknown('El mazo tenía cartas debilitadas por un contexto anterior. Confirma las cartas actuales antes de puntuar.');
    limitations.push('Se invalidó la instantánea de cartas debilitadas; no se supuso que un jefe nuevo las afecta igual.');
  }
  if(inventory.status==='known'&&inventory.value.some(j=>j.catalogId==='turtle_bean')&&(scope==='round'||scope==='gap'))state.observed.resources.handSize=unknown('El tamaño de mano puede cambiar con Turtle Bean; transcribe su valor actual.');
  limitations.push(reason);
}

function applyInventory(state:GameStateV02,inventory:InventoryConfirmation){
  if('unchanged' in inventory)return;
  if('reconcile' in inventory){
    const reason='El usuario indicó que este grupo cambió. Transcribe únicamente sus datos actuales.';
    for(const group of inventory.reconcile.changedGroups){
      if(group==='resources')state.observed.resources={handsPerRound:unknown(reason),discardsPerRound:unknown(reason),handSize:unknown(reason),jokerSlots:unknown(reason)};
      else state.observed[group]=unknown(reason) as never;
    }
    return;
  }
  const reason='No se confirmó que este dato siguiera igual ni se transcribió su valor actual.';
  state.observed.deck=unknown(reason);state.observed.jokers=unknown(reason);state.observed.handBases=unknown(reason);state.observed.outOfScope=unknown(reason);state.observed.jokerContext=unknown(reason);
  state.observed.resources={handsPerRound:unknown(reason),discardsPerRound:unknown(reason),handSize:unknown(reason),jokerSlots:unknown(reason)};
  Object.assign(state.observed,structuredClone(inventory.patch));
}

/** Advances an observed payout without manufacturing a known final balance. */
function enterShopAfterCashout(state:GameStateV02,proposed:BlindInfo|undefined,limitations:string[]):Result<GameStateV02>{
  if(state.phase!=='cashout')return issue('wrong_phase','Solo se puede registrar el cobro tras una ronda ganada.');
  if(state.phaseData.blind.status!=='known')return issue('missing_blind','Falta la ciega superada; corrige el registro antes de avanzar.');
  const successor=nextBlindAfter(state,state.phaseData.blind.value);if(!successor)return issue('finished_run','El objetivo del ante 8 ya terminó; no se inventa una tienda posterior.');
  if(proposed&&!sameRef(proposed,successor))return issue('wrong_blind','La ciega transcrita no coincide con la siguiente posición del ciclo.');
  const totals=recordSkipTagRound(state,state.phaseData.handsPlayed,state.phaseData.discardsRemaining);
  if(!totals.ok)return totals;
  state.observed.nextBlind=known(structuredClone(proposed??successor));
  if(state.phaseData.blind.value.kind==='boss'){
    state.observed.visibleBoss=unknown('El jefe del nuevo ante todavía no se registró.');
  }
  state.observed.shop=unknown('Registra las ofertas de esta nueva tienda; no se reutilizan las anteriores.');
  const pricingTags=pricingTagsForShop(state);
  const rarityTagsSpentOnEntry=pricingTags.some(id=>SHOP_ENTRY_RARITY_TAGS.has(id));
  const tags=state.observed.jokerContext?.status==='known'?state.observed.jokerContext.value.tags:undefined;
  if(tags?.status==='known'){
    if(tags.value.includes(D6_TAG))pricingTags.push(D6_TAG);
    const voucherTagCount=tags.value.filter(id=>id==='tag_voucher').length;
    for(let i=0;i<voucherTagCount;i++)pricingTags.push('tag_voucher');
    tags.value=tags.value.filter(id=>id!=='tag_voucher'&&!SHOP_ENTRY_RARITY_TAGS.has(id));
  }
  if(pricingTags.length){
    state.observed.shop=known({shopId:`shop:${state.runId}:${state.revision+1}`,cardOffers:[],ignoredOtherOffers:['Cartas de tienda pendientes de registrar.'],pricingTags,
      ...(rarityTagsSpentOnEntry?{rarityTagsSpentOnEntry}:{}),
    });
    if(tags?.status==='known')for(const id of ['tag_coupon',D6_TAG])if(pricingTags.includes(id)){
      const index=tags.value.indexOf(id);if(index>=0)tags.value.splice(index,1);
    }
  }
  const next:GameStateV02={...state,phase:'shop',phaseData:{origin:structuredClone(state.phaseData.blind)}};
  invalidateDynamic(next,'shop_entry',limitations);
  return {ok:true,value:next};
}

/** Active voucher cycle Ante for a shop (matches Balatro 1.0.1o-FULL: defeating a Boss immediately advances Ante and rolls a new voucher). */
export function shopVoucherAnte(state:GameState):number|undefined{
  if(state.schemaVersion!=='0.2'||state.phase!=='shop')return undefined;
  if(state.observed.nextBlind.status==='known')return state.observed.nextBlind.value.ante;
  if(state.phaseData.origin.status==='known'){
    const origin=state.phaseData.origin.value;
    return origin.kind==='boss'?Math.min(8,origin.ante+1):origin.ante;
  }
  return undefined;
}

/** Re-applies an observed unbought voucher across shops of the same Ante; invalidated immediately after defeating a Boss Blind. */
function restoreAnteVoucherForShop(state:GameStateV02):void{
  const saved=state.anteVoucher;
  delete state.anteVoucher;
  if(!saved||state.phase!=='shop')return;
  const origin=state.phaseData.origin.status==='known'?state.phaseData.origin.value:undefined;
  if(origin?.kind==='boss')return;
  const voucherAnte=shopVoucherAnte(state);
  if(!voucherAnte||saved.ante!==voucherAnte)return;
  const owned=state.observed.outOfScope.status==='known'?state.observed.outOfScope.value.vouchers:undefined;
  if(owned?.includes(saved.catalogId))return;
  const quoted=quoteShopPrice(state,{kind:'voucher',catalogId:saved.catalogId});
  const price=saved.price.status==='known'&&quoted.price.status==='known'
    ?(saved.price.value===quoted.price.value?structuredClone(saved.price):quoted.price)
    :structuredClone(saved.price);
  const offer:VoucherOffer={offerId:`ante-voucher:${state.runId}:${state.revision}`,catalogId:saved.catalogId,price};
  if(state.observed.shop.status==='known'){
    state.observed.shop.value.voucherOffers=[offer,...(state.observed.shop.value.voucherOffers??[])];
  }else{
    state.observed.shop=known({shopId:`shop:${state.runId}:${state.revision}`,cardOffers:[],voucherOffers:[offer],ignoredOtherOffers:['Cartas de tienda pendientes de registrar.']});
  }
}

/** Records a user's actual progress; never copies a H2/T07b projected state or runs round hooks. */
export function applyRunProgress(input:unknown,commandInput:unknown,options:ProgressOptions):Result<ProgressResult>{
  const loaded=validateState(input);if(!loaded.ok)return loaded;
  if(loaded.value.schemaVersion!=='0.2')return issue('migration_required','Actualiza explícitamente el formato de la partida antes de registrar su avance.');
  const errors=checkJsonValue(commandInput);if(!errors.length)runProgressCommandSchema.check(commandInput,'$command',errors);
  const optionErrors=checkJsonValue(options);if(!optionErrors.length)object({expectedRevision:integer(0),updatedAt:text(),inventory:inventoryConfirmationSchema}).check(options,'$options',optionErrors);
  if(errors.length||optionErrors.length)return {ok:false,errors:[...errors,...optionErrors]};
  const command=structuredClone(commandInput) as RunProgressCommand,state=loaded.value;
  if(options.expectedRevision!==state.revision)return issue('stale_revision','La partida cambió; recarga antes de confirmar el avance.');
  if(command.type==='record_cashout')return recordObservedCashout(state,command,options);
  if(command.type==='record_skip')return recordAutomaticSkip(state,command,options);
  const trace:Trace[]=[],limitations=[...observedProgressLimitations];
  let next:GameStateV02=state;
  const requireBlind=():Result<BlindInfo>=>{
    if(state.observed.nextBlind.status!=='known')return issue('missing_blind','Indica la ciega actual; no se deduce de una tienda de origen desconocido.');
    const errors:import('../state/model.js').Issue[]=[];
    if(!progressBlindSchema.check(state.observed.nextBlind.value,'$.observed.nextBlind.value',errors))return issue('unsupported_progress','El avance solo cubre ciegas de los antes 1 a 8. Conserva el registro para corregirlo o detenerlo.');
    return {ok:true,value:state.observed.nextBlind.value};
  };
  const acceptBlind=(proposed:BlindInfo|undefined,expected:BlindInfo):Result<BlindInfo>=>proposed&&!sameRef(proposed,expected)?issue('wrong_blind','La ciega transcrita no coincide con la siguiente posición del ciclo.'):{ok:true,value:structuredClone(proposed??expected)};
  const tags='tag' in command?[command.tag]:('tags' in command&&command.tags?[command.tags]:[]);
  for(const fact of tags)if(fact.status==='known')for(const id of typeof fact.value==='string'?[fact.value]:fact.value)if(!tagDefinition(id))return issue('unsupported_tag','Etiqueta fuera del catálogo 1.0.1o-FULL: '+id);
  if(command.type==='observe_skip_tag'){
    if(state.phase!=='blind_select')return issue('wrong_phase','La etiqueta visible se registra en la selección de ciega.');
    const blind=requireBlind();if(!blind.ok)return blind;
    if(blind.value.kind==='boss')return issue('illegal_skip','La ciega jefe no se puede saltar.');
    const ref=command.blind??{ante:blind.value.ante,kind:blind.value.kind};
    if(ref.ante!==blind.value.ante||blind.value.kind==='big'&&ref.kind==='small')
      return issue('wrong_blind','Registra la etiqueta de la ciega actual o de la siguiente ciega visible del mismo ante.');
    if(command.orbitalHand&&(command.tag.status!=='known'||command.tag.value!=='tag_orbital'))
      return issue('invalid_orbital_target','Solo la etiqueta orbital tiene una mano objetivo.','$command.orbitalHand');
    const retained=(state.blindTags??[]).filter(entry=>!sameRef(entry,ref));
    state.blindTags=[...retained,{...ref,tag:structuredClone(command.tag),...(command.orbitalHand?{orbitalHand:command.orbitalHand}:{})}];
    if(sameRef(ref,blind.value))state.phaseData.skipTag=command.tag;
  }else if(command.type==='observe_tag_queue'){
    if(state.phase==='finished'||state.phase==='unknown')return issue('wrong_phase','Ubica una partida en curso antes de registrar sus etiquetas.');
    const ctx=state.observed.jokerContext?.status==='known'?state.observed.jokerContext.value:{};
    ctx.tags=command.tags;state.observed.jokerContext=known(ctx);
  }else if(command.type==='skip_blind'){
    if(state.phase!=='blind_select')return issue('wrong_phase','Solo puedes registrar un salto desde la selección de ciega.');
    const current=requireBlind();if(!current.ok)return current;
    if(current.value.kind==='boss')return issue('illegal_skip','La ciega jefe no se puede saltar.');
    const acquiredTags=tagsAfterObservedSkip(state),tag=state.phaseData.skipTag;
    if(tag.status==='known'&&!tagDefinition(tag.value))return issue('unsupported_tag','Registra una etiqueta compatible o declárala desconocida antes del salto.');
    // A Boss Tag or an unobserved reward can replace the visible boss. Never retain it as current.
    if(tag.status==='unknown'||tag.value==='tag_boss')state.observed.visibleBoss=unknown('Confirma el jefe después de los efectos del salto.');
    const successor=nextBlindAfter(state,current.value)!;
    const upcoming=acceptBlind(command.nextBlind,successor);if(!upcoming.ok)return upcoming;
    if(tag.status==='known'&&tag.value==='tag_orbital')state.observed.handBases=unknown('La etiqueta orbital cambia una mano. Transcribe sus bases finales; no se calculó el incremento.');
    state.observed.nextBlind=known(upcoming.value);
    state.observed.shop=unknown('Saltar no abre una tienda; no se reutilizan ofertas.');
    state.observed.money=unknown('Transcribe el saldo observado después de todos los efectos del salto.');
    const ctx=state.observed.jokerContext?.status==='known'?state.observed.jokerContext.value:{};
    state.observed.jokerContext=known(ctx);
    const skipped=ctx.blindsSkipped;
    ctx.blindsSkipped=skipped?.status==='known'?known(skipped.value+1):unknown('No se conoce el total previo de ciegas saltadas.');
    ctx.tags=command.tags??acquiredTags;
    next={...state,phase:'blind_select',phaseData:{skipTag:unknown('Transcribe la etiqueta de la nueva ciega.')}};
    limitations.push('Salto declarado después de resolver sus efectos y volver a selección; no se generaron cartas, sobres, dinero ni duplicados. No equivale a una ronda ganada ni acredita que saltar fuera mejor.');
  }else if(command.type==='locate'){
    if(state.phase!=='unknown')return issue('wrong_phase','Ubicar la partida solo se aplica cuando su fase es desconocida.');
    state.observed.nextBlind=known(command.blind);state.observed.shop=unknown('La tienda actual todavía no se transcribió.');
    if(command.blind.kind==='boss')state.observed.visibleBoss=known(command.blind);
    else if(state.observed.visibleBoss.status==='known'&&state.observed.visibleBoss.value.ante!==command.blind.ante)state.observed.visibleBoss=unknown('El jefe guardado pertenece a otro ante; transcribe el actual.');
    state.observed.money=unknown('Confirma el saldo actual tras el tramo no registrado.');
    invalidateDynamic(state,'gap',limitations);
    if(command.phase==='shop')next={...state,phase:'shop',phaseData:{origin:unknown('No se registró qué ciega originó esta tienda.')}};
    else if(command.phase==='blind_select')next={...state,phase:'blind_select',phaseData:{skipTag:unknown('Etiqueta de salto no registrada.')}};
    else next={...state,phase:'in_round',phaseData:{blind:known({ante:command.blind.ante,kind:command.blind.kind}),handsRemaining:unknown('No se registraron las manos restantes.'),discardsRemaining:unknown('No se registraron los descartes restantes.'),score:unknown('No se registró la puntuación actual.'),heldCardIds:unknown('No se transcribieron las cartas en mano.')}};
  }else if(command.type==='enter_round'){
    if(state.phase!=='blind_select')return issue('wrong_phase','Solo puedes entrar en una ronda desde la selección de ciega.');
    const current=requireBlind();if(!current.ok)return current;const blind=acceptBlind(command.blind,current.value);if(!blind.ok)return blind;
    state.observed.nextBlind=known(blind.value);state.observed.shop=unknown('La tienda anterior ya no está abierta.');
    invalidateDynamic(state,'selection',limitations);
    next={...state,phase:'in_round',phaseData:{blind:known({ante:blind.value.ante,kind:blind.value.kind}),handsRemaining:unknown('Confirma los recursos tras seleccionar la ciega; sus efectos no se simularon.'),discardsRemaining:unknown('Confirma los recursos tras seleccionar la ciega; sus efectos no se simularon.'),score:unknown('Puntuación actual todavía no registrada.'),heldCardIds:unknown('No se transcribieron cartas en mano.')}};
  }else if(command.type==='report_result'){
    if(state.phase!=='in_round')return issue('wrong_phase','Registra el resultado desde una ronda en curso.');
    const blind=requireBlind();if(!blind.ok)return blind;
    state.observed.money=unknown('El saldo pudo cambiar durante la ronda. Se confirmará al cobrar o con una transcripción observada.');
    state.observed.shop=unknown('La siguiente tienda todavía no fue observada.');
    invalidateDynamic(state,'round',limitations);
    if(command.score!==undefined&&command.handsUsed!==undefined&&command.discardsUsed!==undefined&&blind.value.target.status==='known'){
      state.recentRounds=[...(state.recentRounds??[]),{blind:{ante:blind.value.ante,kind:blind.value.kind},target:blind.value.target.value,score:command.score,handsUsed:command.handsUsed,discardsUsed:command.discardsUsed,inventoryRevision:state.revision}].slice(-100);
    }
    const endsRun=command.outcome==='lost'||blind.value.ante===8&&blind.value.kind==='boss';
    if(endsRun||command.outcome==='won'&&blind.value.kind==='boss')delete state.anteVoucher;
    if(endsRun){
      const totals=recordSkipTagRound(state,command.handsUsed,command.discardsRemaining);if(!totals.ok)return totals;
    }
    if(command.outcome==='won'){
      state.observed.lastCleared=known({ante:blind.value.ante,kind:blind.value.kind});
      if(blind.value.kind==='boss')grantBossDefeatTag(state);
      if(endsRun)next={...state,phase:'finished',phaseData:{outcome:'won',reason:known('El usuario confirmó la victoria contra el jefe del ante 8.')}};
      else next={...state,phase:'cashout',phaseData:{blind:known({ante:blind.value.ante,kind:blind.value.kind}),amount:unknown('No se calcula el cobro a partir del resumen; registra el saldo final observado.'),
        ...(command.handsUsed===undefined?{}:{handsPlayed:command.handsUsed}),
        ...(command.discardsRemaining===undefined?{}:{discardsRemaining:command.discardsRemaining})}};
    }else next={...state,phase:'finished',phaseData:{outcome:'lost',reason:known('El usuario confirmó que perdió la ronda. No se concedió premio.')}};
  }else if(command.type==='collect_cashout'){
    const result=enterShopAfterCashout(state,command.nextBlind,limitations);if(!result.ok)return result;next=result.value;
  }else if(command.type==='record_reroll'){
    if(state.phase!=='shop')return issue('wrong_phase','Solo puedes renovar desde la tienda abierta.');
    if(!('unchanged' in options.inventory))return issue('invalid_inventory','Registra los cambios del inventario por separado.');
    const quote=observedRerollQuote(state),money=state.observed.money;
    let finalMoney=command.money;
    if(finalMoney===undefined){
      if(quote===null||money.status!=='known')return issue('unknown_data','Introduce el saldo observado después de renovar.','$command.money');
      finalMoney=money.value-quote;
      if(!Number.isSafeInteger(finalMoney))return issue('numeric_range','El saldo después de renovar supera el rango de enteros seguros.','$command.money');
      if(quote>0&&finalMoney<0){
        const jokers=state.observed.jokers;
        if(jokers.status!=='known')return issue('unknown_data','Introduce el saldo observado después de renovar.','$command.money');
        if(finalMoney < -creditLimit(state))return issue('insufficient_money','Saldo insuficiente para renovar.','$command.money');
      }
    }
    const context=rerollContextAfterObservation(state,command.nextPrice);
    const shop=state.observed.shop.status==='known'?state.observed.shop.value:{shopId:`shop:${state.runId}:${state.revision+1}`};
    const openingRarityTagsSpent='rarityTagsSpentOnEntry' in shop&&shop.rarityTagsSpentOnEntry;
    state.observed.shop=known({
      ...shop,cardOffers:[],ignoredOtherOffers:['Cartas de la renovación pendientes de transcribir.'],
      ...('pricingTags' in shop&&shop.pricingTags?{pricingTags:shop.pricingTags.filter(tag=>tag!=='tag_coupon'&&!(openingRarityTagsSpent&&SHOP_ENTRY_RARITY_TAGS.has(tag)))}:{}),
    });
    state.observed.jokerContext=known(context);
    state.observed.money=known(finalMoney);
    if(state.observed.jokers.status==='known')for(const joker of state.observed.jokers.value)if(joker.catalogId==='flash'){
      const counter=joker.counters.mult,stickers=joker.stickers;
      joker.counters.mult=counter?.status==='known'&&stickers.status==='known'&&!stickers.value.includes('perishable')&&Number.isSafeInteger(counter.value+2)
        ?known(counter.value+2):unknown('Falta el Mult de Flash después de la renovación.');
    }
    trace.push({ruleId:'run.observed.reroll',label:'Renovación confirmada de las ofertas de cartas',values:{spent:quote??'unknown',money:finalMoney,nextPrice:observedRerollQuote(state)??'unknown'}});
  }else if(command.type==='leave_shop'){
    if(state.phase!=='shop')return issue('wrong_phase','Solo puedes salir de una tienda abierta.');
    const upcoming=requireBlind();if(!upcoming.ok)return upcoming;const accepted=acceptBlind(command.nextBlind,upcoming.value);if(!accepted.ok)return accepted;
    const voucherAnte=shopVoucherAnte(state)??accepted.value.ante;
    const owned=state.observed.outOfScope.status==='known'?state.observed.outOfScope.value.vouchers:[];
    const unbought=state.observed.shop.status==='known'
      ?state.observed.shop.value.voucherOffers?.find(offer=>!offer.offerId.startsWith('tag-voucher:')&&!owned.includes(offer.catalogId))
      :undefined;
    if(unbought)state.anteVoucher={ante:voucherAnte,catalogId:unbought.catalogId,price:structuredClone(unbought.price)};
    else delete state.anteVoucher;
    state.observed.nextBlind=known(accepted.value);state.observed.shop=unknown('La tienda se cerró; sus ofertas anteriores no siguen disponibles.');
    invalidateDynamic(state,'shop',limitations);
    next={...state,phase:'blind_select',phaseData:{skipTag:unknown('Etiqueta de salto no registrada.')}};
  }else{
    if(state.phase==='finished')return issue('wrong_phase','La partida ya está finalizada.');
    next={...state,phase:'finished',phaseData:{outcome:'stopped',reason:known(command.reason)}};
    delete next.anteVoucher;
    next.observed.shop=unknown('La partida fue detenida.');
  }
  const skipContext=command.type==='skip_blind'&&next.observed.jokerContext?.status==='known'?structuredClone({blindsSkipped:next.observed.jokerContext.value.blindsSkipped,tags:next.observed.jokerContext.value.tags}):undefined;
  applyInventory(next,options.inventory);
  if(command.type==='leave_shop'&&next.anteVoucher&&next.observed.outOfScope.status==='known'&&next.observed.outOfScope.value.vouchers.includes(next.anteVoucher.catalogId))delete next.anteVoucher;
  if(command.type==='collect_cashout')initializeShopRerolls(next);
  if(command.type==='observe_tag_queue'){
    const ctx=next.observed.jokerContext?.status==='known'?next.observed.jokerContext.value:{};
    ctx.tags=command.tags;next.observed.jokerContext=known(ctx);
  }
  if(command.type==='skip_blind'){
    const ctx=next.observed.jokerContext?.status==='known'?next.observed.jokerContext.value:{};
    Object.assign(ctx,skipContext);next.observed.jokerContext=known(ctx);
  }
  // A patch is an explicit final observation; an "unchanged" declaration cannot undo an Orbital invalidation.
  // The final balance is an observation, not an increment or projected payout.
  if(command.type==='collect_cashout'||(command.type==='locate'||command.type==='skip_blind')&&command.money!==undefined)next.observed.money=known(command.money!);
  // A saved reward belongs to its own selection, never to the preceding blind.
  // This restores observations only; it does not acquire or execute a tag.
  if((command.type==='skip_blind'||command.type==='leave_shop')&&next.phase==='blind_select'&&next.observed.nextBlind.status==='known'){
    const ref=next.observed.nextBlind.value;
    const observed=next.blindTags?.find(entry=>sameRef(entry,ref));
    if(observed)next.phaseData.skipTag=structuredClone(observed.tag);
  }
  next.revision=state.revision+1;next.updatedAt=options.updatedAt;
  if(command.type==='collect_cashout')restoreAnteVoucherForShop(next);
  const validated=validateCurrentState(next);if(!validated.ok)return validated;
  trace.push({ruleId:'run.observed',label:'Avance confirmado por el usuario',values:{command:command.type,from:loaded.value.phase,to:next.phase,revision:next.revision}});
  if(command.type==='collect_cashout')trace.push({ruleId:'run.observed.balance',label:'Saldo final transcrito; no se sumó un cobro estimado',values:{money:command.money}});
  return {ok:true,value:{state:validated.value,trace,limitations}};
}

/** One observed payout, one revision. Internal transitions never persist separately. */
function recordObservedCashout(state:GameStateV02,command:RecordCashoutCommand,options:ProgressOptions):Result<ProgressResult>{
  if(state.phase!=='in_round'&&state.phase!=='cashout')return issue('wrong_phase','Registra el cobro desde una ciega en curso o su pantalla de cobro.');
  const previousMoney=state.observed.money;
  const stake=state.observed.stakeId.status==='known'?stakeDefinition(state.observed.stakeId.value):undefined;
  const inventory=state.observed.jokers;
  const rentMayAffectBalance=stake?.rental===true&&(inventory.status==='unknown'||
    inventory.value.some(j=>j.stickers.status==='unknown'||j.stickers.value.includes('rental')));
  let finalMoney:Fact<number>;
  if(command.money!==undefined)finalMoney=known(command.money);
  else if(rentMayAffectBalance)finalMoney=unknown('Registra el saldo final tras alquiler y cobro.');
  else if(previousMoney.status==='known'){
    const total=previousMoney.value+command.amount;
    if(!Number.isSafeInteger(total))return issue('numeric_range','El saldo registrado más el cobro supera el rango de enteros seguros.','$command.amount');
    // The admitted manual source describes the player's inputs. This is a
    // literal addition to the recorded balance, not evidence of other income
    // or money changes that may have happened during the unrecorded round.
    finalMoney=known(total);
  }else finalMoney=structuredClone(previousMoney);
  const original=state.observed.jokers,seen=new Set<string>();
  for(const [index,update]of command.jokerUpdates.entries()){
    const path=`$command.jokerUpdates[${index}]`;
    if(seen.has(update.instanceId))return issue('duplicate_id','Cada copia de comodín solo se actualiza una vez.',path+'.instanceId');
    seen.add(update.instanceId);
    const joker=original.status==='known'?original.value.find(j=>j.instanceId===update.instanceId):undefined;
    if(!joker)return issue('unknown_reference','La copia de comodín no existe en el inventario registrado.',path+'.instanceId');
    const specs=observationCounterSpecs(joker);
    for(const [key,value]of Object.entries(update.counters)){
      const spec=specs[key];
      if(!spec&&!Object.hasOwn(joker.counters,key))return issue('unsupported_counter','Este contador no pertenece al comodín registrado.',path+'.counters.'+key);
      if(spec&&value.status==='known'&&(value.value<spec.min||spec.max!==undefined&&value.value>spec.max))return issue('out_of_range',spec.label+': valor fuera del rango admitido.',path+'.counters.'+key);
    }
  }
  let next:GameStateV02=state;const limitations=[...observedProgressLimitations],trace:Trace[]=[];
  const advance=(command:RunProgressCommand):Result<ProgressResult>=>applyRunProgress(next,command,{expectedRevision:next.revision,updatedAt:options.updatedAt,inventory:{unchanged:true}});
  if(next.phase==='in_round'){
    const result=advance({type:'report_result',outcome:'won',...(command.handsPlayed===undefined?{}:{handsUsed:command.handsPlayed}),
      ...(command.discardsRemaining===undefined?{}:{discardsRemaining:command.discardsRemaining})});if(!result.ok)return result;
    next=result.value.state;limitations.push(...result.value.limitations);
  }
  if(next.phase==='cashout'){
    next.phaseData.amount=known(command.amount);
    if(command.handsPlayed!==undefined)next.phaseData.handsPlayed=command.handsPlayed;
    if(command.discardsRemaining!==undefined)next.phaseData.discardsRemaining=command.discardsRemaining;
    const result=enterShopAfterCashout(next,command.nextBlind,limitations);if(!result.ok)return result;next=result.value;
  }else{
    if(command.nextBlind)return issue('finished_run','El jefe del ante 8 termina el recorrido; no se registra una siguiente tienda.');
  }
  applyInventory(next,options.inventory);
  // An explicit final balance wins; otherwise use only the recorded baseline
  // captured before round invalidation. An unknown baseline never becomes zero.
  next.observed.money=finalMoney;
  for(const update of command.jokerUpdates){
    const inventory=next.observed.jokers;
    if(inventory.status!=='known')return issue('missing_inventory','Confirma el inventario actual antes de actualizar sus comodines.');
    const index=inventory.value.findIndex(j=>j.instanceId===update.instanceId);
    if(index<0)return issue('unknown_reference','La copia de comodín ya no existe en el inventario final.');
    if(update.removed){inventory.value.splice(index,1);continue;}
    const joker=inventory.value[index]!;
    for(const [key,value]of Object.entries(update.counters))joker.counters[key]=structuredClone(value);
    if(update.sellValue)joker.sellValue=structuredClone(update.sellValue);
  }
  if(command.roundHandsPlayed){
    const entries=Object.entries(command.roundHandsPlayed).filter(([,n])=>typeof n==='number'&&n>0) as Array<[HandId,number]>;
    if(entries.length){
      const ctx=next.observed.jokerContext?.status==='known'?structuredClone(next.observed.jokerContext.value):{};
      const counts:Record<string,Fact<number>>=ctx.handCounts?structuredClone(ctx.handCounts):{};
      for(const [handId,delta] of entries){
        const prev=counts[handId]?.status==='known'?counts[handId].value:0;
        const sum=prev+delta;
        if(!Number.isSafeInteger(sum))return issue('numeric_range','El total de manos jugadas supera el rango admitido.');
        counts[handId]=known(sum);
      }
      ctx.handCounts=counts;
      next.observed.jokerContext=known(ctx);
    }
  }
  if(next.phase==='shop')initializeShopRerolls(next);
  next.revision=state.revision+1;next.updatedAt=options.updatedAt;
  if(next.phase==='shop')restoreAnteVoucherForShop(next);
  const validated=validateCurrentState(next);if(!validated.ok)return validated;
  trace.push({ruleId:'run.observed',label:'Resultado y cobro confirmados por el usuario',values:{command:command.type,from:state.phase,to:next.phase,revision:next.revision}});
  if(command.money!==undefined)trace.push({ruleId:'run.observed.balance',label:'Saldo final transcrito; el cobro no se sumó al saldo anterior',values:{method:'observed_balance',money:command.money,amount:command.amount}});
  else if(previousMoney.status==='known'&&finalMoney.status==='known'){
    trace.push({ruleId:'run.observed.balance',label:'Saldo derivado: saldo previo registrado más el cobro indicado',values:{method:'recorded_balance_plus_amount',balanceBefore:previousMoney.value,amount:command.amount,money:finalMoney.value}});
    limitations.push('El saldo suma literalmente el cobro indicado al saldo previo registrado; no acredita otros ingresos o gastos no transcritos durante la ronda.');
  }else trace.push({ruleId:'run.observed.balance',label:'Saldo previo desconocido; el cobro indicado no permite reconstruir el saldo final',values:{method:'unknown_previous_balance',amount:command.amount}});
  if(command.jokerUpdates.length)trace.push({ruleId:'run.observed.jokers',label:'Cambios de comodines observados por copia después de la ronda',values:{instances:command.jokerUpdates.length}});
  return {ok:true,value:{state:validated.value,trace,limitations:[...new Set(limitations)]}};
}

const FREE_SKIP_PACKS:Readonly<Record<string,string>>={
  tag_standard:'standard-mega',
  tag_charm:'arcana-mega',
  tag_meteor:'celestial-mega',
  tag_buffoon:'buffoon-mega',
  tag_ethereal:'spectral-normal',
};

function upgradeOrbitalHand(state:GameStateV02,hand:HandId,levels:number):boolean{
  if(state.observed.handBases.status!=='known'||levels<=0)return false;
  const bases=state.observed.handBases.value;
  const baseEntry=(id:HandId)=>{const [chips,mult]=HAND_BASES[id];return {status:'known' as const,source:'confirmedPreset' as const,value:{level:1,chips,mult}};};
  if('preset' in bases&&bases.preset!=='all-standard-level1')return false;
  const values='preset' in bases
    ?{high_card:baseEntry('high_card'),pair:baseEntry('pair'),two_pair:baseEntry('two_pair'),three_kind:baseEntry('three_kind'),straight:baseEntry('straight'),flush:baseEntry('flush'),full_house:baseEntry('full_house'),four_kind:baseEntry('four_kind'),straight_flush:baseEntry('straight_flush'),five_kind:baseEntry('five_kind'),flush_house:baseEntry('flush_house'),flush_five:baseEntry('flush_five')}
    :structuredClone(bases.values);
  const selected=values[hand];
  if(!selected||selected.status!=='known')return false;
  const [deltaChips,deltaMult]=HAND_LEVEL_DELTAS[hand];
  const level=selected.value.level+levels;
  const chips=selected.value.chips+levels*deltaChips;
  const mult=selected.value.mult+levels*deltaMult;
  if(!Number.isSafeInteger(level)||!Number.isSafeInteger(chips)||!Number.isSafeInteger(mult))return false;
  values[hand]=known({level,chips,mult});
  state.observed.handBases=known({values});
  return true;
}

/** Direct table skip: advances blind, increments skip counter, queues pending tags and executes immediate rewards. */
function recordAutomaticSkip(state:GameStateV02,command:RecordSkipCommand,options:ProgressOptions):Result<ProgressResult>{
  if(state.phase!=='blind_select')return issue('wrong_phase','Solo puedes saltar desde la selección de ciega.');
  if(!('unchanged' in options.inventory))return issue('invalid_inventory','El salto directo conserva el inventario actual.');
  if(state.observed.nextBlind.status!=='known')return issue('missing_blind','Indica la ciega actual antes de saltar.');
  const blindErrors:import('../state/model.js').Issue[]=[];
  if(!progressBlindSchema.check(state.observed.nextBlind.value,'$.observed.nextBlind.value',blindErrors))
    return issue('unsupported_progress','El avance solo cubre ciegas de los antes 1 a 8.');
  const current=state.observed.nextBlind.value;
  if(current.kind==='boss')return issue('illegal_skip','La ciega jefe no se puede saltar.');
  if(command.orbitalHand&&command.tag!==undefined&&command.tag!=='tag_orbital')
    return issue('invalid_orbital_target','Solo la etiqueta orbital tiene una mano objetivo.','$command.orbitalHand');

  const tagId=command.tag??(state.phaseData.skipTag.status==='known'?state.phaseData.skipTag.value:undefined);
  if(!tagId)return issue('unknown_data','Elige primero la etiqueta de esta ciega para saltar.','$command.tag');
  const definition=tagDefinition(tagId);
  if(!definition)return issue('unsupported_tag','Etiqueta fuera del catálogo 1.0.1o-FULL: '+tagId,'$command.tag');
  if(command.orbitalHand&&tagId!=='tag_orbital')
    return issue('invalid_orbital_target','Solo la etiqueta orbital tiene una mano objetivo.','$command.orbitalHand');
  const moneyQuote=quoteSkipMoney(state,tagId),observedMoney=command.observedMoneyAfter;
  if(moneyQuote.status==='none'&&observedMoney!==undefined)
    return issue('invalid_skip_balance','Este saldo solo corresponde a las etiquetas que pagan de inmediato.','$command.observedMoneyAfter');
  if(moneyQuote.status==='needs_observation'&&observedMoney===undefined)
    return issue('skip_balance_required','Registra el saldo que quedó después de aplicar la etiqueta en Balatro.','$command.observedMoneyAfter');
  if(moneyQuote.status==='out_of_range'&&observedMoney===undefined)
    return issue('numeric_range','El saldo calculado supera el rango de enteros seguros.','$command.observedMoneyAfter');
  if(tagId!==TOP_UP_TAG&&command.topUpJokers!==undefined)
    return issue('invalid_top_up','Solo la etiqueta de recarga registra comodines comunes al saltar.','$command.topUpJokers');
  let topUpCreated:number|undefined;
  if(tagId===TOP_UP_TAG){
    const created=recordObservedTopUp(state,command.topUpJokers,topUpLimit(state));
    if(!created.ok)return created;
    topUpCreated=created.value;
  }

  const orbitalHand=tagId==='tag_orbital'?(command.orbitalHand??observedOrbitalHand(state,current)):undefined;
  const retainedBlindTags=(state.blindTags??[]).filter(entry=>!sameRef(entry,current));
  state.blindTags=[...retainedBlindTags,{
    ante:current.ante,kind:current.kind,tag:known(tagId),
    ...(tagId==='tag_orbital'?{orbitalHand:orbitalHand?known(orbitalHand):unknown('Mano orbital no indicada.')}:{}),
  }];
  state.phaseData.skipTag=known(tagId);

  const ctx=state.observed.jokerContext?.status==='known'?structuredClone(state.observed.jokerContext.value):{};
  const prevSkips=ctx.blindsSkipped?.status==='known'?ctx.blindsSkipped.value:undefined;
  const newSkips=prevSkips!==undefined?prevSkips+1:undefined;
  if(newSkips!==undefined&&!Number.isSafeInteger(newSkips))return issue('numeric_range','El contador de saltos supera el rango admitido.');
  ctx.blindsSkipped=newSkips!==undefined?known(newSkips):unknown('No se conoce el total previo de ciegas saltadas.');

  const prevQueue=ctx.tags?.status==='known'?[...ctx.tags.value]:null;
  let copies=1;
  if(prevQueue!==null){
    if(tagId==='tag_double'){
      ctx.tags={status:'known',source:'confirmedPreset',value:[...prevQueue,'tag_double']};
    }else{
      const doubleCount=prevQueue.filter(id=>id==='tag_double').length;
      const retained=prevQueue.filter(id=>id!=='tag_double');
      copies=1+doubleCount;
      if(definition.trigger!=='immediate'&&definition.trigger!=='new_blind_choice'){
        retained.push(...Array<string>(copies).fill(tagId));
      }
      ctx.tags={status:'known',source:'confirmedPreset',value:retained};
    }
  }

  const immediateGain=observedMoney!==undefined?'unknown':moneyQuote.status==='exact'?moneyQuote.gain:0;
  if(observedMoney!==undefined)state.observed.money=known(observedMoney);
  else if(moneyQuote.status==='exact')state.observed.money=known(moneyQuote.balance);

  if(tagId==='tag_orbital'){
    if(!orbitalHand||!upgradeOrbitalHand(state,orbitalHand,3*copies)){
      state.observed.handBases=unknown('La etiqueta orbital cambió una mano; transcribe sus niveles actuales.');
    }
  }else if(tagId==='tag_boss'){
    state.observed.visibleBoss=unknown('La Etiqueta de jefe renovó al jefe; indica el nuevo jefe visible.');
  }

  const upcoming=nextBlindAfter(state,current)!;
  const deckId=state.observed.deckId.status==='known'?state.observed.deckId.value:'';
  const stakeId=state.observed.stakeId.status==='known'?state.observed.stakeId.value:'';
  const bossId=upcoming.bossId.status==='known'?upcoming.bossId.value:'';
  const required=blindRequirement(upcoming.ante,upcoming.kind,bossId,deckId,stakeId);
  if(required.ok){
    if(upcoming.target.status==='unknown')upcoming.target={status:'known',source:'confirmedPreset',value:required.target};
    if(upcoming.reward.status==='unknown')upcoming.reward={status:'known',source:'confirmedPreset',value:required.reward};
  }
  state.observed.nextBlind=known(upcoming);
  state.observed.shop=unknown('Saltar no abre una tienda; no se reutilizan ofertas.');
  state.observed.jokerContext=known(ctx);

  const packCatalogId=FREE_SKIP_PACKS[tagId];
  const packDefinition=packCatalogId?BOOSTER_CATALOG.find(item=>item.id===packCatalogId):undefined;
  let next:GameStateV02;
  if(packDefinition&&state.observed.jokers.status==='known'){
    const offerId=`skip-pack:${state.revision+1}`;
    const packContext:PackContext={
      offerId,shopId:'blind_select',catalogId:packDefinition.id,paid:0,remainingChoices:packDefinition.choose,
      contents:unknown('El sobre gratuito se abrió; registra las cartas visibles.'),
      selectedEntryIds:[],shopOrigin:unknown('Sobre gratuito otorgado al saltar ciega.'),
      ...(packDrawsHand(packDefinition.family)?{heldCardIds:unknown('Todavía no se registró la mano que mostró el juego al abrir el sobre.')}:{}),
      ...(copies>1?{queuedPackCatalogIds:Array<string>(copies-1).fill(packDefinition.id)}:{}),
    };
    next={...state,phase:'open_pack',phaseData:{packId:known(offerId),returnTo:'blind_select',context:packContext}};
  }else{
    const observedUpcoming=state.blindTags?.find(entry=>sameRef(entry,upcoming));
    next={...state,phase:'blind_select',phaseData:{skipTag:observedUpcoming?structuredClone(observedUpcoming.tag):unknown('Transcribe la etiqueta de la nueva ciega.')}};
  }

  next.revision=state.revision+1;next.updatedAt=options.updatedAt;
  const validated=validateCurrentState(next);if(!validated.ok)return validated;
  const trace:Trace[]=[{
    ruleId:'run.observed.skip',
    label:'Salto directo desde la mesa',
    values:{tag:tagId,copies:prevQueue===null?'unknown':copies,immediateGain,from:current.kind,to:upcoming.kind,blindsSkipped:newSkips??'unknown',
      ...(observedMoney===undefined?{}:{observedMoneyAfter:observedMoney}),
      ...(topUpCreated===undefined?{}:{topUpCreated})},
  }];
  return {ok:true,value:{state:validated.value,trace,limitations:[...observedProgressLimitations]}};
}

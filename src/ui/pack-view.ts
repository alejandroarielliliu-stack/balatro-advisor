import {quoteShopPrice} from '../rules/shop-pricing.js';
import type {Fact,GameState,JokerInstance} from '../state/model.js';
import {UNRESOLVED_STANDARD_STONE} from '../state/pack-contract.js';
import type {PackAction,PackEntry} from '../state/pack-contract.js';
import {applyPackAction,packDrawsHand} from '../rules/pack-shop.js';
import {freshJokerInstance} from '../rules/shop.js';
import {PLANET_HANDS} from '../rules/planet.js';
import {observedHandBases} from '../state/observed-details.js';
import {consumableLabel} from './consumable-labels.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {RANKS} from '../catalog/initial.js';
import type {Card} from '../catalog/initial.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {counterSpecs} from '../catalog/joker-counters.js';
import {immediateConsequences} from '../advisor/consequences.js';
import {renderImmediateConsequences} from './consequences-view.js';
import {jokerArt} from './collection.js';
import {jokerStickerArt} from './joker-sticker-art.js';
import {collectionArt,COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAROT} from './collection-data.js';
import {mountPackComparison} from './pack-choice-view.js';
import {mountArcanaComparison} from './arcana-choice-view.js';
import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import {inventoryCards} from '../state/inventory-changes.js';
import {tarotDefinition,tarotUseDefinition} from '../rules/tarot.js';
import {tarotCardButton,tarotCardLabel,renderTarotOutcome} from './tarot-view.js';
import {evaluateComposition} from '../advisor/composition.js';
import {openPackHandPicker} from './pack-hand-picker.js';
import {openPackCardPicker} from './pack-card-picker.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',cls='')=>{const e=document.createElement(tag);e.textContent=text;e.className=cls;return e;};
const known=<T>(value:T):Fact<T>=>({status:'known',source:'manual',value});
const value=<T>(f:Fact<T>|undefined)=>f?.status==='known'?f.value:undefined;
const hands:Record<string,string>={high_card:'Carta alta',pair:'Pareja',two_pair:'Doble pareja',three_kind:'Trío',straight:'Escalera',flush:'Color',full_house:'Full',four_kind:'Póquer',straight_flush:'Escalera de color',five_kind:'Cinco iguales',flush_house:'Flush House',flush_five:'Flush Five'};
const planets:Record<string,string>=Object.fromEntries([...Object.keys(PLANET_HANDS),'c_black_hole'].map(id=>[id,consumableLabel(id)+(id==='c_black_hole'?' · uso pendiente':'')]));
const editions:[string,string][]=[['base','Base'],['foil','Laminada'],['holographic','Holográfica'],['polychrome','Polícroma']];
const enhancements:[string,string][]=[['none','Sin mejora'],['bonus','Bonificación'],['mult','Mult'],['wild','Comodín'],['glass','Cristal'],['steel','Acero'],['stone','Piedra'],['gold','Oro'],['lucky','Suerte']];
const seals:[string,string][]=[['none','Sin sello'],['red','Rojo'],['blue','Azul'],['gold','Dorado'],['purple','Morado']];
const stickerNames:Record<string,string>={eternal:'Eterna',perishable:'Perecedera',rental:'Alquiler'};
const suitSymbols={S:'♠',H:'♥',D:'♦',C:'♣'};
const cardArt=new Map([...COLLECTION_PLANETS,...COLLECTION_TAROT,...COLLECTION_SPECTRAL].map(item=>[item.id,item]));
const packDrafts=new WeakMap<HTMLElement,{key:string;cards:Map<number,string>;removed:number|null}>();
const arcanaEntry=(entryId:string,catalogId:string):PackEntry=>({entryId,catalogId,kind:tarotUseDefinition(catalogId)?'tarot':'unsupported'});
export function packEntryLabel(entry:PackEntry):string {
 if(entry.kind==='joker')return ALL_JOKER_FACTS[entry.joker.catalogId]?.name??entry.joker.catalogId;
 if(entry.kind==='playing_card')return entry.card.enhancement==='stone'?'Carta de piedra':tarotCardLabel(entry.card);
 if(entry.kind==='unsupported'&&entry.catalogId===UNRESOLVED_STANDARD_STONE)return 'Carta de piedra · rango o palo sin registrar';
 return consumableLabel(entry.catalogId);
}
function playingFace(card:Pick<Card,'enhancement'|'edition'|'seal'>&Partial<Pick<Card,'rank'|'suit'>>):HTMLElement {
 const stone=card.enhancement==='stone';
 const face=el('span',stone?'◆':card.rank,'pack-playing-face');
 face.dataset.enhancement=card.enhancement;
 if(!stone&&card.suit){
  face.classList.toggle('red-suit',card.suit==='H'||card.suit==='D');
  face.append(el('span',suitSymbols[card.suit]));
 }
 if(card.seal!=='none'){
  const mark=el('span','','pack-playing-seal');mark.dataset.seal=card.seal;face.append(mark);
 }
 if(card.edition!=='base')face.dataset.edition=card.edition;
 face.setAttribute('aria-hidden','true');
 return face;
}
function entryArt(entry:PackEntry):HTMLElement {
 if(entry.kind==='joker'){
  const portrait=el('span','','pack-joker-face shop-joker-art'),edition=value(entry.joker.edition);
  if(edition)portrait.dataset.jokerEdition=edition;
  portrait.append(jokerArt(ALL_JOKER_FACTS[entry.joker.catalogId]?.artId??entry.joker.catalogId,packEntryLabel(entry)));
  for(const id of value(entry.joker.stickers)??[]){const sticker=jokerStickerArt(id);if(sticker)portrait.append(sticker);}
  return portrait;
 }
 if(entry.kind==='playing_card')return playingFace(entry.card);
 if(entry.kind==='unsupported'&&entry.catalogId===UNRESOLVED_STANDARD_STONE)
  return playingFace({...entry.stone,enhancement:'stone',edition:entry.stone?.edition??'base',seal:entry.stone?.seal??'none'});
 const illustration=cardArt.get(entry.catalogId);
 return illustration?collectionArt(illustration):el('span','✦','pack-planet-art');
}
/** Render H2's supplied before/after facts; no scoring or level formula here. */
export function renderPackOutcome(before:GameState,after:GameState){
 const changes=immediateConsequences(before,after),host=renderImmediateConsequences(changes),old=observedHandBases(before),current=observedHandBases(after);
 for(const key of Object.keys(current) as (keyof typeof current)[]){const b=value(old[key]),a=value(current[key]);if(b&&a&&(b.level!==a.level||b.chips!==a.chips||b.mult!==a.mult))host.append(el('small',`${hands[key]??key} · nivel ${b.level} → ${a.level} · ${b.chips} × ${b.mult} → ${a.chips} × ${a.mult}`));}
 for(const c of changes.counters){const b=value(c.before??undefined),a=value(c.after??undefined);if(b===undefined||a===undefined)continue;host.append(el('small',`${ALL_JOKER_FACTS[c.catalogId]?.name??c.catalogId} · ${c.key==='x100'?`×${b/100} → ×${a/100}`:`${counterSpecs(c.catalogId)[c.key]?.label??c.key}: ${b} → ${a}`}`));}
 return host;
}
const select=(choices:[string,string][],selected='')=>{const s=el('select');for(const [id,name]of choices){const o=el('option',name);o.value=id;s.append(o);}s.value=selected;return s;};
export interface PackViewOptions {
 state:GameState|null;writable:boolean;dirty:boolean;
 confirm:(action:PackAction)=>string|null;
 recordHand:(cardIds:string[])=>string|null;
 recordContents:(contents:PackEntry[])=>string|null;
 controlsChanged:()=>void;
 onRecommendation:(name:string|null)=>void;
}

function packInventory(state:GameState):HTMLElement{
 const inventory=el('div','','pack-inventory');
 const tray=(name:string,count:number|undefined,limit:number|undefined,items:HTMLElement[])=>{
  const group=el('section','','pack-inventory-tray'),label=el('div','','pack-inventory-label');
  group.setAttribute('aria-label',name);
  label.append(el('strong',name),el('small',(count??'—')+'/'+(limit??'—')));
  const shelf=el('div','','pack-inventory-cards');shelf.append(...items);group.append(label,shelf);return group;
 };
 const jokers=value(state.observed.jokers),context=value(state.observed.jokerContext),consumables=value(context?.consumables);
 inventory.append(
  tray('Comodines',jokers?.length,value(state.observed.resources.jokerSlots),(jokers??[]).map(joker=>entryArt({entryId:joker.instanceId,kind:'joker',joker}))),
  tray('Consumibles',consumables?.length,value(context?.consumableSlots),(consumables??[]).map(item=>{
   const art=cardArt.get(item.catalogId);
   if(!art)return el('span',consumableLabel(item.catalogId),'pack-inventory-unknown');
   const portrait=collectionArt(art,consumableLabel(item.catalogId));
   if(item.edition==='negative')portrait.dataset.edition='negative';
   return portrait;
  })),
 );
 return inventory;
}

/** Observed choices only. Every preview is detached; real actions go through T09b. */
export function renderPackView(host:HTMLElement,options:PackViewOptions){
 host.replaceChildren();host.hidden=true;host.className='pack-panel';
 const state=options.state;if(state?.schemaVersion!=='0.2'||state.phase!=='open_pack'){packDrafts.delete(host);options.onRecommendation(null);return;}
 host.hidden=false;const ctx=state.phaseData.context;
 if(!ctx){options.onRecommendation(null);host.append(el('h2','Sobre abierto'),el('p','Esta copia no tiene el contexto del sobre. Conserva la copia o deshaz el último registro; no se reconstruye su contenido.','notice'));return;}
 const definition=BOOSTER_CATALOG.find(p=>p.id===ctx.catalogId),family=definition?.family;
 const supportsTranscription=family!==undefined;
 const draftKey=JSON.stringify([state.runId,ctx.offerId,ctx.contents]);
 const priorDraft=packDrafts.get(host);
 const draft=priorDraft?.key===draftKey?priorDraft:{key:draftKey,cards:new Map<number,string>(),removed:null};
 packDrafts.set(host,draft);
 const table=el('div','','pack-table');
 if(family)table.dataset.family=family;
 const body=el('div','','pack-body');
 const header=el('header','','pack-table-header'),title=el('h2',definition?.name??ctx.catalogId);
 const remaining=el('p',`${ctx.remainingChoices} ${ctx.remainingChoices===1?'elección restante':'elecciones restantes'}`,'pack-remaining');
 const art=el('span','','booster-art pack-'+ctx.catalogId);art.setAttribute('aria-hidden','true');
 header.append(art,title,remaining);body.append(packInventory(state));table.append(body);host.append(table);
 const error=el('p','','error');error.id='pack-error';error.setAttribute('role','status');
 const request=(action:PackAction)=>{error.textContent=options.confirm(action)??'';};
 const write=(b:HTMLButtonElement,disabled=false)=>{b.type='button';b.dataset.write='';b.dataset.localDisabled=String(disabled||options.dirty);b.disabled=disabled||options.dirty||!options.writable;return b;};
 const probe=(action:PackAction)=>applyPackAction(state,action,{expectedRevision:state.revision,updatedAt:state.updatedAt});
 const skipResult=probe({type:'skip_open_pack'}),skip=write(el('button','Saltar','secondary'),!skipResult.ok);skip.id='pack-skip';skip.setAttribute('aria-label','Saltar lo restante del sobre');skip.onclick=()=>request({type:'skip_open_pack'});
 const toolbar=el('div','','pack-table-actions');toolbar.append(skip);if(!skipResult.ok)table.append(el('small',skipResult.errors.map(e=>e.message).join(' '),'error'));
 const deck=inventoryCards(state),held=value(ctx.heldCardIds);
 const deckById=new Map(deck?.map(card=>[card.instanceId,card]));
 let handTargets:HTMLElement|undefined,editTargetHand:HTMLButtonElement|undefined;
 if(packDrawsHand(family)){
  const hand=el('section','','pack-hand');hand.id='pack-hand-editor';hand.tabIndex=-1;hand.setAttribute('aria-label','Mano del sobre');
  const handSize=value(state.observed.resources.handSize);
  const count=deck&&handSize!==undefined?Math.min(deck.length,handSize):null;
  const locked=held!==undefined&&ctx.selectedEntryIds.length>0;
  const face=locked?el('div','','pack-hand-box'):write(el('button','','pack-hand-box'),!deck);
  const label=el('span','','pack-hand-label'),cards=el('span','','pack-hand-cards');
  label.append(el('strong','Mano del sobre'));
  if(held===undefined)label.append(el('small',deck?'Seleccionar del mazo':'Abre el mazo para registrar tus cartas'));
  else if(!locked)label.append(el('small','Editar','pack-hand-edit'));
  face.append(label);
  if(held?.length){
   for(const id of held){
    const card=deckById.get(id);
    if(!card){cards.append(el('span','?','pack-hand-missing'));continue;}
    const tile=playingFace(card);tile.removeAttribute('aria-hidden');tile.setAttribute('role','img');tile.setAttribute('aria-label',tarotCardLabel(card));tile.dataset.packHeld=id;cards.append(tile);
   }
   face.append(cards);
  }else if(held===undefined){
   face.append(el('span','+','pack-hand-plus'));
  }
  if(face instanceof HTMLButtonElement){
   face.id='pack-hand-open';face.setAttribute('aria-haspopup','dialog');
   const openHand=(trigger:HTMLButtonElement)=>{if(deck)openPackHandPicker({state,selected:held??[],count,trigger,canWrite:()=>trigger.isConnected&&!trigger.disabled,onSave:options.recordHand});};
   face.onclick=()=>openHand(face);
   if(held!==undefined){
    face.setAttribute('aria-label','Editar mano del sobre');
    const edit=write(el('button','Editar','pack-hand-edit'),!deck);
    edit.id='pack-hand-edit-active';edit.setAttribute('aria-label','Editar mano del sobre');edit.setAttribute('aria-haspopup','dialog');
    edit.onclick=()=>openHand(edit);
    editTargetHand=edit;
   }
  }
  handTargets=el('div','','pack-hand-box pack-hand-targets');handTargets.hidden=true;
  handTargets.setAttribute('role','group');handTargets.setAttribute('aria-label','Cartas de la mano del sobre');
  hand.append(face,handTargets);body.append(hand);
 }
 const contents=value(ctx.contents)??[];
 const form=el('form');form.id='pack-content-form';form.noValidate=true;form.hidden=ctx.contents.status==='known'&&draft.removed===null;
 const buildForm=()=>{
  const grid=el('div','','pack-slots'),editors=el('div','','pack-slot-editors');
  grid.setAttribute('role','group');grid.setAttribute('aria-label','Cartas visibles del sobre');
  const readers:(()=>PackEntry)[]=[],buttons:HTMLButtonElement[]=[],rows:HTMLElement[]=[],cardSelects=new Map<number,HTMLSelectElement>();
  const save=write(el('button','Registrar opciones'));save.id='pack-observe';save.type='submit';
  let active=-1;
  const pickSlot=(index:number,focus=false)=>{
   active=index;
   rows.forEach((row,i)=>{row.hidden=i!==index;buttons[i]?.setAttribute('aria-expanded',String(i===index));});
   if(focus)rows[index]?.querySelector<HTMLElement>('input,select')?.focus();
  };
  const openVisualSlotPicker=(index:number,slot:HTMLButtonElement)=>{
   if(family!=='arcana'&&family!=='celestial'&&family!=='spectral')return false;
   if(!host.closest('#blind-pack-scene'))return false;
   const selectControl=cardSelects.get(index);
   if(!selectControl)return false;
   const usedIds=new Set<string>();
   cardSelects.forEach((ctrl,otherIndex)=>{if(otherIndex!==index&&ctrl.value)usedIds.add(ctrl.value);});
   openPackCardPicker({
    family,
    slotNumber:index+1,
    selected:selectControl.value||undefined,
    usedIds,
    canWrite:()=>options.writable&&!options.dirty,
    choose:catalogId=>{
     selectControl.value=catalogId;
     selectControl.dispatchEvent(new Event('change'));
     error.textContent='';
     if(family==='arcana'&&ctx.contents.status==='unknown'&&buttons.every(button=>button.dataset.filled==='true'))
      return options.recordContents(readers.map(read=>read()));
    },
    afterChoose:()=>{
     if(!form.isConnected||form.hidden){
      host.querySelector<HTMLElement>(`[data-pack-inspect="${CSS.escape(readers[index]!().entryId)}"]`)?.focus({preventScroll:true});
      return;
     }
     const nextEmpty=buttons.find((btn,idx)=>idx>index&&btn.dataset.filled==='false')
      ??buttons.find(btn=>btn.dataset.filled==='false');
     (nextEmpty??save).focus({preventScroll:true});
    },
    restoreFocus:()=>slot.focus({preventScroll:true}),
   });
   return true;
  };
  const updateSlot=(index:number,entry:PackEntry|null)=>{
   const button=buttons[index]!,face=button.querySelector('span')!,name=entry?packEntryLabel(entry):'Carta '+(index+1);
   face.replaceChildren(entry?entryArt(entry):el('span','+','pack-slot-plus'));
   button.querySelector('b')!.textContent=name;button.dataset.filled=String(Boolean(entry));
   button.setAttribute('aria-label',entry?'Cambiar carta '+(index+1)+'. '+name:'Registrar carta '+(index+1));
  };
  for(let index=0;index<(definition?.offered??0);index++){
   const old=draft.removed===index?undefined:contents[index],entryId=contents[index]?.entryId??crypto.randomUUID(),row=el('fieldset','','pack-observation-card');
   row.id='pack-slot-editor-'+index;row.hidden=true;row.append(el('legend','Carta '+(index+1)));
   const slot=el('button','','pack-slot');slot.type='button';slot.dataset.packSlot=String(index);slot.setAttribute('aria-controls',row.id);slot.setAttribute('aria-expanded','false');
   slot.append(el('span','','pack-slot-face'),el('b'));
   slot.onclick=()=>{
    if(openVisualSlotPicker(index,slot))return;
    pickSlot(active===index?-1:index,active!==index);
   };
   row.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();pickSlot(-1);slot.focus({preventScroll:true});}};
   rows.push(row);buttons.push(slot);grid.append(slot);updateSlot(index,old??null);
   if(family==='buffoon'){
    const oldJoker=old?.kind==='joker'?old.joker:undefined,instanceId=oldJoker?.instanceId??crypto.randomUUID();
    const search=el('input');search.type='search';search.placeholder='Buscar comodín';search.setAttribute('aria-label','Buscar comodín '+(index+1));
    const choices:[string,string][]=[['','Seleccionar comodín'],...Object.entries(ALL_JOKER_FACTS).map(([id,j]):[string,string]=>[id,j.name])];
    const choice=select(choices,oldJoker?.catalogId??'');choice.dataset.packJokerIndex=String(index);choice.setAttribute('aria-label','Comodín '+(index+1));
    const edition=select([...editions,['negative','Negativa']],value(oldJoker?.edition)??'base');edition.dataset.packEditionIndex=String(index);edition.setAttribute('aria-label','Edición '+(index+1));
    const details=el('details'),fields=el('div','','pack-counter-fields'),stickers=el('fieldset','','pack-sticker-fields');
    const stickerChecks=new Map<string,HTMLInputElement>();
    let stickersEdited=false;
    const selectedStickers=()=>[...stickerChecks].filter(([,input])=>input.checked).map(([id])=>id);
    const setStickerChecks=(ids:readonly string[])=>stickerChecks.forEach((input,id)=>{input.checked=ids.includes(id);});
    stickers.append(el('legend','Pegatinas'));
    for(const [id,label] of Object.entries(stickerNames)){
     const field=el('label'),input=el('input');input.type='checkbox';field.append(input,el('span',label));stickerChecks.set(id,input);stickers.append(field);
    }
    setStickerChecks(value(oldJoker?.stickers)??[]);
    details.append(el('summary','Pegatinas y valores observados'),stickers,fields);
    let current:JokerInstance|undefined,readFields:(()=>JokerInstance)|undefined;
    const refresh=()=>{
     fields.replaceChildren();readFields=undefined;current=undefined;details.hidden=!choice.value;
     if(!choice.value){updateSlot(index,null);return;}
     const original=oldJoker?.catalogId===choice.value&&value(oldJoker.edition)===edition.value?oldJoker:undefined;
     const j=original?structuredClone(original):freshJokerInstance(choice.value,instanceId,edition.value);current=j;
     const sale=el('input');sale.type='number';sale.min='0';sale.step='1';sale.setAttribute('aria-label','Valor de venta '+(index+1));const saleLabel=el('label','Venta ($)');saleLabel.append(sale);fields.append(saleLabel);
     let saleEdited=false;sale.oninput=()=>{saleEdited=true;};
     const drawJoker=()=>{
      const ids=selectedStickers();
      j.stickers=!stickersEdited&&oldJoker&&oldJoker.catalogId===j.catalogId?structuredClone(oldJoker.stickers):known(ids);
      j.sellValue=original&&!stickersEdited?structuredClone(original.sellValue):quoteShopPrice(state,{kind:'joker',catalogId:j.catalogId,edition:edition.value,stickers:value(j.stickers)??['unknown']}).sellValue;
      if(!saleEdited)sale.value=String(value(j.sellValue)??'');
      updateSlot(index,{entryId,kind:'joker',joker:j});
     };
     stickerChecks.forEach((input,id)=>{input.onchange=()=>{
      if(input.checked&&(id==='eternal'||id==='perishable'))stickerChecks.get(id==='eternal'?'perishable':'eternal')!.checked=false;
      stickersEdited=true;drawJoker();
     };});drawJoker();
     const counters=Object.entries(j.counters).map(([key,fact])=>{const input=el('input');input.type='number';input.step='1';input.value=String(value(fact)??'');input.setAttribute('aria-label',key+' '+(index+1));const l=el('label',counterSpecs(j.catalogId)[key]?.label??key);l.append(input);fields.append(l);return {key,input,fact};});
     const readNumber=(input:HTMLInputElement,prior:Fact<number>)=>{if(!input.value.trim())return prior.status==='unknown'?prior:{status:'unknown' as const,reason:'Valor sin transcribir.'};const n=Number(input.value);if(!Number.isSafeInteger(n)||n<0)throw Error('Usa valores enteros no negativos en los datos del comodín.');return known(n);};
     readFields=()=>({...structuredClone(j),sellValue:readNumber(sale,j.sellValue),counters:Object.fromEntries(counters.map(c=>[c.key,readNumber(c.input,c.fact)]))});
    };
    search.oninput=()=>{const selected=choice.value,term=search.value.toLocaleLowerCase();choice.replaceChildren();for(const [id,name]of choices)if(!id||id===selected||id.toLocaleLowerCase().includes(term)||name.toLocaleLowerCase().includes(term)){const o=el('option',name);o.value=id;choice.append(o);}choice.value=selected;};
    choice.onchange=()=>{stickersEdited=false;setStickerChecks(choice.value===oldJoker?.catalogId?value(oldJoker?.stickers)??[]:[]);refresh();};
    edition.onchange=refresh;refresh();row.append(search,choice,edition,details);
    readers.push(()=>{if(!current||!readFields)throw Error('Selecciona el comodín de la carta '+(index+1)+'.');return {entryId,kind:'joker',joker:readFields()};});
   }else if(family==='standard'){
    const oldCard=old?.kind==='playing_card'?old.card:undefined,stone=old?.kind==='unsupported'&&old.catalogId===UNRESOLVED_STANDARD_STONE,visibleStone=stone?old.stone:undefined;
    const rank=select([['','Sin registrar'],...RANKS.map((rank):[string,string]=>[rank,rank])],oldCard?.rank??visibleStone?.rank);
    const suit=select([['','Sin registrar'],['S','♠ Picas'],['H','♥ Corazones'],['D','♦ Diamantes'],['C','♣ Tréboles']],oldCard?.suit??visibleStone?.suit);
    const edition=select(editions,oldCard?.edition??visibleStone?.edition??'base'),enhancement=select(enhancements,oldCard?.enhancement??(stone?'stone':'none')),seal=select(seals,oldCard?.seal??visibleStone?.seal??'none');
    const fields=el('div','','pack-card-fields'),note=el('small','Puedes registrar la Piedra con los datos visibles. Para añadirla al mazo, confirma su rango y su palo.','muted');
    const cardId=oldCard?.instanceId??'pack-card-'+crypto.randomUUID();
    const read=():PackEntry|null=>{
     if(!rank.value||!suit.value)return enhancement.value==='stone'?{entryId,kind:'unsupported',catalogId:UNRESOLVED_STANDARD_STONE,stone:{
      edition:edition.value,seal:seal.value,...(rank.value?{rank:rank.value as Card['rank']}:{}),...(suit.value?{suit:suit.value as Card['suit']}:{})
     }}:null;
     return {entryId,kind:'playing_card',card:{instanceId:cardId,rank:rank.value as Card['rank'],suit:suit.value as Card['suit'],edition:edition.value,enhancement:enhancement.value,seal:seal.value,extraChips:oldCard?.extraChips??0}};
    };
    const changed=()=>{note.hidden=enhancement.value!=='stone'||Boolean(rank.value&&suit.value);updateSlot(index,read());};
    for(const [label,control] of [['Rango',rank],['Palo',suit],['Mejora',enhancement],['Edición',edition],['Sello',seal]] as const){
     const field=el('label',label);field.append(control);fields.append(field);control.onchange=changed;
    }
    changed();row.append(fields,note);
    readers.push(()=>{const entry=read();if(!entry)throw Error('Registra el rango y el palo de la carta '+(index+1)+'.');return entry;});
   }else if(packDrawsHand(family)){
    const spectral=family==='spectral';
    const choices:[string,string][]=spectral?COLLECTION_SPECTRAL.map(item=>[item.id,item.name])
     :Object.entries(CONSUMABLE_KINDS).filter(([id,kind])=>kind==='tarot'&&id!=='c_locked').map(([id])=>[id,consumableLabel(id)+(tarotUseDefinition(id)?'':' · uso pendiente')]);
    if(!spectral)choices.push(['c_soul',consumableLabel('c_soul')+' · uso pendiente']);
    const previous=old?.kind==='spectral'||old?.kind==='tarot'||old?.kind==='unsupported'?old.catalogId:'';
    const choice=select([['','Seleccionar carta'],...choices],draft.cards.get(index)??previous);
    cardSelects.set(index,choice);
    if(spectral)choice.dataset.packSpectralIndex=String(index);else choice.dataset.packTarotIndex=String(index);
    choice.setAttribute('aria-label',(spectral?'Espectral ':'Tarot ')+(index+1));row.append(choice);
    const read=():PackEntry|null=>choice.value?(spectral?{entryId,kind:'spectral',catalogId:choice.value}:arcanaEntry(entryId,choice.value)):null;
    choice.onchange=()=>{draft.cards.set(index,choice.value);updateSlot(index,read());};updateSlot(index,read());
    readers.push(()=>{const entry=read();if(!entry)throw Error('Selecciona la carta '+(index+1)+'.');return entry;});
   }else{
    const previousPlanet=old?.kind==='planet'||old?.kind==='unsupported'?old.catalogId:'';
    const choice=select([['','Seleccionar carta'],...Object.entries(planets)],draft.cards.get(index)??previousPlanet);
    cardSelects.set(index,choice);
    choice.dataset.packPlanetIndex=String(index);choice.setAttribute('aria-label','Planeta '+(index+1));row.append(choice);
    const read=():PackEntry|null=>choice.value?{entryId,kind:choice.value==='c_black_hole'?'unsupported':'planet',catalogId:choice.value}:null;
    choice.onchange=()=>{draft.cards.set(index,choice.value);updateSlot(index,read());};updateSlot(index,read());
    readers.push(()=>{const entry=read();if(!entry)throw Error('Selecciona la carta '+(index+1)+'.');return entry;});
   }
   editors.append(row);
  }
  form.replaceChildren(grid,editors,save);
  form.onsubmit=e=>{
   e.preventDefault();const entries:PackEntry[]=[];
   for(const [index,read] of readers.entries()){
    try{entries.push(read());}
    catch(err){
     error.textContent=err instanceof Error?err.message:'Revisa las cartas.';
     if(host.closest('#blind-pack-scene')&&cardSelects.has(index))buttons[index]?.focus({preventScroll:true});
     else pickSlot(index,true);
     return;
    }
   }
   request({type:'observe_pack',contents:entries});
  };
  return pickSlot;
 };
 const choices=el('div','','pack-choice-grid'),analysis=el('div','','pack-table-analysis'),guide=el('div','','pack-choice-guide');
 const canEdit=ctx.selectedEntryIds.length===0&&supportsTranscription;
 let preferredEntryId:string|null=null;
 const publishRecommendation=()=>{
  const entry=form.hidden&&!options.dirty?contents.find(item=>item.entryId===preferredEntryId):undefined;
  options.onRecommendation(entry?packEntryLabel(entry):null);
 };
 const rebuildForm=(returnFocus?:HTMLElement)=>{
  const pickSlot=buildForm();
  if(draft.removed!==null){
   const cancel=el('button','Cancelar','secondary');cancel.id='pack-cancel-edit';cancel.type='button';
   cancel.onclick=()=>{
    draft.removed=null;draft.cards.clear();
    form.hidden=true;choices.hidden=analysis.hidden=guide.hidden=false;error.textContent='';
    publishRecommendation();returnFocus?.focus({preventScroll:true});
   };
   form.append(cancel);
   pickSlot(draft.removed,!!returnFocus);
  }
  options.controlsChanged();
 };
 if(canEdit){
  body.append(form);
  choices.hidden=analysis.hidden=guide.hidden=draft.removed!==null;
  if(!form.hidden)rebuildForm();
 }
 if(!supportsTranscription&&ctx.contents.status==='unknown')body.append(el('p','Este tipo de sobre aún no tiene editor de cartas.','notice'));
 if(ctx.contents.status==='known'){
  let closeInspection:(()=>void)|undefined;
  body.onkeydown=event=>{
   if(event.key!=='Escape'||!closeInspection)return;
   event.preventDefault();const trigger=choices.querySelector<HTMLElement>('[data-inspected] [data-pack-inspect]');
   closeInspection();trigger?.focus({preventScroll:true});
  };
  const paintPreference=(card:HTMLElement)=>{
   const highlighted=card.dataset.packEntry===preferredEntryId&&card.dataset.selected!=='true';
   card.toggleAttribute('data-pack-recommended',highlighted);
   const label=card.querySelector<HTMLElement>('.pack-choice-recommended');
   if(label)label.hidden=!highlighted;
  };
  const highlight=(entryId:string|null)=>{
   preferredEntryId=entryId;
   choices.querySelectorAll<HTMLElement>('.pack-choice').forEach(paintPreference);
   publishRecommendation();
  };
  const comparison=family==='buffoon'||family==='celestial'
   ?mountPackComparison(analysis,state,family==='celestial'?{guide,highlight}:undefined):null;
  const arcana=family==='arcana'?mountArcanaComparison(analysis,state,guide):null;
  if(arcana)preferredEntryId=arcana.preferredEntryId;
  if(guide.childElementCount)body.append(guide);
  for(const [index,entry] of contents.entries()){
   const card=el('article','','pack-choice');card.dataset.packEntry=entry.entryId;const selected=ctx.selectedEntryIds.includes(entry.entryId);card.dataset.selected=String(selected);
   const name=packEntryLabel(entry),art=selected?el('div','','pack-choice-art'):el('button','','pack-choice-art');
   art.append(entryArt(entry));card.append(art);
   const info=el('div','','pack-choice-info');info.append(el('h3',name));
   const cardFacts=entry.kind==='playing_card'?entry.card:entry.kind==='unsupported'&&entry.catalogId===UNRESOLVED_STANDARD_STONE?entry.stone:undefined;
   if(cardFacts){
    const tags=[cardFacts.edition!=='base'?editions.find(([id])=>id===cardFacts.edition)?.[1]:null,cardFacts.seal!=='none'?'Sello '+(seals.find(([id])=>id===cardFacts.seal)?.[1]??cardFacts.seal).toLowerCase():null].filter(Boolean);
    if(tags.length)info.append(el('small',tags.join(' · '),'muted'));
   }
   if(entry.kind==='joker'){
    const stickers=value(entry.joker.stickers)?.map(id=>stickerNames[id]??id);
    if(stickers?.length)info.append(el('small',stickers.join(' · '),'muted'));
   }
   if(selected)info.append(el('small','Elegido'));else{
    const actions=el('div','','pack-choice-actions'),details=el('div','','pack-legacy-card-details');
    actions.id='pack-actions-'+index;
    let showTargets:(open:boolean)=>void=()=>{};
    if(entry.kind==='tarot'||entry.kind==='planet'){
     const label=el('small','Sugerida','pack-choice-recommended');label.hidden=true;info.append(label);
    }
    const assessment=el('div','','pack-choice-assessment');comparison?.addEntry(entry.entryId,assessment);info.append(assessment);
    const targetDefinition=entry.kind==='tarot'?tarotDefinition(entry.catalogId):undefined;
    if(targetDefinition){
     const editor=el('details','','pack-target-editor');editor.dataset.packTargetEditor=entry.entryId;editor.setAttribute('name','pack-target-editor');
     const targets=el('div','','tarot-targets'),preview=el('div','','tarot-preview'),button=write(el('button','Usar'));button.dataset.packChoose=entry.entryId;const picked=new Set<string>();
     const max=targetDefinition.maxTargets;
     editor.append(el('summary','Marcar cartas'),el('small',max===1?'Elige 1 carta de la mano del sobre.':`Elige de 1 a ${max} cartas de la mano del sobre.`),targets,preview);details.append(editor);actions.append(button);
     const action=():PackAction=>({type:'choose_pack_item',entryId:entry.entryId,targetCardIds:[...picked]});
     const toggleTarget=(id:string)=>{if(picked.has(id))picked.delete(id);else picked.add(id);refresh();};
     const compactTargets=new Map<string,HTMLButtonElement>();
     const refresh=()=>{targets.replaceChildren();for(const id of held??[]){const card=deckById.get(id);if(!card)continue;const b=tarotCardButton(card);b.dataset.packTarget=entry.entryId+':'+id;b.setAttribute('aria-pressed',String(picked.has(id)));b.onclick=()=>toggleTarget(id);targets.append(b);}
      for(const [id,b] of compactTargets)b.setAttribute('aria-pressed',String(picked.has(id)));
      preview.replaceChildren();const result=probe(action());button.dataset.localDisabled=String(!result.ok||options.dirty);button.disabled=!result.ok||options.dirty||!options.writable;
      if(result.ok){preview.append(renderTarotOutcome(result.value));const before=evaluateComposition(state),after=evaluateComposition(result.value.state);if(before.global.value!==null&&after.global.value!==null){const detail=el('details');detail.append(el('summary','Efecto sobre tu composición'),el('small',`Índice heurístico ${before.global.value.toFixed(1)} → ${after.global.value.toFixed(1)}. No son fichas de una mano.`));preview.append(detail);}}
      else if(picked.size||held===undefined)preview.append(el('small',result.errors.map(e=>e.message).join(' '),'error'));options.controlsChanged();};
     showTargets=open=>{
      if(!handTargets||!held?.length)return;
      compactTargets.clear();handTargets.hidden=!open;handTargets.replaceChildren();
      if(!open)return;
      const label=el('span','','pack-hand-label'),tiles=el('div','','pack-hand-cards');
      label.append(el('strong','Elige en tu mano'));
      if(editTargetHand)label.append(editTargetHand);
      for(const id of held){
       const card=deckById.get(id);if(!card)continue;
       const tile=el('button','','pack-target-card');tile.type='button';tile.dataset.packHandTarget=entry.entryId+':'+id;
       tile.setAttribute('aria-label',tarotCardLabel(card));tile.setAttribute('aria-pressed',String(picked.has(id)));
       tile.append(playingFace(card));
       tile.onclick=()=>{
        if(max===1&&!picked.has(id))picked.clear();
        if(!picked.has(id)&&picked.size>=max)return;
        toggleTarget(id);
       };
       compactTargets.set(id,tile);tiles.append(tile);
      }
      handTargets.append(label,tiles);
     };
     button.onclick=()=>request(action());refresh();
     arcana?.addEntry(entry.entryId,assessment,ids=>{editor.open=true;picked.clear();for(const id of ids)picked.add(id);refresh();});
    }else{
    arcana?.addEntry(entry.entryId,assessment,()=>{});
    const action:PackAction={type:'choose_pack_item',entryId:entry.entryId},result=probe(action),button=write(el('button',family==='arcana'||entry.kind==='planet'||entry.kind==='spectral'?'Usar':'Elegir'),!result.ok);button.dataset.packChoose=entry.entryId;button.onclick=()=>request(action);
    if(result.ok){
     details.append(renderPackOutcome(state,result.value.state));
     if(result.value.moneyChange)details.append(renderTarotOutcome(result.value));
    }else info.append(el('small',entry.kind==='unsupported'&&entry.catalogId===UNRESOLVED_STANDARD_STONE
     ?'Para añadirla al mazo, confirma su rango y su palo.'
     :result.errors.map(e=>e.message).join(' '),'error pack-choice-blocked'));
    actions.append(button);
   }
   if(art instanceof HTMLButtonElement){
    art.type='button';art.dataset.packInspect=entry.entryId;art.setAttribute('aria-label',name);
    art.setAttribute('aria-controls',actions.id);art.setAttribute('aria-expanded','false');
    art.onclick=event=>{
     const opening=!card.hasAttribute('data-inspected');closeInspection?.();
     if(!opening)return;
     card.setAttribute('data-inspected','');art.setAttribute('aria-expanded','true');showTargets(true);
     if(event.detail===0&&host.closest('#blind-pack-scene'))handTargets?.querySelector<HTMLButtonElement>('.pack-target-card')?.focus({preventScroll:true});
     closeInspection=()=>{card.removeAttribute('data-inspected');art.setAttribute('aria-expanded','false');showTargets(false);closeInspection=undefined;};
    };
    if(family==='arcana'&&'catalogId'in entry){
     const edit=write(el('button','✎','pack-choice-edit'));edit.dataset.packEdit=entry.entryId;
     edit.setAttribute('aria-label','Editar '+name);edit.title='Corregir carta registrada';edit.setAttribute('aria-haspopup','dialog');
     edit.onclick=()=>openPackCardPicker({
      family,slotNumber:index+1,selected:entry.catalogId,
      usedIds:new Set(contents.flatMap(other=>other.entryId!==entry.entryId&&'catalogId'in other?[other.catalogId]:[])),
      canWrite:()=>edit.isConnected&&!edit.disabled,
      choose:catalogId=>catalogId===entry.catalogId?null:
       options.recordContents(contents.map((other,position)=>position===index?arcanaEntry(entry.entryId,catalogId):other)),
      restoreFocus:()=>edit.focus({preventScroll:true}),
      afterChoose:()=>{
       const updated=host.querySelector<HTMLButtonElement>(`[data-pack-inspect="${CSS.escape(entry.entryId)}"]`);
       if(updated?.getAttribute('aria-expanded')==='false')updated.click();
       updated?.focus({preventScroll:true});
      },
     });
     actions.append(edit);
    }else if(canEdit){
     const remove=write(el('button','×','pack-choice-remove'));remove.dataset.packRemove=entry.entryId;
     remove.setAttribute('aria-label','Quitar '+name+' del registro del sobre');
     remove.onclick=()=>{
      closeInspection?.();draft.removed=index;draft.cards.delete(index);error.textContent='';
      form.hidden=false;choices.hidden=analysis.hidden=guide.hidden=true;
      publishRecommendation();rebuildForm(art);
     };
     actions.append(remove);
    }
    }
   info.append(details,actions);
   }
   card.append(info);paintPreference(card);choices.append(card);
  }body.append(choices);
 }
 const owned=value(state.observed.jokers)??[];
 if(owned.length){const sale=el('details','','pack-sell-detail');sale.append(el('summary','Vender un comodín'));const choice=select(owned.map(j=>[j.instanceId,(ALL_JOKER_FACTS[j.catalogId]?.name??j.catalogId)+' · $'+(value(j.sellValue)??'?')]),owned[0]!.instanceId);choice.id='pack-sell-joker';choice.setAttribute('aria-label','Comodín que vendiste');const sell=write(el('button','Vendí este comodín','secondary'));sell.id='pack-sell';sell.onclick=()=>request({type:'sell_pack_joker',instanceId:choice.value});sale.append(choice,sell);body.append(sale);}
 const footer=el('footer','','pack-footer');footer.append(header,toolbar);
 table.append(footer,error);if(analysis.childElementCount)body.append(analysis);publishRecommendation();options.controlsChanged();
}

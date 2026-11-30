import {quoteShopPrice} from '../rules/shop-pricing.js';
import type {Fact,GameState,JokerInstance} from '../state/model.js';
import {UNRESOLVED_STANDARD_STONE} from '../state/pack-contract.js';
import type {PackAction,PackEntry} from '../state/pack-contract.js';
import {applyPackAction} from '../rules/pack-shop.js';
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
  const portrait=el('span','','pack-joker-face');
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
export interface PackViewOptions {state:GameState|null;writable:boolean;dirty:boolean;confirm:(action:PackAction)=>string|null;controlsChanged:()=>void}

/** Observed choices only. Every preview is detached; real actions go through T09b. */
export function renderPackView(host:HTMLElement,options:PackViewOptions){
 host.replaceChildren();host.hidden=true;host.className='pack-panel';
 const state=options.state;if(state?.schemaVersion!=='0.2'||state.phase!=='open_pack')return;
 host.hidden=false;const ctx=state.phaseData.context;
 const tableLink=el('a','Mesa','pack-table-link');tableLink.href='#table';
 if(!ctx){host.append(el('h2','Sobre abierto'),el('p','Esta copia no tiene el contexto del sobre. Conserva la copia o deshaz el último registro; no se reconstruye su contenido.','notice'),tableLink);return;}
 const definition=BOOSTER_CATALOG.find(p=>p.id===ctx.catalogId),family=definition?.family;
 const supportsTranscription=family==='buffoon'||family==='celestial'||family==='arcana'||family==='standard';
 const table=el('div','','pack-table');
 const header=el('header','','pack-table-header'),title=el('h2',definition?.name??ctx.catalogId);
 const remaining=el('p',`${ctx.remainingChoices} ${ctx.remainingChoices===1?'elección restante':'elecciones restantes'}`,'pack-remaining');
 const art=el('span','','booster-art pack-'+ctx.catalogId);art.setAttribute('aria-hidden','true');
 header.append(art,title,remaining,tableLink);table.append(header);host.append(table);
 const error=el('p','','error');error.id='pack-error';error.setAttribute('role','status');
 const request=(action:PackAction)=>{error.textContent=options.confirm(action)??'';};
 const write=(b:HTMLButtonElement,disabled=false)=>{b.type='button';b.dataset.write='';b.dataset.localDisabled=String(disabled||options.dirty);b.disabled=disabled||options.dirty||!options.writable;return b;};
 const probe=(action:PackAction)=>applyPackAction(state,action,{expectedRevision:state.revision,updatedAt:state.updatedAt});
 const skipResult=probe({type:'skip_open_pack'}),skip=write(el('button','Omití lo restante','secondary'),!skipResult.ok);skip.id='pack-skip';skip.onclick=()=>request({type:'skip_open_pack'});
 const toolbar=el('div','','pack-table-actions');toolbar.append(skip);if(!skipResult.ok)table.append(el('small',skipResult.errors.map(e=>e.message).join(' '),'error'));
 if(family==='arcana'){
  const hand=el('details','','tarot-hand-editor');hand.id='pack-hand-editor';hand.open=ctx.heldCardIds?.status!=='known';const recorded=value(ctx.heldCardIds);
  hand.append(el('summary',recorded?`Mano del sobre · ${recorded.length} cartas`:'Registrar la mano que robaste'));
  const cards=inventoryCards(state);
  if(!cards)hand.append(el('small','Registra la composición actual del mazo para identificar las cartas que aparecieron.'));
  else if(ctx.selectedEntryIds.length&&recorded)hand.append(el('small','La mano se conserva tras elegir. Para corregirla, deshaz el registro equivocado.'));
  else{
   const picked=new Set(recorded??[]),search=el('input');search.id='pack-hand-search';search.type='search';search.placeholder='Buscar rango, palo o mejora';search.setAttribute('aria-label','Buscar carta en la mano del sobre');
   const grid=el('div','','tarot-card-picker'),count=el('small'),save=write(el('button','Registrar mano del sobre','secondary'));save.id='pack-observe-hand';
   const refresh=()=>{grid.replaceChildren();const term=search.value.trim().toLocaleLowerCase();for(const card of cards){if(term&&!(`${tarotCardLabel(card)} ${card.instanceId}`.toLocaleLowerCase().includes(term)))continue;const button=tarotCardButton(card);button.dataset.packHandCard=card.instanceId;button.setAttribute('aria-pressed',String(picked.has(card.instanceId)));button.onclick=()=>{if(picked.has(card.instanceId))picked.delete(card.instanceId);else picked.add(card.instanceId);refresh();};grid.append(button);}count.textContent=`${picked.size} cartas · selecciona las que aparecieron, de izquierda a derecha`;};
   search.oninput=refresh;save.onclick=()=>request({type:'observe_pack_hand',cardIds:[...picked]});refresh();hand.append(search,count,grid,save);
  }table.append(hand);
 }
 const form=el('form');form.id='pack-content-form';form.noValidate=true;form.hidden=ctx.contents.status==='known';
 const contents=value(ctx.contents)??[];
 const buildForm=()=>{
  const grid=el('div','','pack-slots'),editors=el('div','','pack-slot-editors');
  grid.setAttribute('role','group');grid.setAttribute('aria-label','Cartas visibles del sobre');
  const readers:(()=>PackEntry)[]=[],buttons:HTMLButtonElement[]=[],rows:HTMLElement[]=[];
  const save=write(el('button','Registrar opciones'));save.id='pack-observe';save.type='submit';
  let active=-1;
  const pickSlot=(index:number,focus=false)=>{
   active=index;
   rows.forEach((row,i)=>{row.hidden=i!==index;buttons[i]?.setAttribute('aria-expanded',String(i===index));});
   if(focus)rows[index]?.querySelector<HTMLElement>('input,select')?.focus();
  };
  const updateSlot=(index:number,entry:PackEntry|null)=>{
   const button=buttons[index]!,face=button.querySelector('span')!,name=entry?packEntryLabel(entry):'Carta '+(index+1);
   face.replaceChildren(entry?entryArt(entry):el('span','+','pack-slot-plus'));
   button.querySelector('b')!.textContent=name;button.dataset.filled=String(Boolean(entry));
   button.setAttribute('aria-label',entry?'Cambiar carta '+(index+1)+'. '+name:'Registrar carta '+(index+1));
  };
  for(let index=0;index<(definition?.offered??0);index++){
   const old=contents[index],entryId=old?.entryId??crypto.randomUUID(),row=el('fieldset','','pack-observation-card');
   row.id='pack-slot-editor-'+index;row.hidden=true;row.append(el('legend','Carta '+(index+1)));
   const slot=el('button','','pack-slot');slot.type='button';slot.dataset.packSlot=String(index);slot.setAttribute('aria-controls',row.id);slot.setAttribute('aria-expanded','false');
   slot.append(el('span','','pack-slot-face'),el('b'));slot.onclick=()=>pickSlot(active===index?-1:index,active!==index);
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
   }else if(family==='arcana'){
    const choices=Object.entries(CONSUMABLE_KINDS).filter(([id,kind])=>kind==='tarot'&&id!=='c_locked').map(([id]):[string,string]=>[id,consumableLabel(id)+(tarotUseDefinition(id)?'':' · uso pendiente')]);choices.push(['c_soul',consumableLabel('c_soul')+' · uso pendiente']);
    const choice=select([['','Seleccionar carta'],...choices],old?.kind==='tarot'||old?.kind==='unsupported'?old.catalogId:'');choice.dataset.packTarotIndex=String(index);choice.setAttribute('aria-label','Tarot '+(index+1));row.append(choice);
    const read=():PackEntry|null=>choice.value?{entryId,kind:tarotUseDefinition(choice.value)?'tarot':'unsupported',catalogId:choice.value}:null;
    choice.onchange=()=>updateSlot(index,read());
    readers.push(()=>{const entry=read();if(!entry)throw Error('Selecciona la carta '+(index+1)+'.');return entry;});
   }else{
    const choice=select([['','Seleccionar carta'],...Object.entries(planets)],old?.kind==='planet'||old?.kind==='unsupported'?old.catalogId:'');choice.dataset.packPlanetIndex=String(index);choice.setAttribute('aria-label','Planeta '+(index+1));row.append(choice);
    const read=():PackEntry|null=>choice.value?{entryId,kind:choice.value==='c_black_hole'?'unsupported':'planet',catalogId:choice.value}:null;
    choice.onchange=()=>updateSlot(index,read());
    readers.push(()=>{const entry=read();if(!entry)throw Error('Selecciona la carta '+(index+1)+'.');return entry;});
   }
   editors.append(row);
  }
  form.append(grid,editors,save);
  form.onsubmit=e=>{
   e.preventDefault();const entries:PackEntry[]=[];
   for(const [index,read] of readers.entries()){
    try{entries.push(read());}
    catch(err){error.textContent=err instanceof Error?err.message:'Revisa las cartas.';pickSlot(index,true);return;}
   }
   request({type:'observe_pack',contents:entries});
  };
  return buttons;
 };
 const choices=el('div','','pack-choice-grid'),analysis=el('div','','pack-table-analysis'),guide=el('div','','pack-choice-guide');
 if(ctx.selectedEntryIds.length===0&&supportsTranscription){
  const slots=buildForm();table.append(form);
  if(ctx.contents.status==='known'){
   const edit=el('button','Corregir opciones','secondary');edit.type='button';edit.id='pack-edit-contents';edit.setAttribute('aria-controls',form.id);edit.setAttribute('aria-expanded','false');
   edit.onclick=()=>{
    form.hidden=!form.hidden;choices.hidden=analysis.hidden=guide.hidden=!form.hidden;
    edit.textContent=form.hidden?'Corregir opciones':'Volver a las opciones';edit.setAttribute('aria-expanded',String(!form.hidden));
    if(!form.hidden)slots[0]?.focus({preventScroll:true});options.controlsChanged();
   };
   toolbar.prepend(edit);
  }
 }
 if(!supportsTranscription&&ctx.contents.status==='unknown')table.append(el('p','Este tipo de sobre aún no tiene editor de cartas.','notice'));
 if(ctx.contents.status==='known'){
  let preferredEntryId:string|null=null;
  const paintPreference=(card:HTMLElement)=>{
   const highlighted=card.dataset.packEntry===preferredEntryId&&card.dataset.selected!=='true';
   card.toggleAttribute('data-pack-recommended',highlighted);
   const label=card.querySelector<HTMLElement>('.pack-choice-recommended');
   if(label)label.hidden=!highlighted;
  };
  const highlight=(entryId:string|null)=>{
   preferredEntryId=entryId;
   choices.querySelectorAll<HTMLElement>('.pack-choice').forEach(paintPreference);
  };
  const comparison=family==='buffoon'||family==='celestial'
   ?mountPackComparison(analysis,state,family==='celestial'?{guide,highlight}:undefined):null;
  const arcana=family==='arcana'?mountArcanaComparison(analysis,state,guide):null;
  if(arcana)preferredEntryId=arcana.preferredEntryId;
  if(guide.childElementCount)table.append(guide);
  for(const entry of ctx.contents.value){
   const card=el('article','','pack-choice');card.dataset.packEntry=entry.entryId;const selected=ctx.selectedEntryIds.includes(entry.entryId);card.dataset.selected=String(selected);
   const art=el('div','','pack-choice-art');art.append(entryArt(entry));card.append(art);
   const info=el('div','','pack-choice-info');info.append(el('h3',packEntryLabel(entry)));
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
    if(entry.kind==='tarot'||entry.kind==='planet'){
     const label=el('small','Sugerida','pack-choice-recommended');label.hidden=true;info.append(label);
    }
    const assessment=el('div','','pack-choice-assessment');comparison?.addEntry(entry.entryId,assessment);info.append(assessment);
    if(entry.kind==='tarot'&&tarotDefinition(entry.catalogId)){
     const cards=inventoryCards(state),held=value(ctx.heldCardIds),targets=el('div','','tarot-targets'),preview=el('div','','tarot-preview'),button=write(el('button','Usé esta carta'));button.dataset.packChoose=entry.entryId;const picked=new Set<string>();
     const max=tarotDefinition(entry.catalogId)?.maxTargets;info.append(el('small',max===1?'Elige 1 carta de la mano del sobre.':`Elige de 1 a ${max??'?'} cartas de la mano del sobre.`),targets,preview,button);
     const action=():PackAction=>({type:'choose_pack_item',entryId:entry.entryId,targetCardIds:[...picked]});
     const refresh=()=>{targets.replaceChildren();for(const id of held??[]){const card=cards?.find(c=>c.instanceId===id);if(!card)continue;const b=tarotCardButton(card);b.dataset.packTarget=entry.entryId+':'+id;b.setAttribute('aria-pressed',String(picked.has(id)));b.onclick=()=>{if(picked.has(id))picked.delete(id);else picked.add(id);refresh();};targets.append(b);}preview.replaceChildren();const result=probe(action());button.dataset.localDisabled=String(!result.ok||options.dirty);button.disabled=!result.ok||options.dirty||!options.writable;
      if(result.ok){preview.append(renderTarotOutcome(result.value));const before=evaluateComposition(state),after=evaluateComposition(result.value.state);if(before.global.value!==null&&after.global.value!==null){const detail=el('details');detail.append(el('summary','Efecto sobre tu composición'),el('small',`Índice heurístico ${before.global.value.toFixed(1)} → ${after.global.value.toFixed(1)}. No son fichas de una mano.`));preview.append(detail);}}
      else if(picked.size||held===undefined)preview.append(el('small',result.errors.map(e=>e.message).join(' '),'error'));options.controlsChanged();};
     button.onclick=()=>request(action());refresh();
     arcana?.addEntry(entry.entryId,assessment,ids=>{picked.clear();for(const id of ids)picked.add(id);refresh();});
    }else{
    arcana?.addEntry(entry.entryId,assessment,()=>{});
    const action:PackAction={type:'choose_pack_item',entryId:entry.entryId},result=probe(action),button=write(el('button',entry.kind==='planet'||entry.kind==='tarot'?'Usé esta carta':'Elegí esta carta'),!result.ok);button.dataset.packChoose=entry.entryId;button.onclick=()=>request(action);
    if(result.ok){
     info.append(renderPackOutcome(state,result.value.state));
     if(result.value.moneyChange)info.append(renderTarotOutcome(result.value));
    }else info.append(el('small',entry.kind==='unsupported'&&entry.catalogId===UNRESOLVED_STANDARD_STONE
     ?'Para añadirla al mazo, confirma su rango y su palo.'
     :result.errors.map(e=>e.message).join(' '),'error'));
    info.append(button);
    }
   }
   card.append(info);paintPreference(card);choices.append(card);
  }table.append(choices);
 }
 const owned=value(state.observed.jokers)??[];
 if(owned.length){const sale=el('details');sale.append(el('summary','Vender un comodín'));const choice=select(owned.map(j=>[j.instanceId,(ALL_JOKER_FACTS[j.catalogId]?.name??j.catalogId)+' · $'+(value(j.sellValue)??'?')]),owned[0]!.instanceId);choice.id='pack-sell-joker';choice.setAttribute('aria-label','Comodín que vendiste');const sell=write(el('button','Vendí este comodín','secondary'));sell.id='pack-sell';sell.onclick=()=>request({type:'sell_pack_joker',instanceId:choice.value});sale.append(choice,sell);host.append(sale);}
 table.append(toolbar,error);if(analysis.childElementCount)host.append(analysis);options.controlsChanged();
}

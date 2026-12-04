import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {normalizeSearch} from '../catalog/collection.js';
import type {JokerCollection} from '../catalog/collection.js';
import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import {jokerDefinition} from '../catalog/initial.js';
import {applyTarotAction,tarotDefinition} from '../rules/tarot.js';
import {moneyTarotDefinition} from '../rules/tarot-money.js';
import {inventoryCards} from '../state/inventory-changes.js';
import type {ConsumableOperation} from '../state/inventory-changes.js';
import type {Fact,GameState,JokerInstance} from '../state/model.js';
import {observationCounterSpecs} from '../state/observations.js';
import type {TarotAction} from '../state/tarot-contract.js';
import {engineArt,jokerArt} from './collection.js';
import {COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAROT,collectionArt} from './collection-data.js';
import {consumableLabel} from './consumable-labels.js';
import {tarotCardButton} from './tarot-view.js';

type Binding=Pick<GameState,'runId'|'revision'>;
type OwnedConsumable=Extract<NonNullable<Extract<GameState['observed']['jokerContext'],{status:'known'}>['value']['consumables']>,{status:'known'}>['value'][number];

export interface OwnedJokerPatch {
 edition:'base'|'foil'|'holographic'|'polychrome'|'negative';
 stickers:Array<'eternal'|'perishable'|'rental'>;
 sellValue:number|null;
 counters:Record<string,number|null>;
}

export interface OwnedJokerDialogOptions {
 instanceId:string;
 snapshot():{state:GameState|null;writable:boolean;dirty:boolean};
 updateJoker(instanceId:string,patch:OwnedJokerPatch,binding:Binding):string|null;
 moveJoker(instanceId:string,delta:-1|1,binding:Binding):string|null;
 sellJoker(instanceId:string,binding:Binding):string|null;
 removeJoker(instanceId:string,binding:Binding):string|null;
}

export interface AddOwnedJokerDialogOptions {
 snapshot():{state:GameState|null;writable:boolean;dirty:boolean};
 addJoker(joker:{catalogId:string;edition:'base'|'foil'|'holographic'|'polychrome'|'negative';sellValue:number;stickers:Array<'eternal'|'perishable'|'rental'>},binding:Binding):string|null;
}

export interface OwnedConsumablesDialogOptions {
 initialInstanceId?:string|undefined;
 snapshot():{state:GameState|null;writable:boolean;dirty:boolean};
 changeConsumables(operations:ConsumableOperation[],binding:Binding):string|null;
 sellConsumable(instanceId:string,binding:Binding):string|null;
 useConsumable(instanceId:string,binding:Binding):string|null;
 confirmTarot(action:TarotAction):string|null;
}

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{
 const node=document.createElement(tag);
 node.textContent=text;
 node.className=className;
 return node;
};
const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;
const consumableArtMap=new Map([...COLLECTION_PLANETS,...COLLECTION_SPECTRAL,...COLLECTION_TAROT].map(item=>[item.id,item]));
const editionChoices:ReadonlyArray<readonly ['base'|'foil'|'holographic'|'polychrome'|'negative',string]>=[
 ['base','Base'],
 ['foil','Laminada'],
 ['holographic','Holográfica'],
 ['polychrome','Polícroma'],
 ['negative','Negativa'],
];
const stickerChoices:ReadonlyArray<readonly ['eternal'|'perishable'|'rental',string]>=[
 ['eternal','Eterna'],
 ['perishable','Perecedero'],
 ['rental','Alquiler'],
];
const consumableKindLabels:Readonly<Record<'tarot'|'planet'|'spectral',string>>={
 tarot:'Tarot',
 planet:'Planeta',
 spectral:'Espectral',
};
const sortedJokers=Object.entries(ALL_JOKER_FACTS)
 .map(([id,fact])=>({id,name:fact.name,artId:fact.artId}))
 .sort((a,b)=>a.name.localeCompare(b.name,'es'));
const spanishJokerNames=new Map<string,string>();
let spanishCatalogPromise:Promise<void>|undefined;
function loadSpanishJokerNames():Promise<void> {
 if(spanishCatalogPromise)return spanishCatalogPromise;
 const byArtId=new Map(Object.entries(ALL_JOKER_FACTS).map(([id,fact])=>[fact.artId,id]));
 spanishCatalogPromise=fetch('./web/assets/jokers/catalog.json')
  .then(async res=>{
   if(!res.ok)return;
   const data=await res.json() as JokerCollection;
   for(const item of data.jokers??[]){
    const engineId=byArtId.get(item.id)??item.engineId??item.id;
    if(item.names?.es)spanishJokerNames.set(engineId,item.names.es);
   }
  })
  .catch(()=>{spanishCatalogPromise=undefined;});
 return spanishCatalogPromise;
}
const displayJokerName=(id:string)=>spanishJokerNames.get(id)??ALL_JOKER_FACTS[id]?.name??id;

function modalScale(panelW:number,panelH:number):number {
 const frame=document.getElementById('app-viewport');
 if(!frame)return 1;
 const w=frame.clientWidth,h=frame.clientHeight;
 if(!w||!h)return 1;
 const compact=w<960||h<540||matchMedia('(pointer: coarse)').matches;
 return compact?Math.min((w-20)/(panelW+16),(h-16)/(panelH+14)):Math.min(w/1280,h/600);
}

function attachBackdropDismiss(dialog:HTMLDialogElement,stage:HTMLElement):void {
 let pressedOutside=false;
 const isBackdrop=(target:EventTarget|null)=>target===dialog||target===stage;
 dialog.addEventListener('pointerdown',event=>{pressedOutside=isBackdrop(event.target);});
 dialog.addEventListener('click',event=>{
  if(!isBackdrop(event.target))return;
  if(event.detail>0&&!pressedOutside)return;
  dialog.close();
 });
}

function makeHeader(titleText:string,id:string):HTMLElement {
 const header=el('header','','balatro-sub-header');
 const pointer=el('span','','blind-deck-pointer');
 pointer.setAttribute('aria-hidden','true');
 const tab=el('div','','blind-deck-tab');
 const h1=el('h1',titleText);
 h1.id=id;
 tab.append(h1);
 header.append(pointer,tab);
 return header;
}

/** Interactive Balatro modal to inspect, reorder, edit, sell, or remove an owned Joker. */
export function openOwnedJokerDialog(options:OwnedJokerDialogOptions,trigger?:HTMLElement):void {
 if(document.getElementById('owned-joker-dialog'))return;
 const dialog=el('dialog','','balatro-modal-dialog owned-inventory-dialog');
 dialog.id='owned-joker-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-labelledby','owned-joker-title');

 const stage=el('div','','balatro-modal-stage');
 const panel=el('div','','balatro-modal-panel owned-joker-panel');
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 let errorMessage='';

 const resize=()=>{stage.style.setProperty('--balatro-modal-scale',String(modalScale(600,486)));};

 function render():void {
  const {state,writable,dirty}=options.snapshot();
  const owned=state?value(state.observed.jokers):undefined;
  const index=owned?.findIndex(item=>item.instanceId===options.instanceId)??-1;
  const joker:JokerInstance|undefined=index>=0?owned?.[index]:undefined;
  if(!state||!joker||!owned){dialog.close();return;}

  const canEdit=writable&&!dirty&&state.phase!=='finished';
  const binding={runId:state.runId,revision:state.revision};
  const name=ALL_JOKER_FACTS[joker.catalogId]?.name??joker.catalogId;
  const currentEdition=(value(joker.edition)??'base') as OwnedJokerPatch['edition'];
  const currentStickers=new Set(value(joker.stickers)??[]);
  const currentSell=value(joker.sellValue);
  const eternal=currentStickers.has('eternal');
  const specs=observationCounterSpecs(joker);

  const header=makeHeader(name,'owned-joker-title');
  const body=el('div','','owned-joker-body');

  const left=el('div','','owned-joker-aside');
  const artWrap=el('div','','owned-joker-art-frame');
  artWrap.dataset.jokerEdition=currentEdition;
  artWrap.append(jokerArt(engineArt[joker.catalogId]??'j_joker',name));
  const pos=el('span',`Posición ${index+1} de ${owned.length}`,'owned-joker-pos');

  const orderRow=el('div','','owned-joker-order');
  const moveLeft=el('button','← Mover','balatro-modal-btn tone-slate');
  moveLeft.type='button';moveLeft.id='owned-joker-move-left';
  moveLeft.disabled=!canEdit||index<=0;
  moveLeft.onclick=()=>{
   const problem=options.moveJoker(joker.instanceId,-1,binding);
   errorMessage=problem??'';
   render();
   panel.querySelector<HTMLElement>('#owned-joker-move-left:not(:disabled),#owned-joker-move-right:not(:disabled),#owned-joker-close')?.focus({preventScroll:true});
  };
  const moveRight=el('button','Mover →','balatro-modal-btn tone-slate');
  moveRight.type='button';moveRight.id='owned-joker-move-right';
  moveRight.disabled=!canEdit||index>=owned.length-1;
  moveRight.onclick=()=>{
   const problem=options.moveJoker(joker.instanceId,1,binding);
   errorMessage=problem??'';
   render();
   panel.querySelector<HTMLElement>('#owned-joker-move-right:not(:disabled),#owned-joker-move-left:not(:disabled),#owned-joker-close')?.focus({preventScroll:true});
  };
  orderRow.append(moveLeft,moveRight);
  left.append(artWrap,pos,orderRow);

  const form=el('form','','owned-joker-form');
  const fields=el('div','','owned-joker-fields');

  const edLabel=el('label','');
  edLabel.htmlFor='owned-joker-edition';
  edLabel.append(el('span','Edición'));
  const edSelect=el('select');
  edSelect.id='owned-joker-edition';
  edSelect.disabled=!canEdit;
  for(const [val,labelText] of editionChoices)edSelect.append(new Option(labelText,val));
  edSelect.value=editionChoices.some(([val])=>val===currentEdition)?currentEdition:'base';
  edLabel.append(edSelect);

  const sellLabel=el('label','');
  sellLabel.htmlFor='owned-joker-sell-value';
  sellLabel.append(el('span','Valor de venta ($)'));
  const sellInput=el('input');
  sellInput.id='owned-joker-sell-value';
  sellInput.type='number';sellInput.inputMode='numeric';sellInput.min='0';sellInput.step='1';
  sellInput.disabled=!canEdit;
  sellInput.placeholder='Desconocido';
  sellInput.value=currentSell===undefined?'':String(currentSell);
  sellLabel.append(sellInput);

  fields.append(edLabel,sellLabel);

  const counterInputs=new Map<string,HTMLInputElement>();
  for(const [key,spec] of Object.entries(specs)){
   const cLabel=el('label','');
   const cId='owned-joker-counter-'+key;
   cLabel.htmlFor=cId;
   cLabel.append(el('span',spec.label));
   const cInput=el('input');
   cInput.id=cId;cInput.dataset.ownedCounter=key;
   cInput.type='number';cInput.inputMode='numeric';cInput.step='1';cInput.min=String(spec.min);
   if(spec.max!==undefined)cInput.max=String(spec.max);
   cInput.disabled=!canEdit;
   const existingVal=value(joker.counters[key]);
   cInput.placeholder='Desconocido';
   cInput.value=existingVal===undefined?'':String(existingVal);
   cLabel.append(cInput);
   fields.append(cLabel);
   counterInputs.set(key,cInput);
  }

  const stickersBox=el('fieldset','','owned-joker-stickers');
  stickersBox.append(el('legend','Pegatinas'));
  const stickerInputs=new Map<'eternal'|'perishable'|'rental',HTMLInputElement>();
  for(const [key,labelText] of stickerChoices){
   const sLabel=el('label','','owned-sticker-check');
   const box=el('input');
   box.type='checkbox';box.dataset.ownedSticker=key;
   box.checked=currentStickers.has(key);
   box.disabled=!canEdit;
   sLabel.append(box,el('span',labelText));
   stickersBox.append(sLabel);
   stickerInputs.set(key,box);
  }

  const err=el('p',errorMessage,'balatro-modal-error');
  err.setAttribute('role','alert');

  const actions=el('div','','owned-joker-actions');
  const saveBtn=el('button','Guardar cambios','balatro-modal-btn tone-green');
  saveBtn.type='submit';saveBtn.id='owned-joker-save';saveBtn.disabled=!canEdit;

  const sellBtn=el('button',currentSell===undefined?'Vender':`Vender (+$${currentSell})`,'balatro-modal-btn tone-orange');
  sellBtn.type='button';sellBtn.id='owned-joker-sell';
  sellBtn.disabled=!canEdit||eternal||currentSell===undefined;
  sellBtn.title=eternal?'Un comodín Eterno no se puede vender.':currentSell===undefined?'Guarda primero el valor de venta para venderlo.':'Vender este comodín y sumar su valor al saldo.';
  sellBtn.onclick=()=>{
   const problem=options.sellJoker(joker.instanceId,binding);
   if(problem){errorMessage=problem;render();return;}
   dialog.close();
  };

  const removeBtn=el('button','Quitar','balatro-modal-btn tone-red');
  removeBtn.type='button';removeBtn.id='owned-joker-remove';
  removeBtn.disabled=!canEdit;
  removeBtn.title='Retirar del inventario sin sumar dinero (ej. destruido o agotado).';
  removeBtn.onclick=()=>{
   const problem=options.removeJoker(joker.instanceId,binding);
   if(problem){errorMessage=problem;render();return;}
   dialog.close();
  };

  actions.append(saveBtn,sellBtn,removeBtn);
  form.append(fields,stickersBox,err,actions);

  form.onsubmit=event=>{
   event.preventDefault();
   if(!canEdit)return;
   const rawSell=sellInput.value.trim();
   const parsedSell=rawSell===''?null:Number(rawSell);
   if(parsedSell!==null&&(!Number.isSafeInteger(parsedSell)||parsedSell<0)){
    errorMessage='El valor de venta debe ser un entero de $0 o más.';
    render();return;
   }
   const counters:Record<string,number|null>={};
   for(const [key,input] of counterInputs.entries()){
    const spec=specs[key]!;
    const raw=input.value.trim();
    if(raw===''){counters[key]=null;continue;}
    const n=Number(raw);
    if(!Number.isSafeInteger(n)||n<spec.min||(spec.max!==undefined&&n>spec.max)){
     errorMessage=`${spec.label}: valor fuera del rango admitido.`;
     render();return;
    }
    counters[key]=n;
   }
   const stickers=[...stickerInputs.entries()].filter(([,input])=>input.checked).map(([key])=>key);
   const problem=options.updateJoker(joker.instanceId,{
    edition:edSelect.value as OwnedJokerPatch['edition'],
    stickers,
    sellValue:parsedSell,
    counters,
   },binding);
   if(problem){errorMessage=problem;render();return;}
   errorMessage='';
   render();
   panel.querySelector<HTMLElement>('#owned-joker-close')?.focus({preventScroll:true});
  };

  body.append(left,form);

  const close=el('button','Volver','balatro-modal-back');
  close.type='button';close.id='owned-joker-close';
  close.onclick=()=>dialog.close();

  panel.replaceChildren(header,body,close);
 }

 attachBackdropDismiss(dialog,stage);
 const onRoute=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',onRoute);
 window.addEventListener('resize',resize);
 dialog.addEventListener('close',()=>{
  window.removeEventListener('hashchange',onRoute);
  window.removeEventListener('resize',resize);
  dialog.remove();
  if(trigger?.isConnected)trigger.focus({preventScroll:true});
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();
 dialog.showModal();
 panel.querySelector<HTMLElement>('#owned-joker-close')?.focus({preventScroll:true});
}

/** Modal to manually record an owned Joker (e.g. from Judgement, Riff-Raff, Soul, or sync). */
export function openAddOwnedJokerDialog(options:AddOwnedJokerDialogOptions,trigger?:HTMLElement):void {
 if(document.getElementById('owned-joker-add-dialog'))return;
 const initial=options.snapshot().state;
 if(!initial)return;

 const dialog=el('dialog','','balatro-modal-dialog owned-inventory-dialog');
 dialog.id='owned-joker-add-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-labelledby','owned-joker-add-title');

 const stage=el('div','','balatro-modal-stage');
 const panel=el('div','','balatro-modal-panel owned-joker-add-panel');
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 let query='';
 let selectedId=sortedJokers[0]?.id??'joker';
 let edition:'base'|'foil'|'holographic'|'polychrome'|'negative'='base';
 let sellValue=String(jokerDefinition(selectedId)?.sell??2);
 let errorMessage='';

 const resize=()=>{stage.style.setProperty('--balatro-modal-scale',String(modalScale(620,516)));};

 function render():void {
  const {state,writable,dirty}=options.snapshot();
  if(!state){dialog.close();return;}
  const canEdit=writable&&!dirty&&state.phase!=='finished';
  const binding={runId:state.runId,revision:state.revision};

  const header=makeHeader('Añadir comodín','owned-joker-add-title');
  const body=el('div','','owned-add-body');

  const search=el('input','','owned-add-search');
  search.id='owned-joker-search';
  search.type='search';
  search.placeholder='Buscar entre los 150 comodines…';
  search.setAttribute('aria-label','Buscar comodín para añadir');
  search.value=query;

  const grid=el('div','','owned-add-grid');
  const paintGrid=()=>{
   grid.replaceChildren();
   const q=normalizeSearch(query).trim();
   const matches=sortedJokers.filter(item=>{
    if(!q)return true;
    const esName=spanishJokerNames.get(item.id)??'';
    return normalizeSearch(`${esName} ${item.name} ${item.id}`).includes(q);
   });
   for(const item of matches.slice(0,48)){
    const label=displayJokerName(item.id);
    const card=el('button','','owned-add-choice');
    card.type='button';card.dataset.addJokerId=item.id;
    card.setAttribute('aria-pressed',String(item.id===selectedId));
    const art=el('span','','owned-add-choice-art');
    art.append(jokerArt(item.artId,label));
    card.append(art,el('span',label));
    card.onclick=()=>{
     selectedId=item.id;
     sellValue=String(jokerDefinition(item.id)?.sell??2);
     sellInput.value=sellValue;
     grid.querySelectorAll<HTMLElement>('[data-add-joker-id]').forEach(n=>n.setAttribute('aria-pressed',String(n===card)));
    };
    grid.append(card);
   }
   if(!matches.length)grid.append(el('p','Sin coincidencias.','owned-empty-note'));
  };
  search.oninput=()=>{query=search.value;paintGrid();};
  void loadSpanishJokerNames().then(()=>{if(dialog.open)paintGrid();});

  const controls=el('form','','owned-add-controls');
  const edLabel=el('label','');
  edLabel.htmlFor='owned-add-edition';
  edLabel.append(el('span','Edición'));
  const edSelect=el('select');
  edSelect.id='owned-add-edition';
  for(const [val,labelText] of editionChoices)edSelect.append(new Option(labelText,val));
  edSelect.value=edition;
  edSelect.onchange=()=>{edition=edSelect.value as typeof edition;};
  edLabel.append(edSelect);

  const sellLabel=el('label','');
  sellLabel.htmlFor='owned-add-sell';
  sellLabel.append(el('span','Venta ($)'));
  const sellInput=el('input');
  sellInput.id='owned-add-sell';sellInput.type='number';sellInput.inputMode='numeric';sellInput.min='0';sellInput.step='1';
  sellInput.value=sellValue;
  sellInput.oninput=()=>{sellValue=sellInput.value;};
  sellLabel.append(sellInput);

  const submit=el('button','Añadir','balatro-modal-btn tone-green');
  submit.type='submit';submit.id='owned-joker-add-submit';submit.disabled=!canEdit;

  controls.append(edLabel,sellLabel,submit);
  controls.onsubmit=event=>{
   event.preventDefault();
   if(!canEdit)return;
   const n=Number(sellInput.value);
   if(!sellInput.value.trim()||!Number.isSafeInteger(n)||n<0){
    errorMessage='Introduce un valor de venta válido ($0 o más).';
    err.textContent=errorMessage;return;
   }
   const problem=options.addJoker({catalogId:selectedId,edition,sellValue:n,stickers:[]},binding);
   if(problem){errorMessage=problem;err.textContent=errorMessage;return;}
   dialog.close();
  };

  const err=el('p',errorMessage,'balatro-modal-error');
  err.setAttribute('role','alert');

  paintGrid();
  body.append(search,grid,controls,err);

  const close=el('button','Volver','balatro-modal-back');
  close.type='button';close.id='owned-joker-add-close';
  close.onclick=()=>dialog.close();

  panel.replaceChildren(header,body,close);
 }

 attachBackdropDismiss(dialog,stage);
 const onRoute=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',onRoute);
 window.addEventListener('resize',resize);
 dialog.addEventListener('close',()=>{
  window.removeEventListener('hashchange',onRoute);
  window.removeEventListener('resize',resize);
  dialog.remove();
  if(trigger?.isConnected)trigger.focus({preventScroll:true});
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();
 dialog.showModal();
 panel.querySelector<HTMLElement>('#owned-joker-search')?.focus({preventScroll:true});
}

/** Interactive Balatro modal to view, add, edit, sell, or use owned Consumables. */
export function openOwnedConsumablesDialog(options:OwnedConsumablesDialogOptions,trigger?:HTMLElement):void {
 if(document.getElementById('owned-consumables-dialog'))return;
 const initial=options.snapshot().state;
 if(!initial)return;

 const dialog=el('dialog','','balatro-modal-dialog owned-inventory-dialog');
 dialog.id='owned-consumables-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-labelledby','owned-consumables-title');

 const stage=el('div','','balatro-modal-stage');
 const panel=el('div','','balatro-modal-panel owned-consumables-panel');
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 let editingId:string|null=null;
 let targetTarotId:string|null=null;
 let selectedTargetCards=new Set<string>();
 let filterKind:'tarot'|'planet'|'spectral'='tarot';
 let errorMessage='';

 const resize=()=>{stage.style.setProperty('--balatro-modal-scale',String(modalScale(628,526)));};

 function render():void {
  const {state,writable,dirty}=options.snapshot();
  if(!state){dialog.close();return;}
  const canEdit=writable&&!dirty&&state.phase!=='finished';
  const binding={runId:state.runId,revision:state.revision};
  const ctx=value(state.observed.jokerContext);
  const consumablesFact=ctx?.consumables;
  const items:OwnedConsumable[]|undefined=value(consumablesFact);
  const slots=value(ctx?.consumableSlots);

  if(editingId&&!items?.some(item=>item.instanceId===editingId))editingId=null;
  if(targetTarotId&&!items?.some(item=>item.instanceId===targetTarotId)){targetTarotId=null;selectedTargetCards=new Set();}

  const header=makeHeader(`Consumibles (${items?.length??'—'}/${slots??'—'})`,'owned-consumables-title');
  const body=el('div','','owned-consumables-body');
  const err=el('p',errorMessage,'balatro-modal-error');
  err.setAttribute('role','alert');

  if(targetTarotId&&items&&state.schemaVersion==='0.2'&&state.phase==='in_round'){
   const tarot=items.find(item=>item.instanceId===targetTarotId)!;
   const def=tarotDefinition(tarot.catalogId);
   const cards=inventoryCards(state)??[];
   const heldIds=value(state.phaseData.heldCardIds);
   const heldCards=heldIds?heldIds.flatMap(id=>{const c=cards.find(card=>card.instanceId===id);return c?[c]:[];}):cards;
   const box=el('div','','owned-tarot-targets-box');
   const max=def?.maxTargets??1;
   box.append(
    el('strong',`Usar ${consumableLabel(tarot.catalogId)}`),
    el('p',heldIds?`Elige de 1 a ${max} cartas de tu mano registrada.`:`Elige de 1 a ${max} cartas del mazo (se registrarán como tu mano).`,'owned-empty-note'),
   );
   const grid=el('div','','owned-tarot-card-grid');
   for(const card of heldCards){
    const btn=tarotCardButton(card);
    btn.setAttribute('aria-pressed',String(selectedTargetCards.has(card.instanceId)));
    btn.onclick=()=>{
     if(selectedTargetCards.has(card.instanceId))selectedTargetCards.delete(card.instanceId);
     else if(selectedTargetCards.size<max)selectedTargetCards.add(card.instanceId);
     render();
    };
    grid.append(btn);
   }
   const rowActions=el('div','','owned-joker-actions');
   const confirmBtn=el('button','Usar Tarot','balatro-modal-btn tone-green');
   confirmBtn.type='button';confirmBtn.id='owned-tarot-confirm';
   confirmBtn.disabled=!canEdit||selectedTargetCards.size===0;
   confirmBtn.onclick=()=>{
    const picked=[...selectedTargetCards];
    if(!heldIds){
     const handProblem=options.confirmTarot({type:'observe_round_hand',cardIds:picked});
     if(handProblem){errorMessage=handProblem;render();return;}
     document.getElementById('confirmation')?.addEventListener('close',()=>{if(dialog.open)render();},{once:true});
     return;
    }
    const problem=options.confirmTarot({type:'use_tarot',instanceId:tarot.instanceId,targetCardIds:picked});
    if(problem){errorMessage=problem;render();return;}
    targetTarotId=null;selectedTargetCards=new Set();errorMessage='';
    dialog.close();
   };
   const cancelBtn=el('button','Cancelar','balatro-modal-btn tone-slate');
   cancelBtn.type='button';cancelBtn.onclick=()=>{targetTarotId=null;selectedTargetCards=new Set();errorMessage='';render();};
   rowActions.append(confirmBtn,cancelBtn);
   box.append(grid,err,rowActions);
   body.append(box);
  }else{
   const list=el('div','','owned-consumables-list');
   if(items===undefined){
    const unknownBox=el('div','','owned-consumables-empty');
    unknownBox.append(el('p','La bandeja de consumibles aún no está confirmada.'));
    if(canEdit){
     const confirmEmpty=el('button','Confirmar bandeja vacía (0)','balatro-modal-btn tone-slate');
     confirmEmpty.type='button';confirmEmpty.id='owned-consumables-confirm-empty';
     confirmEmpty.onclick=()=>{
      const problem=options.changeConsumables([{type:'confirm_empty'}],binding);
      errorMessage=problem??'';render();
     };
     unknownBox.append(confirmEmpty);
    }
    list.append(unknownBox);
   }else if(!items.length){
    const emptyBox=el('div','','owned-consumables-empty');
    emptyBox.append(el('p','No tienes consumibles guardados ahora mismo.'));
    list.append(emptyBox);
   }else{
    for(const item of items){
     const row=el('div','','owned-consumable-row');
     row.dataset.ownedConsumableRow=item.instanceId;
     if(options.initialInstanceId===item.instanceId)row.dataset.highlighted='true';
     const artEntry=consumableArtMap.get(item.catalogId);
     const artWrap=el('span','','owned-consumable-art');
     if(artEntry){
      const sprite=collectionArt(artEntry);
      if(item.edition==='negative')sprite.dataset.edition='negative';
      artWrap.append(sprite);
     }
     const info=el('div','','owned-consumable-info');
     info.append(
      el('strong',consumableLabel(item.catalogId)),
      el('span',`${consumableKindLabels[item.kind]} · ${item.edition==='negative'?'Negativa':'Base'} · Venta $${item.sellValue}`),
     );
     const rowBtns=el('div','','owned-consumable-btns');
     const isMoneyTarot=item.kind==='tarot'&&!!moneyTarotDefinition(item.catalogId);
     const isTargetTarot=item.kind==='tarot'&&!!tarotDefinition(item.catalogId);
     const canUsePlanet=item.kind==='planet'&&state.phase==='shop';
     const canUseMoneyTarot=isMoneyTarot&&(state.phase==='shop'||state.phase==='in_round');
     const canUseTargetTarot=isTargetTarot&&state.phase==='in_round';

     if(canUsePlanet||canUseMoneyTarot||canUseTargetTarot){
      const useBtn=el('button','Usar','balatro-modal-btn tone-green');
      useBtn.type='button';useBtn.dataset.useConsumable=item.instanceId;
      useBtn.disabled=!canEdit;
      useBtn.onclick=()=>{
       if(canUseTargetTarot){
        const preview=applyTarotAction(state,{type:'use_tarot',instanceId:item.instanceId,targetCardIds:[]},{expectedRevision:state.revision,updatedAt:state.updatedAt});
        void preview;
        targetTarotId=item.instanceId;selectedTargetCards=new Set();errorMessage='';render();return;
       }
       const problem=canUseMoneyTarot
        ?options.confirmTarot({type:'use_tarot',instanceId:item.instanceId,targetCardIds:[]})
        :options.useConsumable(item.instanceId,binding);
       if(problem){errorMessage=problem;render();return;}
       errorMessage='';
       if(canUseMoneyTarot)dialog.close();
       else render();
      };
      rowBtns.append(useBtn);
     }

     const sellBtn=el('button',`Vender +$${item.sellValue}`,'balatro-modal-btn tone-orange');
     sellBtn.type='button';sellBtn.dataset.sellConsumable=item.instanceId;sellBtn.disabled=!canEdit;
     sellBtn.onclick=()=>{
      const problem=options.sellConsumable(item.instanceId,binding);
      errorMessage=problem??'';render();
     };

     const editBtn=el('button','✎','balatro-modal-btn tone-slate');
     editBtn.type='button';editBtn.dataset.editConsumable=item.instanceId;editBtn.disabled=!canEdit;
     editBtn.setAttribute('aria-label',`Editar ${consumableLabel(item.catalogId)}`);
     editBtn.onclick=()=>{editingId=editingId===item.instanceId?null:item.instanceId;errorMessage='';render();};

     const rmBtn=el('button','×','balatro-modal-btn tone-red');
     rmBtn.type='button';rmBtn.dataset.removeConsumable=item.instanceId;rmBtn.disabled=!canEdit;
     rmBtn.setAttribute('aria-label',`Quitar ${consumableLabel(item.catalogId)}`);
     rmBtn.onclick=()=>{
      const problem=options.changeConsumables([{type:'remove',instanceId:item.instanceId}],binding);
      errorMessage=problem??'';render();
     };

     rowBtns.append(sellBtn,editBtn,rmBtn);
     row.append(artWrap,info,rowBtns);
     list.append(row);

     if(editingId===item.instanceId&&canEdit){
      const editForm=el('form','','owned-consumable-inline-edit');
      const edSel=el('select');
      edSel.append(new Option('Base','base'),new Option('Negativa','negative'));
      edSel.value=item.edition;
      const sellIn=el('input');
      sellIn.type='number';sellIn.inputMode='numeric';sellIn.min='0';sellIn.step='1';
      sellIn.value=String(item.sellValue);
      const saveEdit=el('button','Guardar','balatro-modal-btn tone-green');
      saveEdit.type='submit';
      editForm.append(edSel,sellIn,saveEdit);
      editForm.onsubmit=event=>{
       event.preventDefault();
       const n=Number(sellIn.value);
       if(!sellIn.value.trim()||!Number.isSafeInteger(n)||n<0){errorMessage='Introduce un valor de venta válido.';render();return;}
       const problem=options.changeConsumables([{type:'update',instanceId:item.instanceId,changes:{edition:edSel.value as 'base'|'negative',sellValue:n}}],binding);
       if(problem){errorMessage=problem;render();return;}
       editingId=null;errorMessage='';render();
      };
      list.append(editForm);
     }
    }
   }

   body.append(list);

   if(canEdit&&items!==undefined){
    const addForm=el('form','','owned-consumable-add');
    addForm.id='owned-consumable-add-form';
    const tabs=el('div','','owned-consumable-kinds');
    for(const kind of ['tarot','planet','spectral'] as const){
     const btn=el('button',consumableKindLabels[kind],'owned-kind-pill');
     btn.type='button';btn.setAttribute('aria-pressed',String(filterKind===kind));
     btn.onclick=()=>{filterKind=kind;render();};
     tabs.append(btn);
    }

    const row=el('div','','owned-consumable-add-fields');
    const cardSelect=el('select');
    cardSelect.id='owned-consumable-card-select';
    cardSelect.setAttribute('aria-label','Elegir consumible');
    for(const [id,kind] of Object.entries(CONSUMABLE_KINDS)){
     if(id==='c_locked'||kind!==filterKind)continue;
     cardSelect.append(new Option(consumableLabel(id),id));
    }
    const edSelect=el('select');
    edSelect.id='owned-consumable-edition-select';
    edSelect.setAttribute('aria-label','Edición del consumible');
    edSelect.append(new Option('Base','base'),new Option('Negativa','negative'));

    const sellInput=el('input');
    sellInput.id='owned-consumable-sell-input';
    sellInput.type='number';sellInput.inputMode='numeric';sellInput.min='0';sellInput.step='1';
    sellInput.value=filterKind==='spectral'?'2':'1';
    sellInput.setAttribute('aria-label','Valor de venta ($)');

    const addBtn=el('button','+ Añadir','balatro-modal-btn tone-green');
    addBtn.type='submit';addBtn.id='owned-consumable-add-submit';

    row.append(cardSelect,edSelect,sellInput,addBtn);
    addForm.append(tabs,row);
    addForm.onsubmit=event=>{
     event.preventDefault();
     const id=cardSelect.value;
     const kind=CONSUMABLE_KINDS[id];
     const n=Number(sellInput.value);
     if(!kind||!sellInput.value.trim()||!Number.isSafeInteger(n)||n<0){
      errorMessage='Elige un consumible y un valor de venta válido ($0 o más).';
      render();return;
     }
     const problem=options.changeConsumables([{
      type:'add',
      item:{instanceId:'consumable-'+crypto.randomUUID(),catalogId:id,kind,edition:edSelect.value as 'base'|'negative',sellValue:n},
     }],binding);
     errorMessage=problem??'';render();
    };
    body.append(addForm);
   }
   body.append(err);
  }

  const close=el('button','Volver','balatro-modal-back');
  close.type='button';close.id='owned-consumables-close';
  close.onclick=()=>dialog.close();

  panel.replaceChildren(header,body,close);
 }

 attachBackdropDismiss(dialog,stage);
 const onRoute=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',onRoute);
 window.addEventListener('resize',resize);
 dialog.addEventListener('close',()=>{
  window.removeEventListener('hashchange',onRoute);
  window.removeEventListener('resize',resize);
  dialog.remove();
  if(trigger?.isConnected)trigger.focus({preventScroll:true});
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();
 dialog.showModal();
 panel.querySelector<HTMLElement>('#owned-consumables-close')?.focus({preventScroll:true});
}

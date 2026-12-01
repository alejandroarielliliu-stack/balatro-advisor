import {DECK_PROFILES,deckDefinition} from '../catalog/decks.js';
import {RANKS} from '../catalog/initial.js';
import type {Card} from '../catalog/initial.js';
import {currentDeckCards,summarizeDeckCards} from '../state/deck-material.js';
import type {CardOperation} from '../state/inventory-changes.js';
import type {Fact,GameState} from '../state/model.js';
import {tarotCardButton} from './tarot-view.js';

const suits=[
 {id:'S',symbol:'♠',name:'Picas'},
 {id:'H',symbol:'♥',name:'Corazones'},
 {id:'C',symbol:'♣',name:'Tréboles'},
 {id:'D',symbol:'♦',name:'Diamantes'},
] as const;

const ranksHighFirst=[...RANKS].reverse();
const enhancementChoices:ReadonlyArray<readonly [string,string]>=[
 ['none','Sin mejora'],
 ['bonus','Bonificación (+30 fichas)'],
 ['mult','Mult (+4 Mult)'],
 ['wild','Comodín (todos los palos)'],
 ['glass','Cristal (×2 Mult)'],
 ['steel','Acero (×1.5 en mano)'],
 ['stone','Piedra (+50 fichas)'],
 ['gold','Oro ($3 en mano)'],
 ['lucky','Suerte'],
];
const editionChoices:ReadonlyArray<readonly [string,string]>=[
 ['base','Base'],
 ['foil','Laminada'],
 ['holographic','Holográfica'],
 ['polychrome','Polícroma'],
];
const sealChoices:ReadonlyArray<readonly [string,string]>=[
 ['none','Sin sello'],
 ['red','Rojo'],
 ['blue','Azul'],
 ['gold','Dorado'],
 ['purple','Morado'],
];
const editionLabels:Readonly<Record<string,string>>=Object.fromEntries(editionChoices);
const sealLabels:Readonly<Record<string,string>>={red:'rojo',blue:'azul',gold:'dorado',purple:'morado'};

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{
 const node=document.createElement(tag);
 node.textContent=text;
 node.className=className;
 return node;
};
const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;

export interface BlindDeckDialogOptions {
 snapshot():{state:GameState|null;writable:boolean;dirty:boolean};
 changeCard(operation:CardOperation,binding:Pick<GameState,'runId'|'revision'>):string|null;
}

type EditorState={mode:'edit';instanceId:string}|{mode:'add'}|null;

/** Displays and optionally reconciles the current deck without leaving the game table. */
export function openBlindDeckDialog(options:BlindDeckDialogOptions):void {
 if(document.getElementById('blind-deck-dialog'))return;
 const initial=options.snapshot().state;
 if(!initial)return;

 const dialog=el('dialog','','pack-hand-dialog blind-deck-dialog');
 dialog.id='blind-deck-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-labelledby','blind-deck-title');

 const initialHash=location.hash;
 let editing:EditorState=null;
 let errorMessage='';

 const selectControl=(id:string,labelText:string,choices:ReadonlyArray<readonly [string,string]>,selected:string)=>{
  const wrap=el('label','');
  wrap.htmlFor=id;
  wrap.append(el('span',labelText));
  const select=el('select');
  select.id=id;
  select.name=id;
  for(const [choiceValue,choiceLabel] of choices)select.append(new Option(choiceLabel,choiceValue));
  select.value=selected;
  wrap.append(select);
  return {wrap,select};
 };

 function drawnCardIds(state:GameState):Set<string> {
  if(state.schemaVersion!=='0.2')return new Set();
  if(state.phase==='in_round')return new Set(value(state.phaseData.heldCardIds)??[]);
  if(state.phase==='open_pack')return new Set(value(state.phaseData.context?.heldCardIds)??[]);
  return new Set();
 }

 function render() {
  const {state,writable,dirty}=options.snapshot();
  if(!state){dialog.close();return;}
  const canEdit=writable&&!dirty&&state.phase!=='finished';
  const cards=currentDeckCards(state);
  const editingId=editing?.mode==='edit'?editing.instanceId:null;
  if(editingId&&!cards?.some(card=>card.instanceId===editingId))editing=null;

  const header=el('header','','pack-hand-dialog-header blind-deck-header');
  const titleWrap=el('div','','blind-deck-heading');
  const title=el('h1','Mazo actual');
  title.id='blind-deck-title';
  const deckId=value(state.observed.deckId)??'';
  const deckName=deckDefinition(deckId)?.name??DECK_PROFILES[deckId as keyof typeof DECK_PROFILES]?.name??'Baraja';
  const drawn=drawnCardIds(state);
  const subtitleText=cards===undefined
   ?`${deckName} · Composición sin registrar`
   :drawn.size
    ?`${deckName} · ${Math.max(0,cards.length-drawn.size)}/${cards.length} restantes`
    :`${deckName} · ${cards.length} ${cards.length===1?'carta':'cartas'}`;
  titleWrap.append(title,el('p',subtitleText,'blind-deck-subtitle'));

  const close=el('button','Volver','blind-deck-close');
  close.type='button';
  close.id='blind-deck-close';
  close.autofocus=true;
  close.onclick=()=>dialog.close();
  header.append(titleWrap,close);

  const deckBody=el('div','','pack-hand-dialog-deck blind-deck-suits');
  const footer=el('footer','','pack-hand-dialog-footer blind-deck-footer');

  if(!cards){
   const empty=el('p','La composición actual de este mazo todavía no está registrada.','blind-deck-empty');
   deckBody.append(empty);
   dialog.replaceChildren(header,deckBody);
   return;
  }

  const summary=summarizeDeckCards(cards);
  const aces=summary.full.ranks.A;
  const faces=summary.full.faces;
  const stones=summary.full.enhancements.stone??0;
  const numbers=cards.length-aces-faces-stones;
  const stats=el('div','','blind-deck-stats');
  stats.setAttribute('aria-label','Resumen del mazo');
  const pill=(label:string,count:number,tone='')=>{
   const badge=el('span','',`blind-deck-stat ${tone}`.trim());
   badge.append(el('small',label),el('b',String(count)));
   return badge;
  };
  stats.append(
   pill('Ases',aces),
   pill('Figuras',faces),
   pill('Números',numbers),
   ...(stones?[pill('Piedra',stones)]:[]),
   pill('♠',summary.full.suits.S,'suit-dark'),
   pill('♥',summary.full.suits.H,'suit-red'),
   pill('♣',summary.full.suits.C,'suit-dark'),
   pill('♦',summary.full.suits.D,'suit-red'),
  );

  for(const suit of suits){
   const suitCards=cards.filter(card=>card.suit===suit.id)
    .sort((a,b)=>RANKS.indexOf(b.rank)-RANKS.indexOf(a.rank));
   const row=el('section','','pack-hand-suit');
   const suitTitle=el('h2',`${suit.symbol} ${suit.name} (${suitCards.length})`,'pack-hand-suit-title');
   suitTitle.id=`blind-deck-suit-${suit.id}`;
   row.setAttribute('aria-labelledby',suitTitle.id);
   const rowCards=el('div','','pack-hand-suit-cards');
   if(!suitCards.length){
    rowCards.append(el('span','Sin cartas','blind-deck-suit-empty'));
   }
   for(const card of suitCards){
    const button=tarotCardButton(card);
    button.classList.add('pack-hand-card','blind-deck-card');
    button.dataset.deckCard=card.instanceId;
    button.dataset.edition=card.edition;
    button.dataset.seal=card.seal;
    const isDrawn=drawn.has(card.instanceId);
    if(isDrawn)button.dataset.drawn='true';
    const selected=editing?.mode==='edit'&&editing.instanceId===card.instanceId;
    button.setAttribute('aria-pressed',String(selected));
    const extras=[
     card.edition==='base'?'':editionLabels[card.edition]??card.edition,
     card.seal==='none'?'':`Sello ${sealLabels[card.seal]??card.seal}`,
     card.extraChips?`+${card.extraChips} fichas`:'',
     card.debuff?'Debilitada':'',
     isDrawn?'En mano actual':'',
    ].filter(Boolean);
    if(extras.length)button.title+=' · '+extras.join(' · ');
    button.setAttribute('aria-label',button.title);
    if(card.seal!=='none'){
     const seal=el('span','','pack-hand-card-seal');
     seal.setAttribute('aria-hidden','true');
     button.append(seal);
    }
    button.onclick=()=>{
     errorMessage='';
     editing=selected?null:{mode:'edit',instanceId:card.instanceId};
     render();
     (dialog.querySelector<HTMLElement>('#blind-deck-card-rank')
      ??dialog.querySelector<HTMLElement>(`[data-deck-card="${CSS.escape(card.instanceId)}"]`))?.focus({preventScroll:true});
    };
    rowCards.append(button);
   }
   row.append(suitTitle,rowCards);
   deckBody.append(row);
  }

  const binding={runId:state.runId,revision:state.revision};
  if(editing){
   const activeEdit=editing;
   const currentCard=activeEdit.mode==='edit'?cards.find(card=>card.instanceId===activeEdit.instanceId):undefined;
   const form=el('form','','blind-deck-editor');
   form.noValidate=true;
   form.setAttribute('aria-label',editing.mode==='add'?'Añadir carta al mazo':'Editar carta seleccionada');
   const fields=el('div','','blind-deck-editor-fields');
   const rank=selectControl('blind-deck-card-rank','Rango',ranksHighFirst.map(r=>[r,r] as const),currentCard?.rank??'A');
   const suit=selectControl('blind-deck-card-suit','Palo',suits.map(s=>[s.id,`${s.symbol} ${s.name}`] as const),currentCard?.suit??'S');
   const enhancement=selectControl('blind-deck-card-enhancement','Mejora',enhancementChoices,currentCard?.enhancement??'none');
   const edition=selectControl('blind-deck-card-edition','Edición',editionChoices,currentCard?.edition??'base');
   const seal=selectControl('blind-deck-card-seal','Sello',sealChoices,currentCard?.seal??'none');
   for(const control of [rank,suit,enhancement,edition,seal]){
    control.select.disabled=!canEdit;
    fields.append(control.wrap);
   }
   const actions=el('div','','blind-deck-editor-actions');
   const save=el('button',editing.mode==='add'?'Añadir al mazo':'Guardar carta','blind-picker-item top-up-save');
   save.type='submit';
   save.id='blind-deck-save';
   save.disabled=!canEdit||(editing.mode==='add'&&cards.length>=200);
   actions.append(save);
   if(editing.mode==='edit'&&currentCard){
    const remove=el('button','Eliminar carta','blind-picker-item blind-deck-remove');
    remove.type='button';
    remove.id='blind-deck-remove';
    remove.disabled=!canEdit;
    remove.onclick=()=>{
     const problem=options.changeCard({type:'remove',instanceId:currentCard.instanceId},binding);
     if(problem){errorMessage=problem;render();return;}
     editing=null;errorMessage='';render();
     dialog.querySelector<HTMLElement>('#blind-deck-close')?.focus({preventScroll:true});
    };
    actions.append(remove);
   }
   const cancelEdit=el('button','Cancelar','blind-picker-item');
   cancelEdit.type='button';
   cancelEdit.id='blind-deck-cancel-edit';
   cancelEdit.onclick=()=>{
    const previousId=editing?.mode==='edit'?editing.instanceId:null;
    editing=null;errorMessage='';render();
    (previousId?dialog.querySelector<HTMLElement>(`[data-deck-card="${CSS.escape(previousId)}"]`):dialog.querySelector<HTMLElement>('#blind-deck-add'))?.focus({preventScroll:true});
   };
   actions.append(cancelEdit);
   form.onsubmit=event=>{
    event.preventDefault();
    if(!canEdit)return;
    const values={
     rank:rank.select.value as Card['rank'],
     suit:suit.select.value as Card['suit'],
     enhancement:enhancement.select.value,
     edition:edition.select.value,
     seal:seal.select.value,
     extraChips:currentCard?.extraChips??0,
     ...(currentCard?.debuff?{debuff:true}:{}),
    };
    const operation:CardOperation=editing?.mode==='add'
     ?{type:'add',card:{...values,instanceId:'card-'+crypto.randomUUID()}}
     :{type:'update',instanceId:currentCard!.instanceId,changes:values};
    const problem=options.changeCard(operation,binding);
    if(problem){errorMessage=problem;render();return;}
    const targetId=operation.type==='update'?operation.instanceId:null;
    editing=null;errorMessage='';render();
    (targetId?dialog.querySelector<HTMLElement>(`[data-deck-card="${CSS.escape(targetId)}"]`):dialog.querySelector<HTMLElement>('#blind-deck-add'))?.focus({preventScroll:true});
   };
   const errorNode=el('p',errorMessage,'pack-hand-dialog-error');
   errorNode.setAttribute('role','alert');
   form.append(fields,errorNode,actions);
   footer.append(form);
  }else{
   const hint=el('p',dirty?'Guarda o descarta la edición pendiente antes de modificar el mazo.':'Pulsa cualquier carta para editar su mejora, sello, edición o eliminarla.','blind-deck-hint');
   const errorNode=el('p',errorMessage,'pack-hand-dialog-error');
   errorNode.setAttribute('role','alert');
   const add=el('button','＋ Añadir carta','blind-picker-item blind-deck-add');
   add.type='button';
   add.id='blind-deck-add';
   add.disabled=!canEdit||cards.length>=200;
   add.onclick=()=>{
    errorMessage='';
    editing={mode:'add'};
    render();
    dialog.querySelector<HTMLElement>('#blind-deck-card-rank')?.focus({preventScroll:true});
   };
   footer.append(hint,errorNode,add);
  }

  dialog.replaceChildren(header,stats,deckBody,footer);
 }

 // Fallback light-dismiss for browsers without native dialog.closedBy support.
 if(!('closedBy' in HTMLDialogElement.prototype)){
  dialog.addEventListener('click',event=>{
   if(event.target!==dialog||editing)return;
   const rect=dialog.getBoundingClientRect();
   const inside=rect.top<=event.clientY&&event.clientY<=rect.top+rect.height&&rect.left<=event.clientX&&event.clientX<=rect.left+rect.width;
   if(!inside)dialog.close();
  });
 }

 dialog.addEventListener('cancel',event=>{
  if(editing){
   event.preventDefault();
   editing=null;
   errorMessage='';
   render();
  }
 });

 const onRoute=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',onRoute);
 dialog.addEventListener('close',()=>{
  window.removeEventListener('hashchange',onRoute);
  dialog.remove();
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 dialog.showModal();
 dialog.querySelector<HTMLElement>('#blind-deck-close')?.focus({preventScroll:true});
}

import {getLocale,t} from '../i18n/index.js';
import {deckDisplayEffect,deckDisplayName,editionDisplayName,enhancementChoiceLabel,enhancementDisplayName,sealDisplayName,suitDisplayName} from '../i18n/entities.js';
import {DECK_PROFILES,deckDefinition} from '../catalog/decks.js';
import {RANKS} from '../catalog/initial.js';
import type {Card} from '../catalog/initial.js';
import {currentDeckCards,summarizeDeckCards} from '../state/deck-material.js';
import type {CardOperation} from '../state/inventory-changes.js';
import type {Fact,GameState} from '../state/model.js';
import {COLLECTION_DECKS} from './collection-data.js';
import {setBalatroEntityText} from './balatro-text.js';

const suits=[
 {id:'S',symbol:'♠',name:'Picas',atlasY:3},
 {id:'H',symbol:'♥',name:'Corazones',atlasY:0},
 {id:'C',symbol:'♣',name:'Tréboles',atlasY:1},
 {id:'D',symbol:'♦',name:'Diamantes',atlasY:2},
] as const;

const ranksHighFirst=[...RANKS].reverse();
const enhancementCells:Readonly<Record<string,readonly [number,number]>>={
 none:[1,0],
 bonus:[1,1],
 mult:[2,1],
 wild:[3,1],
 lucky:[4,1],
 glass:[5,1],
 steel:[6,1],
 stone:[5,0],
 gold:[6,0],
};
const sealCells:Readonly<Record<string,readonly [number,number]>>={
 gold:[2,0],
 purple:[4,4],
 red:[5,4],
 blue:[6,4],
};
export const enhancementChoices:ReadonlyArray<readonly [string,string]>=[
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
export const editionChoices:ReadonlyArray<readonly [string,string]>=[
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
const sealLabels:Readonly<Record<string,string>>={red:'rojo',blue:'azul',gold:'dorado',purple:'morado'};
const suitSymbols:Readonly<Record<Card['suit'],string>>={S:'♠',H:'♥',C:'♣',D:'♦'};

const SVG_NS='http://www.w3.org/2000/svg';
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{
 const node=document.createElement(tag);
 node.textContent=text;
 node.className=className;
 return node;
};
const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;

function pixelSvg(viewBox:string,rects:ReadonlyArray<readonly [number,number,number,number,string]>):SVGSVGElement {
 const svg=document.createElementNS(SVG_NS,'svg');
 svg.setAttribute('viewBox',viewBox);
 svg.setAttribute('shape-rendering','crispEdges');
 svg.setAttribute('aria-hidden','true');
 for(const [x,y,w,h,fill] of rects){
  const rect=document.createElementNS(SVG_NS,'rect');
  rect.setAttribute('x',String(x));
  rect.setAttribute('y',String(y));
  rect.setAttribute('width',String(w));
  rect.setAttribute('height',String(h));
  rect.setAttribute('fill',fill);
  svg.append(rect);
 }
 return svg;
}

function baseTypeIcon(kind:'ace'|'face'|'number'):HTMLElement {
 const tile=el('span','','blind-deck-icon-tile');
 tile.setAttribute('aria-hidden','true');
 if(kind==='ace'){
  tile.append(el('span','A','blind-deck-glyph'));
  return tile;
 }
 if(kind==='number'){
  tile.append(el('span','#','blind-deck-glyph'));
  return tile;
 }
 // Pixel royal crown + bust icon matching Balatro's Base Cards face counter.
 tile.append(pixelSvg('0 0 13 13',[
  [2,2,1,4,'#f0a419'],[4,3,1,3,'#f0a419'],[6,1,1,5,'#f0a419'],[8,3,1,3,'#f0a419'],[10,2,1,4,'#f0a419'],
  [2,5,9,2,'#d9820f'],[6,3,1,1,'#f2443d'],
  [4,7,5,3,'#f4d4b2'],[3,7,1,3,'#27383e'],[9,7,1,3,'#27383e'],
  [5,8,1,1,'#27383e'],[7,8,1,1,'#27383e'],
  [2,10,9,2,'#f2443d'],[4,10,5,1,'#f0a419'],[3,11,7,1,'#27383e'],
 ]));
 return tile;
}

function suitIconTile(suit:Card['suit']):HTMLElement {
 const tile=el('span','',`blind-deck-icon-tile blind-deck-suit-tile suit-${suit}`);
 tile.setAttribute('aria-hidden','true');
 const color=suit==='S'?'#233339':suit==='H'?'#f2443d':suit==='C'?'#008ae6':'#eb8c14';
 if(suit==='S'){
  tile.append(pixelSvg('0 0 13 13',[
   [6,1,1,1,color],[5,2,3,1,color],[4,3,5,1,color],[3,4,7,1,color],
   [2,5,9,3,color],[3,8,3,1,color],[7,8,3,1,color],[6,8,1,2,color],
   [5,10,3,1,color],[4,11,5,1,color],
  ]));
 }else if(suit==='H'){
  tile.append(pixelSvg('0 0 13 13',[
   [3,2,3,1,color],[7,2,3,1,color],[2,3,9,3,color],[3,6,7,2,color],
   [4,8,5,1,color],[5,9,3,1,color],[6,10,1,1,color],
  ]));
 }else if(suit==='C'){
  tile.append(pixelSvg('0 0 13 13',[
   [5,1,3,1,color],[4,2,5,2,color],[5,4,3,1,color],
   [2,5,4,3,color],[7,5,4,3,color],[5,5,3,3,color],
   [6,8,1,2,color],[5,10,3,1,color],[4,11,5,1,color],
  ]));
 }else{
  tile.append(pixelSvg('0 0 13 13',[
   [6,1,1,1,color],[5,2,3,2,color],[4,4,5,1,color],[3,5,7,3,color],
   [4,8,5,1,color],[5,9,3,2,color],[6,11,1,1,color],
  ]));
 }
 return tile;
}

function deckDescriptionText(deckId:string):string {
 if(getLocale()==='en')return deckDisplayEffect(deckId,'en')||'Current run deck';
 const localized:Readonly<Record<string,string>>={
  red:'+1 descarte en cada ronda',
  blue:'+1 mano en cada ronda',
  yellow:'Comienza con $10 extra',
  green:'$2 por mano y $1 por descarte restante. Sin interés',
  black:'+1 ranura de comodín, -1 mano en cada ronda',
  magic:'Comienza con Bola de cristal y 2 copias de El loco',
  nebula:'Comienza con Telescopio, -1 ranura de consumible',
  ghost:'Cartas espectrales en tienda; comienza con Maleficio',
  abandoned:'Comienza sin cartas de figura en tu baraja',
  checkered:'Comienza con 26 picas y 26 corazones',
  zodiac:'Comienza con Mercader de tarot, planetas y Excedente',
  painted:'+2 tamaño de mano, -1 ranura de comodín',
  anaglyph:'Tras cada ciega jefe gana 1 Etiqueta doble',
  plasma:'Equilibra fichas y multi; tamaño base de ciega X2',
  erratic:'Todas las categorías y palos se aleatorizan',
 };
 return localized[deckId]
  ??COLLECTION_DECKS.find(entry=>entry.id===deckId)?.description
  ??deckDefinition(deckId)?.effect
  ??DECK_PROFILES[deckId as keyof typeof DECK_PROFILES]?.effect
  ??'Baraja de la partida actual';
}

function renderDeckEffect(deckId:string):HTMLElement {
 const box=el('p','','blind-deck-effect');
 setBalatroEntityText(box,deckId,deckDescriptionText(deckId),{inline:true,surface:'light'});
 return box;
}

function spriteLayer(src:string,x:number,y:number,cols:number,rows:number,className:string):HTMLImageElement {
 const img=document.createElement('img');
 img.className=className;
 img.alt='';
 img.setAttribute('aria-hidden','true');
 img.draggable=false;
 img.decoding='async';
 img.style.width=`${cols*100}%`;
 img.style.height=`${rows*100}%`;
 img.style.left=`${x*-100}%`;
 img.style.top=`${y*-100}%`;
 img.src=src;
 return img;
}

export function createBalatroDeckCard(card:Card):HTMLButtonElement {
 const button=el('button','','balatro-deck-card');
 button.type='button';
 button.dataset.deckCard=card.instanceId;
 button.dataset.enhancement=card.enhancement;
 button.dataset.edition=card.edition;
 button.dataset.seal=card.seal;

 const [bgX,bgY]=enhancementCells[card.enhancement]??enhancementCells.none!;
 button.append(spriteLayer('./web/assets/decks/enhancers.png',bgX,bgY,7,5,'balatro-card-bg'));

 if(card.enhancement!=='stone'){
  const rankX=Math.max(0,RANKS.indexOf(card.rank));
  const suitAtlasY=suits.find(suit=>suit.id===card.suit)?.atlasY??0;
  button.append(spriteLayer('./web/assets/decks/playing-cards-hc.png',rankX,suitAtlasY,13,4,'balatro-card-face'));
 }

 const sealCell=sealCells[card.seal];
 if(sealCell){
  button.append(spriteLayer('./web/assets/decks/enhancers.png',sealCell[0],sealCell[1],7,5,'balatro-card-seal'));
 }
 return button;
}

function deckCardLabel(card:Card):string {
 const en=getLocale()==='en';
 return [
  `${card.rank}${suitSymbols[card.suit]}`,
  enhancementDisplayName(card.enhancement),
  card.edition==='base'?'':editionDisplayName(card.edition),
  card.seal==='none'?'':(en?`${sealDisplayName(card.seal)} seal`:`Sello ${sealLabels[card.seal]??card.seal}`),
  card.extraChips?(en?`+${card.extraChips} chips`:`+${card.extraChips} fichas`):'',
  card.debuff?(en?'Debuffed':'Debilitada'):'',
 ].filter(Boolean).join(' · ');
}

export function renderBalatroDeckGrid(cards:readonly Card[],bind:(button:HTMLButtonElement,card:Card)=>void):HTMLElement {
 const en=getLocale()==='en';
 const well=el('div','','blind-deck-well');
 for(const suit of suits){
  const sName=suitDisplayName(suit.id);
  const suitCards=cards.filter(card=>card.suit===suit.id)
   .sort((a,b)=>RANKS.indexOf(b.rank)-RANKS.indexOf(a.rank));
  const row=el('section','','blind-deck-suit-row');
  row.setAttribute('aria-label',`${sName} (${suitCards.length})`);
  const rowCards=el('div','','blind-deck-row-cards');
  rowCards.style.setProperty('--suit-count',String(Math.max(1,suitCards.length)));
  if(!suitCards.length)rowCards.append(el('span',en?`No ${sName}`:`Sin ${suit.name.toLocaleLowerCase()}`,'blind-deck-suit-empty'));

  suitCards.forEach((card,index)=>{
   const button=createBalatroDeckCard(card);
   const midpoint=(suitCards.length-1)/2;
   const norm=suitCards.length>1?(index-midpoint)/midpoint:0;
   button.style.setProperty('--card-tilt',`${(norm*1.8).toFixed(2)}deg`);
   button.style.setProperty('--card-arc',`${(Math.abs(norm)*2.4-0.8).toFixed(2)}px`);
   button.style.setProperty('--card-z',String(index+1));
   button.title=deckCardLabel(card);
   button.setAttribute('aria-label',button.title);
   bind(button,card);
   rowCards.append(button);
  });
  row.append(rowCards);
  well.append(row);
 }
 return well;
}

export function resizeBlindDeckStage(stage:HTMLElement):void {
 const frame=document.getElementById('app-viewport');
 if(!frame)return;
 const w=frame.clientWidth,h=frame.clientHeight;
 const compact=w<960||h<540||matchMedia('(pointer: coarse)').matches;
 const scale=compact
  ?Math.min((w-16)/1116,(h-14)/548)
  :Math.min(w/1280,h/600);
 stage.style.setProperty('--blind-deck-scale',String(scale));
}

export interface BlindDeckDialogOptions {
 snapshot():{state:GameState|null;writable:boolean;dirty:boolean};
 changeCard(operation:CardOperation,binding:Pick<GameState,'runId'|'revision'>):string|null;
 onClose?:()=>void;
}

export interface BlindDeckHandSelection {
 state:GameState;
 selected:readonly string[];
 count:number|null;
 trigger:HTMLElement;
 canWrite():boolean;
 onSave(ids:string[]):string|null;
}

type EditorState={mode:'edit';instanceId:string}|{mode:'add'}|null;

function handSelectionControls(selection:BlindDeckHandSelection,cards:readonly Card[],dialog:HTMLDialogElement){
 const limit=selection.count??cards.length;
 const cardIds=new Set(cards.map(card=>card.instanceId));
 const picked=new Set([...new Set(selection.selected.filter(id=>cardIds.has(id)))].slice(0,limit));
 const controls=new Map<string,{button:HTMLButtonElement;order:HTMLElement}>();
 const progress=el('output','','blind-deck-pick-count');progress.id='pack-hand-count';progress.setAttribute('aria-live','polite');
 const submit=el('button','Registrar mano','blind-deck-close blind-deck-pick-submit');
 submit.id='pack-observe-hand';submit.type='button';submit.dataset.write='';
 const error=el('p','','blind-deck-error');error.setAttribute('role','alert');
 const help=el('div','','blind-deck-pick-help');
 const hint=el('p','Elige las cartas de izquierda a derecha, en el orden en que salieron.');
 hint.id='pack-hand-dialog-hint';dialog.setAttribute('aria-describedby',hint.id);
 help.append(hint,error);
 const incomplete=()=>selection.count!==null&&picked.size!==selection.count;
 function refresh(){
  const ordinals=new Map([...picked].map((id,index)=>[id,index+1]));
  for(const [id,{button,order}] of controls){
   const position=ordinals.get(id);
   button.setAttribute('aria-pressed',String(position!==undefined));
   button.setAttribute('aria-disabled',String(position===undefined&&picked.size>=limit));
   order.textContent=position===undefined?'':String(position);
   order.hidden=position===undefined;
  }
  const count=selection.count;
  const total=count===null?String(picked.size):`${picked.size}/${count}`;
  progress.textContent=`${total} ${count===null&&picked.size===1?'carta':'cartas'}`;
  submit.dataset.localDisabled=String(incomplete());
  submit.disabled=incomplete()||!selection.canWrite();
  submit.textContent=picked.size===0&&!incomplete()?'Registrar mano vacía':'Registrar mano';
 }
 function bindCard(button:HTMLButtonElement,id:string){
  button.dataset.packHandCard=id;
  const order=el('span','','pack-hand-card-order');order.setAttribute('aria-hidden','true');
  button.append(order);controls.set(id,{button,order});
  button.onclick=()=>{
   error.textContent='';
   if(!picked.delete(id)){
    if(picked.size>=limit){error.textContent=`Ya elegiste ${limit} cartas. Quita una para cambiar la mano.`;return;}
    picked.add(id);
   }
   refresh();
  };
 }
 submit.onclick=()=>{
  if(!selection.canWrite()||incomplete()){refresh();return;}
  const problem=selection.onSave([...picked]);
  if(problem){error.textContent=problem;return;}
  dialog.close();
 };
 return {help,progress,submit,bindCard,refresh};
}

/** The same deck layout supports inspecting the deck or recording an ordered pack hand. */
export function openBlindDeckDialog(options:BlindDeckDialogOptions|{selection:BlindDeckHandSelection}):void {
 if(document.querySelector('dialog.blind-deck-dialog'))return;
 const selection='selection' in options?options.selection:undefined;
 const onClose='selection' in options?undefined:options.onClose;
 const snapshot='selection' in options
  ?()=>({state:options.selection.state,writable:options.selection.canWrite(),dirty:false})
  :options.snapshot;
 if(!snapshot().state)return;

 const dialog=el('dialog','','blind-deck-dialog');
 dialog.id=selection?'pack-hand-dialog':'blind-deck-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-labelledby','blind-deck-title');

 const stage=el('div','','blind-deck-stage');
 const panel=el('div','','blind-deck-panel');
 if(selection)panel.dataset.mode='select';
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 let editing:EditorState=null;
 let errorMessage='';

 const resize=()=>resizeBlindDeckStage(stage);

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
  const {state,writable,dirty}=snapshot();
  if(!state){dialog.close();return;}
  const canEdit=writable&&!dirty&&state.phase!=='finished';
  const cards=currentDeckCards(state);
  const editingId=editing?.mode==='edit'?editing.instanceId:null;
  if(editingId&&!cards?.some(card=>card.instanceId===editingId))editing=null;

  const top=el('header','','blind-deck-top');
  const pointer=el('span','','blind-deck-pointer');
  pointer.setAttribute('aria-hidden','true');
  const tab=el('div','','blind-deck-tab');
  const loc=getLocale();
  const title=el('h1',selection?(loc==='en'?'Select visible hand':'Selecciona la mano visible'):t('deck.dialogTitle'));
  title.id='blind-deck-title';
  if(selection)title.tabIndex=-1;
  tab.append(title);
  top.append(pointer,tab);

  const add=el('button',loc==='en'?'+ Card':'+ Carta','blind-deck-add');
  add.type='button';
  add.id='blind-deck-add';
  add.disabled=!canEdit||!cards||cards.length>=200;
  add.title=loc==='en'?'Add a card to the deck':'Añadir una carta al mazo';
  add.onclick=()=>{
   errorMessage='';
   editing=editing?.mode==='add'?null:{mode:'add'};
   render();
   panel.querySelector<HTMLElement>('#blind-deck-card-rank')?.focus({preventScroll:true});
  };

  const close=el('button',selection?t('common.cancel'):t('common.back'),'blind-deck-close');
  close.type='button';
  close.id=selection?'pack-hand-cancel':'blind-deck-close';
  close.onclick=()=>dialog.close();

  const deckId=value(state.observed.deckId)??'';
  const deckName=deckId&&DECK_PROFILES[deckId as keyof typeof DECK_PROFILES]?deckDisplayName(deckId,loc):(loc==='en'?'Deck':'Baraja');
  const main=el('div','','blind-deck-main');
  const sidebar=el('aside','','blind-deck-sidebar');
  sidebar.setAttribute('aria-label',loc==='en'?'Deck statistics':'Estadísticas de la baraja');
  const leftCards=el('div','','blind-deck-left-cards');

  const profile=el('div','','blind-deck-profile');
  profile.append(el('strong',deckName,'blind-deck-name'),renderDeckEffect(deckId));
  leftCards.append(profile);

  if(!cards){
   const baseBox=el('div','','blind-deck-base-box');
   baseBox.append(el('h2',loc==='en'?'Base Cards':'Cartas base','blind-deck-base-title'),el('p',t('common.unrecorded'),'blind-deck-empty-small'));
   leftCards.append(baseBox);
   sidebar.append(leftCards,el('div','','blind-deck-ranks'));
   const well=el('div','','blind-deck-well blind-deck-well-empty');
   well.append(el('p',loc==='en'?'The current deck composition is not recorded yet.':'La composición actual de este mazo todavía no está registrada.','blind-deck-empty'));
   main.append(sidebar,well);
   panel.replaceChildren(top,...(selection?[]:[add]),main,close);
   return;
  }

  const drawn=drawnCardIds(state);
  const summary=summarizeDeckCards(cards);
  const aces=summary.full.ranks.A;
  const faces=summary.full.faces;
  const stones=summary.full.enhancements.stone??0;
  const numbers=Math.max(0,cards.length-aces-faces-stones);

  const baseBox=el('div','','blind-deck-base-box');
  const baseTitle=el('h2',loc==='en'?'Base Cards':'Cartas base','blind-deck-base-title');
  const typeRow=el('div','','blind-deck-type-row');
  const statCell=(icon:HTMLElement,count:number,label:string)=>{
   const item=el('div','','blind-deck-counter');
   item.setAttribute('aria-label',`${label}: ${count}`);
   item.append(icon,el('b',String(count)));
   return item;
  };
  typeRow.append(
   statCell(baseTypeIcon('ace'),aces,loc==='en'?'Aces':'Ases'),
   statCell(baseTypeIcon('face'),faces,loc==='en'?'Face cards':'Figuras'),
   statCell(baseTypeIcon('number'),numbers,loc==='en'?'Number cards':'Cartas numeradas'),
  );

  const suitGrid=el('div','','blind-deck-suit-grid');
  suitGrid.append(
   statCell(suitIconTile('S'),summary.full.suits.S,'Picas'),
   statCell(suitIconTile('H'),summary.full.suits.H,'Corazones'),
   statCell(suitIconTile('C'),summary.full.suits.C,'Tréboles'),
   statCell(suitIconTile('D'),summary.full.suits.D,'Diamantes'),
  );
  baseBox.append(baseTitle,typeRow,suitGrid);
  leftCards.append(baseBox);

  const rankCol=el('div','','blind-deck-ranks');
  rankCol.setAttribute('aria-label','Conteo por categoría');
  for(const rank of ranksHighFirst){
   const row=el('div','','blind-deck-rank-row');
   const count=summary.full.ranks[rank]??0;
   row.append(el('span',rank,'blind-deck-rank-badge'),el('b',String(count),'blind-deck-rank-count'));
   rankCol.append(row);
  }
  sidebar.append(leftCards,rankCol);

  const hand=selection&&handSelectionControls(selection,cards,dialog);
  const well=renderBalatroDeckGrid(cards,(button,card)=>{
   if(drawn.has(card.instanceId)){
    if(!selection)button.dataset.drawn='true';
    button.title+=' · En mano actual';
    button.setAttribute('aria-label',button.title);
   }
   const selected=editing?.mode==='edit'&&editing.instanceId===card.instanceId;
   button.setAttribute('aria-pressed',String(selected));
   if(hand){
    hand.bindCard(button,card.instanceId);
   }else{
    button.onclick=()=>{
     errorMessage='';
     editing=selected?null:{mode:'edit',instanceId:card.instanceId};
     render();
     (panel.querySelector<HTMLElement>('#blind-deck-card-enhancement')
      ??panel.querySelector<HTMLElement>(`[data-deck-card="${CSS.escape(card.instanceId)}"]`))?.focus({preventScroll:true});
    };
   }
  });

  main.append(sidebar,well);
  if(hand){
   panel.replaceChildren(top,hand.help,hand.progress,main,close,hand.submit);
   hand.refresh();
   return;
  }
  panel.replaceChildren(top,add,main,close);

  const binding={runId:state.runId,revision:state.revision};
  if(editing&&'changeCard' in options){
   const activeEdit=editing;
   const currentCard=activeEdit.mode==='edit'?cards.find(card=>card.instanceId===activeEdit.instanceId):undefined;
   const form=el('form','','blind-deck-editor');
   form.noValidate=true;
   form.setAttribute('aria-label',activeEdit.mode==='add'?(loc==='en'?'Add card to deck':'Añadir carta al mazo'):(loc==='en'?'Edit selected card':'Editar carta seleccionada'));

   const fields=el('div','','blind-deck-editor-fields');
   const rank=selectControl('blind-deck-card-rank',loc==='en'?'Rank':'Categoría',ranksHighFirst.map(r=>[r,r] as const),currentCard?.rank??'A');
   const suit=selectControl('blind-deck-card-suit',loc==='en'?'Suit':'Palo',suits.map(s=>[s.id,`${s.symbol} ${suitDisplayName(s.id,loc)}`] as const),currentCard?.suit??'S');
   const enhancement=selectControl('blind-deck-card-enhancement',t('shop.playingCardEnhancement'),enhancementChoices.map(([v])=>[v,enhancementChoiceLabel(v,loc)] as const),currentCard?.enhancement??'none');
   const edition=selectControl('blind-deck-card-edition',t('shop.playingCardEdition'),editionChoices.map(([v])=>[v,editionDisplayName(v,loc)] as const),currentCard?.edition??'base');
   const seal=selectControl('blind-deck-card-seal',loc==='en'?'Seal':'Sello',sealChoices.map(([v])=>[v,sealDisplayName(v,loc)] as const),currentCard?.seal??'none');
   for(const control of [rank,suit,enhancement,edition,seal]){
    control.select.disabled=!canEdit;
    fields.append(control.wrap);
   }

   const actions=el('div','','blind-deck-editor-actions');
   const save=el('button',activeEdit.mode==='add'?(loc==='en'?'Add to deck':'Añadir al mazo'):(loc==='en'?'Save card':'Guardar carta'),'blind-deck-btn blind-deck-save-btn');
   save.type='submit';
   save.id='blind-deck-save';
   save.disabled=!canEdit||(activeEdit.mode==='add'&&cards.length>=200);
   actions.append(save);

   if(activeEdit.mode==='edit'&&currentCard){
    const remove=el('button',loc==='en'?'Delete':'Eliminar','blind-deck-btn blind-deck-remove-btn');
    remove.type='button';
    remove.id='blind-deck-remove';
    remove.disabled=!canEdit;
    remove.onclick=()=>{
     const problem=options.changeCard({type:'remove',instanceId:currentCard.instanceId},binding);
     if(problem){errorMessage=problem;render();return;}
     editing=null;errorMessage='';render();
     panel.querySelector<HTMLElement>('#blind-deck-close')?.focus({preventScroll:true});
    };
    actions.append(remove);
   }

   const cancelEdit=el('button',t('common.cancel'),'blind-deck-btn blind-deck-cancel-btn');
   cancelEdit.type='button';
   cancelEdit.id='blind-deck-cancel-edit';
   cancelEdit.onclick=()=>{
    const previousId=activeEdit.mode==='edit'?activeEdit.instanceId:null;
    editing=null;errorMessage='';render();
    (previousId
     ?panel.querySelector<HTMLElement>(`[data-deck-card="${CSS.escape(previousId)}"]`)
     :panel.querySelector<HTMLElement>('#blind-deck-add'))?.focus({preventScroll:true});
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
    const operation:CardOperation=activeEdit.mode==='add'
     ?{type:'add',card:{...values,instanceId:'card-'+crypto.randomUUID()}}
     :{type:'update',instanceId:currentCard!.instanceId,changes:values};
    const problem=options.changeCard(operation,binding);
    if(problem){errorMessage=problem;render();return;}
    const targetId=operation.type==='update'?operation.instanceId:null;
    editing=null;errorMessage='';render();
    (targetId
     ?panel.querySelector<HTMLElement>(`[data-deck-card="${CSS.escape(targetId)}"]`)
     :panel.querySelector<HTMLElement>('#blind-deck-add'))?.focus({preventScroll:true});
   };

   const errorNode=el('p',errorMessage,'blind-deck-error');
   errorNode.setAttribute('role','alert');
   form.append(fields,errorNode,actions);
   panel.insertBefore(form,close);
  }
 }

 // Light-dismiss when clicking outside the inner Balatro panel (works across all browsers).
 dialog.addEventListener('click',event=>{
  if(event.target===dialog||event.target===stage){
   if(editing){
    editing=null;
    errorMessage='';
    render();
    return;
   }
   dialog.close();
  }
 });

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
 window.addEventListener('resize',resize);
 dialog.addEventListener('close',()=>{
  window.removeEventListener('hashchange',onRoute);
  window.removeEventListener('resize',resize);
  dialog.remove();
  if(location.hash!==initialHash)return;
  if(selection){
   const trigger=selection.trigger;
   const next=trigger.isConnected?trigger:document.getElementById(trigger.id)
    ??document.getElementById('pack-hand-open')??document.getElementById('pack-hand-editor');
   next?.focus({preventScroll:true});
   return;
  }
  if(onClose){onClose();return;}
  document.getElementById('blind-deck')?.focus({preventScroll:true});
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();
 dialog.showModal();
 panel.querySelector<HTMLElement>(selection?'#blind-deck-title':'#blind-deck-close')?.focus({preventScroll:true});
}

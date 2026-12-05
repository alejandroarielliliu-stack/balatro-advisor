import {blindRequirement} from '../catalog/blinds.js';
import {bossDefinition} from '../catalog/bosses.js';
import {DECK_PROFILES,deckDefinition} from '../catalog/decks.js';
import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {stakeDefinition} from '../catalog/stakes.js';
import {tagDefinition} from '../catalog/tags.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {observedOrbitalHand} from '../run/progress.js';
import {HAND_LEVEL_DELTAS} from '../rules/random-jokers.js';
import {currentDeckCards} from '../state/deck-material.js';
import type {Fact,GameState} from '../state/model.js';
import {observedHandBases} from '../state/observed-details.js';
import type {ConfirmedRecord} from '../storage/confirmed-store.js';
import {activeHistory,historyTargets} from '../storage/confirmed-record.js';
import {blindArt,tagArt} from './blind-art.js';
import {COLLECTION_TAGS,COLLECTION_VOUCHERS,collectionArt} from './collection-data.js';

export type MotionPreference='system'|'on'|'off';
export type RunInfoTabId='hands'|'blinds'|'vouchers';
type ObservationBinding=Pick<GameState,'runId'|'revision'>;

export interface BlindModalSnapshot {
 state:GameState|null;
 history:ConfirmedRecord['history'];
 writable:boolean;
 dirty:boolean;
}

export interface RunInfoDialogOptions {
 initialTab?:RunInfoTabId|undefined;
 snapshot():BlindModalSnapshot;
 updateHand(handId:HandId,base:{level:number;chips:number;mult:number},runCount:number|null,binding:ObservationBinding):string|null;
 setVouchers(voucherIds:string[],binding:ObservationBinding):string|null;
 pickBoss(trigger:HTMLElement,onDone:()=>void):void;
 pickTag(kind:'small'|'big',trigger:HTMLElement,onDone:()=>void):void;
}

export interface BlindOptionsDialogOptions {
 snapshot():BlindModalSnapshot;
 getMotion():MotionPreference;
 setMotion(preference:MotionPreference):string|null;
 openCollection():void;
 openCustomizeDeck():void;
 undoLatest():string|null;
}

const SVG_NS='http://www.w3.org/2000/svg';
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{
 const node=document.createElement(tag);
 node.textContent=text;
 node.className=className;
 return node;
};
const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;

const STANDARD_HAND_ORDER:ReadonlyArray<HandId>=[
 'straight_flush',
 'four_kind',
 'full_house',
 'flush',
 'straight',
 'three_kind',
 'two_pair',
 'pair',
 'high_card',
];
const SECRET_HAND_ORDER:ReadonlyArray<HandId>=['flush_five','flush_house','five_kind'];

const HAND_LABELS:Readonly<Record<HandId,string>>={
 flush_five:'Cinco de color',
 flush_house:'Full de color',
 five_kind:'Cinco iguales',
 straight_flush:'Escalera de color',
 four_kind:'Póker',
 full_house:'Full',
 flush:'Color',
 straight:'Escalera',
 three_kind:'Trío',
 two_pair:'Doble pareja',
 pair:'Pareja',
 high_card:'Carta alta',
};

const PLANET_LABELS:Readonly<Record<HandId,string>>={
 flush_five:'Eris',
 flush_house:'Ceres',
 five_kind:'Planeta X',
 straight_flush:'Neptuno',
 four_kind:'Marte',
 full_house:'Tierra',
 flush:'Júpiter',
 straight:'Saturno',
 three_kind:'Venus',
 two_pair:'Urano',
 pair:'Mercurio',
 high_card:'Plutón',
};

const voucherEntries=new Map(COLLECTION_VOUCHERS.map(entry=>[entry.id,entry]));
const tagDescriptions=new Map(COLLECTION_TAGS.map(entry=>[entry.id,entry.description]));

function attachDialogBackdropDismiss(dialog:HTMLDialogElement,stage:HTMLElement,onDismissInside?:()=>boolean):void {
 let pressedBackdrop=false;
 const isBackdropTarget=(target:EventTarget|null)=>target===dialog||target===stage;
 dialog.addEventListener('pointerdown',event=>{
  pressedBackdrop=isBackdropTarget(event.target);
 });
 dialog.addEventListener('click',event=>{
  if(!isBackdropTarget(event.target))return;
  if(event.detail>0&&!pressedBackdrop)return;
  if(onDismissInside?.())return;
  dialog.close();
 });
}

function stakeChipBurstIcon():SVGSVGElement {
 const svg=document.createElementNS(SVG_NS,'svg');
 svg.setAttribute('viewBox','0 0 15 15');
 svg.setAttribute('shape-rendering','crispEdges');
 svg.setAttribute('aria-hidden','true');
 svg.classList.add('balatro-chip-icon');
 const rects:ReadonlyArray<readonly [number,number,number,number,string]>=[
  [5,1,5,1,'#f3f7f8'],[3,2,9,1,'#f3f7f8'],[2,3,11,2,'#f3f7f8'],
  [1,5,13,5,'#f3f7f8'],[2,10,11,2,'#f3f7f8'],[3,12,9,1,'#f3f7f8'],[5,13,5,1,'#f3f7f8'],
  [5,3,5,1,'#a7b7bc'],[3,5,1,5,'#a7b7bc'],[11,5,1,5,'#a7b7bc'],[5,11,5,1,'#a7b7bc'],
  [7,2,1,2,'#26383d'],[7,11,1,2,'#26383d'],[2,7,2,1,'#26383d'],[11,7,2,1,'#26383d'],
  [4,4,1,1,'#26383d'],[10,4,1,1,'#26383d'],[4,10,1,1,'#26383d'],[10,10,1,1,'#26383d'],
  [5,5,5,5,'#ffffff'],
 ];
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

function computeModalScale(panelW:number,panelH:number):number {
 const frame=document.getElementById('app-viewport');
 if(!frame)return 1;
 const w=frame.clientWidth,h=frame.clientHeight;
 if(!w||!h)return 1;
 const compact=w<960||h<540||matchMedia('(pointer: coarse)').matches;
 return compact
  ?Math.min((w-20)/(panelW+16),(h-16)/(panelH+14))
  :Math.min(w/1280,h/600);
}

type BlindStatusTone='skipped'|'defeated'|'upcoming'|'current'|'future';
interface BlindStatusInfo {
 label:string;
 tone:BlindStatusTone;
}

function resolveAnteBlindStatuses(state:GameState,history:ConfirmedRecord['history'],anteValue:number|undefined):Record<'small'|'big'|'boss',BlindStatusInfo> {
 const order=['small','big','boss'] as const;
 const current=value(state.observed.nextBlind);
 const pack=state.schemaVersion==='0.2'&&state.phase==='open_pack'?state.phaseData.context:undefined;
 const origin=state.schemaVersion==='0.2'&&state.phase==='shop'?value(state.phaseData.origin):value(pack?.shopOrigin);

 // Inspect journal entries from the current ante to distinguish Skipped vs Defeated blinds.
 const recordedOutcome=new Map<'small'|'big'|'boss','skipped'|'defeated'>();
 if(anteValue!==undefined){
  for(const entry of activeHistory(history)){
   if(entry.kind!=='progress'||!('progress' in entry)||!entry.progress)continue;
   const cmd=entry.progress.command;
   const beforeBlind=value(entry.before.observed.nextBlind);
   const beforeOrigin=entry.before.schemaVersion==='0.2'&&entry.before.phase==='shop'
    ?value(entry.before.phaseData.origin)
    :undefined;
   const ref=beforeBlind??beforeOrigin;
   if(!ref||ref.ante!==anteValue)continue;
   if(cmd.type==='record_skip'||cmd.type==='skip_blind'){
    recordedOutcome.set(ref.kind,'skipped');
   }else if(cmd.type==='record_cashout'||cmd.type==='collect_cashout'||(cmd.type==='report_result'&&cmd.outcome==='won')){
    recordedOutcome.set(ref.kind,'defeated');
   }
  }
 }

 const skippedTotal=value(value(state.observed.jokerContext)?.blindsSkipped);
 const pastOutcome=(kind:'small'|'big'|'boss',pastCount:number):BlindStatusInfo=>{
  const explicit=recordedOutcome.get(kind);
  if(explicit==='skipped')return {label:'Saltada',tone:'skipped'};
  if(explicit==='defeated')return {label:'Derrotada',tone:'defeated'};
  // When ante 1 has exact skip count matching all past blinds, we can infer without guessing.
  if(anteValue===1&&skippedTotal!==undefined){
   if(skippedTotal===0)return {label:'Derrotada',tone:'defeated'};
   if(skippedTotal>=pastCount)return {label:'Saltada',tone:'skipped'};
  }
  return {label:'Derrotada',tone:'defeated'};
 };

 const result:Record<'small'|'big'|'boss',BlindStatusInfo>={
  small:{label:'Próximamente',tone:'future'},
  big:{label:'Próximamente',tone:'future'},
  boss:{label:'Próximamente',tone:'future'},
 };

 if(state.phase==='shop'||state.phase==='open_pack'){
  if(origin&&origin.ante===anteValue){
   const originIdx=order.indexOf(origin.kind);
   for(let idx=0;idx<originIdx;idx++){
    const k=order[idx]!;
    result[k]=pastOutcome(k,originIdx);
   }
   result[origin.kind]={label:'Derrotada',tone:'defeated'};
   const nextIdx=originIdx+1;
   if(nextIdx<order.length){
    result[order[nextIdx]!]={label:'Próxima',tone:'upcoming'};
   }
   return result;
  }
  if(current&&current.ante===anteValue){
   const currentIdx=order.indexOf(current.kind);
   for(let idx=0;idx<currentIdx;idx++){
    const k=order[idx]!;
    result[k]=pastOutcome(k,currentIdx);
   }
   result[current.kind]={label:'Próxima',tone:'upcoming'};
   return result;
  }
 }

 if(current&&current.ante===anteValue){
  const currentIdx=order.indexOf(current.kind);
  for(let idx=0;idx<currentIdx;idx++){
   const k=order[idx]!;
   result[k]=pastOutcome(k,currentIdx);
  }
  if(state.phase==='in_round'||state.phase==='cashout'){
   result[current.kind]={label:'Actual',tone:'current'};
  }else{
   result[current.kind]={label:'Próxima',tone:'upcoming'};
  }
 }
 return result;
}

function formatBlindReward(reward:number|undefined,isShopStyle=true):string {
 if(reward===undefined)return '—';
 if(reward<=0)return '$0';
 if(reward<=8)return '$'.repeat(reward)+(isShopStyle?'+':'');
 return `$${reward.toLocaleString('es')}${isShopStyle?'+':''}`;
}

/** Opens Balatro's 3-tab Run Info modal (Poker Hands, Blinds, Vouchers) over #blind-screen. */
export function openRunInfoDialog(options:RunInfoDialogOptions):void {
 if(document.getElementById('run-info-dialog'))return;
 const initial=options.snapshot().state;
 if(!initial)return;

 const dialog=el('dialog','','balatro-modal-dialog run-info-dialog');
 dialog.id='run-info-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-label','Información de la partida');

 const stage=el('div','','balatro-modal-stage');
 const panel=el('div','','balatro-modal-panel run-info-panel');
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 let activeTab:RunInfoTabId=options.initialTab??'hands';
 let editingHand:HandId|null=null;
 let editingVouchers=false;
 let selectedVoucherId:string|null=null;
 let errorMessage='';

 const resize=()=>{
  stage.style.setProperty('--balatro-modal-scale',String(computeModalScale(628,538)));
 };

 const tabSpecs:ReadonlyArray<{id:RunInfoTabId;buttonId:string;panelId:string;label:string}>=[
  {id:'hands',buttonId:'run-info-tab-hands',panelId:'run-info-panel-hands',label:'Manos de póker'},
  {id:'blinds',buttonId:'run-info-tab-blinds',panelId:'run-info-panel-blinds',label:'Ciegas'},
  {id:'vouchers',buttonId:'run-info-tab-vouchers',panelId:'run-info-panel-vouchers',label:'Vales'},
 ];

 function switchTab(nextTab:RunInfoTabId,focusTab=false):void {
  activeTab=nextTab;
  editingHand=null;
  editingVouchers=false;
  errorMessage='';
  render();
  if(focusTab){
   const spec=tabSpecs.find(item=>item.id===nextTab);
   if(spec)panel.querySelector<HTMLElement>('#'+spec.buttonId)?.focus({preventScroll:true});
  }
 }

 function renderHandsPanel(state:GameState,canEdit:boolean):HTMLElement {
  const wrap=el('div','','run-info-hands-wrap');
  const bases=observedHandBases(state);
  const ctx=value(state.observed.jokerContext);
  const visibleSecret=new Set(value(ctx?.visibleHands)??[]);
  const zeroRunHands=state.schemaVersion==='0.2'&&value(state.skipTagTotals?.handsPlayed)===0;

  const handsToShow:HandId[]=[];
  for(const secret of SECRET_HAND_ORDER){
   const baseFact=bases[secret];
   const level=value(baseFact)?.level??1;
   const count=value(ctx?.handCounts?.[secret])??0;
   if(level>1||count>0||visibleSecret.has(secret))handsToShow.push(secret);
  }
  handsToShow.push(...STANDARD_HAND_ORDER);

  const list=el('div','','run-hand-list');
  if(handsToShow.length>9)list.dataset.compactRows='true';

  for(const handId of handsToShow){
   const baseVal=value(bases[handId]);
   const [defaultChips,defaultMult]=HAND_BASES[handId];
   const levelText=baseVal?`niv.${baseVal.level}`:'niv.?';
   const chipsText=baseVal?baseVal.chips.toLocaleString('es'):defaultChips.toLocaleString('es');
   const multText=baseVal?baseVal.mult.toLocaleString('es'):defaultMult.toLocaleString('es');
   const recordedCount=value(ctx?.handCounts?.[handId]);
   const countText=recordedCount!==undefined?String(recordedCount):zeroRunHands?'0':'0';

   const row=el('button','','run-hand-row');
   row.type='button';
   row.dataset.handRow=handId;
   row.disabled=!canEdit;
   if(editingHand===handId)row.setAttribute('aria-expanded','true');
   row.title=canEdit?`Editar nivel o jugadas de ${HAND_LABELS[handId]}`:HAND_LABELS[handId];
   row.setAttribute('aria-label',`${HAND_LABELS[handId]}: ${levelText}, ${chipsText} por ${multText}, jugada ${countText} veces`);

   const lvl=el('span',levelText,'run-hand-level');
   if(baseVal&&baseVal.level>1)lvl.dataset.leveled='true';
   const name=el('span',HAND_LABELS[handId],'run-hand-name');

   const score=el('span','','run-hand-score');
   score.append(
    el('b',chipsText,'run-hand-chips'),
    el('i','X','run-hand-x'),
    el('b',multText,'run-hand-mult'),
   );

   const plays=el('span','','run-hand-plays');
   plays.append(el('i','#','run-hand-hash'),el('b',countText,'run-hand-count'));

   row.append(lvl,name,score,plays);
   row.onclick=()=>{
    if(!canEdit)return;
    errorMessage='';
    editingHand=editingHand===handId?null:handId;
    render();
    panel.querySelector<HTMLElement>('#run-hand-level-input')?.focus({preventScroll:true});
   };
   list.append(row);
  }
  wrap.append(list);

  // Subtle control to level/reveal a secret hand if unlocked in-game:
  if(canEdit&&handsToShow.length<12){
   const secretRow=el('div','','run-hand-secret-bar');
   for(const secret of SECRET_HAND_ORDER){
    if(handsToShow.includes(secret))continue;
    const btn=el('button',`+ ${HAND_LABELS[secret]}`,'run-hand-secret-btn');
    btn.type='button';
    btn.dataset.secretHand=secret;
    btn.onclick=()=>{
     errorMessage='';
     editingHand=secret;
     render();
     panel.querySelector<HTMLElement>('#run-hand-level-input')?.focus({preventScroll:true});
    };
    secretRow.append(btn);
   }
   wrap.append(secretRow);
  }

  if(editingHand&&canEdit){
   const targetHand=editingHand;
   const currentBase=value(bases[targetHand]);
   const [baseChips,baseMult]=HAND_BASES[targetHand];
   const [deltaChips,deltaMult]=HAND_LEVEL_DELTAS[targetHand];
   const initialLevel=currentBase?.level??1;
   const initialChips=currentBase?.chips??baseChips;
   const initialMult=currentBase?.mult??baseMult;
   const currentCount=value(ctx?.handCounts?.[targetHand]);

   const form=el('form','','run-hand-editor');
   form.id='run-hand-editor';
   form.setAttribute('aria-label',`Editar ${HAND_LABELS[targetHand]}`);

   const header=el('div','','run-hand-editor-head');
   header.append(
    el('strong',HAND_LABELS[targetHand]),
    el('span',`${PLANET_LABELS[targetHand]} (+${deltaChips} fichas, +${deltaMult} multi / niv.)`),
   );

   const fields=el('div','','run-hand-editor-fields');
   const makeNumberField=(id:string,labelText:string,val:string,min='0')=>{
    const label=el('label','');
    label.htmlFor=id;
    label.append(el('span',labelText));
    const input=el('input');
    input.id=id;
    input.type='number';
    input.inputMode='numeric';
    input.step='1';
    input.min=min;
    input.value=val;
    label.append(input);
    return {label,input};
   };

   const levelField=makeNumberField('run-hand-level-input','Nivel',String(initialLevel),'1');
   const chipsField=makeNumberField('run-hand-chips-input','Fichas',String(initialChips),'0');
   const multField=makeNumberField('run-hand-mult-input','Multi',String(initialMult),'1');
   const countField=makeNumberField('run-hand-count-input','Jugadas (#)',String(currentCount??0),'0');

   const syncFormulaFromLevel=()=>{
    const lvlNum=Number(levelField.input.value);
    if(!Number.isSafeInteger(lvlNum)||lvlNum<1)return;
    chipsField.input.value=String(Math.max(0,baseChips+(lvlNum-1)*deltaChips));
    multField.input.value=String(Math.max(1,baseMult+(lvlNum-1)*deltaMult));
   };
   levelField.input.addEventListener('input',syncFormulaFromLevel);

   const stepWrap=el('div','','run-hand-level-stepper');
   const minus=el('button','−','balatro-mini-btn');
   minus.type='button';
   minus.setAttribute('aria-label','Bajar nivel');
   minus.onclick=()=>{
    const next=Math.max(1,(Number(levelField.input.value)||1)-1);
    levelField.input.value=String(next);
    syncFormulaFromLevel();
   };
   const plus=el('button','+','balatro-mini-btn');
   plus.type='button';
   plus.setAttribute('aria-label','Subir nivel');
   plus.onclick=()=>{
    const next=Math.min(999,(Number(levelField.input.value)||1)+1);
    levelField.input.value=String(next);
    syncFormulaFromLevel();
   };
   stepWrap.append(minus,levelField.input,plus);
   levelField.label.append(stepWrap);

   fields.append(levelField.label,chipsField.label,multField.label,countField.label);

   const err=el('p',errorMessage,'balatro-modal-error');
   err.setAttribute('role','alert');

   const actions=el('div','','run-hand-editor-actions');
   const save=el('button','Guardar','balatro-modal-btn tone-green');
   save.type='submit';
   save.id='run-hand-save';
   const cancel=el('button','Cancelar','balatro-modal-btn tone-slate');
   cancel.type='button';
   cancel.id='run-hand-cancel';
   cancel.onclick=()=>{
    const prev=targetHand;
    editingHand=null;
    errorMessage='';
    render();
    panel.querySelector<HTMLElement>(`[data-hand-row="${prev}"]`)?.focus({preventScroll:true});
   };
   actions.append(save,cancel);

   form.onsubmit=event=>{
    event.preventDefault();
    const lvlNum=Number(levelField.input.value);
    const chipsNum=Number(chipsField.input.value);
    const multNum=Number(multField.input.value);
    const rawCount=countField.input.value.trim();
    const countNum=rawCount===''?null:Number(rawCount);
    if(!Number.isSafeInteger(lvlNum)||lvlNum<1||!Number.isSafeInteger(chipsNum)||chipsNum<0||!Number.isSafeInteger(multNum)||multNum<1||(countNum!==null&&(!Number.isSafeInteger(countNum)||countNum<0))){
     errorMessage='Introduce números enteros válidos para nivel, fichas, multi y jugadas.';
     render();
     return;
    }
    const problem=options.updateHand(
     targetHand,
     {level:lvlNum,chips:chipsNum,mult:multNum},
     countNum,
     {runId:state.runId,revision:state.revision},
    );
    if(problem){
     errorMessage=problem;
     render();
     return;
    }
    editingHand=null;
    errorMessage='';
    render();
    panel.querySelector<HTMLElement>(`[data-hand-row="${targetHand}"]`)?.focus({preventScroll:true});
   };

   form.append(header,fields,err,actions);
   wrap.append(form);
  }

  return wrap;
 }

 function renderBlindsPanel(state:GameState,history:ConfirmedRecord['history'],canEdit:boolean):HTMLElement {
  const grid=el('div','','run-blinds-grid');
  const current=value(state.observed.nextBlind);
  const pack=state.schemaVersion==='0.2'&&state.phase==='open_pack'?state.phaseData.context:undefined;
  const origin=state.schemaVersion==='0.2'&&state.phase==='shop'?value(state.phaseData.origin):value(pack?.shopOrigin);
  const anteValue=origin?.ante??current?.ante;
  const deckId=value(state.observed.deckId)??'';
  const stakeId=value(state.observed.stakeId)??'';
  const boss=value(state.observed.visibleBoss);
  const visibleBoss=boss?.ante===anteValue?boss:current?.kind==='boss'?current:undefined;
  const statuses=resolveAnteBlindStatuses(state,history,anteValue);
  const labels={small:'Ciega pequeña',big:'Ciega grande',boss:'Ciega jefe'} as const;

  for(const kind of ['small','big','boss'] as const){
   const col=el('section','',`run-blind-col run-blind-col-${kind}`);
   col.dataset.blindCol=kind;
   const statusInfo=statuses[kind];
   const statusBadge=el('div',statusInfo.label,`run-blind-status tone-${statusInfo.tone}`);
   statusBadge.dataset.blindStatus=statusInfo.tone;

   const bossId=kind==='boss'?value(visibleBoss?.bossId):undefined;
   const knownBossId=bossId&&bossId!=='none'?bossId:undefined;
   const definition=knownBossId?bossDefinition(knownBossId):undefined;
   const blindTitle=kind==='boss'?(definition?.name??knownBossId??labels.boss):labels[kind];

   const canPickBoss=kind==='boss'&&canEdit&&!!current&&statusInfo.tone!=='defeated';
   const banner=canPickBoss
    ?el('button',blindTitle,'run-blind-name is-boss is-editable')
    :el('div',blindTitle,'run-blind-name'+(kind==='boss'?' is-boss':''));
   if(banner instanceof HTMLButtonElement){
    banner.type='button';
    banner.id='run-info-boss-banner';
    banner.title='Cambiar jefe visible de este ante';
    banner.onclick=()=>options.pickBoss(banner,()=>render());
   }

   const token=canPickBoss
    ?el('button','','run-blind-token is-editable')
    :el('div','','run-blind-token');
   if(token instanceof HTMLButtonElement){
    token.type='button';
    token.id='run-info-boss-picker';
    token.setAttribute('aria-label',knownBossId?`Cambiar jefe: ${blindTitle}`:'Introducir jefe visible');
    token.onclick=()=>options.pickBoss(token,()=>render());
   }
   if(kind==='boss'){
    if(knownBossId)token.append(blindArt(definition?.artId??knownBossId,blindTitle));
    else token.append(el('span','','blind-pixel-plus'));
   }else{
    token.append(blindArt(kind,blindTitle));
   }

   let target:number|undefined,reward:number|undefined;
   if(current?.ante===anteValue&&current?.kind===kind){
    target=value(current.target);
    reward=value(current.reward);
   }else if(kind==='boss'){
    target=value(visibleBoss?.target);
    reward=value(visibleBoss?.reward);
   }
   if((target===undefined||reward===undefined)&&anteValue!==undefined){
    const req=blindRequirement(anteValue,kind,kind==='boss'?(knownBossId??'the_hook'):'none',deckId,stakeId);
    if(req.ok){
     if(kind!=='boss'||knownBossId){
      target??=req.target;
      reward??=req.reward;
     }
    }
   }

   col.append(statusBadge,banner,token);

   if(kind==='boss'){
    const effectText=definition
     ?definition.shortDescription
     :knownBossId
      ?'Jefe registrado.'
      :canPickBoss
       ?'Pulsa + para registrar el jefe'
       :'Jefe sin registrar';
    const effect=el('p',effectText,'run-blind-effect');
    if(definition)effect.title=definition.description;
    col.append(effect);
   }

   const scoreBox=el('div','','run-blind-score-box');
   scoreBox.append(el('span','Puntúa al menos','run-blind-score-kicker'));
   const targetRow=el('div','','run-blind-target-row');
   targetRow.append(
    stakeChipBurstIcon(),
    el('strong',target===undefined?'—':target.toLocaleString('es'),'run-blind-target'),
   );
   const rewardRow=el('span','','run-blind-reward');
   rewardRow.append(
    document.createTextNode('Premio: '),
    el('b',formatBlindReward(reward,true)),
   );
   scoreBox.append(targetRow,rewardRow);
   col.append(scoreBox);

   if(kind!=='boss'){
    const saved=state.schemaVersion==='0.2'?state.blindTags?.find(entry=>entry.ante===anteValue&&entry.kind===kind)?.tag:undefined;
    const activeSelect=state.phase==='blind_select'&&current?.ante===anteValue&&current?.kind===kind;
    const tagId=activeSelect&&state.schemaVersion==='0.2'?value(state.phaseData.skipTag)??value(saved):value(saved);
    const orbital=tagId==='tag_orbital'&&anteValue!==undefined?observedOrbitalHand(state,{ante:anteValue,kind}):undefined;
    const tagName=tagId?tagDefinition(tagId)?.name??tagId:'';
    const fullTagLabel=orbital?`${tagName} · ${HAND_LABELS[orbital]}`:tagName;
    const tagDesc=tagId?tagDescriptions.get(tagId):undefined;

    const canPickTag=canEdit&&state.phase==='blind_select'&&!!current&&statusInfo.tone!=='skipped'&&statusInfo.tone!=='defeated';
    const orLabel=el('div','o','run-blind-or');
    const skipRow=el('div','','run-blind-skip-row');

    const tagSlot=canPickTag
     ?el('button','','run-blind-tag-slot is-editable')
     :el('div','','run-blind-tag-slot');
    tagSlot.dataset.empty=String(!tagId);
    if(tagSlot instanceof HTMLButtonElement){
     tagSlot.type='button';
     tagSlot.dataset.runInfoTagSlot=kind;
     tagSlot.setAttribute('aria-label',tagId?`Cambiar ${fullTagLabel}`:`Introducir etiqueta: ${labels[kind]}`);
     tagSlot.onclick=()=>options.pickTag(kind,tagSlot,()=>render());
    }
    if(fullTagLabel)tagSlot.title=tagDesc?`${fullTagLabel} · ${tagDesc}`:fullTagLabel;
    tagSlot.append(tagId?tagArt(tagId,fullTagLabel):el('span','','blind-pixel-plus'));

    const skipBadge=el('div','Premio salto','run-blind-skip-badge');
    if(fullTagLabel){
     skipBadge.title=tagDesc?`${fullTagLabel}: ${tagDesc}`:fullTagLabel;
    }
    skipRow.append(tagSlot,skipBadge);
    col.append(orLabel,skipRow);
   }

   grid.append(col);
  }
  return grid;
 }

 function renderVouchersPanel(state:GameState,canEdit:boolean):HTMLElement {
  const wrap=el('div','','run-vouchers-wrap');
  const outOfScope=value(state.observed.outOfScope);
  const redeemed=outOfScope?.vouchers??[];
  const canToggleVouchers=canEdit&&state.observed.outOfScope.status==='known';

  if(canToggleVouchers){
   const toggleBtn=el('button',editingVouchers?'Listo':'+ Vale','run-vouchers-manage');
   toggleBtn.type='button';
   toggleBtn.id='run-info-manage-vouchers';
   toggleBtn.onclick=()=>{
    errorMessage='';
    editingVouchers=!editingVouchers;
    render();
   };
   wrap.append(toggleBtn);
  }

  if(editingVouchers&&canToggleVouchers){
   const pickerBox=el('div','','run-vouchers-picker');
   const hint=el('p','Marca los vales canjeados en esta partida:','run-vouchers-picker-title');
   const grid=el('div','','run-vouchers-picker-grid');
   const activeSet=new Set(redeemed);

   for(const voucher of VOUCHER_CATALOG){
    const entry=voucherEntries.get(voucher.id);
    const active=activeSet.has(voucher.id);
    const item=el('button','','run-voucher-choice');
    item.type='button';
    item.dataset.voucherChoice=voucher.id;
    item.setAttribute('aria-pressed',String(active));
    item.title=`${voucher.name} — ${voucher.description}`;
    if(entry)item.append(collectionArt(entry));
    item.append(el('span',voucher.name));
    item.onclick=()=>{
     const next=new Set(activeSet);
     if(next.has(voucher.id)){
      next.delete(voucher.id);
      for(const dependent of VOUCHER_CATALOG){
       if((dependent.requires as readonly string[]).includes(voucher.id))next.delete(dependent.id);
      }
     }else{
      for(const req of voucher.requires)next.add(req);
      next.add(voucher.id);
     }
     const ordered=VOUCHER_CATALOG.filter(v=>next.has(v.id)).map(v=>v.id);
     const problem=options.setVouchers(ordered,{runId:state.runId,revision:state.revision});
     if(problem){
      errorMessage=problem;
      render();
      return;
     }
     selectedVoucherId=voucher.id;
     errorMessage='';
     render();
     panel.querySelector<HTMLElement>(`[data-voucher-choice="${voucher.id}"]`)?.focus({preventScroll:true});
    };
    grid.append(item);
   }

   const err=el('p',errorMessage,'balatro-modal-error');
   err.setAttribute('role','alert');
   pickerBox.append(hint,grid,err);
   wrap.append(pickerBox);
   return wrap;
  }

  if(!redeemed.length){
   const empty=el('div','','run-vouchers-empty');
   empty.append(el('p','Ningún vale canjeado en esta partida'));
   wrap.append(empty);
   return wrap;
  }

  if(!selectedVoucherId||!redeemed.includes(selectedVoucherId)){
   selectedVoucherId=redeemed[0]??null;
  }

  const shelf=el('div','','run-vouchers-shelf');
  const caption=el('div','','run-vouchers-caption');
  const paintCaption=(id:string)=>{
   const catalog=VOUCHER_CATALOG.find(item=>item.id===id);
   const entry=voucherEntries.get(id);
   caption.replaceChildren(
    el('strong',catalog?.name??entry?.name??id),
    el('span',catalog?.description??entry?.description??'Vale canjeado en esta partida.'),
   );
  };

  for(const id of redeemed){
   const entry=voucherEntries.get(id);
   const catalog=VOUCHER_CATALOG.find(item=>item.id===id);
   const card=el('button','','run-voucher-card');
   card.type='button';
   card.dataset.redeemedVoucher=id;
   card.setAttribute('aria-pressed',String(id===selectedVoucherId));
   card.setAttribute('aria-label',catalog?`${catalog.name}: ${catalog.description}`:id);
   if(entry)card.append(collectionArt(entry));
   else card.append(el('span',catalog?.name??id));
   const inspect=()=>{
    selectedVoucherId=id;
    shelf.querySelectorAll<HTMLElement>('[data-redeemed-voucher]').forEach(node=>node.setAttribute('aria-pressed',String(node===card)));
    paintCaption(id);
   };
   card.addEventListener('pointerenter',inspect);
   card.addEventListener('focus',inspect);
   card.onclick=inspect;
   shelf.append(card);
  }
  if(selectedVoucherId)paintCaption(selectedVoucherId);
  wrap.append(shelf,caption);
  return wrap;
 }

 function render():void {
  const {state,history,writable,dirty}=options.snapshot();
  if(!state){dialog.close();return;}
  const canEdit=writable&&!dirty&&state.phase!=='finished';

  const tablist=el('div','','run-info-tablist');
  tablist.setAttribute('role','tablist');
  tablist.setAttribute('focusgroup','tablist nomemory');
  tablist.setAttribute('aria-label','Secciones de información de la partida');

  for(const spec of tabSpecs){
   const isSelected=spec.id===activeTab;
   const tab=el('button',spec.label,'run-info-tab');
   tab.type='button';
   tab.id=spec.buttonId;
   tab.dataset.runInfoTab=spec.id;
   tab.setAttribute('role','tab');
   tab.setAttribute('aria-selected',String(isSelected));
   tab.tabIndex=isSelected?0:-1;
   if(isSelected)tab.setAttribute('focusgroupstart','');
   tab.onclick=()=>switchTab(spec.id,false);
   tablist.append(tab);
  }

  tablist.addEventListener('keydown',event=>{
   if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
   event.preventDefault();
   const currentIdx=tabSpecs.findIndex(item=>item.id===activeTab);
   const nextIdx=event.key==='Home'
    ?0
    :event.key==='End'
     ?tabSpecs.length-1
     :(currentIdx+(event.key==='ArrowLeft'?-1:1)+tabSpecs.length)%tabSpecs.length;
   switchTab(tabSpecs[nextIdx]!.id,true);
  });

  const body=el('div','','run-info-body');
  for(const spec of tabSpecs){
   const tabPanel=el('div','','run-info-tabpanel');
   tabPanel.id=spec.panelId;
   tabPanel.setAttribute('role','tabpanel');
   tabPanel.setAttribute('aria-labelledby',spec.buttonId);
   if(spec.id===activeTab){
    const content=spec.id==='hands'
     ?renderHandsPanel(state,canEdit)
     :spec.id==='blinds'
      ?renderBlindsPanel(state,history,canEdit)
      :renderVouchersPanel(state,canEdit);
    tabPanel.append(content);
    if(!tabPanel.querySelector('button,input,select,a'))tabPanel.tabIndex=0;
   }else{
    tabPanel.setAttribute('hidden','until-found');
    tabPanel.addEventListener('beforematch',()=>switchTab(spec.id,false));
   }
   body.append(tabPanel);
  }

  const close=el('button','Volver','balatro-modal-back');
  close.type='button';
  close.id='run-info-close';
  close.onclick=()=>dialog.close();

  panel.replaceChildren(tablist,body,close);
 }

 attachDialogBackdropDismiss(dialog,stage,()=>{
  if(editingHand||editingVouchers){
   editingHand=null;
   editingVouchers=false;
   errorMessage='';
   render();
   return true;
  }
  return false;
 });

 dialog.addEventListener('cancel',event=>{
  if(editingHand||editingVouchers){
   event.preventDefault();
   editingHand=null;
   editingVouchers=false;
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
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();
 dialog.showModal();
 panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({preventScroll:true});
}

type OptionsViewMode='menu'|'settings'|'stats';

/** Opens Balatro's vertical 6-button Options modal over #blind-screen. */
export function openBlindOptionsDialog(options:BlindOptionsDialogOptions):void {
 if(document.getElementById('blind-options-dialog'))return;

 const dialog=el('dialog','','balatro-modal-dialog blind-options-dialog');
 dialog.id='blind-options-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-label','Opciones de la partida');

 const stage=el('div','','balatro-modal-stage');
 const panel=el('div','','balatro-modal-panel blind-options-panel');
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 let view:OptionsViewMode='menu';
 let statusNote='';

 const resize=()=>{
  const [w,h]=view==='menu'?[380,432]:[560,468];
  stage.style.setProperty('--balatro-modal-scale',String(computeModalScale(w,h)));
 };

 const navigateTo=(hash:string)=>{
  dialog.close();
  location.hash=hash;
 };

 function renderMenuView():void {
  panel.dataset.optionsView='menu';
  const list=el('div','','blind-options-menu-list');
  list.setAttribute('focusgroup','menu nomemory');
  list.setAttribute('aria-label','Opciones');

  const actions:ReadonlyArray<{id:string;label:string;run:()=>void;disabled?:boolean}>=[
   {
    id:'blind-options-settings',
    label:'Ajustes',
    run:()=>{statusNote='';view='settings';resize();render();panel.querySelector<HTMLElement>('input[name="blind-motion"]:checked')?.focus({preventScroll:true});},
   },
   {
    id:'blind-options-new-run',
    label:'Nueva partida',
    run:()=>navigateTo('setup'),
   },
   {
    id:'blind-options-main-menu',
    label:'Menú principal',
    run:()=>navigateTo('menu'),
   },
   {
    id:'blind-options-stats',
    label:'Estadísticas',
    run:()=>{statusNote='';view='stats';resize();render();panel.querySelector<HTMLElement>('#blind-options-sub-back')?.focus({preventScroll:true});},
   },
   {
    id:'blind-options-collection',
    label:'Colección',
    run:()=>{dialog.close();options.openCollection();},
   },
   {
    id:'blind-options-deck',
    label:'Personalizar mazo',
    disabled:!options.snapshot().state,
    run:()=>{
     dialog.close();
     options.openCustomizeDeck();
    },
   },
  ];

  for(const item of actions){
   const btn=el('button',item.label,'blind-options-action-btn');
   btn.type='button';
   btn.id=item.id;
   btn.disabled=Boolean(item.disabled);
   btn.onclick=item.run;
   list.append(btn);
  }

  list.addEventListener('keydown',event=>{
   if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
   const enabled=[...list.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
   const idx=enabled.indexOf(document.activeElement as HTMLButtonElement);
   if(idx<0||!enabled.length)return;
   event.preventDefault();
   const next=event.key==='Home'
    ?0
    :event.key==='End'
     ?enabled.length-1
     :(idx+(event.key==='ArrowUp'?-1:1)+enabled.length)%enabled.length;
   enabled[next]?.focus({preventScroll:true});
  });

  const back=el('button','Volver','balatro-modal-back');
  back.type='button';
  back.id='blind-options-close';
  back.onclick=()=>dialog.close();

  panel.replaceChildren(list,back);
 }

 function makeSubHeader(titleText:string):HTMLElement {
  const top=el('header','','balatro-sub-header');
  const pointer=el('span','','blind-deck-pointer');
  pointer.setAttribute('aria-hidden','true');
  const pill=el('div','','blind-deck-tab');
  const h1=el('h1',titleText);
  pill.append(h1);
  top.append(pointer,pill);
  return top;
 }

 function renderSettingsSubView():void {
  panel.dataset.optionsView='settings';
  const top=makeSubHeader('Ajustes');
  const content=el('div','','blind-options-sub-body');

  const motionBox=el('fieldset','','blind-options-group');
  motionBox.append(el('legend','Fondo animado'));
  const currentMotion=options.getMotion();
  const choices:ReadonlyArray<readonly [MotionPreference,string]>=[
   ['system','Según el sistema'],
   ['on','Activado'],
   ['off','Desactivado'],
  ];
  const radioRow=el('div','','blind-options-radios');
  for(const [val,labelText] of choices){
   const label=el('label','','blind-options-radio');
   const input=el('input');
   input.type='radio';
   input.name='blind-motion';
   input.value=val;
   input.checked=currentMotion===val;
   input.onchange=()=>{
    if(!input.checked)return;
    const problem=options.setMotion(val);
    statusNote=problem??'Preferencia visual actualizada.';
    note.textContent=statusNote;
   };
   label.append(input,el('span',labelText));
   radioRow.append(label);
  }
  motionBox.append(radioRow);

  const workspaceBox=el('div','','blind-options-group');
  workspaceBox.append(el('strong','Herramientas avanzadas del asesor','blind-options-group-title'));
  const toolLinks=el('div','','blind-options-tool-grid');
  const makeNavButton=(id:string,label:string,hash:string)=>{
   const btn=el('button',label,'balatro-modal-btn tone-slate');
   btn.type='button';
   btn.id=id;
   btn.onclick=()=>navigateTo(hash);
   return btn;
  };
  toolLinks.append(
   makeNavButton('blind-options-open-eval','Cálculo de manos','evaluation'),
   makeNavButton('blind-options-open-archive','Registro y copias','archive'),
  );
  workspaceBox.append(toolLinks);

  const note=el('p',statusNote,'blind-options-note');
  note.setAttribute('role','status');
  content.append(motionBox,workspaceBox,note);

  const back=el('button','Volver','balatro-modal-back');
  back.type='button';
  back.id='blind-options-sub-back';
  back.onclick=()=>{
   view='menu';
   statusNote='';
   resize();
   render();
   panel.querySelector<HTMLElement>('#blind-options-settings')?.focus({preventScroll:true});
  };
  panel.replaceChildren(top,content,back);
 }

 function renderStatsSubView():void {
  panel.dataset.optionsView='stats';
  const top=makeSubHeader('Estadísticas');
  const content=el('div','','blind-options-sub-body');
  const {state,history,writable,dirty}=options.snapshot();

  if(!state){
   content.append(el('p','No hay una partida activa registrada.','blind-options-note'));
  }else{
   const current=value(state.observed.nextBlind);
   const pack=state.schemaVersion==='0.2'&&state.phase==='open_pack'?state.phaseData.context:undefined;
   const origin=state.schemaVersion==='0.2'&&state.phase==='shop'?value(state.phaseData.origin):value(pack?.shopOrigin);
   const roundRef=origin??current;
   const ctx=value(state.observed.jokerContext);
   const skipped=value(ctx?.blindsSkipped);
   const settling=state.phase==='in_round'||state.phase==='cashout';
   const roundNumber=roundRef&&skipped!==undefined
    ?Math.max(0,(roundRef.ante-1)*3+({small:0,big:1,boss:2}[roundRef.kind])-skipped+(settling||origin?1:0))
    :undefined;

   const deckId=value(state.observed.deckId)??'';
   const stakeId=value(state.observed.stakeId)??'';
   const deckName=deckDefinition(deckId)?.name??DECK_PROFILES[deckId as keyof typeof DECK_PROFILES]?.name??'Sin registrar';
   const stakeName=stakeDefinition(stakeId)?.name??'Sin registrar';
   const cards=currentDeckCards(state);
   const jokers=value(state.observed.jokers);
   const jokerSlots=value(state.observed.resources.jokerSlots);
   const vouchers=value(state.observed.outOfScope)?.vouchers;
   const tarotsUsed=value(ctx?.tarotsUsed);
   const planetsUsed=value(ctx?.planetsUsed);

   let topHandLabel='—';
   if(ctx?.handCounts){
    let bestHand:HandId|null=null;
    let bestCount=0;
    for(const [id,fact] of Object.entries(ctx.handCounts) as Array<[HandId,Fact<number>]>){
     const count=value(fact)??0;
     if(count>bestCount){bestCount=count;bestHand=id;}
    }
    if(bestHand&&bestCount>0)topHandLabel=`${HAND_LABELS[bestHand]} (${bestCount})`;
   }

   const statsGrid=el('dl','','blind-stats-grid');
   const addStat=(label:string,val:string)=>{
    const item=el('div','','blind-stats-cell');
    item.append(el('dt',label),el('dd',val));
    statsGrid.append(item);
   };
   addStat('Baraja',deckName);
   addStat('Pozo',stakeName);
   addStat('Ante',(roundRef?.ante??'—')+'/8');
   addStat('Ronda',roundNumber===undefined?'—':String(roundNumber));
   addStat('Saldo actual',value(state.observed.money)===undefined?'—':`$${value(state.observed.money)}`);
   addStat('Cartas en mazo',cards?String(cards.length):'—');
   addStat('Comodines',`${jokers?.length??'—'}/${jokerSlots??'—'}`);
   addStat('Vales canjeados',vouchers?String(vouchers.length):'—');
   addStat('Ciegas saltadas',skipped===undefined?'—':String(skipped));
   addStat('Tarots usados',tarotsUsed===undefined?'—':String(tarotsUsed));
   addStat('Planetas registrados',planetsUsed?String(planetsUsed.length):'—');
   addStat('Mano más jugada',topHandLabel);
   content.append(statsGrid);

   const journalRow=el('div','','blind-stats-journal');
   journalRow.append(el('span',`Revisión ${state.revision} · ${history.length} acciones registradas`));
   if(writable&&!dirty&&historyTargets(history).undo){
    const undoBtn=el('button','Deshacer último registro','balatro-modal-btn tone-red');
    undoBtn.type='button';
    undoBtn.id='blind-options-undo';
    undoBtn.onclick=()=>{
     const problem=options.undoLatest();
     statusNote=problem??'Se deshizo el último registro en el asesor.';
     render();
    };
    journalRow.append(undoBtn);
   }
   content.append(journalRow);
   if(statusNote){
    const note=el('p',statusNote,'blind-options-note');
    note.setAttribute('role','status');
    content.append(note);
   }
  }

  const back=el('button','Volver','balatro-modal-back');
  back.type='button';
  back.id='blind-options-sub-back';
  back.onclick=()=>{
   view='menu';
   statusNote='';
   resize();
   render();
   panel.querySelector<HTMLElement>('#blind-options-stats')?.focus({preventScroll:true});
  };
  panel.replaceChildren(top,content,back);
 }

 function render():void {
  if(view==='settings')renderSettingsSubView();
  else if(view==='stats')renderStatsSubView();
  else renderMenuView();
 }

 attachDialogBackdropDismiss(dialog,stage,()=>{
  if(view!=='menu'){
   view='menu';
   statusNote='';
   resize();
   render();
   return true;
  }
  return false;
 });

 dialog.addEventListener('cancel',event=>{
  if(view!=='menu'){
   event.preventDefault();
   view='menu';
   statusNote='';
   resize();
   render();
   panel.querySelector<HTMLElement>('#blind-options-close')?.focus({preventScroll:true});
  }
 });

 const onRoute=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',onRoute);
 window.addEventListener('resize',resize);
 dialog.addEventListener('close',()=>{
  window.removeEventListener('hashchange',onRoute);
  window.removeEventListener('resize',resize);
  dialog.remove();
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();
 dialog.showModal();
 panel.querySelector<HTMLElement>('#blind-options-close')?.focus({preventScroll:true});
}

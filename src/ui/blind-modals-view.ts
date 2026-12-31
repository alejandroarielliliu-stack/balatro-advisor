import {formatNumber,getLocale,setLocale,t} from '../i18n/index.js';
import type {Locale} from '../i18n/index.js';
import {blindKindDisplayName,bossDisplayDescription,bossDisplayName,bossDisplayShort,deckDisplayName,handDisplayName,planetDisplayName,stakeDisplayName,tagDisplayDescription,tagDisplayName,voucherDisplayDescription,voucherDisplayName} from '../i18n/entities.js';
import {blindRequirement} from '../catalog/blinds.js';
import {bossDefinition} from '../catalog/bosses.js';
import {DECK_PROFILES} from '../catalog/decks.js';
import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';
import {stakeDefinition} from '../catalog/stakes.js';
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
import {setBalatroEntityText} from './balatro-text.js';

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
 updateHand(handId:HandId,base:{level:number;chips:number;mult:number}|null,runCount:number|null,binding:ObservationBinding):string|null;
 setVouchers(voucherIds:string[],binding:ObservationBinding):string|null;
 pickBoss(trigger:HTMLElement,onDone:()=>void):void;
 pickTag(kind:'small'|'big',trigger:HTMLElement,onDone:()=>void):void;
}

export interface BlindOptionsDialogOptions {
 snapshot():BlindModalSnapshot;
 getMotion():MotionPreference;
 setMotion(preference:MotionPreference):string|null;
 openCollection(onClose?:()=>void):void;
 openCustomizeDeck(onClose?:()=>void):void;
 undoLatest():string|null;
 initialFocusId?:string|undefined;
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
  if(explicit==='skipped')return {label:t('runInfo.status.skipped'),tone:'skipped'};
  if(explicit==='defeated')return {label:t('runInfo.status.defeated'),tone:'defeated'};
  // When ante 1 has exact skip count matching all past blinds, we can infer without guessing.
  if(anteValue===1&&skippedTotal!==undefined){
   if(skippedTotal===0)return {label:t('runInfo.status.defeated'),tone:'defeated'};
   if(skippedTotal>=pastCount)return {label:t('runInfo.status.skipped'),tone:'skipped'};
  }
  return {label:t('runInfo.status.defeated'),tone:'defeated'};
 };

 const result:Record<'small'|'big'|'boss',BlindStatusInfo>={
  small:{label:t('blind.upcoming'),tone:'future'},
  big:{label:t('blind.upcoming'),tone:'future'},
  boss:{label:t('blind.upcoming'),tone:'future'},
 };

 if(state.phase==='shop'||state.phase==='open_pack'){
  if(origin&&origin.ante===anteValue){
   const originIdx=order.indexOf(origin.kind);
   for(let idx=0;idx<originIdx;idx++){
    const k=order[idx]!;
    result[k]=pastOutcome(k,originIdx);
   }
   result[origin.kind]={label:t('runInfo.status.defeated'),tone:'defeated'};
   const nextIdx=originIdx+1;
   if(nextIdx<order.length){
    result[order[nextIdx]!]={label:t('runInfo.status.upcoming'),tone:'upcoming'};
   }
   return result;
  }
  if(current&&current.ante===anteValue){
   const currentIdx=order.indexOf(current.kind);
   for(let idx=0;idx<currentIdx;idx++){
    const k=order[idx]!;
    result[k]=pastOutcome(k,currentIdx);
   }
   result[current.kind]={label:t('runInfo.status.upcoming'),tone:'upcoming'};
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
   result[current.kind]={label:t('runInfo.status.current'),tone:'current'};
  }else{
   result[current.kind]={label:t('runInfo.status.upcoming'),tone:'upcoming'};
  }
 }
 return result;
}

function formatBlindReward(reward:number|undefined,isShopStyle=true):string {
 if(reward===undefined)return '—';
 if(reward<=0)return '$0';
 if(reward<=8)return '$'.repeat(reward)+(isShopStyle?'+':'');
 return `$${formatNumber(reward)}${isShopStyle?'+':''}`;
}

/** Opens Balatro's 3-tab Run Info modal (Poker Hands, Blinds, Vouchers) over #blind-screen. */
export function openRunInfoDialog(options:RunInfoDialogOptions):void {
 if(document.getElementById('run-info-dialog'))return;
 const initial=options.snapshot().state;
 if(!initial)return;

 const dialog=el('dialog','','balatro-modal-dialog run-info-dialog');
 dialog.id='run-info-dialog';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-label',t('runInfo.dialogAria'));

 const stage=el('div','','balatro-modal-stage');
 const panel=el('div','','balatro-modal-panel run-info-panel');
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 type HandEditField='level'|'count';
 type PendingPanelAction=
  |{kind:'hand';handId:HandId;field:HandEditField}
  |{kind:'tab';tab:RunInfoTabId}
  |{kind:'close'};
 let activeTab:RunInfoTabId=options.initialTab??'hands';
 let editingHand:{handId:HandId;field:HandEditField}|null=null;
 let pendingPanelAction:PendingPanelAction|null=null;
 let handEditClosing=false;
 let editingVouchers=false;
 let selectedVoucherId:string|null=null;
 let errorMessage='';

 const resize=()=>{
  stage.style.setProperty('--balatro-modal-scale',String(computeModalScale(628,538)));
 };

 const tabSpecs:ReadonlyArray<{id:RunInfoTabId;buttonId:string;panelId:string;label:string}>=[
  {id:'hands',buttonId:'run-info-tab-hands',panelId:'run-info-panel-hands',label:t('runInfo.tab.hands')},
  {id:'blinds',buttonId:'run-info-tab-blinds',panelId:'run-info-panel-blinds',label:t('runInfo.tab.blinds')},
  {id:'vouchers',buttonId:'run-info-tab-vouchers',panelId:'run-info-panel-vouchers',label:t('runInfo.tab.vouchers')},
 ];

 function switchTab(nextTab:RunInfoTabId,focusTab=false):void {
  activeTab=nextTab;
  editingHand=null;
  pendingPanelAction=null;
  editingVouchers=false;
  errorMessage='';
  render();
  if(focusTab){
   const spec=tabSpecs.find(item=>item.id===nextTab);
   if(spec)panel.querySelector<HTMLElement>('#'+spec.buttonId)?.focus({preventScroll:true});
  }
 }

 function startHandEdit(handId:HandId,field:HandEditField):void {
  handEditClosing=true;
  editingHand={handId,field};
  errorMessage='';
  render();
  handEditClosing=false;
  const input=panel.querySelector<HTMLInputElement>(field==='level'?'#run-hand-level-input':'#run-hand-count-input');
  if(input){input.focus({preventScroll:true});input.select();}
 }

 function cancelHandEdit(restoreFocus:boolean):void {
  const prev=editingHand;
  handEditClosing=true;
  editingHand=null;
  pendingPanelAction=null;
  errorMessage='';
  render();
  handEditClosing=false;
  if(restoreFocus&&prev){
   const sel=prev.field==='level'?`[data-hand-level="${prev.handId}"]`:`[data-hand-count="${prev.handId}"]`;
   panel.querySelector<HTMLElement>(sel)?.focus({preventScroll:true});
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

  const err=el('p',errorMessage,'balatro-modal-error run-hand-inline-error');
  err.id='run-hand-inline-error';
  err.setAttribute('role','alert');

  const runFollowUp=(followUp:PendingPanelAction|null)=>{
   if(!followUp)return;
   if(followUp.kind==='close'){dialog.close();return;}
   if(followUp.kind==='tab'){switchTab(followUp.tab,false);return;}
   if(followUp.kind==='hand'){startHandEdit(followUp.handId,followUp.field);}
  };

  for(const handId of handsToShow){
   const loc=getLocale();
   const baseVal=value(bases[handId]);
   const [defaultChips,defaultMult]=HAND_BASES[handId];
   const [deltaChips,deltaMult]=HAND_LEVEL_DELTAS[handId];
   const initialLevel=baseVal?.level??1;
   const levelPrefix=loc==='en'?'lvl.':'niv.';
   const levelText=baseVal?`${levelPrefix}${baseVal.level}`:`${levelPrefix}?`;
   const chipsText=baseVal?formatNumber(baseVal.chips):formatNumber(defaultChips);
   const multText=baseVal?formatNumber(baseVal.mult):formatNumber(defaultMult);
   const recordedCount=value(ctx?.handCounts?.[handId]);
   const initialCount=recordedCount??0;
   const countText=recordedCount!==undefined?String(recordedCount):zeroRunHands?'0':'0';
   const isEditingLevel=canEdit&&editingHand?.handId===handId&&editingHand.field==='level';
   const isEditingCount=canEdit&&editingHand?.handId===handId&&editingHand.field==='count';

   const row=el('div','','run-hand-row');
   row.dataset.handRow=handId;
   row.dataset.editable=String(canEdit);
   if(isEditingLevel||isEditingCount)row.dataset.editing=isEditingLevel?'level':'count';

   const hLabel=handDisplayName(handId,loc);
   const pLabel=planetDisplayName(handId,loc);
   const name=el('span',hLabel,'run-hand-name');
   const score=el('span','','run-hand-score');
   const chipsBadge=el('b',chipsText,'run-hand-chips');
   const multBadge=el('b',multText,'run-hand-mult');
   score.append(chipsBadge,el('i','X','run-hand-x'),multBadge);

   const makeInlineEditor=(field:HandEditField)=>{
    const form=el('form','',`run-hand-inline-form run-hand-${field}-form`);
    form.noValidate=true;
    const inputId=field==='level'?'run-hand-level-input':'run-hand-count-input';
    const label=el('label',field==='level'?(loc==='en'?`Level of ${hLabel}`:`Nivel de ${hLabel}`):(loc==='en'?`Times played ${hLabel}`:`Veces jugada ${hLabel}`),'visually-hidden');
    label.htmlFor=inputId;
    const input=el('input','','run-hand-inline-input');
    input.id=inputId;
    input.name=field;
    input.type='number';
    input.inputMode='numeric';
    input.step='1';
    input.min=field==='level'?'1':'0';
    input.required=true;
    input.enterKeyHint='done';
    input.autocomplete='off';
    input.value=String(field==='level'?initialLevel:initialCount);
    if(field==='level'){
     const prefix=el('span',levelPrefix,'run-hand-inline-prefix');
     prefix.setAttribute('aria-hidden','true');
     form.append(label,prefix,input);
    }else{
     form.append(label,input);
    }

    input.addEventListener('input',()=>{
     input.removeAttribute('aria-invalid');
     input.removeAttribute('aria-describedby');
     if(errorMessage){errorMessage='';err.textContent='';}
     if(field==='level'){
      const lvlNum=Number(input.value.trim());
      if(!input.validity.badInput&&Number.isSafeInteger(lvlNum)&&lvlNum>=1){
       const nextChips=defaultChips+(lvlNum-1)*deltaChips;
       const nextMult=defaultMult+(lvlNum-1)*deltaMult;
       if(Number.isSafeInteger(nextChips)&&Number.isSafeInteger(nextMult)){
        chipsBadge.textContent=nextChips.toLocaleString('es');
        multBadge.textContent=nextMult.toLocaleString('es');
       }
      }
     }
    });

    input.addEventListener('keydown',event=>{
     if(event.key==='Escape'&&!event.isComposing){
      event.preventDefault();
      event.stopPropagation();
      cancelHandEdit(true);
     }
    });

    const commit=(mode:'submit'|'blur')=>{
     if(handEditClosing||!editingHand||editingHand.handId!==handId||editingHand.field!==field)return;
     const followUp=mode==='blur'?pendingPanelAction:null;
     pendingPanelAction=null;
     const raw=input.value.trim();
     const fail=(msg:string)=>{
      errorMessage=msg;
      err.textContent=msg;
      input.setAttribute('aria-invalid','true');
      input.setAttribute('aria-describedby',err.id);
      if(mode==='submit')input.focus({preventScroll:true});
     };
     if(input.validity.badInput){fail('Introduce un número entero válido.');return;}
     if(!raw){
      if(mode==='blur'){
       cancelHandEdit(false);
       runFollowUp(followUp);
       return;
      }
      fail(field==='level'?'Introduce un nivel entero desde 1.':'Introduce las veces jugadas desde 0.');
      return;
     }
     const n=Number(raw);
     if(field==='level'){
      if(!Number.isSafeInteger(n)||n<1){fail('El nivel debe ser un entero desde 1.');return;}
      const nextChips=defaultChips+(n-1)*deltaChips;
      const nextMult=defaultMult+(n-1)*deltaMult;
      if(!Number.isSafeInteger(nextChips)||!Number.isSafeInteger(nextMult)){fail('El nivel supera el rango admitido.');return;}
      if(baseVal!==undefined&&n===baseVal.level){
       handEditClosing=true;editingHand=null;errorMessage='';render();handEditClosing=false;
       if(mode==='submit')panel.querySelector<HTMLElement>(`[data-hand-level="${handId}"]`)?.focus({preventScroll:true});
       else runFollowUp(followUp);
       return;
      }
      const problem=options.updateHand(handId,{level:n,chips:nextChips,mult:nextMult},null,{runId:state.runId,revision:state.revision});
      if(problem){fail(problem);return;}
     }else{
      if(!Number.isSafeInteger(n)||n<0){fail('Las jugadas deben ser un entero desde 0.');return;}
      if(n===initialCount&&(recordedCount!==undefined||n===0)){
       handEditClosing=true;editingHand=null;errorMessage='';render();handEditClosing=false;
       if(mode==='submit')panel.querySelector<HTMLElement>(`[data-hand-count="${handId}"]`)?.focus({preventScroll:true});
       else runFollowUp(followUp);
       return;
      }
      const problem=options.updateHand(handId,null,n,{runId:state.runId,revision:state.revision});
      if(problem){fail(problem);return;}
     }
     handEditClosing=true;editingHand=null;errorMessage='';render();handEditClosing=false;
     if(mode==='submit'){
      const sel=field==='level'?`[data-hand-level="${handId}"]`:`[data-hand-count="${handId}"]`;
      panel.querySelector<HTMLElement>(sel)?.focus({preventScroll:true});
     }else{
      runFollowUp(followUp);
     }
    };

    form.addEventListener('submit',event=>{event.preventDefault();commit('submit');});
    form.addEventListener('focusout',event=>{
     if(handEditClosing)return;
     const nextTarget=event.relatedTarget as HTMLElement|null;
     if(nextTarget&&form.contains(nextTarget))return;
     commit('blur');
    });
    return form;
   };

   let levelCell:HTMLElement;
   if(isEditingLevel){
    levelCell=makeInlineEditor('level');
   }else{
    const lvl=el('button',levelText,'run-hand-level');
    lvl.type='button';
    lvl.dataset.handLevel=handId;
    lvl.disabled=!canEdit;
    if(baseVal&&baseVal.level>1)lvl.dataset.leveled='true';
    lvl.title=canEdit?(loc==='en'?`Edit level of ${hLabel} (${pLabel}: +${deltaChips} chips, +${deltaMult} Mult / lvl.)`:`Editar nivel de ${hLabel} (${pLabel}: +${deltaChips} fichas, +${deltaMult} multi / niv.)`):`${hLabel} · ${levelText}`;
    lvl.setAttribute('aria-label',`${levelText} · ${hLabel}${canEdit?(loc==='en'?' · Edit level':' · Editar nivel'):''}`);
    lvl.onclick=event=>{
     event.stopPropagation();
     if(!canEdit)return;
     startHandEdit(handId,'level');
    };
    levelCell=lvl;
   }

   const plays=el('span','','run-hand-plays');
   plays.append(el('i','#','run-hand-hash'));
   if(isEditingCount){
    plays.append(makeInlineEditor('count'));
   }else{
    const countBtn=el('button',countText,'run-hand-count');
    countBtn.type='button';
    countBtn.dataset.handCount=handId;
    countBtn.disabled=!canEdit;
    countBtn.title=canEdit?(loc==='en'?`Edit times played ${hLabel}`:`Editar veces jugada ${hLabel}`):(loc==='en'?`${hLabel} · played ${countText} times`:`${hLabel} · jugada ${countText} veces`);
    countBtn.setAttribute('aria-label',`${countText} · ${loc==='en'?`Times played ${hLabel}`:`Veces jugada ${hLabel}`}${canEdit?(loc==='en'?' · Edit':' · Editar'):''}`);
    countBtn.onclick=event=>{
     event.stopPropagation();
     if(!canEdit)return;
     startHandEdit(handId,'count');
    };
    plays.append(countBtn);
   }

   row.append(levelCell,name,score,plays);
   row.onclick=event=>{
    if(!canEdit)return;
    const target=event.target as HTMLElement|null;
    if(target?.closest('.run-hand-inline-form,button'))return;
    startHandEdit(handId,target?.closest('.run-hand-plays')?'count':'level');
   };
   list.append(row);
  }
  wrap.append(list,err);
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

  for(const kind of ['small','big','boss'] as const){
   const loc=getLocale();
   const col=el('section','',`run-blind-col run-blind-col-${kind}`);
   col.dataset.blindCol=kind;
   const statusInfo=statuses[kind];
   const statusBadge=el('div',statusInfo.label,`run-blind-status tone-${statusInfo.tone}`);
   statusBadge.dataset.blindStatus=statusInfo.tone;

   const bossId=kind==='boss'?value(visibleBoss?.bossId):undefined;
   const knownBossId=bossId&&bossId!=='none'?bossId:undefined;
   const definition=knownBossId?bossDefinition(knownBossId):undefined;
   const blindTitle=kind==='boss'?(definition?bossDisplayName(definition.id,loc):knownBossId??blindKindDisplayName('boss',loc)):blindKindDisplayName(kind,loc);

   const canPickBoss=kind==='boss'&&canEdit&&!!current&&statusInfo.tone!=='defeated';
   const banner=canPickBoss
    ?el('button',blindTitle,'run-blind-name is-boss is-editable')
    :el('div',blindTitle,'run-blind-name'+(kind==='boss'?' is-boss':''));
   if(banner instanceof HTMLButtonElement){
    banner.type='button';
    banner.id='run-info-boss-banner';
    banner.title=loc==='en'?'Change visible boss for this Ante':'Cambiar jefe visible de este ante';
    banner.onclick=()=>options.pickBoss(banner,()=>render());
   }

   const token=canPickBoss
    ?el('button','','run-blind-token is-editable')
    :el('div','','run-blind-token');
   if(token instanceof HTMLButtonElement){
    token.type='button';
    token.id='run-info-boss-picker';
    token.setAttribute('aria-label',knownBossId?t('blind.changeBoss',{name:blindTitle}):t('blind.pickBoss'));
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
    const effect=el('p','','run-blind-effect');
    if(definition){
     setBalatroEntityText(effect,definition.id,bossDisplayShort(definition.id,loc),{inline:true,surface:'dark'});
     effect.title=bossDisplayDescription(definition.id,loc);
    }else{
     effect.textContent=knownBossId
      ?(loc==='en'?'Boss recorded.':'Jefe registrado.')
      :canPickBoss
       ?(loc==='en'?'Click + to record boss':'Pulsa + para registrar el jefe')
       :(loc==='en'?'Unrecorded boss':'Jefe sin registrar');
    }
    col.append(effect);
   }

   const scoreBox=el('div','','run-blind-score-box');
   scoreBox.append(el('span',t('blind.scoreAtLeast'),'run-blind-score-kicker'));
   const targetRow=el('div','','run-blind-target-row');
   targetRow.append(
    stakeChipBurstIcon(),
    el('strong',target===undefined?'—':formatNumber(target),'run-blind-target'),
   );
   const rewardRow=el('span','','run-blind-reward');
   rewardRow.append(
    document.createTextNode(loc==='en'?'Reward: ':'Premio: '),
    el('b',formatBlindReward(reward,true)),
   );
   scoreBox.append(targetRow,rewardRow);
   col.append(scoreBox);

   if(kind!=='boss'){
    const saved=state.schemaVersion==='0.2'?state.blindTags?.find(entry=>entry.ante===anteValue&&entry.kind===kind)?.tag:undefined;
    const activeSelect=state.phase==='blind_select'&&current?.ante===anteValue&&current?.kind===kind;
    const tagId=activeSelect&&state.schemaVersion==='0.2'?value(state.phaseData.skipTag)??value(saved):value(saved);
    const orbital=tagId==='tag_orbital'&&anteValue!==undefined?observedOrbitalHand(state,{ante:anteValue,kind}):undefined;
    const tagName=tagId?tagDisplayName(tagId,loc):'';
    const fullTagLabel=orbital?`${tagName} · ${handDisplayName(orbital,loc)}`:tagName;
    const tagDesc=tagId?tagDisplayDescription(tagId,tagDescriptions.get(tagId)??'',loc):undefined;

    const canPickTag=canEdit&&state.phase==='blind_select'&&!!current&&statusInfo.tone!=='skipped'&&statusInfo.tone!=='defeated';
    const orLabel=el('div',t('common.or'),'run-blind-or');
    const skipRow=el('div','','run-blind-skip-row');

    const tagSlot=canPickTag
     ?el('button','','run-blind-tag-slot is-editable')
     :el('div','','run-blind-tag-slot');
    tagSlot.dataset.empty=String(!tagId);
    if(tagSlot instanceof HTMLButtonElement){
     tagSlot.type='button';
     tagSlot.dataset.runInfoTagSlot=kind;
     tagSlot.setAttribute('aria-label',tagId?t('blind.changeTag',{name:fullTagLabel}):t('blind.pickTag',{kind:blindKindDisplayName(kind,loc)}));
     tagSlot.onclick=()=>options.pickTag(kind,tagSlot,()=>render());
    }
    if(fullTagLabel)tagSlot.title=tagDesc?`${fullTagLabel} · ${tagDesc}`:fullTagLabel;
    tagSlot.append(tagId?tagArt(tagId,fullTagLabel):el('span','','blind-pixel-plus'));

    const skipBadge=el('div',loc==='en'?'Skip tag':'Premio salto','run-blind-skip-badge');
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
   const loc=getLocale();
   const toggleBtn=el('button',editingVouchers?(loc==='en'?'Done':'Listo'):(loc==='en'?'+ Voucher':'+ Vale'),'run-vouchers-manage');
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
   const loc=getLocale();
   const pickerBox=el('div','','run-vouchers-picker');
   const hint=el('p',loc==='en'?'Select vouchers redeemed in this run:':'Marca los vales canjeados en esta partida:','run-vouchers-picker-title');
   const grid=el('div','','run-vouchers-picker-grid');
   const activeSet=new Set(redeemed);

   for(const voucher of VOUCHER_CATALOG){
    const entry=voucherEntries.get(voucher.id);
    const active=activeSet.has(voucher.id);
    const vName=voucherDisplayName(voucher.id,loc);
    const item=el('button','','run-voucher-choice');
    item.type='button';
    item.dataset.voucherChoice=voucher.id;
    item.setAttribute('aria-pressed',String(active));
    item.title=`${vName} — ${voucherDisplayDescription(voucher.id,loc)}`;
    if(entry)item.append(collectionArt(entry,vName));
    item.append(el('span',vName));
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
   empty.append(el('p',t('runInfo.noVouchers')));
   wrap.append(empty);
   return wrap;
  }

  if(!selectedVoucherId||!redeemed.includes(selectedVoucherId)){
   selectedVoucherId=redeemed[0]??null;
  }

  const shelf=el('div','','run-vouchers-shelf');
  const caption=el('div','','run-vouchers-caption');
  const paintCaption=(id:string)=>{
   const desc=el('span');
   setBalatroEntityText(desc,id,voucherDisplayDescription(id),{inline:true,surface:'dark'});
   caption.replaceChildren(
    el('strong',voucherDisplayName(id)),
    desc,
   );
  };

  for(const id of redeemed){
   const entry=voucherEntries.get(id);
   const catalog=VOUCHER_CATALOG.find(item=>item.id===id);
   const card=el('button','','run-voucher-card');
   card.type='button';
   card.dataset.redeemedVoucher=id;
   card.setAttribute('aria-pressed',String(id===selectedVoucherId));
   card.setAttribute('aria-label',catalog?`${voucherDisplayName(id)}: ${voucherDisplayDescription(id)}`:id);
   if(entry)card.append(collectionArt(entry,voucherDisplayName(id)));
   else card.append(el('span',voucherDisplayName(id)));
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

  const close=el('button',t('common.back'),'balatro-modal-back');
  close.type='button';
  close.id='run-info-close';
  close.onclick=()=>dialog.close();

  panel.replaceChildren(tablist,body,close);
 }

 panel.addEventListener('pointerdown',event=>{
  if(!editingHand)return;
  const target=event.target as HTMLElement|null;
  if(!target||target.closest('.run-hand-inline-form'))return;
  if(target.closest('#run-info-close')){pendingPanelAction={kind:'close'};return;}
  const tabEl=target.closest<HTMLElement>('[data-run-info-tab]');
  if(tabEl?.dataset.runInfoTab){pendingPanelAction={kind:'tab',tab:tabEl.dataset.runInfoTab as RunInfoTabId};return;}
  const countEl=target.closest<HTMLElement>('[data-hand-count]');
  if(countEl?.dataset.handCount){pendingPanelAction={kind:'hand',handId:countEl.dataset.handCount as HandId,field:'count'};return;}
  const levelEl=target.closest<HTMLElement>('[data-hand-level]');
  if(levelEl?.dataset.handLevel){pendingPanelAction={kind:'hand',handId:levelEl.dataset.handLevel as HandId,field:'level'};return;}
  const rowEl=target.closest<HTMLElement>('[data-hand-row]');
  if(rowEl?.dataset.handRow){
   pendingPanelAction={kind:'hand',handId:rowEl.dataset.handRow as HandId,field:target.closest('.run-hand-plays')?'count':'level'};
  }
 });

 attachDialogBackdropDismiss(dialog,stage,()=>{
  if(editingHand){
   cancelHandEdit(true);
   return true;
  }
  if(editingVouchers){
   editingVouchers=false;
   errorMessage='';
   render();
   return true;
  }
  return false;
 });

 dialog.addEventListener('cancel',event=>{
  if(editingHand){
   event.preventDefault();
   cancelHandEdit(true);
   return;
  }
  if(editingVouchers){
   event.preventDefault();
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
 dialog.setAttribute('aria-label',t('options.dialogAria'));

 const stage=el('div','','balatro-modal-stage');
 const panel=el('div','','balatro-modal-panel blind-options-panel');
 stage.append(panel);
 dialog.append(stage);

 const initialHash=location.hash;
 let view:OptionsViewMode='menu';
 let statusNote='';
 let closingForChildOrNav=false;

 const resize=()=>{
  const [w,h]=view==='menu'?[380,432]:[560,468];
  stage.style.setProperty('--balatro-modal-scale',String(computeModalScale(w,h)));
 };

 const reopenMenu=(focusId:string)=>{
  if(location.hash!==initialHash)return;
  openBlindOptionsDialog({...options,initialFocusId:focusId});
 };

 const navigateTo=(hash:string)=>{
  closingForChildOrNav=true;
  dialog.close();
  location.hash=hash;
 };

 function renderMenuView():void {
  dialog.setAttribute('aria-label',t('options.dialogAria'));
  panel.dataset.optionsView='menu';
  const list=el('div','','blind-options-menu-list');
  list.setAttribute('focusgroup','menu nomemory');
  list.setAttribute('aria-label',t('options.menuAria'));

  const actions:ReadonlyArray<{id:string;label:string;run:()=>void;disabled?:boolean}>=[
   {
    id:'blind-options-settings',
    label:t('options.settings'),
    run:()=>{statusNote='';view='settings';resize();render();panel.querySelector<HTMLElement>('input[name="blind-language"]:checked,input[name="blind-motion"]:checked')?.focus({preventScroll:true});},
   },
   {
    id:'blind-options-new-run',
    label:t('options.newRun'),
    run:()=>navigateTo('setup'),
   },
   {
    id:'blind-options-main-menu',
    label:t('options.mainMenu'),
    run:()=>navigateTo('menu'),
   },
   {
    id:'blind-options-stats',
    label:t('options.stats'),
    run:()=>{statusNote='';view='stats';resize();render();panel.querySelector<HTMLElement>('#blind-options-sub-back')?.focus({preventScroll:true});},
   },
   {
    id:'blind-options-collection',
    label:t('options.collection'),
    run:()=>{
     closingForChildOrNav=true;
     dialog.close();
     options.openCollection(()=>reopenMenu('blind-options-collection'));
    },
   },
   {
    id:'blind-options-deck',
    label:t('options.customizeDeck'),
    disabled:!options.snapshot().state,
    run:()=>{
     closingForChildOrNav=true;
     dialog.close();
     options.openCustomizeDeck(()=>reopenMenu('blind-options-deck'));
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

  const back=el('button',t('common.back'),'balatro-modal-back');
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
  dialog.setAttribute('aria-label',t('options.dialogAria'));
  panel.dataset.optionsView='settings';
  const top=makeSubHeader(t('options.settings'));
  const content=el('div','','blind-options-sub-body');

  const langBox=el('fieldset','','blind-options-group');
  langBox.append(el('legend',t('settings.language')));
  const currentLang=getLocale();
  const langRow=el('div','','blind-options-radios');
  for(const [val,labelText] of [['es','Español'],['en','English']] as const){
   const label=el('label','','blind-options-radio');
   const input=el('input');
   input.type='radio';
   input.name='blind-language';
   input.value=val;
   input.checked=currentLang===val;
   input.onchange=()=>{
    if(!input.checked)return;
    const problem=setLocale(val as Locale);
    statusNote=problem??t('settings.languageUpdated');
    render();
    panel.querySelector<HTMLElement>(`input[name="blind-language"][value="${val}"]`)?.focus({preventScroll:true});
   };
   label.append(input,el('span',labelText));
   langRow.append(label);
  }
  langBox.append(langRow);

  const motionBox=el('fieldset','','blind-options-group');
  motionBox.append(el('legend',t('settings.motion')));
  const currentMotion=options.getMotion();
  const choices:ReadonlyArray<readonly [MotionPreference,string]>=[
   ['system',t('settings.motion.system')],
   ['on',t('settings.motion.on')],
   ['off',t('settings.motion.off')],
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
    statusNote=problem??t('settings.visualUpdated');
    note.textContent=statusNote;
   };
   label.append(input,el('span',labelText));
   radioRow.append(label);
  }
  motionBox.append(radioRow);

  const workspaceBox=el('div','','blind-options-group');
  workspaceBox.append(el('strong',t('options.advancedTools'),'blind-options-group-title'));
  const toolLinks=el('div','','blind-options-tool-grid');
  const makeNavButton=(id:string,label:string,hash:string)=>{
   const btn=el('button',label,'balatro-modal-btn tone-slate');
   btn.type='button';
   btn.id=id;
   btn.onclick=()=>navigateTo(hash);
   return btn;
  };
  toolLinks.append(
   makeNavButton('blind-options-open-eval',t('options.openEval'),'evaluation'),
   makeNavButton('blind-options-open-archive',t('options.openArchive'),'archive'),
  );
  workspaceBox.append(toolLinks);

  const note=el('p',statusNote,'blind-options-note');
  note.setAttribute('role','status');
  content.append(langBox,motionBox,workspaceBox,note);

  const back=el('button',t('common.back'),'balatro-modal-back');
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
  const loc=getLocale();
  panel.dataset.optionsView='stats';
  const top=makeSubHeader(t('options.stats'));
  const content=el('div','','blind-options-sub-body');
  const {state,history,writable,dirty}=options.snapshot();

  if(!state){
   content.append(el('p',t('options.noActiveRun'),'blind-options-note'));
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
   const deckName=deckId&&DECK_PROFILES[deckId as keyof typeof DECK_PROFILES]?deckDisplayName(deckId,loc):t('common.unrecorded');
   const stakeName=stakeId&&stakeDefinition(stakeId)?stakeDisplayName(stakeId,loc):t('common.unrecorded');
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
    if(bestHand&&bestCount>0)topHandLabel=`${handDisplayName(bestHand,loc)} (${bestCount})`;
   }

   const statsGrid=el('dl','','blind-stats-grid');
   const addStat=(label:string,val:string)=>{
    const item=el('div','','blind-stats-cell');
    item.append(el('dt',label),el('dd',val));
    statsGrid.append(item);
   };
   addStat(t('options.statsDeck'),deckName);
   addStat(t('options.statsStake'),stakeName);
   addStat(t('options.statsAnte'),(roundRef?.ante??'—')+'/8');
   addStat(t('options.statsRound'),roundNumber===undefined?'—':String(roundNumber));
   addStat(t('options.statsMoney'),value(state.observed.money)===undefined?'—':`$${value(state.observed.money)}`);
   addStat(loc==='en'?'Cards in deck':'Cartas en mazo',cards?String(cards.length):'—');
   addStat(t('options.statsJokers'),`${jokers?.length??'—'}/${jokerSlots??'—'}`);
   addStat(loc==='en'?'Vouchers redeemed':'Vales canjeados',vouchers?String(vouchers.length):'—');
   addStat(loc==='en'?'Blinds skipped':'Ciegas saltadas',skipped===undefined?'—':String(skipped));
   addStat(loc==='en'?'Tarots used':'Tarots usados',tarotsUsed===undefined?'—':String(tarotsUsed));
   addStat(loc==='en'?'Planets recorded':'Planetas registrados',planetsUsed?String(planetsUsed.length):'—');
   addStat(t('summary.mostPlayed'),topHandLabel);
   content.append(statsGrid);

   const journalRow=el('div','','blind-stats-journal');
   journalRow.append(el('span',loc==='en'?`Revision ${state.revision} · ${history.length} recorded actions`:`Revisión ${state.revision} · ${history.length} acciones registradas`));
   if(writable&&!dirty&&historyTargets(history).undo){
    const undoBtn=el('button',loc==='en'?'Undo last action':'Deshacer último registro','balatro-modal-btn tone-red');
    undoBtn.type='button';
    undoBtn.id='blind-options-undo';
    undoBtn.onclick=()=>{
     const problem=options.undoLatest();
     statusNote=problem??(loc==='en'?'Undid the last recorded action.':'Se deshizo el último registro en el asesor.');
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

  const back=el('button',t('common.back'),'balatro-modal-back');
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
  if(!closingForChildOrNav&&location.hash===initialHash){
   document.getElementById('blind-options')?.focus({preventScroll:true});
  }
 },{once:true});

 render();
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();
 dialog.showModal();
 panel.querySelector<HTMLElement>('#'+(options.initialFocusId??'blind-options-close'))?.focus({preventScroll:true});
}

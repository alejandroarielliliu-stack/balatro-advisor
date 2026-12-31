import {formatNumber,getLocale,onLocaleChange,t} from '../i18n/index.js';
import {translateAdvisorText} from '../i18n/advisor-translate.js';
import {blindKindDisplayName,boosterDisplayName,bossDisplayDescription,bossDisplayName,bossDisplayShort,deckDisplayName,handDisplayName,tagDisplayName,voucherDisplayName} from '../i18n/entities.js';
import type {GameState,Fact} from '../state/model.js';
import {blindRequirement} from '../catalog/blinds.js';
import {TAGS} from '../catalog/tags.js';
import type {HandId} from '../catalog/initial.js';
import {createBlindGuidanceView} from './blind-guidance-client.js';
import {compactBlindGuidance,currentBlindAnswers} from './blind-decision-view.js';
import {jokerArt,engineArt} from './collection.js';
import {deckArt} from './deck-art.js';
import {blindArt,tagArt} from './blind-art.js';
import {mountMenuBackground} from './menu-background.js';
import {BOSS_CATALOG,bossDefinition} from '../catalog/bosses.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {collectionArt,COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAROT} from './collection-data.js';
import {mountRoundCashout} from './round-cashout-view.js';
import type {RoundCashoutSubmission} from './round-cashout-view.js';
import {mountGameShop} from './game-shop-view.js';
import {currentShopPlan} from './shop-plan-view.js';
import {observedOrbitalHand} from '../run/progress.js';
import type {SkipObservations} from '../run/progress.js';
import {TOP_UP_TAG,topUpRoom} from '../run/record-top-up.js';
import {quoteSkipMoney} from '../run/skip-money.js';
import {savedRunRoute} from './run-route.js';
import {historyTargets} from '../storage/confirmed-record.js';
import type {CardOperation,ConsumableOperation} from '../state/inventory-changes.js';
import type {TarotAction} from '../state/tarot-contract.js';
import {openBlindDeckDialog} from './blind-deck-view.js';
import {openAddOwnedJokerDialog,openOwnedConsumablesDialog} from './blind-inventory-view.js';
import type {OwnedJokerPatch} from './blind-inventory-view.js';
import {closeOwnedInlineControls,openOwnedConsumableInline,openOwnedJokerInline,preloadOwnedJokerCatalog} from './owned-inline-controls.js';
import {mountRunSummaryOverlay} from './run-summary-view.js';
import {openBlindOptionsDialog,openRunInfoDialog} from './blind-modals-view.js';
import type {BlindModalSnapshot,MotionPreference} from './blind-modals-view.js';
import {topUpObservationView} from './blind-top-up-view.js';
import {consumableLabel} from './consumable-labels.js';
import {handNames} from './full-joker-data.js';
import type {RunDiagnosisView} from './run-diagnosis-client.js';
import {setBalatroEntityText} from './balatro-text.js';
import {attachHoverFocusTooltip,buildConsumableTooltipSpec,buildTagTooltipSpec,hideBalatroTooltip} from './balatro-tooltip.js';
import {previewShopJoker} from './shop-joker-picker.js';
import {mountMobileDrag} from './mobile-drag.js';
import type {ShopDragOfferKind} from './mobile-drag-rules.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{const e=document.createElement(tag);e.textContent=text;e.className=className;return e;};
const value=<T>(f:Fact<T>|undefined)=>f?.status==='known'?f.value:undefined;
const labels={small:'Ciega pequeña',big:'Ciega grande',boss:'Ciega jefe'};
const consumableArt=new Map([...COLLECTION_PLANETS,...COLLECTION_SPECTRAL,...COLLECTION_TAROT].map(item=>[item.id,item]));
type Kind=keyof typeof labels;
type ObservationBinding=Pick<GameState,'runId'|'revision'>;
export interface BlindScreenOptions {
 snapshot():BlindModalSnapshot;
 diagnosis():RunDiagnosisView;
 observeTag(kind:'small'|'big',tag:string|null,binding:ObservationBinding,orbitalHand?:HandId):string|null;
 removeQueuedTag(index:number,tagId:string,binding:ObservationBinding):string|null;
 observeBoss(id:string,binding:ObservationBinding):string|null;
 select(binding:ObservationBinding):string|null;
 skip(binding:ObservationBinding,tag?:string,orbitalHand?:HandId,observations?:SkipObservations):string|null;
 cashout(submission:RoundCashoutSubmission,binding:ObservationBinding):string|null;
 updateMoney(amount:number,binding:ObservationBinding):string|null;
 changeDeckCard(operation:CardOperation,binding:ObservationBinding):string|null;
 updateHand(handId:HandId,base:{level:number;chips:number;mult:number}|null,runCount:number|null,binding:ObservationBinding):string|null;
 setVouchers(voucherIds:string[],binding:ObservationBinding):string|null;
 updateOwnedJoker(instanceId:string,patch:OwnedJokerPatch,binding:ObservationBinding):string|null;
 moveOwnedJoker(instanceId:string,delta:-1|1,binding:ObservationBinding):string|null;
 reorderOwnedJoker(instanceId:string,targetIndex:number,binding:ObservationBinding):string|null;
 sellOwnedJoker(instanceId:string,binding:ObservationBinding):string|null;
 removeOwnedJoker(instanceId:string,binding:ObservationBinding):string|null;
 addOwnedJoker(joker:{catalogId:string;edition:'base'|'foil'|'holographic'|'polychrome'|'negative';sellValue:number;stickers:Array<'eternal'|'perishable'|'rental'>},binding:ObservationBinding):string|null;
 changeConsumables(operations:ConsumableOperation[],binding:ObservationBinding):string|null;
 reorderOwnedConsumable(instanceId:string,targetIndex:number,binding:ObservationBinding):string|null;
 sellOwnedConsumable(instanceId:string,binding:ObservationBinding):string|null;
 useOwnedConsumable(instanceId:string,binding:ObservationBinding):string|null;
 useMoneyTarotDirect(instanceId:string,binding:ObservationBinding):string|null;
 buyShopOfferDirect(kind:ShopDragOfferKind,offerId:string,useNow:boolean,binding:ObservationBinding):string|null;
 confirmTarot(action:TarotAction):string|null;
 historyMove(kind:'undo'|'redo'):string|null;
 shop:Parameters<typeof mountGameShop>[1];
 openCollection(trigger:HTMLElement,onClose?:()=>void):void;
 compareBlind():void;
 lost():void;
}
/** A presentation of recorded observations. Opening it never plays or skips a blind. */
export function mountBlindScreen(options:BlindScreenOptions){
 const host=el('main','','blind-screen');host.id='blind-screen';host.dataset.page='blind';host.hidden=true;host.tabIndex=-1;host.setAttribute('aria-label',t('blind.aria.select'));
 const backgroundCanvas=el('canvas');backgroundCanvas.id='blind-background';backgroundCanvas.setAttribute('aria-hidden','true');
 const stage=el('div','','blind-stage');
 preloadOwnedJokerCatalog();host.append(backgroundCanvas,stage);document.getElementById('app-shell')!.append(host);
 const background=mountMenuBackground(backgroundCanvas),motion=matchMedia('(prefers-reduced-motion: reduce)');
 const applyMotion=()=>{let preference='system';try{preference=localStorage.getItem('balatro-advisor.menu-motion.v1')??'system';}catch{/* A visual preference does not block the table. */}background.setMotion(preference==='on'||preference==='system'&&!motion.matches);};
 motion.addEventListener('change',applyMotion);document.querySelector('#menu-settings')?.addEventListener('close',applyMotion);applyMotion();
 const side=el('aside','','blind-sidebar'),advisor=el('section','','blind-advisor'),avatar=el('div','','blind-advisor-avatar'),bubble=el('div','','blind-speech');
 avatar.append(jokerArt('j_joker',t('blind.advisorAvatar')));const title=el('strong'),reason=el('p');title.setAttribute('aria-live','polite');bubble.append(title,reason);advisor.append(avatar,bubble);
 const compare=el('button',t('blind.seeReasons'),'blind-compare');compare.type='button';compare.id='blind-compare';compare.hidden=true;compare.onclick=options.compareBlind;bubble.append(compare);
 const fitAdvisorSpeech=()=>{
  delete bubble.dataset.speechFit;
  delete bubble.dataset.speechScrollable;
  if(!bubble.isConnected||host.hidden||!bubble.clientHeight)return;
  const overflows=()=>reason.scrollHeight>reason.clientHeight+1||bubble.scrollHeight>bubble.clientHeight+1;
  for(const tier of ['compact','tight','micro'] as const){
   if(!overflows())break;
   bubble.dataset.speechFit=tier;
  }
  if(overflows())bubble.dataset.speechScrollable='true';
  reason.scrollTop=0;
 };
 let packAdvice:string|null=null,packHeading='',packInstructions='';
 const paintPackAdvice=()=>{
  if(host.dataset.mode!=='pack')return;
  title.textContent=packAdvice?t('advisor.packUse',{name:packAdvice}):packHeading;
  reason.textContent=packAdvice?'':packInstructions;
  fitAdvisorSpeech();
 };
 document.addEventListener('shop-plan-change',refresh);
 const info=el('button',t('blind.runInfo'),'blind-hud-button blind-info');info.type='button';info.id='blind-run-info';info.setAttribute('aria-haspopup','dialog');
 info.onclick=()=>openRunInfoDialog({
  snapshot:options.snapshot,
  updateHand:options.updateHand,
  setVouchers:options.setVouchers,
  pickBoss:(trigger,onDone)=>{const state=options.snapshot().state;if(state)openPicker('boss',trigger,state,false,'tags',onDone);},
  pickTag:(kind,trigger,onDone)=>{const state=options.snapshot().state;if(state)openPicker(kind,trigger,state,false,'tags',onDone);},
 });
 const settings=el('button',t('blind.options'),'blind-hud-button blind-options');settings.type='button';settings.id='blind-options';settings.setAttribute('aria-haspopup','dialog');
 settings.onclick=()=>openBlindOptionsDialog({
  snapshot:options.snapshot,
  getMotion:()=>{try{const v=localStorage.getItem('balatro-advisor.menu-motion.v1');return v==='on'||v==='off'?v:'system';}catch{return 'system';}},
  setMotion:(pref:MotionPreference)=>{
   let note:string|null=null;
   try{localStorage.setItem('balatro-advisor.menu-motion.v1',pref);}catch{note='Se aplicó el cambio, pero no se pudo recordar.';}
   const menuRadio=document.querySelector<HTMLInputElement>(`#menu-settings input[name="menu-motion"][value="${pref}"]`);
   if(menuRadio){menuRadio.checked=true;menuRadio.dispatchEvent(new Event('change',{bubbles:true}));}
   applyMotion();
   return note;
  },
  openCollection:onClose=>options.openCollection(settings,onClose),
  openCustomizeDeck:onClose=>openBlindDeckDialog({snapshot:options.snapshot,changeCard:options.changeDeckCard,...(onClose?{onClose}:{})}),
  undoLatest:()=>options.historyMove('undo'),
 });
 const stats=el('div','','blind-hud');const stat=(label:string,id:string,tone='')=>{const box=el('div','','blind-stat '+tone);box.append(el('span',label));const n=el('b');n.id=id;box.append(n);return {box,n};};
 const hands=stat(t('blind.hands'),'blind-hands','hands'),discards=stat(t('blind.discards'),'blind-discards','discards'),ante=stat(t('blind.ante'),'blind-ante','ante'),round=stat(t('blind.round'),'blind-round');
 const moneyBox=el('div','','blind-stat money');
 const moneyBtn=el('button','','blind-money-trigger');moneyBtn.id='blind-money-edit';moneyBtn.type='button';
 const moneyValue=el('b');moneyValue.id='blind-money';moneyBtn.append(moneyValue);
 const moneyForm=el('form','','blind-money-form');moneyForm.id='blind-money-form';moneyForm.noValidate=true;moneyForm.hidden=true;
 const moneyLabel=el('label',t('blind.moneyInputLabel'),'visually-hidden');moneyLabel.htmlFor='blind-money-input';
 const moneyPrefix=el('span','$','blind-money-prefix');moneyPrefix.setAttribute('aria-hidden','true');
 const moneyInput=el('input','','blind-money-input');moneyInput.id='blind-money-input';moneyInput.name='money';moneyInput.type='number';moneyInput.step='1';moneyInput.required=true;moneyInput.enterKeyHint='done';moneyInput.autocomplete='off';
 moneyForm.append(moneyLabel,moneyPrefix,moneyInput);moneyBox.append(moneyBtn,moneyForm);
 const historyControl=(kind:'undo'|'redo',icon:string,label:string)=>{
  const control=el('button',icon,'blind-history-control');control.id='blind-'+kind;control.type='button';control.disabled=true;
  control.title=label;control.setAttribute('aria-label',label);
  control.onclick=()=>{const problem=options.historyMove(kind);if(problem)error.textContent=problem;};
  return control;
 };
 const undo=historyControl('undo','↶',t('common.undo')),redo=historyControl('redo','↷',t('common.redo'));
 stats.append(hands.box,discards.box,moneyBox,ante.box,round.box,undo,redo);side.append(advisor,info,settings,stats);
 const tray=el('div','','blind-joker-tray');tray.id='blind-jokers';tray.setAttribute('role','group');tray.setAttribute('aria-label',t('blind.jokersAria'));const jokerCount=el('span','','blind-tray-count');tray.append(jokerCount);
 const consumables=el('div','','blind-consumable-tray');consumables.id='blind-consumables';consumables.setAttribute('role','group');consumables.setAttribute('aria-label',t('blind.consumablesAria'));const consumableCount=el('span','','blind-tray-count');consumables.append(consumableCount);
 const cards=el('div','','blind-cards'),deck=el('button','','blind-deck');deck.type='button';deck.id='blind-deck';deck.setAttribute('aria-haspopup','dialog');deck.setAttribute('aria-label',t('blind.deckAria'));const deckCount=el('span');deck.append(deckCount);
 deck.onclick=()=>openBlindDeckDialog({snapshot:options.snapshot,changeCard:options.changeDeckCard});
 const tagTray=el('ul','','blind-tag-tray');tagTray.id='blind-tags';tagTray.hidden=true;tagTray.setAttribute('aria-label',t('blind.tagsAria'));
 const error=el('p','','blind-screen-error');error.id='blind-screen-error';error.setAttribute('role','alert');
 const menu=el('a',t('blind.menu'),'blind-menu-link');menu.href='#menu';stage.append(side,tray,consumables,cards,deck,tagTray,error,menu);
 const cashout=mountRoundCashout(stage,{submit:options.cashout,lost:options.lost}),cashoutPanel=stage.querySelector<HTMLElement>('#round-cashout')!;cashoutPanel.hidden=true;
 const runSummary=mountRunSummaryOverlay(stage,{
  onNewRun:()=>{location.hash='setup';},
  onMainMenu:()=>{location.hash='menu';},
  onUndo:()=>options.historyMove('undo'),
 });
 let editingMoney=false,savingMoneyEdit=false,cancellingMoneyEdit=false;
 let moneyEditBinding:ObservationBinding|null=null,moneyInitialValue:number|undefined=undefined;
 const closeMoneyEditor=(restoreFocus:boolean)=>{
  if(!editingMoney)return;
  cancellingMoneyEdit=true;
  editingMoney=false;moneyEditBinding=null;moneyInitialValue=undefined;
  delete moneyBox.dataset.editing;
  moneyForm.hidden=true;moneyBtn.hidden=false;
  moneyInput.removeAttribute('aria-invalid');moneyInput.removeAttribute('aria-describedby');
  if(restoreFocus&&!moneyBtn.disabled)moneyBtn.focus({preventScroll:true});
  cancellingMoneyEdit=false;
 };
 const openMoneyEditor=()=>{
  const snap=options.snapshot(),st=snap.state;
  if(!snap.writable||snap.dirty||!st||st.phase==='finished'||st.phase==='unknown')return;
  editingMoney=true;cancellingMoneyEdit=false;
  moneyEditBinding={runId:st.runId,revision:st.revision};
  moneyInitialValue=value(st.observed.money);
  moneyBox.dataset.editing='true';
  moneyBtn.hidden=true;moneyForm.hidden=false;
  moneyInput.disabled=false;
  moneyInput.removeAttribute('aria-invalid');moneyInput.removeAttribute('aria-describedby');
  moneyInput.value=moneyInitialValue===undefined?'':String(moneyInitialValue);
  error.textContent='';
  moneyInput.focus({preventScroll:true});
  moneyInput.select();
 };
 const commitMoneyEdit=()=>{
  if(!editingMoney||!moneyEditBinding||savingMoneyEdit)return;
  const raw=moneyInput.value.trim();
  if(moneyInput.validity.badInput||!raw){
   moneyInput.setAttribute('aria-invalid','true');moneyInput.setAttribute('aria-describedby',error.id);
   error.textContent='Introduce un saldo en dólares enteros.';
   moneyInput.focus({preventScroll:true});
   return;
  }
  const nextMoney=Number(raw);
  if(!Number.isSafeInteger(nextMoney)){
   moneyInput.setAttribute('aria-invalid','true');moneyInput.setAttribute('aria-describedby',error.id);
   error.textContent='Introduce un saldo en dólares enteros.';
   moneyInput.focus({preventScroll:true});
   return;
  }
  if(nextMoney===moneyInitialValue){closeMoneyEditor(true);return;}
  const editBinding={...moneyEditBinding};
  savingMoneyEdit=true;cashout.expectLocalMoneyEdit(editBinding);
  let problem:string|null=null;
  try{problem=options.updateMoney(nextMoney,editBinding);}
  finally{cashout.clearExpectedLocalMoneyEdit();savingMoneyEdit=false;}
  if(problem){
   moneyInput.setAttribute('aria-invalid','true');moneyInput.setAttribute('aria-describedby',error.id);
   error.textContent=problem;
   moneyInput.focus({preventScroll:true});
   return;
  }
  closeMoneyEditor(true);
 };
 moneyBtn.onclick=openMoneyEditor;
 moneyInput.addEventListener('input',()=>{
  moneyInput.removeAttribute('aria-invalid');moneyInput.removeAttribute('aria-describedby');
  if(error.textContent)error.textContent='';
 });
 moneyInput.addEventListener('keydown',event=>{
  if(event.isComposing)return;
  if(event.key==='Enter'){
   event.preventDefault();
   commitMoneyEdit();
   return;
  }
  if(event.key==='Escape'){
   event.preventDefault();event.stopPropagation();
   error.textContent='';
   closeMoneyEditor(true);
  }
 });
 moneyForm.addEventListener('submit',event=>{event.preventDefault();commitMoneyEdit();});
 moneyForm.addEventListener('focusout',event=>{
  if(cancellingMoneyEdit||savingMoneyEdit||!editingMoney)return;
  const nextTarget=event.relatedTarget as HTMLElement|null;
  if(nextTarget&&moneyForm.contains(nextTarget))return;
  error.textContent='';
  closeMoneyEditor(false);
 });
 const shop=mountGameShop(stage,options.shop),shopPanel=stage.querySelector<HTMLElement>('#game-shop')!;shopPanel.hidden=true;
 const packScene=el('div','','blind-pack-scene');packScene.id='blind-pack-scene';packScene.hidden=true;stage.append(packScene);
 const openConsumables=(trigger:HTMLElement,initialInstanceId?:string,initialTargetTarotId?:string,openCatalogDirectly=false)=>openOwnedConsumablesDialog({
  initialInstanceId,initialTargetTarotId,openCatalogDirectly,snapshot:options.snapshot,
  changeConsumables:options.changeConsumables,sellConsumable:options.sellOwnedConsumable,
  useConsumable:options.useOwnedConsumable,confirmTarot:options.confirmTarot,
 },trigger);
 const withLocalCashoutSync=<T>(editBinding:ObservationBinding,fn:()=>T):T=>{
  cashout.expectLocalMoneyEdit(editBinding);
  try{return fn();}
  finally{cashout.clearExpectedLocalMoneyEdit();}
 };
 const mobileDrag=mountMobileDrag({
  host,stage,jokerTray:tray,consumableTray:consumables,
  snapshot:options.snapshot,
  closeShopInline:()=>{shop.closeExtraOffer();closeOwnedInlineControls();},
  reportError:message=>{error.textContent=message;},
  buyShopOffer:options.buyShopOfferDirect,
  sellOwnedJoker:(id,b)=>withLocalCashoutSync(b,()=>options.sellOwnedJoker(id,b)),
  reorderOwnedJoker:(id,idx,b)=>withLocalCashoutSync(b,()=>options.reorderOwnedJoker(id,idx,b)),
  sellOwnedConsumable:(id,b)=>withLocalCashoutSync(b,()=>options.sellOwnedConsumable(id,b)),
  reorderOwnedConsumable:(id,idx,b)=>withLocalCashoutSync(b,()=>options.reorderOwnedConsumable(id,idx,b)),
  useOwnedConsumable:(instanceId,mode,trigger,binding)=>{
   if(mode==='target_tarot'){openConsumables(trigger,instanceId,instanceId);return null;}
   if(mode==='money_tarot')return withLocalCashoutSync(binding,()=>options.useMoneyTarotDirect(instanceId,binding));
   return withLocalCashoutSync(binding,()=>options.useOwnedConsumable(instanceId,binding));
  },
 });
 // T05: Clicking any empty shaded area of the Joker or Consumable tray opens its add catalog directly.
 tray.addEventListener('click',event=>{
  if((event.target instanceof Element&&event.target.closest('button.blind-owned-card'))||mobileDrag.wasRecentDrag())return;
  const snap=options.snapshot();
  if(!snap.writable||snap.dirty||!snap.state||snap.state.phase==='finished')return;
  closeOwnedInlineControls();
  hideBalatroTooltip();
  openAddOwnedJokerDialog({snapshot:options.snapshot,addJoker:(draft,b)=>withLocalCashoutSync(b,()=>options.addOwnedJoker(draft,b))},tray);
 });
 consumables.addEventListener('click',event=>{
  if((event.target instanceof Element&&event.target.closest('button.blind-owned-consumable'))||mobileDrag.wasRecentDrag())return;
  const snap=options.snapshot();
  if(!snap.writable||snap.dirty||!snap.state||snap.state.phase==='finished')return;
  closeOwnedInlineControls();
  hideBalatroTooltip();
  openConsumables(consumables,undefined,undefined,true);
 });
 const picker=el('dialog','','blind-picker');picker.id='blind-picker';const heading=el('h2'),close=el('button',t('common.back'),'blind-picker-back');heading.id='blind-picker-title';heading.tabIndex=-1;picker.setAttribute('aria-labelledby',heading.id);close.type='button';const grid=el('div','','blind-picker-grid'),pickerError=el('p','','error');pickerError.setAttribute('role','alert');picker.append(heading,grid,pickerError,close);host.append(picker);close.onclick=()=>picker.close();
 picker.addEventListener('click',e=>{if(e.target===picker){const r=picker.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)picker.close();}});
 let returnFocus:HTMLElement|null=null,returnSelector='',pickerAfterClose:(()=>void)|null=null;
 picker.addEventListener('close',()=>{
  const done=pickerAfterClose;pickerAfterClose=null;
  if(done)done();
  if(returnFocus?.isConnected)returnFocus.focus({preventScroll:true});
  else host.querySelector<HTMLElement>(returnSelector||'[data-tag-slot],#blind-boss-picker')?.focus({preventScroll:true});
 });
 function openPicker(kind:Kind,button:HTMLElement,state:GameState,skipAfterChoose=false,mode:'tags'|'orbital'|'money'|'topup'='tags',afterClose?:()=>void){
  pickerAfterClose=afterClose??null;
  const loc=getLocale();
  const pickerTitle=kind==='boss'?t('blind.pickerBossTitle'):skipAfterChoose?(loc==='en'?`Skip tag for ${blindKindDisplayName(kind)}`:`Etiqueta al saltar la ciega ${kind==='small'?'pequeña':'grande'}`):(loc==='en'?`Tag for ${blindKindDisplayName(kind)}`:`Etiqueta de la ciega ${kind==='small'?'pequeña':'grande'}`);
  returnFocus=button;returnSelector=kind==='boss'?'#blind-boss-picker':skipAfterChoose?'[data-active="true"] .blind-select:not(:disabled)':`[data-tag-slot=${kind}]`;grid.replaceChildren();pickerError.textContent='';heading.textContent=pickerTitle;close.textContent=t('common.back');close.onclick=()=>picker.close();
  const binding={runId:state.runId,revision:state.revision};
  const choose=(id:string|null,orbitalHand?:HandId,observations?:SkipObservations)=>{
   const problem=kind==='boss'
    ?options.observeBoss(id??'',binding)
    :skipAfterChoose
     ?options.skip(binding,id??undefined,orbitalHand,observations)
     :options.observeTag(kind,id,binding,orbitalHand);
   if(problem){pickerError.textContent=problem;return;}
   if(skipAfterChoose)returnFocus=null;
   picker.close();refresh();
  };
  const reference=value(state.observed.nextBlind),stakeId=value(state.observed.stakeId)??'',eligible=(id:string)=>!!reference&&blindRequirement(reference.ante,'boss',id,value(state.observed.deckId)??'',stakeId).ok;
  if(kind==='boss')for(const boss of [...BOSS_CATALOG].sort((a,b)=>Number(eligible(b.id))-Number(eligible(a.id)))){const b=el('button','','blind-picker-item boss-picker-item');b.type='button';b.dataset.bossChoice=boss.id;const text=el('span','','boss-picker-copy'),current=value(state.observed.nextBlind),required=current?blindRequirement(current.ante,'boss',boss.id,value(state.observed.deckId)??'',stakeId):null;
   const bName=bossDisplayName(boss.id,loc),bossDesc=el('span');setBalatroEntityText(bossDesc,boss.id,bossDisplayDescription(boss.id,loc),{inline:true,surface:'dark'});
   text.append(el('strong',bName),bossDesc,el('small',loc==='en'?`Target ×${boss.multiplier} · reward $${boss.reward} · ${boss.showdown?'final boss':`Ante ${boss.minAnte}+`}`:`Objetivo ×${boss.multiplier} · premio $${boss.reward} · ${boss.showdown?'jefe final':`ante ${boss.minAnte}+`}`));if(required?.ok)text.append(el('small',loc==='en'?`${formatNumber(required.target)} chips at this Ante`:`${formatNumber(required.target)} fichas en este ante`));else if(required&&!required.ok){b.disabled=true;b.title=required.error.message;}
   b.append(blindArt(boss.artId,bName),text);b.onclick=()=>choose(boss.id);grid.append(b);}
  else {
   const renderOrbitalHands=()=>{
    grid.replaceChildren();pickerError.textContent='';heading.textContent=t('blind.pickerOrbitalTitle');close.onclick=mode==='orbital'?()=>picker.close():renderTags;
    const selected=reference?observedOrbitalHand(state,{ante:reference.ante,kind}):undefined;
    const choice=(hand?:HandId)=>{
     const b=el('button',hand?handDisplayName(hand,loc):t('common.unrecorded'),'blind-picker-item');b.type='button';b.dataset.orbitalHand=hand??'unknown';
     b.setAttribute('aria-pressed',String(hand===selected));b.onclick=()=>choose('tag_orbital',hand);grid.append(b);
    };
    for(const hand of Object.keys(handNames) as HandId[])choice(hand);
    if(!skipAfterChoose)choice();
    heading.focus({preventScroll:true});picker.scrollTop=0;
   };
   const renderSkipBalance=(id:string)=>{
    grid.replaceChildren();pickerError.textContent='';heading.textContent=tagDisplayName(id,loc)||t('blind.pickerMoneyTitle');
    close.onclick=mode==='money'?()=>picker.close():renderTags;
    const form=el('form','','blind-skip-balance'),label=el('label',loc==='en'?'Balance after skip ($)':'Saldo después del salto ($)');form.noValidate=true;
    const field=el('input');field.id='blind-skip-money';field.name='observed-money-after';label.htmlFor=field.id;field.type='number';field.inputMode='numeric';field.step='1';field.required=true;
    const hint=el('p',loc==='en'?'Enter the balance shown in Balatro after collecting the tag.':'Anota el saldo que muestra Balatro después de cobrar la etiqueta.');hint.id='blind-skip-money-hint';
    field.setAttribute('aria-describedby',hint.id);field.addEventListener('input',()=>field.removeAttribute('aria-invalid'));label.append(field);
    const submit=el('button',t('blind.pickerSaveSkip'),'blind-picker-item');submit.type='submit';
    form.append(hint,label,submit);grid.append(form);
    form.onsubmit=event=>{
     event.preventDefault();const raw=field.value.trim(),balance=Number(raw);
     if(!raw||field.validity.badInput||!Number.isSafeInteger(balance)){field.setAttribute('aria-invalid','true');pickerError.textContent=t('blind.moneyError');field.focus();return;}
     choose(id,undefined,{observedMoneyAfter:balance});
    };
    if(picker.open)field.focus({preventScroll:true});picker.scrollTop=0;
   };
   const renderTopUp=()=>{
    grid.replaceChildren();pickerError.textContent='';heading.textContent=tagDisplayName(TOP_UP_TAG,loc)||t('blind.pickerTopUpTitle');
    close.onclick=mode==='topup'?()=>picker.close():renderTags;
    grid.append(topUpObservationView(state,topUpJokers=>choose(TOP_UP_TAG,undefined,{topUpJokers})));
    if(picker.open)(picker.querySelector<HTMLElement>('#blind-top-up-search:not(:disabled)')??heading).focus({preventScroll:true});
    picker.scrollTop=0;
   };
   const renderTags=()=>{
    grid.replaceChildren();pickerError.textContent='';heading.textContent=pickerTitle;close.onclick=()=>picker.close();
    if(!skipAfterChoose){const clear=el('button',t('common.unrecorded'),'blind-picker-item');clear.type='button';clear.onclick=()=>choose(null);grid.append(clear);}
    for(const tag of TAGS){const tName=tagDisplayName(tag.id,loc);const b=el('button','','blind-picker-item');b.type='button';b.dataset.tagChoice=tag.id;b.append(tagArt(tag.id,tName),el('span',tName));b.onclick=()=>{
     if(tag.id==='tag_orbital')renderOrbitalHands();
     else if(skipAfterChoose&&state.schemaVersion==='0.2'&&quoteSkipMoney(state,tag.id).status==='needs_observation')renderSkipBalance(tag.id);
     else if(skipAfterChoose&&tag.id===TOP_UP_TAG&&topUpRoom(state)!==0)renderTopUp();
     else choose(tag.id);
    };grid.append(b);}
    if(picker.open)heading.focus({preventScroll:true});picker.scrollTop=0;
   };
   if(mode==='orbital')renderOrbitalHands();
   else if(mode==='money'&&state.schemaVersion==='0.2'&&state.phase==='blind_select'&&state.phaseData.skipTag.status==='known')renderSkipBalance(state.phaseData.skipTag.value);
   else if(mode==='topup')renderTopUp();
   else renderTags();
  }
  picker.showModal();(picker.querySelector<HTMLElement>('#blind-skip-money,#blind-top-up-search:not(:disabled)')??heading).focus({preventScroll:true});picker.scrollTop=0;
 }
 let rendered='',transitionTimer:ReturnType<typeof setTimeout>|undefined,blindTransitionTimer:ReturnType<typeof setTimeout>|undefined,packTransitionTimer:ReturnType<typeof setTimeout>|undefined;
 const finishShopTransition=()=>{cashoutPanel.hidden=true;host.classList.remove('cashout-to-shop','pack-to-shop');};
 const finishPackTransition=()=>{clearTimeout(packTransitionTimer);host.classList.remove('shop-to-pack');if(host.dataset.mode==='pack')shopPanel.hidden=true;};
 shopPanel.addEventListener('animationend',event=>{
  if(event.target!==shopPanel)return;
  if(event.animationName==='game-shop-rise')finishShopTransition();
  if(event.animationName==='game-shop-drop'&&host.dataset.mode==='pack')finishPackTransition();
 });
 const focusCurrentBlind=()=>{if(location.hash==='#blind'&&host.dataset.mode==='select')cards.querySelector<HTMLButtonElement>('[data-active="true"] .blind-select:not(:disabled)')?.focus({preventScroll:true});};
 const finishBlindTransition=()=>{shopPanel.hidden=true;host.classList.remove('shop-to-blind');cards.inert=host.dataset.mode!=='select';focusCurrentBlind();};
 cards.addEventListener('animationend',event=>{if(event.target===cards&&event.animationName==='game-blinds-rise')finishBlindTransition();});
 const adviceView=createBlindGuidanceView();
 function refreshAdvice(){
  const state=options.snapshot().state;
  if(location.hash!=='#blind'||state?.phase!=='blind_select'){adviceView.cancel();bubble.removeAttribute('aria-busy');return;}
  const {guidance,pending}=adviceView.read(state,currentBlindAnswers(state),refreshAdvice);
  const summary=!pending&&guidance.ok?compactBlindGuidance(guidance.value):null;
  bubble.setAttribute('aria-busy',String(pending));
  title.textContent=pending?t('advisor.calculating'):summary?.title??(getLocale()==='en'?'Check blind':'Revisa la ciega');
  reason.textContent=pending?'':summary?.reason??t('advisor.completeBlindData');
  fitAdvisorSpeech();
 }
 function refreshDiagnosis(){
  const snapshot=options.snapshot(),state=snapshot.state;
  if(location.hash!=='#blind')return;
  const view=options.diagnosis(),result=view.status==='ready'?view.result:null;
  const priority=result?.diagnosis.priority;
  const visible=!snapshot.dirty&&(state?.phase==='shop'||state?.phase==='blind_select');
  bubble.dataset.diagnosisState=visible?view.status:'idle';
  if(!visible||!priority)delete bubble.dataset.runPriority;
  else bubble.dataset.runPriority=priority;
  if(state?.phase!=='shop')return;
  const advice=shop.advice(),plan=currentShopPlan(state);
  const choice=advice?.status==='conditional'&&advice.choices.length===1?advice.choices[0]:null;
  const shelf=state.schemaVersion==='0.2'?value(state.observed.shop):undefined;
  const hasOffers=Boolean(shelf?.cardOffers.length||shelf?.voucherOffers?.length||shelf?.packOffers?.length);
  const pending=view.status==='pending'&&!snapshot.dirty&&plan?.need!=='save';
  const proposed=result?.shop;
  const manual=!snapshot.dirty&&!pending&&!!plan&&(plan.need==='save'||!proposed||!result?.diagnosis.next&&(!!choice||proposed.kind!=='compare'));
  const recommendation=!snapshot.dirty&&!pending&&!manual&&(hasOffers||proposed?.kind==='plan'||proposed?.kind==='reroll'||proposed?.kind==='compare'||shelf?.ignoredOtherOffers.length===0)
   ?proposed??null:null;
  shop.paintAdvice(recommendation,pending,manual);
  bubble.setAttribute('aria-busy',String(pending));
  if(snapshot.dirty){title.textContent=t('blind.dirtySaveTitle');reason.textContent=t('blind.dirtySaveReason');}
  else if(pending){title.textContent=t('advisor.calculating');reason.textContent='';}
  else if(recommendation?.kind==='buy'){
   const offer=shelf?.cardOffers.find(item=>item.offerId===recommendation.offerId);
   const voucher=shelf?.voucherOffers?.find(item=>item.offerId===recommendation.offerId);
   const name=offer?ALL_JOKER_FACTS[offer.catalogId]?.name??offer.label:voucher?voucherDisplayName(voucher.catalogId):t('advisor.theVoucher');
   title.textContent=t('advisor.buyTitle',{name});
   reason.textContent=translateAdvisorText(recommendation.reason)+' '+t('advisor.moneyLeft',{money:recommendation.moneyAfter});
  }
  else if(recommendation?.kind==='hold'){title.textContent=t('advisor.holdTitle');reason.textContent=translateAdvisorText(recommendation.reason);}
  else if(recommendation?.kind==='reroll'){title.textContent=t('advisor.rerollTitle');reason.textContent=translateAdvisorText(recommendation.reason);}
  else if(recommendation?.kind==='compare'){title.textContent=recommendation.title?translateAdvisorText(recommendation.title):t('advisor.compareFallbackTitle');reason.textContent=translateAdvisorText(recommendation.reason);}
  else if(recommendation?.kind==='plan'){
   title.textContent=translateAdvisorText(recommendation.title);
   reason.textContent=translateAdvisorText(recommendation.reason)
    +(recommendation.moneyAfter===null?'':' '+t('advisor.moneyLeftAfterExit',{money:recommendation.moneyAfter}));
  }
  else if(recommendation?.kind==='pack'){
   const offer=shelf?.packOffers?.find(item=>item.offerId===recommendation.offerId);
   const name=offer?boosterDisplayName(offer.catalogId):t('advisor.thePack');
   title.textContent=t(recommendation.free?'advisor.openPackTitle':'advisor.considerPackTitle',{name});
   reason.textContent=translateAdvisorText(recommendation.reason);
  }
  else if(manual&&choice?.id==='hold'){title.textContent=t('advisor.holdTitle');reason.textContent=advice?.planReason?translateAdvisorText(advice.planReason):t('advisor.holdFallback');}
  else if(manual&&choice?.id==='reroll'){title.textContent=t('advisor.rerollManualTitle');reason.textContent=t('advisor.rerollManualReason',{price:choice.price??'?',moneyAfter:choice.moneyAfter??'?'});}
  else if(manual&&choice){
   title.textContent=t('advisor.buyTitle',{name:choice.title});reason.textContent=choice.moneyAfter===null?t('advisor.manualFit'):t('advisor.manualFitMoney',{money:choice.moneyAfter});
  }
  else if(!hasOffers){title.textContent=t('advisor.registerOffersTitle');reason.textContent=result?.diagnosis.reason?translateAdvisorText(result.diagnosis.reason):t('advisor.registerOffersReason');}
  else {title.textContent=t('advisor.compareFallbackTitle');reason.textContent=view.status==='unavailable'
   ?translateAdvisorText(view.reason)
   :result?.diagnosis.reason?translateAdvisorText(result.diagnosis.reason):t('advisor.reviewOffersFallback');}
  bubble.scrollTop=0;
  fitAdvisorSpeech();
 }
 function refresh(){
  const snapshot=options.snapshot(),state=snapshot.state;
  const route=location.hash;
  if(route!=='#blind'&&route!=='#pack'){shop.cancelAdvice();rendered='';return;}
  const activeRoute=savedRunRoute(state);
  if(route!=='#'+activeRoute){adviceView.cancel();shop.cancelAdvice();location.hash=activeRoute;return;}
  if(state?.phase!=='shop')shop.cancelAdvice();
  const answers=state?currentBlindAnswers(state):undefined;
  const loc=getLocale();
  const token=JSON.stringify([loc,snapshot,answers,state?currentShopPlan(state):null]);if(token===rendered)return;rendered=token;
  compare.hidden=true;
  error.textContent='';if(!state){refreshAdvice();title.textContent=t('blind.chooseDeckTitle');reason.textContent=t('blind.chooseDeckReason');cards.replaceChildren();return;}
  const finished=state.schemaVersion==='0.2'&&state.phase==='finished'&&(state.phaseData.outcome==='lost'||state.phaseData.outcome==='won');
  const settling=state.phase==='in_round'||state.phase==='cashout',shopping=state.phase==='shop',selecting=state.phase==='blind_select',packing=state.phase==='open_pack',previousMode=host.dataset.mode,animate=settling&&previousMode==='select',enteringShop=shopping&&previousMode==='cashout'&&!motion.matches,enteringBlinds=selecting&&previousMode==='shop'&&!motion.matches;
  const pack=state.schemaVersion==='0.2'&&state.phase==='open_pack'?state.phaseData.context:undefined;
  const packDefinition=BOOSTER_CATALOG.find(entry=>entry.id===pack?.catalogId);
  host.dataset.mode=finished?'finished':packing?'pack':shopping?'shop':settling?'cashout':'select';
  host.setAttribute('aria-label',t(finished?'blind.aria.finished':packing?'blind.aria.pack':shopping?'blind.aria.shop':settling?'blind.aria.cashout':'blind.aria.select'));
  if(packing)host.dataset.packFamily=packDefinition?.family??'unknown';else delete host.dataset.packFamily;
  packScene.hidden=!packing;
  if(packing&&previousMode!=='pack')packScene.scrollTop=0;
  if(!packing){clearTimeout(packTransitionTimer);host.classList.remove('shop-to-pack');}
  if(packing&&previousMode==='shop'&&!motion.matches){
   host.classList.add('shop-to-pack');
   packTransitionTimer=setTimeout(()=>{if(!shopPanel.getAnimations().some(animation=>animation.playState==='paused'))finishPackTransition();},1500);
  }
  if(shopping&&previousMode==='pack'&&!motion.matches)host.classList.add('pack-to-shop');
  else if(!shopping)host.classList.remove('pack-to-shop');
  if(!selecting){clearTimeout(blindTransitionTimer);host.classList.remove('shop-to-blind');}
  shopPanel.hidden=!shopping&&!host.classList.contains('shop-to-blind')&&!host.classList.contains('shop-to-pack');shopPanel.inert=!shopping;cards.inert=!selecting||host.classList.contains('shop-to-blind');
  if(enteringShop){clearTimeout(transitionTimer);host.classList.add('cashout-to-shop');cashoutPanel.hidden=false;cashoutPanel.inert=true;cashout.handsLog.hidden=true;transitionTimer=setTimeout(()=>{if(!shopPanel.getAnimations().some(animation=>animation.playState==='paused'))finishShopTransition();},1500);}
  else if(!shopping||!host.classList.contains('cashout-to-shop')){clearTimeout(transitionTimer);host.classList.remove('cashout-to-shop');cashoutPanel.hidden=!settling;cashoutPanel.inert=!settling;cashout.handsLog.hidden=!settling;cashout.handsLog.inert=!settling;}
  if(shopping&&previousMode==='pack'&&!motion.matches)transitionTimer=setTimeout(finishShopTransition,800);
  if(enteringBlinds){clearTimeout(blindTransitionTimer);host.classList.add('shop-to-blind');shopPanel.hidden=false;cards.inert=true;blindTransitionTimer=setTimeout(()=>{if(!cards.getAnimations().some(animation=>animation.playState==='paused'))finishBlindTransition();},1500);}
  if(animate)host.classList.add('blind-to-cashout');else if(!settling)host.classList.remove('blind-to-cashout');
  const current=value(state.observed.nextBlind),origin=state.schemaVersion==='0.2'&&state.phase==='shop'?value(state.phaseData.origin):value(pack?.shopOrigin),anteValue=origin?.ante??current?.ante,deckId=value(state.observed.deckId)??'',stakeId=value(state.observed.stakeId)??'',writable=snapshot.writable&&!snapshot.dirty;
  runSummary.refresh(state,snapshot.history,writable);
  if(finished){closeOwnedInlineControls();hideBalatroTooltip();mobileDrag.cancel();}
  const history=historyTargets(snapshot.history);undo.disabled=!writable||!history.undo;redo.disabled=!writable||!history.redo;
  compare.hidden=!selecting||!current||current.kind==='boss';
  refreshAdvice();
  if(settling){title.textContent=t('advisor.cashoutTitle');reason.textContent=t('advisor.cashoutReason');fitAdvisorSpeech();}
  if(packing){
   delete bubble.dataset.runPriority;bubble.dataset.diagnosisState='idle';
   packHeading=packDefinition?boosterDisplayName(packDefinition.id):t('advisor.packFallbackTitle');
   packInstructions=t(pack?.contents.status==='known'?'advisor.packReviewPrompt':'advisor.packRecordPrompt');
   paintPackAdvice();
  }
  bubble.dataset.basis='heuristic';
  hands.n.textContent=String(state.phase==='in_round'?value(state.phaseData.handsRemaining)??'—':settling?'—':value(state.observed.resources.handsPerRound)??'—');discards.n.textContent=String(state.phase==='in_round'?value(state.phaseData.discardsRemaining)??'—':settling?'—':value(state.observed.resources.discardsPerRound)??'—');
  const currentMoney=value(state.observed.money),moneyText=currentMoney===undefined?'$—':currentMoney<0?'-$'+Math.abs(currentMoney):'$'+currentMoney;
  const canEditMoney=writable&&state.phase!=='finished'&&state.phase!=='unknown';
  moneyValue.textContent=moneyText;moneyBtn.disabled=!canEditMoney;
  moneyBtn.setAttribute('aria-label',t(canEditMoney?'blind.moneyEditAria':'blind.moneyReadOnlyAria',{money:moneyText}));
  moneyBtn.title=t(canEditMoney?'blind.moneyEditTitle':'blind.moneyReadOnlyTitle');
  if(editingMoney&&!savingMoneyEdit&&(!canEditMoney||moneyEditBinding?.runId!==state.runId||moneyEditBinding?.revision!==state.revision))closeMoneyEditor(false);
  ante.n.textContent=(anteValue??'—')+'/8';
  const skipped=value(value(state.observed.jokerContext)?.blindsSkipped),roundRef=origin??current;round.n.textContent=roundRef&&skipped!==undefined?String(Math.max(0,(roundRef.ante-1)*3+({small:0,big:1,boss:2}[roundRef.kind])-skipped+(settling||origin?1:0))):'—';round.box.title=t('blind.roundTitle');
  const owned=value(state.observed.jokers);
  const jokerButtons=(owned??[]).map(joker=>{
   const name=ALL_JOKER_FACTS[joker.catalogId]?.name??joker.catalogId;
   const btn=el('button','','blind-owned-card');btn.type='button';
   btn.dataset.ownedJoker=joker.instanceId;btn.dataset.jokerCatalog=joker.catalogId;
   const ed=value(joker.edition)??'base';if(ed!=='base')btn.dataset.jokerEdition=ed;
   btn.setAttribute('aria-haspopup','dialog');
   btn.setAttribute('aria-label',t('blind.manageJokerAria',{name}));
   btn.append(jokerArt(engineArt[joker.catalogId]??'j_joker',name));
   let stopPreview:(()=>void)|undefined;
   const hide=()=>{stopPreview?.();stopPreview=undefined;};
   const show=()=>{
    hide();
    if(host.dataset.mobileDragging==='true')return;
    stopPreview=previewShopJoker({
     offerId:joker.instanceId,catalogId:joker.catalogId,price:value(joker.sellValue)??null,
     edition:ed,stickers:[...(value(joker.stickers)??[])],counters:joker.counters,
    },btn);
   };
   btn.onpointerenter=event=>{if(event.pointerType!=='touch')show();};
   btn.onpointerleave=hide;
   btn.onfocus=()=>{if(matchMedia('(pointer: coarse)').matches&&matchMedia('(hover: none)').matches)return;show();};
   btn.onblur=hide;
   btn.onclick=()=>{
    hide();
    shop.closeExtraOffer();
    openOwnedJokerInline({
     instanceId:joker.instanceId,trigger:btn,snapshot:options.snapshot,
     updateJoker:(id,patch,b)=>withLocalCashoutSync(b,()=>options.updateOwnedJoker(id,patch,b)),
     sellJoker:(id,b)=>withLocalCashoutSync(b,()=>options.sellOwnedJoker(id,b)),
     removeJoker:(id,b)=>withLocalCashoutSync(b,()=>options.removeOwnedJoker(id,b)),
     reportError:msg=>{error.textContent=msg;},
    });
   };
   return btn;
  });
  tray.dataset.clickable=String(writable&&state.phase!=='finished');
  tray.title=writable&&state.phase!=='finished'?t('blind.jokersAddTitle'):'';
  tray.replaceChildren(jokerCount,...jokerButtons);
  jokerCount.textContent=(owned?.length??'—')+'/'+(value(state.observed.resources.jokerSlots)??'—');
  const context=value(state.observed.jokerContext),items=value(context?.consumables);consumableCount.textContent=(items?.length??'—')+'/'+(value(context?.consumableSlots)??'—');
  const consumableButtons=(items??[]).map(item=>{
   const art=consumableArt.get(item.catalogId);
   const label=consumableLabel(item.catalogId);
   const btn=el('button','','blind-owned-consumable');btn.type='button';
   btn.dataset.ownedConsumable=item.instanceId;btn.setAttribute('aria-haspopup','dialog');
   btn.setAttribute('aria-label',t('blind.manageConsumableAria',{name:label}));
   if(art){
    const icon=collectionArt(art);
    if(item.edition==='negative')icon.dataset.edition='negative';
    btn.append(icon);
   }else btn.append(el('span',label.slice(0,3),'blind-consumable-fallback'));
   attachHoverFocusTooltip(btn,()=>buildConsumableTooltipSpec(item.catalogId,state,item.edition));
   btn.onclick=()=>{
    hideBalatroTooltip();
    shop.closeExtraOffer();
    openOwnedConsumableInline({
     instanceId:item.instanceId,trigger:btn,snapshot:options.snapshot,
     changeConsumables:options.changeConsumables,
     sellConsumable:options.sellOwnedConsumable,
     useConsumable:options.useOwnedConsumable,
     useMoneyTarot:options.useMoneyTarotDirect,
     openTargetTarot:(id,trig)=>openConsumables(trig,id,id),
     reportError:msg=>{error.textContent=msg;},
    });
   };
   return btn;
  });
  consumables.dataset.clickable=String(writable&&state.phase!=='finished');
  consumables.title=writable&&state.phase!=='finished'?t('blind.consumablesAddTitle'):'';
  consumables.replaceChildren(consumableCount,...consumableButtons);
  deck.querySelector('.deck-art')?.remove();deck.prepend(deckArt(deckId,deckDisplayName(deckId)));
  const composition=value(state.observed.deck),count=composition?('cards'in composition?composition.cards.length:52):undefined,held=value(pack?.heldCardIds);
  deckCount.textContent=count===undefined?'—':held===undefined?String(count):Math.max(0,count-held.length)+'/'+count;
  const queuedTags=value(context?.tags)??[];
  tagTray.replaceChildren();tagTray.hidden=!queuedTags.length;
  for(const [index,tagId] of queuedTags.entries()){
   const tagName=tagDisplayName(tagId);
   const badge=el('li','','blind-queued-tag');badge.dataset.queuedTag=tagId;
   const button=el('button','','blind-queued-tag-button');button.type='button';button.disabled=!writable;
   button.setAttribute('aria-label',t('blind.queuedTagAria',{name:tagName}));button.setAttribute('aria-keyshortcuts','Delete');
   attachHoverFocusTooltip(button,()=>buildTagTooltipSpec(tagId),{touchInspect:'tap'});
   const remove=()=>{
    hideBalatroTooltip();
    const problem=options.removeQueuedTag(index,tagId,{runId:state.runId,revision:state.revision});
    if(problem){error.textContent=problem;return;}
    const nextButtons=tagTray.querySelectorAll<HTMLButtonElement>('.blind-queued-tag-button');
    (nextButtons[index]??nextButtons[index-1]??deck).focus({preventScroll:true});
   };
   button.ondblclick=remove;
   button.onclick=event=>{if(event.detail===0)remove();};
   button.onkeydown=event=>{if(event.key==='Delete'){event.preventDefault();remove();}};
   button.append(tagArt(tagId,tagName));badge.append(button);tagTray.append(badge);
  }
  if(finished){if(picker.open)picker.close();return;}
  if(packing){if(picker.open)picker.close();return;}
  if(shopping){
   shop.refresh(state,writable,snapshot.dirty);refreshDiagnosis();
   if(picker.open)picker.close();
   if(snapshot.dirty)error.textContent=t('blind.dirtyShop');
   return;
  }
  refreshDiagnosis();
  if(settling){cashout.refresh(state,writable);if(picker.open)picker.close();if(snapshot.dirty)error.textContent=t('blind.dirtyCashout');return;}
  cards.replaceChildren();const boss=value(state.observed.visibleBoss),visibleBoss=boss?.ante===anteValue?boss:current?.kind==='boss'?current:undefined;
  for(const kind of ['small','big','boss'] as const){
   const active=current?.kind===kind,past=!!current&&(['small','big','boss'].indexOf(kind)<['small','big','boss'].indexOf(current.kind)),id=kind==='boss'?value(visibleBoss?.bossId):kind,definition=kind==='boss'&&id?bossDefinition(id):undefined,name=kind==='boss'?(definition?bossDisplayName(definition.id):id??t('blind.boss')):blindKindDisplayName(kind);
   const card=el('section','','blind-card blind-card-'+kind);card.dataset.kind=kind;card.dataset.active=String(active);card.dataset.past=String(past);
   const select=el('button',t(past?'blind.past':active?'blind.select':'blind.upcoming'),'blind-select');select.type='button';select.id='blind-select-'+kind;select.disabled=!active||!writable;select.title=active?t('blind.selectTitle'):'';select.onclick=()=>{const problem=options.select({runId:state.runId,revision:state.revision});if(problem){error.textContent=problem;return;}cashout.focus();};
   const band=el('div',name,'blind-name'),portrait=kind==='boss'?el('button','','blind-boss-portrait'):el('div','','blind-chip');
   if(portrait instanceof HTMLButtonElement){portrait.type='button';portrait.id='blind-boss-picker';portrait.disabled=!writable||!current;portrait.setAttribute('aria-label',id?t('blind.changeBoss',{name}):t('blind.pickBoss'));portrait.onclick=()=>openPicker('boss',portrait,state);}
   if(id)portrait.append(blindArt(definition?.artId??id,name));else portrait.append(el('span','','blind-pixel-plus'));
   const amounts=el('div','','blind-amounts');let target:number|undefined,reward:number|undefined;
   if(active){target=value(current.target);reward=value(current.reward);}else if(kind==='boss'){target=value(visibleBoss?.target);reward=value(visibleBoss?.reward);}else if(anteValue!==undefined){const requirement=blindRequirement(anteValue,kind,'none',deckId,stakeId);if(requirement.ok){target=requirement.target;reward=requirement.reward;}}
   if(kind==='boss'&&id){const calculated=anteValue===undefined?null:blindRequirement(anteValue,'boss',id,deckId,stakeId);if(calculated?.ok){target??=calculated.target;reward??=calculated.reward;}if(definition){const effect=el('p','','blind-boss-effect');setBalatroEntityText(effect,definition.id,bossDisplayShort(definition.id),{inline:true,surface:'dark'});effect.title=bossDisplayDescription(definition.id);amounts.append(effect);}else amounts.append(el('p',t('blind.bossUnknown'),'blind-boss-effect'));}
   const rewardText=reward===undefined?'—':reward<=8?'$'.repeat(reward):'$'+formatNumber(reward);
   const amount=el('strong',target===undefined?'—':formatNumber(target),'blind-score-target');amount.dataset.target=target===undefined?'unknown':String(target);amounts.append(el('span',t('blind.scoreAtLeast')),amount,el('span',t('blind.reward',{reward:rewardText}),'blind-reward'));
   card.append(select,band,portrait,amounts);
   if(kind!=='boss'){
    const row=el('div','','blind-skip-row'),slot=el('button','','blind-tag-slot');slot.type='button';slot.dataset.tagSlot=kind;
    const saved=state.schemaVersion==='0.2'?state.blindTags?.find(t=>t.ante===anteValue&&t.kind===kind)?.tag:undefined;
    const tag=active&&state.schemaVersion==='0.2'&&state.phase==='blind_select'?value(state.phaseData.skipTag):value(saved);
    const orbital=tag==='tag_orbital'&&anteValue!==undefined?observedOrbitalHand(state,{ante:anteValue,kind}):undefined;
    const tagName=tag?tagDisplayName(tag):'';
    const tagLabel=orbital?`${tagName} · ${handDisplayName(orbital)}`:tagName;
    slot.dataset.empty=String(!tag);slot.setAttribute('aria-label',tag?t('blind.changeTag',{name:tagLabel}):t('blind.pickTag',{kind:blindKindDisplayName(kind)}));if(!tag)slot.title=t('blind.addTagTitle');slot.disabled=!writable||past||!current;slot.append(tag?tagArt(tag,tagLabel):el('span','','blind-pixel-plus'));
    if(tag)attachHoverFocusTooltip(slot,()=>buildTagTooltipSpec(tag,orbital),{touchInspect:'longpress'});
    slot.onclick=()=>{hideBalatroTooltip();openPicker(kind,slot,state);};
    const skip=el('button',t('blind.skipBlind'),'blind-skip');skip.type='button';skip.id='blind-skip-'+kind;skip.disabled=!active||!writable;skip.title=t('blind.skipBlindTitle');
    skip.onclick=()=>{
     if(!tag){openPicker(kind,skip,state,true);return;}
     if(tag==='tag_orbital'&&orbital===undefined){openPicker(kind,skip,state,true,'orbital');return;}
     if(state.schemaVersion==='0.2'&&quoteSkipMoney(state,tag).status==='needs_observation'){openPicker(kind,skip,state,true,'money');return;}
     if(tag===TOP_UP_TAG&&topUpRoom(state)!==0){openPicker(kind,skip,state,true,'topup');return;}
     const problem=options.skip({runId:state.runId,revision:state.revision});
     if(problem){error.textContent=problem;return;}
     focusCurrentBlind();
    };
    row.append(slot,skip);card.append(el('div',t('common.or'),'blind-or'),row);
   }else {const next=el('div','','blind-up-ante');next.append(el('strong',t('blind.upAnte')),el('span',t('blind.raiseBlinds')),el('span',t('blind.refreshBlinds')));card.append(next);}
   cards.append(card);
  }
  if(previousMode==='shop'&&!enteringBlinds)focusCurrentBlind();
  if(snapshot.dirty)error.textContent=t('blind.dirtySelect');
 }
 const touchLayout=matchMedia('(pointer: coarse)');
 const resize=()=>{
  const frame=document.getElementById('app-viewport')!;
  const width=frame.clientWidth,height=frame.clientHeight;
  if(!width||!height)return;
  // Fit one uniformly scaled table. Desktop keeps the 960×600 reference board;
  // mobile uses a tighter 910×510 base and stretches across the full viewport width.
  const desktop=width>=960&&height>=540&&!touchLayout.matches;
  const scale=desktop
   ?Math.min(width/960,height/600)
   :Math.min(width/910,height/510);
  stage.dataset.layout=desktop?'desktop':'compact';
  stage.style.setProperty('--blind-scale',String(scale));
  stage.style.setProperty('--blind-stage-width',desktop?'960px':`${width/scale}px`);
  stage.style.setProperty('--blind-stage-height',`${height/scale}px`);
  mobileDrag.sync();
  fitAdvisorSpeech();
 };
 touchLayout.addEventListener('change',resize);
 const observer=new ResizeObserver(resize);observer.observe(document.getElementById('app-viewport')!);window.addEventListener('hashchange',()=>{
  const active=location.hash==='#blind'||location.hash==='#pack';
  background.setActive(active);
  if(active){
   refresh();resize();
   refreshDiagnosis();
   if(options.snapshot().state?.phase!=='shop')refreshAdvice();
  }else{
   if(picker.open)picker.close();
   if(editingMoney)closeMoneyEditor(false);
   closeOwnedInlineControls();
   hideBalatroTooltip();
   mobileDrag.cancel();
   shop.cancelAdvice();rendered='';
   refreshAdvice();
  }
 });resize();
 onLocaleChange(()=>{
  compare.textContent=t('blind.seeReasons');
  info.textContent=t('blind.runInfo');
  settings.textContent=t('blind.options');
  menu.textContent=t('blind.menu');
  hands.box.querySelector('span')!.textContent=t('blind.hands');
  discards.box.querySelector('span')!.textContent=t('blind.discards');
  ante.box.querySelector('span')!.textContent=t('blind.ante');
  round.box.querySelector('span')!.textContent=t('blind.round');
  undo.title=t('common.undo');undo.setAttribute('aria-label',t('common.undo'));
  redo.title=t('common.redo');redo.setAttribute('aria-label',t('common.redo'));
  moneyLabel.textContent=t('blind.moneyInputLabel');
  tray.setAttribute('aria-label',t('blind.jokersAria'));
  consumables.setAttribute('aria-label',t('blind.consumablesAria'));
  deck.setAttribute('aria-label',t('blind.deckAria'));
  tagTray.setAttribute('aria-label',t('blind.tagsAria'));
  avatar.querySelector('[role="img"]')?.setAttribute('aria-label',t('blind.advisorAvatar'));
  rendered='';
  refresh();
  refreshDiagnosis();
 });
 return {refresh,refreshDiagnosis,setPackAdvice:(name:string|null)=>{packAdvice=name;paintPackAdvice();}};
}

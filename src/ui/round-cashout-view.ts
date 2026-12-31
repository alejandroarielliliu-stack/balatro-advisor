import {formatNumber,getLocale,onLocaleChange,t} from '../i18n/index.js';
import {translateAdvisorText} from '../i18n/advisor-translate.js';
import {blindKindDisplayName,bossDisplayName,handShortDisplayName} from '../i18n/entities.js';
import type {Fact,GameState,JokerInstance} from '../state/model.js';
import {observationCounterSpecs} from '../state/observations.js';
import {observedHandBases} from '../state/observed-details.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {bossDefinition} from '../catalog/bosses.js';
import type {HandId} from '../catalog/initial.js';
import {computeCashoutBreakdown} from '../run/cashout-breakdown.js';
import type {CashoutBreakdown} from '../run/cashout-breakdown.js';
import {blindArt,tagArt} from './blind-art.js';
import {engineArt,jokerArt} from './collection.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{const e=document.createElement(tag);e.textContent=text;e.className=className;return e;};
const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;
const known=(value:number):Fact<number>=>({status:'known',source:'manual',value});
const unobserved=():Fact<number>=>({status:'unknown',reason:'No se transcribió el valor al terminar la ronda.'});

const SHOP_ONLY_COUNTERS=new Set(['red_card','flash','ceremonial','madness']);
const STANDARD_HANDS:ReadonlyArray<HandId>=[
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
const SECRET_HANDS:ReadonlyArray<HandId>=['flush_five','flush_house','five_kind'];

function formatDollars(amount:number|null):{text:string;label:string;tone:'gold'|'muted'|'negative'}{
 if(amount===null)return {text:'$—',label:t('cashout.moneyUnknown'),tone:'muted'};
 if(amount<0)return {text:`−$${Math.abs(amount)}`,label:t('cashout.moneyMinus',{amount:Math.abs(amount)}),tone:'negative'};
 if(amount===0)return {text:'$0',label:'$0',tone:'muted'};
 if(amount<=8)return {text:'$'.repeat(amount),label:`$${amount}`,tone:'gold'};
 return {text:`$${amount}`,label:`$${amount}`,tone:'gold'};
}

function paintMoneyCell(cell:HTMLElement,amount:number|null,prefix=''){
 const formatted=formatDollars(amount);
 cell.textContent=formatted.text;
 cell.dataset.tone=formatted.tone;
 const title=prefix?`${prefix}: ${formatted.label}`:formatted.label;
 cell.title=title;
 cell.setAttribute('aria-label',title);
}

export interface RoundCashoutSubmission {
 amount:number;
 money?:number;
 handsPlayed?:number;
 discardsRemaining?:number;
 roundHandsPlayed?:Partial<Record<HandId,number>>;
 jokerUpdates:Array<{instanceId:string;counters:Record<string,Fact<number>>;sellValue?:Fact<number>;removed?:boolean}>;
}
interface CashoutOptions {
 submit(submission:RoundCashoutSubmission,binding:Pick<GameState,'runId'|'revision'>):string|null;
 lost():void;
}

/** Balatro-style end-of-round receipt + T06 variable jokers + T07 compact quick hand-played log. */
export function mountRoundCashout(host:HTMLElement,options:CashoutOptions){
 const section=el('section','','round-cashout');section.id='round-cashout';section.hidden=true;section.setAttribute('aria-label',t('cashout.aria'));
 const form=el('form','','round-cashout-form');form.noValidate=true;

 const header=el('div','','round-cashout-header'),submit=el('button',t('cashout.submit'),'round-cashout-submit');
 submit.id='round-cashout-submit';submit.type='submit';header.append(submit);

 const receipt=el('div','','round-cashout-receipt');receipt.id='round-cashout-receipt';
 const summary=el('div','','round-cashout-blind');summary.id='round-cashout-blind';
 const blindRewardEl=el('span','','round-cashout-reward');blindRewardEl.id='round-cashout-reward';
 const divider=el('hr','','round-cashout-divider');divider.setAttribute('aria-hidden','true');

 const rowsHost=el('div','','round-cashout-rows');rowsHost.id='round-cashout-rows';

 // Row 1: Remaining Hands (primary input, auto-focused).
 const handsRow=el('div','','round-cashout-row is-input');handsRow.id='round-cashout-hands-row';
 const handsInput=el('input','','round-cashout-count is-hands');
 handsInput.id='round-cashout-hands';handsInput.name='handsRemaining';handsInput.type='number';handsInput.inputMode='numeric';handsInput.min='0';handsInput.step='1';handsInput.placeholder='—';
 handsInput.setAttribute('aria-label',t('cashout.handsAria'));
 const handsLabel=el('label',t('cashout.handsLabel'),'round-cashout-row-label');handsLabel.htmlFor='round-cashout-hands';
 const handsPay=el('span','','round-cashout-row-pay');handsPay.id='round-cashout-hands-pay';
 handsRow.append(handsInput,handsLabel,handsPay);

 // Row 2: Remaining Discards (only shown on Green Deck or Delayed Gratification).
 const discardsRow=el('div','','round-cashout-row is-input');discardsRow.id='round-cashout-discards-row';discardsRow.hidden=true;
 const discardsInput=el('input','','round-cashout-count is-discards');
 discardsInput.id='round-cashout-discards';discardsInput.name='discardsRemaining';discardsInput.type='number';discardsInput.inputMode='numeric';discardsInput.min='0';discardsInput.step='1';discardsInput.placeholder='—';
 discardsInput.setAttribute('aria-label',t('cashout.discardsAria'));
 const discardsLabel=el('label',t('cashout.discardsLabel'),'round-cashout-row-label');discardsLabel.htmlFor='round-cashout-discards';
 const discardsPay=el('span','','round-cashout-row-pay');discardsPay.id='round-cashout-discards-pay';
 discardsRow.append(discardsInput,discardsLabel,discardsPay);

 // Row 3+: Dynamic calculated breakdown (interest, Investment Tags, economic jokers, rental).
 const autoLines=el('div','','round-cashout-auto-lines');autoLines.id='round-cashout-auto-lines';

 // Optional / fallback manual Cash Out total row.
 const manualRow=el('div','','round-cashout-manual');manualRow.id='round-cashout-manual';manualRow.hidden=true;
 const manualLabel=el('label','','round-cashout-manual-label');manualLabel.htmlFor='round-cashout-amount';
 const manualTitle=el('span',t('cashout.manualTitle'),'round-cashout-manual-title');
 const manualField=el('span','','round-cashout-manual-value');manualField.append(el('span','$'));
 const amount=el('input','','round-cashout-amount');
 amount.id='round-cashout-amount';amount.name='amount';amount.type='number';amount.inputMode='numeric';amount.min='0';amount.step='1';amount.placeholder='—';
 amount.setAttribute('aria-label',t('cashout.manualAria'));
 amount.title=t('cashout.manualTitleHint');
 manualField.append(amount);manualLabel.append(manualTitle,manualField);
 const manualNote=el('p','','round-cashout-manual-note');manualNote.id='round-cashout-manual-note';manualNote.hidden=true;
 manualRow.append(manualLabel,manualNote);

 rowsHost.append(handsRow,discardsRow,autoLines,manualRow);
 receipt.append(summary,divider,rowsHost);

 // T06: Single grouped variable jokers section (hidden and empty when none exist).
 const body=el('section','','round-cashout-changes');body.id='round-cashout-jokers';body.hidden=true;body.dataset.empty='true';
 body.setAttribute('aria-labelledby','round-cashout-variables-title');
 const variablesTitle=el('h3',t('cashout.jokersUpdatedTitle'),'round-cashout-variables-title');variablesTitle.id='round-cashout-variables-title';
 const variablesList=el('div','','round-cashout-variables-list');

 const footer=el('div','','round-cashout-footer'),error=el('p','','round-cashout-error');
 const sync=el('button',getLocale()==='en'?'Refresh data':'Actualizar datos','round-cashout-link');
 const manualToggle=el('button',getLocale()==='en'?'Manual total':'Total manual','round-cashout-link');
 const lost=el('button',t('cashout.lost'),'round-cashout-lost');
 error.id='round-cashout-error';error.setAttribute('role','alert');
 sync.id='round-cashout-reload';sync.type='button';sync.hidden=true;
 manualToggle.id='round-cashout-manual-toggle';manualToggle.type='button';
 lost.id='round-cashout-lost';lost.type='button';lost.onclick=options.lost;
 footer.append(error,sync,manualToggle,lost);
 form.append(header,receipt,body,footer);section.append(form);host.append(section);

 // T07: Compact quick hand-played tracker on the right side of cashout, above the deck.
 const handsLog=el('aside','','round-cashout-hands-log');
 handsLog.id='round-cashout-hands-log';
 handsLog.hidden=true;
 handsLog.setAttribute('aria-label',t('cashout.handsLogTitle'));
 const handsLogHead=el('header','','round-cashout-hands-log-head');
 const handsLogTitle=el('h3',t('cashout.handsLogTitle'));
 const handsLogBadge=el('span','0','round-cashout-hands-log-total');handsLogBadge.id='round-cashout-hands-log-total';
 handsLogHead.append(handsLogTitle,handsLogBadge);
 const handsLogList=el('div','','round-cashout-hands-log-list');handsLogList.id='round-cashout-hands-log-list';
 const handsLogNote=el('p','','round-cashout-hands-log-note');handsLogNote.id='round-cashout-hands-log-note';handsLogNote.hidden=true;
 handsLog.append(handsLogHead,handsLogList,handsLogNote);
 host.append(handsLog);

 let binding:Pick<GameState,'runId'|'revision'>|null=null;
 let pendingLocalMoneyFrom:Pick<GameState,'runId'|'revision'>|null=null;
 let rendered='',canSubmit=false,latestState:GameState|null=null,latestWritable=false;
 let manualOverride=false,latestBreakdown:CashoutBreakdown|null=null;
 let readers:Array<()=>RoundCashoutSubmission['jokerUpdates'][number]>=[];
 let roundHandCounts=new Map<HandId,number>();
 let roundContextKey='';

 const parseOptionalInt=(input:HTMLInputElement,min:number,max:number):number|undefined|null=>{
  if(input.validity.badInput)return null;
  if(!input.value.trim())return undefined;
  const n=Number(input.value);
  if(!Number.isSafeInteger(n)||n<min||n>max)return null;
  return n;
 };
 const parseRequired=(input:HTMLInputElement,label:string,min=0,max=Number.MAX_SAFE_INTEGER)=>{
  if(input.validity.badInput){input.setAttribute('aria-invalid','true');input.focus();throw Error(label+': introduce un número entero.');}
  if(!input.value.trim()){input.setAttribute('aria-invalid','true');input.focus();throw Error('Introduce '+label+'.');}
  const n=Number(input.value);if(!Number.isSafeInteger(n)||n<min||n>max){input.setAttribute('aria-invalid','true');input.focus();throw Error(label+': introduce un entero entre '+min+' y '+max+'.');}return n;
 };

 function totalLoggedHands():number{
  let sum=0;
  for(const n of roundHandCounts.values())sum+=n;
  return sum;
 }

 function updateHandsLogSummary(){
  const logged=totalLoggedHands();
  const base=latestBreakdown;
  const maxHands=base?.maxRemainingHands??100;
  const parsedHands=parseOptionalInt(handsInput,0,maxHands);
  const handsUsed=typeof parsedHands==='number'&&base?.startingHands!==null&&base?.startingHands!==undefined
   ?Math.max(0,base.startingHands-parsedHands)
   :null;
  handsLogBadge.textContent=handsUsed!==null?`${logged}/${handsUsed}`:String(logged);
  if(handsUsed!==null&&logged>handsUsed){
   handsLogBadge.dataset.warn='true';
   handsLogNote.textContent=`Registraste ${logged} manos (usadas: ${handsUsed}).`;
   handsLogNote.hidden=false;
  }else{
   delete handsLogBadge.dataset.warn;
   handsLogNote.textContent='';
   handsLogNote.hidden=true;
  }
 }

 function renderHandsLog(state:GameState){
  const bases=observedHandBases(state);
  const ctx=value(state.observed.jokerContext);
  const visibleSecret=new Set(value(ctx?.visibleHands)??[]);
  const handsToShow:HandId[]=[];
  for(const secret of SECRET_HANDS){
   const lvl=value(bases[secret])?.level??1;
   const cnt=value(ctx?.handCounts?.[secret])??0;
   if(lvl>1||cnt>0||visibleSecret.has(secret)||(roundHandCounts.get(secret)??0)>0)handsToShow.push(secret);
  }
  handsToShow.push(...STANDARD_HANDS);
  handsLogList.replaceChildren();
  for(const handId of handsToShow){
   const count=roundHandCounts.get(handId)??0;
   const row=el('div','','round-cashout-hand-row');
   row.dataset.cashoutHand=handId;
   row.dataset.active=String(count>0);

   const name=handShortDisplayName(handId);
   const dec=el('button','−','round-cashout-hand-dec');
   dec.type='button';
   dec.disabled=!canSubmit||count<=0;
   dec.setAttribute('aria-label',getLocale()==='en'?`Subtract 1 from ${name}`:`Restar 1 a ${name}`);
   dec.onclick=event=>{
    event.stopPropagation();
    const cur=roundHandCounts.get(handId)??0;
    if(cur<=0)return;
    if(cur===1)roundHandCounts.delete(handId);
    else roundHandCounts.set(handId,cur-1);
    renderHandsLog(state);
   };

   const inc=el('button','','round-cashout-hand-btn');
   inc.type='button';
   inc.disabled=!canSubmit;
   inc.dataset.cashoutHandInc=handId;
   inc.setAttribute('aria-label',getLocale()==='en'?`Add 1 to ${name} (current: ${count})`:`Sumar 1 a ${name} (actual: ${count})`);
   const nameSpan=el('span',name,'round-cashout-hand-name');
   const countSpan=el('strong',String(count),'round-cashout-hand-count');
   inc.append(nameSpan,countSpan);
   inc.onclick=()=>{
    const cur=roundHandCounts.get(handId)??0;
    if(cur>=100)return;
    roundHandCounts.set(handId,cur+1);
    renderHandsLog(state);
   };

   row.append(inc,dec);
   handsLogList.append(row);
  }
  updateHandsLogSummary();
 }

 function updateReceipt(){
  if(!latestState)return;
  const base=computeCashoutBreakdown(latestState,{});
  const maxHands=base.maxRemainingHands??100;
  const maxDiscards=base.maxRemainingDiscards??100;
  const loc=getLocale();
  handsInput.max=String(maxHands);
  handsInput.title=base.maxRemainingHands!==null?(loc==='en'?`Unplayed hands remaining (0 to ${base.maxRemainingHands}).`:`Manos que te quedaron sin jugar (0 a ${base.maxRemainingHands}).`):(loc==='en'?'Unplayed hands remaining.':'Manos que te quedaron sin jugar.');
  handsLabel.textContent=t('cashout.perHandDynamic',{rate:base.perHand??1});
  discardsRow.hidden=!base.needsDiscardsInput;
  discardsInput.max=String(maxDiscards);
  discardsLabel.textContent=base.perDiscard>0?t('cashout.perDiscardDynamic',{rate:base.perDiscard}):(loc==='en'?'Unused discards':'Descartes sin usar');
  if(base.needsDiscardsInput&&base.startingDiscards===0&&!discardsInput.value.trim()){
   discardsInput.value='0';
  }

  const parsedHands=parseOptionalInt(handsInput,0,maxHands);
  const parsedDiscards=base.needsDiscardsInput?parseOptionalInt(discardsInput,0,maxDiscards):undefined;
  const breakdown=computeCashoutBreakdown(latestState,{
   ...(typeof parsedHands==='number'?{handsRemaining:parsedHands}:{}),
   ...(typeof parsedDiscards==='number'?{discardsRemaining:parsedDiscards}:{}),
  });
  latestBreakdown=breakdown;

  paintMoneyCell(blindRewardEl,breakdown.blindReward,loc==='en'?'Blind reward':'Recompensa de ciega');
  paintMoneyCell(handsPay,typeof parsedHands==='number'?breakdown.handsDollars:null,loc==='en'?'Remaining Hands':'Manos restantes');
  if(base.needsDiscardsInput){
   if(base.perDiscard>0)paintMoneyCell(discardsPay,typeof parsedDiscards==='number'?breakdown.discardsDollars:null,loc==='en'?'Remaining Discards':'Descartes restantes');
   else {discardsPay.textContent='';discardsPay.removeAttribute('data-tone');discardsPay.title='';discardsPay.removeAttribute('aria-label');}
  }

  autoLines.replaceChildren();
  if(breakdown.interest.enabled){
   const row=el('div','','round-cashout-row');row.dataset.cashoutLine='interest';
   const badge=el('span',breakdown.interest.units===null?'—':String(breakdown.interest.units),'round-cashout-count is-interest');
   const rate=breakdown.interest.ratePer5??1,maxLabel=breakdown.interest.maxDollars!==null?` (${loc==='en'?'max $':'máx. '}${breakdown.interest.maxDollars})`:'';
   const label=el('span',loc==='en'?`$${rate} interest per $5${maxLabel}`:`${rate} de interés por cada $5${maxLabel}`,'round-cashout-row-label');
   const pay=el('span','','round-cashout-row-pay');
   paintMoneyCell(pay,breakdown.interest.dollars,loc==='en'?'Interest':'Intereses');
   if(breakdown.interest.unknownReason)row.title=translateAdvisorText(breakdown.interest.unknownReason);
   row.append(badge,label,pay);autoLines.append(row);
  }
  for(const line of breakdown.lines){
   const lineLabel=translateAdvisorText(line.label);
   const row=el('div','','round-cashout-row');row.dataset.cashoutLine=line.kind;
   let lead:HTMLElement;
   if(line.kind==='tag'&&line.tagId){
    lead=el('span','','round-cashout-line-icon is-tag');
    lead.append(tagArt(line.tagId,lineLabel));
   }else if(line.kind==='joker'&&line.jokerId){
    lead=el('span','','round-cashout-line-icon is-joker');
    lead.append(jokerArt(engineArt[line.jokerId]??'j_joker',lineLabel));
   }else{
    lead=el('span',line.badgeText??'−','round-cashout-count is-rental');
   }
   const label=el('span',lineLabel,'round-cashout-row-label');
   const pay=el('span','','round-cashout-row-pay');
   paintMoneyCell(pay,line.dollars,lineLabel);
   if(line.unknownReason)row.title=translateAdvisorText(line.unknownReason);
   row.append(lead,label,pay);autoLines.append(row);
  }

  const forcedManual=breakdown.missingFacts.length>0;
  const usingManual=manualOverride||forcedManual;
  manualRow.hidden=!usingManual;
  manualToggle.hidden=forcedManual;
  manualToggle.textContent=manualOverride?(loc==='en'?'Use auto calc':'Usar cálculo'):(loc==='en'?'Manual total':'Total manual');
  if(forcedManual){
   manualNote.textContent=translateAdvisorText(breakdown.missingFacts[0]??(loc==='en'?'Missing data to calculate cash out automatically.':'Faltan datos para calcular el cobro automáticamente.'));
   manualNote.hidden=false;
  }else{
   manualNote.textContent='';
   manualNote.hidden=true;
  }

  const manualValue=usingManual?parseOptionalInt(amount,0,Number.MAX_SAFE_INTEGER):undefined;
  const displayTotal=usingManual?(typeof manualValue==='number'?manualValue:null):breakdown.earned;
  submit.textContent=displayTotal!==null?`${t('cashout.submit')}: $${displayTotal}`:t('cashout.submit');
  updateHandsLogSummary();
 }

 handsInput.addEventListener('input',()=>{handsInput.removeAttribute('aria-invalid');error.textContent='';updateReceipt();});
 discardsInput.addEventListener('input',()=>{discardsInput.removeAttribute('aria-invalid');error.textContent='';updateReceipt();});
 amount.addEventListener('input',()=>{amount.removeAttribute('aria-invalid');error.textContent='';updateReceipt();});
 manualToggle.onclick=()=>{
  manualOverride=!manualOverride;error.textContent='';
  if(manualOverride&&!amount.value.trim()&&latestBreakdown?.earned!==null&&latestBreakdown?.earned!==undefined){
   amount.value=String(latestBreakdown.earned);
  }
  updateReceipt();
  (manualOverride?amount:handsInput).focus({preventScroll:true});
 };
 sync.onclick=()=>{
  if(!latestState)return;
  rendered='';binding=null;manualOverride=false;
  refresh(latestState,latestWritable);
  focusPrimary();
 };

 form.onsubmit=event=>{
  event.preventDefault();if(!binding||!canSubmit||submit.disabled||!latestState)return;
  error.textContent='';try{
   const base=computeCashoutBreakdown(latestState,{});
   const forcedManual=base.missingFacts.length>0;
   const usingManual=manualOverride||forcedManual;
   const maxHands=base.maxRemainingHands??100;
   const maxDiscards=base.maxRemainingDiscards??100;

   let cashoutAmount:number;
   let handsPlayed:number|undefined;
   let discardsRemaining:number|undefined;
   let finalMoney:number|undefined;

   if(usingManual){
    cashoutAmount=parseRequired(amount,'el total de Cash Out',0);
    const optionalHands=parseOptionalInt(handsInput,0,maxHands);
    if(optionalHands===null){handsInput.setAttribute('aria-invalid','true');handsInput.focus();throw Error(`Manos restantes: introduce un entero entre 0 y ${maxHands}.`);}
    if(optionalHands!==undefined&&base.startingHands!==null)handsPlayed=Math.min(100,Math.max(0,base.startingHands-optionalHands));
    if(base.needsDiscardsInput){
     const optionalDiscards=parseOptionalInt(discardsInput,0,maxDiscards);
     if(optionalDiscards===null){discardsInput.setAttribute('aria-invalid','true');discardsInput.focus();throw Error(`Descartes restantes: introduce un entero entre 0 y ${maxDiscards}.`);}
     discardsRemaining=optionalDiscards;
    }
   }else{
    const handsRemaining=parseRequired(handsInput,'cuántas manos te quedaron',0,maxHands);
    if(base.needsDiscardsInput){
     discardsRemaining=base.startingDiscards===0&&!discardsInput.value.trim()?0:parseRequired(discardsInput,'cuántos descartes te quedaron',0,maxDiscards);
    }
    const final=computeCashoutBreakdown(latestState,{
     handsRemaining,
     ...(discardsRemaining!==undefined?{discardsRemaining}:{}),
    });
    if(final.earned===null)throw Error(final.missingFacts[0]??'Completa los datos para calcular el cobro.');
    cashoutAmount=final.earned;
    if(final.startingHands!==null)handsPlayed=Math.min(100,Math.max(0,final.startingHands-handsRemaining));
    if(final.rentalCost&&final.balanceAfter!==null)finalMoney=final.balanceAfter;
   }

   const loggedEntries=Object.fromEntries([...roundHandCounts.entries()].filter(([,n])=>n>0)) as Partial<Record<HandId,number>>;
   const hasLoggedHands=Object.keys(loggedEntries).length>0;

   const submission:RoundCashoutSubmission={
    amount:cashoutAmount,
    ...(finalMoney!==undefined?{money:finalMoney}:{}),
    ...(handsPlayed!==undefined?{handsPlayed}:{}),
    ...(discardsRemaining!==undefined?{discardsRemaining}:{}),
    ...(hasLoggedHands?{roundHandsPlayed:loggedEntries}:{}),
    jokerUpdates:readers.map(read=>read()),
   };
   const problem=options.submit(submission,{...binding});
   if(problem){error.textContent=problem;return;}
   binding=null;rendered='';manualOverride=false;handsInput.value='';discardsInput.value='';amount.value='';readers=[];roundHandCounts=new Map();roundContextKey='';variablesList.replaceChildren();body.replaceChildren();body.hidden=true;body.dataset.empty='true';
  }catch(problem){error.textContent=problem instanceof Error?problem.message:'Revisa los valores del cobro.';}
 };

 // T06: Real prefilled numeric value (no "Antes:" placeholder, real stepper from previous value).
 const counterInput=(jokerName:string,labelText:string,fact:Fact<number>|undefined,min:number,max?:number)=>{
  const wrap=el('div','','round-cashout-field');
  const label=el('label',labelText);
  const control=el('div','','round-cashout-stepper');
  const input=el('input');
  input.type='number';input.inputMode='numeric';input.step='1';input.min=String(min);
  if(max!==undefined)input.max=String(max);
  input.setAttribute('aria-label',`${jokerName}: ${labelText}`);
  const previous=value(fact);
  input.value=previous===undefined?'':String(previous);
  input.dataset.initialValue=input.value;
  input.placeholder='—';

  const stepValue=(delta:-1|1)=>{
   const raw=input.value.trim();
   const base=raw===''?(previous??min):Number(raw);
   if(!Number.isFinite(base))return;
   const clamped=Math.max(min,Math.min(max??Number.MAX_SAFE_INTEGER,Math.trunc(base)+delta));
   input.value=String(clamped);
   input.removeAttribute('aria-invalid');
   error.textContent='';
  };
  const dec=el('button','−','round-cashout-step-btn');dec.type='button';dec.setAttribute('aria-label',`Disminuir ${labelText} de ${jokerName}`);
  dec.onclick=()=>stepValue(-1);
  const inc=el('button','+','round-cashout-step-btn');inc.type='button';inc.setAttribute('aria-label',`Aumentar ${labelText} de ${jokerName}`);
  inc.onclick=()=>stepValue(1);

  control.append(dec,input,inc);
  wrap.append(label,control);
  return {wrap,input,read:():Fact<number>=>input.value.trim()?known(parseRequired(input,labelText,min,max??Number.MAX_SAFE_INTEGER)):unobserved()};
 };

 const jokerEditor=(joker:JokerInstance,isBoss:boolean,gift:boolean,preservedInputs:Map<string,string>)=>{
  const allSpecs=observationCounterSpecs(joker);
  const isShopOnly=SHOP_ONLY_COUNTERS.has(joker.catalogId)||(joker.catalogId==='rocket'&&!isBoss);
  const specs=Object.fromEntries(
   Object.entries(allSpecs).filter(([key])=>key==='perishTally'||!isShopOnly),
  );
  const sale=gift||joker.catalogId==='egg';
  if(!Object.keys(specs).length&&!sale)return;

  const row=el('div','','round-cashout-joker');
  row.dataset.cashoutJoker=joker.instanceId;row.dataset.instanceId=joker.instanceId;row.dataset.catalogId=joker.catalogId;
  const name=ALL_JOKER_FACTS[joker.catalogId]?.name??joker.catalogId;
  const portrait=el('span','','round-cashout-joker-art');portrait.title=name;
  portrait.append(jokerArt(engineArt[joker.catalogId]??'j_joker',name));
  const fields=el('div','','round-cashout-joker-fields');
  const counterReaders:Array<readonly [string,()=>Fact<number>]> = [];

  for(const [key,spec]of Object.entries(specs)){
   const field=counterInput(name,spec.label,joker.counters[key],spec.min,spec.max);
   field.input.dataset.counter=key;field.input.dataset.instanceId=joker.instanceId;
   const savedDraft=preservedInputs.get(`${joker.instanceId}:counter:${key}`);
   if(savedDraft!==undefined)field.input.value=savedDraft;
   fields.append(field.wrap);
   counterReaders.push([key,field.read]);
  }
  const sell=sale?counterInput(name,'Valor de venta ($)',joker.sellValue,0):undefined;
  if(sell){
   sell.input.dataset.sellValue=joker.instanceId;
   const savedDraft=preservedInputs.get(`${joker.instanceId}:sell`);
   if(savedDraft!==undefined)sell.input.value=savedDraft;
   fields.append(sell.wrap);
  }
  row.append(portrait,fields);
  variablesList.append(row);
  readers.push(()=>({
   instanceId:joker.instanceId,
   counters:Object.fromEntries(counterReaders.map(([key,read])=>[key,read()])),
   ...(sell?{sellValue:sell.read()}:{}),
  }));
 };

 const hasUserModifiedDraft=():boolean=>{
  if(handsInput.value.trim()||handsInput.validity.badInput)return true;
  if(!discardsRow.hidden&&discardsInput.value.trim()&&!(latestBreakdown?.startingDiscards===0&&discardsInput.value.trim()==='0'))return true;
  if(!manualRow.hidden&&amount.value.trim())return true;
  if(totalLoggedHands()>0)return true;
  for(const input of variablesList.querySelectorAll<HTMLInputElement>('input')){
   if(input.value!==(input.dataset.initialValue??'')||input.validity.badInput)return true;
  }
  return false;
 };

 const syncDisabled=()=>{
  submit.disabled=!canSubmit;lost.disabled=!canSubmit||latestState?.phase!=='in_round';
  handsInput.disabled=!canSubmit;discardsInput.disabled=!canSubmit;amount.disabled=!canSubmit;manualToggle.disabled=!canSubmit;
  body.querySelectorAll<HTMLInputElement|HTMLButtonElement>('input,button').forEach(ctrl=>{ctrl.disabled=!canSubmit;});
  handsLog.querySelectorAll<HTMLButtonElement>('button.round-cashout-hand-btn').forEach(btn=>{btn.disabled=!canSubmit;});
  handsLog.querySelectorAll<HTMLButtonElement>('button.round-cashout-hand-dec').forEach(btn=>{
   const id=btn.closest<HTMLElement>('[data-cashout-hand]')?.dataset.cashoutHand as HandId|undefined;
   btn.disabled=!canSubmit||!id||(roundHandCounts.get(id)??0)<=0;
  });
 };

 function rebuildVariableJokers(state:GameState,preservedInputs:Map<string,string>){
  readers=[];
  variablesList.replaceChildren();
  const current=value(state.observed.nextBlind);
  const isBoss=current?.kind==='boss';
  const owned=value(state.observed.jokers);
  const gift=owned?.some(j=>j.catalogId==='gift')??false;
  for(const joker of owned??[])jokerEditor(joker,isBoss,gift,preservedInputs);
  const empty=!readers.length;
  body.hidden=empty;
  body.dataset.empty=String(empty);
  if(empty)body.replaceChildren();
  else body.replaceChildren(variablesTitle,variablesList);
 }

 function captureEditedJokerDrafts():Map<string,string>{
  const map=new Map<string,string>();
  for(const input of variablesList.querySelectorAll<HTMLInputElement>('input')){
   if(input.value===(input.dataset.initialValue??''))continue;
   const inst=input.dataset.instanceId??input.dataset.sellValue;
   if(!inst)continue;
   const key=input.dataset.counter?`${inst}:counter:${input.dataset.counter}`:`${inst}:sell`;
   map.set(key,input.value);
  }
  return map;
 }

 function refresh(state:GameState,writable:boolean){
  latestState=state;latestWritable=writable;canSubmit=writable&&(state.phase==='in_round'||state.phase==='cashout');
  syncDisabled();
  const currentBlind=value(state.observed.nextBlind);
  const nextContextKey=`${state.runId}:${currentBlind?.ante??'?'}:${currentBlind?.kind??'?'}`;

  // Preserve in-progress local edits when sidebar money or top-tray jokers changed locally on the same round.
  if(pendingLocalMoneyFrom&&binding?.runId===state.runId&&pendingLocalMoneyFrom.runId===state.runId&&binding.revision===pendingLocalMoneyFrom.revision&&state.revision===pendingLocalMoneyFrom.revision+1&&(state.phase==='in_round'||state.phase==='cashout')){
   binding={runId:state.runId,revision:state.revision};rendered=JSON.stringify(state);
   rebuildVariableJokers(state,captureEditedJokerDrafts());
   updateReceipt();renderHandsLog(state);syncDisabled();return;
  }

  if(binding?.runId===state.runId&&binding.revision!==state.revision&&hasUserModifiedDraft()&&(state.phase==='in_round'||state.phase==='cashout')){
   error.textContent='La partida cambió. Conservamos tu borrador; actualiza los datos antes de cobrar.';sync.hidden=false;submit.disabled=true;return;
  }
  const token=JSON.stringify([getLocale(),state]);if(token===rendered){syncDisabled();return;}
  rendered=token;binding={runId:state.runId,revision:state.revision};error.textContent='';sync.hidden=true;manualOverride=false;
  if(roundContextKey!==nextContextKey){
   roundContextKey=nextContextKey;
   roundHandCounts=new Map();
  }
  handsInput.value='';discardsInput.value='';amount.value='';handsInput.removeAttribute('aria-invalid');discardsInput.removeAttribute('aria-invalid');amount.removeAttribute('aria-invalid');
  summary.replaceChildren();
  const boss=currentBlind?.kind==='boss'?bossDefinition(value(currentBlind.bossId)??''):undefined;
  const name=currentBlind?.kind==='small'?blindKindDisplayName('small'):currentBlind?.kind==='big'?blindKindDisplayName('big'):boss?bossDisplayName(boss.id):blindKindDisplayName('boss');
  if(currentBlind){summary.append(blindArt(boss?.artId??(currentBlind.kind==='boss'?value(currentBlind.bossId)??'unknown':currentBlind.kind),name));}
  const target=el('div','','round-cashout-target');target.append(el('span',t('blind.scoreAtLeast')),el('strong',currentBlind?.target.status==='known'?formatNumber(currentBlind.target.value):'—'));
  summary.append(target,blindRewardEl);summary.title=name;

  rebuildVariableJokers(state,new Map());
  updateReceipt();
  renderHandsLog(state);
  syncDisabled();
 }

 onLocaleChange(()=>{
  section.setAttribute('aria-label',t('cashout.aria'));
  handsInput.setAttribute('aria-label',t('cashout.handsAria'));
  discardsInput.setAttribute('aria-label',t('cashout.discardsAria'));
  manualTitle.textContent=t('cashout.manualTitle');
  amount.setAttribute('aria-label',t('cashout.manualAria'));
  amount.title=t('cashout.manualTitleHint');
  variablesTitle.textContent=t('cashout.jokersUpdatedTitle');
  lost.textContent=t('cashout.lost');
  handsLog.setAttribute('aria-label',t('cashout.handsLogTitle'));
  handsLogTitle.textContent=t('cashout.handsLogTitle');
  sync.textContent=getLocale()==='en'?'Refresh data':'Actualizar datos';
  rendered='';
  if(latestState)refresh(latestState,latestWritable);
 });

 const focusPrimary=()=>{
  const target=!manualRow.hidden?amount:handsInput;
  target.focus({preventScroll:true});
 };

 return {
  refresh,
  focus:focusPrimary,
  handsLog,
  expectLocalMoneyEdit:(from:Pick<GameState,'runId'|'revision'>)=>{pendingLocalMoneyFrom={...from};},
  clearExpectedLocalMoneyEdit:()=>{pendingLocalMoneyFrom=null;},
 };
}

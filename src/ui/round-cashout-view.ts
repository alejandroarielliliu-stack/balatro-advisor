import type {Fact,GameState,JokerInstance} from '../state/model.js';
import {observationCounterSpecs} from '../state/observations.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {bossDefinition} from '../catalog/bosses.js';
import {computeCashoutBreakdown} from '../run/cashout-breakdown.js';
import type {CashoutBreakdown} from '../run/cashout-breakdown.js';
import {blindArt,tagArt} from './blind-art.js';
import {engineArt,jokerArt} from './collection.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{const e=document.createElement(tag);e.textContent=text;e.className=className;return e;};
const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;
const known=(value:number):Fact<number>=>({status:'known',source:'manual',value});
const unobserved=():Fact<number>=>({status:'unknown',reason:'No se transcribió el valor al terminar la ronda.'});

function formatDollars(amount:number|null):{text:string;label:string;tone:'gold'|'muted'|'negative'}{
 if(amount===null)return {text:'$—',label:'desconocido',tone:'muted'};
 if(amount<0)return {text:`−$${Math.abs(amount)}`,label:`menos $${Math.abs(amount)}`,tone:'negative'};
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
 jokerUpdates:Array<{instanceId:string;counters:Record<string,Fact<number>>;sellValue?:Fact<number>;removed?:boolean}>;
}
interface CashoutOptions {
 submit(submission:RoundCashoutSubmission,binding:Pick<GameState,'runId'|'revision'>):string|null;
 lost():void;
}

/** Balatro-style end-of-round receipt: enter remaining hands (and discards when applicable); rewards, interest, tags and economic jokers compute live. */
export function mountRoundCashout(host:HTMLElement,options:CashoutOptions){
 const section=el('section','','round-cashout');section.id='round-cashout';section.hidden=true;section.setAttribute('aria-label','Cobro de la ronda');
 const form=el('form','','round-cashout-form');form.noValidate=true;

 const header=el('div','','round-cashout-header'),submit=el('button','Cobrar','round-cashout-submit');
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
 handsInput.setAttribute('aria-label','Manos restantes al terminar la ronda');
 const handsLabel=el('label','Manos restantes ($1 c/u)','round-cashout-row-label');handsLabel.htmlFor='round-cashout-hands';
 const handsPay=el('span','','round-cashout-row-pay');handsPay.id='round-cashout-hands-pay';
 handsRow.append(handsInput,handsLabel,handsPay);

 // Row 2: Remaining Discards (only shown on Green Deck or Delayed Gratification).
 const discardsRow=el('div','','round-cashout-row is-input');discardsRow.id='round-cashout-discards-row';discardsRow.hidden=true;
 const discardsInput=el('input','','round-cashout-count is-discards');
 discardsInput.id='round-cashout-discards';discardsInput.name='discardsRemaining';discardsInput.type='number';discardsInput.inputMode='numeric';discardsInput.min='0';discardsInput.step='1';discardsInput.placeholder='—';
 discardsInput.setAttribute('aria-label','Descartes restantes al terminar la ronda');
 const discardsLabel=el('label','Descartes restantes ($1 c/u)','round-cashout-row-label');discardsLabel.htmlFor='round-cashout-discards';
 const discardsPay=el('span','','round-cashout-row-pay');discardsPay.id='round-cashout-discards-pay';
 discardsRow.append(discardsInput,discardsLabel,discardsPay);

 // Row 3+: Dynamic calculated breakdown (interest, Investment Tags, economic jokers, rental).
 const autoLines=el('div','','round-cashout-auto-lines');autoLines.id='round-cashout-auto-lines';

 // Optional / fallback manual Cash Out total row.
 const manualRow=el('div','','round-cashout-manual');manualRow.id='round-cashout-manual';manualRow.hidden=true;
 const manualLabel=el('label','','round-cashout-manual-label');manualLabel.htmlFor='round-cashout-amount';
 const manualTitle=el('span','Total Cash Out','round-cashout-manual-title');
 const manualField=el('span','','round-cashout-manual-value');manualField.append(el('span','$'));
 const amount=el('input','','round-cashout-amount');
 amount.id='round-cashout-amount';amount.name='amount';amount.type='number';amount.inputMode='numeric';amount.min='0';amount.step='1';amount.placeholder='—';
 amount.setAttribute('aria-label','Total de Cash Out manual ($)');
 amount.title='Introduce el total de Cash Out que muestra Balatro.';
 manualField.append(amount);manualLabel.append(manualTitle,manualField);
 const manualNote=el('p','','round-cashout-manual-note');manualNote.id='round-cashout-manual-note';manualNote.hidden=true;
 manualRow.append(manualLabel,manualNote);

 rowsHost.append(handsRow,discardsRow,autoLines,manualRow);
 receipt.append(summary,divider,rowsHost);

 const body=el('div','','round-cashout-changes');body.id='round-cashout-jokers';
 const footer=el('div','','round-cashout-footer'),error=el('p','','round-cashout-error');
 const sync=el('button','Actualizar datos','round-cashout-link');
 const manualToggle=el('button','Total manual','round-cashout-link');
 const lost=el('button','Perdí la ronda','round-cashout-lost');
 error.id='round-cashout-error';error.setAttribute('role','alert');
 sync.id='round-cashout-reload';sync.type='button';sync.hidden=true;sync.title='Descartar este borrador y cargar los datos actuales.';
 manualToggle.id='round-cashout-manual-toggle';manualToggle.type='button';manualToggle.title='Escribir manualmente el total del cobro en lugar del cálculo automático.';
 lost.id='round-cashout-lost';lost.type='button';lost.onclick=options.lost;
 footer.append(error,sync,manualToggle,lost);
 form.append(header,receipt,body,footer);section.append(form);host.append(section);

 let binding:Pick<GameState,'runId'|'revision'>|null=null,pendingLocalMoneyFrom:Pick<GameState,'runId'|'revision'>|null=null,rendered='',canSubmit=false,latestState:GameState|null=null,latestWritable=false;
 let manualOverride=false,latestBreakdown:CashoutBreakdown|null=null;
 let readers:Array<()=>RoundCashoutSubmission['jokerUpdates'][number]>=[];
 let removedChecks:Array<readonly [string,HTMLInputElement]>=[];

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
 const removedIds=()=>removedChecks.filter(([,box])=>box.checked).map(([id])=>id);

 function updateReceipt(){
  if(!latestState)return;
  const base=computeCashoutBreakdown(latestState,{removedJokerIds:removedIds()});
  const maxHands=base.maxRemainingHands??100;
  const maxDiscards=base.maxRemainingDiscards??100;
  handsInput.max=String(maxHands);
  handsInput.title=base.maxRemainingHands!==null?`Manos que te quedaron sin jugar (0 a ${base.maxRemainingHands}).`:'Manos que te quedaron sin jugar.';
  handsLabel.textContent=`Manos restantes ($${base.perHand??1} c/u)`;
  discardsRow.hidden=!base.needsDiscardsInput;
  discardsInput.max=String(maxDiscards);
  discardsLabel.textContent=base.perDiscard>0?`Descartes restantes ($${base.perDiscard} c/u)`:'Descartes sin usar';
  if(base.needsDiscardsInput&&base.startingDiscards===0&&!discardsInput.value.trim()){
   discardsInput.value='0';
  }

  const parsedHands=parseOptionalInt(handsInput,0,maxHands);
  const parsedDiscards=base.needsDiscardsInput?parseOptionalInt(discardsInput,0,maxDiscards):undefined;
  const breakdown=computeCashoutBreakdown(latestState,{
   ...(typeof parsedHands==='number'?{handsRemaining:parsedHands}:{}),
   ...(typeof parsedDiscards==='number'?{discardsRemaining:parsedDiscards}:{}),
   removedJokerIds:removedIds(),
  });
  latestBreakdown=breakdown;

  paintMoneyCell(blindRewardEl,breakdown.blindReward,'Recompensa de ciega');
  paintMoneyCell(handsPay,typeof parsedHands==='number'?breakdown.handsDollars:null,'Manos restantes');
  if(base.needsDiscardsInput){
   if(base.perDiscard>0)paintMoneyCell(discardsPay,typeof parsedDiscards==='number'?breakdown.discardsDollars:null,'Descartes restantes');
   else {discardsPay.textContent='';discardsPay.removeAttribute('data-tone');discardsPay.title='';discardsPay.removeAttribute('aria-label');}
  }

  autoLines.replaceChildren();
  if(breakdown.interest.enabled){
   const row=el('div','','round-cashout-row');row.dataset.cashoutLine='interest';
   const badge=el('span',breakdown.interest.units===null?'—':String(breakdown.interest.units),'round-cashout-count is-interest');
   const rate=breakdown.interest.ratePer5??1,maxLabel=breakdown.interest.maxDollars!==null?` (máx. ${breakdown.interest.maxDollars})`:'';
   const label=el('span',`${rate} de interés por cada $5${maxLabel}`,'round-cashout-row-label');
   const pay=el('span','','round-cashout-row-pay');
   paintMoneyCell(pay,breakdown.interest.dollars,'Intereses');
   if(breakdown.interest.unknownReason)row.title=breakdown.interest.unknownReason;
   row.append(badge,label,pay);autoLines.append(row);
  }
  for(const line of breakdown.lines){
   const row=el('div','','round-cashout-row');row.dataset.cashoutLine=line.kind;
   let lead:HTMLElement;
   if(line.kind==='tag'&&line.tagId){
    lead=el('span','','round-cashout-line-icon is-tag');
    lead.append(tagArt(line.tagId,line.label));
   }else if(line.kind==='joker'&&line.jokerId){
    lead=el('span','','round-cashout-line-icon is-joker');
    lead.append(jokerArt(engineArt[line.jokerId]??'j_joker',line.label));
   }else{
    lead=el('span',line.badgeText??'−','round-cashout-count is-rental');
   }
   const label=el('span',line.label,'round-cashout-row-label');
   const pay=el('span','','round-cashout-row-pay');
   paintMoneyCell(pay,line.dollars,line.label);
   if(line.unknownReason)row.title=line.unknownReason;
   row.append(lead,label,pay);autoLines.append(row);
  }

  const forcedManual=breakdown.missingFacts.length>0;
  const usingManual=manualOverride||forcedManual;
  manualRow.hidden=!usingManual;
  manualToggle.hidden=forcedManual;
  manualToggle.textContent=manualOverride?'Usar cálculo':'Total manual';
  if(forcedManual){
   manualNote.textContent=breakdown.missingFacts[0]??'Faltan datos para calcular el cobro automáticamente.';
   manualNote.hidden=false;
  }else{
   manualNote.textContent='';
   manualNote.hidden=true;
  }

  const manualValue=usingManual?parseOptionalInt(amount,0,Number.MAX_SAFE_INTEGER):undefined;
  const displayTotal=usingManual?(typeof manualValue==='number'?manualValue:null):breakdown.earned;
  submit.textContent=displayTotal!==null?`Cobrar: $${displayTotal}`:'Cobrar';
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
   const base=computeCashoutBreakdown(latestState,{removedJokerIds:removedIds()});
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
     removedJokerIds:removedIds(),
    });
    if(final.earned===null)throw Error(final.missingFacts[0]??'Completa los datos para calcular el cobro.');
    cashoutAmount=final.earned;
    if(final.startingHands!==null)handsPlayed=Math.min(100,Math.max(0,final.startingHands-handsRemaining));
    if(final.rentalCost&&final.balanceAfter!==null)finalMoney=final.balanceAfter;
   }

   const submission:RoundCashoutSubmission={
    amount:cashoutAmount,
    ...(finalMoney!==undefined?{money:finalMoney}:{}),
    ...(handsPlayed!==undefined?{handsPlayed}:{}),
    ...(discardsRemaining!==undefined?{discardsRemaining}:{}),
    jokerUpdates:readers.map(read=>read()),
   };
   const problem=options.submit(submission,{...binding});
   if(problem){error.textContent=problem;return;}
   binding=null;rendered='';manualOverride=false;handsInput.value='';discardsInput.value='';amount.value='';readers=[];removedChecks=[];body.replaceChildren();
  }catch(problem){error.textContent=problem instanceof Error?problem.message:'Revisa los valores del cobro.';}
 };

 const counterInput=(labelText:string,fact:Fact<number>|undefined,min:number,max?:number)=>{
  const label=el('label',labelText),input=el('input');input.type='number';input.inputMode='numeric';input.step='1';input.min=String(min);if(max!==undefined)input.max=String(max);input.setAttribute('aria-label',labelText);const previous=value(fact);input.placeholder=previous===undefined?'Desconocido':'Antes: '+previous;label.append(input);
  return {label,input,read:():Fact<number>=>input.value.trim()?known(parseRequired(input,labelText,min,max??Number.MAX_SAFE_INTEGER)):unobserved()};
 };
 const jokerEditor=(joker:JokerInstance,index:number,gift:boolean)=>{
  const specs=observationCounterSpecs(joker),sale=gift||joker.catalogId==='egg';if(!Object.keys(specs).length&&!sale)return;
  const row=el('fieldset','','round-cashout-joker');row.dataset.cashoutJoker=joker.instanceId;row.dataset.instanceId=joker.instanceId;row.dataset.catalogId=joker.catalogId;
  const name=ALL_JOKER_FACTS[joker.catalogId]?.name??joker.catalogId,legend=el('legend',`${name} · ${index+1}`),portrait=el('span','','round-cashout-joker-art');portrait.append(jokerArt(engineArt[joker.catalogId]??'j_joker',name));row.append(legend,portrait);
  const fields=el('div','','round-cashout-joker-fields'),inputs:HTMLInputElement[]=[],counterReaders:Array<readonly [string,()=>Fact<number>]> = [];
  for(const [key,spec]of Object.entries(specs)){
   const field=counterInput(spec.label,joker.counters[key],spec.min,spec.max);field.input.dataset.counter=key;field.input.dataset.instanceId=joker.instanceId;inputs.push(field.input);fields.append(field.label);counterReaders.push([key,field.read]);
  }
  const sell=sale?counterInput('Valor de venta ($)',joker.sellValue,0):undefined;if(sell){sell.input.dataset.sellValue=joker.instanceId;inputs.push(sell.input);fields.append(sell.label);}
  const removedLabel=el('label','','round-cashout-removed'),removed=el('input');removed.type='checkbox';removed.dataset.removedInstance=joker.instanceId;removed.setAttribute('aria-label','Ya no tengo '+name+' · '+(index+1));removedLabel.append(removed,el('span','Ya no lo tengo'));
  removed.onchange=()=>{inputs.forEach(input=>input.disabled=removed.checked||!canSubmit);row.dataset.removed=String(removed.checked);updateReceipt();};
  removedChecks.push([joker.instanceId,removed]);
  fields.append(removedLabel);row.append(fields);body.append(row);
  readers.push(()=>removed.checked?{instanceId:joker.instanceId,counters:{},removed:true}:{instanceId:joker.instanceId,counters:Object.fromEntries(counterReaders.map(([key,read])=>[key,read()])),...(sell?{sellValue:sell.read()}: {})});
 };

 const syncDisabled=()=>{
  submit.disabled=!canSubmit;lost.disabled=!canSubmit||latestState?.phase!=='in_round';
  handsInput.disabled=!canSubmit;discardsInput.disabled=!canSubmit;amount.disabled=!canSubmit;manualToggle.disabled=!canSubmit;
  body.querySelectorAll<HTMLInputElement>('input').forEach(input=>input.disabled=!canSubmit||(input.type!=='checkbox'&&input.closest<HTMLElement>('.round-cashout-joker')?.dataset.removed==='true'));
 };

 function refresh(state:GameState,writable:boolean){
  latestState=state;latestWritable=writable;canSubmit=writable&&(state.phase==='in_round'||state.phase==='cashout');
  syncDisabled();
  if(pendingLocalMoneyFrom&&binding?.runId===state.runId&&pendingLocalMoneyFrom.runId===state.runId&&binding.revision===pendingLocalMoneyFrom.revision&&state.revision===pendingLocalMoneyFrom.revision+1&&(state.phase==='in_round'||state.phase==='cashout')){
   binding={runId:state.runId,revision:state.revision};rendered=JSON.stringify(state);
   updateReceipt();syncDisabled();return;
  }
  const hasDraft=[handsInput,discardsInput,amount,...body.querySelectorAll<HTMLInputElement>('input')].some(input=>input.type==='checkbox'?input.checked:!!input.value.trim()||input.validity.badInput);
  if(binding?.runId===state.runId&&binding.revision!==state.revision&&hasDraft&&(state.phase==='in_round'||state.phase==='cashout')){
   error.textContent='La partida cambió. Conservamos tu borrador; actualiza los datos antes de cobrar.';sync.hidden=false;submit.disabled=true;return;
  }
  const token=JSON.stringify(state);if(token===rendered){syncDisabled();return;}
  rendered=token;binding={runId:state.runId,revision:state.revision};error.textContent='';sync.hidden=true;manualOverride=false;
  handsInput.value='';discardsInput.value='';amount.value='';handsInput.removeAttribute('aria-invalid');discardsInput.removeAttribute('aria-invalid');amount.removeAttribute('aria-invalid');
  readers=[];removedChecks=[];summary.replaceChildren();body.replaceChildren();
  const current=value(state.observed.nextBlind),boss=current?.kind==='boss'?bossDefinition(value(current.bossId)??''):undefined,name=current?.kind==='small'?'Ciega pequeña':current?.kind==='big'?'Ciega grande':boss?.name??'Ciega jefe';
  if(current){summary.append(blindArt(boss?.artId??(current.kind==='boss'?value(current.bossId)??'unknown':current.kind),name));}
  const target=el('div','','round-cashout-target');target.append(el('span','Puntúa al menos'),el('strong',current?.target.status==='known'?current.target.value.toLocaleString('es'):'—'));
  summary.append(target,blindRewardEl);summary.title=name;
  const owned=value(state.observed.jokers),gift=owned?.some(j=>j.catalogId==='gift')??false;
  for(const [index,joker]of (owned??[]).entries())jokerEditor(joker,index,gift);
  if(readers.length){const note=el('p','Valores al terminar la ronda. Vacío = desconocido.','round-cashout-changes-note');body.prepend(note);}
  body.dataset.empty=String(!readers.length);
  updateReceipt();
  syncDisabled();
 }

 const focusPrimary=()=>{
  const target=!manualRow.hidden?amount:handsInput;
  target.focus({preventScroll:true});
 };

 return {
  refresh,
  focus:focusPrimary,
  expectLocalMoneyEdit:(from:Pick<GameState,'runId'|'revision'>)=>{pendingLocalMoneyFrom={...from};},
  clearExpectedLocalMoneyEdit:()=>{pendingLocalMoneyFrom=null;},
 };
}

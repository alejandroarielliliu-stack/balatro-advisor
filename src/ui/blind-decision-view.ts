import {formatNumber,getLocale,t} from '../i18n/index.js';
import {translateAdvisorText} from '../i18n/advisor-translate.js';
import {tagDisplayName} from '../i18n/entities.js';
import type {GameState} from '../state/model.js';
import type {AdvisorScenario} from '../advisor/advisor.js';
import {compareBlindChoices} from '../advisor/blind-decision.js';
import type {BlindDecision} from '../advisor/blind-decision.js';
import type {ShopDecision} from '../advisor/decision.js';
import type {Result} from '../state/model.js';
import {BLIND_GUIDANCE_POLICY} from '../advisor/blind-guidance.js';
import type {BlindGuidance,BlindGuidanceOptions} from '../advisor/blind-guidance.js';
import {createBlindGuidanceView} from './blind-guidance-client.js';
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',cl='')=>{const e=document.createElement(tag);e.textContent=text;e.className=cl;return e;};
const amount=(n:number|null)=>n===null?t('common.noData'):'$'+n;
const signed=(n:number)=>n>0?'+'+n:String(n);
export const pendingBlindAdvice='Calculando consejo…';
// These answers describe one observed decision. Opening another revision or
// reloading the document starts the comparison with both answers unknown.
type BlindAnswers=Required<Pick<BlindGuidanceOptions,'risk'|'nextBlindPlan'>>;
let declaration:{runId:string;revision:number;answers:BlindAnswers}|undefined;
export function currentBlindAnswers(state:GameState):BlindAnswers{
 if(state.phase==='blind_select'&&declaration?.runId===state.runId&&declaration.revision===state.revision)return declaration.answers;
 return {risk:'unknown',nextBlindPlan:'unknown'};
}
export interface BlindViewOptions {
 open:(title:string,body:HTMLElement,accept:string,submit:()=>boolean)=>void;
 state:()=>GameState;scenarios:()=>AdvisorScenario[];
 riskChanged?:()=>void;
}
function route(host:HTMLElement,title:string,decision:Result<ShopDecision>|null){
 if(!decision)return;const section=el('section','','blind-route');section.append(el('h4',title));
 if(!decision.ok){for(const e of decision.errors)section.append(el('p',e.message,'error'));host.append(section);return;}
 const report=decision.value.scenarioConsequences;
 for(const e of report.errors)section.append(el('p',e.message,'error'));
 for(const alt of report.alternatives)for(const s of alt.outcomes){
  const row=el('div','','blind-plan');row.dataset.blindOutcome=s.status;
  row.append(el('strong',report.plans.find(p=>p.id===s.scenarioId)?.description??s.scenarioId),el('span',{reached:'Objetivo alcanzado',not_reached:'El plan no llega',incompatible:'Plan incompatible',unavailable:'Sin cálculo'}[s.status]));
  if(s.metrics)row.append(el('small',`${s.metrics.score} puntos · ${s.metrics.handsUsed} manos · ${s.metrics.discardsUsed} descartes · saldo tras cobro ${amount(s.metrics.moneyAfterRound)}`));
  for(const c of s.counters)row.append(el('small',`${c.catalogId} · ${c.key}: ${c.before?.status==='known'?c.before.value:'?'} → ${c.after?.status==='known'?c.after.value:'?'} · solo este escenario`));
  for(const e of s.errors)row.append(el('small',e.message));for(const l of s.limitations)row.append(el('small',l));section.append(row);
 }
 host.append(section);
}
const playReasons:Readonly<Record<string,string>>={
 tag_skip:'La etiqueta veloz paga por saltos acumulados. Juega para cobrar y visitar la tienda.',
 tag_garbage:'Basura paga por descartes sin usar. Juega para cobrar y visitar la tienda.',
 tag_ethereal:'El sobre espectral tiene contenido incierto. Si ganas aquí, cobras y eliges qué comprar.',
 tag_economy:'Economía da dinero sin una tienda. Si ganas aquí, puedes gastar el cobro en reforzarte.',
};

function skipReason(guidance:BlindGuidance):string{
 const reference=guidance.cashflowReference;
 if(guidance.tag.id==='tag_economy'&&reference){
  const best=Math.max(...reference.rows.map(row=>row.earned));
  const difference=reference.skipImmediateIncome-best;
  const raw=guidance.recommendation.ruleId===BLIND_GUIDANCE_POLICY.rules.estimatedSkip
   ?`Economía te da $${reference.skipImmediateIncome} ahora. La siguiente ciega se supera en las pruebas.`
   :`Economía te da $${difference} más y puedes seguir sin esta tienda.`;
  return translateAdvisorText(raw);
 }
 return translateAdvisorText('La etiqueta compensa perder esta visita a la tienda.');
}

function playReason(guidance:BlindGuidance):string{
 const {ruleId,preferred,reason}=guidance.recommendation,rules=BLIND_GUIDANCE_POLICY.rules;
 const estimate=guidance.nextBlindEstimate;
 if(ruleId===rules.boss)return translateAdvisorText('La ciega jefe es obligatoria.');
 if(ruleId===rules.risk)return translateAdvisorText('Vas justo. Si consigues ganar esta ciega, podrás reforzarte en la tienda.');
 if(ruleId===rules.estimatedPlay&&estimate?.status==='estimated'){
  const est=formatNumber(estimate.estimatedPoints,{maximumFractionDigits:2}),tgt=formatNumber(estimate.target,{maximumFractionDigits:2});
  return getLocale()==='en'
   ?`After skipping, estimated score is ${est} of ${tgt}. Keep the shop.`
   :`Tras saltar, la estimación queda en ${est} de ${tgt}. Conserva la tienda.`;
 }
 if(ruleId===rules.shopNeeded)return translateAdvisorText('Si ganas, puedes reforzarte en la tienda antes de la próxima ciega.');
 if(ruleId===rules.cashThreshold){
  const hands=guidance.cashflowReference?.minimumHandsToMatchSkip;
  return translateAdvisorText(hands?`Si ganas con ${hands} ${hands===1?'mano sobrante':'manos sobrantes'}, igualas o mejoras el salto y conservas la tienda.`:'Si ganas, igualas o mejoras el salto y conservas la tienda.');
 }
 if(ruleId===rules.tagContext&&preferred==='play')return translateAdvisorText(reason);
 if(ruleId===rules.queue)return translateAdvisorText('Si ganas, conservas la tienda. Las etiquetas pendientes pueden cambiar el premio del salto.');
 if(ruleId===rules.persistent)return translateAdvisorText('Si ganas, conservas la tienda. Los efectos de tus jokers dejan abierta la utilidad del salto.');
 if(guidance.askNextBlindPlan)return translateAdvisorText('Conserva la tienda hasta confirmar que puedes superar la siguiente ciega sin comprar aquí.');
 const tagReason=guidance.tag.id?playReasons[guidance.tag.id]:undefined;
 return translateAdvisorText(tagReason??'Si ganas, cobras y visitas la tienda antes de la próxima ciega.');
}

export function compactBlindGuidance(guidance:BlindGuidance):{title:string;reason:string}{
 const recommendation=guidance.recommendation;
 if(recommendation.ruleId===BLIND_GUIDANCE_POLICY.rules.tagRule)return {title:t(recommendation.preferred==='skip'?'advisor.skip':'advisor.play'),reason:translateAdvisorText(recommendation.reason)};
 if(recommendation.status==='abstain')return {title:t('advisor.missingData'),reason:t('advisor.completeBlindData')};
 if(recommendation.preferred==='skip')return {title:t('advisor.skip'),reason:skipReason(guidance)};
 // The detailed comparison can leave the tradeoff open. The visible advice
 // defaults to keeping the shop while the advantage of skipping is unresolved.
 return {title:t('advisor.play'),reason:playReason(guidance)};
}
export function renderBlindGuidance(guidance:BlindGuidance):HTMLElement{
 const host=el('section','','blind-guidance');host.id='blind-guidance';host.dataset.status=guidance.recommendation.status;host.dataset.preferred=guidance.recommendation.preferred??'none';host.dataset.rule=guidance.recommendation.ruleId;
 const summary=compactBlindGuidance(guidance);
 host.append(el('h3',summary.title),el('p',summary.reason));
 const detail=el('details');detail.append(el('summary',t('advisor.reasonsAndConditions')));
 if(guidance.recommendation.reason!==summary.reason)detail.append(el('p',translateAdvisorText(guidance.recommendation.reason)));
 const estimate=guidance.bossEstimate??guidance.nextBlindEstimate;
 if(estimate){
  const panel=el('section');panel.id=guidance.bossEstimate?'blind-boss-estimate':'blind-next-estimate';panel.dataset.status=estimate.status;
  panel.append(el('h4',t(guidance.bossEstimate?'advisor.bossEstimateTitle':'advisor.nextBlindEstimateTitle')));
  if(estimate.status==='estimated'){
   const fmt=(n:number)=>formatNumber(n,{maximumFractionDigits:2});
   panel.append(el('p',t('advisor.estimateMean',{points:fmt(estimate.estimatedPoints),target:fmt(estimate.target)})));
   if(estimate.pointsPerPlayedHand!==null)panel.append(el('p',t('advisor.estimatePerHand',{points:fmt(estimate.pointsPerPlayedHand)})));
   panel.append(
    el('p',t('advisor.estimateRange',{p10:fmt(estimate.p10Points),p90:fmt(estimate.p90Points),median:fmt(estimate.medianPoints)})),
    el('p',t('advisor.estimateReached',{reached:estimate.reachedCount,samples:estimate.sampleCount})));
   host.append(panel);
  }else{
   panel.append(el('p',translateAdvisorText(estimate.reason)));
   detail.append(panel);
  }
 }
 for(const [key,items]of [['advisor.section.reasons',guidance.reasons],['advisor.section.sacrifices',guidance.sacrifices],['advisor.section.conditions',guidance.conditions],['advisor.section.limitations',guidance.limitations]] as const){
  if(!items.length)continue;detail.append(el('h4',t(key)));for(const text of items)detail.append(el('p',translateAdvisorText(text)));
 }
 if(guidance.cashflowReference){const ref=guidance.cashflowReference;detail.append(el('h4',t('advisor.cashflowTitle')),el('small',t('advisor.cashflowSkipIncome',{amount:ref.skipImmediateIncome})));for(const row of ref.rows)detail.append(el('small',t('advisor.cashflowRow',{hands:row.handsRemaining,earned:row.earned,balance:row.balanceAfter})));for(const text of ref.assumptions)detail.append(el('small',translateAdvisorText(text)));}
 host.append(detail);return host;
}
export function renderBlindDecision(report:BlindDecision,state:GameState,guidance?:BlindGuidance,explicitPlans=false):HTMLElement{
 const loc=getLocale();
 const host=el('div','','blind-comparison');host.id='blind-comparison-result';host.dataset.recommendation=report.recommendation.status;
 const blind=state.observed.nextBlind.status==='known'?state.observed.nextBlind.value:null;
 const tag=state.schemaVersion==='0.2'&&state.phase==='blind_select'&&state.phaseData.skipTag.status==='known'?state.phaseData.skipTag.value:null;
 host.append(el('small',`${loc==='en'?'Revision':'Revisión'} ${report.binding.revision} · ${tag?tagDisplayName(tag,loc):(loc==='en'?'Tag unrecorded':'Etiqueta sin registrar')}`));
 const grid=el('div','','blind-choice-grid'),play=el('section'),skip=el('section');play.append(el('h3',t('advisor.play')),el('p',blind?.reward.status==='known'?(loc==='en'?`Recorded reward: $${blind.reward.value}, if you beat the blind.`:`Premio registrado: $${blind.reward.value}, si superas la ciega.`):(loc==='en'?'Reward unrecorded.':'Premio sin registrar.')),el('small',loc==='en'?'Keep the shop visit and round effects. No offers are invented.':'Conservas la visita a tienda y los efectos de jugar esta ronda. No se inventan ofertas.'));
 const single=report.differences.length===1?report.differences[0]:undefined;
 if(single?.moneyAfterPlay!==null&&single?.moneyAfterPlay!==undefined)play.insertBefore(el('strong',amount(state.observed.money.status==='known'?state.observed.money.value:null)+' → '+amount(single.moneyAfterPlay),'blind-balance'),play.children[1]??null);
 skip.append(el('h3',t('advisor.skip')));
 if(report.skip.ok){const s=report.skip.value;skip.append(el('strong',amount(s.moneyBefore)+' → '+amount(s.moneyAfter),'blind-balance'),el('small',`Ingreso inmediato ${amount(s.immediateIncome)} · sin cobro de ronda ni tienda.`));if(s.deferredIncome)skip.append(el('p',`$${s.deferredIncome.dollars} pendientes: ${s.deferredIncome.condition}`));}
 else if(guidance&&!explicitPlans&&report.skip.errors.every(e=>e.code==='unsupported_tag'&&e.path==='$.phaseData.skipTag'))skip.append(el('small','Esta etiqueta se valora en la orientación de arriba.'));
 else for(const e of report.skip.errors)skip.append(el('p',e.message,'error'));
 grid.append(play,skip);if(guidance)host.append(renderBlindGuidance(guidance));host.append(grid);
 if(!guidance||report.recommendation.status!=='abstain')host.append(el('p','Comparación calculada: '+report.recommendation.reason,'notice'));
 for(const d of report.differences)if(d.playMinusSkip!==null){const label=report.play?.ok?report.play.value.scenarioConsequences.plans.find(p=>p.id===d.scenarioId)?.description:d.scenarioId;host.append(el('small',`${label??d.scenarioId}: jugar deja ${signed(d.playMinusSkip)} $ frente al saldo inmediato del salto, antes de gastar en tienda.`));}
 route(host,'Ciega actual · planes al jugar',report.play);route(host,'Ciega siguiente · planes después del salto',report.afterSkip);
 for(const e of report.errors)host.append(el('small',e.message,'error'));
 const details=el('details');details.append(el('summary','Sacrificios, cálculos y límites'));for(const s of report.sacrifices)details.append(el('p',s));
 if(report.skip.ok)for(const t of report.skip.trace)details.append(el('small',t.label+': '+Object.entries(t.values).map(([k,v])=>k+'='+v).join(', ')));
 for(const l of report.limitations)details.append(el('p',l));host.append(details,el('small','Proyección · reglas provisionales por inspección del ejecutable. Consultar no registra acciones.'));
 return host;
}
export function blindComparisonButton(options:BlindViewOptions):HTMLButtonElement{
 const button=el('button','Jugar / saltar','secondary');button.id='run-compare-blind';button.type='button';
 button.onclick=()=>{
  const loc=getLocale();
  const body=el('div','','journey-dialog blind-choice-dialog'),label=el('label'),scope=el('select');scope.id='blind-plan-scope';label.htmlFor=scope.id;label.append(el('span',loc==='en'?'Analysis hands · optional':'Jugadas de Análisis · opcional'));
  for(const [id,text]of loc==='en'?[['none','No hands'],['play','Evaluate current blind'],['skip','Evaluate next blind after skip']]:[['none','Sin jugadas'],['play','Evaluar contra la ciega actual'],['skip','Evaluar contra la siguiente tras saltar']]){const o=el('option',text);o.value=id!;scope.append(o);}label.append(scope);
  const strictLabel=el('label','','check'),strict=el('input');strict.type='checkbox';strict.id='blind-strict';strictLabel.append(strict,el('span',loc==='en'?'Require in-game observed rules':'Exigir reglas observadas en partida'));
  const riskLabel=el('label'),risk=el('select');risk.id='blind-risk';riskLabel.htmlFor=risk.id;riskLabel.append(el('span',loc==='en'?'How comfortable is this blind? · optional':'¿Cómo llegas a esta ciega? · opcional'));
  for(const [id,text]of loc==='en'?[['unknown','Not sure'],['comfortable','Usually clear it'],['tight','Feels tight']]:[['unknown','No lo sé'],['comfortable','La suelo superar'],['tight','Voy justo']]){const o=el('option',text);o.value=id!;risk.append(o);}riskLabel.append(risk);
  const planLabel=el('label'),nextPlan=el('select');nextPlan.id='blind-next-plan';planLabel.htmlFor=nextPlan.id;
  planLabel.append(el('span',loc==='en'?'If you skip, how ready are you for the next blind?':'Si saltas esta ciega, ¿cómo llegas a la siguiente?'),nextPlan);
  for(const [value,text] of (loc==='en'?[['unknown','Not sure'],['ready','Can beat it right now'],['need_shop','Need to play and visit the shop']]:[['unknown','No lo sé'],['ready','Puedo pasarla con lo que tengo ahora'],['need_shop','Necesito jugar y pasar por la tienda']]) as readonly (readonly [string,string])[]){
   const choice=el('option',text);choice.value=value;nextPlan.append(choice);
  }
  const result=el('div'),advanced=el('div','','blind-plan-controls');result.setAttribute('aria-live','polite');advanced.append(label,strictLabel);body.append(riskLabel,planLabel,result,advanced);
  const adviceView=createBlindGuidanceView();
  const refreshAdvice=()=>{if(body.closest('dialog')?.open)calculate();};
  let evaluatedState='';
  const calculate=(rememberAnswers=false)=>{result.replaceChildren();try{
   const state=options.state(),stateToken=JSON.stringify(state);
   if(evaluatedState!==stateToken){
    const saved=currentBlindAnswers(state);risk.value=saved.risk;nextPlan.value=saved.nextBlindPlan;
   }
   evaluatedState=stateToken;
   const answers:BlindAnswers={risk:risk.value as BlindAnswers['risk'],nextBlindPlan:nextPlan.value as BlindAnswers['nextBlindPlan']};
   if(rememberAnswers){
    declaration={runId:state.runId,revision:state.revision,answers};
    options.riskChanged?.();
   }
   const {guidance,pending}=adviceView.read(state,{...answers,requireObserved:strict.checked},refreshAdvice);
   const configured=guidance.ok&&guidance.value.recommendation.ruleId===BLIND_GUIDANCE_POLICY.rules.tagRule;
   riskLabel.hidden=configured;risk.disabled=configured;
   planLabel.hidden=pending||!guidance.ok||!guidance.value.askNextBlindPlan;nextPlan.disabled=planLabel.hidden;
   result.setAttribute('aria-busy',String(pending));
   if(pending){result.append(el('p',pendingBlindAdvice));return;}
   const scenarios=scope.value==='none'?undefined:options.scenarios();
   if(scopesNeedPlan(scope.value)&&!scenarios?.length){result.append(el('p','Añade jugadas en Análisis y declara sus cartas y robos.','error'));return;}
   const report=compareBlindChoices(state,{requireObserved:strict.checked,...(scope.value==='play'?{playScenarios:scenarios!}:scope.value==='skip'?{afterSkipScenarios:scenarios!}:{})});
   if(report.ok)result.append(renderBlindDecision(report.value,state,guidance.ok?guidance.value:undefined,scopesNeedPlan(scope.value)));
   else{
    if(guidance.ok)result.append(renderBlindGuidance(guidance.value));
    if(!configured||scope.value!=='none')for(const e of report.errors)result.append(el('p',e.message,'error'));
   }
  }catch(e){adviceView.cancel();result.removeAttribute('aria-busy');planLabel.hidden=true;nextPlan.disabled=true;result.append(el('p',e instanceof Error?e.message:'Revisa los datos.','error'));}};
  scope.onchange=()=>calculate();strict.onchange=()=>calculate();risk.onchange=nextPlan.onchange=()=>calculate(true);
  const link=el('a',loc==='en'?'Edit hands in Analysis →':'Editar jugadas en Análisis →');link.href='#evaluation';link.onclick=()=>document.querySelector<HTMLDialogElement>('#confirmation')?.close();body.append(link);
  options.open(loc==='en'?'Play or Skip':'Jugar o saltar',body,t('common.close'),()=>true);
  body.closest('dialog')?.addEventListener('close',()=>adviceView.cancel(),{once:true});
  calculate();
 };
 return button;
}
const scopesNeedPlan=(scope:string)=>scope==='play'||scope==='skip';

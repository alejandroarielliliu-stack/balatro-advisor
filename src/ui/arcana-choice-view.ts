import {getLocale,t} from '../i18n/index.js';
import {translateAdvisorText} from '../i18n/advisor-translate.js';
import type {GameState} from '../state/model.js';
import type {Card} from '../catalog/initial.js';
import {compareArcanaChoices,arcanaChoicesAreCurrent} from '../advisor/arcana-choices.js';
import type {ArcanaChoiceReport} from '../advisor/arcana-choices.js';
import {inventoryCards} from '../state/inventory-changes.js';
import {consumableLabel} from './consumable-labels.js';
import {tarotCardLabel} from './tarot-view.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',cls='')=>{const node=document.createElement(tag);node.textContent=text;node.className=cls;return node;};
const signed=(n:number)=>n>0?'▲ +'+n.toFixed(1):n<0?'▼ '+n.toFixed(1):'◆ 0.0';
// Retain only the last report. Re-rendering unchanged data must not repeat a
// bounded search, and a revision or same-revision correction invalidates it.
let cached:ArcanaChoiceReport|null=null;

/** Read-only next-choice projections. Applying targets selects a preview, never
 * confirms an action. The existing T09b button remains the only write path. */
export function mountArcanaComparison(host:HTMLElement,state:GameState,guide:HTMLElement){
 const panel=el('section','','pack-comparison arcana-comparison');panel.id='arcana-comparison';panel.dataset.inputRevision=String(state.revision);panel.setAttribute('aria-label',t('pack.arcanaAria'));
 const header=el('div','','pack-comparison-heading');header.append(el('h3',t('pack.arcanaTitle')));panel.append(header);
 const status=el('p','','pack-choice-status');status.id='arcana-choice-status';status.setAttribute('aria-live','polite');
 const coverage=el('small','','muted');coverage.id='arcana-choice-coverage';guide.append(status);panel.append(coverage);
 const explanation=el('details','','pack-comparison-details'),body=el('div');explanation.append(el('summary',t('pack.criteriaSummary')),body);panel.append(explanation);host.append(panel);
 const result=cached&&arcanaChoicesAreCurrent(cached,state)?{ok:true as const,value:cached}:compareArcanaChoices(state),report:ArcanaChoiceReport|null=result.ok?result.value:null;
 if(report)cached=report;
 const byOptionId=new Map(report?.options.map(o=>[o.id,o])??[]);
 let preferredEntryId:string|null=null;
 const cards=inventoryCards(state)??[],byId=new Map(cards.map(c=>[c.instanceId,c]));
 const targetLabel=(id:string)=>{const card=byId.get(id);return card?tarotCardLabel(card):id;};
 if(!report){status.dataset.kind='abstain';status.textContent=t('pack.noComparison');for(const error of result.ok?[]:result.errors)body.append(el('small',translateAdvisorText(error.message)));coverage.textContent=t('pack.arcanaNoTargets');}
 else{
  const recommendation=report.recommendation;status.dataset.kind=recommendation.kind;
  status.textContent=recommendation.kind==='conditional'?t('pack.arcanaConditional')
   :recommendation.kind==='tie'?t('pack.arcanaTie')
   :recommendation.kind==='tradeoff'?t('pack.arcanaTradeoff')
   :(recommendation.reasons[0]?translateAdvisorText(recommendation.reasons[0]):t('pack.arcanaNoConclusion'));
  const c=report.coverage;coverage.textContent=getLocale()==='en'
   ?`${c.enumerated}${c.theoreticalCount===null?'':` of ${c.theoreticalCount}`} usage options · next choice${c.truncated?' · bounded search':''}`
   :`${c.enumerated}${c.theoreticalCount===null?'':` de ${c.theoreticalCount}`} alternativas de uso · próxima elección${c.truncated?' · búsqueda limitada':''}`;
  if(recommendation.kind==='abstain'&&recommendation.reasons[0])panel.append(el('small',translateAdvisorText(recommendation.reasons[0]),'pack-choice-warning'));
  if(recommendation.kind==='conditional'){
   const preferred=report.options.filter(o=>recommendation.optionIds.includes(o.id));
   const first=preferred[0];
   if(first?.entryId&&preferred.every(option=>option.entryId===first.entryId&&option.projection.ok)){
    preferredEntryId=first.entryId;
    status.textContent=t('pack.arcanaSuggested',{name:consumableLabel(first.label)});
   }
   const names=preferred.slice(0,2).map(o=>o.entryId===null?t('pack.arcanaOmit'):consumableLabel(o.label)+(o.targetCardIds.length?` → ${o.targetCardIds.map(targetLabel).join(', ')}`:` · ${t('pack.arcanaNoTargetCards').toLowerCase()}`));
   panel.append(el('small',names.join(' / ')+(preferred.length>2?(getLocale()==='en'?` and ${preferred.length-2} more options`:` y ${preferred.length-2} opciones más`):''),'arcana-preferred'));
  }
  for(const reason of recommendation.reasons)body.append(el('p',translateAdvisorText(reason)));
  for(const limitation of report.limitations)body.append(el('small',translateAdvisorText(limitation)));
  const skip=report.options.find(o=>o.entryId===null);
  if(skip){body.append(el('b',t('pack.arcanaOmit')));if(skip.composition?.globalDelta!==null&&skip.composition?.globalDelta!==undefined)body.append(el('small',`${getLocale()==='en'?'Index delta':'Cambio del índice'}: ${signed(skip.composition.globalDelta)}. ${t('pack.skipNoRefund')}`));for(const error of skip.errors)body.append(el('small',translateAdvisorText(error.message)));for(const change of skip.consequences?.counters??[]){if(change.before?.status==='known'&&change.after?.status==='known')body.append(el('small',`${change.catalogId} · ${change.key}: ${change.before.value} → ${change.after.value}`));}}
 }
 return {preferredEntryId,addEntry(entryId:string,target:HTMLElement,selectTargets:(ids:string[])=>void){
  if(!report)return;
  const options=report.options.filter(o=>o.entryId===entryId),ordered=report.order.flatMap(id=>{const option=byOptionId.get(id);return option?.entryId===entryId?[option]:[];});
  if(!ordered.length){target.append(el('small',t('pack.arcanaNoTargetsForCard'),'muted'));return;}
  const details=el('details','','pack-choice-reasons arcana-entry-comparison');details.dataset.arcanaEntryComparison=entryId;details.append(el('summary',t('pack.arcanaTargetsSummary',{count:options.length})));
  details.append(el('small',t('pack.arcanaTieNote'),'muted'));
  const list=el('div','','arcana-target-list'),more=el('button',t('pack.arcanaShowMore',{shown:Math.min(5,ordered.length),total:ordered.length}),'secondary');more.type='button';let shown=5;
  const refresh=()=>{
   list.replaceChildren();
   for(const option of ordered.slice(0,shown)){
    const row=el('div','','arcana-target-option');row.dataset.arcanaCandidate=option.id;
    row.append(el('b',option.targetCardIds.length?option.targetCardIds.map(targetLabel).join(' + '):t('pack.arcanaNoTargetCards')));
    if(option.projection.ok&&option.projection.value.moneyChange){const change=option.projection.value.moneyChange;row.append(el('small',`${getLocale()==='en'?'Money':'Dinero'} $${change.before} → $${change.after} (+$${change.income})`));}
    if(option.composition){
     const changed=option.composition.sections.filter(s=>s.delta!==null&&s.delta!==0);
     row.append(el('small',changed.length?changed.map(s=>`${translateAdvisorText(s.label)} ${signed(s.delta!)}`).join(' · '):(getLocale()==='en'?'No difference across sections':'Sin diferencia en los apartados'),'muted'));
    }
    for(const change of option.cardChanges){
     if(change.before.enhancement!==change.after.enhancement&&change.before.enhancement!=='none')row.append(el('small',getLocale()==='en'?`Replaces ${targetLabel(change.cardId)} with ${tarotCardLabel(change.after as Card)}.`:`Sustituye ${targetLabel(change.cardId)} por ${tarotCardLabel(change.after as Card)}.`,'pack-choice-warning'));
    }
    if(option.projection.ok){
     const button=el('button',t('pack.arcanaUseTargets'),'secondary');button.type='button';button.dataset.arcanaTargets=option.id;button.dataset.entryId=entryId;button.dataset.targetCardIds=JSON.stringify(option.targetCardIds);
     button.onclick=()=>selectTargets([...option.targetCardIds]);if(option.targetCardIds.length)row.append(button);
    }else for(const error of option.errors)row.append(el('small',translateAdvisorText(error.message),'error'));
    list.append(row);
   }
   more.hidden=shown>=ordered.length;more.textContent=t('pack.arcanaShowMore',{shown:Math.min(shown,ordered.length),total:ordered.length});
  };
  more.onclick=()=>{shown+=20;refresh();};refresh();details.append(list,more,el('small',t('pack.arcanaPreviewNote'),'muted'));target.append(details);
 }};
}

import {t} from '../i18n/index.js';
import {translateAdvisorText} from '../i18n/advisor-translate.js';
import type {ActionCapability,ShopDecision} from '../advisor/decision.js';
import type {ShopOption} from '../advisor/shop-context.js';
import {QUICK_SHOP_POLICY} from '../advisor/quick-shop-policy.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';

export interface ShopAdviceSummary {
 title:string;status:'conditional'|'tie'|'abstain';
 benefit:string|null;sacrifice:string|null;pending:string|null;scope:string;planReason:string|null;
 choices:{id:string;title:string;moneyAfter:number|null;price:number|null}[];
}
type Capability=Pick<ActionCapability,'id'|'optionId'|'status'|'errors'|'consequences'|'moneyAfter'>;
/** The green mark describes a purchase the policy compared and the player can actually register. */
export function comparedShopPurchase(decision:ShopDecision){
 const preferred=decision.context.recommendation.preferredJoker;
 if(decision.scenarios||!preferred)return null;
 const action=decision.actions.find(item=>item.optionId===preferred.offerId&&item.action.type==='buy');
 return action?.confirmation==='explicit_confirmation_required'?preferred:null;
}
const resourceLabel=(field:string)=>({
 handsPerRound:t('shop.advice.res.handsPerRound'),
 discardsPerRound:t('shop.advice.res.discardsPerRound'),
 handSize:t('shop.advice.res.handSize'),
 jokerSlots:t('shop.advice.res.jokerSlots'),
 interestCap:t('shop.advice.res.interestCap'),
}[field]??field);
const name=(id:string)=>ALL_JOKER_FACTS[id]?.name??Object.values(ALL_JOKER_FACTS).find(j=>j.artId===id)?.name??id;

function preparedBenefit(option:ShopOption):string|null {
 const own=option.findings?.find(f=>f.ruleId===QUICK_SHOP_POLICY.rules.additionalScoring)?.values?.ownMult;
 if(typeof own==='number')return t('shop.advice.ownMult',{mult:own});
 const resources=Object.entries(option.resourceChanges??{});
 if(resources.length)return t('shop.advice.totalsAfterBuy',{list:resources.map(([field,n])=>`${n} ${resourceLabel(field)}`).join(', ')});
 if(option.fit?.readiness==='ready'){const txt=option.fit.signals.find(s=>s.id==='preparation')?.text;return txt?translateAdvisorText(txt):null;}
 if(option.fit?.readiness==='potential')return t('shop.advice.potentialEffect');
 return null;
}
function sacrifice(option:ShopOption|undefined,capability:Capability|undefined):string|null {
 const parts:string[]=[];
 // Only H2 transaction data supplies the net cost. Manual price arithmetic is
 // retained in choices, but never promoted to a validated replacement cost.
 const net=capability?.consequences?.money.delta;
 const netCost=net===null||net===undefined?option?.fit?.purchase.status==='legal'?option.fit.purchase.netCost:undefined:-net;
 if(netCost!==undefined){
  const moneyAfter=capability?.moneyAfter??option?.fit?.purchase.moneyAfter;
  parts.push(t('shop.advice.netCost',{cost:netCost})+(moneyAfter!==null&&moneyAfter!==undefined?t('shop.advice.moneyLeftSuffix',{money:moneyAfter}):''));
 }
 const removed=capability?.consequences?.removed??[];
 for(const joker of removed){
  const counters=Object.entries(joker.counters).map(([key,f])=>`${key}=${f.status==='known'?f.value:t('common.unknown').toLowerCase()}`);
  const effect=option?.findings?.some(f=>f.ruleId===QUICK_SHOP_POLICY.rules.generationLoss)?t('shop.advice.loseGeneration'):t('shop.advice.loseEffect');
  parts.push(t('shop.advice.loseJoker',{name:name(joker.catalogId),counters:counters.length?' ('+counters.join(', ')+')':'',effect}));
 }
 const interest=option?.economics?.interest;
 if(interest&&interest.change!==0)parts.push(t('shop.advice.isolatedInterest',{before:interest.before,after:interest.after}));
 return parts.length?parts.join('; ')+'.':null;
}

/** The same facts used by the compact recommendation, also for individual rows. */
export function describeShopOption(option:ShopOption|undefined,capability:Capability|undefined):{benefit:string|null;sacrifice:string|null}{
 return {benefit:option?preparedBenefit(option):null,sacrifice:sacrifice(option,capability)};
}

function pending(decision:ShopDecision,selected:ShopOption[],capabilities:Capability[]):string|null {
 const selectedIds=new Set(selected.map(o=>o.id));
 const relevant=capabilities.filter(c=>selectedIds.has(c.optionId)||(decision.context.recommendation.status==='abstain'&&c.optionId!=='hold'));
 const conditions=selected.flatMap(option=>{
  const labels:string[]=[],fit=option.fit;
  const preparation=fit?.readiness==='potential'?fit.signals.find(s=>s.id==='preparation'):undefined;
  if(preparation)labels.push(preparation.text);
  const removed=capabilities.find(c=>c.optionId===option.id)?.consequences?.removed;
  labels.push(...(fit?.signals??[]).filter(s=>s.kind==='conflict'&&!(s.id==='replacement-loss'&&removed?.length)).map(s=>s.text));
  return [...new Set(labels)].map(text=>selected.length>1?`${option.title}: ${text}`:text);
 });
 const withConditions=(message:string|null)=>[...new Set([...(message?[message]:[]),...conditions])].join(' ')||null;
 if(relevant.some(c=>c.status==='pending_evidence'))return withConditions(t('shop.advice.strictPending'));
 const illegal=relevant.find(c=>c.status==='illegal'||c.status==='invalid');
 if(illegal)return withConditions(illegal.errors.map(e=>translateAdvisorText(e.message)).join(' '));
 const unsupported=relevant.find(c=>c.status==='unsupported');
 if(unsupported)return withConditions(t('shop.advice.unsupportedPrefix',{message:unsupported.errors.map(e=>translateAdvisorText(e.message)).join(' ')}));
 const missing=relevant.find(c=>c.status==='missing_data');
 if(missing){
  const option=decision.context.options.find(o=>o.id===missing.optionId);
  if(option?.price===null)return withConditions(option.kind==='reroll'?t('shop.advice.missingRerollPrice',{title:option.title}):t('shop.advice.missingEffects',{title:option.title}));
  const question=decision.questions.find(q=>q.operationIds.includes(missing.id));
  return withConditions(translateAdvisorText(question?.message??missing.errors.map(e=>e.message).join(' ')));
 }
 const unknownOffer=decision.context.options.find(o=>o.kind!=='hold'&&o.kind!=='reroll'&&o.kind!=='pack'&&o.affordability!=='unaffordable'&&(o.kind==='other'||o.fit?.purchase.status==='unknown'||o.fit?.readiness==='unknown'||o.price===null));
 if(unknownOffer){
  if(unknownOffer.price===null)return withConditions(t('shop.advice.missingOfferPrice',{title:unknownOffer.title}));
  const missingPreparation=unknownOffer.fit?.readiness==='unknown'?unknownOffer.fit.signals.find(s=>s.id==='preparation')?.text:null;
  return withConditions(missingPreparation?`${unknownOffer.title}: ${translateAdvisorText(missingPreparation)}`:t('shop.advice.unevaluatedOffer',{title:unknownOffer.title}));
 }
 const questions=decision.questions.filter(q=>q.operationIds.some(id=>relevant.some(c=>c.id===id)||selected.some(o=>id==='fit:'+o.id)));
 if(questions.length)return withConditions(questions[0]!.message);
 return withConditions(null);
}

/** Presentation only: preserve the policy's title, status and choice order.
 * No rule calculations, new ranking, state projection or persistence here. */
export function buildShopAdviceSummary(decision:ShopDecision):ShopAdviceSummary {
 const recommendation=decision.context.recommendation;
 const choices=recommendation.offerIds.flatMap(id=>{
  const option=decision.context.options.find(o=>o.id===id);
  return option?[{id:option.id,title:option.title,moneyAfter:option.moneyAfter,price:option.price}]:[];
 });
 const selected=choices.flatMap(choice=>{
  const option=decision.context.options.find(o=>o.id===choice.id);
  return option&&option.kind!=='hold'?[option]:[];
 });
 const capabilities:Capability[]=[...decision.actions,...decision.voucherActions,...decision.packActions];
 let benefit:string|null=null,cost:string|null=null;
 if(recommendation.status!=='abstain'){
  if(selected.length===1){const option=selected[0]!,comparison=decision.context.comparisons?.find(c=>c.preferredId===option.id);benefit=comparison?t('shop.advice.comparisonMult',{preferredMult:comparison.values.preferredMult,preferredCost:comparison.values.preferredNetCost,otherMult:comparison.values.otherMult,otherCost:comparison.values.otherNetCost}):preparedBenefit(option);cost=sacrifice(option,capabilities.find(c=>c.optionId===option.id));
   if(option.kind==='reroll'&&option.price!==null&&option.moneyAfter!==null){cost=t('shop.advice.rerollCost',{price:option.price,money:option.moneyAfter});}
  }
  else if(selected.length>1){benefit=t('shop.advice.multipleEffects');cost=t('shop.advice.compareDetails');}
  else if(choices.some(o=>o.id==='hold')){const hold=choices.find(o=>o.id==='hold')!;benefit=hold.moneyAfter===null?t('shop.advice.keepJokers'):t('shop.advice.keepMoneyAndJokers',{money:hold.moneyAfter});
   const investment=decision.context.options.find(o=>o.findings?.some(f=>f.ruleId===QUICK_SHOP_POLICY.rules.futureInvestment));
   if(investment)benefit+=t('shop.advice.futureInvestment',{title:investment.title,money:investment.moneyAfter??'?'});
  }
 }
 const provisional=capabilities.some(c=>c.status==='provisional');
 const scope=(decision.context.recommendation.scope==='evaluated-options'?t('shop.advice.partialScope'):'')+t(decision.scenarios===null?'shop.advice.heuristicNoSurvival':'shop.advice.heuristicScenarios')+(provisional?t('shop.advice.provisionalRules'):'');
 return {title:translateAdvisorText(recommendation.title),status:recommendation.status,benefit,sacrifice:cost,pending:pending(decision,selected,capabilities),scope,choices,planReason:recommendation.planReason?translateAdvisorText(recommendation.planReason):null};
}

import {jokerArt} from './collection.js';
import type {JokerCollection,JokerReference} from '../catalog/collection.js';
import type {PreviewRenderer} from './joker-bay.js';
import type {GameState} from '../state/model.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {quoteShopPrice} from '../rules/shop-pricing.js';
import type {ShopPriceRequest} from '../rules/shop-pricing.js';
import {normalizeShopSnapshot} from '../rules/shop-offer-prices.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {inspectShopDecision} from '../advisor/decision.js';
import type {ShopDecision,OperationStatus} from '../advisor/decision.js';
import type {ShopSnapshot} from '../advisor/shop-context.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import type {AdvisorScenario} from '../advisor/advisor.js';
import {renderImmediateConsequences,renderScenarioConsequences} from './consequences-view.js';
import {buildShopAdviceSummary} from './shop-advice-summary.js';
import {inspectShopAlternatives,shopAlternativesAreCurrent} from '../advisor/shop-alternatives.js';
import type {ShopAlternativesReport} from '../advisor/shop-alternatives.js';
import {mountShopComparison} from './shop-comparison-view.js';
import {currentShopPlan,openShopPlan} from './shop-plan-view.js';
import {observedRerollQuote} from '../rules/reroll-quote.js';
import {setBalatroEntityText,setJokerBalatroText} from './balatro-text.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',cl='')=>{const e=document.createElement(tag);e.textContent=text;e.className=cl;return e;};
const known=<T>(value:T)=>({status:'known' as const,source:'manual' as const,value});
export interface ShopContext {
 state:()=>GameState;recordedState?:()=>GameState|undefined;ante:()=>number;changed?:()=>void;
 scenarios?:()=>AdvisorScenario[];
 /** Transcribe visible joker offers; this is not an acquisition. */
 observe?:(snapshot:ShopSnapshot,scope?:'all'|'voucher'|'pack')=>string|null;
 observeQuote?:(price:number|null,binding:Pick<GameState,'runId'|'revision'>,complete?:boolean)=>string|null;
 /** Opens the explicit performed-action confirmation, separate from consultation. */
 confirm?:(offerId:string,replacementId:string)=>string|null;
 confirmSale?:(instanceId:string)=>string|null;
 confirmVoucher?:(offerId:string)=>string|null;
 confirmPack?:(offerId:string)=>string|null;
 undo?:()=>string|null;canUndo?:()=>boolean;status?:()=>string|null;
 controlsChanged?:()=>void;
}
interface ListedJoker {joker:JokerReference;offerId:string;sellId:string;price:number|null;edition:string;stickers:string[];couponed?:boolean;counters?:ShopSnapshot['jokers'][number]['counters']}
// Recorded joker/voucher/pack shelf; other cards and replacement choices remain hypothetical.
const candidates:ListedJoker[]=[],voucherOffers:ShopSnapshot['vouchers']=[],packOffers:ShopSnapshot['packs']=[],otherOffers:NonNullable<ShopSnapshot['others']>=[];
let rerollCost:number|null=null,binding:string|undefined,shelfBinding:string|undefined,mountId=0,shopId='mesa-shop';
const catalogId=(joker:JokerReference)=>Object.keys(ALL_JOKER_FACTS).find(id=>ALL_JOKER_FACTS[id]!.artId===joker.id)??joker.id;
export const readShopSnapshot=():ShopSnapshot=>({id:shopId,jokers:candidates.map(c=>({offerId:c.offerId,catalogId:catalogId(c.joker),price:c.price,edition:c.edition,stickers:[...c.stickers],...(c.couponed!==undefined?{couponed:c.couponed}:{}),...(c.counters?{counters:structuredClone(c.counters)}:{}),...(c.sellId?{replacementId:c.sellId}:{})})),vouchers:structuredClone(voucherOffers),packs:structuredClone(packOffers),others:structuredClone(otherOffers),rerollCost});
let invalidate=()=>{},refreshControls=()=>{};let timer:ReturnType<typeof setTimeout>|undefined;
export function invalidateCandidates(){invalidate();}
/** Refresh a saved revision without replacing a dialog the user just opened. */
export function refreshCandidateControls(){clearTimeout(timer);refreshControls();}
document.addEventListener('shop-plan-change',refreshCandidateControls);
export function mountCandidates(host:HTMLElement,preview:PreviewRenderer,replacements:()=>{id:string;name:string}[],context?:ShopContext){
 const mounted=++mountId;
 let hydrated=false,extrasHydrated=false;
 const loadingMessage='La tienda se está recuperando. Inténtalo de nuevo en un momento.';
 clearTimeout(timer);host.id='joker-candidates';host.className='candidate-panel storefront';
 host.addEventListener('click',e=>e.stopPropagation());host.addEventListener('input',e=>e.stopPropagation());host.addEventListener('change',e=>e.stopPropagation());
 // Editing a name must never submit the real-state form through implicit Enter.
 host.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target instanceof HTMLInputElement)e.preventDefault();});
 const changed=()=>context?.changed?.();
 const restoreExtras=(state:GameState|undefined)=>{
  rerollCost=state?observedRerollQuote(state):null;
  const shop=state?.schemaVersion==='0.2'&&state.observed.shop.status==='known'?state.observed.shop.value:undefined;
  voucherOffers.splice(0,voucherOffers.length,...(shop?.voucherOffers??[]).filter(v=>VOUCHER_CATALOG.some(entry=>entry.id===v.catalogId)).map(v=>({offerId:v.offerId,catalogId:v.catalogId,price:v.price.status==='known'?v.price.value:null})));
  packOffers.splice(0,packOffers.length,...(shop?.packOffers??[]).flatMap(o=>{const p=BOOSTER_CATALOG.find(p=>p.id===o.catalogId);return p?[{offerId:o.offerId,family:p.family,size:p.size,price:o.price.status==='known'?o.price.value:null,...(o.couponed!==undefined?{couponed:o.couponed}:{})}]:[];}));extrasHydrated=!!state;
 };
 const calculatePrice=(request:ShopPriceRequest):{price:number|null;reason:string}=>{
  try{if(context){const quote=quoteShopPrice(context.state(),request);return {price:quote.price.status==='known'?quote.price.value:null,reason:quote.price.status==='unknown'?quote.price.reason:quote.breakdown.join(' ')};}}catch{/* Missing context leaves the quote unknown. */}
  return {price:null,reason:'Completa los datos de la partida para calcular el precio.'};
 };
 const repriceCache=(state?:GameState)=>{
  try{
   const current=state??context?.state();if(!current)throw Error();
   const shelf=normalizeShopSnapshot(current,readShopSnapshot()).snapshot;
   for(const c of candidates){const offer=shelf.jokers.find(o=>o.offerId===c.offerId);if(offer){c.price=offer.price;if(offer.couponed===undefined)delete c.couponed;else c.couponed=offer.couponed;}}
   for(const offer of voucherOffers)offer.price=shelf.vouchers.find(o=>o.offerId===offer.offerId)?.price??null;
   for(const offer of packOffers){const quoted=shelf.packs.find(o=>o.offerId===offer.offerId);if(quoted){offer.price=quoted.price;if(quoted.couponed===undefined)delete offer.couponed;else offer.couponed=quoted.couponed;}}
   for(const offer of otherOffers)offer.price=calculatePrice({kind:offer.kind,catalogId:offer.name}).price;
  }catch{for(const offer of [...candidates,...voucherOffers,...packOffers,...otherOffers])offer.price=null;}
 };
 candidates.length=0;voucherOffers.length=0;packOffers.length=0;shopId='mesa-shop';
 try{const state=context?.recordedState?.()??context?.state(),id=state?.runId,nextShop=state?.observed.shop.status==='known'?state.observed.shop.value.shopId:undefined;
  if(binding&&id&&binding!==id||shelfBinding!==undefined&&shelfBinding!==nextShop){otherOffers.length=0;rerollCost=null;}
  binding=id;shelfBinding=nextShop;if(nextShop)shopId=nextShop;restoreExtras(state);
 }catch{ /* Data errors remain visible in the advice. */ }
 const heading=el('div','','section-title'),headingTools=el('div','','store-heading-tools');heading.append(el('h2','Tienda'),headingTools);
 const status=el('p','','muted');status.id='shop-session-status';status.setAttribute('role','status');status.setAttribute('aria-live','polite');
 const showStatus=(message:string|null,error=false)=>{status.textContent=message??'';status.className=error?'error':'muted';};
 const write=(button:HTMLButtonElement)=>{button.dataset.write='';return button;};
 const localDisabled=(control:HTMLButtonElement,disabled:boolean)=>{control.dataset.localDisabled=String(disabled);control.disabled=disabled;};
 const undo=write(el('button','Deshacer','secondary'));undo.type='button';undo.id='shop-undo';
 const refreshUndo=()=>{undo.hidden=!context?.undo;localDisabled(undo,!context?.canUndo?.());context?.controlsChanged?.();};
 undo.onclick=()=>{const error=context?.undo?.()??null;if(error)showStatus(error,true);refreshUndo();};headingTools.append(undo);refreshUndo();
 // A failed observation restores the cache. Opening details and evaluating never call this.
 const observe=(mutate:()=>void,scope:'all'|'voucher'|'pack'='all'):string|null=>{if(!(scope!=='all'?extrasHydrated:hydrated)){showStatus(loadingMessage,true);return loadingMessage;}const before=candidates.map(c=>({item:c,values:{...c,stickers:[...c.stickers]}})),beforeVouchers=structuredClone(voucherOffers),beforePacks=structuredClone(packOffers);mutate();repriceCache();let error:string|null=null;try{error=context?.observe?.(readShopSnapshot(),scope)??null;}catch{error='No se pudieron guardar las ofertas. Se conserva la versión anterior.';}if(error){for(const previous of before)Object.assign(previous.item,previous.values);candidates.splice(0,candidates.length,...before.map(previous=>previous.item));voucherOffers.splice(0,voucherOffers.length,...beforeVouchers);packOffers.splice(0,packOffers.length,...beforePacks);showStatus(error,true);return error;}showStatus(context?.observe?'Ofertas guardadas.':null);changed();refreshUndo();return null;};
 const search=el('button','＋ Comodín','store-search');search.type='button';search.id='store-joker-add';search.setAttribute('aria-label','Buscar comodín');search.onclick=()=>{const input=document.getElementById('bay-search') as HTMLInputElement|null;if(!input)return;const catalogue=input.closest('details');if(catalogue)catalogue.open=true;input.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});input.focus({preventScroll:true});};
 const suggestion=el('button','Registra las ofertas','shop-recommendation');suggestion.type='button';suggestion.id='shop-recommendation';suggestion.setAttribute('aria-haspopup','dialog');
 const layout=el('div','','store-layout'),controls=el('div','','store-controls'),cards=el('div','','store-card-well');controls.append(search);
 const grid=el('div','','candidate-grid'),otherShelf=el('div','','store-other-shelf'),extras=el('div','','store-extras');cards.append(el('h3','Comodines y cartas','store-well-label'),grid,otherShelf);
 const adviceStrip=el('section','','store-advice-strip'),adviceHeading=el('div','','store-advice-heading'),adviceLabel=el('small','Consejo de tienda','store-advice-label'),adviceCopy=el('div','','store-advice-copy'),advicePending=el('p','','store-advice-pending'),adviceScope=el('small','','store-advice-scope');
 adviceStrip.setAttribute('aria-label','Consejo de tienda');adviceHeading.append(adviceLabel,suggestion);adviceStrip.append(adviceHeading,adviceCopy,advicePending,adviceScope);headingTools.append(controls);layout.append(cards,extras,adviceStrip);
 const comparisonHost=el('section');layout.append(comparisonHost);
 const comparison=mountShopComparison(comparisonHost,(alternative,source)=>{
  if(!context)return 'No hay una partida disponible.';
  try{if(!shopAlternativesAreCurrent(source,context.state(),readShopSnapshot()))return 'La partida o la tienda cambiaron. Vuelve a comparar antes de registrar.';}catch{return 'Revisa los datos de la partida.';}
  const reason=context.status?.();if(reason)return reason;
  switch(alternative.action.type){
   case 'hold':return null;
   case 'sell':return context.confirmSale?context.confirmSale(alternative.action.instanceId):'La venta no está disponible en esta vista.';
   case 'buy':case 'replace':return context.confirm?context.confirm(alternative.action.offerId,alternative.action.type==='replace'?alternative.action.sellInstanceId:''):'La compra no está disponible en esta vista.';
   case 'buy_voucher':return context.confirmVoucher?context.confirmVoucher(alternative.action.offerId):'La compra de vale no está disponible.';
   case 'buy_pack':return context.confirmPack?context.confirmPack(alternative.action.offerId):'La compra del sobre no está disponible.';
  }
 },()=>context?.controlsChanged?.());
 const compareJump=el('button','Comparar opciones','store-compare-jump');compareJump.type='button';compareJump.id='store-compare-options';compareJump.setAttribute('aria-controls','shop-comparison');compareJump.onclick=()=>comparison.focus();headingTools.prepend(compareJump);
 const planButton=el('button','Orientar mi compra','secondary');planButton.type='button';planButton.id='store-shop-plan';planButton.setAttribute('aria-haspopup','dialog');
 if(context?.observeQuote){
  adviceStrip.append(planButton);
  planButton.onclick=()=>openShopPlan({state:()=>context.recordedState?.()??context.state(),quote:()=>observedRerollQuote(context.state()),observeQuote:context.observeQuote!,changed:refreshCandidateControls},planButton);
 }
 const adviceDialog=el('dialog','','shop-advice-dialog');adviceDialog.id='shop-advice-dialog';adviceDialog.setAttribute('aria-label','Decisión de tienda');
 const editor=el('dialog','','store-item-editor');editor.id='store-item-editor';editor.setAttribute('aria-label','Registrar oferta');
 host.append(heading,status,layout,adviceDialog,editor);
 let report:ShopDecision['context']|null=null,decision:ShopDecision|null=null,useScenarios=false,scenarioError='';
 let comparisonToken='',comparisonReport:ShopAlternativesReport|null=null;
 const confirmationRefreshers=new Set<()=>void>();let refreshExtraConfirmation=()=>{};
 const snapshot=readShopSnapshot;
 // Read-only presentation of the same summary as the detailed dialog. This
 // strip never computes a new preference, records an action or projects state.
 const renderAdviceStrip=(hasOffers:boolean)=>{
  const summary=hasOffers&&decision?buildShopAdviceSummary(decision):null;
  adviceStrip.dataset.status=summary?.status??'empty';adviceCopy.replaceChildren();
  adviceLabel.textContent=summary?{conditional:'Opción condicionada',tie:'Opciones a comparar',abstain:'Falta información'}[summary.status]:'Consejo de tienda';
  if(summary)for(const [kind,label,text] of [['benefit','Aporta',summary.benefit],['sacrifice','Sacrificas',summary.sacrifice]] as const){
   if(!text)continue;const p=el('p','','store-advice-'+kind);p.append(el('b',label+' · '),document.createTextNode(text));adviceCopy.append(p);
  }
  adviceCopy.hidden=!adviceCopy.childElementCount;
  if(summary?.planReason&&summary.planReason!==summary.benefit){adviceCopy.prepend(el('p',summary.planReason));adviceCopy.hidden=false;}
  advicePending.textContent=summary?.pending??'';advicePending.hidden=!summary?.pending;
  adviceScope.textContent=summary?.scope??'';adviceScope.hidden=!summary;
 };
 const renderAdvice=()=>{
  const expanded=new Set(adviceDialog.open?Array.from(adviceDialog.querySelectorAll<HTMLDetailsElement>('details[id][open]'),d=>d.id):[]);
  const disclosure=(id:string,label:string)=>{const d=el('details','','shop-advice-disclosure');d.id=id;d.open=expanded.has(id);d.append(el('summary',label));return d;};
  adviceDialog.replaceChildren();const close=el('button','Cerrar','secondary');close.type='button';close.onclick=()=>adviceDialog.close();const header=el('div','','section-title');header.append(el('h2','Decisión de tienda'),close);adviceDialog.append(header);
  if(!report||!decision){adviceDialog.append(el('p','Revisa los datos de la partida.'));return;}
  const summary=buildShopAdviceSummary(decision),overview=el('section','','shop-advice-overview');overview.id='shop-advice-summary';overview.dataset.status=summary.status;overview.setAttribute('aria-label','Consejo actual');
  overview.append(el('small',{conditional:'Opción condicionada',tie:'Opciones a comparar',abstain:'Falta información'}[summary.status],'shop-advice-status'),el('h3',summary.title));
  if(summary.planReason&&summary.planReason!==summary.benefit)overview.append(el('p',summary.planReason));
  if(summary.choices.length){const choices=el('ul','','shop-advice-choices');for(const choice of summary.choices){const item=el('li');item.dataset.adviceChoice=choice.id;item.append(el('b',choice.title));if(choice.moneyAfter!==null)item.append(el('span',`Quedan $${choice.moneyAfter}`));if(choice.price!==null&&choice.id!=='hold')item.append(el('small',`Precio $${choice.price}`));choices.append(item);}overview.append(choices);}
  for(const [id,label,text] of [['shop-advice-benefit','Aporta',summary.benefit],['shop-advice-sacrifice','Sacrificas',summary.sacrifice]] as const){if(!text)continue;const p=el('p');p.id=id;p.append(el('b',label+' · '),document.createTextNode(text));overview.append(p);}
  if(summary.pending){const pending=el('div',summary.pending,'shop-advice-pending');pending.id='shop-advice-pending';pending.setAttribute('role','status');overview.append(pending);}
  const scope=el('small',summary.scope,'shop-advice-scope');scope.id='shop-advice-scope';overview.append(scope);adviceDialog.append(overview);
  const reasons=disclosure('shop-advice-reasons','Ver por qué');for(const text of report.recommendation.reasons)reasons.append(el('p',text));adviceDialog.append(reasons);
  if(decision.questions.length){const questions=disclosure('decision-questions',`Datos pendientes · ${decision.questions.length}`);for(const question of decision.questions)questions.append(el('p',question.message));adviceDialog.append(questions);}
  const alternatives=disclosure('shop-advice-alternatives',`Alternativas · ${report.options.length}`);adviceDialog.append(alternatives);
  for(const option of report.options){const row=el('article','','store-advice-option');row.dataset.adviceOffer=option.id;row.dataset.kind=option.kind;row.dataset.affordability=option.affordability;row.dataset.coverage=option.coverage;row.dataset.recommended=String(report.recommendation.status!=='abstain'&&report.recommendation.offerIds.includes(option.id));row.append(el('b',option.title));
   if(option.kind==='reroll'){
    row.append(el('p',option.price===null?'Indica el precio de renovar en «Orientar mi compra».':`Precio $${option.price}${option.moneyAfter===null?'':` · Quedarían $${option.moneyAfter}`}. Las próximas cartas son desconocidas.`));alternatives.append(row);continue;
   }
   if(option.moneyAfter!==null)row.append(el('small',`Saldo $${option.moneyAfter}${option.price!==null?' · coste $'+option.price:''}`));const changes=(option.kind==='voucher'?decision.voucherActions:option.kind==='pack'?decision.packActions:decision.actions).find(a=>a.optionId===option.id)?.consequences;if(changes)row.append(renderImmediateConsequences(changes));for(const reason of option.reasons)row.append(el('p',reason));
   {const d=el('details');d.append(el('summary','Cobertura'));const action=(option.kind==='voucher'?decision.voucherActions:option.kind==='pack'?decision.packActions:decision.actions).find(a=>a.optionId===option.id),labels:Record<OperationStatus,string>={available:'Validación disponible',provisional:'H2: cálculo provisional',missing_data:'H2: faltan datos',pending_evidence:'H2: falta evidencia de partida',illegal:'H2: acción ilegal',unsupported:'H2: fuera de cobertura',invalid:'H2: datos inválidos'};
    const capability=el('p',action?labels[action.status]+(action.confirmation==='explicit_confirmation_required'?' · Registrar requiere confirmación.':' · No se puede confirmar esta acción.'):'La adquisición de esta categoría no está integrada.');capability.dataset.operationStatus=action?.status??'unsupported';d.append(capability);
    if(option.fit)d.append(el('p','Encaje heurístico; no es puntuación de una mano.'));for(const reason of option.limitations)d.append(el('p',reason));row.append(d);}alternatives.append(row);
  }
  const advanced=disclosure('shop-advice-advanced','Análisis de manos');if(useScenarios)advanced.open=true;adviceDialog.append(advanced);
  const scenarioControls=el('div','','toolbar'),toggle=el('button',useScenarios?'Solo valoración':'Comparar escenarios de Análisis','secondary');toggle.type='button';toggle.id='store-scenarios';toggle.onclick=()=>{useScenarios=!useScenarios;refreshAdvice();};const edit=el('a','Editar escenarios');edit.href='#evaluation';edit.onclick=()=>adviceDialog.close();scenarioControls.append(toggle,edit);
  advanced.append(scenarioControls);if(scenarioError)advanced.append(el('p',scenarioError,'error'));
  advanced.append(renderScenarioConsequences(decision.scenarioConsequences,action=>{
   if(action.type==='hold')return 'Conservar';if(action.type==='sell'){const sold=decision?.actions.find(a=>a.action.type==='sell'&&a.action.instanceId===action.instanceId)?.consequences?.removed[0];return 'Vender '+(sold?ALL_JOKER_FACTS[sold.catalogId]?.name??sold.catalogId:action.instanceId);}
   return (action.type==='replace'?'Reemplazar por ':'Comprar ')+(report?.options.find(o=>o.id===action.offerId)?.title??action.offerId);
  }));
  if(report.limitations.length){const d=el('details');d.append(el('summary','Límites de esta comparación'));for(const text of report.limitations)d.append(el('p',text));adviceDialog.append(d);}for(const error of report.errors)adviceDialog.append(el('p',error.message,'error'));
 };
 const refreshAdvice=()=>{
  let hasOffers=candidates.length+voucherOffers.length+packOffers.length+otherOffers.length>0;
  suggestion.disabled=!hasOffers;
  try{
   if(!context)throw Error('Completa los datos de la partida para comparar.');
   const state=context.state(),shopPlan=currentShopPlan(state);repriceCache(state);
   hasOffers=hasOffers||!!shopPlan;suggestion.disabled=!hasOffers;
   rerollCost=observedRerollQuote(state);
   const shelf=snapshot();let scenarios:AdvisorScenario[]|undefined;scenarioError='';
   if(useScenarios)try{scenarios=context.scenarios?.();if(!scenarios?.length)throw Error('No hay escenarios. Configúralos en Análisis; la valoración rápida sigue disponible.');}catch(e){scenarios=undefined;scenarioError=e instanceof Error?e.message:'Revisa los escenarios de Análisis.';}
   const inspected=inspectShopDecision(state,shelf,{ante:context.ante(),...(scenarios?{scenarios}:{}),...(shopPlan?{shopPlan}:{})});
   if(!inspected.ok)throw Error(inspected.errors.map(e=>e.message).join(' '));
   decision=inspected.value;report=decision.context;
   suggestion.textContent=hasOffers?report.recommendation.title:'Añade las ofertas que ves';suggestion.dataset.status=hasOffers?report.recommendation.status:'abstain';
   const nextToken=JSON.stringify([decision.stateToken,decision.snapshotToken]);
   if(nextToken!==comparisonToken){
    const alternatives=inspectShopAlternatives(state,shelf);
    comparisonToken=nextToken;comparisonReport=alternatives.ok?alternatives.value:null;
    comparison.render(comparisonReport,alternatives.ok?undefined:alternatives.errors.map(e=>e.message).join(' '));
   }
  }catch(e){
   report=null;decision=null;comparisonToken='';comparisonReport=null;
   suggestion.textContent='Revisa los datos';suggestion.dataset.status='abstain';
   comparison.render(null,e instanceof Error?e.message:'Revisa los datos de la partida.');
  }
  renderAdviceStrip(hasOffers);if(adviceDialog.open)renderAdvice();
 };
 suggestion.onclick=()=>{refreshAdvice();renderAdvice();adviceDialog.showModal();};
 const calculatedPrice=(id:string)=>{const label=el('label','Precio calculado'),output=el('output','','store-calculated-price');output.id=id;output.setAttribute('aria-label','Precio calculado');output.setAttribute('aria-live','polite');label.htmlFor=id;label.append(output);const update=(amount:number|null,reason='')=>{output.value=`$${amount??'—'}`;output.title=reason;};update(null);return {label,output,update};};

 const editExtra=(kind:'voucher'|'pack'|'other',offerId?:string)=>{
  const old=kind==='voucher'?voucherOffers.find(o=>o.offerId===offerId):kind==='pack'?packOffers.find(o=>o.offerId===offerId):otherOffers.find(o=>o.offerId===offerId),draftId=offerId??crypto.randomUUID();
  editor.replaceChildren();const head=el('div','','section-title'),close=el('button','Cerrar','secondary');close.type='button';close.onclick=()=>editor.close();head.append(el('h2',kind==='voucher'?'Vale en la tienda':kind==='pack'?'Sobre en la tienda':'Otro artículo'),close);editor.append(head);
  const select=el('select');select.id='store-item-id';select.setAttribute('aria-label',kind==='voucher'?'Vale ofertado':'Sobre ofertado');const empty=el('option','Seleccionar');empty.value='';select.append(empty);
  if(kind==='voucher')for(const v of VOUCHER_CATALOG){const o=el('option',v.name);o.value=v.id;select.append(o);}if(kind==='pack')for(const p of BOOSTER_CATALOG){const o=el('option',p.name);o.value=p.id;select.append(o);}
  const type=el('select');type.id='store-item-kind';type.setAttribute('aria-label','Tipo de artículo');for(const [id,name] of [['tarot','Tarot'],['planet','Planeta'],['spectral','Espectral'],['playing_card','Carta de juego']]){const o=el('option',name);o.value=id!;type.append(o);}
  const name=el('input');name.id='store-item-name';name.placeholder='Nombre que aparece';name.setAttribute('aria-label','Nombre del artículo');
  if(kind==='other'){const other=old as NonNullable<ShopSnapshot['others']>[number]|undefined;type.value=other?.kind??'tarot';name.value=other?.name??'';editor.append(type,name);}else{if(old&&'catalogId'in old)select.value=old.catalogId;else if(old&&'family'in old)select.value=old.family+'-'+old.size;editor.append(select);}
  const price=calculatedPrice('store-item-price'),description=el('p','','muted');description.id='store-item-description';editor.append(description,price.label);
  let calculatedAmount:number|null=null,calculatedCoupon:boolean|undefined;
  const updatePrice=()=>{
   const selectedId=kind==='other'?name.value.trim():select.value,request:ShopPriceRequest={kind:kind==='other'?type.value as ShopPriceRequest['kind']:kind,catalogId:selectedId};
   const quote=selectedId?calculatePrice(request):{price:null,reason:'Selecciona el artículo para calcular su precio.'};calculatedAmount=quote.price;calculatedCoupon=undefined;
   if(kind==='pack'&&selectedId){
    const pack=BOOSTER_CATALOG.find(p=>p.id===selectedId),previous=old&&'family'in old?old:undefined;
    if(pack){
     const draft=readShopSnapshot(),offer={offerId:draftId,family:pack.family,size:pack.size,price:quote.price,...(previous?.family===pack.family&&previous.size===pack.size&&previous.couponed!==undefined?{couponed:previous.couponed}:{})};
     draft.packs=draft.packs.filter(p=>p.offerId!==draftId);draft.packs.push(offer);
     try{if(context){const normalized=normalizeShopSnapshot(context.state(),draft).snapshot.packs.find(p=>p.offerId===draftId);if(normalized){calculatedAmount=normalized.price;calculatedCoupon=normalized.couponed;}}}catch{/* Keep the quote unknown when the state cannot be read. */}
    }
   }
   price.update(calculatedAmount,calculatedCoupon?'La etiqueta deja esta oferta gratis.':quote.reason);
  };
  const updateDescription=()=>{const v=VOUCHER_CATALOG.find(v=>v.id===select.value),p=BOOSTER_CATALOG.find(p=>p.id===select.value);if(kind==='voucher'&&v)setBalatroEntityText(description,v.id,v.description,{inline:true,surface:'dark'});else if(kind==='pack'&&p)setBalatroEntityText(description,p.id,`${p.offered} cartas · elige ${p.choose}.`,{inline:true,surface:'dark'});else description.textContent='Efecto sin valoración automática en esta entrega.';};
  editor.append(el('p',kind!=='other'?'Guardar la oferta no compra el artículo. Confirma solo lo que hiciste en Balatro.':'Solo consulta en esta sesión; no registra compras de estos artículos.','muted'));
  const error=el('p','','error');error.id='store-item-error';error.setAttribute('role','status');
  const save=el('button',old?'Guardar oferta':'Registrar oferta',old?'secondary':'');save.id='store-item-save';save.type='button';
  const confirmed=write(el('button',kind==='pack'?'Abrí el sobre':'Compré'));confirmed.type='button';if(kind==='pack')confirmed.dataset.packConfirm=offerId??'';else confirmed.dataset.voucherConfirm=offerId??'';
  const confirmationNote=el('p','','muted'),consequences=el('div');confirmationNote.id='voucher-confirm-note';confirmed.setAttribute('aria-describedby',confirmationNote.id);
  const refreshConfirm=()=>{
   updatePrice();if(kind==='other')return;refreshAdvice();
   const probe=(kind==='pack'?decision?.packActions:decision?.voucherActions)?.find(v=>v.optionId===offerId);
   const oldId=old&&('catalogId'in old?old.catalogId:'family'in old?old.family+'-'+old.size:undefined);
   const saved=!!old&&select.value===oldId&&(calculatedAmount===old.price||old.price!==null);
   const reason=!saved?'Guarda la oferta antes de confirmar la compra.':context?.status?.()??(!(kind==='pack'?context?.confirmPack:context?.confirmVoucher)?'La confirmación no está disponible.':probe?.confirmation!=='explicit_confirmation_required'?(probe?.errors.map(e=>e.message).join(' ')||'Revisa los datos de esta oferta.'):null);
   localDisabled(confirmed,!!reason);confirmationNote.textContent=reason??'Compra provisional por inspección del ejecutable; falta contraste en partida.';
   consequences.replaceChildren();if(probe?.consequences&&saved)consequences.append(renderImmediateConsequences(probe.consequences));context?.controlsChanged?.();
  };
  refreshExtraConfirmation=refreshConfirm;
  select.onchange=()=>{updateDescription();refreshConfirm();};type.onchange=refreshConfirm;name.oninput=refreshConfirm;updateDescription();updatePrice();
  save.onclick=()=>{updatePrice();const amount=calculatedAmount,id=draftId;
   if(kind==='voucher'){
    if(!VOUCHER_CATALOG.some(v=>v.id===select.value)){error.textContent='Elige el vale.';return;}
    const failure=observe(()=>{const index=voucherOffers.findIndex(o=>o.offerId===id),offer={offerId:id,catalogId:select.value,price:amount};if(index<0)voucherOffers.push(offer);else voucherOffers[index]=offer;},'voucher');
    if(failure){error.textContent=failure;refreshConfirm();return;}
   }else if(kind==='pack'){const p=BOOSTER_CATALOG.find(p=>p.id===select.value);if(!p){error.textContent='Elige el sobre.';return;}const failure=observe(()=>{const index=packOffers.findIndex(o=>o.offerId===id),offer={offerId:id,family:p.family,size:p.size,price:amount,...(calculatedCoupon!==undefined?{couponed:calculatedCoupon}:{})};if(index<0)packOffers.push(offer);else packOffers[index]=offer;},'pack');if(failure){error.textContent=failure;refreshConfirm();return;}}
   else{if(!name.value.trim()){error.textContent='Introduce el nombre.';return;}const index=otherOffers.findIndex(o=>o.offerId===id),offer={offerId:id,kind:type.value as NonNullable<ShopSnapshot['others']>[number]['kind'],name:name.value.trim(),price:amount};if(index<0)otherOffers.push(offer);else otherOffers[index]=offer;}
   editor.close();if(kind==='other'){showStatus('Otras cartas: solo consulta en esta sesión.');changed();}renderExtras();refreshAdvice();context?.controlsChanged?.();
  };
  confirmed.onclick=()=>{const failure=(kind==='pack'?context?.confirmPack:context?.confirmVoucher)?.(offerId!)??null;if(failure)error.textContent=failure;refreshUndo();};
  editor.append(error);if(kind!=='other'){select.dataset.write='';save.dataset.write='';const actions=el('div','','toolbar');actions.append(save,confirmed);editor.append(consequences,confirmationNote,actions);refreshConfirm();}else editor.append(save);
  editor.showModal();context?.controlsChanged?.();
 };
 const renderExtras=()=>{
  repriceCache();extras.replaceChildren();otherShelf.replaceChildren();grid.querySelectorAll('.store-extra-tile[data-store-kind="other"],.candidate-placeholder').forEach(e=>e.remove());const voucherWell=el('div','','store-voucher-well'),packWell=el('div','','store-pack-well'),voucherShelf=el('div','','store-extra-shelf'),packShelf=el('div','','store-extra-shelf');voucherWell.append(el('h3','Vale','store-well-label'),voucherShelf);packWell.append(el('h3','Sobres','store-well-label'),packShelf);extras.append(voucherWell,packWell);if(otherOffers.length)extras.append(el('small','Otras cartas: consulta temporal en esta sesión.','muted store-persistence-note'));
  const listed:[string,string,number|null,HTMLElement,()=>void,()=>void][]=[];
  for(const o of voucherOffers){const v=VOUCHER_CATALOG.find(v=>v.id===o.catalogId),art=el('span','','voucher-art '+o.catalogId);art.setAttribute('aria-label',v?.name??o.catalogId);listed.push([o.offerId,'voucher',o.price,art,()=>editExtra('voucher',o.offerId),()=>{observe(()=>{voucherOffers.splice(voucherOffers.indexOf(o),1);},'voucher');}]);}
  for(const o of packOffers){const p=BOOSTER_CATALOG.find(p=>p.family===o.family&&p.size===o.size),art=el('span','','booster-art pack-'+o.family+'-'+o.size);art.setAttribute('aria-label',p?.name??'Sobre');listed.push([o.offerId,'pack',o.price,art,()=>editExtra('pack',o.offerId),()=>{observe(()=>{packOffers.splice(packOffers.indexOf(o),1);},'pack');}]);}
  for(const o of otherOffers){const art=el('span',({tarot:'☾',planet:'✦',spectral:'♧',playing_card:'♠'})[o.kind],'store-other-art');art.setAttribute('aria-label',o.name);listed.push([o.offerId,'other',o.price,art,()=>editExtra('other',o.offerId),()=>{otherOffers.splice(otherOffers.indexOf(o),1);}]);}
  for(const [id,kind,price,art,edit,remove] of listed){const tile=el('article','','store-extra-tile');tile.dataset.storeKind=kind;tile.dataset.offerId=id;const inspect=el('button','','store-extra-inspect');inspect.type='button';inspect.append(art);const text=el('span','','store-extra-info');text.append(el('b',art.getAttribute('aria-label')??''),el('strong',`$${price??'?'}`));inspect.append(text);inspect.onclick=edit;const del=el('button','×','candidate-remove');del.type='button';if(kind!=='other')del.dataset.write='';del.setAttribute('aria-label','Quitar oferta');del.onclick=()=>{remove();changed();renderExtras();refreshAdvice();};tile.append(inspect,del);(kind==='voucher'?voucherShelf:kind==='pack'?packShelf:grid).append(tile);}
  for(let i=candidates.length+otherOffers.length;i<2;i++){const slot=el('button','','candidate-placeholder');slot.type='button';slot.setAttribute('aria-label',`Buscar oferta ${i+1}`);slot.append(el('span','＋'),el('small','Comodín'));slot.onclick=search.onclick;grid.append(slot);}
  for(const [kind,label,id,shelf,min] of [['voucher','＋ Vale','store-voucher-add',voucherShelf,1],['pack','＋ Sobre','store-pack-add',packShelf,2],['other','＋ Otra carta','store-other-add',otherShelf,0]] as const){const b=el('button',label,'store-add-offer');b.type='button';if(kind!=='other')b.dataset.write='';b.id=id;b.onclick=()=>editExtra(kind);shelf.append(b);if(kind!=='other')for(let i=shelf.querySelectorAll('.store-extra-tile').length+1;i<min;i++){const slot=el('button',label,'store-add-offer store-empty-offer');slot.type='button';slot.onclick=()=>editExtra(kind);shelf.append(slot);}}
 };
 const render=(calculate:boolean)=>{
  if(calculate)clearTimeout(timer);repriceCache();grid.replaceChildren();confirmationRefreshers.clear();
  for(const c of candidates){const card=el('article','','candidate-card');card.dataset.candidate=c.joker.id;card.dataset.offerId=c.offerId;const hero=el('div','','candidate-hero'),info=el('div','','candidate-info'),cost=el('small',`$${c.price??'?'}`,'store-joker-price');info.append(el('h4',c.joker.names.es),cost);hero.append(jokerArt(c.joker.id,c.joker.names.es),info);
   const select=el('select');select.setAttribute('aria-label','Reemplazo para '+c.joker.names.es);const empty=el('option','Comprar sin vender');empty.value='';select.append(empty);for(const r of replacements()){const o=el('option','Vender '+r.name);o.value=r.id;select.append(o);}if(host.isConnected&&!replacements().some(r=>r.id===c.sellId))c.sellId='';select.value=c.sellId;
   const remove=write(el('button','×','candidate-remove'));remove.type='button';remove.setAttribute('aria-label','Quitar candidato');remove.title='Quitar oferta';remove.onclick=()=>{observe(()=>candidates.splice(candidates.indexOf(c),1));render(true);};
   const details=el('dialog','','candidate-dialog');details.setAttribute('aria-label',c.joker.names.es);const close=el('button','Cerrar','secondary');close.type='button';close.onclick=()=>details.close();const head=el('div','','section-title');head.append(el('h2',c.joker.names.es),close);const detailHero=el('div','','candidate-detail-hero'),detailArt=el('span','','candidate-detail-art'),desc=el('p');setJokerBalatroText(desc,c.joker,'es',{surface:'dark'});detailArt.append(jokerArt(c.joker.id,c.joker.names.es));detailHero.append(detailArt,desc);
   const price=calculatedPrice('store-price-'+c.offerId),edition=el('select');edition.dataset.write='';edition.id='store-edition-'+c.offerId;edition.setAttribute('aria-label','Edición de la oferta');for(const [id,label] of [['base','Base'],['foil','Laminada'],['holographic','Holográfica'],['polychrome','Policroma'],['negative','Negativa'],['unknown','Desconocida']]){const o=el('option',label);o.value=id!;edition.append(o);}edition.value=c.edition;const resultHost=el('div');
   const confirmed=write(el('button',c.sellId?'Vendí y compré':'Compré'));confirmed.type='button';confirmed.dataset.shopConfirm=c.offerId;const confirmNote=el('small','','muted');confirmNote.id='shop-confirm-note-'+c.offerId;confirmNote.setAttribute('role','status');confirmed.setAttribute('aria-describedby',confirmNote.id);
   const refreshConfirm=()=>{confirmed.textContent=c.sellId?'Vendí y compré':'Compré';const reason=context?.status?.();localDisabled(confirmed,!context?.confirm||!!reason);confirmNote.textContent=reason??'Registra solo si ya lo hiciste en el juego.';context?.controlsChanged?.();};
   confirmed.onclick=()=>{const error=context?.confirm?.(c.offerId,c.sellId)??null;if(error){showStatus(error,true);confirmNote.textContent=error;}refreshUndo();};
   const renderLocal=()=>{repriceCache();price.update(c.price);cost.textContent=`$${c.price??'?'}`;info.querySelector('.fit-score')?.remove();const offer={price:c.price===null?{status:'unknown' as const,reason:'Precio sin transcribir.'}:known(c.price),edition:c.edition==='unknown'?{status:'unknown' as const,reason:'Edición sin transcribir.'}:known(c.edition),...(c.counters?{counters:structuredClone(c.counters)}:{}),...(c.couponed===undefined?{}:{couponed:c.couponed}),stickers:c.stickers.includes('unknown')?{status:'unknown' as const,reason:'Pegatinas sin transcribir.'}:known(c.stickers)};const result=calculate?preview(c.joker,c.sellId,undefined,offer):el('p','Calculando…','candidate-pending');card.dataset.previewStatus=calculate?result.dataset.previewStatus??'unavailable':'updating';resultHost.replaceChildren(result);if(result.dataset.fitLabel){const badge=el('strong',result.dataset.fitLabel,'fit-score '+(result.dataset.fitTone??'unknown'));badge.title=result.dataset.fitReason??'';info.append(badge);card.dataset.fitLabel=result.dataset.fitLabel;}};
   confirmationRefreshers.add(()=>{calculate=true;renderLocal();refreshConfirm();});
   const recalculate=()=>{calculate=true;renderLocal();refreshAdvice();refreshConfirm();};
   const editError=el('p','','error');editError.setAttribute('role','status');
   // Persist on committed changes, never on each keystroke. Keep this dialog and focus intact.
   edition.onchange=()=>{const previous=c.edition;const error=observe(()=>{c.edition=edition.value;});if(error)c.edition=previous;editError.textContent=error??'';edition.value=c.edition;recalculate();};
   select.onchange=()=>{c.sellId=select.value;recalculate();};details.append(head,detailHero,price.label,edition,editError,select,resultHost,confirmed,confirmNote);renderLocal();refreshConfirm();hero.tabIndex=0;hero.setAttribute('role','button');hero.setAttribute('aria-label','Ver '+c.joker.names.es);hero.setAttribute('aria-haspopup','dialog');
   const open=()=>{clearTimeout(timer);calculate=true;select.replaceChildren(empty);for(const r of replacements()){const o=el('option','Vender '+r.name);o.value=r.id;select.append(o);}if(c.sellId&&!replacements().some(r=>r.id===c.sellId))c.sellId='';select.value=c.sellId;renderLocal();refreshAdvice();refreshConfirm();details.showModal();};
   hero.onclick=open;hero.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}};details.addEventListener('close',()=>hero.focus({preventScroll:true}));card.append(hero,remove,details);grid.append(card);
  }
  renderExtras();refreshAdvice();refreshUndo();context?.controlsChanged?.();
 };
 const reset=write(el('button','Vaciar ofertas visibles','secondary store-reset'));reset.type='button';reset.id='store-new-shop';reset.title='Vaciar únicamente las ofertas representadas; conserva las incompatibles del registro';reset.onclick=()=>{const error=observe(()=>{candidates.length=0;voucherOffers.length=0;packOffers.length=0;});if(!error){otherOffers.length=0;rerollCost=null;}render(true);};localDisabled(reset,true);headingTools.append(reset);
 refreshControls=()=>{refreshAdvice();for(const refresh of confirmationRefreshers)refresh();if(editor.open)refreshExtraConfirmation();refreshUndo();};
 invalidate=()=>{clearTimeout(timer);render(false);timer=setTimeout(()=>render(true),220);};render(false);invalidate();
 // The parent finishes mounting form inputs before the first live-state read.
 queueMicrotask(()=>{if(mounted===mountId)refreshAdvice();});
 void fetch('./web/assets/jokers/catalog.json').then(r=>{if(!r.ok)throw Error();return r.json();}).then((catalog:JokerCollection)=>{
  if(mounted!==mountId)return;if(!Array.isArray(catalog.jokers)||catalog.jokers.length!==150)throw Error();
  const state=context?.state(),shop=state?.observed.shop;
  restoreExtras(state);
  hydrated=true;extrasHydrated=!!state;localDisabled(reset,false);if(status.textContent===loadingMessage)showStatus(null);if(shop?.status!=='known'){render(true);return;}
  const replacementByOffer=new Map(candidates.map(c=>[c.offerId,c.sellId]));shopId=shop.value.shopId;const restoredOffers:ListedJoker[]=[];let unmapped=0;
  const currentOffers=state?.schemaVersion==='0.2'&&state.observed.shop.status==='known'?state.observed.shop.value.cardOffers:[];
  for(const offer of shop.value.cardOffers){
   if(offer.kind!=='joker')continue;
   const artId=ALL_JOKER_FACTS[offer.catalogId]?.artId??offer.catalogId,joker=catalog.jokers.find(j=>j.id===artId);
   if(!joker){unmapped++;continue;}
   const counters=currentOffers.find(item=>item.offerId===offer.offerId)?.counters;
   restoredOffers.push({joker,offerId:offer.offerId,sellId:replacementByOffer.get(offer.offerId)??'',price:offer.price.status==='known'?offer.price.value:null,edition:offer.edition.status==='known'?offer.edition.value:'unknown',stickers:offer.stickers.status==='known'?[...offer.stickers.value]:['unknown'],...(counters?{counters:structuredClone(counters)}:{}),...(currentOffers.find(item=>item.offerId===offer.offerId)?.couponed===undefined?{}:{couponed:currentOffers.find(item=>item.offerId===offer.offerId)!.couponed!})});
  }
  candidates.splice(0,candidates.length,...restoredOffers);render(true);if(unmapped)showStatus(`${unmapped} ofertas sin referencia visual compatible. Conserva sus datos en el registro.`,true);
 }).catch(()=>{if(mounted===mountId)showStatus('No se pudo cargar el catálogo de comodines. Los vales y sobres se consultan por separado; recarga para reintentar el catálogo.',true);});
 return (joker:JokerReference):string|null=>{if(candidates.length>=4)return 'Máximo 4 artículos de comodín. Quita una oferta para registrar otra.';const error=observe(()=>{candidates.push({joker,offerId:crypto.randomUUID(),sellId:'',price:joker.basePrice,edition:'base',stickers:[]});});render(true);return error;};
}

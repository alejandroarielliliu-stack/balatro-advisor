import type {Fact,GameState} from '../state/model.js';
import type {ShopSnapshot} from '../advisor/shop-context.js';
import type {RankedShopPlan,RoundDiagnosis,ShopPlanComparison,ShopRecommendation} from '../advisor/run-diagnosis.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {engineArt,jokerArt} from './collection.js';
import {inspectShopDecision} from '../advisor/decision.js';
import {buildShopAdviceSummary} from './shop-advice-summary.js';
import {currentShopPlan} from './shop-plan-view.js';
import {observedRerollQuote} from '../rules/reroll-quote.js';
import {openShopJokerPicker,previewShopJoker} from './shop-joker-picker.js';
import {normalizeShopSnapshot} from '../rules/shop-offer-prices.js';
import {quoteShopPrice} from '../rules/shop-pricing.js';
import {applyPackAction} from '../rules/pack-shop.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import {jokerStickerArt} from './joker-sticker-art.js';
import {openShopCatalogPicker} from './shop-catalog-picker.js';
import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import {consumableLabel} from './consumable-labels.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{const e=document.createElement(tag);e.textContent=text;e.className=className;return e;};
const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;
type Binding=Pick<GameState,'runId'|'revision'>;
type Kind='joker'|'voucher'|'pack';
type ExtraKind=Exclude<Kind,'joker'>;
type JokerOffer=ShopSnapshot['jokers'][number];
type VoucherOffer=ShopSnapshot['vouchers'][number];
type PackOffer=ShopSnapshot['packs'][number];
type ConsumableOffer=NonNullable<ShopSnapshot['others']>[number];
const consumableKinds={planet:'Planeta',tarot:'Tarot',spectral:'Espectral'};
interface GameShopOptions {
 observe(snapshot:ShopSnapshot,binding:Binding):string|null;
 observeQuote(price:number|null,binding:Binding,complete?:boolean):string|null;
 confirm(kind:Exclude<Kind,'pack'>,offerId:string,binding:Binding):string|null;
 openPack(offerId:string,binding:Binding):string|null;
 confirmConsumable(offerId:string,useNow:boolean,binding:Binding):string|null;
 next(binding:Binding):string|null;
 reroll(binding:Binding):void;
 details():void;
}

/** A view of manually observed offers. Rendering and opening an editor never acquire them. */
export function mountGameShop(stage:HTMLElement,options:GameShopOptions){
 const section=el('section','','game-shop');section.id='game-shop';section.hidden=true;section.setAttribute('aria-label','Tienda');
 const controls=el('div','','game-shop-controls'),next=el('button','Siguiente\nronda','game-shop-next'),reroll=el('button','','game-shop-reroll');
 next.id='game-shop-next';next.type='button';reroll.id='game-shop-reroll';reroll.type='button';
 const rerollLabel=el('span','Renovar'),rerollPrice=el('b','$—');reroll.append(rerollLabel,rerollPrice);controls.append(next,reroll);
 const cards=el('div','','game-shop-card-well'),cardShelf=el('div','','game-shop-shelf');cards.append(cardShelf);cards.setAttribute('aria-label','Comodines de la tienda');
 const voucher=el('div','','game-shop-voucher-well'),voucherCaption=el('span','VALE','game-shop-voucher-caption'),voucherShelf=el('div','','game-shop-shelf');voucher.append(voucherCaption,voucherShelf);voucher.setAttribute('aria-label','Vales de la tienda');
 const packs=el('div','','game-shop-pack-well'),packShelf=el('div','','game-shop-shelf');packs.append(packShelf);packs.setAttribute('aria-label','Sobres de la tienda');
 const detail=el('button','Ver análisis de tienda','game-shop-details');detail.type='button';detail.id='game-shop-details';detail.onclick=options.details;
 const plans=el('button','Comparar planes','game-shop-details game-shop-plan-list');plans.type='button';plans.id='game-shop-plan-list';plans.hidden=true;plans.setAttribute('aria-haspopup','dialog');
 const addConsumable=el('button','Registrar consumible','game-shop-details game-shop-add-consumable');addConsumable.type='button';addConsumable.id='game-shop-add-consumable';addConsumable.setAttribute('aria-haspopup','dialog');
 const error=el('p','','game-shop-error');error.id='game-shop-error';error.setAttribute('role','alert');
 const links=el('div','','game-shop-links');links.append(plans,addConsumable,detail);
 section.append(controls,cards,voucher,packs,links,error);stage.append(section);
 let state:GameState|null=null,snapshot:ShopSnapshot={id:crypto.randomUUID(),jokers:[],vouchers:[],packs:[],rerollCost:null},writable=false,rendered='';
 let syncCatalogControls=()=>{};
 let advice:ReturnType<typeof buildShopAdviceSummary>|null=null;
 let shopComparison:ShopPlanComparison|null=null;
 let planDialog:HTMLDialogElement|null=null;

 function outcome(round:RoundDiagnosis):string {
  return round.wins+'/'+round.samples+' victorias'
   +(round.rescues?' · '+round.rescues+' rescates':'')
   +' · '+round.winsWithSpareHand+' con mano de margen';
 }
 function renderPlan(item:RankedShopPlan,report:ShopPlanComparison):HTMLLIElement {
  const row=el('li');
  const preferred=report.preferred?.steps.join('\n')===item.steps.join('\n');
  if(preferred)row.setAttribute('data-preferred','true');
  row.append(el('strong',item.steps.join(' → ')),el('span',outcome(item.next)));
  if(item.balances.length>1&&item.balances.every(balance=>balance!==null))
   row.append(el('span','Saldo '+item.balances.map(balance=>'$'+balance).join(' → ')));
  else if(item.balance!==null)row.append(el('span','Saldo al salir $'+item.balance));
  if(item.next.meanCashoutBalance!==null)row.append(el('span','Saldo medio al cobrar $'+item.next.meanCashoutBalance.toLocaleString('es',{maximumFractionDigits:1})+' · '+item.next.cashouts+' cobros'));
  if(item.threat&&report.threatLabel)row.append(el('span',report.threatLabel+' · '+outcome(item.threat)));
  return row;
 }
 plans.onclick=()=>{
  if(!shopComparison||planDialog)return;
  const report=shopComparison,dialog=el('dialog','','game-shop-editor shop-plan-dialog shop-plan-comparison');
  planDialog=dialog;
  const heading=el('div','','game-shop-editor-heading'),title=el('h2','Planes de esta tienda');
  title.id='shop-plan-comparison-title';dialog.setAttribute('aria-labelledby',title.id);
  const close=el('button','Cerrar','game-shop-editor-close');close.type='button';close.onclick=()=>dialog.close();
  heading.append(title,close);dialog.append(heading);
  dialog.append(el('p','Hasta dos operaciones por plan. Las victorias corresponden a los robos probados.','game-shop-editor-note'));
  if(report.plans.length){
   const list=el('ol','','shop-compared-plans');
   for(const item of report.plans)list.append(renderPlan(item,report));
   dialog.append(list);
  }
  if(report.reveals.length){
   const list=el('ul','','shop-compared-plans');
   for(const item of report.reveals){
    const row=el('li'),cost=item.price===null?'Precio desconocido':'Coste $'+item.price;
    row.append(el('strong',item.title),el('span',cost+(item.moneyAfter===null?'':' · quedan $'+item.moneyAfter)));
    if(item.reserve!==null)row.append(el('span','Reserva $'+item.reserve));
    if(item.reason)row.append(el('span',item.reason));
    if(item.status==='affordable')row.append(el('span',item.nextObservation));
    list.append(row);
   }
   dialog.append(el('h3','Opciones que revelan información'),list);
  }
  if(report.pending.length){
   const notes=el('ul');
   for(const item of report.pending)notes.append(el('li',item));
   dialog.append(el('h3',report.incomplete?'Comparación parcial':'Condiciones de la comparación'),notes);
  }
  document.body.append(dialog);
  dialog.addEventListener('close',()=>{
   dialog.remove();
   if(planDialog===dialog)planDialog=null;
   if(plans.isConnected&&!plans.hidden)plans.focus({preventScroll:true});
  },{once:true});
  dialog.showModal();
 };
 function paintComparison(report:ShopPlanComparison|null){
  if(report===shopComparison)return;
  shopComparison=report;
  plans.hidden=!report;
  if(planDialog?.open)planDialog.close();
 }
 function editConsumable(existing?:ConsumableOffer,trigger:HTMLElement=addConsumable){
  if(!state||document.getElementById('game-shop-consumable'))return;
  const initial=state,binding={runId:initial.runId,revision:initial.revision};
  const offerId=existing?.offerId??crypto.randomUUID();
  const dialog=el('dialog','','game-shop-editor');dialog.id='game-shop-consumable';
  const heading=el('div','','game-shop-editor-heading'),title=el('h2',existing?.name??'Consumible visible');
  title.id='game-shop-consumable-title';dialog.setAttribute('aria-labelledby',title.id);
  const close=el('button','Cerrar','game-shop-editor-close');close.type='button';close.onclick=()=>dialog.close();
  heading.append(title,close);
  const cardLabel=el('label','Carta'),card=el('select');card.id='game-shop-consumable-card';
  card.append(new Option('Elige una carta',''));
  for(const [id,kind] of Object.entries(CONSUMABLE_KINDS)){
   if(id!=='c_locked')card.append(new Option(consumableKinds[kind]+' · '+consumableLabel(id),id));
  }
  card.value=existing?.catalogId??'';cardLabel.append(card);
  const priceLabel=el('label','Precio visible ($)'),price=el('input');price.id='game-shop-consumable-price';price.type='number';price.min='0';price.step='1';price.inputMode='numeric';
  price.value=existing?.price===null||existing?.price===undefined?'':String(existing.price);
  priceLabel.append(price);
  const editionLabel=el('label','Edición'),edition=el('select');edition.id='game-shop-consumable-edition';
  edition.append(new Option('Sin registrar',''),new Option('Base','base'),new Option('Negativa','negative'));
  edition.value=existing?.edition??(existing?'':'base');editionLabel.append(edition);
  const couponLabel=el('label','Oferta gratis por Cupón'),coupon=el('input');coupon.type='checkbox';coupon.checked=existing?.couponed===true;couponLabel.append(coupon);
  const actions=el('div','','game-shop-editor-actions'),problem=el('p','','game-shop-editor-error');problem.setAttribute('role','alert');
  const perform=(fn:()=>string|null)=>{const issue=fn();if(issue)problem.textContent=issue;else dialog.close();};
  const action=(label:string,id:string,fn:()=>void)=>{const button=el('button',label);button.id=id;button.type='button';button.disabled=!writable;button.onclick=fn;actions.append(button);};
  const save=(item?:ConsumableOffer)=>perform(()=>{
   const changed=structuredClone(snapshot),others=changed.others??[];
   changed.others=others.filter(offer=>offer.offerId!==offerId);
   if(item)changed.others.push(item);
   return options.observe(changed,binding);
  });
  action('Guardar oferta','game-shop-consumable-save',()=>{
   const kind=CONSUMABLE_KINDS[card.value],amount=price.value===''?null:price.valueAsNumber;
   if(!kind){problem.textContent='Elige la carta que aparece en la tienda.';return;}
   if(amount!==null&&(!Number.isSafeInteger(amount)||amount<0)){problem.textContent='Introduce el precio en dólares enteros o déjalo vacío si falta.';return;}
   const variant=edition.value==='base'||edition.value==='negative'?edition.value:undefined;
   save({offerId,catalogId:card.value,kind,name:consumableLabel(card.value),price:amount,
    ...(variant?{edition:variant}:{}),...(coupon.checked?{couponed:true}:{})});
  });
  if(existing){
   action('Compré y guardé','game-shop-consumable-store',()=>perform(()=>options.confirmConsumable(offerId,false,binding)));
   action('Compré y usé','game-shop-consumable-use',()=>perform(()=>options.confirmConsumable(offerId,true,binding)));
   action('Quitar oferta','game-shop-consumable-remove',()=>save());
  }
  dialog.append(heading,cardLabel,priceLabel,editionLabel,couponLabel,problem,actions);document.body.append(dialog);
  dialog.addEventListener('close',()=>{dialog.remove();if(trigger.isConnected)trigger.focus({preventScroll:true});},{once:true});
  dialog.showModal();
 }
 addConsumable.onclick=()=>editConsumable();
 function paintAdvice(recommendation:ShopRecommendation|null,pending=false,allowManualFallback=false){
  section.setAttribute('aria-busy',String(pending));
  const provisionalOffer=recommendation?.kind==='pack'?{offerId:recommendation.offerId,kind:'pack'}
   :recommendation?.kind==='plan'&&recommendation.partial?recommendation.visiblePurchase:undefined;
  for(const button of section.querySelectorAll<HTMLButtonElement>('[data-game-shop-offer]')){
   const selected=recommendation?.kind==='buy'&&recommendation.offerId===button.dataset.gameShopOffer
    &&recommendation.offerKind===button.dataset.gameShopKind;
   const conditional=provisionalOffer?.offerId===button.dataset.gameShopOffer
    &&provisionalOffer?.kind===button.dataset.gameShopKind;
   button.title=button.dataset.offerDescription??button.dataset.offerName??'';
   button.removeAttribute('data-offer-preference');
   button.removeAttribute('aria-description');
   if(selected&&recommendation?.kind==='buy'){
    button.dataset.offerPreference='compared';
    button.title=recommendation.reason;
    button.setAttribute('aria-description','Compra recomendada. '+recommendation.reason);
   }else if(conditional&&recommendation){
    button.dataset.offerPreference='conditional';
    button.title=recommendation.reason;
    button.setAttribute('aria-description',(recommendation.kind==='pack'?'Sobre sugerido. ':'Mejor compra evaluada. ')+recommendation.reason);
   }
  }
  const manual=allowManualFallback&&advice?.choices.length===1&&advice.status==='conditional'?advice.choices[0]?.id:null;
  const choice=!pending?(recommendation?.kind==='hold'?'hold':recommendation?.kind==='reroll'?'reroll':manual):null;
  for(const [button,id] of [[reroll,'reroll'],[next,'hold']] as const){
   button.toggleAttribute('data-advised-action',choice===id);
   if(choice===id)button.setAttribute('aria-description',recommendation?.reason??advice?.planReason??advice?.title??'');
   else button.removeAttribute('aria-description');
  }
 }

 function cancelAdvice(){
  rendered='';
  closeExtraOffer();
  paintAdvice(null);
  paintComparison(null);
 }
 const fail=(message:string|null)=>{error.textContent=message??'';};
 next.onclick=()=>{if(!state||!writable)return;fail(options.next({runId:state.runId,revision:state.revision}));};
 reroll.onclick=()=>{if(state&&writable)options.reroll({runId:state.runId,revision:state.revision});};
 const readSnapshot=(current:GameState):ShopSnapshot=>{
  const shop=current.observed.shop.status==='known'?current.observed.shop.value:undefined,extras=current.schemaVersion==='0.2'&&current.observed.shop.status==='known'?current.observed.shop.value:undefined;
  return normalizeShopSnapshot(current,{id:shop?.shopId??snapshot.id,jokers:(shop?.cardOffers??[]).filter(offer=>offer.kind==='joker').map(offer=>{
   const counters=extras?.cardOffers.find(item=>item.offerId===offer.offerId)?.counters;
   const extra=extras?.cardOffers.find(item=>item.offerId===offer.offerId);
   return {offerId:offer.offerId,catalogId:offer.catalogId,price:value(offer.price)??null,edition:value(offer.edition)??'unknown',stickers:[...(value(offer.stickers)??['unknown'])],...(counters?{counters:structuredClone(counters)}:{}),...(extra?.couponed===undefined?{}:{couponed:extra.couponed})};
  }),
   vouchers:(extras?.voucherOffers??[]).map(offer=>({offerId:offer.offerId,catalogId:offer.catalogId,price:value(offer.price)??null})),
   packs:(extras?.packOffers??[]).flatMap(offer=>{const definition=BOOSTER_CATALOG.find(pack=>pack.id===offer.catalogId);return definition?[{offerId:offer.offerId,family:definition.family,size:definition.size,price:value(offer.price)??null,...(offer.couponed===undefined?{}:{couponed:offer.couponed})}]:[];}),
   others:(shop?.cardOffers??[]).flatMap(offer=>{
    const kind=CONSUMABLE_KINDS[offer.catalogId];
    const edition=value(offer.edition);
    return offer.kind!=='joker'&&kind?[{offerId:offer.offerId,catalogId:offer.catalogId,kind,name:offer.label,price:value(offer.price)??null,
     ...(edition==='base'||edition==='negative'?{edition}:{}),
     ...('couponed'in offer&&typeof offer.couponed==='boolean'?{couponed:offer.couponed}:{})}]:[];
   }),
   rerollCost:observedRerollQuote(current)}).snapshot;
 };
 function inspectJoker(existing?:JokerOffer,trigger?:HTMLElement){
  if(!state)return;
  closeExtraOffer();
  const binding={runId:state.runId,revision:state.revision},shelf=structuredClone(snapshot);
  const anchor=trigger??(document.activeElement instanceof HTMLElement?document.activeElement:undefined);
  section.querySelectorAll<HTMLElement>('.shop-joker-preview').forEach(node=>node.remove());
  const recorded=state.observed.shop.status==='known'?state.observed.shop.value.cardOffers.find(item=>item.offerId===existing?.offerId):undefined;
  openShopJokerPicker({
    ...(existing?{offer:{...structuredClone(existing),price:recorded?value(recorded.price)??null:existing.price}}:{}),
    canWrite:()=>writable,
    quote:item=>{const changed=structuredClone(shelf),index=changed.jokers.findIndex(previous=>previous.offerId===item.offerId);if(index<0)changed.jokers.push(item);else changed.jokers[index]=item;const offer=normalizeShopSnapshot(state!,changed).snapshot.jokers.find(offer=>offer.offerId===item.offerId)!;const quote=quoteShopPrice(state!,{kind:'joker',catalogId:offer.catalogId,edition:offer.edition,stickers:offer.stickers,couponed:offer.couponed??false});return {price:offer.price,...(quote.price.status==='unknown'?{reason:quote.price.reason}:{})};},
    save:item=>{
     const changed=structuredClone(shelf),index=changed.jokers.findIndex(previous=>previous.offerId===item.offerId);
     if(index<0)changed.jokers.push(item);else changed.jokers[index]=item;
     const problem=options.observe(changed,binding);
     if(!problem&&existing)setTimeout(()=>{
      const updated=snapshot.jokers.find(offer=>offer.offerId===item.offerId),target=section.querySelector<HTMLElement>(`[data-game-shop-offer="${CSS.escape(item.offerId)}"]`);
      if(updated&&target&&state?.phase==='shop'){target.focus({preventScroll:true});inspectJoker(updated,target);}
     },0);
     return problem;
    },
    ...(existing?{
     remove:()=>{const changed=structuredClone(shelf);changed.jokers=changed.jokers.filter(item=>item.offerId!==existing.offerId);return options.observe(changed,binding);},
     buy:()=>options.confirm('joker',existing.offerId,binding)
    }:{})
  },anchor);
 }
 function openExtraCatalog(kind:ExtraKind,offer?:VoucherOffer|PackOffer,trigger?:HTMLElement){
  if(!state||!writable||document.getElementById('shop-catalog-picker'))return;
  const binding={runId:state.runId,revision:state.revision},shelf=structuredClone(snapshot),offerId=offer?.offerId??crypto.randomUUID();
  const selected=offer?('catalogId'in offer?offer.catalogId:offer.family+'-'+offer.size):undefined;
  syncCatalogControls=openShopCatalogPicker({
   kind,...(selected?{selected}:{}),canWrite:()=>writable,
   choose:catalogId=>{
    if(catalogId===selected)return null;
    const changed=structuredClone(shelf);
    if(kind==='voucher'){
     const index=changed.vouchers.findIndex(item=>item.offerId===offerId);
     changed.vouchers.splice(index<0?changed.vouchers.length:index,index<0?0:1,{offerId,catalogId,price:null});
    }else{
     const pack=BOOSTER_CATALOG.find(item=>item.id===catalogId);
     if(!pack)return 'No se encontró el sobre en el catálogo.';
     const index=changed.packs.findIndex(item=>item.offerId===offerId);
     changed.packs.splice(index<0?changed.packs.length:index,index<0?0:1,{offerId,family:pack.family,size:pack.size,price:null});
    }
    return options.observe(changed,binding);
   },
   restoreFocus:()=>{
    const tile=section.querySelector<HTMLElement>(`[data-game-shop-offer="${CSS.escape(offerId)}"]`);
    const empty=section.querySelector<HTMLElement>(`[data-game-shop-kind="${kind}"][data-game-shop-empty="true"]`);
    (tile??(trigger?.isConnected?trigger:empty)??next).focus({preventScroll:true});
   }
  });
 }
 function closeExtraOffer(restoreFocus=false){
  const selected=section.querySelector<HTMLElement>('.game-shop-extra.is-selected');
  if(!selected)return;
  const trigger=selected.querySelector<HTMLButtonElement>('.game-shop-offer');
  trigger?.setAttribute('aria-expanded','false');trigger?.removeAttribute('aria-controls');
  selected.querySelector('.game-shop-price-tag')?.removeAttribute('id');
  selected.querySelector('.game-shop-extra-actions')?.remove();
  selected.classList.remove('is-selected');selected.removeAttribute('id');
  if(restoreFocus)trigger?.focus({preventScroll:true});
 }
 function selectExtraOffer(kind:ExtraKind,offer:VoucherOffer|PackOffer,wrapper:HTMLElement,trigger:HTMLButtonElement){
  const wasSelected=wrapper.classList.contains('is-selected');
  closeExtraOffer();
  if(wasSelected||!state)return;
  const jokerEditor=document.getElementById('shop-joker-inline');
  if(jokerEditor instanceof HTMLDialogElement){
   jokerEditor.addEventListener('close',()=>{if(wrapper.classList.contains('is-selected'))trigger.focus({preventScroll:true});},{once:true});
   jokerEditor.close();
  }
  const {runId,revision,updatedAt}=state,binding={runId,revision},mutation={expectedRevision:revision,updatedAt};
  const {offerId}=offer;
  const preview=writable?(kind==='voucher'
   ?applyVoucherPurchase(state,{type:'buy_voucher',offerId},mutation)
   :applyPackAction(state,{type:'buy_pack',offerId},mutation)):null;
  const unavailable=!preview?'Esta tienda está en modo lectura.':preview.ok?null:preview.errors[0]?.message??'La acción no está disponible.';
  const actions=el('div','','game-shop-extra-actions');
  actions.id='game-shop-extra-actions';
  const buy=el('button',kind==='voucher'?'Canjear':'Abrir','game-shop-extra-buy');
  buy.id='game-shop-buy';buy.type='button';buy.disabled=!!unavailable;
  const name=trigger.dataset.offerName??(kind==='voucher'?'vale':'sobre');
  actions.setAttribute('role','group');actions.setAttribute('aria-label','Acciones de '+name);
  buy.setAttribute('aria-label',buy.textContent+' '+name+(unavailable?'. '+unavailable:''));
  if(unavailable){actions.title=unavailable;actions.setAttribute('aria-description',unavailable);}
  if(kind==='pack')buy.title='Registra que ya abriste este sobre en Balatro';
  buy.onclick=()=>fail(kind==='pack'?options.openPack(offerId,binding):options.confirm(kind,offerId,binding));
  const tool=(text:string,label:string,id:string,action:()=>void)=>{
   const button=el('button',text,'game-shop-extra-tool');button.type='button';button.id=id;button.disabled=!writable;
   button.title=label;button.setAttribute('aria-label',label);button.onclick=action;return button;
  };
  const change=tool('✎','Cambiar oferta','game-shop-change',()=>openExtraCatalog(kind,offer,trigger));
  const remove=tool('−','Quitar oferta','game-shop-remove',()=>{
   const changed=structuredClone(snapshot);
   if(kind==='voucher')changed.vouchers=changed.vouchers.filter(item=>item.offerId!==offerId);
   else changed.packs=changed.packs.filter(item=>item.offerId!==offerId);
   const problem=options.observe(changed,binding);fail(problem);
   if(!problem){
    closeExtraOffer();
    const shelf=kind==='voucher'?voucherShelf:packShelf;
    const replacement=shelf.querySelector<HTMLButtonElement>('[data-game-shop-empty="true"]')??shelf.querySelector<HTMLButtonElement>('.game-shop-offer')??next;
    replacement.focus({preventScroll:true});
   }
  });
  actions.append(change,buy,remove);wrapper.append(actions);
  wrapper.id='game-shop-editor';wrapper.classList.add('is-selected');
  wrapper.querySelector('.game-shop-price-tag')!.id='game-shop-price';
  trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls',actions.id);
 }
 section.addEventListener('click',event=>{
  if(event.target instanceof Element&&!event.target.closest('.game-shop-extra'))closeExtraOffer();
 });
 section.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&event.target instanceof Element&&event.target.closest('.game-shop-extra.is-selected')){
   event.preventDefault();closeExtraOffer(true);
  }
 });
 const tile=(kind:Kind,offer?:JokerOffer|VoucherOffer|PackOffer)=>{
  const button=el('button','','game-shop-offer');button.type='button';button.dataset.gameShopKind=kind;button.dataset.gameShopEmpty=String(!offer);
  if(!offer){const label=kind==='joker'?'Comodín':kind==='voucher'?'Vale':'Sobre';button.classList.add('game-shop-empty');button.append(el('span','＋'),el('small',label));button.setAttribute('aria-label','Registrar '+label.toLowerCase()+' de la tienda');button.disabled=!writable;}
  else {
   button.dataset.gameShopOffer=offer.offerId;let name='',art:HTMLElement;
   if(kind==='joker'){const joker=offer as JokerOffer,definition=ALL_JOKER_FACTS[joker.catalogId];name=definition?.name??joker.catalogId;art=definition?jokerArt(engineArt[joker.catalogId]!,name):el('span','?','game-shop-unknown-art');}
   else if(kind==='voucher'){const item=offer as VoucherOffer,definition=VOUCHER_CATALOG.find(entry=>entry.id===item.catalogId);name=definition?.name??item.catalogId;if(definition)button.dataset.offerDescription=definition.description;art=el('span','','voucher-art '+item.catalogId);art.setAttribute('role','img');art.setAttribute('aria-label',name);}
   else {const pack=offer as PackOffer;name=BOOSTER_CATALOG.find(entry=>entry.family===pack.family&&entry.size===pack.size)?.name??'Sobre';art=el('span','','booster-art pack-'+pack.family+'-'+pack.size);art.setAttribute('role','img');art.setAttribute('aria-label',name);}
   const portrait=el('span','','game-shop-offer-art');
   if(kind==='joker'){portrait.classList.add('shop-joker-art');portrait.dataset.jokerEdition=(offer as JokerOffer).edition;}
   portrait.append(art);
   if(kind==='joker')for(const id of (offer as JokerOffer).stickers){const sticker=jokerStickerArt(id);if(sticker)portrait.append(sticker);}
   const price=el('strong',offer.price===null?'$?':'$'+offer.price,'game-shop-price-tag');button.append(price,portrait);button.setAttribute('aria-label',`${name} · ${offer.price===null?'precio desconocido':'$'+offer.price}`);button.title=button.dataset.offerDescription??name;
   button.dataset.offerName=name;
  }
  if(kind==='joker'){
   button.onclick=()=>inspectJoker(snapshot.jokers.find(item=>item.offerId===offer?.offerId),button);
   if(!offer)return button;
   const wrapper=el('div','','game-shop-joker');wrapper.dataset.jokerOffer=offer.offerId;wrapper.append(button);
   let stopPreview:(()=>void)|undefined;
   const hide=()=>{stopPreview?.();stopPreview=undefined;};
   const show=()=>{hide();const current=snapshot.jokers.find(item=>item.offerId===offer.offerId);if(current&&!document.getElementById('shop-joker-inline'))stopPreview=previewShopJoker(current,button);};
   button.onpointerenter=event=>{if(event.pointerType!=='touch')show();};button.onpointerleave=hide;button.onfocus=show;button.onblur=hide;
   return wrapper;
  }
  if(!offer){button.onclick=()=>openExtraCatalog(kind,undefined,button);return button;}
  const wrapper=el('div','','game-shop-extra');wrapper.append(button);
  button.setAttribute('aria-expanded','false');
  button.onclick=()=>selectExtraOffer(kind,offer as VoucherOffer|PackOffer,wrapper,button);
  return wrapper;
 };
 function refresh(current:GameState,canWrite:boolean,dirty:boolean){
  state=current;writable=canWrite&&current.phase==='shop';next.disabled=!writable;reroll.disabled=!writable;
  addConsumable.disabled=!writable||current.schemaVersion!=='0.2';
  section.querySelectorAll<HTMLButtonElement>('[data-game-shop-empty="true"]').forEach(button=>button.disabled=!writable);
  syncCatalogControls();
  const plan=currentShopPlan(current),token=JSON.stringify([current,writable,dirty,plan]);if(token===rendered)return;
  cancelAdvice();rendered=token;snapshot=readSnapshot(current);
  const result=!dirty&&plan?inspectShopDecision(current,snapshot,{shopPlan:plan}):null;
  advice=result?.ok?buildShopAdviceSummary(result.value):null;
  error.textContent='';rerollPrice.textContent=snapshot.rerollCost===null?'$—':'$'+snapshot.rerollCost;reroll.title=snapshot.rerollCost===null?'Registra la renovación con el saldo que ves en Balatro.':`Registrar renovación · $${snapshot.rerollCost}`;
  const selected=cardShelf.querySelector<HTMLElement>('.game-shop-joker.is-selected'),selectedId=selected?.dataset.jokerOffer;
  if(selected&&!snapshot.jokers.some(offer=>offer.offerId===selectedId))(selected.querySelector('dialog') as HTMLDialogElement|null)?.close();
  cardShelf.replaceChildren();voucherShelf.replaceChildren();packShelf.replaceChildren();
  for(const offer of snapshot.jokers){
   if(selected&&offer.offerId===selectedId){
    const price=selected.querySelector('.game-shop-price-tag'),art=selected.querySelector<HTMLElement>('.shop-joker-art');
    if(price)price.textContent=offer.price===null?'$?':'$'+offer.price;if(art)art.dataset.jokerEdition=offer.edition;
    art?.querySelectorAll('.joker-sticker-art').forEach(node=>node.remove());
    if(art)for(const id of offer.stickers){const sticker=jokerStickerArt(id);if(sticker)art.append(sticker);}
    cardShelf.append(selected);
   }else cardShelf.append(tile('joker',offer));
  }
  for(const offer of snapshot.others??[]){
   const button=el('button','','game-shop-offer game-shop-consumable-offer');button.type='button';
   button.dataset.gameShopOffer=offer.offerId;button.dataset.gameShopKind='consumable';button.dataset.gameShopEmpty='false';
   const price=offer.price===null?'$?':'$'+offer.price;
   button.dataset.offerName=offer.name;
   button.append(el('strong',price,'game-shop-price-tag'),el('span',offer.name));
   button.setAttribute('aria-label',offer.name+' · '+price);button.onclick=()=>editConsumable(offer,button);
   cardShelf.append(button);
  }
  for(let i=snapshot.jokers.length+(snapshot.others?.length??0);i<2;i++)cardShelf.append(tile('joker'));
  for(const offer of snapshot.vouchers)voucherShelf.append(tile('voucher',offer));if(!snapshot.vouchers.length)voucherShelf.append(tile('voucher'));
  for(const offer of snapshot.packs)packShelf.append(tile('pack',offer));for(let i=snapshot.packs.length;i<2;i++)packShelf.append(tile('pack'));
  const origin=current.schemaVersion==='0.2'&&current.phase==='shop'?value(current.phaseData.origin):undefined;voucherCaption.textContent=(origin?'ANTE '+origin.ante+' · ':'')+'VALE';
 }
 return {refresh,cancelAdvice,paintAdvice,paintComparison,focus:()=>next.focus({preventScroll:true}),advice:()=>advice};
}

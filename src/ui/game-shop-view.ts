import type {Fact,GameState} from '../state/model.js';
import type {ShopSnapshot} from '../advisor/shop-context.js';
import {recordedShopSnapshot} from '../advisor/shop-context.js';
import type {ShopRecommendation} from '../advisor/run-diagnosis.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {voucherShopSlots} from '../catalog/vouchers.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {engineArt,jokerArt} from './collection.js';
import {inspectShopDecision} from '../advisor/decision.js';
import {buildShopAdviceSummary} from './shop-advice-summary.js';
import {currentShopPlan,openShopPlan} from './shop-plan-view.js';
import {observedRerollQuote} from '../rules/reroll-quote.js';
import {openShopJokerPicker,previewShopJoker} from './shop-joker-picker.js';
import {normalizeShopSnapshot} from '../rules/shop-offer-prices.js';
import {quoteShopPrice} from '../rules/shop-pricing.js';
import {applyPackAction} from '../rules/pack-shop.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import {jokerStickerArt} from './joker-sticker-art.js';
import {openDirectShopPicker,openShopCatalogPicker} from './shop-catalog-picker.js';
import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import {consumableLabel} from './consumable-labels.js';
import {collectionArt,COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAROT} from './collection-data.js';
import {createBalatroDeckCard} from './blind-deck-view.js';
import {openShopPlayingCardPicker} from './shop-playing-card-picker.js';
import {applyShopPlayingCard} from '../rules/shop-playing-card.js';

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
const consumableArt=new Map([...COLLECTION_PLANETS,...COLLECTION_TAROT,...COLLECTION_SPECTRAL].map(item=>[item.id,item]));
const suitSymbols={S:'♠',H:'♥',C:'♣',D:'♦'};
interface GameShopOptions {
 observe(snapshot:ShopSnapshot,binding:Binding):string|null;
 observeQuote(price:number|null,binding:Binding,complete?:boolean):string|null;
 confirm(kind:Exclude<Kind,'pack'>,offerId:string,binding:Binding):string|null;
 openPack(offerId:string,binding:Binding):string|null;
 confirmConsumable(offerId:string,useNow:boolean,binding:Binding):string|null;
 confirmPlayingCard(offerId:string,binding:Binding):string|null;
 next(binding:Binding):string|null;
 reroll(binding:Binding):void;
}

/** A view of manually observed offers. Rendering and opening an editor never acquire them. */
export function mountGameShop(stage:HTMLElement,options:GameShopOptions){
 const section=el('section','','game-shop');section.id='game-shop';section.hidden=true;section.setAttribute('aria-label','Tienda');
 const controls=el('div','','game-shop-controls'),next=el('button','Siguiente\nronda','game-shop-next'),reroll=el('button','','game-shop-reroll');
 next.id='game-shop-next';next.type='button';reroll.id='game-shop-reroll';reroll.type='button';
 const rerollLabel=el('span','Renovar'),rerollPrice=el('b','$—');reroll.append(rerollLabel,rerollPrice);controls.append(next,reroll);
 const cards=el('div','','game-shop-card-well'),cardShelf=el('div','','game-shop-shelf');cards.append(cardShelf);cards.setAttribute('aria-label','Cartas de venta directa');
 const voucher=el('div','','game-shop-voucher-well'),voucherCaption=el('span','VALE','game-shop-voucher-caption'),voucherShelf=el('div','','game-shop-shelf');voucher.append(voucherCaption,voucherShelf);voucher.setAttribute('aria-label','Vales de la tienda');
 const packs=el('div','','game-shop-pack-well'),packShelf=el('div','','game-shop-shelf');packs.append(packShelf);packs.setAttribute('aria-label','Sobres de la tienda');
 const error=el('p','','game-shop-error');error.id='game-shop-error';error.setAttribute('role','alert');
 section.append(controls,cards,voucher,packs,error);stage.append(section);
 let state:GameState|null=null,snapshot:ShopSnapshot={id:crypto.randomUUID(),jokers:[],vouchers:[],packs:[],rerollCost:null},writable=false,rendered='';
 let syncCatalogControls=()=>{};
 let advice:ReturnType<typeof buildShopAdviceSummary>|null=null;

 function editConsumable(existing:ConsumableOffer,trigger:HTMLElement){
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
   if(id!=='c_locked'&&kind===existing.kind&&(kind!=='spectral'||(id!=='c_soul'&&id!=='c_black_hole')))card.append(new Option(consumableKinds[kind]+' · '+consumableLabel(id),id));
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
 function observeDirect(offer:ConsumableOffer,binding:Binding){
  const updated=structuredClone(snapshot),list=updated.others??[];
  const index=list.findIndex(item=>item.offerId===offer.offerId);
  list.splice(index<0?list.length:index,index<0?0:1,offer);
  updated.others=list;
  return options.observe(updated,binding);
 }
 function restoreDirectFocus(trigger:HTMLElement,offerId:string){
  (section.querySelector<HTMLElement>(`[data-game-shop-offer="${CSS.escape(offerId)}"]`)
   ??(trigger.isConnected?trigger:cardShelf.querySelector<HTMLElement>('[data-game-shop-empty="true"]'))
   ??next).focus({preventScroll:true});
 }
 function editPlayingCard(initial:GameState,trigger:HTMLElement,offerId:string,existing?:ConsumableOffer){
  const binding={runId:initial.runId,revision:initial.revision};
  openShopPlayingCardPicker({
   ...(existing?.card?{existing:existing.card}:{}),
   canModify:value(initial.observed.outOfScope)?.vouchers.includes('v_illusion')??false,
   canWrite:()=>writable&&state?.runId===binding.runId&&state.revision===binding.revision,
   choose:card=>{
    const price=existing?value(quoteShopPrice(initial,{kind:'playing_card',catalogId:'playing_card',edition:card.edition,couponed:existing.couponed??false}).price)??null:null;
    return observeDirect({offerId,kind:'playing_card',catalogId:'playing_card',name:card.rank+suitSymbols[card.suit],price,card,
     ...(existing?.couponed===undefined?{}:{couponed:existing.couponed})},binding);
   },
   restoreFocus:()=>restoreDirectFocus(trigger,offerId),
  });
 }
 function chooseDirect(trigger:HTMLElement){
  if(!state||!writable)return;
  closeExtraOffer();
  const initial=state,binding={runId:initial.runId,revision:initial.revision},offerId=crypto.randomUUID();
  openDirectShopPicker({
   canWrite:()=>writable&&state?.runId===binding.runId&&state.revision===binding.revision,
   playingCards:value(initial.observed.outOfScope)?.vouchers.includes('v_magic_trick')??false,
   spectral:value(initial.observed.deckId)==='ghost',
   openJokers:()=>inspectJoker(undefined,trigger),
   openPlayingCards:()=>editPlayingCard(initial,trigger,offerId),
   choose:(kind,catalogId)=>observeDirect({offerId,kind,catalogId,name:consumableLabel(catalogId),price:null,edition:'base'},binding),
   restoreFocus:()=>restoreDirectFocus(trigger,offerId),
  });
 }
 function inspectPlayingCard(offer:ConsumableOffer,trigger:HTMLElement){
  if(!state||!offer.card||document.getElementById('game-shop-playing-actions'))return;
  const initial=state,binding={runId:initial.runId,revision:initial.revision};
  const preview=applyShopPlayingCard(initial,{type:'buy_playing_card',offerId:offer.offerId},{expectedRevision:initial.revision,updatedAt:initial.updatedAt});
  const dialog=el('dialog','','game-shop-editor');dialog.id='game-shop-playing-actions';dialog.setAttribute('closedby','any');
  dialog.setAttribute('aria-label','Naipe de la tienda');
  const title=el('h2',offer.name),error=el('p',preview.ok?'':preview.errors[0]?.message??'','game-shop-editor-error');
  error.setAttribute('role','alert');
  const actions=el('div','','game-shop-editor-actions');
  const action=(id:string,label:string,disabled:boolean,invoke:()=>void)=>{
   const control=el('button',label);control.id=id;control.type='button';control.disabled=disabled;control.onclick=invoke;actions.append(control);
  };
  let editing=false;
  const perform=(change:()=>string|null)=>{const problem=change();if(problem)error.textContent=problem;else dialog.close();};
  action('game-shop-playing-buy',offer.price===null?'Comprar':`Comprar · $${offer.price}`,!writable||!preview.ok,()=>perform(()=>options.confirmPlayingCard(offer.offerId,binding)));
  action('game-shop-playing-edit','Editar',!writable,()=>{editing=true;dialog.close();editPlayingCard(initial,trigger,offer.offerId,offer);});
  action('game-shop-playing-remove','Quitar oferta',!writable,()=>perform(()=>{
   const changed=structuredClone(snapshot);
   changed.others=changed.others?.filter(item=>item.offerId!==offer.offerId)??[];
   return options.observe(changed,binding);
  }));
  action('game-shop-playing-close','Volver',false,()=>dialog.close());
  dialog.append(title,error,actions);document.body.append(dialog);
  dialog.addEventListener('close',()=>{dialog.remove();if(!editing)restoreDirectFocus(trigger,offer.offerId);},{once:true});
  dialog.showModal();
 }
 function paintAdvice(recommendation:ShopRecommendation|null,pending=false,allowManualFallback=false){
  section.setAttribute('aria-busy',String(pending));
  const provisionalOffer=recommendation?.kind==='pack'?{offerId:recommendation.offerId,kind:'pack'}
   :recommendation?.kind==='plan'?recommendation.visiblePurchase:undefined;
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
 }
 const fail=(message:string|null)=>{error.textContent=message??'';};
 next.onclick=()=>{if(!state||!writable)return;fail(options.next({runId:state.runId,revision:state.revision}));};
 reroll.onclick=()=>{if(state&&writable)options.reroll({runId:state.runId,revision:state.revision});};
 const readSnapshot=(current:GameState)=>normalizeShopSnapshot(current,recordedShopSnapshot(current,snapshot.id)).snapshot;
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
  if(!offer){const label=kind==='joker'?'Carta':kind==='voucher'?'Vale':'Sobre';button.classList.add('game-shop-empty');button.append(el('span','＋'),el('small',label));button.setAttribute('aria-label','Registrar '+label.toLowerCase()+' de la tienda');button.disabled=!writable;}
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
   button.onclick=()=>{if(!offer)chooseDirect(button);else inspectJoker(snapshot.jokers.find(item=>item.offerId===offer.offerId),button);};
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
   const button=el('button','','game-shop-offer');button.type='button';
   button.dataset.gameShopOffer=offer.offerId;button.dataset.gameShopKind=offer.card?'playing_card':'consumable';button.dataset.gameShopEmpty='false';
   const price=offer.price===null?'$?':'$'+offer.price;
   button.dataset.offerName=offer.name;
   const portrait=el('span','','game-shop-offer-art'),entry=offer.catalogId?consumableArt.get(offer.catalogId):undefined;
   if(offer.card){
    const face=createBalatroDeckCard(offer.card);
    portrait.classList.add('balatro-deck-card','game-shop-playing-art');portrait.dataset.edition=offer.card.edition;
    portrait.append(...Array.from(face.children));
   }else if(entry){portrait.classList.add('game-shop-direct-art');portrait.append(collectionArt(entry));button.dataset.offerDescription=entry.description;}
   else portrait.append(el('span',offer.name,'game-shop-unknown-art'));
   button.append(el('strong',price,'game-shop-price-tag'),portrait);
   button.setAttribute('aria-label',offer.name+' · '+price);button.onclick=()=>offer.card?inspectPlayingCard(offer,button):editConsumable(offer,button);
   cardShelf.append(button);
  }
  const cardSlots=voucherShopSlots(value(current.observed.outOfScope)?.vouchers??[]);
  for(let i=snapshot.jokers.length+(snapshot.others?.length??0);i<cardSlots;i++)cardShelf.append(tile('joker'));
  for(const offer of snapshot.vouchers)voucherShelf.append(tile('voucher',offer));if(!snapshot.vouchers.length)voucherShelf.append(tile('voucher'));
  for(const offer of snapshot.packs)packShelf.append(tile('pack',offer));for(let i=snapshot.packs.length;i<2;i++)packShelf.append(tile('pack'));
  const origin=current.schemaVersion==='0.2'&&current.phase==='shop'?value(current.phaseData.origin):undefined;voucherCaption.textContent=(origin?'ANTE '+origin.ante+' · ':'')+'VALE';
 }
 function openPlan(trigger?:HTMLElement){
  if(!state||state.phase!=='shop')return;
  openShopPlan({
   state:()=>state!,
   quote:()=>observedRerollQuote(state!),
   observeQuote:options.observeQuote,
   changed:()=>{rendered='';if(state)refresh(state,writable,false);},
  },trigger);
 }
 function openAdviceDetail(trigger?:HTMLElement,current?:{title:string;reason:string}){
  if(!state||state.phase!=='shop'||document.getElementById('game-shop-advice-dialog'))return;
  const plan=currentShopPlan(state);
  const decision=inspectShopDecision(state,snapshot,plan?{shopPlan:plan}:{});
  const summary=decision.ok?buildShopAdviceSummary(decision.value):null;
  const dialog=el('dialog','','game-shop-editor shop-advice-dialog');dialog.id='game-shop-advice-dialog';dialog.setAttribute('closedby','any');
  const heading=el('div','','game-shop-editor-heading'),title=el('h2',current?.title??summary?.title??'Detalle de tienda');title.id='game-shop-advice-title';
  dialog.setAttribute('aria-labelledby',title.id);
  const close=el('button','Cerrar','game-shop-editor-close');close.type='button';close.onclick=()=>dialog.close();
  heading.append(title,close);
  const body=el('div','','shop-advice-body');body.id='game-shop-advice-summary';
  if(current?.reason)body.append(el('p',current.reason));
  if(summary){
   if(!current){
    body.append(el('p',summary.title));
    if(summary.planReason)body.append(el('p',summary.planReason));
    if(summary.benefit)body.append(el('p','Ventaja: '+summary.benefit));
    if(summary.sacrifice)body.append(el('p','Sacrificio: '+summary.sacrifice));
   }
   if(summary.pending)body.append(el('p',summary.pending,'game-shop-editor-note'));
   if(summary.scope)body.append(el('p',summary.scope,'game-shop-editor-note'));
  }else if(!decision.ok){
   body.append(el('p',decision.errors.map(e=>e.message).join(' '),'game-shop-editor-error'));
  }
  const actions=el('div','','game-shop-editor-actions');
  const planBtn=el('button','Orientar compra');planBtn.type='button';planBtn.onclick=()=>{dialog.close();openPlan(trigger);};
  const closeBtn=el('button','Cerrar');closeBtn.type='button';closeBtn.onclick=()=>dialog.close();
  actions.append(planBtn,closeBtn);
  dialog.append(heading,body,actions);document.body.append(dialog);
  dialog.addEventListener('click',event=>{if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dialog.close();}});
  dialog.addEventListener('close',()=>{dialog.remove();if(trigger?.isConnected)trigger.focus({preventScroll:true});},{once:true});
  dialog.showModal();
 }
 return {refresh,cancelAdvice,paintAdvice,focus:()=>next.focus({preventScroll:true}),advice:()=>advice,openPlan,openAdviceDetail};
}

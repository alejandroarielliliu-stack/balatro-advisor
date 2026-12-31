import {getLocale,onLocaleChange,t} from '../i18n/index.js';
import {translateAdvisorText} from '../i18n/advisor-translate.js';
import {boosterDisplayName,voucherDisplayDescription,voucherDisplayName} from '../i18n/entities.js';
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
import {currentShopPlan} from './shop-plan-view.js';
import {openShopJokerPicker,previewShopJoker} from './shop-joker-picker.js';
import {normalizeShopSnapshot} from '../rules/shop-offer-prices.js';
import {quoteShopPrice} from '../rules/shop-pricing.js';
import {applyPackAction} from '../rules/pack-shop.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import {jokerStickerArt} from './joker-sticker-art.js';
import {openDirectShopPicker,openShopCatalogPicker} from './shop-catalog-picker.js';
import {consumableLabel} from './consumable-labels.js';
import {collectionArt,COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAROT} from './collection-data.js';
import {createBalatroDeckCard} from './blind-deck-view.js';
import {openShopPlayingCardPicker} from './shop-playing-card-picker.js';
import {applyShopPlayingCard} from '../rules/shop-playing-card.js';
import {applyShopConsumableAction} from '../rules/shop-consumable.js';
import {shopVoucherAnte} from '../run/progress.js';
import {attachHoverFocusTooltip,buildConsumableTooltipSpec,buildPackTooltipSpec,buildVoucherTooltipSpec,hideBalatroTooltip,showBalatroTooltip} from './balatro-tooltip.js';
import {createDirectPriceTag} from './inline-price-tag.js';
import {probeWithCustomOfferPrice} from './mobile-drag-rules.js';
import {closeOwnedInlineControls} from './owned-inline-controls.js';

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{const e=document.createElement(tag);e.textContent=text;e.className=className;return e;};
const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;
type Binding=Pick<GameState,'runId'|'revision'>;
type Kind='joker'|'voucher'|'pack';
type ExtraKind=Exclude<Kind,'joker'>;
type JokerOffer=ShopSnapshot['jokers'][number];
type VoucherOffer=ShopSnapshot['vouchers'][number];
type PackOffer=ShopSnapshot['packs'][number];
type ConsumableOffer=NonNullable<ShopSnapshot['others']>[number];
const consumableArt=new Map([...COLLECTION_PLANETS,...COLLECTION_TAROT,...COLLECTION_SPECTRAL].map(item=>[item.id,item]));
const suitSymbols={S:'♠',H:'♥',C:'♣',D:'♦'};
interface GameShopOptions {
 observe(snapshot:ShopSnapshot,binding:Binding):string|null;
 observeQuote(price:number|null,binding:Binding,complete?:boolean):string|null;
 updatePrice(kind:'joker'|'consumable'|'playing_card'|'voucher'|'pack',offerId:string,price:number,binding:Binding):string|null;
 confirm(kind:Exclude<Kind,'pack'>,offerId:string,binding:Binding):string|null;
 openPack(offerId:string,binding:Binding):string|null;
 confirmConsumable(offerId:string,useNow:boolean,binding:Binding):string|null;
 confirmPlayingCard(offerId:string,binding:Binding):string|null;
 next(binding:Binding):string|null;
 reroll(binding:Binding):void;
}

/** A view of manually observed offers. Rendering and opening an editor never acquire them. */
export function mountGameShop(stage:HTMLElement,options:GameShopOptions){
 const section=el('section','','game-shop');section.id='game-shop';section.hidden=true;section.setAttribute('aria-label',t('shop.aria'));
 const controls=el('div','','game-shop-controls'),next=el('button',t('shop.nextRound'),'game-shop-next'),reroll=el('button','','game-shop-reroll');
 next.id='game-shop-next';next.type='button';reroll.id='game-shop-reroll';reroll.type='button';
 const rerollLabel=el('span',t('shop.reroll')),rerollPrice=el('b','$—');reroll.append(rerollLabel,rerollPrice);controls.append(next,reroll);
 const cards=el('div','','game-shop-card-well'),cardShelf=el('div','','game-shop-shelf');cards.append(cardShelf);cards.setAttribute('aria-label',t('shop.directCardsAria'));
 const voucher=el('div','','game-shop-voucher-well'),voucherCaption=el('span',t('shop.voucherCaption'),'game-shop-voucher-caption'),voucherShelf=el('div','','game-shop-shelf');voucher.append(voucherCaption,voucherShelf);voucher.setAttribute('aria-label',t('shop.vouchersAria'));
 const packs=el('div','','game-shop-pack-well'),packShelf=el('div','','game-shop-shelf');packs.append(packShelf);packs.setAttribute('aria-label',t('shop.packsAria'));
 const error=el('p','','game-shop-error');error.id='game-shop-error';error.setAttribute('role','alert');
 section.append(controls,cards,voucher,packs,error);stage.append(section);
 let state:GameState|null=null,snapshot:ShopSnapshot={id:crypto.randomUUID(),jokers:[],vouchers:[],packs:[],rerollCost:null},writable=false,rendered='';
 let syncCatalogControls=()=>{};
 let advice:ReturnType<typeof buildShopAdviceSummary>|null=null;

 function selectDirectCardOffer(offer:ConsumableOffer,wrapper:HTMLElement,trigger:HTMLButtonElement){
  const wasSelected=wrapper.classList.contains('is-selected');
  closeExtraOffer();
  closeOwnedInlineControls();
  if(wasSelected||!state)return;
  const jokerEditor=document.getElementById('shop-joker-inline');
  if(jokerEditor instanceof HTMLDialogElement){
   jokerEditor.addEventListener('close',()=>{if(wrapper.classList.contains('is-selected'))trigger.focus({preventScroll:true});},{once:true});
   jokerEditor.close();
  }
  const initial=state,binding={runId:initial.runId,revision:initial.revision},mutation={expectedRevision:initial.revision,updatedAt:initial.updatedAt};
  const actions=el('div','','game-shop-extra-actions game-shop-direct-actions');
  actions.id='game-shop-extra-actions';
  actions.setAttribute('role','group');
  actions.setAttribute('aria-label',t('shop.actionsOf',{name:offer.name}));

  if(offer.card){
   const preview=writable?probeWithCustomOfferPrice(initial,'playing_card',offer.offerId,s=>applyShopPlayingCard(s,{type:'buy_playing_card',offerId:offer.offerId},mutation)):null;
   const unavailable=!preview?t('shop.readOnly'):preview.ok?null:preview.errors[0]?.message??t('shop.buyPlayingCardError');
   const buy=el('button',t('common.buy'),'game-shop-extra-buy');
   buy.id='game-shop-playing-buy';buy.type='button';buy.disabled=!!unavailable;
   buy.title=unavailable??`${t('common.buy')} ${offer.name}`;
   buy.onclick=()=>fail(options.confirmPlayingCard(offer.offerId,binding));
   const swap=el('button','⇄','game-shop-extra-tool');
   swap.id='game-shop-playing-edit';swap.type='button';swap.disabled=!writable;
   swap.title=t('shop.changeCard');swap.setAttribute('aria-label',t('shop.changeCard'));
   swap.onclick=()=>{closeExtraOffer();editPlayingCard(initial,trigger,offer.offerId,offer);};
   const remove=el('button','×','game-shop-extra-tool is-remove');
   remove.id='game-shop-playing-remove';remove.type='button';remove.disabled=!writable;
   remove.title=t('shop.removeOffer');remove.setAttribute('aria-label',t('shop.removeOffer'));
   remove.onclick=()=>{
    const changed=structuredClone(snapshot);
    changed.others=changed.others?.filter(item=>item.offerId!==offer.offerId)??[];
    const problem=options.observe(changed,binding);fail(problem);
    if(!problem){closeExtraOffer();restoreDirectFocus(trigger,offer.offerId);}
   };
   actions.append(swap,buy,remove);
  }else{
   const buyProbe=writable?probeWithCustomOfferPrice(initial,'consumable',offer.offerId,s=>applyShopConsumableAction(s,{type:'buy_consumable',offerId:offer.offerId},mutation)):null;
   const useProbe=writable?probeWithCustomOfferPrice(initial,'consumable',offer.offerId,s=>applyShopConsumableAction(s,{type:'buy_use_consumable',offerId:offer.offerId},mutation)):null;
   const canBuyAndUse=Boolean(useProbe&&(useProbe.ok||!useProbe.errors.some(err=>err.code==='unsupported_consumable'||err.code==='unsupported_action'||err.code==='wrong_phase')));
   const buyUnavailable=!buyProbe?t('shop.readOnly'):buyProbe.ok?null:buyProbe.errors[0]?.message??t('shop.buyPlayingCardError');
   const useUnavailable=!useProbe?t('shop.readOnly'):useProbe.ok?null:useProbe.errors[0]?.message??t('shop.buyPlayingCardError');

   const buy=el('button',t('common.buy'),'game-shop-extra-buy');
   buy.id='game-shop-consumable-store';buy.type='button';buy.disabled=!!buyUnavailable;
   buy.title=buyUnavailable??t('shop.buyAndStore',{name:offer.name});
   buy.setAttribute('aria-label',buy.title);
   buy.onclick=()=>{
    const problem=options.confirmConsumable(offer.offerId,false,binding);
    fail(problem);
    if(!problem)closeExtraOffer();
   };
   actions.append(buy);

   if(canBuyAndUse){
    const buyUse=el('button',t('shop.buyAndUse'),'game-shop-extra-buy is-use');
    buyUse.id='game-shop-consumable-use';buyUse.type='button';buyUse.disabled=!!useUnavailable;
    buyUse.title=useUnavailable??t('shop.buyAndUseAria',{name:offer.name});
    buyUse.setAttribute('aria-label',buyUse.title);
    buyUse.onclick=()=>{
     const problem=options.confirmConsumable(offer.offerId,true,binding);
     fail(problem);
     if(!problem)closeExtraOffer();
    };
    actions.append(buyUse);
   }

   const remove=el('button','×','game-shop-extra-tool is-remove');
   remove.id='game-shop-consumable-remove';remove.type='button';remove.disabled=!writable;
   remove.title=t('shop.removeOffer');remove.setAttribute('aria-label',t('shop.removeOffer'));
   remove.onclick=()=>{
    const changed=structuredClone(snapshot);
    changed.others=changed.others?.filter(item=>item.offerId!==offer.offerId)??[];
    const problem=options.observe(changed,binding);fail(problem);
    if(!problem){closeExtraOffer();restoreDirectFocus(trigger,offer.offerId);}
   };
   actions.append(remove);

   if(offer.catalogId){
    const spec=buildConsumableTooltipSpec(offer.catalogId,initial,offer.edition);
    if(spec)showBalatroTooltip(trigger,spec);
   }
  }

  wrapper.append(actions);
  wrapper.id='game-shop-editor';wrapper.classList.add('is-selected');
  wrapper.querySelector('.game-shop-price-tag')?.setAttribute('id','game-shop-price');
  trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls',actions.id);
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
  closeOwnedInlineControls();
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
 function paintAdvice(recommendation:ShopRecommendation|null,pending=false,allowManualFallback=false){
  section.setAttribute('aria-busy',String(pending));
  const provisionalOffer=recommendation?.kind==='pack'&&!recommendation.free?{offerId:recommendation.offerId,kind:'pack'}
   :recommendation?.kind==='plan'?recommendation.visiblePurchase:undefined;
  for(const button of section.querySelectorAll<HTMLButtonElement>('[data-game-shop-offer]')){
   const selected=(recommendation?.kind==='buy'&&recommendation.offerId===button.dataset.gameShopOffer
    &&recommendation.offerKind===button.dataset.gameShopKind)
    ||(recommendation?.kind==='pack'&&recommendation.free===true&&recommendation.offerId===button.dataset.gameShopOffer
     &&button.dataset.gameShopKind==='pack');
   const conditional=provisionalOffer?.offerId===button.dataset.gameShopOffer
    &&provisionalOffer?.kind===button.dataset.gameShopKind;
   button.removeAttribute('title');
   button.removeAttribute('data-offer-preference');
   button.removeAttribute('aria-description');
   if(selected&&recommendation){
    button.dataset.offerPreference='compared';
    const prefix=recommendation.kind==='pack'?(getLocale()==='en'?'Recommended free pack. ':'Sobre gratis recomendado. '):(getLocale()==='en'?'Recommended purchase. ':'Compra recomendada. ');
    button.setAttribute('aria-description',prefix+translateAdvisorText(recommendation.reason));
   }else if(conditional&&recommendation){
    button.dataset.offerPreference='conditional';
    const prefix=recommendation.kind==='pack'?(getLocale()==='en'?'Suggested pack. ':'Sobre sugerido. '):(getLocale()==='en'?'Best evaluated purchase. ':'Mejor compra evaluada. ');
    button.setAttribute('aria-description',prefix+translateAdvisorText(recommendation.reason));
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
 function openExtraCatalog(kind:ExtraKind,offer?:VoucherOffer|PackOffer,trigger?:HTMLElement,isBonusTagVoucher=false){
  if(!state||!writable||document.getElementById('shop-catalog-picker'))return;
  const binding={runId:state.runId,revision:state.revision},shelf=structuredClone(snapshot);
  const offerId=offer?.offerId??(kind==='voucher'&&isBonusTagVoucher?'tag-voucher:'+crypto.randomUUID():crypto.randomUUID());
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
  hideBalatroTooltip();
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
   ?probeWithCustomOfferPrice(state,'voucher',offerId,s=>applyVoucherPurchase(s,{type:'buy_voucher',offerId},mutation))
   :probeWithCustomOfferPrice(state,'pack',offerId,s=>applyPackAction(s,{type:'buy_pack',offerId},mutation))):null;
  const unavailable=!preview?t('shop.readOnly'):preview.ok?null:preview.errors[0]?.message??(getLocale()==='en'?'Action unavailable.':'La acción no está disponible.');
  const actions=el('div','','game-shop-extra-actions');
  actions.id='game-shop-extra-actions';
  const buy=el('button',kind==='voucher'?(getLocale()==='en'?'Redeem':'Canjear'):t('common.open'),'game-shop-extra-buy');
  buy.id='game-shop-buy';buy.type='button';buy.disabled=!!unavailable;
  const name=trigger.dataset.offerName??t(`shop.empty.${kind}` as Parameters<typeof t>[0]);
  actions.setAttribute('role','group');actions.setAttribute('aria-label',t('shop.actionsOf',{name}));
  buy.setAttribute('aria-label',buy.textContent+' '+name+(unavailable?'. '+unavailable:''));
  if(unavailable){actions.title=unavailable;actions.setAttribute('aria-description',unavailable);}
  if(kind==='pack')buy.title=getLocale()==='en'?'Record that you opened this pack in Balatro':'Registra que ya abriste este sobre en Balatro';
  buy.onclick=()=>fail(kind==='pack'?options.openPack(offerId,binding):options.confirm(kind,offerId,binding));
  const tool=(text:string,label:string,id:string,action:()=>void)=>{
   const button=el('button',text,'game-shop-extra-tool');button.type='button';button.id=id;button.disabled=!writable;
   button.title=label;button.setAttribute('aria-label',label);button.onclick=action;return button;
  };
  const change=tool('⇄',getLocale()==='en'?'Change offer':'Cambiar oferta','game-shop-change',()=>openExtraCatalog(kind,offer,trigger));
  const remove=tool('×',t('shop.removeOffer'),'game-shop-remove',()=>{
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
  remove.classList.add('is-remove');
  actions.append(change,buy,remove);wrapper.append(actions);
  wrapper.id='game-shop-editor';wrapper.classList.add('is-selected');
  wrapper.querySelector('.game-shop-price-tag')!.id='game-shop-price';
  trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls',actions.id);
  const spec=kind==='voucher'
   ?buildVoucherTooltipSpec((offer as VoucherOffer).catalogId)
   :buildPackTooltipSpec((offer as PackOffer).family,(offer as PackOffer).size);
  if(spec)showBalatroTooltip(trigger,spec);
 }
 section.addEventListener('click',event=>{
  if(event.target instanceof Element&&!event.target.closest('.game-shop-extra'))closeExtraOffer();
 });
 section.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&event.target instanceof Element&&event.target.closest('.game-shop-extra.is-selected')){
   event.preventDefault();closeExtraOffer(true);
  }
 });
 const tile=(kind:Kind,offer?:JokerOffer|VoucherOffer|PackOffer,isBonusTagVoucher=false)=>{
  const button=el('button','','game-shop-offer');button.type='button';button.dataset.gameShopKind=kind;button.dataset.gameShopEmpty=String(!offer);
  if(!offer){const label=t(`shop.empty.${kind}` as Parameters<typeof t>[0]);button.classList.add('game-shop-empty');button.append(el('span','＋'),el('small',label));button.setAttribute('aria-label',t('shop.emptyAria',{label:label.toLowerCase()}));button.disabled=!writable;}
  else {
   button.dataset.gameShopOffer=offer.offerId;let name='',art:HTMLElement;
   if(kind==='joker'){const joker=offer as JokerOffer,definition=ALL_JOKER_FACTS[joker.catalogId];name=definition?.name??joker.catalogId;art=definition?jokerArt(engineArt[joker.catalogId]!,name):el('span','?','game-shop-unknown-art');}
   else if(kind==='voucher'){const item=offer as VoucherOffer,definition=VOUCHER_CATALOG.find(entry=>entry.id===item.catalogId);name=definition?voucherDisplayName(item.catalogId):item.catalogId;if(definition)button.dataset.offerDescription=voucherDisplayDescription(item.catalogId);art=el('span','','voucher-art '+item.catalogId);art.setAttribute('role','img');art.setAttribute('aria-label',name);}
   else {const pack=offer as PackOffer;name=boosterDisplayName(pack.family,pack.size);art=el('span','','booster-art pack-'+pack.family+'-'+pack.size);art.setAttribute('role','img');art.setAttribute('aria-label',name);}
   const portrait=el('span','','game-shop-offer-art');
   if(kind==='joker'){portrait.classList.add('shop-joker-art');portrait.dataset.jokerEdition=(offer as JokerOffer).edition;}
   portrait.append(art);
   if(kind==='joker')for(const id of (offer as JokerOffer).stickers){const sticker=jokerStickerArt(id);if(sticker)portrait.append(sticker);}
   const price=createDirectPriceTag({
    price:offer.price,
    className:'game-shop-price-tag',
    editable:writable,
    ariaLabel:t('shop.priceOf',{name}),
    onCommit:newPrice=>state?options.updatePrice(kind,offer.offerId,newPrice,{runId:state.runId,revision:state.revision}):t('shop.noActiveShop'),
    onError:fail,
   });
   button.append(price,portrait);button.setAttribute('aria-label',`${name} · ${offer.price===null?t('common.priceUnknown'):'$'+offer.price}`);
   button.dataset.offerName=name;
  }
  if(kind==='joker'){
   button.onclick=()=>{if(!offer)chooseDirect(button);else inspectJoker(snapshot.jokers.find(item=>item.offerId===offer.offerId),button);};
   if(!offer)return button;
   const wrapper=el('div','','game-shop-joker');wrapper.dataset.jokerOffer=offer.offerId;wrapper.append(button);
   let stopPreview:(()=>void)|undefined;
   const hide=()=>{stopPreview?.();stopPreview=undefined;};
   const show=()=>{hide();if(document.getElementById('blind-screen')?.dataset.mobileDragging==='true')return;const current=snapshot.jokers.find(item=>item.offerId===offer.offerId);if(current&&!document.getElementById('shop-joker-inline'))stopPreview=previewShopJoker(current,button);};
   button.onpointerenter=event=>{if(event.pointerType!=='touch')show();};button.onpointerleave=hide;button.onfocus=()=>{if(matchMedia('(pointer: coarse)').matches&&matchMedia('(hover: none)').matches)return;show();};button.onblur=hide;
   return wrapper;
  }
  if(!offer){button.onclick=()=>openExtraCatalog(kind,undefined,button,isBonusTagVoucher);return button;}
  const wrapper=el('div','','game-shop-extra');wrapper.append(button);
  button.setAttribute('aria-expanded','false');
  attachHoverFocusTooltip(button,()=>kind==='voucher'
   ?buildVoucherTooltipSpec((offer as VoucherOffer).catalogId)
   :buildPackTooltipSpec((offer as PackOffer).family,(offer as PackOffer).size));
  button.onclick=()=>selectExtraOffer(kind,offer as VoucherOffer|PackOffer,wrapper,button);
  return wrapper;
 };
 function refresh(current:GameState,canWrite:boolean,dirty:boolean){
  state=current;writable=canWrite&&current.phase==='shop';next.disabled=!writable;reroll.disabled=!writable;
  section.querySelectorAll<HTMLButtonElement>('[data-game-shop-empty="true"]').forEach(button=>button.disabled=!writable);
  syncCatalogControls();
  const plan=currentShopPlan(current),token=JSON.stringify([getLocale(),current,writable,dirty,plan]);if(token===rendered)return;
  cancelAdvice();rendered=token;snapshot=readSnapshot(current);
  const result=!dirty&&plan?inspectShopDecision(current,snapshot,{shopPlan:plan}):null;
  advice=result?.ok?buildShopAdviceSummary(result.value):null;
  error.textContent='';rerollPrice.textContent=snapshot.rerollCost===null?'$—':'$'+snapshot.rerollCost;reroll.title=snapshot.rerollCost===null?t('shop.rerollTitleUnknown'):t('shop.rerollTitle',{price:snapshot.rerollCost});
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
   const kind=offer.card?'playing_card':'consumable';
   const button=el('button','','game-shop-offer');button.type='button';
   button.dataset.gameShopOffer=offer.offerId;button.dataset.gameShopKind=kind;button.dataset.gameShopEmpty='false';
   const priceText=offer.price===null?'$?':'$'+offer.price;
   const name=offer.card?offer.name:offer.catalogId?consumableLabel(offer.catalogId):offer.name;
   button.dataset.offerName=name;
   const portrait=el('span','','game-shop-offer-art'),entry=offer.catalogId?consumableArt.get(offer.catalogId):undefined;
   if(offer.card){
    const face=createBalatroDeckCard(offer.card);
    portrait.classList.add('balatro-deck-card','game-shop-playing-art');portrait.dataset.edition=offer.card.edition;
    portrait.append(...Array.from(face.children));
   }else if(entry){portrait.classList.add('game-shop-direct-art');portrait.append(collectionArt(entry,name));button.dataset.offerDescription=getLocale()==='en'?entry.descriptionEn:entry.description;}
   else portrait.append(el('span',name,'game-shop-unknown-art'));
   const priceTag=createDirectPriceTag({
    price:offer.price,
    className:'game-shop-price-tag',
    editable:writable,
    ariaLabel:t('shop.priceOf',{name}),
    onCommit:newPrice=>state?options.updatePrice(kind,offer.offerId,newPrice,{runId:state.runId,revision:state.revision}):t('shop.noActiveShop'),
    onError:fail,
   });
   button.append(priceTag,portrait);
   button.setAttribute('aria-label',name+' · '+priceText);
   button.setAttribute('aria-expanded','false');
   if(!offer.card&&offer.catalogId){
    attachHoverFocusTooltip(button,()=>buildConsumableTooltipSpec(offer.catalogId!,state,offer.edition));
   }
   const wrapper=el('div','','game-shop-extra game-shop-direct-wrap');
   wrapper.append(button);
   button.onclick=()=>selectDirectCardOffer(offer,wrapper,button);
   cardShelf.append(wrapper);
  }
  const cardSlots=voucherShopSlots(value(current.observed.outOfScope)?.vouchers??[]);
  for(let i=snapshot.jokers.length+(snapshot.others?.length??0);i<cardSlots;i++)cardShelf.append(tile('joker'));
  const shopRecord=current.schemaVersion==='0.2'?value(current.observed.shop):undefined;
  const voucherTagSlots=(shopRecord?.pricingTags??[]).filter(id=>id==='tag_voucher').length;
  const totalVoucherSlots=Math.max(1+voucherTagSlots,snapshot.vouchers.length);
  for(const offer of snapshot.vouchers)voucherShelf.append(tile('voucher',offer));
  for(let i=snapshot.vouchers.length;i<totalVoucherSlots;i++)voucherShelf.append(tile('voucher',undefined,i>=1));
  for(const offer of snapshot.packs)packShelf.append(tile('pack',offer));for(let i=snapshot.packs.length;i<2;i++)packShelf.append(tile('pack'));
  const voucherAnte=shopVoucherAnte(current);
  voucherCaption.textContent=voucherAnte?t('shop.voucherCaptionAnte',{ante:voucherAnte}):t('shop.voucherCaption');
 }
 onLocaleChange(()=>{
  section.setAttribute('aria-label',t('shop.aria'));
  next.textContent=t('shop.nextRound');
  rerollLabel.textContent=t('shop.reroll');
  cards.setAttribute('aria-label',t('shop.directCardsAria'));
  voucher.setAttribute('aria-label',t('shop.vouchersAria'));
  packs.setAttribute('aria-label',t('shop.packsAria'));
  rendered='';
  if(state)refresh(state,writable,false);
 });
 return {refresh,cancelAdvice,paintAdvice,closeExtraOffer,focus:()=>next.focus({preventScroll:true}),advice:()=>advice};
}

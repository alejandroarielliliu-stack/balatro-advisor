import {t} from '../i18n/index.js';
import {editionDisplayName,enhancementChoiceLabel} from '../i18n/entities.js';
import {standardDeck} from '../catalog/initial.js';
import type {Card} from '../catalog/initial.js';
import {editionChoices,enhancementChoices,renderBalatroDeckGrid,resizeBlindDeckStage} from './blind-deck-view.js';

interface ShopPlayingCardPickerOptions {
 existing?:Card;
 canModify:boolean;
 canWrite():boolean;
 choose(card:Card):string|null;
 restoreFocus():void;
}

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{
 const node=document.createElement(tag);
 node.textContent=text;
 node.className=className;
 return node;
};

export function openShopPlayingCardPicker(options:ShopPlayingCardPickerOptions):void {
 if(document.getElementById('shop-playing-card-picker'))return;

 const dialog=el('dialog','','blind-deck-dialog');
 dialog.id='shop-playing-card-picker';
 dialog.setAttribute('aria-labelledby','shop-playing-card-title');
 const stage=el('div','','blind-deck-stage');
 const panel=el('div','','blind-deck-panel');
 const heading=el('header','','blind-deck-top');
 const pointer=el('span','','blind-deck-pointer');
 pointer.setAttribute('aria-hidden','true');
 const tab=el('div','','blind-deck-tab');
 const title=el('h1',t('shop.playingCardTitle'));
 title.id='shop-playing-card-title';
 tab.append(title);heading.append(pointer,tab);

 const main=el('div','','blind-deck-main shop-playing-card-main');
 const fields=el('aside','','blind-deck-editor-fields shop-playing-card-fields');
 const field=(id:string,label:string,choices:ReadonlyArray<readonly [string,string]>,initial:string)=>{
  const wrap=el('label',label);
  const control=el('select');
  control.id=id;
  for(const [value,text] of choices)control.append(new Option(text,value));
  control.value=initial;
  control.disabled=!options.canWrite();
  wrap.append(control);fields.append(wrap);
  return control;
 };
 const enhancement=field('shop-playing-card-enhancement',t('shop.playingCardEnhancement'),enhancementChoices.map(([v])=>[v,enhancementChoiceLabel(v)] as const),options.existing?.enhancement??'none');
 const edition=field('shop-playing-card-edition',t('shop.playingCardEdition'),editionChoices.map(([v])=>[v,editionDisplayName(v)] as const),options.existing?.edition??'base');

 const cancel=el('button',t('common.back'),'blind-deck-close');
 cancel.type='button';
 cancel.onclick=()=>dialog.close();
 const save=el('button',t('shop.playingCardSave'),'blind-deck-close blind-deck-pick-submit');
 save.id='shop-playing-card-save';
 save.type='button';save.dataset.write='';
 const error=el('p','','blind-deck-error shop-playing-card-error');
 error.setAttribute('role','alert');

 const candidates=standardDeck();
 const existing=options.existing;
 let selected=existing?candidates.find(card=>card.rank===existing.rank&&card.suit===existing.suit):undefined;
 let grid:HTMLElement|undefined;
 function register(){
  if(!selected)return;
  if(!options.canWrite()){
   error.textContent=t('common.readOnlyTab');
   return;
  }
  const problem=options.choose({
   ...selected,
   instanceId:existing?.instanceId??'card-'+crypto.randomUUID(),
   enhancement:options.canModify?enhancement.value:'none',
   edition:options.canModify?edition.value:'base',
  });
  if(problem)error.textContent=problem;
  else dialog.close();
 }
 function draw(){
  const pickedId=selected?.instanceId;
  const next=renderBalatroDeckGrid(candidates.map(card=>card.instanceId===pickedId&&options.canModify
   ?{...card,enhancement:enhancement.value,edition:edition.value}:card),(button,card)=>{
   const id=card.instanceId;
   button.dataset.shopPlayingCard=id;
   button.disabled=!options.canWrite();
   button.setAttribute('aria-pressed',String(id===pickedId));
   button.onclick=()=>{
    selected=card;
    error.textContent='';
    if(!options.canModify){register();return;}
    draw();
    grid?.querySelector<HTMLElement>(`[data-shop-playing-card="${id}"]`)?.focus({preventScroll:true});
   };
  });
  if(grid)grid.replaceWith(next);else main.append(next);
  grid=next;
  save.dataset.localDisabled=String(!selected);
  save.disabled=!selected||!options.canWrite();
 }
 for(const field of [enhancement,edition])field.onchange=()=>{
  error.textContent='';
  draw();
 };
 save.onclick=register;

 if(options.canModify){
  panel.dataset.mode='select';
  main.append(fields);
 }else main.classList.add('shop-playing-card-base');
 draw();
 panel.append(heading,error,main,cancel);
 if(options.canModify)panel.append(save);
 stage.append(panel);dialog.append(stage);

 const initialHash=location.hash;
 const onRoute=()=>{if(location.hash!==initialHash)dialog.close();};
 const resize=()=>resizeBlindDeckStage(stage);
 dialog.addEventListener('click',event=>{if(event.target===dialog||event.target===stage)dialog.close();});
 window.addEventListener('hashchange',onRoute);
 window.addEventListener('resize',resize);
 dialog.addEventListener('close',()=>{
  window.removeEventListener('hashchange',onRoute);
  window.removeEventListener('resize',resize);
  dialog.remove();
  if(location.hash===initialHash)options.restoreFocus();
 },{once:true});
 (document.getElementById('app-shell')??document.body).append(dialog);
 resize();dialog.showModal();
 (grid?.querySelector<HTMLElement>('[aria-pressed="true"]:enabled')
  ??grid?.querySelector<HTMLElement>('[data-shop-playing-card]:enabled')
  ??cancel).focus({preventScroll:true});
}

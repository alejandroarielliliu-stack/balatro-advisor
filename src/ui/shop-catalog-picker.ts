import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {COLLECTION_BOOSTERS,COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAROT,COLLECTION_VOUCHERS} from './collection-data.js';
import {collectionCategoryButton,collectionOfferGallery,resizeCollectionStage} from './collection.js';

type Kind='voucher'|'pack';

// The shelf stores pack family and size. Each offer type uses its matching
// illustration from the full collection, which can show alternate wrappers.
const packs=COLLECTION_BOOSTERS.flatMap(entry=>{
 const pack=BOOSTER_CATALOG.find(definition=>definition.x===entry.art.x&&definition.y===entry.art.y);
 return pack?[{...entry,id:pack.id}]:[];
});

interface ShopCatalogPickerOptions {
 kind:Kind;
 selected?:string;
 canWrite():boolean;
 choose(catalogId:string):string|null;
 restoreFocus():void;
}

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{
 const e=document.createElement(tag);e.textContent=text;e.className=className;return e;
};

export function openShopCatalogPicker(options:ShopCatalogPickerOptions):()=>void {
 const {selected,kind}=options,entries=kind==='voucher'?COLLECTION_VOUCHERS:packs;
 const label=kind==='voucher'?'Vales de la tienda':'Sobres de la tienda';
 const dialog=el('dialog','','collection-overlay'),error=el('p','','game-shop-editor-error shop-modifier-error');
 dialog.id='shop-catalog-picker';dialog.setAttribute('aria-label',label);
 error.id='game-shop-editor-error';error.setAttribute('role','alert');
 const stage=el('div','','collection-stage'),initialHash=location.hash;
 const panel=el('section','','collection-panel');panel.setAttribute('aria-label',label);
 const gallery=collectionOfferGallery(panel,kind,entries,entry=>{
  const problem=options.canWrite()?options.choose(entry.id):'Esta tienda está en modo lectura.';
  if(problem)error.textContent=problem;else dialog.close();
 },'shop-catalog',selected);
 const back=el('button','Volver','collection-back');
 back.id='shop-catalog-back';back.type='button';back.onclick=()=>dialog.close();
 panel.append(gallery.well,gallery.pagination,back,error);stage.append(panel);dialog.append(stage);
 const sync=()=>{
  if(!dialog.open)return;
  for(const control of gallery.well.querySelectorAll<HTMLButtonElement>('[data-collection-item]'))control.disabled=!options.canWrite();
 };
 const resize=()=>resizeCollectionStage(stage);
 const observer=new ResizeObserver(resize),viewport=document.getElementById('app-viewport');if(viewport)observer.observe(viewport);
 const route=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',route);
 dialog.addEventListener('click',event=>{
  if(event.target===dialog||event.target===stage)dialog.close();
 });
 dialog.addEventListener('close',()=>{
  observer.disconnect();window.removeEventListener('hashchange',route);dialog.remove();
  if(location.hash===initialHash)options.restoreFocus();
 });
 (document.getElementById('app-shell')??document.body).append(dialog);dialog.showModal();resize();sync();gallery.focus();
 return sync;
}

const directCatalog={
 tarot:{label:'Arcanas',entries:COLLECTION_TAROT},
 planet:{label:'Planetas',entries:COLLECTION_PLANETS},
 spectral:{label:'Espectrales',entries:COLLECTION_SPECTRAL.filter(entry=>entry.id!=='c_soul'&&entry.id!=='c_black_hole')},
};
interface DirectShopPickerOptions {
 canWrite():boolean;
 playingCards:boolean;
 spectral:boolean;
 openJokers():void;
 openPlayingCards():void;
 choose(kind:keyof typeof directCatalog,catalogId:string):string|null;
 restoreFocus():void;
}

export function openDirectShopPicker(options:DirectShopPickerOptions):void{
 if(document.getElementById('shop-direct-picker'))return;
 const dialog=el('dialog','','collection-overlay'),stage=el('div','','collection-stage'),panel=el('section','','collection-panel');
 dialog.id='shop-direct-picker';dialog.setAttribute('closedby','any');stage.append(panel);dialog.append(stage);
 const initialHash=location.hash,resize=()=>resizeCollectionStage(stage);
 const observer=new ResizeObserver(resize),viewport=document.getElementById('app-viewport');
 if(viewport)observer.observe(viewport);
 const route=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',route);
 const back=el('button','Volver','collection-back');back.id='shop-direct-back';back.type='button';
 let selected:keyof typeof directCatalog|undefined,opensNext=false;
 function home(){
  selected=undefined;
  const label='Carta visible en la tienda';
  panel.dataset.category='direct';dialog.setAttribute('aria-label',label);
  const heading=el('h2',label,'shop-direct-heading'),categories=el('div','','shop-direct-categories');
  const launch=(target:()=>void)=>{if(!options.canWrite())return;opensNext=true;dialog.close();target();};
  categories.append(collectionCategoryButton('joker','Jokers',()=>launch(options.openJokers)));
  for(const kind of ['tarot','planet','spectral'] as const){
   if(kind==='spectral'&&!options.spectral)continue;
   categories.append(collectionCategoryButton(kind,directCatalog[kind].label,()=>gallery(kind)));
  }
  const cards=collectionCategoryButton('playing_card','Cartas de la baraja',()=>launch(options.openPlayingCards));
  cards.disabled=!options.playingCards;
  if(!options.playingCards)cards.append(el('small','Requiere Truco de magia'));
  categories.append(cards);panel.replaceChildren(heading,categories,back);
  categories.querySelector('button')?.focus({preventScroll:true});
 }
 function gallery(kind:keyof typeof directCatalog){
  if(!options.canWrite())return;
  selected=kind;
  const {label,entries}=directCatalog[kind],error=el('p','','shop-direct-error');error.setAttribute('role','alert');
  dialog.setAttribute('aria-label',label+' de la tienda');
  const grid=collectionOfferGallery(panel,kind,entries,entry=>{
   const problem=options.canWrite()?options.choose(kind,entry.id):'Esta tienda está en modo lectura.';
   if(problem)error.textContent=problem;else dialog.close();
  },'shop-direct');
  panel.replaceChildren(grid.well,grid.pagination,back,error);
  grid.focus();
 }
 back.onclick=()=>{if(selected)home();else dialog.close();};
 dialog.addEventListener('cancel',event=>{if(selected){event.preventDefault();home();}});
 dialog.addEventListener('click',event=>{if(event.target===dialog||event.target===stage)dialog.close();});
 dialog.addEventListener('close',()=>{
  observer.disconnect();window.removeEventListener('hashchange',route);dialog.remove();
  if(!opensNext&&location.hash===initialHash)options.restoreFocus();
 },{once:true});
 (document.getElementById('app-shell')??document.body).append(dialog);home();dialog.showModal();resize();
 panel.querySelector('button')?.focus({preventScroll:true});
}

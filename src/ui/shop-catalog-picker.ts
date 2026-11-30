import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {COLLECTION_BOOSTERS,COLLECTION_VOUCHERS} from './collection-data.js';
import {collectionOfferGallery,resizeCollectionStage} from './collection.js';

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

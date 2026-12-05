import {filterCollection,normalizeSearch,rarityNames} from '../catalog/collection.js';
import type {JokerReference} from '../catalog/collection.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {jokerArt} from './collection.js';

const engineIds=new Map(Object.entries(ALL_JOKER_FACTS).map(([id,joker])=>[joker.artId,id]));
export const jokerPickerCatalogId=(joker:JokerReference)=>engineIds.get(joker.id)??joker.engineId??joker.id;

interface GalleryOptions {
 prefix:string;
 title:string;
 titleId?:string;
 close:HTMLButtonElement;
 cardData:'shopJoker'|'addJokerId';
 choose(joker:JokerReference):void;
}

/** Shared searchable, paginated Joker catalogue. Each caller decides what selecting records. */
export function createJokerPickerGallery(options:GalleryOptions){
 const heading=document.createElement('div');heading.className='shop-joker-heading';
 const title=document.createElement('h2');title.textContent=options.title;
 if(options.titleId)title.id=options.titleId;
 const search=document.createElement('input');search.id=options.prefix+'-search';search.type='search';search.placeholder='Nombre o efecto';
 search.setAttribute('aria-label','Buscar comodín por nombre o efecto');
 const filters=document.createElement('div');filters.className='shop-joker-filters';filters.setAttribute('role','group');
 filters.setAttribute('aria-label','Rareza de los comodines');
 const buttons=new Map<string,HTMLButtonElement>();
 const grid=document.createElement('div');grid.id=options.prefix+'-grid';grid.className='shop-joker-grid';grid.setAttribute('aria-label','Comodines de la colección');
 const pagination=document.createElement('div');pagination.className='shop-joker-pagination';
 const previous=makeButton('‹','shop-joker-arrow',()=>{page--;draw();});
 const next=makeButton('›','shop-joker-arrow',()=>{page++;draw();});
 const pageLabel=document.createElement('span');pageLabel.className='shop-joker-page';pageLabel.setAttribute('role','status');
 previous.id=options.prefix+'-prev';next.id=options.prefix+'-next';pageLabel.id=options.prefix+'-page';
 previous.setAttribute('aria-label','Página anterior');next.setAttribute('aria-label','Página siguiente');
 pagination.append(previous,pageLabel,next);

 let jokers:readonly JokerReference[]=[];
 let page=0,rarity='';
 let selected:string|undefined;
 let emptyText='Cargando comodines…';
 for(const [value,name] of [['','Todos'] as const,...Object.entries(rarityNames)]){
  const filter=makeButton(value?name.charAt(0):name,'shop-joker-rarity-filter',()=>{
   if(rarity===value)return;
   rarity=value;page=0;draw();
  });
  filter.dataset.rarity=value;filter.setAttribute('aria-label',name);filter.title=name;
  buttons.set(value,filter);filters.append(filter);
 }
 heading.append(title,search,filters,options.close);

 function makeButton(text:string,className:string,onClick:()=>void){
  const button=document.createElement('button');
  button.type='button';button.textContent=text;button.className=className;button.onclick=onClick;
  return button;
 }
 function markSelection(){
  for(const card of grid.querySelectorAll<HTMLButtonElement>('button')){
   if(options.cardData==='addJokerId')card.setAttribute('aria-pressed',String(card.dataset[options.cardData]===selected));
  }
 }
 function draw(){
  for(const [value,filter] of buttons)filter.setAttribute('aria-pressed',String(rarity===value));
  const term=normalizeSearch(search.value).trim();
  const matching=filterCollection(jokers,'',rarity).filter(joker=>{
   if(!term)return true;
   const fields=[joker.id,jokerPickerCatalogId(joker),joker.names.es,joker.names.en,joker.localization.es.description,joker.localization.en.description];
   return normalizeSearch(fields.join(' ')).includes(term);
  });
  const size=15,pages=Math.max(1,Math.ceil(matching.length/size));
  page=(page+pages)%pages;grid.replaceChildren();pageLabel.textContent=`Página ${page+1}/${pages}`;
  previous.disabled=next.disabled=pages===1;
  for(const joker of matching.slice(page*size,(page+1)*size)){
   const card=makeButton('','shop-joker-card',()=>options.choose(joker));
   card.dataset[options.cardData]=jokerPickerCatalogId(joker);card.dataset.rarity=String(joker.rarity);
   card.setAttribute('aria-label',joker.names.es+' · '+joker.names.en);card.title=joker.names.es;
   card.append(jokerArt(joker.id,joker.names.es));grid.append(card);
  }
  if(!matching.length){
   const message=document.createElement('p');message.className='shop-joker-empty';message.textContent=emptyText;grid.append(message);
  }
  markSelection();
 }
 search.oninput=()=>{page=0;draw();};draw();
 return {heading,search,grid,pagination,
  setJokers(entries:readonly JokerReference[]){jokers=entries;emptyText='Sin coincidencias.';page=0;draw();},
  showLoadError(){emptyText='No se pudo cargar la colección.';draw();},
  select(id:string){selected=id;markSelection();},
 };
}

import {t} from '../i18n/index.js';
import {collectionEntryDescription,collectionEntryName} from '../i18n/entities.js';
import {collectionArt,COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAROT} from './collection-data.js';
import type {CollectionEntry} from './collection-data.js';
import {setBalatroEntityText} from './balatro-text.js';

export type PackCardFamily='arcana'|'celestial'|'spectral';

const arcanaEntries:readonly CollectionEntry[]=[
 ...COLLECTION_TAROT,
 ...COLLECTION_SPECTRAL.filter(entry=>entry.id==='c_soul'),
];
const celestialEntries:readonly CollectionEntry[]=[
 ...COLLECTION_PLANETS,
 ...COLLECTION_SPECTRAL.filter(entry=>entry.id==='c_black_hole'),
];

const familyConfig:Readonly<Record<PackCardFamily,{
 category:'tarot'|'planet'|'spectral';
 title:string;
 pageSize:number;
 entries:readonly CollectionEntry[];
}>>={
 arcana:{category:'tarot',title:'Cartas arcanas',pageSize:11,entries:arcanaEntries},
 celestial:{category:'planet',title:'Cartas de planeta',pageSize:12,entries:celestialEntries},
 spectral:{category:'spectral',title:'Cartas espectrales',pageSize:9,entries:COLLECTION_SPECTRAL},
};

export interface PackCardPickerOptions {
 family:PackCardFamily;
 slotNumber:number;
 selected?:string|undefined;
 usedIds?:ReadonlySet<string>|undefined;
 canWrite():boolean;
 choose(catalogId:string):string|null|void;
 restoreFocus():void;
 afterChoose?():void;
}

const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{
 const node=document.createElement(tag);
 node.textContent=text;
 node.className=className;
 return node;
};

/** Opens Balatro's visual card collection gallery to fill an open booster pack slot. */
export function openPackCardPicker(options:PackCardPickerOptions):void {
 if(document.getElementById('pack-card-picker'))return;
 const config=familyConfig[options.family];
 const {entries,pageSize,category}=config;
 const familyTitle=t(`pack.cardPicker.${options.family}` as Parameters<typeof t>[0]);
 const label=t('pack.cardPicker.header',{title:familyTitle,slot:options.slotNumber});

 const dialog=el('dialog','','collection-overlay pack-card-picker');
 dialog.id='pack-card-picker';
 dialog.setAttribute('closedby','any');
 dialog.setAttribute('aria-label',label);

 const stage=el('div','','collection-stage');
 const panel=el('section','','collection-panel');
 panel.dataset.category=category;
 panel.setAttribute('aria-label',label);

 const header=el('header','','pack-card-picker-header');
 const badge=el('span',label,'pack-card-picker-tab');
 header.append(badge);

 const well=el('div','','collection-well');
 const grid=el('div','','collection-grid');
 grid.id='pack-card-grid';
 grid.dataset.category=category;
 well.append(grid);

 const pagination=el('div','','collection-pagination');
 const prev=el('button','‹','collection-arrow');
 const next=el('button','›','collection-arrow');
 const pageLabel=el('span','','collection-page');
 prev.type=next.type='button';
 prev.id='pack-card-prev';
 next.id='pack-card-next';
 prev.setAttribute('aria-label',t('common.prevPage'));
 next.setAttribute('aria-label',t('common.nextPage'));
 pageLabel.id='pack-card-page';
 pageLabel.setAttribute('role','status');
 pagination.append(prev,pageLabel,next);

 const back=el('button',t('common.back'),'collection-back');
 back.id='pack-card-back';
 back.type='button';
 back.onclick=()=>dialog.close();
 const error=el('p','','pack-card-picker-error');
 error.setAttribute('role','alert');
 error.hidden=true;

 const note=el('div','','collection-note pack-card-picker-note');
 const noteName=el('strong',t('pack.cardPicker.hoverHint'));
 const noteDesc=el('span','');
 note.append(noteName,noteDesc,error);

 const showNote=(entry:CollectionEntry|undefined)=>{
  if(!entry){
   noteName.textContent=t('pack.cardPicker.chooseSlot',{slot:options.slotNumber});
   noteDesc.textContent='';
   return;
  }
  noteName.textContent=collectionEntryName(entry);
  setBalatroEntityText(noteDesc,entry.id,collectionEntryDescription(entry),{inline:true,surface:'dark'});
 };

 const pages=Math.max(1,Math.ceil(entries.length/pageSize));
 const selectedIndex=options.selected?entries.findIndex(entry=>entry.id===options.selected):-1;
 let page=selectedIndex>=0?Math.floor(selectedIndex/pageSize):0;
 let choseCard=false;
 showNote(selectedIndex>=0?entries[selectedIndex]:entries[0]);

 function draw(){
  grid.replaceChildren();
  panel.dataset.collectionPage=String(page+1);
  panel.dataset.collectionPages=String(pages);
  pageLabel.textContent=t('common.page',{page:page+1,pages});
  pagination.hidden=pages<=1;

  for(const entry of entries.slice(page*pageSize,(page+1)*pageSize)){
   const card=el('button','','collection-item collection-card');
   const portrait=el('span','','collection-item-art');
   const name=collectionEntryName(entry);
   const desc=collectionEntryDescription(entry);
   card.type='button';
   card.dataset.collectionItem=entry.id;
   card.dataset.packCardChoice=entry.id;
   card.setAttribute('aria-label',`${name} · ${desc}`);
   card.title=`${name} — ${desc}`;
   card.disabled=!options.canWrite();

   const isCurrent=entry.id===options.selected;
   card.setAttribute('aria-pressed',String(isCurrent));
   if(isCurrent)card.setAttribute('aria-current','true');
   if(!isCurrent&&options.usedIds?.has(entry.id))card.dataset.usedElsewhere='true';

   portrait.append(collectionArt(entry,name));
   card.append(portrait);

   card.onmouseenter=()=>showNote(entry);
   card.onfocus=()=>showNote(entry);
   card.onclick=()=>{
    if(!options.canWrite())return;
    const problem=options.choose(entry.id);
    if(problem){error.textContent=problem;error.hidden=false;return;}
    choseCard=true;
    dialog.close();
   };
   grid.append(card);
  }
 }

 prev.onclick=()=>{page=(page+pages-1)%pages;draw();};
 next.onclick=()=>{page=(page+1)%pages;draw();};
 draw();

 panel.append(header,well,pagination,back);
 stage.append(panel,note);
 dialog.append(stage);

 const initialHash=location.hash;

 const resize=()=>{
  const frame=document.getElementById('app-viewport');
  if(!frame)return;
  const w=frame.clientWidth,h=frame.clientHeight;
  const compact=w<960||h<540||matchMedia('(pointer: coarse)').matches;
  const scale=compact?Math.min((w-16)/740,(h-12)/596):Math.min(w/1280,h/600);
  stage.style.setProperty('--collection-scale',String(scale));
 };
 const viewport=document.getElementById('app-viewport');
 const observer=typeof ResizeObserver!=='undefined'&&viewport?new ResizeObserver(resize):null;
 observer?.observe(viewport!);
 window.addEventListener('resize',resize);

 const onRoute=()=>{if(location.hash!==initialHash)dialog.close();};
 window.addEventListener('hashchange',onRoute);

 dialog.addEventListener('click',event=>{
  if(event.target===dialog||event.target===stage)dialog.close();
 });

 dialog.addEventListener('close',()=>{
  observer?.disconnect();
  window.removeEventListener('resize',resize);
  window.removeEventListener('hashchange',onRoute);
  dialog.remove();
  if(location.hash!==initialHash)return;
  if(choseCard)options.afterChoose?.();else options.restoreFocus();
 },{once:true});

 (document.getElementById('app-shell')??document.body).append(dialog);
 dialog.showModal();
 resize();
 (grid.querySelector<HTMLElement>('[aria-current="true"]')
  ??grid.querySelector<HTMLElement>('button:not(:disabled)')
  ??back).focus({preventScroll:true});
}

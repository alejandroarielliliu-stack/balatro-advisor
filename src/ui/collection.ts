import {formatNumber,getLocale,onLocaleChange,t} from '../i18n/index.js';
import {bossDisplayDescription,bossDisplayName,collectionEntryDescription,collectionEntryName,rarityDisplayName} from '../i18n/entities.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {attachSynergies} from './synergies.js';
import {filterCollection,rarityNames} from '../catalog/collection.js';
import type {JokerCollection,JokerReference} from '../catalog/collection.js';
import {BOSS_CATALOG} from '../catalog/bosses.js';
import {implementedBossEffects} from '../catalog/blinds.js';
import {collectionArt,COLLECTION_TAROT,COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_BOOSTERS,COLLECTION_ENHANCEMENTS,COLLECTION_SEALS,COLLECTION_EDITIONS,COLLECTION_DECKS,COLLECTION_VOUCHERS,COLLECTION_TAGS,COLLECTION_BLINDS} from './collection-data.js';
import type {CollectionEntry} from './collection-data.js';
import {setBalatroEntityText,setJokerBalatroText} from './balatro-text.js';
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{const e=document.createElement(tag);e.textContent=text;e.className=className;return e;};
export function jokerArt(id:string,name=''){
 const art=el('span','','joker-art art-'+id);art.setAttribute('role','img');art.setAttribute('aria-label',name||id);return art;
}
export const engineArt:Record<string,string>=Object.fromEntries(Object.entries(ALL_JOKER_FACTS).map(([id,d])=>[id,d.artId]));
let jokerCatalog:Promise<JokerCollection>|undefined;
export function loadJokerCatalog(){
 jokerCatalog??=fetch('./web/assets/jokers/catalog.json').then(async response=>{
  if(!response.ok)throw Error('No se pudo cargar la colección.');
  const data=await response.json() as JokerCollection;
  if(data.schemaVersion!==1||data.jokers.length!==150)throw Error('No se pudo cargar la colección.');
  return data;
 }).catch(error=>{jokerCatalog=undefined;throw error;});
 return jokerCatalog;
}
type Category='joker'|'deck'|'voucher'|'tarot'|'planet'|'spectral'|'enhancement'|'seal'|'edition'|'pack'|'tag'|'blind';
const categoryName=(id:Category)=>t(`collection.cat.${id}` as Parameters<typeof t>[0]);
const catalogues:Record<Exclude<Category,'joker'>,readonly CollectionEntry[]>={deck:COLLECTION_DECKS,voucher:COLLECTION_VOUCHERS,tarot:COLLECTION_TAROT,planet:COLLECTION_PLANETS,spectral:COLLECTION_SPECTRAL,enhancement:COLLECTION_ENHANCEMENTS,seal:COLLECTION_SEALS,edition:COLLECTION_EDITIONS,pack:COLLECTION_BOOSTERS,tag:COLLECTION_TAGS,blind:COLLECTION_BLINDS};
const pageSizes:Partial<Record<Category,number>>={joker:15,voucher:16,tarot:11,spectral:9,deck:1};

export function resizeCollectionStage(stage:HTMLElement){
 const frame=document.getElementById('app-viewport');
 if(frame)stage.style.setProperty('--collection-scale',String(Math.min(frame.clientWidth/1280,frame.clientHeight/600)));
}

function collectionCard(entry:CollectionEntry,select:(card:HTMLButtonElement)=>void){
 const card=el('button','','collection-item collection-card'),portrait=el('span','','collection-item-art');
 const label=collectionEntryName(entry);
 card.type='button';card.dataset.collectionItem=entry.id;card.setAttribute('aria-label',`${entry.name} · ${entry.nameEn}`);card.title=label;
 portrait.append(collectionArt(entry,label));card.append(portrait);card.onclick=()=>select(card);
 return card;
}

/** The same card gallery supports browsing and recording visible offers. */
export function collectionOfferGallery(panel:HTMLElement,kind:'voucher'|'pack'|'tarot'|'planet'|'spectral',entries:readonly CollectionEntry[],select:(entry:CollectionEntry,card:HTMLButtonElement)=>void,prefix='collection',selected?:string){
 panel.dataset.category=kind;
 const well=el('div','','collection-well'),grid=el('div','','collection-grid');grid.id=prefix+'-grid';grid.dataset.category=kind;well.append(grid);
 const pagination=el('div','','collection-pagination'),prev=el('button','‹','collection-arrow'),next=el('button','›','collection-arrow'),label=el('span','','collection-page');
 prev.type=next.type='button';prev.id=prefix+'-prev';next.id=prefix+'-next';label.id=prefix+'-page';label.setAttribute('role','status');
 prev.setAttribute('aria-label',t('common.prevPage'));next.setAttribute('aria-label',t('common.nextPage'));pagination.append(prev,label,next);
 const size=kind==='pack'?8:pageSizes[kind]??Math.max(1,entries.length),pages=Math.max(1,Math.ceil(entries.length/size));
 let page=Math.max(0,Math.floor(entries.findIndex(entry=>entry.id===selected)/size));
 function draw(){
  grid.replaceChildren();panel.dataset.collectionPage=String(page+1);panel.dataset.collectionPages=String(pages);label.textContent=t('common.page',{page:page+1,pages});pagination.hidden=pages<=1;
  for(const entry of entries.slice(page*size,(page+1)*size)){
   const card=collectionCard(entry,card=>select(entry,card));
   if(selected!==undefined)card.setAttribute('aria-current',String(entry.id===selected));
   grid.append(card);
  }
 }
 prev.onclick=()=>{page=(page+pages-1)%pages;draw();};next.onclick=()=>{page=(page+1)%pages;draw();};draw();
 return {well,pagination,focus:()=> (grid.querySelector<HTMLElement>('[aria-current="true"]')??grid.querySelector<HTMLElement>('button'))?.focus({preventScroll:true})};
}
export function collectionCategoryButton(id:string,label:string,select:()=>void){
 const button=el('button','','collection-category tone-'+id);
 button.type='button';button.dataset.collectionCategory=id;button.onclick=select;
 button.append(el('span',label,'collection-category-name'));return button;
}
/** Read-only reference browser. Categories/pages are local UI state, never run data. */
export function mountCollection(){
 const host=document.getElementById('collection-view') as HTMLDialogElement;
 const stage=el('div','','collection-stage'),panel=el('section','','collection-panel'),note=el('p','','collection-note');panel.tabIndex=-1;stage.append(panel,note);
 const jokerDialog=el('dialog','','joker-detail collection-detail');jokerDialog.id='joker-detail';
 const itemDialog=el('dialog','','collection-detail');itemDialog.id='collection-detail';
 const bossDialog=el('dialog','','collection-detail boss-catalogue-dialog');bossDialog.id='boss-catalogue-detail';
 host.className='collection-overlay';host.setAttribute('aria-label','Colección');host.replaceChildren(stage,jokerDialog,itemDialog,bossDialog);
 let data:JokerCollection|null=null,category:Category|null=null,page=0,returnCategory:Category='joker',returnRoute='menu';
 let detailTrigger:HTMLElement|null=null,overlayTrigger:HTMLElement|null=null,overlayOnClose:(()=>void)|null=null,overlayInitialHash='';
 for(const dialog of [jokerDialog,itemDialog,bossDialog])dialog.addEventListener('close',()=>{if(host.open&&detailTrigger?.isConnected)detailTrigger.focus({preventScroll:true});});
 const resize=()=>resizeCollectionStage(stage);
 window.addEventListener('resize',resize);if(typeof ResizeObserver!=='undefined')new ResizeObserver(resize).observe(document.getElementById('app-viewport')!);
 const button=(text:string,className:string,action:()=>void)=>{const b=el('button',text,className);b.type='button';b.onclick=action;return b;};
 const finishDetail=(dialog:HTMLDialogElement,title:string,art:HTMLElement,info:HTMLElement,trigger:HTMLElement)=>{
  detailTrigger=trigger;const close=button(t('common.back'),'collection-detail-back',()=>dialog.close()),heading=el('div','','section-title');const h=el('h2',title);h.id=dialog.id+'-title';heading.append(h,close);dialog.setAttribute('aria-labelledby',h.id);
  const body=el('div','','joker-detail-body');body.append(art,info);dialog.replaceChildren(heading,body);dialog.showModal();close.focus({preventScroll:true});
 };
 const showJoker=(j:JokerReference,trigger:HTMLElement)=>{
  const loc=getLocale(),otherLoc=loc==='en'?'es':'en';
  const info=el('div'),badges=el('div','','toolbar');badges.append(el('span',rarityDisplayName(j.rarity,loc),'tag'),el('span',t('collection.basePrice',{price:j.basePrice}),'tag'));
  const descEl=el('p','','effect-description');setJokerBalatroText(descEl,j,loc,{surface:'dark'});
  info.append(el('p',j.names[otherLoc],'muted'),badges,descEl,el('p',t(j.engineId?'collection.coverageImplemented':'collection.coverageCatalogOnly'),'coverage-status'),el('p',t('collection.quickRatingNote'),'quick-rating-status'));
  const flags=el('dl','','joker-properties');for(const [label,value] of [[t('collection.propBlueprint'),j.compatibility.blueprint],[t('collection.propEternal'),j.compatibility.eternal],[t('collection.propPerishable'),j.compatibility.perishable],[t('collection.propUnlocked'),j.initiallyUnlocked]] as const)flags.append(el('dt',label),el('dd',t(value?'common.yes':'common.no')));info.append(flags);attachSynergies(info,j.id);
  if(!j.initiallyUnlocked){const unlock=el('details');unlock.append(el('summary',t('collection.unlock')));for(const line of j.localization[loc].unlockTemplate)unlock.append(el('p',line.replace(/\{[^}]*\}/g,'').replace(/#\d+#/g,t('collection.unlockConditionPlaceholder'))));unlock.append(el('pre',JSON.stringify(j.unlockCondition,null,2)));info.append(unlock);}
  const otherLang=el('details'),otherDesc=el('p');setJokerBalatroText(otherDesc,j,otherLoc,{surface:'dark'});otherLang.append(el('summary',t('collection.otherLangSummary')),otherDesc);info.append(otherLang);
  const technical=el('details');technical.append(el('summary',t('collection.provenanceSummary')),el('p',t('collection.jokerProvenance')),el('pre',JSON.stringify({id:j.id,config:j.config,poolRestrictions:j.poolRestrictions},null,2)));
  const source=el('a',t('collection.artSourceLink'));source.href='https://github.com/Jofr3/balatro-source/tree/f081d0e41508d9dcc7a01cba5bffcccfbb115af1';source.target='_blank';source.rel='noopener noreferrer';technical.append(source,el('p',t('collection.artCredit')));info.append(technical);finishDetail(jokerDialog,j.names[loc],jokerArt(j.id,j.names[loc]),info,trigger);
 };
 const showItem=(entry:CollectionEntry,trigger:HTMLElement)=>{
  const loc=getLocale(),otherLoc=loc==='en'?'es':'en';
  const boss=BOSS_CATALOG.find(b=>b.id===entry.id||b.artId===entry.id),info=el('div');
  const title=boss?bossDisplayName(boss.id,loc):collectionEntryName(entry,loc);
  const subtitle=boss?bossDisplayName(boss.id,otherLoc):(loc==='en'?entry.name:entry.nameEn);
  const desc=boss?bossDisplayDescription(boss.id,loc):collectionEntryDescription(entry,loc);
  const otherDesc=boss?bossDisplayDescription(boss.id,otherLoc):(loc==='en'?entry.description:entry.descriptionEn);
  const descEl=el('p','','effect-description');
  setBalatroEntityText(descEl,boss?.id??entry.id,desc,{surface:'dark'});
  info.append(el('p',subtitle,'muted'),descEl);if(entry.meta)info.append(el('p',entry.meta));
  if(boss)info.append(el('strong',t('collection.bossTargetReward',{multiplier:boss.multiplier,reward:boss.reward})),el('p',boss.showdown?t('collection.bossShowdown'):t('collection.bossMinAnte',{ante:boss.minAnte})));
  const source=el('details');source.append(el('summary',t('collection.provenanceSummary')),el('p',t('collection.itemProvenance')));
  if(boss)source.append(el('p',t(implementedBossEffects(boss.id)?'collection.bossEffectImplemented':'collection.bossEffectCatalogOnly')));
  if(otherDesc)source.append(el('p',otherDesc));source.append(el('small',t('collection.artCredit')));info.append(source);finishDetail(boss?bossDialog:itemDialog,title,collectionArt(entry,title),info,trigger);
 };
 const backButton=()=>{const b=button(t('common.back'),'collection-back',()=>back());b.id='collection-back';return b;};
 const categoryButton=(id:Category)=>{
  const label=categoryName(id);
  const total=id==='joker'?150:catalogues[id].length,b=collectionCategoryButton(id,label,()=>{
   returnCategory=id;
   if(id==='joker'&&!data){b.disabled=true;b.setAttribute('aria-busy','true');b.querySelector('span')!.textContent=t('common.loading');void load().then(()=>{if(host.open&&b.isConnected)renderCategory(id);}).catch(()=>{}).finally(()=>{b.disabled=false;b.removeAttribute('aria-busy');b.querySelector('span')!.textContent=categoryName(id);});return;}
   renderCategory(id);
  });b.setAttribute('aria-label',t('collection.categoryAria',{name:label,total}));
  if(id!=='enhancement'&&id!=='seal')b.append(el('small',String(total),'collection-category-count'));return b;
 };
 function renderHome(focus=true){
  category=null;page=0;host.setAttribute('aria-label',t('collection.aria'));panel.dataset.category='home';panel.setAttribute('aria-label',t('collection.categoriesAria'));note.hidden=true;
  const home=el('div','','collection-home'),left=el('div','','collection-column'),right=el('div','','collection-column'),consumables=el('div','','collection-consumables');
  left.append(categoryButton('joker'),categoryButton('deck'),categoryButton('voucher'));consumables.append(el('span',t('collection.consumables'),'collection-consumables-label'),categoryButton('tarot'),categoryButton('planet'),categoryButton('spectral'));left.append(consumables);
  for(const id of ['enhancement','seal','edition','pack','tag','blind'] as const)right.append(categoryButton(id));home.append(left,right);panel.replaceChildren(home,backButton());
  if(focus)panel.querySelector<HTMLElement>(`[data-collection-category="${returnCategory}"]`)?.focus({preventScroll:true});
 }
 function back(){
  if(category)renderHome();
  else if(overlayTrigger)host.close();
  else location.hash=returnRoute;
 }
 function renderCategory(id:Category){
  const loc=getLocale(),catLabel=categoryName(id);
  category=id;page=0;panel.dataset.category=id;panel.setAttribute('aria-label',catLabel);host.setAttribute('aria-label',t('collection.aria')+' · '+catLabel);note.hidden=!['enhancement','seal','edition'].includes(id);note.textContent=loc==='en'?'Each card can have one Enhancement, one Edition, and one Seal.':'Cada carta puede tener una mejora, una edición y un sello.';
  if(id==='voucher'||id==='pack'||id==='tarot'||id==='planet'||id==='spectral'){
   const gallery=collectionOfferGallery(panel,id,catalogues[id],showItem);
   panel.replaceChildren(gallery.well,gallery.pagination,backButton());gallery.focus();return;
  }
  const well=el('div','','collection-well'),grid=el('div','','collection-grid');grid.id='collection-grid';well.append(grid);
  const pagination=el('div','','collection-pagination'),prev=button('‹','collection-arrow',()=>turn(-1)),next=button('›','collection-arrow',()=>turn(1)),label=el('span','','collection-page');prev.id='collection-prev';next.id='collection-next';prev.setAttribute('aria-label',id==='deck'?t('setup.arrowPrevDeck'):t('common.prevPage'));next.setAttribute('aria-label',id==='deck'?t('setup.arrowNextDeck'):t('common.nextPage'));label.id='collection-page';label.setAttribute('role','status');pagination.append(prev,label,next);
  let filtered=data?.jokers??[];
  const size=pageSizes[id]??100,total=()=>id==='joker'?filtered.length:catalogues[id as Exclude<Category,'joker'>].length;
  const draw=()=>{
   const pages=Math.max(1,Math.ceil(total()/size));page=((page%pages)+pages)%pages;grid.replaceChildren();panel.dataset.collectionPage=String(page+1);panel.dataset.collectionPages=String(pages);label.textContent=t('common.page',{page:page+1,pages});
   pagination.hidden=id==='deck'||pages<=1;grid.dataset.category=id;
   if(id==='joker'){
    for(const j of filtered.slice(page*size,(page+1)*size)){const b=button('','collection-item collection-card',()=>showJoker(j,b));const jName=j.names[getLocale()];b.dataset.collectionItem=j.id;b.dataset.joker=j.id;b.dataset.rarity=String(j.rarity);b.setAttribute('aria-label',`${j.names.es} · ${j.names.en}`);b.title=jName;const art=el('span','','collection-item-art');art.append(jokerArt(j.id,jName));b.append(art);grid.append(b);}
    if(!filtered.length)grid.append(el('p',t('common.noMatches'),'empty'));
   }else if(id==='deck'){
    const entry=COLLECTION_DECKS[page]!;const content=el('div','','collection-deck-content'),copy=el('div','','collection-deck-copy'),dots=el('div','','collection-deck-dots');content.dataset.collectionItem=entry.id;const deckName=collectionEntryName(entry),deckDesc=el('p');setBalatroEntityText(deckDesc,entry.id,collectionEntryDescription(entry),{surface:'dark'});copy.append(el('h2',deckName),deckDesc);content.append(collectionArt(entry,deckName),copy);grid.append(content);for(const [i,deck] of COLLECTION_DECKS.entries()){const dot=el('span');dot.setAttribute('aria-label',collectionEntryName(deck));if(i===page)dot.setAttribute('aria-current','true');dots.append(dot);}panel.querySelector('.collection-deck-dots')?.remove();panel.append(dots);
   }else{
    for(const entry of catalogues[id].slice(page*size,(page+1)*size)){const b=collectionCard(entry,card=>showItem(entry,card));
     if(id==='blind'){const boss=BOSS_CATALOG.find(item=>item.id===entry.id||item.artId===entry.id);if(boss){b.dataset.bossCatalogId=boss.id;b.classList.add('boss-catalogue-card');}}
     grid.append(b);
    }
   }
  };
  function turn(delta:number){page+=delta;draw();}
  panel.replaceChildren(well,pagination,backButton());
  if(id==='deck'){well.className='collection-deck-carousel';well.replaceChildren(prev,grid,next);}
  if(id==='joker'){
   const filters=el('details','','collection-filters');filters.id='collection-filters';filters.append(el('summary',t('common.search')));
   const tools=el('div','','collection-filter-controls'),searchLabel=el('label',t('collection.searchLabel')),search=el('input');search.id='joker-search';search.type='search';search.placeholder=t('collection.searchPlaceholder');searchLabel.append(search);
   const rarityLabel=el('label',t('collection.rarityLabel')),rarity=el('select');rarity.id='joker-rarity';for(const [value,text] of [['',t('common.all')],...Object.keys(rarityNames).map(k=>[k,rarityDisplayName(Number(k))] as const)]){const option=el('option',text);option.value=value!;rarity.append(option);}rarityLabel.append(rarity);
   const supportLabel=el('label',t('collection.supportLabel')),support=el('select');support.id='joker-support';for(const [value,text] of [['',t('collection.supportAll')],['implemented',t('collection.supportImplemented')],['catalog-only',t('collection.supportCatalog')]]){const option=el('option',text);option.value=value!;support.append(option);}supportLabel.append(support);
   const count=el('span','','collection-filter-count');count.id='collection-count';count.setAttribute('role','status');count.textContent='150 / 150';tools.append(searchLabel,rarityLabel,supportLabel,count,el('small',loc==='en'?'Reference collection · no fit score.':'Colección de referencia · sin puntuación de encaje.'));
   const synergies=el('div');attachSynergies(synergies);tools.append(synergies);filters.append(tools);panel.append(filters);
   const filter=()=>{filtered=filterCollection(data?.jokers??[],search.value,rarity.value,support.value);count.textContent=`${filtered.length} / 150`;page=0;draw();};search.oninput=filter;rarity.onchange=filter;support.onchange=filter;
  }
  if(id==='blind'){
   const table=el('table','','collection-blind-table');table.setAttribute('aria-label',loc==='en'?'Blind base score by Ante':'Base de las ciegas por ante');const header=el('tr');header.append(el('th','ANTE'),el('th','BASE'));const head=el('thead'),body=el('tbody');head.append(header);
   // Rounded reference values shown in the collection; no extension to run rules.
   for(const [i,base] of [300,800,2000,5000,11000,20000,35000,50000,110000,560000,7200000,300000000,47000000000].entries()){const row=el('tr');row.append(el('td',String(i+1)),el('td',formatNumber(base)));body.append(row);}
   for(const [offset,raw] of (loc==='en'?['2.900e13','7.700e16','8.600e20']:['2,900e13','7,700e16','8,600e20']).entries()){const row=el('tr');row.append(el('td',String(14+offset)),el('td',raw));body.append(row);}table.append(head,body);well.prepend(table);
  }
  draw();panel.querySelector<HTMLElement>('[data-collection-item] button,button.collection-item')?.focus({preventScroll:true});
  if(id==='deck')prev.focus({preventScroll:true});
 }
 const load=async()=>{data??=await loadJokerCatalog();};
 const open=()=>{
  host.hidden=false;resize();if(!host.open){renderHome(false);host.showModal();panel.querySelector<HTMLElement>('[data-collection-category]')?.focus({preventScroll:true});}
  void load().then(()=>{if(host.open&&category==='joker'&&!panel.querySelector('[data-joker]'))renderCategory('joker');else if(host.open&&panel.querySelector(':scope > .error'))renderHome();}).catch(()=>{if(!host.open)return;category=null;panel.dataset.category='home';const retry=button('Reintentar','collection-category',open);panel.replaceChildren(el('p','No se pudo cargar la colección.','error'),retry,backButton());retry.focus();});
 };
 const sync=()=>{
  if(location.hash==='#collection'){overlayTrigger=null;overlayOnClose=null;overlayInitialHash='';open();return;}
  if(location.hash==='#blind'||location.hash==='#pack')returnRoute=location.hash.slice(1);
  else if(location.hash==='#menu'||location.hash==='#setup')returnRoute='menu';
  for(const dialog of [jokerDialog,itemDialog,bossDialog])if(dialog.open)dialog.close();
  if(host.open)host.close();
 };
 host.addEventListener('cancel',event=>{event.preventDefault();back();});
 host.addEventListener('close',()=>{
  if(overlayTrigger||overlayOnClose){
   const trigger=overlayTrigger,onClose=overlayOnClose,expectedHash=overlayInitialHash;
   overlayTrigger=null;overlayOnClose=null;overlayInitialHash='';
   if(onClose&&location.hash===expectedHash){onClose();return;}
   if(trigger?.isConnected&&!trigger.closest('[hidden]'))trigger.focus({preventScroll:true});
   return;
  }
  if(location.hash==='#collection')location.hash=returnRoute;
  else if(location.hash==='#menu')document.getElementById('menu-collection')?.focus({preventScroll:true});
  else if(location.hash==='#blind'||location.hash==='#pack')(document.getElementById('blind-options')??document.getElementById('blind-screen'))?.focus({preventScroll:true});
 });
 window.addEventListener('hashchange',sync);
 onLocaleChange(()=>{
  if(!host.open)return;
  if(category)renderCategory(category);
  else renderHome(false);
 });
 sync();
 return (trigger:HTMLElement,onClose?:()=>void)=>{
  if(host.open)return;
  overlayTrigger=trigger;
  overlayOnClose=onClose??null;
  overlayInitialHash=location.hash;
  open();
 };
}

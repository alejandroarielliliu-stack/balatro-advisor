import {getLocale,t} from '../i18n/index.js';
import {editionDisplayName} from '../i18n/entities.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {normalizeSearch} from '../catalog/collection.js';
import {TOP_UP_EDITIONS,topUpLimit,topUpRoom} from '../run/record-top-up.js';
import type {TopUpJokerObservation} from '../run/record-top-up.js';
import type {GameState} from '../state/model.js';
import {jokerArt} from './collection.js';
import {loadJokerReferences} from './joker-search.js';

const commons=Object.entries(ALL_JOKER_FACTS).filter(([,joker])=>joker.rarity===1);
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',className='')=>{const node=document.createElement(tag);node.textContent=text;node.className=className;return node;};

export function topUpObservationView(state:GameState,save:(results:TopUpJokerObservation[])=>void):HTMLElement{
 const owned=state.observed.jokers.status==='known'?state.observed.jokers.value:undefined;
 const duplicates=owned?.some(joker=>joker.catalogId==='ring_master')??false;
 const room=topUpRoom(state),limit=topUpLimit(state);
 const minExpected=room===undefined?0:Math.min(room,limit??2);
 const selected:TopUpJokerObservation[]=[];
 const names=new Map<string,string>();
 const host=el('section','','top-up-picker');
 const help=el('p',owned===undefined?t('blind.topUpMissingOwned'):t('blind.topUpHelp'));
 const searchWrap=el('search','','top-up-search'),search=el('input');
 search.id='blind-top-up-search';search.name='top-up-search';search.type='search';search.placeholder=t('blind.topUpSearchPlaceholder');
 search.autocomplete='off';search.autocapitalize='none';search.spellcheck=false;search.setAttribute('aria-label',t('blind.topUpSearchPlaceholder'));
 searchWrap.append(search);
 const choices=el('div','','top-up-choices'),list=el('div','','top-up-selected');
 list.setAttribute('aria-label',t('blind.topUpListAria'));
 const status=el('p','','top-up-status');status.setAttribute('role','status');
 const apply=el('button',t('blind.pickerSaveSkip'),'blind-picker-item top-up-save');apply.type='button';apply.id='blind-top-up-save';
 apply.onclick=()=>save(structuredClone(selected));
 host.append(help,list,searchWrap,choices,status,apply);
 const label=(id:string)=>getLocale()==='en'?(ALL_JOKER_FACTS[id]?.name??id):(names.get(id)??ALL_JOKER_FACTS[id]?.name??id);
 const roomLeft=()=>room===undefined?undefined:room-selected.filter(item=>item.edition!=='negative').length;
 function drawChoices(){
  const query=normalizeSearch(search.value.trim()),scroll=choices.scrollTop;
  const available=!!owned&&(roomLeft()??1)>0&&selected.length<(limit??100);
  const usedIds=new Set([...(owned?.map(item=>item.catalogId)??[]),...selected.map(item=>item.catalogId)]);
  const poolExhausted=commons.every(([id])=>usedIds.has(id));
  choices.replaceChildren();
  for(const [id,joker] of commons){
   if(!normalizeSearch(`${label(id)} ${joker.name}`).includes(query))continue;
   if(!duplicates&&usedIds.has(id)&&!(poolExhausted&&id==='joker'))continue;
   const card=el('button','','blind-picker-item top-up-choice');card.type='button';card.dataset.topUpJoker=id;card.disabled=!available;
   const artWrap=el('span','','top-up-choice-art'),art=jokerArt(joker.artId);art.setAttribute('aria-hidden','true');
   artWrap.append(art);card.append(artWrap,el('span',label(id)));
   card.onclick=()=>{selected.push({catalogId:id,edition:'base'});drawSelected();search.focus({preventScroll:true});};
   choices.append(card);
  }
  if(!choices.childElementCount)choices.append(el('p',t('common.noMatches'),'top-up-empty'));
  choices.scrollTop=scroll;
  apply.disabled=owned===undefined||selected.length<minExpected;
  const count=selected.length;
  apply.textContent=t(count?'blind.pickerSaveSkip':'blind.pickerSaveNoJokers');
  status.textContent=limit===undefined?t('blind.topUpSelected',{count}):t('blind.topUpSelectedLimit',{count,limit});
 }
 function drawSelected(){
  list.replaceChildren();
  for(const [index,item] of selected.entries()){
   const row=el('div','','top-up-row'),edition=el('select');
   edition.name=`top-up-edition-${index}`;edition.setAttribute('aria-label',t('blind.topUpEditionAria',{name:label(item.catalogId)}));
   for(const value of TOP_UP_EDITIONS)edition.append(new Option(editionDisplayName(value),value));
   edition.value=item.edition;
   edition.onchange=()=>{item.edition=edition.value as TopUpJokerObservation['edition'];drawChoices();};
   const remove=el('button','×','blind-picker-item top-up-remove');remove.type='button';remove.setAttribute('aria-label',t('blind.topUpRemoveAria',{name:label(item.catalogId)}));
   remove.onclick=()=>{selected.splice(index,1);drawSelected();search.focus({preventScroll:true});};
   row.append(el('span',label(item.catalogId)),edition,remove);list.append(row);
  }
  drawChoices();
 }
 search.disabled=owned===undefined;
 search.oninput=()=>{choices.scrollTop=0;drawChoices();};
 drawChoices();
 void loadJokerReferences().then(jokers=>{
  if(!host.isConnected)return;
  for(const [id,fact] of commons){
   const reference=jokers.find(joker=>joker.id===fact.artId);
   if(reference)names.set(id,reference.names.es);
  }
  drawSelected();
 }).catch(()=>{/* The built-in names and portraits still let the user identify a card. */});
 return host;
}

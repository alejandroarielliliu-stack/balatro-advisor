import {createNewRun} from '../dist/src/run/start.js';
import {RANKS,standardDeck} from '../dist/src/catalog/initial.js';
import {validateCurrentState} from '../dist/src/state/validation.js';
import {ALL_JOKER_FACTS} from '../dist/src/catalog/all-joker-facts.js';
import {BOOSTER_CATALOG} from '../dist/src/catalog/booster-catalog.js';
import {VOUCHER_CATALOG} from '../dist/src/catalog/voucher-catalog.js';
import {voucherResources} from '../dist/src/catalog/vouchers.js';
import {jokerResourceDelta} from '../dist/src/catalog/joker-resources.js';
import {counterSpecs} from '../dist/src/catalog/joker-counters.js';
import {TAGS} from '../dist/src/catalog/tags.js';
import {blindRequirement} from '../dist/src/catalog/blinds.js';
import {quoteShopPrice} from '../dist/src/rules/shop-pricing.js';

const known=value=>({status:'known',source:'manual',value});
const preset=value=>({status:'known',source:'confirmedPreset',value});
const unknown=reason=>({status:'unknown',reason});
const list=value=>Array.isArray(value)?value:[];
const integer=(value,reason)=>Number.isSafeInteger(value)?known(value):unknown(reason);
const slug=value=>String(value??'').toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'');
const edition=card=>({HOLO:'holographic',HOLOGRAPHIC:'holographic',FOIL:'foil',POLYCHROME:'polychrome',NEGATIVE:'negative'}[card.modifier?.edition]??(card.modifier?.edition?slug(card.modifier.edition):'base'));
const stickers=card=>[['eternal',card.modifier?.eternal],['rental',card.modifier?.rental],['perishable',card.modifier?.perishable>0]].filter(([,value])=>value).map(([key])=>key);
const jokerId=key=>Object.keys(ALL_JOKER_FACTS).find(id=>ALL_JOKER_FACTS[id].artId===key)??key;
const offerId=(card,prefix='card')=>`api-${prefix}-${card.id}`;
const cardId=card=>`${card.value?.rank==='T'?'10':card.value?.rank}${card.value?.suit}`;
const handIds={'High Card':'high_card',Pair:'pair','Two Pair':'two_pair','Three of a Kind':'three_kind',Straight:'straight',Flush:'flush','Full House':'full_house','Four of a Kind':'four_kind','Straight Flush':'straight_flush','Five of a Kind':'five_kind','Flush House':'flush_house','Flush Five':'flush_five'};

const BETWEEN_ROUND_STATES=new Set(['SHOP','BLIND_SELECT']);
const VALID_RANKS=new Set(RANKS);
const VALID_SUITS=new Set(['S','H','D','C']);
const SUIT_ORDER={S:0,H:1,D:2,C:3};
const RANK_ORDER=Object.fromEntries(RANKS.map((rank,index)=>[rank,index]));
const ENHANCEMENT_MAP={NONE:'none',BONUS:'bonus',MULT:'mult',WILD:'wild',GLASS:'glass',STEEL:'steel',STONE:'stone',GOLD:'gold',LUCKY:'lucky'};
const EDITION_MAP={NONE:'base',BASE:'base',FOIL:'foil',HOLO:'holographic',HOLOGRAPHIC:'holographic',POLYCHROME:'polychrome',NEGATIVE:'negative'};
const SEAL_MAP={NONE:'none',GOLD:'gold',RED:'red',BLUE:'blue',PURPLE:'purple'};
const ENHANCEMENT_ORDER={none:0,bonus:1,mult:2,wild:3,glass:4,steel:5,stone:6,gold:7,lucky:8};
const EDITION_ORDER={base:0,foil:1,holographic:2,polychrome:3,negative:4};
const SEAL_ORDER={none:0,gold:1,red:2,blue:3,purple:4};

function normDeckEnum(raw,map){
 if(raw===undefined||raw===null||raw==='')return map.NONE;
 const upper=String(raw).trim().toUpperCase();
 return Object.hasOwn(map,upper)?map[upper]:null;
}

function compareCanonicalDeckEntry(a,b){
 return (SUIT_ORDER[a.suit]-SUIT_ORDER[b.suit])
  ||(RANK_ORDER[a.rank]-RANK_ORDER[b.rank])
  ||(ENHANCEMENT_ORDER[a.enhancement]-ENHANCEMENT_ORDER[b.enhancement])
  ||(EDITION_ORDER[a.edition]-EDITION_ORDER[b.edition])
  ||(SEAL_ORDER[a.seal]-SEAL_ORDER[b.seal])
  ||(a.bonus-b.bonus);
}

/** Extract observable permanent chip bonus (e.g. Hiker) without double-counting Bonus (+30) or Stone (+50). */
export function parseCardPermanentBonus(card,rank,enhancement='none'){
 if(card&&typeof card==='object'&&!card.value&&Object.hasOwn(card,'bonus')){
  return Number.isSafeInteger(card.bonus)&&card.bonus>=0?card.bonus:null;
 }
 const rIdx=RANKS.indexOf(rank);
 if(rIdx<0)return null;
 const effText=String(card?.value?.effect??'');
 const chipLine=/^\s*\+(\d+)\s+chips\b/i.exec(effText);
 const extraChipLine=/\+(\d+)\s+extra\s+chips\b/i.exec(effText);
 const baseChips=rank==='A'?11:Math.min(10,rIdx+2);
 const intrinsic=enhancement==='stone'?50:baseChips;
 const fromTotal=chipLine&&(enhancement==='none'||enhancement==='stone')
  ?Math.max(0,Number(chipLine[1])-intrinsic):0;
 const extraRaw=extraChipLine?Number(extraChipLine[1]):0;
 const bonus=fromTotal+Math.max(0,extraRaw-(enhancement==='bonus'?30:0));
 return Number.isSafeInteger(bonus)&&bonus>=0?bonus:null;
}

/** Strict H1 projection of the full unordered deck multiset ONLY in between-round
 * states (SHOP / BLIND_SELECT) when no draw is in progress (empty hand).
 * Drops id, sort_id, draw-order position, and all internal fields, returning a
 * canonically sorted array of { suit, rank, enhancement, edition, seal, bonus }. */
export function projectBetweenRoundDeckMultiset(raw){
 if(!raw||typeof raw!=='object')return undefined;
 if(!BETWEEN_ROUND_STATES.has(raw.state))return undefined;
 if((Array.isArray(raw.hand?.cards)&&raw.hand.cards.length>0)||(Number.isSafeInteger(raw.hand?.count)&&raw.hand.count>0))return undefined;
 let source=null;
 if(Array.isArray(raw.cards?.cards)){
  if(Number.isSafeInteger(raw.cards.count)&&raw.cards.count!==raw.cards.cards.length)return undefined;
  source=raw.cards.cards;
 }else if(Array.isArray(raw.deckMultiset)){
  source=raw.deckMultiset;
 }
 if(!source||source.length<1||source.length>500)return undefined;
 const out=[];
 for(const entry of source){
  if(!entry||typeof entry!=='object')return undefined;
  const isRaw=entry.value&&typeof entry.value==='object';
  const rawRankToken=String((isRaw?entry.value.rank:entry.rank)??'').trim().toUpperCase();
  const rank=rawRankToken==='T'?'10':rawRankToken;
  const suit=String((isRaw?entry.value.suit:entry.suit)??'').trim().toUpperCase();
  if(!VALID_RANKS.has(rank)||!VALID_SUITS.has(suit))return undefined;
  const mod=isRaw?(entry.modifier&&!Array.isArray(entry.modifier)&&typeof entry.modifier==='object'?entry.modifier:{}):entry;
  const enhancement=normDeckEnum(mod.enhancement,ENHANCEMENT_MAP);
  const editionName=normDeckEnum(mod.edition,EDITION_MAP);
  const seal=normDeckEnum(mod.seal,SEAL_MAP);
  if(enhancement===null||editionName===null||seal===null)return undefined;
  const bonus=isRaw
   ?parseCardPermanentBonus(entry,rank,enhancement)
   :(Number.isSafeInteger(entry.bonus)&&entry.bonus>=0?entry.bonus:null);
  if(bonus===null)return undefined;
  out.push({suit,rank,enhancement,edition:editionName,seal,bonus});
 }
 out.sort(compareCanonicalDeckEntry);
 return out;
}

/** Materialize permutation-invariant GameStateV02 Card[] from a canonical H1 multiset. */
export function canonicalDeckCardsFromMultiset(multiset){
 if(!Array.isArray(multiset)||multiset.length<1)return null;
 const sorted=[...multiset].sort(compareCanonicalDeckEntry);
 const counts=new Map();
 return sorted.map(entry=>{
  const base=`${entry.rank}${entry.suit}`;
  const n=(counts.get(base)??0)+1;
  counts.set(base,n);
  return {
   instanceId:n===1?base:`${base}#${n}`,
   rank:entry.rank,
   suit:entry.suit,
   edition:entry.edition,
   enhancement:entry.enhancement,
   seal:entry.seal,
   extraChips:entry.bonus,
  };
 });
}

const STANDARD_MULTISET_JSON=JSON.stringify(
 standardDeck().map(card=>({
  suit:card.suit,rank:card.rank,enhancement:card.enhancement,edition:card.edition,seal:card.seal,bonus:card.extraChips
 })).sort(compareCanonicalDeckEntry)
);

export function isStandardUnmodifiedMultiset(multiset){
 return Array.isArray(multiset)&&multiset.length===52&&JSON.stringify(multiset)===STANDARD_MULTISET_JSON;
}

/** Counterfactual inputs for the unchanged vanilla advisor. The result explicitly
 * keeps actualModsPresent=true outside that input: never persist state as a real
 * unmodded observation. The caller must redact seed and ordered deck first. */
export function adaptVisibleState(visible,tracker){
 if(!visible||typeof visible!=='object'||Object.hasOwn(visible,'seed')||Object.hasOwn(visible,'cards'))throw Error('El adaptador requiere observaciones saneadas, sin semilla ni mazo ordenado.');
 if(Object.hasOwn(visible,'deckMultiset')&&(!BETWEEN_ROUND_STATES.has(visible.state)||(Array.isArray(visible.hand?.cards)&&visible.hand.cards.length>0)||(Number.isSafeInteger(visible.hand?.count)&&visible.hand.count>0))){
  throw Error('El multiconjunto H1 del mazo solo puede proyectarse entre rondas (SHOP/BLIND_SELECT) con la mano vacía.');
 }
 if(visible.deck!=='BLUE'||visible.stake!=='WHITE')throw Error('Este lote compara únicamente Azul/White.');
 const updatedAt=new Date().toISOString(),created=createNewRun({runId:tracker.runId,updatedAt,deckId:'blue',profileConfirmed:true});
 if(!created.ok)throw Error(JSON.stringify(created.errors));
 const state=created.value,limitations=[
  'Entrada contrafactual de compatibilidad vanilla para consultar el asesor sin modificarlo; la partida real tiene Lovely/Steamodded/BalatroBot.',
  'No se entregan semilla, orden de robo ni contenido oculto. El mazo estándar solo se conserva por historial confirmado sin modificaciones.',
  'La API no expone contadores numéricos de comodines; permanecen desconocidos. No se reconstruyen desde su descripción.',
  'El premio 3/4/5 se introduce como preset provisional del modelo, no como importe observado por esta API.'
 ];
 state.revision=tracker.revision??0;state.observed.money=integer(visible.money,'Saldo no observado.');
 const ante=tracker.ante??visible.ante_num,kind=tracker.blindKind??Object.keys(visible.blinds??{}).find(key=>['SELECT','CURRENT'].includes(visible.blinds[key]?.status))??'small';
 const bossVisible=visible.blinds?.boss,bossId=bossVisible?.name?slug(bossVisible.name):null;
 const makeBlind=(blindKind,blindAnte=ante)=>{
  const api=visible.blinds?.[blindKind],boss=blindKind==='boss'?bossId:'none';
  const modeled=blindRequirement(blindAnte,blindKind,boss??'unknown','blue');
  const sameAnte=blindAnte===visible.ante_num,target=sameAnte&&Number.isSafeInteger(api?.score)&&api.score>0?known(api.score):modeled.ok?preset(modeled.target):unknown('Objetivo no disponible sin extrapolar la API.');
  if(target.source==='confirmedPreset')limitations.push('El objetivo siguiente se deriva del preset; el panel API aún corresponde a otro ante.');
  return {ante:blindAnte,kind:blindKind,bossId:boss?known(boss):unknown('Jefe sin identidad visible.'),target,reward:preset(blindKind==='small'?3:blindKind==='big'?4:blindAnte===8?8:5)};
 };
 const next=makeBlind(kind);state.observed.nextBlind=known(next);
 state.observed.visibleBoss=bossVisible?.name?known(makeBlind('boss',visible.ante_num)):unknown('Jefe no observado.');
 state.observed.lastCleared=tracker.lastCleared?known(structuredClone(tracker.lastCleared)):unknown('Ninguna ciega ganada registrada.');
 if(visible.state==='BLIND_SELECT'){
  state.phase='blind_select';const tagName=visible.blinds?.[kind]?.tag_name;
  const suffix=slug(String(tagName??'').replace(/ Tag$/i,'')),alias={d6:'d_six','top_up':'top_up'};
  const id='tag_'+(alias[suffix]??suffix),tag=TAGS.find(entry=>entry.id===id);
  state.phaseData={skipTag:tag?known(id):unknown('Etiqueta no identificada desde el nombre visible: '+(tagName??'?'))};
 }else if(visible.state==='SELECTING_HAND'){
  state.phase='in_round';const cards=list(visible.hand?.cards);
  const rankSuitIds=cards.map(cardId),hasDupRankSuit=new Set(rankSuitIds).size!==rankSuitIds.length;
  const useUniqueHandIds=tracker.knownDeckUnmodified!==true||hasDupRankSuit;
  if(hasDupRankSuit)state.observed.deck=unknown('Se observaron cartas duplicadas en mano; la composición ya cambió.');
  const heldIds=useUniqueHandIds?cards.map((card,index)=>Number.isSafeInteger(card.id)?offerId(card,'hand'):`${cardId(card)}-${index}`):rankSuitIds;
  state.phaseData={blind:known({ante,kind}),handsRemaining:integer(visible.round?.hands_left,'Manos restantes no observadas.'),discardsRemaining:integer(visible.round?.discards_left,'Descartes restantes no observados.'),score:integer(visible.round?.chips,'Puntuación de ronda no observada.'),heldCardIds:cards.some(card=>card.state?.hidden)?unknown('Hay cartas de mano ocultas.'):known(heldIds)};
 }else if(visible.state==='SHOP'){
  state.phase='shop';state.phaseData={origin:tracker.lastCleared?known(structuredClone(tracker.lastCleared)):unknown('Origen de tienda sin registrar.')};
 }else throw Error('Fase no adaptada para una consulta: '+visible.state);
 const voucherIds=Object.keys(visible.used_vouchers??{});state.observed.outOfScope=known({vouchers:voucherIds,consumables:[],pendingTags:[],otherModifiers:[]});
 const physical=list(visible.jokers?.cards),hiddenInventory=physical.some(card=>card.state?.hidden);
 const mappedJokers=physical.filter(card=>!card.state?.hidden).map(card=>{
  const catalogId=jokerId(card.key),keys=Object.keys(counterSpecs(catalogId));if(catalogId==='green_joker')keys.push('greenMult');
  const ed=edition(card),st=stickers(card),sellFact=integer(card.cost?.sell,'Valor de venta no observado.');
  const counters=Object.fromEntries([...new Set(keys)].map(key=>[key,unknown('Contador actual no expuesto por la API: '+key)]));
  if(sellFact.status==='known'){
   const baseQuote=quoteShopPrice(state,{kind:'joker',catalogId,edition:ed,stickers:st});
   if(baseQuote.sellValue.status==='known'){
    const extra=sellFact.value-baseQuote.sellValue.value;
    if(extra>0)counters.extraSell=known(extra);
   }
  }
  return {instanceId:offerId(card,'joker'),catalogId,edition:known(ed),stickers:known(st),sellValue:sellFact,counters};
 });
 state.observed.jokers=hiddenInventory?unknown('El orden o la identidad actual de los comodines está oculto.'):known(mappedJokers);
 if(hiddenInventory)limitations.push('Inventario oculto: no se revelan identidades/orden exportados por la API ni se reconstruyen sus recursos desde esos datos.');
 const resourceBase=voucherResources('blue',voucherIds),delta=jokerResourceDelta(mappedJokers.map(j=>j.catalogId));
 state.observed.resources={handsPerRound:hiddenInventory?unknown('Efectos de inventario oculto sin reconciliar.'):known((tracker.baseHands??5)+(resourceBase.hands-5)+delta.hands),discardsPerRound:hiddenInventory?unknown('Efectos de inventario oculto sin reconciliar.'):known((tracker.baseDiscards??3)+(resourceBase.discards-3)+delta.discards),handSize:hiddenInventory?unknown('Efectos de inventario oculto sin reconciliar.'):physical.some(card=>jokerId(card.key)==='turtle_bean')?unknown('Tamaño actual depende del contador de Turtle Bean no expuesto.'):known(resourceBase.handSize+delta.handSize),jokerSlots:integer(visible.jokers?.limit,'Capacidad de comodines no observada.')};
 limitations.push('Las bases persistentes de recursos se reconstruyen con el perfil Azul y efectos catalogados, no con los recursos restantes.');
 const betweenRoundMultiset=BETWEEN_ROUND_STATES.has(visible.state)&&Object.hasOwn(visible,'deckMultiset')
  ?projectBetweenRoundDeckMultiset(visible):undefined;
 if(betweenRoundMultiset){
  state.observed.deck=known({cards:canonicalDeckCardsFromMultiset(betweenRoundMultiset)});
 }else if(tracker.knownDeckUnmodified!==true){
  state.observed.deck=unknown('La composición cambió; no se reconstruye desde el orden oculto de G.deck.');
 }
 const hands={};for(const [name,id]of Object.entries(handIds)){const hand=visible.hands?.[name];hands[id]=hand&&[hand.level,hand.chips,hand.mult].every(Number.isSafeInteger)?known({level:hand.level,chips:hand.chips,mult:hand.mult}):unknown('Base de mano no observada: '+name);}
 state.observed.handBases=known({values:hands});
 const context=state.observed.jokerContext.value;
 context.blindsSkipped=Number.isSafeInteger(tracker.skips)?known(tracker.skips):unknown('Saltos sin historial.');
 context.tags=Array.isArray(tracker.pendingTags)?known([...tracker.pendingTags]):tracker.skips===0?known([]):unknown('Cola de etiquetas no expuesta; no se presume vacía.');
 context.handCounts=Object.fromEntries(Object.entries(handIds).map(([name,id])=>[id,integer(visible.hands?.[name]?.played,'Historial de mano desconocido.')]));
 context.roundHandCounts=Object.fromEntries(Object.entries(handIds).map(([name,id])=>[id,integer(visible.hands?.[name]?.played_this_round,'Historial de ronda desconocido.')]));
 context.tarotsUsed=Number.isSafeInteger(tracker.tarotsUsed)?known(tracker.tarotsUsed):unknown('Tarots usados no expuestos por la API.');
 context.planetsUsed=Array.isArray(tracker.planetsUsed)?known([...tracker.planetsUsed]):unknown('Planetas usados no expuestos por la API.');
 context.consumables=known(list(visible.consumables?.cards).map(card=>({instanceId:offerId(card,'consumable'),catalogId:card.key,kind:String(card.set).toLowerCase(),edition:edition(card)==='negative'?'negative':'base',sellValue:card.cost?.sell??0})));
 context.consumableSlots=integer(visible.consumables?.limit,'Espacios de consumible no observados.');
 context.rerollCost=integer(visible.round?.reroll_cost,'Coste de renovación no observado.');
 const shopId=`api-shop-${tracker.runId}-${visible.round_num}`,snapshot={id:shopId,jokers:[],vouchers:[],packs:[],others:[],rerollCost:Number.isSafeInteger(visible.round?.reroll_cost)?visible.round.reroll_cost:null};
 const shop={shopId,cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]};
 for(const card of list(visible.shop?.cards)){
  if(card.state?.hidden){shop.ignoredOtherOffers.push(offerId(card));limitations.push('Oferta oculta no identificada: '+offerId(card));continue;}
  const id=offerId(card),isJoker=card.set==='JOKER',catalogId=isJoker?jokerId(card.key):card.key,price=Number.isSafeInteger(card.cost?.buy)?card.cost.buy:null;
  shop.cardOffers.push({offerId:id,catalogId,label:card.label||card.key,kind:isJoker?'joker':'unsupported',price:price===null?unknown('Precio no observado.'):known(price),edition:known(edition(card)),stickers:known(stickers(card))});
  if(isJoker)snapshot.jokers.push({offerId:id,catalogId,price,edition:edition(card),stickers:stickers(card)});
  else{const type={TAROT:'tarot',PLANET:'planet',SPECTRAL:'spectral',DEFAULT:'playing_card',ENHANCED:'playing_card'}[card.set];if(type)snapshot.others.push({offerId:id,kind:type,name:card.label||card.key,price});else limitations.push('Oferta de carta sin tipo admitido: '+card.key);}
 }
 for(const card of list(visible.vouchers?.cards)){
  if(!VOUCHER_CATALOG.some(v=>v.id===card.key)){shop.ignoredOtherOffers.push(offerId(card,'voucher'));limitations.push('Vale fuera de catálogo: '+card.key);continue;}
  const id=offerId(card,'voucher'),price=Number.isSafeInteger(card.cost?.buy)?card.cost.buy:null;shop.voucherOffers.push({offerId:id,catalogId:card.key,price:price===null?unknown('Precio no observado.'):known(price)});snapshot.vouchers.push({offerId:id,catalogId:card.key,price});
 }
 for(const card of list(visible.packs?.cards)){
  const match=/^p_(arcana|celestial|standard|spectral|buffoon)_(normal|jumbo|mega)_\d+$/.exec(card.key??''),entry=match&&BOOSTER_CATALOG.find(p=>p.family===match[1]&&p.size===match[2]);
  if(!entry){shop.ignoredOtherOffers.push(offerId(card,'pack'));limitations.push('Sobre sin correspondencia de catálogo: '+card.key);continue;}
  const id=offerId(card,'pack'),price=Number.isSafeInteger(card.cost?.buy)?card.cost.buy:null;shop.packOffers.push({offerId:id,catalogId:entry.id,price:price===null?unknown('Precio no observado.'):known(price)});snapshot.packs.push({offerId:id,family:entry.family,size:entry.size,price});
 }
 state.observed.shop=visible.state==='SHOP'?known(shop):unknown('Fuera de tienda; no se reutilizan ofertas antiguas.');
 const validated=validateCurrentState(state);if(!validated.ok)throw Error('Observaciones visibles incompatibles con H1: '+JSON.stringify(validated.errors));
 return {state:validated.value,snapshot,limitations,actualModsPresent:true,compatibilityAssumption:'Proyección contrafactual: se supone equivalencia de las reglas vanilla para consultar el asesor; no se afirma una partida sin mods ni se guarda este estado como real.'};
}

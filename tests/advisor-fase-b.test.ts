import assert from 'node:assert/strict';
import test from 'node:test';
import {assessRunWithShopPlans} from '../src/advisor/run-diagnosis.js';
import {cardChips,standardDeck} from '../src/catalog/initial.js';
import type {Card} from '../src/catalog/initial.js';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import type {CurrentShop,GameStateV02} from '../src/state/model.js';
import {known,success} from './helpers.js';

const updatedAt='2026-12-19T06:45:00Z';
const emptyShop:CurrentShop={shopId:'fase-b-shop',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]};
const jokerOffer=(catalogId:string,price:number,extra:Partial<CurrentShop['cardOffers'][number]>={})=>({
 offerId:catalogId,catalogId,label:catalogId,kind:'joker' as const,price:known(price),edition:known('base'),stickers:known([]),...extra
});
const planetOffer=(catalogId:string,label:string,price=3)=>({
 offerId:catalogId,catalogId,label,kind:'unsupported' as const,price:known(price),edition:known('base'),stickers:known([])
});
const scoredCard=(rank:Card['rank'],suit:Card['suit'],points:number):Card=>{
 const base=standardDeck().find(card=>card.rank===rank&&card.suit===suit)!;
 return {...base,extraChips:points-5-cardChips(base)};
};

function shopRun(options:{
 deckId?:string;
 stakeId?:string;
 balance?:number;
 ante?:number;
 originKind?:'small'|'big'|'boss';
 nextKind?:'small'|'big'|'boss';
 bossId?:string;
 target?:number;
 reward?:number;
 jokers?:string[];
 cards?:Card[];
}={}):GameStateV02 {
 const deckId=options.deckId??'red',stakeId=options.stakeId??'white',balance=options.balance??10;
 const newRun=success(createNewRun({runId:`fase-b-${deckId}-${stakeId}`,deckId,stakeId,updatedAt,profileConfirmed:true}));
 const step={updatedAt,inventory:{unchanged:true as const}};
 const played=success(applyRunProgress(newRun,{type:'enter_round'},{...step,expectedRevision:newRun.revision})).state;
 const shop=success(applyRunProgress(played,{type:'record_cashout',amount:0,jokerUpdates:[]},{...step,expectedRevision:played.revision})).state;
 assert.equal(shop.schemaVersion,'0.2');
 shop.observed.money=known(balance);
 if(options.cards)shop.observed.deck=known({cards:options.cards});
 const ante=options.ante??1;
 const originKind=options.originKind??'small';
 const nextKind=options.nextKind??(originKind==='small'?'big':originKind==='big'?'boss':'small');
 const nextAnte=originKind==='boss'?ante+1:ante;
 shop.phaseData={origin:known({ante,kind:originKind})};
 shop.observed.lastCleared=known({ante,kind:originKind});
 shop.observed.nextBlind=known({
  ante:nextAnte,
  kind:nextKind,
  bossId:known(nextKind==='boss'?(options.bossId??'the_pillar'):'none'),
  target:known(options.target??(nextKind==='boss'?600:450)),
  reward:known(options.reward??(nextKind==='boss'?5:4)),
 });
 if(nextKind==='boss')shop.observed.visibleBoss=shop.observed.nextBlind;
 if(options.jokers){
  shop.observed.jokers=known(options.jokers.map((id,i)=>freshJokerInstance(id,`j-${i}`,'base',shop)));
 }
 shop.observed.shop=known({...emptyShop});
 return shop;
}

test('Fase B: Checkered Gold Shop 1 ($7, 0/5 jokers, stable) recommends Buffoon Pack with pool-EV transparency',()=>{
 const s=shopRun({deckId:'checkered',stakeId:'gold',balance:7,ante:1,originKind:'small',nextKind:'big',target:450});
 s.observed.shop=known({
  ...emptyShop,
  cardOffers:[jokerOffer('droll',4,{stickers:known(['rental'])})],
  packOffers:[
   {offerId:'buf-1',catalogId:'buffoon-normal',price:known(4)},
   {offerId:'arc-1',catalogId:'arcana-normal',price:known(4)},
  ],
 });
 const before=structuredClone(s);
 const res=assessRunWithShopPlans(s);
 assert.deepEqual(s,before,'Assessment is strictly read-only');
 assert.equal(res.shop?.kind,'pack');
 if(res.shop?.kind==='pack'){
  assert.equal(res.shop.offerId,'buf-1');
  assert.equal(res.shop.basis,'pool_ev');
  assert.notEqual(res.shop.free,true);
  assert.match(res.shop.reason,/EV de pool/i);
 }
 assert.ok(
  res.diagnosis.limitations.some(note=>/contenido del sobre cerrado sigue siendo desconocido/i.test(note)),
  'Emits explicit H1/H2 pool-EV transparency limitation'
 );
});

test('Fase B: Shop 1 Buffoon beats Rental Joker and loose Planet when safe, but never overrides dying survival or Golden Joker',()=>{
 // 1. Safe baseline with Rental Joker + Buffoon Pack -> prefers Buffoon Pack
 const rentalShop=shopRun({deckId:'checkered',stakeId:'gold',balance:7,ante:1,originKind:'small',nextKind:'big',target:450});
 rentalShop.observed.shop=known({
  ...emptyShop,
  cardOffers:[jokerOffer('splash',1,{stickers:known(['rental'])})],
  packOffers:[{offerId:'buf-1',catalogId:'buffoon-normal',price:known(4)}],
 });
 const rentalRes=assessRunWithShopPlans(rentalShop);
 assert.equal(rentalRes.shop?.kind,'pack');
 if(rentalRes.shop?.kind==='pack')assert.equal(rentalRes.shop.offerId,'buf-1');

 // 2. Safe baseline with loose $3 Planet (c_jupiter) + Buffoon Pack -> prefers Buffoon Pack
 const planetShop=shopRun({deckId:'checkered',stakeId:'gold',balance:7,ante:1,originKind:'small',nextKind:'big',target:450});
 planetShop.observed.shop=known({
  ...emptyShop,
  cardOffers:[planetOffer('c_jupiter','Júpiter',3)],
  packOffers:[{offerId:'buf-1',catalogId:'buffoon-normal',price:known(4)}],
 });
 const planetRes=assessRunWithShopPlans(planetShop);
 assert.equal(planetRes.shop?.kind,'pack');
 if(planetRes.shop?.kind==='pack')assert.equal(planetRes.shop.offerId,'buf-1');

 // 3. Dying baseline (0/32 survival) with cheap non-rental Joker ($2) + Buffoon ($4) -> buys Joker for immediate survival!
 const dying=shopRun({deckId:'red',stakeId:'white',balance:7,ante:1,originKind:'small',nextKind:'big',target:450,cards:[scoredCard('A','S',100)]});
 dying.observed.shop=known({
  ...emptyShop,
  cardOffers:[jokerOffer('joker',2)],
  packOffers:[{offerId:'buf-1',catalogId:'buffoon-normal',price:known(4)}],
 });
 const dyingRes=assessRunWithShopPlans(dying);
 assert.equal(dyingRes.shop?.kind,'buy','Survival rescue strictly beats closed pack EV when dying');
 if(dyingRes.shop?.kind==='buy')assert.equal(dyingRes.shop.offerId,'joker');

 // 4. Stable baseline with Golden Joker ($6) at $10 -> P4 3-round horizon still buys Golden Joker over Buffoon Pack!
 const econ=shopRun({deckId:'red',stakeId:'white',balance:10,ante:1,originKind:'small',nextKind:'big',target:450,cards:[scoredCard('A','S',500)]});
 econ.observed.shop=known({
  ...emptyShop,
  cardOffers:[jokerOffer('golden_joker',6)],
  packOffers:[{offerId:'buf-1',catalogId:'buffoon-normal',price:known(4)}],
 });
 const econRes=assessRunWithShopPlans(econ);
 assert.equal(econRes.shop?.kind,'buy','Deterministic 3-round Golden Joker profit still beats Buffoon Pack');
 if(econRes.shop?.kind==='buy')assert.equal(econRes.shop.offerId,'golden_joker');
});

test('Fase B: $0 free pack strictly outranks paid pool-EV pack and omits pool_ev limitation',()=>{
 const s=shopRun({deckId:'checkered',stakeId:'gold',balance:7,ante:1,originKind:'small',nextKind:'big',target:450});
 s.observed.shop=known({
  ...emptyShop,
  packOffers:[
   {offerId:'buf-paid',catalogId:'buffoon-normal',price:known(4)},
   {offerId:'cel-free',catalogId:'celestial-normal',price:known(0),couponed:true},
  ],
 });
 const res=assessRunWithShopPlans(s);
 assert.equal(res.shop?.kind,'pack');
 if(res.shop?.kind==='pack'){
  assert.equal(res.shop.offerId,'cel-free');
  assert.equal(res.shop.free,true);
  assert.equal(res.shop.basis,'free');
 }
 assert.equal(
  res.diagnosis.limitations.some(note=>/catálogo base 1\.0\.1o/i.test(note)),
  false,
  '$0 free pack does not emit paid pool-EV disclaimer'
 );
});

test('Fase B: fallback path (unsupported boss) recommends Nebula Celestial, surplus Arcana, and Hologram Standard',()=>{
 // Nebula Deck (v_telescope) on unsupported boss The Pillar -> recommends Celestial Pack
 const nebula=shopRun({deckId:'nebula',stakeId:'white',balance:9,ante:1,originKind:'big',nextKind:'boss',bossId:'the_pillar',target:600});
 nebula.observed.shop=known({
  ...emptyShop,
  packOffers:[{offerId:'cel-1',catalogId:'celestial-normal',price:known(4)}],
 });
 const nebRes=assessRunWithShopPlans(nebula);
 assert.equal(nebRes.diagnosis.next,null);
 assert.equal(nebRes.shop?.kind,'pack');
 if(nebRes.shop?.kind==='pack'){
  assert.equal(nebRes.shop.offerId,'cel-1');
  assert.equal(nebRes.shop.basis,'pool_ev');
  assert.match(nebRes.shop.reason,/Telescopio/);
 }
 assert.ok(nebRes.diagnosis.limitations.some(note=>/catálogo base 1\.0\.1o/i.test(note)));

 // Ante 2 fallback with $30 + jokers -> recommends Arcana Pack (closed-form Hermit+Temperance EV)
 const arc=shopRun({deckId:'red',stakeId:'white',balance:30,ante:2,originKind:'big',nextKind:'boss',bossId:'the_pillar',target:1600,jokers:['joker','smiley']});
 arc.observed.shop=known({
  ...emptyShop,
  packOffers:[
   {offerId:'arc-1',catalogId:'arcana-normal',price:known(4)},
   {offerId:'std-1',catalogId:'standard-normal',price:known(4)},
  ],
 });
 const arcRes=assessRunWithShopPlans(arc);
 assert.equal(arcRes.shop?.kind,'pack');
 if(arcRes.shop?.kind==='pack'){
  assert.equal(arcRes.shop.offerId,'arc-1');
  assert.equal(arcRes.shop.basis,'pool_ev');
 }

 // Standard Pack with Hologram on unsupported boss -> recommended; without Hologram -> hold
 const holo=shopRun({deckId:'red',stakeId:'white',balance:29,ante:3,originKind:'big',nextKind:'boss',bossId:'the_pillar',target:4000,jokers:['hologram']});
 holo.observed.shop=known({
  ...emptyShop,
  packOffers:[{offerId:'std-1',catalogId:'standard-normal',price:known(4)}],
 });
 const holoRes=assessRunWithShopPlans(holo);
 assert.equal(holoRes.shop?.kind,'pack');
 if(holoRes.shop?.kind==='pack')assert.equal(holoRes.shop.offerId,'std-1');

 const noHolo=shopRun({deckId:'red',stakeId:'white',balance:24,ante:3,originKind:'big',nextKind:'boss',bossId:'the_pillar',target:4000,jokers:['joker']});
 noHolo.observed.shop=known({
  ...emptyShop,
  packOffers:[{offerId:'std-1',catalogId:'standard-normal',price:known(4)}],
 });
 const noHoloRes=assessRunWithShopPlans(noHolo);
 assert.equal(noHoloRes.shop?.kind,'hold');
});

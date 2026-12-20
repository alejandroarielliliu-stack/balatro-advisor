import assert from 'node:assert/strict';
import test from 'node:test';
import {assessRunWithShopPlans} from '../src/advisor/run-diagnosis.js';
import type {ShopRecommendation} from '../src/advisor/run-diagnosis.js';
import {standardDeck} from '../src/catalog/initial.js';
import {blindRequirement} from '../src/catalog/blinds.js';
import {createNewRun} from '../src/run/start.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import type {CurrentShop,CurrentShopOffer,GameStateV02} from '../src/state/model.js';
import {validateCurrentState} from '../src/state/validation.js';
import {known,success} from './helpers.js';

const full=['joker','banner','jolly','crazy','sly'];
const card=(catalogId:string,price:number):CurrentShopOffer=>({
 offerId:'offer-'+catalogId,catalogId,label:catalogId,kind:'joker',price:known(price),edition:known('base'),stickers:known([]),
});
const voucher=(catalogId:string)=>({offerId:'offer-'+catalogId,catalogId,price:known(10)});

interface ShopFixture {
 money:number;
 roster?:string[];
 offers?:Partial<CurrentShop>;
 terminal?:boolean;
 eternal?:boolean;
}

function shop({money,roster=full,offers={},terminal=false,eternal=false}:ShopFixture):GameStateV02 {
 // Black stake permits five Eternal Jokers, so a complete comparison needs no sales.
 const stakeId=eternal?'black':'white';
 const s=success(createNewRun({runId:'surplus',deckId:'blue',stakeId,profileConfirmed:true,updatedAt:'2026-12-20T12:00:00Z'}));
 const ante=terminal?8:3,kind=terminal?'boss':'big',bossId=terminal?'violet_vessel':'none';
 const goal=blindRequirement(ante,kind,bossId,'blue',stakeId);
 assert.ok(goal.ok);
 const obs=s.observed;
 obs.lastCleared=known({ante,kind:terminal?'big':'small'});
 obs.nextBlind=known({ante,kind,bossId:known(bossId),target:known(goal.target),reward:known(goal.reward)});
 if(terminal)obs.visibleBoss=obs.nextBlind;
 obs.money=known(money);
 if(!eternal)obs.deck={status:'unknown',reason:'Mazo modificado sin registrar.'};
 obs.jokers=known(roster.map(id=>{
  const joker=freshJokerInstance(id,'owned-'+id,'base',s);
  if(eternal)joker.stickers=known(['eternal']);
  return joker;
 }));
 assert.equal(obs.jokerContext?.status,'known');
 obs.jokerContext.value.visibleRerollCost=known(5);
 obs.jokerContext.value.rerollCost=known(5);
 obs.shop=known({shopId:'surplus',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[],...offers});
 return success(validateCurrentState({...s,phase:'shop',phaseData:{origin:obs.lastCleared}}));
}

function expectPurchase(action:ShopRecommendation|null,id:string,balance:number){
 assert.ok(action?.kind==='plan'||action?.kind==='buy',JSON.stringify(action));
 const purchase=action.kind==='plan'?action.visiblePurchase:{offerId:action.offerId,kind:action.offerKind};
 assert.deepEqual(purchase,{offerId:'offer-'+id,kind:'joker'});
 assert.equal(action.moneyAfter,balance);
}

test('A $5 reroll at $34 respects a $32 reserve and can land exactly on a $29 reserve',()=>{
 const state=shop({money:34});
 const assess=(purchaseReserve:number)=>assessRunWithShopPlans(state,undefined,Infinity,{need:'score',purchaseReserve});
 const blocked=assess(32);
 const reroll=blocked.shopComparison?.reveals.find(r=>r.kind==='reroll');
 assert.equal(reroll?.moneyAfter,29);
 assert.equal(reroll?.conditional,false);
 assert.equal(blocked.shop?.kind,'hold');
 assert.equal(assess(29).shop?.kind,'reroll');
});

test('A closed pack and reroll below the explicit reserve stay out of surplus choices',()=>{
 const state=shop({money:42,roster:full.slice(0,4),offers:{
  packOffers:[{offerId:'pack',catalogId:'celestial-normal',price:known(4)}],
 }});
 const result=assessRunWithShopPlans(state,undefined,Infinity,{need:'score',purchaseReserve:40});
 assert.equal(result.shopComparison?.reveals.length,2);
 assert.ok(result.shopComparison?.reveals.every(r=>r.withinReserve===false));
 assert.equal(result.shop?.kind,'hold');
});

test('Surplus buys the ready scoring Joker over Splash in either shelf order',()=>{
 const splash=card('splash',3),joker=card('joker',2);
 for(const cardOffers of [[splash,joker],[joker,splash]]){
  const state=shop({money:47,roster:['ice_cream','ramen'],offers:{cardOffers}});
  const before=structuredClone(state);
  expectPurchase(assessRunWithShopPlans(state).shop,'joker',45);
  assert.deepEqual(state,before);
 }
});

test('Odd Todd is the only available $4 reinforcement with a free slot and unknown deck',()=>{
 const state=shop({money:29,roster:['walkie_talkie'],offers:{cardOffers:[card('odd_todd',4)]}});
 expectPurchase(assessRunWithShopPlans(state).shop,'odd_todd',25);
});

test('With five Jokers and no known boss threat, reroll instead of buying Director’s Cut blindly',()=>{
 const state=shop({money:40,offers:{voucherOffers:[voucher('v_directors_cut')]}});
 assert.equal(state.observed.visibleBoss.status,'unknown');
 assert.equal(assessRunWithShopPlans(state).shop?.kind,'reroll');
});

test('Final shop surplus alone does not justify reducing Bull or Bootstraps scoring',()=>{
 for(const id of ['bull','bootstraps']){
  const state=shop({money:102,terminal:true,roster:[id,...full.slice(1)]});
  const action=assessRunWithShopPlans(state).shop;
  assert.equal(action?.kind,'hold',JSON.stringify(action));
 }
});

const lost:NonNullable<Parameters<typeof assessRunWithShopPlans>[1]>=(state,{comparisonSamples})=>{
 const next=state.observed.nextBlind;
 assert.equal(next.status,'known');
 assert.equal(next.value.target.status,'known');
 const target=next.value.target.value;
 return {
  status:'estimated',sampleCount:comparisonSamples,reachedCount:0,target,hands:5,
  estimatedPoints:1000,medianPoints:1000,p10Points:1000,p90Points:1000,pointsPerHand:target/5,pointsPerPlayedHand:200,
  margin:{rescuedCount:0,winsWithSpareHand:0,meanRelativeDeficit:1-1000/target},
 };
};

test('A complete losing final boss comparison can reroll with all five slots occupied',()=>{
 const state=shop({money:102,terminal:true,eternal:true});
 const result=assessRunWithShopPlans(state,lost);
 assert.equal(result.shopComparison?.incomplete,false);
 assert.equal(result.diagnosis.next?.wins,0);
 assert.equal(result.shop?.kind,'reroll');
 assert.equal(assessRunWithShopPlans(state,lost,Infinity,{need:'save'}).shop?.kind,'compare');
});

test('The final shop does not reroll away an unevaluated option when the budget expires',()=>{
 const state=shop({money:102,terminal:true,eternal:true,offers:{voucherOffers:[voucher('v_grabber')]}});
 const result=assessRunWithShopPlans(state,lost,0);
 assert.equal(result.shopComparison?.incomplete,true);
 assert.ok(result.shopComparison?.pending.some(reason=>reason.includes('tiempo de cálculo')));
 assert.equal(result.shop?.kind,'compare');
});

test('Al agotarse el tiempo, el primer sobre de bufón queda marcado como provisional y respeta el presupuesto',()=>{
 const s=shop({money:10,roster:[],offers:{cardOffers:[card('hallucination',4)],
  packOffers:[{offerId:'buf',catalogId:'buffoon-normal',price:known(4)}]}});
 const goal=blindRequirement(1,'big','none','blue','white');
 assert.ok(goal.ok);
 s.observed.lastCleared=known({ante:1,kind:'small'});
 s.observed.nextBlind=known({ante:1,kind:'big',target:known(goal.target),reward:known(goal.reward),bossId:known('none')});
 s.observed.deck=known({cards:standardDeck()});
 if(s.phase==='shop')s.phaseData={origin:s.observed.lastCleared};
 const stable:typeof lost=(state,opts)=>{
  const sim=lost(state,opts);
  assert.equal(sim.status,'estimated');
  return {...sim,reachedCount:sim.sampleCount,margin:{rescuedCount:0,winsWithSpareHand:sim.sampleCount,meanRelativeDeficit:0}};
 };
 const assess=(purchaseReserve=6)=>assessRunWithShopPlans(success(validateCurrentState(s)),stable,0,{need:'score',purchaseReserve});
 const result=assess();
 assert.equal(result.shopComparison?.incomplete,true);
 assert.equal(result.shop?.kind,'pack');
 assert.equal(result.shop.offerId,'buf');
 assert.match(result.shop.reason,/Cálculo incompleto/);
 assert.notEqual(assess(7).shop?.kind,'pack');
 assert.equal(s.observed.shop.status,'known');
 s.observed.shop.value.cardOffers=[card('joker',2)];
 assert.equal(assess().shop?.kind,'compare');
});

test('Vender por efectivo conserva la reventa si no sube el interés, pero permite llegar al siguiente tramo',()=>{
 const consider=(money:number)=>{
  const s=shop({money,roster:['gift']});
  const ace=standardDeck().find(c=>c.rank==='A')!;
  s.observed.deck=known({cards:[{...ace,extraChips:10000}]});
  return assessRunWithShopPlans(success(validateCurrentState(s)));
 };
 const keep=consider(0);
 assert.ok(keep.shopComparison?.plans.some(p=>p.steps[0]==='Vende Gift Card'));
 assert.equal(keep.shop?.kind,'hold');
 assert.equal(consider(3).shopComparison?.preferred?.steps[0],'Vende Gift Card');
});

test('El crédito sin uso no justifica sacrificar un comodín que conserva su valor de venta',()=>{
 const s=shop({money:91,roster:['riff_raff','jolly','even_steven','8_ball','blue_joker'],eternal:true,
  offers:{cardOffers:[card('credit_card',1)]}});
 assert.equal(s.observed.jokers.status,'known');
 s.observed.jokers.value[0]!.stickers=known([]);
 s.observed.deck=known({cards:[{...standardDeck()[0]!,extraChips:10000}]});
 const result=assessRunWithShopPlans(success(validateCurrentState(s)));
 assert.ok(result.shopComparison?.plans.some(p=>p.steps.join(' → ')==='Vende Riff-Raff → Compra Credit Card'),
  JSON.stringify(result.shopComparison?.plans.map(p=>p.steps)));
 assert.equal(result.shop?.kind,'hold',JSON.stringify(result.shop));
});

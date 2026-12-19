import assert from 'node:assert/strict';
import test from 'node:test';
import {assessRun,assessRunWithShopPlans} from '../src/advisor/run-diagnosis.js';
import {cardChips,standardDeck} from '../src/catalog/initial.js';
import type {Card} from '../src/catalog/initial.js';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import type {CurrentShop,GameStateV02} from '../src/state/model.js';
import {known,success} from './helpers.js';

const updatedAt='2026-11-27T14:00:00Z';
const unknown={status:'unknown',reason:'Todavía no registrado.'} as const;
const stock:CurrentShop={shopId:'diagnosis-shop',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]};
const offer=(catalogId:string,price:number)=>({offerId:catalogId,catalogId,label:catalogId,kind:'joker' as const,price:known(price),edition:known('base'),stickers:known([])});
const consumable=(catalogId:string,label:string)=>({...offer(catalogId,3),kind:'unsupported' as const,label});
const voucher=(catalogId:string)=>({offerId:catalogId,catalogId,price:known(10)});

function setup(cards:Card[],balance=30):GameStateV02 {
 const newRun=success(createNewRun({runId:'diagnosis-test',deckId:'red',profileConfirmed:true,updatedAt}));
 const step={updatedAt,inventory:{unchanged:true as const}};
 const played=success(applyRunProgress(newRun,{type:'enter_round'},{...step,expectedRevision:newRun.revision})).state;
 const shop=success(applyRunProgress(played,{type:'record_cashout',amount:balance-4,jokerUpdates:[]},{...step,expectedRevision:played.revision})).state;
 assert.equal(shop.schemaVersion,'0.2');
 shop.observed.deck=known({cards});
 return shop;
}

function card(rank:Card['rank'],suit:Card['suit'],points:number):Card {
 const base=standardDeck().find(card=>card.rank===rank&&card.suit===suit)!;
 return {...base,extraChips:points-5-cardChips(base)};
}

test('diagnoses an empty shelf and excludes an unaffordable unknown offer',()=>{
 const s=setup([card('A','S',500)],14);
 const initial=assessRun(s);
 assert.equal(initial.diagnosis.priority,'economy');
 assert.equal(initial.diagnosis.next?.wins,32);
 assert.equal(initial.diagnosis.next?.meanCashoutBalance,23);
 s.observed.shop=known({...stock,voucherOffers:[{offerId:'future',catalogId:'v_telescope',price:known(50)}]});
 assert.equal(assessRun(s).shop?.kind,'hold');
});

test('an extra hand from a voucher wins where the affordable economy Joker cannot',()=>{
 const s=setup([card('A','S',100),card('2','C',100),card('5','H',100),card('8','D',100),card('J','S',100)]);
 s.observed.shop=known({...stock,cardOffers:[offer('golden_joker',6)],voucherOffers:[voucher('v_grabber')]});
 const before=structuredClone(s),result=assessRun(s);
 assert.equal(result.diagnosis.priority,'survival');
 assert.equal(result.diagnosis.next?.wins,0);
 assert.equal(result.shop?.kind,'buy');
 assert.equal(result.shop.offerKind,'voucher');
 assert.equal(result.shop.offerId,'v_grabber');
 assert.equal(result.shop.moneyAfter,20);
 assert.deepEqual(s,before);
});

test('saving beats a Joker whose points and an interest voucher whose cap do not improve the round',()=>{
 const s=setup([card('A','S',500)],25);
 s.observed.shop=known({...stock,cardOffers:[offer('joker',2)],voucherOffers:[voucher('v_seed_money')]});
 const result=assessRun(s);
 assert.equal(result.shop?.kind,'hold');
 assert.equal(result.diagnosis.next?.meanHandsLeft,3);
 assert.equal(result.diagnosis.next?.meanCashoutBalance,37);
});

test('a tougher known boss changes the diagnosis to scaling without guessing future offers',()=>{
 const s=setup([card('A','S',500)]);
 s.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_hook'),target:unknown,reward:unknown});
 const result=assessRun(s);
 assert.equal(result.diagnosis.next?.wins,32);
 assert.equal(result.diagnosis.later?.kind,'boss');
 assert.equal(result.diagnosis.later.estimate.wins,0);
 assert.equal(result.diagnosis.priority,'scaling');
 assert.equal(result.shop?.kind,'compare');
});

test('an affordable unknown offer prevents marking a winner and closed packs stay conditional',()=>{
 const s=setup([card('A','S',100)]);
 const pack={offerId:'pack1',catalogId:'celestial-normal',price:known(4)};
 s.observed.shop=known({...stock,packOffers:[pack]});
 assert.equal(assessRun(s).shop?.kind,'pack');
 s.observed.shop=known({...stock,cardOffers:[offer('joker',2),{...offer('golden_joker',6),price:unknown}]});
 assert.equal(assessRun(s).shop?.kind,'compare');
});

test('an unsupported boss still leaves an actionable and legal $0 Bootstraps recommendation',()=>{
 const s=setup(standardDeck(),9);
 const boss={ante:1,kind:'boss' as const,bossId:known('the_pillar'),target:known(600),reward:known(5)};
 s.observed.nextBlind=known(boss);
 s.observed.visibleBoss=known(boss);
 s.observed.shop=known({...stock,cardOffers:[{...offer('bootstraps',0),couponed:true},offer('diet_cola',6)],
  voucherOffers:[voucher('v_seed_money')],packOffers:[
   {offerId:'buffoon',catalogId:'buffoon-normal',price:known(4)},
   {offerId:'arcana',catalogId:'arcana-jumbo',price:known(6)},
  ]});
 const before=structuredClone(s),result=assessRunWithShopPlans(s);
 assert.equal(result.diagnosis.next,null);
 assert.match(result.diagnosis.reason,/Jefe catalogado/);
 assert.equal(result.shop?.kind,'plan');
 assert.equal(result.shop.title,'Compra Bootstraps');
 assert.deepEqual(result.shop.visiblePurchase,{offerId:'bootstraps',kind:'joker'});
 assert.equal(result.shop.partial,true);
 assert.equal(result.shop.moneyAfter,9);
 assert.match(result.shop.reason,/\$0.*\+2 Mult/);
 assert.deepEqual(s,before);
 assert.equal(assessRunWithShopPlans(s,undefined,Infinity,{need:'save'}).shop?.kind,'hold');
 s.observed.jokers=known(['joker','jolly','droll','blue_joker','diet_cola'].map((id,i)=>freshJokerInstance(id,`owned-${i}`,'base',s)));
 assert.equal(assessRunWithShopPlans(s).shop?.kind,'hold','Full inventory blocks the price-only recommendation');
});

test('Advice stays actionable for the ante 1 shop with Earth, Red Card and an unrecorded tray',()=>{
 const s=setup(standardDeck(),15);
 assert.equal(s.phase,'shop');
 s.phaseData={origin:known({ante:1,kind:'big'})};
 s.observed.lastCleared=known({ante:1,kind:'big'});
 s.observed.nextBlind=known({ante:1,kind:'boss',bossId:unknown,target:unknown,reward:unknown});
 s.observed.visibleBoss=unknown;
 assert.equal(s.observed.jokerContext?.status,'known');
 s.observed.jokerContext.value.consumables=unknown;
 s.observed.jokerContext.value.planetsUsed=unknown;
 s.observed.shop=known({...stock,
  cardOffers:[consumable('c_earth','Tierra'),offer('red_card',5)],
  voucherOffers:[voucher('v_crystal_ball')],
  packOffers:[{offerId:'celestial',catalogId:'celestial-normal',price:known(4)},{offerId:'standard',catalogId:'standard-normal',price:known(4)}],
 });
 const before=structuredClone(s);
 const result=assessRunWithShopPlans(s);
 assert.equal(result.diagnosis.next,null);
 assert.equal(result.shop?.kind,'hold');
 assert.match(result.shop.reason,/Guarda los \$15.*Full.*compra y usa Tierra por \$3.*\$12/);
 assert.ok(result.shopComparison?.pending.some(note=>/consumibles/i.test(note)));
 assert.deepEqual(s,before);
});

test('A legal purchase and use still beats holding when the ranked hands support the Planet',()=>{
 const cards=standardDeck().filter(card=>card.rank==='K'&&card.suit!=='D'||
  card.rank==='A'&&(card.suit==='S'||card.suit==='C'));
 const s=setup(cards,15);
 assert.equal(s.observed.jokerContext?.status,'known');
 s.observed.jokerContext.value.consumables=unknown;
 s.observed.jokerContext.value.planetsUsed=unknown;
 s.observed.shop=known({...stock,cardOffers:[consumable('c_earth','Tierra')]});
 const assessed=assessRunWithShopPlans(s);
 assert.equal(assessed.diagnosis.next?.wins,0);
 assert.equal(assessed.shop?.kind,'plan');
 assert.equal(assessed.shop.title,'Compra y usa Tierra');
 assert.deepEqual(assessed.shop.visiblePurchase,{offerId:'c_earth',kind:'consumable'});
 assert.equal(assessed.shop.moneyAfter,12);
 assert.equal(assessed.shopComparison?.preferred?.next.wins,32);
 assert.equal(assessed.shopComparison.incomplete,true);
});

test('Known immediate Tarot income gives concrete fallback advice without a blind or a tray',()=>{
 const s=setup(standardDeck(),15);
 s.observed.nextBlind=unknown;
 assert.equal(s.observed.jokerContext?.status,'known');
 s.observed.jokerContext.value.consumables=unknown;
 s.observed.shop=known({...stock,cardOffers:[consumable('c_hermit','El Ermitaño')]});
 const assessed=assessRunWithShopPlans(s);
 assert.equal(assessed.shop?.kind,'plan');
 assert.equal(assessed.shop.title,'Compra y usa El Ermitaño');
 assert.equal(assessed.shop.moneyAfter,24);
 assert.match(assessed.shop.reason,/ganas \$9 netos/);
});

test('Free ($0) booster packs beat holding, prioritizing Celestial over Standard, while paid packs still hold',()=>{
 const s=setup([card('A','S',500)],28);
 s.observed.shop=known({
  ...stock,
  voucherOffers:[voucher('v_overstock_norm')],
  packOffers:[
   {offerId:'std-mega',catalogId:'standard-mega',price:known(0),couponed:true},
   {offerId:'cel-norm',catalogId:'celestial-normal',price:known(0),couponed:true},
  ],
 });
 const first=assessRunWithShopPlans(s);
 assert.equal(first.diagnosis.next?.winsWithSpareHand,32);
 assert.equal(first.shop?.kind,'pack');
 assert.equal(first.shop.offerId,'cel-norm','Prioritizes risk-free Celestial Pack over Standard Pack when both are $0');
 assert.equal(first.shop.free,true);
 assert.match(first.shop.reason,/\$0/);
 assert.equal(assessRun(s).shop?.kind,'pack');

 // After opening Celestial Pack, the remaining $0 Mega Standard Pack is still recommended before leaving.
 s.observed.shop=known({
  ...stock,
  voucherOffers:[voucher('v_overstock_norm')],
  packOffers:[{offerId:'std-mega',catalogId:'standard-mega',price:known(0),couponed:true}],
 });
 const second=assessRunWithShopPlans(s);
 assert.equal(second.shop?.kind,'pack');
 assert.equal(second.shop.offerId,'std-mega');
 assert.equal(second.shop.free,true);

 // Astronomer makes Celestial Pack $0 without Coupon Tag.
 const astro=setup([card('A','S',500)],28);
 astro.observed.jokers=known([freshJokerInstance('astronomer','astro-1','base',astro)]);
 astro.observed.shop=known({
  ...stock,
  packOffers:[{offerId:'cel-astro',catalogId:'celestial-normal',price:known(0)}],
 });
 const astroRes=assessRunWithShopPlans(astro);
 assert.equal(astroRes.shop?.kind,'pack');
 assert.equal(astroRes.shop.offerId,'cel-astro');
 assert.equal(astroRes.shop.free,true);

 // Fallback path (unsupported boss) also recommends a $0 Celestial Pack over holding.
 const unsupported=setup(standardDeck(),28);
 unsupported.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_pillar'),target:known(600),reward:known(5)});
 unsupported.observed.shop=known({
  ...stock,
  packOffers:[{offerId:'cel-free',catalogId:'celestial-normal',price:known(0),couponed:true}],
 });
 const fallback=assessRunWithShopPlans(unsupported);
 assert.equal(fallback.shop?.kind,'pack');
 assert.equal(fallback.shop.offerId,'cel-free');
 assert.equal(fallback.shop.free,true);

 // Paid packs with a strong build still recommend holding.
 s.observed.shop=known({
  ...stock,
  packOffers:[{offerId:'cel-paid',catalogId:'celestial-normal',price:known(4)}],
 });
 assert.equal(assessRunWithShopPlans(s).shop?.kind,'hold');
});

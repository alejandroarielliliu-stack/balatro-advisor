import assert from 'node:assert/strict';
import test from 'node:test';
import {assessRun,assessRunWithShopPlans} from '../src/advisor/run-diagnosis.js';
import type {ShopRecommendation} from '../src/advisor/run-diagnosis.js';
import {cardChips,HAND_BASES,standardDeck} from '../src/catalog/initial.js';
import type {Card} from '../src/catalog/initial.js';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {applyShopAction,freshJokerInstance} from '../src/rules/shop.js';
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

test('the opening shop takes a free Hologram without rushing to sell it before an affordable Standard pack',()=>{
 const s=setup(standardDeck(),10);
 s.observed.shop=known({...stock,cardOffers:[{...offer('hologram',0),couponed:true},consumable('c_mars','Marte')],
  voucherOffers:[voucher('v_reroll_surplus')],
  packOffers:[
   {offerId:'buffoon',catalogId:'buffoon-normal',price:known(4)},
   {offerId:'standard',catalogId:'standard-normal',price:known(4)},
  ]});
 const before=structuredClone(s),result=assessRunWithShopPlans(s);
 assert.equal(result.shop?.kind,'buy',JSON.stringify(result.shop));
 assert.equal(result.shop.offerId,'hologram');
 assert.equal(result.shop.moneyAfter,10);
 assert.deepEqual(result.shopComparison?.preferred?.steps,['Compra Hologram']);
 assert.ok(result.shopComparison?.plans.some(plan=>plan.balance===13
  &&plan.steps.join(' → ')==='Compra Hologram → Vende Hologram'));
 assert.deepEqual(s,before);

 const bought=success(applyShopAction(s,{type:'buy',offerId:'hologram',instanceId:'owned-from-shop'},
  {expectedRevision:s.revision,updatedAt})).state;
 assert.equal(bought.schemaVersion,'0.2');
 const after=assessRunWithShopPlans(bought);
 assert.equal(after.shop?.kind,'hold');
 assert.match(after.shop.reason,/Conserva Hologram/);
 assert.deepEqual(after.shopComparison?.preferred?.steps,['Conserva y sal']);
});

test('an immediate Hologram sale remains an option when it reaches a higher interest tier or pays for Standard',()=>{
 const s=setup([card('A','S',500)],12);
 s.observed.shop=known({...stock,cardOffers:[{...offer('hologram',0),couponed:true}],
  packOffers:[{offerId:'standard',catalogId:'standard-normal',price:known(4)}]});
 const interest=assessRunWithShopPlans(s);
 assert.equal(interest.shop?.kind,'plan');
 assert.deepEqual(interest.shopComparison?.preferred?.steps,['Compra Hologram','Vende Hologram']);
 assert.equal(interest.shop.moneyAfter,15);

 s.observed.money=known(5);
 assert.equal(s.observed.shop.status,'known');
 s.observed.shop.value.packOffers=[{offerId:'standard',catalogId:'standard-jumbo',price:known(6)}];
 const funds=assessRunWithShopPlans(s);
 assert.equal(funds.shop?.kind,'plan');
 assert.deepEqual(funds.shopComparison?.preferred?.steps,['Compra Hologram','Vende Hologram']);
 assert.equal(funds.shop.moneyAfter,8);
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

test('Lote-01 fixes: $0 reroll never wipes Constellation or Planets, Planets trigger with Constellation/primary hand, full-slot swaps, full-slot surplus reroll, and Ante 8 final shop spend',()=>{
 const makeFallbackShop=(ante:number,kind:'small'|'big'|'boss',balance:number):GameStateV02=>{
  const s=setup(standardDeck(),balance);
  s.observed.deck=unknown;
  s.observed.nextBlind=known({ante,kind,bossId:known(kind==='boss'?'crimson_heart':'none'),target:known(ante>=8?100000:5000),reward:known(kind==='boss'?5:4)});
  s.observed.lastCleared=known({ante:kind==='small'?Math.max(1,ante-1):ante,kind:kind==='small'?'boss':kind==='big'?'small':'big'});
  if(s.phase==='shop')s.phaseData={origin:structuredClone(s.observed.lastCleared)};
  return s;
 };

 // 1. $0 reroll (Chaos the Clown) must buy Constellation BEFORE rerolling, even if another shelf joker has unknown fit.
 const sFreeReroll=makeFallbackShop(2,'boss',43);
 sFreeReroll.observed.jokers=known([
  freshJokerInstance('red_card','j-red','base',sFreeReroll),
  freshJokerInstance('chaos','j-chaos','base',sFreeReroll),
 ]);
 assert.equal(sFreeReroll.observed.jokerContext?.status,'known');
 sFreeReroll.observed.jokerContext.value.visibleRerollCost=known(0);
 sFreeReroll.observed.jokerContext.value.rerollCost=known(0);
 sFreeReroll.observed.shop=known({...stock,cardOffers:[offer('raised_fist',5),offer('constellation',6)]});
 const r1=assessRunWithShopPlans(sFreeReroll);
 assert.equal(r1.shop?.kind,'plan');
 if(r1.shop?.kind==='plan')assert.match(r1.shop.title,/Compra Constellation/);

 // Once Constellation is gone and nothing valuable remains on the shelf, $0 reroll fires cleanly.
 sFreeReroll.observed.shop=known({...stock,cardOffers:[offer('raised_fist',5)]});
 assert.equal(assessRunWithShopPlans(sFreeReroll).shop?.kind,'reroll');

 // 2. Constellation buys $3 Planets directly even with unknown x100 counter AND even when $0 reroll is active.
 const sConst=makeFallbackShop(4,'big',52);
 const constJoker=freshJokerInstance('constellation','j-const','base',sConst);
 constJoker.counters.x100=unknown;
 sConst.observed.jokers=known([constJoker,freshJokerInstance('chaos','j-chaos','base',sConst)]);
 assert.equal(sConst.observed.jokerContext?.status,'known');
 sConst.observed.jokerContext.value.visibleRerollCost=known(0);
 sConst.observed.jokerContext.value.rerollCost=known(0);
 sConst.observed.shop=known({...stock,cardOffers:[consumable('c_earth','Earth'),offer('runner',5)]});
 const r2=assessRunWithShopPlans(sConst);
 assert.equal(r2.shop?.kind,'plan');
 if(r2.shop?.kind==='plan'){
  assert.equal(r2.shop.title,'Compra y usa Earth');
  assert.deepEqual(r2.shop.visiblePurchase,{offerId:'c_earth',kind:'consumable'});
 }

 // 3. Committed primary hand (even with modified/unknown deck) buys matching Planet directly instead of hold.
 const sPrimary=makeFallbackShop(4,'small',35);
 sPrimary.observed.jokers=known([freshJokerInstance('mad','j-mad','base',sPrimary)]);
 assert.equal(sPrimary.observed.jokerContext?.status,'known');
 sPrimary.observed.jokerContext.value.handCounts={...sPrimary.observed.jokerContext.value.handCounts,two_pair:known(14)};
 sPrimary.observed.shop=known({...stock,cardOffers:[consumable('c_uranus','Uranus')]});
 const r3=assessRunWithShopPlans(sPrimary);
 assert.equal(r3.shop?.kind,'plan');
 if(r3.shop?.kind==='plan')assert.equal(r3.shop.title,'Compra y usa Uranus');

 // 4. Full joker slots (5/5): recommends sell -> buy upgrade (and overrides late-game Spectral Pack in Ante 8!).
 const sSwap=makeFallbackShop(8,'small',97);
 sSwap.observed.jokers=known([
  freshJokerInstance('golden_joker','j-gold','base',sSwap),
  freshJokerInstance('fortune_teller','j-ft','base',sSwap),
  freshJokerInstance('steel_joker','j-steel','base',sSwap),
  freshJokerInstance('photograph','j-photo','base',sSwap),
  freshJokerInstance('ramen','j-ramen','base',sSwap),
 ]);
 sSwap.observed.shop=known({
  ...stock,
  cardOffers:[offer('blackboard',6)],
  packOffers:[{offerId:'spec-a8',catalogId:'spectral-normal',price:known(4)}],
 });
 const r4=assessRunWithShopPlans(sSwap);
 assert.equal(r4.shop?.kind,'plan');
 if(r4.shop?.kind==='plan')assert.match(r4.shop.title,/Vende .+ → Compra Blackboard/);

 // 5. Full joker slots + large surplus over $25 cap (with no good offers): recommends reroll ($5) instead of hold.
 const sSurplus=makeFallbackShop(5,'big',62);
 sSurplus.observed.jokers=known([
  freshJokerInstance('red_card','j-1','base',sSurplus),
  freshJokerInstance('blue_joker','j-2','base',sSurplus),
  freshJokerInstance('constellation','j-3','base',sSurplus),
  freshJokerInstance('campfire','j-4','base',sSurplus),
  freshJokerInstance('ramen','j-5','base',sSurplus),
 ]);
 assert.equal(sSurplus.observed.jokerContext?.status,'known');
 sSurplus.observed.jokerContext.value.visibleRerollCost=known(5);
 sSurplus.observed.jokerContext.value.rerollCost=known(5);
 sSurplus.observed.shop=known({...stock,cardOffers:[offer('joker',2)]});
 const r5=assessRunWithShopPlans(sSurplus);
 assert.equal(r5.shop?.kind,'reroll');
 assert.match(r5.shop.reason,/sobre el tope de interés/);

 // 6. Ante 8 final shop (before Boss): spends cash via reroll instead of hoarding $97, UNLESS Bull/Bootstraps is owned.
 const sFinal=makeFallbackShop(8,'boss',97);
 sFinal.observed.jokers=known([
  freshJokerInstance('supernova','j-1','base',sFinal),
  freshJokerInstance('steel_joker','j-2','base',sFinal),
  freshJokerInstance('photograph','j-3','base',sFinal),
  freshJokerInstance('ramen','j-4','base',sFinal),
  freshJokerInstance('blackboard','j-5','base',sFinal),
 ]);
 assert.equal(sFinal.observed.jokerContext?.status,'known');
 sFinal.observed.jokerContext.value.handCounts={...sFinal.observed.jokerContext.value.handCounts,two_pair:known(28)};
 sFinal.observed.jokerContext.value.visibleRerollCost=known(6);
 sFinal.observed.jokerContext.value.rerollCost=known(6);
 // Off-build planet (Mercury) must NOT suppress Ante 8 final spend or print "Si juegas Pareja".
 sFinal.observed.shop=known({...stock,cardOffers:[consumable('c_mercury','Mercury')]});
 const r6=assessRunWithShopPlans(sFinal);
 assert.equal(r6.shop?.kind,'reroll');
 assert.match(r6.shop.reason,/Última tienda antes del jefe final del Ante 8/);

 // With Bull owned in Ante 8 final shop at $25 (no surplus over $25 cap), does NOT blindly burn cash.
 const sBull=makeFallbackShop(8,'boss',25);
 sBull.observed.jokers=known([
  freshJokerInstance('bull','j-1','base',sBull),
  freshJokerInstance('steel_joker','j-2','base',sBull),
  freshJokerInstance('photograph','j-3','base',sBull),
  freshJokerInstance('ramen','j-4','base',sBull),
  freshJokerInstance('blackboard','j-5','base',sBull),
 ]);
 assert.equal(sBull.observed.jokerContext?.status,'known');
 sBull.observed.jokerContext.value.visibleRerollCost=known(6);
 sBull.observed.jokerContext.value.rerollCost=known(6);
 sBull.observed.shop=known({...stock,cardOffers:[offer('joker',2)]});
 assert.equal(assessRunWithShopPlans(sBull).shop?.kind,'hold');

 // 7. $0 Coupon Tag offers: always take $0 Planet and $0 non-rental non-eternal Joker into a free slot even with unknown deck.
 const sCoupon=makeFallbackShop(2,'boss',33);
 sCoupon.observed.jokers=known([freshJokerInstance('walkie_talkie','j-wt','base',sCoupon)]);
 sCoupon.observed.shop=known({...stock,cardOffers:[{...consumable('c_jupiter','Jupiter'),price:known(0),couponed:true},{...offer('odd_todd',0),couponed:true}]});
 const rCoupon1=assessRunWithShopPlans(sCoupon);
 assert.equal(rCoupon1.shop?.kind,'plan');
 if(rCoupon1.shop?.kind==='plan')assert.equal(rCoupon1.shop.title,'Compra y usa Jupiter');
 sCoupon.observed.shop=known({...stock,cardOffers:[{...offer('odd_todd',0),couponed:true}]});
 const rCoupon2=assessRunWithShopPlans(sCoupon);
 assert.equal(rCoupon2.shop?.kind,'plan');
 if(rCoupon2.shop?.kind==='plan')assert.equal(rCoupon2.shop.title,'Compra Odd Todd');

 // 8. Credit Card ($1) at $32 is excluded from surplus reinforcements -> solo $5 reroll fires directly.
 const sCredit=makeFallbackShop(2,'big',32);
 sCredit.observed.jokers=known([freshJokerInstance('banner','j-ban','base',sCredit),freshJokerInstance('business','j-bus','base',sCredit)]);
 assert.equal(sCredit.observed.jokerContext?.status,'known');
 sCredit.observed.jokerContext.value.visibleRerollCost=known(5);
 sCredit.observed.jokerContext.value.rerollCost=known(5);
 sCredit.observed.shop=known({...stock,cardOffers:[offer('credit_card',1)]});
 assert.equal(assessRunWithShopPlans(sCredit).shop?.kind,'reroll');
});

test('Sweep-v2 Round 3 fixes: surplus resource vouchers buy directly, full-slot swaps pick Egg over Abstract, and P7b skips full Buffoon & Stencil-breaking flat jokers',()=>{
 const makeFallbackShop=(ante:number,kind:'small'|'big'|'boss',balance:number):GameStateV02=>{
  const s=setup(standardDeck(),balance);
  s.observed.deck=unknown;
  s.observed.nextBlind=known({ante,kind,bossId:known(kind==='boss'?'crimson_heart':'none'),target:known(ante>=8?100000:5000),reward:known(kind==='boss'?5:4)});
  s.observed.lastCleared=known({ante:kind==='small'?Math.max(1,ante-1):ante,kind:kind==='small'?'boss':kind==='big'?'small':'big'});
  if(s.phase==='shop')s.phaseData={origin:structuredClone(s.observed.lastCleared)};
  return s;
 };

 // 1. P7a surplus voucher: Grabber ($10) at $56 ($31 over $25 cap) buys directly instead of compare stall.
 const sGrabber=makeFallbackShop(4,'small',56);
 sGrabber.observed.jokers=known([freshJokerInstance('mad','j-mad','base',sGrabber)]);
 sGrabber.observed.shop=known({
  ...stock,
  voucherOffers:[{offerId:'v-grab',catalogId:'v_grabber',price:known(10)}],
 });
 const rGrab=assessRunWithShopPlans(sGrabber);
 assert.equal(rGrab.shop?.kind,'plan');
 if(rGrab.shop?.kind==='plan'){
  assert.match(rGrab.shop.title,/Compra (Agarrador|Grabber)/i);
  assert.equal(rGrab.shop.moneyAfter,46);
  assert.deepEqual(rGrab.shop.visiblePurchase,{offerId:'v-grab',kind:'voucher'});
 }

 // 2. Full-slot swap without truncation bias: sells Egg (Tier 0, index 2) instead of Abstract Joker (Tier 1, index 0).
 const sEggSwap=makeFallbackShop(5,'big',42);
 const egg=freshJokerInstance('egg','j-egg','base',sEggSwap);
 egg.sellValue=known(15);
 sEggSwap.observed.jokers=known([
  freshJokerInstance('abstract_joker','j-abs','base',sEggSwap),
  freshJokerInstance('banner','j-ban','base',sEggSwap),
  egg,
  freshJokerInstance('fortune_teller','j-ft','base',sEggSwap),
  freshJokerInstance('jolly','j-jol','base',sEggSwap),
 ]);
 sEggSwap.observed.shop=known({...stock,cardOffers:[offer('ramen',6)]});
 const rSwap=assessRunWithShopPlans(sEggSwap);
 assert.equal(rSwap.shop?.kind,'plan');
 if(rSwap.shop?.kind==='plan'){
  assert.equal(rSwap.shop.title,'Vende Egg → Compra Ramen');
 }

 // 3. P7b with 5/5 full slots (without Red Card) skips Buffoon Pack ($4) in surplus and falls through to $5 reroll.
 const sFullBuffoon=makeFallbackShop(4,'big',42);
 sFullBuffoon.observed.jokers=known([
  freshJokerInstance('green_joker','j-1','base',sFullBuffoon),
  freshJokerInstance('blue_joker','j-2','base',sFullBuffoon),
  freshJokerInstance('constellation','j-3','base',sFullBuffoon),
  freshJokerInstance('campfire','j-4','base',sFullBuffoon),
  freshJokerInstance('ramen','j-5','base',sFullBuffoon),
 ]);
 assert.equal(sFullBuffoon.observed.jokerContext?.status,'known');
 sFullBuffoon.observed.jokerContext.value.visibleRerollCost=known(5);
 sFullBuffoon.observed.jokerContext.value.rerollCost=known(5);
 sFullBuffoon.observed.shop=known({
  ...stock,
  cardOffers:[offer('joker',2)],
  packOffers:[{offerId:'buf-full',catalogId:'buffoon-normal',price:known(4)}],
 });
 const rFullBuf=assessRunWithShopPlans(sFullBuffoon);
 assert.equal(rFullBuf.shop?.kind,'reroll');

 // 4. P7b with Stencil owned skips non-Tier-3 flat jokers so Stencil XMult isn't lowered.
 const sStencil=makeFallbackShop(3,'big',40);
 sStencil.observed.jokers=known([freshJokerInstance('stencil','j-sten','base',sStencil)]);
 assert.equal(sStencil.observed.jokerContext?.status,'known');
 sStencil.observed.jokerContext.value.visibleRerollCost=known(5);
 sStencil.observed.jokerContext.value.rerollCost=known(5);
 sStencil.observed.shop=known({...stock,cardOffers:[offer('jolly',3)]});
 const rStencil=assessRunWithShopPlans(sStencil);
 assert.equal(rStencil.shop?.kind,'reroll');
});

test('Sweep-v3 & Lote-03 fixes (run-diagnosis-1.7): P7a ignores unknown pendingTags, Baseball/dead-Stencil swap tiers, Photograph $1 interest loss, no premature scaling sale, and zero-Mult Seed Money / Red Card guards',()=>{
 const makeFallbackShop=(ante:number,kind:'small'|'big'|'boss',balance:number):GameStateV02=>{
  const s=setup(standardDeck(),balance);
  s.observed.deck=unknown;
  s.observed.nextBlind=known({ante,kind,bossId:known(kind==='boss'?'crimson_heart':'none'),target:known(ante>=8?100000:5000),reward:known(kind==='boss'?5:4)});
  s.observed.lastCleared=known({ante:kind==='small'?Math.max(1,ante-1):ante,kind:kind==='small'?'boss':kind==='big'?'small':'big'});
  if(s.phase==='shop')s.phaseData={origin:structuredClone(s.observed.lastCleared)};
  return s;
 };

 // 1. P7a buys Paint Brush ($10) at $38 even when pendingTags is unknown after an earlier blind skip.
 const sUnknownTags=makeFallbackShop(3,'big',38);
 sUnknownTags.observed.jokers=known([
  freshJokerInstance('shortcut','j-1','base',sUnknownTags),
  freshJokerInstance('stencil','j-2','base',sUnknownTags),
  freshJokerInstance('crazy','j-3','base',sUnknownTags),
 ]);
 assert.equal(sUnknownTags.observed.jokerContext?.status,'known');
 sUnknownTags.observed.jokerContext.value.tags=unknown;
 sUnknownTags.observed.shop=known({
  ...stock,
  cardOffers:[offer('loyalty_card',5)],
  voucherOffers:[{offerId:'v-pb',catalogId:'v_paint_brush',price:known(10)}],
 });
 const rPb=assessRunWithShopPlans(sUnknownTags);
 assert.equal(rPb.shop?.kind,'plan');
 if(rPb.shop?.kind==='plan')assert.deepEqual(rPb.shop.visiblePurchase,{offerId:'v-pb',kind:'voucher'});

 // 2. Full-slot swap keeps Baseball Card (Tier 3 xMult) and sells cheap Sly Joker (Tier 1) for Hologram.
 const sBaseball=makeFallbackShop(4,'boss',38);
 sBaseball.observed.jokers=known([
  freshJokerInstance('sly','j-1','base',sBaseball),
  freshJokerInstance('mad','j-2','base',sBaseball),
  freshJokerInstance('baseball','j-3','base',sBaseball),
  freshJokerInstance('ramen','j-4','base',sBaseball),
  freshJokerInstance('photograph','j-5','base',sBaseball),
 ]);
 sBaseball.observed.shop=known({...stock,cardOffers:[offer('hologram',7)]});
 const rBase=assessRunWithShopPlans(sBaseball);
 assert.equal(rBase.shop?.kind,'plan');
 if(rBase.shop?.kind==='plan')assert.equal(rBase.shop.title,'Vende Sly Joker → Compra Hologram');

 // 3. Core xMult (Photograph $5 at $29 in Ante 3 with 4/5 slots) allows $1 interest loss instead of holding.
 const sPhoto=makeFallbackShop(3,'boss',29);
 sPhoto.observed.jokers=known([
  freshJokerInstance('ramen','j-1','base',sPhoto),
  freshJokerInstance('joker','j-2','base',sPhoto),
  freshJokerInstance('gros_michel','j-3','base',sPhoto),
  freshJokerInstance('bull','j-4','base',sPhoto),
 ]);
 sPhoto.observed.shop=known({...stock,cardOffers:[offer('juggler',4),offer('photograph',5)]});
 const rPhoto=assessRunWithShopPlans(sPhoto);
 assert.equal(rPhoto.shop?.kind,'plan');
 if(rPhoto.shop?.kind==='plan')assert.equal(rPhoto.shop.title,'Compra Photograph');

 // 4. Ante 2 build with 0 Mult jokers does NOT lock into Seed Money for +$1 gain AND buys Red Card over Seance compare stall.
 const sNoMult=makeFallbackShop(2,'big',46);
 sNoMult.observed.jokers=known([
  freshJokerInstance('banner','j-1','base',sNoMult),
  freshJokerInstance('business','j-2','base',sNoMult),
  freshJokerInstance('sixth_sense','j-3','base',sNoMult),
 ]);
 sNoMult.observed.shop=known({
  ...stock,
  cardOffers:[offer('campfire',9)],
  voucherOffers:[{offerId:'v-sm',catalogId:'v_seed_money',price:known(10)}],
 });
 const rNoMult=assessRunWithShopPlans(sNoMult);
 assert.equal(rNoMult.shop?.kind,'plan');
 if(rNoMult.shop?.kind==='plan')assert.equal(rNoMult.shop.title,'Compra Campfire');

 const sRedCard=makeFallbackShop(2,'boss',34);
 sRedCard.observed.jokers=known([freshJokerInstance('runner','j-1','base',sRedCard)]);
 sRedCard.observed.shop=known({...stock,cardOffers:[offer('seance',6),offer('red_card',5)]});
 const rRedCard=assessRunWithShopPlans(sRedCard);
 assert.equal(rRedCard.shop?.kind,'plan');
 if(rRedCard.shop?.kind==='plan')assert.equal(rRedCard.shop.title,'Compra Red Card');

 // 5. Ante 1 simulated shop with open slots never sells Fortune Teller solely to cross a $5 interest tier.
 const sFT=setup(standardDeck(),14);
 sFT.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_psychic'),target:known(600),reward:known(5)});
 sFT.observed.jokers=known([freshJokerInstance('fortune_teller','j-ft','base',sFT)]);
 sFT.observed.shop=known({...stock,cardOffers:[]});
 const rFT=assessRunWithShopPlans(sFT);
 assert.notEqual(rFT.shop?.kind==='plan'?rFT.shop.title:'','Vende Fortune Teller');
});

test('Lote-04 fixes (run-diagnosis-1.7): time-consistent swaps never sell Rocket for Ancient/Baron/Obelisk, buys Reroll Surplus in surplus, scales reroll cap with Flash/cash, and reinforces 2/5 Ante 2 pre-Boss',()=>{
 const makeFallbackShop=(ante:number,kind:'small'|'big'|'boss',balance:number):GameStateV02=>{
  const s=setup(standardDeck(),balance);
  s.observed.deck=unknown;
  s.observed.nextBlind=known({ante,kind,bossId:known(kind==='boss'?'the_pillar':'none'),target:known(ante>=8?100000:5000),reward:known(kind==='boss'?5:4)});
  s.observed.lastCleared=known({ante:kind==='small'?Math.max(1,ante-1):ante,kind:kind==='small'?'boss':kind==='big'?'small':'big'});
  if(s.phase==='shop')s.phaseData={origin:structuredClone(s.observed.lastCleared)};
  return s;
 };

 // 1. Full 5/5 roster with Rocket + Ancient Joker/Baron/Obelisk on shelf does NOT sell Rocket just to abandon step 2.
 const sTrapSwap=makeFallbackShop(6,'boss',66);
 sTrapSwap.observed.jokers=known([
  freshJokerInstance('rocket','j-1','base',sTrapSwap),
  freshJokerInstance('ride_the_bus','j-2','base',sTrapSwap),
  freshJokerInstance('flash','j-3','base',sTrapSwap),
  freshJokerInstance('photograph','j-4','base',sTrapSwap),
  freshJokerInstance('red_card','j-5','base',sTrapSwap),
 ]);
 assert.equal(sTrapSwap.observed.jokerContext?.status,'known');
 sTrapSwap.observed.jokerContext.value.visibleRerollCost=known(7);
 sTrapSwap.observed.jokerContext.value.rerollCost=known(7);
 sTrapSwap.observed.shop=known({...stock,cardOffers:[offer('ancient',8),offer('baron',8)]});
 const rTrap=assessRunWithShopPlans(sTrapSwap);
 assert.equal(rTrap.shop?.kind,'reroll','Must reroll instead of selling Rocket for conditional Ancient/Baron');

 // 2. Surplus scaling voucher (Reroll Surplus $10 at $59) is bought directly instead of rerolling past it.
 const sRerollSurplus=makeFallbackShop(3,'big',59);
 sRerollSurplus.observed.jokers=known([
  freshJokerInstance('rocket','j-1','base',sRerollSurplus),
  freshJokerInstance('mail','j-2','base',sRerollSurplus),
  freshJokerInstance('mystic_summit','j-3','base',sRerollSurplus),
  freshJokerInstance('ride_the_bus','j-4','base',sRerollSurplus),
  freshJokerInstance('flash','j-5','base',sRerollSurplus),
 ]);
 sRerollSurplus.observed.shop=known({
  ...stock,
  voucherOffers:[{offerId:'v-rs',catalogId:'v_reroll_surplus',price:known(10)}],
 });
 const rRs=assessRunWithShopPlans(sRerollSurplus);
 assert.equal(rRs.shop?.kind,'plan');
 if(rRs.shop?.kind==='plan')assert.deepEqual(rRs.shop.visiblePurchase,{offerId:'v-rs',kind:'voucher'});

 // 3. High surplus ($59) with $8 reroll (and Flash Card) rerolls instead of excess_cash_hold.
 const sHighReroll=makeFallbackShop(5,'boss',59);
 sHighReroll.observed.jokers=known([
  freshJokerInstance('rocket','j-1','base',sHighReroll),
  freshJokerInstance('mystic_summit','j-2','base',sHighReroll),
  freshJokerInstance('ride_the_bus','j-3','base',sHighReroll),
  freshJokerInstance('flash','j-4','base',sHighReroll),
  freshJokerInstance('photograph','j-5','base',sHighReroll),
 ]);
 assert.equal(sHighReroll.observed.jokerContext?.status,'known');
 sHighReroll.observed.jokerContext.value.visibleRerollCost=known(8);
 sHighReroll.observed.jokerContext.value.rerollCost=known(8);
 sHighReroll.observed.shop=known({...stock,cardOffers:[offer('mime',5)]});
 assert.equal(assessRunWithShopPlans(sHighReroll).shop?.kind,'reroll');

 // 4. Ante 2 pre-Boss thin roster (2/5: Vampire + Abstract at $26) buys cheap ready Foil Joker ($4 -> $22) instead of holding.
 const sPreBoss=makeFallbackShop(2,'boss',26);
 sPreBoss.observed.jokers=known([
  freshJokerInstance('vampire','j-1','base',sPreBoss),
  freshJokerInstance('abstract_joker','j-2','base',sPreBoss),
 ]);
 sPreBoss.observed.shop=known({...stock,cardOffers:[{...offer('joker',4),edition:known('foil')}]});
 const rPreBoss=assessRunWithShopPlans(sPreBoss);
 assert.equal(rPreBoss.shop?.kind,'plan');
 if(rPreBoss.shop?.kind==='plan'){
  assert.equal(rPreBoss.shop.title,'Compra Joker');
  assert.equal(rPreBoss.shop.moneyAfter,22);
 }
});

test('Lote-05 Tier-1 fixes (run-diagnosis-1.8): owned Hieroglyph unlocks Hermit/swaps/packs, Stencil guards Campfire, tied Planets buy at 0 loss, Telescope alignment, Hieroglyph voucher buy, and escalated reroll floor',()=>{
 const makeFallbackShop=(ante:number,kind:'small'|'big'|'boss',balance:number):GameStateV02=>{
  const s=setup(standardDeck(),balance);
  s.observed.deck=unknown;
  s.observed.nextBlind=known({ante,kind,bossId:known(kind==='boss'?'the_plant':'none'),target:known(ante>=8?100000:10000),reward:known(kind==='boss'?5:4)});
  s.observed.lastCleared=known({ante:kind==='small'?Math.max(1,ante-1):ante,kind:kind==='small'?'boss':kind==='big'?'small':'big'});
  if(s.phase==='shop')s.phaseData={origin:structuredClone(s.observed.lastCleared)};
  return s;
 };
 const handBasesWith=(overrides:Partial<Record<keyof typeof HAND_BASES,{chips:number;mult:number;level:number}>>)=>{
  const values=Object.fromEntries(Object.entries(HAND_BASES).map(([k,v])=>[k,known({...v,level:1})])) as Record<keyof typeof HAND_BASES,ReturnType<typeof known<{chips:number;mult:number;level:number}>>>;
  for(const [k,v] of Object.entries(overrides))if(v)values[k as keyof typeof HAND_BASES]=known(v);
  return known({values});
 };

 // 1. Owned v_hieroglyph no longer triggers unsupported_modifier: buys The Hermit ($3 -> +$17 net)!
 const sHiero=makeFallbackShop(4,'big',37);
 sHiero.observed.outOfScope=known({vouchers:['v_paint_brush','v_hieroglyph'],consumables:[],pendingTags:[],otherModifiers:[]});
 sHiero.observed.resources.handsPerRound=known(3); // red deck 4 - 1 (hieroglyph) = 3
 sHiero.observed.resources.handSize=known(9);
 sHiero.observed.jokers=known([
  freshJokerInstance('smiley','j-1','base',sHiero),
  freshJokerInstance('photograph','j-2','base',sHiero),
  freshJokerInstance('gros_michel','j-3','base',sHiero),
  freshJokerInstance('stencil','j-4','base',sHiero),
  freshJokerInstance('chaos','j-5','base',sHiero),
 ]);
 sHiero.observed.shop=known({...stock,cardOffers:[consumable('c_hermit','El ermitaño')]});
 const rHermit=assessRunWithShopPlans(sHiero);
 assert.equal(rHermit.shop?.kind,'plan');
 if(rHermit.shop?.kind==='plan')assert.deepEqual(rHermit.shop.visiblePurchase,{offerId:'c_hermit',kind:'consumable'});

 // 2. Owned v_hieroglyph + Hologram recommends Standard Pack ($4) instead of reroll/hold!
 const sHoloStd=makeFallbackShop(6,'big',41);
 sHoloStd.observed.outOfScope=known({vouchers:['v_paint_brush','v_hieroglyph','v_seed_money'],consumables:[],pendingTags:[],otherModifiers:[]});
 sHoloStd.observed.resources.handsPerRound=known(3); // red deck 4 - 1 (hieroglyph) = 3
 sHoloStd.observed.resources.handSize=known(9);
 sHoloStd.observed.jokers=known([
  freshJokerInstance('photograph','j-1','base',sHoloStd),
  freshJokerInstance('blue_joker','j-2','base',sHoloStd),
  freshJokerInstance('abstract_joker','j-3','base',sHoloStd),
  freshJokerInstance('constellation','j-4','base',sHoloStd),
  freshJokerInstance('hologram','j-5','base',sHoloStd),
 ]);
 sHoloStd.observed.shop=known({...stock,packOffers:[{offerId:'std-1',catalogId:'standard-normal',price:known(4)}]});
 const rStd=assessRunWithShopPlans(sHoloStd);
 assert.equal(rStd.shop?.kind,'pack');
 if(rStd.shop?.kind==='pack')assert.equal(rStd.shop.offerId,'std-1');

 // 3. Joker Stencil at 4/5 slots must NOT buy Campfire ($9) into slot 5/5 (dropping Stencil X2 -> X1).
 const sStencil=makeFallbackShop(3,'boss',35);
 sStencil.observed.jokers=known([
  freshJokerInstance('smiley','j-1','base',sStencil),
  freshJokerInstance('photograph','j-2','base',sStencil),
  freshJokerInstance('stencil','j-3','base',sStencil),
  freshJokerInstance('chaos','j-4','base',sStencil),
 ]);
 sStencil.observed.shop=known({...stock,cardOffers:[offer('campfire',9)]});
 const rStencil=assessRunWithShopPlans(sStencil);
 assert.notEqual(rStencil.shop?.kind==='plan'?rStencil.shop.visiblePurchase?.offerId:null,'campfire');

 // 4. Tied top-level hands (Pair L3 & Two Pair L3) still buy Mercury ($3) at $30 with zero interest loss.
 const sTied=makeFallbackShop(3,'boss',30);
 sTied.observed.jokers=known([
  freshJokerInstance('smiley','j-1','base',sTied),
  freshJokerInstance('photograph','j-2','base',sTied),
  freshJokerInstance('stencil','j-3','base',sTied),
  freshJokerInstance('chaos','j-4','base',sTied),
 ]);
 sTied.observed.handBases=handBasesWith({pair:{chips:40,mult:4,level:3},two_pair:{chips:60,mult:4,level:3}});
 sTied.observed.shop=known({...stock,cardOffers:[consumable('c_mercury','Mercurio')]});
 const rTied=assessRunWithShopPlans(sTied);
 assert.equal(rTied.shop?.kind,'plan');
 if(rTied.shop?.kind==='plan')assert.deepEqual(rTied.shop.visiblePurchase,{offerId:'c_mercury',kind:'consumable'});

 // 5. Escalated $7 reroll at $32 (owning Chaos) holds instead of draining down to $25 with $0 buying power.
 const sRerollCap=makeFallbackShop(5,'big',32);
 sRerollCap.observed.jokers=known([
  freshJokerInstance('smiley','j-1','base',sRerollCap),
  freshJokerInstance('photograph','j-2','base',sRerollCap),
  freshJokerInstance('chaos','j-3','base',sRerollCap),
  freshJokerInstance('abstract_joker','j-4','base',sRerollCap),
  freshJokerInstance('hologram','j-5','base',sRerollCap),
 ]);
 assert.equal(sRerollCap.observed.jokerContext?.status,'known');
 sRerollCap.observed.jokerContext.value.visibleRerollCost=known(7);
 sRerollCap.observed.jokerContext.value.rerollCost=known(7);
 sRerollCap.observed.shop=known({...stock,cardOffers:[offer('lusty_joker',5)]});
 assert.equal(assessRunWithShopPlans(sRerollCap).shop?.kind,'hold');

 // 6. Misaligned Telescope (most-played High Card L2 while Pair/Two Pair are L4) is NOT auto-bought.
 const sTele=makeFallbackShop(5,'big',47);
 sTele.observed.jokers=known([
  freshJokerInstance('smiley','j-1','base',sTele),
  freshJokerInstance('photograph','j-2','base',sTele),
  freshJokerInstance('chaos','j-3','base',sTele),
  freshJokerInstance('hologram','j-4','base',sTele),
 ]);
 sTele.observed.handBases=handBasesWith({two_pair:{chips:80,mult:5,level:4},pair:{chips:55,mult:5,level:4},high_card:{chips:15,mult:2,level:2}});
 assert.equal(sTele.observed.jokerContext?.status,'known');
 sTele.observed.jokerContext.value.handCounts={...sTele.observed.jokerContext.value.handCounts,high_card:known(10),two_pair:known(4),pair:known(3)};
 sTele.observed.shop=known({...stock,voucherOffers:[{offerId:'v-tele',catalogId:'v_telescope',price:known(10)}]});
 const rTele=assessRunWithShopPlans(sTele);
 assert.notEqual(rTele.shop?.kind==='plan'?rTele.shop.visiblePurchase?.offerId:null,'v-tele');

 // 7. Hieroglyph ($10) in Blue Deck (H=5) at Ante 4 with $40 surplus is recommended directly.
 const sBuyHiero=makeFallbackShop(4,'small',40);
 sBuyHiero.observed.deckId=known('blue');
 sBuyHiero.observed.resources.handsPerRound=known(5);
 sBuyHiero.observed.resources.discardsPerRound=known(3);
 sBuyHiero.observed.jokers=known([
  freshJokerInstance('smiley','j-1','base',sBuyHiero),
  freshJokerInstance('photograph','j-2','base',sBuyHiero),
  freshJokerInstance('stencil','j-3','base',sBuyHiero),
  freshJokerInstance('chaos','j-4','base',sBuyHiero),
 ]);
 sBuyHiero.observed.shop=known({...stock,voucherOffers:[{offerId:'v-hiero',catalogId:'v_hieroglyph',price:known(10)}]});
 const rBuyHiero=assessRunWithShopPlans(sBuyHiero);
 assert.equal(rBuyHiero.shop?.kind,'plan');
 if(rBuyHiero.shop?.kind==='plan')assert.deepEqual(rBuyHiero.shop.visiblePurchase,{offerId:'v-hiero',kind:'voucher'});
});

test('Lote-05 p02 fixes (run-diagnosis-1.9): unified scorer picks Hologram over Ice Cream, buys $1 Hologram playing cards, buys $2 Emperor/Priestess with 2 free slots, buys early Stencil X4, and never liquidates Mail-In Rebate with open slots',()=>{
 const makeFallbackShop=(ante:number,kind:'small'|'big'|'boss',balance:number):GameStateV02=>{
  const s=setup(standardDeck(),balance);
  s.observed.deck=unknown;
  s.observed.nextBlind=known({ante,kind,bossId:known(kind==='boss'?'the_water':'none'),target:known(ante>=8?100000:10000),reward:known(kind==='boss'?5:4)});
  s.observed.lastCleared=known({ante:kind==='small'?Math.max(1,ante-1):ante,kind:kind==='small'?'boss':kind==='big'?'small':'big'});
  if(s.phase==='shop')s.phaseData={origin:structuredClone(s.observed.lastCleared)};
  return s;
 };

 // 1. Ice Cream ($6) must NEVER preempt Hologram ($5) in Ante 4 (#129), and decaying Ice Cream is skipped in Ante 5 with Blue Joker (#163).
 const sHoloVsIce=makeFallbackShop(4,'boss',51);
 sHoloVsIce.observed.jokers=known([
  freshJokerInstance('blue_joker','j-1','base',sHoloVsIce),
  freshJokerInstance('red_card','j-2','base',sHoloVsIce),
  freshJokerInstance('gros_michel','j-3','base',sHoloVsIce),
  freshJokerInstance('cloud_9','j-4','base',sHoloVsIce),
 ]);
 sHoloVsIce.observed.shop=known({...stock,cardOffers:[offer('ice_cream',5),offer('hologram',7)]});
 const rHolo=assessRunWithShopPlans(sHoloVsIce);
 assert.equal(rHolo.shop?.kind,'plan');
 if(rHolo.shop?.kind==='plan')assert.deepEqual(rHolo.shop.visiblePurchase,{offerId:'hologram',kind:'joker'});

 const sIceLate=makeFallbackShop(5,'big',43);
 sIceLate.observed.jokers=known([
  freshJokerInstance('blue_joker','j-1','base',sIceLate),
  freshJokerInstance('red_card','j-2','base',sIceLate),
  freshJokerInstance('cloud_9','j-3','base',sIceLate),
  freshJokerInstance('hologram','j-4','base',sIceLate),
 ]);
 sIceLate.observed.shop=known({...stock,cardOffers:[offer('ice_cream',5)]});
 assert.notEqual(assessRunWithShopPlans(sIceLate).shop?.kind==='plan'
  ?(assessRunWithShopPlans(sIceLate).shop as Extract<ShopRecommendation,{kind:'plan'}>).visiblePurchase?.offerId:null,'ice_cream');

 // 2. Magic Trick $1 playing card on shelf with Hologram is bought instead of hold/reroll (#164/#217/#242).
 const sMagic=makeFallbackShop(6,'boss',44);
 sMagic.observed.jokers=known([
  freshJokerInstance('blue_joker','j-1','base',sMagic),
  freshJokerInstance('red_card','j-2','base',sMagic),
  freshJokerInstance('cloud_9','j-3','base',sMagic),
  freshJokerInstance('hologram','j-4','base',sMagic),
  freshJokerInstance('steel_joker','j-5','base',sMagic),
 ]);
 sMagic.observed.shop=known({...stock,cardOffers:[
  offer('popcorn',4),
  {offerId:'card-ks',catalogId:'S_K',label:'Base Card',kind:'unsupported',price:known(1),edition:known('base'),stickers:known([])},
 ]});
 const rMagic=assessRunWithShopPlans(sMagic);
 assert.equal(rMagic.shop?.kind,'plan');
 if(rMagic.shop?.kind==='plan')assert.deepEqual(rMagic.shop.visiblePurchase,{offerId:'card-ks',kind:'playing_card'});

 // 3. Zero-risk discounted Emperor ($2) with 2 free consumable slots is bought & used (#145/#174).
 const sEmp=makeFallbackShop(5,'small',33);
 sEmp.observed.jokers=known([
  freshJokerInstance('blue_joker','j-1','base',sEmp),
  freshJokerInstance('red_card','j-2','base',sEmp),
  freshJokerInstance('gros_michel','j-3','base',sEmp),
  freshJokerInstance('cloud_9','j-4','base',sEmp),
  freshJokerInstance('hologram','j-5','base',sEmp),
 ]);
 assert.equal(sEmp.observed.jokerContext?.status,'known');
 sEmp.observed.jokerContext.value.consumables=known([]);
 sEmp.observed.jokerContext.value.consumableSlots=known(2);
 sEmp.observed.shop=known({...stock,cardOffers:[{...consumable('c_emperor','El emperador'),price:known(2)}]});
 const rEmp=assessRunWithShopPlans(sEmp);
 assert.equal(rEmp.shop?.kind,'plan');
 if(rEmp.shop?.kind==='plan')assert.deepEqual(rEmp.shop.visiblePurchase,{offerId:'c_emperor',kind:'consumable'});

 // 4. Early Joker Stencil ($8 -> X4 Mult) in Ante 1 at $16 with only Mail-In Rebate is bought (#18).
 const sEarlyStencil=makeFallbackShop(1,'boss',16);
 sEarlyStencil.observed.jokers=known([freshJokerInstance('mail','j-1','base',sEarlyStencil)]);
 sEarlyStencil.observed.shop=known({...stock,cardOffers:[offer('burglar',6),offer('stencil',8)]});
 const rEarlyStencil=assessRunWithShopPlans(sEarlyStencil);
 assert.equal(rEarlyStencil.shop?.kind,'plan');
 if(rEarlyStencil.shop?.kind==='plan')assert.deepEqual(rEarlyStencil.shop.visiblePurchase,{offerId:'stencil',kind:'joker'});

 // 5. Mail-In Rebate is never sold for $2 with 3 open slots just to bump 1-round interest (#25).
 const sMail=setup([card('A','S',500)],14);
 sMail.observed.jokers=known([
  freshJokerInstance('mail','j-mail','base',sMail),
  freshJokerInstance('stencil','j-stencil','holographic',sMail),
 ]);
 sMail.observed.shop=known({...stock,cardOffers:[]});
 const rMail=assessRunWithShopPlans(sMail);
 assert.equal(rMail.shop?.kind,'hold');
});

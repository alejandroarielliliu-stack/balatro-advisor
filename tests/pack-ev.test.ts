import assert from 'node:assert/strict';
import test from 'node:test';
import {
 PACK_POOL_CONSTANTS,
 arcanaDirectCashEv,
 bestPackEvRecommendation,
 evaluatePackOfferEv,
 evaluateShopPackEvs,
 hypergeomAtLeastOne,
} from '../src/advisor/pack-ev.js';
import {HAND_BASES,standardDeck} from '../src/catalog/initial.js';
import type {Card,HandId} from '../src/catalog/initial.js';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import type {CurrentShop,GameStateV02,JokerInstance} from '../src/state/model.js';
import {known,success} from './helpers.js';

const updatedAt='2026-12-19T06:40:00Z';
const emptyShop:CurrentShop={shopId:'pack-ev-shop',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]};

function shopState(options:{
 deckId?:string;
 stakeId?:string;
 money?:number;
 ante?:number;
 originKind?:'small'|'big'|'boss';
 nextKind?:'small'|'big'|'boss';
 bossId?:string;
 jokers?:string[];
 vouchers?:string[];
 handCounts?:Partial<Record<HandId,number>>;
 packOffers?:CurrentShop['packOffers'];
 cards?:Card[];
}={}):GameStateV02 {
 const deckId=options.deckId??'red',stakeId=options.stakeId??'white',money=options.money??10;
 const newRun=success(createNewRun({runId:`pack-ev-${deckId}-${stakeId}`,deckId,stakeId,updatedAt,profileConfirmed:true}));
 const step={updatedAt,inventory:{unchanged:true as const}};
 const played=success(applyRunProgress(newRun,{type:'enter_round'},{...step,expectedRevision:newRun.revision})).state;
 const shop=success(applyRunProgress(played,{type:'record_cashout',amount:0,jokerUpdates:[]},{...step,expectedRevision:played.revision})).state;
 assert.equal(shop.schemaVersion,'0.2');
 shop.observed.money=known(money);
 if(options.cards)shop.observed.deck=known({cards:options.cards});
 const ante=options.ante??1;
 const originKind=options.originKind??(ante===1?'small':'big');
 const nextKind=options.nextKind??(originKind==='small'?'big':originKind==='big'?'boss':'small');
 const nextAnte=originKind==='boss'?ante+1:ante;
 shop.phaseData={origin:known({ante,kind:originKind})};
 shop.observed.lastCleared=known({ante,kind:originKind});
 shop.observed.nextBlind=known({
  ante:nextAnte,
  kind:nextKind,
  bossId:known(nextKind==='boss'?(options.bossId??'the_hook'):'none'),
  target:known(nextKind==='boss'?600:450),
  reward:known(nextKind==='boss'?5:4),
 });
 if(options.vouchers){
  const cur=shop.observed.outOfScope.status==='known'
   ?shop.observed.outOfScope.value
   :{vouchers:[],consumables:[],pendingTags:[],otherModifiers:[]};
  shop.observed.outOfScope=known({...cur,vouchers:[...new Set([...cur.vouchers,...options.vouchers])]});
 }
 if(options.jokers){
  const owned:JokerInstance[]=options.jokers.map((id,i)=>freshJokerInstance(id,`j-${i}`,'base',shop));
  shop.observed.jokers=known(owned);
 }
 if(options.handCounts&&shop.observed.jokerContext?.status==='known'){
  const counts=Object.fromEntries(
   (Object.keys(HAND_BASES) as HandId[]).map(h=>[h,known(options.handCounts?.[h]??0)])
  ) as Record<HandId,ReturnType<typeof known<number>>>;
  shop.observed.jokerContext=known({...shop.observed.jokerContext.value,handCounts:counts});
 }
 shop.observed.shop=known({...emptyShop,packOffers:options.packOffers??[]});
 return shop;
}

test('pack-ev math: hypergeomAtLeastOne and arcanaDirectCashEv match exact closed-form 1.0.1o formulas',()=>{
 // Exact hypergeometric boundary & finite-pool checks
 assert.equal(hypergeomAtLeastOne(22,0,3),0);
 assert.equal(hypergeomAtLeastOne(22,2,0),0);
 assert.equal(hypergeomAtLeastOne(9,1,9),1);
 // 9-planet pool, 1 target, 3 draws (Normal Celestial): 1 - (8*7*6)/(9*8*7) = 3/9 = 1/3
 assert.ok(Math.abs(hypergeomAtLeastOne(9,1,3)-1/3)<1e-12);
 // 9-planet pool, 1 target, 5 draws (Jumbo/Mega Celestial): 5/9
 assert.ok(Math.abs(hypergeomAtLeastOne(9,1,5)-5/9)<1e-12);
 // 22-tarot pool, 2 econ targets (Hermit+Temperance), 3 draws: 1 - (20*19*18)/(22*21*20)
 const expectedEcon3=1-(20*19*18)/(22*21*20);
 assert.ok(Math.abs(hypergeomAtLeastOne(22,2,3)-expectedEcon3)<1e-12);

 // Arcana direct cash EV: Normal (3, choose 1) at moneyAfter=$20, sellSum=$10
 // E = (3/22)*(20+10) - ((3*2)/(22*21))*min(20,10)
 const expectedNormal=(3/22)*30-((3*2)/(22*21))*10;
 assert.ok(Math.abs(arcanaDirectCashEv(3,1,20,10)-expectedNormal)<1e-12);
 // Mega (5, choose 2): can pick BOTH Hermit and Temperance, no overlap penalty!
 const expectedMega=(5/22)*(20+30);
 assert.ok(Math.abs(arcanaDirectCashEv(5,2,40,30)-expectedMega)<1e-12);
 // Respects Hermit $20 cap and Temperance $50 cap
 assert.ok(Math.abs(arcanaDirectCashEv(5,2,999,999)-(5/22)*(PACK_POOL_CONSTANTS.hermitCap+PACK_POOL_CONSTANTS.temperanceCap))<1e-12);
 // Zero money after & zero sell value -> $0 direct cash EV
 assert.equal(arcanaDirectCashEv(3,1,0,0),0);
});

test('pack-ev Buffoon: Gold Stake rental probability, Jumbo vs Normal bracket optimization, cap & slot gates',()=>{
 // Shop 1 Gold Stake at $7 with 0/5 jokers: both Normal ($4) and Jumbo ($6) lose $1 interest ($5->$0),
 // so Jumbo (4 draws) strictly outranks Normal (2 draws) with netUtilityScore > 0.
 const at7=shopState({
  deckId:'checkered',stakeId:'gold',money:7,ante:1,originKind:'small',nextKind:'big',
  packOffers:[
   {offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)},
   {offerId:'buf-jumbo',catalogId:'buffoon-jumbo',price:known(6)},
  ],
 });
 const before=structuredClone(at7);
 const ranked7=evaluateShopPackEvs(at7,{simulated:true,baseWinRate:1,baseStable:true});
 assert.deepEqual(at7,before,'pack-ev never mutates state');
 assert.equal(ranked7.length,2);
 assert.equal(ranked7[0]?.offerId,'buf-jumbo');
 assert.equal(ranked7[0]?.tier,'strong');
 assert.match(ranked7[0]!.reason,/sin alquiler/i);
 // At $10 Gold Stake: Normal ($4 -> $6, loss 1) preserves the $5 bracket while Jumbo ($6 -> $4, loss 2) loses $2 interest.
 const at10=shopState({
  deckId:'checkered',stakeId:'gold',money:10,ante:1,originKind:'small',nextKind:'big',
  packOffers:[
   {offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)},
   {offerId:'buf-jumbo',catalogId:'buffoon-jumbo',price:known(6)},
  ],
 });
 const best10=bestPackEvRecommendation(at10,{simulated:true,baseWinRate:1,baseStable:true});
 assert.equal(best10?.offerId,'buf-norm','Prefers Normal over Jumbo when Jumbo breaks an extra $5 interest tier');

 // At $25 with stable build: breaks $25 max interest cap -> blocked (preserves $25 cap)
 const at25Stable=shopState({
  deckId:'red',stakeId:'white',money:25,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(at25Stable,{simulated:true,baseWinRate:1,baseStable:true}),null);
 // Same $25 when unstable -> recommended!
 assert.equal(bestPackEvRecommendation(at25Stable,{simulated:true,baseWinRate:0.75,baseStable:false})?.offerId,'buf-norm');

 // Full 5/5 joker slots -> pass
 const full=shopState({
  money:15,ante:2,jokers:['joker','jolly','droll','sly','clever'],
  packOffers:[{offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(full,{simulated:false}),null);

 // Objective save or purchaseReserve respected
 const withReserve=shopState({
  money:12,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(withReserve,{simulated:false,objective:{need:'save'}}),null);
 assert.equal(bestPackEvRecommendation(withReserve,{simulated:false,objective:{need:'score',purchaseReserve:10}}),null);

 // Plasma Deck (floor_average scoring): flat +Mult jokers are low-value vs Chips/interest,
 // so stable Ante 1 Plasma passes Buffoon to protect interest, while unstable Plasma opens Jumbo Buffoon.
 const plasmaStable=shopState({
  deckId:'plasma',stakeId:'white',money:10,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(plasmaStable,{simulated:true,baseWinRate:1,baseStable:true}),null);
 const plasmaGold=shopState({
  deckId:'plasma',stakeId:'gold',money:7,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(plasmaGold,{simulated:true,baseWinRate:1,baseStable:true}),null);
 const plasmaUnstable=shopState({
  deckId:'plasma',stakeId:'gold',money:11,ante:2,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'buf-jumbo',catalogId:'buffoon-jumbo',price:known(6)}],
 });
 assert.equal(bestPackEvRecommendation(plasmaUnstable,{simulated:true,baseWinRate:0.65,baseStable:false})?.offerId,'buf-jumbo');
});

test('pack-ev Arcana: blocked on Shop 1 and <$10, strong when Hermit+Temperance self-fund or preserve $25 cap',()=>{
 // Shop 1 with $12 -> blocked (firstShop rule)
 const shop1=shopState({
  money:12,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'arc-1',catalogId:'arcana-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(shop1,{simulated:false}),null);

 // Ante 2 with $9 -> blocked (<$10)
 const broke=shopState({
  money:9,ante:2,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'arc-1',catalogId:'arcana-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(broke,{simulated:false}),null);

 // Ante 2 with $29 (moneyAfter=$25 preserves cap, 0 interest loss) -> strong!
 const surplus=shopState({
  money:29,ante:2,originKind:'small',nextKind:'big',jokers:['joker','gros_michel'],
  packOffers:[{offerId:'arc-1',catalogId:'arcana-normal',price:known(4)}],
 });
 const resSurplus=evaluatePackOfferEv(surplus,surplus.observed.shop.status==='known'?surplus.observed.shop.value.packOffers![0]!:{offerId:'',catalogId:'',price:known(4)},{simulated:true,baseStable:true});
 assert.equal(resSurplus?.tier,'strong');
 assert.ok((resSurplus?.expectedDirectCash??0)>2.5);

 // Ante 4 Mega Arcana ($8) at $35 with high joker sell value -> strictly self-funding!
 const mega=shopState({
  money:35,ante:4,originKind:'small',nextKind:'big',jokers:['blueprint','brainstorm','baron','mime'],
  packOffers:[{offerId:'arc-mega',catalogId:'arcana-mega',price:known(8)}],
 });
 const megaOffer=mega.observed.shop.status==='known'?mega.observed.shop.value.packOffers![0]!:undefined;
 assert.ok(megaOffer);
 const resMega=evaluatePackOfferEv(mega,megaOffer,{simulated:true,baseStable:true});
 assert.equal(resMega?.tier,'strong');
 assert.ok(resMega!.expectedDirectCash>=4.5);
});

test('pack-ev Celestial: Telescope & Constellation guarantee hit; blocked Shop 1 without them; respects $25 cap',()=>{
 // Shop 1 without Telescope/Constellation -> pass
 const shop1Plain=shopState({
  money:12,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'cel-1',catalogId:'celestial-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(shop1Plain,{simulated:false}),null);

 // Nebula Deck starts with v_telescope -> guaranteed primary hand hit even in Shop 1 at $9 (loss 0)!
 const nebula=shopState({
  deckId:'nebula',money:9,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'cel-1',catalogId:'celestial-normal',price:known(4)}],
 });
 const nebEv=bestPackEvRecommendation(nebula,{simulated:false});
 assert.equal(nebEv?.offerId,'cel-1');
 assert.equal(nebEv?.hitProbability,1);
 assert.match(nebEv!.reason,/Telescopio/);

 // Constellation joker guarantees +0.1x / +0.2x Mult on every planet -> strong when preserving interest
 const constell=shopState({
  money:14,ante:2,originKind:'small',nextKind:'big',jokers:['constellation'],
  packOffers:[{offerId:'cel-1',catalogId:'celestial-normal',price:known(4)}],
 });
 const conEv=bestPackEvRecommendation(constell,{simulated:true,baseStable:true});
 assert.equal(conEv?.offerId,'cel-1');
 assert.equal(conEv?.hitProbability,1);
 assert.match(conEv!.reason,/Constelación/);

 // Unknown primary hand without Telescope/Constellation in Ante 2 at $43 -> pass (preserves Caso #1 compare)
 const caso1=shopState({
  money:43,ante:2,originKind:'big',nextKind:'boss',jokers:['smiley'],
  packOffers:[{offerId:'cel-1',catalogId:'celestial-normal',price:known(4)}],
 });
 const caso1Offer=caso1.observed.shop.status==='known'?caso1.observed.shop.value.packOffers![0]!:undefined;
 assert.ok(caso1Offer);
 const caso1Ev=evaluatePackOfferEv(caso1,caso1Offer,{simulated:false});
 assert.equal(caso1Ev?.tier,'pass');
 assert.equal(caso1Ev?.recommended,false);

 // Known primary hand (Flush via handCounts) + Jumbo Celestial at $31 -> moderate when stable, strong when laterUnstable
 const flushScaled=shopState({
  money:31,ante:3,originKind:'small',nextKind:'big',handCounts:{flush:5},
  packOffers:[{offerId:'cel-jumbo',catalogId:'celestial-jumbo',price:known(6)}],
 });
 const flushOffer=flushScaled.observed.shop.status==='known'?flushScaled.observed.shop.value.packOffers![0]!:undefined;
 assert.ok(flushOffer);
 assert.equal(evaluatePackOfferEv(flushScaled,flushOffer,{simulated:true,baseStable:true,laterUnstable:false})?.tier,'moderate');
 assert.equal(evaluatePackOfferEv(flushScaled,flushOffer,{simulated:true,baseStable:true,laterUnstable:true})?.tier,'strong');
});

test('pack-ev Spectral & Standard: Spectral strong early/surplus & blocked at Ante 8 Boss stable; Standard only with Hologram',()=>{
 // Spectral in Shop 1 at $7 -> strong; blocked at $25 when stable; blocked at Ante 8 Boss when stable
 const specEarly=shopState({
  money:7,ante:1,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'spec-1',catalogId:'spectral-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(specEarly,{simulated:true,baseStable:true})?.offerId,'spec-1');

 const specCap=shopState({
  money:25,ante:2,originKind:'small',nextKind:'big',
  packOffers:[{offerId:'spec-1',catalogId:'spectral-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(specCap,{simulated:true,baseStable:true}),null);

 const specAnte8=shopState({
  money:40,ante:8,originKind:'big',nextKind:'boss',
  packOffers:[{offerId:'spec-1',catalogId:'spectral-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(specAnte8,{simulated:true,baseStable:true}),null);

 // Standard Pack without Hologram -> always pass (deck dilution)
 const stdPlain=shopState({
  money:40,ante:3,originKind:'small',nextKind:'big',cards:standardDeck(),
  packOffers:[{offerId:'std-1',catalogId:'standard-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(stdPlain,{simulated:false}),null);

 // Standard Pack WITH Hologram: $29 -> $21 breaks $25 cap when stable (blocked), $33 -> $25 preserves cap (strong!)
 const stdHoloCap=shopState({
  money:29,ante:3,originKind:'small',nextKind:'big',jokers:['hologram'],
  packOffers:[{offerId:'std-mega',catalogId:'standard-mega',price:known(8)}],
 });
 assert.equal(bestPackEvRecommendation(stdHoloCap,{simulated:true,baseStable:true}),null);
 const stdHolo=shopState({
  money:33,ante:3,originKind:'small',nextKind:'big',jokers:['hologram'],
  packOffers:[{offerId:'std-mega',catalogId:'standard-mega',price:known(8)}],
 });
 const holoEv=bestPackEvRecommendation(stdHolo,{simulated:true,baseStable:true});
 assert.equal(holoEv?.offerId,'std-mega');
 assert.match(holoEv!.reason,/Holograma.*\+0\.5x/);

 // Late game (Ante 8 with full 5/5 jokers, even in fallback/non-boss shop with huge surplus): Spectral Pack must NOT be strong.
 const specAnte8Full=shopState({
  money:97,ante:8,originKind:'boss',nextKind:'small',
  jokers:['golden_joker','supernova','steel_joker','photograph','ramen'],
  packOffers:[{offerId:'spec-late',catalogId:'spectral-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(specAnte8Full,{simulated:false}),null);

 // Ante 6 with 5/5 full jokers and rich cash ($81): Spectral Pack is also blocked to avoid late-game destruction traps.
 const specAnte6Full=shopState({
  money:81,ante:6,originKind:'small',nextKind:'big',
  jokers:['rocket','mystic_summit','ride_the_bus','flash','photograph'],
  packOffers:[{offerId:'spec-a6',catalogId:'spectral-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(specAnte6Full,{simulated:false}),null);

 // Ante 2 pre-Boss fallback with thin 2/5 roster at $25: opens Buffoon Pack ($4 -> $21) to survive Ante 2 Boss.
 const bufPreBoss=shopState({
  money:25,ante:2,originKind:'big',nextKind:'boss',
  jokers:['banner','crazy'],
  packOffers:[{offerId:'buf-a2',catalogId:'buffoon-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(bufPreBoss,{simulated:false})?.offerId,'buf-a2');

 // Ante 4 fallback with large surplus ($45) and committed Two Pair (even with unknown/modified deck): opens Celestial Pack.
 const celSurplus=shopState({
  money:45,ante:4,originKind:'small',nextKind:'big',
  jokers:['rocket','ride_the_bus','flash','photograph'],
  handCounts:{two_pair:12},
  packOffers:[{offerId:'cel-surplus',catalogId:'celestial-normal',price:known(4)}],
 });
 celSurplus.observed.deck={status:'unknown',reason:'Mazo modificado.'};
 assert.equal(bestPackEvRecommendation(celSurplus,{simulated:false})?.offerId,'cel-surplus');

 // Hallucination triggers needs_outcome on open_pack, which must NOT mark booster packs illegal (#34/#53).
 const withHalluc=shopState({
  money:56,ante:2,originKind:'big',nextKind:'boss',
  jokers:['delayed_grat','hallucination','smiley','stencil'],
  packOffers:[
   {offerId:'spec-jumbo',catalogId:'spectral-jumbo',price:known(6)},
   {offerId:'buf-norm',catalogId:'buffoon-normal',price:known(4)},
  ],
 });
 withHalluc.observed.deck={status:'unknown',reason:'Mazo modificado.'};
 assert.equal(bestPackEvRecommendation(withHalluc,{simulated:false})?.offerId,'spec-jumbo');

 // Ante 6 with 5/5 full jokers and Seed Money ($58 -> $54 >= $30): Spectral Pack stays blocked (lote04-p04 #176).
 const specSeedMoney=shopState({
  money:58,ante:6,originKind:'small',nextKind:'big',
  jokers:['rocket','mystic_summit','ride_the_bus','flash','photograph'],
  vouchers:['v_seed_money'],
  packOffers:[{offerId:'spec-seed',catalogId:'spectral-normal',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(specSeedMoney,{simulated:false}),null);

 // Red Card (+3 Mult on skip) unlocks cheap $3-$4 packs even with full 5/5 slots or Standard Packs without Hologram (#92/#121).
 const redCardFull=shopState({
  money:38,ante:4,originKind:'small',nextKind:'big',
  jokers:['blue_joker','red_card','gros_michel','stencil','cloud_9'],
  vouchers:['v_clearance_sale'],
  packOffers:[{offerId:'buf-red',catalogId:'buffoon-normal',price:known(3)}],
 });
 assert.equal(bestPackEvRecommendation(redCardFull,{simulated:false})?.offerId,'buf-red');
 const redCardStd=shopState({
  money:43,ante:3,originKind:'big',nextKind:'boss',
  jokers:['blue_joker','red_card','stencil','cloud_9','golden_joker'],
  vouchers:['v_clearance_sale'],
  packOffers:[{offerId:'std-red',catalogId:'standard-jumbo',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(redCardStd,{simulated:false})?.offerId,'std-red');

 // Jumbo Buffoon ($4 with Clearance Sale <= $5 reroll) with 1 open slot (4/5) is strong (#80).
 const jumboClearance=shopState({
  money:37,ante:3,originKind:'small',nextKind:'big',
  jokers:['trousers','stencil','cloud_9','golden_joker'],
  vouchers:['v_clearance_sale'],
  packOffers:[{offerId:'buf-jumbo',catalogId:'buffoon-jumbo',price:known(4)}],
 });
 assert.equal(bestPackEvRecommendation(jumboClearance,{simulated:false})?.offerId,'buf-jumbo');
});

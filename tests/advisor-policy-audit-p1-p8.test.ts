import assert from 'node:assert/strict';
import test from 'node:test';
import {guideBlindChoice} from '../src/advisor/blind-guidance.js';
import {estimateBlindSurvival} from '../src/advisor/next-blind-survival.js';
import type {BlindSurvivalTrial} from '../src/advisor/next-blind-survival.js';
import {assessRunWithShopPlans,projectEconomicHorizon} from '../src/advisor/run-diagnosis.js';
import {assessSkipBudget} from '../src/advisor/skip-tag-budget.js';
import {assessBossScore} from '../src/advisor/skip-tag-strategy.js';
import {cardChips,standardDeck} from '../src/catalog/initial.js';
import type {Card} from '../src/catalog/initial.js';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {applyRoundEvent,beginRound,finishRound} from '../src/rules/round.js';
import {scoreHand} from '../src/rules/scoring.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import type {CurrentShop,GameStateV02,JokerInstance} from '../src/state/model.js';
import {known,success} from './helpers.js';

const updatedAt='2026-12-19T00:00:00Z';
const unknown={status:'unknown',reason:'Sin registrar.'} as const;
const emptyShop:CurrentShop={shopId:'audit-shop',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]};
const jokerOffer=(catalogId:string,price:number)=>({offerId:catalogId,catalogId,label:catalogId,kind:'joker' as const,price:known(price),edition:known('base'),stickers:known([])});
const voucherOffer=(catalogId:string,price=10)=>({offerId:catalogId,catalogId,price:known(price)});

function blindRun(deckId='red',stakeId='white'){
 const run=success(createNewRun({runId:`audit-${deckId}-${stakeId}`,deckId,stakeId,updatedAt,profileConfirmed:true}));
 assert.equal(run.phase,'blind_select');
 return run;
}

function setBlind(run:ReturnType<typeof blindRun>,ante:number,kind:'small'|'big',tag:string,target?:number){
 if(run.phase!=='blind_select')throw Error('Expected blind_select');
 run.phaseData.skipTag=known(tag);
 const defaultTarget=kind==='small'?300:450;
 run.observed.nextBlind=known({ante,kind,bossId:known('none'),target:known(target??defaultTarget),reward:known(kind==='small'?3:4)});
}

function shopRun(options:{deckId?:string;stakeId?:string;balance?:number;cards?:Card[];ante?:number;nextKind?:'small'|'big'|'boss';bossId?:string;target?:number;reward?:number}={}){
 const deckId=options.deckId??'red',stakeId=options.stakeId??'white',balance=options.balance??30;
 const newRun=success(createNewRun({runId:`shop-${deckId}-${stakeId}`,deckId,stakeId,updatedAt,profileConfirmed:true}));
 const step={updatedAt,inventory:{unchanged:true as const}};
 const played=success(applyRunProgress(newRun,{type:'enter_round'},{...step,expectedRevision:newRun.revision})).state;
 const shop=success(applyRunProgress(played,{type:'record_cashout',amount:balance-4,jokerUpdates:[]},{...step,expectedRevision:played.revision})).state;
 assert.equal(shop.schemaVersion,'0.2');
 if(options.cards)shop.observed.deck=known({cards:options.cards});
 const ante=options.ante??1,kind=options.nextKind??'big';
 const reward=options.reward??(kind==='boss'?(ante===8?8:5):kind==='big'?4:stakeId==='white'?3:0);
 const target=options.target??(kind==='boss'?600:kind==='big'?450:300);
 shop.observed.nextBlind=known({ante,kind,bossId:known(kind==='boss'?(options.bossId??'the_psychic'):'none'),target:known(target),reward:known(reward)});
 if(kind==='boss')shop.observed.visibleBoss=shop.observed.nextBlind;
 return shop;
}

function scoredCard(rank:Card['rank'],suit:Card['suit'],points:number):Card {
 const base=standardDeck().find(card=>card.rank===rank&&card.suit===suit)!;
 return {...base,extraChips:points-5-cardChips(base)};
}

function makeJoker(state:GameStateV02,catalogId:string,instanceId=catalogId,counters:JokerInstance['counters']={}):JokerInstance {
 const j=freshJokerInstance(catalogId,instanceId,'base',state);
 return {...j,counters:{...j.counters,...counters}};
}

// ---------------------------------------------------------------------------
// P1 — Terminal Ante 8 Big Blind & Holographic on Big Blind timing
// ---------------------------------------------------------------------------
test('P1: Ante 8 Big Blind refuses shop-dependent skip tags and Holographic Big refuses insufficient boss',()=>{
 for(const [tag,money] of [['tag_voucher',45],['tag_voucher',107],['tag_voucher',133],['tag_d_six',60],['tag_coupon',20],['tag_double',50]] as const){
  const run=blindRun('blue','gold');
  run.observed.money=known(money);
  setBlind(run,8,'big',tag,75_000);
  const res=success(guideBlindChoice(run));
  assert.equal(res.recommendation.preferred,'play',`${tag} at $${money} on Ante 8 Big must play`);
  assert.match(res.recommendation.reason,/tienda/i);
 }
 // Direct skip-tag-budget guard on Ante 8 Big
 const budgetRun=blindRun('blue','gold');
 budgetRun.observed.money=known(133);
 setBlind(budgetRun,8,'big','tag_voucher',75_000);
 assert.equal(assessSkipBudget(budgetRun,'tag_voucher').skip,false);
 assert.equal(assessSkipBudget(budgetRun,'tag_d_six').skip,false);

 // Negative with 3 Double tags on Ante 8 Big must play
 const negRun=blindRun('anaglyph','gold');
 setBlind(negRun,8,'big','tag_negative',75_000);
 negRun.observed.jokerContext=known({tags:known(['tag_double','tag_double','tag_double'])});
 assert.equal(success(guideBlindChoice(negRun)).recommendation.preferred,'play');

 // Holographic on Ante 1 Big with weak deck vs boss must play (arrives AFTER the boss),
 // while Ante 1 Small skips because it reaches the pre-boss shop.
 const holoRun=blindRun('red','white');
 holoRun.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_psychic'),target:known(600),reward:known(5)});
 holoRun.observed.deck=known({cards:standardDeck().slice(0,4)});
 setBlind(holoRun,1,'big','tag_holo');
 assert.equal(success(guideBlindChoice(holoRun)).recommendation.preferred,'play');
 setBlind(holoRun,1,'small','tag_holo');
 assert.equal(success(guideBlindChoice(holoRun)).recommendation.preferred,'skip');
});

// ---------------------------------------------------------------------------
// P2 — Deferred Voucher Tag cashout projection & Double-tag chain lookahead
// ---------------------------------------------------------------------------
test('P2: Voucher Tag projects next-blind cashout toward $35 and Double sees visible Investment/Voucher chains',()=>{
 // Audit case 2624501777/5/329: Ante 8 Small with $28 -> Big Blind ($4) + $5 interest = $37 >= $35 -> skip
 const v28=blindRun('red','gold');
 v28.observed.money=known(28);
 setBlind(v28,8,'small','tag_voucher',50_000);
 const b28=assessSkipBudget(v28,'tag_voucher');
 assert.equal(b28.skip,true);
 assert.match(b28.reason,/\$37/);
 assert.equal(success(guideBlindChoice(v28)).recommendation.preferred,'skip');

 // Audit case 2665537363/5/173: Ante 6 Small with $33 -> $42 >= $35 -> skip
 const v33=blindRun('red','gold');
 v33.observed.money=known(33);
 setBlind(v33,6,'small','tag_voucher',20_000);
 assert.equal(success(guideBlindChoice(v33)).recommendation.preferred,'skip');

 // Below $35 even after cashout: $25 + $4 + $5 = $34 < $35 -> play
 const v25=blindRun('red','gold');
 v25.observed.money=known(25);
 setBlind(v25,6,'small','tag_voucher',20_000);
 assert.equal(success(guideBlindChoice(v25)).recommendation.preferred,'play');

 // Audit case 2546979012/5/1: Plasma White Double (A1S) -> Investment (A1B) skips on non-Anaglyph deck
 const dblInv=blindRun('plasma','white');
 dblInv.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_psychic'),target:known(1200),reward:known(5)});
 dblInv.observed.deck=known({cards:Array.from({length:12},(_,i)=>({instanceId:`a${i}`,rank:'A' as const,suit:'S' as const,enhancement:'none' as const,seal:'none' as const,edition:'base' as const,extraChips:0}))});
 setBlind(dblInv,1,'small','tag_double');
 dblInv.blindTags=[{ante:1,kind:'big',tag:known('tag_investment')}];
 const dblInvRes=success(guideBlindChoice(dblInv));
 assert.equal(dblInvRes.recommendation.preferred,'skip');
 assert.match(dblInvRes.recommendation.reason,/Inversión.*\$50/);

 // Audit case 2606265217/5/287: Double (A7S) -> Voucher (A7B) with $167 skips on non-Anaglyph deck
 const dblVouch=blindRun('blue','gold');
 dblVouch.observed.money=known(167);
 setBlind(dblVouch,7,'small','tag_double',35_000);
 dblVouch.blindTags=[{ante:7,kind:'big',tag:known('tag_voucher')}];
 const dblVouchRes=success(guideBlindChoice(dblVouch));
 assert.equal(dblVouchRes.recommendation.preferred,'skip');
 assert.match(dblVouchRes.recommendation.reason,/Vale/);

 // Low cash on Double -> Voucher ($30 < $45 even with cashout = $39) stays play
 dblVouch.observed.money=known(30);
 assert.equal(success(guideBlindChoice(dblVouch)).recommendation.preferred,'play');
});

// ---------------------------------------------------------------------------
// P3 — Suit-debuff bosses, honest Investment tradeoff, Throwback & decaying jokers
// ---------------------------------------------------------------------------
test('P3a: suit-debuff bosses debuff matching cards and Wilds, spare Stones, lift with Chicot, never leak state',()=>{
 const base=shopRun({nextKind:'boss',bossId:'the_club',target:600});
 const cards=standardDeck().map(c=>c.instanceId==='2H'?{...c,enhancement:'wild' as const}:c.instanceId==='3C'?{...c,enhancement:'stone' as const}:c);
 base.observed.deck=known({cards});
 const before=structuredClone(base);

 // 10C + AC are Clubs -> debuffed (only Pair base 10×2 = 20, card chips ignored)
 const debuffed=success(scoreHand(base,{cardIds:['AC','10C'],discardsRemaining:3}));
 assert.equal(debuffed.score,5,'debuffed club cards add 0 chips to High Card (5×1=5)');
 // 2H is Wild -> matches Clubs -> debuffed too
 const wildClub=success(scoreHand(base,{cardIds:['2H'],discardsRemaining:3}));
 assert.equal(wildClub.score,5,'wild card is debuffed by The Club');
 // 3C is Stone -> suitless, NOT debuffed -> 5 + 50 = 55
 const stoneClub=success(scoreHand(base,{cardIds:['3C'],discardsRemaining:3}));
 assert.equal(stoneClub.score,55,'stone card is suitless and immune to The Club');
 // AS is Spade -> NOT debuffed -> 5 + 11 = 16
 const cleanSpade=success(scoreHand(base,{cardIds:['AS'],discardsRemaining:3}));
 assert.equal(cleanSpade.score,16,'non-club card scores normally');
 // Never mutated input or leaked debuff into stateAfter
 assert.deepEqual(base,before);
 assert.equal(debuffed.stateAfter.observed.deck.status,'known');
 if(debuffed.stateAfter.observed.deck.status==='known'&&'cards'in debuffed.stateAfter.observed.deck.value){
  assert.equal(debuffed.stateAfter.observed.deck.value.cards.some(c=>c.debuff),false,'debuff never leaks to stateAfter');
 }

 // Smeared Joker causes The Club (Clubs) to also debuff Spades
 const smeared=structuredClone(base);
 smeared.observed.jokers=known([makeJoker(smeared,'smeared')]);
 assert.equal(success(scoreHand(smeared,{cardIds:['AS'],discardsRemaining:3})).score,5,'Smeared causes Spades to be debuffed under The Club');

 // Chicot disables the boss debuff cleanly
 const chicot=structuredClone(base);
 chicot.observed.jokers=known([makeJoker(chicot,'chicot')]);
 assert.equal(success(scoreHand(chicot,{cardIds:['AC'],discardsRemaining:3})).score,16,'Chicot lifts The Club debuff');

 // Audit case 2650561911/1/5: Checkered Deck (0 Clubs!) vs The Club -> Investment skips!
 const checkered=blindRun('checkered','gold');
 checkered.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_club'),target:known(600),reward:known(5)});
 setBlind(checkered,1,'small','tag_investment');
 assert.equal(assessBossScore(checkered).status,'sufficient');
 assert.equal(success(guideBlindChoice(checkered)).recommendation.preferred,'skip');

 // Debuffed Gold Card held at end of round produces $0 extra dollars under The Head (Hearts)
 const headRoundState=shopRun({balance:10,nextKind:'boss',bossId:'the_head',target:600});
 const headCards=standardDeck().map(c=>
  c.instanceId==='2H'?{...c,enhancement:'gold' as const}:
  c.instanceId==='AS'?{...c,extraChips:600}:c
 );
 headRoundState.observed.deck=known({cards:headCards});
 const round=success(beginRound(headRoundState,['AS','2H','3S','4S','5S','6S','7S','8S']));
 const played=success(applyRoundEvent(round,{type:'play',cardIds:['AS'],drawnCardIds:[]},{expectedRevision:round.game.revision,updatedAt}));
 const settled=success(finishRound(played.round,{expectedRevision:played.round.game.revision,updatedAt}));
 // $10 start + $5 boss reward + $3 unused hands + $2 interest + $0 debuffed gold = $20
 assert.ok(settled.cashout);
 assert.equal(settled.cashout.balanceAfter,20,'debuffed Gold Heart does not pay $3 under The Head');
});

test('P3b/P3c: Investment on unknown boss is tradeoff; Throwback & Popcorn surface on configured play tags',()=>{
 // Unknown boss -> Investment returns tradeoff (null), not silent play
 const invUnk=blindRun('red','gold');
 invUnk.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_pillar'),target:known(600),reward:known(5)});
 setBlind(invUnk,1,'small','tag_investment');
 const invRes=success(guideBlindChoice(invUnk));
 assert.equal(invRes.recommendation.preferred,null);
 assert.equal(invRes.recommendation.status,'tradeoff');

 // Throwback on a configured play tag (e.g. Foil) downgrades to tradeoff
 const tbRun=blindRun('red','gold');
 tbRun.observed.jokers=known([makeJoker(tbRun,'throwback')]);
 tbRun.observed.jokerContext=known({blindsSkipped:known(2)});
 setBlind(tbRun,3,'small','tag_foil');
 const tbRes=success(guideBlindChoice(tbRun));
 assert.equal(tbRes.recommendation.preferred,null);
 assert.equal(tbRes.recommendation.status,'tradeoff');
 assert.match(tbRes.reasons.join(' '),/Throwback/);

 // Popcorn on a configured play tag surfaces deterioration warning
 const popRun=blindRun('red','gold');
 popRun.observed.jokers=known([makeJoker(popRun,'popcorn','pop-1',{mult:known(12)})]);
 setBlind(popRun,3,'small','tag_foil');
 const popRes=success(guideBlindChoice(popRun));
 assert.match(popRes.reasons.join(' '),/Popcorn/);
 assert.match(popRes.sacrifices.join(' '),/temporales/);
});

// ---------------------------------------------------------------------------
// P4 — Multi-round deterministic economic horizon (Golden Joker & Seed Money)
// ---------------------------------------------------------------------------
test('P4: 3-round economic horizon buys Golden Joker at $10 and Seed Money at $47, while holding Seed Money at $25',()=>{
 // Audit case shop:2610618763:24:12 — Golden Joker ($6) at $10 on Gold Stake Ante 1 Small shop (next = Ante 1 Big)
 const goldenState=shopRun({deckId:'blue',stakeId:'gold',balance:10,cards:[scoredCard('A','S',500)],ante:1,nextKind:'big',target:450});
 goldenState.observed.shop=known({...emptyShop,cardOffers:[jokerOffer('golden_joker',6)]});
 const goldenSim=assessRunWithShopPlans(goldenState);
 assert.equal(goldenSim.shop?.kind,'buy');
 if(goldenSim.shop?.kind==='buy'){
  assert.equal(goldenSim.shop.offerId,'golden_joker');
  assert.match(goldenSim.shop.reason,/3 rondas/);
 }

 // Fallback path (unsupported boss): Golden Joker ($6) at $10 still recommended via 3-round horizon
 const goldenFallback=shopRun({deckId:'blue',stakeId:'gold',balance:10,cards:standardDeck(),ante:1,nextKind:'boss',bossId:'the_pillar',target:600});
 goldenFallback.observed.shop=known({...emptyShop,cardOffers:[jokerOffer('golden_joker',6)]});
 const goldenFbRes=assessRunWithShopPlans(goldenFallback);
 assert.equal(goldenFbRes.shop?.kind,'plan');
 if(goldenFbRes.shop?.kind==='plan')assert.equal(goldenFbRes.shop.visiblePurchase?.offerId,'golden_joker');

 // Caso #2 (docs/casos-consejo-pendientes.md): $47 in Ante 2 with stable build -> buys Seed Money ($10)!
 const seed47=shopRun({deckId:'red',stakeId:'white',balance:47,cards:[scoredCard('A','S',2000)],ante:3,nextKind:'small',target:2000});
 seed47.observed.shop=known({...emptyShop,voucherOffers:[voucherOffer('v_seed_money',10)]});
 const seed47Res=assessRunWithShopPlans(seed47);
 assert.equal(seed47Res.shop?.kind,'buy');
 if(seed47Res.shop?.kind==='buy'){
  assert.equal(seed47Res.shop.offerId,'v_seed_money');
  assert.equal(seed47Res.shop.moneyAfter,37);
 }

 // Seed Money at $25 still holds ($40 < $52 over 3 rounds)
 const seed25=shopRun({deckId:'red',stakeId:'white',balance:25,cards:[scoredCard('A','S',2000)],ante:3,nextKind:'small',target:2000});
 seed25.observed.shop=known({...emptyShop,voucherOffers:[voucherOffer('v_seed_money',10)]});
 assert.equal(assessRunWithShopPlans(seed25).shop?.kind,'hold');

 // Green Deck has no interest -> Seed Money holds even at $47
 const seedGreen=shopRun({deckId:'green',stakeId:'white',balance:47,cards:[scoredCard('A','S',2000)],ante:3,nextKind:'small',target:2000});
 seedGreen.observed.shop=known({...emptyShop,voucherOffers:[voucherOffer('v_seed_money',10)]});
 assert.equal(assessRunWithShopPlans(seedGreen).shop?.kind,'hold');

 // Ante 8 Finisher Boss shop stops horizon before boss win -> Seed Money holds even at $60
 const ante8Cards=[scoredCard('A','S',400_000),scoredCard('K','S',400_000),scoredCard('Q','S',400_000),scoredCard('J','S',400_000),scoredCard('10','S',400_000)];
 const seedAnte8=shopRun({deckId:'red',stakeId:'white',balance:60,cards:ante8Cards,ante:8,nextKind:'boss',bossId:'violet_vessel',target:300_000,reward:8});
 assert.equal(projectEconomicHorizon(seedAnte8,60,3,false),60);
 seedAnte8.observed.shop=known({...emptyShop,voucherOffers:[voucherOffer('v_seed_money',10)]});
 assert.equal(assessRunWithShopPlans(seedAnte8).shop?.kind,'hold');
});

const mockTrial=(trial:number,outcome:'win'|'loss',score:number,handsLeft:number,balanceAfter:number|null):BlindSurvivalTrial=>({
 trial,outcome,score,target:450,relativeDeficit:outcome==='win'?0:(450-score)/450,
 handsLeft,initialHands:4,discardsLeft:4,initialDiscards:4,
 settlement:balanceAfter!==null?'settled':'not_applicable',settlementReason:null,balanceAfter,cashout:null,
});

const mockEstimate=(n:number,trials:BlindSurvivalTrial[])=>({
 status:'estimated' as const,target:450,hands:4,pointsPerHand:120,pointsPerPlayedHand:140,
 estimatedPoints:500,medianPoints:500,p10Points:450,p90Points:550,sampleCount:n,
 reachedCount:trials.filter(t=>t.outcome==='win').length,
 margin:{
  rescuedCount:0,
  winsWithSpareHand:trials.filter(t=>t.outcome==='win'&&t.handsLeft>0).length,
  meanRelativeDeficit:trials.reduce((s,t)=>s+t.relativeDeficit,0)/n,
 },
 trials,
});

// ---------------------------------------------------------------------------
// P5 — Unstable hold bug, Buffoon pack fallback, budget exhaustion, tiebreak
// ---------------------------------------------------------------------------
test('P5: unstable baseline never emits explicit hold, recommends Buffoon pack when open, and guards budget exhaustion',()=>{
 const s=shopRun({deckId:'red',stakeId:'white',balance:10,cards:standardDeck(),ante:1,nextKind:'big',target:450});
 s.observed.shop=known({
  ...emptyShop,
  cardOffers:[jokerOffer('joker',2)],
  packOffers:[{offerId:'buf-1',catalogId:'buffoon-normal',price:known(4)}],
 });
 // Synthetic estimator: both hold and buying Joker are unstable (wins 28/32, spare 20/32)
 const unstableEstimate=(_state:GameStateV02,opts:{comparisonSamples:32|64|128})=>{
  const n=opts.comparisonSamples;
  const trials=Array.from({length:n},(_,i)=>mockTrial(
   i,i<Math.floor(n*0.875)?'win':'loss',i<Math.floor(n*0.875)?500:350,
   i<Math.floor(n*0.625)?1:0,i<Math.floor(n*0.875)?15:null
  ));
  return mockEstimate(n,trials);
 };
 const res=assessRunWithShopPlans(s,unstableEstimate);
 assert.equal(res.shop?.kind,'pack','unstable baseline with open joker slot recommends affordable Buffoon pack instead of hold');
 if(res.shop?.kind==='pack')assert.equal(res.shop.offerId,'buf-1');

 // Without Buffoon pack, unstable baseline returns compare (never explicit hold)
 s.observed.shop=known({...emptyShop,cardOffers:[jokerOffer('joker',2)]});
 const noPack=assessRunWithShopPlans(s,unstableEstimate);
 assert.equal(noPack.shop?.kind,'compare');

 // Budget exhaustion (timeBudgetMs = 0) with stable baseline returns compare, never explicit hold
 const rich=shopRun({deckId:'red',stakeId:'white',balance:20,cards:[scoredCard('A','S',500)],ante:1,nextKind:'big',target:450});
 rich.observed.shop=known({...emptyShop,cardOffers:[jokerOffer('joker',2),jokerOffer('jolly',3)]});
 const exhausted=assessRunWithShopPlans(rich,undefined,0);
 assert.equal(exhausted.shop?.kind,'compare');
 assert.match(exhausted.shop.reason,/tiempo de cálculo/);
});

test('P5b/P5c: close tiebreak favors safetyGap within same $5 interest tier and avoids false cash claims on exact ties',()=>{
 const s=shopRun({deckId:'red',stakeId:'white',balance:7,cards:standardDeck(),ante:1,nextKind:'big',target:450});
 s.observed.shop=known({...emptyShop,cardOffers:[jokerOffer('gros_michel',5),jokerOffer('scary_face',4)]});
 // Baseline fragile (20/32 wins); Gros Michel ($2 left, tier 0) gets 32/32 spare; Scary Face ($3 left, tier 0) gets 31/32 spare.
 const tieEstimate=(state:GameStateV02,opts:{comparisonSamples:32|64|128})=>{
  const n=opts.comparisonSamples;
  const ids=(state.observed.jokers.status==='known'?state.observed.jokers.value:[]).map(j=>j.catalogId);
  const hasGros=ids.includes('gros_michel'),hasScary=ids.includes('scary_face');
  const wins=hasGros||hasScary?n:Math.floor(n*0.6);
  const spare=hasGros?n:hasScary?n-1:Math.floor(n*0.5);
  const bal=state.observed.money.status==='known'?state.observed.money.value+4:10;
  const trials=Array.from({length:n},(_,i)=>mockTrial(
   i,i<wins?'win':'loss',i<wins?500:350,i<spare?1:0,i<wins?bal+(i<spare?1:0):null
  ));
  return mockEstimate(n,trials);
 };
 const res=assessRunWithShopPlans(s,tieEstimate);
 assert.equal(res.shop?.kind,'plan');
 if(res.shop?.kind==='plan')assert.equal(res.shop.visiblePurchase?.offerId,'gros_michel','higher safetyGap wins inside same $0 interest tier');

 // Exact tie on sales, interest tier, safety and cash must not claim higher balance
 const exact=shopRun({deckId:'red',stakeId:'white',balance:6,cards:standardDeck(),ante:1,nextKind:'big',target:450});
 exact.observed.shop=known({...emptyShop,cardOffers:[jokerOffer('mad',4),jokerOffer('smiley',4)]});
 const exactEstimate=(state:GameStateV02,opts:{comparisonSamples:32|64|128})=>{
  const n=opts.comparisonSamples;
  const hasAny=(state.observed.jokers.status==='known'?state.observed.jokers.value.length:0)>0;
  const wins=hasAny?n:Math.floor(n*0.5);
  const trials=Array.from({length:n},(_,i)=>mockTrial(i,i<wins?'win':'loss',i<wins?500:300,1,i<wins?7:null));
  return mockEstimate(n,trials);
 };
 const exactRes=assessRunWithShopPlans(exact,exactEstimate);
 assert.equal(exactRes.shop?.kind,'plan');
 if(exactRes.shop?.kind==='plan')assert.match(exactRes.shop.reason,/igual margen y saldo/);
});

// ---------------------------------------------------------------------------
// P6 — Coupon Ante 1 Big / Ante 2 boss calibration & Handy/Garbage/Speed counters
// ---------------------------------------------------------------------------
test('P6: Coupon checks boss on Ante 1 Big / Ante 2; Handy/Garbage/Speed compare observed counters against max play cashout',()=>{
 // Audit case 2674595661/5/10: Ante 1 Big Coupon with weak non-straight Spades deck vs The Goad (max 4×140=560 < 600) must play
 const couponWeak=blindRun('red','gold');
 couponWeak.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_goad'),target:known(600),reward:known(5)});
 const weakIds=new Set(['2S','4S','6S','8S','10S','QS','AS','3H']);
 couponWeak.observed.deck=known({cards:standardDeck().filter(c=>weakIds.has(c.instanceId))});
 setBlind(couponWeak,1,'big','tag_coupon');
 assert.equal(success(guideBlindChoice(couponWeak)).recommendation.preferred,'play');

 // Unknown boss on Ante 1 Big Coupon -> tradeoff
 couponWeak.observed.visibleBoss=unknown;
 const couponUnk=success(guideBlindChoice(couponWeak));
 assert.equal(couponUnk.recommendation.preferred,null);
 assert.equal(couponUnk.recommendation.status,'tradeoff');

 // Strong build on Ante 1 Big Coupon -> skip
 couponWeak.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_psychic'),target:known(600),reward:known(5)});
 couponWeak.observed.deck=known({cards:Array.from({length:12},(_,i)=>({instanceId:`a${i}`,rank:'A' as const,suit:'S' as const,enhancement:'none' as const,seal:'none' as const,edition:'base' as const,extraChips:0}))});
 assert.equal(success(guideBlindChoice(couponWeak)).recommendation.preferred,'skip');

 // Audit case 2627587857/1/190: Garbage with 31 unused discards ($31) vs max play cashout (~$12) -> tradeoff / skip when ready
 const garbage=blindRun('red','gold');
 garbage.observed.money=known(25);
 garbage.skipTagTotals={handsPlayed:known(15),unusedDiscards:known(31)};
 setBlind(garbage,5,'big','tag_garbage',15_000);
 const garbTrade=success(guideBlindChoice(garbage));
 assert.equal(garbTrade.recommendation.preferred,null);
 assert.equal(garbTrade.askNextBlindPlan,true);
 assert.match(garbTrade.recommendation.reason,/\$31/);
 assert.equal(success(guideBlindChoice(garbage,{nextBlindPlan:'ready'})).recommendation.preferred,'skip');
 assert.equal(success(guideBlindChoice(garbage,{nextBlindPlan:'need_shop'})).recommendation.preferred,'play');

 // Audit case 2676177600/2/304: Handy with 40 hands played ($40) -> tradeoff / skip when ready
 const handy=blindRun('blue','gold');
 handy.observed.money=known(25);
 handy.skipTagTotals={handsPlayed:known(40),unusedDiscards:known(10)};
 setBlind(handy,6,'small','tag_handy',20_000);
 assert.equal(success(guideBlindChoice(handy)).recommendation.preferred,null);
 assert.equal(success(guideBlindChoice(handy,{nextBlindPlan:'ready'})).recommendation.preferred,'skip');

 // Low counter ($5 <= max play cashout) stays play
 handy.skipTagTotals={handsPlayed:known(5),unusedDiscards:known(10)};
 assert.equal(success(guideBlindChoice(handy)).recommendation.preferred,'play');

 // Speed Tag with 6 prior skips -> (6 + 1) * $5 = $35 > max play cashout -> tradeoff / skip when ready
 const speed=blindRun('red','gold');
 speed.observed.money=known(25);
 speed.observed.jokerContext=known({blindsSkipped:known(6)});
 setBlind(speed,6,'big','tag_skip',30_000);
 assert.equal(success(guideBlindChoice(speed)).recommendation.preferred,null);
 assert.equal(success(guideBlindChoice(speed,{nextBlindPlan:'ready'})).recommendation.preferred,'skip');
});

// ---------------------------------------------------------------------------
// P7 — Interest-cap surplus (Caso #1) & persistent resource vouchers (Paint Brush)
// ---------------------------------------------------------------------------
test('P7: fallback surfaces interest-cap surplus options (Caso #1) and persistent resource vouchers (Paint Brush)',()=>{
 // Exact Caso #1 from docs/casos-consejo-pendientes.md
 const caso1=shopRun({deckId:'red',stakeId:'white',balance:43,cards:standardDeck(),ante:2,nextKind:'boss',bossId:'the_pillar',target:1600});
 caso1.observed.jokers=known([makeJoker(caso1,'smiley')]);
 caso1.observed.shop=known({
  ...emptyShop,
  cardOffers:[jokerOffer('misprint',4),jokerOffer('riff_raff',6)],
  voucherOffers:[voucherOffer('v_blank',10)],
  packOffers:[
   {offerId:'cel-1',catalogId:'celestial-normal',price:known(4)},
   {offerId:'std-1',catalogId:'standard-normal',price:known(4)},
  ],
 });
 const res1=assessRunWithShopPlans(caso1);
 assert.equal(res1.shop?.kind,'compare','Caso #1 must not blindly hold with $18 surplus over $25 cap');
 if(res1.shop?.kind==='compare'){
  assert.match(res1.shop.reason,/\$18 sobre el tope de interés de \$25/);
  assert.match(res1.shop.reason,/1\/5 comodines/);
  assert.doesNotMatch(res1.shop.reason,/Blank/);
  assert.doesNotMatch(res1.shop.reason,/Standard/);
 }

 // Audit case 2675466734:3:11: Paint Brush ($10) at $25 leaves $15 -> surfaced as compare instead of hold
 const paintBrush=shopRun({deckId:'red',stakeId:'gold',balance:25,cards:standardDeck(),ante:2,nextKind:'boss',bossId:'the_pillar',target:1600});
 paintBrush.observed.shop=known({...emptyShop,voucherOffers:[voucherOffer('v_paint_brush',10)]});
 const pbRes=assessRunWithShopPlans(paintBrush);
 assert.equal(pbRes.shop?.kind,'compare');
 if(pbRes.shop?.kind==='compare')assert.match(pbRes.shop.reason,/Paint Brush|Brocha/i);
});

// ---------------------------------------------------------------------------
// P8 — Straight & Two-Pair->Full-House draw improvement in simulator
// ---------------------------------------------------------------------------
test('P8: simulator uses open-ended Straight and Two-Pair->Full-House draws deterministically',()=>{
 // 28-card deck (4..10 across all 4 suits): rich in straight draws, hits >=30/32 on 450 target
 const straightDeck=standardDeck().filter(c=>['4','5','6','7','8','9','10'].includes(c.rank));
 const state=shopRun({deckId:'red',stakeId:'gold',balance:10,cards:straightDeck,ante:1,nextKind:'big',target:450});
 const est1=estimateBlindSurvival(state,{sampling:'comparison',comparisonSamples:32});
 const est2=estimateBlindSurvival(state,{sampling:'comparison',comparisonSamples:32});
 assert.equal(est1.status,'estimated');
 assert.deepEqual(est1,est2,'straight-draw simulation stays strictly deterministic');
 if(est1.status==='estimated')assert.ok(est1.reachedCount>=30,`expected >=30/32 wins via straight draws, got ${est1.reachedCount}`);

 // 20-card high-rank deck (10, J, Q, K, A across 4 suits): Two-Pair -> Full House & Straight draws win cleanly on 600
 const fhDeck=standardDeck().filter(c=>['10','J','Q','K','A'].includes(c.rank));
 const fhState=shopRun({deckId:'red',stakeId:'gold',balance:10,cards:fhDeck,ante:1,nextKind:'boss',bossId:'the_psychic',target:600});
 const fhEst=estimateBlindSurvival(fhState,{sampling:'comparison',comparisonSamples:32});
 assert.equal(fhEst.status,'estimated');
 if(fhEst.status==='estimated')assert.ok(fhEst.reachedCount>=30,`expected >=30/32 wins on FH/high-straight deck, got ${fhEst.reachedCount}`);

 // Standard Yellow Deck Gold Stake Ante 1 Big (450): strong survival with straight & FH draws (29/32)
 const yellow=shopRun({deckId:'yellow',stakeId:'gold',balance:14,cards:standardDeck(),ante:1,nextKind:'big',target:450});
 const yEst=estimateBlindSurvival(yellow,{sampling:'comparison',comparisonSamples:32});
 assert.equal(yEst.status,'estimated');
 if(yEst.status==='estimated')assert.ok(yEst.reachedCount>=28,`expected >=28/32 wins on Yellow Gold A1 Big, got ${yEst.reachedCount}`);
});

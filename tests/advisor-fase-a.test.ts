import assert from 'node:assert/strict';
import test from 'node:test';
import {guideBlindChoice} from '../src/advisor/blind-guidance.js';
import {estimateBlindSurvival} from '../src/advisor/next-blind-survival.js';
import {assessRunWithShopPlans} from '../src/advisor/run-diagnosis.js';
import {assessSkipBudget} from '../src/advisor/skip-tag-budget.js';
import {HAND_BASES,cardChips,standardDeck} from '../src/catalog/initial.js';
import type {Card,HandId} from '../src/catalog/initial.js';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {applyRoundEvent,beginRound,finishRound} from '../src/rules/round.js';
import {scoreHand} from '../src/rules/scoring.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import type {CurrentShop,GameStateV02,JokerInstance} from '../src/state/model.js';
import {known,success} from './helpers.js';

const updatedAt='2026-12-19T06:00:00Z';
const unknown={status:'unknown',reason:'Sin registrar.'} as const;
const emptyShop:CurrentShop={shopId:'fase-a-shop',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]};
const jokerOffer=(catalogId:string,price:number,extra:Partial<CurrentShop['cardOffers'][number]>={})=>({
 offerId:catalogId,catalogId,label:catalogId,kind:'joker' as const,price:known(price),edition:known('base'),stickers:known([]),...extra
});
const planetOffer=(catalogId:string,label:string,price=3)=>({
 offerId:catalogId,catalogId,label,kind:'unsupported' as const,price:known(price),edition:known('base'),stickers:known([])
});

function bossShopRun(options:{deckId?:string;stakeId?:string;balance?:number;cards?:Card[];ante?:number;kind?:'small'|'big'|'boss';bossId?:string;target?:number;reward?:number}={}){
 const deckId=options.deckId??'red',stakeId=options.stakeId??'white',balance=options.balance??20;
 const newRun=success(createNewRun({runId:`fase-a-${deckId}-${stakeId}`,deckId,stakeId,updatedAt,profileConfirmed:true}));
 const step={updatedAt,inventory:{unchanged:true as const}};
 const played=success(applyRunProgress(newRun,{type:'enter_round'},{...step,expectedRevision:newRun.revision})).state;
 const shop=success(applyRunProgress(played,{type:'record_cashout',amount:balance-4,jokerUpdates:[]},{...step,expectedRevision:played.revision})).state;
 assert.equal(shop.schemaVersion,'0.2');
 if(options.cards)shop.observed.deck=known({cards:options.cards});
 const ante=options.ante??4,kind=options.kind??'boss';
 const bossId=kind==='boss'?(options.bossId??'the_plant'):'none';
 const target=options.target??(kind==='boss'?10000:450);
 const reward=options.reward??(kind==='boss'?5:4);
 shop.observed.nextBlind=known({ante,kind,bossId:known(bossId),target:known(target),reward:known(reward)});
 if(kind==='boss')shop.observed.visibleBoss=shop.observed.nextBlind;
 return shop;
}

function makeJoker(state:GameStateV02,catalogId:string,instanceId=catalogId,counters:JokerInstance['counters']={}):JokerInstance {
 const j=freshJokerInstance(catalogId,instanceId,'base',state);
 return {...j,counters:{...j.counters,...counters}};
}

function fullHandBases(overrides:Partial<Record<HandId,{level:number;chips:number;mult:number}>>={}){
 return known({
  values:Object.fromEntries(
   (Object.keys(HAND_BASES) as HandId[]).map(h=>[
    h,
    known(overrides[h]??{level:1,chips:HAND_BASES[h][0],mult:HAND_BASES[h][1]})
   ])
  ) as Record<HandId,ReturnType<typeof known<{level:number;chips:number;mult:number}>>>
 });
}

// ---------------------------------------------------------------------------
// Bosses: The Plant, The Eye, The Mouth, The Arm, The Tooth, The Serpent, The House
// ---------------------------------------------------------------------------
test('Fase A: The Plant debuffs face cards, interacts with Pareidolia and Chicot, and never leaks state',()=>{
 const base=bossShopRun({ante:4,bossId:'the_plant',target:10000});
 const before=structuredClone(base);

 // King of Spades is debuffed -> only High Card base 5x1 = 5
 const king=success(scoreHand(base,{cardIds:['KS'],discardsRemaining:3}));
 assert.equal(king.score,5,'debuffed King adds 0 chips under The Plant');
 // Ace of Spades is not a face card -> 5 + 11 = 16
 const ace=success(scoreHand(base,{cardIds:['AS'],discardsRemaining:3}));
 assert.equal(ace.score,16,'Ace scores normally under The Plant');
 assert.deepEqual(base,before);
 if(king.stateAfter.observed.deck.status==='known'&&'cards'in king.stateAfter.observed.deck.value){
  assert.equal(king.stateAfter.observed.deck.value.cards.some(c=>c.debuff),false,'debuff never leaks to stateAfter');
 }

 // Pareidolia makes Ace count as a face card -> debuffed by The Plant
 const parei=structuredClone(base);
 parei.observed.jokers=known([makeJoker(parei,'pareidolia')]);
 assert.equal(success(scoreHand(parei,{cardIds:['AS'],discardsRemaining:3})).score,5,'Pareidolia causes Ace to be debuffed under The Plant');

 // Chicot disables The Plant cleanly
 const chicot=structuredClone(base);
 chicot.observed.jokers=known([makeJoker(chicot,'chicot')]);
 assert.equal(success(scoreHand(chicot,{cardIds:['KS'],discardsRemaining:3})).score,15,'Chicot restores King chips');

 // Gold Queen held at end of round under The Plant pays $0
 const goldPlant=bossShopRun({ante:4,bossId:'the_plant',target:10000,balance:10});
 goldPlant.observed.deck=known({cards:standardDeck().map(c=>
  c.instanceId==='QH'?{...c,enhancement:'gold' as const}:
  c.instanceId==='AS'?{...c,extraChips:10000}:c
 )});
 const round=success(beginRound(goldPlant,['AS','QH','2S','3S','4S','5S','6S','7S']));
 const played=success(applyRoundEvent(round,{type:'play',cardIds:['AS'],drawnCardIds:[]},{expectedRevision:round.game.revision,updatedAt}));
 const settled=success(finishRound(played.round,{expectedRevision:played.round.game.revision,updatedAt}));
 assert.ok(settled.cashout);
 // $10 + $5 boss + $3 hands + $2 interest + $0 debuffed Gold Queen = $20
 assert.equal(settled.cashout.balanceAfter,20);
});

test('Fase A: The Eye debuffs repeated hand types and simulator switches hands',()=>{
 const base=bossShopRun({ante:3,bossId:'the_eye',target:4000});
 // Stateless scoreHand without roundPlayedHands fails honestly
 const stateless=scoreHand(base,{cardIds:['AS','AH'],discardsRemaining:3});
 assert.equal(stateless.ok,false);

 // In round: first Pair scores normally, second Pair scores 0 and leaves Green Joker unchanged
 base.observed.jokers=known([makeJoker(base,'green_joker','green-1',{greenMult:known(5)})]);
 const round=success(beginRound(base,['AS','AH','KS','KH','2C','3D','4C','5D']));
 const first=success(applyRoundEvent(round,{type:'play',cardIds:['AS','AH'],drawnCardIds:['6C','7D']},{expectedRevision:round.game.revision,updatedAt}));
 assert.ok(first.handScore&&first.handScore.score>0);
 const greenAfterFirst=first.handScore!.greenAfter['green-1'];
 assert.equal(greenAfterFirst,6);
 const repeat=success(applyRoundEvent(first.round,{type:'play',cardIds:['KS','KH'],drawnCardIds:['8C','9D']},{expectedRevision:first.round.game.revision,updatedAt}));
 assert.equal(repeat.handScore?.score,0,'repeated Pair under The Eye scores 0');
 assert.equal(repeat.handScore?.greenAfter['green-1'],6,'debuffed hand does not increment Green Joker');

 // Simulator wins against The Eye by switching hand types (e.g. Pair, Two Pair, High Card, Flush)
 const eyeSim=bossShopRun({ante:3,bossId:'the_eye',target:4000});
 eyeSim.observed.deck=known({cards:standardDeck().map(c=>({...c,extraChips:1200}))});
 const est=estimateBlindSurvival(eyeSim,{sampling:'comparison',comparisonSamples:32});
 assert.equal(est.status,'estimated');
 if(est.status==='estimated')assert.equal(est.reachedCount,32);
});

test('Fase A: The Mouth locks to the first played hand type',()=>{
 const base=bossShopRun({ante:2,bossId:'the_mouth',target:1600});
 const round=success(beginRound(base,['AS','AH','KS','KH','2C','3D','4C','5D']));
 const first=success(applyRoundEvent(round,{type:'play',cardIds:['AS','AH'],drawnCardIds:['6C','7D']},{expectedRevision:round.game.revision,updatedAt}));
 assert.equal(first.handScore?.hand,'pair');
 assert.ok((first.handScore?.score??0)>0);

 // Playing High Card (different type) scores 0
 const wrong=success(applyRoundEvent(first.round,{type:'play',cardIds:['2C'],drawnCardIds:['8C']},{expectedRevision:first.round.game.revision,updatedAt}));
 assert.equal(wrong.handScore?.score,0,'non-matching hand type under The Mouth scores 0');

 // Playing Pair again scores normally
 const right=success(applyRoundEvent(wrong.round,{type:'play',cardIds:['KS','KH'],drawnCardIds:['9C','10D']},{expectedRevision:wrong.round.game.revision,updatedAt}));
 assert.ok((right.handScore?.score??0)>0,'matching Pair scores normally under The Mouth');

 const mouthSim=bossShopRun({ante:2,bossId:'the_mouth',target:1600});
 mouthSim.observed.deck=known({cards:standardDeck().map(c=>({...c,extraChips:500}))});
 const est=estimateBlindSurvival(mouthSim,{sampling:'comparison',comparisonSamples:32});
 assert.equal(est.status,'estimated');
 if(est.status==='estimated')assert.equal(est.reachedCount,32);
});

test('Fase A: The Arm reduces played hand level before scoring (min level 1)',()=>{
 const base=bossShopRun({ante:2,bossId:'the_arm',target:1600});
 base.observed.handBases=fullHandBases({pair:{level:3,chips:40,mult:4}});
 const before=structuredClone(base);

 // Playing Pair (Lv3 40x4) drops to Lv2 (25x3) BEFORE scoring: (25 + 11 + 11) * 3 = 141
 const first=success(scoreHand(base,{cardIds:['AS','AH'],discardsRemaining:3}));
 assert.equal(first.score,(25+11+11)*3);
 assert.deepEqual(base,before,'input state is never mutated');
 assert.equal(first.stateAfter.observed.handBases.status,'known');
 if(first.stateAfter.observed.handBases.status==='known'&&'values'in first.stateAfter.observed.handBases.value){
  assert.deepEqual(first.stateAfter.observed.handBases.value.values.pair,known({level:2,chips:25,mult:3}));
 }

 // Level 1 stays at Level 1: High Card (5 + 11) * 1 = 16
 const lv1=success(scoreHand(base,{cardIds:['AS'],discardsRemaining:3}));
 assert.equal(lv1.score,16);
});

test('Fase A: The Tooth deducts $1 per played card before scoring and updates Bootstraps',()=>{
 const base=bossShopRun({ante:3,bossId:'the_tooth',target:4000,balance:12});
 base.observed.jokers=known([makeJoker(base,'bootstraps')]);
 // Starting $12, playing 3 cards -> $9 before scoring -> Bootstraps floor(9/5)*2 = +2 Mult!
 // High Card A (5 + 11) * (1 + 2) = 48; moneyAfter = $9, moneyDelta = -3
 const res=success(scoreHand(base,{cardIds:['AS','2C','3D'],discardsRemaining:3}));
 assert.equal(res.moneyDelta,-3);
 assert.deepEqual(res.stateAfter.observed.money,known(9));
 assert.equal(res.score,(5+11)*(1+2));
});

test('Fase A: The Serpent always draws 3 cards after play or discard and runs in simulator',()=>{
 const base=bossShopRun({ante:5,bossId:'the_serpent',target:22000});
 const initialHand=standardDeck().slice(0,8).map(c=>c.instanceId);
 const round=success(beginRound(base,initialHand));
 // Discard 1 card -> must draw 3 cards -> hand grows from 8 to 10!
 const nextThree=round.remaining.slice(0,3);
 const disc=success(applyRoundEvent(round,{type:'discard',cardIds:[initialHand[0]!],drawnCardIds:nextThree},{expectedRevision:round.game.revision,updatedAt}));
 assert.equal(disc.round.hand.length,10,'The Serpent draws 3 after discarding 1 card');

 // Play 1 card -> draws 3 more -> hand grows from 10 to 12!
 const nextThree2=disc.round.remaining.slice(0,3);
 const play=success(applyRoundEvent(disc.round,{type:'play',cardIds:[disc.round.hand[0]!],drawnCardIds:nextThree2},{expectedRevision:disc.round.game.revision,updatedAt}));
 assert.equal(play.round.hand.length,12,'The Serpent draws 3 after playing 1 card');

 // Simulator handles Serpent without exceeding hand-size cap (3-card draws shrink 5-card plays cleanly)
 const serpSim=bossShopRun({ante:5,bossId:'the_serpent',target:22000});
 serpSim.observed.deck=known({cards:standardDeck().map(c=>({...c,extraChips:1500}))});
 const est=estimateBlindSurvival(serpSim,{sampling:'comparison',comparisonSamples:32});
 assert.equal(est.status,'estimated');
 if(est.status==='estimated')assert.ok(est.reachedCount>=28,`expected >=28/32 wins on The Serpent, got ${est.reachedCount}`);
});

test('Fase A: The House simulates blind first hand honestly without peeking',()=>{
 const base=bossShopRun({ante:2,bossId:'the_house',target:1600});
 base.observed.deck=known({cards:standardDeck().map(c=>({...c,extraChips:400}))});
 const est1=estimateBlindSurvival(base,{sampling:'comparison',comparisonSamples:32});
 const est2=estimateBlindSurvival(base,{sampling:'comparison',comparisonSamples:32});
 assert.equal(est1.status,'estimated');
 assert.deepEqual(est1,est2,'The House simulation stays strictly deterministic');
 if(est1.status==='estimated')assert.equal(est1.reachedCount,32);
});

// ---------------------------------------------------------------------------
// Shop-plan pruning & budget speedup
// ---------------------------------------------------------------------------
test('Fase A: prunes unused stored Planets and dominated buy->sell round-trips while keeping Tarots and $0 flips',()=>{
 const strongAce={...standardDeck()[0]!,extraChips:1000-5-cardChips(standardDeck()[0]!)};
 const s=bossShopRun({ante:1,kind:'big',target:450,balance:18,cards:[strongAce]});
 s.observed.jokerContext=known({consumables:known([]),consumableSlots:known(2),planetsUsed:known([])});
 s.observed.shop=known({
  ...emptyShop,
  cardOffers:[planetOffer('c_mercury','Mercurio',3),planetOffer('c_pluto','Plutón',3),jokerOffer('joker',2)],
  voucherOffers:[{offerId:'v_blank',catalogId:'v_blank',price:known(10)}],
 });
 const assessed=assessRunWithShopPlans(s,undefined,10_000);
 const titles=(assessed.shopComparison?.plans??[]).map(p=>p.steps.join(' → '));
 assert.ok(titles.length<=10,`pruned shop should stay compact (<=10 plans), got ${titles.length}`);
 assert.equal(titles.some(t=>t.includes('para guardar')),false,'unused stored Planets without Observatory are pruned');
 assert.equal(titles.some(t=>t.includes('Vende Joker')),false,'dominated money-losing buy->sell Joker round-trip is pruned');
 assert.equal(assessed.shopComparison?.pending.some(p=>/tiempo de cálculo/i.test(p)),false,'no budget exhaustion');

 // Stored Tarots (non-Planets) are NOT pruned by the Planet-storage rule
 const tarotState=bossShopRun({ante:1,kind:'big',target:450,balance:18,cards:[strongAce]});
 tarotState.observed.jokerContext=known({consumables:known([]),consumableSlots:known(2),tarotsUsed:known(0)});
 tarotState.observed.shop=known({
  ...emptyShop,
  cardOffers:[planetOffer('c_hermit','El Ermitaño',3)],
 });
 const tarotRes=assessRunWithShopPlans(tarotState);
 const tarotTitles=(tarotRes.shopComparison?.plans??[]).map(p=>p.steps.join(' → '));
 assert.ok(tarotTitles.some(t=>t.includes('El Ermitaño para guardar')),'stored Tarots remain available in comparison');

 // Profitable $0 couponed Joker flip (buy $0 -> sell +$2) is NOT pruned!
 const flipState=bossShopRun({ante:1,kind:'big',target:450,balance:10,cards:[strongAce]});
 flipState.observed.jokerContext=known({consumables:known([]),consumableSlots:known(2)});
 flipState.observed.shop=known({
  ...emptyShop,
  cardOffers:[jokerOffer('joker',0,{couponed:true})],
 });
 const flipRes=assessRunWithShopPlans(flipState);
 const flipTitles=(flipRes.shopComparison?.plans??[]).map(p=>p.steps.join(' → '));
 assert.ok(flipTitles.some(t=>t==='Compra Joker → Vende Joker'),'profitable $0 buy->sell flip is preserved');
});

// ---------------------------------------------------------------------------
// Voucher Tag lower-bound cashout projection when outOfScope is unknown
// ---------------------------------------------------------------------------
test('Fase A: Voucher Tag uses guaranteed lower-bound cashout when outOfScope is unknown without assuming 0 rentals on Gold Stake',()=>{
 // Audit case 2624501777/5/329: Plasma White Stake, $28, A8 Small, outOfScope unknown -> $28+$4+$5=$37 >= $35 -> skip!
 const v28=success(createNewRun({runId:'voucher-lb-329',deckId:'plasma',stakeId:'white',updatedAt,profileConfirmed:true}));
 assert.equal(v28.phase,'blind_select');
 if(v28.phase!=='blind_select')throw Error('Expected blind_select');
 v28.observed.money=known(28);
 v28.observed.outOfScope=unknown;
 v28.phaseData.skipTag=known('tag_voucher');
 v28.observed.nextBlind=known({ante:8,kind:'small',bossId:known('none'),target:known(100_000),reward:known(3)});
 assert.equal(assessSkipBudget(v28,'tag_voucher').skip,true);
 assert.equal(success(guideBlindChoice(v28)).recommendation.preferred,'skip');

 // Audit case 2665537363/5/173: Plasma White Stake, $33, A6 Small, outOfScope unknown -> $42 >= $35 -> skip!
 const v33=structuredClone(v28);
 v33.observed.money=known(33);
 v33.observed.nextBlind=known({ante:6,kind:'small',bossId:known('none'),target:known(40_000),reward:known(3)});
 assert.equal(assessSkipBudget(v33,'tag_voucher').skip,true);

 // Below $35 ($14 + $4 + $2 = $20 < $35) -> still play
 const v14=structuredClone(v28);
 v14.observed.money=known(14);
 assert.equal(assessSkipBudget(v14,'tag_voucher').skip,false);

 // Gold Stake with unknown jokers NEVER assumes 0 rentals -> skip: false
 const goldUnk=success(createNewRun({runId:'voucher-lb-gold',deckId:'plasma',stakeId:'gold',updatedAt,profileConfirmed:true}));
 assert.equal(goldUnk.phase,'blind_select');
 if(goldUnk.phase!=='blind_select')throw Error('Expected blind_select');
 goldUnk.observed.money=known(28);
 goldUnk.observed.outOfScope=unknown;
 goldUnk.observed.jokers=unknown;
 goldUnk.phaseData.skipTag=known('tag_voucher');
 goldUnk.observed.nextBlind=known({ante:6,kind:'small',bossId:known('none'),target:known(40_000),reward:known(0)});
 assert.equal(assessSkipBudget(goldUnk,'tag_voucher').skip,false,'Gold Stake with unknown jokers must not invent 0 rentals');

 // Gold Stake with 2 known rental jokers: $28 - $6 = $22 -> +$4 +$4 = $30 < $35 -> skip: false
 const goldRentals=structuredClone(goldUnk);
 goldRentals.observed.jokers=known([
  {instanceId:'r1',catalogId:'joker',edition:known('base'),stickers:known(['rental']),sellValue:known(1),counters:{}},
  {instanceId:'r2',catalogId:'jolly',edition:known('base'),stickers:known(['rental']),sellValue:known(1),counters:{}},
 ]);
 assert.equal(assessSkipBudget(goldRentals,'tag_voucher').skip,false);

 // Gold Stake with known non-rental jokers: $28 + $4 + $5 = $37 >= $35 -> skip: true
 const goldClean=structuredClone(goldUnk);
 goldClean.observed.jokers=known([
  {instanceId:'c1',catalogId:'joker',edition:known('base'),stickers:known([]),sellValue:known(1),counters:{}},
 ]);
 assert.equal(assessSkipBudget(goldClean,'tag_voucher').skip,true);
});

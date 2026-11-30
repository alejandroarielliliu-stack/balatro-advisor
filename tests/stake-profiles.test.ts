import test from 'node:test';
import assert from 'node:assert/strict';
import {blindRequirement} from '../src/catalog/blinds.js';
import {DECK_PROFILES} from '../src/catalog/decks.js';
import {STAKE_IDS} from '../src/catalog/stakes.js';
import {createNewRun} from '../src/run/start.js';
import {applyRunProgress} from '../src/run/progress.js';
import {projectCashout} from '../src/rules/economy.js';
import {applyShopAction,freshJokerInstance} from '../src/rules/shop.js';
import {beginRound,finishRound} from '../src/rules/round.js';
import {known,success} from './helpers.js';

const updatedAt='2026-11-29T05:00:00Z';
function start(deckId:string,stakeId:string){
 return success(createNewRun({deckId,stakeId,updatedAt,profileConfirmed:true,runId:`profiles-${deckId}-${stakeId}`}));
}
function observed<T>(fact:{status:'known'; value:T}|{status:'unknown'}):T{
 assert.equal(fact.status,'known');
 return fact.value;
}
function requirement(...params:Parameters<typeof blindRequirement>){
 const result=blindRequirement(...params);
 assert.ok(result.ok);
 return result;
}
function shop(deckId:string,stakeId:string){
 const initial=start(deckId,stakeId),inventory={unchanged:true as const};
 const played=success(applyRunProgress(initial,{type:'enter_round'},{expectedRevision:initial.revision,updatedAt,inventory})).state;
 const state=success(applyRunProgress(played,{type:'record_cashout',amount:0,jokerUpdates:[]},
  {expectedRevision:played.revision,updatedAt,inventory})).state;
 const blind=requirement(1,'big','none',deckId,stakeId);
 state.observed.nextBlind=known({ante:1,kind:'big',bossId:known('none'),target:known(blind.target),reward:known(blind.reward)});
 return state;
}

test('the same state contract admits all 120 base-game profiles',()=>{
 for(const [deckId,config] of Object.entries(DECK_PROFILES))for(const [index,stakeId]of STAKE_IDS.entries()){
  const state=shop(deckId,stakeId);
  assert.equal(observed(state.observed.stakeId),stakeId);
  assert.equal(observed(observed(start(deckId,stakeId).observed.nextBlind).reward),index===0?3:0);
  const baseDiscards=deckId==='red'?4:3;
  assert.equal(observed(state.observed.resources.discardsPerRound),baseDiscards-(index>=4?1:0));
  assert.equal(config.engine,true);
  assert.equal(applyShopAction(state,{type:'hold'},{updatedAt,expectedRevision:state.revision}).ok,true);
 }
 assert.equal(createNewRun({deckId:'blue',stakeId:'inventada',updatedAt,profileConfirmed:true,runId:'bad-stake'}).ok,false);
});

test('stake scaling accumulates and Plasma doubles target independently from the prize',()=>{
 for(const [stakeId,expected]of [['white',800],['red',800],['green',900],['black',900],['blue',900],['purple',1000],['orange',1000],['gold',1000]] as const){
  assert.equal(requirement(2,'small','none','yellow',stakeId).target,expected);
  const big=requirement(2,'big','none','plasma',stakeId);
  assert.equal(big.target,expected*3);
  assert.equal(big.reward,4);
 }
 assert.equal(requirement(8,'boss','violet_vessel','plasma','gold').target,2_400_000);
 assert.equal(blindRequirement(2,'small','none','yellow','').ok,false);
});

test('initial items are physical instances and Zodiac can buy from its enlarged visible shelf',()=>{
 const magic=start('magic','white'),magicContext=observed(magic.observed.jokerContext!);
 assert.deepEqual(observed(magic.observed.outOfScope).vouchers,['v_crystal_ball']);
 const fools=observed(magicContext.consumables!);
 assert.deepEqual(fools.map(item=>item.catalogId),['c_fool','c_fool']);
 assert.notEqual(fools[0]!.instanceId,fools[1]!.instanceId);
 assert.equal(observed(magicContext.consumableSlots!),3);
 const nebula=start('nebula','blue');
 assert.deepEqual(observed(nebula.observed.outOfScope).vouchers,['v_telescope']);
 assert.equal(observed(observed(nebula.observed.jokerContext!).consumableSlots!),1);
 const ghost=start('ghost','gold');
 assert.equal(observed(observed(ghost.observed.jokerContext!).consumables!)[0]?.sellValue,2);
 const zodiac=shop('zodiac','gold');
 assert.deepEqual(observed(zodiac.observed.outOfScope).vouchers,['v_tarot_merchant','v_planet_merchant','v_overstock_norm']);
 zodiac.observed.shop=known({shopId:'test',ignoredOtherOffers:[],cardOffers:['a','b','c'].map(offerId=>({
  offerId,kind:'joker' as const,label:'Joker',catalogId:'joker',price:known(2),edition:known('base'),stickers:known([]),
 }))});
 assert.equal(applyShopAction(zodiac,{type:'buy',offerId:'c',instanceId:'bought'},
  {updatedAt,expectedRevision:zodiac.revision}).ok,true);
});

test('Rental is charged before interest and Perishable expires before its Golden income',()=>{
 const state=shop('blue','gold');
 const rental=freshJokerInstance('joker','rented');
 const golden=freshJokerInstance('golden_joker','expiring');
 rental.stickers=known(['rental']);
 golden.stickers=known(['perishable']);
 golden.counters.perishTally=known(1);
 state.observed.jokers=known([rental,golden]);
 state.observed.money=known(26);
 const projection=success(projectCashout(state,{won:true,handsRemaining:1,noMoneyChangesDuringRound:true}));
 assert.equal(projection.rentalCost,3);
 assert.equal(projection.interest,4);
 assert.equal(projection.goldenIncome,0);
 assert.equal(projection.balanceAfter,32);
 const deck=observed(state.observed.deck);
 assert.ok('cards'in deck);
 const round=success(beginRound(state,deck.cards.slice(0,8).map(card=>card.instanceId)));
 round.status='won';round.handsLeft=4;round.score=600;
 const finished=success(finishRound(round,{updatedAt,expectedRevision:round.game.revision}));
 assert.equal(observed(observed(finished.state.observed.jokers)[1]!.counters.perishTally!),0);
 assert.equal(finished.cashout?.rentalCost,3);
 assert.equal(observed(golden.counters.perishTally),1);
 state.observed.jokers=finished.state.observed.jokers;
 assert.equal(beginRound(state,deck.cards.slice(0,8).map(card=>card.instanceId)).ok,false);
});

test('a newly purchased Perishable starts at five and the observed round advances it exactly once',()=>{
 const initial=shop('yellow','gold');
 initial.observed.shop=known({shopId:'stickers',ignoredOtherOffers:[],cardOffers:[{
  offerId:'o',kind:'joker',label:'Joker',catalogId:'joker',price:known(1),edition:known('base'),stickers:known(['perishable','rental']),
 }]});
 const bought=success(applyShopAction(initial,{type:'buy',offerId:'o',instanceId:'owned'},
   {updatedAt,expectedRevision:initial.revision})).state;
 assert.equal(observed(observed(bought.observed.jokers)[0]!.counters.perishTally!),5);
 assert.equal(observed(bought.observed.money),13);
 const inventory={unchanged:true as const};
 const selection=success(applyRunProgress(bought,{type:'leave_shop'},{updatedAt,expectedRevision:bought.revision,inventory})).state;
 const played=success(applyRunProgress(selection,{type:'enter_round'},{updatedAt,expectedRevision:selection.revision,inventory})).state;
 const result=success(applyRunProgress(played,{type:'report_result',outcome:'won'},
   {updatedAt,expectedRevision:played.revision,inventory})).state;
 assert.equal(observed(observed(result.observed.jokers)[0]!.counters.perishTally!),4);
 const cashout=success(applyRunProgress(result,{type:'record_cashout',amount:4,money:14,jokerUpdates:[]},
   {updatedAt,expectedRevision:result.revision,inventory})).state;
 assert.equal(observed(observed(cashout.observed.jokers)[0]!.counters.perishTally!),4);
 assert.equal(observed(cashout.observed.money),14);
 assert.equal(observed(cashout.observed.stakeId),'gold');
});

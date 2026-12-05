import assert from 'node:assert/strict';
import test from 'node:test';
import {assessRunWithShopPlans} from '../src/advisor/run-diagnosis.js';
import {evaluateShopContext,recordedShopSnapshot} from '../src/advisor/shop-context.js';
import type {Card} from '../src/catalog/initial.js';
import {createNewRun} from '../src/run/start.js';
import {applyRunProgress} from '../src/run/progress.js';
import {applyShopPlayingCard} from '../src/rules/shop-playing-card.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import {analysisBinding,createConfirmedStore} from '../src/storage/confirmed-store.js';
import type {Fact,GameStateV02} from '../src/state/model.js';
import {known,MemoryStorage,success} from './helpers.js';

const time='2026-12-04T12:00:00Z';
const action={type:'buy_playing_card',offerId:'stock-card'} as const;
const ace:Card={instanceId:'added-ace',rank:'A',suit:'S',enhancement:'none',edition:'base',seal:'none',extraChips:0};
const mutation=(state:GameStateV02)=>({expectedRevision:state.revision,updatedAt:time});
const get=<T>(fact:Fact<T>):T=>{assert.equal(fact.status,'known');return fact.value;};

function fixture(vouchers:string[]=[],card:Card=ace,price=1):GameStateV02{
 const started=success(createNewRun({runId:'direct-card',deckId:'red',profileConfirmed:true,updatedAt:time}));
 const inventory={unchanged:true} as const;
 const round=success(applyRunProgress(started,{type:'enter_round'},{...mutation(started),inventory})).state;
 const state=success(applyRunProgress(round,{type:'record_cashout',amount:8,jokerUpdates:[]},{...mutation(round),inventory})).state;
 get(state.observed.outOfScope).vouchers=vouchers;
 state.observed.shop=known({shopId:'stock',cardOffers:[{offerId:action.offerId,catalogId:'playing_card',kind:'unsupported',label:'A♠',
  price:known(price),edition:known(card.edition),stickers:known([]),card:structuredClone(card)}],ignoredOtherOffers:[]});
 return state;
}

test('Magic Trick unlocks plain direct cards. Illusion permits enhancement and edition at the quoted price',()=>{
 const enhanced={...ace,enhancement:'steel',edition:'holographic'};
 for(const [state,code]of [[fixture(),'missing_prerequisite'],[fixture(['v_magic_trick'],enhanced,4),'missing_prerequisite'],
  [fixture(['v_magic_trick','v_illusion'],enhanced,3),'unsupported_price'],
  [fixture(['v_magic_trick','v_illusion'],{...enhanced,seal:'red'},4),'unsupported_modifier']] as const){
  const change=applyShopPlayingCard(state,action,mutation(state));
  assert.equal(!change.ok&&change.errors[0]?.code,code);
 }
 const plain=fixture(['v_magic_trick']);
 assert.equal(get(success(applyShopPlayingCard(plain,action,mutation(plain))).state.observed.money),11);
 const state=fixture(['v_magic_trick','v_illusion'],enhanced,4);
 const memory=new MemoryStorage(),store=createConfirmedStore(()=>memory);
 success(store.initialize(state));
 const saved=success(store.confirm({confirmationId:'card',confirmed:true,expected:analysisBinding(state),updatedAt:time,action}));
 const deck=get(saved.state.observed.deck);
 assert.ok('cards'in deck);
 assert.equal(deck.cards.length,53);
 assert.deepEqual(deck.cards.at(-1),enhanced);
 assert.equal(get(saved.state.observed.money),8);
 assert.deepEqual(get(saved.state.observed.shop).cardOffers,[]);
 assert.deepEqual(saved.history[0]?.action,action);
 assert.equal(get(state.observed.shop).cardOffers.length,1);
});

test('Advisor compares the observed deck addition including Hologram growth and recommends a survival upgrade',()=>{
 const state=fixture(['v_magic_trick']);
 state.observed.deck=known({cards:[0,1].map(id=>({...ace,instanceId:'king-'+id,rank:'K',suit:'C',extraChips:80}))});
 state.observed.jokers=known([freshJokerInstance('hologram','owned-hologram','base',state)]);
 const before=structuredClone(state);
 const option=evaluateShopContext(state,recordedShopSnapshot(state,'stock')).options.find(option=>option.id===action.offerId);
 assert.equal(option?.coverage,'modeled');
 const assessed=assessRunWithShopPlans(state);
 assert.equal(assessed.shop?.kind,'buy');
 assert.equal(assessed.shop.offerKind,'playing_card');
 assert.equal(assessed.shop.offerId,action.offerId);
 assert.equal(assessed.shop.moneyAfter,11);
 assert.match(assessed.shop.reason,/32 de 32 pruebas, frente a 0/);
 assert.deepEqual(state,before);
});

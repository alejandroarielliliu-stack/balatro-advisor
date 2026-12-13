import assert from 'node:assert/strict';
import test from 'node:test';
import {computeCashoutBreakdown} from '../src/run/cashout-breakdown.js';
import {createNewRun} from '../src/run/start.js';
import type {JokerInstance} from '../src/state/model.js';
import {known,success} from './helpers.js';

const time='2026-12-12T20:00:00Z';
const unknown={status:'unknown' as const,reason:'No observado.'};
const joker=(id:string,catalogId:string,counters:JokerInstance['counters']={},stickers:string[]=[]):JokerInstance=>({
  instanceId:id,catalogId,edition:known('base'),stickers:known(stickers),sellValue:known(2),counters,
});

test('Calcula cobro estándar: ciega + manos restantes + intereses con tope por vales y To the Moon',()=>{
  const state=success(createNewRun({runId:'cashout-std',updatedAt:time,deckId:'red',profileConfirmed:true}));
  state.observed.money=known(34);
  state.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_hook'),target:known(600),reward:known(8)});

  // Matches Balatro reference screenshot: $8 blind + 4 hands ($4) + 5 interest ($5) = $17.
  const b=computeCashoutBreakdown(state,{handsRemaining:4});
  assert.equal(b.blindReward,8);
  assert.equal(b.handsDollars,4);
  assert.equal(b.needsDiscardsInput,false);
  assert.equal(b.interest.enabled,true);
  assert.equal(b.interest.units,5);
  assert.equal(b.interest.maxDollars,5);
  assert.equal(b.interest.dollars,5);
  assert.equal(b.earned,17);
  assert.equal(b.balanceAfter,51);

  // Seed Money raises cap to $10, Money Tree to $20, and To the Moon doubles interest per $5.
  state.observed.money=known(60);
  state.observed.outOfScope=known({vouchers:['v_seed_money'],consumables:[],pendingTags:[],otherModifiers:[]});
  state.observed.jokers=known([joker('moon','to_the_moon')]);
  const boosted=computeCashoutBreakdown(state,{handsRemaining:2});
  assert.equal(boosted.interest.units,10);
  assert.equal(boosted.interest.ratePer5,2);
  assert.equal(boosted.interest.maxDollars,20);
  assert.equal(boosted.interest.dollars,20);
  assert.equal(boosted.earned,8+2+20);
});

test('Etiquetas de inversión pagan $25 por copia solo al vencer ciega jefe',()=>{
  const state=success(createNewRun({runId:'cashout-inv',updatedAt:time,deckId:'red',profileConfirmed:true}));
  state.observed.money=known(4);
  state.observed.jokerContext=known({tags:known(['tag_investment','tag_investment'])});

  const small=computeCashoutBreakdown(state,{handsRemaining:2});
  assert.equal(small.lines.length,0);
  assert.equal(small.earned,3+2);

  state.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_hook'),target:known(600),reward:known(5)});
  const boss=computeCashoutBreakdown(state,{handsRemaining:1});
  assert.equal(boss.lines.filter(l=>l.kind==='tag').length,2);
  assert.equal(boss.earned,5+1+50);
  assert.equal(boss.balanceAfter,60);
});

test('Baraja verde paga $2/mano + $1/descarte sin intereses y Delayed Gratification paga solo sin descartar',()=>{
  const green=success(createNewRun({runId:'cashout-green',updatedAt:time,deckId:'green',profileConfirmed:true}));
  green.observed.money=known(50);
  const waiting=computeCashoutBreakdown(green,{handsRemaining:3});
  assert.equal(waiting.needsDiscardsInput,true);
  assert.equal(waiting.interest.enabled,false);
  assert.equal(waiting.interest.dollars,0);
  assert.equal(waiting.earned,null);

  const done=computeCashoutBreakdown(green,{handsRemaining:3,discardsRemaining:2});
  assert.equal(done.handsDollars,6);
  assert.equal(done.discardsDollars,2);
  assert.equal(done.earned,3+6+2);

  const red=success(createNewRun({runId:'cashout-dg',updatedAt:time,deckId:'red',profileConfirmed:true}));
  red.observed.jokers=known([joker('dg','delayed_grat')]);
  assert.equal(computeCashoutBreakdown(red,{handsRemaining:2,discardsRemaining:4}).earned,3+2+8);
  assert.equal(computeCashoutBreakdown(red,{handsRemaining:2,discardsRemaining:3}).earned,3+2+0);
});

test('Comodines económicos (Golden, Cloud 9, Rocket, Satellite), Perecederos y Alquiler siguen 1.0.1o-FULL',()=>{
  const state=success(createNewRun({runId:'cashout-jokers',updatedAt:time,deckId:'red',stakeId:'gold',profileConfirmed:true}));
  state.observed.money=known(13);
  state.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_hook'),target:known(600),reward:known(5)});
  state.observed.jokerContext=known({tags:known([]),planetsUsed:known(['c_mercury','c_venus','c_mercury'])});
  state.observed.jokers=known([
    joker('gold','golden_joker',{},['rental']),
    joker('c9','cloud_9'),
    joker('rk','rocket',{dollars:known(1)}),
    joker('sat','satellite'),
    joker('expired','golden_joker',{perishTally:known(1)},['perishable']),
  ]);

  const b=computeCashoutBreakdown(state,{handsRemaining:2});
  // Rental ($3) deducted before interest: $13 - $3 = $10 -> $2 interest.
  // Blind $5 + hands $2 + interest $2 + Golden $4 + Cloud 9 ($4) + Rocket ($1+$2 boss=$3) + Satellite ($2) = $22.
  // Expired perishable Golden Joker pays $0 and is excluded.
  assert.equal(b.rentalCost,3);
  assert.equal(b.interest.dollars,2);
  assert.equal(b.earned,5+2+2+4+4+3+2);
  assert.equal(b.balanceAfter,13-3+22);
});

test('Datos desconocidos (saldo, Rocket sin contador) nunca inventan $0 y marcan missingFacts',()=>{
  const state=success(createNewRun({runId:'cashout-unknown',updatedAt:time,deckId:'red',profileConfirmed:true}));
  state.observed.money=unknown;
  const b=computeCashoutBreakdown(state,{handsRemaining:3});
  assert.equal(b.interest.dollars,null);
  assert.equal(b.earned,null);
  assert.ok(b.missingFacts.length>0);
});

test('Ciega jefe sin identificar calcula $5 (Antes 1-7) y $8 (Ante 8) sin asumir manos iniciales en Ante 2+',()=>{
  const ante1=success(createNewRun({runId:'cashout-boss-ante1',updatedAt:time,deckId:'red',profileConfirmed:true}));
  ante1.observed.money=known(10);
  ante1.observed.nextBlind=known({ante:1,kind:'boss',bossId:unknown,target:unknown,reward:unknown});
  const b1=computeCashoutBreakdown(ante1,{handsRemaining:1});
  assert.equal(b1.blindReward,5);
  assert.equal(b1.startingHands,4);
  assert.equal(b1.earned,5+1+2);
  assert.deepEqual(b1.missingFacts,[]);

  const ante8=success(createNewRun({runId:'cashout-boss-ante8',updatedAt:time,deckId:'red',profileConfirmed:true}));
  ante8.observed.money=known(25);
  ante8.observed.nextBlind=known({ante:8,kind:'boss',bossId:unknown,target:unknown,reward:unknown});
  const b8=computeCashoutBreakdown(ante8,{handsRemaining:2});
  assert.equal(b8.blindReward,8);
  assert.equal(b8.startingHands,null,'No asume manos iniciales cuando The Needle podría aplicar');
  assert.equal(b8.earned,8+2+5);
  assert.deepEqual(b8.missingFacts,[]);
});

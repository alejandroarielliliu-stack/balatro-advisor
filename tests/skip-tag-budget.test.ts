import assert from 'node:assert/strict';
import test from 'node:test';
import {assessSkipBudget} from '../src/advisor/skip-tag-budget.js';
import {createNewRun} from '../src/run/start.js';
import {projectCashout} from '../src/rules/economy.js';
import {selectionScenarioState} from '../src/rules/tags.js';
import type {JokerInstance} from '../src/state/model.js';
import {known,success} from './helpers.js';

function run(){
 return success(createNewRun({runId:'skip-tag-budget',updatedAt:'2026-11-21T12:00:00Z',deckId:'red',profileConfirmed:true}));
}

const joker=(id:string,counters:JokerInstance['counters']={}):JokerInstance=>({
 instanceId:id,catalogId:id,edition:known('base'),stickers:known([]),sellValue:known(1),counters
});

test('el vale proyecta el cobro de la siguiente ciega hacia $35 y D6 puede decidir con $50 sin proyectar',()=>{
 const state=run();
 // Ante 1 Pequeña → Ciega Grande (+$4) + interés (+$5): $25 proyecta $34 (<$35), $26 proyecta $35 (≥$35).
 state.observed.money=known(25);
 assert.equal(assessSkipBudget(state,'tag_voucher').skip,false);
 state.observed.money=known(26);
 assert.equal(assessSkipBudget(state,'tag_voucher').skip,true);
 // Sin siguiente ciega registrada, exige $35 actuales para Vale y $50 actuales para D6.
 state.observed.nextBlind={status:'unknown',reason:'Siguiente ciega sin registrar.'};
 state.observed.money=known(34);
 assert.equal(assessSkipBudget(state,'tag_voucher').skip,false);
 state.observed.money=known(35);
 assert.equal(assessSkipBudget(state,'tag_voucher').skip,true);
 state.observed.money=known(49);
 assert.equal(assessSkipBudget(state,'tag_d_six').skip,false);
 state.observed.money=known(50);
 assert.equal(assessSkipBudget(state,'tag_d_six').skip,true);
});

test('D6 cuenta el cobro tras una victoria y el ingreso de Golden Joker o Cloud 9',()=>{
 const state=run();
 state.observed.money=known(37);
 // Ciega Grande +$4, interés +$5. Cero manos sobrantes da $46 antes de ingresos de Jokers.
 const withoutJokers=assessSkipBudget(state,'tag_d_six');
 assert.equal(withoutJokers.skip,false);
 assert.match(withoutJokers.reason,/\$46/);
 for(const id of ['golden_joker','cloud_9']){
  state.observed.jokers=known([joker(id)]);
  const before=structuredClone(state);
  const result=assessSkipBudget(state,'tag_d_six');
  assert.equal(result.skip,true,id);
  assert.match(result.reason,/llegarías a \$50, incluidos \$4 de jokers/,id);
  assert.deepEqual(state,before,'La proyección no deposita dinero ni cambia la partida.');
 }
});

test('D6 reconoce el pago de Rocket después del jefe y deja el importe desconocido sin inferir',()=>{
 const state=run();
 state.observed.money=known(37);
 state.observed.nextBlind=known({ante:1,kind:'big',bossId:known('none'),target:known(450),reward:known(4)});
 state.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_psychic'),target:known(600),reward:known(5)});
 state.observed.jokers=known([joker('rocket',{dollars:known(1)})]);
 const before=structuredClone(state);
 const payout=assessSkipBudget(state,'tag_d_six');
 assert.equal(payout.skip,true);
 // $37 + $5 del jefe + $5 de intereses + ($1 inicial de Rocket + $2 del jefe).
 assert.match(payout.reason,/llegarías a \$50, incluidos \$3 de jokers/);
 assert.deepEqual(state,before);
 state.observed.jokers=known([joker('rocket',{dollars:{status:'unknown',reason:'Pago de Rocket sin registrar.'}})]);
 const pending=assessSkipBudget(state,'tag_d_six');
 assert.equal(pending.skip,false);
 assert.match(pending.reason,/\$47.*Falta el pago de Rocket/);
});

test('D6 no cuenta el cobro posterior al jefe final ni presupone el saldo',()=>{
 const state=run();
 state.observed.money=known(49);
 state.observed.nextBlind=known({ante:8,kind:'big',bossId:known('none'),target:known(75_000),reward:known(4)});
 state.observed.visibleBoss=known({ante:8,kind:'boss',bossId:known('violet_vessel'),target:known(300_000),reward:known(8)});
 assert.equal(assessSkipBudget(state,'tag_d_six').skip,false);
 state.observed.money={status:'unknown',reason:'Saldo sin registrar.'};
 for(const tagId of ['tag_d_six','tag_voucher'] as const){
  const result=assessSkipBudget(state,tagId);
  assert.equal(result.skip,false);
  assert.match(result.reason,/Registra el saldo/);
 }
});

test('D6 calcula el premio de un jefe catalogado aunque H2 no puntúe sus manos',()=>{
 const state=run();
 state.observed.money=known(41);
 state.observed.nextBlind=known({ante:1,kind:'big',bossId:known('none'),target:known(450),reward:known(4)});
 state.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_pillar'),target:known(600),reward:known(5)});
 const before=structuredClone(state);
 const result=assessSkipBudget(state,'tag_d_six');
 assert.equal(result.skip,true);
 assert.match(result.reason,/Si ganas.*\$51/);
 assert.deepEqual(state,before);
 const shop=selectionScenarioState(state);
 shop.observed.nextBlind=state.observed.visibleBoss;
 const legacy=projectCashout(shop,{handsRemaining:0,discardsRemaining:0,won:true,noMoneyChangesDuringRound:true});
 assert.equal(legacy.ok,false);
 if(!legacy.ok)assert.equal(legacy.errors[0]?.code,'unsupported_blind');
});

test('D6 condiciona al triunfo sin descartar cuando Delayed Gratification completa el presupuesto',()=>{
 const state=run();
 state.observed.money=known(35);
 state.observed.jokers=known([joker('delayed_grat')]);
 const before=structuredClone(state);
 const result=assessSkipBudget(state,'tag_d_six');
 assert.equal(result.skip,true);
 assert.match(result.reason,/ganas la siguiente ciega sin descartar.*\$52, incluidos \$8 de jokers/);
 assert.deepEqual(state,before);

 state.observed.jokers=known([joker('delayed_grat'),joker('burglar')]);
 assert.equal(assessSkipBudget(state,'tag_d_six').skip,false);
 state.observed.jokers=known([joker('delayed_grat')]);
 state.observed.nextBlind=known({ante:2,kind:'big',bossId:known('none'),target:known(1200),reward:known(4)});
 state.observed.visibleBoss=known({ante:2,kind:'boss',bossId:known('the_water'),target:known(1600),reward:known(5)});
 assert.equal(assessSkipBudget(state,'tag_d_six').skip,false);
});

test('D6 no presupone que El buey o El diente dejarán intacto el saldo',()=>{
 const state=run();
 state.observed.money=known(41);
 state.observed.nextBlind=known({ante:6,kind:'big',bossId:known('none'),target:known(30_000),reward:known(4)});
 for(const bossId of ['the_ox','the_tooth']){
  state.observed.visibleBoss=known({ante:6,kind:'boss',bossId:known(bossId),target:known(40_000),reward:known(5)});
  state.observed.jokers=known([]);
  assert.equal(assessSkipBudget(state,'tag_d_six').skip,false,bossId);
  state.observed.jokers=known([joker('chicot')]);
  assert.equal(assessSkipBudget(state,'tag_d_six').skip,true,bossId);
 }
});

test('D6 respeta el tope de interés real de Seed Money y no salta en juego tardío con equipo 5/5 cerrado',()=>{
 const seedRun=run();
 seedRun.observed.money=known(49);
 seedRun.observed.outOfScope=known({vouchers:['v_seed_money'],consumables:[],pendingTags:[],otherModifiers:[]});
 seedRun.observed.nextBlind=known({ante:4,kind:'small',bossId:known('none'),target:known(6000),reward:known(3)});
 seedRun.observed.visibleBoss=known({ante:4,kind:'boss',bossId:known('the_pillar'),target:known(12000),reward:known(5)});
 // With Seed Money ($50 cap), D6 requires $50 + $15 + $10 = $75, not $50 ($62 projected -> $13 short).
 const rSeed=assessSkipBudget(seedRun,'tag_d_six');
 assert.equal(rSeed.skip,false);
 assert.match(rSeed.reason,/Faltan \$13 para el plan D6/);

 // Ante 7 with full 5/5 endgame roster (3 core xMults) must play even with $90 cash.
 const lateFull=run();
 lateFull.observed.money=known(90);
 lateFull.observed.nextBlind=known({ante:7,kind:'small',bossId:known('none'),target:known(35_000),reward:known(3)});
 lateFull.observed.visibleBoss=known({ante:7,kind:'boss',bossId:known('the_serpent'),target:known(70_000),reward:known(5)});
 lateFull.observed.jokers=known([
  joker('photograph'),joker('blue_joker'),joker('constellation'),joker('hologram'),joker('cavendish')
 ]);
 const rLate=assessSkipBudget(lateFull,'tag_d_six');
 assert.equal(rLate.skip,false);
 assert.match(rLate.reason,/equipo completo/);

 // Ante 7 Small Blind with 5/5 full shop-scaling roster (Hologram + Red Card) must NOT skip for Voucher Tag (#233).
 const lateVoucher=run();
 lateVoucher.observed.money=known(34);
 lateVoucher.observed.nextBlind=known({ante:7,kind:'small',bossId:known('none'),target:known(35_000),reward:known(3)});
 lateVoucher.observed.visibleBoss=known({ante:7,kind:'boss',bossId:known('the_mark'),target:known(70_000),reward:known(5)});
 lateVoucher.observed.jokers=known([
  joker('blue_joker'),joker('red_card'),joker('cloud_9'),joker('hologram'),joker('steel_joker')
 ]);
 const rVouch=assessSkipBudget(lateVoucher,'tag_voucher');
 assert.equal(rVouch.skip,false);
 assert.match(rVouch.reason,/Ante 7-8/);
});

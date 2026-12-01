import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createNewRun} from '../src/run/start.js';
import {applyRunProgress} from '../src/run/progress.js';
import type {RunProgressCommand,InventoryConfirmation} from '../src/run/progress.js';
import type {GameState,GameStateV02,Result} from '../src/state/model.js';
import {createConfirmedStore,analysisBinding,CONFIRMED_STORAGE_KEY} from '../src/storage/confirmed-store.js';
import {TAGS} from '../src/catalog/tags.js';
import {scoreHand} from '../src/rules/scoring.js';
import {projectCashout,interestOnBalance} from '../src/rules/economy.js';
import {applyPackAction} from '../src/rules/pack-shop.js';
import {applyShopAction} from '../src/rules/shop.js';
import {MemoryStorage,known,success} from './helpers.js';
const time='2026-10-16T20:00:00Z';
const unknown={status:'unknown' as const,reason:'No observado.'};
const start=()=>success(createNewRun({runId:'synthetic-tags',updatedAt:time,deckId:'yellow',profileConfirmed:true}));
const act=(s:GameStateV02,c:RunProgressCommand,inventory:InventoryConfirmation={unchanged:true})=>success(applyRunProgress(s,c,{expectedRevision:s.revision,updatedAt:time,inventory})).state;
const skip=(s:GameStateV02)=>act(s,{type:'skip_blind',atNextSelection:true});
const error=(r:Result<unknown>,code:string)=>{assert.ok(!r.ok,JSON.stringify(r));assert.equal(r.errors[0]!.code,code);};
// Phase/counter oracles: button_callbacks.lua:2740ff and card.lua:2429ff in owned
// 1.0.1o-FULL. Software tests, never presented as gameplay observation.
test('TAG01 catálogo 24 identidades únicas; metadatos no afirman efectos implementados',()=>{
 assert.equal(TAGS.length,24);assert.equal(new Set(TAGS.map(t=>t.id)).size,24);
 assert.equal(TAGS.find(t=>t.id==='tag_orbital')?.trigger,'immediate');assert.equal(TAGS.find(t=>t.id==='tag_juggle')?.trigger,'round_start_bonus');
});
test('TAG01 salto Pequeña → Grande → Jefe; no ronda, cobro, tienda ni ante extra; no muta entrada',()=>{
 const s=start(),before=structuredClone(s);s.observed.jokerContext=known({blindsSkipped:known(2),tags:known([])});const saved=structuredClone(s);
 const big=skip(s);assert.deepEqual(s,saved);assert.equal(big.phase,'blind_select');assert.equal(big.observed.nextBlind.status,'known');if(big.observed.nextBlind.status==='known')assert.deepEqual([big.observed.nextBlind.value.ante,big.observed.nextBlind.value.kind],[1,'big']);
 assert.equal(big.observed.money.status,'unknown');assert.equal(big.observed.shop.status,'unknown');assert.deepEqual(big.observed.lastCleared,before.observed.lastCleared);assert.equal(big.recentRounds,undefined);
 if(big.observed.jokerContext?.status==='known'){assert.deepEqual(big.observed.jokerContext.value.blindsSkipped,known(3));assert.equal(big.observed.jokerContext.value.tags?.status,'unknown');}else assert.fail();
 const boss=skip(big);if(boss.observed.nextBlind.status==='known')assert.equal(boss.observed.nextBlind.value.kind,'boss');else assert.fail();
 error(applyRunProgress(boss,{type:'skip_blind',atNextSelection:true},{expectedRevision:boss.revision,updatedAt:time,inventory:{unchanged:true}}),'illegal_skip');
});
test('TAG01 exige fin de efectos y fase válida; identifica datos incompatibles sin mutación',()=>{
 const s=start(),before=structuredClone(s),options={expectedRevision:0,updatedAt:time,inventory:{unchanged:true as const}};
 for(const c of [{type:'skip_blind'},{type:'skip_blind',atNextSelection:false},{type:'observe_skip_tag',tag:known('tag_fake')},{type:'observe_tag_queue',tags:known(['tag_fake'])},{type:'skip_blind',atNextSelection:true,tags:known(['tag_fake'])}])assert.equal(applyRunProgress(s,c,options).ok,false);
 const round=act(s,{type:'enter_round'});error(applyRunProgress(round,{type:'skip_blind',atNextSelection:true},{...options,expectedRevision:round.revision}),'wrong_phase');
 const next={ante:2,kind:'small',bossId:known('none'),target:known(800),reward:known(3)};
 error(applyRunProgress(s,{type:'skip_blind',atNextSelection:true,nextBlind:next},options),'wrong_blind');assert.deepEqual(s,before);
});
test('TAG01 saldo final absoluto admite cero; cola observada admite múltiples Double; no crea duplicados',()=>{
 let s=act(start(),{type:'observe_skip_tag',tag:known('tag_double')});
 s=act(s,{type:'skip_blind',atNextSelection:true,money:0,tags:known(['tag_double','tag_double'])});assert.deepEqual(s.observed.money,known(0));
 if(s.observed.jokerContext?.status==='known')assert.deepEqual(s.observed.jokerContext.value.tags,known(['tag_double','tag_double']));else assert.fail();
 s=act(s,{type:'observe_tag_queue',tags:known([])},{reconcile:{changedGroups:['jokerContext']}});if(s.observed.jokerContext?.status==='known')assert.deepEqual(s.observed.jokerContext.value.tags,known([]));
});
test('TAG01 no se reinician contadores al saltar; total previo desconocido no se convierte en uno',()=>{
 let s=start();s.observed.jokerContext=known({blindsSkipped:unknown,handCounts:{pair:known(4)}});s.observed.jokers=known([{instanceId:'g',catalogId:'green_joker',edition:known('base'),stickers:known([]),sellValue:known(2),counters:{greenMult:known(9)}}]);
 const owned=structuredClone(s.observed.jokers);s=skip(s);assert.deepEqual(s.observed.jokers,owned);if(s.observed.jokerContext?.status==='known'){assert.equal(s.observed.jokerContext.value.blindsSkipped?.status,'unknown');assert.deepEqual(s.observed.jokerContext.value.handCounts,{pair:known(4)});}
});
test('TAG01 Orbital invalida bases; jefe desconocido o Boss Tag invalida jefe anterior, no lo reutiliza',()=>{
 let s=start();s.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_psychic'),target:known(600),reward:known(5)});
 s=act(s,{type:'observe_skip_tag',tag:known('tag_boss')});s=skip(s);assert.equal(s.observed.visibleBoss.status,'unknown');
 s=act(s,{type:'observe_skip_tag',tag:known('tag_orbital')});s=skip(s);assert.equal(s.observed.handBases.status,'unknown');
 assert.equal(s.observed.nextBlind.status,'known');if(s.observed.nextBlind.status==='known')assert.equal(s.observed.nextBlind.value.bossId.status,'unknown');
});
test('TAG01 cola y total sobreviven a conciliación de otro historial; lo demás queda pendiente',()=>{
 let s=act(start(),{type:'skip_blind',atNextSelection:true,tags:known(['tag_double'])},{reconcile:{changedGroups:['jokerContext','deck']}});
 assert.equal(s.observed.deck.status,'unknown');if(s.observed.jokerContext?.status==='known'){assert.deepEqual(s.observed.jokerContext.value.blindsSkipped,known(1));assert.deepEqual(s.observed.jokerContext.value.tags,known(['tag_double']));assert.equal(s.observed.jokerContext.value.tarotsUsed,undefined);}else assert.fail();
});
function shop():GameState {const s=JSON.parse(readFileSync(new URL('../../examples/shop-purchase.json',import.meta.url),'utf8')) as GameState;s.observed.jokers=known([]);return s;}
const hand={cardIds:['8S','8H'],discardsRemaining:3};
test('TAG01 Investment se calcula en cobro compatible desde TAG01b; puntuación y compra siguen disponibles',()=>{
 const s=shop();s.observed.jokerContext=known({tags:known(['tag_investment'])});
 const score=scoreHand(s,hand);assert.ok(score.ok);assert.equal(score.value.score,52); // (10+8+8)*2, no jokers
 assert.ok(projectCashout(s,{handsRemaining:3,won:true,noMoneyChangesDuringRound:true}).ok);
 const boss=structuredClone(s);boss.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_psychic'),target:known(600),reward:known(5)});
 const cash=projectCashout(boss,{handsRemaining:3,won:true,noMoneyChangesDuringRound:true});assert.ok(cash.ok);assert.equal(cash.value.tagIncome,25);assert.equal(cash.value.balanceAfter,41);
 assert.ok(applyShopAction(s,{type:'buy',offerId:'o1',instanceId:'bought'},{expectedRevision:s.revision,updatedAt:time}).ok);
});
test('TAG01 Juggle/cola desconocida bloquean recursos afectados; interés de saldo no depende de etiquetas',()=>{
 for(const tags of [known(['tag_juggle']),unknown,known(['tag_fake']),known(['tag_orbital'])]){
  const s=shop();s.observed.jokerContext=known({tags});const score=scoreHand(s,hand);assert.ok(!score.ok);assert.ok(['unsupported_tag','unknown_data'].includes(score.errors[0]!.code));
  assert.ok(applyShopAction(s,{type:'buy',offerId:'o1',instanceId:'independent-buy'},{expectedRevision:s.revision,updatedAt:time}).ok);
  const interest=interestOnBalance(s);assert.ok(interest.ok);assert.equal(interest.value,1); // explicit $7, floor(7/5)
 }
 const missing=shop();missing.observed.jokerContext=unknown;assert.equal(scoreHand(missing,hand).ok,false);assert.ok(interestOnBalance(missing).ok);assert.ok(applyShopAction(missing,{type:'buy',offerId:'o1',instanceId:'independent-context-buy'},{expectedRevision:missing.revision,updatedAt:time}).ok);
 const s=shop();s.observed.jokerContext=known({tags:known(['tag_double','tag_rare'])});assert.ok(scoreHand(s,hand).ok);
});
test('TAG01 modo estricto y guardados anteriores mantienen su contrato; cola vacía no se invalida al entrar',()=>{
 let s=start();s=act(s,{type:'enter_round'});if(s.observed.jokerContext?.status==='known')assert.deepEqual(s.observed.jokerContext.value.tags,{status:'known',source:'confirmedPreset',value:[]});
 const legacy=shop();assert.ok(scoreHand(legacy,hand).ok);const strict=scoreHand(legacy,hand,{requireObserved:true});assert.ok(!strict.ok);assert.equal(strict.errors[0]!.code,'pending_rule');
});
test('TAG01 guardado atómico, cuota, recarga, revisión antigua, duplicado y deshacer',()=>{
 const memory=new MemoryStorage(),store=createConfirmedStore(()=>memory);let record=success(store.initialize(start()));
 const request={confirmationId:'skip-1',confirmed:true,expected:analysisBinding(record.state),updatedAt:time,command:{type:'skip_blind',atNextSelection:true,money:13,tags:known([])},inventory:{unchanged:true}};
 const raw=memory.getItem(CONFIRMED_STORAGE_KEY);memory.failWrite=true;assert.equal(store.progress(request).ok,false);assert.equal(memory.getItem(CONFIRMED_STORAGE_KEY),raw);memory.failWrite=false;
 record=success(store.progress(request));assert.equal(record.history.length,1);assert.equal(record.state.revision,1);assert.deepEqual(success(createConfirmedStore(()=>memory).load()),record);
 assert.equal(store.progress(request).ok,false);assert.equal(record.history.length,1);
 assert.equal(store.progress({...request,confirmationId:'stale'}).ok,false);
 record=success(store.undoLatest({confirmationId:'undo-skip',confirmed:true,expected:analysisBinding(record.state),updatedAt:time,targetEntryId:'skip-1',reason:'No había saltado.'}));assert.equal(record.state.revision,2);assert.deepEqual(record.state.observed.money,{status:'known',source:'confirmedPreset',value:14});if(record.state.observed.nextBlind.status==='known')assert.equal(record.state.observed.nextBlind.value.kind,'small');
});

// Pair (10+8+8)*2=52; Throwback 2 skips = ×1.5 ->78, 3 skips = ×1.75 ->91.
// Independent literal arithmetic using card.lua / documented Throwback rule, not model-generated oracle.
test('TAG01 total registrado alimenta Throwback sin fingir otra ronda ni crecimiento de Green',()=>{
 const real=start();real.observed.jokerContext=known({blindsSkipped:known(2),tags:known([])});
 const advanced=act(real,{type:'skip_blind',atNextSelection:true,tags:known([])});
 const before=shop();before.observed.jokers=known([{instanceId:'tb',catalogId:'throwback',edition:known('base'),stickers:known([]),sellValue:known(3),counters:{}}]);before.observed.jokerContext=known({blindsSkipped:known(2),tags:known([])});
 const after=structuredClone(before);assert.ok(advanced.observed.jokerContext);after.observed.jokerContext=advanced.observed.jokerContext;
 const a=scoreHand(before,hand),b=scoreHand(after,hand);assert.ok(a.ok);assert.ok(b.ok);assert.equal(a.value.score,78);assert.equal(b.value.score,91);
});

test('record_skip aplica Economía, Veloz, Orbital, Doble, cola y sobres gratuitos automáticamente',()=>{
 // Economy Tag: Yellow starts at $14 -> $28; with Double Tag on Big ($28 -> $56 -> $96 capped +$40 on 2nd copy).
 let econ=start(); // Yellow deck starts at $14, skips=0, tags=[]
 econ=act(econ,{type:'record_skip',tag:'tag_economy'});
 assert.equal(econ.phase,'blind_select');
 assert.deepEqual(econ.observed.money,known(28));
 if(econ.observed.nextBlind.status==='known'){
  assert.equal(econ.observed.nextBlind.value.kind,'big');
  assert.equal(econ.observed.nextBlind.value.target.status,'known');
  if(econ.observed.nextBlind.value.target.status==='known')assert.equal(econ.observed.nextBlind.value.target.value,450);
 }else assert.fail();
 if(econ.observed.jokerContext?.status==='known'){
  assert.deepEqual(econ.observed.jokerContext.value.blindsSkipped,known(1));
  assert.deepEqual(econ.observed.jokerContext.value.tags,{status:'known',source:'confirmedPreset',value:[]});
 }else assert.fail();

 // Speed Tag (tag_skip) with Double Tag: 1 prior skip -> newSkips=2 -> 2 copies * (5 * 2) = +$20.
 let speed=start();
 speed=act(speed,{type:'record_skip',tag:'tag_double'});
 assert.deepEqual(speed.observed.money,{status:'known',source:'confirmedPreset',value:14});
 if(speed.observed.jokerContext?.status==='known')assert.deepEqual(speed.observed.jokerContext.value.tags,{status:'known',source:'confirmedPreset',value:['tag_double']});
 speed=act(speed,{type:'record_skip',tag:'tag_skip'});
 assert.deepEqual(speed.observed.money,known(34)); // 14 + 2 * (5 * 2) = 34
 if(speed.observed.jokerContext?.status==='known'){
  assert.deepEqual(speed.observed.jokerContext.value.blindsSkipped,known(2));
  assert.deepEqual(speed.observed.jokerContext.value.tags,{status:'known',source:'confirmedPreset',value:[]});
 }else assert.fail();

 // Orbital Tag with Double Tag: upgrades Pair (base 10×2, +15/+1 per level) by 6 levels -> level 7, 100×8.
 let orbital=act(start(),{type:'record_skip',tag:'tag_double'});
 orbital=act(orbital,{type:'record_skip',tag:'tag_orbital',orbitalHand:'pair'});
 if(orbital.observed.handBases.status==='known'&&'values' in orbital.observed.handBases.value){
  assert.deepEqual(orbital.observed.handBases.value.values.pair,known({level:7,chips:100,mult:8}));
 }else assert.fail();

 // Queued tags (Double + Investment -> 2 Investments; Voucher preserved through round and consumed on shop entry).
 let queued=act(start(),{type:'record_skip',tag:'tag_double'});
 queued=act(queued,{type:'record_skip',tag:'tag_investment'});
 if(queued.observed.jokerContext?.status==='known'){
  assert.deepEqual(queued.observed.jokerContext.value.tags,{status:'known',source:'confirmedPreset',value:['tag_investment','tag_investment']});
 }else assert.fail();
 // Boss victory consumes Investment tags automatically:
 queued.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_hook'),target:known(600),reward:known(5)});
 queued=act(queued,{type:'enter_round'});
 queued=act(queued,{type:'record_cashout',amount:58,jokerUpdates:[]});
 assert.equal(queued.phase,'shop');
 if(queued.observed.jokerContext?.status==='known'){
  assert.deepEqual(queued.observed.jokerContext.value.tags,{status:'known',source:'confirmedPreset',value:[]});
 }else assert.fail();

 // Free Pack Tag (tag_charm -> arcana-mega) with Double Tag opens 2 chained $0 packs and returns to blind_select:
 let packRun=act(start(),{type:'record_skip',tag:'tag_double'});
 packRun=act(packRun,{type:'record_skip',tag:'tag_charm'});
 assert.equal(packRun.phase,'open_pack');
 assert.deepEqual(packRun.observed.money,{status:'known',source:'confirmedPreset',value:14});
 if(packRun.phase==='open_pack'){
  assert.equal(packRun.phaseData.returnTo,'blind_select');
  assert.equal(packRun.phaseData.context?.catalogId,'arcana-mega');
 }
 const firstSkip=success(applyPackAction(packRun,{type:'skip_open_pack'},{expectedRevision:packRun.revision,updatedAt:time})).state;
 assert.equal(firstSkip.phase,'open_pack');
 const secondSkip=success(applyPackAction(firstSkip,{type:'skip_open_pack'},{expectedRevision:firstSkip.revision,updatedAt:time})).state;
 assert.equal(secondSkip.phase,'blind_select');
 if(secondSkip.observed.nextBlind.status==='known')assert.equal(secondSkip.observed.nextBlind.value.kind,'boss');
});

test('Manual y Basura pagan acumulados observados, incluido cero y sin contar saltos',()=>{
 let run=act(start(),{type:'record_skip',tag:'tag_double'});
 run=act(run,{type:'enter_round'});
 // The entered final balance may contain hand/discard Joker payouts beyond the receipt.
 run=act(run,{type:'record_cashout',amount:5,money:29,handsPlayed:2,discardsRemaining:0,jokerUpdates:[]});
 assert.deepEqual(run.observed.money,known(29));
 assert.deepEqual(run.skipTagTotals,{handsPlayed:known(2),unusedDiscards:known(0)});
 run=act(run,{type:'leave_shop'});
 run=act(run,{type:'enter_round'});
 run=act(run,{type:'report_result',outcome:'won',handsUsed:4,discardsRemaining:3});
 run=act(run,{type:'collect_cashout',money:35});
 assert.deepEqual(run.skipTagTotals,{handsPlayed:known(6),unusedDiscards:known(3)});
 run=act(run,{type:'leave_shop'});
 const manual=act(run,{type:'record_skip',tag:'tag_handy'});
 const garbage=act(run,{type:'record_skip',tag:'tag_garbage'});
 assert.deepEqual(manual.observed.money,known(47));
 assert.deepEqual(garbage.observed.money,known(41));
 assert.deepEqual(manual.skipTagTotals,run.skipTagTotals);
});

test('Un acumulado incompleto requiere saldo observado y no se confunde con cero',()=>{
 let run=act(start(),{type:'enter_round'});
 run=act(run,{type:'record_cashout',amount:5,discardsRemaining:0,jokerUpdates:[]});
 run=act(run,{type:'leave_shop'});
 assert.equal(run.skipTagTotals?.handsPlayed.status,'unknown');
 assert.deepEqual(run.skipTagTotals?.unusedDiscards,known(0));
 const unchanged=structuredClone(run),options={expectedRevision:run.revision,updatedAt:time,inventory:{unchanged:true}} as const;
 error(applyRunProgress(run,{type:'record_skip',tag:'tag_handy'},options),'skip_balance_required');
 assert.deepEqual(run,unchanged);
 assert.deepEqual(act(run,{type:'record_skip',tag:'tag_garbage'}).observed.money,run.observed.money);
 const manual=act(run,{type:'record_skip',tag:'tag_handy',observedMoneyAfter:23});
 assert.deepEqual(manual.observed.money,known(23));
 assert.equal(manual.skipTagTotals?.handsPlayed.status,'unknown');
 const nextRound=act(manual,{type:'enter_round'});
 const collected=act(nextRound,{type:'record_cashout',amount:5,handsPlayed:2,discardsRemaining:1,jokerUpdates:[]});
 assert.equal(collected.skipTagTotals?.handsPlayed.status,'unknown');
 assert.deepEqual(collected.skipTagTotals?.unusedDiscards,known(1));
});

test('Los guardados antiguos conservan sus datos y piden el saldo del premio que no pueden calcular',()=>{
 const run=start();delete run.skipTagTotals;
 const options={expectedRevision:run.revision,updatedAt:time,inventory:{unchanged:true}} as const;
 error(applyRunProgress(run,{type:'record_skip',tag:'tag_garbage'},options),'skip_balance_required');
 assert.deepEqual(act(run,{type:'record_skip',tag:'tag_garbage',observedMoneyAfter:0}).observed.money,known(0));
 run.observed.jokerContext=known({tags:unknown,blindsSkipped:known(0)});
 error(applyRunProgress(run,{type:'record_skip',tag:'tag_economy'},options),'skip_balance_required');
 assert.deepEqual(act(run,{type:'record_skip',tag:'tag_economy',observedMoneyAfter:42}).observed.money,known(42));
 error(applyRunProgress(run,{type:'record_skip',tag:'tag_investment',observedMoneyAfter:42},options),'invalid_skip_balance');
});

test('Recarga registra comodines comunes, respeta orden Negativa, Showman y huecos llenos',()=>{
 const base=start();
 const opts=(s:GameStateV02)=>({expectedRevision:s.revision,updatedAt:time,inventory:{unchanged:true as const}});

 // Missing or incomplete observations when slots are open:
 error(applyRunProgress(base,{type:'record_skip',tag:'tag_top_up'},opts(base)),'missing_top_up');
 error(applyRunProgress(base,{type:'record_skip',tag:'tag_top_up',topUpJokers:[{catalogId:'joker',edition:'base'}]},opts(base)),'incomplete_top_up');
 // Non-Common or duplicate without Showman:
 error(applyRunProgress(base,{type:'record_skip',tag:'tag_top_up',topUpJokers:[{catalogId:'blueprint',edition:'base'},{catalogId:'joker',edition:'base'}]},opts(base)),'invalid_top_up_joker');
 error(applyRunProgress(base,{type:'record_skip',tag:'tag_top_up',topUpJokers:[{catalogId:'joker',edition:'base'},{catalogId:'joker',edition:'base'}]},opts(base)),'duplicate_top_up_joker');
 // Non-top-up tag rejects topUpJokers:
 error(applyRunProgress(base,{type:'record_skip',tag:'tag_economy',topUpJokers:[]},opts(base)),'invalid_top_up');

 // Valid 2-joker Top-up with resource deltas (juggler +1 handSize) and Negative (+1 jokerSlots) + Green Joker counter:
 const created=act(base,{type:'record_skip',tag:'tag_top_up',topUpJokers:[
  {catalogId:'juggler',edition:'negative'},
  {catalogId:'green_joker',edition:'foil'},
 ]});
 assert.equal(created.phase,'blind_select');
 assert.deepEqual(created.observed.resources.jokerSlots,known(6));
 assert.deepEqual(created.observed.resources.handSize,known(9));
 if(created.observed.jokers.status==='known'){
  assert.deepEqual(created.observed.jokers.value.map(j=>[j.catalogId,j.edition]),[
   ['juggler',known('negative')],
   ['green_joker',known('foil')],
  ]);
  assert.deepEqual(created.observed.jokers.value[1]!.counters.greenMult,known(0));
 }else assert.fail();

 // With 1 free slot (4/5): Balatro only reserves min(2, 1) = 1 creation even if it rolls Negative, OR order Negative -> Base also fits; Base -> Negative fails order:
 const oneSlot=start();
 oneSlot.observed.resources.jokerSlots=known(2);
 oneSlot.observed.jokers=known([{instanceId:'owned-1',catalogId:'scholar',edition:known('base'),stickers:known([]),sellValue:known(2),counters:{}}]);
 error(applyRunProgress(oneSlot,{type:'record_skip',tag:'tag_top_up',topUpJokers:[
  {catalogId:'joker',edition:'base'},
  {catalogId:'banner',edition:'negative'},
 ]},opts(oneSlot)),'no_slots');
 const singleNegative=act(oneSlot,{type:'record_skip',tag:'tag_top_up',topUpJokers:[{catalogId:'joker',edition:'negative'}]});
 assert.deepEqual(singleNegative.observed.resources.jokerSlots,known(3));
 if(singleNegative.observed.jokers.status==='known')assert.equal(singleNegative.observed.jokers.value.length,2);else assert.fail();

 // With Showman (ring_master) and full slots: Showman allows duplicates; full slots (0 room) skips immediately with 0 jokers:
 const withShowman=start();
 withShowman.observed.jokers=known([{instanceId:'sm',catalogId:'ring_master',edition:known('base'),stickers:known([]),sellValue:known(2),counters:{}}]);
 const dupCreated=act(withShowman,{type:'record_skip',tag:'tag_top_up',topUpJokers:[
  {catalogId:'joker',edition:'base'},
  {catalogId:'joker',edition:'base'},
 ]});
 if(dupCreated.observed.jokers.status==='known')assert.equal(dupCreated.observed.jokers.value.filter(j=>j.catalogId==='joker').length,2);else assert.fail();

 const fullSlots=start();
 fullSlots.observed.resources.jokerSlots=known(1);
 fullSlots.observed.jokers=known([{instanceId:'full-1',catalogId:'joker',edition:known('base'),stickers:known([]),sellValue:known(1),counters:{}}]);
 const skippedFull=act(fullSlots,{type:'record_skip',tag:'tag_top_up'});
 if(skippedFull.observed.jokers.status==='known')assert.equal(skippedFull.observed.jokers.value.length,1);else assert.fail();
 if(skippedFull.observed.nextBlind.status==='known')assert.equal(skippedFull.observed.nextBlind.value.kind,'big');else assert.fail();
});

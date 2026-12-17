import assert from 'node:assert/strict';
import test from 'node:test';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {createConfirmedStore,analysisBinding} from '../src/storage/confirmed-store.js';
import {createShopSessionStore} from '../src/storage/shop-session.js';
import type {GameStateV02} from '../src/state/model.js';
import {buildAdvisorPostmortem,computeRunSummaryStats} from '../src/ui/run-summary-view.js';
import {known,MemoryStorage,success} from './helpers.js';

const t = '2026-12-17T15:00:00Z';

test('T14 computeRunSummaryStats reports honest observed stats and uses null (never fake 0) for unknown fields', () => {
 const mem = new MemoryStorage();
 const store = createConfirmedStore(() => mem);
 const shop = createShopSessionStore(() => mem);

 const initial = success(createNewRun({runId: 't14-loss-test', updatedAt: t, deckId: 'red', profileConfirmed: true}));
 initial.seed = 'BPIY6S8X';
 success(store.initialize(initial));

 // Round 1: Small Blind -> Cashout logging 2 Pairs & 1 Flush
 let cur = success(store.load())!.state as GameStateV02;
 success(store.progress({
  confirmationId: 'p1', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  command: {type: 'enter_round'}, inventory: {unchanged: true},
 }));
 cur = success(store.load())!.state as GameStateV02;
 success(store.progress({
  confirmationId: 'p2', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  command: {type: 'record_cashout', amount: 16, jokerUpdates: [], handsPlayed: 3, roundHandsPlayed: {pair: 2, flush: 1}},
  inventory: {unchanged: true},
 }));

 // Shop: observe & buy 1 Joker, then reroll once
 cur = success(store.load())!.state as GameStateV02;
 success(shop.observeJokerOffers({
  confirmationId: 'o1', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  shopId: 'shop-1',
  offers: [{offerId: 'j1', catalogId: 'joker', label: 'Comodín', kind: 'joker', price: known(2), edition: known('base'), stickers: known([])}],
 }));
 cur = success(store.load())!.state as GameStateV02;
 success(shop.confirm({
  confirmationId: 'b1', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  action: {type: 'buy', offerId: 'j1', instanceId: 'inst-j1'},
 }));
 cur = success(store.load())!.state as GameStateV02;
 success(store.progress({
  confirmationId: 'r1', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  command: {type: 'record_reroll'}, inventory: {unchanged: true},
 }));

 // Leave shop -> Enter Big Blind -> Lose directly
 cur = success(store.load())!.state as GameStateV02;
 success(store.progress({
  confirmationId: 'l1', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  command: {type: 'leave_shop'}, inventory: {unchanged: true},
 }));
 cur = success(store.load())!.state as GameStateV02;
 success(store.progress({
  confirmationId: 'e2', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  command: {type: 'enter_round'}, inventory: {unchanged: true},
 }));
 cur = success(store.load())!.state as GameStateV02;
 success(store.progress({
  confirmationId: 'lost', confirmed: true, expected: analysisBinding(cur), updatedAt: t,
  command: {type: 'report_result', outcome: 'lost'}, inventory: {unchanged: true},
 }));

 const rec = success(store.load())!;
 const stats = computeRunSummaryStats(rec.state, rec.history);

 assert.equal(stats.outcome, 'lost');
 assert.equal(stats.bestHandScore, null, 'Unobserved hand score stays null (renders as —)');
 assert.equal(stats.cardsPlayed, null, 'Unobserved cards played stays null (renders as —)');
 assert.equal(stats.cardsDiscarded, null, 'Unobserved cards discarded stays null (renders as —)');
 assert.deepEqual(stats.mostPlayedHand, {handId: 'pair', label: 'Pareja', count: 2});
 assert.equal(stats.cardsPurchased, 1);
 assert.equal(stats.timesRerolled, 1);
 assert.equal(stats.ante, 1);
 assert.equal(stats.round, 2);
 assert.equal(stats.finalMoney, 13, 'Preserves last observed balance right before losing ($4 + $16 - $2 - $5)');
 assert.equal(stats.blind?.name, 'Ciega grande');
 assert.equal(stats.blind?.artId, 'big');
 assert.equal(stats.seed, 'BPIY6S8X');

 const postmortem = buildAdvisorPostmortem(stats);
 assert.match(postmortem, /ante 1/i);
 assert.match(postmortem, /Ciega grande/i);
 assert.match(postmortem, /Pareja \(2\)/i);
});

test('T14 Victory on Ante 8 Boss produces win outcome, final boss metadata, and honest money', () => {
 let state = success(createNewRun({runId: 't14-win', updatedAt: t, deckId: 'red', profileConfirmed: true}));
 state.observed.nextBlind = known({ante: 8, kind: 'boss', bossId: known('verdant_leaf'), target: known(100000), reward: known(8)});
 state.observed.visibleBoss = known({ante: 8, kind: 'boss', bossId: known('verdant_leaf'), target: known(100000), reward: known(8)});
 state = success(applyRunProgress(state, {type: 'enter_round'}, {expectedRevision: state.revision, updatedAt: t, inventory: {unchanged: true}})).state;
 state = success(applyRunProgress(state, {
  type: 'record_cashout', amount: 12, jokerUpdates: [], roundHandsPlayed: {flush: 3},
 }, {expectedRevision: state.revision, updatedAt: t, inventory: {unchanged: true}})).state;

 const stats = computeRunSummaryStats(state, []);
 assert.equal(stats.outcome, 'won');
 assert.equal(stats.ante, 8);
 assert.equal(stats.finalMoney, 16);
 assert.equal(stats.blind?.artId, 'bl_final_leaf');
 assert.equal(stats.mostPlayedHand?.label, 'Color');
 assert.equal(stats.mostPlayedHand?.count, 3);
 assert.equal(stats.cardsPurchased, null, 'Empty history on mid-run snapshot reports null rather than fake 0');
 assert.match(buildAdvisorPostmortem(stats), /ante 8/i);
});

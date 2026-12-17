import assert from 'node:assert/strict';
import test from 'node:test';
import {applyRunProgress} from '../src/run/progress.js';
import {createNewRun} from '../src/run/start.js';
import {freshJokerInstance} from '../src/rules/shop.js';
import type {GameStateV02} from '../src/state/model.js';
import {
 computeReorderTargetIndex,
 evaluateOwnedConsumableDragZones,
 evaluateOwnedJokerDragZones,
 evaluateShopDragZones,
} from '../src/ui/mobile-drag-rules.js';
import {known,success} from './helpers.js';

function shopState(money = 20): GameStateV02 {
 const created = success(createNewRun({
  runId: 'mobile-drag-unit',
  updatedAt: '2026-12-17T10:00:00Z',
  deckId: 'red',
  profileConfirmed: true,
 }));
 const entered = success(applyRunProgress(created, {type: 'enter_round'}, {
  expectedRevision: created.revision,
  updatedAt: '2026-12-17T10:01:00Z',
  inventory: {unchanged: true},
 })).state;
 const inShop = success(applyRunProgress(entered, {type: 'record_cashout', amount: Math.max(0, money - 4), jokerUpdates: []}, {
  expectedRevision: entered.revision,
  updatedAt: '2026-12-17T10:02:00Z',
  inventory: {unchanged: true},
 })).state;
 inShop.observed.money = known(money);
 inShop.observed.jokerContext = known({
  ...(inShop.observed.jokerContext?.status === 'known' ? inShop.observed.jokerContext.value : {}),
  consumables: known([]),
  consumableSlots: known(2),
  planetsUsed: known([] as string[]),
 });
 inShop.observed.outOfScope = known({
  ...(inShop.observed.outOfScope.status === 'known' ? inShop.observed.outOfScope.value : {vouchers: [], consumables: [], pendingTags: [], otherModifiers: []}),
  vouchers: ['v_overstock_norm', 'v_overstock_plus'],
 });
 inShop.observed.shop = known({
  shopId: 'shop-1',
  cardOffers: [
   {offerId: 'offer-joker', catalogId: 'joker', label: 'Comodín', kind: 'joker', price: known(2), edition: known('base'), stickers: known([])},
   {offerId: 'offer-planet', catalogId: 'c_mercury', label: 'Mercurio', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
   {offerId: 'offer-hermit', catalogId: 'c_hermit', label: 'El ermitaño', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
   {offerId: 'offer-empress', catalogId: 'c_empress', label: 'La emperatriz', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
  ],
  voucherOffers: [{offerId: 'offer-voucher', catalogId: 'v_grabber', price: known(10)}],
  packOffers: [{offerId: 'offer-pack', catalogId: 'arcana-normal', price: known(4)}],
  ignoredOtherOffers: [],
 });
 return inShop;
}

test('evaluateShopDragZones exposes BUY for all shop items and independent BUY & USE only for eligible consumables', () => {
 const state = shopState(20);

 const jokerEval = evaluateShopDragZones(state, true, 'offer-joker', 'joker')!;
 assert.equal(jokerEval.buy.enabled, true);
 assert.equal(jokerEval.buy.label, 'COMPRAR');
 assert.equal(jokerEval.buy.amountText, '$2');
 assert.equal(jokerEval.buyAndUse, undefined);

 const voucherEval = evaluateShopDragZones(state, true, 'offer-voucher', 'voucher')!;
 assert.equal(voucherEval.buy.enabled, true);
 assert.equal(voucherEval.buy.label, 'CANJEAR');
 assert.equal(voucherEval.buy.amountText, '$10');

 const packEval = evaluateShopDragZones(state, true, 'offer-pack', 'pack')!;
 assert.equal(packEval.buy.enabled, true);
 assert.equal(packEval.buy.label, 'ABRIR');
 assert.equal(packEval.buy.amountText, '$4');

 const planetEval = evaluateShopDragZones(state, true, 'offer-planet', 'consumable')!;
 assert.equal(planetEval.buy.enabled, true);
 assert.equal(planetEval.buyAndUse?.enabled, true);
 assert.equal(planetEval.buyAndUse?.label, 'COMPRAR\nY USAR');
 assert.equal(planetEval.buyAndUse?.amountText, '$3');

 const hermitEval = evaluateShopDragZones(state, true, 'offer-hermit', 'consumable')!;
 assert.equal(hermitEval.buy.enabled, true);
 assert.equal(hermitEval.buyAndUse?.enabled, true);

 // Target-requiring Tarot (La emperatriz) can be bought into tray, NOT directly bought & used in shop
 const empressEval = evaluateShopDragZones(state, true, 'offer-empress', 'consumable')!;
 assert.equal(empressEval.buy.enabled, true);
 assert.equal(empressEval.buyAndUse, undefined);
});

test('evaluateShopDragZones blocks purchases when money is insufficient or inventory slots are full', () => {
 const broke = shopState(1);
 const brokeJoker = evaluateShopDragZones(broke, true, 'offer-joker', 'joker')!;
 assert.equal(brokeJoker.buy.enabled, false);
 assert.match(brokeJoker.buy.hint ?? '', /saldo/i);

 const brokePlanet = evaluateShopDragZones(broke, true, 'offer-planet', 'consumable')!;
 assert.equal(brokePlanet.buy.enabled, false);
 assert.equal(brokePlanet.buyAndUse?.enabled, false);

 // Full consumable tray blocks BUY-to-store, while BUY & USE remains enabled (doesn't need a slot!)
 const fullTray = shopState(20);
 fullTray.observed.jokerContext = known({
  ...(fullTray.observed.jokerContext?.status === 'known' ? fullTray.observed.jokerContext.value : {}),
  consumables: known([
   {instanceId: 'c1', catalogId: 'c_empress', kind: 'tarot', edition: 'base', sellValue: 1},
   {instanceId: 'c2', catalogId: 'c_chariot', kind: 'tarot', edition: 'base', sellValue: 1},
  ]),
  consumableSlots: known(2),
  planetsUsed: known([] as string[]),
 });
 const planetWhenFull = evaluateShopDragZones(fullTray, true, 'offer-planet', 'consumable')!;
 assert.equal(planetWhenFull.buy.enabled, false);
 assert.match(planetWhenFull.buy.hint ?? '', /lleno/i);
 assert.equal(planetWhenFull.buyAndUse?.enabled, true);

 // Full Joker slots blocks non-negative Joker purchase
 const fullJokers = shopState(20);
 fullJokers.observed.resources.jokerSlots = known(1);
 fullJokers.observed.jokers = known([freshJokerInstance('joker', 'owned-1', 'base', fullJokers)]);
 const jokerWhenFull = evaluateShopDragZones(fullJokers, true, 'offer-joker', 'joker')!;
 assert.equal(jokerWhenFull.buy.enabled, false);
 assert.match(jokerWhenFull.buy.hint ?? '', /lleno/i);
});

test('evaluateOwnedJokerDragZones respects Eternal sticker, sell value, and reorder capability', () => {
 const state = shopState(10);
 const normal = freshJokerInstance('joker', 'j1', 'base', state);
 normal.sellValue = known(1);
 const eternal = freshJokerInstance('joker', 'j2', 'base', state);
 eternal.sellValue = known(2);
 eternal.stickers = known(['eternal']);
 state.observed.jokers = known([normal, eternal]);

 const normalEval = evaluateOwnedJokerDragZones(state, true, 'j1')!;
 assert.equal(normalEval.sell.enabled, true);
 assert.equal(normalEval.sell.amountText, '+$1');
 assert.equal(normalEval.sell.sellSide, 'right');
 assert.equal(normalEval.canReorder, true);

 const eternalEval = evaluateOwnedJokerDragZones(state, true, 'j2')!;
 assert.equal(eternalEval.sell.enabled, false);
 assert.match(eternalEval.sell.hint ?? '', /eterno/i);
 assert.equal(eternalEval.canReorder, true);
});

test('evaluateOwnedConsumableDragZones enforces phase and card-target rules for USE zone', () => {
 const inShop = shopState(10);
 inShop.observed.jokerContext = known({
  ...(inShop.observed.jokerContext?.status === 'known' ? inShop.observed.jokerContext.value : {}),
  consumables: known([
   {instanceId: 'p1', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1},
   {instanceId: 't1', catalogId: 'c_hermit', kind: 'tarot', edition: 'base', sellValue: 1},
   {instanceId: 't2', catalogId: 'c_empress', kind: 'tarot', edition: 'base', sellValue: 1},
  ]),
  consumableSlots: known(3),
  planetsUsed: known([] as string[]),
 });

 const planetInShop = evaluateOwnedConsumableDragZones(inShop, true, 'p1')!;
 assert.equal(planetInShop.sell.enabled, true);
 assert.equal(planetInShop.sell.sellSide, 'left');
 assert.equal(planetInShop.use?.enabled, true);
 assert.equal(planetInShop.use?.useMode, 'direct_consumable');

 const hermitInShop = evaluateOwnedConsumableDragZones(inShop, true, 't1')!;
 assert.equal(hermitInShop.use?.enabled, true);
 assert.equal(hermitInShop.use?.useMode, 'money_tarot');

 // Target Tarot cannot be used in shop (no round hand)
 const empressInShop = evaluateOwnedConsumableDragZones(inShop, true, 't2')!;
 assert.equal(empressInShop.use, undefined);

 // Target Tarot IS usable during in_round and specifies target_tarot mode
 const created = success(createNewRun({
  runId: 'mobile-drag-round',
  updatedAt: '2026-12-17T10:00:00Z',
  deckId: 'red',
  profileConfirmed: true,
 }));
 const inRound = success(applyRunProgress(created, {type: 'enter_round'}, {
  expectedRevision: created.revision,
  updatedAt: '2026-12-17T10:01:00Z',
  inventory: {unchanged: true},
 })).state;
 inRound.observed.jokerContext = known({
  ...(inRound.observed.jokerContext?.status === 'known' ? inRound.observed.jokerContext.value : {}),
  consumables: known([{instanceId: 't2', catalogId: 'c_empress', kind: 'tarot', edition: 'base', sellValue: 1}]),
  consumableSlots: known(2),
 });
 const empressInRound = evaluateOwnedConsumableDragZones(inRound, true, 't2')!;
 assert.equal(empressInRound.use?.enabled, true);
 assert.equal(empressInRound.use?.useMode, 'target_tarot');
 assert.equal(empressInRound.use?.amountText, '1–2 cartas');
});

test('computeReorderTargetIndex computes exact horizontal reorder indices without jitter', () => {
 const midpoints = [100, 200, 300, 400];
 assert.equal(computeReorderTargetIndex(0, 90, midpoints), 0);
 assert.equal(computeReorderTargetIndex(0, 250, midpoints), 1);
 assert.equal(computeReorderTargetIndex(0, 350, midpoints), 2);
 assert.equal(computeReorderTargetIndex(0, 450, midpoints), 3);
 assert.equal(computeReorderTargetIndex(3, 50, midpoints), 0);
 assert.equal(computeReorderTargetIndex(2, 150, midpoints), 1);
 assert.equal(computeReorderTargetIndex(2, 250, midpoints), 2);
});

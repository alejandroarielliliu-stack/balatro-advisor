import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {createNewRun} from '../dist/src/run/start.js';
import {applyRunProgress} from '../dist/src/run/progress.js';
import {freshJokerInstance} from '../dist/src/rules/shop.js';
import {observedHandBases} from '../dist/src/state/observed-details.js';

const port = '4249';
const origin = process.env.MOBILE_DRAG_ORIGIN ?? `http://127.0.0.1:${port}/`;
const key = 'balatro-advisor.confirmed.v1';
const dir = 'docs/evidencia/mobile-drag-tooltips';
await mkdir(dir, {recursive: true});

const report = {
 date: new Date().toISOString(),
 origin,
 cases: [],
 pageErrors: [],
};
const pass = id => {
 report.cases.push({id, status: 'passed'});
 console.log('PASS', id);
};

const known = value => ({status: 'known', source: 'manual', value});
const progress = (state, command) => {
 const changed = applyRunProgress(state, command, {
  expectedRevision: state.revision,
  updatedAt: '2026-12-17T12:00:00Z',
  inventory: {unchanged: true},
 });
 assert.equal(changed.ok, true, JSON.stringify(changed.errors));
 return changed.value.state;
};

function makeShopRecord({
 money = 30,
 jokers = [],
 consumables = [],
 cardOffers = [],
 voucherOffers = [],
 packOffers = [],
 vouchers = [],
 jokerSlots = 5,
 consumableSlots = 2,
} = {}) {
 const start = createNewRun({
  runId: 'mobile-drag-suite',
  updatedAt: '2026-12-17T11:55:00Z',
  deckId: 'red',
  profileConfirmed: true,
 });
 assert.equal(start.ok, true);
 let state = progress(progress(start.value, {type: 'enter_round'}), {
  type: 'record_cashout',
  amount: 26,
  jokerUpdates: [],
 });
 state.observed.money = known(money);
 state.observed.resources.jokerSlots = known(jokerSlots);
 state.observed.outOfScope = known({
  vouchers: [...vouchers],
  consumables: [],
  pendingTags: [],
  otherModifiers: [],
 });
 state.observed.jokerContext = known({
  ...(state.observed.jokerContext.status === 'known' ? state.observed.jokerContext.value : {}),
  consumables: known(consumables),
  consumableSlots: known(consumableSlots),
  planetsUsed: known([]),
  tarotsUsed: known(0),
 });
 state.observed.jokers = known(
  jokers.map(item => {
   const j = freshJokerInstance(item.catalogId, item.instanceId, item.edition ?? 'base', state);
   j.sellValue = known(item.sellValue ?? 2);
   j.stickers = known(item.stickers ?? []);
   return j;
  }),
 );
 state.observed.shop = known({
  shopId: 'shop-test-1',
  cardOffers,
  voucherOffers,
  packOffers,
  ignoredOtherOffers: [],
 });
 return JSON.stringify({schemaVersion: 'confirmed-2', initialState: state, state, history: []});
}

function makeInRoundRecord({consumables = []} = {}) {
 const start = createNewRun({
  runId: 'mobile-round-suite',
  updatedAt: '2026-12-17T11:55:00Z',
  deckId: 'red',
  profileConfirmed: true,
 });
 assert.equal(start.ok, true);
 const state = progress(start.value, {type: 'enter_round'});
 state.observed.jokerContext = known({
  ...(state.observed.jokerContext.status === 'known' ? state.observed.jokerContext.value : {}),
  consumables: known(consumables),
  consumableSlots: known(2),
  planetsUsed: known([]),
  tarotsUsed: known(0),
 });
 return JSON.stringify({schemaVersion: 'confirmed-2', initialState: state, state, history: []});
}

const server = process.env.MOBILE_DRAG_ORIGIN
 ? null
 : spawn(process.execPath, ['dist/src/server.js'], {
    env: {...process.env, PORT: port},
    stdio: 'pipe',
    windowsHide: true,
   });

let browser;
let lastPage;

try {
 if (server) {
  await new Promise((resolve, reject) => {
   const timer = setTimeout(() => reject(Error('Server start timeout')), 15000);
   server.stdout.on('data', chunk => {
    if (String(chunk).includes('Balatro Advisor local')) {
     clearTimeout(timer);
     resolve();
    }
   });
   server.on('error', reject);
   server.on('exit', () => reject(Error('Server exited prematurely')));
  });
 }

 browser = await chromium.launch({channel: 'chrome', headless: true});

 const openSession = async ({viewport, mobile = false, saved = null, hash = '#blind'}) => {
  const context = await browser.newContext({
   viewport,
   reducedMotion: 'reduce',
   hasTouch: mobile,
   isMobile: mobile,
  });
  await context.addInitScript(({key, saved}) => {
   if (saved && localStorage.getItem(key) === null) localStorage.setItem(key, saved);
  }, {key, saved});
  const page = await context.newPage();
  lastPage = page;
  page.on('pageerror', err => report.pageErrors.push(err.message));
  await page.goto(origin);
  await page.waitForFunction(() => location.hash === '#menu' && document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
  if (hash === '#blind') {
   await page.locator('#menu-play').click();
   await page.locator('#setup-tab-continue').click();
   await page.locator('#setup-play').click();
   await page.waitForFunction(() => document.body.dataset.view === 'blind');
  } else if (hash !== '#menu') {
   await page.evaluate(h => { location.hash = h; }, hash);
  }
  return {context, page};
 };

 const raw = page => page.evaluate(k => localStorage.getItem(k), key);
 const readRecord = async page => JSON.parse(await raw(page));

 /** Dispatch realistic touch pointer drag from source element center to target client point (or target element center). */
 async function pointerDrag(page, sourceSelector, target, {steps = 8, holdBeforeDrop = null} = {}) {
  const srcBox = await page.locator(sourceSelector).first().boundingBox();
  assert.ok(srcBox, `Missing drag source: ${sourceSelector}`);
  const startX = srcBox.x + srcBox.width / 2;
  const startY = srcBox.y + srcBox.height / 2;

  // Dispatch pointerdown + first movement beyond threshold so zones appear BEFORE locating zone coords
  await page.evaluate(({selector, x, y}) => {
   const el = document.querySelector(selector);
   if (!el) throw new Error('Source disappeared: ' + selector);
   el.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true,
    clientX: x, clientY: y, button: 0, buttons: 1,
   }));
   document.dispatchEvent(new PointerEvent('pointermove', {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true,
    clientX: x + 16, clientY: y - 16, button: 0, buttons: 1,
   }));
  }, {selector: sourceSelector, x: startX, y: startY});

  let endX;
  let endY;
  if (typeof target === 'string') {
   const targetLocator = page.locator(target).first();
   await targetLocator.waitFor({state: 'visible', timeout: 3000});
   const tBox = await targetLocator.boundingBox();
   assert.ok(tBox, `Missing drag target: ${target}`);
   endX = tBox.x + tBox.width / 2;
   endY = tBox.y + tBox.height / 2;
  } else {
   endX = target.x;
   endY = target.y;
  }

  for (let i = 1; i <= steps; i++) {
   const x = startX + 16 + ((endX - (startX + 16)) * i) / steps;
   const y = startY - 16 + ((endY - (startY - 16)) * i) / steps;
   await page.evaluate(({x, y}) => {
    document.dispatchEvent(new PointerEvent('pointermove', {
     bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true,
     clientX: x, clientY: y, button: 0, buttons: 1,
    }));
   }, {x, y});
  }

  if (holdBeforeDrop) await holdBeforeDrop();

  await page.evaluate(({x, y}) => {
   document.dispatchEvent(new PointerEvent('pointerup', {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true,
    clientX: x, clientY: y, button: 0, buttons: 0,
   }));
  }, {x: endX, y: endY});
 }

 // ==========================================================================
 // 1. Rich Balatro Description Colors & Formatting + Pack & Voucher Tooltips (PC)
 // ==========================================================================
 {
  const saved = makeShopRecord({
   money: 30,
   vouchers: ['v_overstock_norm', 'v_overstock_plus'],
   cardOffers: [
    {offerId: 'o-greedy', catalogId: 'greedy_joker', label: 'Comodín codicioso', kind: 'joker', price: known(5), edition: known('base'), stickers: known([])},
    {offerId: 'o-constellation', catalogId: 'constellation', label: 'Constelación', kind: 'joker', price: known(6), edition: known('base'), stickers: known([])},
    {offerId: 'o-mercury', catalogId: 'c_mercury', label: 'Mercurio', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
   ],
   voucherOffers: [{offerId: 'o-obs', catalogId: 'v_observatory', price: known(10)}],
   packOffers: [
    {offerId: 'o-arcana', catalogId: 'arcana-mega', price: known(8)},
    {offerId: 'o-celestial', catalogId: 'celestial-normal', price: known(4)},
   ],
  });
  const s = await openSession({viewport: {width: 1440, height: 900}, mobile: false, saved});
  const p = s.page;
  await p.locator('#game-shop').waitFor({state: 'visible'});
  const beforeInspect = await raw(p);

  // T04: Unified Balatro drag-and-drop is enabled on PC mouse too, coexisting with buttons
  assert.equal(await p.locator('#blind-screen').getAttribute('data-table-drag'), 'true', 'PC enables Balatro drag-and-drop alongside click buttons');

  // Voucher hover tooltip (Observatory has {X:red,C:white} X1.5 {}, {C:planet}planeta{}, {C:attention})
  const voucherBtn = p.locator('[data-game-shop-offer="o-obs"]');
  await voucherBtn.hover();
  const voucherTip = p.locator('#balatro-tooltip-voucher');
  await voucherTip.waitFor({state: 'visible'});
  assert.match(await voucherTip.locator('h2').innerText(), /Observatorio/i);
  assert.equal(await voucherTip.locator('.balatro-rt-badge[data-balatro-bg="red"]').innerText(), 'X1.5');
  const badgeStyle = await voucherTip.locator('.balatro-rt-badge[data-balatro-bg="red"]').evaluate(el => {
   const cs = getComputedStyle(el);
   return {bg: cs.backgroundColor, color: cs.color};
  });
  assert.equal(badgeStyle.bg, 'rgb(254, 95, 85)', 'Multiplicative Mult badge has Balatro red background');
  assert.equal(badgeStyle.color, 'rgb(255, 255, 255)', 'Multiplicative Mult badge has white text');
  assert.ok(await voucherTip.locator('.balatro-rt[data-balatro-color="planet"]').count() >= 1, 'Planet text styled in planet color');
  assert.equal(await voucherTip.locator('.balatro-tooltip-badge[data-badge-tone="voucher"]').innerText(), 'Vale');
  const vTipBox = await voucherTip.boundingBox();
  assert.ok(vTipBox && vTipBox.x >= 0 && vTipBox.y >= 0 && vTipBox.x + vTipBox.width <= 1440 && vTipBox.y + vTipBox.height <= 900, 'Voucher tooltip stays completely inside viewport');
  await p.screenshot({path: `${dir}/01-voucher-tooltip-desktop.png`});

  // Pack hover tooltip (Arcana Mega: name, content, 5 offered, 2 choose, Tarot color)
  const packBtn = p.locator('[data-game-shop-offer="o-arcana"]');
  await packBtn.hover();
  const packTip = p.locator('#balatro-tooltip-pack');
  await packTip.waitFor({state: 'visible'});
  assert.match(await packTip.locator('h2').innerText(), /Paquete arcano mega/i);
  const packText = await packTip.innerText();
  assert.match(packText, /2/, 'Pack tooltip shows selectable count');
  assert.match(packText, /5/, 'Pack tooltip shows available count');
  assert.match(packText, /tarot/i, 'Pack tooltip shows content type');
  assert.ok(await packTip.locator('.balatro-rt[data-balatro-color="tarot"]').count() >= 1, 'Pack tooltip colors Tarot content');
  assert.equal(await packTip.locator('.balatro-tooltip-badge[data-badge-tone="pack"]').innerText(), 'Sobre');
  const pTipBox = await packTip.boundingBox();
  assert.ok(pTipBox && pTipBox.x >= 0 && pTipBox.y >= 0 && pTipBox.x + pTipBox.width <= 1440 && pTipBox.y + pTipBox.height <= 900, 'Pack tooltip stays inside viewport');
  await p.screenshot({path: `${dir}/02-pack-tooltip-desktop.png`});

  // Escape dismisses tooltip cleanly (WCAG 1.4.13)
  await p.keyboard.press('Escape');
  await packTip.waitFor({state: 'hidden'});

  // Greedy Joker hover tooltip (suit color Diamonds + additive Mult red)
  await p.locator('[data-game-shop-offer="o-greedy"]').hover();
  const jokerTip = p.locator('#shop-joker-preview');
  await jokerTip.waitFor({state: 'visible'});
  assert.ok(await jokerTip.locator('.balatro-rt[data-balatro-color="diamonds"]').count() >= 1, 'Diamonds suit colored');
  assert.ok(await jokerTip.locator('.balatro-rt[data-balatro-color="mult"]').count() >= 1, 'Additive Mult colored');
  const multColor = await jokerTip.locator('.balatro-rt[data-balatro-color="mult"]').first().evaluate(el => getComputedStyle(el).color);
  assert.equal(multColor, 'rgb(254, 95, 85)', 'Additive Mult is Balatro red');
  await p.screenshot({path: `${dir}/03-joker-tooltip-desktop.png`});

  // Shop Planet hover tooltip (Chips blue + Mult red + level V:1)
  await p.locator('[data-game-shop-offer="o-mercury"]').hover();
  const planetTip = p.locator('#balatro-tooltip-consumable');
  await planetTip.waitFor({state: 'visible'});
  assert.ok(await planetTip.locator('.balatro-rt[data-balatro-color="chips"]').count() >= 1, 'Chips colored blue');
  assert.ok(await planetTip.locator('.balatro-rt[data-balatro-color="mult"]').count() >= 1, 'Mult colored red');
  const chipsColor = await planetTip.locator('.balatro-rt[data-balatro-color="chips"]').first().evaluate(el => getComputedStyle(el).color);
  assert.equal(chipsColor, 'rgb(0, 157, 255)', 'Chips is Balatro blue');

  // Tooltips are 100% read-only
  assert.equal(await raw(p), beforeInspect, 'Hovering all tooltips never writes localStorage');

  // Verify Collection also renders Balatro colors for Tags, Tarots (suit V:1 + probability), Bosses
  await p.goto(origin + '#collection');
  await p.locator('[data-collection-category="tarot"]').click();
  await p.locator('[data-collection-item="c_wheel_of_fortune"]').click();
  await p.locator('#collection-detail .balatro-rt[data-balatro-color="green"]').waitFor({state: 'visible'});
  await p.locator('#collection-detail .balatro-rt[data-balatro-color="dark_edition"]').first().waitFor({state: 'visible'});
  await p.locator('#collection-detail .collection-detail-back').click();
  await p.locator('#collection-next').click();
  await p.locator('[data-collection-item="c_star"]').click();
  await p.locator('#collection-detail .balatro-rt[data-balatro-color="diamonds"]').waitFor({state: 'visible'});
  await p.screenshot({path: `${dir}/04-collection-rich-text.png`});
  await p.locator('#collection-detail .collection-detail-back').click();
  await p.locator('#collection-back').click();
  await p.locator('[data-collection-category="tag"]').click();
  await p.locator('[data-collection-item="tag_investment"]').click();
  await p.locator('#collection-detail .balatro-rt[data-balatro-color="money"]').waitFor({state: 'visible'});
  await p.locator('#collection-detail .collection-detail-back').click();
  await p.locator('#collection-back').click();
  await p.locator('[data-collection-category="blind"]').click();
  await p.locator('[data-collection-item="the_head"]').click();
  await p.locator('#boss-catalogue-detail .balatro-rt[data-balatro-color="hearts"]').waitFor({state: 'visible'});

  await s.context.close();
  pass('rich-balatro-colors-and-desktop-tooltips-for-jokers-vouchers-packs-consumables-tags-bosses');
 }

 // ==========================================================================
 // 2. Advisor Speech Bubble — Zero Clipped Text Across Multiple Resolutions
 // ==========================================================================
 {
  const longTitle = 'Guarda el dinero por ahora';
  const longReason = 'Pasa a la siguiente ronda. Tu equipo ganó con manos de sobra en 32 de 32 pruebas y las ofertas evaluadas no muestran una mejora clara frente a mantener tu interés actual.';
  const viewports = [
   {width: 1920, height: 1080, mobile: false, label: '1920x1080'},
   {width: 1440, height: 900, mobile: false, label: '1440x900'},
   {width: 1280, height: 720, mobile: false, label: '1280x720'},
   {width: 1024, height: 768, mobile: false, label: '1024x768'},
   {width: 844, height: 390, mobile: true, label: '844x390'},
   {width: 390, height: 844, mobile: true, label: '390x844'},
   {width: 568, height: 320, mobile: true, label: '568x320'},
  ];
  const saved = makeShopRecord({money: 28});
  for (const vp of viewports) {
   const s = await openSession({viewport: {width: vp.width, height: vp.height}, mobile: vp.mobile, saved});
   const p = s.page;
   await p.locator('#game-shop').waitFor({state: 'visible'});
   const metrics = await p.evaluate(({t, r}) => {
    const bubble = document.querySelector('.blind-speech');
    const strong = bubble.querySelector('strong');
    const para = bubble.querySelector('p');
    const beforeH = bubble.offsetHeight;
    strong.textContent = t;
    para.textContent = r;
    // Trigger resize observer / fit helper
    window.dispatchEvent(new Event('resize'));
    // Re-run fit synchronously via resize check if ResizeObserver is async
    delete bubble.dataset.speechFit;
    delete bubble.dataset.speechScrollable;
    const overflows = () => para.scrollHeight > para.clientHeight + 1 || bubble.scrollHeight > bubble.clientHeight + 1;
    for (const tier of ['compact', 'tight', 'micro']) {
     if (!overflows()) break;
     bubble.dataset.speechFit = tier;
    }
    return {
     beforeH,
     afterH: bubble.offsetHeight,
     fit: bubble.dataset.speechFit ?? 'normal',
     titleVisible: strong.scrollHeight <= strong.clientHeight + 1 && strong.offsetTop >= 0,
     bodyFits: para.scrollHeight <= para.clientHeight + 1,
     paraScrollH: para.scrollHeight,
     paraClientH: para.clientHeight,
     bubbleScrollH: bubble.scrollHeight,
     bubbleClientH: bubble.clientHeight,
    };
   }, {t: longTitle, r: longReason});
   assert.equal(Math.abs(metrics.afterH - metrics.beforeH) <= 1, true, `Speech box stays stationary at ${vp.label}: ${JSON.stringify(metrics)}`);
   assert.equal(metrics.titleVisible, true, `Title fully visible at ${vp.label}: ${JSON.stringify(metrics)}`);
   assert.equal(metrics.bodyFits, true, `Long recommendation fits without clipping at ${vp.label}: ${JSON.stringify(metrics)}`);
   if (vp.label === '1440x900' || vp.label === '390x844') {
    await p.screenshot({path: `${dir}/05-advisor-long-text-${vp.label}.png`});
   }
   await s.context.close();
  }
  pass('advisor-panel-fits-long-recommendations-without-clipping-across-7-resolutions');
 }

 // ==========================================================================
 // 3. T04 PC Desktop Coexistence: Mouse Drag + Traditional Buttons + Inline Controls
 // ==========================================================================
 {
  const saved = makeShopRecord({
   money: 25,
   vouchers: ['v_overstock_norm'],
   jokers: [
    {instanceId: 'pc-j1', catalogId: 'joker', sellValue: 1},
    {instanceId: 'pc-j2', catalogId: 'greedy_joker', sellValue: 2},
   ],
   consumables: [{instanceId: 'pc-c1', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1}],
   cardOffers: [
    {offerId: 'pc-shop-joker', catalogId: 'joker', label: 'Comodín', kind: 'joker', price: known(2), edition: known('base'), stickers: known([])},
    {offerId: 'pc-shop-planet', catalogId: 'c_earth', label: 'Tierra', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
   ],
   voucherOffers: [{offerId: 'pc-voucher', catalogId: 'v_grabber', price: known(10)}],
   packOffers: [{offerId: 'pc-pack', catalogId: 'buffoon-normal', price: known(4)}],
  });
  const s = await openSession({viewport: {width: 1440, height: 900}, mobile: false, saved});
  const p = s.page;
  await p.locator('#game-shop').waitFor({state: 'visible'});

  // T04: Mouse-dragging a shop card on PC displays the BUY zone; releasing outside cancels safely
  const beforePcMouseDrag = await raw(p);
  const srcBox = await p.locator('[data-game-shop-offer="pc-shop-joker"]').boundingBox();
  await p.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y - 30, {steps: 6});
  assert.equal(await p.locator('.mobile-drag-zone[data-zone="buy"]:visible').count(), 1, 'T04: PC mouse drag shows the green BUY drop zone');
  await p.mouse.move(100, 820, {steps: 4});
  await p.mouse.up();
  assert.equal(await raw(p), beforePcMouseDrag, 'Cancelling a PC mouse drag outside zones leaves state untouched');

  // T04: Dragging onto the green BUY zone with PC mouse purchases directly, and Undo restores it
  await p.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y - 24, {steps: 4});
  const buyZoneBox = await p.locator('.mobile-drag-zone[data-zone="buy"]').boundingBox();
  await p.mouse.move(buyZoneBox.x + buyZoneBox.width / 2, buyZoneBox.y + buyZoneBox.height / 2, {steps: 8});
  await p.mouse.up();
  assert.equal((await readRecord(p)).state.observed.jokers.value.length, 3, 'T04: PC mouse drag to BUY zone purchases the Joker');
  assert.equal((await readRecord(p)).state.observed.money.value, 23);
  await p.locator('#blind-undo').click();
  assert.equal((await readRecord(p)).state.observed.jokers.value.length, 2, 'Undo cleanly reverses PC drag purchase');
  assert.equal((await readRecord(p)).state.observed.money.value, 25);

  // Traditional PC Buy button on shop Joker coexists seamlessly
  await p.locator('[data-game-shop-offer="pc-shop-joker"]').click();
  await p.locator('#shop-joker-detail #game-shop-buy').click();
  assert.equal((await readRecord(p)).state.observed.jokers.value.length, 3);
  assert.equal((await readRecord(p)).state.observed.money.value, 23);

  // T12+T13: PC Buy & Use inline button on shop Consumable executes directly without confirmation modal
  await p.locator('[data-game-shop-offer="pc-shop-planet"]').click();
  await p.locator('#game-shop-extra-actions').waitFor({state: 'visible'});
  await p.locator('#game-shop-consumable-use').click();
  assert.equal(await p.locator('#confirmation').isVisible(), false, 'T13: Shop consumable Buy & Use executes directly');
  assert.equal((await readRecord(p)).state.observed.money.value, 20);

  // T10: PC Sell button on owned Joker inline controls (no legacy modal)
  await p.locator('#blind-jokers [data-owned-joker="pc-j1"]').click();
  await p.locator('#owned-joker-inline').waitFor({state: 'visible'});
  await p.locator('#owned-joker-sell').click();
  await p.locator('#owned-joker-inline').waitFor({state: 'hidden'});
  assert.equal((await readRecord(p)).state.observed.money.value, 21);

  // T10+T13: PC Use button on owned Consumable inline controls
  await p.locator('#blind-consumables [data-owned-consumable="pc-c1"]').click();
  await p.locator('#owned-consumable-inline').waitFor({state: 'visible'});
  await p.locator('#owned-consumable-use').click();
  await p.locator('#owned-consumable-inline').waitFor({state: 'hidden'});
  assert.equal((await readRecord(p)).state.observed.jokerContext.value.consumables.value.length, 0);

  await s.context.close();
  pass('pc-desktop-coexists-mouse-drag-and-traditional-inline-buttons');
 }

 // ==========================================================================
 // 4. Mobile Drag-and-Drop: Buy, Buy & Use, Sell, Use, Reorder, Cancel, Guards, Undo/Redo
 //    Tested in BOTH mobile landscape (844x390) AND rotated portrait (390x844)!
 // ==========================================================================
 for (const vp of [
  {width: 844, height: 390, label: 'mobile-landscape'},
  {width: 390, height: 844, label: 'mobile-portrait-rotated'},
 ]) {
  const saved = makeShopRecord({
   money: 30,
   vouchers: ['v_overstock_norm', 'v_overstock_plus'],
   jokers: [
    {instanceId: 'mj-1', catalogId: 'joker', sellValue: 1},
    {instanceId: 'mj-2', catalogId: 'greedy_joker', sellValue: 2},
    {instanceId: 'mj-eternal', catalogId: 'banner', sellValue: 3, stickers: ['eternal']},
   ],
   consumables: [
    {instanceId: 'mc-planet', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1},
    {instanceId: 'mc-empress', catalogId: 'c_empress', kind: 'tarot', edition: 'base', sellValue: 1},
   ],
   consumableSlots: 3,
   cardOffers: [
    {offerId: 'mo-joker', catalogId: 'half_joker', label: 'Medio comodín', kind: 'joker', price: known(5), edition: known('base'), stickers: known([])},
    {offerId: 'mo-earth', catalogId: 'c_earth', label: 'Tierra', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
    {offerId: 'mo-hermit', catalogId: 'c_hermit', label: 'El ermitaño', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
   ],
   voucherOffers: [{offerId: 'mo-voucher', catalogId: 'v_grabber', price: known(10)}],
   packOffers: [{offerId: 'mo-pack', catalogId: 'arcana-normal', price: known(4)}],
  });

  const s = await openSession({viewport: {width: vp.width, height: vp.height}, mobile: true, saved});
  const p = s.page;
  await p.locator('#game-shop').waitFor({state: 'visible'});
  assert.equal(await p.locator('#blind-screen').getAttribute('data-mobile-drag'), 'true', `Mobile drag enabled in ${vp.label}`);
  assert.equal(await p.locator('.mobile-drag-zone:visible').count(), 0, 'Action zones hidden when not dragging');

  // 4a. Mobile touch tap on Pack & Voucher shows Balatro floating tooltip inside viewport (read-only)
  const beforeTouchTip = await raw(p);
  await p.locator('[data-game-shop-offer="mo-pack"]').tap();
  await p.locator('#balatro-tooltip-pack').waitFor({state: 'visible'});
  const mPackTip = await p.locator('#balatro-tooltip-pack').boundingBox();
  assert.ok(mPackTip && mPackTip.x >= -1 && mPackTip.y >= -1 && mPackTip.x + mPackTip.width <= vp.width + 1 && mPackTip.y + mPackTip.height <= vp.height + 1, `Mobile pack tooltip fits ${vp.label}`);
  if (vp.label === 'mobile-portrait-rotated') {
   await p.screenshot({path: `${dir}/06-mobile-pack-tooltip-portrait.png`});
  }
  await p.locator('[data-game-shop-offer="mo-voucher"]').tap();
  await p.locator('#balatro-tooltip-voucher').waitFor({state: 'visible'});
  assert.equal(await raw(p), beforeTouchTip, 'Mobile tap tooltips are read-only');
  // Dismiss extra selection
  await p.locator('[data-game-shop-offer="mo-voucher"]').tap();

  // 4b. Cancel drag by dropping outside any valid zone -> ZERO writes
  const beforeCancel = await raw(p);
  const shopBox = await p.locator('#game-shop').boundingBox();
  await pointerDrag(p, '[data-game-shop-offer="mo-joker"]', {
   x: shopBox.x + shopBox.width * 0.5,
   y: shopBox.y + shopBox.height * 0.5,
  }, {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="buy"]').isVisible(), true, 'Green BUY zone visible during shop drag');
    assert.match(await p.locator('.mobile-drag-zone[data-zone="buy"]').innerText(), /COMPRAR[\s\S]*\$5/);
   },
  });
  assert.equal(await p.locator('.mobile-drag-zone:visible').count(), 0, 'Zones hide after cancel');
  assert.equal(await raw(p), beforeCancel, 'Dropping outside valid zone cancels with zero writes');

  // 4c. Drag Shop Joker -> Green BUY zone (verify hover highlight + single purchase + no duplicate)
  const beforeBuyJoker = await readRecord(p);
  await pointerDrag(p, '[data-game-shop-offer="mo-joker"]', '.mobile-drag-zone[data-zone="buy"]', {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="buy"]').getAttribute('data-hover'), 'true', 'BUY zone highlights on hover');
    if (vp.label === 'mobile-landscape') {
     await p.screenshot({path: `${dir}/07-mobile-drag-buy-zone.png`});
    }
   },
  });
  const afterBuyJoker = await readRecord(p);
  assert.equal(afterBuyJoker.state.observed.money.value, 25);
  assert.equal(afterBuyJoker.state.observed.jokers.value.length, 4);
  assert.equal(afterBuyJoker.state.revision, beforeBuyJoker.state.revision + 1, 'Exactly one revision increment (no duplicate buy)');
  assert.equal(afterBuyJoker.history.length, beforeBuyJoker.history.length + 1);
  // Wait for advisor diagnosis to settle after action
  await p.locator('.blind-speech[aria-busy="false"]').waitFor({state: 'visible'});

  // 4d. Drag Shop Planet -> Independent BUY AND USE zone (above deck)
  const beforeBuyUse = await readRecord(p);
  await pointerDrag(p, '[data-game-shop-offer="mo-earth"]', '.mobile-drag-zone[data-zone="buy_and_use"]', {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="buy"]').isVisible(), true);
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="buy_and_use"]').isVisible(), true);
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="buy_and_use"]').getAttribute('data-hover'), 'true');
    if (vp.label === 'mobile-landscape') {
     await p.screenshot({path: `${dir}/08-mobile-drag-buy-and-use.png`});
    }
   },
  });
  const afterBuyUse = await readRecord(p);
  assert.equal(afterBuyUse.state.observed.money.value, 22);
  assert.equal(observedHandBases(afterBuyUse.state).full_house.value.level, 2, 'Buy & Use upgraded Full House immediately');
  assert.equal(afterBuyUse.state.observed.jokerContext.value.consumables.value.length, 2, 'Buy & Use did not occupy a consumable slot');
  assert.equal(afterBuyUse.state.revision, beforeBuyUse.state.revision + 1);

  // 4e. Drag Shop Voucher -> Green CANJEAR zone
  const beforeVoucher = await readRecord(p);
  await pointerDrag(p, '[data-game-shop-offer="mo-voucher"]', '.mobile-drag-zone[data-zone="buy"]');
  const afterVoucher = await readRecord(p);
  assert.equal(afterVoucher.state.observed.money.value, 12);
  assert.ok(afterVoucher.state.observed.outOfScope.value.vouchers.includes('v_grabber'));
  assert.equal(afterVoucher.state.observed.resources.handsPerRound.value, 5);
  assert.equal(afterVoucher.state.revision, beforeVoucher.state.revision + 1);

  // 4f. Drag Owned Joker -> Reorder inside #blind-jokers (without triggering Sell!)
  const beforeReorder = await readRecord(p);
  const initialIds = beforeReorder.state.observed.jokers.value.map(j => j.instanceId);
  const lastJokerBox = await p.locator('#blind-jokers button.blind-owned-card').last().boundingBox();
  // Drop slightly past the last joker's far edge (still inside joker tray!)
  const trayBox = await p.locator('#blind-jokers').boundingBox();
  const targetPoint = vp.width < vp.height
   // Portrait rotated 90deg: logical X maps to physical Y!
   ? {x: lastJokerBox.x + lastJokerBox.width / 2, y: Math.min(trayBox.y + trayBox.height - 6, lastJokerBox.y + lastJokerBox.height + 6)}
   : {x: Math.min(trayBox.x + trayBox.width - 6, lastJokerBox.x + lastJokerBox.width + 6), y: lastJokerBox.y + lastJokerBox.height / 2};
  await pointerDrag(p, `#blind-jokers [data-owned-joker="${initialIds[0]}"]`, targetPoint, {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="sell"]').isVisible(), true);
    assert.equal(await p.locator('.mobile-reorder-marker').isVisible(), true, 'Reorder marker visible during Joker reorder');
   },
  });
  const afterReorder = await readRecord(p);
  assert.deepEqual(
   afterReorder.state.observed.jokers.value.map(j => j.instanceId),
   [...initialIds.slice(1), initialIds[0]],
   `Joker reordered accurately in ${vp.label}`,
  );
  assert.equal(afterReorder.state.observed.money.value, beforeReorder.state.observed.money.value, 'Reordering does not sell');

  // 4g. Drag Eternal Joker -> Yellow SELL zone is disabled and blocks sale
  const beforeEternal = await raw(p);
  await pointerDrag(p, '#blind-jokers [data-owned-joker="mj-eternal"]', '.mobile-drag-zone[data-zone="sell"]', {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="sell"]').getAttribute('data-disabled'), 'true');
   },
  });
  assert.equal(await raw(p), beforeEternal, 'Eternal Joker cannot be sold via drag');

  // 4h. Drag Normal Owned Joker -> Yellow SELL zone (+$2)
  const beforeSellJoker = await readRecord(p);
  await pointerDrag(p, '#blind-jokers [data-owned-joker="mj-2"]', '.mobile-drag-zone[data-zone="sell"]', {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="sell"]').getAttribute('data-hover'), 'true');
    assert.match(await p.locator('.mobile-drag-zone[data-zone="sell"]').innerText(), /VENDER[\s\S]*\+\$2/);
    if (vp.label === 'mobile-landscape') {
     await p.screenshot({path: `${dir}/09-mobile-drag-sell-zone.png`});
    }
   },
  });
  const afterSellJoker = await readRecord(p);
  assert.equal(afterSellJoker.state.observed.money.value, beforeSellJoker.state.observed.money.value + 2);
  assert.equal(afterSellJoker.state.observed.jokers.value.some(j => j.instanceId === 'mj-2'), false);
  assert.equal(afterSellJoker.state.revision, beforeSellJoker.state.revision + 1);

  // 4i. Undo & Redo after mobile drag sell
  await p.locator('#blind-undo').click();
  const afterUndo = await readRecord(p);
  assert.equal(afterUndo.state.observed.jokers.value.some(j => j.instanceId === 'mj-2'), true, 'Undo restores sold Joker');
  assert.equal(afterUndo.state.observed.money.value, beforeSellJoker.state.observed.money.value);
  await p.locator('#blind-redo').click();
  const afterRedo = await readRecord(p);
  assert.equal(afterRedo.state.observed.jokers.value.some(j => j.instanceId === 'mj-2'), false, 'Redo reapplies drag sale');

  // 4j. Drag Owned Planet -> USE zone (upgrades Pair level!)
  const beforeUsePlanet = await readRecord(p);
  await pointerDrag(p, '#blind-consumables [data-owned-consumable="mc-planet"]', '.mobile-drag-zone[data-zone="use"]', {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="use"]').isVisible(), true);
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="use"]').getAttribute('data-hover'), 'true');
    if (vp.label === 'mobile-landscape') {
     await p.screenshot({path: `${dir}/10-mobile-drag-use-zone.png`});
    }
   },
  });
  const afterUsePlanet = await readRecord(p);
  assert.equal(observedHandBases(afterUsePlanet.state).pair.value.level, 2, 'Owned Planet upgraded Pair on USE drop');
  assert.equal(afterUsePlanet.state.observed.jokerContext.value.consumables.value.length, 1);
  assert.equal(afterUsePlanet.state.revision, beforeUsePlanet.state.revision + 1);

  // 4k. Drag Owned Target Tarot (La emperatriz) in Shop -> USE zone NOT shown, SELL zone works
  const beforeSellCons = await readRecord(p);
  await pointerDrag(p, '#blind-consumables [data-owned-consumable="mc-empress"]', '.mobile-drag-zone[data-zone="sell"]', {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="use"]').isVisible(), false, 'Target Tarot has no USE zone during shop');
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="sell"]').isVisible(), true);
   },
  });
  const afterSellCons = await readRecord(p);
  assert.equal(afterSellCons.state.observed.money.value, beforeSellCons.state.observed.money.value + 1);
  assert.equal(afterSellCons.state.observed.jokerContext.value.consumables.value.length, 0);

  // 4l. Drag Shop Booster Pack -> Green ABRIR zone opens pack directly
  await pointerDrag(p, '[data-game-shop-offer="mo-pack"]', '.mobile-drag-zone[data-zone="buy"]');
  await p.waitForFunction(() => location.hash === '#pack');
  assert.equal((await readRecord(p)).state.phase, 'open_pack');

  await s.context.close();
  pass(`mobile-drag-buy-buyuse-voucher-pack-sell-use-reorder-cancel-undo-redo-${vp.label}`);
 }

 // ==========================================================================
 // 5. Insufficient Money, Full Inventory Guards, & In-Round Target Tarot USE Zone
 // ==========================================================================
 {
  const brokeSaved = makeShopRecord({
   money: 1,
   jokerSlots: 1,
   jokers: [{instanceId: 'only-joker', catalogId: 'joker', sellValue: 1}],
   cardOffers: [
    {offerId: 'o-expensive', catalogId: 'greedy_joker', label: 'Comodín codicioso', kind: 'joker', price: known(5), edition: known('base'), stickers: known([])},
   ],
  });
  const s = await openSession({viewport: {width: 844, height: 390}, mobile: true, saved: brokeSaved});
  const p = s.page;
  await p.locator('#game-shop').waitFor({state: 'visible'});
  const beforeBlocked = await raw(p);
  await pointerDrag(p, '[data-game-shop-offer="o-expensive"]', '.mobile-drag-zone[data-zone="buy"]', {
   holdBeforeDrop: async () => {
    assert.equal(await p.locator('.mobile-drag-zone[data-zone="buy"]').getAttribute('data-disabled'), 'true');
   },
  });
  assert.equal(await raw(p), beforeBlocked, 'Insufficient funds / full slots blocks purchase without writing');
  assert.ok((await p.locator('#blind-screen-error').innerText()).length > 0, 'User gets clear error feedback');
  await s.context.close();

  // In-round target Tarot drag to USE opens target-card picker respecting card selection constraints
  const roundSaved = makeInRoundRecord({
   consumables: [
    {instanceId: 'rt-empress', catalogId: 'c_empress', kind: 'tarot', edition: 'base', sellValue: 1},
    {instanceId: 'rt-chariot', catalogId: 'c_chariot', kind: 'tarot', edition: 'base', sellValue: 1},
   ],
  });
  const rs = await openSession({viewport: {width: 844, height: 390}, mobile: true, saved: roundSaved});
  const rp = rs.page;
  await rp.locator('#round-cashout').waitFor({state: 'visible'});
  // Reorder consumables in-round
  const beforeConsReorder = await readRecord(rp);
  const c2Box = await rp.locator('#blind-consumables [data-owned-consumable="rt-chariot"]').boundingBox();
  await pointerDrag(rp, '#blind-consumables [data-owned-consumable="rt-empress"]', {
   x: c2Box.x + c2Box.width + 6,
   y: c2Box.y + c2Box.height / 2,
  });
  const afterConsReorder = await readRecord(rp);
  assert.deepEqual(
   afterConsReorder.state.observed.jokerContext.value.consumables.value.map(c => c.instanceId),
   ['rt-chariot', 'rt-empress'],
   'Owned consumables can be reordered by drag on mobile',
  );
  assert.equal(afterConsReorder.state.revision, beforeConsReorder.state.revision + 1);

  // Drag target Tarot to USE zone -> opens card target picker dialog directly!
  await pointerDrag(rp, '#blind-consumables [data-owned-consumable="rt-empress"]', '.mobile-drag-zone[data-zone="use"]', {
   holdBeforeDrop: async () => {
    assert.equal(await rp.locator('.mobile-drag-zone[data-zone="use"]').getAttribute('data-disabled'), 'false');
    assert.match(await rp.locator('.mobile-drag-zone[data-zone="use"]').innerText(), /USAR[\s\S]*1–2 cartas/);
   },
  });
  await rp.locator('#owned-consumables-dialog').waitFor({state: 'visible'});
  assert.equal(await rp.locator('#owned-tarot-confirm').isVisible(), true, 'Target Tarot USE opens card target selector');
  assert.equal(await rp.locator('#owned-tarot-confirm').isDisabled(), true, 'Requires selecting at least 1 card before confirming');
  await rs.context.close();
  pass('mobile-guards-insufficient-money-full-slots-consumable-reorder-and-tarot-target-selection');
 }

 assert.deepEqual(report.pageErrors, [], 'Zero uncaught page errors');
 report.status = 'passed';
 await writeFile(`${dir}/report.json`, JSON.stringify(report, null, 2));
 console.log(`PASS mobile-drag-and-tooltips: ${report.cases.length} groups`);
} catch (err) {
 report.status = 'failed';
 report.error = err.stack || String(err);
 await writeFile(`${dir}/report.json`, JSON.stringify(report, null, 2));
 if (lastPage && !lastPage.isClosed()) {
  await lastPage.screenshot({path: `${dir}/failed.png`}).catch(() => {});
 }
 throw err;
} finally {
 await browser?.close();
 server?.kill();
}

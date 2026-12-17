import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {createNewRun} from '../dist/src/run/start.js';
import {applyRunProgress} from '../dist/src/run/progress.js';
import {analysisBinding,createConfirmedStore} from '../dist/src/storage/confirmed-store.js';
import {createShopSessionStore} from '../dist/src/storage/shop-session.js';
import {logicalBounds} from './ui-logical-bounds.mjs';

// Comprehensive Phase 2 (T03–T14) E2E Audit & Visual Evidence Suite.
// Synthetic browser checks across multi-round / multi-ante runs on PC & mobile.
const port = '4248';
const origin = process.env.PHASE2_AUDIT_ORIGIN ?? `http://127.0.0.1:${port}/`;
const key = 'balatro-advisor.confirmed.v1';
const dir = 'docs/evidencia/phase2-audit';
await mkdir(dir, {recursive: true});

const report = {
 date: new Date().toISOString(),
 origin,
 gameObservation: false,
 physicalAndroid: false,
 cases: [],
 pageErrors: [],
 consoleErrors: [],
};
const pass = id => {
 report.cases.push({id, status: 'passed'});
 console.log('PASS', id);
};
const known = value => ({status: 'known', source: 'manual', value});

function progress(state, command, updatedAt = '2026-12-17T12:01:00Z') {
 const res = applyRunProgress(state, command, {
  expectedRevision: state.revision,
  updatedAt,
  inventory: {unchanged: true},
 });
 assert.equal(res.ok, true, JSON.stringify(res.errors));
 return res.value.state;
}

function makeBaseRun(runId = 'phase2-audit') {
 const created = createNewRun({runId, updatedAt: '2026-12-17T12:00:00Z', deckId: 'red', profileConfirmed: true});
 assert.equal(created.ok, true);
 return created.value;
}

function wrapRecord(state, history = []) {
 return JSON.stringify({schemaVersion: 'confirmed-2', initialState: state, state, history});
}

const server = process.env.PHASE2_AUDIT_ORIGIN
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
   const timer = setTimeout(() => reject(Error('Phase 2 audit server timeout')), 15000);
   server.stdout.on('data', chunk => {
    if (String(chunk).includes('Balatro Advisor local')) {
     clearTimeout(timer);
     resolve();
    }
   });
   server.on('error', reject);
   server.on('exit', () => reject(Error('Phase 2 audit server stopped')));
  });
 }

 browser = await chromium.launch({channel: 'chrome', headless: true});

 async function openSession({viewport = {width: 1440, height: 900}, mobile = false, saved = null} = {}) {
  const context = await browser.newContext({
   viewport,
   reducedMotion: 'reduce',
   hasTouch: mobile,
   isMobile: mobile,
   deviceScaleFactor: mobile ? 2 : 1,
  });
  await context.addInitScript(({storageKey, savedRecord}) => {
   if (savedRecord && localStorage.getItem(storageKey) === null) {
    localStorage.setItem(storageKey, savedRecord);
   }
  }, {storageKey: key, savedRecord: saved});
  const page = await context.newPage();
  lastPage = page;
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('console', msg => {
   if (msg.type() === 'error') report.consoleErrors.push(msg.text());
  });
  await page.goto(origin);
  await page.waitForFunction(() => location.hash === '#menu' && document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
  if (saved) {
   await page.locator('#menu-play').click();
   await page.locator('#setup-tab-continue').click();
   await page.locator('#setup-play').click();
   await page.waitForFunction(() => document.body.dataset.view === 'blind');
  } else {
   await page.locator('#menu-play').click();
   await page.locator('#setup-deck-dots input[value="red"]').check();
   await page.locator('#setup-play').click();
   await page.waitForFunction(() => document.body.dataset.view === 'blind');
  }
  return {context, page};
 }

 const raw = page => page.evaluate(k => localStorage.getItem(k), key);
 const readRecord = async page => JSON.parse(await raw(page));

 // ==========================================================================
 // 1. T03 Blind-Select Tag Tooltips (PC hover + Mobile touch) & T05 Clean Trays
 // ==========================================================================
 {
  const state = makeBaseRun('phase2-t03-t05');
  state.phaseData.skipTag = known('tag_investment');
  const s = await openSession({viewport: {width: 1440, height: 900}, mobile: false, saved: wrapRecord(state)});
  const p = s.page;
  const before = await raw(p);

  // T05: Zero '+' buttons on Joker or Consumable trays
  assert.equal(await p.locator('#blind-jokers-add, #blind-consumables-manage, .blind-tray-add').count(), 0, 'T05: + buttons removed from both trays');

  // T05: Clicking empty shaded background opens the respective add-item selector without writing
  await p.locator('#blind-jokers').click({position: {x: 16, y: 16}});
  await p.locator('#owned-joker-add-dialog').waitFor({state: 'visible'});
  await p.keyboard.press('Escape');
  await p.locator('#owned-joker-add-dialog').waitFor({state: 'hidden'});
  await p.locator('.blind-consumable-tray').click({position: {x: 16, y: 16}});
  await p.locator('#owned-consumables-dialog').waitFor({state: 'visible'});
  await p.locator('#owned-consumables-dialog [data-collection-item]').first().waitFor({state: 'visible'});
  await p.keyboard.press('Escape');
  await p.locator('#owned-consumables-dialog').waitFor({state: 'hidden'});
  assert.equal(await raw(p), before, 'T05: Opening and dismissing add dialogs from empty trays is read-only');

  // T03: PC Hover on blind-select tag shows rich Balatro tooltip WITHOUT clicking
  await p.locator('[data-tag-slot="small"]').hover();
  const tagTip = p.locator('#balatro-tooltip-tag');
  await tagTip.waitFor({state: 'visible'});
  assert.match(await tagTip.locator('h2').innerText(), /inversi[oó]n/i);
  assert.ok(await tagTip.locator('.balatro-rt[data-balatro-color="money"]').count() >= 1, 'T03: Tag tooltip uses Balatro money gold');
  assert.equal(await tagTip.locator('.balatro-tooltip-badge[data-badge-tone="tag"]').innerText(), 'Etiqueta');
  const tipBox = await tagTip.boundingBox();
  assert.ok(tipBox && tipBox.x >= 0 && tipBox.y >= 0 && tipBox.x + tipBox.width <= 1440 && tipBox.y + tipBox.height <= 900, 'T03: Tag tooltip stays inside desktop viewport');
  await p.screenshot({path: `${dir}/01-t03-blind-tag-tooltip-desktop.png`});
  await p.keyboard.press('Escape');
  await tagTip.waitFor({state: 'hidden'});
  assert.equal(await raw(p), before, 'T03: Hovering blind-select tag tooltip is 100% read-only');
  await s.context.close();

  // T03: Mobile long-press on tag opens tooltip inside mobile viewport
  const ms = await openSession({viewport: {width: 844, height: 390}, mobile: true, saved: wrapRecord(state)});
  const mp = ms.page;
  const tagSlot = mp.locator('[data-tag-slot="small"]');
  const slotBox = await tagSlot.boundingBox();
  await mp.evaluate(({x, y}) => {
   const target = document.elementFromPoint(x, y);
   target?.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y,
   }));
  }, {x: slotBox.x + slotBox.width / 2, y: slotBox.y + slotBox.height / 2});
  await mp.waitForTimeout(420);
  await mp.locator('#balatro-tooltip-tag').waitFor({state: 'visible'});
  const mTipBox = await mp.locator('#balatro-tooltip-tag').boundingBox();
  assert.ok(mTipBox && mTipBox.x >= 0 && mTipBox.y >= 0 && mTipBox.x + mTipBox.width <= 844 && mTipBox.y + mTipBox.height <= 390, 'T03: Mobile tag tooltip stays inside viewport');
  await mp.evaluate(({x, y}) => {
   const target = document.elementFromPoint(x, y);
   target?.dispatchEvent(new PointerEvent('pointerup', {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y,
   }));
  }, {x: slotBox.x + slotBox.width / 2, y: slotBox.y + slotBox.height / 2});
  await ms.context.close();
  pass('t03-blind-tag-tooltips-pc-mobile-and-t05-clean-trays');
 }

 // ==========================================================================
 // 2. T06 Variable Jokers + T07 Quick Hand Log + T08 Cumulative handCounts Persistence
 // ==========================================================================
 {
  const state = makeBaseRun('phase2-t06-t07-t08');
  state.observed.money = known(22);
  state.observed.jokers = known([
   {instanceId: 'j-green', catalogId: 'green_joker', edition: known('base'), stickers: known([]), sellValue: known(2), counters: {greenMult: known(8)}},
   {instanceId: 'j-green-2', catalogId: 'green_joker', edition: known('base'), stickers: known([]), sellValue: known(2), counters: {greenMult: known(3)}},
   {instanceId: 'j-banner', catalogId: 'banner', edition: known('base'), stickers: known([]), sellValue: known(2), counters: {}},
   {instanceId: 'j-redcard', catalogId: 'red_card', edition: known('base'), stickers: known([]), sellValue: known(2), counters: {mult: known(6)}},
  ]);

  const s = await openSession({viewport: {width: 1440, height: 900}, mobile: false, saved: wrapRecord(state)});
  const p = s.page;
  await p.locator('#blind-select-small').click();
  await p.locator('#round-cashout').waitFor({state: 'visible'});

  // T06: Only active round-variable Jokers appear (Banner & shop-only Red Card excluded!)
  assert.equal(await p.locator('#round-cashout-variables-title').innerText(), 'Comodines variables');
  assert.equal(await p.locator('[data-cashout-joker]').count(), 2, 'T06: Only round-variable Jokers appear (excludes Banner & Red Card)');
  assert.equal(await p.locator('#round-cashout-jokers legend').count(), 0, 'T06: No individual joker legends');
  assert.equal(await p.locator('#round-cashout-jokers input[type="checkbox"]').count(), 0, 'T06: No Ya no lo tengo checkboxes');
  assert.doesNotMatch(await p.locator('#round-cashout').innerText(), /Valores al terminar|Antes:/i, 'T06: Old helper text and Antes: label removed');

  // T06: Real prefilled value 8 -> + goes to 9 -> - goes to 8 -> - goes to 7 -> + + goes to 9
  const greenInput = p.locator('[data-cashout-joker="j-green"] [data-counter="greenMult"]');
  assert.equal(await greenInput.inputValue(), '8', 'T06: Prefills real previous counter 8');
  await p.locator('[data-cashout-joker="j-green"] .round-cashout-step-btn').nth(1).click();
  assert.equal(await greenInput.inputValue(), '9', 'T06: Increment steps 8 -> 9');
  await p.locator('[data-cashout-joker="j-green"] .round-cashout-step-btn').nth(0).click();
  assert.equal(await greenInput.inputValue(), '8', 'T06: Decrement steps 9 -> 8');
  await p.locator('[data-cashout-joker="j-green"] .round-cashout-step-btn').nth(0).click();
  assert.equal(await greenInput.inputValue(), '7', 'T06: Decrement steps 8 -> 7');
  await p.locator('[data-cashout-joker="j-green"] .round-cashout-step-btn').nth(1).click();
  await p.locator('[data-cashout-joker="j-green"] .round-cashout-step-btn').nth(1).click();
  assert.equal(await greenInput.inputValue(), '9');

  // T06: Removing j-green-2 from top tray automatically removes it from Comodines variables without stale-draft block!
  await p.locator('#blind-jokers [data-owned-joker="j-green-2"]').click();
  await p.locator('#owned-joker-inline').waitFor({state: 'visible'});
  await p.locator('#owned-joker-remove').click();
  await p.locator('#owned-joker-inline').waitFor({state: 'hidden'});
  assert.equal(await p.locator('[data-cashout-joker]').count(), 1, 'T06: Removing a Joker from top tray immediately drops it from Comodines variables');
  assert.equal(await greenInput.inputValue(), '9', 'T06: Preserves edited value 9 on remaining Green Joker');
  assert.equal(await p.locator('#round-cashout-reload').isVisible(), false, 'T06: Local top-tray edit does not trigger stale-draft banner');

  // T07: Compact Quick Hand-Played Log sits to the right of cashout & above deck with no overlap
  const handsLog = p.locator('#round-cashout-hands-log');
  await handsLog.waitFor({state: 'visible'});
  const [cashBox] = await p.locator('#round-cashout').evaluateAll(logicalBounds);
  const [logBox] = await p.locator('#round-cashout-hands-log').evaluateAll(logicalBounds);
  const [deckBox] = await p.locator('#blind-deck').evaluateAll(logicalBounds);
  assert.ok(logBox.left >= cashBox.right - 2, `T07: Hands log sits to the right of cashout: ${JSON.stringify({cashBox, logBox})}`);
  assert.ok(logBox.bottom <= deckBox.top + 4, `T07: Hands log sits above deck: ${JSON.stringify({logBox, deckBox})}`);
  assert.doesNotMatch(await handsLog.innerText(), /niv\.|fichas|multi/i, 'T07: Compact hand log omits levels, chips and mult');

  await p.locator('#round-cashout-hands').fill('2'); // 4 - 2 = 2 hands used
  await handsLog.locator('[data-cashout-hand-inc="pair"]').click();
  await handsLog.locator('[data-cashout-hand-inc="pair"]').click();
  await handsLog.locator('[data-cashout-hand-inc="flush"]').click();
  assert.equal(await p.locator('#round-cashout-hands-log-total').getAttribute('data-warn'), 'true', 'T07: Warns when logged hands (3) exceed hands used (2)');
  await handsLog.locator('[data-cashout-hand="flush"] .round-cashout-hand-dec').click();
  assert.equal(await p.locator('#round-cashout-hands-log-total').getAttribute('data-warn'), null, 'T07: Decrementing clears coherence warning');
  assert.equal(await p.locator('#round-cashout-hands-log-total').innerText(), '2/2');

  await p.screenshot({path: `${dir}/02-t06-t07-cashout-variables-and-hands-desktop.png`});

  // Commit cashout -> shop
  await p.locator('#round-cashout-submit').click();
  await p.waitForFunction(() => document.querySelector('#blind-screen')?.dataset.mode === 'shop');

  // T08: Verify handCounts persisted into Shop and appears in Info partida
  let rec = await readRecord(p);
  assert.equal(rec.state.observed.jokerContext.value.handCounts.pair.value, 2, 'T07/T08: Pair count accumulated to 2 on Cobrar');
  assert.equal(rec.state.observed.jokers.value.find(j => j.instanceId === 'j-green').counters.greenMult.value, 9);

  // T08: Edit High Card played count manually in Info partida -> must survive leaving shop, next round, cashout & reload!
  await p.locator('#blind-run-info').click();
  await p.locator('#run-info-dialog').waitFor({state: 'visible'});
  assert.equal(await p.locator('[data-hand-count="pair"]').innerText(), '2', 'T08: Info partida displays accumulated Pair count = 2');
  await p.locator('[data-hand-count="high_card"]').click();
  const handCountInput = p.locator('#run-info-dialog input[type="number"]');
  await handCountInput.fill('5');
  await handCountInput.press('Enter');
  assert.equal(await p.locator('[data-hand-count="high_card"]').innerText(), '5');
  await p.locator('#run-info-close').click();
  await p.locator('#run-info-dialog').waitFor({state: 'hidden'});

  // Leave shop -> enter Big Blind -> verify round hand counters reset to 0 while cumulative persists!
  await p.locator('#game-shop-next').click();
  await p.waitForFunction(() => document.querySelector('#blind-screen')?.dataset.mode === 'select');
  await p.locator('#blind-select-big').click();
  await p.locator('#round-cashout').waitFor({state: 'visible'});
  assert.equal(await p.locator('#round-cashout-hands-log-total').innerText(), '0', 'T07: Round hand log resets to 0 on next round');
  assert.equal(await p.locator('[data-cashout-joker="j-green"] [data-counter="greenMult"]').inputValue(), '9', 'T06: Cumulative Green Joker value (9) persists into next round');

  await p.locator('#round-cashout-hands').fill('3');
  await p.locator('#round-cashout-hands-log [data-cashout-hand-inc="pair"]').click();
  await p.locator('#round-cashout-submit').click();
  await p.waitForFunction(() => document.querySelector('#blind-screen')?.dataset.mode === 'shop');

  rec = await readRecord(p);
  assert.equal(rec.state.observed.jokerContext.value.handCounts.pair.value, 3, 'T08: Cumulative Pair count incremented 2 -> 3 across rounds');
  assert.equal(rec.state.observed.jokerContext.value.handCounts.high_card.value, 5, 'T08: Manual High Card count (5) preserved across rounds & cashout');

  // T08 + T07: Reload preserves handCounts; Undo reverses round 2 addition (3 -> 2) and Redo restores it (2 -> 3)
  await p.reload();
  await p.waitForFunction(() => location.hash === '#menu');
  await p.locator('#menu-play').click();
  await p.locator('#setup-tab-continue').click();
  await p.locator('#setup-play').click();
  await p.locator('#game-shop').waitFor({state: 'visible'});
  rec = await readRecord(p);
  assert.equal(rec.state.observed.jokerContext.value.handCounts.pair.value, 3, 'T08: Pair count survives page reload');
  assert.equal(rec.state.observed.jokerContext.value.handCounts.high_card.value, 5, 'T08: High Card count survives page reload');

  await p.locator('#blind-undo').click();
  await p.locator('#round-cashout').waitFor({state: 'visible'});
  assert.equal((await readRecord(p)).state.observed.jokerContext.value.handCounts.pair.value, 2, 'T07/T08: Undo restores pre-cashout Pair count (2)');
  await p.locator('#blind-redo').click();
  await p.locator('#game-shop').waitFor({state: 'visible'});
  assert.equal((await readRecord(p)).state.observed.jokerContext.value.handCounts.pair.value, 3, 'T07/T08: Redo restores post-cashout Pair count (3)');

  await s.context.close();
  pass('t06-variable-jokers-t07-quick-hand-log-and-t08-cumulative-hand-counts-persistence');
 }

 // ==========================================================================
 // 3. T09 Voucher Persistence, Boss Invalidation & Voucher Tag Bonus Slot
 // ==========================================================================
 {
  let state = makeBaseRun('phase2-t09-vouchers');
  state.observed.money = known(40);
  state = progress(state, {type: 'enter_round'});
  state = progress(state, {type: 'record_cashout', amount: 4, jokerUpdates: []});

  const s = await openSession({viewport: {width: 1440, height: 900}, mobile: false, saved: wrapRecord(state)});
  const p = s.page;
  await p.locator('#game-shop').waitFor({state: 'visible'});
  assert.equal(await p.locator('.game-shop-voucher-caption').innerText(), 'ANTE 1 · VALE');

  const pickVoucher = async id => {
   const picker = p.locator('#shop-catalog-picker');
   await picker.waitFor({state: 'visible'});
   const item = picker.locator(`[data-collection-item="${id}"]`);
   for (let i = 0; i < 6 && await item.count() === 0; i++) await picker.locator('#shop-catalog-next').click();
   await item.click();
   await picker.waitFor({state: 'hidden'});
  };

  // Register v_grabber in Ante 1 Small shop
  await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').first().click();
  await pickVoucher('v_grabber');
  assert.equal((await readRecord(p)).state.observed.shop.value.voucherOffers[0].catalogId, 'v_grabber');

  // Reroll MUST NOT change the unbought voucher (and commits directly per T13)
  await p.locator('#game-shop-reroll').click();
  assert.equal(await p.locator('#confirmation').isVisible(), false);
  assert.equal((await readRecord(p)).state.observed.shop.value.voucherOffers[0].catalogId, 'v_grabber', 'T09: Reroll keeps Ante 1 voucher');

  // Leave shop -> beat Big Blind -> Ante 1 Big shop STILL carries v_grabber
  await p.locator('#game-shop-next').click();
  await p.locator('#blind-select-big').click();
  await p.locator('#round-cashout-hands').fill('0');
  await p.locator('#round-cashout-submit').click();
  await p.locator('#game-shop').waitFor({state: 'visible'});
  assert.equal((await readRecord(p)).state.observed.shop.value.voucherOffers[0].catalogId, 'v_grabber', 'T09: Ante 1 Big shop carries unbought voucher');
  assert.equal(await p.locator('.game-shop-voucher-caption').innerText(), 'ANTE 1 · VALE');

  // Leave without buying -> beat Ante 1 Boss Blind -> Post-Boss shop MUST invalidate v_grabber immediately!
  await p.locator('#game-shop-next').click();
  await p.locator('#blind-select-boss').click();
  await p.locator('#round-cashout-hands').fill('0');
  await p.locator('#round-cashout-submit').click();
  await p.locator('#game-shop').waitFor({state: 'visible'});
  assert.equal(await p.locator('.game-shop-voucher-caption').innerText(), 'ANTE 2 · VALE', 'T09: Post-Boss shop advances to Ante 2 voucher cycle');
  assert.equal(await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').count(), 1, 'T09: Ante 1 unbought voucher invalidated on Boss defeat');
  assert.equal(await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="false"]').count(), 0);

  // Register v_seed_money in post-Boss shop (Ante 2), redeem directly (no confirmation!), verify it stays in owned vouchers!
  await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').first().click();
  await pickVoucher('v_seed_money');
  await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="false"]').click();
  await p.locator('#game-shop-extra-actions #game-shop-buy').click();
  assert.equal(await p.locator('#confirmation').isVisible(), false, 'T13: Voucher buy executes directly');
  assert.ok((await readRecord(p)).state.observed.outOfScope.value.vouchers.includes('v_seed_money'), 'T09: Owned voucher recorded');

  // Test tag_voucher bonus slot on Ante 2 Small skip -> Big Blind clear -> bonus slot appears in Big shop and does NOT leak!
  await p.locator('#game-shop-next').click();
  await p.locator('[data-tag-slot="small"]').click();
  await p.locator('[data-tag-choice="tag_voucher"]').click();
  await p.locator('#blind-picker').waitFor({state: 'hidden'});
  await p.locator('#blind-skip-small').click();
  await p.locator('#blind-select-big').click();
  await p.locator('#round-cashout-hands').fill('0');
  await p.locator('#round-cashout-submit').click();
  await p.locator('#game-shop').waitFor({state: 'visible'});
  assert.equal(await p.locator('[data-game-shop-kind="voucher"]').count(), 2, 'T09: Voucher Tag exposes an extra bonus voucher slot in that shop');

  // Fill bonus voucher slot and leave shop -> bonus voucher must NOT leak to next shop!
  await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').nth(1).click();
  await pickVoucher('v_wasteful');
  await p.locator('#game-shop-next').click();
  const afterLeaveTagShop = await readRecord(p);
  assert.equal(afterLeaveTagShop.state.anteVoucher, undefined, 'T09: Bonus tag_voucher offer does not leak into anteVoucher');
  assert.ok(afterLeaveTagShop.state.observed.outOfScope.value.vouchers.includes('v_seed_money'), 'T09: Previously owned voucher remains intact');

  await s.context.close();
  pass('t09-voucher-persistence-boss-invalidation-and-tag-voucher-bonus-slot');
 }

 // ==========================================================================
 // 4. T04 PC Mouse Drag + T10 Owned Inline & Global $X Price Edit + T11 Highlight + T12/T13 Inline Consumable
 // ==========================================================================
 {
  let state = makeBaseRun('phase2-t04-t10-t11-t12-t13');
  state.observed.money = known(25);
  state.observed.jokers = known([
   {instanceId: 'oj-1', catalogId: 'joker', edition: known('base'), stickers: known([]), sellValue: known(2), counters: {}},
   {instanceId: 'oj-2', catalogId: 'greedy_joker', edition: known('base'), stickers: known([]), sellValue: known(3), counters: {}},
  ]);
  state = progress(state, {type: 'enter_round'});
  state = progress(state, {type: 'record_cashout', amount: 4, jokerUpdates: []});
  state.observed.jokerContext.value.consumables = known([
   {instanceId: 'oc-1', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1},
  ]);
  state.observed.shop = known({
   shopId: 'phase2-shop',
   cardOffers: [
    {offerId: 'o-joker', catalogId: 'banner', label: 'Estandarte', kind: 'joker', price: known(5), edition: known('base'), stickers: known([])},
    {offerId: 'o-temp', catalogId: 'c_temperance', label: 'La templanza', kind: 'unsupported', price: known(3), edition: known('base'), stickers: known([])},
   ],
   ignoredOtherOffers: [],
   voucherOffers: [{offerId: 'o-vouch', catalogId: 'v_grabber', price: known(10)}],
   packOffers: [{offerId: 'o-pack', catalogId: 'arcana-normal', price: known(4)}],
  });

  const s = await openSession({viewport: {width: 1440, height: 900}, mobile: false, saved: wrapRecord(state)});
  const p = s.page;
  await p.locator('#game-shop').waitFor({state: 'visible'});

  // T10: Zero price-editing pencil icons anywhere!
  assert.equal(await p.locator('[data-price-pencil], .price-edit-pencil').count(), 0);
  const priceTagTexts = await p.locator('.game-shop-price-tag').allInnerTexts();
  for (const txt of priceTagTexts) assert.doesNotMatch(txt, /✎/, 'T10: Price tags have no pencil glyph');

  // T10: Click owned Joker -> #owned-joker-inline opens (NO #owned-joker-dialog, NO move arrows!)
  await p.locator('#blind-jokers [data-owned-joker="oj-2"]').click();
  await p.locator('#owned-joker-inline').waitFor({state: 'visible'});
  await p.locator('#owned-joker-inline .balatro-rt').first().waitFor({state: 'visible'});
  assert.equal(await p.locator('#owned-joker-dialog').count(), 0, 'T10: Big owned Joker dialog is removed');
  assert.equal(await p.locator('#owned-joker-move-left, #owned-joker-move-right').count(), 0, 'T10: Move arrows are removed');
  await p.screenshot({path: `${dir}/03-t10-owned-joker-inline-desktop.png`});

  // T10: Direct sell-value editing by clicking $3 above owned Joker
  await p.locator('#owned-joker-sell-tag').click();
  const ownedPriceInput = p.locator('#owned-joker-inline input.owned-price-tag-input, #owned-joker-inline input[type="number"]');
  await ownedPriceInput.fill('6');
  await ownedPriceInput.press('Enter');
  assert.equal((await readRecord(p)).state.observed.jokers.value.find(j => j.instanceId === 'oj-2').sellValue.value, 6, 'T10: Clicking $X above owned Joker edits sellValue inline');
  await p.keyboard.press('Escape');
  await p.locator('#owned-joker-inline').waitFor({state: 'hidden'});

  // T10: Global direct $X price editing on shop Joker, Consumable, Voucher, and Pack
  for (const [offerId, nextPrice, getter] of [
   ['o-joker', 4, st => st.observed.shop.value.cardOffers.find(o => o.offerId === 'o-joker').price.value],
   ['o-temp', 2, st => st.observed.shop.value.cardOffers.find(o => o.offerId === 'o-temp').price.value],
   ['o-vouch', 8, st => st.observed.shop.value.voucherOffers.find(o => o.offerId === 'o-vouch').price.value],
   ['o-pack', 0, st => st.observed.shop.value.packOffers.find(o => o.offerId === 'o-pack').price.value],
  ]) {
   const offerPriceBtn = p.locator(`[data-game-shop-offer="${offerId}"] .game-shop-price-tag`);
   await offerPriceBtn.click();
   const input = p.locator(`[data-game-shop-offer="${offerId}"] input[type="number"]`);
   await input.fill(String(nextPrice));
   await input.press('Enter');
   assert.equal(getter((await readRecord(p)).state), nextPrice, `T10: Direct $X price edit worked on ${offerId}`);
  }

  // T11: Verify clean single-frame recommendation highlight (no conflicting 4-way green drop-shadow on art, clean box alignment)
  await p.evaluate(() => {
   const el = document.querySelector('[data-game-shop-offer="o-temp"]');
   if (el) el.setAttribute('data-offer-preference', 'compared');
  });
  const highlightCheck = await p.locator('[data-game-shop-offer="o-temp"]').evaluate(btn => {
   const art = btn.querySelector('.game-shop-offer-art');
   const price = btn.querySelector('.game-shop-price-tag');
   const btnRect = btn.getBoundingClientRect();
   const artRect = art.getBoundingClientRect();
   const artFilter = getComputedStyle(art).filter;
   const priceZ = Number(getComputedStyle(price).zIndex || '0');
   return {
    widthDiff: Math.abs(btnRect.width - artRect.width),
    heightDiff: Math.abs(btnRect.height - artRect.height),
    hasGreenDropShadow: /drop-shadow\(.*142|drop-shadow\(.*59/i.test(artFilter),
    priceZ,
   };
  });
  assert.equal(highlightCheck.hasGreenDropShadow, false, `T11: Removed conflicting green drop-shadow on highlighted art: ${JSON.stringify(highlightCheck)}`);
  assert.ok(highlightCheck.widthDiff <= 2 && highlightCheck.heightDiff <= 2, `T11: Offer highlight frame matches card artwork bounds: ${JSON.stringify(highlightCheck)}`);
  assert.ok(highlightCheck.priceZ >= 3, 'T11: Price tag stacks cleanly above highlight border');

  // T12 + T13: Click Temperance -> streamlined inline consumable bar (NO #game-shop-consumable form modal!)
  await p.locator('[data-game-shop-offer="o-temp"]').click();
  await p.locator('#game-shop-extra-actions').waitFor({state: 'visible'});
  assert.equal(await p.locator('#game-shop-consumable').count(), 0, 'T12: Legacy consumable edit modal is completely removed');
  assert.equal(await p.locator('#game-shop-extra-actions select, #game-shop-extra-actions input[type="checkbox"]').count(), 0, 'T12: No edition/sticker/coupon controls on shop consumable');
  assert.equal(await p.locator('#game-shop-consumable-store').isVisible(), true);
  assert.equal(await p.locator('#game-shop-consumable-use').isVisible(), true);
  assert.equal(await p.locator('#game-shop-consumable-remove').isVisible(), true);
  await p.screenshot({path: `${dir}/04-t11-t12-shop-highlight-and-consumable-inline.png`});

  // T13: Comprar y usar La templanza commits directly WITHOUT #confirmation!
  // Balance before = $29 ($25 + $4 cashout), Temperance custom price = $2, owned jokers sell values = $2 + $6 = $8 -> $29 - $2 + $8 = $35!
  const moneyBeforeTemp = (await readRecord(p)).state.observed.money.value;
  await p.locator('#game-shop-consumable-use').click();
  assert.equal(await p.locator('#confirmation').isVisible(), false, 'T13: Buy & Use Temperance executes directly without confirmation');
  const afterTemp = await readRecord(p);
  assert.equal(afterTemp.state.observed.money.value, moneyBeforeTemp - 2 + 8, 'T10+T13: Buy & Use deducts custom $2 price and adds $8 Temperance payout directly');

  // T04: PC Mouse Drag on Shop Joker -> shows green BUY zone -> screenshot -> drop to buy!
  const jokerTile = p.locator('[data-game-shop-offer="o-joker"]');
  const jBox = await jokerTile.boundingBox();
  await p.mouse.move(jBox.x + jBox.width / 2, jBox.y + jBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(jBox.x + jBox.width / 2, jBox.y - 26, {steps: 5});
  const buyZone = p.locator('.mobile-drag-zone[data-zone="buy"]');
  await buyZone.waitFor({state: 'visible'});
  const buyZoneBox = await buyZone.boundingBox();
  // Hover near right side of BUY zone so both COMPRAR + $4 and dragged card are clearly visible in evidence
  await p.mouse.move(buyZoneBox.x + buyZoneBox.width * 0.72, buyZoneBox.y + buyZoneBox.height / 2, {steps: 8});
  assert.equal(await buyZone.getAttribute('data-hover'), 'true', 'T04: Green BUY zone highlights under PC mouse drag');
  await p.screenshot({path: `${dir}/05-t04-pc-mouse-drag-zones.png`});
  await p.mouse.up();
  const afterDragBuy = await readRecord(p);
  assert.equal(afterDragBuy.state.observed.jokers.value.length, 3, 'T04: Dropping on PC BUY zone purchases Banner');
  assert.equal(afterDragBuy.state.observed.money.value, afterTemp.state.observed.money.value - 4, 'T04+T10: PC drag purchase charges custom $4 price');

  // T04: PC Mouse Drag on Owned Joker -> yellow SELL zone -> sells directly
  const ownedTile = p.locator('#blind-jokers [data-owned-joker="oj-1"]');
  const oBox = await ownedTile.boundingBox();
  await p.mouse.move(oBox.x + oBox.width / 2, oBox.y + oBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(oBox.x + oBox.width / 2, oBox.y + 30, {steps: 5});
  const sellZone = p.locator('.mobile-drag-zone[data-zone="sell"]');
  await sellZone.waitFor({state: 'visible'});
  const sellBox = await sellZone.boundingBox();
  await p.mouse.move(sellBox.x + sellBox.width / 2, sellBox.y + sellBox.height / 2, {steps: 8});
  await p.mouse.up();
  const afterDragSell = await readRecord(p);
  assert.equal(afterDragSell.state.observed.jokers.value.length, 2, 'T04: PC mouse drag to SELL zone sells owned Joker');
  assert.equal(afterDragSell.state.observed.money.value, afterDragBuy.state.observed.money.value + 2);

  await s.context.close();
  pass('t04-pc-drag-t10-inline-and-price-edit-t11-highlight-t12-t13-direct-consumable');
 }

 // ==========================================================================
 // 5. T14 Game Over & Ante 8 Victory Screens (PC Desktop & Mobile) + T13 Direct Defeat
 // ==========================================================================
 {
  // Build a real confirmed-2 journal with recorded Joker purchase, Voucher purchase, 2 rerolls & Ante 5 Boss entry
  const buildTrackedRecord = ({runId, seed, ante, bossId, target, reward, handCounts, moneyBeforeShop}) => {
   let stored = null;
   const mem = {getItem: () => stored, setItem: (_k, v) => { stored = v; }};
   const store = createConfirmedStore(() => mem);
   const shopStore = createShopSessionStore(() => mem);
   const base = makeBaseRun(runId);
   base.seed = seed;
   base.observed.money = known(moneyBeforeShop);
   base.observed.nextBlind = known({ante, kind: 'big', bossId: known('none'), target: known(1000), reward: known(4)});
   base.observed.visibleBoss = known({ante, kind: 'boss', bossId: known(bossId), target: known(target), reward: known(reward)});
   base.observed.jokerContext.value.handCounts = handCounts;
   assert.equal(store.initialize(base).ok, true);
   let st = store.load().value.state;
   const stepProgress = (command, id) => {
    const r = store.progress({confirmationId: id, confirmed: true, expected: analysisBinding(st), updatedAt: '2026-12-17T12:01:00Z', command, inventory: {unchanged: true}});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    st = r.value.state;
   };
   stepProgress({type: 'enter_round'}, 'p-enter-big');
   stepProgress({type: 'record_cashout', amount: 4, jokerUpdates: []}, 'p-cashout-big');
   const obs = shopStore.observeJokerOffers({
    confirmationId: 'obs-1', confirmed: true, expected: analysisBinding(st), updatedAt: '2026-12-17T12:02:00Z',
    shopId: 'shop-tracked',
    offers: [{offerId: 'o1', catalogId: 'joker', label: 'Comodín', kind: 'joker', price: known(2), edition: known('base'), stickers: known([])}],
    voucherOffers: [{offerId: 'v1', catalogId: 'v_grabber', price: known(10)}],
    packOffers: [],
   });
   assert.equal(obs.ok, true, JSON.stringify(obs.errors));
   st = obs.value.state;
   const buyJ = shopStore.confirm({confirmationId: 'c-buy-j', confirmed: true, expected: analysisBinding(st), updatedAt: '2026-12-17T12:03:00Z', action: {type: 'buy', offerId: 'o1', instanceId: 'go-j1'}});
   assert.equal(buyJ.ok, true, JSON.stringify(buyJ.errors));
   st = buyJ.value.state;
   const buyV = shopStore.confirm({confirmationId: 'c-buy-v', confirmed: true, expected: analysisBinding(st), updatedAt: '2026-12-17T12:04:00Z', action: {type: 'buy_voucher', offerId: 'v1'}});
   assert.equal(buyV.ok, true, JSON.stringify(buyV.errors));
   st = buyV.value.state;
   stepProgress({type: 'record_reroll'}, 'p-reroll-1');
   stepProgress({type: 'record_reroll'}, 'p-reroll-2');
   stepProgress({type: 'leave_shop'}, 'p-leave');
   stepProgress({type: 'enter_round'}, 'p-enter-boss');
   return stored;
  };

  // Starting money $144 + $4 cashout - $2 joker - $10 voucher - $5 reroll - $6 reroll = $125!
  const lostSaved = buildTrackedRecord({
   runId: 'phase2-t14-gameover',
   seed: 'BPIY6S8X',
   ante: 5,
   bossId: 'the_eye',
   target: 22000,
   reward: 5,
   handCounts: {high_card: known(31), pair: known(6)},
   moneyBeforeShop: 144,
  });

  // Desktop Game Over
  const s = await openSession({viewport: {width: 1280, height: 600}, mobile: false, saved: lostSaved});
  const p = s.page;
  await p.locator('#round-cashout').waitFor({state: 'visible'});

  // T13+T14: Pressing "Perdí la ronda" records defeat DIRECTLY without "Resultado de la ciega" dialog!
  await p.locator('#round-cashout-lost').click();
  assert.equal(await p.locator('#confirmation').isVisible(), false, 'T13+T14: Perdí la ronda skips redundant confirmation modal');
  const overlay = p.locator('#run-summary-overlay[data-outcome="lost"]');
  await overlay.waitFor({state: 'visible'});

  const lostRec = await readRecord(p);
  assert.equal(lostRec.state.phase, 'finished');
  assert.equal(lostRec.state.phaseData.outcome, 'lost');

  // Verify real observed stats & dashes for unknown stats (NEVER fake 0!)
  assert.equal(await p.locator('#run-summary-title').innerText(), 'GAME OVER');
  assert.equal(await p.locator('[data-stat="best-hand"] .run-summary-value').innerText(), '—', 'T14: Unknown Best Hand shows dash, not fake 0');
  assert.match(await p.locator('[data-stat="most-played-hand"] .run-summary-value').innerText(), /Carta alta\s*\[31\]/);
  assert.equal(await p.locator('[data-stat="cards-played"] .run-summary-value').innerText(), '—', 'T14: Unknown Cards Played shows dash');
  assert.equal(await p.locator('[data-stat="cards-discarded"] .run-summary-value').innerText(), '—', 'T14: Unknown Cards Discarded shows dash');
  assert.equal(await p.locator('[data-stat="cards-purchased"] .run-summary-value').innerText(), '2');
  assert.equal(await p.locator('[data-stat="times-rerolled"] .run-summary-value').innerText(), '2');
  assert.equal(await p.locator('[data-stat="final-money"] .run-summary-value').innerText(), '$125');
  assert.equal(await p.locator('[data-stat="ante"] .run-summary-value').innerText(), '5');
  assert.equal(await p.locator('[data-stat="round"] .run-summary-value').innerText(), '15');
  assert.equal(await p.locator('[data-stat="seed"] .run-summary-value').innerText(), 'BPIY6S8X');
  assert.match(await p.locator('.run-summary-blind-name').innerText(), /El ojo/i);
  assert.equal(await p.locator('.run-summary-blind-body .blind-art').count(), 1, 'T14: Defeated By includes blind icon');
  assert.ok((await p.locator('#run-summary-advisor-message').innerText()).trim().length >= 20, 'T14: Advisor speech bubble displays real postmortem observation');

  // Seed Copy button announces status without disabling button
  await p.locator('#run-summary-copy-seed').click();
  await p.waitForFunction(() => (document.querySelector('.run-summary-copy-tip')?.textContent ?? '').length > 0);
  assert.equal(await p.locator('#run-summary-copy-seed').isDisabled(), false);

  await p.screenshot({path: `${dir}/06-t14-game-over-desktop.png`});

  // T14: Undo accidental defeat restores in_round cleanly!
  await p.locator('#run-summary-undo').click();
  await overlay.waitFor({state: 'hidden'});
  assert.equal((await readRecord(p)).state.phase, 'in_round', 'T14: Deshacer derrota restores active round');
  await p.locator('#round-cashout-lost').click();
  await overlay.waitFor({state: 'visible'});

  // T14: Menú principal returns to #menu WITHOUT deleting finished run or history!
  const beforeMenuRaw = await raw(p);
  await p.locator('#run-summary-menu').click();
  await p.waitForFunction(() => location.hash === '#menu');
  assert.equal(await raw(p), beforeMenuRaw, 'T14: Returning to Main Menu preserves complete finished run & history');

  // Continuing finished run brings back Game Over overlay cleanly
  await p.locator('#menu-play').click();
  await p.locator('#setup-tab-continue').click();
  await p.locator('#setup-play').click();
  await overlay.waitFor({state: 'visible'});

  // T14: Nueva partida opens setup dialog ready to start a new run
  await p.locator('#run-summary-new').click();
  await p.waitForFunction(() => location.hash === '#setup');
  await s.context.close();

  // Mobile viewports for Game Over (landscape 844x390 & rotated portrait 390x844)
  for (const vp of [{width: 844, height: 390}, {width: 390, height: 844}]) {
   const ms = await openSession({viewport: vp, mobile: true, saved: beforeMenuRaw});
   const mp = ms.page;
   await mp.locator('#run-summary-overlay[data-outcome="lost"]').waitFor({state: 'visible'});
   const panelBox = await mp.locator('.run-summary-panel').boundingBox();
   assert.ok(panelBox && panelBox.x >= -1 && panelBox.y >= -1 && panelBox.x + panelBox.width <= vp.width + 1 && panelBox.y + panelBox.height <= vp.height + 1, `T14: Game Over panel fits ${vp.width}x${vp.height}: ${JSON.stringify(panelBox)}`);
   assert.equal(await mp.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `T14: No horizontal overflow at ${vp.width}x${vp.height}`);
   await mp.screenshot({path: `${dir}/07-t14-game-over-mobile-${vp.width}x${vp.height}.png`});
   await ms.context.close();
  }

  // Ante 8 Victory variant
  const winSaved = buildTrackedRecord({
   runId: 'phase2-t14-victory',
   seed: 'VICT8888',
   ante: 8,
   bossId: 'amber_acorn',
   target: 100000,
   reward: 8,
   handCounts: {flush: known(28), pair: known(9)},
   moneyBeforeShop: 83,
  });

  const ws = await openSession({viewport: {width: 1280, height: 600}, mobile: false, saved: winSaved});
  const wp = ws.page;
  await wp.locator('#round-cashout').waitFor({state: 'visible'});
  await wp.locator('#round-cashout-hands').fill('1');
  await wp.locator('#round-cashout-submit').click();
  const winOverlay = wp.locator('#run-summary-overlay[data-outcome="won"]');
  await winOverlay.waitFor({state: 'visible'});
  assert.match(await wp.locator('#run-summary-title').innerText(), /VICTORIA/i);
  assert.match(await wp.locator('[data-stat="most-played-hand"] .run-summary-value').innerText(), /Color\s*\[28\]/);
  assert.equal(await wp.locator('[data-stat="ante"] .run-summary-value').innerText(), '8');
  assert.equal(await wp.locator('[data-stat="seed"] .run-summary-value').innerText(), 'VICT8888');
  await wp.screenshot({path: `${dir}/08-t14-victory-desktop.png`});
  await ws.context.close();

  pass('t14-game-over-and-victory-screens-stats-undo-menu-and-mobile-fit');
 }

 assert.deepEqual(report.pageErrors, [], 'Zero uncaught page errors');
 assert.deepEqual(report.consoleErrors, [], 'Zero console errors');
 report.status = 'passed';
 await writeFile(`${dir}/report.json`, JSON.stringify(report, null, 2));
 console.log(`PASS phase2-audit: ${report.cases.length} groups`);
} catch (error) {
 report.status = 'failed';
 report.error = error.stack || String(error);
 await writeFile(`${dir}/report.json`, JSON.stringify(report, null, 2));
 if (lastPage && !lastPage.isClosed()) {
  await lastPage.screenshot({path: `${dir}/failed.png`}).catch(() => {});
 }
 throw error;
} finally {
 await browser?.close();
 server?.kill();
}

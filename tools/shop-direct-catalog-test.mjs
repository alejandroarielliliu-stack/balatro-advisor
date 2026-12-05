import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chromium} from 'playwright';
import {inspectShopDecision} from '../dist/src/advisor/decision.js';
import {recordedShopSnapshot} from '../dist/src/advisor/shop-context.js';
import {applyRunProgress} from '../dist/src/run/progress.js';
import {createNewRun} from '../dist/src/run/start.js';

const port='4245',origin=process.env.SHOP_DIRECT_ORIGIN??`http://127.0.0.1:${port}/`;
const key='balatro-advisor.confirmed.v1';
const now='2026-11-08T05:01:00Z';

function fixture(deckId,ownedVouchers){
 const initial=createNewRun({runId:'shop-direct-'+deckId,updatedAt:now,deckId,profileConfirmed:true});
 assert.equal(initial.ok,true,JSON.stringify(initial.errors));
 let state=initial.value;
 for(const command of [{type:'enter_round'},{type:'record_cashout',amount:30,jokerUpdates:[]}]){
  const result=applyRunProgress(state,command,{expectedRevision:state.revision,updatedAt:now,inventory:{unchanged:true}});
  assert.equal(result.ok,true,JSON.stringify(result.errors));
  state=result.value.state;
 }
 state.observed.outOfScope.value.vouchers.push(...ownedVouchers);
 const context=state.observed.jokerContext.value;
 // Controlled fixture: these totals and items were unchanged in the first round.
 for(const property of ['tarotsUsed','planetsUsed','consumables']){
  context[property]={...initial.value.observed.jokerContext.value[property],source:'manual'};
 }
 return JSON.stringify({schemaVersion:'confirmed-2',initialState:state,state,history:[]});
}

const server=process.env.SHOP_DIRECT_ORIGIN?null:spawn(process.execPath,['dist/src/server.js'],{
 env:{...process.env,PORT:port},stdio:'pipe',windowsHide:true,
});
let browser;
try{
 if(server)await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Direct shop test server timeout')),15000);
  server.stdout.on('data',data=>{
   if(String(data).includes('Balatro Advisor local')){clearTimeout(timer);resolve();}
  });
  server.on('error',reject);
 });
 browser=await chromium.launch({channel:'chrome',headless:true});
 const pageErrors=[];
 async function shop(deckId='red',ownedVouchers=[]){
  const context=await browser.newContext({viewport:{width:1280,height:720},reducedMotion:'reduce'});
  await context.addInitScript(({key,saved})=>{
   if(localStorage.getItem(key)===null)localStorage.setItem(key,saved);
  },{key,saved:fixture(deckId,ownedVouchers)});
  const page=await context.newPage();page.on('pageerror',error=>pageErrors.push(error.message));await page.goto(origin);
  await page.waitForFunction(()=>document.getElementById('ownership')?.textContent.includes('Esta pestaña tiene'));
  await page.locator('#menu-play').click();
  await page.locator('#setup-tab-continue').click();
  await page.locator('#setup-play').click();
  await page.locator('#game-shop').waitFor({state:'visible'});
  return {context,page};
 }
 const record=page=>page.evaluate(key=>JSON.parse(localStorage.getItem(key)),key);
 const direct=page=>page.locator('#shop-direct-picker');
 const category=(page,id)=>direct(page).locator(`[data-collection-category="${id}"]`);
 const openDirect=async page=>{
  await page.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();
  await direct(page).waitFor({state:'visible'});
 };
 async function chooseCatalogCard(dialog,id,nextSelector){
  const item=dialog.locator(`[data-collection-item="${id}"]`);
  const pages=Number(await dialog.locator('.collection-panel').getAttribute('data-collection-pages'));
  for(let index=1;index<pages&&await item.count()===0;index++)await dialog.locator(nextSelector).click();
  await item.click();
  await dialog.waitFor({state:'hidden'});
 }
 async function compare(page,offerId,coverage){
  const {state}=await record(page);
  const result=inspectShopDecision(state,recordedShopSnapshot(state,'direct'));
  assert.equal(result.ok,true,JSON.stringify(result.errors));
  const option=result.value.context.options.find(item=>item.id===offerId);
  assert.equal(option?.affordability,'affordable');
  assert.equal(option?.coverage,coverage,JSON.stringify(option));
  return option;
 }
 async function acknowledge(page){
  const dialog=page.locator('#confirmation[open]');
  if(!await dialog.isVisible())return;
  await dialog.locator('#performed').check();
  await dialog.locator('#dialog-accept').click();
  await dialog.waitFor({state:'hidden'});
 }
 async function purchaseConsumable(page,offer,useNow){
  const tile=page.locator(`[data-game-shop-kind="consumable"][data-game-shop-offer="${offer.offerId}"]`);
  await tile.click();
  await page.locator(useNow?'#game-shop-consumable-use':'#game-shop-consumable-store').click();
  await acknowledge(page);
  await tile.waitFor({state:'hidden'});
  const after=await record(page);
  assert.equal(after.history.at(-1).action.type,useNow?'buy_use_consumable':'buy_consumable');
  return after.state;
 }
 async function purchaseCard(page,offer){
  const before=await record(page);
  const tile=page.locator(`[data-game-shop-kind="playing_card"][data-game-shop-offer="${offer.offerId}"]`);
  await tile.click();
  await page.locator('#game-shop-playing-buy').click();
  await tile.waitFor({state:'hidden'});
  const after=await record(page);
  assert.equal(after.state.observed.money.value,before.state.observed.money.value-offer.price.value);
  assert.equal(after.history.length,before.history.length+1);
  assert.equal(after.history.at(-1).action.type,'buy_playing_card');
  assert.deepEqual(after.state.observed.deck.value.cards,[...before.state.observed.deck.value.cards,offer.card]);
  assert.equal(after.state.observed.shop.value?.cardOffers.some(item=>item.offerId===offer.offerId)??false,false);
  assert.equal(await page.locator('#confirmation[open]').count(),0);
 }

 const regular=await shop(),p=regular.page;
 const beforeBrowsing=await record(p);
 await openDirect(p);
 assert.equal(await p.locator('#shop-joker-picker:visible').count(),0);
 assert.deepEqual(await direct(p).locator('[data-collection-category]').evaluateAll(nodes=>nodes.map(node=>node.dataset.collectionCategory)),['joker','tarot','planet','playing_card']);
 assert.equal(await category(p,'playing_card').isDisabled(),true);
 await category(p,'joker').click();
 await p.locator('#shop-joker-picker').waitFor({state:'visible'});
 await p.keyboard.press('Escape');
 await p.locator('#shop-joker-picker').waitFor({state:'hidden'});
 assert.deepEqual(await record(p),beforeBrowsing);

 for(const [family,id] of [['tarot','c_hermit'],['planet','c_mercury']]){
  await openDirect(p);
  await category(p,family).click();
  await chooseCatalogCard(direct(p),id,'#shop-direct-next');
  const {state}=await record(p);
  const offer=state.observed.shop.value.cardOffers.find(item=>item.catalogId===id);
  assert.equal(offer.price.value,3);
  assert.equal(state.observed.money.value,beforeBrowsing.state.observed.money.value);
  assert.equal(await p.locator(`[data-game-shop-kind="consumable"][data-game-shop-offer="${offer.offerId}"]`).count(),1);
  await compare(p,offer.offerId,'modeled');
 }
 const [hermit,mercury]=(await record(p)).state.observed.shop.value.cardOffers;
 const afterMercury=await purchaseConsumable(p,mercury,true);
 assert.equal(afterMercury.observed.money.value,beforeBrowsing.state.observed.money.value-3);
 assert.deepEqual(afterMercury.observed.jokerContext.value.planetsUsed.value,['c_mercury']);
 const afterHermit=await purchaseConsumable(p,hermit,true);
 assert.equal(afterHermit.observed.money.value,afterMercury.observed.money.value-3+20);
 assert.equal(afterHermit.observed.jokerContext.value.tarotsUsed.value,1);
 console.log('PASS Joker, Arcana and Planet categories reuse selectors and apply observed consumable purchases');
 await regular.context.close();

 const magic=await shop(),m=magic.page;
 await m.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').first().click();
 await chooseCatalogCard(m.locator('#shop-catalog-picker'),'v_magic_trick','#shop-catalog-next');
 await m.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="false"]').click();
 await m.locator('#game-shop-extra-actions #game-shop-buy').click();
 await acknowledge(m);
 assert.ok((await record(m)).state.observed.outOfScope.value.vouchers.includes('v_magic_trick'));
 await openDirect(m);assert.equal(await category(m,'playing_card').isEnabled(),true);
 await category(m,'playing_card').click();
 const basePicker=m.locator('#shop-playing-card-picker');
 await basePicker.waitFor({state:'visible'});
 assert.equal(await basePicker.locator('[data-shop-playing-card]').count(),52);
 assert.equal(await basePicker.locator('#shop-playing-card-enhancement,#shop-playing-card-edition').count(),0);
 await basePicker.locator('[data-shop-playing-card="AS"]').click();
 await basePicker.waitFor({state:'hidden'});
 const baseOffer=(await record(m)).state.observed.shop.value.cardOffers.find(offer=>offer.card);
 assert.equal(baseOffer.price.value,1);
 assert.deepEqual(baseOffer.card,{instanceId:baseOffer.card.instanceId,rank:'A',suit:'S',edition:'base',enhancement:'none',seal:'none',extraChips:0});
 assert.notEqual(baseOffer.card.instanceId,'AS','The new card must not reuse the base deck card identity');
 await compare(m,baseOffer.offerId,'modeled');await purchaseCard(m,baseOffer);
 console.log('PASS acquiring Magic Trick unlocks base playing cards; buying adds one card and charges once');
 await magic.context.close();

 const illusion=await shop('red',['v_magic_trick','v_illusion']),i=illusion.page;
 const beforeVariant=await record(i);
 await openDirect(i);await category(i,'playing_card').click();
 const improved=i.locator('#shop-playing-card-picker');
 await improved.waitFor({state:'visible'});
 await improved.locator('[data-shop-playing-card="10H"]').click();
 await improved.locator('#shop-playing-card-enhancement').selectOption('steel');
 await improved.locator('#shop-playing-card-edition').selectOption('holographic');
 assert.equal(await improved.locator('[data-shop-playing-card="10H"]').getAttribute('data-enhancement'),'steel');
 assert.equal(await improved.locator('[data-shop-playing-card="10H"]').getAttribute('data-edition'),'holographic');
 assert.deepEqual(await record(i),beforeVariant);
 await improved.locator('#shop-playing-card-save').click();await improved.waitFor({state:'hidden'});
 const enhanced=(await record(i)).state.observed.shop.value.cardOffers.find(offer=>offer.card);
 assert.equal(enhanced.price.value,4);
 assert.deepEqual(enhanced.card,{instanceId:enhanced.card.instanceId,rank:'10',suit:'H',edition:'holographic',enhancement:'steel',seal:'none',extraChips:0});
 const option=await compare(i,enhanced.offerId,'modeled');
 assert.equal(option.moneyAfter,beforeVariant.state.observed.money.value-4);
 await purchaseCard(i,enhanced);
 console.log('PASS Illusion shows both modifiers and preserves them in pricing, comparison and the purchased deck card');
 await illusion.context.close();

 const ghost=await shop('ghost'),g=ghost.page;
 await openDirect(g);
 assert.equal(await category(g,'playing_card').isDisabled(),true);
 await category(g,'spectral').click();
 await chooseCatalogCard(direct(g),'c_trance','#shop-direct-next');
 const spectral=(await record(g)).state.observed.shop.value.cardOffers.find(offer=>offer.catalogId==='c_trance');
 assert.equal(spectral.price.value,4);
 assert.equal(await g.locator(`[data-game-shop-kind="consumable"][data-game-shop-offer="${spectral.offerId}"]`).count(),1);
 await compare(g,spectral.offerId,'limited');
 const beforeGhost=(await record(g)).state;
 const afterGhost=await purchaseConsumable(g,spectral,false);
 assert.equal(afterGhost.observed.money.value,beforeGhost.observed.money.value-4);
 assert.deepEqual(afterGhost.observed.jokerContext.value.consumables.value.map(card=>card.catalogId),['c_hex','c_trance']);
 console.log('PASS Ghost Deck exposes Spectrals, compares them and stores a purchased consumable');
 await ghost.context.close();
 assert.deepEqual(pageErrors,[]);
}finally{
 await browser?.close();
 server?.kill();
}

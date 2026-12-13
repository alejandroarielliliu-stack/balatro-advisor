import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {blindRequirement} from '../dist/src/catalog/blinds.js';
import {createNewRun} from '../dist/src/run/start.js';
import {applyRunProgress} from '../dist/src/run/progress.js';
import {freshJokerInstance} from '../dist/src/rules/shop.js';
import {logicalBounds} from './ui-logical-bounds.mjs';

// Synthetic browser/recording checks, not a game observation or a physical phone test.
const port='4232',origin=process.env.GAME_SHOP_ORIGIN??`http://127.0.0.1:${port}/`;
const key='balatro-advisor.confirmed.v1',dir='docs/evidencia/game-shop';
await mkdir(dir,{recursive:true});
const report={date:new Date().toISOString(),origin,gameObservation:false,physicalAndroid:false,cases:[],pageErrors:[]};
const pass=id=>{report.cases.push({id,status:'passed'});console.log('PASS',id);};
const generated=createNewRun({runId:'game-shop-fixture',updatedAt:'2026-11-08T05:00:00Z',deckId:'red',profileConfirmed:true});
assert.equal(generated.ok,true);
const known=value=>({status:'known',source:'manual',value});
const progress=(state,command)=>{const changed=applyRunProgress(state,command,{expectedRevision:state.revision,updatedAt:'2026-11-08T05:01:00Z',inventory:{unchanged:true}});assert.equal(changed.ok,true,JSON.stringify(changed.errors));return changed.value.state;};
const shopFixture=(beforeUnknownBoss=false)=>{
 let state=progress(progress(structuredClone(generated.value),{type:'enter_round'}),{type:'record_cashout',amount:21,jokerUpdates:[]});
 if(beforeUnknownBoss){
  state=progress(state,{type:'leave_shop'});
  state=progress(state,{type:'enter_round'});
  state=progress(state,{type:'record_cashout',amount:0,jokerUpdates:[]});
  assert.equal(state.observed.nextBlind.value.kind,'boss');
  assert.equal(state.observed.nextBlind.value.bossId.status,'unknown');
 }
 return JSON.stringify({schemaVersion:'confirmed-2',initialState:state,state,history:[]});
};
const survivalShopFixture=(rank,extraChips,ownedId)=>{
 const saved=JSON.parse(shopFixture());
 for(const state of [saved.state,saved.initialState]){
  const nextBlind=state.observed.nextBlind.value;
  const requirement=blindRequirement(nextBlind.ante,nextBlind.kind,nextBlind.bossId.value,state.observed.deckId.value);
  assert.ok(requirement.ok);
  nextBlind.target=known(requirement.target);
  nextBlind.reward=known(requirement.reward);
  state.observed.deck=known({cards:[{instanceId:'scoring-card',rank,suit:'S',enhancement:'none',seal:'none',edition:'base',extraChips}]});
  if(ownedId)state.observed.jokers=known([freshJokerInstance(ownedId,'owned','base',state)]);
  state.observed.shop=known({shopId:'compared-offers',cardOffers:[],ignoredOtherOffers:[]});
  // These controlled scoring fixtures have an observed empty consumable tray.
  state.observed.jokerContext.value.consumables=known([]);
 }
 return JSON.stringify(saved);
};
const extraHandShopFixture=()=>{
 const saved=JSON.parse(shopFixture()),next=blindRequirement(5,'big','none','red');
 assert.ok(next.ok);
 for(const state of [saved.state,saved.initialState]){
  state.phaseData.origin=known({ante:5,kind:'small'});
  state.observed.lastCleared=known({ante:5,kind:'small'});
  state.observed.nextBlind=known({ante:5,kind:'big',bossId:known('none'),target:known(next.target),reward:known(next.reward)});
  state.observed.deck=known({cards:Array.from({length:25},(_,index)=>({
   instanceId:'copied-king-'+index,rank:'K',suit:'S',enhancement:'none',seal:'none',edition:'base',extraChips:5
  }))});
  state.observed.shop=known({shopId:'extra-hand',cardOffers:[],ignoredOtherOffers:[]});
  // These controlled scoring fixtures have an observed empty consumable tray.
  state.observed.jokerContext.value.consumables=known([]);
 }
 return JSON.stringify(saved);
};
const server=process.env.GAME_SHOP_ORIGIN?null:spawn(process.execPath,['dist/src/server.js'],{env:{...process.env,PORT:port},stdio:'pipe',windowsHide:true});
let browser,lastPage;
try{
 if(server)await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Game shop server timeout')),15000);server.stdout.on('data',chunk=>{if(String(chunk).includes('Balatro Advisor local')){clearTimeout(timer);resolve();}});server.on('error',reject);server.on('exit',()=>reject(Error('Game shop server stopped')));});
 browser=await chromium.launch({channel:'chrome',headless:true});
 const session=async(viewport={width:1280,height:600},saved=null,reducedMotion='reduce',touch=true)=>{
  const context=await browser.newContext({viewport,reducedMotion,hasTouch:touch,isMobile:touch});
  await context.addInitScript(({key,saved})=>{
   if(saved&&localStorage.getItem(key)===null)localStorage.setItem(key,saved);
   window.__gameShopFail=false;
   const write=Storage.prototype.setItem;
   Storage.prototype.setItem=function(k,v){if(k===key&&window.__gameShopFail)throw new DOMException('Synthetic game shop quota failure','QuotaExceededError');return write.call(this,k,v);};
  },{key,saved});
  const page=await context.newPage();lastPage=page;page.on('pageerror',error=>report.pageErrors.push(error.message));await page.goto(origin);
  await page.waitForFunction(()=>location.hash==='#menu'&&document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
  return {context,page};
 };
 const raw=page=>page.evaluate(k=>localStorage.getItem(k),key),record=async page=>JSON.parse(await raw(page));
 const activeEditor=page=>page.locator('#shop-joker-detail:visible,#game-shop-editor:visible');
 const closeInline=async page=>{await page.keyboard.press('Escape');await page.locator('#shop-joker-detail').waitFor({state:'hidden'});};
 const descriptionLayout=page=>page.locator('#shop-joker-detail .shop-joker-description').evaluate(description=>{
  const info=description.closest('.shop-joker-info'),style=getComputedStyle(description),range=document.createRange();range.selectNodeContents(description);
  const scale=description.getBoundingClientRect().height/description.offsetHeight;
  return {whiteHeight:description.clientHeight,infoHeight:info.offsetHeight,textHeight:range.getBoundingClientRect().height/scale,padding:parseFloat(style.paddingTop)+parseFloat(style.paddingBottom),lineHeight:parseFloat(style.lineHeight),scrollHeight:description.scrollHeight};
 });
 const compactDescription=layout=>{assert.ok(layout.scrollHeight<=layout.whiteHeight+1,'Description content fits without clipping or scroll');assert.ok(layout.whiteHeight-layout.textHeight-layout.padding<=layout.lineHeight+2,'The white description box has no excess blank filler');};

 const openDirectJokers=async page=>{
  const category=page.locator('#shop-direct-picker [data-collection-category="joker"]');
  await category.click();
  await page.locator('#shop-joker-picker').waitFor({state:'visible'});
 };
 const selectJoker=async(page,catalogId)=>{
  if(await page.locator('#shop-direct-picker[open]').count())await openDirectJokers(page);
  await page.locator('#shop-joker-picker').waitFor({state:'visible'});
  await page.locator('#shop-joker-search').fill(catalogId);
  await page.locator(`[data-shop-joker="${catalogId}"]`).click();
  await page.locator('#shop-joker-picker').waitFor({state:'hidden'});
  assert.equal(await page.locator('#shop-joker-detail:visible').count(),0,'Selecting a Joker adds its base offer without opening a detail');
 };
 const catalogChoice=async(page,catalogId)=>{
  const picker=page.locator('#shop-catalog-picker');await picker.waitFor({state:'visible'});
  assert.equal(await picker.locator('select,#game-shop-save').count(),0,'Shelf selectors use the collection instead of a save form');
  const pages=Number(await picker.locator('.collection-panel').getAttribute('data-collection-pages'));
  const choice=picker.locator(`[data-collection-item="${catalogId}"]`);
  for(let seen=1;seen<pages&&await choice.count()===0;seen++)await picker.locator('#shop-catalog-next').click();
  await choice.locator('.collection-art[data-art-status="loaded"]').waitFor();
  return choice;
 };
 const modifier=async(page,kind,change)=>{
  await page.locator('#shop-joker-'+kind).click();
  if(kind==='counters'){
   await change();await page.locator('#shop-joker-apply-modifier').click();
   await page.locator('#shop-joker-apply-modifier').waitFor({state:'hidden'});
  }else{
   const picker=page.locator('#shop-joker-modifier-picker');await picker.waitFor({state:'visible'});
   await picker.locator(`[data-shop-${kind==='edition'?'edition':'sticker'}="${change}"]`).click();
   await picker.waitFor({state:'hidden'});
  }
  await page.locator('#shop-joker-detail').waitFor({state:'visible'});
 };
 const shopReady=async page=>{await page.waitForFunction(()=>document.body.dataset.view==='blind'&&document.querySelector('#blind-screen')?.dataset.mode==='shop');await page.locator('#game-shop').waitFor({state:'visible'});};
 const shopAdviceReady=async page=>page.locator('#game-shop[aria-busy="false"]').waitFor({state:'visible'});
 const preferredOffer=async(page,id)=>page.locator(`[data-game-shop-offer="${id}"][data-offer-preference="compared"]`).waitFor({state:'visible'});
 const start=async page=>{await page.locator('#menu-play').click();await page.locator('#setup-deck-dots input[value="red"]').check();await page.locator('#setup-play').click();await page.waitForFunction(()=>document.body.dataset.view==='blind');};
 const continueRun=async page=>{await page.locator('#menu-play').click();await page.locator('#setup-tab-continue').click();await page.locator('#setup-play').click();await shopReady(page);};
 const enterCashout=async page=>{await page.locator('#blind-select-small').click();await page.locator('#round-cashout').waitFor({state:'visible'});};
 const shellBounds=page=>page.locator('.blind-sidebar,.blind-joker-tray,.blind-consumable-tray,#blind-deck').evaluateAll(elements=>elements.map(element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}));
 const advisorBounds=async page=>{
  for(const selector of ['.blind-advisor','.blind-advisor-avatar','.blind-speech'])assert.equal(await page.locator(selector).isVisible(),true,'Advisor remains visible: '+selector);
  assert.equal(await page.locator('.game-shop-sign,.blind-round-score,.blind-last-hand').count(),0,'The static advisor is not replaced by a shop sign or scoring HUD');
  return page.locator('.blind-advisor,.blind-advisor-avatar,.blind-speech').evaluateAll(logicalBounds);
 };
 const observe=async(page,kind,catalogId,price)=>{
  const before=(await record(page)).state.observed.shop,existing=new Set(before.status==='known'?(kind==='joker'?before.value.cardOffers:kind==='voucher'?before.value.voucherOffers??[]:before.value.packOffers??[]).map(offer=>offer.offerId):[]);
  await page.locator(`[data-game-shop-kind="${kind}"][data-game-shop-empty="true"]`).first().click();
  if(kind==='joker')await selectJoker(page,catalogId);
  else {await (await catalogChoice(page,catalogId)).click();await page.locator('#shop-catalog-picker').waitFor({state:'hidden'});}
  const shop=(await record(page)).state.observed.shop.value,list=kind==='joker'?shop.cardOffers:kind==='voucher'?shop.voucherOffers:shop.packOffers;
  const offer=list.find(offer=>offer.catalogId===catalogId&&!existing.has(offer.offerId));assert.ok(offer,'Observed '+kind+' is stored in the real shop snapshot');
  assert.equal(offer.price.value,price,'Saved price matches the calculated quote');
  if(kind==='joker'){assert.equal(offer.edition.value,'base');assert.deepEqual(offer.stickers.value,[]);}
  return offer.offerId;
 };
 const openOffer=async(page,id)=>{await page.locator(`[data-game-shop-offer="${id}"]`).click();await activeEditor(page).waitFor({state:'visible'});};
 const beginPurchase=async(page,id)=>{await openOffer(page,id);await activeEditor(page).locator('#game-shop-buy').click();await page.locator('#confirmation').waitFor({state:'visible'});};
 const confirmPurchase=async page=>{await page.locator('#performed').check();await page.locator('#dialog-accept').click();await page.locator('#confirmation').waitFor({state:'hidden'});};
 const buyJoker=async(page,id)=>{
  await openOffer(page,id);await activeEditor(page).locator('#game-shop-buy').click();
  await activeEditor(page).waitFor({state:'hidden'});
  assert.equal(await page.locator('#confirmation').isVisible(),false,'The Joker is bought directly from the offer');
 };
 const geometry=async(page,viewport)=>{
  assert.equal(await page.locator('.game-shop-links,#game-shop-details,#game-shop-plan-list,#game-shop-add-consumable,#game-shop-plan,#game-shop-advice-detail,.blind-shop-tools').count(),0,'Bottom shop links and speech-bubble shop tool buttons are removed');
  for(const selector of ['#game-shop-next','#game-shop-reroll','[data-game-shop-kind="joker"]','[data-game-shop-kind="voucher"]','[data-game-shop-kind="pack"]','#blind-run-info','#blind-deck']){
   const bounds=await page.locator(selector).first().boundingBox();assert.ok(bounds&&bounds.x>=-1&&bounds.y>=-1&&bounds.x+bounds.width<=viewport.width+1&&bounds.y+bounds.height<=viewport.height+1,selector+' clipped '+JSON.stringify({viewport,bounds}));
  }
  const height=await page.locator('#app-viewport').evaluate(element=>element.clientHeight),[sidebar,panel]=await page.locator('.blind-sidebar,#game-shop').evaluateAll(logicalBounds);
  assert.ok(Math.abs(sidebar.top)<=1&&Math.abs(sidebar.bottom-height)<=1,'Shop keeps the sidebar at both viewport edges');assert.ok(Math.abs(panel.bottom-height)<=2,'Shop panel continues to the viewport bottom');
  for(const selector of ['.blind-sidebar','#game-shop']){
   const color=await page.locator(selector).evaluate(element=>getComputedStyle(element).borderLeftColor),channels=color.match(/[\d.]+/g)?.map(Number)??[];
   assert.ok(channels[0]>channels[1]*1.2&&channels[0]>channels[2]*1.2,selector+' has the requested red edge: '+color);
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 };

 const desktop={width:1920,height:1200};
 const main=await session(desktop,null,'reduce',false),p=main.page;await start(p);
 await p.locator('.blind-stage[data-layout="desktop"]').waitFor();
 const referenceBox=async(selector,x,y,width,height)=>{
  const box=await p.locator(selector).boundingBox();
  for(const [key,expected] of Object.entries({x,y,width,height})){
   assert.ok(box&&Math.abs(box[key]-expected)<=4,selector+' '+key+' in the desktop reference: expected '+expected+', got '+box?.[key]);
  }
 };
 await referenceBox('.blind-joker-tray',505,100,876,228);
 await referenceBox('.blind-card-small',520,362,326,838);
 const initialAdvisor=await advisorBounds(p);await enterCashout(p);assert.deepEqual(await advisorBounds(p),initialAdvisor,'Selecting a blind does not move or replace the advisor');
 const beforeCashout=await record(p),stationary=await shellBounds(p);await p.locator('#round-cashout-hands').fill('0');await p.locator('#round-cashout-submit').click();await shopReady(p);
 const entered=await record(p);assert.equal(entered.state.phase,'shop');assert.equal(entered.state.observed.money.value,7);assert.equal(entered.state.revision,beforeCashout.state.revision+1);assert.equal(entered.history.length,beforeCashout.history.length+1);assert.equal(entered.history.at(-1).progress.command.type,'record_cashout');
 assert.deepEqual(await shellBounds(p),stationary,'Opening the shop retains sidebar, tray and deck positions');assert.equal(await p.locator('#round-cashout').isVisible(),false);assert.equal(await p.locator('#game-shop').evaluate(element=>getComputedStyle(element).animationName),'none','Reduced motion opens the shop without the rise animation');
 assert.deepEqual(await advisorBounds(p),initialAdvisor,'The advisor keeps the same position and dimensions in selection, cashout and shop');
 const initialShop=entered.state.observed.shop;
 if(initialShop.status==='known'){assert.equal(initialShop.value.cardOffers.length,0);assert.equal((initialShop.value.voucherOffers??[]).length,0);assert.equal((initialShop.value.packOffers??[]).length,0);}
 assert.equal(await p.locator('[data-game-shop-empty="false"]').count(),0,'The reference screenshot does not become invented shop offers');
 assert.ok(await p.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').count()>=2);assert.ok(await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').count()>=1);assert.ok(await p.locator('[data-game-shop-kind="pack"][data-game-shop-empty="true"]').count()>=2);
 assert.equal(await p.locator('#game-shop').getAttribute('aria-label'),'Tienda');await geometry(p,desktop);
 await referenceBox('#game-shop',536,414,1032,786);
 await referenceBox('.game-shop-card-well',827,437,716,300);
 await referenceBox('.game-shop-pack-well',1071,789,456,314);
 await p.screenshot({path:dir+'/desktop-empty.png'});
 pass('cashout-opens-empty-shop-on-same-table-with-one-payment-and-red-edges');

 const beforeBrowse=await raw(p);await p.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();
 const directMenu=p.locator('#shop-direct-picker');
 await directMenu.waitFor({state:'visible'});
 assert.deepEqual(await directMenu.locator('[data-collection-category]').evaluateAll(items=>items.map(item=>item.dataset.collectionCategory)),['joker','tarot','planet','playing_card']);
 assert.equal(await directMenu.locator('[data-collection-category="playing_card"]').isDisabled(),true);
 assert.equal(await raw(p),beforeBrowse);
 await openDirectJokers(p);
 await p.locator('[data-shop-joker]').first().waitFor({state:'visible'});
 assert.equal(await p.locator('[data-shop-joker]').count(),15,'Collection-style gallery has fifteen Jokers per page');
 await p.locator('[data-shop-joker]').first().hover();
 assert.equal(await p.locator('[data-shop-joker]').first().evaluate(element=>getComputedStyle(element).backgroundColor),'rgba(0, 0, 0, 0)','Hovering a gallery Joker paints no background box behind the sprite');
 await p.screenshot({path:dir+'/joker-gallery-desktop.png'});
 assert.match(await p.locator('#shop-joker-page').innerText(),/1\s*\/\s*10/);
 await p.locator('#shop-joker-next').click();assert.match(await p.locator('#shop-joker-page').innerText(),/2\s*\/\s*10/);
 await p.locator('#shop-joker-prev').click();assert.match(await p.locator('#shop-joker-page').innerText(),/1\s*\/\s*10/);
 await p.locator('#shop-joker-next').click();
 const rarityFilters=p.getByRole('group',{name:'Rareza de los comodines'});
 for(const [rarity,name,pages,count] of [[1,'Común',5,15],[2,'Inusual',5,15],[3,'Raro',2,15],[4,'Legendario',1,5]]){
  const filter=rarityFilters.getByRole('button',{name,exact:true});await filter.click();
  assert.equal(await filter.getAttribute('aria-pressed'),'true');
  assert.match(await p.locator('#shop-joker-page').innerText(),new RegExp(`1\\s*\\/\\s*${pages}$`));
  assert.equal(await p.locator(`[data-shop-joker][data-rarity="${rarity}"]`).count(),count);
  assert.equal(await p.locator('[data-shop-joker]').count(),count);
 }
 await p.locator('#shop-joker-search').fill('Cánio');
 assert.equal(await p.locator('[data-shop-joker]').count(),1);
 assert.match(await p.locator('[data-shop-joker]').getAttribute('aria-label'),/Canio/i);
 await p.locator('#shop-joker-search').fill('se destruye una carta de figura');
 assert.equal(await p.locator('[data-shop-joker]').count(),1);
 assert.match(await p.locator('[data-shop-joker]').getAttribute('aria-label'),/Canio/i);
 await p.locator('#shop-joker-search').fill('Cánio');
 await rarityFilters.getByRole('button',{name:'Raro',exact:true}).click();
 assert.equal(await p.locator('[data-shop-joker]').count(),0,'Text search remains applied after switching rarity');
 await rarityFilters.getByRole('button',{name:'Todos',exact:true}).click();
 assert.equal(await p.locator('[data-shop-joker]').count(),1);
 await p.locator('#shop-joker-search').clear();
 assert.match(await p.locator('#shop-joker-page').innerText(),/1\s*\/\s*10/);
 assert.equal(await raw(p),beforeBrowse,'Searching, filtering and paging the gallery do not write');
 await p.locator('#shop-joker-picker #game-shop-close').click();await p.locator('#shop-joker-picker').waitFor({state:'hidden'});
 assert.equal(await raw(p),beforeBrowse,'Closing the gallery does not write');
 const jokerId=await observe(p,'joker','joker',2),baseRecord=await record(p);
 assert.equal(baseRecord.state.observed.shop.value.cardOffers.length,1,'Selecting once inserts exactly one base Joker');
 assert.equal(baseRecord.state.observed.money.value,7);assert.equal(baseRecord.state.observed.jokers.value.length,0);
 const offerTile=p.locator(`[data-game-shop-offer="${jokerId}"]`),beforeInspect=await raw(p),shellBeforeInspect=await shellBounds(p);
 await p.locator('#game-shop-next').focus();await p.mouse.move(1900,30);await offerTile.hover();
 assert.equal(await offerTile.evaluate(element=>getComputedStyle(element).backgroundColor),'rgba(0, 0, 0, 0)','Hovering a shelf Joker paints no background box');
 await p.locator('.shop-joker-info:visible').waitFor();
 assert.match(await p.locator('.shop-joker-info:visible').innerText(),/\+4\s+(?:mult|multi)/i,'Hover describes the actual shelf Joker');
 assert.equal(await p.locator('#game-shop-buy:visible,.shop-joker-tools:visible').count(),0,'Hover only describes the card');
 assert.equal(await raw(p),beforeInspect,'Hover never changes the recorded run');
 await p.mouse.move(1900,30);await p.locator('.shop-joker-info:visible').waitFor({state:'hidden'});
 await offerTile.focus();await p.locator('.shop-joker-info:visible').waitFor();assert.equal(await raw(p),beforeInspect,'Keyboard focus describes the offer without writing');
 await p.locator('#game-shop-next').focus();await p.locator('.shop-joker-info:visible').waitFor({state:'hidden'});
 const resting=await offerTile.locator('.game-shop-offer-art').boundingBox();await openOffer(p,jokerId);
 const raised=await offerTile.locator('.game-shop-offer-art').boundingBox(),buyBox=await p.locator('#game-shop-buy').boundingBox();
 assert.ok(resting&&raised&&raised.y<resting.y-5,'Click raises the actual Joker in its shelf');
 assert.ok(Math.abs((raised.x+raised.width/2)-(resting.x+resting.width/2))<5,'The raised Joker remains in its own shelf slot');
 assert.ok(buyBox&&buyBox.y>=raised.y+raised.height-2,'Buy appears below the raised Joker');
 assert.equal(await p.locator('#shop-joker-detail .shop-joker-slot').count(),3,'Every Joker shows three effect controls');
 assert.equal(await p.locator('#shop-joker-counters').isDisabled(),true,'A static Joker keeps its values control disabled');
 assert.equal(await p.locator('#shop-joker-detail #game-shop-save,#shop-joker-detail #shop-joker-back,#shop-joker-detail #game-shop-close').count(),0,'The old Añadir, Comodines and redundant tiny close actions are removed');
 assert.equal(await p.locator('#shop-joker-picker').count(),0,'Shelf selection is inline rather than the gallery dialog');
 assert.deepEqual(await shellBounds(p),shellBeforeInspect,'Selecting a card leaves sidebar and trays fixed');
 assert.equal(await raw(p),beforeInspect,'Opening shelf controls does not spend or write');
 await p.screenshot({path:dir+'/joker-selected-desktop.png'});
 await closeInline(p);await p.locator('#shop-joker-detail').waitFor({state:'hidden'});
 assert.equal(await raw(p),beforeInspect);
 pass('gallery-adds-base-joker-and-shelf-hover-selection-raises-actual-card-without-purchase');
 const voucherId=await observe(p,'voucher','v_seed_money',10),packId=await observe(p,'pack','buffoon-normal',4);
 for(const id of [voucherId,packId]){
  const hovered=p.locator(`[data-game-shop-offer="${id}"]`);
  await hovered.hover();
  assert.equal(await hovered.evaluate(element=>getComputedStyle(element).backgroundColor),'rgba(0, 0, 0, 0)','Hovering a voucher or pack paints no background box');
 }
 await p.mouse.move(1900,30);
 const shelf=await record(p),shopId=shelf.state.observed.shop.value.shopId;assert.equal(shelf.state.observed.money.value,7,'Transcribing three offers spends nothing');assert.equal(shelf.state.observed.jokers.value.length,0);assert.equal(shelf.state.observed.shop.value.cardOffers[0].price.value,2);assert.equal(shelf.state.observed.shop.value.voucherOffers[0].price.value,10);assert.equal(shelf.state.observed.shop.value.packOffers[0].price.value,4);await p.screenshot({path:dir+'/desktop-observed.png'});
 pass('joker-voucher-and-pack-share-real-shop-snapshot-without-acquisition');
 const secondPack=await observe(p,'pack','celestial-jumbo',6);
 const bothPacks=await raw(p);
 await openOffer(p,secondPack);assert.equal(await activeEditor(p).locator('#game-shop-price').innerText(),'$6');
 await p.locator('#game-shop-change').click();await p.locator('#shop-catalog-picker').waitFor({state:'visible'});
 assert.equal(await p.locator('[data-collection-item="celestial-jumbo"]').getAttribute('aria-current'),'true');
 await p.keyboard.press('Escape');await activeEditor(p).waitFor({state:'visible'});assert.equal(await raw(p),bothPacks,'Cancel returns to the original offer without writing');
 await p.locator('#game-shop-change').click();const replacement=await catalogChoice(p,'spectral-mega');
 await p.evaluate(()=>window.__gameShopFail=true);await replacement.click();
 assert.equal(await raw(p),bothPacks);assert.equal(await p.locator('#shop-catalog-picker').isVisible(),true);
 assert.match(await p.locator('#shop-catalog-picker [role="alert"]').innerText(),/guardar|almacen|quota|copia/i);
 await p.evaluate(()=>window.__gameShopFail=false);await replacement.press('Enter');await p.locator('#shop-catalog-picker').waitFor({state:'hidden'});
 const replacedPack=(await record(p)).state.observed.shop.value.packOffers;
 assert.deepEqual(replacedPack.map(offer=>[offer.offerId,offer.catalogId,offer.price.value]),[[packId,'buffoon-normal',4],[secondPack,'spectral-mega',8]]);
 assert.equal((await record(p)).state.observed.money.value,7);
 await p.waitForFunction(id=>document.activeElement?.dataset.gameShopOffer===id,secondPack);
 await openOffer(p,secondPack);await p.locator('#game-shop-remove').click();await activeEditor(p).waitFor({state:'hidden'});
 assert.deepEqual((await record(p)).state.observed.shop.value.packOffers.map(item=>item.offerId),[packId]);
 pass('collection-pack-edit-retains-the-second-offer-and-correct-price-without-acquisition');
 await openOffer(p,jokerId);await modifier(p,'stickers','unknown');await closeInline(p);await p.locator('#shop-joker-detail').waitFor({state:'hidden'});assert.equal((await record(p)).state.observed.shop.value.cardOffers[0].stickers.status,'unknown');
 await openOffer(p,jokerId);await modifier(p,'stickers','unknown');await closeInline(p);await p.locator('#shop-joker-detail').waitFor({state:'hidden'});assert.deepEqual((await record(p)).state.observed.shop.value.cardOffers[0].stickers.value,[]);assert.equal((await record(p)).state.observed.shop.value.packOffers[0].offerId,packId);

 const purchaseBefore=await record(p);await openOffer(p,jokerId);assert.deepEqual(await record(p),purchaseBefore,'Selecting a Joker only reveals its actions');
 await p.evaluate(()=>window.__gameShopFail=true);
 await activeEditor(p).locator('#game-shop-buy').click();
 assert.match(await p.locator('#game-shop-editor-error').innerText(),/guardar|almacen|espacio|fall/i);
 assert.deepEqual(await record(p),purchaseBefore,'A failed write keeps the Joker, balance and history intact');
 assert.equal(await p.locator('#confirmation').isVisible(),false);
 await p.evaluate(()=>window.__gameShopFail=false);await closeInline(p);
 await buyJoker(p,jokerId);await shopReady(p);const bought=await record(p);assert.equal(bought.state.observed.money.value,5);assert.equal(bought.state.observed.jokers.value.length,1);assert.equal(bought.state.observed.jokers.value[0].catalogId,'joker');assert.equal(bought.state.observed.shop.value.cardOffers.length,0);assert.equal(bought.history.at(-1).action.type,'buy');assert.equal(bought.history.length,purchaseBefore.history.length+1);
 pass('one-click-records-one-joker-purchase-without-action-dialog');

 const beforeFailure=await raw(p);await p.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();
 await openDirectJokers(p);
 await p.locator('#shop-joker-search').fill('green_joker');await p.evaluate(()=>window.__gameShopFail=true);
 await p.locator('[data-shop-joker="green_joker"]').click();assert.equal(await raw(p),beforeFailure);
 assert.equal(await p.locator('#shop-joker-picker').isVisible(),true,'Failed immediate save keeps the gallery available');
 assert.match(await p.locator('#shop-joker-picker').innerText(),/guardar|almacen|espacio|fall/i);
 await p.evaluate(()=>window.__gameShopFail=false);await selectJoker(p,'green_joker');
 const retried=(await record(p)).state.observed.shop.value.cardOffers;
 assert.equal(retried.length,1,'Retry creates just one offer');assert.equal(retried[0].catalogId,'green_joker');
 pass('immediate-gallery-save-failure-keeps-record-and-allows-one-retry');

 const beforeReroll=await raw(p),rerollRecord=await record(p),renew=p.locator('#game-shop-reroll');
 assert.equal(await renew.locator('b').innerText(),'$5');
 await renew.click();await p.locator('#confirmation').waitFor({state:'visible'});
 assert.match(await p.locator('#dialog-title').innerText(),/renovaci/i);
 assert.match(await p.locator('#confirmation').innerText(),/Coste \$5 · saldo \$5 → \$0/);
 assert.equal(await p.locator('#game-shop-reroll-money').isVisible(),false);
 await p.locator('#dialog-accept').click();assert.equal(await raw(p),beforeReroll);
 await p.locator('#dialog-cancel').click();assert.equal(await raw(p),beforeReroll);
 await renew.click();await p.locator('#game-shop-reroll-done').check();await p.locator('#dialog-accept').click();await p.locator('#confirmation').waitFor({state:'hidden'});
 const rerolled=await record(p);
 assert.equal(rerolled.state.observed.money.value,0,'A $5 renewal charges exactly the quoted amount');
 assert.equal(rerolled.history.at(-1).progress.command.type,'record_reroll');
 assert.equal(rerolled.state.observed.shop.value.shopId,shopId);
 assert.equal(rerolled.state.observed.shop.value.cardOffers.length,0,'Untranscribed new joker offers are not generated');
 assert.deepEqual(rerolled.state.observed.shop.value.voucherOffers,rerollRecord.state.observed.shop.value.voucherOffers);
 assert.deepEqual(rerolled.state.observed.shop.value.packOffers,rerollRecord.state.observed.shop.value.packOffers);
 assert.equal(await renew.locator('b').innerText(),'$6');
 const reloadRaw=await raw(p);await p.reload();await p.waitForFunction(()=>location.hash==='#menu');assert.equal(await raw(p),reloadRaw);await continueRun(p);assert.equal(await raw(p),reloadRaw,'Continuing a saved shop is read-only');assert.equal((await record(p)).state.observed.money.value,0);
 assert.equal(await renew.locator('b').innerText(),'$6');
 pass('reroll-calculates-price-and-balance-from-one-confirmation-and-persists-on-reload');

 const beforeNext=await record(p);await p.locator('#game-shop-next').click();await p.waitForFunction(()=>document.body.dataset.view==='blind'&&document.querySelector('#blind-screen')?.dataset.mode==='select');const next=await record(p);assert.equal(next.state.phase,'blind_select');assert.equal(next.state.observed.nextBlind.value.kind,'big');assert.equal(next.state.observed.money.value,0);assert.equal(next.state.revision,beforeNext.state.revision+1);assert.equal(next.history.at(-1).progress.command.type,'leave_shop');assert.equal(await p.locator('.blind-card').count(),3);assert.equal(await p.locator('#blind-select-big').isEnabled(),true);assert.equal(await p.locator('#game-shop').isVisible(),false);
 assert.equal(await p.locator('.blind-cards').evaluate(element=>getComputedStyle(element).animationName),'none','Reduced motion makes the next ciegas available without a rise');assert.equal(await p.locator('#game-shop').evaluate(element=>getComputedStyle(element).animationName),'none');
 pass('next-round-reuses-recorded-progression-without-repeating-payout');await main.context.close();

 const carry=await session(desktop,shopFixture(),'reduce',false),cv=carry.page;await continueRun(cv);
 assert.equal(await cv.locator('.game-shop-voucher-caption').innerText(),'ANTE 1 · VALE');
 const ante1Voucher=await observe(cv,'voucher','v_grabber',10);
 await cv.locator('#game-shop-next').click();await cv.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 const afterLeaveShop1=await record(cv);
 assert.equal(afterLeaveShop1.state.observed.shop.status,'unknown');
 assert.equal(afterLeaveShop1.state.anteVoucher.catalogId,'v_grabber');
 await cv.locator('#blind-select-big').click();await cv.locator('#round-cashout').waitFor({state:'visible'});
 await cv.locator('#round-cashout-hands').fill('0');await cv.locator('#round-cashout-submit').click();await shopReady(cv);
 const bigShop=await record(cv);
 assert.equal(bigShop.state.anteVoucher,undefined);
 assert.equal(bigShop.state.observed.shop.value.voucherOffers.length,1);
 assert.equal(bigShop.state.observed.shop.value.voucherOffers[0].catalogId,'v_grabber');
 assert.notEqual(bigShop.state.observed.shop.value.voucherOffers[0].offerId,ante1Voucher,'Carried-over voucher receives a fresh offerId');
 assert.equal(await cv.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="false"]').count(),1);
 assert.equal(await cv.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').count(),0);
 assert.equal(await cv.locator('.game-shop-voucher-caption').innerText(),'ANTE 1 · VALE');
 const carryReloadRaw=await raw(cv);await cv.reload();await cv.waitForFunction(()=>location.hash==='#menu');await continueRun(cv);
 assert.equal(await raw(cv),carryReloadRaw,'Reloading a carried-over voucher shop is read-only');
 assert.equal(await cv.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="false"]').count(),1);
 // Leaving without buying and clearing the Boss Blind KEEPS Ante 1's voucher in the post-Boss shop.
 await cv.locator('#game-shop-next').click();await cv.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 await cv.locator('#blind-select-boss').click();await cv.locator('#round-cashout').waitFor({state:'visible'});
 await cv.locator('#round-cashout-hands').fill('0');await cv.locator('#round-cashout-submit').click();await shopReady(cv);
 const bossShop=await record(cv);
 assert.equal(bossShop.state.anteVoucher,undefined);
 assert.equal(bossShop.state.observed.shop.status,'known','Post-Boss shop still carries Ante 1 unbought voucher');
 assert.equal(bossShop.state.observed.shop.value.voucherOffers[0].catalogId,'v_grabber');
 assert.equal(await cv.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="false"]').count(),1);
 assert.equal(await cv.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').count(),0);
 assert.equal(await cv.locator('.game-shop-voucher-caption').innerText(),'ANTE 1 · VALE');
 // Leaving the post-Boss shop and clearing Ante 2 Small Blind resets the voucher for Ante 2.
 await cv.locator('#game-shop-next').click();await cv.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 assert.equal((await record(cv)).state.anteVoucher,undefined);
 await cv.locator('#blind-select-small').click();await cv.locator('#round-cashout').waitFor({state:'visible'});
 await cv.locator('#round-cashout-hands').fill('0');await cv.locator('#round-cashout-submit').click();await shopReady(cv);
 const ante2Shop1=await record(cv);
 assert.equal(ante2Shop1.state.anteVoucher,undefined);
 assert.equal(ante2Shop1.state.observed.shop.status,'unknown','Ante 2 Small Blind shop resets the voucher for Ante 2');
 assert.equal(await cv.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').count(),1);
 assert.equal(await cv.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="false"]').count(),0);
 assert.equal(await cv.locator('.game-shop-voucher-caption').innerText(),'ANTE 2 · VALE');
 // An unbought voucher in Ante 2 Small shop persists into Ante 2 Big shop and can be redeemed directly.
 const ante2Voucher=await observe(cv,'voucher','v_wasteful',10);
 await cv.locator('#game-shop-next').click();await cv.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 await cv.locator('#blind-select-big').click();await cv.locator('#round-cashout').waitFor({state:'visible'});
 await cv.locator('#round-cashout-hands').fill('0');await cv.locator('#round-cashout-submit').click();await shopReady(cv);
 const ante2Shop2=await record(cv),carriedAnte2Id=ante2Shop2.state.observed.shop.value.voucherOffers[0].offerId;
 assert.equal(ante2Shop2.state.observed.shop.value.voucherOffers[0].catalogId,'v_wasteful');
 assert.notEqual(carriedAnte2Id,ante2Voucher);
 await beginPurchase(cv,carriedAnte2Id);await confirmPurchase(cv);await shopReady(cv);
 const redeemedCarried=await record(cv);
 assert.ok(redeemedCarried.state.observed.outOfScope.value.vouchers.includes('v_wasteful'));
 assert.equal(redeemedCarried.state.observed.resources.discardsPerRound.value,5);
 await carry.context.close();pass('unbought-voucher-persists-across-same-ante-shops-and-resets-on-next-ante');

 const prices=await session(desktop,shopFixture(),'reduce',false),rr=prices.page;await continueRun(rr);
 const rrPrice=rr.locator('#game-shop-reroll b');
 assert.equal(await rrPrice.innerText(),'$5');
 const surplus=await observe(rr,'voucher','v_reroll_surplus',10);
 await beginPurchase(rr,surplus);await confirmPurchase(rr);
 assert.equal(await rrPrice.innerText(),'$3');
 const chaos=await observe(rr,'joker','chaos',4);
 await buyJoker(rr,chaos);
 assert.equal(await rrPrice.innerText(),'$0');
 const initialBalance=(await record(rr)).state.observed.money.value;
 for(const [nextPrice,after] of [['$3',initialBalance],['$4',initialBalance-3]]){
  await rr.locator('#game-shop-reroll').click();
  await rr.locator('#game-shop-reroll-done').check();
  await rr.locator('#dialog-accept').click();await rr.locator('#confirmation').waitFor({state:'hidden'});
  assert.equal(await rrPrice.innerText(),nextPrice);
  assert.equal((await record(rr)).state.observed.money.value,after);
 }
 await prices.context.close();pass('reroll-surplus-and-chaos-change-the-calculated-price-and-only-paid-renewal-raises-it');

 const duplicates=await session(desktop,shopFixture(),'reduce',false),du=duplicates.page;await continueRun(du);
 const firstCopy=await observe(du,'joker','joker',2),secondCopy=await observe(du,'joker','joker',2);assert.notEqual(firstCopy,secondCopy);
 await openOffer(du,secondCopy);await modifier(du,'edition','foil');
 let duplicateOffers=(await record(du)).state.observed.shop.value.cardOffers;
 assert.equal(duplicateOffers.find(item=>item.offerId===firstCopy).edition.value,'base');assert.equal(duplicateOffers.find(item=>item.offerId===secondCopy).edition.value,'foil');
 assert.equal((await record(du)).state.observed.money.value,25,'Editing a duplicate offer spends nothing');
 await closeInline(du);await openOffer(du,secondCopy);await activeEditor(du).locator('#game-shop-remove').click();
 await du.locator('#shop-joker-detail').waitFor({state:'hidden'});duplicateOffers=(await record(du)).state.observed.shop.value.cardOffers;
 assert.deepEqual(duplicateOffers.map(item=>item.offerId),[firstCopy],'Removing a duplicate only removes its own shelf offer');
 await duplicates.context.close();pass('duplicate-base-jokers-edit-and-remove-by-independent-offer-id');

 const crowdedFixture=count=>{
  const saved=JSON.parse(shopFixture()),known=value=>({status:'known',source:'manual',value});
  const definitions=[['joker',2],['green_joker',4],['red_card',5],['golden_joker',6]];
  const cardOffers=definitions.slice(0,count).map(([catalogId,price],index)=>({
   offerId:'crowded-'+(index+1),catalogId,label:catalogId,kind:'joker',price:known(price),edition:known('base'),stickers:known([]),
   ...(catalogId==='red_card'?{counters:{mult:known(3)}}:catalogId==='green_joker'?{counters:{greenMult:known(0)}}:{})
  }));
  for(const state of [saved.state,saved.initialState])state.observed.shop=known({shopId:'crowded-imported-shop',cardOffers:structuredClone(cardOffers),ignoredOtherOffers:[],voucherOffers:[],packOffers:[]});
  return JSON.stringify(saved);
 };
 const triple=await session(desktop,crowdedFixture(3),'reduce',false),tr=triple.page;await continueRun(tr);
 const tripleRaw=await raw(tr);await openOffer(tr,'crowded-1');const shortDescription=await descriptionLayout(tr);compactDescription(shortDescription);await closeInline(tr);
 await openOffer(tr,'crowded-3');const longDescription=await descriptionLayout(tr);compactDescription(longDescription);
 assert.ok(longDescription.whiteHeight>shortDescription.whiteHeight+16,'A longer Joker description grows its white box to fit the text');
 assert.ok(longDescription.infoHeight>shortDescription.infoHeight+16,'The surrounding info card shrinks or grows with its description');
 await tr.locator('#shop-joker-counters').click();
 assert.equal(await tr.locator('[data-counter="mult"]').inputValue(),'3','The third imported offer retains its observed counter');
 const stageBox=await tr.locator('.blind-stage').boundingBox();assert.ok(stageBox);
 for(const selector of ['.shop-joker-modifier','[data-counter="mult"]','#shop-joker-apply-modifier']){
  const bounds=await tr.locator(selector).boundingBox();
  assert.ok(bounds&&bounds.x>=stageBox.x-1&&bounds.y>=stageBox.y-1&&bounds.x+bounds.width<=stageBox.x+stageBox.width+1&&bounds.y+bounds.height<=stageBox.y+stageBox.height+1,'Third offer '+selector+' fits inside the desktop stage '+JSON.stringify({stageBox,bounds}));
 }
 await tr.screenshot({path:dir+'/joker-third-offer-desktop.png'});
 await tr.locator('.shop-joker-cancel-modifier').click();await closeInline(tr);assert.equal(await raw(tr),tripleRaw,'Inspecting the third imported offer does not write');await triple.context.close();
 const crowded=await session(desktop,crowdedFixture(4),'reduce',false),cr=crowded.page;await continueRun(cr);
 assert.equal(await cr.locator('.game-shop-joker').count(),4);
 const shelfScroll=await cr.locator('.game-shop-card-well').evaluate(element=>({overflowX:getComputedStyle(element).overflowX,scrollWidth:element.scrollWidth,clientWidth:element.clientWidth}));
 assert.equal(shelfScroll.overflowX,'auto','Four wrapped imported Jokers keep the shelf horizontally scrollable');
 assert.ok(shelfScroll.scrollWidth>shelfScroll.clientWidth,'Additional imported offers remain reachable through the shelf scroll area');
 await crowded.context.close();pass('third-imported-joker-modifiers-fit-desktop-and-extra-wrapped-offers-scroll');

 // One 100-chip ace cannot clear 450. Joker adds +4 Mult to reach 500;
 // Golden Joker only adds income after a win.
 const compared=await session(undefined,survivalShopFixture('A',84)),q=compared.page;await continueRun(q);
 const plain=await observe(q,'joker','joker',2);await observe(q,'joker','golden_joker',6);
 const tile=q.locator(`[data-game-shop-offer="${plain}"]`);
 await preferredOffer(q,plain);
 await shopAdviceReady(q);
 assert.equal(await q.locator('[data-offer-preference]').count(),1);
 assert.equal(await tile.evaluate(el=>getComputedStyle(el).outlineWidth),'3px','Recommended Joker displays a crisp 3px green frame');
 assert.equal(await q.locator('#game-shop [data-advised-action]').count(),0,'The suggested Joker gets the only green recommendation in the shop');
 assert.equal(await tile.locator('.game-shop-preferred-mark').count(),0,'The green recommendation has no check mark');
 await observe(q,'pack','buffoon-normal',4);
 await preferredOffer(q,plain);
 await shopAdviceReady(q);
 assert.equal(await q.locator('[data-offer-preference="compared"]').count(),1,'An unopened pack does not narrow the Joker comparison');
 assert.equal(await q.locator('[data-game-shop-kind="pack"][data-offer-preference]').count(),0);
 const beforeReason=await raw(q);await openOffer(q,plain);assert.match(await activeEditor(q).innerText(),/\+4\s+(?:mult|multi)/i,'The card detail shows the catalog effect');
 assert.equal(await raw(q),beforeReason);await modifier(q,'edition','unknown');await closeInline(q);await q.locator('#shop-joker-detail').waitFor({state:'hidden'});
 await shopAdviceReady(q);
 assert.equal(await q.locator('[data-offer-preference]').count(),0,'An unknown edition removes the price comparison');
 pass('automatic-shop-mark-prefers-survival-over-income-and-needs-known-price-data');await compared.context.close();

 // Real post-cashout shop with unknown consumables (—/2) clears ignoredOtherOffers once all 5 slots are filled:
 const fullNatural=await session(desktop,null,'reduce',false),fn=fullNatural.page;
 await start(fn);await enterCashout(fn);
 await fn.locator('#round-cashout-hands').fill('3');await fn.locator('#round-cashout-submit').click();await shopReady(fn);
 await observe(fn,'joker','blueprint',10);
 await observe(fn,'joker','blueprint',10);
 await observe(fn,'voucher','v_reroll_surplus',10);
 await observe(fn,'pack','arcana-normal',4);
 await observe(fn,'pack','celestial-normal',4);
 assert.deepEqual((await record(fn)).state.observed.shop.value.ignoredOtherOffers,[],'Filling all visible shelves marks the shop offers complete');
 await shopAdviceReady(fn);
 assert.notEqual(await fn.locator('.blind-speech strong').innerText(),'Completa las ofertas','A full shop never asks to complete offers');
 assert.equal(await fn.locator('.blind-speech strong').innerText(),'Ahorra');
 assert.equal(await fn.locator('#game-shop-next').getAttribute('data-advised-action'),'');
 await fullNatural.context.close();
 pass('natural-full-shop-clears-pending-offers-and-advises-without-false-prompt');

 // 25 suited kings score 3,760 per five-card hand. Four hands cannot clear
 // 16,500; a fifth hand from Grabber can. Golden Joker cannot add points.
 const voucherComparison=await session(undefined,extraHandShopFixture()),vc=voucherComparison.page;await continueRun(vc);
 const emptyAdviceRaw=await raw(vc);
 await vc.locator('.blind-speech[data-run-priority="survival"]').waitFor({state:'visible'});
 assert.equal(await vc.locator('[data-game-shop-empty="false"]').count(),0);
 assert.equal(await raw(vc),emptyAdviceRaw,'Diagnosing the blind in an empty shop does not write');
 await observe(vc,'joker','golden_joker',6);
 const grabber=await observe(vc,'voucher','v_grabber',10);
 const voucherAdviceRaw=await raw(vc);
 await preferredOffer(vc,grabber);
 await shopAdviceReady(vc);
 assert.equal(await vc.locator('[data-offer-preference]').count(),1);
 assert.equal(await vc.locator('[data-game-shop-kind="joker"][data-offer-preference]').count(),0);
 assert.match(await vc.locator('.blind-speech strong').innerText(),/Compra Agarrador/);
 assert.equal(await raw(vc),voucherAdviceRaw,'Recommending a voucher does not spend money or change hands');
 await voucherComparison.context.close();pass('empty-shop-diagnosis-and-voucher-beating-an-income-joker');

 const safeShop=await session(undefined,survivalShopFixture('A',500)),ss=safeShop.page;await continueRun(ss);
 const surplusJoker=await observe(ss,'joker','joker',2);
 const safeAdviceRaw=await raw(ss);
 await ss.locator('.blind-speech strong').filter({hasText:'Ahorra'}).waitFor({state:'visible'});
 assert.equal(await ss.locator('[data-offer-preference]').count(),0,'More points already above target do not justify spending');
 assert.equal(await ss.locator('#game-shop-next').getAttribute('data-advised-action'),'');
 assert.equal(await raw(ss),safeAdviceRaw);
 pass('saving-beats-an-upgrade-that-does-not-help-clear-the-blind');

 // Deliver a response for the previous shop revision even if its worker has
 // been stopped. A later offer must already have replaced that request.
 await ss.evaluate(offerId=>{
  const postMessage=Worker.prototype.postMessage;
  Worker.prototype.postMessage=function(request,...rest){
   if(!request?.state?.observed?.shop?.value?.packOffers?.length){
    postMessage.call(this,request,...rest);return;
   }
   Worker.prototype.postMessage=postMessage;
   const receive=this.onmessage;
   window.deliverOutdatedDiagnosis=()=>receive.call(this,{data:{
    requestId:request.requestId,key:request.key,result:{
     diagnosis:{priority:'survival',reason:'Consejo anterior',next:null,later:null,limitations:[]},
     shop:{kind:'buy',offerKind:'joker',offerId,moneyAfter:23,reason:'Consejo anterior'}
    }
   }});
  };
 },surplusJoker);
 await observe(ss,'pack','buffoon-normal',4);
 await ss.waitForFunction(()=>typeof window.deliverOutdatedDiagnosis==='function');
 await observe(ss,'voucher','v_grabber',10);
 const freshAdviceRaw=await raw(ss);
 await shopAdviceReady(ss);
 await ss.locator('.blind-speech strong').filter({hasText:'Ahorra'}).waitFor({state:'visible'});
 await ss.evaluate(()=>window.deliverOutdatedDiagnosis());
 assert.match(await ss.locator('.blind-speech strong').innerText(),/^Ahorra$/);
 assert.equal(await ss.locator('[data-offer-preference]').count(),0);
 assert.equal(await raw(ss),freshAdviceRaw);
 await safeShop.context.close();pass('late-shop-response-does-not-replace-the-newer-recommendation');

 // Free ($0) Celestial Pack + Mega Standard Pack (e.g. Coupon Tag) with a strong 32/32 team:
 // must recommend opening the free Celestial Pack instead of holding.
 const freePackSaved=JSON.parse(survivalShopFixture('A',500));
 for(const st of [freePackSaved.state,freePackSaved.initialState]){
  st.observed.money=known(28);
  st.observed.shop=known({
   shopId:'free-pack-shop',cardOffers:[],ignoredOtherOffers:[],
   voucherOffers:[{offerId:'v-overstock',catalogId:'v_overstock_norm',price:known(10)}],
   packOffers:[
    {offerId:'p-std-mega',catalogId:'standard-mega',price:known(0),couponed:true},
    {offerId:'p-cel-norm',catalogId:'celestial-normal',price:known(0),couponed:true},
   ],
  });
 }
 const freePackSession=await session(desktop,JSON.stringify(freePackSaved),'reduce',false),fp=freePackSession.page;
 await continueRun(fp);
 await preferredOffer(fp,'p-cel-norm');
 await shopAdviceReady(fp);
 assert.equal(await fp.locator('[data-offer-preference]').count(),1,'Only the free Celestial Pack receives the green highlight');
 assert.equal(await fp.locator('#game-shop-next').getAttribute('data-advised-action'),null,'Siguiente ronda is not highlighted while a free pack remains');
 assert.match(await fp.locator('.blind-speech strong').innerText(),/^Abre Paquete celestial$/i);
 assert.match(await fp.locator('.blind-speech p').innerText(),/\$0/);
 await fp.screenshot({path:dir+'/desktop-free-celestial-pack.png'});
 // Redeeming Overstock ($10) works directly and immediately opens a 3rd shop card slot.
 await beginPurchase(fp,'v-overstock');
 await confirmPurchase(fp);
 await shopReady(fp);
 const afterOverstock=await record(fp);
 assert.equal(afterOverstock.state.observed.money.value,18,'Overstock spends $10');
 assert.ok(afterOverstock.state.observed.outOfScope.value.vouchers.includes('v_overstock_norm'));
 assert.equal(await fp.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').count(),3,'Redeeming Overstock expands the shop card shelf to 3 slots');
 await freePackSession.context.close();pass('free-celestial-pack-recommended-over-holding-and-standard-pack');

 // Three triggers from Hanging Chad make the sole king worth 65 Chips:
 // Joker reaches 325, and Photograph reaches 520.
 const synergy=await session(desktop,survivalShopFixture('K',10,'hanging_chad'),'reduce',false),sy=synergy.page;await continueRun(sy);
 await observe(sy,'joker','joker',2);
 await shopAdviceReady(sy);
 // The controller can reuse an idle worker. Hold its next shop request
 // rather than a static URL, which may have already been loaded.
 await sy.evaluate(()=>{
  const postMessage=Worker.prototype.postMessage;
  Worker.prototype.postMessage=function(request,...rest){
   if(request?.state?.observed?.shop?.value?.cardOffers?.some(offer=>offer.catalogId==='photograph')){
    Worker.prototype.postMessage=postMessage;
    window.releaseShopDiagnosis=()=>postMessage.call(this,request,...rest);
   }else postMessage.call(this,request,...rest);
  };
 });
 try{
  const photo=await observe(sy,'joker','photograph',5);
  await sy.locator('#game-shop[aria-busy="true"]').waitFor({state:'visible'});
  await sy.waitForFunction(()=>typeof window.releaseShopDiagnosis==='function');
  assert.equal(await sy.locator('[data-offer-preference]').count(),0,'Pending scoring clears the prior green mark');
  await openOffer(sy,photo);
  const editor=await activeEditor(sy).elementHandle(),beforeEstimate=await raw(sy);
  await sy.evaluate(()=>window.releaseShopDiagnosis());
  await preferredOffer(sy,photo);
  await shopAdviceReady(sy);
  assert.equal(await sy.locator('[data-offer-preference]').count(),1);
  assert.equal(await editor.evaluate(node=>node===document.getElementById('shop-joker-detail')),true,'The background result updates the tile without replacing its open editor');
  assert.ok(await activeEditor(sy).isVisible());
  assert.equal(await raw(sy),beforeEstimate,'The hypothetical comparison does not buy the highlighted offer');
 }finally{
  await synergy.context.close();
 }
 pass('automatic-shop-mark-uses-deck-and-owned-joker-synergy-with-the-editor-open');

 const noBossSimSave=JSON.parse(shopFixture(true));
 for(const state of [noBossSimSave.initialState,noBossSimSave.state]){
  const boss={ante:1,kind:'boss',bossId:known('the_club'),target:known(600),reward:known(5)};
  state.observed.nextBlind=known(boss);state.observed.visibleBoss=known(boss);
  state.observed.money=known(9);
  const offer=(offerId,price,couponed=false)=>({offerId,catalogId:offerId,kind:'joker',label:offerId,price:known(price),edition:known('base'),stickers:known([]),couponed});
  state.observed.shop=known({shopId:'unsupported-boss-shelf',cardOffers:[offer('bootstraps',0,true),offer('diet_cola',6)],ignoredOtherOffers:[],
   voucherOffers:[{offerId:'seed',catalogId:'v_seed_money',price:known(10)}],
   packOffers:[{offerId:'buffoon',catalogId:'buffoon-normal',price:known(4)},{offerId:'arcana',catalogId:'arcana-jumbo',price:known(6)}]});
 }
 const fallback=await session(desktop,JSON.stringify(noBossSimSave),'reduce',false),fb=fallback.page;
 await continueRun(fb);const beforeFallback=await raw(fb);
 await shopAdviceReady(fb);
 await fb.waitForFunction(()=>document.querySelector('.blind-speech strong')?.textContent==='Compra Bootstraps');
 assert.match(await fb.locator('.blind-speech p').innerText(),/\$0.*\+2 Mult.*te quedan \$9/);
 assert.equal(await fb.locator('[data-game-shop-offer="bootstraps"]').getAttribute('data-offer-preference'),'conditional');
 assert.equal(await fb.locator('[data-offer-preference]').count(),1);
 assert.equal(await raw(fb),beforeFallback,'The shop recommendation does not save a purchase');
 await fallback.context.close();pass('unsupported-boss-falls-back-to-an-actionable-visible-shop-recommendation');

 // Screenshot regression: $15, Red Card, Earth, Crystal Ball and two packs.
 // Nothing in the tray was observed and the next boss is still unknown.
 const reported=JSON.parse(shopFixture(true));
 const reportedOffer=(offerId,catalogId,label,price,kind)=>({offerId,catalogId,label,kind,price:known(price),edition:known('base'),stickers:known([])});
 for(const state of [reported.state,reported.initialState]){
  state.observed.money=known(15);
  state.observed.shop=known({shopId:'reported-shelf',ignoredOtherOffers:[],
   cardOffers:[reportedOffer('red-card','red_card','Tarjeta roja',5,'joker'),reportedOffer('earth','c_earth','Tierra',3,'unsupported')],
   voucherOffers:[{offerId:'crystal-ball',catalogId:'v_crystal_ball',price:known(10)}],
   packOffers:[{offerId:'celestial',catalogId:'celestial-normal',price:known(4)},{offerId:'standard',catalogId:'standard-normal',price:known(4)}]});
  assert.equal(state.observed.jokerContext.value.consumables.status,'unknown');
 }
 const reportedShop=await session({width:1919,height:1080},JSON.stringify(reported),'reduce',false),rp=reportedShop.page;
 await continueRun(rp);const beforeReportedAdvice=await raw(rp);
 await shopAdviceReady(rp);
 assert.match(await rp.locator('.blind-speech strong').innerText(),/ahorra|conserva/i);
 assert.match(await rp.locator('.blind-speech p').innerText(),/si juegas Full, compra y usa Tierra por \$3.*\$12/i);
 assert.equal(await raw(rp),beforeReportedAdvice,'The advice keeps all observations, including the unknown tray');
 assert.equal(await rp.locator('.blind-speech p').evaluate(reason=>reason.scrollHeight<=reason.clientHeight+1),true,'The full advice fits cleanly inside the speech bubble');
 assert.equal(await rp.locator('#game-shop-plan,#game-shop-advice-detail,.blind-shop-tools').count(),0,'Orientar compra and Ver detalle buttons are removed from the shop advice bubble');
 await rp.screenshot({path:dir+'/unknown-tray-advice-desktop.png'});
 await rp.locator('[data-game-shop-offer="earth"]').click();
 await rp.locator('#game-shop-consumable-use').click();
 await rp.locator('#performed').check();
 await rp.locator('#dialog-accept').click();await rp.locator('#confirmation').waitFor({state:'hidden'});
 const usedEarth=await record(rp);
 assert.equal(usedEarth.state.observed.money.value,12);
 assert.equal(usedEarth.state.observed.jokerContext.value.consumables.status,'unknown');
 assert.equal(usedEarth.state.observed.jokerContext.value.planetsUsed.status,'unknown');
 assert.deepEqual(usedEarth.history.at(-1).action,{type:'buy_use_consumable',offerId:'earth'});
 await reportedShop.context.close();pass('unknown-consumables-do-not-hide-actionable-advice-about-earth-or-the-rest-of-the-shop');

 const assertOrderedPanels=async(dialog,selectors)=>{
  const sections=[];
  for(const selector of selectors){
   const section=dialog.locator(selector);
   await section.waitFor({state:'visible'});
   const [box]=await section.evaluateAll(logicalBounds);
   assert.ok(box.width>0&&box.height>0,selector+' has room for its controls');
   sections.push(box);
  }
  for(let i=1;i<sections.length;i++){
   assert.ok(sections[i-1].bottom<=sections[i].top+1,
    selectors[i-1]+' overlaps '+selectors[i]+' '+JSON.stringify(sections));
  }
 };
 const assertInside=async(box,container)=>{
  const [a,b]=await Promise.all([box.boundingBox(),container.boundingBox()]);
  assert.ok(a&&b&&a.x>=b.x-1&&a.y>=b.y-1&&a.x+a.width<=b.x+b.width+1&&a.y+a.height<=b.y+b.height+1,
   'Section stays inside its panel '+JSON.stringify({content:a,panel:b}));
 };
 for(const {viewport,touch,name} of [
  {viewport:{width:1919,height:1080},touch:false,name:'desktop'},
  {viewport:{width:390,height:844},touch:true,name:'mobile'},
 ]){
  const layouts=await session(viewport,JSON.stringify(reported),'reduce',touch),lp=layouts.page;
  await continueRun(lp);
  const beforeInventory=await raw(lp),joker=lp.locator('#owned-joker-add-dialog');
  await lp.locator('#blind-jokers-add').click();
  await assertOrderedPanels(joker,['.shop-joker-heading','.shop-joker-grid','.shop-joker-pagination','.owned-add-controls']);
  await assertInside(joker.locator('.owned-add-controls'),joker.locator('.owned-joker-add-panel'));
  assert.equal(await joker.locator('#owned-joker-add-submit').isDisabled(),true,'Adding requires an explicit selection');
  const cards=joker.locator('[data-add-joker-id]');
  await cards.first().waitFor({state:'visible'});
  assert.ok(await cards.count()<=15,'The gallery shows a single page at a time');
  await assertInside(cards.last(),joker.locator('.shop-joker-grid'));
  const initialPage=await joker.locator('#owned-joker-page').innerText();
  await joker.locator('.shop-joker-pagination button').last().click();
  assert.notEqual(await joker.locator('#owned-joker-page').innerText(),initialPage);
  await joker.locator('#owned-joker-search').fill('Banner');
  await joker.locator('[data-add-joker-id="banner"]').click();
  assert.equal(await joker.locator('#owned-joker-add-submit').isEnabled(),true);
  await joker.locator('#owned-joker-search').fill('');
  await lp.screenshot({path:dir+'/owned-jokers-'+name+'.png'});
  await lp.keyboard.press('Escape');await joker.waitFor({state:'hidden'});
  assert.equal(await raw(lp),beforeInventory,'Browsing owned Jokers leaves the record unchanged');

  const consumables=lp.locator('#owned-consumables-dialog');
  await lp.locator('#blind-consumables-manage').click();
  await assertOrderedPanels(consumables,['.owned-consumables-header','.owned-consumables-body','.owned-consumables-footer']);
  await lp.screenshot({path:dir+'/owned-consumables-tray-'+name+'.png'});
  await consumables.locator('#owned-consumable-open-catalog').click();
  await consumables.locator('[data-collection-item="c_fool"]').waitFor({state:'visible'});
  for(const section of ['.owned-consumables-header','.collection-well','.collection-pagination','.owned-consumables-footer']){
   await assertInside(consumables.locator(section),consumables.locator('.owned-consumables-panel'));
  }
  await assertInside(consumables.locator('[data-collection-item]').last(),consumables.locator('.collection-well'));
  await lp.screenshot({path:dir+'/owned-consumables-catalog-'+name+'.png'});
  await consumables.locator('[data-collection-item="c_fool"]').click();
  await consumables.locator('#owned-consumable-add-submit').click();
  assert.equal(await raw(lp),beforeInventory,'Selecting cards stages them until the entire tray is confirmed');
  await consumables.locator('#owned-consumables-confirm').click();
  const registered=await record(lp);
  assert.equal(registered.state.revision,reported.state.revision+1);
  assert.deepEqual(registered.state.observed.jokerContext.value.consumables.value.map(item=>item.catalogId),['c_fool']);
  assert.deepEqual(registered.state.observed.money,reported.state.observed.money);
  assert.deepEqual(registered.state.observed.shop,reported.state.observed.shop);
  assert.equal(registered.history.length,1);
  await layouts.context.close();
 }
 pass('owned-inventory-galleries-fit-desktop-and-rotated-mobile-and-confirm-a-populated-tray-once');

 // The normal cashout/continue path begins with an unobserved shop, including the
 // legacy annotation for offers still pending. An unknown boss leaves room for an explicit plan.
 const guide=await session(desktop,shopFixture(true),'reduce',false),g=guide.page;await continueRun(g);
 assert.equal(await g.locator('a[href="#table"]').count(),0,'Shop scene exposes no links to retired Mesa');
 assert.equal(await g.locator('#game-shop-plan,#game-shop-advice-detail,.blind-shop-tools').count(),0,'Shop speech bubble omits Orientar compra and Ver detalle');
 const emptyTraysRecord=await raw(g);
 for(const shelf of [g.locator('#blind-jokers'),g.locator('.blind-consumable-tray')]){
  await shelf.click({position:{x:5,y:5}});
  assert.equal(await g.evaluate(()=>location.hash),'#blind');
  assert.equal(await g.locator('dialog[open]').count(),0);
 }
 assert.equal(await raw(g),emptyTraysRecord,'Clicks on empty shop inventory do not change the run');
 await g.screenshot({path:dir+'/guide-save-desktop.png'});await guide.context.close();
 pass('empty-shop-trays-are-inert-and-speech-bubble-omits-shop-tool-buttons');

 // Shop consumable registration via empty slot picker + owned joker selling right in shop.
 const shopTools=await session(desktop,shopFixture(true),'reduce',false),st=shopTools.page;await continueRun(st);
 await st.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();
 await st.locator('#shop-direct-picker [data-collection-category="planet"]').click();
 await st.locator('#shop-direct-picker [data-collection-item="c_mercury"]').click();
 await st.locator('#shop-direct-picker').waitFor({state:'hidden'});
 assert.equal(await st.locator('[data-game-shop-kind="consumable"]').count(),1,'Shop consumable offer appears in card shelf');
 await st.locator('#blind-jokers-add').click();
 await st.locator('#owned-joker-add-dialog').waitFor({state:'visible'});
 await st.locator('#owned-joker-search').fill('Comodín dorado');
 await st.locator('[data-add-joker-id="golden_joker"]').click();
 await st.locator('#owned-joker-add-submit').click();
 await st.locator('#owned-joker-add-dialog').waitFor({state:'hidden'});
 assert.equal((await record(st)).state.observed.jokers.value.length,1);
 const beforeSellMoney=(await record(st)).state.observed.money.value;
 await st.locator('#blind-jokers button.blind-owned-card').first().click();
 await st.locator('#owned-joker-dialog').waitFor({state:'visible'});
 await st.locator('#owned-joker-sell').click();
 await st.locator('#owned-joker-dialog').waitFor({state:'hidden'});
 assert.equal((await record(st)).state.observed.jokers.value.length,0);
 assert.ok((await record(st)).state.observed.money.value>beforeSellMoney,'Selling owned Joker in shop adds sell value without leaving shop');
 assert.equal(await st.evaluate(()=>location.hash),'#blind');
 await shopTools.context.close();
 pass('shop-consumable-registration-and-owned-joker-sale-work-directly-in-shop');

 const customized=await session(desktop,shopFixture(),'reduce',false),c=customized.page;await continueRun(c);
 await c.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();
 await selectJoker(c,'red_card');const customOfferId=(await record(c)).state.observed.shop.value.cardOffers.find(item=>item.catalogId==='red_card').offerId;await openOffer(c,customOfferId);assert.match(await activeEditor(c).locator('#game-shop-price').innerText(),/\$5(?:\D|$)/);
 const beforeCustomize=await raw(c);
 assert.equal(await c.locator('#shop-joker-counters').isVisible(),true,'A changing Joker exposes its pencil');
 const visualPicker=page=>page.locator('#shop-joker-modifier-picker');
 const galleryArtReady=async page=>page.waitForFunction(()=>{const art=[...document.querySelectorAll('#shop-joker-modifier-picker .collection-art')];return art.length>0&&art.every(item=>item.dataset.artStatus==='loaded');});
 for(const kind of ['edition','stickers']){
  const beforeGallery=await raw(c);await c.locator('#shop-joker-'+kind).click();const picker=visualPicker(c);await picker.waitFor({state:'visible'});
  assert.equal(await picker.locator('.collection-panel .collection-well .collection-grid').count(),1,'Modifier uses the collection card grid');
  assert.equal(await picker.locator('select,input[type="checkbox"],#shop-joker-apply-modifier').count(),0,'Visual choices need no dropdown, checkbox, or Apply step');
  await galleryArtReady(c);
  assert.equal(await picker.locator(kind==='edition'?'[data-shop-edition="base"]':'[data-shop-sticker="none"]').getAttribute('aria-pressed'),'true','The existing base/no-sticker state is marked');
  await c.screenshot({path:`${dir}/modifier-${kind}-desktop.png`});
  await c.locator('#shop-modifier-back').click();await picker.waitFor({state:'hidden'});assert.equal(await raw(c),beforeGallery,'Opening and canceling the visual gallery is read-only');
 }
 const beforeGalleryFailure=await raw(c);await c.locator('#shop-joker-edition').click();await visualPicker(c).waitFor({state:'visible'});await c.evaluate(()=>window.__gameShopFail=true);
 await c.locator('[data-shop-edition="foil"]').click();assert.equal(await raw(c),beforeGalleryFailure,'Failed one-click selection does not change the record');assert.equal(await visualPicker(c).isVisible(),true,'Failed selection leaves its visual gallery available');
 await c.evaluate(()=>window.__gameShopFail=false);await c.locator('[data-shop-edition="foil"]').click();await visualPicker(c).waitFor({state:'hidden'});
 assert.equal((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).edition.value,'foil','Retry saves the clicked edition directly');
 await modifier(c,'edition','foil');
 assert.equal((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).edition.value,'base','Clicking the active edition removes it');
 assert.match(await activeEditor(c).locator('#game-shop-price').innerText(),/\$5(?:\D|$)/,'Removing the active foil edition restores the base price');
 await modifier(c,'edition','unknown');assert.equal((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).edition.status,'unknown');
 await modifier(c,'edition','unknown');assert.equal((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).edition.value,'base','Clicking active unknown edition restores known base');
 assert.match(await activeEditor(c).locator('#game-shop-price').innerText(),/\$5(?:\D|$)/);

 await modifier(c,'stickers','rental');await modifier(c,'stickers','perishable');
 assert.deepEqual((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).stickers.value.slice().sort(),['perishable','rental'],'One-click stickers preserve compatible existing stickers');
 await modifier(c,'stickers','unknown');assert.equal((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).stickers.status,'unknown','Unknown is exclusive of known stickers');
 await modifier(c,'stickers','eternal');assert.deepEqual((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).stickers.value,['eternal'],'A known choice replaces unknown');
 await c.locator('#shop-joker-stickers').click();assert.equal(await c.locator('[data-shop-sticker="eternal"]').getAttribute('aria-pressed'),'true');await c.locator('#shop-modifier-back').click();
 await modifier(c,'stickers','none');assert.deepEqual((await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId).stickers.value,[],'No stickers clears the selection in one click');
 assert.equal((await record(c)).state.observed.money.value,25);assert.equal((await record(c)).state.observed.jokers.value.length,0,'Selecting a visual modifier does not acquire the card');
 pass('collection-style-modifiers-apply-on-one-click-with-readonly-cancel-and-safe-retry');

 await modifier(c,'edition','negative');
 assert.match(await activeEditor(c).locator('#game-shop-price').innerText(),/\$10(?:\D|$)/,'Negative adds the fixed $5 premium');
 await modifier(c,'stickers','eternal');
 await c.waitForFunction(()=>document.querySelector('.game-shop-offer-art>.joker-sticker-art[data-sticker="eternal"]')?.dataset.artStatus==='loaded');
 assert.equal(await c.locator('.game-shop-offer-art>.joker-sticker-art[data-sticker="eternal"]').count(),1,'Applied Eternal is rendered on the real shelf card');
 await modifier(c,'counters',()=>c.locator('[data-counter="mult"]').fill('9'));
 await modifier(c,'edition','negative');
 const removedEdition=(await record(c)).state.observed.shop.value.cardOffers.find(item=>item.offerId===customOfferId);
 assert.equal(removedEdition.edition.value,'base');assert.deepEqual(removedEdition.stickers.value,['eternal']);assert.equal(removedEdition.counters.mult.value,9,'Removing an active edition preserves the observed counters');
 assert.match(await activeEditor(c).locator('#game-shop-price').innerText(),/\$5(?:\D|$)/,'Removing Negative recalculates its price and preserves stickers');
 await modifier(c,'edition','negative');assert.match(await activeEditor(c).locator('#game-shop-price').innerText(),/\$10(?:\D|$)/,'Clicking Negative again adds it back with its premium');

 assert.notEqual(await raw(c),beforeCustomize,'Applying modifiers immediately updates the observed shelf offer');
 await c.screenshot({path:dir+'/joker-detail-desktop.png'});
 await closeInline(c);await c.locator('#shop-joker-detail').waitFor({state:'hidden'});
 let customizedState=await record(c),redOffer=customizedState.state.observed.shop.value.cardOffers.find(item=>item.catalogId==='red_card');
 assert.ok(redOffer);assert.equal(redOffer.edition.value,'negative');assert.deepEqual(redOffer.stickers.value,['eternal']);assert.equal(redOffer.counters.mult.value,9);
 assert.equal(customizedState.state.observed.money.value,25);assert.equal(customizedState.state.observed.jokers.value.length,0);
 const latestHoverRaw=await raw(c);await c.locator('#game-shop-next').focus();await c.mouse.move(1900,30);await c.locator(`[data-game-shop-offer="${redOffer.offerId}"]`).hover();
 await c.locator('.shop-joker-preview:visible').waitFor();assert.match(await c.locator('.shop-joker-preview .shop-joker-current').innerText(),/\+9\s+Mult/i,'Hover uses the current saved counter after Apply and close');
 assert.equal(await raw(c),latestHoverRaw,'The updated preview remains read-only');await c.mouse.move(1900,30);
 const customizedRaw=await raw(c);await c.reload();await c.waitForFunction(()=>location.hash==='#menu');await continueRun(c);assert.equal(await raw(c),customizedRaw);
 await openOffer(c,redOffer.offerId);await c.locator('#shop-joker-counters').click();assert.equal(await c.locator('[data-counter="mult"]').inputValue(),'9');await c.locator('.shop-joker-cancel-modifier').click();
 await closeInline(c);assert.equal(await raw(c),customizedRaw,'Canceling a counter edit leaves the saved offer unchanged');
 const reader=await customized.context.newPage();reader.on('pageerror',error=>report.pageErrors.push(error.message));await reader.goto(origin);
 await reader.waitForFunction(()=>location.hash==='#menu'&&document.querySelector('#ownership')?.textContent.includes('Modo lectura'));
 await continueRun(reader);await openOffer(reader,redOffer.offerId);
 for(const id of ['shop-joker-edition','shop-joker-stickers','shop-joker-counters','game-shop-buy','game-shop-remove'])assert.equal(await activeEditor(reader).locator('#'+id).isDisabled(),true,'Reader cannot '+id);
 assert.equal(await raw(reader),customizedRaw);await closeInline(reader);await reader.close();
 await openOffer(c,redOffer.offerId);
 await modifier(c,'edition','base');
 await modifier(c,'stickers','eternal');
 assert.equal(await c.locator('.game-shop-offer-art>.joker-sticker-art').count(),0,'Toggling Eternal off clears its shelf artwork');
 await closeInline(c);await c.locator('#shop-joker-detail').waitFor({state:'hidden'});
 await buyJoker(c,redOffer.offerId);
 customizedState=await record(c);assert.equal(customizedState.state.observed.money.value,20);
 assert.equal(customizedState.state.observed.jokers.value[0].counters.mult.value,9,'The acquired copy keeps the observed offer value');
 await customized.context.close();pass('joker-modifiers-and-observed-counter-survive-reload-and-purchase-with-reader-protection');

 const discountSave=JSON.parse(shopFixture());
 for(const state of [discountSave.state,discountSave.initialState])state.observed.outOfScope.value.vouchers=['v_clearance_sale'];
 const discounted=await session(desktop,JSON.stringify(discountSave),'reduce',false),d=discounted.page;await continueRun(d);
 await d.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();await selectJoker(d,'red_card');const discountOfferId=(await record(d)).state.observed.shop.value.cardOffers.find(item=>item.catalogId==='red_card').offerId;await openOffer(d,discountOfferId);
 const beforeDiscount=await raw(d);
 assert.match(await activeEditor(d).locator('#game-shop-price').innerText(),/\$4(?:\D|$)/,'Clearance uses the native +0.5 rounding before its 25% discount');
 await modifier(d,'edition','negative');
 assert.match(await activeEditor(d).locator('#game-shop-price').innerText(),/\$7(?:\D|$)/,'The edition premium is discounted with the base cost');
 await modifier(d,'stickers','rental');
 await d.waitForFunction(()=>document.querySelector('.game-shop-offer-art>.joker-sticker-art[data-sticker="rental"]')?.dataset.artStatus==='loaded');
 assert.equal(await d.locator('.game-shop-offer-art>.joker-sticker-art[data-sticker="rental"]').count(),1,'Applied Rental is rendered on the real shelf card');
 assert.match(await activeEditor(d).locator('#game-shop-price').innerText(),/\$1(?:\D|$)/,'Rental overrides the edition and voucher price');
 await modifier(d,'stickers','rental');
 assert.equal(await d.locator('.game-shop-offer-art>.joker-sticker-art').count(),0,'Toggling Rental off clears its shelf artwork');
 assert.notEqual(await raw(d),beforeDiscount,'Applied edition and sticker quotes persist without a separate save');
 await closeInline(d);await d.locator('#shop-joker-detail').waitFor({state:'hidden'});
 const discountedOffer=(await record(d)).state.observed.shop.value.cardOffers.find(item=>item.catalogId==='red_card');assert.equal(discountedOffer.price.value,7);
 await buyJoker(d,discountedOffer.offerId);
 const paidDiscount=await record(d);assert.equal(paidDiscount.state.observed.money.value,18,'Buying uses the displayed calculated price');
 assert.equal(paidDiscount.state.observed.jokers.value[0].sellValue.value,3,'The acquired Joker keeps the correctly discounted resale value');
 await discounted.context.close();pass('calculated-joker-price-follows-edition-rental-and-owned-voucher-through-purchase');

 const outdated=await session(undefined,shopFixture()),o=outdated.page;await continueRun(o);
 const staleOffer=await observe(o,'joker','joker',2);await openOffer(o,staleOffer);await o.locator('#shop-joker-edition').click();await o.locator('#shop-joker-modifier-picker').waitFor({state:'visible'});
 await o.evaluate(async()=>{
  const {createConfirmedStore,analysisBinding}=await import(new URL('dist/src/storage/confirmed-store.js',location.href).href);
  const store=createConfirmedStore(()=>localStorage),loaded=store.load();if(!loaded.ok||!loaded.value)throw Error('Missing fixture');
  const result=store.correct({confirmationId:'other-tab-correction',confirmed:true,expected:analysisBinding(loaded.value.state),updatedAt:'2026-11-11T13:00:00Z',patch:{money:{status:'known',source:'manual',value:24}},reason:'Observed balance corrected by another writer.'});
  if(!result.ok)throw Error(JSON.stringify(result.errors));
 });
 const corrected=await raw(o);await o.locator('[data-shop-edition="foil"]').click();
 assert.equal(await raw(o),corrected,'A stale card draft cannot replace a newer confirmed record');
 assert.equal((await record(o)).state.observed.shop.value.cardOffers.find(item=>item.offerId===staleOffer).price.value,2);
 await outdated.context.close();pass('stale-joker-detail-keeps-newer-record-and-original-offer');

 const purchases=await session(undefined,shopFixture()),v=purchases.page;await continueRun(v);const paidVoucher=await observe(v,'voucher','v_seed_money',10);await beginPurchase(v,paidVoucher);await confirmPurchase(v);await shopReady(v);assert.equal((await record(v)).state.observed.money.value,15);assert.ok((await record(v)).state.observed.outOfScope.value.vouchers.includes('v_seed_money'));
 const paidPack=await observe(v,'pack','buffoon-normal',4);await openOffer(v,paidPack);
 await activeEditor(v).locator('#game-shop-buy').click();
 await v.waitForFunction(()=>location.hash==='#pack'&&document.activeElement?.id==='pack-panel');
 assert.equal(await v.locator('#confirmation').isVisible(),false,'Opening a pack from the shelf goes directly to its slots');
 const opened=await record(v);assert.equal(opened.state.observed.money.value,11);assert.equal(opened.state.phase,'open_pack');
 assert.equal(opened.history.filter(entry=>entry.action?.type==='buy_pack').length,1);
 assert.equal(opened.state.phaseData.context.contents.status,'unknown');
 assert.equal(await v.locator('[data-pack-slot][data-filled="false"]').count(),2);
 const beforeResume=await raw(v);
 await v.reload();await v.locator('#menu-play').click();await v.locator('#setup-tab-continue').click();await v.locator('#setup-play').click();
 await v.waitForFunction(()=>location.hash==='#pack');assert.equal(await raw(v),beforeResume);
 await v.locator('#pack-skip').click();await v.locator('#performed').check();await v.locator('#dialog-accept').click();await shopReady(v);
 assert.equal(await v.evaluate(()=>location.hash),'#blind');assert.equal((await record(v)).state.observed.money.value,11);
 pass('voucher-confirms-and-pack-opens-directly-to-observed-slots');await purchases.context.close();

 const openingPack=await session({width:1440,height:900},shopFixture(),'no-preference',false),x=openingPack.page;
 await continueRun(x);const arcana=await observe(x,'pack','arcana-normal',4);await openOffer(x,arcana);
 const shopShell=await shellBounds(x),shopHud=await x.locator('#blind-ante,#blind-round').allTextContents();
 await x.evaluate(()=>{
  window.__packCanvas=document.querySelector('#blind-background');
  window.__shopFilter=getComputedStyle(window.__packCanvas).filter;
  document.addEventListener('animationstart',event=>{
   if(event.target.id!=='game-shop'||event.animationName!=='game-shop-drop')return;
   event.target.getAnimations().find(animation=>animation.animationName===event.animationName)?.pause();
  });
 });
 await activeEditor(x).locator('#game-shop-buy').evaluate(button=>button.click());
 const packStage=x.locator('#blind-pack-scene');
 await packStage.waitFor({state:'visible'});
 await x.waitForFunction(()=>document.querySelector('#game-shop').getAnimations().some(animation=>animation.playState==='paused'));
 const movement=await x.locator('#game-shop').evaluate(panel=>{
  const animation=panel.getAnimations()[0],duration=Number(animation.effect.getTiming().duration);
  animation.currentTime=duration*.25;const first=new DOMMatrix(getComputedStyle(panel).transform).m42;
  animation.currentTime=duration*.75;const last=new DOMMatrix(getComputedStyle(panel).transform).m42;
  return {first,last,inert:panel.inert};
 });
 assert.ok(movement.last>movement.first&&movement.inert,'Opening Arcana slides the shop off the table');
 assert.deepEqual(await shellBounds(x),shopShell);
 assert.deepEqual(await x.locator('#blind-ante,#blind-round').allTextContents(),shopHud);
 assert.equal(await x.locator('#blind-money').textContent(),'$21');
 assert.equal(await x.locator('#blind-screen').getAttribute('data-pack-family'),'arcana');
 assert.equal(await x.evaluate(()=>document.querySelector('#blind-background')===window.__packCanvas&&getComputedStyle(window.__packCanvas).filter!==window.__shopFilter),true);
 assert.equal(await packStage.locator('#pack-panel').isVisible(),true);
 assert.equal(await x.locator('dialog[open]').count(),0);
 await x.locator('#game-shop').evaluate(panel=>panel.getAnimations()[0].finish());
 await x.locator('#game-shop').waitFor({state:'hidden'});
 assert.equal(await packStage.locator('[data-pack-slot]').count(),3);
 assert.equal(await packStage.locator('#pack-hand-open').isVisible(),true);
 await x.screenshot({path:dir+'/desktop-arcana-open.png'});
 await packStage.locator('[data-pack-slot="0"]').click();
 const packCardPicker=x.locator('#pack-card-picker');
 await packCardPicker.waitFor({state:'visible'});
 await x.evaluate(()=>Promise.all([...document.querySelectorAll('#pack-card-picker img')].map(img=>img.complete?Promise.resolve():new Promise(r=>{img.onload=img.onerror=r;}))));
 await x.screenshot({path:dir+'/desktop-arcana-picker.png'});
 await packCardPicker.locator('[data-pack-card-choice="c_chariot"]').click();
 await packCardPicker.waitFor({state:'hidden'});
 assert.equal(await packStage.locator('[data-pack-slot="0"]').getAttribute('data-filled'),'true');
 assert.match(await packStage.locator('[data-pack-slot="0"]').innerText(),/carro/i);
 await x.screenshot({path:dir+'/desktop-arcana-slot-filled.png'});
 await packStage.locator('#pack-skip').click();await x.locator('#performed').check();await x.locator('#dialog-accept').click();await shopReady(x);
 assert.deepEqual(await shellBounds(x),shopShell);
 assert.equal(await x.evaluate(()=>getComputedStyle(window.__packCanvas).filter===window.__shopFilter),true);
 await openingPack.context.close();pass('arcana-reuses-table-and-swirl-while-shop-slides-down');

 const animated=await session(undefined,null,'no-preference'),a=animated.page;await start(a);await enterCashout(a);
 await a.locator('.blind-cards,#round-cashout').evaluateAll(async elements=>Promise.all(elements.flatMap(element=>element.getAnimations()).map(animation=>animation.finished.catch(()=>{}))));const beforeMotion=await shellBounds(a);
 await a.evaluate(()=>{window.__gameShopMotion=[];document.addEventListener('animationstart',event=>{if(!['round-cashout','game-shop'].includes(event.target.id))return;const animation=event.target.getAnimations().find(item=>item.animationName===event.animationName);if(!animation)return;animation.pause();window.__gameShopMotion.push(event.target.id);});});
 await a.locator('#round-cashout-hands').fill('0');await a.locator('#round-cashout-submit').click();await shopReady(a);await a.waitForFunction(()=>window.__gameShopMotion.includes('round-cashout')&&window.__gameShopMotion.includes('game-shop'));
 const directions=await a.locator('#round-cashout,#game-shop').evaluateAll(elements=>elements.map(element=>{const animation=element.getAnimations()[0],duration=Number(animation.effect.getTiming().duration);animation.currentTime=duration*.25;const first=new DOMMatrix(getComputedStyle(element).transform).m42;animation.currentTime=duration*.75;const last=new DOMMatrix(getComputedStyle(element).transform).m42;return {id:element.id,first,last};}));
 assert.ok(directions.find(item=>item.id==='round-cashout').last>directions.find(item=>item.id==='round-cashout').first,'Cashout moves down');assert.ok(directions.find(item=>item.id==='game-shop').last<directions.find(item=>item.id==='game-shop').first,'Shop rises');assert.deepEqual(await shellBounds(a),beforeMotion,'Only panels move; sidebar, trays and deck remain fixed');await a.screenshot({path:dir+'/transition.png'});
 await a.locator('#round-cashout,#game-shop').evaluateAll(elements=>elements.forEach(element=>element.getAnimations().forEach(animation=>animation.finish())));await a.locator('#round-cashout').waitFor({state:'hidden'});assert.equal(await a.locator('#game-shop').isVisible(),true);
 const beforeShopExit=await record(a),beforeExitShell=await shellBounds(a),beforeExitAdvisor=await advisorBounds(a);
 await a.evaluate(()=>{window.__gameShopExit=[];document.addEventListener('animationstart',event=>{if(!['game-shop-drop','game-blinds-rise'].includes(event.animationName))return;const animation=event.target.getAnimations().find(item=>item.animationName===event.animationName);if(!animation)return;animation.pause();window.__gameShopExit.push(event.animationName);});});
 await a.locator('#game-shop-next').evaluate(button=>{button.click();button.click();});
 await a.waitForFunction(()=>window.__gameShopExit.includes('game-shop-drop')&&window.__gameShopExit.includes('game-blinds-rise'));
 const exitDirections=await a.locator('#game-shop,.blind-cards').evaluateAll(elements=>elements.map(element=>{const name=element.id==='game-shop'?'game-shop-drop':'game-blinds-rise',animation=element.getAnimations().find(item=>item.animationName===name),duration=Number(animation.effect.getTiming().duration);animation.currentTime=duration*.25;const first=new DOMMatrix(getComputedStyle(element).transform).m42;animation.currentTime=duration*.75;const last=new DOMMatrix(getComputedStyle(element).transform).m42;return {name,first,last};}));
 assert.ok(exitDirections.find(item=>item.name==='game-shop-drop').last>exitDirections.find(item=>item.name==='game-shop-drop').first,'Leaving the shop moves it down');assert.ok(exitDirections.find(item=>item.name==='game-blinds-rise').last<exitDirections.find(item=>item.name==='game-blinds-rise').first,'The next blind selection rises from below');
 assert.deepEqual(await shellBounds(a),beforeExitShell,'The exit animation does not move the table shell');assert.deepEqual(await advisorBounds(a),beforeExitAdvisor,'The advisor stays fixed while shop and ciegas move');
 const leaving=await record(a);assert.equal(leaving.state.phase,'blind_select');assert.equal(leaving.state.observed.money.value,beforeShopExit.state.observed.money.value,'Going to the next round does not spend or collect money');assert.equal(leaving.state.revision,beforeShopExit.state.revision+1);assert.equal(leaving.history.length,beforeShopExit.history.length+1,'A double click leaves the shop only once');assert.equal(leaving.history.at(-1).progress.command.type,'leave_shop');
 await a.screenshot({path:dir+'/shop-to-blinds.png'});
 await a.locator('#game-shop,.blind-cards').evaluateAll(elements=>elements.forEach(element=>element.getAnimations().filter(animation=>['game-shop-drop','game-blinds-rise'].includes(animation.animationName)).forEach(animation=>animation.finish())));
 await a.locator('#game-shop').waitFor({state:'hidden'});assert.equal(await a.locator('#game-shop').evaluate(element=>element.hidden||element.inert||getComputedStyle(element).pointerEvents==='none'),true,'The departed shop no longer accepts input');assert.equal(await a.locator('.blind-cards').isVisible(),true);assert.equal(await a.locator('#blind-select-big').isEnabled(),true);assert.equal(await a.locator('#blind-select-big').isVisible(),true);await animated.context.close();
 for(const viewport of [{width:844,height:390},{width:390,height:844},{width:568,height:320}]){
  const mobile=await session(viewport,shopFixture()),m=mobile.page;await continueRun(m);await geometry(m,viewport);await m.screenshot({path:`${dir}/mobile-${viewport.width}x${viewport.height}.png`});
  const beforePicker=await raw(m);
  for(const [kind,id] of [['voucher','v_seed_money'],['pack','buffoon-normal']]){
   await m.locator(`[data-game-shop-kind="${kind}"][data-game-shop-empty="true"]`).first().click();
   const card=await catalogChoice(m,id),picker=m.locator('#shop-catalog-picker');
   for(const control of [picker.locator('.collection-panel'),picker.locator('#shop-catalog-back'),card]){
    const bounds=await control.boundingBox();assert.ok(bounds&&bounds.x>=-1&&bounds.y>=-1&&bounds.x+bounds.width<=viewport.width+1&&bounds.y+bounds.height<=viewport.height+1,'Visual '+kind+' selector fits '+JSON.stringify({viewport,bounds}));
   }
   await m.screenshot({path:`${dir}/catalog-${kind}-${viewport.width}x${viewport.height}.png`});
   await picker.locator('#shop-catalog-back').click();await picker.waitFor({state:'hidden'});assert.equal(await raw(m),beforePicker);
  }
  await m.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();await openDirectJokers(m);
  assert.equal(await m.getByRole('dialog',{name:'Comodines de la tienda',exact:true}).isVisible(),true);
  const mobileFilters=m.getByRole('group',{name:'Rareza de los comodines'});
  await mobileFilters.getByRole('button',{name:'Legendario',exact:true}).tap();
  assert.equal(await m.locator('[data-shop-joker][data-rarity="4"]').count(),5);
  await mobileFilters.getByRole('button',{name:'Todos',exact:true}).tap();
  assert.equal(await m.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await selectJoker(m,'red_card');assert.notEqual(await raw(m),beforePicker,'Choosing a Joker records the base offer on touch screens');
  const mobileOffer=(await record(m)).state.observed.shop.value.cardOffers.find(item=>item.catalogId==='red_card'),beforeMobileInspect=await raw(m);await openOffer(m,mobileOffer.offerId);
  assert.equal(await activeEditor(m).locator('.shop-joker-slot').count(),3);
  const inlineStyle=await m.locator('#shop-joker-inline').evaluate(element=>{const style=getComputedStyle(element);return {transform:style.transform,position:style.position};});
  assert.deepEqual(inlineStyle,{transform:'none',position:'absolute'},'Inline controls inherit the table orientation without rotating a second time');
  const [mobileArt]=await m.locator(`[data-game-shop-offer="${mobileOffer.offerId}"] .game-shop-offer-art`).evaluateAll(logicalBounds),[mobileBuy]=await m.locator('#game-shop-buy').evaluateAll(logicalBounds);
  assert.ok(mobileBuy.top>=mobileArt.bottom-2,'Buy stays below the selected card in table coordinates');
  assert.ok(Math.abs((mobileBuy.left+mobileBuy.width/2)-(mobileArt.left+mobileArt.width/2))<=5,'Buy remains centered under the selected card after rotation');
  for(const kind of ['edition','stickers']){
   await m.locator('#shop-joker-'+kind).click();const picker=m.locator('#shop-joker-modifier-picker');await picker.waitFor({state:'visible'});await galleryArtReady(m);
   for(const selector of ['.collection-panel','#shop-modifier-back',kind==='edition'?'[data-shop-edition="negative"]':'[data-shop-sticker="rental"]']){const bounds=await picker.locator(selector).boundingBox();assert.ok(bounds&&bounds.x>=-1&&bounds.y>=-1&&bounds.x+bounds.width<=viewport.width+1&&bounds.y+bounds.height<=viewport.height+1,'Visual modifier '+selector+' fits '+JSON.stringify({viewport,bounds}));}
   await m.screenshot({path:`${dir}/modifier-${kind}-${viewport.width}x${viewport.height}.png`});await m.locator('#shop-modifier-back').click();await picker.waitFor({state:'hidden'});
   assert.equal(await raw(m),beforeMobileInspect,'Mobile visual gallery cancel does not write');
  }
  await m.locator('#shop-joker-counters').click();
  assert.equal(await activeEditor(m).locator('input#game-shop-price').count(),0,'Mobile detail has no manual price input');
  assert.match(await activeEditor(m).locator('#game-shop-price').innerText(),/\$5(?:\D|$)/);
  for(const selector of ['#shop-joker-detail','#shop-joker-apply-modifier']){const bounds=await m.locator(selector).boundingBox();assert.ok(bounds&&bounds.x>=-1&&bounds.y>=-1&&bounds.x+bounds.width<=viewport.width+1&&bounds.y+bounds.height<=viewport.height+1,selector+' fits the mobile viewport '+JSON.stringify({viewport,bounds}));}
  await m.screenshot({path:`${dir}/joker-detail-${viewport.width}x${viewport.height}.png`});
  await m.locator('.shop-joker-cancel-modifier').click();await closeInline(m);
  assert.equal(await raw(m),beforeMobileInspect,'Mobile detail consultation and cancel do not write');await mobile.context.close();
 }
 pass('panels-transition-in-opposite-directions-with-stationary-shell-and-mobile-layout');
 assert.deepEqual(report.pageErrors,[]);report.status='passed';await writeFile(dir+'/report.json',JSON.stringify(report,null,2));console.log('PASS game shop: '+report.cases.length+' groups');
}catch(error){report.status='failed';report.error=error.stack||String(error);await writeFile(dir+'/report.json',JSON.stringify(report,null,2));if(lastPage&&!lastPage.isClosed())await lastPage.screenshot({path:dir+'/failed.png'}).catch(()=>{});throw error;}
finally{await browser?.close();server?.kill();}

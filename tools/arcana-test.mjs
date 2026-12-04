import {openWorkspace,reloadWorkspace} from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createNewRun} from '../dist/src/run/start.js';

// Synthetic observations and independent literal L12/L13 documentary oracles.
// A browser check is not a direct observation of a played Balatro game.
const port='4211',remote=process.env.ARCANA_BASE_URL;
const origin=new URL(remote??'http://127.0.0.1:'+port+'/');if(!origin.pathname.endsWith('/'))origin.pathname+='/';
const key='balatro-advisor.confirmed.v1',dir='docs/evidencia/arcana'+(remote?'/public':'');await mkdir(dir,{recursive:true});
const known=value=>({status:'known',source:'manual',value});
const held=['8S','8H','KS','2D','3C','4H','5D','6C'];
const stock=[{instanceId:'held-fool',catalogId:'c_fool',kind:'tarot',edition:'base',sellValue:1},{instanceId:'held-pluto',catalogId:'c_pluto',kind:'planet',edition:'base',sellValue:1}];
function fixture({consumables=stock,red=false}={}){
 const created=createNewRun({runId:'synthetic-arcana-shop',updatedAt:'2026-10-18T18:00:00Z',deckId:'blue',profileConfirmed:true});assert.equal(created.ok,true);const state=created.value;
 const cards=['S','H','D','C'].flatMap(suit=>['2','3','4','5','6','7','8','9','10','J','Q','K','A'].map(rank=>({instanceId:rank+suit,rank,suit,edition:'base',enhancement:'none',seal:'none',extraChips:0,debuff:false})));
 Object.assign(cards.find(card=>card.instanceId==='8S'),{enhancement:'bonus',edition:'foil',seal:'blue',extraChips:7});
 state.phase='shop';state.phaseData={origin:known({ante:1,kind:'small'})};state.observed.money=known(20);state.observed.deck=known({cards});
 state.observed.jokers=known(red?[{instanceId:'red',catalogId:'red_card',edition:known('base'),stickers:known([]),sellValue:known(2),counters:{mult:known(0)}}]:[]);
 state.observed.shop=known({shopId:'synthetic-arcana-shelf',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]});
 state.observed.nextBlind=known({ante:1,kind:'boss',bossId:known('the_club'),target:known(600),reward:known(5)});
 state.observed.jokerContext.value.consumables=known(structuredClone(consumables));state.observed.jokerContext.value.tarotsUsed=known(7);state.assumptions.probes=[];state.assumptions.roundPlans=[];
 return {schemaVersion:'confirmed-2',initialState:structuredClone(state),state,history:[]};
}
const modules=[
 'dist/src/ui/app.js','dist/src/ui/pack-view.js','dist/src/ui/pack-hand-picker.js','dist/src/ui/blind-deck-view.js','dist/src/ui/tarot-view.js','dist/src/ui/storefront.js',
 'dist/src/rules/pack-shop.js','dist/src/rules/tarot.js','dist/src/rules/core.js','dist/src/rules/generation-jokers.js','dist/src/rules/history-jokers.js',
 'dist/src/state/pack-contract.js','dist/src/state/tarot-contract.js','dist/src/state/model.js','dist/src/state/validation.js',
 'dist/src/storage/confirmed-store.js','dist/src/storage/confirmed-record.js','dist/src/storage/shop-session.js',
 'dist/src/rules/engine-evidence.js','dist/src/rules/evidence.js','dist/src/ui/consumable-labels.js','dist/src/catalog/initial.js','dist/src/catalog/booster-catalog.js'
];
const report={date:new Date().toISOString(),url:origin.href,commit:process.env.ARCANA_COMMIT??null,workflow:process.env.ARCANA_WORKFLOW??null,environment:'Chrome temporary profiles; desktop and 390px mobile emulation',gameObservation:false,physicalAndroid:false,criticalModules:modules.length,hashes:[],cases:[],pageErrors:[]};
const pass=(id,expected,observed)=>{report.cases.push({id,expected,observed,status:'passed'});console.log('PASS',id);};
const server=remote?null:spawn(process.execPath,['dist/src/server.js'],{env:{...process.env,PORT:port},stdio:'pipe',windowsHide:true});let browser,lastPage;
try{
 if(server)await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Arcana server timeout')),15000);server.stdout.on('data',data=>{if(String(data).includes('Balatro Advisor local')){clearTimeout(timer);resolve();}});server.on('error',error=>{clearTimeout(timer);reject(error);});server.on('exit',()=>{clearTimeout(timer);reject(Error('Arcana server stopped'));});});
 if(remote)for(const file of ['index.html',...modules,'web/mesa.css']){const local=await readFile('out/'+file),url=new URL(file,origin);url.searchParams.set('arcana',String(Date.now()));const response=await fetch(url);assert.equal(response.status,200,file);const bytes=Buffer.from(await response.arrayBuffer()),hash=data=>createHash('sha256').update(data).digest('hex');assert.equal(hash(bytes),hash(local),'Public artifact differs from out/'+file);report.hashes.push({file,sha256:hash(bytes)});}
 browser=await chromium.launch({channel:'chrome',headless:true});
 const raw=page=>page.evaluate(storageKey=>localStorage.getItem(storageKey),key),record=async page=>JSON.parse(await raw(page)),writes=page=>page.evaluate(()=>window.__arcanaWrites);
 const go=(page,screen)=>page.locator(`[data-screen="${screen}"]`).click(),panel=page=>page.locator('#pack-panel');
 const ready=page=>page.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
 const watch=page=>{lastPage=page;page.on('pageerror',error=>report.pageErrors.push(error.message));};
 const session=async(input=fixture(),viewport={width:1440,height:1000})=>{const context=await browser.newContext({viewport});await context.addInitScript(storageKey=>{window.__arcanaWrites=0;window.__arcanaFailWrite=false;const original=Storage.prototype.setItem;Storage.prototype.setItem=function(name,value){if(name===storageKey){if(window.__arcanaFailWrite)throw new DOMException('Synthetic Arcana quota failure','QuotaExceededError');window.__arcanaWrites++;}return original.call(this,name,value);};},key);const page=await context.newPage();watch(page);await openWorkspace(page,new URL('#archive',origin.href).href);await ready(page);await page.locator('#import-file').setInputFiles({name:'synthetic-arcana.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(input))});await page.locator('#dialog-accept').click();await page.locator('#confirmation').waitFor({state:'hidden'});await page.evaluate(()=>{location.hash='blind';});await page.locator('#game-shop').waitFor({state:'visible'});return {context,page};};
 const finish=async(page,twice=false)=>{await page.locator('#performed').check();if(twice)await page.locator('#dialog-accept').evaluate(button=>{button.click();button.click();});else await page.locator('#dialog-accept').click();await page.locator('#confirmation').waitFor({state:'hidden'});};
 const add=async(page,catalogId='arcana-normal')=>{
  await page.locator('[data-game-shop-kind="pack"][data-game-shop-empty="true"]').first().click();
  const picker=page.locator('#shop-catalog-picker');await picker.waitFor({state:'visible'});
  const pages=Number(await picker.locator('.collection-panel').getAttribute('data-collection-pages'));
  const item=picker.locator(`[data-collection-item="${catalogId}"]`);
  for(let seen=1;seen<pages&&await item.count()===0;seen++)await picker.locator('#shop-catalog-next').click();
  await item.click();await picker.waitFor({state:'hidden'});
  return (await record(page)).state.observed.shop.value.packOffers.at(-1).offerId;
 };
 const buy=async(page,id)=>{
  await page.locator(`[data-game-shop-offer="${id}"]`).click();
  await page.locator('#game-shop-buy').click();
  await page.waitForFunction(()=>location.hash==='#pack');
  await page.evaluate(()=>{location.hash='archive';});
  await page.waitForFunction(()=>document.body.dataset.view==='archive');
  await panel(page).waitFor({state:'visible'});
 };
 const contents=async(page,ids=['c_chariot','c_moon','c_empress'])=>{for(let index=0;index<ids.length;index++){await page.locator(`[data-pack-slot="${index}"]`).click();await page.locator(`[data-pack-tarot-index="${index}"]`).selectOption(ids[index]);}await page.locator('#pack-observe').click();await finish(page);};
 const handDialog=page=>page.locator('#pack-hand-dialog'),handCard=(page,id)=>handDialog(page).locator(`[data-pack-hand-card="${id}"]`);
 const openHand=async page=>{await page.locator('#pack-hand-open').click();await handDialog(page).waitFor({state:'visible'});};
 const saveHand=async page=>{
  await handDialog(page).locator('#pack-observe-hand').click();
  await handDialog(page).waitFor({state:'hidden'});
  assert.equal(await page.locator('#confirmation').isVisible(),false);
 };
 const hand=async(page,ids=held)=>{
  await openHand(page);for(const id of ids)await handCard(page,id).click();await saveHand(page);
 };
 const target=(page,entryId,id)=>page.locator(`[data-pack-target="${entryId}:${id}"]`),choice=(page,entryId)=>page.locator(`[data-pack-choose="${entryId}"]`);
 const openTargets=async(page,entryId)=>{
  const details=page.locator(`[data-pack-target-editor="${entryId}"]`);
  if(await details.getAttribute('open')===null)await details.locator('summary').click();
 };
 const clickTarget=async(page,entryId,id)=>{await openTargets(page,entryId);await target(page,entryId,id).click();};
 const select=async(page,entryId,ids=['8S'],twice=false)=>{await openTargets(page,entryId);for(const id of ids)await target(page,entryId,id).click();await choice(page,entryId).click();await finish(page,twice);};
 const reload=async(page)=>{await reloadWorkspace(page);await ready(page);await panel(page).waitFor({state:'visible'});};
 const actual=state=>state.observed.deck.value.cards.find(card=>card.instanceId==='8S'),entries=state=>state.phaseData.context.contents.value;
 const messages=async page=>(await page.locator('#message,#dialog-error,#pack-error,#pack-panel').allTextContents()).join(' ');
 const open=async(options={},kind='arcana-normal',cards=['c_chariot','c_moon','c_empress'])=>{const current=await session(fixture(options)),id=await add(current.page,kind);await buy(current.page,id);await contents(current.page,cards);await hand(current.page);return current;};

 // 1. Opening pays once. Transcribing offered cards and the actual drawn hand
 // are two independent observations with no Tarot use or invented draw.
 const first=await session(),p=first.page,original=(await record(p)).state,id=await add(p);let before=await raw(p),count=await writes(p);await buy(p,id);let saved=await record(p);
 assert.equal(saved.state.observed.money.value,16);assert.equal(saved.state.phaseData.context.contents.status,'unknown');assert.equal(saved.state.phaseData.context.heldCardIds.status,'unknown');assert.equal(saved.history.filter(e=>e.action?.type==='buy_pack').length,1);
 assert.deepEqual(saved.state.observed.deck,original.observed.deck);assert.deepEqual(saved.state.observed.jokerContext,original.observed.jokerContext);
 await contents(p);saved=await record(p);assert.equal(saved.state.phaseData.context.heldCardIds.status,'unknown');assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,7);assert.equal(await p.locator('[data-pack-target]').count(),0);
 before=await raw(p);count=await writes(p);
 await p.locator('#run-journey a[href="#pack"]').click();
 const arcanaScene=p.locator('#blind-screen[data-mode="pack"][data-pack-family="arcana"]');
 await arcanaScene.locator('#pack-panel').waitFor({state:'visible'});
 await openHand(p);
 assert.equal(new URL(p.url()).hash,'#pack');
 assert.equal(await p.locator('.app-header,#main').evaluateAll(nodes=>nodes.every(node=>node.hidden)),true);
 assert.equal(await arcanaScene.evaluate(scene=>getComputedStyle(scene).backgroundColor),'rgb(80, 49, 110)');
 assert.match(await handDialog(p).getAttribute('class'),/blind-deck-dialog/);
 assert.equal(await handDialog(p).locator('.blind-deck-sidebar .blind-deck-rank-row').count(),13);
 assert.equal(await handDialog(p).locator('.blind-deck-well .balatro-deck-card[data-deck-card][data-pack-hand-card]').count(),52);
 assert.equal(await handDialog(p).locator('#blind-deck-add,#blind-deck-remove,#blind-deck-save').count(),0);
 assert.deepEqual(await handDialog(p).locator('.blind-deck-row-cards').first().locator('[data-pack-hand-card]').evaluateAll(cards=>cards.map(card=>card.dataset.packHandCard)),['AS','KS','QS','JS','10S','9S','8S','7S','6S','5S','4S','3S','2S']);
 assert.equal(await handCard(p,held[0]).locator('.balatro-card-face').getAttribute('src'),'./web/assets/decks/playing-cards-hc.png');
 assert.equal(await handDialog(p).locator('#pack-observe-hand').isDisabled(),true);
 await handCard(p,held[0]).press('Space');assert.equal(await handCard(p,held[0]).getAttribute('aria-pressed'),'true');
 assert.equal(await handCard(p,held[0]).locator('.pack-hand-card-order').textContent(),'1');
 assert.equal(await handDialog(p).locator('.blind-deck-editor').count(),0);
 await handDialog(p).locator('#pack-hand-cancel').click();await handDialog(p).waitFor({state:'hidden'});
 assert.equal(await raw(p),before);assert.equal(await writes(p),count);
 await p.waitForFunction(()=>document.activeElement?.id==='pack-hand-open');
 await openHand(p);assert.equal(await handDialog(p).locator('[data-pack-hand-card][aria-pressed="true"]').count(),0);
 for(const cardId of held)await handCard(p,cardId).click();
 assert.match(await p.locator('#pack-hand-count').innerText(),/8\/8/);
 assert.equal(await handCard(p,'AS').isDisabled(),true);
 await p.screenshot({path:dir+'/desktop-hand-picker.png',fullPage:false});
 await handCard(p,'AS').evaluate(button=>button.click());
 assert.equal(await handDialog(p).locator('[data-pack-hand-card][aria-pressed="true"]').count(),8);
 await handCard(p,held.at(-1)).click();
 assert.equal(await handDialog(p).locator('#pack-observe-hand').isDisabled(),true);
 await handCard(p,held.at(-1)).click();await saveHand(p);
 await p.waitForFunction(()=>document.activeElement?.id==='pack-hand-open');
 assert.equal(await writes(p),count+1);
 assert.deepEqual(await p.locator('#pack-hand-editor [data-pack-held]').evaluateAll(cards=>cards.map(card=>card.dataset.packHeld)),held);
 saved=await record(p);assert.deepEqual(saved.state.observed,JSON.parse(before).state.observed);assert.deepEqual(saved.state.assumptions,original.assumptions);assert.deepEqual(saved.state.phaseData.context.heldCardIds,known(held));assert.equal(saved.history.at(-1).action.type,'observe_pack_hand');assert.equal(saved.state.observed.deck.value.cards.length,52);
 await p.goBack();
 await p.waitForFunction(()=>document.body.dataset.view==='archive');
 pass('opening-and-two-independent-observations',{money:16,contents:3,held,tarotsUsed:7,consumables:2,purchases:1},{money:16,contents:3,held:saved.state.phaseData.context.heldCardIds.value,tarotsUsed:7,consumables:2,purchases:1});

 // 2. Read-only targets/preview cannot write; only the recorded hand is legal.
 const firstEntry=entries(saved.state)[0].entryId;before=await raw(p);count=await writes(p);assert.equal(await target(p,firstEntry,'2C').count(),0);assert.equal(await choice(p,firstEntry).isDisabled(),true);await clickTarget(p,firstEntry,'8S');
 assert.match(await p.locator(`[data-pack-entry="${firstEntry}"] .tarot-preview`).innerText(),/Bonificación\s*→\s*8♠\s*·\s*Acero/);await p.locator(`[data-pack-entry="${firstEntry}"] .tarot-preview`).getByText('Efecto sobre tu composición',{exact:true}).click();assert.equal(await raw(p),before);assert.equal(await writes(p),count);await panel(p).screenshot({path:dir+'/desktop-preview.png'});
 await choice(p,firstEntry).click();assert.match(await p.locator('#dialog-body').innerText(),/Bonificación.*Acero/s);await p.screenshot({path:dir+'/desktop-confirmation.png',fullPage:false});await p.locator('#dialog-cancel').click();assert.equal(await raw(p),before);await choice(p,firstEntry).click();await finish(p,true);saved=await record(p);
 assert.equal(saved.state.phase,'shop');assert.equal(saved.state.observed.money.value,16);assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,8);assert.deepEqual(saved.state.observed.jokerContext.value.consumables.value,stock);assert.deepEqual(actual(saved.state),{instanceId:'8S',rank:'8',suit:'S',edition:'foil',enhancement:'steel',seal:'blue',extraChips:7,debuff:false});assert.deepEqual(saved.state.observed.deck.value.cards.filter(c=>c.instanceId!=='8S'),original.observed.deck.value.cards.filter(c=>c.instanceId!=='8S'));
 assert.equal(saved.state.observed.nextBlind.value.bossId.value,'the_club');assert.equal(saved.history.at(-1).evidence.verifiedAgainstGame,false);assert.equal(saved.history.filter(e=>e.action?.type==='choose_pack_item').length,1);assert.deepEqual(saved.state.assumptions,original.assumptions);
 pass('direct-chariot-preserves-modifiers-and-full-inventory',{money:16,tarotsUsed:8,enhancement:'steel',edition:'foil',seal:'blue',extraChips:7,futureClubDoesNotDebuff:true,previewWrites:0,consumables:2},{money:16,tarotsUsed:8,...actual(saved.state),futureClubDoesNotDebuff:true,previewWrites:0,consumables:2});

 // 3. Undo corrects the local record: it restores the open pack, not its price.
 await p.locator('#run-journey-tools > summary').click();await p.locator('#run-undo').click();saved=await record(p);assert.equal(saved.state.phase,'open_pack');assert.equal(saved.state.observed.money.value,16);assert.equal(actual(saved.state).enhancement,'bonus');assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,7);assert.deepEqual(saved.state.phaseData.context.selectedEntryIds,[]);assert.deepEqual(saved.state.phaseData.context.heldCardIds,known(held));assert.equal(saved.history.at(-1).kind,'undo');before=await raw(p);await reload(p);assert.equal(await raw(p),before);
 pass('undo-and-reload-restore-same-open-pack',{money:16,enhancement:'bonus',tarotsUsed:7,hand:held,remaining:1},{money:16,enhancement:'bonus',tarotsUsed:7,hand:saved.state.phaseData.context.heldCardIds.value,remaining:saved.state.phaseData.context.remainingChoices});await first.context.close();

 // 4. Mega reuses its actual hand after reload: steel then clubs, no redraw.
 const mega=await open({consumables:[]},'arcana-mega',['c_chariot','c_moon','c_empress','c_fool','c_soul']),m=mega.page;let content=entries((await record(m)).state);await select(m,content[0].entryId);saved=await record(m);assert.equal(saved.state.phaseData.context.remainingChoices,1);assert.deepEqual(saved.state.phaseData.context.heldCardIds,known(held));assert.equal(await m.locator('#pack-hand-open').count(),0);before=await raw(m);await reload(m);assert.equal(await raw(m),before);assert.equal(await m.locator('#pack-edit-contents').count(),0);
 assert.match(await target(m,content[1].entryId,'8S').getAttribute('aria-label'),/Acero/);await select(m,content[1].entryId);saved=await record(m);assert.equal(saved.state.phase,'shop');assert.equal(saved.state.observed.money.value,12);assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,9);assert.deepEqual(saved.state.observed.jokerContext.value.consumables.value,[]);assert.deepEqual(actual(saved.state),{instanceId:'8S',rank:'8',suit:'C',edition:'foil',enhancement:'steel',seal:'blue',extraChips:7,debuff:false});assert.equal(saved.history.filter(e=>e.action?.type==='observe_pack_hand').length,1);assert.equal(saved.history.filter(e=>e.action?.type==='choose_pack_item').length,2);
 pass('mega-same-hand-and-two-direct-uses-across-reload',{money:12,tarotsUsed:9,suit:'C',enhancement:'steel',handObservations:1,consumables:0},{money:12,tarotsUsed:9,suit:actual(saved.state).suit,enhancement:actual(saved.state).enhancement,handObservations:1,consumables:0});await mega.context.close();

 // 5. Skipping after one Mega use keeps that change and grants Red Card +3.
 const partial=await open({red:true},'arcana-mega',['c_chariot','c_moon','c_empress','c_sun','c_world']),r=partial.page;content=entries((await record(r)).state);await select(r,content[0].entryId);await r.locator('#pack-skip').click();await finish(r,true);saved=await record(r);assert.equal(saved.state.phase,'shop');assert.equal(saved.state.observed.money.value,12);assert.equal(actual(saved.state).enhancement,'steel');assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,8);assert.equal(saved.state.observed.jokers.value[0].counters.mult.value,3);assert.equal(saved.history.filter(e=>e.action?.type==='skip_open_pack').length,1);
 pass('partial-mega-skip-keeps-use-and-red-card-growth',{money:12,tarotsUsed:8,steel:true,redMult:3,skips:1},{money:12,tarotsUsed:8,steel:true,redMult:saved.state.observed.jokers.value[0].counters.mult.value,skips:1});await partial.context.close();

 // 6. Unsupported observed Soul/Fool do not block an independent legal use.
 const unsupported=await open({},'arcana-jumbo',['c_soul','c_fool','c_chariot','c_moon','c_empress']),u=unsupported.page;content=entries((await record(u)).state);before=await raw(u);assert.deepEqual(content.slice(0,2).map(e=>e.kind),['unsupported','unsupported']);assert.equal(await choice(u,content[0].entryId).isDisabled(),true);assert.equal(await choice(u,content[1].entryId).isDisabled(),true);assert.match(await messages(u),/no.*implementad|todavía.*implementad|no compatible/i);assert.equal(await raw(u),before);await select(u,content[2].entryId);saved=await record(u);assert.equal(saved.state.phase,'shop');assert.equal(saved.state.observed.money.value,14);assert.equal(actual(saved.state).enhancement,'steel');
 pass('unsupported-observation-does-not-block-supported-choice',{unsupported:['c_soul','c_fool'],selected:'c_chariot',money:14},{unsupported:content.slice(0,2).map(e=>e.catalogId),selected:saved.history.at(-1).action.entryId,money:14});await unsupported.context.close();

 // 7. Too many targets stay visibly invalid; deck cards outside this hand
 // are not targets. No silent clipping or hypothetical card substitution.
 const invalid=await open(),i=invalid.page;content=entries((await record(i)).state);const empress=content[2].entryId;before=await raw(i);count=await writes(i);await openTargets(i,empress);for(const cardId of held.slice(0,3))await target(i,empress,cardId).click();assert.equal(await choice(i,empress).isDisabled(),true);assert.match(await i.locator(`[data-pack-entry="${empress}"] .tarot-preview`).innerText(),/entre 1 y 2/);assert.equal(await target(i,empress,'2C').count(),0);assert.equal(await raw(i),before);assert.equal(await writes(i),count);await target(i,empress,'KS').click();await choice(i,empress).click();await finish(i);saved=await record(i);assert.equal(actual(saved.state).enhancement,'mult');assert.equal(saved.state.observed.deck.value.cards.find(c=>c.instanceId==='8H').enhancement,'mult');assert.equal(saved.state.observed.deck.value.cards.find(c=>c.instanceId==='KS').enhancement,'none');assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,8);
 pass('target-count-and-hand-membership',{maxEmpress:2,threeRejected:true,outsideHandUnavailable:true,changed:['8S','8H'],unchangedKing:true},{maxEmpress:2,threeRejected:true,outsideHandUnavailable:true,changed:saved.history.at(-1).action.targetCardIds,unchangedKing:true});await invalid.context.close();

 // 8. Failed storage is atomic, retry is one record, replay is rejected.
 const quota=await open(),q=quota.page;content=entries((await record(q)).state);await clickTarget(q,content[0].entryId,'8S');await choice(q,content[0].entryId).click();await q.locator('#performed').check();before=await raw(q);count=await writes(q);await q.evaluate(()=>window.__arcanaFailWrite=true);await q.locator('#dialog-accept').click();assert.equal(await raw(q),before);assert.equal(await writes(q),count);assert.equal(await q.locator('#confirmation').isVisible(),true);assert.match(await messages(q),/guard|almacen|persist|cuota/i);await q.evaluate(()=>window.__arcanaFailWrite=false);await q.locator('#dialog-accept').click();await q.locator('#confirmation').waitFor({state:'hidden'});assert.equal(await writes(q),count+1);saved=await record(q);assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,8);
 const duplicate=await q.evaluate(async({url,key})=>{const {createConfirmedStore,analysisBinding}=await import(url),store=createConfirmedStore(()=>localStorage),loaded=store.load();if(!loaded.ok)throw Error('load');const last=loaded.value.history.at(-1),before=localStorage.getItem(key),result=store.confirm({confirmationId:last.id,confirmed:true,expected:analysisBinding(loaded.value.state),updatedAt:'2026-10-18T19:01:00Z',action:last.action});return {ok:result.ok,code:result.ok?null:result.errors[0].code,unchanged:localStorage.getItem(key)===before};},{url:new URL('dist/src/storage/confirmed-store.js',origin).href,key});assert.deepEqual(duplicate,{ok:false,code:'duplicate_confirmation',unchanged:true});
 pass('quota-retry-and-duplicate-confirmation',{failedWriteChangedRecord:false,retryWrites:1,tarotsUsed:8,duplicateRejected:true},{failedWriteChangedRecord:false,retryWrites:1,tarotsUsed:8,duplicateRejected:true});await quota.context.close();

 // 9. A stale target-confirmation cannot overwrite a newer observed balance.
 const stale=await open(),s=stale.page;content=entries((await record(s)).state);await clickTarget(s,content[0].entryId,'8S');await choice(s,content[0].entryId).click();await s.locator('#performed').check();
 const corrected=await s.evaluate(async({url,key})=>{const {createConfirmedStore,analysisBinding}=await import(url),store=createConfirmedStore(()=>localStorage),loaded=store.load();if(!loaded.ok)throw Error('load');const result=store.correct({confirmationId:'external-arcana-balance',confirmed:true,expected:analysisBinding(loaded.value.state),updatedAt:'2026-10-18T19:00:00Z',patch:{money:{status:'known',source:'manual',value:15}},reason:'Synthetic observed balance correction.'});if(!result.ok)throw Error(JSON.stringify(result.errors));return localStorage.getItem(key);},{url:new URL('dist/src/storage/confirmed-store.js',origin).href,key});await s.locator('#dialog-accept').click();assert.equal(await raw(s),corrected);assert.match(await messages(s),/cambi|revisi|recarga|recalcula/i);await s.locator('#dialog-cancel').click();await reload(s);assert.equal(actual((await record(s)).state).enhancement,'bonus');await select(s,content[0].entryId);saved=await record(s);assert.equal(saved.state.observed.money.value,15);assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,8);
 pass('stale-choice-rejected-before-recalculated-confirmation',{newMoney:15,staleChangedCard:false,finalMoney:15,tarotsUsed:8},{newMoney:15,staleChangedCard:false,finalMoney:15,tarotsUsed:8});await stale.context.close();

 // 10. Mobile is emulation. A second tab may preview but cannot record uses.
 const mobile=await session(fixture(),{width:390,height:844}),v=mobile.page,mobileId=await add(v);await buy(v,mobileId);await contents(v);await openHand(v);
 for(const cardId of held)await handCard(v,cardId).click();
 assert.equal(await v.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await v.screenshot({path:dir+'/mobile-hand-picker.png',fullPage:false});await saveHand(v);
 content=entries((await record(v)).state);before=await raw(v);await clickTarget(v,content[0].entryId,'8S');assert.equal(await v.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await panel(v).screenshot({path:dir+'/mobile-preview.png'});await v.screenshot({path:dir+'/mobile-page.png',fullPage:false});await choice(v,content[0].entryId).click();assert.equal(await v.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await v.screenshot({path:dir+'/mobile-confirmation.png',fullPage:false});await v.locator('#dialog-cancel').click();assert.equal(await raw(v),before);
 const reader=await mobile.context.newPage();watch(reader);await openWorkspace(reader,new URL('#archive',origin.href).href);await reader.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Modo lectura'));await panel(reader).waitFor({state:'visible'});await clickTarget(reader,content[0].entryId,'8S');assert.match(await reader.locator(`[data-pack-entry="${content[0].entryId}"] .tarot-preview`).innerText(),/Acero/);assert.equal(await choice(reader,content[0].entryId).isDisabled(),true);assert.equal(await reader.locator('#pack-skip').isDisabled(),true);assert.equal(await reader.locator('#pack-hand-open').isDisabled(),true);assert.equal(await raw(reader),before);
 pass('mobile390-readonly-target-preview-no-writes',{mobileOverflow:false,readerPreview:true,readerWritesAllowed:false,physicalAndroid:false},{mobileOverflow:false,readerPreview:true,readerWritesAllowed:false,physicalAndroid:false});await mobile.context.close();

 assert.equal(report.cases.length,10);assert.deepEqual(report.pageErrors,[]);report.status='passed';await writeFile(dir+'/report.json',JSON.stringify(report,null,2)+'\n');console.log('PASS Arcana',report.cases.length,'browser groups; synthetic observations, not gameplay');
}catch(error){report.status='failed';report.error=error.stack||String(error);await writeFile(dir+'/report.json',JSON.stringify(report,null,2)+'\n');if(lastPage&&!lastPage.isClosed())await lastPage.screenshot({path:dir+'/failed.png',fullPage:true}).catch(()=>{});throw error;}
finally{await browser?.close();server?.kill();}

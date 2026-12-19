import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {createNewRun} from '../dist/src/run/start.js';
import {logicalBounds} from './ui-logical-bounds.mjs';

// Synthetic UI/persistence evidence; not a direct observation of Balatro.
const port='4228',origin=process.env.BLIND_SCREEN_ORIGIN??`http://127.0.0.1:${port}/`,key='balatro-advisor.confirmed.v1',dir='docs/evidencia/blind-screen';
await mkdir(dir,{recursive:true});
const report={date:new Date().toISOString(),gameObservation:false,physicalAndroid:false,origin,cases:[],pageErrors:[]};
const pass=id=>{report.cases.push({id,status:'passed'});console.log('PASS',id);};
const server=process.env.BLIND_SCREEN_ORIGIN?null:spawn(process.execPath,['dist/src/server.js'],{env:{...process.env,PORT:port},stdio:'pipe',windowsHide:true});
let browser,lastPage;
try{
 if(server)await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Blind screen server timeout')),15000);server.stdout.on('data',s=>{if(String(s).includes('Balatro Advisor local')){clearTimeout(timer);resolve();}});server.on('error',reject);});
 browser=await chromium.launch({channel:'chrome',headless:true});
 const session=async(viewport={width:1280,height:720},saved=null,gateWorker=false)=>{
  const context=await browser.newContext({viewport,reducedMotion:'reduce',hasTouch:true,isMobile:true});
  await context.addInitScript(({key,saved})=>{if(saved&&localStorage.getItem(key)===null)localStorage.setItem(key,saved);window.__blindFail=false;const set=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k===key&&window.__blindFail)throw new DOMException('Synthetic quota failure','QuotaExceededError');return set.call(this,k,v);};},{key,saved});
  if(gateWorker)await context.addInitScript(()=>{
   const NativeWorker=Worker;
   window.__survivalJobs=[];
   window.Worker=class extends NativeWorker{
    constructor(url,options){
     super(url,options);
     if(new URL(url,location.href).pathname.endsWith('/blind-survival-worker.js')){
      this.job={worker:this,stopped:false,release:null};
      window.__survivalJobs.push(this.job);
     }
    }
    postMessage(...args){
     if(this.job){this.job.release=()=>super.postMessage(...args);return;}
     super.postMessage(...args);
    }
    terminate(){if(this.job)this.job.stopped=true;super.terminate();}
   };
  });
  const page=await context.newPage();lastPage=page;page.on('pageerror',e=>report.pageErrors.push(e.message));await page.goto(origin);await page.waitForFunction(()=>location.hash==='#menu'&&document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));return {context,page};
 };
 const raw=p=>p.evaluate(k=>localStorage.getItem(k),key),record=async p=>JSON.parse(await raw(p));
 const scene=p=>p.evaluate(()=>{
  const board=document.getElementById('blind-screen'),canvas=document.getElementById('blind-background');
  return {
   hash:location.hash,
   view:document.body.dataset.view,
   mode:board.dataset.mode,
   boardVisible:board.checkVisibility(),
   canvasVisible:canvas.checkVisibility(),
   menuVisible:document.getElementById('menu-view').checkVisibility(),
   color:getComputedStyle(board).backgroundColor,
   filter:getComputedStyle(canvas).filter,
  };
 });
 const fillsHeight=async p=>{const height=await p.locator('#app-viewport').evaluate(e=>e.clientHeight),[sidebar,...cards]=await p.locator('.blind-sidebar,.blind-card').evaluateAll(logicalBounds);assert.ok(Math.abs(sidebar.top)<=1&&Math.abs(sidebar.bottom-height)<=1,'Sidebar reaches both viewport edges');for(const card of cards)assert.ok(Math.abs(card.bottom-height)<=1,'Blind column reaches the viewport bottom');};
 const start=async(p,deck='red')=>{await p.locator('#menu-play').click();await p.locator(`#setup-deck-dots input[value="${deck}"]`).check();await p.locator('#setup-play').click();await p.waitForFunction(()=>document.body.dataset.view==='blind');assert.equal(await p.locator('#confirmation').isVisible(),false);await p.locator('.blind-art[data-blind=small][data-art-status=loaded]').waitFor();};
 const tag=async(p,kind,id)=>{await p.locator(`[data-tag-slot=${kind}]`).click();await p.locator(`[data-tag-choice=${id}]`).click();await p.locator('#blind-picker').waitFor({state:'hidden'});};
 const main=await session(),p=main.page;await start(p);
 await fillsHeight(p);
 assert.equal(await p.locator('#blind-hands').innerText(),'4');assert.equal(await p.locator('#blind-discards').innerText(),'4');assert.equal(await p.locator('#blind-money').innerText(),'$4');assert.equal(await p.locator('#blind-round').innerText(),'0');
 assert.equal(await p.locator('[data-kind=small] .blind-score-target').innerText(),'300');assert.equal(await p.locator('[data-kind=big] .blind-score-target').innerText(),'450');assert.equal(await p.locator('[data-kind=boss] .blind-score-target').innerText(),'—');
 assert.equal(await p.locator('[data-tag-slot][data-empty=true]').count(),2);assert.equal(await p.locator('[data-tag-slot=small]').evaluate(e=>getComputedStyle(e).borderTopStyle),'dashed');assert.equal(await p.locator('#blind-select-big').isDisabled(),true);assert.equal(await p.locator('#blind-skip-big').isDisabled(),true);
 const initial=await record(p);await p.locator('[data-tag-slot=small]').click();await p.locator('#blind-picker').waitFor();await p.keyboard.press('Escape');await p.locator('#blind-picker').waitFor({state:'hidden'});assert.deepEqual(await record(p),initial,'Browsing a picker never changes recorded facts');
 for(const [selector,dialogId] of [['#blind-jokers','#owned-joker-add-dialog'],['.blind-consumable-tray','#owned-consumables-dialog']]){
  const tray=p.locator(selector);assert.equal(await tray.locator('a').count(),0);assert.equal(await tray.locator('.blind-owned-card,.blind-owned-consumable').count(),0);assert.equal(await tray.locator('button.blind-tray-add').count(),0,'T05: + tray buttons are removed');
  await tray.click();assert.equal(await p.evaluate(()=>location.hash),'#blind');
  await p.locator(dialogId).waitFor({state:'visible'});
  await p.keyboard.press('Escape');await p.locator(dialogId).waitFor({state:'hidden'});
 }
 assert.deepEqual(await record(p),initial,'Opening and dismissing add-item selectors from empty trays does not save anything');
 // Clicking #blind-deck opens the Mazo actual modal right on #blind instead of navigating to #table:
 await p.locator('#blind-deck').hover();
 assert.equal(await p.locator('#blind-deck').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)','Hovering #blind-deck paints no background box');
 await p.locator('#blind-deck').click();
 assert.equal(await p.evaluate(()=>location.hash),'#blind','Clicking the deck never leaves #blind for #table');
 const deckModal=p.locator('#blind-deck-dialog');
 await deckModal.waitFor({state:'visible'});
 assert.equal(await deckModal.locator('#blind-deck-title').innerText(),'Mazo completo');
 assert.equal(await deckModal.locator('.blind-deck-base-title').innerText(),'Cartas base');
 assert.equal(await deckModal.locator('.blind-deck-rank-row').count(),13);
 assert.equal(await deckModal.locator('.blind-deck-suit-row').count(),4);
 assert.equal(await deckModal.locator('[data-deck-card]').count(),52);
 await deckModal.locator('[data-deck-card="AS"]').hover();
 assert.equal(await deckModal.locator('[data-deck-card="AS"]').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)','Hovering a playing card never paints salmon');
 await p.evaluate(()=>Promise.all([...document.querySelectorAll('#blind-deck-dialog img')].map(img=>img.complete?Promise.resolve():new Promise(r=>{img.onload=img.onerror=r;}))));
 await p.mouse.move(10,10);
 await p.screenshot({path:dir+'/full-deck-modal.png'});
 await p.locator('#blind-deck-close').click();
 await deckModal.waitFor({state:'hidden'});
 assert.deepEqual(await record(p),initial,'Inspecting the current deck modal is read-only');
 // Editing and restoring a card inside Mazo actual updates the saved deck in place:
 await p.locator('#blind-deck').click();
 await deckModal.waitFor({state:'visible'});
 await deckModal.locator('[data-deck-card="AS"]').click();
 await deckModal.locator('#blind-deck-card-enhancement').selectOption('steel');
 await deckModal.locator('#blind-deck-save').click();
 assert.equal(await deckModal.locator('[data-deck-card="AS"]').getAttribute('data-enhancement'),'steel');
 await p.locator('#blind-deck-close').click();
 await deckModal.waitFor({state:'hidden'});

 // Verify Balatro Options modal (#blind-options-dialog) and its functional sub-views:
 const blindScene=await scene(p);
 assert.equal(blindScene.mode,'select');assert.equal(blindScene.boardVisible,true);assert.equal(blindScene.canvasVisible,true);assert.equal(blindScene.menuVisible,false);
 await p.locator('#blind-options').click();
 const optionsModal=p.locator('#blind-options-dialog');
 await optionsModal.waitFor({state:'visible'});
 assert.deepEqual(await scene(p),blindScene,'Options preserves the blind canvas and route');
 assert.deepEqual(
  await optionsModal.locator('.blind-options-action-btn').allInnerTexts(),
  ['Ajustes','Nueva partida','Menú principal','Estadísticas','Colección','Personalizar mazo'],
 );
 await optionsModal.locator('#blind-options-settings').hover();
 assert.notEqual(
  await optionsModal.locator('#blind-options-settings').evaluate(el=>getComputedStyle(el).backgroundColor),
  'rgb(255, 151, 130)',
  'Options buttons never paint salmon hover',
 );
 await p.mouse.move(10,10);
 await p.screenshot({path:dir+'/options-modal.png'});
 // Stats sub-view shows live run facts and undoes the synthetic AS steel edit:
 await optionsModal.locator('#blind-options-stats').click();
 assert.match(await optionsModal.innerText(),/Baraja\s+Baraja roja/);
 await optionsModal.locator('#blind-options-undo').click();
 await optionsModal.locator('#blind-options-sub-back').click();
 // Collection opens over the run and returns to Options when clicking Volver on Home:
 await optionsModal.locator('#blind-options-collection').click();
 await p.locator('#collection-view').waitFor({state:'visible'});
 assert.deepEqual(await scene(p),blindScene,'Collection uses the existing blind backdrop');
 await p.locator('[data-collection-category="tarot"]').click();
 assert.deepEqual(await scene(p),blindScene,'Collection categories preserve the backdrop');
 await p.keyboard.press('Escape');
 await p.locator('#collection-back').click();
 await p.locator('#collection-view').waitFor({state:'hidden'});
 await optionsModal.waitFor({state:'visible'});
 await p.waitForFunction(()=>document.activeElement?.id==='blind-options-collection');
 // Customize Deck opens #blind-deck-dialog and returns to Options on Volver:
 await optionsModal.locator('#blind-options-deck').click();
 await deckModal.waitFor({state:'visible'});
 await p.locator('#blind-deck-close').click();
 await deckModal.waitFor({state:'hidden'});
 await optionsModal.waitFor({state:'visible'});
 await p.waitForFunction(()=>document.activeElement?.id==='blind-options-deck');
 await optionsModal.locator('#blind-options-close').click();
 await optionsModal.waitFor({state:'hidden'});
 await p.waitForFunction(()=>document.activeElement?.id==='blind-options');

 // Verify Balatro Run Info modal (#run-info-dialog) across all 3 tabs:
 await p.locator('#blind-run-info').click();
 const runInfoModal=p.locator('#run-info-dialog');
 await runInfoModal.waitFor({state:'visible'});
 assert.equal(await p.evaluate(()=>location.hash),'#blind','Run Info opens as a modal on #blind');
 assert.deepEqual(
  await runInfoModal.locator('[role="tab"]').allInnerTexts(),
  ['Manos de póker','Ciegas','Vales'],
 );
 assert.equal(await runInfoModal.locator('[data-hand-row]').count(),9);
 assert.match(await runInfoModal.locator('[data-hand-row="straight_flush"]').innerText(),/niv\.1[\s\S]*Escalera de color[\s\S]*100[\s\S]*8[\s\S]*0/);
 await p.mouse.move(10,10);
 await p.screenshot({path:dir+'/run-info-hands.png'});
 // Functional inline Poker Hand edit (click row/level -> live preview -> click yellow count -> Enter):
 assert.equal(await runInfoModal.locator('#run-hand-editor').count(),0,'Bottom popup hand editor is removed');
 assert.equal(await runInfoModal.locator('.run-hand-secret-bar,[data-secret-hand]').count(),0,'Secret hand reveal buttons are removed');
 await runInfoModal.locator('[data-hand-level="straight"]').hover();
 assert.notEqual(await runInfoModal.locator('[data-hand-level="straight"]').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 151, 130)','Hand level button does not inherit salmon hover');
 await runInfoModal.locator('[data-hand-count="straight"]').hover();
 assert.notEqual(await runInfoModal.locator('[data-hand-count="straight"]').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 151, 130)','Hand count button does not inherit salmon hover');
 const beforeHandEdit=await raw(p);
 await runInfoModal.locator('[data-hand-row="straight"]').click();
 assert.equal(await runInfoModal.locator('#run-hand-editor').count(),0,'Clicking a hand edits inline without opening a popup menu');
 await runInfoModal.locator('#run-hand-level-input').waitFor({state:'visible'});
 await runInfoModal.locator('#run-hand-level-input').fill('2');
 assert.equal(await runInfoModal.locator('[data-hand-row="straight"] .run-hand-chips').innerText(),'60','Typing level live-previews chips');
 assert.equal(await runInfoModal.locator('[data-hand-row="straight"] .run-hand-mult').innerText(),'7','Typing level live-previews mult');
 assert.equal(await raw(p),beforeHandEdit,'Typing level inline does not write before committing');
 await p.screenshot({path:dir+'/run-info-hands-edit-level.png'});
 await runInfoModal.locator('[data-hand-count="straight"]').click();
 await runInfoModal.locator('#run-hand-count-input').waitFor({state:'visible'});
 assert.equal(await runInfoModal.locator('[data-hand-level="straight"]').innerText(),'niv.2','Clicking count saves the edited level and switches inline in one click');
 await runInfoModal.locator('#run-hand-count-input').fill('2');
 await p.screenshot({path:dir+'/run-info-hands-edit-count.png'});
 await runInfoModal.locator('#run-hand-count-input').press('Enter');
 await runInfoModal.locator('#run-hand-count-input').waitFor({state:'hidden'});
 assert.match(await runInfoModal.locator('[data-hand-row="straight"]').innerText(),/niv\.2[\s\S]*60[\s\S]*7[\s\S]*2/);
 const afterStraightEdit=await raw(p);
 await runInfoModal.locator('[data-hand-level="pair"]').click();
 await runInfoModal.locator('#run-hand-level-input').fill('9');
 await runInfoModal.locator('#run-hand-level-input').press('Escape');
 await runInfoModal.locator('#run-hand-level-input').waitFor({state:'hidden'});
 assert.equal(await runInfoModal.isVisible(),true,'Escape cancels inline edit without closing Run Info');
 assert.equal(await raw(p),afterStraightEdit,'Escape cancels inline hand edit without writing storage');
 assert.equal(await runInfoModal.locator('[data-hand-level="pair"]').innerText(),'niv.1');
 // Tab 2: Ciegas
 await runInfoModal.locator('#run-info-tab-blinds').click();
 assert.equal(await runInfoModal.locator('[data-blind-col]').count(),3);
 assert.match(await runInfoModal.locator('[data-blind-col="small"]').innerText(),/Próxima[\s\S]*Ciega pequeña[\s\S]*300[\s\S]*Premio salto/);
 await p.evaluate(()=>Promise.all([...document.querySelectorAll('#run-info-dialog img')].map(img=>img.complete?Promise.resolve():new Promise(r=>{img.onload=img.onerror=r;}))));
 await p.mouse.move(10,10);
 await p.screenshot({path:dir+'/run-info-blinds.png'});
 // Tab 3: Vales
 await runInfoModal.locator('#run-info-tab-vouchers').click();
 assert.match(await runInfoModal.locator('#run-info-panel-vouchers').innerText(),/Ningún vale canjeado en esta partida/);
 await p.mouse.move(10,10);
 await p.screenshot({path:dir+'/run-info-vouchers.png'});
 await runInfoModal.locator('#run-info-close').click();
 await runInfoModal.waitFor({state:'hidden'});

 // Reset to initial so the rest of main's assertions start from clean initial state:
 await p.evaluate(({key,rawValue})=>{localStorage.setItem(key,rawValue);window.dispatchEvent(new StorageEvent('storage',{key,newValue:rawValue,storageArea:localStorage}));},{key,rawValue:JSON.stringify(initial)});
 pass('direct-start-and-literal-red-initial-values-not-copied-from-image');
 const undo=p.locator('#blind-undo'),redo=p.locator('#blind-redo');
 assert.equal(await undo.isDisabled(),true);assert.equal(await redo.isDisabled(),true);
 const [anteCell,roundCell,undoBox,redoBox]=await p.locator('.blind-hud :is(.blind-stat.ante,.blind-stat:has(#blind-round),.blind-history-control)').evaluateAll(logicalBounds);
 assert.ok(undoBox.top>=anteCell.bottom&&redoBox.top>=roundCell.bottom,'History arrows sit below Ante and Ronda');
 await tag(p,'small','tag_investment');await tag(p,'big','tag_rare');
 const beforeUndo=await record(p);
 await undo.click();assert.equal((await record(p)).state.blindTags.length,1);
 await undo.click();assert.deepEqual((await record(p)).state.blindTags,initial.state.blindTags);
 assert.equal(await undo.isDisabled(),true);
 await redo.click();assert.equal((await record(p)).state.blindTags.length,1);
 await redo.click();assert.deepEqual((await record(p)).state.blindTags,beforeUndo.state.blindTags);
 assert.equal(await redo.isDisabled(),true);
 await undo.click();await tag(p,'big','tag_uncommon');assert.equal(await redo.isDisabled(),true,'A new change closes the old redo branch');
 assert.equal(await p.evaluate(()=>location.hash),'#blind');
 await p.evaluate(({key,rawValue})=>{localStorage.setItem(key,rawValue);window.dispatchEvent(new StorageEvent('storage',{key,newValue:rawValue,storageArea:localStorage}));},{key,rawValue:JSON.stringify(initial)});
 pass('history-arrows-undo-redo-and-start-new-branches');
 const beforeAdvice=await raw(p);
 await p.locator('#blind-compare').click();await p.locator('#blind-risk').selectOption('tight');
 await p.locator('#dialog-accept').click();await p.locator('#confirmation').waitFor({state:'hidden'});
 assert.equal(await p.locator('.blind-speech strong').innerText(),'Juega');
 assert.match(await p.locator('.blind-speech p').innerText(),/justo/i);
 assert.equal(await p.locator('.blind-speech small').count(),0,'The brief advice has no orientation footer');
 assert.equal(await p.locator('.blind-speech').getAttribute('title'),null,'Hovering does not open the removed wall of text');
 assert.ok((await p.locator('.blind-speech p').innerText()).length<=120,'The advice stays short enough for the fixed speech bubble');
 const titleColor=await p.locator('.blind-speech strong').evaluate(element=>getComputedStyle(element).color);
 const [red,green]=titleColor.match(/[\d.]+/g).map(Number);assert.ok(red<green,'Advice headings use the dark speech color rather than red');
 assert.equal(await raw(p),beforeAdvice,'Comparing before selection never enters the blind or writes the player assessment');
 pass('preselection-risk-reaches-the-fixed-adviser-without-writing');

 await tag(p,'big','tag_rare');let saved=await record(p);assert.equal(saved.state.phaseData.skipTag.status,'unknown');assert.equal(saved.state.blindTags[0].kind,'big');assert.equal(saved.state.blindTags[0].tag.value,'tag_rare');assert.equal(saved.state.observed.money.value,4);assert.equal(saved.state.phase,'blind_select');assert.equal(await p.locator('#blind-round').innerText(),'0');
 await tag(p,'small','tag_investment');saved=await record(p);assert.equal(saved.state.phaseData.skipTag.value,'tag_investment');assert.equal(saved.state.observed.money.value,4);assert.equal(saved.state.blindTags.find(t=>t.kind==='big').tag.value,'tag_rare');
 assert.equal(saved.state.observed.nextBlind.value.ante,1);assert.equal(saved.state.observed.nextBlind.value.kind,'small');assert.equal(saved.state.observed.visibleBoss.status,'unknown');
 const investmentSave=await raw(p),investmentReason=await p.locator('.blind-speech p').innerText();
 assert.equal(await p.locator('.blind-speech strong').innerText(),'Juega');
 assert.match(investmentReason,/Inversión.*\$25.*Registra el jefe/);
 assert.ok(investmentReason.length<=120,'Unknown-boss Investment advice stays brief enough for the fixed speech bubble');
 await p.locator('#blind-compare').click();await p.locator('#dialog-accept').click();await p.locator('#confirmation').waitFor({state:'hidden'});
 assert.equal(await raw(p),investmentSave,'The visible advice and its details never change the saved run');
 await p.locator('#blind-boss-picker').click();await p.locator('[data-boss-choice=the_hook]').click();await p.locator('#blind-picker').waitFor({state:'hidden'});
 assert.equal((await record(p)).state.observed.visibleBoss.value.bossId.value,'the_hook');
 await p.locator('.blind-speech[aria-busy=false]').waitFor();
 assert.match(await p.locator('.blind-speech strong').innerText(),/^(Juega|Salta)$/);
 assert.ok((await p.locator('.blind-speech p').innerText()).length<=120);
 await p.locator('#blind-compare').click();await p.locator('#blind-boss-estimate[data-status=estimated]').waitFor();
 await p.locator('#dialog-accept').click();await p.locator('#confirmation').waitFor({state:'hidden'});
 await p.screenshot({path:dir+'/investment-advice.png'});
 pass('early-investment-shows-brief-advice-and-simulates-the-hook-when-known');
 const before=await raw(p);await p.locator('[data-tag-slot=small]').click();await p.evaluate(()=>window.__blindFail=true);await p.locator('[data-tag-choice=tag_uncommon]').click();assert.equal(await raw(p),before);assert.equal(await p.locator('#blind-picker').isVisible(),true);assert.match(await p.locator('#blind-picker .error').innerText(),/guardar|almacenamiento/i);await p.evaluate(()=>window.__blindFail=false);await p.locator('[data-tag-choice=tag_uncommon]').click();await p.locator('#blind-picker').waitFor({state:'hidden'});assert.equal((await record(p)).state.phaseData.skipTag.value,'tag_uncommon');
 pass('current-and-upcoming-tags-stay-independent-atomic-save-failure-and-retry');
 assert.equal(await p.locator('.blind-speech strong').innerText(),'Salta');

 await p.locator('[data-tag-slot=big]').click();await p.locator('[data-tag-choice=tag_orbital]').click();
 await p.locator('[data-orbital-hand=pair]').click();await p.locator('#blind-picker').waitFor({state:'hidden'});
 saved=await record(p);assert.equal(saved.state.phaseData.skipTag.value,'tag_uncommon');
 assert.equal(saved.state.blindTags.find(t=>t.kind==='big').orbitalHand.value,'pair');
 assert.match(await p.locator('[data-tag-slot=big]').getAttribute('aria-label'),/pareja/i);
 await tag(p,'big','tag_rare');
 pass('orbital-records-the-target-and-leaves-current-advice-intact');

 await p.locator('#blind-boss-picker').click();await p.locator('[data-boss-choice=the_window]').click();await p.locator('#blind-picker').waitFor({state:'hidden'});saved=await record(p);assert.equal(saved.state.observed.visibleBoss.value.bossId.value,'the_window');assert.equal(saved.state.observed.visibleBoss.value.target.value,600);assert.equal(saved.state.observed.visibleBoss.value.reward.value,5);assert.equal(saved.state.observed.nextBlind.value.kind,'small');assert.equal(saved.state.observed.money.value,4);assert.match(await p.locator('[data-kind=boss] .blind-boss-effect').innerText(),/Diamantes/);
 await p.locator('[data-kind=boss] .blind-art[data-art-status=loaded]').waitFor();
 const effectBox=await p.locator('.blind-boss-effect').boundingBox(),labelBox=await p.locator('[data-kind=boss] .blind-amounts>span').first().boundingBox();assert.ok(effectBox.y+effectBox.height<=labelBox.y,'Boss effect and score label must not overlap');assert.equal(await p.locator('.blind-boss-effect').evaluate(e=>e.scrollHeight<=e.clientHeight),true,'Boss text fits its own box');
 const upBox=await p.locator('.blind-up-ante').boundingBox(),cardBox=await p.locator('[data-kind=boss]').boundingBox();assert.ok(upBox.y+upBox.height<=cardBox.y+cardBox.height,'Boss footer remains inside its card');await p.screenshot({path:dir+'/desktop.png'});
 const savedRaw=await raw(p);await p.reload();await p.waitForFunction(()=>location.hash==='#menu');assert.equal(await raw(p),savedRaw);await p.locator('#menu-play').click();await p.locator('#setup-tab-continue').click();await p.locator('#setup-play').click();await p.waitForFunction(()=>document.body.dataset.view==='blind');assert.equal(await raw(p),savedRaw);assert.equal(await p.locator('[data-tag-slot=big] .tag-art').getAttribute('data-tag'),'tag_rare');
 pass('observed-boss-fills-verified-metadata-reload-menu-and-continue-preserve-data');

 // Selection records entry directly; the cash-out form does not yet grant a win or money.
 await p.locator('#blind-select-small').click();await p.locator('#round-cashout').waitFor();assert.equal(await p.locator('#confirmation').isVisible(),false);assert.equal((await record(p)).state.phase,'in_round');assert.equal((await record(p)).state.observed.money.value,4);assert.equal(await p.locator('#round-cashout-hands').inputValue(),'');assert.equal(await p.locator('#blind-round').innerText(),'1');
 pass('select-opens-cashout-without-granting-a-win-or-income');await main.context.close();

 const orbital=await session(),o=orbital.page;await start(o,'checkered');
 for(const [hand,expected] of [['pair','Juega'],['flush','Salta']]){
  await o.locator('[data-tag-slot=small]').click();await o.locator('[data-tag-choice=tag_orbital]').click();
  await o.locator(`[data-orbital-hand=${hand}]`).click();await o.locator('#blind-picker').waitFor({state:'hidden'});
  assert.equal(await o.locator('.blind-speech strong').innerText(),expected);
  assert.match(await o.locator('.blind-speech p').innerText(),/Color/);
  assert.equal((await record(o)).state.observed.nextBlind.value.kind,'small');
 }
 await orbital.context.close();pass('orbital-matches-the-recorded-hand-to-checkered-composition');

 const pendingRun=createNewRun({runId:'guide-background-worker',updatedAt:'2026-11-10T12:00:00Z',deckId:'red',profileConfirmed:true});
 assert.equal(pendingRun.ok,true);
 const strong=pendingRun.value,known=value=>({status:'known',source:'manual',value});
 strong.phaseData.skipTag=known('tag_investment');
 strong.observed.visibleBoss=known({ante:1,kind:'boss',bossId:known('the_hook'),target:known(600),reward:known(5)});
 strong.observed.deck=known({cards:Array.from({length:8},(_,i)=>({instanceId:'ace-'+i,rank:'A',suit:'S',enhancement:'none',seal:'none',edition:'base',extraChips:0}))});
 const initialStrong=JSON.stringify({schemaVersion:'confirmed-2',initialState:strong,state:strong,history:[]});
 const worker=await session(undefined,initialStrong,true),w=worker.page;
 await w.locator('#menu-play').click();await w.locator('#setup-tab-continue').click();await w.locator('#setup-play').click();
 const workerBubble=w.locator('.blind-speech');
 await workerBubble.and(w.locator('[aria-busy=true]')).waitFor();
 assert.equal(await workerBubble.locator('strong').innerText(),'Calculando consejo…');
 assert.equal(await workerBubble.locator('p').innerText(),'');
 assert.equal(await w.locator('#blind-select-small').isEnabled(),true);
 assert.equal(await w.locator('#blind-skip-small').isEnabled(),true);
 assert.equal(await raw(w),initialStrong);
 await w.locator('#blind-compare').click();await w.locator('#confirmation [aria-busy=true]').waitFor();
 assert.match(await w.locator('#confirmation [aria-busy=true]').innerText(),/Calculando consejo/);
 assert.equal(await w.locator('#blind-guidance').count(),0);
 await w.locator('#dialog-accept').click();await w.locator('#confirmation').waitFor({state:'hidden'});

 await tag(w,'small','tag_uncommon');
 assert.equal(await workerBubble.getAttribute('aria-busy'),'false');
 assert.equal(await workerBubble.locator('strong').innerText(),'Salta');
 const jobsBeforeHolo=await w.evaluate(()=>{
  if(!window.__survivalJobs.every(job=>job.stopped))throw new Error('Old worker still running');
  return window.__survivalJobs.length;
 });
 assert.ok(jobsBeforeHolo>=1);
 await tag(w,'small','tag_holo');
 await workerBubble.and(w.locator('[aria-busy=true]')).waitFor();
 const beforeAnswer=await raw(w);
 await w.evaluate(oldCount=>{
  const estimates=window.__survivalJobs;
  if(estimates.length!==oldCount+1)throw new Error('Holographic needs exactly one active calculation');
  estimates[0].worker.dispatchEvent(new MessageEvent('message',{data:{status:'unavailable',reason:'Stale test answer'}}));
 },jobsBeforeHolo);
 assert.equal(await workerBubble.locator('strong').innerText(),'Calculando consejo…');
 await w.locator('#blind-select-small').focus();
 await w.evaluate(()=>window.__survivalJobs.at(-1).release());
 await workerBubble.and(w.locator('[aria-busy=false]')).waitFor();
 assert.equal(await workerBubble.locator('strong').innerText(),'Juega');
 assert.match(await workerBubble.locator('p').innerText(),/puntuación alcanza para el jefe/);
 assert.equal(await w.evaluate(()=>document.activeElement.id),'blind-select-small');
 assert.equal(await raw(w),beforeAnswer,'A survival result must leave the confirmed state untouched');
 await worker.context.close();pass('background-advice-stays-interactive-cancels-stale-work-and-never-writes-the-run');

 // Without recorded hand levels, Economy keeps the player-declared fallback.
 const guideRun=createNewRun({runId:'guide-xii-067',updatedAt:'2026-11-10T12:00:00Z',deckId:'blue',profileConfirmed:true});
 assert.equal(guideRun.ok,true);const economy=guideRun.value;
 const observed=value=>({status:'known',source:'manual',value});
 economy.observed.money=observed(40);economy.observed.nextBlind.value.ante=2;economy.observed.nextBlind.value.target=observed(800);
 economy.observed.handBases={status:'unknown',reason:'Niveles de mano sin registrar.'};
 economy.phaseData.skipTag=observed('tag_economy');
 const economySave=JSON.stringify({schemaVersion:'confirmed-2',initialState:economy,state:economy,history:[]});
 const compared=await session(undefined,economySave),q=compared.page;
 await q.locator('#menu-play').click();await q.locator('#setup-tab-continue').click();await q.locator('#setup-play').click();
 await q.locator('#blind-compare').click();const plan=q.locator('#blind-next-plan'),detail=q.locator('#blind-guidance');
 await detail.waitFor();
 assert.equal(await plan.inputValue(),'unknown');assert.equal(await detail.getAttribute('data-preferred'),'none');
 assert.equal(await detail.locator('#blind-next-estimate').getAttribute('data-status'),'unavailable');
 await plan.selectOption('ready');assert.equal(await detail.getAttribute('data-preferred'),'skip');
 const skipTitle=await detail.locator('h3').innerText();await q.locator('#dialog-accept').click();await q.locator('#confirmation').waitFor({state:'hidden'});
 assert.equal(skipTitle,'Salta');assert.equal(await q.locator('.blind-speech strong').innerText(),skipTitle);assert.equal(await q.locator('#blind-money').innerText(),'$40');
 const economyReason=await q.locator('.blind-speech p').innerText();assert.match(economyReason,/\$(28|40)\b/);assert.ok(economyReason.length<=120,'The skip recommendation states the economic benefit briefly');
 await q.locator('#blind-compare').click();assert.equal(await plan.inputValue(),'ready');
 await detail.waitFor();
 await plan.selectOption('need_shop');assert.equal(await detail.getAttribute('data-preferred'),'play');
 const playTitle=await detail.locator('h3').innerText();await q.locator('#dialog-accept').click();await q.locator('#confirmation').waitFor({state:'hidden'});
 assert.equal(await q.locator('.blind-speech strong').innerText(),playTitle);assert.equal(await raw(q),economySave,'Recommendations do not skip, pay, or modify the saved game');
 await tag(q,'big','tag_rare');const afterTag=await raw(q);
 await q.locator('#blind-compare').click();assert.equal(await plan.inputValue(),'unknown','New observations invalidate the previous answer');
 await detail.waitFor();
 assert.equal(await detail.getAttribute('data-preferred'),'none');assert.equal(await raw(q),afterTag);
 // Direct skip on Small with Economy ($40 -> +$40 -> $80) opens no confirmation dialog and advances to Big Blind:
 await q.locator('#dialog-accept').click();await q.locator('#confirmation').waitFor({state:'hidden'});
 await q.locator('#blind-skip-small').click();
 assert.equal(await q.locator('#confirmation').isVisible(),false,'Skipping never opens Registré el salto');
 assert.equal(await q.locator('#blind-money').innerText(),'$80');
 assert.equal((await record(q)).state.observed.nextBlind.value.kind,'big');
 assert.equal((await record(q)).state.observed.jokerContext.value.blindsSkipped.value,1);
 assert.equal(await q.locator('#blind-tags').isHidden(),true,'Immediate Economy tag is applied, not queued');
 // Big Blind already had tag_rare observed: skipping Big queues tag_rare in the bottom-right corner and advances to Boss:
 await q.locator('#blind-skip-big').click();
 assert.equal(await q.locator('#confirmation').isVisible(),false);
 assert.equal((await record(q)).state.observed.nextBlind.value.kind,'boss');
 assert.equal((await record(q)).state.observed.jokerContext.value.blindsSkipped.value,2);
 await q.locator('#blind-tags [data-queued-tag="tag_rare"]').waitFor({state:'visible'});
 const [stageBox,deckBox,tagBox]=await q.locator('.blind-stage,#blind-deck,#blind-tags').evaluateAll(elements=>elements.map(e=>e.getBoundingClientRect()));
 assert.ok(tagBox.x>=deckBox.x+deckBox.width-2&&tagBox.x+tagBox.width<=stageBox.x+stageBox.width+1&&tagBox.y+tagBox.height<=stageBox.y+stageBox.height+1,'Queued tag stack sits in the bottom-right corner beside the deck');
 await compared.context.close();pass('economy-skip-and-play-in-scene-and-detail-without-ever-skipping-or-paying');

 // Skipping when no tag was transcribed yet opens the visual tag picker and completes in one click; Speed Tag uses incremented skips:
 const directSkip=await session({width:1920,height:1200}),ds=directSkip.page;await start(ds,'red');
 await ds.locator('#blind-skip-small').click();
 assert.equal(await ds.locator('#confirmation').isVisible(),false);
 await ds.locator('#blind-picker').waitFor({state:'visible'});
 await ds.locator('[data-tag-choice=tag_double]').click();
 await ds.locator('#blind-picker').waitFor({state:'hidden'});
 assert.equal((await record(ds)).state.observed.nextBlind.value.kind,'big');
 assert.equal((await record(ds)).state.observed.jokerContext.value.blindsSkipped.value,1);
 await ds.locator('#blind-tags [data-queued-tag="tag_double"]').waitFor({state:'visible'});
 // Now skip Big with Speed Tag (tag_skip): 1->2 skips, doubled by Double Tag => 2 * (5 * 2) = +$20 ($4 -> $24), consuming Double Tag:
 await ds.locator('#blind-skip-big').click();
 await ds.locator('#blind-picker').waitFor({state:'visible'});
 await ds.locator('[data-tag-choice=tag_skip]').click();
 await ds.locator('#blind-picker').waitFor({state:'hidden'});
 assert.equal(await ds.locator('#blind-money').innerText(),'$24');
 assert.equal((await record(ds)).state.observed.nextBlind.value.kind,'boss');
 assert.equal((await record(ds)).state.observed.jokerContext.value.blindsSkipped.value,2);
 assert.equal(await ds.locator('#blind-tags').isHidden(),true,'Double Tag was consumed by Speed Tag');
 await directSkip.context.close();pass('direct-skip-without-modal-queues-tags-in-bottom-right-and-applies-speed-and-double-automatically');

 const queuedRun=createNewRun({runId:'queued-tag-removal',updatedAt:'2026-11-07T18:00:00Z',deckId:'red',profileConfirmed:true});
 assert.equal(queuedRun.ok,true);
 queuedRun.value.observed.jokerContext.value.tags.value=['tag_foil'];
 const queuedSave=JSON.stringify({schemaVersion:'confirmed-2',initialState:queuedRun.value,state:queuedRun.value,history:[]});
 const queued=await session({width:1920,height:1200},queuedSave),qt=queued.page;
 await qt.locator('#menu-play').click();await qt.locator('#setup-tab-continue').click();await qt.locator('#setup-play').click();
 for(const [kind,id] of [['small','tag_double'],['big','tag_rare']]){
  await tag(qt,kind,id);await qt.locator(`#blind-skip-${kind}`).click();
 }
 const rare=qt.locator('#blind-tags [data-queued-tag="tag_rare"] button');
 assert.equal(await rare.count(),2);
 const beforeRemoval=await raw(qt);
 await rare.first().click();assert.equal(await raw(qt),beforeRemoval,'A single click leaves the tag intact');
 await qt.evaluate(()=>window.__blindFail=true);
 await rare.first().dblclick();assert.equal(await raw(qt),beforeRemoval);assert.equal(await rare.count(),2);
 assert.match(await qt.locator('#blind-screen-error').innerText(),/guardar|almacenamiento/i);
 await qt.evaluate(()=>window.__blindFail=false);
 await rare.first().dblclick();assert.equal(await rare.count(),1);
 const afterRemoval=await record(qt);
 assert.deepEqual(afterRemoval.state.observed.jokerContext.value.tags.value,['tag_foil','tag_rare']);
 assert.equal(afterRemoval.state.observed.jokerContext.value.blindsSkipped.value,2);
 assert.equal(afterRemoval.history.at(-1).kind,'correction');
 await qt.locator('#blind-select-boss').click();await qt.locator('#round-cashout-hands').fill('0');
 await qt.locator('#round-cashout-submit').click();await qt.locator('#game-shop').waitFor({state:'visible'});
 const shopScene=await scene(qt),beforeCollection=await raw(qt);
 assert.equal(shopScene.mode,'shop');assert.equal(shopScene.boardVisible,true);assert.equal(shopScene.canvasVisible,true);assert.equal(shopScene.menuVisible,false);
 await qt.locator('#blind-options').click();
 await qt.locator('#blind-options-settings').click();
 assert.deepEqual(await scene(qt),shopScene,'Settings uses the existing shop backdrop');
 await qt.locator('#blind-options-sub-back').click();
 await qt.locator('#blind-options-collection').click();
 await qt.locator('#collection-view').waitFor({state:'visible'});
 assert.deepEqual(await scene(qt),shopScene,'Collection preserves the shop and the canvas');
 assert.equal(await qt.locator('#game-shop').isVisible(),true);
 await qt.keyboard.press('Escape');
 await qt.locator('#collection-view').waitFor({state:'hidden'});
 await qt.locator('#blind-options-dialog').waitFor({state:'visible'});
 await qt.locator('#blind-options-close').click();
 await qt.locator('#blind-options-dialog').waitFor({state:'hidden'});
 assert.deepEqual(await scene(qt),shopScene);assert.equal(await raw(qt),beforeCollection);
 pass('options-and-collection-preserve-blind-and-shop-backgrounds');
 assert.equal(await rare.count(),0,'The remaining Rare Tag is spent when the shop opens');
 const foil=qt.locator('#blind-tags [data-queued-tag="tag_foil"] button');
 assert.equal(await foil.isVisible(),true,'Opening a shop keeps unrelated tags with deferred effects');
 assert.deepEqual((await record(qt)).state.observed.shop.value.pricingTags,['tag_foil','tag_rare']);
 await foil.dblclick();
 assert.deepEqual((await record(qt)).state.observed.jokerContext.value.tags.value,[]);
 assert.deepEqual((await record(qt)).state.observed.shop.value.pricingTags,['tag_rare'],'Removing a pending edition tag also cancels its unassigned price effect');
 await queued.context.close();pass('queued-tags-remove-one-copy-on-double-click-and-rare-expires-on-shop-entry');

 // Manual/Garbage without round history prompt for observed post-skip balance; Top-up records Common Jokers (or skips immediately when full):
 const specialSkip=await session({width:1280,height:720}),sp=specialSkip.page;
 await start(sp,'red');
 // Play Ante 1 Small with quick Cash Out (remaining hands recorded, unused discards stay unknown):
 await sp.locator('#blind-select-small').click();
 await sp.locator('#round-cashout-hands').fill('1');
 await sp.locator('#round-cashout-submit').click();
 await sp.locator('#game-shop').waitFor({state:'visible'});
 await sp.locator('#game-shop-next').click();
 await sp.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 // Observe Basura (tag_garbage) on Big Blind and click Saltar ciega -> asks for observed balance after skip:
 await tag(sp,'big','tag_garbage');
 await sp.locator('#blind-skip-big').click();
 await sp.locator('#blind-picker #blind-skip-money').waitFor({state:'visible'});
 await sp.locator('#blind-picker button[type="submit"]').click();
 assert.equal(await sp.locator('#blind-skip-money').getAttribute('aria-invalid'),'true');
 await sp.locator('#blind-skip-money').fill('15');
 assert.equal(await sp.locator('#blind-skip-money').getAttribute('aria-invalid'),null);
 await sp.locator('#blind-picker button[type="submit"]').click();
 await sp.locator('#blind-picker').waitFor({state:'hidden'});
 assert.equal(await sp.locator('#blind-money').innerText(),'$15');
 assert.equal((await record(sp)).state.observed.nextBlind.value.kind,'boss');
 // Clear Boss Blind and advance to Ante 2 Small Blind to test Recarga (tag_top_up):
 await sp.locator('#blind-select-boss').click();
 await sp.locator('#round-cashout-hands').fill('0');
 await sp.locator('#round-cashout-submit').click();
 await sp.locator('#game-shop').waitFor({state:'visible'});
 await sp.locator('#game-shop-next').click();
 await sp.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 await tag(sp,'small','tag_top_up');
 await sp.locator('#blind-skip-small').click();
 await sp.locator('#blind-picker .top-up-picker').waitFor({state:'visible'});
 assert.equal(await sp.locator('#blind-top-up-save').isDisabled(),true,'Top-up requires selecting the Common Jokers created');
 const firstChoice=sp.locator('.top-up-choice').first();
 await firstChoice.hover();
 assert.notEqual(await firstChoice.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 151, 130)','Top-up choices do not inherit salmon hover');
 await sp.locator('#blind-top-up-search').fill('juggler');
 await sp.locator('[data-top-up-joker="juggler"]').click();
 await sp.locator('.top-up-row select').first().selectOption('negative');
 await sp.locator('#blind-top-up-search').fill('green');
 await sp.locator('[data-top-up-joker="green_joker"]').click();
 assert.equal(await sp.locator('#blind-top-up-save').isDisabled(),false);
 await sp.locator('#blind-top-up-save').click();
 await sp.locator('#blind-picker').waitFor({state:'hidden'});
 assert.equal(await sp.locator('#blind-jokers .blind-tray-count').innerText(),'2/6');
 assert.equal((await record(sp)).state.observed.nextBlind.value.kind,'big');
 await specialSkip.context.close();

 const inventoryRun=createNewRun({runId:'occupied-inventory-links',updatedAt:'2026-11-07T18:00:00Z',deckId:'magic',profileConfirmed:true});
 assert.equal(inventoryRun.ok,true);
 inventoryRun.value.observed.jokers=observed([{instanceId:'owned-joker',catalogId:'joker',edition:observed('base'),stickers:observed([]),sellValue:observed(1),counters:{}}]);
 const inventoryRaw=JSON.stringify({schemaVersion:'confirmed-2',initialState:inventoryRun.value,state:inventoryRun.value,history:[]});
 const inventoryPage=await session({width:1280,height:720},inventoryRaw),ip=inventoryPage.page;
 await ip.locator('#menu-play').click();await ip.locator('#setup-tab-continue').click();await ip.locator('#setup-play').click();
 await ip.waitForFunction(()=>document.body.dataset.view==='blind');await ip.locator('#blind-jokers button.blind-owned-card').first().waitFor({state:'visible'});
 const clickTrayPadding=async selector=>{
  const tray=ip.locator(selector),position=await tray.evaluate(element=>{
   const {left,top,width,height}=element.getBoundingClientRect();
   for (const offset of [.04,.96]){
    const x=left+width*offset,y=top+height*.5;
    if(document.elementFromPoint(x,y)===element)return {x,y};
   }
   return null;
  });
  assert.ok(position,'An empty area inside the tray remains reachable');await ip.mouse.click(position.x,position.y);
 };
 await clickTrayPadding('#blind-jokers');assert.equal(await ip.evaluate(()=>location.hash),'#blind');
 await ip.locator('#owned-joker-add-dialog').waitFor({state:'visible'});
 await ip.keyboard.press('Escape');await ip.locator('#owned-joker-add-dialog').waitFor({state:'hidden'});
 assert.equal(await ip.locator('a[href="#table"]').count(),0,'Active blind screen has zero links to retired Mesa');
 assert.equal(await ip.locator('#blind-jokers-add,#blind-consumables-manage').count(),0,'T05: + tray buttons are removed');
 await ip.locator('#blind-jokers button.blind-owned-card').first().click();
 await ip.locator('#owned-joker-inline').waitFor({state:'visible'});
 assert.equal(await ip.locator('#owned-joker-dialog').count(),0,'T10: Legacy large owned Joker modal is removed');
 assert.equal(await ip.locator('#owned-joker-move-left,#owned-joker-move-right').count(),0,'T10: Move left/right buttons are removed');
 assert.equal(await ip.evaluate(()=>location.hash),'#blind');
 assert.equal(await raw(ip),inventoryRaw,'Opening owned Joker inline controls is read-only');
 await ip.locator('#owned-joker-edition').click();
 await ip.locator('[data-owned-edition-choice="foil"]').click();
 await ip.locator('#owned-joker-modifier-picker').waitFor({state:'hidden'});
 await ip.locator('#owned-joker-sell-tag').click();
 await ip.locator('#owned-joker-inline input[type="number"]').fill('4');
 await ip.locator('#owned-joker-inline input[type="number"]').press('Enter');
 assert.equal((await record(ip)).state.observed.jokers.value[0].edition.value,'foil');
 assert.equal((await record(ip)).state.observed.jokers.value[0].sellValue.value,4);
 await ip.keyboard.press('Escape');await ip.locator('#owned-joker-inline').waitFor({state:'hidden'});
 await clickTrayPadding('#blind-jokers');await ip.locator('#owned-joker-add-dialog').waitFor({state:'visible'});
 await ip.locator('#owned-joker-search').fill('Estandarte');
 await ip.locator('[data-add-joker-id="banner"]').click();
 await ip.locator('#owned-joker-add-submit').click();await ip.locator('#owned-joker-add-dialog').waitFor({state:'hidden'});
 assert.equal((await record(ip)).state.observed.jokers.value.length,2);
 // T04+T10: Drag second owned Joker past first to reorder
 const firstJokerBox=await ip.locator('#blind-jokers button.blind-owned-card').nth(0).boundingBox();
 const secondJokerBox=await ip.locator('#blind-jokers button.blind-owned-card').nth(1).boundingBox();
 await ip.mouse.move(secondJokerBox.x+secondJokerBox.width/2,secondJokerBox.y+secondJokerBox.height/2);
 await ip.mouse.down();
 await ip.mouse.move(firstJokerBox.x+4,firstJokerBox.y+firstJokerBox.height/2,{steps:8});
 await ip.mouse.up();
 assert.equal((await record(ip)).state.observed.jokers.value[0].catalogId,'banner','Owned Joker can be reordered by dragging in tray');
 await ip.locator('#blind-jokers button.blind-owned-card').nth(0).click();
 await ip.locator('#owned-joker-inline').waitFor({state:'visible'});
 await ip.locator('#owned-joker-remove').click();await ip.locator('#owned-joker-inline').waitFor({state:'hidden'});
 assert.equal((await record(ip)).state.observed.jokers.value.length,1);
 assert.equal(await ip.locator('.blind-consumable-tray button.blind-owned-consumable').count(),2,'Owned consumables appear on blind screen in all phases');
 await ip.locator('.blind-consumable-tray button.blind-owned-consumable').first().click();
 await ip.locator('#owned-consumable-inline').waitFor({state:'visible'});
 const beforeConsumableEdit=await raw(ip);
 assert.equal(await ip.evaluate(()=>location.hash),'#blind');
 assert.equal(await raw(ip),beforeConsumableEdit,'Opening owned consumable inline controls is read-only');
 await ip.keyboard.press('Escape');await ip.locator('#owned-consumable-inline').waitFor({state:'hidden'});
 await tag(ip,'small','tag_charm');await ip.locator('#blind-skip-small').click();
 await ip.waitForFunction(()=>location.hash==='#pack');
 assert.equal(await ip.locator('a[href="#table"]').count(),0,'Open pack scene has zero links to retired Mesa');
 assert.equal(await ip.locator('.blind-consumable-tray button.blind-owned-consumable').count(),2);
 const openPack=await raw(ip);
 await clickTrayPadding('.blind-consumable-tray');assert.equal(await ip.evaluate(()=>location.hash),'#pack');
 await ip.locator('#owned-consumables-dialog').waitFor({state:'visible'});
 await ip.keyboard.press('Escape');await ip.locator('#owned-consumables-dialog').waitFor({state:'hidden'});
 await ip.locator('.blind-consumable-tray button.blind-owned-consumable').first().click();
 await ip.locator('#owned-consumable-inline').waitFor({state:'visible'});
 assert.equal(await ip.evaluate(()=>location.hash),'#pack');
 assert.equal(await raw(ip),openPack,'Occupied consumable inline controls in pack view open without writing or leaving pack');
 await ip.keyboard.press('Escape');await ip.locator('#owned-consumable-inline').waitFor({state:'hidden'});
 await inventoryPage.context.close();pass('empty-inventory-trays-open-selectors-and-occupied-tiles-open-inline-controls');

 // Unknown-phase imported run resumes cleanly from Registro (#archive) via #run-locate and enters #blind.
 const unknownPhaseRun=createNewRun({runId:'unknown-phase-recovery',updatedAt:'2026-11-07T18:00:00Z',deckId:'red',profileConfirmed:true});
 assert.equal(unknownPhaseRun.ok,true);
 const unknownPhaseState={...unknownPhaseRun.value,phase:'unknown',phaseData:{reason:'Partida importada sin fase conocida.'}};
 const unknownPhaseRaw=JSON.stringify({schemaVersion:'confirmed-2',initialState:unknownPhaseState,state:unknownPhaseState,history:[]});
 const recovery=await session({width:1280,height:720},unknownPhaseRaw),rec=recovery.page;
 await rec.locator('#menu-play').click();await rec.locator('#setup-tab-continue').click();await rec.locator('#setup-play').click();
 await rec.waitForFunction(()=>document.body.dataset.view==='archive');
 assert.equal(await rec.locator('#run-locate').isVisible(),true,'Unknown-phase run opens Registro recovery controls');
 await rec.locator('#run-locate').click();await rec.locator('#confirmation').waitFor({state:'visible'});
 await rec.locator('#progress-money').fill('15');
 await rec.locator('#progress-inventory-unchanged').check();
 await rec.locator('#dialog-accept').click();await rec.locator('#confirmation').waitFor({state:'hidden'});
 await rec.waitForFunction(()=>document.body.dataset.view==='blind');
 assert.equal((await record(rec)).state.phase,'blind_select');
 assert.equal((await record(rec)).state.observed.money.value,15);
 await rec.locator('#blind-undo').click();await rec.waitForFunction(()=>document.body.dataset.view==='archive');
 assert.equal((await record(rec)).state.phase,'unknown');
 await rec.locator('#history-redo').click();await rec.waitForFunction(()=>document.body.dataset.view==='blind');
 assert.equal((await record(rec)).state.phase,'blind_select');
 assert.equal((await record(rec)).state.observed.money.value,15);
 assert.equal((await record(rec)).history.at(-1).kind,'redo');
 await recovery.context.close();pass('unknown-phase-run-recovers-in-archive-and-enters-blind-screen');

 // Full Joker slots skip tag_top_up immediately without opening #blind-picker:
 const fullTopUpRun=createNewRun({runId:'top-up-full-slots',updatedAt:'2026-11-07T18:00:00Z',deckId:'red',profileConfirmed:true});
 assert.equal(fullTopUpRun.ok,true);
 fullTopUpRun.value.observed.resources.jokerSlots={status:'known',source:'manual',value:1};
 fullTopUpRun.value.observed.jokers={status:'known',source:'manual',value:[{instanceId:'full-1',catalogId:'joker',edition:{status:'known',source:'manual',value:'base'},stickers:{status:'known',source:'manual',value:[]},sellValue:{status:'known',source:'manual',value:1},counters:{}}]};
 fullTopUpRun.value.phaseData.skipTag={status:'known',source:'manual',value:'tag_top_up'};
 const fullSave=JSON.stringify({schemaVersion:'confirmed-2',initialState:fullTopUpRun.value,state:fullTopUpRun.value,history:[]});
 const fullSession=await session({width:1280,height:720},fullSave),fp=fullSession.page;
 await fp.locator('#menu-play').click();await fp.locator('#setup-tab-continue').click();await fp.locator('#setup-play').click();
 await fp.waitForFunction(()=>document.body.dataset.view==='blind');
 await fp.locator('#blind-skip-small').click();
 assert.equal(await fp.locator('#blind-picker').isVisible(),false,'Full slots skip Top-up directly without opening picker');
 assert.equal((await record(fp)).state.observed.nextBlind.value.kind,'big');
 await fullSession.context.close();
 pass('manual-skip-balance-prompt-and-top-up-joker-registration');

 const generated=createNewRun({runId:'unknown-blind-ui',updatedAt:'2026-11-07T18:00:00Z',deckId:'red',profileConfirmed:true});assert.equal(generated.ok,true);const unknownState=generated.value;unknownState.observed.nextBlind={status:'unknown',reason:'Synthetic resumed game with unknown current blind.'};const unknownRaw=JSON.stringify({schemaVersion:'confirmed-2',initialState:unknownState,state:unknownState,history:[]});
 const missing=await session(undefined,unknownRaw),u=missing.page;await u.locator('#menu-play').click();await u.locator('#setup-tab-continue').click();await u.locator('#setup-play').click();await u.waitForFunction(()=>document.body.dataset.view==='blind');assert.equal(await u.locator('#blind-ante').innerText(),'—/8');assert.deepEqual(await u.locator('.blind-score-target').allTextContents(),['—','—','—']);assert.equal(await u.locator('[data-tag-slot=small]').isDisabled(),true);assert.equal(await raw(u),unknownRaw);await missing.context.close();
 const large=structuredClone(generated.value);large.observed.nextBlind={status:'known',source:'manual',value:{ante:1,kind:'small',bossId:{status:'known',source:'manual',value:'none'},target:{status:'known',source:'manual',value:300},reward:{status:'known',source:'manual',value:1000000000}}};const largeRaw=JSON.stringify({schemaVersion:'confirmed-2',initialState:large,state:large,history:[]});
 const robust=await session(undefined,largeRaw),r=robust.page;await r.locator('#menu-play').click();await r.locator('#setup-tab-continue').click();await r.locator('#setup-play').click();await r.waitForFunction(()=>document.body.dataset.view==='blind');assert.match(await r.locator('[data-kind=small] .blind-reward').innerText(),/1\.000\.000\.000/);await r.locator('[data-tag-slot=small]').click();await r.goBack();await r.locator('#blind-picker').waitFor({state:'hidden'});assert.equal(await raw(r),largeRaw);await robust.context.close();pass('unknown-current-blind-never-invents-ante-targets-large-reward-and-back-close-picker');

 // Inline sidebar money editing on blind_select (unchanged read-only, invalid guard, unknown->known, undo):
 const unknownMoneyRun=createNewRun({runId:'inline-money-edit',updatedAt:'2026-11-07T18:00:00Z',deckId:'red',profileConfirmed:true});
 assert.equal(unknownMoneyRun.ok,true);
 unknownMoneyRun.value.observed.money={status:'unknown',reason:'Saldo sin transcribir.'};
 const unknownMoneySave=JSON.stringify({schemaVersion:'confirmed-2',initialState:unknownMoneyRun.value,state:unknownMoneyRun.value,history:[]});
 const moneySession=await session({width:1280,height:720},unknownMoneySave),mp=moneySession.page;
 await mp.locator('#menu-play').click();await mp.locator('#setup-tab-continue').click();await mp.locator('#setup-play').click();
 await mp.waitForFunction(()=>document.body.dataset.view==='blind');
 assert.equal(await mp.locator('#blind-money').innerText(),'$—');
 assert.equal(await mp.locator('#blind-money-save').count(),0,'Green checkmark button is removed');
 await mp.locator('#blind-money-edit').click();
 await mp.locator('#blind-money-input').press('Enter');
 assert.equal(await mp.locator('#blind-money-input').getAttribute('aria-invalid'),'true');
 assert.equal(await raw(mp),unknownMoneySave,'Invalid empty submit does not write storage');
 await mp.locator('#blind-money-input').fill('2.5');
 await mp.locator('#blind-money-input').press('Enter');
 assert.equal(await mp.locator('#blind-money-input').getAttribute('aria-invalid'),'true');
 await mp.locator('#blind-money-input').fill('88');
 await mp.locator('#blind-money-input').blur();
 await mp.locator('#blind-money-form').waitFor({state:'hidden'});
 assert.equal(await raw(mp),unknownMoneySave,'Blur without Enter discards the edit and keeps the previous balance');
 assert.equal(await mp.locator('#blind-money').innerText(),'$—');
 await mp.locator('#blind-money-edit').click();
 await mp.locator('#blind-money-input').fill('19');
 await mp.locator('#blind-money-input').press('Enter');
 await mp.locator('#blind-money-form').waitFor({state:'hidden'});
 assert.equal(await mp.locator('#blind-money').innerText(),'$19');
 assert.equal((await record(mp)).state.observed.money.value,19);
 const afterMoney19=await raw(mp);
 await mp.locator('#blind-money-edit').click();
 await mp.locator('#blind-money-input').fill('77');
 await mp.locator('#blind-money-input').blur();
 await mp.locator('#blind-money-form').waitFor({state:'hidden'});
 assert.equal(await raw(mp),afterMoney19,'Leaving input without Enter keeps $19 unchanged');
 assert.equal(await mp.locator('#blind-money').innerText(),'$19');
 await mp.locator('#blind-money-edit').click();
 await mp.locator('#blind-money-input').press('Enter');
 await mp.locator('#blind-money-form').waitFor({state:'hidden'});
 assert.equal(await raw(mp),afterMoney19,'Submitting unchanged money does not write storage');
 await mp.locator('#blind-undo').click();
 assert.equal(await mp.locator('#blind-money').innerText(),'$—');
 await moneySession.context.close();
 pass('inline-sidebar-money-edit-validates-updates-unknown-and-undoes');

 for(const viewport of [{width:1024,height:768},{width:1920,height:1080},{width:844,height:390},{width:390,height:844},{width:568,height:320}]){
  const mobile=await session(viewport),m=mobile.page;await start(m,'blue');assert.equal(await m.locator('#blind-hands').innerText(),'5');assert.equal(await m.locator('#blind-discards').innerText(),'3');
  await fillsHeight(m);
  for(const selector of ['.blind-stage','#blind-select-small','[data-tag-slot=small]','[data-tag-slot=big]','#blind-boss-picker','#blind-run-info','#blind-options','#blind-money-edit','#blind-undo','#blind-redo','#blind-deck']){const b=await m.locator(selector).boundingBox();assert.ok(b&&b.x>=-1&&b.y>=-1&&b.x+b.width<=viewport.width+1&&b.y+b.height<=viewport.height+1,selector+' clipped '+JSON.stringify({viewport,b}));}
  await m.locator('#blind-run-info').click();await m.locator('#run-info-dialog').waitFor({state:'visible'});
  const infoPanelBox=await m.locator('.run-info-panel').boundingBox();
  assert.ok(infoPanelBox&&infoPanelBox.x>=-1&&infoPanelBox.y>=-1&&infoPanelBox.x+infoPanelBox.width<=viewport.width+1&&infoPanelBox.y+infoPanelBox.height<=viewport.height+1,'run-info-panel fits '+JSON.stringify({viewport,infoPanelBox}));
  await m.locator('#run-info-close').click();await m.locator('#run-info-dialog').waitFor({state:'hidden'});
  await m.locator('[data-tag-slot=small]').click();await m.locator('#blind-picker').waitFor();assert.equal(await m.locator('[data-tag-choice]').count(),24);await m.locator('[data-tag-choice=tag_uncommon]').click();await m.locator('#blind-picker').waitFor({state:'hidden'});assert.equal((await record(m)).state.phaseData.skipTag.value,'tag_uncommon');
  await m.screenshot({path:`${dir}/mobile-${viewport.width}x${viewport.height}.png`});await mobile.context.close();
 }
 pass('landscape-and-rotated-mobile-resource-values-and-pickers');assert.deepEqual(report.pageErrors,[]);report.status='passed';await writeFile(dir+'/report.json',JSON.stringify(report,null,2));console.log('PASS blind screen: '+report.cases.length+' groups');
}catch(e){report.status='failed';report.error=e.stack||String(e);await writeFile(dir+'/report.json',JSON.stringify(report,null,2));if(lastPage&&!lastPage.isClosed())await lastPage.screenshot({path:dir+'/failed.png'}).catch(()=>{});throw e;}
finally{await browser?.close();server?.kill();}

import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {logicalBounds} from './ui-logical-bounds.mjs';

// UI and persistence contracts. Synthetic input, no observed Balatro game.
const port='4227',origin=process.env.RUN_SETUP_ORIGIN??`http://127.0.0.1:${port}/`,key='balatro-advisor.confirmed.v1',dir='docs/evidencia/run-setup'+(process.env.RUN_SETUP_ORIGIN?'/public':'');
await mkdir(dir,{recursive:true});
const state=JSON.parse(await readFile('examples/shop-purchase.json','utf8'));
const fixture=JSON.stringify({schemaVersion:'confirmed-1',initialState:structuredClone(state),state,history:[]});
const report={date:new Date().toISOString(),gameObservation:false,physicalAndroid:false,cases:[],pageErrors:[]};
const pass=(id,details={})=>{report.cases.push({id,status:'passed',...details});console.log('PASS',id);};
const server=process.env.RUN_SETUP_ORIGIN?null:spawn(process.execPath,['dist/src/server.js'],{env:{...process.env,PORT:port},stdio:'pipe',windowsHide:true});
let browser,lastPage;
try{
 if(server)await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(Error('Setup server timeout')),15000);server.stdout.on('data',data=>{if(String(data).includes('Balatro Advisor local')){clearTimeout(timeout);resolve();}});server.on('error',reject);server.on('exit',()=>{clearTimeout(timeout);reject(Error('Setup server stopped'));});});
 browser=await chromium.launch({channel:'chrome',headless:true});
 const session=async({saved=null,path='#menu',viewport={width:1280,height:720},touch=true}={})=>{
  const context=await browser.newContext({viewport,hasTouch:touch,isMobile:touch,reducedMotion:'reduce'});
  await context.addInitScript(({saved,key})=>{if(saved!==null&&localStorage.getItem(key)===null)localStorage.setItem(key,saved);window.__setupWrites=0;window.__setupFail=false;const set=Storage.prototype.setItem;Storage.prototype.setItem=function(name,value){if(name===key){if(window.__setupFail)throw new DOMException('Synthetic setup quota failure','QuotaExceededError');window.__setupWrites++;}return set.call(this,name,value);};},{saved,key});
  const page=await context.newPage();lastPage=page;page.on('pageerror',e=>report.pageErrors.push(e.message));await page.goto(origin+path);await page.waitForFunction(()=>location.hash==='#menu'&&document.body.dataset.view==='menu'&&document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));return {page,context};
 };
 const raw=p=>p.evaluate(key=>localStorage.getItem(key),key);
 const writes=p=>p.evaluate(()=>window.__setupWrites);
 const setup=async p=>{await p.locator('#menu-play').click();await p.locator('#run-setup').waitFor({state:'visible'});};
 const deck=(p,id)=>p.locator(`#setup-deck-dots input[value="${id}"]`).check();
 const stake=(p,id)=>p.locator(`#setup-stake-dots input[value="${id}"]`).check();
 const current=async p=>JSON.parse(await raw(p));
 const start=async p=>{await p.locator('#setup-play').click();await p.waitForFunction(()=>location.hash==='#blind'&&document.body.dataset.view==='blind');assert.equal(await p.locator('#confirmation').isVisible(),false,'Play goes directly to blind selection without the removed profile modal');};

 // Cold URLs and reloads always show the title; stored bytes remain intact.
 for(const path of ['','#table','#blind','#evaluation','#archive','#collection','#setup']){const s=await session({saved:fixture,path});assert.equal(await raw(s.page),fixture);assert.equal(await s.page.locator('#run-setup').isVisible(),false);assert.equal(await writes(s.page),0);await setup(s.page);await s.page.reload();await s.page.waitForFunction(()=>location.hash==='#menu'&&document.body.dataset.view==='menu');assert.equal(await raw(s.page),fixture);assert.equal(await s.page.locator('#run-setup').isVisible(),false);await s.context.close();}
 pass('all-entries-and-reloads-open-main-menu-without-clearing-run');

 const browse=await session(),p=browse.page;await setup(p);
 assert.equal(await p.locator('.run-setup-tabs [role=tab]').count(),3);
 assert.equal(await p.locator('.setup-arrow').count(),4);assert.equal(await p.locator('.setup-neighbor-deck,.setup-neighbor-stake').count(),0);
 assert.equal(await p.locator('#setup-decks .deck-art').count(),1);assert.equal(await p.locator('#setup-stakes .stake-art').count(),1);
 await deck(p,'blue');await p.locator('#setup-deck-next').focus();await p.keyboard.press('Enter');assert.equal(await p.locator('#setup-deck-dots input:checked').inputValue(),'yellow');assert.equal(await p.evaluate(()=>document.activeElement.id),'setup-deck-next');await p.keyboard.press('Escape');await p.locator('#run-setup').waitFor({state:'hidden'});await setup(p);
 const heights=[];
 for(const id of ['blue','red','yellow','green','black','magic','nebula','ghost','abandoned','checkered','zodiac','painted','anaglyph','plasma','erratic']){await deck(p,id);await p.locator('#setup-decks .deck-art[data-art-status=loaded]').waitFor();assert.equal(await p.locator('#setup-decks .deck-art').getAttribute('data-art-source'),'balatro-game-atlas-1.0.1o');heights.push((await p.locator('.run-setup-panel').boundingBox()).height);}
 assert.ok(Math.max(...heights)-Math.min(...heights)<=1,'All 15 descriptions preserve panel size');
 await deck(p,'ghost');assert.equal(await p.locator('#setup-play').isEnabled(),true);await deck(p,'blue');
 await stake(p,'red');assert.equal(await p.locator('#setup-play').isEnabled(),true);await deck(p,'yellow');assert.equal(await p.locator('#setup-stake-dots input[value=red]').isChecked(),true);await stake(p,'white');assert.equal(await p.locator('#setup-play').isEnabled(),true);
 await p.locator('#setup-stake-dots input[value=white]').focus();await p.keyboard.press('ArrowLeft');assert.equal(await p.locator('#setup-stake-dots input[value=gold]').isChecked(),true);await p.keyboard.press('Home');assert.equal(await p.locator('#setup-stake-dots input[value=white]').isChecked(),true);
 await p.locator('#setup-tab-challenges').click();assert.match(await p.locator('#setup-summary').innerText(),/Aún no disponibles/);assert.equal(await p.locator('#setup-play').isDisabled(),true);
 await p.locator('#setup-tab-continue').click();assert.match(await p.locator('#setup-summary').innerText(),/Sin partida/);assert.equal(await p.locator('#setup-play').isDisabled(),true);
 await p.locator('#setup-tab-new').click();await p.locator('#setup-seeded').check();assert.equal(await p.locator('#setup-seed').isVisible(),true);assert.match(await p.locator('.setup-check').evaluate(e=>getComputedStyle(e,'::after').content),/✓/);await p.locator('#setup-seed').fill('REFERENCE42');
 const beforeBox=await p.locator('.run-setup-panel').boundingBox();await p.locator('#setup-seeded').uncheck();assert.equal(await p.locator('#setup-seed').isVisible(),false);assert.deepEqual(await p.locator('.run-setup-panel').boundingBox(),beforeBox);assert.equal(await raw(p),null);assert.equal(await writes(p),0);
 await p.locator('#setup-back').click();await p.locator('#run-setup').waitFor({state:'hidden'});await p.waitForFunction(()=>location.hash==='#menu');assert.equal(await p.locator('#run-setup').isVisible(),false);await setup(p);await p.keyboard.press('Escape');await p.locator('#run-setup').waitFor({state:'hidden'});await p.waitForFunction(()=>location.hash==='#menu');assert.equal(await writes(p),0);
 pass('three-tabs-15-decks-independent-stakes-seed-check-and-back-never-save');await browse.context.close();

 const seeded=await session(),n=seeded.page;await setup(n);await deck(n,'blue');await n.locator('#setup-seeded').check();await n.locator('#setup-play').click();assert.match(await n.locator('#setup-error').innerText(),/semilla/i);assert.equal(await n.locator('#confirmation').isVisible(),false);
 await n.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{readText:async()=>' SYNTHETIC42 '}}));
 await n.locator('#setup-paste').click();await n.waitForFunction(()=>document.querySelector('#setup-seed').value==='SYNTHETIC42');
 assert.equal(await writes(n),0);await start(n);
 const started=await current(n);assert.equal(started.state.schemaVersion,'0.2');assert.equal(started.state.seed,'SYNTHETIC42');assert.equal(started.initialState.seed,'SYNTHETIC42');assert.equal(started.state.observed.money.value,4);assert.equal(started.state.observed.resources.handsPerRound.value,5);assert.equal(started.state.observed.jokers.value.length,0);assert.equal(started.history.length,0);assert.equal(await writes(n),1);
 const saved=await raw(n);await n.reload();await n.waitForFunction(()=>location.hash==='#menu');assert.equal(await raw(n),saved);await setup(n);await n.locator('#setup-tab-continue').click();assert.match(await n.locator('#setup-summary').innerText(),/SYNTHETIC42/);assert.deepEqual(await n.locator('.setup-save-stats dd').allTextContents(),['0','1','$4','—']);assert.equal(await n.locator('#setup-summary .stake-art').getAttribute('data-stake'),'white');await start(n);assert.equal(await raw(n),saved);assert.equal(await writes(n),0);
 pass('direct-atomic-seeded-start-blind-screen-reload-and-continue',{startingMoney:4,hands:5,seed:'manual reference, not RNG'});await seeded.context.close();

 const higher=await session(),h=higher.page;await setup(h);await deck(h,'zodiac');await stake(h,'gold');await start(h);
 const gold=await current(h);assert.equal(gold.state.observed.deckId.value,'zodiac');assert.equal(gold.state.observed.stakeId.value,'gold');
 assert.equal(gold.state.observed.resources.discardsPerRound.value,2);assert.equal(gold.state.observed.nextBlind.value.reward.value,0);
 assert.deepEqual(gold.state.observed.outOfScope.value.vouchers,['v_tarot_merchant','v_planet_merchant','v_overstock_norm']);
 assert.equal(await writes(h),1);
 await h.locator('#blind-select-small').click();await h.locator('#round-cashout').waitFor();
 const reloadGold=h.locator('#round-cashout-reload');if(await reloadGold.isVisible())await reloadGold.click();
 await h.locator('#round-cashout-hands').fill('0');await h.locator('#round-cashout-submit').click();await h.locator('#game-shop').waitFor();
 await h.locator('#game-shop-next').click();await h.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 const advancedGold=await current(h);
 assert.equal(advancedGold.state.observed.stakeId.value,'gold');
 assert.equal(advancedGold.state.observed.resources.discardsPerRound.value,2);
 assert.equal(advancedGold.state.observed.nextBlind.value.target.value,450);
 assert.equal(advancedGold.state.observed.nextBlind.value.reward.value,4);
 pass('gold-zodiac-start-and-round-preserve-stake-resources-and-vouchers');await higher.context.close();

 const anaglyph=await session(),a=anaglyph.page;await setup(a);await deck(a,'anaglyph');await start(a);
 const tagQueue=async()=> (await current(a)).state.observed.jokerContext.value.tags.value;
 assert.equal((await current(a)).state.observed.deckId.value,'anaglyph');assert.deepEqual(await tagQueue(),[]);
 await a.locator('#blind-boss-picker').click();await a.locator('[data-boss-choice=the_psychic]').click();
 for(const kind of ['small','big','boss']){
  await a.locator('#blind-select-'+kind).click();await a.locator('#round-cashout').waitFor();
  assert.deepEqual(await tagQueue(),[],'Selecting a blind does not report a win');
  const refresh=a.locator('#round-cashout-reload');if(await refresh.isVisible())await refresh.click();
  await a.locator('#round-cashout-hands').fill('1');await a.locator('#round-cashout-submit').click();await a.locator('#game-shop').waitFor();
  assert.deepEqual(await tagQueue(),kind==='boss'?['tag_double']:[]);
  await a.locator('#game-shop-next').click();await a.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 }
 await a.locator('[data-tag-slot=big]').click();await a.locator('[data-tag-choice=tag_negative]').click();
 await a.locator('[data-tag-slot=small]').click();await a.locator('[data-tag-choice=tag_double]').click();
 assert.equal(await a.locator('.blind-speech strong').innerText(),'Salta');
 assert.deepEqual(await tagQueue(),['tag_double'],'Advice does not acquire another Double Tag');
 pass('anaglyph-start-earns-one-double-tag-at-the-boss-and-enables-double-advice');await anaglyph.context.close();

 const replacement=await session({saved:fixture}),r=replacement.page;await setup(r);await deck(r,'yellow');
 assert.equal(await r.locator('#setup-replace').count(),0);assert.equal(await r.locator('#setup-play').isEnabled(),true);
 await r.locator('#setup-back').click();await r.locator('#run-setup').waitFor({state:'hidden'});assert.equal(await raw(r),fixture);assert.equal(await writes(r),0);
 await setup(r);await r.evaluate(()=>window.__setupFail=true);await r.locator('#setup-play').click();assert.equal(await raw(r),fixture);assert.match(await r.locator('#setup-error').innerText(),/guardar|almacenamiento/i);
 assert.equal(await r.locator('#confirmation').isVisible(),false);assert.equal(await r.locator('#run-setup').isVisible(),true);assert.equal(await writes(r),0);
 await r.evaluate(()=>window.__setupFail=false);await start(r);const replaced=await current(r);assert.equal(replaced.state.observed.money.value,14);assert.equal(replaced.state.observed.deckId.value,'yellow');assert.equal(Object.hasOwn(replaced.state,'seed'),false);assert.equal(await writes(r),1);
 pass('only-play-replaces-the-save-and-a-failed-write-can-be-retried');await replacement.context.close();

 const resume=await session({saved:fixture}),d=resume.page;await setup(d);await d.locator('#setup-tab-continue').click();await d.locator('#setup-play').click();await d.waitForFunction(()=>document.body.dataset.view==='archive');assert.equal(await d.locator('#run-journey-migrate').isVisible(),true,'Legacy 0.1 run opens Registro migration controls');assert.equal(await raw(d),fixture);
 pass('continue-routes-legacy-run-to-archive-without-writing');await resume.context.close();

 const access=(page,text)=>page.waitForFunction(text=>document.querySelector('#ownership')?.textContent.includes(text),text);
 const storage=async page=>{await page.evaluate(()=>location.hash='archive');await page.locator('.storage-status > summary').click();};
 const transfer=await session({saved:fixture});
 const pending=await transfer.context.newPage();pending.on('pageerror',e=>report.pageErrors.push(e.message));
 await pending.goto(origin);await access(pending,'Modo lectura');await setup(pending);
 assert.equal(await pending.locator('#setup-play').isDisabled(),true);
 await pending.locator('#setup-tab-continue').click();assert.equal(await pending.locator('#setup-play').isEnabled(),true);
 assert.equal(await raw(pending),fixture,'A competing tab can consult the saved run without acquiring its writer');
 await storage(pending);await pending.getByRole('button',{name:'Solicitar control'}).click();await access(pending,'Esperando control');
 await pending.evaluate(()=>location.hash='setup');await pending.locator('#run-setup').waitFor({state:'visible'});
 await deck(pending,'yellow');await pending.locator('#setup-seeded').check();await pending.locator('#setup-seed').fill('LOCK-TRANSFER');
 assert.equal(await pending.locator('#setup-play').isDisabled(),true);assert.match(await pending.locator('#setup-error').innerText(),/Esperando/);
 assert.deepEqual(await pending.evaluate(async()=>{const {held,pending}=await navigator.locks.query();return {held:held.length,queued:pending.length};}),{held:1,queued:1});
 await transfer.page.close();await access(pending,'Esta pestaña tiene');
 assert.equal(await pending.locator('#setup-play').isEnabled(),true);
 assert.equal(await pending.locator('#setup-error').textContent(),'');
 assert.equal(await pending.locator('#setup-deck-dots input:checked').inputValue(),'yellow');
 assert.equal(await pending.locator('#setup-seed').inputValue(),'LOCK-TRANSFER');
 assert.equal(await raw(pending),fixture);await start(pending);
 assert.equal((await current(pending)).state.seed,'LOCK-TRANSFER');assert.equal(await writes(pending),1);
 pass('an-open-setup-follows-a-writer-handoff-and-preserves-the-draft');await transfer.context.close();

 const returning=await session({saved:fixture});
 const reader=await returning.context.newPage();reader.on('pageerror',e=>report.pageErrors.push(e.message));
 await reader.goto(origin);await access(reader,'Modo lectura');await setup(reader);
 await reader.evaluate(()=>window.dispatchEvent(new Event('focus')));await access(reader,'Modo lectura');
 assert.equal(await reader.locator('#setup-play').isDisabled(),true);
 await returning.page.close();await reader.evaluate(()=>window.dispatchEvent(new Event('focus')));await access(reader,'Esta pestaña tiene');
 assert.equal(await reader.locator('#setup-play').isEnabled(),true);
 await storage(reader);await reader.getByRole('button',{name:'Liberar control'}).click();
 await reader.evaluate(()=>location.hash='setup');await reader.locator('#run-setup').waitFor({state:'visible'});
 await reader.evaluate(()=>window.dispatchEvent(new Event('focus')));await access(reader,'Modo lectura');
 assert.equal(await reader.locator('#setup-play').isDisabled(),true);
 assert.equal(await reader.evaluate(async()=>(await navigator.locks.query()).held.length),0);
 assert.equal(await raw(reader),fixture);assert.equal(await writes(reader),0);
 pass('returning-to-a-tab-retries-without-stealing-or-overriding-a-deliberate-release');await returning.context.close();

 const takeover=await session({saved:fixture});
 const second=await takeover.context.newPage();second.on('pageerror',e=>report.pageErrors.push(e.message));
 await second.goto(origin);await access(second,'Modo lectura');await setup(second);
 assert.equal(await second.locator('#setup-play').isDisabled(),true);
 assert.equal(await second.locator('#setup-take-control').isVisible(),true,'Setup offers an inline button to take writer control');
 assert.equal(await writes(second),0);
 await second.locator('#setup-take-control').click();
 await access(second,'Esta pestaña tiene');
 await access(takeover.page,'Modo lectura');
 assert.equal(await second.locator('#setup-play').isEnabled(),true);
 assert.equal(await second.locator('#setup-error').textContent(),'');
 assert.equal(await second.locator('#setup-take-control').isVisible(),false);
 assert.equal(await raw(second),fixture,'Taking control does not mutate stored bytes');
 assert.equal(await writes(second),0);
 await start(second);
 assert.equal(await writes(second),1);
 // Returning to the first tab on #blind shows the read-only banner and allows one-click takeover back.
 await takeover.page.evaluate(()=>location.hash='blind');
 await takeover.page.locator('#blind-readonly-banner').waitFor({state:'visible'});
 await takeover.page.locator('#blind-take-control').click();
 await access(takeover.page,'Esta pestaña tiene');
 await access(second,'Modo lectura');
 await takeover.page.locator('#blind-readonly-banner').waitFor({state:'hidden'});
 pass('inline-take-control-transfers-writer-cleanly-from-setup-and-blind');await takeover.context.close();

 for(const viewport of [{width:844,height:390},{width:390,height:844},{width:568,height:320}]){
  const mobile=await session({viewport}),m=mobile.page;await setup(m);await deck(m,'blue');await m.locator('#setup-seeded').check();await m.locator('#setup-seed').fill('MOBILE');
  for(const selector of ['.run-setup-panel','#setup-tab-new','#setup-tab-continue','#setup-tab-challenges','#setup-seed','#setup-play','#setup-back']){const box=await m.locator(selector).boundingBox();assert.ok(box&&box.x>=-1&&box.y>=-1&&box.x+box.width<=viewport.width+1&&box.y+box.height<=viewport.height+1,'Unclipped setup control '+selector+' '+JSON.stringify({viewport,box}));}
  const [seedBox,playBox,backBox]=await m.locator('#setup-seed,#setup-play,#setup-back').evaluateAll(logicalBounds);
  assert.ok(seedBox.bottom<playBox.top,'Seed input remains fully above Play');assert.ok(playBox.bottom<backBox.top,'Back remains fully below Play');
  const before=await m.locator('#setup-deck-dots input:checked').inputValue();const stage=await m.locator('#setup-decks').boundingBox();
  if(viewport.height>viewport.width){await m.mouse.move(stage.x+stage.width/2,stage.y+stage.height*.6);await m.mouse.down();await m.mouse.move(stage.x+stage.width/2,stage.y+stage.height*.25,{steps:8});}
  else{await m.mouse.move(stage.x+stage.width*.6,stage.y+stage.height/2);await m.mouse.down();await m.mouse.move(stage.x+stage.width*.25,stage.y+stage.height/2,{steps:8});}
  await m.mouse.up();assert.notEqual(await m.locator('#setup-deck-dots input:checked').inputValue(),before,'Drag uses logical horizontal direction even when rotated');assert.equal(await raw(m),null);assert.equal(await writes(m),0);await m.screenshot({path:`${dir}/setup-${viewport.width}x${viewport.height}.png`});await mobile.context.close();
 }
 pass('landscape-and-rotated-mobile-fit-controls-and-normalize-drag',{physicalAndroid:false});
 const shot=await session({viewport:{width:1920,height:1200},touch:false}),s=shot.page;await setup(s);await deck(s,'blue');await s.locator('#setup-decks .deck-art[data-art-status=loaded]').waitFor();await s.locator('#setup-stakes .stake-art[data-art-status=loaded]').waitFor();const size=await s.locator('.run-setup-panel').boundingBox();assert.ok(Math.abs(size.width-960)<2&&Math.abs(size.height-960)<2,'Desktop panel matches the reference');await s.screenshot({path:dir+'/desktop.png'});await s.locator('#setup-seeded').check();await s.locator('#setup-seed').fill('BALATRO');await s.screenshot({path:dir+'/desktop-seeded.png'});await start(s);await s.locator('#blind-select-small').click();await s.locator('#round-cashout-hands').fill('2');await s.locator('#round-cashout-submit').click();await s.locator('#game-shop').waitFor();await s.locator('.blind-menu-link').click();await setup(s);await s.locator('#setup-tab-continue').click();assert.deepEqual(await s.locator('.setup-save-stats dd').allTextContents(),['1','1','$9','—']);await s.screenshot({path:dir+'/desktop-continue.png'});await shot.context.close();
 assert.deepEqual(report.pageErrors,[]);report.status='passed';await writeFile(dir+'/report.json',JSON.stringify(report,null,2));console.log(`PASS run setup: ${report.cases.length} groups`);
}catch(error){report.status='failed';report.error=error.stack||String(error);await writeFile(dir+'/report.json',JSON.stringify(report,null,2));if(lastPage&&!lastPage.isClosed())await lastPage.screenshot({path:dir+'/failed.png'}).catch(()=>{});throw error;}
finally{await browser?.close();server?.kill();}

import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {chromium} from 'playwright';
import {analysisBinding,createConfirmedStore} from '../dist/src/storage/confirmed-store.js';

const port='4298',origin=`http://127.0.0.1:${port}/`,dir='docs/evidencia/i18n-en';
const localeKey='balatro-advisor.locale.v1',runKey='balatro-advisor.confirmed.v1';
await mkdir(dir,{recursive:true});

const bank=JSON.parse(await readFile('evaluation/fixtures/dec02-development.json','utf8'));
const shopState=structuredClone(bank.cases.find(item=>item.id==='DEC02-03').state);
const memory=new Map(),store=createConfirmedStore(()=>({getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v)}));
assert.equal(store.initialize(shopState).ok,true);
const shopFixture=memory.get(runKey);

const report={date:new Date().toISOString(),localeTested:'en',cases:[],pageErrors:[]};
const pass=(id,extra={})=>{report.cases.push({id,status:'passed',...extra});console.log('PASS',id);};

const server=spawn(process.execPath,['dist/src/server.js'],{env:{...process.env,PORT:port},stdio:'pipe',windowsHide:true});
let browser,lastPage;
try{
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('i18n test server timed out')),15000);
  server.stdout.on('data',data=>{if(String(data).includes('Balatro Advisor local')){clearTimeout(timer);resolve();}});
  server.on('error',reject);
  server.on('exit',()=>reject(Error('i18n test server exited early')));
 });

 browser=await chromium.launch({channel:'chrome',headless:true});
 const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce'});
 const p=await context.newPage();lastPage=p;
 p.on('pageerror',err=>report.pageErrors.push(err.message));

 // 1. Cold boot defaults to Spanish without writing locale or run storage.
 await p.goto(origin);
 await p.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
 assert.equal(await p.evaluate(()=>document.documentElement.lang),'es');
 assert.equal(await p.evaluate(k=>localStorage.getItem(k),localeKey),null);
 assert.equal(await p.evaluate(k=>localStorage.getItem(k),runKey),null);
 assert.equal(await p.locator('#menu-play').innerText(),'JUGAR');
 pass('cold-boot-defaults-es-readonly');

 // 2. Switch to English via Main Menu Options and verify persistence across reload.
 await p.locator('#menu-options').click();
 await p.locator('#menu-settings').waitFor({state:'visible'});
 await p.locator('input[name="menu-language"][value="en"]').check();
 await p.waitForFunction(()=>document.documentElement.lang==='en');
 assert.equal(await p.evaluate(k=>localStorage.getItem(k),localeKey),'en');
 assert.equal(await p.locator('#menu-play').innerText(),'PLAY');
 assert.equal(await p.locator('#menu-options').innerText(),'OPTIONS');
 assert.equal(await p.locator('#menu-collection').innerText(),'COLLECTION');
 assert.equal(await p.evaluate(k=>localStorage.getItem(k),runKey),null);
 await p.screenshot({path:`${dir}/01-menu-options-en.png`});
 await p.keyboard.press('Escape');
 await p.screenshot({path:`${dir}/02-menu-en.png`});

 await p.reload();
 await p.waitForFunction(()=>document.documentElement.lang==='en');
 assert.equal(await p.locator('#menu-play').innerText(),'PLAY');
 pass('switch-to-en-and-persists-across-reload');

 // 3. Collection in English (categories + Joker detail modal).
 await p.locator('#menu-collection').click();
 await p.waitForFunction(()=>document.body.dataset.view==='collection');
 assert.match(await p.locator('[data-collection-category="joker"]').innerText(),/Jokers/);
 await p.locator('[data-collection-category="joker"]').click();
 await p.waitForFunction(()=>document.querySelectorAll('#collection-grid [data-joker]').length===15);
 await p.locator('#collection-grid [data-joker="j_joker"]').click();
 await p.locator('#joker-detail').waitFor({state:'visible'});
 assert.match(await p.locator('#joker-detail').innerText(),/\+4 Mult/);
 assert.match(await p.locator('#joker-detail').innerText(),/Base price \$2/);
 await p.screenshot({path:`${dir}/03-collection-joker-en.png`});
 await p.keyboard.press('Escape');
 await p.locator('#collection-back').click();
 await p.locator('#collection-back').click();
 await p.waitForFunction(()=>document.body.dataset.view==='menu');
 pass('collection-renders-en');

 // 4. Run Setup in English & start a new run.
 await p.locator('#menu-play').click();
 await p.locator('#run-setup').waitFor({state:'visible'});
 assert.equal(await p.locator('#setup-tab-new').innerText(),'New Run');
 assert.equal(await p.locator('#setup-play').innerText(),'PLAY');
 assert.match(await p.locator('#setup-deck-name').innerText(),/Deck$/);
 await p.screenshot({path:`${dir}/04-setup-en.png`});
 await p.locator('#setup-play').click();
 await p.waitForFunction(()=>document.body.dataset.view==='blind');
 pass('run-setup-renders-en-and-starts');

 // 5. Blind Select in English + Run Info + Full Deck + Options.
 await p.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='select');
 assert.equal(await p.locator('#blind-select-small').innerText(),'Select');
 assert.equal(await p.locator('#blind-skip-small').innerText(),'Skip Blind');
 assert.equal(await p.locator('#blind-options').innerText(),'Options');
 assert.match(await p.locator('.blind-card-small .blind-name').innerText(),/Small Blind/);
 assert.match(await p.locator('.blind-card-big .blind-name').innerText(),/Big Blind/);
 await p.screenshot({path:`${dir}/05-blind-select-en.png`});

 await p.locator('#blind-run-info').click();
 await p.locator('#run-info-dialog').waitFor({state:'visible'});
 assert.equal(await p.locator('#run-info-tab-hands').innerText(),'Poker Hands');
 assert.equal(await p.locator('#run-info-tab-blinds').innerText(),'Blinds');
 assert.equal(await p.locator('#run-info-tab-vouchers').innerText(),'Vouchers');
 await p.screenshot({path:`${dir}/06-run-info-en.png`});
 await p.keyboard.press('Escape');

 await p.locator('#blind-deck').click();
 await p.locator('#blind-deck-dialog').waitFor({state:'visible'});
 assert.equal(await p.locator('#blind-deck-title').innerText(),'Full Deck');
 await p.screenshot({path:`${dir}/07-full-deck-en.png`});
 await p.keyboard.press('Escape');
 pass('blind-select-run-info-deck-en');

 // 6. Round Cashout in English.
 await p.locator('#blind-select-small').click();
 await p.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='cashout');
 assert.match(await p.locator('#round-cashout-submit').innerText(),/Cash Out/);
 assert.match(await p.locator('#round-cashout-hands-row').innerText(),/Remaining Hands/);
 await p.screenshot({path:`${dir}/08-cashout-en.png`});
 await p.locator('#round-cashout-hands').fill('3');
 await p.locator('#round-cashout-submit').click();
 await p.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='shop');
 pass('round-cashout-en');

 // 7. Shop in English + live language toggle back to Spanish inside Options -> Settings.
 assert.match(await p.locator('#game-shop-next').innerText(),/Next\s+Round/);
 assert.match(await p.locator('#game-shop-reroll').innerText(),/Reroll/);
 assert.match(await p.locator('.game-shop-voucher-caption').innerText(),/VOUCHER/);
 await p.screenshot({path:`${dir}/09-shop-en.png`});

 await p.locator('#blind-options').click();
 await p.locator('#blind-options-dialog').waitFor({state:'visible'});
 assert.equal(await p.locator('#blind-options-settings').innerText(),'Settings');
 await p.locator('#blind-options-settings').click();
 await p.locator('input[name="blind-language"][value="es"]').check();
 await p.waitForFunction(()=>document.documentElement.lang==='es');
 assert.equal(await p.locator('#blind-options-sub-back').innerText(),'Volver');
 await p.keyboard.press('Escape');
 await p.keyboard.press('Escape');
 assert.match(await p.locator('#game-shop-reroll').innerText(),/Renovar/);
 assert.match(await p.locator('.game-shop-voucher-caption').innerText(),/VALE/);
 pass('shop-en-and-live-switch-back-to-es');

 // 8. Also test a pre-seeded shop state in English via ?lang=en.
 const seeded=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce'});
 await seeded.addInitScript(({runKey,shopFixture})=>{localStorage.setItem(runKey,shopFixture);},{runKey,shopFixture});
 const q=await seeded.newPage();lastPage=q;
 q.on('pageerror',err=>report.pageErrors.push(err.message));
 await q.goto(origin+'?lang=en');
 await q.waitForFunction(()=>document.documentElement.lang==='en');
 await q.evaluate(()=>{location.hash='blind';});
 await q.waitForFunction(()=>document.querySelector('#blind-screen')?.dataset.mode==='shop');
 assert.match(await q.locator('#game-shop-reroll').innerText(),/Reroll/);
 await q.screenshot({path:`${dir}/10-seeded-shop-query-en.png`});
 await seeded.close();
 pass('query-param-lang-en-works-with-existing-run');

 assert.deepEqual(report.pageErrors,[]);
 report.status='passed';
 await writeFile(`${dir}/report.json`,JSON.stringify(report,null,2)+'\n');
 console.log(`PASS i18n-en: ${report.cases.length} browser groups`);
}catch(error){
 report.status='failed';
 report.error=error.stack||String(error);
 await writeFile(`${dir}/report.json`,JSON.stringify(report,null,2)+'\n');
 if(lastPage&&!lastPage.isClosed())await lastPage.screenshot({path:`${dir}/failed.png`,fullPage:true}).catch(()=>{});
 throw error;
}finally{
 await browser?.close();
 server.kill();
}

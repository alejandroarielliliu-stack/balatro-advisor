import {openWorkspace,reloadWorkspace,openRecordTools} from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createNewRun} from '../dist/src/run/start.js';

// Synthetic observations. Income literals follow L14; UI checks do not prove gameplay.
const remote=process.env.TAROT_MONEY_BASE_URL,origin=new URL(remote??'http://127.0.0.1:4214/');if(!origin.pathname.endsWith('/'))origin.pathname+='/';
const dir='docs/evidencia/tarot-money'+(remote?'/public':''),key='balatro-advisor.confirmed.v1';await mkdir(dir,{recursive:true});
const known=value=>({status:'known',source:'manual',value}),unknown={status:'unknown',reason:'No observado.'};
const held=['2S','3S','4S','5S','6S','7S','8S','9S'];
function fixture({pack=false,missing=false}={}){
 const created=createNewRun({runId:'synthetic-money-tarot',updatedAt:'2026-10-18T23:00:00Z',deckId:'blue',profileConfirmed:true});assert.equal(created.ok,true);const s=created.value;
 s.phase='shop';s.phaseData={origin:known({ante:1,kind:'small'})};s.observed.money=known(16);
 s.observed.shop=known({shopId:'shop',cardOffers:[],voucherOffers:[],packOffers:[],ignoredOtherOffers:[]});
 s.observed.jokers=known([2,7].map((sale,i)=>({instanceId:'owned:'+i,catalogId:i?'joker':'egg',sellValue:missing&&i?unknown:known(sale),edition:known('base'),stickers:known([]),counters:{}})));
 s.observed.jokerContext.value.consumables=known([{instanceId:'hermit',catalogId:'c_hermit',kind:'tarot',edition:'base',sellValue:1},{instanceId:'temperance',catalogId:'c_temperance',kind:'tarot',edition:'base',sellValue:1}]);s.observed.jokerContext.value.tarotsUsed=known(7);
 if(pack){s.phase='open_pack';s.phaseData={packId:known('pack'),returnTo:'shop',context:{offerId:'pack',shopId:'shop',catalogId:'arcana-mega',paid:8,remainingChoices:2,contents:known(['c_hermit','c_temperance','c_chariot','c_moon','c_sun'].map((catalogId,i)=>({entryId:'entry:'+i,kind:'tarot',catalogId}))),heldCardIds:unknown,selectedEntryIds:[],shopOrigin:known({ante:1,kind:'small'})}};}
 else{s.observed.deck=unknown;s.observed.resources.handSize=unknown;}
 return {schemaVersion:'confirmed-2',initialState:structuredClone(s),state:s,history:[]};
}
const files=['index.html','web/mesa.css',...['ui/app','ui/tarot-view','ui/pack-view','ui/pack-hand-picker','ui/arcana-choice-view','advisor/arcana-choices','advisor/composition','rules/tarot','rules/tarot-money','rules/pack-shop','rules/engine-evidence','rules/evidence','catalog/initial','storage/confirmed-store','storage/confirmed-record','state/validation','state/tarot-contract','state/pack-contract'].map(p=>'dist/src/'+p+'.js')];
const report={date:new Date().toISOString(),url:origin.href,commit:process.env.TAROT_MONEY_COMMIT??null,workflow:process.env.TAROT_MONEY_WORKFLOW??null,gameObservation:false,physicalAndroid:false,oracle:'L14 literal income + UI/persistence contracts; synthetic observations.',hashes:[],cases:[],pageErrors:[]};
const server=remote?null:spawn(process.execPath,['dist/src/server.js'],{env:{...process.env,PORT:'4214'},stdio:'pipe',windowsHide:true});let browser,last;
const pass=id=>{report.cases.push({id,status:'passed'});console.log('PASS',id);};
try{
 if(server)await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Server timeout')),15000);server.stdout.on('data',d=>{if(String(d).includes('Balatro Advisor local')){clearTimeout(timer);resolve();}});server.on('error',reject);});
 if(remote)for(const file of files){const response=await fetch(new URL(file+'?money='+Date.now(),origin));assert.equal(response.status,200,file);const bytes=Buffer.from(await response.arrayBuffer()),local=await readFile('out/'+file),hash=b=>createHash('sha256').update(b).digest('hex');assert.equal(hash(bytes),hash(local),file);report.hashes.push({file,sha256:hash(bytes)});}
 browser=await chromium.launch({channel:'chrome',headless:true});
 const raw=p=>p.evaluate(k=>localStorage.getItem(k),key),record=async p=>JSON.parse(await raw(p));
 const go=(p,s)=>s==='table'?openRecordTools(p):p.locator(`[data-screen="${s}"]`).click(),ready=p=>p.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
 const session=async(input=fixture(),viewport={width:1440,height:1000})=>{const context=await browser.newContext({viewport});const p=await context.newPage();last=p;p.on('pageerror',e=>report.pageErrors.push(e.message));await openWorkspace(p,new URL('#table',origin.href).href);await ready(p);await go(p,'archive');await p.locator('#import-file').setInputFiles({name:'synthetic-money.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(input))});await p.locator('#dialog-accept').click();await p.locator('#confirmation').waitFor({state:'hidden'});await go(p,'table');return {p,context};};
 const finish=async p=>{await p.locator('#performed').check();await p.locator('#dialog-accept').click();await p.locator('#confirmation').waitFor({state:'hidden'});};
 const reload=async p=>{await reloadWorkspace(p);await ready(p);await go(p,'table');};
 const a=await session(),p=a.p;let before=await raw(p);assert.equal(await p.locator('#tarot-hand-editor').count(),0);assert.equal(await p.locator('[data-tarot-target]').count(),0);assert.match(await p.locator('#tarot-panel .tarot-preview').innerText(),/\$16.*\$32/);assert.equal(await p.locator('#tarot-use').isDisabled(),false);assert.equal(await raw(p),before);await p.locator('#tarot-use').click();await p.locator('#dialog-cancel').click();assert.equal(await raw(p),before);pass('owned-hermit-no-hand-preview-and-cancel-readonly');
 await p.locator('#tarot-use').click();await finish(p);let saved=await record(p);assert.equal(saved.state.observed.money.value,32);assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,8);assert.deepEqual(saved.state.observed.jokerContext.value.consumables.value.map(c=>c.catalogId),['c_temperance']);assert.equal(saved.history.at(-1).evidence.verifiedAgainstGame,false);before=await raw(p);await reload(p);assert.equal(await raw(p),before);await p.locator('#shop-undo').click();saved=await record(p);assert.equal(saved.state.observed.money.value,16);assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,7);assert.equal(saved.state.observed.jokerContext.value.consumables.value.length,2);pass('owned-confirm-reload-and-undo-money-with-inventory');
 await p.locator('#tarot-consumable').selectOption('temperance');before=await raw(p);assert.match(await p.locator('#tarot-panel .tarot-preview').innerText(),/\$16.*\$25/);assert.equal(await raw(p),before);await p.locator('#tarot-use').click();await finish(p);saved=await record(p);assert.equal(saved.state.observed.money.value,25);assert.deepEqual(saved.state.observed.jokers.value.map(j=>j.sellValue.value),[2,7]);pass('temperance-pays-nine-without-selling-jokers');await a.context.close();
 const b=await session(fixture({pack:true})),q=b.p;before=await raw(q);assert.equal(await q.locator('[data-pack-choose="entry:0"]').isDisabled(),false);assert.match(await q.locator('[data-pack-entry="entry:0"]').innerText(),/\$16.*\$32/);assert.equal(await raw(q),before);await q.locator('[data-pack-choose="entry:0"]').click();await finish(q);saved=await record(q);assert.equal(saved.state.phaseData.context.remainingChoices,1);assert.equal(saved.state.observed.money.value,32);assert.equal(saved.state.phaseData.context.heldCardIds.status,'unknown');
 await q.locator('#pack-hand-open').click();
 const handPicker=q.locator('#pack-hand-dialog');await handPicker.waitFor({state:'visible'});
 for(const id of held)await handPicker.locator(`[data-pack-hand-card="${id}"]`).click();
 await handPicker.locator('#pack-observe-hand').click();await handPicker.waitFor({state:'hidden'});
 assert.equal(await q.locator('#confirmation').isVisible(),false);
 assert.deepEqual((await record(q)).state.phaseData.context.heldCardIds,known(held));
 await q.locator('[data-pack-choose="entry:1"]').click();await finish(q);saved=await record(q);assert.equal(saved.state.phase,'shop');assert.equal(saved.state.observed.money.value,41);assert.equal(saved.state.observed.jokerContext.value.tarotsUsed.value,9);assert.equal(saved.state.observed.jokerContext.value.consumables.value.length,2);pass('mega-money-observe-hand-later-and-direct-use-keeps-stock');await b.context.close();
 const c=await session(fixture({missing:true})),r=c.p;await r.locator('#tarot-consumable').selectOption('temperance');before=await raw(r);assert.equal(await r.locator('#tarot-use').isDisabled(),true);assert.match(await r.locator('#tarot-panel .tarot-preview').innerText(),/venta.*pendiente/i);await r.locator('#tarot-consumable').selectOption('hermit');assert.equal(await r.locator('#tarot-use').isDisabled(),false);assert.equal(await raw(r),before);pass('missing-sale-blocks-only-temperance');await c.context.close();
 const d=await session(fixture(),{width:390,height:844}),m=d.p;assert.equal(await m.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await m.locator('#tarot-panel').screenshot({path:dir+'/mobile-money.png'});before=await raw(m);await m.locator('#tarot-use').click();assert.equal(await m.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await m.screenshot({path:dir+'/mobile-confirmation.png',fullPage:false});await m.locator('#dialog-cancel').click();assert.equal(await raw(m),before);pass('mobile390-money-preview-and-confirmation-no-overflow');await d.context.close();
 assert.deepEqual(report.pageErrors,[]);report.status='passed';await writeFile(dir+'/report.json',JSON.stringify(report,null,2)+'\n');console.log('PASS money Tarot',report.cases.length,'browser groups; synthetic observations, not gameplay');
}catch(e){report.status='failed';report.error=e.stack??String(e);await writeFile(dir+'/report.json',JSON.stringify(report,null,2)+'\n');if(last&&!last.isClosed())await last.screenshot({path:dir+'/failed.png',fullPage:true}).catch(()=>{});throw e;}
finally{await browser?.close();server?.kill();}

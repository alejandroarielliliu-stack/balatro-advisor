import {logicalBounds} from './ui-logical-bounds.mjs';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {createConfirmedStore,analysisBinding} from '../dist/src/storage/confirmed-store.js';

// UI contracts only. No game-rule oracle, actual gameplay or physical Android.
const port='4224',origin=`http://127.0.0.1:${port}/`,dir='docs/evidencia/menu';
const key='balatro-advisor.confirmed.v1',motionKey='balatro-advisor.menu-motion.v1';
await mkdir(dir,{recursive:true});
const bank=JSON.parse(await readFile('evaluation/fixtures/dec02-development.json','utf8'));
const initial=structuredClone(bank.cases.find(item=>item.id==='DEC02-03').state);
// A real journal envelope with nonempty history, generated only for isolated setup.
const memory=new Map(),setup=createConfirmedStore(()=>({getItem:name=>memory.get(name)??null,setItem:(name,value)=>memory.set(name,value)}));
assert.equal(setup.initialize(initial).ok,true);
const prepared=setup.correct({confirmationId:'menu-fixture-observation',confirmed:true,expected:analysisBinding(initial),updatedAt:'2026-11-06T23:00:00.000Z',patch:{money:{status:'known',source:'manual',value:initial.observed.money.value+1}},reason:'Synthetic observation for menu navigation persistence.'});
assert.equal(prepared.ok,true);assert.equal(prepared.value.history.length,1);
const fixture=memory.get(key);
const report={date:new Date().toISOString(),url:origin,environment:'Chrome isolated profiles, desktop/mobile/landscape viewport emulation; not physical Android',gameObservation:false,userStudy:false,cases:[],limitations:[],pageErrors:[]};
const pass=(id,data={})=>{report.cases.push({id,status:'passed',...data});console.log('PASS',id);};
const server=spawn(process.execPath,['dist/src/server.js'],{env:{...process.env,PORT:port},stdio:'pipe',windowsHide:true});
let browser,lastPage;
try{
 await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(Error('Menu test server timed out')),15000);server.stdout.on('data',data=>{if(String(data).includes('Balatro Advisor local')){clearTimeout(timeout);resolve();}});server.on('error',reject);server.on('exit',()=>{clearTimeout(timeout);reject(Error('Menu test server stopped'));});});
 browser=await chromium.launch({channel:'chrome',headless:true});
 const session=async({saved=null,path='',motion=null,reducedMotion='reduce',denyCanvas=false,viewport={width:1440,height:900}}={})=>{
  const context=await browser.newContext({viewport,reducedMotion});
  await context.addInitScript(({saved,key,motion,motionKey,denyCanvas})=>{
   if(saved!==null)localStorage.setItem(key,saved);
   if(motion!==null)localStorage.setItem(motionKey,motion);
   window.__menuWrites=[];window.__menuDraws=0;
   const originalWrite=Storage.prototype.setItem;
   Storage.prototype.setItem=function(name,value){window.__menuWrites.push({key:name,value});return originalWrite.call(this,name,value);};
   if(typeof WebGLRenderingContext!=='undefined'){
    const originalDraw=WebGLRenderingContext.prototype.drawArrays;
    WebGLRenderingContext.prototype.drawArrays=function(...args){if(this.canvas.id==='menu-background')window.__menuDraws++;return originalDraw.apply(this,args);};
   }
   if(denyCanvas){const getContext=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(type,...args){return this.id==='menu-background'&&['webgl','webgl2','experimental-webgl','2d'].includes(type)?null:getContext.call(this,type,...args);};}
  },{saved,key,motion,motionKey,denyCanvas});
  const page=await context.newPage();lastPage=page;page.on('pageerror',error=>report.pageErrors.push(error.message));
  await page.goto(origin+path);await page.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
  await page.evaluate(()=>document.fonts.ready);return {page,context};
 };
 const view=(page,name)=>page.waitForFunction(expected=>document.body.dataset.view===expected,name);
 // Fixture route selection for non-menu workspaces; the real collection entry
 // remains exercised through its button. No run is created by this helper.
 const fromMenu=async(page,screen)=>{if(screen==='collection')await page.locator('#menu-collection').click();else await page.evaluate(target=>{location.hash=target;},screen);await view(page,screen);};
 const raw=page=>page.evaluate(key=>localStorage.getItem(key),key);
 const writes=page=>page.evaluate(()=>window.__menuWrites);
 const unchanged=async(page,expected)=>{assert.equal(await raw(page),expected,'Menu navigation preserves exact state and journal');assert.deepEqual((await writes(page)).filter(item=>item.key!==motionKey),[],'Menu never writes run/shop storage');};
 const openOptions=async page=>{await page.locator('#menu-options').click();await page.locator('#menu-settings').waitFor({state:'visible'});};
 const setMotion=async(page,value)=>{await openOptions(page);await page.locator(`input[name="menu-motion"][value="${value}"]`).check();await page.keyboard.press('Escape');await page.locator('#menu-settings').waitFor({state:'hidden'});};
 const draws=page=>page.evaluate(()=>window.__menuDraws);
 const screenshots=async(page,name)=>page.screenshot({path:`${dir}/${name}.png`});
 // Allow the last submitted WebGL frame to reach the compositor before taking
 // the stopped-pixel baseline. This does not excuse subsequent renderer draws.
 const settledScreenshot=async(page,clip)=>{let previous=await page.screenshot({clip});for(let i=0;i<10;i++){await page.waitForTimeout(100);const current=await page.screenshot({clip});if(previous.equals(current))return current;previous=current;}assert.fail('Disabled background did not reach a stable pixel baseline');};
 const empty=await session(),p=empty.page;
 await view(p,'menu');assert.equal(await p.locator('#menu-view').isVisible(),true);assert.equal(await p.locator('.app-header').isVisible(),false);assert.equal(await p.locator('#main').isVisible(),false);await unchanged(p,null);
 const menuHash=await p.evaluate(()=>location.hash);await p.locator('.skip-link').focus();await p.keyboard.press('Enter');await p.waitForFunction(()=>document.activeElement?.id==='menu-play');assert.equal(await p.evaluate(()=>location.hash),menuHash,'Menu skip link preserves route');await view(p,'menu');await unchanged(p,null);
 await p.locator('#menu-play').focus();await p.keyboard.press('Enter');await p.locator('#run-setup').waitFor({state:'visible'});assert.equal(await p.evaluate(()=>location.hash),'#setup');await view(p,'menu');assert.equal(await p.locator('#main').isVisible(),false);await unchanged(p,null);
 await p.locator('#setup-back').click();await p.locator('#run-setup').waitFor({state:'hidden'});assert.equal(await p.evaluate(()=>location.hash),'#menu');await p.waitForFunction(()=>document.activeElement?.id==='menu-play');await unchanged(p,null);
 await fromMenu(p,'archive');assert.equal(await p.locator('#main').isVisible(),true);assert.equal(await p.locator('#run-new').isVisible(),true);await unchanged(p,null);
 await p.evaluate(()=>{location.hash='table';});await view(p,'archive');assert.equal(await p.evaluate(()=>location.hash),'#archive','Retired #table redirects to #archive without writing');await unchanged(p,null);
 await p.locator('.brand-link').click();await view(p,'menu');await p.waitForFunction(()=>document.activeElement?.id==='menu-play');await p.goBack();await view(p,'archive');await p.goForward();await view(p,'menu');await unchanged(p,null);
 pass('root-play-setup-back-keyboard-brand-and-history-do-not-create-run');
 await p.locator('#menu-collection').click();await view(p,'collection');await p.locator('[data-collection-category="joker"]').click();await p.waitForFunction(()=>document.querySelectorAll('#collection-grid [data-joker]').length===15);await unchanged(p,null);
 await p.locator('#collection-back').click();await p.locator('#collection-back').click();await view(p,'menu');pass('collection-opens-category-menu-and-paginated-jokers-without-saving');
 await p.locator('#menu-options').focus();await p.keyboard.press('Enter');await p.locator('#menu-settings').waitFor({state:'visible'});assert.equal(await p.locator('#menu-settings').evaluate(dialog=>dialog.contains(document.activeElement)),true);await p.keyboard.press('Escape');await p.locator('#menu-settings').waitFor({state:'hidden'});await p.waitForFunction(()=>document.activeElement?.id==='menu-options');await unchanged(p,null);
 await fromMenu(p,'archive');await p.locator('.brand-link').click();await view(p,'menu');await openOptions(p);await p.goBack();await view(p,'archive');await p.locator('#menu-settings').waitFor({state:'hidden'});await unchanged(p,null);await p.locator('.brand-link').click();await view(p,'menu');
 pass('options-keyboard-escape-focus-and-back-close-modal');
 assert.equal(await p.locator('#menu-view').getAttribute('data-motion-preference'),'system');assert.equal(await p.locator('#menu-view').getAttribute('data-motion'),'off');const reduceDraws=await draws(p);await p.waitForTimeout(350);assert.equal(await draws(p),reduceDraws,'Reduced motion has no continuing WebGL draws');
 await setMotion(p,'on');assert.equal(await p.evaluate(key=>localStorage.getItem(key),motionKey),'on');
 const renderer=await p.locator('#menu-background').getAttribute('data-renderer');
 if(renderer==='webgl'){
  const clip={x:20,y:80,width:100,height:100};
  const firstDraws=await draws(p),movingBefore=await p.screenshot({clip});await p.waitForTimeout(350);const movingAfter=await p.screenshot({clip});assert.ok(await draws(p)>firstDraws,'Enabled motion actually draws new frames');assert.equal(movingBefore.equals(movingAfter),false,'Liquid pixels change while enabled');
  await setMotion(p,'off');await p.mouse.move(0,0);await p.waitForTimeout(180);const stoppedDraws=await draws(p),stillBefore=await settledScreenshot(p,clip);await p.waitForTimeout(350);const stillAfter=await p.screenshot({clip});assert.equal(await draws(p),stoppedDraws,'Disabled motion does not draw new frames');assert.equal(stillBefore.equals(stillAfter),true,'Background pixels stay fixed while disabled');
  await setMotion(p,'on');await fromMenu(p,'archive');await p.waitForTimeout(120);const outside=await draws(p);await p.waitForTimeout(350);assert.equal(await draws(p),outside,'Leaving the menu pauses animation');await p.locator('.brand-link').click();await view(p,'menu');
  pass('webgl-actual-frame-pixels-move-stop-and-pause-outside-menu',{renderer,sample:'100x100 background-only crop; no reference-image baseline'});
 }else report.limitations.push(`WebGL motion/pixel checks not executed: renderer=${renderer}`);
 await setMotion(p,'off');await p.reload();await view(p,'menu');assert.equal(await p.locator('#menu-view').getAttribute('data-motion-preference'),'off');assert.equal(await p.locator('#menu-view').getAttribute('data-motion'),'off');
 await setMotion(p,'system');assert.equal(await p.evaluate(key=>localStorage.getItem(key),motionKey),'system');await p.emulateMedia({reducedMotion:'no-preference'});await p.waitForFunction(()=>document.querySelector('#menu-view').dataset.motion==='on');await p.emulateMedia({reducedMotion:'reduce'});await p.waitForFunction(()=>document.querySelector('#menu-view').dataset.motion==='off');await unchanged(p,null);
 pass('motion-system-on-off-persist-and-follow-reduced-motion',{renderer});
 const sizes=[{width:1440,height:900},{width:390,height:844},{width:360,height:640},{width:844,height:390},{width:320,height:568}];
 for(const size of sizes){
  await p.setViewportSize(size);await p.mouse.move(0,0);await p.waitForTimeout(180);
  const geometry=await p.evaluate(()=>{const rect=element=>{const r=element.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};const kofi=document.querySelector('#menu-kofi');const kr=kofi?rect(kofi):null;return {width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth,nav:rect(document.querySelector('.menu-actions')),version:rect(document.querySelector('.menu-version')),kofi:kofi?{href:kofi.getAttribute('href'),target:kofi.getAttribute('target'),rel:kofi.getAttribute('rel')||'',...kr,hit:kofi.contains(document.elementFromPoint(kr.left+kr.width/2,kr.top+kr.height/2))}:null,controls:[...document.querySelectorAll('.menu-actions>a,.menu-actions>button')].map(element=>({id:element.id,...rect(element),hit:element.contains(document.elementFromPoint(element.getBoundingClientRect().x+element.getBoundingClientRect().width/2,element.getBoundingClientRect().y+element.getBoundingClientRect().height/2))}))};});
  assert.ok(geometry.scrollWidth<=geometry.width+1,`No horizontal overflow at ${size.width}`);const [logicalNav]=await p.locator('.menu-actions').evaluateAll(logicalBounds);const logicalWidth=await p.locator('#app-viewport').evaluate(frame=>frame.clientWidth);assert.ok(Math.abs((logicalNav.left+logicalNav.right)/2-logicalWidth/2)<=1,'Navigation is centered in the horizontal layout');
  for(const control of geometry.controls){assert.ok(control.left>=0&&control.top>=0&&control.right<=geometry.width+1&&control.bottom<=geometry.height+1,'Visible unclipped control: '+JSON.stringify({size,control}));assert.ok(control.width>=44&&control.height>=44,'Touch target is at least 44px');assert.equal(control.hit,true,'Control center remains clickable');}
  const overlaps=(a,b)=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
  assert.ok(geometry.kofi,'Ko-fi button is present on menu');
  assert.equal(geometry.kofi.href,'https://ko-fi.com/orstedp5','Ko-fi link points to expected profile');
  assert.equal(geometry.kofi.target,'_blank','Ko-fi link opens in new tab');
  assert.ok(geometry.kofi.rel.includes('noopener')&&geometry.kofi.rel.includes('noreferrer'),'Ko-fi link uses noopener noreferrer');
  assert.ok(geometry.kofi.left>=0&&geometry.kofi.top>=0&&geometry.kofi.right<=geometry.width+1&&geometry.kofi.bottom<=geometry.height+1,'Ko-fi button unclipped: '+JSON.stringify({size,kofi:geometry.kofi}));
  assert.ok(geometry.kofi.width>=44&&geometry.kofi.height>=44,'Ko-fi touch target is at least 44px');
  assert.equal(geometry.kofi.hit,true,'Ko-fi button center remains clickable');
  assert.equal(overlaps(geometry.kofi,geometry.version),false,'Ko-fi button does not overlap version badge');
  assert.equal(overlaps(geometry.kofi,geometry.nav),false,'Ko-fi button does not overlap main menu actions');
  await screenshots(p,`menu-${size.width}x${size.height}`);
 }
 await openOptions(p);await p.locator('#menu-settings-close').scrollIntoViewIfNeeded();assert.equal(await p.locator('#menu-settings-close').isVisible(),true);await screenshots(p,'options-320');await p.keyboard.press('Escape');await unchanged(p,null);
 pass('five-responsive-viewports-centered-touch-controls-and-options',{sizes,physicalAndroid:false});await empty.context.close();
 const saved=await session({saved:fixture}),q=saved.page;await unchanged(q,fixture);
 await q.locator('#menu-play').click();await q.locator('#run-setup').waitFor({state:'visible'});await q.locator('#setup-tab-continue').click();await unchanged(q,fixture);await q.locator('#setup-play').click();await view(q,'blind');assert.equal(await q.locator('#blind-money').innerText(),'$'+prepared.value.state.observed.money.value);assert.equal(JSON.parse(await raw(q)).history.length,1);await q.locator('.blind-menu-link').click();await view(q,'menu');await setMotion(q,'off');await q.locator('#menu-collection').click();await view(q,'collection');await q.locator('#collection-back').click();await view(q,'menu');await unchanged(q,fixture);await saved.context.close();
 pass('existing-state-and-nonempty-journal-byte-for-byte-unchanged');
 for(const [requested,expected] of [['table','archive'],['collection','collection'],['evaluation','evaluation'],['archive','archive']]){
  const deep=await session({saved:fixture,path:'#'+requested});await view(deep.page,'menu');assert.equal(await deep.page.evaluate(()=>location.hash),'#menu','Cold deep links still open the main menu');assert.equal(await deep.page.locator('#menu-view').isVisible(),true);assert.equal(await deep.page.locator('#main').isVisible(),false);await unchanged(deep.page,fixture);
  await deep.page.evaluate(target=>{location.hash=target;},requested);await view(deep.page,expected);
  assert.equal(await deep.page.locator(`[data-page="${expected}"]`).first().isVisible(),true);assert.equal(await deep.page.locator('#menu-view').isVisible(),expected==='collection');
  const hash=await deep.page.evaluate(()=>location.hash);if(expected==='collection')await deep.page.waitForFunction(()=>{const dialog=document.querySelector('#collection-view');return dialog.open&&dialog.contains(document.activeElement);});else{await deep.page.locator('.skip-link').focus();await deep.page.keyboard.press('Enter');await deep.page.waitForFunction(()=>document.activeElement?.id==='main');}assert.equal(await deep.page.evaluate(()=>location.hash),hash,'Focus navigation preserves the internally selected route');await view(deep.page,expected);
  await unchanged(deep.page,fixture);await deep.context.close();
 }
 pass('four-cold-deep-links-open-menu-and-internal-routes-preserve-record');
 const fallback=await session({denyCanvas:true}),f=fallback.page;await view(f,'menu');assert.equal(await f.locator('#menu-background').getAttribute('data-renderer'),'css');assert.equal(await f.locator('#menu-view').evaluate(element=>getComputedStyle(element).backgroundImage!=='none'),true);const fallbackDraws=await draws(f);await setMotion(f,'on');await f.waitForTimeout(350);assert.equal(await draws(f),fallbackDraws);await screenshots(f,'menu-css-fallback');await f.locator('#menu-play').click();await f.locator('#run-setup').waitFor({state:'visible'});await unchanged(f,null);await f.locator('#setup-back').click();await f.locator('#run-setup').waitFor({state:'hidden'});await fromMenu(f,'archive');await f.locator('.brand-link').click();await view(f,'menu');await f.locator('#menu-collection').click();await view(f,'collection');await unchanged(f,null);await fallback.context.close();
 pass('denied-webgl-and-2d-use-static-css-with-working-navigation');
 assert.deepEqual(report.pageErrors,[]);report.status='passed';await writeFile(`${dir}/report.json`,JSON.stringify(report,null,2)+'\n');console.log(`PASS main menu: ${report.cases.length} browser groups`);
}catch(error){report.status='failed';report.error=error.stack||String(error);await writeFile(`${dir}/report.json`,JSON.stringify(report,null,2)+'\n');if(lastPage&&!lastPage.isClosed())await lastPage.screenshot({path:`${dir}/failed.png`,fullPage:true}).catch(()=>{});throw error;}
finally{await browser?.close();server.kill();}

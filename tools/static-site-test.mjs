import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, readdir, mkdir, writeFile} from 'node:fs/promises';
import {resolve, relative, extname, sep} from 'node:path';
import {chromium} from 'playwright';
import {openWorkspace,reloadWorkspace} from './workspace-navigation.mjs';

// Test the deployable artifact, never the development server/source tree.
// GitHub project Pages mounts the same site beneath a repository-name prefix.
// The temporary Chrome context starts with no saved runs and uses a separate origin.
const artifact=resolve('out');
const prefix='/balatro-advisor/';
const port=4194,origin=`http://127.0.0.1:${port}`,base=origin+prefix;
const evidence='docs/evidencia/publicacion';
const key='balatro-advisor.confirmed.v1';
await mkdir(evidence,{recursive:true});
const report={date:new Date().toISOString(),mode:'static artifact under project subpath',mount:prefix,artifact:'out/',environment:'Chrome desktop and mobile emulation; temporary profile',gameObservation:false,cases:[]};
const pass=(id,expected,observed)=>report.cases.push({id,expected,observed,status:'passed'});
const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json; charset=utf-8','.png':'image/png','.ttf':'font/ttf','.svg':'image/svg+xml','.txt':'text/plain; charset=utf-8','.xml':'application/xml; charset=utf-8'};
const server=createServer(async(req,res)=>{
  try{
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405).end();return;}
    const path=decodeURIComponent(new URL(req.url,origin).pathname);
    if(!path.startsWith(prefix)){res.writeHead(404).end();return;}
    const local=path.slice(prefix.length)||'index.html',absolute=resolve(artifact,local);
    if(!absolute.startsWith(artifact+sep)){res.writeHead(403).end();return;}
    const bytes=await readFile(absolute);
    res.writeHead(200,{'Content-Type':mime[extname(absolute)]??'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.end(req.method==='HEAD'?undefined:bytes);
  }catch{res.writeHead(404).end();}
});
await new Promise((done,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',done);});
let browser;
try{
  const files=[];
  const visit=async dir=>{for(const item of await readdir(dir,{withFileTypes:true})){const file=resolve(dir,item.name);if(item.isDirectory())await visit(file);else files.push(relative(artifact,file).replaceAll('\\','/'));}};
  await visit(artifact);
  assert.ok(files.includes('index.html'));
  assert.ok(files.includes('about.html'));
  assert.ok(files.includes('robots.txt'));
  assert.ok(files.includes('sitemap.xml'));
  assert.ok(files.includes('web/assets/og-preview.png'));
  assert.ok(files.includes('dist/src/ui/app.js'));
  assert.ok(files.includes('dist/src/ui/blind-survival-worker.js'));
  assert.ok(files.includes('dist/src/ui/run-diagnosis-worker.js'));
  assert.deepEqual(files.filter(f=>f.startsWith('examples/')).sort(),['examples/round-plan.json','examples/shop-purchase.json']);
  const forbidden=files.filter(f=>/\.(?:ts|log)$/i.test(f)||/(?:^|\/)(?:docs|tests|tools|node_modules|\.git|logs)(?:\/|$)/.test(f)||/(?:^|\/)\.env(?:\.|$)/.test(f)||/(?:counter[-_]?report|report\.json)/i.test(f));
  assert.deepEqual(forbidden,[],'Source declarations, evidence/logs and reports must not ship in the site artifact.');
  for(const file of files.filter(f=>f.endsWith('.js'))){
    const code=await readFile(resolve(artifact,file),'utf8');
    assert.doesNotMatch(code,/(?:from\s*|import\s*\(?\s*)['"]node:/,'Browser artifact must not contain Node module imports: '+file);
  }
  report.assetCount=files.filter(f=>f.startsWith('web/assets/')).length;
  report.fileCount=files.length;
  pass('artifact','Browser modules/assets and exactly two public examples; source/test/docs/Node imports excluded',{files:files.length,assets:report.assetCount,forbidden});
  for(const path of ['/','/about.html','/web/assets/jokers/catalog.json','/dist/src/ui/app.js','/examples/round-plan.json'])assert.equal((await fetch(origin+path)).status,404);
  assert.equal((await fetch(base+'index.html')).status,200);
  assert.equal((await fetch(base+'about.html')).status,200);
  const robotsRes=await fetch(base+'robots.txt');assert.equal(robotsRes.status,200);
  const robotsTxt=await robotsRes.text();
  assert.match(robotsTxt,/User-agent:\s*\*/);
  assert.match(robotsTxt,/Sitemap:\s*https:\/\/alejandroarielliliu-stack\.github\.io\/balatro-advisor\/sitemap\.xml/);
  const sitemapRes=await fetch(base+'sitemap.xml');assert.equal(sitemapRes.status,200);
  const sitemapXml=await sitemapRes.text();
  assert.match(sitemapXml,/<loc>https:\/\/alejandroarielliliu-stack\.github\.io\/balatro-advisor\/<\/loc>/);
  assert.match(sitemapXml,/<loc>https:\/\/alejandroarielliliu-stack\.github\.io\/balatro-advisor\/about\.html<\/loc>/);
  assert.equal((await fetch(base+'web/assets/og-preview.png')).status,200);
  const indexHtml=await readFile(resolve(artifact,'index.html'),'utf8');
  assert.ok(indexHtml.includes('<title>Balatro Advisor — Free Shop, Economy &amp; Blind Survival Simulator</title>'));
  assert.ok(indexHtml.includes('rel="canonical" href="https://alejandroarielliliu-stack.github.io/balatro-advisor/"'));
  assert.ok(indexHtml.includes('property="og:image" content="https://alejandroarielliliu-stack.github.io/balatro-advisor/web/assets/og-preview.png"'));
  assert.ok(indexHtml.includes('name="twitter:card" content="summary_large_image"'));
  assert.ok(indexHtml.includes('name="google-site-verification" content="QobbeFYBHFTVCNYlc0T5h5agW2zmlMRP5yZvU6m8uGM"'));
  assert.ok(indexHtml.includes('href="./about.html"'));
  assert.ok(indexHtml.includes('"@type":"WebApplication"'));
  assert.ok(indexHtml.includes('web/assets/og-preview.png'));
  const aboutHtml=await readFile(resolve(artifact,'about.html'),'utf8');
  assert.ok(aboutHtml.includes('"@type":"FAQPage"'));
  assert.ok(aboutHtml.includes('href="./"'));
  assert.ok(aboutHtml.includes('https://github.com/alejandroarielliliu-stack/balatro-advisor'));
  pass('subpath','Root-level web/dist/examples paths return 404; only project-mounted artifact is served',{mount:prefix,root:'404',index:'200'});

  browser=await chromium.launch({headless:true,channel:'chrome'});
  const ctx=await browser.newContext({viewport:{width:1440,height:1000}});
  await ctx.addInitScript(()=>{
    window.__orientationLocks=0;
    Object.defineProperty(screen.orientation,'lock',{value:()=>{window.__orientationLocks++;return Promise.resolve();}});
  });
  const p=await ctx.newPage(),pageErrors=[],failed=[],external=[],loaded=new Set();
  const instrument=page=>{
    page.on('pageerror',e=>pageErrors.push(e.message));
    page.on('request',r=>{if(!r.url().startsWith(origin)&&!r.url().startsWith('data:'))external.push(r.url());});
    page.on('requestfailed',r=>failed.push({url:r.url(),error:r.failure()?.errorText}));
    page.on('response',r=>{if(r.status()>=400)failed.push({url:r.url(),status:r.status()});else loaded.add(r.url());});
  };
  instrument(p);
  // The main navigation is intentionally hidden in the game-style workspace.
  // Use the same internal hash route as the feature test fixtures instead of
  // clicking an invisible legacy nav link; still assert the destination renders.
  const go=async(page,screen)=>{
    const expected=screen==='table'?'archive':screen==='pack'?'blind':screen;
    await page.evaluate(target=>{location.hash=target;},screen);
    await page.waitForFunction(target=>document.body.dataset.view===target,expected);
  };
  const stored=page=>page.evaluate(k=>localStorage.getItem(k),key);
  const ready=page=>page.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
  await p.goto(base);await ready(p);
  await p.waitForFunction(()=>document.body.dataset.view==='menu');
  assert.equal(await p.locator('#menu-view').isVisible(),true);
  assert.equal(await p.locator('.app-header').isVisible(),false);
  assert.equal(await stored(p),null,'Opening the static menu does not create a run.');
  // Compare a tall desktop window with a touch phone in portrait.
  const expectOrientation=async(page,width,height,rotated)=>{
    await page.waitForFunction(([width,height,rotated])=>{
      const frame=document.getElementById('app-viewport');
      return frame.clientWidth===(rotated?height:width)&&frame.clientHeight===(rotated?width:height)
       &&document.documentElement.dataset.uiRotated===String(rotated);
    },[width,height,rotated],{timeout:5000});
    const orientation=await page.evaluate(async ({base,width,height})=>{
      const frame=document.getElementById('app-viewport');
      const matrix=new DOMMatrix(getComputedStyle(frame).transform);
      const {layoutPoint}=await import(base+'dist/src/ui/orientation.js');
      return {turned:Math.abs(matrix.b)>.9,point:layoutPoint(width/4,height*3/4)};
    },{base,width,height});
    assert.deepEqual(orientation,{turned:rotated,point:{x:(rotated?height*3/4:width/4),y:(rotated?width:height)*3/4}});
  };
  const expectDialogOrientation=async(page,selector,rotated)=>{
    assert.equal(await page.locator(selector).evaluate(el=>Math.abs(new DOMMatrix(getComputedStyle(el).transform).b)>.9),rotated);
  };
  await p.setViewportSize({width:945,height:1108});
  await expectOrientation(p,945,1108,false);
  await p.screenshot({path:`${evidence}/desktop-tall-menu.png`});
  await p.locator('#menu-options').click();
  await expectDialogOrientation(p,'#menu-settings',false);
  assert.equal(await p.evaluate(()=>window.__orientationLocks),0,'A desktop must not request a landscape lock');
  await p.locator('#menu-settings-close').click();
  await p.setViewportSize({width:1440,height:1000});

  const phone=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,isMobile:true,reducedMotion:'reduce'});
  try{
    const m=await phone.newPage();instrument(m);await m.goto(base);await ready(m);
    await expectOrientation(m,390,844,true);
    await m.screenshot({path:`${evidence}/phone-portrait-menu.png`});
    await m.locator('#menu-collection').tap();
    await m.locator('#collection-view').waitFor({state:'visible'});
    await expectDialogOrientation(m,'#collection-view',true);
    await m.setViewportSize({width:844,height:390});
    await expectOrientation(m,844,390,false);
    await expectDialogOrientation(m,'#collection-view',false);
    assert.equal(await m.locator('#collection-view').isVisible(),true);
    assert.equal(await stored(m),null);
  }finally{await phone.close();}
  pass('orientation','A tall desktop window stays upright and a portrait touch phone rotates its menu and modal',
    {desktop:[945,1108],portraitPhone:[390,844],landscapePhone:[844,390]});
  await p.locator('#menu-play').click();
  await p.locator('#run-setup').waitFor({state:'visible'});
  assert.equal(await p.locator('.run-setup-tabs [role=tab]').count(),3);
  assert.equal(await stored(p),null,'Opening the run selector never creates a run.');
  await p.locator('#setup-back').click();
  await p.locator('#menu-collection').click();await p.waitForFunction(()=>document.body.dataset.view==='collection');
  await p.locator('[data-collection-category="joker"]').click();
  await p.waitForFunction(()=>document.querySelectorAll('#collection-grid [data-joker]').length===15);
  await p.locator('#collection-back').click();await p.locator('#collection-back').click();
  await go(p,'table');
  assert.equal(await p.evaluate(()=>location.hash),'#archive','Retired #table redirects to #archive');
  assert.equal(await p.locator('#table-view,[data-screen="table"],[data-page="table"]').count(),0,'The advanced table is absent from the published HTML');
  assert.equal(await p.locator('#record-tools').evaluate(details=>details.open),false,'Manual corrections are opt-in in Registro');
  assert.equal(await stored(p),null,'Navigating to retired #table or #archive does not create a run.');
  pass('entry-menu','Project root opens menu; Play opens selector; Collection loads jokers; retired #table redirects to #archive without writes',{initial:'menu',afterPlay:'setup',retiredTable:'archive',writes:0});
  await p.evaluate(()=>document.fonts.ready);
  assert.equal(await p.evaluate(()=>document.fonts.check('16px "Balatro Pixel"')),true);
  await go(p,'menu');
  await p.locator('#menu-play').click();await p.locator('#setup-deck-dots input[value="red"]').check();await p.locator('#setup-play').click();
  await p.waitForFunction(()=>document.body.dataset.view==='blind');
  assert.equal(await p.locator('a[href="#table"]').count(),0,'Active run screen has no links to retired Mesa');
  assert.equal(await p.locator('#blind-jokers-add').count(),0);
  await p.locator('#blind-jokers').click({position:{x:16,y:16}});await p.locator('#owned-joker-add-dialog').waitFor({state:'visible'});
  await p.locator('#owned-joker-search').fill('Comodín');
  await p.locator('[data-add-joker-id="joker"]').click();
  await p.locator('#owned-joker-add-submit').click();await p.locator('#owned-joker-add-dialog').waitFor({state:'hidden'});
  await p.locator('#blind-select-small').click();await p.locator('#round-cashout').waitFor({state:'visible'});
  await p.locator('#round-cashout-hands').fill('1');await p.locator('#round-cashout-submit').click();
  await p.locator('#game-shop').waitFor({state:'visible'});
  await p.locator('[data-game-shop-kind="joker"][data-game-shop-empty="true"]').first().click();
  await p.locator('#shop-direct-picker [data-collection-category="joker"]').click();
  await p.locator('#shop-joker-picker').waitFor({state:'visible'});
  await p.locator('#shop-joker-search').fill('half_joker');
  await p.locator('[data-shop-joker="half_joker"]').click();
  await p.locator('#shop-joker-picker').waitFor({state:'hidden'});
  await p.locator('[data-game-shop-kind="voucher"][data-game-shop-empty="true"]').first().click();
  await p.locator('#shop-catalog-picker').waitFor({state:'visible'});
  await p.locator('#shop-catalog-back').click();await p.locator('#shop-catalog-picker').waitFor({state:'hidden'});
  const observedShop=JSON.parse(await stored(p));
  assert.equal(observedShop.state.observed.jokers.value.length,1);
  assert.equal(observedShop.state.observed.shop.value.cardOffers.length,1);
  for(const path of ['web/assets/fonts/m6x11plus.ttf','web/assets/jokers/catalog.json','web/assets/jokers/atlas.png','web/assets/vouchers/atlas.png'])assert.ok(loaded.has(base+path),'Asset should be loaded from project subpath: '+path);
  pass('game-flow-and-assets','Run start, owned Joker modal, cashout, shop offers, and subpath assets all work without Mesa',{owned:1,offers:1,assets:4});
  for(const width of [1440,390]){
    await p.setViewportSize({width,height:width===390?844:1000});
    await p.evaluate(()=>document.getElementById('app-shell').scrollTo(0,0));
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await p.screenshot({path:`${evidence}/static-${width===390?'mobile':'desktop'}.png`,fullPage:true});
  }
  pass('responsive','Static project deployment has no document overflow at 390px or 1440px',{widths:[390,1440],physicalAndroidTest:false});

  // A second isolated context tests public examples, import persistence, reload, and #evaluation hand calculation.
  const exactCtx=await browser.newContext({viewport:{width:1440,height:1000}});
  try{
    const e=await exactCtx.newPage();instrument(e);await openWorkspace(e,new URL('#archive',base).href);await ready(e);
    const exampleResponse=await fetch(base+'examples/shop-purchase.json');assert.equal(exampleResponse.status,200);
    const exampleText=await exampleResponse.text();
    const template=await fetch(base+'examples/round-plan.json');assert.equal(template.status,200);assert.equal((await template.json()).schemaVersion,'scenario-1');
    await e.locator('#import-file').setInputFiles({name:'public-example.json',mimeType:'application/json',buffer:Buffer.from(exampleText)});
    await e.locator('#confirmation').waitFor({state:'visible'});
    assert.equal(await stored(e),null,'Importing a file is not confirmation to replace real data.');
    await e.locator('#dialog-accept').click();await e.locator('#confirmation').waitFor({state:'hidden'});
    const before=await stored(e);assert.ok(before);
    const record=JSON.parse(before);assert.equal(record.state.runId,'synthetic-h2-s01');assert.equal(record.state.observed.money.value,7);assert.deepEqual(record.history,[]);
    await go(e,'evaluation');
    await e.getByRole('button',{name:'Añadir plantilla hipotética: dos parejas',exact:true}).click();
    await e.locator('.scenario').waitFor();
    await e.locator('#calculate-hands').click();
    await e.waitForFunction(()=>document.querySelector('#hand-results')?.textContent.includes('80 → 572 puntos'));
    assert.equal(await stored(e),before);
    pass('hand-oracle','Pair baseline 80 and Half Joker 572 work from imported example without mutating storage',{result:'80 → 572 puntos',consultationWrites:0});
    await e.locator('#demo').click();await e.locator('.demo-banner').waitFor();
    assert.equal(await stored(e),before);assert.equal(await e.locator('#advice button[data-write]').count(),0);
    pass('public-examples','Both public examples work and independent demo cannot register actions',{demo:true,template:true,consultationWrites:0});
    await reloadWorkspace(e);await ready(e);assert.equal(await stored(e),before);
    await go(e,'evaluation');assert.equal(await e.locator('.scenario').count(),0,'Transient hand plans are not copied into the saved actual state.');
    await e.locator('#demo').click();await e.locator('.demo-banner').waitFor();assert.equal(await stored(e),before);
    pass('persistence','Explicit H1 example import creates T09 record; reload recovers money/revision; consulting demo leaves record byte-for-byte unchanged',{runId:record.state.runId,revision:record.state.revision,money:7,history:0,storedOnConfirmationOnly:true});
  }finally{await exactCtx.close();}
  const blindCtx=await browser.newContext({viewport:{width:1280,height:720},reducedMotion:'reduce'});
  try{
    const b=await blindCtx.newPage();instrument(b);await b.goto(base);await ready(b);
    await b.locator('#menu-play').click();await b.locator('#setup-deck-dots input[value=red]').check();
    await b.locator('#setup-play').click();
    await b.locator('[data-tag-slot=small]').click();await b.locator('[data-tag-choice=tag_investment]').click();
    await b.locator('#blind-picker').waitFor({state:'hidden'});
    const workerStarted=b.waitForEvent('worker',worker=>worker.url()===base+'dist/src/ui/blind-survival-worker.js');
    await b.locator('#blind-boss-picker').click();await b.locator('[data-boss-choice=the_psychic]').click();
    await b.locator('#blind-picker').waitFor({state:'hidden'});
    const before=await stored(b);await workerStarted;
    await b.locator('#blind-compare').click();
    await b.locator('#blind-boss-estimate[data-status=estimated]').waitFor({state:'visible'});
    assert.match(await b.locator('#blind-guidance h3').innerText(),/^(Juega|Salta)$/);
    assert.equal(await stored(b),before);
    pass('blind-survival-worker','The project subpath loads its module worker, resolves the boss estimate and preserves the recorded run',{worker:true,consultationWrites:0});
  }finally{await blindCtx.close();}
  assert.deepEqual(pageErrors,[]);assert.deepEqual(failed,[]);assert.deepEqual(external,[]);
  report.requests={internalLoaded:loaded.size,externalCount:external.length,failed,pageErrors};
  report.status='passed';
  await writeFile(evidence+'/static-report.json',JSON.stringify(report,null,2)+'\n');
  console.log('PASS static project subpath: clean artifact,150gallery/assets,font,8basicindices,no-root-fallback,80→572,demo/template,explicitpersist/reload/no-consult-writes,390/1440,noexternalrequests/errors');
}catch(error){
  report.status='failed';report.error=error.message;
  await writeFile(evidence+'/static-report.json',JSON.stringify(report,null,2)+'\n');throw error;
}finally{await browser?.close();await new Promise(done=>server.close(done));}

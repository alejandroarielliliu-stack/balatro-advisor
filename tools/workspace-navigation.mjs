import assert from 'node:assert/strict';

// Fixture navigation for feature-specific browser runners, not a product bypass.
// Every real document navigation must first reach the mandatory main menu.
// Only then does the fixture select an internal route so tests for shop, deck,
// journal, etc. remain isolated from the separately tested startup wizard.
// This does not prove that a deep link or reload opens the requested workspace.
const screens=new Set(['menu','table','blind','pack','evaluation','archive','collection']);
const storageKey='balatro-advisor.confirmed.v1';

async function enterWorkspace(page,screen){
 await page.waitForFunction(()=>location.hash==='#menu'&&document.body.dataset.view==='menu'&&!!document.getElementById('menu-play'));
 assert.equal(await page.locator('#menu-view').isVisible(),true,'Document navigation first opens the main menu');
 if(screen==='menu')return;
 const before=await page.evaluate(key=>localStorage.getItem(key),storageKey);
 const expected=screen==='table'?'archive':screen==='pack'?'blind':screen;
 await page.evaluate(target=>{location.hash=target;},screen);
 await page.waitForFunction(target=>document.body.dataset.view===target,expected);
 assert.equal(await page.evaluate(key=>localStorage.getItem(key),storageKey),before,'Fixture route selection never writes the confirmed run');
 if(screen==='table')await openRecordTools(page);
}

export async function openRecordTools(page){
 if(await page.locator('body').getAttribute('data-view')!=='archive'){
  await page.locator('[data-screen="archive"]').click();
  await page.waitForFunction(()=>document.body.dataset.view==='archive');
 }
 const tools=page.locator('#record-tools');
 if(!await tools.evaluate(element=>element.open))await tools.locator(':scope > summary').click();
}

function requestedScreen(url){
 const screen=new URL(String(url)).hash.slice(1)||'menu';
 assert.ok(screens.has(screen),'Feature fixture requests a recognized internal route: '+screen);
 return screen;
}

export async function openWorkspace(page,url,options){
 const screen=requestedScreen(url);
 const response=await page.goto(url,options);
 await enterWorkspace(page,screen);
 return response;
}

export async function reloadWorkspace(page,options){
 const screen=requestedScreen(page.url());
 const recordToolsOpen=screen==='archive'&&await page.locator('#record-tools').evaluate(element=>element.open);
 const response=await page.reload(options);
 await enterWorkspace(page,screen);
 if(recordToolsOpen)await openRecordTools(page);
 return response;
}

/** Newly opened tabs automatically take writer control; focusing `owner` hands it back so `reader` stays read-only. */
export async function keepWriterIn(owner,reader){
 await reader.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
 await owner.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await owner.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Esta pestaña tiene'));
 await reader.waitForFunction(()=>document.querySelector('#ownership')?.textContent.includes('Modo lectura'));
}

import {getLocale,t} from '../i18n/index.js';
import {ACTIVE_SHOP_ENGINE,ACTIVE_SHOP_POLICY_VERSION,LEGACY_MC_SHOP_POLICY_VERSION,LEGACY_UTILITY_SHOP_POLICY_VERSION,RUN_DIAGNOSIS_POLICY} from '../advisor/run-diagnosis.js';
import type {RunAssessment,ShopDiagnosisEngine} from '../advisor/run-diagnosis.js';
import type {GameState} from '../state/model.js';
import {analysisBinding,canonical} from '../storage/confirmed-record.js';
import type {RunDiagnosisResponse} from './run-diagnosis-worker.js';
import {currentShopPlan} from './shop-plan-view.js';

export const SHOP_ENGINE_STORAGE_KEY='balatro-advisor.shop-engine.v1';

export type RunDiagnosisView=
 |{status:'idle'|'pending'}
 |{status:'ready';result:RunAssessment}
 |{status:'unavailable';reason:string};

export interface RunDiagnosisControllerOptions {
 engine?:ShopDiagnosisEngine;
}

function parseEngineToken(raw:string|null|undefined):ShopDiagnosisEngine|null {
 if(!raw)return null;
 const norm=raw.trim().toLowerCase();
 if(norm==='legacy-1.9'||norm==='1.9'||norm===RUN_DIAGNOSIS_POLICY)return 'legacy-1.9';
 if(norm==='utility-2.1-bt'||norm==='2.1-bt'||norm==='2.1')return 'utility-2.1-bt';
 if(norm==='utility-2.1-mc'||norm==='2.1-mc'||norm==='mc')return 'utility-2.1-mc';
 if(norm==='utility-b2-dev'||norm==='b2-dev'||norm==='b2')return 'utility-b2-dev';
 return null;
}

/** Read-only resolution of the active browser shop engine (`utility-b2-dev` by default,
 * with `utility-2.1-mc`, `utility-2.1-bt`, and `legacy-1.9` selectable via controller option,
 * `?shopEngine=utility-2.1-mc`/`?shopEngine=utility-2.1-bt`/`?shopEngine=1.9`, or read-only
 * `localStorage` override). Never writes storage. */
export function resolveShopDiagnosisEngine(explicit?:ShopDiagnosisEngine):ShopDiagnosisEngine {
 if(explicit)return explicit;
 try{
  const search=typeof location==='object'&&location&&typeof location.search==='string'?location.search:'';
  if(search){
   const params=new URLSearchParams(search);
   const fromQuery=parseEngineToken(params.get('shopEngine')??params.get('advisor'));
   if(fromQuery)return fromQuery;
  }
 }catch{/* Ignore non-browser environments without location. */}
 try{
  const stored=typeof localStorage==='object'&&localStorage?localStorage.getItem(SHOP_ENGINE_STORAGE_KEY):null;
  const fromStorage=parseEngineToken(stored);
  if(fromStorage)return fromStorage;
 }catch{/* Read-only fallback lookup never blocks advice. */}
 return ACTIVE_SHOP_ENGINE;
}

export function createRunDiagnosisController(changed:()=>void,options?:RunDiagnosisControllerOptions){
 let view:RunDiagnosisView={status:'idle'};
 let currentKey:string|null=null,requestId=0;
 let worker:Worker|undefined,debounce:ReturnType<typeof setTimeout>|undefined,timeout:ReturnType<typeof setTimeout>|undefined;
 let inFlight=false;

 function disposeWorker(){
  worker?.terminate();
  worker=undefined;
  inFlight=false;
  clearTimeout(timeout);
 }

 function update(state:GameState|null){
  const input=state&&(state.phase==='shop'||state.phase==='blind_select')?state:null;
  const objective=input?.phase==='shop'?currentShopPlan(input):undefined;
  const engine=resolveShopDiagnosisEngine(options?.engine);
  const policyVersion=engine==='legacy-1.9'
   ?RUN_DIAGNOSIS_POLICY
   :engine==='utility-2.1-bt'
    ?LEGACY_UTILITY_SHOP_POLICY_VERSION
    :engine==='utility-2.1-mc'
     ?LEGACY_MC_SHOP_POLICY_VERSION
     :ACTIVE_SHOP_POLICY_VERSION;
  const locale=getLocale();
  const key=input?JSON.stringify(canonical([locale,policyVersion,analysisBinding(input),input,objective??null])):null;
  if(key===currentKey)return;
  currentKey=key;
  const request=++requestId;
  clearTimeout(debounce);
  // A running worker cannot process a cancellation message until its
  // simulation finishes. Stop it to let the newest state start immediately.
  if(inFlight)disposeWorker();
  if(!input||!key){view={status:'idle'};return;}
  view={status:'pending'};
  debounce=setTimeout(()=>{
   if(request!==requestId||key!==currentKey)return;
   const fail=()=>{
    if(request!==requestId||key!==currentKey)return;
    disposeWorker();
    view={status:'unavailable',reason:t('advisor.unavailable')};
    changed();
   };
   try{worker??=new Worker(new URL('./run-diagnosis-worker.js',import.meta.url),{type:'module'});}
   catch{fail();return;}
   const active=worker;
   active.onmessage=({data}:MessageEvent<RunDiagnosisResponse>)=>{
    if(worker!==active||!inFlight||data.requestId!==requestId||data.key!==currentKey)return;
    clearTimeout(timeout);
    inFlight=false;
    view={status:'ready',result:data.result};
    changed();
   };
   active.onerror=event=>{event.preventDefault();if(worker===active)fail();};
   active.onmessageerror=()=>{if(worker===active)fail();};
   inFlight=true;
   timeout=setTimeout(fail,15_000);
   try{active.postMessage({requestId:request,key,state:input,engine,locale,...(objective?{objective}:{})});}
   catch{fail();}
  },80);
 }

 return {update,read:()=>view};
}

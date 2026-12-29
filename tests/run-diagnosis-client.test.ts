import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {ACTIVE_SHOP_ENGINE} from '../src/advisor/run-diagnosis.js';
import {createNewRun} from '../src/run/start.js';
import {createRunDiagnosisController,resolveShopDiagnosisEngine,SHOP_ENGINE_STORAGE_KEY} from '../src/ui/run-diagnosis-client.js';
import type {RunDiagnosisRequest,RunDiagnosisResponse} from '../src/ui/run-diagnosis-worker.js';
import {known,success} from './helpers.js';

test('rejects a stale worker result even when an imported state shares the same revision',async()=>{
 const jobs:{worker:FakeWorker;input:RunDiagnosisRequest}[]=[];
 class FakeWorker {
  onmessage?: (message:{data:RunDiagnosisResponse})=>void;
  terminated=false;
  postMessage(input:RunDiagnosisRequest){jobs.push({worker:this,input});}
  terminate(){this.terminated=true;}
 }
 const original=Object.getOwnPropertyDescriptor(globalThis,'Worker');
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:FakeWorker});
 const changes:string[]=[];
 const controller=createRunDiagnosisController(()=>{
  const result=controller.read();
  if(result.status==='ready')changes.push(result.result.diagnosis.reason);
 });
 try{
  const first=success(createNewRun({runId:'same-revision-import',deckId:'red',profileConfirmed:true,updatedAt:'2026-11-27T12:00:00Z'}));
  const second=structuredClone(first);
  second.observed.money=known(20);
  controller.update(first);
  await wait(110);
  assert.equal(jobs.length,1);
  controller.update(second);
  await wait(110);
  assert.equal(jobs.length,2);
  assert.equal(jobs[0]!.worker.terminated,true);
  assert.notEqual(jobs[0]!.input.key,jobs[1]!.input.key);
  const complete=({worker,input}:typeof jobs[number],reason:string)=>worker.onmessage?.({data:{
   requestId:input.requestId,key:input.key,
   result:{shop:null,diagnosis:{reason,priority:'economy',next:null,later:null,limitations:[]}},
  }});
  complete(jobs[0]!,'stale');
  assert.equal(controller.read().status,'pending');
  complete(jobs[1]!,'current');
  assert.deepEqual(changes,['current']);
  controller.update(structuredClone(second));
  await wait(110);
  assert.equal(jobs.length,2);
  assert.equal(controller.read().status,'ready');
 }finally{
  controller.update(null);
  if(original)Object.defineProperty(globalThis,'Worker',original);
  else Reflect.deleteProperty(globalThis,'Worker');
 }
});

test('browser shop diagnosis defaults to utility-b2-dev and allows read-only rollback to utility-2.1-mc, utility-2.1-bt and legacy-1.9',async()=>{
 assert.equal(ACTIVE_SHOP_ENGINE,'utility-b2-dev');
 assert.equal(resolveShopDiagnosisEngine(),'utility-b2-dev');
 assert.equal(resolveShopDiagnosisEngine('utility-2.1-mc'),'utility-2.1-mc');
 assert.equal(resolveShopDiagnosisEngine('utility-2.1-bt'),'utility-2.1-bt');
 assert.equal(resolveShopDiagnosisEngine('legacy-1.9'),'legacy-1.9');

 const origLocation=Object.getOwnPropertyDescriptor(globalThis,'location');
 const origStorage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 const origWorker=Object.getOwnPropertyDescriptor(globalThis,'Worker');
 let storageWrites=0;
 const backing=new Map<string,string>();
 const fakeStorage={
  getItem:(k:string)=>backing.get(k)??null,
  setItem:(k:string,v:string)=>{storageWrites++;backing.set(k,v);},
 };
 const jobs:RunDiagnosisRequest[]=[];
 class FakeWorker {
  onmessage?:(message:{data:RunDiagnosisResponse})=>void;
  postMessage(input:RunDiagnosisRequest){jobs.push(input);}
  terminate(){}
 }
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:fakeStorage});
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:FakeWorker});
 try{
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=utility-b2-dev'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-b2-dev');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=b2-dev'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-b2-dev');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=b2'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-b2-dev');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=utility-2.1-mc'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-2.1-mc');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=2.1-mc'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-2.1-mc');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=mc'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-2.1-mc');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=utility-2.1-bt'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-2.1-bt');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=2.1-bt'}});
  assert.equal(resolveShopDiagnosisEngine(),'utility-2.1-bt');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?shopEngine=1.9'}});
  assert.equal(resolveShopDiagnosisEngine(),'legacy-1.9');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:'?advisor=run-diagnosis-1.9'}});
  assert.equal(resolveShopDiagnosisEngine(),'legacy-1.9');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{search:''}});
  backing.set(SHOP_ENGINE_STORAGE_KEY,'utility-2.1-mc');
  assert.equal(resolveShopDiagnosisEngine(),'utility-2.1-mc');
  backing.set(SHOP_ENGINE_STORAGE_KEY,'utility-2.1-bt');
  assert.equal(resolveShopDiagnosisEngine(),'utility-2.1-bt');
  backing.set(SHOP_ENGINE_STORAGE_KEY,'legacy-1.9');
  assert.equal(resolveShopDiagnosisEngine(),'legacy-1.9');
  backing.clear();
  assert.equal(resolveShopDiagnosisEngine(),'utility-b2-dev');
  assert.equal(storageWrites,0,'Resolving the shop engine must be strictly read-only.');

  const run=success(createNewRun({runId:'engine-dispatch-test',deckId:'red',profileConfirmed:true,updatedAt:'2026-11-27T12:00:00Z'}));
  const defaultCtrl=createRunDiagnosisController(()=>{});
  const mcRollbackCtrl=createRunDiagnosisController(()=>{},{engine:'utility-2.1-mc'});
  const btRollbackCtrl=createRunDiagnosisController(()=>{},{engine:'utility-2.1-bt'});
  const legacyCtrl=createRunDiagnosisController(()=>{},{engine:'legacy-1.9'});
  try{
   defaultCtrl.update(run);
   mcRollbackCtrl.update(run);
   btRollbackCtrl.update(run);
   legacyCtrl.update(run);
   await wait(110);
   assert.equal(jobs.length,4);
   assert.equal(jobs[0]!.engine,'utility-b2-dev');
   assert.equal(jobs[1]!.engine,'utility-2.1-mc');
   assert.equal(jobs[2]!.engine,'utility-2.1-bt');
   assert.equal(jobs[3]!.engine,'legacy-1.9');
   assert.equal(new Set(jobs.map(j=>j.key)).size,4,'Distinct shop engines must produce distinct cache keys.');
   assert.equal(storageWrites,0);
  }finally{
   defaultCtrl.update(null);
   mcRollbackCtrl.update(null);
   btRollbackCtrl.update(null);
   legacyCtrl.update(null);
  }
 }finally{
  if(origLocation)Object.defineProperty(globalThis,'location',origLocation);
  else Reflect.deleteProperty(globalThis,'location');
  if(origStorage)Object.defineProperty(globalThis,'localStorage',origStorage);
  else Reflect.deleteProperty(globalThis,'localStorage');
  if(origWorker)Object.defineProperty(globalThis,'Worker',origWorker);
  else Reflect.deleteProperty(globalThis,'Worker');
 }
});

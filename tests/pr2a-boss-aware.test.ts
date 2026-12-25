import {UTILITY_MODEL_V2_1_BT} from '../src/advisor/models/utility-v2.1-bt.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import type {GameStateV02} from '../src/state/model.js';
import {bossScenario} from '../src/advisor/boss-scenario.js';
import {estimateFastBlindMc} from '../src/advisor/fast-blind-mc.js';
import {estimatePartialRunScore} from '../src/advisor/partial-score-proxy.js';
import {assessShopShadow} from '../src/advisor/utility-policy.js';
import {assessShopWithSelectiveSim} from '../src/advisor/selective-sim.js';

const fixtures=JSON.parse(readFileSync(new URL('../../tests/fixtures/pr2a-boss-states.json',import.meta.url),'utf8')) as Record<string,{seed:string;state:GameStateV02}>;
const {needle,plant,vessel}=fixtures as Record<'needle'|'plant'|'vessel',{seed:string;state:GameStateV02}>;
const mcOptions={shop2B:true,samples:8};

test('real Needle fixture, with and without Card Sharp and Burglar',()=>{
 assert.equal(needle.seed,'2PMYEE4B');
 const s=structuredClone(needle.state);
 const base=estimateFastBlindMc(s,mcOptions);
 assert.equal(base.status,'estimated');
 if(base.status!=='estimated')throw Error('Fast-MC unavailable');
 assert.equal(base.handsPerRound,1);
 const jokers=s.observed.jokers;
 if(jokers.status!=='known')throw Error('fixture');
 const sharp=jokers.value.find(j=>j.catalogId==='card_sharp')!;
 jokers.value=jokers.value.filter(j=>j!==sharp);
 assert.equal(estimatePartialRunScore(s,{shop2B:true}).roundScoreEstimate,
  estimatePartialRunScore(needle.state,{shop2B:true}).roundScoreEstimate);
 jokers.value.push({...sharp,catalogId:'burglar'});
 const burglar=estimateFastBlindMc(s,mcOptions);
 assert.equal(burglar.status==='estimated'&&burglar.handsPerRound,4);
});

test('real Plant and Vessel states and the Luchador shop offer',()=>{
 const p=estimatePartialRunScore(plant.state,{shop2B:true});
 assert.ok(p.logScoreToBoss<0);
 assert.ok(estimatePartialRunScore(bossScenario(plant.state,true)!,{shop2B:true}).logScoreToNextBlind>p.logScoreToBoss);
 const s=structuredClone(vessel.state);
 if(s.observed.money.status!=='known')throw Error('fixture');
 s.observed.money.value=25;
 const result=assessShopShadow(s,{shop2B:true});
 assert.ok(result.baseProxy.logScoreToNextBlind>0&&result.baseProxy.logScoreToBoss<0);
 const swap=result.ranked.find(x=>x.candidate.boughtJokerCatalogId==='luchador')!;
 assert.ok(swap.marginOverHold>0);
 assert.ok(swap.candidate.action.moneyAfter!<25);
 assert.equal(swap.features.values.interestLostNorm,0);
 assert.equal(bossScenario(s,true)!.observed.nextBlind.status,'known');
 const oversized=estimateFastBlindMc(bossScenario(s)!,mcOptions);
 const disabled=estimateFastBlindMc(bossScenario(s,true)!,mcOptions);
 assert.ok(oversized.status==='estimated'&&disabled.status==='estimated'&&oversized.target===3*disabled.target);
});

test('A0/A1/A2/A2-cal remain identical when the option is off',()=>{
 for(const [recover,cal] of [[false,false],[true,false],[true,false],[true,true]]){
  const opts={strictObservedCounters:recover,shopCal2B:cal};
  const a=assessShopShadow(vessel.state,opts),b=assessShopShadow(vessel.state,{...opts,shop2B:false});
  assert.deepEqual({...a,elapsedMs:0},{...b,elapsedMs:0});
 }
});

test('boss-aware shop microbenchmark reports P95',()=>{
 const evaluate=()=>assessShopWithSelectiveSim(vessel.state,{shop2B:true,selectiveSim:{engine:'fast-mc'}});
 evaluate();
 const times=Array.from({length:12},()=>{const start=performance.now();evaluate();return performance.now()-start;}).sort((a,b)=>a-b);
 const p95=times[Math.ceil(times.length*0.95)-1]!;
 console.log('PR 2A shop P95 '+p95.toFixed(1)+' ms');
 // Keep CI tolerant of contention. The measured target on an idle host is 50 ms.
 assert.ok(p95<150);
});

const forensic=JSON.parse(readFileSync(new URL('../../tests/fixtures/pr2a1-forensics.json',import.meta.url),'utf8')) as Record<string,{state:GameStateV02;baseWinRate:number}>;
function assessForensic(seed:string, bossWinRate?:number) {
 const {state,baseWinRate}=forensic[seed]!;
 const signal={baseWinRate,candidateWinRate:baseWinRate,candidateSpareHandRate:0,
  ...(bossWinRate===undefined?{}:{bossWinRate})};
 const simByActionId=new Map([['hold',signal],['reroll',signal]]);
 return assessShopShadow(state,{model:UTILITY_MODEL_V2_1_BT,shop2B:true,calibrated:true,
  strictObservedCounters:true,mcRegime:true,simByActionId});
}

test('Needle: lethal deficit opens a funded reroll on both forensic states',()=>{
 for(const seed of ['8PD2463P','M4ZNSKWV']){
  const result=assessForensic(seed,0);
  assert.ok(result.baseProxy.logScoreToBoss < -0.2);
  assert.equal(result.selectedAction.kind,'reroll');
  const reroll=result.ranked.find(x=>x.candidate.action.kind==='reroll')!;
  assert.equal(reroll.features.values.interestLostNorm,0);
  assert.ok(reroll.candidate.action.moneyAfter!>=6);
 }
});

test('Plant: only a tagged Fast-MC boss signal opens reroll despite positive proxy',()=>{
 const base=assessForensic('LTV3FZJK');
 const crisis=assessForensic('LTV3FZJK',0);
 const safe=assessForensic('LTV3FZJK',0.9);
 assert.ok(crisis.baseProxy.logScoreToBoss>0.05);
 const interest=(r:typeof base)=>r.ranked.find(x=>x.candidate.action.kind==='reroll')!.features.values.interestLostNorm;
 assert.ok(interest(base)!>0);
 assert.equal(interest(safe),interest(base));
 assert.equal(interest(crisis),0);
});

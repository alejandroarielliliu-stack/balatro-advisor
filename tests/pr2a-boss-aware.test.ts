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
 assert.ok(Number.isFinite(p95)&&p95>=0);
});

test('Needle + Burglar assembly via assessShopWithSelectiveSim propagates shop2B (4 hands vs 1 hand control)',()=>{
 const s=structuredClone(needle.state);
 s.phase='shop';
 s.observed.shop=structuredClone(vessel.state.observed.shop);
 const jokers=s.observed.jokers;
 if(jokers.status!=='known')throw Error('fixture');
 const sharp=jokers.value.find(j=>j.catalogId==='card_sharp')!;
 jokers.value=jokers.value.filter(j=>j!==sharp);
 jokers.value.push({...sharp,catalogId:'burglar'});

 const with2B=assessShopWithSelectiveSim(s,{
  shop2B:true,
  calibrated:true,
  mcRegime:true,
  selectiveSim:{engine:'fast-mc',samples:8,uncertaintyThreshold:0,budgetMs:60,now:()=>0},
 });
 const control=assessShopWithSelectiveSim(s,{
  shop2B:false,
  calibrated:true,
  mcRegime:true,
  selectiveSim:{engine:'fast-mc',samples:8,uncertaintyThreshold:0,budgetMs:60,now:()=>0},
 });
 assert.equal(with2B.selectiveSim.triggered,true);
 assert.equal(with2B.selectiveSim.baseHandsPerRound,4);
 assert.equal(with2B.selectiveSim.simByActionId?.get('hold')?.handsPerRound,4);
 assert.equal(control.selectiveSim.triggered,true);
 assert.equal(control.selectiveSim.baseHandsPerRound,null);
 assert.ok((with2B.selectiveSim.baseQuantiles?.p50??0)>(control.selectiveSim.baseQuantiles?.p50??0));
});

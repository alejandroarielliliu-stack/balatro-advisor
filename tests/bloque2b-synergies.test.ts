import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {evaluateBoardConflicts as conflicts, evaluateSynergyDelta as delta} from '../src/advisor/joker-synergies.js';
import {estimatePartialRunScore} from '../src/advisor/partial-score-proxy.js';
import {UTILITY_MODEL_V2_0_SEED} from '../src/advisor/models/utility-v2.0-seed.js';
import {assessShopShadow,scoreFeatureVector} from '../src/advisor/utility-policy.js';
import {parseState} from '../src/state/validation.js';
import type {Fact, GameStateV02} from '../src/state/model.js';

const known=<T>(value:T):Fact<T>=>({status:'known',source:'manual',value});
function shop(ids:string[], offer='joker'){
 const parsed=parseState(readFileSync(new URL('../../examples/shop-purchase.json',import.meta.url),'utf8'));
 if(!parsed.ok)throw Error('invalid fixture');
 const s=parsed.value as GameStateV02;
 s.phase='shop';
 s.phaseData={origin:known({ante:8,kind:'small'})};
 const obs=s.observed;
 obs.money=known(25);
 obs.jokers=known(ids.map(catalogId=>({catalogId,instanceId:catalogId,counters:{},sellValue:known(2),edition:known('base'),stickers:known([])})));
 if(obs.nextBlind.status==='known')obs.nextBlind.value.ante=8;
 if(obs.shop.status==='known')obs.shop.value.cardOffers[0]!.catalogId=offer;
 return s;
}
const late={ante:8,remainingRounds:1,isEndless:false,slots:5};
const endless={...late,isEndless:true};
test('2B: hard conflicts penalize entry and reward resolution',()=>{
 assert.equal(conflicts(['banner','ramen','mystic_summit']).length,2);
 assert.deepEqual(conflicts(['burglar','ramen','mystic_summit']),[]);
 for(const [a,b] of [['burglar','banner'],['pareidolia','ride_the_bus'],['vagabond','bull'],
  ['erosion','dna'],['vampire','glass'],['half_joker','square'],['riff_raff','baseball']] as const){
  assert.ok(delta([a],b,null,late)<-3);
  assert.ok(delta([a,b],null,b,late)>0);
  assert.ok(delta([a,b],'joker',a,late)>0);
 }
});
test('2B: cross-scaling is bounded by horizon, slots and survival',()=>{
 for(const [a,b] of [['hologram','dna'],['midas_mask','vampire'],['oops','space'],['burglar','ramen'],['swashbuckler','egg']] as const){
  const full=delta([a],b,null,endless);
  assert.ok(full>delta([a],b,null,late)&&full<=0.9);
  assert.equal(delta([a],b,null,{...endless,safe:false}),0);
 }
 assert.equal(delta(['riff_raff'],'campfire',null,late),0);
 assert.ok(delta(['riff_raff'],'campfire',null,endless)>0);
 assert.equal(delta(['riff_raff'],'campfire',null,{...endless,slots:2}),0);
});
test('2B: Summit respects discards, Burglar and opt-out parity',()=>{
 const ids=['banner','ramen','mystic_summit'];
 const s=shop(ids);
 const base=assessShopShadow(s);
 const off=assessShopShadow(s,{shop2B:false});
 assert.deepEqual(off.ranked,base.ranked);
 assert.deepEqual(off.selectedAction,base.selectedAction);
 const mult=(state:GameStateV02,shop2B:boolean)=>estimatePartialRunScore(state,{shop2B}).composition.activeFlatMult;
 assert.equal(mult(s,false)-mult(s,true),15);
 const free=shop([...ids,'burglar']);
 assert.equal(mult(free,false),mult(free,true));
 const sale=(enabled:boolean)=>assessShopShadow(s,{shop2B:enabled}).ranked.find(r=>r.candidate.action.actionId==='sell_joker:mystic_summit');
 assert.equal(sale(false),undefined);
 assert.equal(sale(true)?.features.values.isStandaloneSell,0);
});
test('2B: Swashbuckler protects Egg and Gift in A8',()=>{
 for(const id of ['egg','gift']){
  const value=(other:string)=>assessShopShadow(shop([id,other,'jolly','sly','mad'],'cavendish'),{shop2B:true})
    .ranked.find(r=>r.candidate.action.kind==='swap_joker'&&r.candidate.soldJokerCatalogId===id)!.features.values.addsEconEngine;
  assert.equal(value('swashbuckler'),-0.6);
  assert.equal(value('joker'),0);
 }
});

test('2B: Fast-MC survival loss disables cross-scaling credit in the actual ranking',()=>{
 const s=shop(['hologram'],'dna');
 const options={shop2B:true,runGoal:'endless' as const};
 const buy=assessShopShadow(s,options).ranked.find(r=>r.candidate.boughtJokerCatalogId==='dna')!;
 const id=buy.candidate.action.actionId;
 const signal={baseWinRate:0.95,candidateWinRate:0.95,candidateSpareHandRate:0};
 const score=(win:number)=>{
  const result=assessShopShadow(s,{...options,simByActionId:new Map([['hold',signal],[id,{...signal,candidateWinRate:win}]])});
  const item=result.ranked.find(r=>r.candidate.action.actionId===id)!;
  return item.score-scoreFeatureVector(item.features,UTILITY_MODEL_V2_0_SEED);
 };
 assert.ok(score(0.95)>0);
 assert.equal(score(0.3),0);
});

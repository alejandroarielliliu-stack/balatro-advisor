import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {executeStructuredSwap,mapAdvisorShopAction,shopStepCost,shopVisitLimit} from './sweep.mjs';

test('A2-2b executes the real Ice Cream swap after nine steps and exits a full shop',async()=>{
 const limit=shopVisitLimit(true);
 assert.equal(limit,24);
 assert.equal(shopVisitLimit(false),10);
 assert.ok(10+shopStepCost('next_round',true)<=limit);
 assert.equal(limit+shopStepCost('next_round',true),limit);
 assert.ok(limit+shopStepCost('reroll',true)>limit);

 const {MH5JDFJM:{visible:initial,action}}=JSON.parse(
  readFileSync(new URL('../../tests/fixtures/pr2a1-forensics.json',import.meta.url)));
 const mapped=mapAdvisorShopAction({status:'ready',action},initial,{remainingShopSteps:limit-9});
 assert.equal(mapped?.method,'swap');
 assert.equal(shopStepCost('swap',true),2);
 let visible=structuredClone(initial);
 const executed=[];
 const outcome=await executeStructuredSwap({mapped,title:'Ice Cream -> Card Sharp',getVisible:()=>visible,
  getTracker:()=>({}),phaseA:'A2-2b',writeRow:()=>{},anomalies:[],step:81,
  execStep:async decision=>{
   executed.push(decision.method);
   if(decision.method==='sell'){
    const [sold]=visible.jokers.cards.splice(decision.params.joker,1);
    visible.money+=sold.cost.sell;
    visible.jokers.count--;
   }else{
    const [bought]=visible.shop.cards.splice(decision.params.card,1);
    visible.money-=bought.cost.buy;
    visible.jokers.cards.push(bought);
    visible.jokers.count++;
   }
  }});
 assert.deepEqual(executed,['sell','buy']);
 assert.equal(visible.money,37);
 assert.ok(visible.jokers.cards.some(j=>j.key==='j_card_sharp'));
 assert.equal(outcome.completed,true);
});

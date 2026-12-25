import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {planTacticalLuchador} from './tactical-luchador.mjs';
import {bossScenario} from '../../dist/src/advisor/boss-scenario.js';

const cases=JSON.parse(readFileSync(new URL('../../tests/fixtures/pr2a-boss-states.json',import.meta.url)));
for (const [key,name] of Object.entries({needle:'The Needle',plant:'The Plant',vessel:'Violet Vessel'})) {
 test('Luchador at the start of '+name,()=>{
  const state=structuredClone(bossScenario(cases[key].state));
  const jokers=state.observed.jokers.value;
  jokers.push({...jokers[0],instanceId:'luchador',catalogId:'luchador',counters:{}});
  const visible={state:'SELECTING_HAND',round:{hands_played:0},blinds:{boss:{status:'CURRENT',name}},jokers:{cards:[{key:'j_luchador'}]}};
  if(key==='plant')state.observed.nextBlind.value.target.value=50000;
  assert.equal(planTacticalLuchador(visible,state)?.method,'sell');
  assert.equal(planTacticalLuchador({...visible,round:{hands_played:1}},state),null);
  assert.equal(planTacticalLuchador({...visible,blinds:{boss:{status:'UPCOMING'}}},state),null);
  state.observed.nextBlind.value.target.value=1;
  assert.equal(planTacticalLuchador(visible,state),null);
 });
}

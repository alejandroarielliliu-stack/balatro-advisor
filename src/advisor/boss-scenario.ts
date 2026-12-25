import type { GameStateV02 } from '../state/model.js';

export function currentAnteBoss(state:GameStateV02) {
 const {nextBlind,visibleBoss}=state.observed;
 if(nextBlind.status!=='known')return undefined;
 if(nextBlind.value.kind==='boss'&&nextBlind.value.bossId.status==='known')return nextBlind;
 return visibleBoss.status==='known'&&visibleBoss.value.kind==='boss'
  &&visibleBoss.value.ante===nextBlind.value.ante&&visibleBoss.value.bossId.status==='known'?visibleBoss:undefined;
}

/** Use the observed target, reducing only bosses whose mechanic is an oversized target. */
export function bossScenario(state:GameStateV02, disable=false):GameStateV02|undefined {
 const boss=currentAnteBoss(state);
 if(!boss)return undefined;
 if(!disable)return state.observed.nextBlind===boss?state:{...state,observed:{...state.observed,nextBlind:boss}};
 const blind=boss.value;
 const id=blind.bossId.status==='known'?blind.bossId.value:'none';
 if(id==='none')return undefined;
 const divisor=id==='the_wall'?2:id==='violet_vessel'?3:1;
 const target=blind.target.status==='known'?{...blind.target,value:Math.floor(blind.target.value/divisor)}:blind.target;
 const nextBlind={...boss,value:{...blind,target,bossId:{status:'known' as const,source:'manual' as const,value:'none'}}};
 const {jokers}=state.observed;
 const sold=jokers.status==='known'?jokers.value.findIndex(j=>j.catalogId==='luchador'):-1;
 return {...state,observed:{...state.observed,nextBlind,visibleBoss:nextBlind,
  jokers:jokers.status==='known'&&sold>=0?{...jokers,value:jokers.value.filter((_,i)=>i!==sold)}:jokers}};
}

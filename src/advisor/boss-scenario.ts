import type { GameStateV02 } from '../state/model.js';

export interface BossDistanceInfo {
 /** 2 = Small, 1 = Big, 0 = Boss, null = unknown nextBlind. */
 distance:0|1|2|null;
 /** Whether `currentAnteBoss(state)` exists and matches `nextBlind.ante`. */
 hasSameAnteBoss:boolean;
 /** `1 / (1 + d)` when `hasSameAnteBoss`, else `0`. */
 bossDiscount:number;
}

export function currentAnteBoss(state:GameStateV02) {
 const {nextBlind,visibleBoss}=state.observed;
 if(nextBlind.status!=='known')return undefined;
 if(nextBlind.value.kind==='boss'&&nextBlind.value.bossId.status==='known')return nextBlind;
 return visibleBoss.status==='known'&&visibleBoss.value.kind==='boss'
  &&visibleBoss.value.ante===nextBlind.value.ante&&visibleBoss.value.bossId.status==='known'?visibleBoss:undefined;
}

/** Compute distance `d` (Small=2, Big=1, Boss=0) and same-Ante boss discount `b = 1 / (1 + d)`. */
export function computeBossDistance(state:GameStateV02):BossDistanceInfo {
 const nb=state.observed.nextBlind;
 if(nb.status!=='known')return {distance:null,hasSameAnteBoss:false,bossDiscount:0};
 const kind=nb.value.kind;
 const distance:0|1|2=kind==='boss'?0:kind==='big'?1:2;
 const boss=currentAnteBoss(state);
 const hasSameAnteBoss=boss!==undefined&&boss.value.ante===nb.value.ante;
 return {distance,hasSameAnteBoss,bossDiscount:hasSameAnteBoss?1/(1+distance):0};
}

/** Return the index of the first legally sellable Luchador (non-eternal, no Chicot), or -1. */
export function findSellableLuchadorIndex(state:GameStateV02):number {
 const {jokers}=state.observed;
 if(jokers.status!=='known')return -1;
 if(jokers.value.some(j=>j.catalogId==='chicot'))return -1;
 return jokers.value.findIndex(j=>
  j.catalogId==='luchador'
  &&!(j.stickers.status==='known'&&j.stickers.value.includes('eternal')),
 );
}

/** Whether the executor can legally sell Luchador to disable an active boss. */
export function canSellLuchador(state:GameStateV02):boolean {
 return findSellableLuchadorIndex(state)>=0;
}

/** Use the observed target, reducing only bosses whose mechanic is an oversized target.
 * When `disable=true` and `requireSellableLuchador=true`, requires a legally sellable
 * (non-eternal, no Chicot) Luchador and removes it. */
export function bossScenario(
 state:GameStateV02,
 disable=false,
 requireSellableLuchador=false,
):GameStateV02|undefined {
 const boss=currentAnteBoss(state);
 if(!boss)return undefined;
 if(!disable)return state.observed.nextBlind===boss?state:{...state,observed:{...state.observed,nextBlind:boss}};
 const blind=boss.value;
 const id=blind.bossId.status==='known'?blind.bossId.value:'none';
 if(id==='none')return undefined;
 const sold=findSellableLuchadorIndex(state);
 if(requireSellableLuchador&&sold<0)return undefined;
 const divisor=id==='the_wall'?2:id==='violet_vessel'?3:1;
 const target=blind.target.status==='known'?{...blind.target,value:Math.floor(blind.target.value/divisor)}:blind.target;
 const nextBlind={...boss,value:{...blind,target,bossId:{status:'known' as const,source:'manual' as const,value:'none'}}};
 const {jokers}=state.observed;
 return {...state,observed:{...state.observed,nextBlind,visibleBoss:nextBlind,
  jokers:jokers.status==='known'&&sold>=0?{...jokers,value:jokers.value.filter((_,i)=>i!==sold)}:jokers}};
}

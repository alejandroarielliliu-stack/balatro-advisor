import type {GameState} from '../state/model.js';

/** Pick the existing view that can resume the recorded phase. */
export function savedRunRoute(state:GameState|null|undefined):'blind'|'pack'|'archive' {
 if(state?.schemaVersion!=='0.2')return 'archive';
 switch(state.phase){
  case 'blind_select':case 'in_round':case 'cashout':case 'shop':return 'blind';
  case 'finished':return state.phaseData.outcome==='won'||state.phaseData.outcome==='lost'?'blind':'archive';
  case 'open_pack':return state.phaseData.context?'pack':'archive';
  default:return 'archive';
 }
}

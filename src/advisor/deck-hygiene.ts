import type {Fact,GameStateV02,JokerInstance} from "../state/model.js";
import {FIT_PROFILES} from "./fit-profiles.js";
import {normalizeCanonicalJokerId as canonical} from "./shadow22/contract.js";
import type {GeneratedShopCandidate} from "./candidate-generator.js";

const value=<T>(fact:Fact<T>|undefined)=>fact?.status==="known"?fact.value:undefined;
const economy=new Set(["reserved_parking","to_the_moon","golden_joker","delayed_grat","delayed_gratification","cloud_9","mail","business","faceless","rocket","egg","gift","todo_list"]);
const scoringRoles=new Set(["chips","mult","xmult","retrigger"]);
const conflicts=[["ride_the_bus","photograph"],["mystic_summit","ramen"]] as const;

export type ShopHygieneVetoReason=
 |"sell_stencil"
 |"late_seed_money"
 |"late_money_tree"
 |"swap_scoring_for_inactive_stencil";

export type ShopHygieneCostReason=
 |"inactive_stencil"
 |"madness_white_stake"
 |"joker_conflict"
 |"resolves_joker_conflict"
 |"late_gift_card_no_swashbuckler"
 |"sells_late_gift_card_no_swashbuckler";

export interface ShopHygieneVetoEntry {
 actionId:string;
 kind:string;
 reason:ShopHygieneVetoReason;
}

export interface ShopDeckHygieneEvaluation {
 permitted:boolean;
 vetoReason:ShopHygieneVetoReason|null;
 cost:number;
 costReasons:ShopHygieneCostReason[];
}

export function shopDeckHygiene(state:GameStateV02){
 const board=value(state.observed.jokers)??[];
 const ids=new Set(board.map(j=>canonical(j.catalogId)));
 const ante=value(state.observed.nextBlind)?.ante??1;
 const white=value(state.observed.stakeId)==="white";
 const slots=value(state.observed.resources.jokerSlots);
 const inactiveStencil=(id:string,roster:readonly JokerInstance[],slotCount:number|undefined)=>id==="stencil"&&slotCount!==undefined&&slotCount-roster.filter(j=>canonical(j.catalogId)!=="stencil").length<=1;
 const scores=(j:JokerInstance)=>{
  const id=canonical(j.catalogId);
  if(inactiveStencil(id,board,slots))return false;
  const edition=value(j.edition);
  return edition==="foil"||edition==="holographic"||edition==="polychrome"||(!economy.has(id)&&!!FIT_PROFILES["j_"+id]?.roles.some(role=>scoringRoles.has(role)));
 };
 const scoringIds=new Set(board.filter(scores).map(j=>j.instanceId));
 const vetoReason=(c:GeneratedShopCandidate):ShopHygieneVetoReason|null=>{
  const sold=canonical(c.soldJokerCatalogId??"");
  if(sold==="stencil")return "sell_stencil";
  if(ante>=6&&c.action.kind==="buy_voucher"&&c.action.metadata.catalogId==="v_seed_money")return "late_seed_money";
  if(ante>=6&&c.action.kind==="buy_voucher"&&c.action.metadata.catalogId==="v_money_tree")return "late_money_tree";
  const bought=canonical(c.boughtJokerCatalogId??"");
  if(c.action.kind!=="swap_joker"||!scoringIds.has(c.action.sellInstanceId??""))return null;
  const roster=value(c.projectedState.observed.jokers)??[];
  return inactiveStencil(bought,roster,value(c.projectedState.observed.resources.jokerSlots))
   ?"swap_scoring_for_inactive_stencil"
   :null;
 };
 const penalty=(c:GeneratedShopCandidate):number=>{
  const bought=canonical(c.boughtJokerCatalogId??""),sold=canonical(c.soldJokerCatalogId??"");
  const roster=value(c.projectedState.observed.jokers)??[];
  let cost=bought&&inactiveStencil(bought,roster,value(c.projectedState.observed.resources.jokerSlots))?2.5:0;
  if(bought==="madness"&&white&&[...scoringIds].some(id=>id!==c.action.sellInstanceId))cost+=5;
  for(const [a,b] of conflicts){
   if(a==="mystic_summit"&&ids.has("burglar")&&sold!=="burglar")continue;
   const other=bought===a?b:bought===b?a:null;
   if(other&&ids.has(other)&&sold!==other)cost+=4;
   if((sold===a&&ids.has(b)||sold===b&&ids.has(a))&&bought!==sold)cost-=0.6;
  }
  if(ante>=4&&!ids.has("swashbuckler"))cost+=bought==="gift"?2:sold==="gift"?-0.8:0;
  return cost;
 };
 const evaluate=(c:GeneratedShopCandidate):ShopDeckHygieneEvaluation=>{
  const veto=vetoReason(c);
  const bought=canonical(c.boughtJokerCatalogId??""),sold=canonical(c.soldJokerCatalogId??"");
  const roster=value(c.projectedState.observed.jokers)??[];
  const costReasons:ShopHygieneCostReason[]=[];
  let cost=0;
  if(bought&&inactiveStencil(bought,roster,value(c.projectedState.observed.resources.jokerSlots))){
   cost+=2.5;
   costReasons.push("inactive_stencil");
  }
  if(bought==="madness"&&white&&[...scoringIds].some(id=>id!==c.action.sellInstanceId)){
   cost+=5;
   costReasons.push("madness_white_stake");
  }
  for(const [a,b] of conflicts){
   if(a==="mystic_summit"&&ids.has("burglar")&&sold!=="burglar")continue;
   const other=bought===a?b:bought===b?a:null;
   if(other&&ids.has(other)&&sold!==other){
    cost+=4;
    costReasons.push("joker_conflict");
   }
   if((sold===a&&ids.has(b)||sold===b&&ids.has(a))&&bought!==sold){
    cost-=0.6;
    costReasons.push("resolves_joker_conflict");
   }
  }
  if(ante>=4&&!ids.has("swashbuckler")){
   if(bought==="gift"){cost+=2;costReasons.push("late_gift_card_no_swashbuckler");}
   else if(sold==="gift"){cost-=0.8;costReasons.push("sells_late_gift_card_no_swashbuckler");}
  }
  return {permitted:veto===null,vetoReason:veto,cost,costReasons};
 };
 return {
  permits(c:GeneratedShopCandidate){
   return vetoReason(c)===null;
  },
  vetoReason,
  penalty,
  evaluate,
 };
}

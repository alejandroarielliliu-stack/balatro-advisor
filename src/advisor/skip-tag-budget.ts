import {blindRequirement} from '../catalog/blinds.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {RENTAL_ROUND_COST,stakeDefinition} from '../catalog/stakes.js';
import {nextBlindAfter} from '../run/progress.js';
import {run,valueFact} from '../rules/core.js';
import {projectNextRoundCashout} from '../rules/economy.js';
import {historyEvent} from '../rules/history-jokers.js';
import {selectionScenarioState} from '../rules/tags.js';
import type {GameStateV02} from '../state/model.js';

const reserve=25;
const voucherCost=10;
const voucherBudget=reserve+voucherCost;
const rerollBudget=15;
const jokerBudget=10;
const ENDGAME_CORE_XMULT_JOKERS:ReadonlySet<string>=new Set([
 'blueprint','brainstorm','constellation','hologram','cavendish','blackboard','card_sharp',
 'photograph','baseball','steel_joker','drivers_license','triboulet','canio','yorick',
 'baron','bloodstone','ancient','idol','lucky_cat','vampire','glass','obelisk',
 'duo','trio','family','order','tribe'
]);

const SHOP_SCALING_JOKERS:ReadonlySet<string>=new Set([
 'hologram','red_card','constellation','flash','campfire','perkeo'
]);

function effectiveReserveForD6(state:GameStateV02):number {
 const deck=state.observed.deckId.status==='known'?deckDefinition(state.observed.deckId.value):undefined;
 const vouchers=state.observed.outOfScope.status==='known'?state.observed.outOfScope.value.vouchers:undefined;
 if(deck?.income.interest&&vouchers){
  return Math.max(reserve,5*interestCap(vouchers));
 }
 return reserve;
}

/** Guaranteed conservative lower-bound cashout when outOfScope vouchers are unobserved
 * (unobserved vouchers can only raise the interest cap above 5). Never assumes 0 rentals on Gold Stake. */
function lowerBoundNextShop(state:GameStateV02,targetBudget:number){
 if(state.phase!=='blind_select'||state.observed.nextBlind.status!=='known'||state.observed.deckId.status!=='known'||state.observed.stakeId.status!=='known'||state.observed.money.status!=='known')return null;
 const deck=deckDefinition(state.observed.deckId.value),stake=stakeDefinition(state.observed.stakeId.value);
 if(!deck||!stake)return null;
 const next=nextBlindAfter(state,state.observed.nextBlind.value);
 if(!next||next.bossId.status!=='known')return null;
 if(next.ante===8&&next.kind==='boss')return null;
 if(next.bossId.value==='the_ox'||next.bossId.value==='the_tooth')return null;
 const requirement=blindRequirement(next.ante,next.kind,next.bossId.value,state.observed.deckId.value,state.observed.stakeId.value);
 if(!requirement.ok)return null;
 let rentalCost=0;
 if(stake.rental){
  if(state.observed.jokers.status!=='known')return null;
  for(const joker of state.observed.jokers.value){
   if(joker.stickers.status!=='known')return null;
   if(joker.stickers.value.includes('rental'))rentalCost+=RENTAL_ROUND_COST;
  }
 }
 const before=state.observed.money.value-rentalCost;
 const cap=state.observed.outOfScope.status==='known'?interestCap(state.observed.outOfScope.value.vouchers):5;
 const minInterest=deck.income.interest?Math.min(cap,Math.max(0,Math.floor(before/5))):0;
 const balance=before+requirement.reward+minInterest;
 if(!Number.isSafeInteger(balance)||balance<targetBudget)return null;
 return {balance,jokerIncome:0,rocketPending:false,preserveDiscards:false};
}

/** One cashout on the path after skipping. No subsequent shop transactions or round actions. */
function projectNextShop(state:GameStateV02,targetBudget:number){
 if(state.phase!=='blind_select'||state.observed.nextBlind.status!=='known'||state.observed.deckId.status!=='known'||state.observed.stakeId.status!=='known')return null;
 const next=nextBlindAfter(state,state.observed.nextBlind.value);
 if(!next||next.bossId.status!=='known')return null;
 const requirement=blindRequirement(next.ante,next.kind,next.bossId.value,state.observed.deckId.value,state.observed.stakeId.value);
 if(!requirement.ok)return null;
 if(next.reward.status==='unknown')next.reward=valueFact(requirement.reward);
 const projected=selectionScenarioState(state);
 projected.observed.nextBlind=valueFact(next);
 const cashout=projectNextRoundCashout(projected,false);
 if(!cashout.ok)return lowerBoundNextShop(state,targetBudget);

 const jokers=projected.observed.jokers.status==='known'?projected.observed.jokers.value:[];
 // The round engine awards Rocket through its end-of-round hook, after any increase from a boss.
 // Run it on the hypothetical copy after the ordinary cashout calculation.
 const rocket=jokers.some(joker=>joker.catalogId==='rocket')
  ?run([],{},(trace,use)=>historyEvent({state:structuredClone(projected),stage:'end_round',cards:[],won:true,trace,use}).cashoutBonus)
  :null;
 const rocketIncome=rocket?.ok?rocket.value:0;
 let selectedCashout=cashout.value;
 let preserveDiscards=false;
 if(selectedCashout.balanceAfter+rocketIncome<targetBudget&&jokers.some(joker=>joker.catalogId==='delayed_grat')){
  const withDelayedGratification=projectNextRoundCashout(projected,true);
  if(withDelayedGratification.ok&&withDelayedGratification.value.balanceAfter+rocketIncome>=targetBudget){
   selectedCashout=withDelayedGratification.value;
   preserveDiscards=true;
  }
 }
 const balance=selectedCashout.balanceAfter+rocketIncome;
 if(!Number.isSafeInteger(balance))return null;
 const moons=jokers.filter(joker=>joker.catalogId==='to_the_moon').length;
 const moonIncome=selectedCashout.interest/(1+moons)*moons;
 const jokerIncome=selectedCashout.goldenIncome+(selectedCashout.otherJokerIncome??0)+rocketIncome+moonIncome;
 return {balance,jokerIncome,rocketPending:rocket?.ok===false,preserveDiscards};
}

export function assessSkipBudget(state:GameStateV02,tagId:'tag_voucher'|'tag_d_six',requiredBudget?:number):{skip:boolean;reason:string}{
 const money=state.observed.money.status==='known'?state.observed.money.value:null;
 const currentBlind=state.observed.nextBlind.status==='known'?state.observed.nextBlind.value:null;
 if(tagId==='tag_voucher'){
  const baseTarget=requiredBudget??voucherBudget;
  const jcFact=state.observed.jokerContext;
  const tagsFact=jcFact?.status==='known'?jcFact.value.tags:undefined;
  const pendingTags:readonly string[]=tagsFact?.status==='known'?tagsFact.value:[];
  const existingVoucherTags=pendingTags.filter(t=>t==='tag_voucher').length;
  // POL-05: Account for already-queued Voucher Tags (each adds another $10 voucher) and discourage
  // double-skipping Small + Big Blind of the same Ante for vouchers without generous cash cushion.
  const doubleSkipPenalty=existingVoucherTags>=1&&currentBlind?.kind==='big'?15:0;
  const target=baseTarget+existingVoucherTags*voucherCost+doubleSkipPenalty;
  if(money===null)return {skip:false,reason:`Registra el saldo para comprobar si puedes pagar $${target-reserve} y guardar $${reserve}.`};
  if(currentBlind?.ante===8&&currentBlind.kind==='big'){
   return {skip:false,reason:'En la Ciega grande del ante 8 no hay otra tienda antes del jefe final para cobrar el vale.'};
  }
  const ownedJokers=state.observed.jokers.status==='known'?state.observed.jokers.value:null;
  const jokerSlots=state.observed.resources.jokerSlots.status==='known'?state.observed.resources.jokerSlots.value:null;
  if(currentBlind&&currentBlind.ante>=7&&ownedJokers&&jokerSlots!==null&&ownedJokers.length>=jokerSlots){
   const hasShopScaler=ownedJokers.some(j=>SHOP_SCALING_JOKERS.has(j.catalogId));
   const coreCount=ownedJokers.filter(j=>ENDGAME_CORE_XMULT_JOKERS.has(j.catalogId)).length;
   if(hasShopScaler||coreCount>=2){
    return {skip:false,reason:'En Ante 7-8 con el equipo completo y escalado de tienda activo, jugar conserva el cobro y los sobres frente a un vale aleatorio.'};
   }
  }
  if(money>=target){
   return {skip:true,reason:target===voucherBudget
    ?`Con $${money} puedes pagar el vale de $${voucherCost} y guardar $${reserve}.`
    :`Con $${money} cubres $${target-reserve} en vales y guardas $${reserve}.`};
  }
  const projection=projectNextShop(state,target);
  if(!projection){
   return {skip:false,reason:target===voucherBudget
    ?`Con $${money} no puedes pagar el vale de $${voucherCost} y guardar $${reserve}.`
    :`Con $${money} no cubres $${target-reserve} en vales y la reserva de $${reserve}.`};
  }
  const {balance,jokerIncome,rocketPending,preserveDiscards}=projection;
  const income=jokerIncome>0?`, incluidos $${jokerIncome} de jokers`:'';
  if(balance>=target){
   return {skip:true,reason:`Si ganas la siguiente ciega${preserveDiscards?' sin descartar':''}, llegarías a $${balance}${income} en la tienda del vale (cubre $${target-reserve} y guarda $${reserve}).`};
  }
  if(rocketPending)return {skip:false,reason:`El cobro calculado llega a $${balance}. Falta el pago de Rocket para comprobar si llegas a $${target}.`};
  return {skip:false,reason:`Con $${money} llegarías a $${balance}${income} tras la siguiente ciega; faltan $${target-balance} para pagar el vale y guardar $${reserve}.`};
 }
 const d6Reserve=effectiveReserveForD6(state);
 const d6Target=d6Reserve+rerollBudget+jokerBudget;
 if(money===null)return {skip:false,reason:`Registra el saldo para comprobar si puedes reunir los $${d6Target} del plan D6.`};
 if(currentBlind?.ante===8&&currentBlind.kind==='big'){
  return {skip:false,reason:'En la Ciega grande del ante 8 no hay otra tienda antes del jefe final para usar D6.'};
 }
 const ownedJokers=state.observed.jokers.status==='known'?state.observed.jokers.value:null;
 const jokerSlots=state.observed.resources.jokerSlots.status==='known'?state.observed.resources.jokerSlots.value:null;
 if(currentBlind&&currentBlind.ante>=6&&ownedJokers&&jokerSlots!==null&&ownedJokers.length>=jokerSlots){
  const coreCount=ownedJokers.filter(j=>ENDGAME_CORE_XMULT_JOKERS.has(j.catalogId)).length;
  if(coreCount>=2){
   return {skip:false,reason:'En juego tardío con el equipo completo y núcleo de multiplicadores activo, jugar conserva el cobro, los sobres y la tienda frente a D6.'};
  }
 }
 if(money>=d6Target)return {skip:true,reason:`Con $${money} puedes guardar $${d6Reserve}, usar $${rerollBudget} en rerolls y $${jokerBudget} en jokers.`};
 const projection=projectNextShop(state,d6Target);
 if(!projection)return {skip:false,reason:`Tienes $${money}. Falta calcular si el cobro de la próxima ciega te llevaría a $${d6Target}.`};
 const {balance,jokerIncome,rocketPending,preserveDiscards}=projection;
 const income=jokerIncome>0?`, incluidos $${jokerIncome} de jokers`:'';
 if(balance>=d6Target)return {skip:true,reason:`Si ganas la siguiente ciega${preserveDiscards?' sin descartar':''}, llegarías a $${balance}${income}. El plan D6 requiere $${d6Target}.`};
 if(rocketPending)return {skip:false,reason:`El cobro calculado llega a $${balance}. Falta el pago de Rocket para comprobar si llegas a $${d6Target}.`};
 return {skip:false,reason:`Si ganas la siguiente ciega, llegarías a $${balance}${income}. Faltan $${d6Target-balance} para el plan D6.`};
}

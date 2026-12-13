import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {blindRequirement} from '../catalog/blinds.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {RENTAL_ROUND_COST,stakeDefinition} from '../catalog/stakes.js';
import {TAG_EFFECTS} from '../catalog/tag-effects.js';
import {GOLDEN_ROUND_INCOME} from '../rules/economy.js';
import {effectiveJokers} from '../rules/joker-context.js';
import type {Fact,GameState,JokerInstance} from '../state/model.js';

export interface CashoutInput {
  handsRemaining?:number;
  discardsRemaining?:number;
  removedJokerIds?:readonly string[];
}

export interface CashoutLineItem {
  id:string;
  kind:'tag'|'joker'|'rental';
  label:string;
  badgeText?:string;
  tagId?:string;
  jokerId?:string;
  dollars:number|null;
  unknownReason?:string;
}

export interface CashoutBreakdown {
  blindReward:number|null;
  perHand:number|null;
  handsDollars:number|null;
  startingHands:number|null;
  maxRemainingHands:number|null;
  needsDiscardsInput:boolean;
  perDiscard:number;
  discardsDollars:number|null;
  startingDiscards:number|null;
  maxRemainingDiscards:number|null;
  interest:{
    enabled:boolean;
    units:number|null;
    ratePer5:number|null;
    maxDollars:number|null;
    dollars:number|null;
    unknownReason?:string;
  };
  lines:CashoutLineItem[];
  rentalCost:number|null;
  earned:number|null;
  balanceAfter:number|null;
  missingFacts:string[];
}

const value=<T>(fact:Fact<T>|undefined)=>fact?.status==='known'?fact.value:undefined;
const CASHOUT_JOKERS=new Set(['golden_joker','cloud_9','rocket','satellite','delayed_grat']);

function perishableStatus(joker:JokerInstance):'active'|'expired'|'unknown'{
  if(joker.stickers.status!=='known')return 'unknown';
  if(!joker.stickers.value.includes('perishable'))return 'active';
  const tally=value(joker.counters.perishTally);
  if(tally===undefined)return 'unknown';
  return tally<=1?'expired':'active';
}

/** Pure Balatro 1.0.1o-FULL cash-out breakdown from observed state + user-supplied remaining hands/discards. */
export function computeCashoutBreakdown(state:GameState,input:CashoutInput={}):CashoutBreakdown{
  const missingFacts:string[]=[];
  const lines:CashoutLineItem[]=[];
  const deckId=value(state.observed.deckId);
  const deck=deckId?deckDefinition(deckId):undefined;
  const stakeId=value(state.observed.stakeId)??'';
  const stake=stakeId?stakeDefinition(stakeId):undefined;
  const current=value(state.observed.nextBlind);
  const bossId=current?.kind==='boss'?value(current.bossId)??'':'none';

  let blindReward:number|null=null;
  if(current?.reward.status==='known')blindReward=current.reward.value;
  else if(current&&deckId&&stakeId){
    const required=blindRequirement(current.ante,current.kind,bossId,deckId,stakeId);
    if(required.ok)blindReward=required.reward;
    else if(current.kind==='boss'&&Number.isInteger(current.ante)&&current.ante>=1&&current.ante<=8){
      // Every Ante 1-7 Boss Blind pays $5 and every Ante 8 Showdown pays $8 in 1.0.1o-FULL.
      blindReward=current.ante===8?8:5;
    }
  }
  if(blindReward===null)missingFacts.push('Falta la recompensa base de la ciega.');

  const perHand=deck?deck.income.perHand:null;
  const perDiscard=deck?deck.income.perDiscard:0;
  if(!deck)missingFacts.push('Falta identificar la baraja.');

  const removed=new Set(input.removedJokerIds??[]);
  const rawJokers=value(state.observed.jokers);
  const owned=rawJokers?.filter(j=>!removed.has(j.instanceId));
  const effective=owned?effectiveJokers(owned):undefined;
  const burglarCount=effective?effective.filter(j=>j.catalogId==='burglar').length:0;

  let rentalCost:number|null=0;
  if(stake?.rental){
    if(!owned||owned.some(j=>j.stickers.status!=='known')){
      rentalCost=null;
      missingFacts.push('Falta confirmar las pegatinas de Alquiler.');
    }else{
      const rentalCount=owned.filter(j=>value(j.stickers)?.includes('rental')).length;
      rentalCost=rentalCount*RENTAL_ROUND_COST;
      if(rentalCount>0){
        lines.push({
          id:'rental',kind:'rental',
          label:rentalCount===1?'Alquiler (1 comodín)':`Alquiler (${rentalCount} comodines)`,
          badgeText:`−${rentalCount}`,dollars:-rentalCost,
        });
      }
    }
  }

  const unknownResourceBoss=current?.kind==='boss'&&!bossId&&current.ante>=2;
  const baseHands=value(state.observed.resources.handsPerRound);
  const startingHands=unknownResourceBoss?null:bossId==='the_needle'?1+3*burglarCount:baseHands!==undefined?baseHands+3*burglarCount:null;
  const maxRemainingHands=startingHands!==null?Math.max(0,startingHands-1):(baseHands!==undefined?Math.max(0,baseHands+3*burglarCount-1):null);

  const baseDiscards=value(state.observed.resources.discardsPerRound);
  const startsWithoutDiscards=bossId==='the_water'||burglarCount>0;
  const startingDiscards=unknownResourceBoss?null:startsWithoutDiscards?0:(baseDiscards??null);
  const maxRemainingDiscards=startingDiscards??(baseDiscards??null);

  const hasDelayedGrat=(owned??[]).some(j=>j.catalogId==='delayed_grat'&&perishableStatus(j)!=='expired');
  const needsDiscardsInput=(deck?!deck.income.interest&&deck.income.perDiscard>0:false)||hasDelayedGrat;

  const handsDollars=input.handsRemaining!==undefined&&perHand!==null?input.handsRemaining*perHand:null;
  const effectiveDiscards=input.discardsRemaining!==undefined?input.discardsRemaining:startingDiscards===0?0:undefined;
  const discardsDollars=perDiscard>0?(effectiveDiscards!==undefined?effectiveDiscards*perDiscard:null):0;

  // Interest (1 per $5 up to voucher cap, multiplied by 1 + active To the Moon copies).
  const interestEnabled=deck?deck.income.interest:true;
  let interest:CashoutBreakdown['interest'];
  if(!interestEnabled){
    interest={enabled:false,units:0,ratePer5:0,maxDollars:0,dollars:0};
  }else{
    const money=value(state.observed.money);
    const vouchers=value(state.observed.outOfScope)?.vouchers;
    const cap=vouchers?interestCap(vouchers):null;
    const unknownMoon=owned?owned.some(j=>j.catalogId==='to_the_moon'&&perishableStatus(j)==='unknown'):true;
    const moons=owned&&!unknownMoon?owned.filter(j=>j.catalogId==='to_the_moon'&&perishableStatus(j)==='active').length:null;
    const ratePer5=moons!==null?1+moons:null;
    const maxDollars=cap!==null&&ratePer5!==null?cap*ratePer5:null;
    if(money!==undefined&&cap!==null&&ratePer5!==null&&rentalCost!==null){
      const units=Math.min(cap,Math.max(0,Math.floor((money-rentalCost)/5)));
      interest={enabled:true,units,ratePer5,maxDollars,dollars:units*ratePer5};
    }else{
      const reason=money===undefined?'Saldo actual desconocido.'
        :cap===null?'Vales desconocidos.'
        :rentalCost===null?'Alquiler pendiente de confirmar.'
        :'Comodines pendientes de confirmar.';
      missingFacts.push('No se pueden calcular los intereses: '+reason);
      interest={enabled:true,units:null,ratePer5,maxDollars,dollars:null,unknownReason:reason};
    }
  }

  // Boss-defeat Investment Tags ($25 each).
  const tagFact=state.observed.jokerContext?.status==='known'?state.observed.jokerContext.value.tags:undefined;
  if(current?.kind==='boss'){
    if(tagFact?.status==='unknown'){
      missingFacts.push('Falta confirmar las etiquetas pendientes.');
    }else if(tagFact?.status==='known'){
      const count=tagFact.value.filter(id=>id===TAG_EFFECTS.investment.id).length;
      for(let i=0;i<count;i++){
        lines.push({
          id:`tag:investment:${i}`,kind:'tag',tagId:TAG_EFFECTS.investment.id,
          label:'Derrota a la ciega jefe',dollars:TAG_EFFECTS.investment.dollars,
        });
      }
    }
  }

  // End-of-round economic jokers.
  if(owned){
    for(const joker of owned){
      if(!CASHOUT_JOKERS.has(joker.catalogId))continue;
      const status=perishableStatus(joker);
      if(status==='expired')continue;
      const name=ALL_JOKER_FACTS[joker.catalogId]?.name??joker.catalogId;
      if(status==='unknown'){
        const reason='Falta confirmar las rondas restantes del Perecedero.';
        missingFacts.push(`${name}: ${reason}`);
        lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:null,unknownReason:reason});
        continue;
      }
      if(joker.catalogId==='golden_joker'){
        lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:GOLDEN_ROUND_INCOME});
      }else if(joker.catalogId==='cloud_9'){
        const deckObs=value(state.observed.deck);
        const nines=deckObs?('cards'in deckObs?deckObs.cards.filter(c=>c.rank==='9').length:deckObs.preset==='standard52-unmodified'?4:null):null;
        if(nines===null){
          const reason='Falta el mazo para contar los 9.';
          missingFacts.push(`${name}: ${reason}`);
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:null,unknownReason:reason});
        }else{
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:nines});
        }
      }else if(joker.catalogId==='rocket'){
        const base=value(joker.counters.dollars);
        if(base===undefined){
          const reason='Falta el pago actual de Rocket.';
          missingFacts.push(`${name}: ${reason}`);
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:null,unknownReason:reason});
        }else{
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:base+(current?.kind==='boss'?2:0)});
        }
      }else if(joker.catalogId==='satellite'){
        const planets=value(value(state.observed.jokerContext)?.planetsUsed);
        if(!planets){
          const reason='Falta el historial de planetas usados.';
          missingFacts.push(`${name}: ${reason}`);
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:null,unknownReason:reason});
        }else{
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:new Set(planets).size});
        }
      }else if(joker.catalogId==='delayed_grat'){
        if(startingDiscards===null){
          const reason='Faltan los descartes por ronda.';
          missingFacts.push(`${name}: ${reason}`);
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:null,unknownReason:reason});
        }else if(effectiveDiscards===undefined){
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:null});
        }else{
          const paid=effectiveDiscards===startingDiscards?2*effectiveDiscards:0;
          lines.push({id:`joker:${joker.instanceId}`,kind:'joker',jokerId:joker.catalogId,label:name,dollars:paid});
        }
      }
    }
  }

  const extraIncomeLines=lines.filter(line=>line.kind!=='rental');
  const linesKnown=extraIncomeLines.every(line=>line.dollars!==null);
  const allReady=blindReward!==null&&handsDollars!==null&&(!needsDiscardsInput||discardsDollars!==null)&&interest.dollars!==null&&linesKnown&&rentalCost!==null;
  const extraTotal=linesKnown?extraIncomeLines.reduce((sum,line)=>sum+line.dollars!,0):0;
  const earned=allReady?blindReward!+handsDollars!+(discardsDollars??0)+interest.dollars!+extraTotal:null;
  const money=value(state.observed.money);
  const balanceAfter=earned!==null&&money!==undefined&&rentalCost!==null?money-rentalCost+earned:null;

  return {
    blindReward,perHand,handsDollars,startingHands,maxRemainingHands,
    needsDiscardsInput,perDiscard,discardsDollars,startingDiscards,maxRemainingDiscards,
    interest,lines,rentalCost,earned,balanceAfter,missingFacts,
  };
}

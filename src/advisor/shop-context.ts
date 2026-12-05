import type {CurrentShopOffer,Fact,GameState,Issue,JokerInstance,Result} from '../state/model.js';
import type {Card} from '../catalog/initial.js';
import {validateState} from '../state/validation.js';
import {array,boolean,checkJsonValue,enumeration,integer,object,text} from '../state/schema.js';
import type {Schema} from '../state/schema.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import {supportsVoucher,voucherResources,voucherShopSlots} from '../catalog/vouchers.js';
import {stakeDefinition} from '../catalog/stakes.js';
import {deckProfile,resolveDeck} from '../catalog/decks.js';
import {evaluateComposition} from './composition.js';
import type {CompositionReport} from './composition.js';
import {FIT_MAGNITUDE_COUNTERS} from './fit-index.js';
import {evaluateJokerFit,projectJokerPurchase} from './quick-fit.js';
import type {QuickFit} from './quick-fit.js';
import {GOLDEN_ROUND_INCOME,interestOnBalance} from '../rules/economy.js';
import {applyVoucherPurchase} from '../rules/voucher-shop.js';
import {fixedMainMult} from '../rules/fixed-main-mult.js';
import {QUICK_SHOP_POLICY} from './quick-shop-policy.js';
import type {ShopFinding} from './quick-shop-policy.js';
import {comparePreparedOffers} from './shop-comparison.js';
import type {ShopOfferComparison} from './shop-comparison.js';
import {guideShopPlan,shopPlanSchema} from './shop-plan.js';
import type {AssessedShopOffer as Evaluated,ShopPlan} from './shop-plan.js';
import {observedRerollQuote} from '../rules/reroll-quote.js';
import {cardSchema,offerCountersSchema} from '../state/model.js';
import {applyShopPlayingCard} from '../rules/shop-playing-card.js';
import {projectShopConsumable,projectShopConsumablePurchase} from '../rules/shop-consumable.js';
import {validateOfferCounters} from '../state/offer-counters.js';
export type {ShopPlan} from './shop-plan.js';

/** Visible manual offers. null is an unknown price, never a free offer. */
export interface ShopSnapshot {
 id:string;
 jokers:{offerId:string;catalogId:string;price:number|null;edition:string;stickers:string[];counters?:Record<string,Fact<number>>;replacementId?:string;couponed?:boolean}[];
 vouchers:{offerId:string;catalogId:string;price:number|null}[];
 packs:{offerId:string;family:'arcana'|'celestial'|'standard'|'spectral'|'buffoon';size:'normal'|'jumbo'|'mega';price:number|null;couponed?:boolean}[];
 rerollCost:number|null;
 others?:{offerId:string;kind:'tarot'|'planet'|'spectral'|'playing_card';name:string;price:number|null;catalogId?:string;edition?:'base'|'negative';couponed?:boolean;card?:Card}[];
}
export interface ShopOption {
 id:string;kind:'hold'|'joker'|'voucher'|'pack'|'reroll'|'other';title:string;
 price:number|null;moneyAfter:number|null;affordability:'affordable'|'unaffordable'|'unknown';
 coverage:'modeled'|'limited'|'unknown';fit?:QuickFit;reasons:string[];limitations:string[];
 /** Projected totals, not acquired resources or a score delta. */
 resourceChanges?:Record<string,number>;
 findings?:ShopFinding[];
 economics?:{interest:{before:number;after:number;change:number;assumptions:string[];provisional:boolean}};
}
export interface ShopContextResult {
 policy:string;
 recommendation:{status:'conditional'|'tie'|'abstain';title:string;offerIds:string[];reasons:string[];scope?:'evaluated-options'|'observed-options';pendingOfferIds?:string[];
  planReason?:string;preferredJoker?:{offerId:string;partial:boolean;reason:string}};
 comparisons?:ShopOfferComparison[];
 options:ShopOption[];limitations:string[];errors:Issue[];exhaustive:false;
}
const value=<T>(fact:Fact<T>|undefined):T|undefined=>fact?.status==='known'?fact.value:undefined;
const known=<T>(data:T):Fact<T>=>({status:'known',value:data,source:'manual'});
const unknown=(reason:string):Fact<number>=>({status:'unknown',reason});
const key=(id:string)=>Object.hasOwn(ALL_JOKER_FACTS,id)?id:Object.keys(ALL_JOKER_FACTS).find(k=>ALL_JOKER_FACTS[k]!.artId===id);
const nullablePrice:Schema<number|null>={check:(input,path,errors)=>input===null||integer(0).check(input,path,errors)};
export function recordedShopSnapshot(state:GameState,fallbackId:string):ShopSnapshot {
 const shop=value(state.observed.shop),current=state.schemaVersion==='0.2'?value(state.observed.shop):undefined;
 const directOffers:CurrentShopOffer[]=current?.cardOffers??shop?.cardOffers??[];
 return {
  id:shop?.shopId??fallbackId,
  jokers:(shop?.cardOffers??[]).filter(offer=>offer.kind==='joker').map(offer=>{
   const extra=current?.cardOffers.find(item=>item.offerId===offer.offerId);
   return {offerId:offer.offerId,catalogId:offer.catalogId,price:value(offer.price)??null,edition:value(offer.edition)??'unknown',
    stickers:[...(value(offer.stickers)??['unknown'])],...(extra?.counters?{counters:structuredClone(extra.counters)}:{}),
    ...(extra?.couponed===undefined?{}:{couponed:extra.couponed})};
  }),
  vouchers:(current?.voucherOffers??[]).map(offer=>({offerId:offer.offerId,catalogId:offer.catalogId,price:value(offer.price)??null})),
  packs:(current?.packOffers??[]).flatMap(offer=>{
   const pack=BOOSTER_CATALOG.find(item=>item.id===offer.catalogId);
   return pack?[{offerId:offer.offerId,family:pack.family,size:pack.size,price:value(offer.price)??null,
    ...(offer.couponed===undefined?{}:{couponed:offer.couponed})}]:[];
  }),
  others:directOffers.flatMap<NonNullable<ShopSnapshot['others']>[number]>(offer=>{
   if(offer.card)return [{offerId:offer.offerId,kind:'playing_card',catalogId:offer.catalogId,name:offer.label,
    price:value(offer.price)??null,card:structuredClone(offer.card),...(offer.couponed===undefined?{}:{couponed:offer.couponed})}];
   const kind=CONSUMABLE_KINDS[offer.catalogId],edition=value(offer.edition);
   return offer.kind!=='joker'&&kind?[{offerId:offer.offerId,catalogId:offer.catalogId,kind,name:offer.label,
    price:value(offer.price)??null,...(edition==='base'||edition==='negative'?{edition}:{}),
    ...('couponed'in offer&&typeof offer.couponed==='boolean'?{couponed:offer.couponed}:{})}]:[];
  }),
  rerollCost:observedRerollQuote(state),
 };
}
const snapshotSchema=object({
 id:text(),
 jokers:array(object({offerId:text(),catalogId:text(),price:nullablePrice,edition:text(),stickers:array(text(),100)},{replacementId:text(),counters:offerCountersSchema,couponed:boolean}),100),
 vouchers:array(object({offerId:text(),catalogId:text(),price:nullablePrice}),100),
 packs:array(object({offerId:text(),family:enumeration('arcana','celestial','standard','spectral','buffoon'),size:enumeration('normal','jumbo','mega'),price:nullablePrice},{couponed:boolean}),100),
 rerollCost:nullablePrice
},{others:array(object({offerId:text(),kind:enumeration('tarot','planet','spectral','playing_card'),name:text(),price:nullablePrice},{catalogId:text(),edition:enumeration('base','negative'),couponed:boolean,card:cardSchema}),100)});

export function validateShopSnapshot(input:unknown):Result<ShopSnapshot> {
 const errors=checkJsonValue(input);if(errors.length)return {ok:false,errors};
 if(!snapshotSchema.check(input,'$shop',errors))return {ok:false,errors};
 const snapshot=input as ShopSnapshot,seen=new Set(['hold','reroll']);
 for(const [index,offer]of snapshot.jokers.entries())if(offer.counters)errors.push(...validateOfferCounters(offer.catalogId,offer.counters,`$shop.jokers[${index}].counters`));
 for(const field of ['jokers','vouchers','packs','others'] as const){
  for(const [index,offer] of (snapshot[field]??[]).entries()){
   if(seen.has(offer.offerId))errors.push({path:`$shop.${field}[${index}].offerId`,code:'duplicate_id',message:`ID de oferta repetido o reservado: ${offer.offerId}.`});
   seen.add(offer.offerId);
  }
 }
 return errors.length?{ok:false,errors}:{ok:true,value:structuredClone(snapshot)};
}

const limitations=[
 'Consejo condicionado sobre la tienda transcrita; no es una búsqueda exhaustiva de compras, órdenes o reemplazos.',
 'No compara un índice global antes/después ni convierte dólares, recursos e índice de encaje en una puntuación común.',
 'El índice de encaje es editorial; no son puntos de mano, probabilidad de ganar ni garantía de superar una ciega.',
 'Sobres cerrados y ofertas posteriores a renovar tienen contenido desconocido. No se generan cartas, ingresos ni crecimiento futuro.',
 'Consultar no compra, vende, abre, renueva ni guarda adquisiciones. Evidencia estática 1.0.1o-FULL, docs/evidencia/tienda-investigacion.md.'
];
function result(errors:Issue[]=[]):ShopContextResult {
 return {policy:QUICK_SHOP_POLICY.id,recommendation:{status:'abstain',title:'Completa los datos de la tienda',offerIds:[],reasons:['Faltan datos para comparar las opciones.']},comparisons:[],options:[],limitations:[...limitations],errors,exhaustive:false};
}
function finding(option:ShopOption,ruleId:string,message:string,values?:ShopFinding['values']):void {
 (option.findings??=[]).push({ruleId,message,...(values?{values}:{})});option.reasons.push(message);
}
function interestOpportunity(state:GameState,after:GameState|undefined,option:ShopOption,requireObserved:boolean):void {
 if(!after)return;
 const beforeResult=interestOnBalance(state,{requireObserved}),afterResult=interestOnBalance(after,{requireObserved});
 if(!beforeResult.ok||!afterResult.ok){
  option.limitations.push('Intereses sin comparar: '+[...(!beforeResult.ok?beforeResult.errors:[]),...(!afterResult.ok?afterResult.errors:[])].map(e=>e.message).join(' '));return;
 }
 const before=beforeResult.value,next=afterResult.value,change=next-before;
 const assumptions=['Superar una ronda posterior y conservar estos saldos hasta su cobro.','Se aísla el interés: no incluye premios, manos sobrantes ni ingresos de otros efectos.'];
 option.economics={interest:{before,after:next,change,assumptions,provisional:beforeResult.evidence.limitations.length>0||afterResult.evidence.limitations.length>0}};
 finding(option,QUICK_SHOP_POLICY.rules.interest,`Interés aislado condicionado: $${before} → $${next} (${change>0?'+':''}${change}). Solo si ganas y no cambia el saldo hasta el cobro; no se paga en la tienda.`,{before,after:next,change,unit:'dollars-per-conditional-cashout'});
 option.limitations.push(...assumptions,...beforeResult.evidence.limitations.map(l=>l.message),...afterResult.evidence.limitations.map(l=>l.message));
}
function debtLimit(jokers:JokerInstance[]|undefined):number|null {
 return jokers?jokers.filter(j=>key(j.catalogId)==='credit_card').length*20:null;
}
function cost(state:GameState,price:number|null,sale:number|null=0,peers=value(state.observed.jokers)):Pick<ShopOption,'price'|'moneyAfter'|'affordability'> {
 const money=value(state.observed.money),after=money===undefined||price===null||sale===null?null:money+sale-price;
 const moneyAfter=after!==null&&Number.isSafeInteger(after)?after:null,credit=debtLimit(peers);
 return {price,moneyAfter,affordability:moneyAfter===null?'unknown':moneyAfter>=0?'affordable':credit===null?'unknown':moneyAfter>=-credit?'affordable':'unaffordable'};
}
function costReasons(option:ShopOption,state:GameState,sale=0):void {
 const money=value(state.observed.money);
 if(option.price===null)option.limitations.push('Precio actual sin transcribir; no se sustituye por el precio base.');
 if(money===undefined)option.limitations.push('Saldo actual desconocido; no se supone $0.');
 if(option.moneyAfter!==null)option.reasons.push(`Saldo hipotético: $${money}${sale?` + $${sale} de venta`:''} − $${option.price} = $${option.moneyAfter}. Es aritmética del precio visto, no una transacción confirmada.`);
 if(option.affordability==='unaffordable')option.reasons.push('El saldo posterior excede el crédito conocido; no puede financiar esta opción.');
 if(option.moneyAfter!==null&&option.moneyAfter<0&&option.affordability==='affordable')option.reasons.push('Usaría deuda dentro del límite de Credit Card de los comodines conservados.');
 const ids=value(state.observed.jokers)?.map(j=>key(j.catalogId));
 if((option.price??0)>sale&&(ids?.includes('bull')||ids?.includes('bootstraps')))option.reasons.push('Gastar reduce el soporte de Bull/Bootstraps; no se resta esa pérdida como puntos.');
 if(option.moneyAfter!==null&&money!==undefined&&option.moneyAfter<money)finding(option,QUICK_SHOP_POLICY.rules.reserve,`Comprar deja $${option.moneyAfter}; ahorrar conserva $${money} para otras compras. ${option.moneyAfter<=0?'Sin reserva positiva; hace falta justificar la necesidad de gastar.':'El dinero conservado mantiene opciones futuras.'} No se presume una oferta futura ni se garantiza supervivencia.`,{before:money,after:option.moneyAfter,unit:'dollars'});
}
function evaluateJoker(state:GameState,offer:ShopSnapshot['jokers'][number],report:CompositionReport,ante:number|undefined,requireObserved:boolean):Evaluated {
 const owned=value(state.observed.jokers),sold=offer.replacementId?owned?.find(j=>j.instanceId===offer.replacementId):undefined;
 const peers=owned?.filter(j=>j.instanceId!==offer.replacementId),sale=offer.replacementId?value(sold?.sellValue)??null:0;
 const option:ShopOption={id:offer.offerId,kind:'joker',title:ALL_JOKER_FACTS[key(offer.catalogId)??'']?.name??offer.catalogId,...cost(state,offer.price,sale,peers),coverage:'unknown',reasons:[],limitations:[]};
 const opts={purchase:true,requireObserved,offer:{price:offer.price===null?unknown('Precio de oferta no transcrito'):known(offer.price),edition:known(offer.edition),stickers:known(offer.stickers),...(offer.counters?{counters:structuredClone(offer.counters)}:{}),...(offer.couponed===undefined?{}:{couponed:offer.couponed})},...(ante===undefined?{}:{ante}),...(offer.replacementId?{replacementId:offer.replacementId}:{})};
 let fit=evaluateJokerFit(state,offer.catalogId,opts);
 const replacementBlocked=!!offer.replacementId&&owned!==undefined&&(!sold||value(sold.stickers)?.includes('eternal')===true);
 const replacementUnknown=!!offer.replacementId&&(owned===undefined||!sold||value(sold.sellValue)===undefined||value(sold.stickers)===undefined||value(sold.edition)===undefined);
 if(replacementBlocked){option.moneyAfter=null;option.reasons.push(sold?'Eternal impide vender el reemplazo seleccionado.':'El reemplazo seleccionado no existe en el inventario.');}
 // A discounted observed price can fall outside H2 while its cash arithmetic
 // remains useful to inspect conditions. Keep the original failed transaction.
 if(fit.purchase.status==='unknown'&&option.affordability==='affordable'&&!replacementBlocked&&!replacementUnknown&&option.moneyAfter!==null){
  const hypothetical=structuredClone(state);hypothetical.observed.money=known(option.moneyAfter);
  if(peers)hypothetical.observed.jokers=known(peers);
  const contextual=evaluateJokerFit(hypothetical,offer.catalogId,ante===undefined?{}:{ante});
  fit={...contextual,purchase:fit.purchase,limitations:[...new Set([...contextual.limitations,...fit.limitations,'Condiciones inspeccionadas con el saldo aritmético del precio manual; H2 no valida esta compra.'])]};
 }
 option.fit=fit;option.coverage=fit.score===null?'unknown':fit.purchase.status==='legal'?'modeled':'limited';
 for(const signal of fit.signals.filter(s=>s.id==='preparation'||s.kind==='conflict'||s.id==='credit-need'||s.id.startsWith('composition-')))finding(option,QUICK_SHOP_POLICY.rules.preparation,signal.text);
 if(ante!==undefined)option.reasons.push(`Ante ${ante}: el horizonte modifica el encaje editorial; no crea material, activaciones ni suficiencia para la siguiente ciega.`);
 option.limitations.push(...fit.limitations,...fit.purchase.limitations,...fit.purchase.errors.map(e=>e.message));
 if(fit.purchase.status==='unknown')option.limitations.push('H2 conserva compra desconocida; el saldo aritmético no amplía su cobertura.');
 const pendingRule=fit.purchase.errors.some(e=>e.code==='pending_rule');
 if(pendingRule)option.limitations.push('Modo estricto: faltan observaciones de partida para las reglas requeridas por H2. El perfil heurístico documentado no sustituye esa evidencia.');
 const slots=value(state.observed.resources.jokerSlots),free=slots===undefined?undefined:slots-(sold&&value(sold.edition)==='negative'?1:0),negative=offer.edition==='negative';
 const capacityUnknown=peers===undefined||free===undefined;
 const capacityBlocked=!negative&&peers!==undefined&&free!==undefined&&peers.length>=free;
 if(capacityBlocked)option.reasons.push('Inventario lleno: selecciona un comodín vendible para liberar el espacio antes de comprar.');
 if(capacityUnknown)option.limitations.push('Falta inventario o capacidad para comprobar el espacio de la compra.');
 const peerFits=report.fits.filter(f=>f.instanceId!==offer.replacementId);
 const missingRoles=fit.roles.filter(role=>owned!==undefined&&!peerFits.some(f=>f.roles.includes(role)&&f.readiness!=='unavailable'));
 if(missingRoles.length)option.reasons.push('Aporta un rol sin soporte actual: '+missingRoles.join(', ')+'. Contar roles no demuestra consistencia.');
 const materialSynergy=fit.signals.some(s=>s.kind==='potential'&&s.id.startsWith('composition-'));
 const grownKey=sold?FIT_MAGNITUDE_COUNTERS[key(sold.catalogId)??'']:undefined;
 const growthUnknown=!!sold&&!!grownKey&&value(sold.counters[grownKey])===undefined;
 const developed=!!sold&&!!grownKey&&value(sold.counters[grownKey])!>(grownKey==='x100'?100:0),temporary=!!sold&&QUICK_SHOP_POLICY.temporaryCounters.includes(key(sold.catalogId)??'');
 if(sold)finding(option,QUICK_SHOP_POLICY.rules.replacementLoss,`Vender ${ALL_JOKER_FACTS[key(sold.catalogId)??'']?.name??sold.catalogId} pierde su efecto y sus contadores actuales (${Object.entries(sold.counters).map(([name,f])=>`${name}=${value(f)??'desconocido'}`).join(', ')||'sin contador'}). No se heredan en la compra. ${temporary?'Es un efecto temporal restante, no crecimiento acumulado.':''}`);
 if(developed&&!temporary)option.reasons.push('Conserva el desarrollo como alternativa: su contador no demuestra por sí solo que sea útil ni que nunca deba reemplazarse. Sin un escenario no se comparan sus puntos con los del nuevo efecto.');
 if(growthUnknown)option.limitations.push('Contador del comodín que se vendería desconocido; no se supone que no tenga desarrollo.');
 if(sold&&key(sold.catalogId)==='golden_joker')finding(option,QUICK_SHOP_POLICY.rules.replacementLoss,`Vender Golden sacrifica $${GOLDEN_ROUND_INCOME} por final de ronda compatible; no es dinero ganado ahora ni una victoria garantizada.`,{income:GOLDEN_ROUND_INCOME,unit:'dollars-per-eligible-round'});
 if(sold&&key(sold.catalogId)==='riff_raff'&&owned&&slots!==undefined&&owned.length>=slots)finding(option,QUICK_SHOP_POLICY.rules.generationLoss,
  `Riff-Raff tiene el inventario actual lleno (${owned.length}/${slots}). Si esa ocupación se mantiene al seleccionar la ciega, no tendrá huecos para generar comodines. Reemplazarlo puede dar refuerzo actual, pero pierdes su generación futura si después liberas espacio. No se crean comodines ni se supone que otros efectos mantengan la ocupación.`,{occupied:owned.length,slots,unit:'joker-slots'});
 // Existing readiness levels distinguish supported conditions (2) from a future
 // investment without current preparation (1). The editorial index is not a gate.
 const prepared=fit.score!==null&&(fit.readiness==='ready'||fit.readiness==='potential'&&fit.axes.some(a=>a.key==='readiness'&&a.value!==null&&a.value>=2));
 const additionalScoring=fit.readiness==='ready'&&fit.roles.some(role=>QUICK_SHOP_POLICY.scoringRoles.includes(role));
 const ownMult=owned===undefined?null:fixedMainMult(key(offer.catalogId)??'',(peers?.length??0)+1);
 if(additionalScoring)finding(option,QUICK_SHOP_POLICY.rules.additionalScoring,`Añade un efecto de puntuación preparado, aunque ya tengas ese rol.${ownMult===null?'':` Aporte propio en la fase de comodines: +${ownMult} Mult.`} No es una diferencia de puntuación total: depende de la mano, orden, ciega y efectos conservados.`,ownMult===null?undefined:{ownMult,unit:'additive-mult'});
 const credit=key(offer.catalogId)==='credit_card';
 if(credit)finding(option,QUICK_SHOP_POLICY.rules.utilityNeed,'Credit Card permite deuda; no crea efectivo ni financia retroactivamente su propia compra. No se demuestra una necesidad de financiación por tener un rol económico ausente.');
 const improved=!credit&&(additionalScoring||missingRoles.length>0||materialSynergy);
 if(!prepared&&fit.score!==null)option.reasons.push('La preparación actual no sostiene una compra: una inversión futura o una nota editorial no demuestran una mejora activable.');
 if(!improved&&owned!==undefined)option.reasons.push('No demuestra un beneficio preparado que justifique gastar con los datos actuales; un rol ausente o una nota alta no bastan por sí solos.');
 costReasons(option,state,sale??0);
 const projection=fit.purchase.status==='legal'?projectJokerPurchase(state,key(offer.catalogId)??offer.catalogId,opts):undefined;
 interestOpportunity(state,projection?.projectedState,option,requireObserved);
 const wrongPhase=state.phase!=='shop';if(wrongPhase)option.reasons.push('La compra requiere estar en la tienda; esta fase no permite ejecutarla.');
 const blocked=wrongPhase||replacementBlocked||capacityBlocked||fit.purchase.status==='illegal'||option.affordability==='unaffordable';
 const uncertain=!blocked&&(pendingRule||fit.purchase.status!=='legal'||fit.score===null||fit.readiness==='unknown'||option.affordability==='unknown'||capacityUnknown||replacementUnknown||growthUnknown);
 const hasScoringRole=fit.roles.some(role=>QUICK_SHOP_POLICY.scoringRoles.includes(role));
 const competingEffect=peers?.some(j=>['stencil','bull','bootstraps'].includes(key(j.catalogId)??''))===true;
 return {option,eligible:!blocked&&!uncertain&&prepared&&improved,uncertain,tradeoff:!!sold||!hasScoringRole||competingEffect};
}

function voucherProjection(state:GameState,id:string,ids:string[],option:ShopOption):void {
 const deckId=value(state.observed.deckId),profile=deckId?deckProfile(deckId):undefined;
 if(!deckId||!profile){option.limitations.push('Baraja desconocida: falta proyectar los recursos del vale.');return;}
 const stakeId=value(state.observed.stakeId);
 if(!stakeId||!stakeDefinition(stakeId)){option.limitations.push('Confirma la dificultad para proyectar los recursos del vale.');return;}
 const before=voucherResources(deckId,ids,stakeId),after=voucherResources(deckId,[...ids,id],stakeId),changes:Record<string,number>={};
 for(const [key,field] of [['hands','handsPerRound'],['discards','discardsPerRound'],['handSize','handSize'],['jokerSlots','jokerSlots']] as const){
  const delta=after[key]-before[key];if(!delta)continue;
  const current=value(state.observed.resources[field]);
  if(current===undefined)option.limitations.push(`Recurso ${field} desconocido: efecto persistente +${delta}, total sin calcular.`);
  else if(Number.isSafeInteger(current+delta)){changes[field]=current+delta;option.reasons.push(`Proyección factual de ${field}: ${current} + ${delta} = ${current+delta}; no se adquiere al consultar.`);}
 }
 if(id==='v_seed_money'||id==='v_money_tree'){
  const interest=resolveDeck(deckId).income.interest;
  changes.interestCap=interest?(id==='v_money_tree'?20:10):0;
  option.reasons.push(interest?`Tope de interés proyectado $${changes.interestCap}; el ingreso depende del saldo al cierre y de completar la ronda. No añade dinero ahora.`:'Baraja verde no cobra interés; aumentar su tope no genera ingreso.');
 }
 option.resourceChanges=changes;
}
function evaluateVoucher(state:GameState,offer:ShopSnapshot['vouchers'][number],requireObserved:boolean):Evaluated {
 const entry=VOUCHER_CATALOG.find(v=>v.id===offer.catalogId),ids=value(state.observed.outOfScope)?.vouchers;
 const option:ShopOption={id:offer.offerId,kind:'voucher',title:entry?.name??offer.catalogId,...cost(state,offer.price),coverage:entry?'limited':'unknown',reasons:entry?[entry.description]:[],limitations:[]};
 costReasons(option,state);
 if(!entry){option.limitations.push('Vale no identificado; no se atribuye un efecto.');return {option,eligible:false,uncertain:option.affordability!=='unaffordable'};}
 if(!ids){option.limitations.push('Vales adquiridos desconocidos; faltan comprobar requisito y adquisición previa.');return {option,eligible:false,uncertain:option.affordability!=='unaffordable'};}
 const already=ids.includes(entry.id),missing=entry.requires.filter(id=>!ids.includes(id));
 if(already)option.reasons.push('Este vale ya está adquirido; no se recomienda volver a comprarlo.');
 if(missing.length)option.reasons.push('Falta el vale base requerido: '+missing.join(', ')+'. Revisa la transcripción de la oferta y las adquisiciones.');
 if(already||missing.length)return {option,eligible:false,uncertain:false};
 option.limitations.push('Oferta visible registrada; no reconstruye desbloqueos del perfil. Los recursos descriptivos y la validación de compra se distinguen.');
 if(!supportsVoucher(entry.id)){
  option.limitations.push('Efecto documental sin integración en H2; no modifica precios, recursos, cartas ni ofertas futuras.');
  option.reasons.push('Puede tener utilidad según el plan real; su nombre y descripción no cuantifican una mejora de la composición.');
  return {option,eligible:false,uncertain:option.affordability==='unknown'};
 }
 option.coverage=requireObserved?'limited':'modeled';voucherProjection(state,entry.id,ids,option);
 if(requireObserved)option.limitations.push('Modo estricto: L06 y vouchers.resources tienen inspección estática, sin observación de partida. La proyección documental del vale no habilita recomendar su compra con evidencia observada.');
 let useful=Object.keys(option.resourceChanges??{}).some(k=>k!=='interestCap');
 if(entry.id==='v_antimatter'){
  const slots=value(state.observed.resources.jokerSlots),owned=value(state.observed.jokers);
  useful=slots!==undefined&&owned!==undefined&&owned.length>=slots;
  option.reasons.push(useful?'El espacio adicional permitiría considerar una compra con inventario lleno.':'Sin inventario lleno registrado, no demuestra necesidad inmediata de otro espacio.');
 }
 if(entry.id==='v_blank')option.reasons.push('Blank no aporta un efecto a esta partida; no se supone que Antimatter aparecerá después.');
 if(entry.id==='v_seed_money'||entry.id==='v_money_tree'){
  const previous=ids.includes('v_money_tree')?20:ids.includes('v_seed_money')?10:5;
  useful=(option.resourceChanges?.interestCap??0)>previous&&option.moneyAfter!==null&&option.moneyAfter>=(previous+1)*5;
  if(!useful){
   if(option.resourceChanges?.interestCap===0)finding(option,QUICK_SHOP_POLICY.rules.preparation,'Esta baraja no cobra intereses. Comprar un tope mayor no habilita ingresos por interés, aunque aumente el saldo.');
   else finding(option,QUICK_SHOP_POLICY.rules.futureInvestment,'El saldo posterior no demuestra aprovechar ahora el tope mayor; conservar dinero puede convenir. Es una inversión futura que necesita alcanzar un saldo útil y completar una ronda; no genera ingresos al comprar.',{moneyAfter:option.moneyAfter??'unknown',interestCap:option.resourceChanges?.interestCap??'unknown',unit:'dollars'});
  }
 }
 const copy=structuredClone(state);copy.observed.shop=known({shopId:'hypothetical:voucher',cardOffers:[],voucherOffers:[{offerId:offer.offerId,catalogId:offer.catalogId,price:offer.price===null?unknown('Precio no transcrito'):known(offer.price)}],ignoredOtherOffers:[]});
 const purchase=applyVoucherPurchase(copy,{type:'buy_voucher',offerId:offer.offerId},{expectedRevision:copy.revision,updatedAt:copy.updatedAt},{requireObserved});
 if(purchase.ok)interestOpportunity(state,purchase.value.state,option,requireObserved);
 else{option.coverage='limited';option.limitations.push(...purchase.errors.map(e=>e.message));}
 const blocked=state.phase!=='shop'||already||missing.length>0||option.affordability==='unaffordable';
 return {option,eligible:!blocked&&purchase.ok&&useful,uncertain:!blocked&&(!purchase.ok||option.affordability==='unknown'||!option.resourceChanges),tradeoff:true};
}

function evaluatePack(state:GameState,offer:ShopSnapshot['packs'][number],report:CompositionReport):ShopOption {
 const pack=BOOSTER_CATALOG.find(p=>p.family===offer.family&&p.size===offer.size)!;
 const option:ShopOption={id:offer.offerId,kind:'pack',title:pack.name,...cost(state,offer.price),coverage:'unknown',reasons:[`Sobre cerrado: muestra ${pack.offered} cartas y permite hasta ${pack.choose} elecciones. Contenido actual desconocido. Precio base de referencia $${pack.basePrice}; prevalece el precio transcrito.`],limitations:['Abrir y elegir son eventos distintos. No se simula contenido, selección, uso, omisión ni crecimiento. No produce una mejora exacta ni valor esperado.']};
 const has=(id:string)=>value(state.observed.jokers)?.some(j=>key(j.catalogId)===id)??false;
 switch(offer.family){
  case 'arcana':
   option.reasons.push('Oportunidad de modificar material con Tarot; depende de la carta y sus objetivos. No se presupone añadir un consumible al inventario.');
   if(has('baron')&&report.material.kings===0)option.reasons.push('Barón no tiene reyes en el mazo actual. Solo interesa preparar ese material si el Tarot visible permite hacerlo; abrir no crea un rey.');
   if(has('mime')&&report.material.steel===0&&report.material.gold===0&&report.material.blueSeals===0)option.reasons.push('Mimo carece de Acero, Oro y sellos azules registrados. Un Tarot compatible podría preparar retención; no se garantiza que esté en este sobre.');
   if(has('fortune_teller'))option.reasons.push('Fortune Teller requiere usar el Tarot; abrir un sobre no suma su contador.');
   if(value(state.observed.outOfScope)?.vouchers.includes('v_omen_globe'))option.reasons.push('Omen Globe permite contenido Spectral; no garantiza Tarot ni una carta específica.');break;
  case 'celestial':option.reasons.push('Oportunidad de mejorar una mano con un planeta que todavía no se conoce. Telescope necesita historial de manos jugadas; no se promete el planeta por nivel o intención.');if(has('astronomer'))option.reasons.push('Astronomer puede hacer gratuito Celestial; usa el precio visto, no se infiere su utilidad por ser gratis.');if(has('constellation'))option.reasons.push('Constelación crece al usar un planeta; verlo o abrir el sobre no acredita esa activación.');break;
  case 'standard':option.reasons.push('Oportunidad de añadir material; una carta nueva también diluye el mazo. Abrir no añade una carta ni desarrolla Holograma.');if(has('hologram'))option.reasons.push('Holograma tiene un mecanismo compatible con añadir cartas. Su beneficio depende de una elección real; no se incrementa su XMult por este consejo.');if(has('erosion'))option.reasons.push('Añadir cartas puede reducir el soporte de Erosión; hacen falta las elecciones reales.');break;
  case 'spectral':option.reasons.push('Oportunidad de transformar la composición con costes y objetivos específicos; el efecto permanece desconocido mientras esté cerrado.');break;
  case 'buffoon':{const owned=value(state.observed.jokers),slots=value(state.observed.resources.jokerSlots);option.reasons.push(report.roles.some(r=>r.status==='missing')?'Puede buscar un rol sin soporte actual, sin asegurar que aparezca.':'Puede buscar otro comodín, sin asegurar un reemplazo mejor.');if(owned&&slots!==undefined&&owned.length>=slots)option.reasons.push('Inventario lleno: elegir un comodín normal exige venta previa; abrir no libera un espacio y la edición negativa no se presume.');break;}
 }
 if(has('hallucination')||has('red_card')||has('hologram'))option.limitations.push('Los eventos de abrir, omitir o añadir carta son distintos: no se activan automáticamente los comodines relacionados.');
 costReasons(option,state);return option;
}

function evaluateDirectOffer(state:GameState,shopId:string,offer:NonNullable<ShopSnapshot['others']>[number],requireObserved:boolean):ShopOption{
 const option:ShopOption={id:offer.offerId,kind:'other',title:offer.name,...cost(state,offer.price),coverage:'unknown',
  reasons:[],limitations:[]};
 const saved=state.schemaVersion==='0.2'?value(state.observed.shop):undefined;
 const observed=saved?.shopId===shopId?saved.cardOffers.find(item=>item.offerId===offer.offerId):undefined;
 if(observed&&observed.catalogId===offer.catalogId&&value(observed.price)===offer.price){
  const mutation={expectedRevision:state.revision,updatedAt:state.updatedAt};
  const requirements={requireObserved};
  if(offer.kind==='playing_card'&&observed.card){
   const purchase=applyShopPlayingCard(state,{type:'buy_playing_card',offerId:offer.offerId},mutation,requirements);
   if(purchase.ok){
    option.coverage='modeled';option.reasons.push('Añade el naipe observado al mazo con su mejora y edición.');
    option.limitations.push('La compra cambia la composición y la probabilidad de robo. Compara su resultado en la simulación de la próxima ciega.');
   }else option.reasons.push(...purchase.errors.map(error=>error.message));
  }else if(CONSUMABLE_KINDS[observed.catalogId]===offer.kind){
   const use=projectShopConsumable(state,offer.offerId,requirements);
   const save=projectShopConsumablePurchase(state,offer.offerId,requirements);
   if(use.ok){option.coverage='modeled';option.reasons.push(`Puedes comprarla y aplicar su efecto inmediato. Saldo proyectado: $${use.value.moneyAfter}.`);}
   if(save.ok){if(option.coverage==='unknown')option.coverage='limited';option.reasons.push('Puedes comprarla y ocupar un espacio de consumible para usarla más adelante.');}
   if(!use.ok&&!save.ok)option.reasons.push(...new Set([...save.errors,...use.errors].map(error=>error.message)));
   if(!use.ok)option.limitations.push('El uso directo depende de que el motor cubra el efecto y sus objetivos.');
  }
 }
 if(!option.reasons.length)option.reasons.push(`Oferta manual ${offer.kind}: ${offer.name}. Se conserva el nombre transcrito, sin inferir un efecto por su texto.`);
 if(option.coverage==='unknown')option.limitations.push('Falta una proyección válida de la compra o su efecto. Esta oferta todavía puede cambiar la elección.');
 costReasons(option,state);return option;
}

/** Pure advice: validates H1 and a copied snapshot, never mutates either. */
export function evaluateShopContext(input:GameState,snapshotInput:ShopSnapshot,options:{ante?:number;requireObserved?:boolean;shopPlan?:ShopPlan}={}):ShopContextResult {
 const checked=validateState(input),snapshot=validateShopSnapshot(snapshotInput);
 if(!checked.ok||!snapshot.ok)return result([...(checked.ok?[]:checked.errors),...(snapshot.ok?[]:snapshot.errors)]);
 const planErrors:Issue[]=[];
 if(options.shopPlan!==undefined&&!shopPlanSchema.check(options.shopPlan,'$options.shopPlan',planErrors))return result(planErrors);
 const state=checked.value,shop=snapshot.value,report=evaluateComposition(state,options),ante=options.ante??value(state.observed.nextBlind)?.ante;
 const output=result(),hold:ShopOption={id:'hold',kind:'hold',title:'Ahorrar',price:0,moneyAfter:value(state.observed.money)??null,affordability:'affordable',coverage:'modeled',reasons:['Conserva saldo y los comodines actuales. No supone ingresos futuros ni espera una oferta específica.'],limitations:[]};
 const requireObserved=options.requireObserved??false;
 const assessed=[...shop.jokers.map(offer=>evaluateJoker(state,offer,report,ante,requireObserved)),...shop.vouchers.map(offer=>evaluateVoucher(state,offer,requireObserved))];
 const packs=shop.packs.map(offer=>evaluatePack(state,offer,report));
 const sameShop=state.observed.shop.status==='known'&&state.observed.shop.value.shopId===shop.id;
 const rerollPrice=shop.rerollCost??(sameShop?observedRerollQuote(state):null);
 const reroll:ShopOption={id:'reroll',kind:'reroll',title:'Renovar ofertas',...cost(state,rerollPrice),coverage:'unknown',reasons:['El coste actual solo compra información nueva: las ofertas posteriores son desconocidas y no se garantiza una mejora. Renueva el área de cartas; conserva sobres y vale.'],limitations:['No genera nuevo stock ni aplica eventos de reroll. El siguiente precio y los rerolls gratuitos necesitan observación real.']};
 costReasons(reroll,state);
 const others=(shop.others??[]).map(offer=>evaluateDirectOffer(state,shop.id,offer,requireObserved));
 // A UI snapshot may omit a saved unsupported article. Preserve that competing
 // offer in the advice rather than silently treating the recorded shop as empty.
 const recorded=state.observed.shop.status==='known'?state.observed.shop.value:undefined;
 if(recorded?.shopId===shop.id){
  const represented=new Set([...shop.jokers,...shop.vouchers,...shop.packs,...(shop.others??[])].map(o=>o.offerId)),listed=new Set(['hold','reroll',...represented]);
  const preserve=(recordedId:string,title:string,price:number|null)=>{if(represented.has(recordedId))return;represented.add(recordedId);let id=recordedId;while(listed.has(id))id='unrepresented:'+id;listed.add(id);const option:ShopOption={id,kind:'other',title,...cost(state,price),coverage:'unknown',reasons:['Oferta registrada omitida en la vista comparada; su efecto no se está evaluando. Conserva el artículo y el precio observados.'],limitations:['Puede cambiar la elección. No se inventa una transacción ni se interpreta el nombre como un efecto compatible.']};costReasons(option,state);others.push(option);};
  for(const offer of recorded.cardOffers)preserve(offer.offerId,offer.label,value(offer.price)??null);
  if(state.schemaVersion==='0.2'&&state.observed.shop.status==='known'){
   for(const offer of state.observed.shop.value.voucherOffers??[])preserve(offer.offerId,VOUCHER_CATALOG.find(v=>v.id===offer.catalogId)?.name??offer.catalogId,value(offer.price)??null);
   for(const offer of state.observed.shop.value.packOffers??[])preserve(offer.offerId,BOOSTER_CATALOG.find(p=>p.id===offer.catalogId)?.name??offer.catalogId,value(offer.price)??null);
  }
  for(const [index,title]of recorded.ignoredOtherOffers.entries()){let id='unrepresented:'+index;while(listed.has(id))id+=':saved';preserve(id,title,null);}
 }
 output.options=[hold,...assessed.map(a=>a.option),...packs,reroll,...others];
 const cardSlots=voucherShopSlots(value(state.observed.outOfScope)?.vouchers??[]);
 if(shop.jokers.length+(shop.others?.length??0)>cardSlots){
  output.limitations.push('Las ofertas transcritas superan los espacios de tienda respaldados por los vales registrados.');
  for(const evaluated of assessed.filter(a=>a.option.kind==='joker')){
   evaluated.option.coverage='limited';
   evaluated.option.limitations.push('H2 valida la oferta aislada; no certifica esta tienda ampliada ni sus modificadores.');
  }
 }
 const eligible=assessed.filter(a=>a.eligible).map(a=>a.option),uncertain=assessed.filter(a=>a.uncertain).map(a=>a.option);
 const comparisons=comparePreparedOffers(state,shop,eligible);output.comparisons=comparisons;
 const superseded=new Set(comparisons.map(c=>c.otherId)),candidates=eligible.filter(o=>!superseded.has(o.id));
 for(const comparison of comparisons)for(const id of [comparison.preferredId,comparison.otherId]){const option=output.options.find(o=>o.id===id);if(option)finding(option,comparison.ruleId,comparison.message,{...comparison.values,unit:'additive-mult-and-dollars-separate'});}
 const unscored=others.filter(o=>o.affordability!=='unaffordable');
 const tradeoffs=assessed.filter(a=>a.eligible&&a.tradeoff).map(a=>a.option);
 const noVisibleOffers=shop.jokers.length+shop.vouchers.length+shop.packs.length+(shop.others?.length??0)===0;
 if(noVisibleOffers&&state.observed.shop.status==='unknown'){
  output.recommendation={status:'abstain',title:'Añade las ofertas visibles',offerIds:[],reasons:['La tienda actual es desconocida; no equivale a una tienda vacía. Registra los artículos visibles y sus efectos para calcular los precios y comparar.']};
 }else if(unscored.length&&!candidates.length){
  output.recommendation={status:'abstain',title:'Falta valorar las otras cartas visibles',offerIds:[...candidates,...unscored].map(o=>o.id),reasons:['Hay ofertas manuales sin efecto evaluado que pueden cambiar la elección. Registra su identidad y objetivos antes de preferir una compra.']};
 }else if(tradeoffs.length){
  output.recommendation={status:'tie',title:'Compara el beneficio con lo que conservas',offerIds:['hold',...candidates.map(o=>o.id)],reasons:['Hay un intercambio entre efecto, dinero y beneficios conservados. El índice editorial no decide si compensa: conservar y las compras indicadas quedan como alternativas condicionadas.',...tradeoffs.flatMap(o=>o.reasons)]};
 }else if(candidates.length>1){
  output.recommendation={status:'tie',title:'Hay varias compras condicionadas',offerIds:candidates.map(o=>o.id),reasons:['Estas ofertas atienden necesidades conocidas; no hay una escala común para decidir entre sus efectos y costes. Elige según la condición que puedas usar y el saldo que quieras conservar.']};
 }else if(candidates.length===1){
  const candidate=candidates[0]!;output.recommendation={status:'conditional',title:`Considera ${candidate.title}`,offerIds:[candidate.id],reasons: [candidate.kind==='joker'?'Efecto preparado o relación apoyada por el estado actual. Es una compra condicional, no una garantía de mejora total ni de supervivencia.':'Aporta un recurso persistente pertinente al estado registrado.',...candidate.reasons]};
  if(candidate.fit?.purchase.status==='unknown')output.recommendation.reasons.push('La recomendación depende de comprobar la transacción real: H2 conserva su estado desconocido.');
 }else if(uncertain.length){
  output.recommendation={status:'abstain',title:'Faltan datos para decidir una compra',offerIds:uncertain.map(o=>o.id),reasons:['No se convierte dinero, capacidad, material, contador o transacción desconocidos en una mejora. Conserva los límites de cada oferta y completa esos datos.']};
 }else{
  output.recommendation={status:'conditional',title:'Ahorra mientras no haya una mejora conocida',offerIds:['hold'],reasons:['Los datos actuales no justifican preferir una compra compatible. Ahorrar conserva saldo y opciones; no prueba que las ofertas sean inútiles en otros escenarios.',...(packs.length?['El contenido de los sobres sigue desconocido; abrirlos depende de un objetivo concreto.']:[]),'Renovar tiene coste conocido o pendiente y stock futuro desconocido; no promete una oferta mejor.']};
 }
 if(!requireObserved&&(!noVisibleOffers||sameShop)){
  output.recommendation=guideShopPlan(state,options.shopPlan,assessed,candidates,unscored,reroll,output.recommendation);
 }
 const unmodeledVouchers=assessed.filter(a=>a.option.kind==='voucher'&&a.option.coverage!=='modeled'&&a.option.affordability!=='unaffordable'&&!supportsVoucher(shop.vouchers.find(v=>v.offerId===a.option.id)?.catalogId??'')).map(a=>a.option);
 const pendingIds=[...new Set([...uncertain,...unscored,...packs.filter(o=>o.affordability!=='unaffordable'),...unmodeledVouchers].map(o=>o.id))];
 output.recommendation.scope=pendingIds.length?'evaluated-options':'observed-options';output.recommendation.pendingOfferIds=pendingIds;
 if(pendingIds.length&&output.recommendation.status!=='abstain'){
  output.recommendation.title='Entre lo evaluado: '+output.recommendation.title;
  output.recommendation.reasons.unshift('Comparación parcial: las ofertas pendientes pueden cambiar la elección. La preferencia solo abarca las opciones compatibles evaluadas.');
 }
 const rec=output.recommendation;
 const preferred=rec.status==='conditional'&&rec.offerIds.length===1?candidates.find(o=>o.kind==='joker'&&o.id===rec.offerIds[0]):undefined;
 if(preferred&&!uncertain.some(o=>o.kind==='joker')){
  const partial=pendingIds.length>0||output.options.some(o=>['voucher','pack','other'].includes(o.kind)&&o.affordability!=='unaffordable');
  const evidence=comparisons.filter(item=>item.preferredId===preferred.id).map(item=>item.message).join(' ')||
   rec.planReason||preferred.fit?.signals.find(s=>s.id==='preparation')?.text;
  if(evidence)rec.preferredJoker={offerId:preferred.id,partial,reason:evidence+(partial?' Otras ofertas podrían cambiar qué conviene hacer.':'')};
 }
 if(output.recommendation.offerIds.length===1&&output.recommendation.offerIds[0]==='hold')for(const option of assessed.map(a=>a.option)){
  const investment=option.findings?.find(f=>f.ruleId===QUICK_SHOP_POLICY.rules.futureInvestment);if(investment)output.recommendation.reasons.unshift(option.title+': '+investment.message);
 }
 if(uncertain.length&&output.recommendation.status!=='abstain')output.recommendation.reasons.push('Otras ofertas tienen datos pendientes y podrían cambiar la elección: '+uncertain.map(o=>o.title).join(', ')+'.');
 if(state.observed.deck.status==='unknown')output.limitations.push('H1 admite el mazo íntegro observado o un dato desconocido; aún no representa un resumen parcial de cantidades e intersecciones. No se fabrican cartas para completarlo.');
 for(const other of assessed.filter(a=>!a.eligible&&!a.uncertain&&a.option.fit?.readiness==='unavailable')){
  const cheaper=candidates.find(c=>c.price!==null&&other.option.price!==null&&c.price<other.option.price);
  if(cheaper)output.recommendation.reasons.push(`${other.option.title} cuesta $${other.option.price} frente a $${cheaper.price} de ${cheaper.title} y carece de preparación actual: ${other.option.fit!.signals.find(s=>s.id==='preparation')?.text??'condición no respaldada'}. No se presume una transformación futura del mazo.`);
 }
 output.recommendation.reasons.push('Sin planes explícitos, la capacidad de superar la ciega permanece sin evaluar. No se predicen manos ni consistencia a partir de una carta favorable.');
 if(packs.some(o=>o.affordability!=='unaffordable')||reroll.affordability!=='unaffordable')output.recommendation.reasons.push('Sobres y renovación permanecen alternativas condicionadas con contenido desconocido; no se demuestra una elección óptima.');
 return output;
}

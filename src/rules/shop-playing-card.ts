import {generationCardsAdded} from './generation-jokers.js';
import {deckCards,fail,need,run,safe,stateInput,valueFact} from './core.js';
import type {EngineOptions,EngineResult} from './core.js';
import {bankBalance,creditLimit} from './economic-jokers.js';
import {validateCurrentState} from '../state/validation.js';
import type {GameStateV02} from '../state/model.js';
import {checkJsonValue} from '../state/schema.js';
import {shopPlayingCardActionSchema} from '../state/shop-consumable-contract.js';
import type {ShopPlayingCardAction} from '../state/shop-consumable-contract.js';
import {quoteShopPrice} from './shop-pricing.js';
import type {Mutation} from './shop.js';

// Steam 1.0.1o: create_card_for_shop offers Base/Enhanced via Magic Trick,
// while Illusion permits enhancements and the three positive editions.
export function applyShopPlayingCard(input:unknown,action:ShopPlayingCardAction,mutation:Mutation,options:EngineOptions={}):EngineResult<{state:GameStateV02;limitations:string[]}>{
 return run(['shop.actions','shop.prices'],options,(trace,use)=>{
  const errors=checkJsonValue(action);
  if(!errors.length)shopPlayingCardActionSchema.check(action,'$action',errors);
  if(errors.length){const error=errors[0]!;fail(error.path,error.code,error.message);}
  const state=stateInput(input,use);
  if(state.schemaVersion!=='0.2')fail('$.schemaVersion','unsupported_schema','La compra de naipes requiere el formato 0.2.');
  if(state.revision!==mutation.expectedRevision)fail('$.revision','stale_revision','La partida cambió; vuelve a abrir la oferta.');
  const vouchers=need(state.observed.outOfScope,'$.observed.outOfScope').vouchers;
  if(!vouchers.includes('v_magic_trick'))fail('$action.offerId','missing_prerequisite','Adquiere Truco de magia antes de comprar naipes en la tienda.');
  const shop=need(state.observed.shop,'$.observed.shop'),index=shop.cardOffers.findIndex(offer=>offer.offerId===action.offerId);
  const offer=shop.cardOffers[index];
  if(!offer?.card)fail('$action.offerId','missing_offer','La oferta ya no identifica un naipe observado.');
  const card=structuredClone(offer.card);
  if(card.seal!=='none'||card.extraChips!==0||card.debuff)
   fail('$action.offerId','unsupported_modifier','La tienda de esta versión no genera naipes con sellos, fichas añadidas ni efectos de ciega.');
  if(!vouchers.includes('v_illusion')&&(card.enhancement!=='none'||card.edition!=='base'))
   fail('$action.offerId','missing_prerequisite','Adquiere Ilusión antes de comprar naipes mejorados o con edición.');
  if(need(offer.edition,'$.observed.shop.edition')!==card.edition||need(offer.stickers,'$.observed.shop.stickers').length)
   fail('$action.offerId','unsupported_modifier','La edición registrada no coincide con el naipe o incluye pegatinas.');
  const price=need(offer.price,'$.observed.shop.price');
  const quote=quoteShopPrice(state,{kind:'playing_card',catalogId:offer.catalogId,edition:card.edition,couponed:offer.couponed??false});
  if(price!==need(quote.price,'$.expected.price'))fail('$action.offerId','unsupported_price','El precio observado del naipe no coincide con el precio calculado.');
  const before=bankBalance(need(state.observed.money,'$.observed.money')),after=bankBalance(before-price);
  if(price>0&&after<0&&after< -creditLimit(state))fail('$action.offerId','insufficient_money','El saldo y el crédito no cubren el precio del naipe.');
  if(price>0&&after<0)use('jokers.economy');
  const cards=deckCards(state);
  if(cards.some(existing=>existing.instanceId===card.instanceId))fail('$action.offerId','duplicate_id','El naipe comprado requiere un ID nuevo en el mazo.');
  state.observed.deck=valueFact({cards:[...cards,card]});
  deckCards(state);
  generationCardsAdded(state,[card],trace,use);
  state.observed.money=valueFact(after);
  shop.cardOffers.splice(index,1);
  state.revision=safe(state.revision+1,'$.revision');
  state.updatedAt=mutation.updatedAt;
  const validated=validateCurrentState(state);
  if(!validated.ok){const error=validated.errors[0]!;fail(error.path,error.code,error.message);}
  trace.push({ruleId:'shop.actions',label:'Naipe comprado y añadido al mazo',values:{offerId:offer.offerId,cardId:card.instanceId,before,spent:price,after}});
  return {state:validated.value,limitations:['Compra de naipe observado según las reglas de la tienda de Steam 1.0.1o-FULL.']};
 });
}

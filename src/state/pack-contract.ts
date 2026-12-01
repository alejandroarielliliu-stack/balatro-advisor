import {RANKS} from '../catalog/initial.js';
import {effectChoiceSchema} from './effect-choices.js';
import {cardSchema,jokerSchema} from './legacy-model.js';
import {array,boolean,enumeration,fact,integer,object,text,union} from './schema.js';
import type {Infer} from './schema.js';

/** Recorded pack facts. Prices, contents and outcomes are never generated here. */
export const packOfferSchema=object({offerId:text(),catalogId:text(),price:fact(integer(0))},{couponed:boolean});
export type PackOffer=Infer<typeof packOfferSchema>;
export const UNRESOLVED_STANDARD_STONE='standard_stone_unknown';
const observedStone=object({edition:text(),seal:text()},{rank:enumeration(...RANKS),suit:enumeration('S','H','D','C')});
export const packEntrySchema=union(
 object({entryId:text(),kind:enumeration('joker'),joker:jokerSchema}),
 union(
  object({entryId:text(),kind:enumeration('playing_card'),card:cardSchema}),
  union(
   object({entryId:text(),kind:enumeration('planet'),catalogId:text()}),
   union(
    object({entryId:text(),kind:enumeration('tarot'),catalogId:text()}),
    union(
     object({entryId:text(),kind:enumeration('spectral'),catalogId:text()}),
     object({entryId:text(),kind:enumeration('unsupported'),catalogId:text()},{stone:observedStone}),
    ),
   ),
  )
 )
);
export type PackEntry=Infer<typeof packEntrySchema>;
export const packContextSchema=object({
 offerId:text(),shopId:text(),catalogId:text(),paid:integer(0),remainingChoices:integer(0),
 contents:fact(array(packEntrySchema,100)),selectedEntryIds:array(text(),100),
 shopOrigin:fact(object({ante:integer(1),kind:enumeration('small','big','boss')}))
},{heldCardIds:fact(array(text(),100)),queuedPackCatalogIds:array(text(),100)});
export type PackContext=Infer<typeof packContextSchema>;
const choiceFields={choices:array(effectChoiceSchema,2000)};
export const packActionSchema=union(
 union(object({type:enumeration('buy_pack'),offerId:text()},choiceFields),object({type:enumeration('observe_pack'),contents:array(packEntrySchema,100)})),
 union(union(object({type:enumeration('observe_pack_hand'),cardIds:array(text(),100)}),object({type:enumeration('choose_pack_item'),entryId:text()},{targetCardIds:array(text(),100)})),union(object({type:enumeration('skip_open_pack')},choiceFields),object({type:enumeration('sell_pack_joker'),instanceId:text()},choiceFields)))
);
export type PackAction=Infer<typeof packActionSchema>;

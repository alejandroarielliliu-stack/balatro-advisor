import {enumeration, object, text, union} from './schema.js';
import type {Infer} from './schema.js';

export const shopConsumableActionSchema = union(
  object({type: enumeration('buy_consumable'), offerId: text()}),
  object({type: enumeration('buy_use_consumable'), offerId: text()}),
);
export type ShopConsumableAction = Infer<typeof shopConsumableActionSchema>;
export const shopPlayingCardActionSchema=object({type:enumeration('buy_playing_card'),offerId:text()});
export type ShopPlayingCardAction=Infer<typeof shopPlayingCardActionSchema>;

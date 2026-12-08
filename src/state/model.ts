import {packContextSchema,packOfferSchema} from './pack-contract.js';
import type {PackOffer} from './pack-contract.js';
import { gameStateSchema as legacyGameStateSchema } from './legacy-model.js';
import type { GameState as LegacyGameState } from './legacy-model.js';
import {cardSchema} from './legacy-model.js';
import { array, boolean, enumeration, fact, integer, isObject, issue, object, record, text, union } from './schema.js';
import type { Infer, Schema, Fact } from './schema.js';
import {HAND_BASES} from '../catalog/initial.js';
import type {HandId} from '../catalog/initial.js';

export type { Fact, Issue, Result } from './schema.js';
export type { JokerInstance, Probe } from './legacy-model.js';
export { cardSchema, jokerSchema, consumableSchema, createDraft } from './legacy-model.js';

/** 0.1 stays readable and is never promoted implicitly by validation or loading. */
export type GameStateV01 = LegacyGameState;
export type GameStateLegacy = GameStateV01;

const count = integer(0);
const blindRef = object({ ante: integer(1), kind: enumeration('small', 'big', 'boss') });
const skipTagTotalsSchema=object({handsPlayed:fact(count),unusedDiscards:fact(count)});
/** Visible skip rewards, keyed by their actual blind; observing one grants nothing. */
export const orbitalHandSchema=fact(enumeration(...Object.keys(HAND_BASES) as HandId[]));
export const blindTagObservationSchema=object({ante:integer(1,8),kind:enumeration('small','big'),tag:fact(text())},{orbitalHand:orbitalHandSchema});
export type BlindTagObservation=Infer<typeof blindTagObservationSchema>;

/** These are recorded facts, not a rule engine, prediction or automatic transition. */
export const phaseDataSchemas = {
  unknown: object({ reason: text(1000) }),
  blind_select: object({ skipTag: fact(text()) }),
  in_round: object({
    blind: fact(blindRef), handsRemaining: fact(count), discardsRemaining: fact(count),
    score: fact(count), heldCardIds: fact(array(text(), 100))
  }),
  cashout: object({ blind: fact(blindRef), amount: fact(integer()) },{handsPlayed:count,discardsRemaining:count}),
  shop: object({ origin: fact(blindRef) }),
  open_pack: object({ packId: fact(text()), returnTo: enumeration('blind_select', 'shop') },{context:packContextSchema}),
  finished: object({ outcome: enumeration('won', 'lost', 'stopped'), reason: fact(text(1000)) })
};

export type RunPhase = keyof typeof phaseDataSchemas;
export type PhaseData = { [P in RunPhase]: Infer<(typeof phaseDataSchemas)[P]> };
type PhaseState = { [P in RunPhase]: { phase: P; phaseData: PhaseData[P] } }[RunPhase];
export const voucherOfferSchema=object({offerId:text(),catalogId:text(),price:fact(integer(0))});
export type VoucherOffer=Infer<typeof voucherOfferSchema>;
/** Unbought Ante voucher observed in a shop, carried across non-boss shops of the same Ante. */
export const anteVoucherSchema=object({ante:integer(1,8),catalogId:text(),price:fact(integer(0))});
export type AnteVoucherObservation=Infer<typeof anteVoucherSchema>;
type LegacyShop=Extract<GameStateV01['observed']['shop'],{status:'known'}>['value'];
export const offerCountersSchema=record(fact(integer()));
export type CurrentShopOffer=LegacyShop['cardOffers'][number] & {counters?:Record<string,Fact<number>>;couponed?:boolean;card?:Infer<typeof cardSchema>};
export type CurrentShop=Omit<LegacyShop,'cardOffers'> & {
  cardOffers:CurrentShopOffer[];voucherOffers?:VoucherOffer[];packOffers?:PackOffer[];pricingTags?:string[];
  /** This shop's remaining rarity price effects are already spent from the run queue. */
  rarityTagsSpentOnEntry?:boolean;
};
export type GameStateV02 = Omit<GameStateV01, 'schemaVersion' | 'phase' | 'observed'> & {
  schemaVersion: '0.2';
  /** Manually supplied reference only; never an RNG input or inferred game data. */
  seed?: string;
  /** Optional for existing saves. Separate from the current phase's skipTag. */
  blindTags?: BlindTagObservation[];
  /** Whole-run stats for monetary skip rewards. Missing in older saves. */
  skipTagTotals?:Infer<typeof skipTagTotalsSchema>;
  /** Unbought Ante voucher remembered between shops until bought or a Boss Blind is cleared. */
  anteVoucher?:AnteVoucherObservation;
  observed:Omit<GameStateV01['observed'],'shop'> & {shop:Fact<CurrentShop>};
} & PhaseState;
export type GameState = GameStateV01 | GameStateV02;

const phase = enumeration('unknown', 'blind_select', 'in_round', 'cashout', 'shop', 'open_pack', 'finished');

/** Project only declared 0.2 extensions for the frozen legacy structural checks. */
export function legacyShape(value:Record<string,unknown>):Record<string,unknown>{
 const base={...value,schemaVersion:'0.1',phase:value.phase==='shop'?'shop':'draft'};
 delete (base as Record<string,unknown>).phaseData;
  delete (base as Record<string,unknown>).seed;
  delete (base as Record<string,unknown>).blindTags;
  delete (base as Record<string,unknown>).skipTagTotals;
  delete (base as Record<string,unknown>).anteVoucher;
 if(isObject(value.observed)&&isObject(value.observed.shop)&&value.observed.shop.status==='known'&&isObject(value.observed.shop.value)){
  const shop={...value.observed.shop.value};delete shop.voucherOffers;delete shop.packOffers;delete shop.pricingTags;delete shop.rarityTagsSpentOnEntry;
  if(Array.isArray(shop.cardOffers))shop.cardOffers=shop.cardOffers.map(offer=>{
   if(!isObject(offer))return offer;
   const copied={...offer};delete copied.counters;delete copied.couponed;delete copied.card;return copied;
  });
  Object.assign(base,{observed:{...value.observed,shop:{...value.observed.shop,value:shop}}});
 }
 return base;
}
/** Reuse the frozen base instead of allowing 0.2 additions to change the 0.1 contract. */
export const currentGameStateSchema: Schema<GameStateV02> = {
  check(value, path, errors) {
    if (!isObject(value)) return issue(errors, path, 'object', 'Se requiere un objeto.');
    let valid = enumeration('0.2').check(value.schemaVersion, `${path}.schemaVersion`, errors);
    if (Object.hasOwn(value,'seed') && !text(64).check(value.seed, `${path}.seed`, errors)) valid = false;
    if(Object.hasOwn(value,'skipTagTotals')&&!skipTagTotalsSchema.check(value.skipTagTotals,`${path}.skipTagTotals`,errors))valid=false;
    if(Object.hasOwn(value,'anteVoucher')&&!anteVoucherSchema.check(value.anteVoucher,`${path}.anteVoucher`,errors))valid=false;
    if(Object.hasOwn(value,'blindTags')){
      if(!array(blindTagObservationSchema,48).check(value.blindTags,`${path}.blindTags`,errors))valid=false;
      else{
        const seen=new Set<string>();
        for(const [index,entry]of (value.blindTags as BlindTagObservation[]).entries()){
          const key=`${entry.ante}:${entry.kind}`;
          if(seen.has(key)){issue(errors,`${path}.blindTags[${index}]`,'duplicate_blind','No repitas la etiqueta observada de una misma ciega.');valid=false;}
          if(entry.orbitalHand&&(entry.tag.status!=='known'||entry.tag.value!=='tag_orbital')){
            issue(errors,`${path}.blindTags[${index}].orbitalHand`,'invalid_orbital_target','Solo la etiqueta orbital tiene una mano objetivo.');valid=false;
          }
          seen.add(key);
        }
      }
    }
    if (!phase.check(value.phase, `${path}.phase`, errors)) valid = false;
    else {
      const phaseName = value.phase as RunPhase;
      if (!Object.hasOwn(value, 'phaseData')) {
        issue(errors, `${path}.phaseData`, 'required', 'La versión 0.2 requiere los datos propios de la fase.');
        valid = false;
      } else if (!phaseDataSchemas[phaseName].check(value.phaseData, `${path}.phaseData`, errors)) valid = false;
    }
    if(isObject(value.observed)&&isObject(value.observed.shop)&&value.observed.shop.status==='known'&&isObject(value.observed.shop.value)&&Object.hasOwn(value.observed.shop.value,'voucherOffers')){
      if(!array(voucherOfferSchema,100).check(value.observed.shop.value.voucherOffers,`${path}.observed.shop.value.voucherOffers`,errors))valid=false;
    }
    if(isObject(value.observed)&&isObject(value.observed.shop)&&value.observed.shop.status==='known'&&isObject(value.observed.shop.value)&&Object.hasOwn(value.observed.shop.value,'packOffers')){
      if(!array(packOfferSchema,100).check(value.observed.shop.value.packOffers,`${path}.observed.shop.value.packOffers`,errors))valid=false;
    }
    if(isObject(value.observed)&&isObject(value.observed.shop)&&value.observed.shop.status==='known'&&isObject(value.observed.shop.value)&&Array.isArray(value.observed.shop.value.cardOffers)){
      for(const [index,offer]of value.observed.shop.value.cardOffers.entries()){
        if(isObject(offer)&&Object.hasOwn(offer,'counters')&&!offerCountersSchema.check(offer.counters,`${path}.observed.shop.value.cardOffers[${index}].counters`,errors))valid=false;
        if(isObject(offer)&&Object.hasOwn(offer,'couponed')&&!boolean.check(offer.couponed,`${path}.observed.shop.value.cardOffers[${index}].couponed`,errors))valid=false;
        if(isObject(offer)&&Object.hasOwn(offer,'card')){
          const offerPath=`${path}.observed.shop.value.cardOffers[${index}]`;
          if(!cardSchema.check(offer.card,offerPath+'.card',errors))valid=false;
          if(offer.kind!=='unsupported'||offer.catalogId!=='playing_card'){
            issue(errors,offerPath,'invalid_offer','Los datos de un naipe requieren una oferta de naipe.');valid=false;
          }
        }
      }
    }
    if(isObject(value.observed)&&isObject(value.observed.shop)&&value.observed.shop.status==='known'&&isObject(value.observed.shop.value)&&Object.hasOwn(value.observed.shop.value,'pricingTags')&&!array(text(),100).check(value.observed.shop.value.pricingTags,`${path}.observed.shop.value.pricingTags`,errors))valid=false;
    if(isObject(value.observed)&&isObject(value.observed.shop)&&value.observed.shop.status==='known'&&isObject(value.observed.shop.value)&&Object.hasOwn(value.observed.shop.value,'rarityTagsSpentOnEntry')&&!boolean.check(value.observed.shop.value.rarityTagsSpentOnEntry,`${path}.observed.shop.value.rarityTagsSpentOnEntry`,errors))valid=false;
    const base=legacyShape(value);
    if (!legacyGameStateSchema.check(base, path, errors)) valid = false;
    return valid;
  }
};

export const gameStateSchema: Schema<GameState> = union(legacyGameStateSchema, currentGameStateSchema);

/** A new unknown cycle has no implicit deck, phase, resource values or observations. */
export function createUnknownState(runId: string, updatedAt: string): GameStateV02 {
  const unknown = () => ({ status: 'unknown', reason: 'Todavía no registrado.' } as const);
  return {
    schemaVersion: '0.2', rulesetId: 'unselected', runId, revision: 0, updatedAt,
    phase: 'unknown', phaseData: { reason: 'Todavía no se ha registrado la fase de la partida.' },
    observed: {
      gameVersion: unknown(), gamePlatform: unknown(), deckId: unknown(), stakeId: unknown(), modsPresent: unknown(),
      money: unknown(), lastCleared: unknown(), nextBlind: unknown(), visibleBoss: unknown(),
      resources: { handsPerRound: unknown(), discardsPerRound: unknown(), handSize: unknown(), jokerSlots: unknown() },
      deck: unknown(), handBases: unknown(), jokers: unknown(), shop: unknown(), outOfScope: unknown()
    },
    assumptions: { probes: [], roundPlans: [], horizonRounds: 1,
      cashflow: { assumeRoundWon: false, handsUsedByRound: [], noSpendingBetweenRounds: false, noMoneyChangesDuringRound: false } }
  };
}

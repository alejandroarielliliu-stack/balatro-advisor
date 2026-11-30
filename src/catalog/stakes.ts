const PRESCALING = [300, 800, 2000, 5000, 11000, 20000, 35000, 50000] as const;
const ELEVATED = [300, 900, 2600, 8000, 20000, 36000, 60000, 100000] as const;
const HIGH = [300, 1000, 3200, 9000, 25000, 60000, 110000, 200000] as const;

/** Base game 1.0.1o-FULL: game.lua (stakes) and misc_functions.lua (blind bases). */
export const STAKE_PROFILES = {
  white: {name:'Blanca', effect:'Dificultad base.'},
  red: {name:'Roja', effect:'La ciega pequeña no da premio base.'},
  green: {name:'Verde', effect:'Las ciegas escalan más rápido.'},
  black: {name:'Negra', effect:'Pueden aparecer comodines Eternos.'},
  blue: {name:'Azul', effect:'Un descarte inicial menos.'},
  purple: {name:'Morada', effect:'Las ciegas vuelven a escalar más rápido.'},
  orange: {name:'Naranja', effect:'Pueden aparecer comodines Perecederos.'},
  gold: {name:'Dorada', effect:'Pueden aparecer comodines de Alquiler.'},
} as const;
export type StakeId = keyof typeof STAKE_PROFILES;
export const STAKE_IDS = Object.freeze(Object.keys(STAKE_PROFILES) as StakeId[]);
export const PERISHABLE_ROUNDS = 5;
export const RENTAL_ROUND_COST = 3;

/** Effects accumulate by stake. The higher scaling table replaces the lower one. */
export function stakeDefinition(id:string) {
  if (!Object.hasOwn(STAKE_PROFILES,id)) return undefined;
  const stakeId = id as StakeId;
  const level = STAKE_IDS.indexOf(stakeId) + 1;
  return {
    ...STAKE_PROFILES[stakeId],
    level,
    blindBases: level >= 6 ? HIGH : level >= 3 ? ELEVATED : PRESCALING,
    smallBlindReward: level >= 2 ? 0 : 3,
    discardModifier: level >= 5 ? -1 : 0,
    eternal: level >= 4,
    perishable: level >= 7,
    rental: level >= 8,
  };
}

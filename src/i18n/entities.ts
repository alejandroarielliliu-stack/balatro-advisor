import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {BOSS_CATALOG} from '../catalog/bosses.js';
import {DECK_PROFILES} from '../catalog/decks.js';
import type {HandId} from '../catalog/initial.js';
import {STAKE_PROFILES} from '../catalog/stakes.js';
import {TAGS} from '../catalog/tags.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {getLocale, t} from './index.js';
import type {Locale} from './index.js';

const DECK_EN: Readonly<Record<string, {name: string; effect: string}>> = {
 blue: {name: 'Blue Deck', effect: '+1 hand every round.'},
 red: {name: 'Red Deck', effect: '+1 discard every round.'},
 yellow: {name: 'Yellow Deck', effect: 'Start with extra $10.'},
 green: {name: 'Green Deck', effect: 'Earn no Interest. $2 per remaining Hand and $1 per remaining Discard.'},
 black: {name: 'Black Deck', effect: '+1 Joker slot; −1 hand every round.'},
 magic: {name: 'Magic Deck', effect: 'Start run with Crystal Ball voucher and 2 copies of The Fool.'},
 nebula: {name: 'Nebula Deck', effect: 'Start run with Telescope voucher; −1 consumable slot.'},
 ghost: {name: 'Ghost Deck', effect: 'Spectral cards may appear in the shop; start with a Hex card.'},
 abandoned: {name: 'Abandoned Deck', effect: 'Start run with no Face Cards in your deck (40 cards).'},
 checkered: {name: 'Checkered Deck', effect: 'Start run with 26 Spades and 26 Hearts in deck.'},
 zodiac: {name: 'Zodiac Deck', effect: 'Start run with Tarot Merchant, Planet Merchant, and Overstock.'},
 painted: {name: 'Painted Deck', effect: '+2 hand size; −1 Joker slot.'},
 anaglyph: {name: 'Anaglyph Deck', effect: 'After defeating each Boss Blind, gain a Double Tag.'},
 plasma: {name: 'Plasma Deck', effect: 'Balance Chips and Mult when calculating score; 2× base Blind size.'},
 erratic: {name: 'Erratic Deck', effect: 'All Ranks and Suits in deck are randomized.'},
};

const STAKE_EN: Readonly<Record<string, {name: string; effect: string}>> = {
 white: {name: 'White', effect: 'Base Difficulty.'},
 red: {name: 'Red', effect: 'Small Blind gives no reward money.'},
 green: {name: 'Green', effect: 'Required score scales faster for each Ante.'},
 black: {name: 'Black', effect: 'Shop can have Eternal Jokers.'},
 blue: {name: 'Blue', effect: '−1 Discard.'},
 purple: {name: 'Purple', effect: 'Required score scales faster for each Ante.'},
 orange: {name: 'Orange', effect: 'Shop can have Perishable Jokers.'},
 gold: {name: 'Gold', effect: 'Shop can have Rental Jokers.'},
};

const BOSS_SHORT_EN: Readonly<Record<string, string>> = {
 the_hook: 'Discards 2 random cards per hand.',
 the_ox: 'Target hand sets money to $0.',
 the_house: 'First hand drawn face down.',
 the_wall: 'Extra large blind (4×).',
 the_wheel: '1 in 7 cards drawn face down.',
 the_arm: 'Decrease level of played hand.',
 the_club: 'All Club cards are debuffed.',
 the_fish: 'Cards drawn face down after play.',
 the_psychic: 'Must play 5 cards.',
 the_goad: 'All Spade cards are debuffed.',
 the_water: 'Start with 0 discards.',
 the_window: 'All Diamond cards are debuffed.',
 the_manacle: '−1 hand size.',
 the_eye: 'No repeat hand types.',
 the_mouth: 'Play only 1 hand type.',
 the_plant: 'All face cards are debuffed.',
 the_serpent: 'Always draw 3 cards.',
 the_pillar: 'Cards played this Ante debuffed.',
 the_needle: 'Play only 1 hand.',
 the_head: 'All Heart cards are debuffed.',
 the_tooth: 'Lose $1 per card played.',
 the_flint: 'Base Chips and Mult are halved.',
 the_mark: 'Face cards drawn face down.',
 amber_acorn: 'Flips and shuffles all Jokers.',
 verdant_leaf: 'Debuffs cards until 1 Joker sold.',
 violet_vessel: 'Very large blind (6×).',
 crimson_heart: 'Disables 1 random Joker per hand.',
 cerulean_bell: 'Forces 1 card always selected.',
};

const BOSS_DESC_EN: Readonly<Record<string, string>> = {
 the_hook: 'Discards 2 random cards held in hand after each hand played.',
 the_ox: 'Playing the most played hand sets money to $0 (must be observed explicitly).',
 the_house: 'First hand is drawn face down.',
 the_wall: 'Extra large blind (4× base chips).',
 the_wheel: '1 in 7 cards get drawn face down (scales with probability modifiers).',
 the_arm: 'Decrease level of played poker hand (never below level 1).',
 the_club: 'All Club cards are debuffed.',
 the_fish: 'Cards drawn face down after each hand played.',
 the_psychic: 'Must play 5 cards.',
 the_goad: 'All Spade cards are debuffed.',
 the_water: 'Start with 0 discards.',
 the_window: 'All Diamond cards are debuffed.',
 the_manacle: '−1 Hand Size.',
 the_eye: 'No repeat hand types this round.',
 the_mouth: 'Play only 1 hand type this round.',
 the_plant: 'All face cards are debuffed.',
 the_serpent: 'After Play or Discard, always draw 3 cards.',
 the_pillar: 'Cards played previously this Ante are debuffed.',
 the_needle: 'Play only 1 hand.',
 the_head: 'All Heart cards are debuffed.',
 the_tooth: 'Lose $1 per card played.',
 the_flint: 'Base Chips and Mult are halved.',
 the_mark: 'All face cards are drawn face down.',
 amber_acorn: 'Flips and shuffles all Joker cards.',
 verdant_leaf: 'All cards debuffed until 1 Joker is sold.',
 violet_vessel: 'Very large blind (6× base chips).',
 crimson_heart: 'One random Joker disabled every hand.',
 cerulean_bell: 'Forces 1 card to always be selected.',
};

const TAG_NAMES_EN: Readonly<Record<string, string>> = {
 tag_uncommon: 'Uncommon Tag',
 tag_rare: 'Rare Tag',
 tag_negative: 'Negative Tag',
 tag_foil: 'Foil Tag',
 tag_holo: 'Holographic Tag',
 tag_polychrome: 'Polychrome Tag',
 tag_investment: 'Investment Tag',
 tag_voucher: 'Voucher Tag',
 tag_boss: 'Boss Tag',
 tag_standard: 'Standard Tag',
 tag_charm: 'Charm Tag',
 tag_meteor: 'Meteor Tag',
 tag_buffoon: 'Buffoon Tag',
 tag_handy: 'Handy Tag',
 tag_garbage: 'Garbage Tag',
 tag_ethereal: 'Ethereal Tag',
 tag_coupon: 'Coupon Tag',
 tag_double: 'Double Tag',
 tag_juggle: 'Juggle Tag',
 tag_d_six: 'D6 Tag',
 tag_top_up: 'Top-up Tag',
 tag_skip: 'Speed Tag',
 tag_orbital: 'Orbital Tag',
 tag_economy: 'Economy Tag',
};

const TAG_DESC_EN: Readonly<Record<string, string>> = {
 tag_uncommon: 'Shop has a free Uncommon Joker.',
 tag_rare: 'Shop has a free Rare Joker.',
 tag_negative: 'Next base edition shop Joker is free and becomes Negative.',
 tag_foil: 'Next base edition shop Joker is free and becomes Foil.',
 tag_holo: 'Next base edition shop Joker is free and becomes Holographic.',
 tag_polychrome: 'Next base edition shop Joker is free and becomes Polychrome.',
 tag_investment: 'After defeating the Boss Blind, gain $25.',
 tag_voucher: 'Adds one Voucher to the next shop.',
 tag_boss: 'Rerolls the Boss Blind.',
 tag_standard: 'Gives a free Mega Standard Pack.',
 tag_charm: 'Gives a free Mega Arcana Pack.',
 tag_meteor: 'Gives a free Mega Celestial Pack.',
 tag_buffoon: 'Gives a free Mega Buffoon Pack.',
 tag_handy: 'Gives $1 per played hand this run.',
 tag_garbage: 'Gives $1 per unused discard this run.',
 tag_ethereal: 'Gives a free Spectral Pack.',
 tag_coupon: 'Initial cards and booster packs in next shop are free.',
 tag_double: 'Gives a copy of the next selected Tag (Double Tag excluded).',
 tag_juggle: '+3 hand size next round.',
 tag_d_six: 'Rerolls in next shop start at $0.',
 tag_top_up: 'Create up to 2 Common Jokers (Must have room).',
 tag_skip: 'Gives $5 per skipped Blind this run.',
 tag_orbital: 'Upgrade [poker hand] by 3 levels.',
 tag_economy: 'Doubles your money (Max of $40).',
};

const VOUCHER_DESC_EN: Readonly<Record<string, string>> = {
 v_overstock_norm: '+1 card slot available in shop',
 v_overstock_plus: '+1 card slot available in shop',
 v_clearance_sale: 'All cards and packs in shop are 25% off',
 v_liquidation: 'All cards and packs in shop are 50% off',
 v_hone: 'Foil, Holographic, and Polychrome cards appear 2X more often',
 v_glow_up: 'Foil, Holographic, and Polychrome cards appear 4X more often',
 v_reroll_surplus: 'Rerolls cost $2 less',
 v_reroll_glut: 'Rerolls cost $2 less',
 v_crystal_ball: '+1 consumable slot',
 v_omen_globe: 'Spectral cards may appear in any of the Arcana Packs',
 v_telescope: 'Celestial Packs always contain the Planet card for your most played poker hand',
 v_observatory: 'Planet cards in your consumable area give ×1.5 Mult for their specified poker hand',
 v_grabber: 'Permanently gain +1 hand per round',
 v_nacho_tong: 'Permanently gain +1 hand per round',
 v_wasteful: 'Permanently gain +1 discard each round',
 v_recyclomancy: 'Permanently gain +1 discard each round',
 v_tarot_merchant: 'Tarot cards appear 2X more frequently in the shop',
 v_tarot_tycoon: 'Tarot cards appear 4X more frequently in the shop',
 v_planet_merchant: 'Planet cards appear 2X more frequently in the shop',
 v_planet_tycoon: 'Planet cards appear 4X more frequently in the shop',
 v_seed_money: 'Raise the cap on interest earned in each round to $10',
 v_money_tree: 'Raise the cap on interest earned in each round to $20',
 v_blank: 'Does nothing?',
 v_antimatter: '+1 Joker slot',
 v_magic_trick: 'Playing cards can be purchased from the shop',
 v_illusion: 'Playing cards in shop may have an Enhancement, Edition, and/or a Seal',
 v_hieroglyph: '−1 Ante, −1 hand each round',
 v_petroglyph: '−1 Ante, −1 discard each round',
 v_directors_cut: 'Reroll Boss Blind 1 time per Ante, $10 per roll',
 v_retcon: 'Reroll Boss Blind unlimited times, $10 per roll',
 v_paint_brush: '+1 hand size',
 v_palette: '+1 hand size',
};

const BOOSTER_FAMILY_EN: Readonly<Record<string, string>> = {
 arcana: 'Arcana Pack',
 celestial: 'Celestial Pack',
 standard: 'Standard Pack',
 buffoon: 'Buffoon Pack',
 spectral: 'Spectral Pack',
};

const CONSUMABLE_ES: Readonly<Record<string, string>> = {
 c_fool: 'El Loco', c_magician: 'El Mago', c_high_priestess: 'La Sacerdotisa', c_empress: 'La Emperatriz',
 c_emperor: 'El Emperador', c_hierophant: 'El Hierofante', c_heirophant: 'El Hierofante',
 c_lovers: 'Los Enamorados', c_chariot: 'El Carro', c_justice: 'La Justicia', c_hermit: 'El Ermitaño',
 c_wheel_of_fortune: 'La Rueda de la Fortuna', c_strength: 'La Fuerza', c_hanged_man: 'El Colgado',
 c_death: 'La Muerte', c_temperance: 'La Templanza', c_devil: 'El Diablo', c_tower: 'La Torre',
 c_star: 'La Estrella', c_moon: 'La Luna', c_sun: 'El Sol', c_judgement: 'El Juicio', c_world: 'El Mundo',
 c_mercury: 'Mercurio', c_venus: 'Venus', c_earth: 'Tierra', c_mars: 'Marte', c_jupiter: 'Júpiter',
 c_saturn: 'Saturno', c_uranus: 'Urano', c_neptune: 'Neptuno', c_pluto: 'Plutón',
 c_planet_x: 'Planeta X', c_ceres: 'Ceres', c_eris: 'Eris',
 c_familiar: 'Familiar', c_grim: 'Sombrío', c_incantation: 'Encantamiento', c_talisman: 'Talismán',
 c_aura: 'Aura', c_wraith: 'Espectro', c_sigil: 'Sigilo', c_ouija: 'Ouija', c_ectoplasm: 'Ectoplasma',
 c_immolate: 'Inmolación', c_ankh: 'Anj', c_deja_vu: 'Déjà vu', c_hex: 'Maleficio',
 c_trance: 'Trance', c_medium: 'Médium', c_cryptid: 'Críptido', c_soul: 'El Alma', c_black_hole: 'Agujero Negro',
};

const CONSUMABLE_EN: Readonly<Record<string, string>> = {
 c_fool: 'The Fool', c_magician: 'The Magician', c_high_priestess: 'The High Priestess', c_empress: 'The Empress',
 c_emperor: 'The Emperor', c_hierophant: 'The Hierophant', c_heirophant: 'The Hierophant',
 c_lovers: 'The Lovers', c_chariot: 'The Chariot', c_justice: 'Justice', c_hermit: 'The Hermit',
 c_wheel_of_fortune: 'The Wheel of Fortune', c_strength: 'Strength', c_hanged_man: 'The Hanged Man',
 c_death: 'Death', c_temperance: 'Temperance', c_devil: 'The Devil', c_tower: 'The Tower',
 c_star: 'The Star', c_moon: 'The Moon', c_sun: 'The Sun', c_judgement: 'Judgement', c_world: 'The World',
 c_mercury: 'Mercury', c_venus: 'Venus', c_earth: 'Earth', c_mars: 'Mars', c_jupiter: 'Jupiter',
 c_saturn: 'Saturn', c_uranus: 'Uranus', c_neptune: 'Neptune', c_pluto: 'Pluto',
 c_planet_x: 'Planet X', c_ceres: 'Ceres', c_eris: 'Eris',
 c_familiar: 'Familiar', c_grim: 'Grim', c_incantation: 'Incantation', c_talisman: 'Talisman',
 c_aura: 'Aura', c_wraith: 'Wraith', c_sigil: 'Sigil', c_ouija: 'Ouija', c_ectoplasm: 'Ectoplasm',
 c_immolate: 'Immolate', c_ankh: 'Ankh', c_deja_vu: 'Deja Vu', c_hex: 'Hex',
 c_trance: 'Trance', c_medium: 'Medium', c_cryptid: 'Cryptid', c_soul: 'The Soul', c_black_hole: 'Black Hole',
};

const HAND_ES: Readonly<Record<HandId, string>> = {
 flush_five: 'Cinco de color', flush_house: 'Full de color', five_kind: 'Cinco iguales',
 straight_flush: 'Escalera de color', four_kind: 'Póker', full_house: 'Full',
 flush: 'Color', straight: 'Escalera', three_kind: 'Trío',
 two_pair: 'Doble pareja', pair: 'Pareja', high_card: 'Carta alta',
};
const HAND_SHORT_ES: Readonly<Record<HandId, string>> = {
 ...HAND_ES, straight_flush: 'Escalera color',
};
const HAND_EN: Readonly<Record<HandId, string>> = {
 flush_five: 'Flush Five', flush_house: 'Flush House', five_kind: 'Five of a Kind',
 straight_flush: 'Straight Flush', four_kind: 'Four of a Kind', full_house: 'Full House',
 flush: 'Flush', straight: 'Straight', three_kind: 'Three of a Kind',
 two_pair: 'Two Pair', pair: 'Pair', high_card: 'High Card',
};

const PLANET_ES: Readonly<Record<HandId, string>> = {
 flush_five: 'Eris', flush_house: 'Ceres', five_kind: 'Planeta X', straight_flush: 'Neptuno',
 four_kind: 'Marte', full_house: 'Tierra', flush: 'Júpiter', straight: 'Saturno',
 three_kind: 'Venus', two_pair: 'Urano', pair: 'Mercurio', high_card: 'Plutón',
};
const PLANET_EN: Readonly<Record<HandId, string>> = {
 flush_five: 'Eris', flush_house: 'Ceres', five_kind: 'Planet X', straight_flush: 'Neptune',
 four_kind: 'Mars', full_house: 'Earth', flush: 'Jupiter', straight: 'Saturn',
 three_kind: 'Venus', two_pair: 'Uranus', pair: 'Mercury', high_card: 'Pluto',
};

const RARITY_ES: Readonly<Record<number, string>> = {1: 'Común', 2: 'Inusual', 3: 'Raro', 4: 'Legendario'};
const RARITY_EN: Readonly<Record<number, string>> = {1: 'Common', 2: 'Uncommon', 3: 'Rare', 4: 'Legendary'};

export const deckDisplayName = (id: string, locale: Locale = getLocale()): string => {
 if (locale === 'en' && DECK_EN[id]) return DECK_EN[id]!.name;
 return DECK_PROFILES[id as keyof typeof DECK_PROFILES]?.name ?? t('setup.deckUnknown', undefined, locale);
};

export const deckDisplayEffect = (id: string, locale: Locale = getLocale()): string => {
 if (locale === 'en' && DECK_EN[id]) return DECK_EN[id]!.effect;
 return DECK_PROFILES[id as keyof typeof DECK_PROFILES]?.effect ?? '';
};

export const stakeDisplayName = (id: string, locale: Locale = getLocale()): string => {
 if (locale === 'en' && STAKE_EN[id]) return STAKE_EN[id]!.name;
 return STAKE_PROFILES[id as keyof typeof STAKE_PROFILES]?.name ?? id;
};

export const stakeDisplayEffect = (id: string, locale: Locale = getLocale()): string => {
 if (locale === 'en' && STAKE_EN[id]) return STAKE_EN[id]!.effect;
 return STAKE_PROFILES[id as keyof typeof STAKE_PROFILES]?.effect ?? '';
};

export const bossDisplayName = (id: string, locale: Locale = getLocale()): string => {
 const boss = BOSS_CATALOG.find(b => b.id === id || b.artId === id);
 if (!boss) return id;
 return locale === 'en' ? boss.nameEn : boss.name;
};

export const bossDisplayShort = (id: string, locale: Locale = getLocale()): string => {
 const boss = BOSS_CATALOG.find(b => b.id === id || b.artId === id);
 if (!boss) return '';
 return locale === 'en' ? (BOSS_SHORT_EN[boss.id] ?? boss.shortDescription) : boss.shortDescription;
};

export const bossDisplayDescription = (id: string, locale: Locale = getLocale()): string => {
 const boss = BOSS_CATALOG.find(b => b.id === id || b.artId === id);
 if (!boss) return '';
 return locale === 'en' ? (BOSS_DESC_EN[boss.id] ?? boss.description) : boss.description;
};

export const tagDisplayName = (id: string, locale: Locale = getLocale()): string => {
 if (locale === 'en' && TAG_NAMES_EN[id]) return TAG_NAMES_EN[id]!;
 return TAGS.find(entry => entry.id === id)?.name ?? id;
};

export const tagDisplayDescription = (id: string, fallback = '', locale: Locale = getLocale()): string => {
 if (locale === 'en' && TAG_DESC_EN[id]) return TAG_DESC_EN[id]!;
 return fallback;
};

export const voucherDisplayName = (id: string, locale: Locale = getLocale()): string => {
 const entry = VOUCHER_CATALOG.find(v => v.id === id);
 if (!entry) return id;
 return locale === 'en' ? entry.english : entry.name;
};

export const voucherDisplayDescription = (id: string, locale: Locale = getLocale()): string => {
 const entry = VOUCHER_CATALOG.find(v => v.id === id);
 if (!entry) return '';
 return locale === 'en' ? (VOUCHER_DESC_EN[id] ?? entry.description) : entry.description;
};

export const boosterDisplayName = (idOrFamily: string, size?: string, locale: Locale = getLocale()): string => {
 const pack = size
  ? BOOSTER_CATALOG.find(p => p.family === idOrFamily && p.size === size)
  : BOOSTER_CATALOG.find(p => p.id === idOrFamily);
 if (!pack) return locale === 'en' ? 'Booster Pack' : 'Sobre';
 if (locale === 'es') return pack.name;
 const base = BOOSTER_FAMILY_EN[pack.family] ?? 'Booster Pack';
 return pack.size === 'jumbo' ? `Jumbo ${base}` : pack.size === 'mega' ? `Mega ${base}` : base;
};

export const consumableDisplayName = (id: string, locale: Locale = getLocale()): string => {
 const map = locale === 'en' ? CONSUMABLE_EN : CONSUMABLE_ES;
 return map[id] ?? id;
};

export const handDisplayName = (id: string, locale: Locale = getLocale()): string => {
 const map = locale === 'en' ? HAND_EN : HAND_ES;
 return (map as Readonly<Record<string, string>>)[id] ?? id;
};

export const handShortDisplayName = (id: string, locale: Locale = getLocale()): string => {
 const map = locale === 'en' ? HAND_EN : HAND_SHORT_ES;
 return (map as Readonly<Record<string, string>>)[id] ?? id;
};

export const planetDisplayName = (id: HandId, locale: Locale = getLocale()): string => {
 return (locale === 'en' ? PLANET_EN : PLANET_ES)[id];
};

export const rarityDisplayName = (rarity: number, locale: Locale = getLocale()): string => {
 return (locale === 'en' ? RARITY_EN : RARITY_ES)[rarity] ?? '';
};

export const jokerEnglishName = (id: string): string => {
 return ALL_JOKER_FACTS[id]?.name
  ?? Object.values(ALL_JOKER_FACTS).find(j => j.artId === id)?.name
  ?? id;
};

export const jokerDisplayName = (id: string, localized?: {es?: string; en?: string}, locale: Locale = getLocale()): string => {
 if (localized) {
  const picked = localized[locale];
  if (picked) return picked;
 }
 return jokerEnglishName(id);
};

export const blindKindDisplayName = (kind: 'small' | 'big' | 'boss', locale: Locale = getLocale()): string => {
 return t(`blind.${kind}`, undefined, locale);
};

export const suitDisplayName = (suit: 'S' | 'H' | 'C' | 'D', locale: Locale = getLocale()): string => {
 return t(`deck.suit.${suit}`, undefined, locale);
};

export const editionDisplayName = (edition: string, locale: Locale = getLocale()): string => {
 const key = `deck.edition.${edition}` as const;
 if (['base', 'foil', 'holographic', 'polychrome', 'negative', 'unknown'].includes(edition)) {
  return t(key as Parameters<typeof t>[0], undefined, locale);
 }
 return edition;
};

export const enhancementDisplayName = (enhancement: string, locale: Locale = getLocale()): string => {
 if (['none', 'bonus', 'mult', 'wild', 'glass', 'steel', 'stone', 'gold', 'lucky'].includes(enhancement)) {
  return t(`deck.enhancement.${enhancement}` as Parameters<typeof t>[0], undefined, locale);
 }
 return enhancement;
};

export const enhancementChoiceLabel = (enhancement: string, locale: Locale = getLocale()): string => {
 if (['none', 'bonus', 'mult', 'wild', 'glass', 'steel', 'stone', 'gold', 'lucky'].includes(enhancement)) {
  return t(`deck.enhancementChoice.${enhancement}` as Parameters<typeof t>[0], undefined, locale);
 }
 return enhancement;
};

export const sealDisplayName = (seal: string, locale: Locale = getLocale()): string => {
 if (['none', 'red', 'blue', 'gold', 'purple'].includes(seal)) {
  return t(`deck.seal.${seal}` as Parameters<typeof t>[0], undefined, locale);
 }
 return seal;
};

export const stickerDisplayName = (sticker: string, locale: Locale = getLocale()): string => {
 if (['eternal', 'perishable', 'rental', 'unknown'].includes(sticker)) {
  return t(`deck.sticker.${sticker}` as Parameters<typeof t>[0], undefined, locale);
 }
 return sticker;
};

export const collectionEntryName = (entry: {id: string; name: string; nameEn?: string}, locale: Locale = getLocale()): string => {
 if (locale === 'en' && entry.nameEn) return entry.nameEn;
 return entry.name;
};

export const collectionEntryDescription = (entry: {id: string; description: string; descriptionEn?: string}, locale: Locale = getLocale()): string => {
 if (locale === 'en' && entry.descriptionEn) return entry.descriptionEn;
 return entry.description;
};

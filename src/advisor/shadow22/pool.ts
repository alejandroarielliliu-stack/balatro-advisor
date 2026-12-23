/** Pure, strictly H1 probabilistic pool model for Shadow 2.2 DP (Balatro Steam 1.0.1o-FULL).
 *
 * Guarantees:
 * - Zero runtime filesystem I/O or external dependencies (browser & Web Worker ready).
 * - Zero access to raw seeds, `runId`, physical `instanceId`/`offerId`, or hidden future draws.
 * - Deterministic PRNG keyed strictly by `(policyVersion, canonicalPublicPoolHash, eventTag, sampleIndex)`.
 * - Enforces no-duplication without Showman (`ring_master`) across owned jokers, owned consumables,
 *   currently visible shop offers, and within-batch draws.
 * - Enforces all 7 Balatro 1.0.1o joker `poolRestrictions`, Telescope, Omen Globe, Soul/Black Hole
 *   0.3% overrides, Merchant/Tycoon/Magic Trick/Illusion rates, and exact `quoteShopPrice` pricing.
 * - Focused and verified on BLUE / WHITE, cleanly extensible for `stakeId` and `unlockProfile`. */
import { ALL_JOKER_FACTS } from '../../catalog/all-joker-facts.js';
import { BOOSTER_CATALOG } from '../../catalog/booster-catalog.js';
import { BOSS_CATALOG } from '../../catalog/bosses.js';
import type { BossDefinition } from '../../catalog/bosses.js';
import { GENERATION_JOKERS, CONSUMABLE_KINDS } from '../../catalog/generation-jokers.js';
import { RANKS } from '../../catalog/initial.js';
import type { Card, HandId } from '../../catalog/initial.js';
import { VOUCHER_CATALOG } from '../../catalog/voucher-catalog.js';
import { voucherShopSlots } from '../../catalog/vouchers.js';
import { currentDeckCards } from '../../state/deck-material.js';
import type { Fact, GameStateV02 } from '../../state/model.js';
import { PLANET_HANDS } from '../../rules/planet.js';
import { quoteShopPrice } from '../../rules/shop-pricing.js';
import { ECON_JOKERS, UNMODELED_ACTIVE_ECON_JOKERS } from '../shop-fallback.js';
import { normalizeCanonicalJokerId } from './contract.js';

const CARD_SUITS: readonly Card['suit'][] = Object.freeze(['S', 'H', 'D', 'C']);

export const SHADOW22_POOL_VERSION = 'shadow22-pool-1' as const;
export const SHADOW22_VALUE_HASH_VERSION = 'shadow22-value-hash-1' as const;
export const SHADOW22_TARGET_UNLOCK_PROFILE = 'initially_unlocked' as const;

export type UnlockProfile = 'full_collection' | 'initially_unlocked';
export type ShopCardKind = 'joker' | 'tarot' | 'planet' | 'spectral' | 'playing_card';
export type ConsumablePoolKind = 'tarot' | 'planet' | 'spectral';

/** Enforce explicit `unlockProfile` on every Shadow 2.2 pool/hash call (never silently default to `full_collection`). */
export function requireExplicitUnlockProfile(ctx: Shadow22PoolContext | undefined): UnlockProfile {
  const profile = ctx?.unlockProfile;
  if (profile !== 'initially_unlocked' && profile !== 'full_collection') {
    throw new Error('Shadow 2.2 pool requiere ctx.unlockProfile explícito ("initially_unlocked" | "full_collection").');
  }
  return profile;
}

/** Canonical consumable aliases (handles Balatro 1.0.1o Lua spelling `c_heirophant` vs `c_hierophant`). */
const CONSUMABLE_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  c_hierophant: 'c_heirophant',
  hierophant: 'c_heirophant',
  heirophant: 'c_heirophant',
});

export function normalizeCanonicalConsumableId(raw: string): string {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (!clean) return '';
  if (CONSUMABLE_ID_ALIASES[clean]) return CONSUMABLE_ID_ALIASES[clean]!;
  return clean.startsWith('c_') ? clean : `c_${clean}`;
}

/** Exact 45 jokers with `initiallyUnlocked: false` in Balatro 1.0.1o-FULL (`web/assets/jokers/catalog.json`). */
export const LOCKED_JOKER_IDS: ReadonlySet<string> = new Set([
  'ticket', 'mr_bones', 'acrobat', 'sock_and_buskin', 'swashbuckler', 'troubadour',
  'certificate', 'smeared', 'throwback', 'hanging_chad', 'rough_gem', 'bloodstone',
  'arrowhead', 'onyx_agate', 'glass', 'ring_master', 'flower_pot', 'blueprint',
  'wee', 'merry_andy', 'oops', 'idol', 'seeing_double', 'matador', 'hit_the_road',
  'duo', 'trio', 'family', 'order', 'tribe', 'stuntman', 'invisible', 'brainstorm',
  'satellite', 'shoot_the_moon', 'drivers_license', 'cartomancer', 'astronomer',
  'burnt', 'bootstraps', 'caino', 'triboulet', 'yorick', 'chicot', 'perkeo',
]);

/** Exact 7 joker `poolRestrictions` in Balatro 1.0.1o-FULL. */
export const JOKER_ENHANCEMENT_GATES: Readonly<Record<string, Card['enhancement']>> = Object.freeze({
  steel_joker: 'steel',
  stone: 'stone',
  lucky_cat: 'lucky',
  ticket: 'gold',
  glass: 'glass',
});

/** Stickers compatibility metadata (extensible for Black/Orange/Gold stakes; unused on White Stake). */
const ETERNAL_INCOMPATIBLE: ReadonlySet<string> = new Set([
  'gros_michel', 'ice_cream', 'cavendish', 'luchador', 'turtle_bean',
  'diet_cola', 'popcorn', 'ramen', 'selzer', 'mr_bones', 'invisible',
]);
const PERISHABLE_INCOMPATIBLE: ReadonlySet<string> = new Set([
  'ceremonial', 'ride_the_bus', 'runner', 'constellation', 'green_joker', 'red_card',
  'madness', 'square', 'vampire', 'hologram', 'rocket', 'obelisk', 'lucky_cat',
  'flash', 'trousers', 'castle', 'glass', 'wee',
]);

/** Native 2B.1 canonical catalog sets absorbed into shadow22/ without mutating frozen A0/A2. */
export const SHADOW22_ACTIVE_ECON_JOKERS: ReadonlySet<string> = new Set(
  [...ECON_JOKERS, ...UNMODELED_ACTIVE_ECON_JOKERS].map(id => normalizeCanonicalJokerId(id)),
);

/** Canonical set membership helper absorbing all 2B.1 alias fixes (`golden_joker`, `half_joker`,
 * `abstract_joker`, `trousers`/`spare_trousers`, `caino`/`canio`, `selzer`, `gluttenous_joker`). */
export function inShadow22JokerSet(rawId: string | undefined, set: ReadonlySet<string>): boolean {
  if (!rawId) return false;
  if (set.has(rawId)) return true;
  const norm = normalizeCanonicalJokerId(rawId);
  if (set.has(norm)) return true;
  if (norm === 'trousers' && set.has('spare_trousers')) return true;
  if (norm === 'caino' && set.has('canio')) return true;
  return false;
}

/** Exact Balatro 1.0.1o-FULL shop and booster pool rate constants. */
export const POOL_RATE_CONSTANTS = Object.freeze({
  jokerRate: 20,
  tarotRateBase: 4,
  tarotRateMerchant: 9.6,
  tarotRateTycoon: 32,
  planetRateBase: 4,
  planetRateMerchant: 9.6,
  planetRateTycoon: 32,
  playingCardRateMagicTrick: 4,
  spectralRateGhostDeck: 2,
  rarityCommon: 0.70,
  rarityUncommon: 0.25,
  rarityRare: 0.05,
  soulChancePerCard: 0.003,
  blackHoleChancePerCard: 0.003,
  omenGlobeSpectralChance: 0.20,
  standardPackEnhanceChance: 0.40,
  standardPackSealChance: 0.20,
  illusionEnhanceChance: 0.40,
  illusionEditionChance: 0.20,
});

/** Exact Balatro 1.0.1o-FULL booster appearance weights (`P_CENTERS`). */
export const BOOSTER_WEIGHTS: Readonly<Record<string, number>> = Object.freeze({
  'arcana-normal': 4,
  'arcana-jumbo': 2,
  'arcana-mega': 0.5,
  'celestial-normal': 4,
  'celestial-jumbo': 2,
  'celestial-mega': 0.5,
  'standard-normal': 4,
  'standard-jumbo': 2,
  'standard-mega': 0.5,
  'buffoon-normal': 1.2,
  'buffoon-jumbo': 0.6,
  'buffoon-mega': 0.15,
  'spectral-normal': 0.6,
  'spectral-jumbo': 0.3,
  'spectral-mega': 0.07,
});

const ORDINARY_TAROTS: readonly string[] = Object.freeze(
  Object.entries(CONSUMABLE_KINDS)
    .filter(([id, kind]) => kind === 'tarot' && id !== 'c_locked')
    .map(([id]) => id)
    .sort(),
);

const SECRET_PLANET_HAND: Readonly<Record<string, HandId>> = Object.freeze({
  c_planet_x: 'five_kind',
  c_ceres: 'flush_house',
  c_eris: 'flush_five',
});

const ORDINARY_PLANETS: readonly string[] = Object.freeze(
  Object.entries(CONSUMABLE_KINDS)
    .filter(([id, kind]) => kind === 'planet' && !Object.hasOwn(SECRET_PLANET_HAND, id))
    .map(([id]) => id)
    .sort(),
);

const ORDINARY_SPECTRALS: readonly string[] = Object.freeze(
  Object.entries(CONSUMABLE_KINDS)
    .filter(([id, kind]) => kind === 'spectral' && id !== 'c_soul' && id !== 'c_black_hole')
    .map(([id]) => id)
    .sort(),
);

const HAND_TO_PLANET: Readonly<Record<HandId, string>> = Object.freeze(
  Object.fromEntries(Object.entries(PLANET_HANDS).map(([planet, hand]) => [hand, planet])) as Record<HandId, string>,
);

/** Balatro 1.0.1o hand priority order for Telescope tie-breaking (highest-rank hand first). */
const TELESCOPE_HAND_TIE_ORDER: readonly HandId[] = Object.freeze([
  'flush_five', 'flush_house', 'five_kind', 'straight_flush', 'four_kind',
  'full_house', 'flush', 'straight', 'three_kind', 'two_pair', 'pair', 'high_card',
]);

const STANDARD_ENHANCEMENTS: readonly Card['enhancement'][] = Object.freeze([
  'bonus', 'mult', 'wild', 'glass', 'steel', 'stone', 'gold', 'lucky',
]);
const STANDARD_SEALS: readonly Card['seal'][] = Object.freeze([
  'gold', 'red', 'blue', 'purple',
]);

const JOKERS_BY_RARITY: Readonly<Record<1 | 2 | 3, readonly string[]>> = (() => {
  const buckets: Record<1 | 2 | 3, string[]> = { 1: [], 2: [], 3: [] };
  for (const [id, fact] of Object.entries(ALL_JOKER_FACTS)) {
    const canon = normalizeCanonicalJokerId(id);
    if (fact.rarity === 1 || fact.rarity === 2 || fact.rarity === 3) {
      buckets[fact.rarity].push(canon);
    }
  }
  buckets[1].sort();
  buckets[2].sort();
  buckets[3].sort();
  return Object.freeze({
    1: Object.freeze(buckets[1]),
    2: Object.freeze(buckets[2]),
    3: Object.freeze(buckets[3]),
  });
})();

const factVal = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

export interface Shadow22PoolContext {
  readonly policyVersion?: string | undefined;
  readonly unlockProfile: UnlockProfile;
  readonly stakeId?: string | undefined;
  readonly grosMichelExtinct?: boolean | undefined;
  readonly unlockedSecretHands?: readonly HandId[] | undefined;
  readonly knownDeckEnhancements?: readonly Card['enhancement'][] | undefined;
  readonly seenBossIds?: readonly string[] | undefined;
  readonly shopIndexInRun?: number | undefined;
  readonly couponActive?: boolean | undefined;
}

export interface Shadow22ValueHashContext extends Shadow22PoolContext {
  readonly remainingShopSteps?: number | undefined;
  readonly shopConsUses?: number | undefined;
}

export interface PoolStream {
  readonly seed32: number;
  nextFloat(): number;
  nextInt(maxExclusive: number): number;
  pickUniform<T>(items: readonly T[]): T;
  pickWeighted<T>(items: readonly { item: T; weight: number }[]): T;
}

export interface SampledPlayingCardSpec {
  readonly rank: Card['rank'];
  readonly suit: Card['suit'];
  readonly enhancement: Card['enhancement'];
  readonly edition: Card['edition'];
  readonly seal: Card['seal'];
}

export interface SampledShopCardOffer {
  readonly kind: ShopCardKind;
  readonly catalogId: string;
  readonly rarity?: 1 | 2 | 3 | undefined;
  readonly edition: string;
  readonly stickers: readonly string[];
  readonly price: number;
  readonly sellValue: number;
  readonly card?: SampledPlayingCardSpec | undefined;
}

export interface SampledPackEntry {
  readonly kind: ShopCardKind;
  readonly catalogId: string;
  readonly rarity?: 1 | 2 | 3 | undefined;
  readonly edition?: string | undefined;
  readonly stickers?: readonly string[] | undefined;
  readonly card?: SampledPlayingCardSpec | undefined;
}

export interface SampledPackOffer {
  readonly catalogId: string;
  readonly family: 'arcana' | 'celestial' | 'standard' | 'buffoon' | 'spectral';
  readonly size: 'normal' | 'jumbo' | 'mega';
  readonly offered: number;
  readonly choose: number;
  readonly price: number;
  readonly sellValue: number;
}

export interface SampledVoucherOffer {
  readonly catalogId: string;
  readonly price: number;
  readonly sellValue: number;
}

export interface SampleShopCardsOptions {
  readonly count?: number | undefined;
  readonly excludeVisibleOffers?: boolean | undefined;
  readonly stream?: PoolStream | undefined;
  readonly eventTag?: string | undefined;
  readonly sampleIndex?: number | undefined;
}

/** Pure 32-bit FNV-1a hash (browser/Worker safe, zero Node crypto dependency). */
function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic 64-bit hex fingerprint from two independent FNV-1a passes. */
function hashHex64(input: string): string {
  const h1 = fnv1a32(input, 0x811c9dc5);
  const h2 = fnv1a32(`shadow22:${input}`, 0x9e3779b9 ^ h1);
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** Create a pure deterministic PRNG stream keyed strictly by public H1 parameters. */
export function createPoolStream(
  policyVersion: string,
  stateHash: string,
  eventTag: string,
  sampleIndex: number,
): PoolStream {
  const seed32 = fnv1a32(`${policyVersion}|${stateHash}|${eventTag}|${sampleIndex}`, 0x243f6a88);
  let a = (seed32 || 0x6d2b79f5) >>> 0;
  const nextFloat = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const nextInt = (maxExclusive: number): number => {
    if (maxExclusive <= 1) return 0;
    return Math.min(maxExclusive - 1, Math.floor(nextFloat() * maxExclusive));
  };
  const pickUniform = <T>(items: readonly T[]): T => {
    if (!items.length) throw new Error('Pool vacío al muestrear uniformemente.');
    return items[nextInt(items.length)]!;
  };
  const pickWeighted = <T>(items: readonly { item: T; weight: number }[]): T => {
    let total = 0;
    for (const entry of items) {
      if (entry.weight > 0) total += entry.weight;
    }
    if (total <= 0) throw new Error('Peso total nulo al muestrear pool ponderado.');
    let r = nextFloat() * total;
    for (const entry of items) {
      if (entry.weight <= 0) continue;
      r -= entry.weight;
      if (r <= 0) return entry.item;
    }
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.weight > 0) return items[i]!.item;
    }
    return items[0]!.item;
  };
  return { seed32, nextFloat, nextInt, pickUniform, pickWeighted };
}

function ownedVouchers(state: GameStateV02): readonly string[] {
  return factVal(state.observed.outOfScope)?.vouchers ?? [];
}

function ownedCanonicalJokers(state: GameStateV02): string[] {
  const jokers = factVal(state.observed.jokers) ?? [];
  return jokers.map(j => normalizeCanonicalJokerId(j.catalogId));
}

function ownedCanonicalConsumables(state: GameStateV02): string[] {
  const jctx = factVal(state.observed.jokerContext);
  const items = jctx?.consumables?.status === 'known' ? jctx.consumables.value : [];
  return items.map(c => normalizeCanonicalConsumableId(c.catalogId));
}

export function hasShowman(state: GameStateV02): boolean {
  return ownedCanonicalJokers(state).includes('ring_master');
}

function deckEnhancementSet(state: GameStateV02, ctx: Partial<Shadow22PoolContext> = {}): ReadonlySet<string> {
  const set = new Set<string>();
  const cards = currentDeckCards(state);
  if (cards) {
    for (const card of cards) {
      if (card.enhancement && card.enhancement !== 'none') set.add(card.enhancement);
    }
  }
  if (ctx.knownDeckEnhancements) {
    for (const enh of ctx.knownDeckEnhancements) {
      if (enh && enh !== 'none') set.add(enh);
    }
  }
  return set;
}

function unlockedSecretHandSet(state: GameStateV02, ctx: Partial<Shadow22PoolContext> = {}): ReadonlySet<HandId> {
  const set = new Set<HandId>(ctx.unlockedSecretHands ?? []);
  const jctx = factVal(state.observed.jokerContext);
  if (jctx?.handCounts) {
    for (const h of ['five_kind', 'flush_house', 'flush_five'] as const) {
      const cnt = factVal(jctx.handCounts[h]);
      if (cnt !== undefined && cnt > 0) set.add(h);
    }
  }
  const hb = factVal(state.observed.handBases);
  if (hb && 'values' in hb) {
    for (const h of ['five_kind', 'flush_house', 'flush_five'] as const) {
      const lv = factVal(hb.values[h])?.level;
      if (lv !== undefined && lv > 1) set.add(h);
    }
  }
  return set;
}

function visibleShopJokerIds(state: GameStateV02): string[] {
  const shop = factVal(state.observed.shop);
  if (!shop) return [];
  return shop.cardOffers
    .filter(o => o.kind === 'joker')
    .map(o => normalizeCanonicalJokerId(o.catalogId));
}

function visibleShopConsumableIds(state: GameStateV02): string[] {
  const shop = factVal(state.observed.shop);
  if (!shop) return [];
  return shop.cardOffers
    .filter(o => o.kind !== 'joker' && !o.card)
    .map(o => normalizeCanonicalConsumableId(o.catalogId));
}

/** Build a strictly H1 canonical hash of the public shop/run state for POOL SAMPLING RNG only.
 * Order-invariant over owned jokers/offers/deck; completely ignores `runId`, `instanceId`, `offerId`,
 * timestamps, and external seed identifiers. Do NOT use as a value/transposition cache key — use
 * `canonicalValueStateHash` whenever joker order, boss, hand levels, prices, or shop budget matter. */
export function canonicalPublicPoolHash(state: GameStateV02, ctx: Shadow22PoolContext): string {
  const unlockProfile = requireExplicitUnlockProfile(ctx);
  const deckId = factVal(state.observed.deckId) ?? 'unknown';
  const stakeId = ctx.stakeId ?? factVal(state.observed.stakeId) ?? 'white';
  const money = factVal(state.observed.money) ?? 0;
  const next = factVal(state.observed.nextBlind);
  const vouchers = [...ownedVouchers(state)].sort();
  const normEdition = (raw: string | undefined): string => {
    const clean = String(raw ?? 'unknown').trim().toLowerCase();
    return clean === 'holo' ? 'holographic' : clean;
  };
  const jokers = (factVal(state.observed.jokers) ?? []).map(j => {
    const canon = normalizeCanonicalJokerId(j.catalogId);
    const ed = normEdition(factVal(j.edition));
    const st = [...(factVal(j.stickers) ?? [])].sort().join(',');
    const ctrs = Object.entries(j.counters ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, f]) => `${k}:${f.status === 'known' ? f.value : '?'}`)
      .join(',');
    return `${canon}|${ed}|${st}|${ctrs}`;
  }).sort();
  const consumables = ownedCanonicalConsumables(state).sort();
  const shop = factVal(state.observed.shop);
  const shopCards = (shop?.cardOffers ?? [])
    .map(o => {
      const id = o.kind === 'joker'
        ? normalizeCanonicalJokerId(o.catalogId)
        : o.card
        ? `${o.card.rank}${o.card.suit}:${o.card.enhancement}:${normEdition(o.card.edition)}:${o.card.seal}`
        : normalizeCanonicalConsumableId(o.catalogId);
      return `${o.kind}:${id}:${normEdition(factVal(o.edition) ?? 'base')}:${factVal(o.price) ?? '?'}`;
    })
    .sort();
  const shopPacks = (shop?.packOffers ?? []).map(p => p.catalogId).sort();
  const shopVouchers = (shop?.voucherOffers ?? []).map(v => v.catalogId).sort();

  const cards = currentDeckCards(state);
  const deckSig = cards
    ? cards
        .map(c => `${c.rank}${c.suit}:${c.enhancement}:${c.edition}:${c.seal}:${c.extraChips}`)
        .sort()
        .join(';')
    : 'deck:unknown';

  const jctx = factVal(state.observed.jokerContext);
  const handCountsSig = jctx?.handCounts
    ? Object.entries(jctx.handCounts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([h, f]) => `${h}:${f?.status === 'known' ? f.value : '?'}`)
        .join(',')
    : '';
  const rerollCost = jctx?.visibleRerollCost?.status === 'known'
    ? jctx.visibleRerollCost.value
    : jctx?.rerollCost?.status === 'known'
    ? jctx.rerollCost.value
    : null;

  const payload = JSON.stringify({
    v: SHADOW22_POOL_VERSION,
    deckId,
    stakeId,
    unlockProfile,
    grosMichelExtinct: Boolean(ctx.grosMichelExtinct),
    shopIndexInRun: ctx.shopIndexInRun ?? null,
    couponActive: Boolean(ctx.couponActive),
    ante: next?.ante ?? null,
    blindKind: next?.kind ?? null,
    money,
    rerollCost,
    vouchers,
    jokers,
    consumables,
    shopCards,
    shopPacks,
    shopVouchers,
    deckSig,
    handCountsSig,
    seenBosses: [...(ctx.seenBossIds ?? [])].sort(),
    unlockedSecrets: [...unlockedSecretHandSet(state, ctx)].sort(),
  });
  return hashHex64(payload);
}

/** Build a strictly H1 canonical hash for VALUE ESTIMATION / TRANSPOSITION CACHE / B3 POST-STATE EQUALITY.
 * Preserves joker ORDER, visible boss, all 12 hand levels/chips/mult/counts, offer/pack/voucher prices
 * and counters, resources, consumables, anteVoucher, blind tags, and remaining shop budget, while
 * remaining strictly invariant to `seed`, `runId`, timestamps, and physical IDs (`instanceId`/`offerId`). */
export function canonicalValueStateHash(state: GameStateV02, ctx: Shadow22ValueHashContext): string {
  const unlockProfile = requireExplicitUnlockProfile(ctx);
  const normEdition = (raw: string | undefined): string => {
    const clean = String(raw ?? 'unknown').trim().toLowerCase();
    return clean === 'holo' ? 'holographic' : clean;
  };
  const next = factVal(state.observed.nextBlind);
  const boss = factVal(state.observed.visibleBoss);
  const res = state.observed.resources;
  const jctx = factVal(state.observed.jokerContext);

  // Preserve exact joker ORDER (Blueprint/Brainstorm/+Mult before xMult depends on order!)
  const orderedJokers = (factVal(state.observed.jokers) ?? []).map(j => {
    const canon = normalizeCanonicalJokerId(j.catalogId);
    const ed = normEdition(factVal(j.edition));
    const st = [...(factVal(j.stickers) ?? [])].sort().join(',');
    const sell = factVal(j.sellValue) ?? '?';
    const ctrs = Object.entries(j.counters ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, f]) => `${k}:${f.status === 'known' ? f.value : '?'}`)
      .join(',');
    return `${canon}|${ed}|${st}|s${sell}|${ctrs}`;
  });

  const consumables = (factVal(jctx?.consumables) ?? [])
    .map(c => `${c.kind}:${normalizeCanonicalConsumableId(c.catalogId)}:${normEdition(c.edition)}:s${c.sellValue}`)
    .sort();

  const hb = factVal(state.observed.handBases);
  const handBasesSig = hb && 'values' in hb
    ? Object.entries(hb.values)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([h, f]) => {
          const v = factVal(f);
          return v ? `${h}:L${v.level}:${v.chips}x${v.mult}` : `${h}:?`;
        })
        .join(',')
    : hb && 'preset' in hb
    ? `preset:${hb.preset}`
    : 'unknown';

  const handCountsSig = jctx?.handCounts
    ? Object.entries(jctx.handCounts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([h, f]) => `${h}:${f?.status === 'known' ? f.value : '?'}`)
        .join(',')
    : '';

  const shop = state.phase === 'shop' ? factVal(state.observed.shop) : undefined;
  const shopSig = shop
    ? {
        cardOffers: (shop.cardOffers ?? []).map(o => {
          const id = o.kind === 'joker'
            ? normalizeCanonicalJokerId(o.catalogId)
            : o.card
            ? `card:${o.card.rank}${o.card.suit}:${o.card.enhancement}:${normEdition(o.card.edition)}:${o.card.seal}:${o.card.extraChips}`
            : normalizeCanonicalConsumableId(o.catalogId);
          const ctrs = o.counters
            ? Object.entries(o.counters)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([k, f]) => `${k}:${f.status === 'known' ? f.value : '?'}`)
                .join(',')
            : '';
          const st = [...(factVal(o.stickers) ?? [])].sort().join(',');
          return `${o.kind}|${id}|${normEdition(factVal(o.edition) ?? 'base')}|${st}|p${factVal(o.price) ?? '?'}|c${o.couponed ? 1 : 0}|${ctrs}`;
        }).sort(),
        voucherOffers: (shop.voucherOffers ?? [])
          .map(v => `${v.catalogId}:p${factVal(v.price) ?? '?'}`)
          .sort(),
        packOffers: (shop.packOffers ?? [])
          .map(p => `${p.catalogId}:p${factVal(p.price) ?? '?'}`)
          .sort(),
        pricingTags: [...(shop.pricingTags ?? [])].sort(),
      }
    : null;

  const cards = currentDeckCards(state);
  const deckSig = cards
    ? cards
        .map(c => `${c.rank}${c.suit}:${c.enhancement}:${normEdition(c.edition)}:${c.seal}:${c.extraChips}:${c.debuff ? 1 : 0}`)
        .sort()
        .join(';')
    : 'deck:unknown';

  const blindTagsSig = (state.blindTags ?? [])
    .map(t => `a${t.ante}:${t.kind}:${factVal(t.tag) ?? '?'}:${factVal(t.orbitalHand) ?? ''}`)
    .sort();

  const payload = JSON.stringify({
    v: SHADOW22_VALUE_HASH_VERSION,
    phase: state.phase,
    deckId: factVal(state.observed.deckId) ?? 'unknown',
    stakeId: ctx.stakeId ?? factVal(state.observed.stakeId) ?? 'white',
    unlockProfile,
    money: factVal(state.observed.money) ?? null,
    resources: {
      hands: factVal(res.handsPerRound) ?? null,
      discards: factVal(res.discardsPerRound) ?? null,
      handSize: factVal(res.handSize) ?? null,
      jokerSlots: factVal(res.jokerSlots) ?? null,
      consumableSlots: factVal(jctx?.consumableSlots) ?? null,
    },
    nextBlind: next
      ? {
          ante: next.ante,
          kind: next.kind,
          bossId: factVal(next.bossId) ?? null,
          target: factVal(next.target) ?? null,
          reward: factVal(next.reward) ?? null,
        }
      : null,
    visibleBoss: boss
      ? {
          ante: boss.ante,
          bossId: factVal(boss.bossId) ?? null,
          target: factVal(boss.target) ?? null,
        }
      : null,
    orderedJokers,
    consumables,
    vouchers: [...ownedVouchers(state)].sort(),
    anteVoucher: state.anteVoucher
      ? `${state.anteVoucher.ante}:${state.anteVoucher.catalogId}:p${factVal(state.anteVoucher.price) ?? '?'}`
      : null,
    blindTags: blindTagsSig,
    skipTag: state.phase === 'blind_select' ? (factVal(state.phaseData.skipTag) ?? null) : null,
    shop: shopSig,
    rerollCost: state.phase === 'shop'
      ? (factVal(jctx?.visibleRerollCost) ?? factVal(jctx?.rerollCost) ?? null)
      : null,
    freeRerolls: state.phase === 'shop' ? (factVal(jctx?.freeRerolls) ?? 0) : null,
    remainingShopSteps: ctx.remainingShopSteps ?? null,
    shopConsUses: ctx.shopConsUses ?? null,
    handBasesSig,
    handCountsSig,
    skips: factVal(jctx?.blindsSkipped) ?? null,
    pendingTags: [...(factVal(jctx?.tags) ?? [])].sort(),
    tarotsUsed: factVal(jctx?.tarotsUsed) ?? null,
    planetsUsed: [...(factVal(jctx?.planetsUsed) ?? [])].sort(),
    grosMichelExtinct: Boolean(ctx.grosMichelExtinct || factVal(jctx?.grosMichelExtinct)),
    seenBosses: [...(ctx.seenBossIds ?? [])].sort(),
    deckSig,
  });
  return hashHex64(payload);
}

/** Exact Balatro 1.0.1o-FULL shop card slot type weights (joker/tarot/planet/playing_card/spectral). */
export function shopCardTypeWeights(state: GameStateV02): Readonly<Record<ShopCardKind, number>> {
  const vouchers = ownedVouchers(state);
  const deckId = factVal(state.observed.deckId) ?? 'blue';
  const tarot = vouchers.includes('v_tarot_tycoon')
    ? POOL_RATE_CONSTANTS.tarotRateTycoon
    : vouchers.includes('v_tarot_merchant')
    ? POOL_RATE_CONSTANTS.tarotRateMerchant
    : POOL_RATE_CONSTANTS.tarotRateBase;
  const planet = vouchers.includes('v_planet_tycoon')
    ? POOL_RATE_CONSTANTS.planetRateTycoon
    : vouchers.includes('v_planet_merchant')
    ? POOL_RATE_CONSTANTS.planetRateMerchant
    : POOL_RATE_CONSTANTS.planetRateBase;
  const playing_card = vouchers.includes('v_magic_trick') || vouchers.includes('v_illusion')
    ? POOL_RATE_CONSTANTS.playingCardRateMagicTrick
    : 0;
  const spectral = deckId === 'ghost' ? POOL_RATE_CONSTANTS.spectralRateGhostDeck : 0;
  return Object.freeze({
    joker: POOL_RATE_CONSTANTS.jokerRate,
    tarot,
    planet,
    playing_card,
    spectral,
  });
}

/** Return the eligible canonical joker IDs for a given rarity (1|2|3), enforcing H1 poolRestrictions,
 * unlockProfile, and Showman non-duplication rules. */
export function buildEligibleJokerPool(
  state: GameStateV02,
  rarity: 1 | 2 | 3,
  ctx: Shadow22PoolContext,
  options: { excludeVisibleOffers?: boolean | undefined; excludeIds?: ReadonlySet<string> | undefined } = {},
): string[] {
  const showman = hasShowman(state);
  const unlockProfile = requireExplicitUnlockProfile(ctx);
  const enhancements = deckEnhancementSet(state, ctx);
  const excluded = new Set<string>();
  if (!showman) {
    for (const id of ownedCanonicalJokers(state)) excluded.add(id);
    if (options.excludeVisibleOffers !== false) {
      for (const id of visibleShopJokerIds(state)) excluded.add(id);
    }
    if (options.excludeIds) {
      for (const id of options.excludeIds) excluded.add(normalizeCanonicalJokerId(id));
    }
  }

  const out: string[] = [];
  for (const id of JOKERS_BY_RARITY[rarity]) {
    if (unlockProfile === 'initially_unlocked' && LOCKED_JOKER_IDS.has(id)) continue;
    if (id === 'gros_michel' && ctx.grosMichelExtinct) continue;
    if (id === 'cavendish' && !ctx.grosMichelExtinct) continue;
    const gate = JOKER_ENHANCEMENT_GATES[id];
    if (gate && !enhancements.has(gate)) continue;
    if (!showman && excluded.has(id)) continue;
    out.push(id);
  }
  return out;
}

/** Return eligible canonical consumable IDs for tarot / planet / spectral pools, enforcing secret hand
 * unlocks and non-duplication without Showman across owned consumables and visible shop offers. */
export function buildEligibleConsumablePool(
  state: GameStateV02,
  kind: ConsumablePoolKind,
  ctx: Shadow22PoolContext,
  options: { excludeVisibleOffers?: boolean | undefined; excludeIds?: ReadonlySet<string> | undefined } = {},
): string[] {
  requireExplicitUnlockProfile(ctx);
  const showman = hasShowman(state);
  const excluded = new Set<string>();
  if (!showman) {
    for (const id of ownedCanonicalConsumables(state)) excluded.add(id);
    if (options.excludeVisibleOffers !== false) {
      for (const id of visibleShopConsumableIds(state)) excluded.add(id);
    }
    if (options.excludeIds) {
      for (const id of options.excludeIds) excluded.add(normalizeCanonicalConsumableId(id));
    }
  }

  let base: string[];
  if (kind === 'tarot') {
    base = [...ORDINARY_TAROTS];
  } else if (kind === 'planet') {
    const secrets = unlockedSecretHandSet(state, ctx);
    base = [...ORDINARY_PLANETS];
    for (const [planetId, handId] of Object.entries(SECRET_PLANET_HAND)) {
      if (secrets.has(handId)) base.push(planetId);
    }
  } else {
    base = [...ORDINARY_SPECTRALS];
  }

  return showman ? base : base.filter(id => !excluded.has(id));
}

function sampleJokerRarity(stream: PoolStream): 1 | 2 | 3 {
  const r = stream.nextFloat();
  if (r > 1 - POOL_RATE_CONSTANTS.rarityRare) return 3;
  if (r > POOL_RATE_CONSTANTS.rarityCommon) return 2;
  return 1;
}

/** Exact Balatro 1.0.1o-FULL `poll_edition` for jokers (`Hone 2x`, `Glow Up 4x`; Negative stays flat 0.3%). */
export function sampleJokerEdition(state: GameStateV02, stream: PoolStream): 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative' {
  const vouchers = ownedVouchers(state);
  const mod = vouchers.includes('v_glow_up') ? 4 : vouchers.includes('v_hone') ? 2 : 1;
  const r = stream.nextFloat();
  if (r > 1 - 0.003) return 'negative';
  if (r > 1 - 0.006 * mod) return 'polychrome';
  if (r > 1 - 0.02 * mod) return 'holographic';
  if (r > 1 - 0.04 * mod) return 'foil';
  return 'base';
}

/** Extensible sticker roller: always `[]` on White/Red/Green Stake; ready for Black/Orange/Gold. */
export function sampleJokerStickers(
  catalogId: string,
  stakeId: string,
  stream: PoolStream,
): readonly string[] {
  const stake = String(stakeId ?? 'white').toLowerCase();
  if (stake === 'white' || stake === 'red' || stake === 'green') return [];
  const canon = normalizeCanonicalJokerId(catalogId);
  const out: string[] = [];
  const allowEternal = ['black', 'blue', 'purple', 'orange', 'gold'].includes(stake) && !ETERNAL_INCOMPATIBLE.has(canon);
  const allowPerishable = ['orange', 'gold'].includes(stake) && !PERISHABLE_INCOMPATIBLE.has(canon);
  const allowRental = stake === 'gold';
  if (allowEternal || allowPerishable) {
    const roll = stream.nextFloat();
    if (allowEternal && roll > 0.7) out.push('eternal');
    else if (allowPerishable && roll > 0.4 && roll <= 0.7) out.push('perishable');
  }
  if (allowRental && stream.nextFloat() > 0.7) out.push('rental');
  return out;
}

function samplePlayingCard(
  stream: PoolStream,
  mode: 'standard_pack' | 'shop_magic_trick' | 'shop_illusion',
): SampledPlayingCardSpec {
  const rank = stream.pickUniform(RANKS);
  const suit = stream.pickUniform(CARD_SUITS);
  let enhancement: Card['enhancement'] = 'none';
  let edition: Card['edition'] = 'base';
  let seal: Card['seal'] = 'none';

  if (mode === 'standard_pack') {
    if (stream.nextFloat() < POOL_RATE_CONSTANTS.standardPackEnhanceChance) {
      enhancement = stream.pickUniform(STANDARD_ENHANCEMENTS);
    }
    if (stream.nextFloat() < POOL_RATE_CONSTANTS.standardPackSealChance) {
      seal = stream.pickUniform(STANDARD_SEALS);
    }
    // Standard packs poll edition with mod=2 and no Negative (~4% foil, ~2.8% holo, ~1.2% poly).
    const edRoll = stream.nextFloat();
    if (edRoll > 1 - 0.012) edition = 'polychrome';
    else if (edRoll > 1 - 0.04) edition = 'holographic';
    else if (edRoll > 1 - 0.08) edition = 'foil';
  } else if (mode === 'shop_illusion') {
    if (stream.nextFloat() < POOL_RATE_CONSTANTS.illusionEnhanceChance) {
      enhancement = stream.pickUniform(STANDARD_ENHANCEMENTS);
    }
    if (stream.nextFloat() < POOL_RATE_CONSTANTS.illusionEditionChance) {
      const edRoll = stream.nextFloat();
      if (edRoll < 0.5) edition = 'foil';
      else if (edRoll < 0.85) edition = 'holographic';
      else edition = 'polychrome';
    }
  }
  return { rank, suit, enhancement, edition, seal };
}

function quoteResolvedPrice(
  state: GameStateV02,
  request: Parameters<typeof quoteShopPrice>[1],
  fallbackBasePrice: number,
): { price: number; sellValue: number } {
  const q = quoteShopPrice(state, request);
  const price = q.price.status === 'known' ? q.price.value : fallbackBasePrice;
  const sellValue = q.sellValue.status === 'known' ? q.sellValue.value : Math.max(1, Math.floor(price / 2));
  return { price, sellValue };
}

function drawOneJoker(
  state: GameStateV02,
  ctx: Shadow22PoolContext,
  stream: PoolStream,
  excludeVisibleOffers: boolean,
  drawnJokers: Set<string>,
): { catalogId: string; rarity: 1 | 2 | 3; edition: string; stickers: readonly string[] } {
  const rarity = sampleJokerRarity(stream);
  let pool = buildEligibleJokerPool(state, rarity, ctx, { excludeVisibleOffers, excludeIds: drawnJokers });
  let resolvedRarity: 1 | 2 | 3 = rarity;
  if (!pool.length) {
    // Balatro 1.0.1o fallback when a rarity pool is exhausted: Jimbo (`joker`, rarity 1).
    pool = ['joker'];
    resolvedRarity = 1;
  }
  const catalogId = stream.pickUniform(pool);
  drawnJokers.add(catalogId);
  const edition = sampleJokerEdition(state, stream);
  const stakeId = ctx.stakeId ?? factVal(state.observed.stakeId) ?? 'white';
  const stickers = sampleJokerStickers(catalogId, stakeId, stream);
  return { catalogId, rarity: resolvedRarity, edition, stickers };
}

function drawOneConsumable(
  state: GameStateV02,
  kind: ConsumablePoolKind,
  ctx: Shadow22PoolContext,
  stream: PoolStream,
  excludeVisibleOffers: boolean,
  drawnConsumables: Set<string>,
): string {
  const pool = buildEligibleConsumablePool(state, kind, ctx, { excludeVisibleOffers, excludeIds: drawnConsumables });
  const chosen = pool.length
    ? stream.pickUniform(pool)
    : kind === 'tarot'
    ? 'c_strength'
    : kind === 'planet'
    ? 'c_pluto'
    : 'c_incantation';
  drawnConsumables.add(chosen);
  return chosen;
}

/** Sample a full set of shop card offers (for a reroll or next shop entry) under strict H1 rules. */
export function sampleShopCardOffers(
  state: GameStateV02,
  ctx: Shadow22PoolContext,
  options: SampleShopCardsOptions = {},
): SampledShopCardOffer[] {
  requireExplicitUnlockProfile(ctx);
  const vouchers = ownedVouchers(state);
  const count = options.count ?? voucherShopSlots(vouchers);
  const excludeVisible = options.excludeVisibleOffers ?? true;
  const stream = options.stream ?? createPoolStream(
    ctx.policyVersion ?? SHADOW22_POOL_VERSION,
    canonicalPublicPoolHash(state, ctx),
    options.eventTag ?? 'shop_reroll',
    options.sampleIndex ?? 0,
  );
  const weights = shopCardTypeWeights(state);
  const weightedKinds: { item: ShopCardKind; weight: number }[] = [
    { item: 'joker', weight: weights.joker },
    { item: 'tarot', weight: weights.tarot },
    { item: 'planet', weight: weights.planet },
    { item: 'playing_card', weight: weights.playing_card },
    { item: 'spectral', weight: weights.spectral },
  ];
  const hasIllusion = vouchers.includes('v_illusion');
  const couponed = Boolean(ctx.couponActive);
  const drawnJokers = new Set<string>();
  const drawnConsumables = new Set<string>();
  const offers: SampledShopCardOffer[] = [];

  for (let i = 0; i < count; i++) {
    const kind = stream.pickWeighted(weightedKinds);
    if (kind === 'joker') {
      const drawn = drawOneJoker(state, ctx, stream, excludeVisible, drawnJokers);
      const basePrice = ALL_JOKER_FACTS[drawn.catalogId]?.price ?? 4;
      const quoted = quoteResolvedPrice(state, {
        kind: 'joker',
        catalogId: drawn.catalogId,
        edition: drawn.edition,
        stickers: drawn.stickers,
        couponed,
      }, basePrice);
      offers.push({
        kind: 'joker',
        catalogId: drawn.catalogId,
        rarity: drawn.rarity,
        edition: drawn.edition,
        stickers: drawn.stickers,
        price: quoted.price,
        sellValue: quoted.sellValue,
      });
    } else if (kind === 'playing_card') {
      const card = samplePlayingCard(stream, hasIllusion ? 'shop_illusion' : 'shop_magic_trick');
      const quoted = quoteResolvedPrice(state, {
        kind: 'playing_card',
        catalogId: `${card.rank}${card.suit}`,
        edition: card.edition,
        stickers: [],
        couponed,
      }, 1);
      offers.push({
        kind: 'playing_card',
        catalogId: `${card.rank}${card.suit}`,
        edition: card.edition,
        stickers: [],
        price: quoted.price,
        sellValue: quoted.sellValue,
        card,
      });
    } else {
      const catalogId = drawOneConsumable(state, kind, ctx, stream, excludeVisible, drawnConsumables);
      const fallback = kind === 'spectral' ? 4 : 3;
      const quoted = quoteResolvedPrice(state, {
        kind,
        catalogId,
        edition: 'base',
        stickers: [],
        couponed,
      }, fallback);
      offers.push({
        kind,
        catalogId,
        edition: 'base',
        stickers: [],
        price: quoted.price,
        sellValue: quoted.sellValue,
      });
    }
  }
  return offers;
}

function mostPlayedHandForTelescope(state: GameStateV02): HandId {
  const jctx = factVal(state.observed.jokerContext);
  const counts = jctx?.handCounts;
  let bestHand: HandId = 'high_card';
  let bestCount = -1;
  for (const hand of TELESCOPE_HAND_TIE_ORDER) {
    const c = counts ? (factVal(counts[hand]) ?? 0) : 0;
    if (c > bestCount) {
      bestCount = c;
      bestHand = hand;
    }
  }
  return bestCount > 0 ? bestHand : 'high_card';
}

/** Sample the `offered` contents of a Booster Pack under strict H1 rules (including Telescope,
 * Omen Globe, 0.3% Soul / Black Hole, and no-duplication without Showman). */
export function samplePackContents(
  state: GameStateV02,
  packCatalogId: string,
  ctx: Shadow22PoolContext,
  options: { stream?: PoolStream | undefined; sampleIndex?: number | undefined; excludeVisibleOffers?: boolean | undefined } = {},
): SampledPackEntry[] {
  requireExplicitUnlockProfile(ctx);
  const def = BOOSTER_CATALOG.find(p => p.id === packCatalogId);
  if (!def) throw new Error(`Sobre desconocido en BOOSTER_CATALOG: "${packCatalogId}".`);
  const stream = options.stream ?? createPoolStream(
    ctx.policyVersion ?? SHADOW22_POOL_VERSION,
    canonicalPublicPoolHash(state, ctx),
    `pack:${packCatalogId}`,
    options.sampleIndex ?? 0,
  );
  const excludeVisible = options.excludeVisibleOffers ?? true;
  const vouchers = ownedVouchers(state);
  const hasTelescope = vouchers.includes('v_telescope');
  const hasOmenGlobe = vouchers.includes('v_omen_globe');
  const drawnJokers = new Set<string>();
  const drawnConsumables = new Set<string>();
  const entries: SampledPackEntry[] = [];

  for (let i = 0; i < def.offered; i++) {
    if (def.family === 'buffoon') {
      const drawn = drawOneJoker(state, ctx, stream, excludeVisible, drawnJokers);
      entries.push({
        kind: 'joker',
        catalogId: drawn.catalogId,
        rarity: drawn.rarity,
        edition: drawn.edition,
        stickers: drawn.stickers,
      });
    } else if (def.family === 'celestial') {
      if (i === 0 && hasTelescope) {
        const hand = mostPlayedHandForTelescope(state);
        const planetId = HAND_TO_PLANET[hand] ?? 'c_pluto';
        drawnConsumables.add(planetId);
        entries.push({ kind: 'planet', catalogId: planetId });
        continue;
      }
      if (stream.nextFloat() < POOL_RATE_CONSTANTS.blackHoleChancePerCard && (!drawnConsumables.has('c_black_hole') || hasShowman(state))) {
        drawnConsumables.add('c_black_hole');
        entries.push({ kind: 'spectral', catalogId: 'c_black_hole' });
        continue;
      }
      const catalogId = drawOneConsumable(state, 'planet', ctx, stream, excludeVisible, drawnConsumables);
      entries.push({ kind: 'planet', catalogId });
    } else if (def.family === 'arcana') {
      if (stream.nextFloat() < POOL_RATE_CONSTANTS.soulChancePerCard && (!drawnConsumables.has('c_soul') || hasShowman(state))) {
        drawnConsumables.add('c_soul');
        entries.push({ kind: 'spectral', catalogId: 'c_soul' });
        continue;
      }
      if (hasOmenGlobe && stream.nextFloat() < POOL_RATE_CONSTANTS.omenGlobeSpectralChance) {
        const catalogId = drawOneConsumable(state, 'spectral', ctx, stream, excludeVisible, drawnConsumables);
        entries.push({ kind: 'spectral', catalogId });
        continue;
      }
      const catalogId = drawOneConsumable(state, 'tarot', ctx, stream, excludeVisible, drawnConsumables);
      entries.push({ kind: 'tarot', catalogId });
    } else if (def.family === 'spectral') {
      const rareRoll = stream.nextFloat();
      if (rareRoll < POOL_RATE_CONSTANTS.soulChancePerCard && (!drawnConsumables.has('c_soul') || hasShowman(state))) {
        drawnConsumables.add('c_soul');
        entries.push({ kind: 'spectral', catalogId: 'c_soul' });
        continue;
      }
      if (rareRoll < POOL_RATE_CONSTANTS.soulChancePerCard + POOL_RATE_CONSTANTS.blackHoleChancePerCard
        && (!drawnConsumables.has('c_black_hole') || hasShowman(state))) {
        drawnConsumables.add('c_black_hole');
        entries.push({ kind: 'spectral', catalogId: 'c_black_hole' });
        continue;
      }
      const catalogId = drawOneConsumable(state, 'spectral', ctx, stream, excludeVisible, drawnConsumables);
      entries.push({ kind: 'spectral', catalogId });
    } else {
      const card = samplePlayingCard(stream, 'standard_pack');
      entries.push({
        kind: 'playing_card',
        catalogId: `${card.rank}${card.suit}`,
        edition: card.edition,
        card,
      });
    }
  }
  return entries;
}

/** Sample the 2 Booster Pack offers of a shop (respecting Ante 1 Shop 1 forced Buffoon Normal in slot 0). */
export function sampleShopPacks(
  state: GameStateV02,
  ctx: Shadow22PoolContext,
  options: { count?: number | undefined; stream?: PoolStream | undefined; sampleIndex?: number | undefined } = {},
): SampledPackOffer[] {
  requireExplicitUnlockProfile(ctx);
  const count = options.count ?? 2;
  const stream = options.stream ?? createPoolStream(
    ctx.policyVersion ?? SHADOW22_POOL_VERSION,
    canonicalPublicPoolHash(state, ctx),
    'shop_packs',
    options.sampleIndex ?? 0,
  );
  const couponed = Boolean(ctx.couponActive);
  const weightedPacks = BOOSTER_CATALOG.map(p => ({
    item: p,
    weight: BOOSTER_WEIGHTS[p.id] ?? 0,
  }));
  const packs: SampledPackOffer[] = [];
  for (let i = 0; i < count; i++) {
    const def = (i === 0 && ctx.shopIndexInRun === 1)
      ? BOOSTER_CATALOG.find(p => p.id === 'buffoon-normal')!
      : stream.pickWeighted(weightedPacks);
    const quoted = quoteResolvedPrice(state, {
      kind: 'pack',
      catalogId: def.id,
      couponed,
    }, def.basePrice);
    packs.push({
      catalogId: def.id,
      family: def.family,
      size: def.size,
      offered: def.offered,
      choose: def.choose,
      price: quoted.price,
      sellValue: quoted.sellValue,
    });
  }
  return packs;
}

/** Return legal Boss Blind definitions for `targetAnte` (Showdown bosses strictly at Ante % 8 === 0). */
export function eligibleBossesForAnte(
  targetAnte: number,
  seenBossIds: readonly string[] = [],
): readonly BossDefinition[] {
  const isShowdown = targetAnte > 0 && targetAnte % 8 === 0;
  const seen = new Set(seenBossIds);
  const base = BOSS_CATALOG.filter(b => (isShowdown ? b.showdown : (!b.showdown && b.minAnte <= targetAnte)));
  const unseen = base.filter(b => !seen.has(b.id));
  return unseen.length ? unseen : base;
}

/** Sample an upcoming Boss Blind uniformly from its legal H1 pool. */
export function sampleUpcomingBoss(
  state: GameStateV02,
  targetAnte: number,
  ctx: Shadow22PoolContext,
  options: { stream?: PoolStream | undefined; sampleIndex?: number | undefined } = {},
): BossDefinition {
  requireExplicitUnlockProfile(ctx);
  const stream = options.stream ?? createPoolStream(
    ctx.policyVersion ?? SHADOW22_POOL_VERSION,
    canonicalPublicPoolHash(state, ctx),
    `boss:a${targetAnte}`,
    options.sampleIndex ?? 0,
  );
  const pool = eligibleBossesForAnte(targetAnte, ctx.seenBossIds ?? []);
  return stream.pickUniform(pool);
}

/** Return eligible unredeemed vouchers whose prerequisites are met (respecting unlockProfile Tier-2 gate). */
export function eligibleVouchers(
  state: GameStateV02,
  ctx: Shadow22PoolContext,
): readonly (typeof VOUCHER_CATALOG)[number][] {
  const redeemed = new Set(ownedVouchers(state));
  const unlockProfile = requireExplicitUnlockProfile(ctx);
  return VOUCHER_CATALOG.filter(v => {
    if (redeemed.has(v.id)) return false;
    if (unlockProfile === 'initially_unlocked' && v.requires.length > 0) return false;
    return v.requires.every(req => redeemed.has(req));
  });
}

/** Sample the next Ante's Voucher offer uniformly from eligible vouchers. */
export function sampleNextVoucher(
  state: GameStateV02,
  ctx: Shadow22PoolContext,
  options: { stream?: PoolStream | undefined; sampleIndex?: number | undefined } = {},
): SampledVoucherOffer | null {
  requireExplicitUnlockProfile(ctx);
  const pool = eligibleVouchers(state, ctx);
  if (!pool.length) return null;
  const stream = options.stream ?? createPoolStream(
    ctx.policyVersion ?? SHADOW22_POOL_VERSION,
    canonicalPublicPoolHash(state, ctx),
    'shop_voucher',
    options.sampleIndex ?? 0,
  );
  const chosen = stream.pickUniform(pool);
  const quoted = quoteResolvedPrice(state, { kind: 'voucher', catalogId: chosen.id }, 10);
  return {
    catalogId: chosen.id,
    price: quoted.price,
    sellValue: quoted.sellValue,
  };
}

/** Reference helper verifying that `GENERATION_JOKERS` canonical keys are aligned with `ALL_JOKER_FACTS`. */
export function isShadow22KnownCanonicalJoker(rawId: string): boolean {
  const canon = normalizeCanonicalJokerId(rawId);
  return Object.hasOwn(ALL_JOKER_FACTS, canon) || Object.hasOwn(GENERATION_JOKERS, canon);
}

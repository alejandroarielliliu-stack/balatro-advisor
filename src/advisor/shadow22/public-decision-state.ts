import { ALL_JOKER_FACTS } from '../../catalog/all-joker-facts.js';
import { blindRequirement } from '../../catalog/blinds.js';
import { BOSS_CATALOG } from '../../catalog/bosses.js';
import { CONSUMABLE_KINDS } from '../../catalog/generation-jokers.js';
import { HAND_BASES, RANKS } from '../../catalog/initial.js';
import type { Card, HandId } from '../../catalog/initial.js';
import { jokerResourceDelta } from '../../catalog/joker-resources.js';
import { TAGS } from '../../catalog/tags.js';
import { voucherConsumableSlots, voucherResources } from '../../catalog/vouchers.js';
import { currentDeckCards } from '../../state/deck-material.js';
import type { Fact, GameStateV02, JokerInstance } from '../../state/model.js';
import { normalizeCanonicalJokerId } from './contract.js';
import { normalizeCanonicalConsumableId } from './pool.js';

export const PUBLIC_DECISION_STATE_VERSION = 'shadow22-public-state-1' as const;

export type DecisionPhase = 'SHOP' | 'EXIT';
export type BlindKind = 'small' | 'big' | 'boss';

export interface PublicJokerEntry {
  readonly catalogId: string;
  readonly edition: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative';
  readonly stickers: readonly string[];
  readonly sellValue: number;
  readonly counters: Readonly<Record<string, number | null>>;
}

export interface PublicConsumableEntry {
  readonly catalogId: string;
  readonly kind: 'planet' | 'tarot' | 'spectral';
  readonly edition: 'base' | 'negative';
  readonly sellValue: number;
}

export interface PublicDeckCard {
  readonly rank: Card['rank'];
  readonly suit: Card['suit'];
  readonly enhancement: Card['enhancement'];
  readonly edition: Card['edition'];
  readonly seal: Card['seal'];
  readonly extraChips: number;
}

export interface PublicShopCardOffer {
  readonly kind: 'joker' | 'playing_card' | 'consumable';
  readonly catalogId: string;
  readonly edition: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative';
  readonly stickers: readonly string[];
  readonly price: number;
  readonly couponed: boolean;
  readonly counters: Readonly<Record<string, number | null>>;
  readonly card?: PublicDeckCard | undefined;
}

export interface PublicShopVoucherOffer {
  readonly catalogId: string;
  readonly price: number;
}

export interface PublicShopPackOffer {
  readonly catalogId: string;
  readonly price: number;
}

export interface PublicShopSlice {
  readonly rerollCost: number;
  readonly freeRerolls: number;
  readonly remainingShopSteps: number;
  readonly cardOffers: readonly PublicShopCardOffer[];
  readonly voucherOffers: readonly PublicShopVoucherOffer[];
  readonly packOffers: readonly PublicShopPackOffer[];
}

export interface PublicHandStat {
  readonly level: number;
  readonly chips: number;
  readonly mult: number;
  readonly played: number;
}

export interface PublicHistorySlice {
  readonly blindsSkipped: number;
  readonly tarotsUsed: number;
  readonly planetsUsedCount: number;
  readonly uniquePlanetsUsedCount: number;
  readonly startingDeckSize: number;
  readonly pendingTags: readonly string[];
  readonly grosMichelExtinct: boolean;
}

/** Strictly H1-pure public state projection (B8 contract).
 * Never carries seeds, runId, prefixId, runKey, fold, revision, timestamps, physical instanceId/offerId,
 * deck draw order, sort_id, a2Score, actionIndex, selectionBucket, or rollout outcomes.
 * When `phase === 'EXIT'`, `shop` is strictly `null`. */
export interface PublicDecisionState {
  readonly version: typeof PUBLIC_DECISION_STATE_VERSION;
  readonly phase: DecisionPhase;
  readonly deckId: string;
  readonly stakeId: string;
  readonly ante: number;
  readonly nextBlindKind: BlindKind;
  readonly nextBlindTarget: number;
  readonly bossId: string;
  readonly bossTarget: number;
  readonly money: number;
  readonly resources: {
    readonly handsPerRound: number;
    readonly discardsPerRound: number;
    readonly handSize: number;
    readonly jokerSlots: number;
    readonly consumableSlots: number;
  };
  /** Public left-to-right joker order (order matters for Blueprint/Brainstorm and +Mult -> xMult). */
  readonly jokers: readonly PublicJokerEntry[];
  /** Canonically sorted consumable multiset (ID-free). */
  readonly consumables: readonly PublicConsumableEntry[];
  /** Canonically sorted owned vouchers. */
  readonly vouchers: readonly string[];
  /** Persistent unbought Ante voucher carried across non-boss shops of the same Ante (SHOP & EXIT). */
  readonly anteVoucher: PublicShopVoucherOffer | null;
  readonly hands: Readonly<Record<HandId, PublicHandStat>>;
  /** Canonically sorted deck multiset (ID-free, draw-order-free), or null if deck is unobserved. */
  readonly deck: readonly PublicDeckCard[] | null;
  readonly history: PublicHistorySlice;
  /** Strictly `null` when `phase === 'EXIT'`. */
  readonly shop: PublicShopSlice | null;
}

export interface PublicProjectionContext {
  readonly phase?: DecisionPhase | undefined;
  /** Authoritative real boss ID override (e.g. from `visible.blinds.boss` so Hieroglyph + Serpent stays `'the_serpent'`). */
  readonly visibleBossId?: string | undefined;
  readonly visibleBossTarget?: number | undefined;
  readonly visibleAnte?: number | undefined;
  readonly visibleNextBlindKind?: BlindKind | undefined;
  readonly visibleNextBlindTarget?: number | undefined;
  readonly anteVoucher?: PublicShopVoucherOffer | null | undefined;
  readonly remainingShopSteps?: number | undefined;
  readonly grosMichelExtinct?: boolean | undefined;
}

const factVal = <T>(f: Fact<T> | undefined): T | undefined => (f?.status === 'known' ? f.value : undefined);

const HAND_ORDER = Object.keys(HAND_BASES) as HandId[];
const HAND_ID_TO_EN: Readonly<Record<HandId, string>> = Object.freeze({
  high_card: 'High Card',
  pair: 'Pair',
  two_pair: 'Two Pair',
  three_kind: 'Three of a Kind',
  straight: 'Straight',
  flush: 'Flush',
  full_house: 'Full House',
  four_kind: 'Four of a Kind',
  straight_flush: 'Straight Flush',
  five_kind: 'Five of a Kind',
  flush_house: 'Flush House',
  flush_five: 'Flush Five',
});
const HAND_INDEX_BY_EN: Readonly<Record<string, number>> = Object.freeze({
  'high card': 0, pair: 1, 'two pair': 2, 'three of a kind': 3,
  straight: 4, flush: 5, 'full house': 6, 'four of a kind': 7,
  'straight flush': 8, 'five of a kind': 9, 'flush house': 10, 'flush five': 11,
});
const RANK_NUM: Readonly<Record<string, number>> = Object.freeze({
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10,
  jack: 11, queen: 12, king: 13, ace: 14,
});
const BOSS_BY_NAME_EN = new Map(BOSS_CATALOG.map(b => [b.nameEn.toLowerCase(), b]));
const BOSS_BY_ID = new Map(BOSS_CATALOG.map(b => [b.id, b]));
const ART_ID_TO_CATALOG = new Map(Object.entries(ALL_JOKER_FACTS).map(([id, f]) => [f.artId, id]));
const TAG_BY_NAME_LOWER = new Map<string, string>(
  TAGS.flatMap(t => [[t.id.toLowerCase(), t.id], [t.name.toLowerCase(), t.id]]),
);

const SUIT_ORDER: Readonly<Record<string, number>> = Object.freeze({ S: 0, H: 1, D: 2, C: 3 });
const RANK_ORDER: Readonly<Record<string, number>> = Object.freeze(Object.fromEntries(RANKS.map((r, i) => [r, i])));
const ENH_ORDER: Readonly<Record<string, number>> = Object.freeze({
  none: 0, bonus: 1, mult: 2, wild: 3, glass: 4, steel: 5, stone: 6, gold: 7, lucky: 8,
});
const ED_ORDER: Readonly<Record<string, number>> = Object.freeze({
  base: 0, foil: 1, holographic: 2, polychrome: 3, negative: 4,
});
const SEAL_ORDER: Readonly<Record<string, number>> = Object.freeze({
  none: 0, gold: 1, red: 2, blue: 3, purple: 4,
});

const X100_CURRENTLY = new Set([
  'hologram', 'constellation', 'vampire', 'campfire', 'obelisk',
  'madness', 'lucky_cat', 'glass', 'caino', 'hit_the_road', 'yorick',
]);
const CHIPS_CURRENTLY = new Set(['runner', 'square', 'wee', 'castle']);
const MULT_CURRENTLY = new Set(['ride_the_bus', 'red_card', 'flash', 'ceremonial', 'trousers']);

function normEdition(raw: unknown): PublicJokerEntry['edition'] {
  const s = String(raw ?? 'base').trim().toLowerCase();
  if (s === 'foil') return 'foil';
  if (s === 'holo' || s === 'holographic') return 'holographic';
  if (s === 'polychrome') return 'polychrome';
  if (s === 'negative') return 'negative';
  return 'base';
}

function normCardEdition(raw: unknown): Card['edition'] {
  const ed = normEdition(raw);
  return ed === 'negative' ? 'base' : ed;
}

function normEnhancement(raw: unknown): Card['enhancement'] {
  const s = String(raw ?? 'none').trim().toLowerCase();
  return Object.hasOwn(ENH_ORDER, s) ? (s as Card['enhancement']) : 'none';
}

function normSeal(raw: unknown): Card['seal'] {
  const s = String(raw ?? 'none').trim().toLowerCase();
  return Object.hasOwn(SEAL_ORDER, s) ? (s as Card['seal']) : 'none';
}

function normRank(raw: unknown): Card['rank'] {
  const s = String(raw ?? 'A').trim().toUpperCase();
  const mapped = s === 'T' ? '10' : s;
  return Object.hasOwn(RANK_ORDER, mapped) ? (mapped as Card['rank']) : 'A';
}

function normSuit(raw: unknown): Card['suit'] {
  const s = String(raw ?? 'S').trim().toUpperCase();
  return Object.hasOwn(SUIT_ORDER, s) ? (s as Card['suit']) : 'S';
}

function comparePublicDeckCard(a: PublicDeckCard, b: PublicDeckCard): number {
  return (SUIT_ORDER[a.suit]! - SUIT_ORDER[b.suit]!)
    || (RANK_ORDER[a.rank]! - RANK_ORDER[b.rank]!)
    || (ENH_ORDER[a.enhancement]! - ENH_ORDER[b.enhancement]!)
    || (ED_ORDER[a.edition]! - ED_ORDER[b.edition]!)
    || (SEAL_ORDER[a.seal]! - SEAL_ORDER[b.seal]!)
    || (a.extraChips - b.extraChips);
}

function sortCounters(counters: Record<string, number | null>): Readonly<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  for (const k of Object.keys(counters).sort()) {
    out[k] = counters[k]!;
  }
  return out;
}

function serializeCounters(counters: Readonly<Record<string, number | null>>): string {
  return Object.entries(counters).map(([k, v]) => `${k}:${v ?? '?'}`).join(',');
}

function compareCardOffer(a: PublicShopCardOffer, b: PublicShopCardOffer): number {
  const ka = `${a.kind}|${a.catalogId}|${a.edition}|${a.stickers.join(',')}|${a.price}|${a.couponed ? 1 : 0}|${serializeCounters(a.counters)}`;
  const kb = `${b.kind}|${b.catalogId}|${b.edition}|${b.stickers.join(',')}|${b.price}|${b.couponed ? 1 : 0}|${serializeCounters(b.counters)}`;
  return ka.localeCompare(kb);
}

function resolveBossIdFromNameOrId(raw: unknown): string {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'none') return 'none';
  if (BOSS_BY_ID.has(s)) return s;
  const byName = BOSS_BY_NAME_EN.get(s);
  if (byName) return byName.id;
  return 'none';
}

function computeBossTargetFallback(ante: number, bossId: string): number {
  const req = blindRequirement(ante, 'boss', bossId, 'blue', 'white');
  if (req.ok) return req.target;
  // Hieroglyph/Petroglyph can rewind Ante below boss.minimumAnte (e.g. A4 The Serpent = 10,000)
  const small = blindRequirement(ante, 'small', 'none', 'blue', 'white');
  const mult = bossId === 'the_needle' ? 1 : bossId === 'the_wall' ? 4 : bossId === 'violet_vessel' ? 6 : 2;
  return small.ok ? small.target * mult : 600;
}

function parseSuitIdx(text: string): number | null {
  if (/\bSpades?\b/i.test(text)) return 0;
  if (/\bHearts?\b/i.test(text)) return 1;
  if (/\bDiamonds?\b/i.test(text)) return 2;
  if (/\bClubs?\b/i.test(text)) return 3;
  return null;
}

/** Pure TS public tooltip counter parser matching `audit/live-policy/public-counters-adapter.mjs`. */
export function parsePublicJokerTooltipCounters(
  rawCatalogId: string,
  effectText: string,
): Record<string, number | null> {
  const eff = String(effectText ?? '');
  if (!eff.trim() || /all abilities are disabled/i.test(eff)) return {};
  const id = normalizeCanonicalJokerId(ART_ID_TO_CATALOG.get(rawCatalogId) ?? rawCatalogId);
  const out: Record<string, number | null> = {};
  const set = (k: string, v: number) => {
    if (Number.isSafeInteger(v)) out[k] = v;
  };

  if (id === 'ramen') {
    const m = /^X(\d+(?:\.\d+)?)\s+Mult\b/i.exec(eff) ?? /Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff);
    if (m) set('x100', Math.round(Number(m[1]) * 100));
  } else if (X100_CURRENTLY.has(id)) {
    const m = /Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff);
    if (m) set('x100', Math.round(Number(m[1]) * 100));
    if (id === 'yorick') {
      const rem = /\[(\d+)\]|(\d+)\s+remaining/i.exec(eff);
      if (rem) set('remaining', Number(rem[1] ?? rem[2]));
    }
  } else if (id === 'green_joker') {
    const m = /Currently\s+\+?(\d+)\s+Mult/i.exec(eff);
    if (m) set('greenMult', Number(m[1]));
  } else if (MULT_CURRENTLY.has(id)) {
    const m = /Currently\s+\+?(\d+)\s+Mult/i.exec(eff);
    if (m) set('mult', Number(m[1]));
  } else if (CHIPS_CURRENTLY.has(id)) {
    const m = /Currently\s+\+?(\d+)\s+Chips/i.exec(eff);
    if (m) set('chips', Number(m[1]));
    if (id === 'castle') {
      const sm = /discarded\s+(Spades?|Hearts?|Diamonds?|Clubs?)\s+card/i.exec(eff);
      const s = sm ? parseSuitIdx(sm[1]!) : null;
      if (s !== null) set('suit', s);
    }
  } else if (id === 'ice_cream') {
    const m = /^\s*\+(\d+)\s+Chips\b/i.exec(eff) ?? /Currently\s+\+?(\d+)\s+Chips/i.exec(eff);
    if (m) set('chips', Number(m[1]));
  } else if (id === 'popcorn') {
    const m = /^\s*\+(\d+)\s+Mult\b/i.exec(eff) ?? /Currently\s+\+?(\d+)\s+Mult/i.exec(eff);
    if (m) set('mult', Number(m[1]));
  } else if (id === 'selzer') {
    const m = /next\s+(\d+)\s+hands?/i.exec(eff);
    if (m) set('hands', Number(m[1]));
  } else if (id === 'loyalty_card') {
    if (/\bactive\b/i.test(eff)) set('hands', 5);
    else {
      const m = /(\d+)\s+remaining/i.exec(eff);
      if (m) {
        const rem = Number(m[1]);
        if (Number.isSafeInteger(rem) && rem >= 0 && rem <= 5) set('hands', 5 - rem);
      }
    }
  } else if (id === 'rocket') {
    const m = /Earn\s+\$(\d+)\s+at\s+end\s+of\s+round/i.exec(eff);
    if (m) set('dollars', Number(m[1]));
  } else if (id === 'turtle_bean') {
    const m = /^\s*\+(\d+)\s+hand\s+size/i.exec(eff);
    if (m) set('hSize', Number(m[1]));
  } else if (id === 'ancient') {
    const s = parseSuitIdx(eff);
    if (s !== null) set('suit', s);
  } else if (id === 'mail') {
    const m = /discarded\s+(Ace|King|Queen|Jack|10|[2-9])\b/i.exec(eff);
    if (m) {
      const r = RANK_NUM[m[1]!.toLowerCase()];
      if (r !== undefined) set('rank', r);
    }
  } else if (id === 'idol') {
    const m = /\b(Ace|King|Queen|Jack|10|[2-9])\s+of\s+(Spades?|Hearts?|Diamonds?|Clubs?)\b/i.exec(eff);
    if (m) {
      const r = RANK_NUM[m[1]!.toLowerCase()];
      const s = parseSuitIdx(m[2]!);
      if (r !== undefined) set('rank', r);
      if (s !== null) set('suit', s);
    }
  } else if (id === 'invisible') {
    const m = /Currently\s+(\d+)\s*\/\s*2\b/i.exec(eff);
    if (m) set('rounds', Number(m[1]));
  } else if (id === 'todo_list') {
    const m = /poker\s+hand\s+is\s+a\s+(High Card|Pair|Two Pair|Three of a Kind|Straight|Flush|Full House|Four of a Kind|Straight Flush|Five of a Kind|Flush House|Flush Five)\b/i.exec(eff);
    if (m) {
      const idx = HAND_INDEX_BY_EN[m[1]!.toLowerCase()];
      if (idx !== undefined) set('handIndex', idx);
    }
  }
  return sortCounters(out);
}

/** Project a validated runtime `GameStateV02` onto the closed H1 `PublicDecisionState` (B8).
 * Strips ALL physical IDs, `runId`, `seed`, `revision`, timestamps, and deck draw order. */
export function projectPublicDecisionStateFromGameState(
  state: GameStateV02,
  ctx: PublicProjectionContext = {},
): PublicDecisionState {
  const phase: DecisionPhase = ctx.phase ?? (state.phase === 'shop' ? 'SHOP' : 'EXIT');
  const deckId = String(factVal(state.observed.deckId) ?? 'blue').toLowerCase();
  const stakeId = String(factVal(state.observed.stakeId) ?? 'white').toLowerCase();

  const nextBlind = factVal(state.observed.nextBlind);
  const visBoss = factVal(state.observed.visibleBoss);
  const ante = Math.min(8, Math.max(1, ctx.visibleAnte ?? nextBlind?.ante ?? visBoss?.ante ?? 1));
  const nextBlindKind: BlindKind = ctx.visibleNextBlindKind ?? nextBlind?.kind ?? 'small';
  const rawBoss = ctx.visibleBossId
    ?? (nextBlind?.kind === 'boss' ? factVal(nextBlind.bossId) : undefined)
    ?? factVal(visBoss?.bossId)
    ?? 'none';
  const bossId = resolveBossIdFromNameOrId(rawBoss);

  const fallbackNextReq = blindRequirement(ante, nextBlindKind, nextBlindKind === 'boss' ? bossId : 'none', 'blue', 'white');
  const nextBlindTarget = ctx.visibleNextBlindTarget
    ?? factVal(nextBlind?.target)
    ?? (nextBlindKind === 'boss' ? computeBossTargetFallback(ante, bossId) : (fallbackNextReq.ok ? fallbackNextReq.target : 300));
  const staleVisBossTarget = ctx.visibleAnte !== undefined
    && visBoss?.ante !== undefined
    && visBoss.ante !== ctx.visibleAnte;
  const bossTarget = ctx.visibleBossTarget
    ?? (staleVisBossTarget ? undefined : factVal(visBoss?.target))
    ?? (nextBlindKind === 'boss' ? nextBlindTarget : computeBossTargetFallback(ante, bossId));

  const money = factVal(state.observed.money) ?? 0;
  const res = state.observed.resources;
  const jctx = factVal(state.observed.jokerContext);
  const vouchers = [...new Set(factVal(state.observed.outOfScope)?.vouchers ?? [])].sort();

  const rawJokers: readonly JokerInstance[] = factVal(state.observed.jokers) ?? [];
  const jokers: PublicJokerEntry[] = rawJokers.map(j => {
    const canon = normalizeCanonicalJokerId(j.catalogId);
    const counters: Record<string, number | null> = {};
    for (const [ck, cf] of Object.entries(j.counters ?? {})) {
      counters[ck] = cf.status === 'known' ? cf.value : null;
    }
    return {
      catalogId: canon,
      edition: normEdition(factVal(j.edition)),
      stickers: [...(factVal(j.stickers) ?? [])].sort(),
      sellValue: factVal(j.sellValue) ?? (ALL_JOKER_FACTS[canon]?.sell ?? 2),
      counters: sortCounters(counters),
    };
  });

  const consumables: PublicConsumableEntry[] = (factVal(jctx?.consumables) ?? [])
    .map(c => {
      const canon = normalizeCanonicalConsumableId(c.catalogId);
      const kind = (CONSUMABLE_KINDS[canon] ?? c.kind ?? 'tarot') as PublicConsumableEntry['kind'];
      return {
        catalogId: canon,
        kind,
        edition: (c.edition === 'negative' ? 'negative' : 'base') as PublicConsumableEntry['edition'],
        sellValue: Number.isSafeInteger(c.sellValue) ? c.sellValue : (kind === 'spectral' ? 2 : 1),
      };
    })
    .sort((a, b) =>
      a.kind.localeCompare(b.kind)
      || a.catalogId.localeCompare(b.catalogId)
      || a.edition.localeCompare(b.edition)
      || (a.sellValue - b.sellValue));

  const hb = factVal(state.observed.handBases);
  const handCounts = jctx?.handCounts ?? {};
  const handsObj = {} as Record<HandId, PublicHandStat>;
  for (const hId of HAND_ORDER) {
    const [baseC, baseM] = HAND_BASES[hId];
    const hv = hb && 'values' in hb ? factVal(hb.values[hId]) : undefined;
    handsObj[hId] = {
      level: hv?.level ?? 1,
      chips: hv?.chips ?? baseC,
      mult: hv?.mult ?? baseM,
      played: factVal(handCounts[hId]) ?? 0,
    };
  }

  const rawDeck = currentDeckCards(state);
  const deck: PublicDeckCard[] | null = rawDeck
    ? rawDeck.map(c => ({
        rank: normRank(c.rank),
        suit: normSuit(c.suit),
        enhancement: normEnhancement(c.enhancement),
        edition: normCardEdition(c.edition),
        seal: normSeal(c.seal),
        extraChips: Number.isSafeInteger(c.extraChips) ? c.extraChips : 0,
      })).sort(comparePublicDeckCard)
    : null;

  const planetsUsed = factVal(jctx?.planetsUsed) ?? [];
  const history: PublicHistorySlice = {
    blindsSkipped: factVal(jctx?.blindsSkipped) ?? 0,
    tarotsUsed: factVal(jctx?.tarotsUsed) ?? 0,
    planetsUsedCount: planetsUsed.length,
    uniquePlanetsUsedCount: new Set(planetsUsed.map(p => normalizeCanonicalConsumableId(p))).size,
    startingDeckSize: factVal(jctx?.startingDeckSize) ?? 52,
    pendingTags: [...(factVal(jctx?.tags) ?? [])].sort(),
    grosMichelExtinct: Boolean(ctx.grosMichelExtinct || factVal(jctx?.grosMichelExtinct)),
  };

  let shop: PublicShopSlice | null = null;
  let anteVoucher: PublicShopVoucherOffer | null = ctx.anteVoucher !== undefined
    ? ctx.anteVoucher
    : state.anteVoucher
    ? { catalogId: state.anteVoucher.catalogId, price: factVal(state.anteVoucher.price) ?? 10 }
    : null;

  if (phase === 'SHOP') {
    const rawShop = factVal(state.observed.shop);
    const cardOffers: PublicShopCardOffer[] = (rawShop?.cardOffers ?? []).map((o): PublicShopCardOffer => {
      if (o.kind === 'joker') {
        const canon = normalizeCanonicalJokerId(o.catalogId);
        const ctrs: Record<string, number | null> = {};
        for (const [ck, cf] of Object.entries(o.counters ?? {})) {
          ctrs[ck] = cf.status === 'known' ? cf.value : null;
        }
        return {
          kind: 'joker',
          catalogId: canon,
          edition: normEdition(factVal(o.edition)),
          stickers: [...(factVal(o.stickers) ?? [])].sort(),
          price: factVal(o.price) ?? (ALL_JOKER_FACTS[canon]?.price ?? 4),
          couponed: Boolean(o.couponed),
          counters: sortCounters(ctrs),
        };
      }
      if (o.card) {
        const card: PublicDeckCard = {
          rank: normRank(o.card.rank),
          suit: normSuit(o.card.suit),
          enhancement: normEnhancement(o.card.enhancement),
          edition: normCardEdition(o.card.edition),
          seal: normSeal(o.card.seal),
          extraChips: Number.isSafeInteger(o.card.extraChips) ? o.card.extraChips : 0,
        };
        return {
          kind: 'playing_card',
          catalogId: 'playing_card',
          edition: normEdition(factVal(o.edition)),
          stickers: [],
          price: factVal(o.price) ?? 1,
          couponed: Boolean(o.couponed),
          counters: {},
          card,
        };
      }
      const canon = normalizeCanonicalConsumableId(o.catalogId);
      return {
        kind: 'consumable',
        catalogId: canon,
        edition: 'base',
        stickers: [],
        price: factVal(o.price) ?? 3,
        couponed: Boolean(o.couponed),
        counters: {},
      };
    }).sort(compareCardOffer);

    const voucherOffers: PublicShopVoucherOffer[] = (rawShop?.voucherOffers ?? [])
      .map(v => ({ catalogId: v.catalogId, price: factVal(v.price) ?? 10 }))
      .sort((a, b) => a.catalogId.localeCompare(b.catalogId) || (a.price - b.price));

    const packOffers: PublicShopPackOffer[] = (rawShop?.packOffers ?? [])
      .map(p => ({ catalogId: p.catalogId, price: factVal(p.price) ?? 4 }))
      .sort((a, b) => a.catalogId.localeCompare(b.catalogId) || (a.price - b.price));

    if (!anteVoucher && voucherOffers[0]) {
      anteVoucher = voucherOffers[0];
    }

    const visReroll = factVal(jctx?.visibleRerollCost);
    const baseReroll = factVal(jctx?.rerollCost) ?? 5;
    const freeRerolls = factVal(jctx?.freeRerolls) ?? (visReroll === 0 ? 1 : 0);
    shop = {
      rerollCost: visReroll ?? (freeRerolls > 0 ? 0 : baseReroll),
      freeRerolls,
      remainingShopSteps: Math.max(0, Math.min(10, ctx.remainingShopSteps ?? 10)),
      cardOffers,
      voucherOffers,
      packOffers,
    };
  }

  return {
    version: PUBLIC_DECISION_STATE_VERSION,
    phase,
    deckId,
    stakeId,
    ante,
    nextBlindKind,
    nextBlindTarget,
    bossId,
    bossTarget,
    money,
    resources: {
      handsPerRound: factVal(res.handsPerRound) ?? (deckId === 'blue' ? 5 : 4),
      discardsPerRound: factVal(res.discardsPerRound) ?? 3,
      handSize: factVal(res.handSize) ?? 8,
      jokerSlots: factVal(res.jokerSlots) ?? 5,
      consumableSlots: factVal(jctx?.consumableSlots) ?? 2,
    },
    jokers,
    consumables,
    vouchers,
    anteVoucher,
    hands: handsObj,
    deck,
    history,
    shop,
  };
}

function packCatalogIdFromKey(key: string): string {
  const m = /^p_(arcana|celestial|standard|spectral|buffoon)_(normal|jumbo|mega)_\d+$/.exec(key);
  return m ? `${m[1]}-${m[2]}` : key;
}

/** Pure TS projection directly from a BalatroBot sanitized `visible` + `tracker` snapshot.
 * Strictly H1-pure: ignores `tracker.runId`, `revision`, `deckSeq`, `card.id`, `sort_id`, and all
 * audit/CRN metadata. Reads real boss identity directly from `visible.blinds.boss.name` (fixing
 * the Hieroglyph + The Serpent proxy issue noted in Astra's delta audit). */
export function projectPublicDecisionStateFromVisible(
  visible: Record<string, unknown>,
  tracker: Record<string, unknown> | null = null,
  opts: {
    phase?: DecisionPhase | undefined;
    anteVoucherOverride?: PublicShopVoucherOffer | null | undefined;
    remainingShopSteps?: number | undefined;
    grosMichelExtinct?: boolean | undefined;
  } = {},
): PublicDecisionState {
  const v = visible as Record<string, any>;
  const tr = (tracker ?? {}) as Record<string, any>;
  const phase: DecisionPhase = opts.phase ?? (v.state === 'SHOP' ? 'SHOP' : 'EXIT');
  const deckId = String(v.deck ?? 'blue').toLowerCase();
  const stakeId = String(v.stake ?? 'white').toLowerCase();

  // Authoritative visible Ante (preserves Hieroglyph/Petroglyph rewinds unless stale post-Boss capture)
  const blindKinds: readonly BlindKind[] = ['small', 'big', 'boss'];
  const allUpcoming = blindKinds.every(k => v.blinds?.[k]?.status === 'UPCOMING');
  const lastCleared = tr.lastCleared as { ante?: number; kind?: BlindKind } | undefined;
  let nextBlindKind: BlindKind = 'small';
  if (phase === 'SHOP' && lastCleared?.kind && blindKinds.includes(lastCleared.kind)) {
    nextBlindKind = blindKinds[(blindKinds.indexOf(lastCleared.kind) + 1) % 3]!;
  } else {
    for (const k of blindKinds) {
      if (['SELECT', 'CURRENT'].includes(String(v.blinds?.[k]?.status ?? ''))) {
        nextBlindKind = k;
        break;
      }
    }
  }
  const staleBossPanel = phase === 'SHOP' && lastCleared?.kind === 'boss' && !allUpcoming;
  const ante = Math.min(
    8,
    Math.max(
      1,
      staleBossPanel && Number.isSafeInteger(lastCleared?.ante)
        ? (lastCleared!.ante! + 1)
        : Number.isSafeInteger(v.ante_num)
        ? Number(v.ante_num)
        : 1,
    ),
  );

  // Authoritative real boss ID directly from `visible.blinds.boss.name`!
  const bossId = resolveBossIdFromNameOrId(v.blinds?.boss?.name);
  const bossTarget = Number.isFinite(v.blinds?.boss?.score) && Number(v.blinds.boss.score) > 0
    ? Number(v.blinds.boss.score)
    : computeBossTargetFallback(ante, bossId);
  const rawNextScore = v.blinds?.[nextBlindKind]?.score;
  const fallbackNextReq = blindRequirement(ante, nextBlindKind, nextBlindKind === 'boss' ? bossId : 'none', 'blue', 'white');
  const nextBlindTarget = Number.isFinite(rawNextScore) && Number(rawNextScore) > 0
    ? Number(rawNextScore)
    : (nextBlindKind === 'boss' ? bossTarget : (fallbackNextReq.ok ? fallbackNextReq.target : 300));

  const money = Number.isFinite(v.money) ? Number(v.money) : 0;
  const vouchers = Object.keys((v.used_vouchers && typeof v.used_vouchers === 'object') ? v.used_vouchers : {}).sort();

  const rawJokers: any[] = Array.isArray(v.jokers?.cards) ? v.jokers.cards : [];
  const jokers: PublicJokerEntry[] = rawJokers
    .filter(c => c && !c.state?.hidden)
    .map(c => {
      const rawKey = String(c.key ?? 'j_joker');
      const canon = normalizeCanonicalJokerId(ART_ID_TO_CATALOG.get(rawKey) ?? rawKey);
      const ed = normEdition(c.modifier?.edition);
      const st: string[] = [];
      if (c.modifier?.eternal) st.push('eternal');
      if (Number(c.modifier?.perishable ?? 0) > 0) st.push('perishable');
      if (c.modifier?.rental) st.push('rental');
      const parsedCounters = parsePublicJokerTooltipCounters(rawKey, String(c.value?.effect ?? ''));
      return {
        catalogId: canon,
        edition: ed,
        stickers: st.sort(),
        sellValue: Number.isSafeInteger(c.cost?.sell) ? Number(c.cost.sell) : (ALL_JOKER_FACTS[canon]?.sell ?? 2),
        counters: parsedCounters,
      };
    });

  // Compute resources from deck + vouchers + owned jokers (matching `hydrateStateFromSnapshot`)
  const resBase = voucherResources(deckId, vouchers);
  const resDelta = jokerResourceDelta(jokers.map(j => j.catalogId));
  const beanHandBonus = jokers
    .filter(j => j.catalogId === 'turtle_bean')
    .reduce((s, j) => s + (j.counters.hSize ?? 5), 0);
  const handsPerRound = Number.isSafeInteger(v.round?.hands_left) && Number(v.round?.hands_played ?? 0) === 0
    ? Number(v.round.hands_left)
    : Math.max(1, resBase.hands + resDelta.hands);
  const discardsPerRound = Number.isSafeInteger(v.round?.discards_left) && Number(v.round?.discards_used ?? 0) === 0
    ? Number(v.round.discards_left)
    : Math.max(0, resBase.discards + resDelta.discards);
  const handSize = Number.isSafeInteger(v.hand?.limit) && Number(v.hand.limit) > 0
    ? Number(v.hand.limit)
    : Math.max(1, resBase.handSize + resDelta.handSize + beanHandBonus);
  const negJokers = jokers.filter(j => j.edition === 'negative').length;
  const jokerSlots = Number.isSafeInteger(v.jokers?.limit)
    ? Number(v.jokers.limit)
    : (resBase.jokerSlots + negJokers);
  const consumableSlots = Number.isSafeInteger(v.consumables?.limit)
    ? Number(v.consumables.limit)
    : voucherConsumableSlots(deckId, vouchers);

  const rawCons: any[] = Array.isArray(v.consumables?.cards) ? v.consumables.cards : [];
  const consumables: PublicConsumableEntry[] = rawCons
    .filter(c => c && !c.state?.hidden)
    .map(c => {
      const canon = normalizeCanonicalConsumableId(String(c.key ?? ''));
      const rawKind = String(c.set ?? '').toLowerCase();
      const kind = (CONSUMABLE_KINDS[canon]
        ?? (rawKind === 'planet' || rawKind === 'spectral' || rawKind === 'tarot' ? rawKind : 'tarot')) as PublicConsumableEntry['kind'];
      return {
        catalogId: canon,
        kind,
        edition: (normEdition(c.modifier?.edition) === 'negative' ? 'negative' : 'base') as PublicConsumableEntry['edition'],
        sellValue: Number.isSafeInteger(c.cost?.sell) ? Number(c.cost.sell) : (kind === 'spectral' ? 2 : 1),
      };
    })
    .sort((a, b) =>
      a.kind.localeCompare(b.kind)
      || a.catalogId.localeCompare(b.catalogId)
      || a.edition.localeCompare(b.edition)
      || (a.sellValue - b.sellValue));

  const handsObj = {} as Record<HandId, PublicHandStat>;
  for (const hId of HAND_ORDER) {
    const [baseC, baseM] = HAND_BASES[hId];
    const hRaw = v.hands?.[HAND_ID_TO_EN[hId]];
    handsObj[hId] = {
      level: Number.isSafeInteger(hRaw?.level) ? Number(hRaw.level) : 1,
      chips: Number.isSafeInteger(hRaw?.chips) ? Number(hRaw.chips) : baseC,
      mult: Number.isSafeInteger(hRaw?.mult) ? Number(hRaw.mult) : baseM,
      played: Number.isSafeInteger(hRaw?.played) ? Number(hRaw.played) : 0,
    };
  }

  let deck: PublicDeckCard[] | null = null;
  if (Array.isArray(v.deckMultiset)) {
    deck = (v.deckMultiset as any[]).map(e => ({
      rank: normRank(e.rank),
      suit: normSuit(e.suit),
      enhancement: normEnhancement(e.enhancement),
      edition: normCardEdition(e.edition),
      seal: normSeal(e.seal),
      extraChips: Number.isSafeInteger(e.bonus) ? Number(e.bonus) : (Number.isSafeInteger(e.extraChips) ? Number(e.extraChips) : 0),
    })).sort(comparePublicDeckCard);
  } else if (Array.isArray(tr.deckCards)) {
    deck = (tr.deckCards as any[]).map(e => ({
      rank: normRank(e.rank),
      suit: normSuit(e.suit),
      enhancement: normEnhancement(e.enhancement),
      edition: normCardEdition(e.edition),
      seal: normSeal(e.seal),
      extraChips: Number.isSafeInteger(e.extraChips) ? Number(e.extraChips) : 0,
    })).sort(comparePublicDeckCard);
  }

  const planetsUsed: string[] = Array.isArray(tr.planetsUsed) ? tr.planetsUsed.map((x: unknown) => normalizeCanonicalConsumableId(String(x))) : [];
  const rawPendingTags: string[] = Array.isArray(tr.pendingTags) ? tr.pendingTags.map((x: unknown) => {
    const k = String(x ?? '').trim().toLowerCase();
    return TAG_BY_NAME_LOWER.get(k) ?? String(x ?? '');
  }) : [];
  const history: PublicHistorySlice = {
    blindsSkipped: Number.isSafeInteger(tr.skips) ? Number(tr.skips) : 0,
    tarotsUsed: Number.isSafeInteger(tr.tarotsUsed) ? Number(tr.tarotsUsed) : 0,
    planetsUsedCount: planetsUsed.length,
    uniquePlanetsUsedCount: new Set(planetsUsed).size,
    startingDeckSize: 52,
    pendingTags: [...rawPendingTags].sort(),
    grosMichelExtinct: Boolean(opts.grosMichelExtinct),
  };

  let shop: PublicShopSlice | null = null;
  let anteVoucher: PublicShopVoucherOffer | null = opts.anteVoucherOverride !== undefined ? opts.anteVoucherOverride : null;

  if (phase === 'SHOP') {
    const rawShopCards: any[] = Array.isArray(v.shop?.cards) ? v.shop.cards : [];
    const cardOffers: PublicShopCardOffer[] = rawShopCards
      .filter(c => c && !c.state?.hidden)
      .map(c => {
        const price = Number.isSafeInteger(c.cost?.buy) ? Number(c.cost.buy) : 4;
        if (c.set === 'JOKER') {
          const rawKey = String(c.key ?? 'j_joker');
          const canon = normalizeCanonicalJokerId(ART_ID_TO_CATALOG.get(rawKey) ?? rawKey);
          const st: string[] = [];
          if (c.modifier?.eternal) st.push('eternal');
          if (c.modifier?.rental) st.push('rental');
          return {
            kind: 'joker' as const,
            catalogId: canon,
            edition: normEdition(c.modifier?.edition),
            stickers: st.sort(),
            price,
            couponed: price === 0,
            counters: parsePublicJokerTooltipCounters(rawKey, String(c.value?.effect ?? '')),
          };
        }
        if (c.set === 'DEFAULT' || c.set === 'ENHANCED') {
          const card: PublicDeckCard = {
            rank: normRank(c.value?.rank),
            suit: normSuit(c.value?.suit),
            enhancement: normEnhancement(c.modifier?.enhancement),
            edition: normCardEdition(c.modifier?.edition),
            seal: normSeal(c.modifier?.seal),
            extraChips: 0,
          };
          return {
            kind: 'playing_card' as const,
            catalogId: 'playing_card',
            edition: normEdition(c.modifier?.edition),
            stickers: [],
            price,
            couponed: price === 0,
            counters: {},
            card,
          };
        }
        return {
          kind: 'consumable' as const,
          catalogId: normalizeCanonicalConsumableId(String(c.key ?? '')),
          edition: 'base' as const,
          stickers: [],
          price,
          couponed: price === 0,
          counters: {},
        };
      })
      .sort(compareCardOffer);

    const voucherOffers: PublicShopVoucherOffer[] = (Array.isArray(v.vouchers?.cards) ? v.vouchers.cards : [])
      .filter((vc: any) => vc && !vc.state?.hidden)
      .map((vc: any) => ({
        catalogId: String(vc.key ?? ''),
        price: Number.isSafeInteger(vc.cost?.buy) ? Number(vc.cost.buy) : 10,
      }))
      .sort((a: PublicShopVoucherOffer, b: PublicShopVoucherOffer) => a.catalogId.localeCompare(b.catalogId) || (a.price - b.price));

    const packOffers: PublicShopPackOffer[] = (Array.isArray(v.packs?.cards) ? v.packs.cards : [])
      .filter((pk: any) => pk && !pk.state?.hidden)
      .map((pk: any) => ({
        catalogId: packCatalogIdFromKey(String(pk.key ?? '')),
        price: Number.isSafeInteger(pk.cost?.buy) ? Number(pk.cost.buy) : 4,
      }))
      .sort((a: PublicShopPackOffer, b: PublicShopPackOffer) => a.catalogId.localeCompare(b.catalogId) || (a.price - b.price));

    if (!anteVoucher && voucherOffers[0]) {
      anteVoucher = voucherOffers[0];
    }

    const rerollBase = Math.max(0, 5 - 2 * ['v_reroll_surplus', 'v_reroll_glut'].filter(vk => vouchers.includes(vk)).length);
    const visReroll = Number.isSafeInteger(v.round?.reroll_cost) ? Number(v.round.reroll_cost) : rerollBase;
    const chaosCount = jokers.filter(j => j.catalogId === 'chaos').length;
    shop = {
      rerollCost: visReroll,
      freeRerolls: visReroll === 0 ? Math.max(1, chaosCount) : 0,
      remainingShopSteps: Math.max(0, Math.min(10, opts.remainingShopSteps ?? 10)),
      cardOffers,
      voucherOffers,
      packOffers,
    };
  }

  return {
    version: PUBLIC_DECISION_STATE_VERSION,
    phase,
    deckId,
    stakeId,
    ante,
    nextBlindKind,
    nextBlindTarget,
    bossId,
    bossTarget,
    money,
    resources: {
      handsPerRound,
      discardsPerRound,
      handSize,
      jokerSlots,
      consumableSlots,
    },
    jokers,
    consumables,
    vouchers,
    anteVoucher,
    hands: handsObj,
    deck,
    history,
    shop,
  };
}

/** Bidirectional bridge between SimWorld (backed by GameStateV02 + src/rules/*) and BalatroBot
 * `visible` snapshots consumed by `P1-2A.1`, `joker_order.mjs`, `consumables.mjs`, `verdant_leaf.mjs`,
 * `sweep.mjs` (`pickDeterministicPack`, `mapAdvisorShopAction`), and `adaptLiveState`. */
import { ALL_JOKER_FACTS } from '../../../dist/src/catalog/all-joker-facts.js';
import { BOSS_CATALOG } from '../../../dist/src/catalog/bosses.js';
import { blindRequirement, SUIT_DEBUFF_BOSSES } from '../../../dist/src/catalog/blinds.js';
import { CONSUMABLE_KINDS } from '../../../dist/src/catalog/generation-jokers.js';
import { HAND_BASES, RANKS, standardDeck } from '../../../dist/src/catalog/initial.js';
import { counterSpecs, initialCounters } from '../../../dist/src/catalog/joker-counters.js';
import { jokerResourceDelta } from '../../../dist/src/catalog/joker-resources.js';
import { TAGS } from '../../../dist/src/catalog/tags.js';
import { VOUCHER_CATALOG } from '../../../dist/src/catalog/voucher-catalog.js';
import { voucherConsumableSlots, voucherResources } from '../../../dist/src/catalog/vouchers.js';
import { createNewRun } from '../../../dist/src/run/start.js';
import { PLANET_HANDS } from '../../../dist/src/rules/planet.js';
import { quoteShopPrice } from '../../../dist/src/rules/shop-pricing.js';
import { normalizeCanonicalJokerId } from '../../../dist/src/advisor/shadow22/contract.js';
import { normalizeCanonicalConsumableId } from '../../../dist/src/advisor/shadow22/pool.js';
import { canonicalDeckCardsFromMultiset, parseCardPermanentBonus } from '../../../tools/playtest-visible-state.mjs';
import { parseBalatroBotJokerTooltip } from '../../live-policy/public-counters-adapter.mjs';

export const HAND_ID_TO_EN = Object.freeze({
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

export const HAND_EN_TO_ID = Object.freeze(
  Object.fromEntries(Object.entries(HAND_ID_TO_EN).map(([id, name]) => [name, id])),
);

export const HAND_ORDER = Object.freeze(Object.keys(HAND_BASES));

const SUIT_NAME = Object.freeze(['Spades', 'Hearts', 'Diamonds', 'Clubs']);
const RANK_NAME = Object.freeze({
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10',
  11: 'Jack', 12: 'Queen', 13: 'King', 14: 'Ace',
});

export const TAG_ID_TO_EN_NAME = Object.freeze({
  tag_uncommon: 'Uncommon Tag',
  tag_rare: 'Rare Tag',
  tag_negative: 'Negative Tag',
  tag_foil: 'Foil Tag',
  tag_holo: 'Holo Tag',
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
});

const TAG_EN_TO_ID = (() => {
  const m = Object.create(null);
  for (const [id, en] of Object.entries(TAG_ID_TO_EN_NAME)) {
    m[en.toLowerCase()] = id;
  }
  m['skip tag'] = 'tag_skip';
  m['top-up tag'] = 'tag_top_up';
  m['top up tag'] = 'tag_top_up';
  return Object.freeze(m);
})();

const BOSS_BY_ID = new Map(BOSS_CATALOG.map(b => [b.id, b]));
const BOSS_BY_NAME = new Map(BOSS_CATALOG.map(b => [b.nameEn.toLowerCase(), b]));
const VOUCHER_BY_ID = new Map(VOUCHER_CATALOG.map(v => [v.id, v]));

const factVal = fact => (fact?.status === 'known' ? fact.value : undefined);
export const knownFact = value => ({ status: 'known', source: 'manual', value });
export const presetFact = value => ({ status: 'known', source: 'confirmedPreset', value });

function apiEdition(ed) {
  const low = String(ed ?? 'base').toLowerCase();
  if (low === 'holographic' || low === 'holo') return 'HOLO';
  if (low === 'foil') return 'FOIL';
  if (low === 'polychrome') return 'POLYCHROME';
  if (low === 'negative') return 'NEGATIVE';
  return undefined;
}

function internalEdition(raw) {
  const up = String(raw ?? 'NONE').trim().toUpperCase();
  if (up === 'HOLO' || up === 'HOLOGRAPHIC') return 'holographic';
  if (up === 'FOIL') return 'foil';
  if (up === 'POLYCHROME') return 'polychrome';
  if (up === 'NEGATIVE') return 'negative';
  return 'base';
}

function internalEnhancement(raw) {
  const up = String(raw ?? 'NONE').trim().toUpperCase();
  const map = { NONE: 'none', BONUS: 'bonus', MULT: 'mult', WILD: 'wild', GLASS: 'glass', STEEL: 'steel', STONE: 'stone', GOLD: 'gold', LUCKY: 'lucky' };
  return map[up] ?? 'none';
}

function internalSeal(raw) {
  const up = String(raw ?? 'NONE').trim().toUpperCase();
  const map = { NONE: 'none', GOLD: 'gold', RED: 'red', BLUE: 'blue', PURPLE: 'purple' };
  return map[up] ?? 'none';
}

function apiEnhancement(enh) {
  const low = String(enh ?? 'none').toLowerCase();
  return low === 'none' ? undefined : low.toUpperCase();
}

function apiSeal(seal) {
  const low = String(seal ?? 'none').toLowerCase();
  return low === 'none' ? undefined : low.toUpperCase();
}

export function jokerArtId(catalogId) {
  const canon = normalizeCanonicalJokerId(catalogId);
  return ALL_JOKER_FACTS[canon]?.artId ?? `j_${canon}`;
}

export function packKeyFromCatalogId(catalogId) {
  const [family, size] = String(catalogId).split('-');
  return `p_${family}_${size}_1`;
}

export function packCatalogIdFromKey(key) {
  const m = /^p_(arcana|celestial|standard|spectral|buffoon)_(normal|jumbo|mega)_\d+$/.exec(String(key ?? ''));
  return m ? `${m[1]}-${m[2]}` : null;
}

/** Synthesize Balatro 1.0.1o-compatible English tooltip effect text for a joker instance so
 * `extractBalatroBotPublicCounters`, `joker_order.mjs`, and `round-adapter.mjs` observe exact counters. */
export function buildJokerEffectText(joker, debuffed = false, world = null) {
  if (debuffed) return 'All abilities are disabled';
  const id = normalizeCanonicalJokerId(joker.catalogId);
  const c = key => factVal(joker.counters?.[key]);
  const fmtX = x100 => Number((x100 / 100).toFixed(2));
  const state = world?.state ?? null;
  const deckCards = state ? (factVal(state.observed.deck)?.cards ?? []) : [];
  const jokersAll = state ? (factVal(state.observed.jokers) ?? []) : [];
  const jctx = state ? (factVal(state.observed.jokerContext) ?? {}) : {};
  const moneyNow = state ? (factVal(state.observed.money) ?? 0) : 0;

  switch (id) {
    case 'ramen': {
      const x100 = c('x100') ?? 200;
      return `X${fmtX(x100)} Mult, loses X0.01 Mult per card discarded`;
    }
    case 'hologram':
    case 'constellation':
    case 'vampire':
    case 'campfire':
    case 'obelisk':
    case 'madness':
    case 'lucky_cat':
    case 'glass':
    case 'caino':
    case 'hit_the_road': {
      const x100 = c('x100') ?? 100;
      return `Gains XMult (Currently X${fmtX(x100)} Mult)`;
    }
    case 'yorick': {
      const x100 = c('x100') ?? 100;
      const rem = c('remaining') ?? 23;
      return `Gains X1 Mult every 23 [${rem}] cards discarded (Currently X${fmtX(x100)} Mult)`;
    }
    case 'green_joker': {
      const m = c('greenMult') ?? 0;
      return `+1 Mult per hand played, -1 Mult per discard (Currently +${m} Mult)`;
    }
    case 'ride_the_bus':
    case 'red_card':
    case 'flash':
    case 'ceremonial':
    case 'trousers': {
      const m = c('mult') ?? 0;
      return `Gains Mult (Currently +${m} Mult)`;
    }
    case 'runner':
    case 'square':
    case 'wee': {
      const ch = c('chips') ?? 0;
      return `Gains Chips (Currently +${ch} Chips)`;
    }
    case 'castle': {
      const ch = c('chips') ?? 0;
      const suit = SUIT_NAME[c('suit') ?? 0] ?? 'Spades';
      return `This Joker gains +3 Chips per discarded ${suit} card (Currently +${ch} Chips)`;
    }
    case 'ice_cream': {
      const ch = c('chips') ?? 100;
      return `+${ch} Chips, -5 Chips for every hand played`;
    }
    case 'popcorn': {
      const m = c('mult') ?? 20;
      return `+${m} Mult, -4 Mult per round played`;
    }
    case 'selzer': {
      const h = c('hands') ?? 10;
      return `Retrigger all cards played for the next ${h} hands`;
    }
    case 'loyalty_card': {
      const h = c('hands') ?? 0;
      const rem = 5 - (h % 6);
      return rem === 0 ? 'X4 Mult every 6 hands played (loyalty active!)' : `X4 Mult every 6 hands played (${rem} remaining)`;
    }
    case 'rocket': {
      const d = c('dollars') ?? 1;
      return `Earn $${d} at end of round`;
    }
    case 'turtle_bean': {
      const h = c('hSize') ?? 5;
      return `+${h} hand size, reduces by 1 every round`;
    }
    case 'ancient': {
      const suit = SUIT_NAME[c('suit') ?? 0] ?? 'Spades';
      return `Each played card with ${suit} gives X1.5 Mult when scored`;
    }
    case 'mail': {
      const r = RANK_NAME[c('rank') ?? 14] ?? 'Ace';
      return `Earn $5 for each discarded ${r}, rank changes every round`;
    }
    case 'idol': {
      const r = RANK_NAME[c('rank') ?? 14] ?? 'Ace';
      const suit = SUIT_NAME[c('suit') ?? 0] ?? 'Spades';
      return `Each played ${r} of ${suit} gives X2 Mult when scored`;
    }
    case 'invisible': {
      const rounds = c('rounds') ?? 0;
      return `After 2 rounds, sell this card to Duplicate a random Joker (Currently ${rounds}/2)`;
    }
    case 'todo_list': {
      const idx = c('handIndex') ?? 1;
      const handId = HAND_ORDER[idx] ?? 'pair';
      const en = HAND_ID_TO_EN[handId] ?? 'Pair';
      return `Earn $4 if poker hand is a ${en}, poker hand changes at end of round`;
    }
    case 'blue_joker': {
      const rem = world?.activeRound?.round?.remaining?.length ?? deckCards.length;
      return `+2 Chips for each remaining card in deck (Currently +${2 * rem} Chips)`;
    }
    case 'fortune_teller': {
      const t = factVal(jctx.tarotsUsed) ?? 0;
      return `+1 Mult per Tarot card used this run (Currently +${t} Mult)`;
    }
    case 'steel_joker': {
      const n = deckCards.filter(card => card.enhancement === 'steel').length;
      return `Gives X0.2 Mult for each Steel Card in your full deck (Currently X${Number((1 + 0.2 * n).toFixed(2))} Mult)`;
    }
    case 'throwback': {
      const sk = factVal(jctx.blindsSkipped) ?? 0;
      return `X0.25 Mult for each Blind skipped this run (Currently X${Number((1 + 0.25 * sk).toFixed(2))} Mult)`;
    }
    case 'stone': {
      const n = deckCards.filter(card => card.enhancement === 'stone').length;
      return `Gives +25 Chips for each Stone Card in your full deck (Currently +${25 * n} Chips)`;
    }
    case 'erosion': {
      const startSize = factVal(jctx.startingDeckSize) ?? 52;
      const diff = Math.max(0, startSize - deckCards.length);
      return `+4 Mult for each card below ${startSize} in your full deck (Currently +${4 * diff} Mult)`;
    }
    case 'drivers_license': {
      const enh = deckCards.filter(card => card.enhancement && card.enhancement !== 'none').length;
      return `X3 Mult if you have at least 16 Enhanced cards in your full deck (Currently ${enh}) (${enh}/16)`;
    }
    case 'swashbuckler': {
      const sum = jokersAll
        .filter(other => other.instanceId !== joker.instanceId)
        .reduce((acc, other) => acc + (factVal(other.sellValue) ?? 0), 0);
      return `Adds the sell value of all other owned Jokers to Mult (Currently +${sum} Mult)`;
    }
    case 'bull': {
      return `+2 Chips for each $1 you have (Currently +${2 * Math.max(0, moneyNow)} Chips)`;
    }
    case 'bootstraps': {
      return `+2 Mult for every $5 you have (Currently +${2 * Math.floor(Math.max(0, moneyNow) / 5)} Mult)`;
    }
    case 'abstract_joker': {
      return `+3 Mult for each Joker card (Currently +${3 * jokersAll.length} Mult)`;
    }
    case 'stencil': {
      const slots = state ? (factVal(state.observed.resources.jokerSlots) ?? 5) : 5;
      const nonStencil = jokersAll.filter(other => other.catalogId !== 'stencil').length;
      const x = Math.max(1, slots - nonStencil);
      return `X1 Mult for each empty Joker slot (Currently X${x} Mult)`;
    }
    case 'joker': return '+4 Mult';
    case 'half_joker': return '+20 Mult if played hand contains 3 or fewer cards';
    case 'gros_michel': return '+15 Mult';
    case 'cavendish': return 'X3 Mult';
    case 'photograph': return 'First played face card gives X2 Mult when scored';
    case 'card_sharp': return 'X3 Mult if played poker hand has already been played this round';
    case 'blackboard': return 'X3 Mult if all cards held in hand are Spades or Clubs';
    default: {
      const fact = ALL_JOKER_FACTS[id];
      return fact?.name ?? id;
    }
  }
}

function buildPlayingCardEffectText(card, debuffed = false) {
  if (debuffed) return 'All abilities are disabled';
  const rIdx = RANKS.indexOf(card.rank);
  const baseChips = card.rank === 'A' ? 11 : Math.min(10, rIdx + 2);
  const totalChips = (card.enhancement === 'stone' ? 50 : baseChips) + (card.extraChips ?? 0);
  const parts = [`+${totalChips} chips`];
  if (card.enhancement === 'bonus') parts.push('+30 extra chips');
  if (card.extraChips > 0 && card.enhancement !== 'none' && card.enhancement !== 'stone') {
    parts.push(`+${card.extraChips + (card.enhancement === 'bonus' ? 30 : 0)} extra chips`);
  }
  return parts.join(', ');
}

function visibleCardFromDeckCard(card, apiId, { hidden = false, debuffed = false, forced = false } = {}) {
  if (hidden) return { id: apiId, state: { hidden: true, ...(forced ? { forced: true } : {}) } };
  const enh = apiEnhancement(card.enhancement);
  const ed = apiEdition(card.edition);
  const seal = apiSeal(card.seal);
  const modifier = {
    ...(enh ? { enhancement: enh } : {}),
    ...(ed ? { edition: ed } : {}),
    ...(seal ? { seal } : {}),
  };
  return {
    id: apiId,
    key: `${card.suit}_${card.rank === '10' ? 'T' : card.rank}`,
    set: enh ? 'ENHANCED' : 'DEFAULT',
    label: `${card.rank}${card.suit}`,
    value: {
      rank: card.rank === '10' ? 'T' : card.rank,
      suit: card.suit,
      effect: buildPlayingCardEffectText(card, debuffed),
    },
    modifier,
    state: {
      hidden: false,
      debuff: Boolean(debuffed),
      ...(forced ? { forced: true } : {}),
    },
  };
}

function visibleJokerCard(joker, apiId, { hidden = false, debuffed = false, world = null } = {}) {
  if (hidden) return { id: apiId, state: { hidden: true } };
  const canon = normalizeCanonicalJokerId(joker.catalogId);
  const fact = ALL_JOKER_FACTS[canon];
  const stickers = factVal(joker.stickers) ?? [];
  const ed = apiEdition(factVal(joker.edition) ?? 'base');
  return {
    id: apiId,
    key: jokerArtId(canon),
    set: 'JOKER',
    label: fact?.name ?? canon,
    cost: {
      buy: fact?.price ?? 4,
      sell: factVal(joker.sellValue) ?? fact?.sell ?? 2,
    },
    value: {
      effect: buildJokerEffectText(joker, debuffed, world),
    },
    modifier: {
      ...(ed ? { edition: ed } : {}),
      eternal: stickers.includes('eternal'),
      perishable: stickers.includes('perishable') ? (factVal(joker.counters?.perishTally) ?? 5) : 0,
      rental: stickers.includes('rental'),
    },
    state: {
      hidden: false,
      debuff: Boolean(debuffed),
    },
  };
}

function visibleConsumableCard(cons, apiId) {
  const canon = normalizeCanonicalConsumableId(cons.catalogId);
  const kind = (CONSUMABLE_KINDS[canon] ?? cons.kind ?? 'tarot').toUpperCase();
  const ed = apiEdition(cons.edition ?? 'base');
  return {
    id: apiId,
    key: canon,
    set: kind,
    label: canon,
    cost: {
      buy: kind === 'SPECTRAL' ? 4 : 3,
      sell: cons.sellValue ?? 1,
    },
    modifier: {
      ...(ed ? { edition: ed } : {}),
    },
    state: { hidden: false, debuff: false },
  };
}

function buildBetweenRoundDeckMultiset(cards) {
  const SUIT_ORDER = { S: 0, H: 1, D: 2, C: 3 };
  const RANK_ORDER = Object.fromEntries(RANKS.map((r, i) => [r, i]));
  const ENH_ORDER = { none: 0, bonus: 1, mult: 2, wild: 3, glass: 4, steel: 5, stone: 6, gold: 7, lucky: 8 };
  const ED_ORDER = { base: 0, foil: 1, holographic: 2, polychrome: 3, negative: 4 };
  const SEAL_ORDER = { none: 0, gold: 1, red: 2, blue: 3, purple: 4 };
  return cards.map(c => ({
    suit: c.suit,
    rank: c.rank,
    enhancement: c.enhancement ?? 'none',
    edition: c.edition === 'holo' ? 'holographic' : (c.edition ?? 'base'),
    seal: c.seal ?? 'none',
    bonus: Number.isSafeInteger(c.extraChips) ? c.extraChips : 0,
  })).sort((a, b) =>
    (SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit])
    || (RANK_ORDER[a.rank] - RANK_ORDER[b.rank])
    || (ENH_ORDER[a.enhancement] - ENH_ORDER[b.enhancement])
    || (ED_ORDER[a.edition] - ED_ORDER[b.edition])
    || (SEAL_ORDER[a.seal] - SEAL_ORDER[b.seal])
    || (a.bonus - b.bonus));
}

function buildHandsTable(state) {
  const hb = factVal(state.observed.handBases);
  const jctx = factVal(state.observed.jokerContext) ?? {};
  const counts = jctx.handCounts ?? {};
  const roundCounts = jctx.roundHandCounts ?? {};
  const out = {};
  for (const handId of HAND_ORDER) {
    const en = HAND_ID_TO_EN[handId];
    const [baseC, baseM] = HAND_BASES[handId];
    let level = 1;
    let chips = baseC;
    let mult = baseM;
    if (hb && 'values' in hb && hb.values[handId]?.status === 'known') {
      const v = hb.values[handId].value;
      level = v.level;
      chips = v.chips;
      mult = v.mult;
    }
    out[en] = {
      level,
      chips,
      mult,
      played: factVal(counts[handId]) ?? 0,
      played_this_round: factVal(roundCounts[handId]) ?? 0,
    };
  }
  return out;
}

function blindStatusMap(world) {
  const ante = world.ante;
  const phase = world.phase;
  const order = ['small', 'big', 'boss'];
  const curIdx = order.indexOf(world.currentBlindKind);
  const bossDef = BOSS_BY_ID.get(world.currentAnteBossId) ?? BOSS_CATALOG[0];
  const blinds = {};
  for (let i = 0; i < 3; i++) {
    const kind = order[i];
    const req = blindRequirement(ante, kind, kind === 'boss' ? bossDef.id : 'none', 'blue', 'white');
    let score = req.ok ? req.target : 300;
    if (!req.ok && kind === 'boss') {
      // Hieroglyph/Petroglyph can rewind Ante below boss.minimumAnte (e.g. The Serpent minAnte=5 at Ante 4):
      // Balatro 1.0.1o computes boss target as smallBlindBase(ante) * bossMultiplier (exact 10,000 for A4 Serpent).
      const smallReq = blindRequirement(ante, 'small', 'none', 'blue', 'white');
      const mult = bossDef.id === 'the_needle' ? 1 : bossDef.id === 'the_wall' ? 4 : bossDef.id === 'violet_vessel' ? 6 : 2;
      if (smallReq.ok) score = smallReq.target * mult;
    }
    let status = 'UPCOMING';
    if (phase === 'BLIND_SELECT') {
      status = i < curIdx ? (world.skippedKindsThisAnte.has(kind) ? 'SKIPPED' : 'DEFEATED')
        : i === curIdx ? 'SELECT'
        : 'UPCOMING';
    } else if (phase === 'SELECTING_HAND' || phase === 'ROUND_EVAL') {
      status = i < curIdx ? (world.skippedKindsThisAnte.has(kind) ? 'SKIPPED' : 'DEFEATED')
        : i === curIdx ? 'CURRENT'
        : 'UPCOMING';
    } else if (phase === 'SHOP' || phase === 'SMODS_BOOSTER_OPENED') {
      status = i < curIdx ? (world.skippedKindsThisAnte.has(kind) ? 'SKIPPED' : 'DEFEATED') : 'UPCOMING';
    } else {
      status = i === curIdx ? 'CURRENT' : i < curIdx ? 'DEFEATED' : 'UPCOMING';
    }
    const tagId = kind === 'small' ? world.anteTags.small : kind === 'big' ? world.anteTags.big : null;
    blinds[kind] = {
      type: kind.toUpperCase(),
      name: kind === 'small' ? 'Small Blind' : kind === 'big' ? 'Big Blind' : bossDef.nameEn,
      status,
      score,
      ...(tagId ? { tag_name: TAG_ID_TO_EN_NAME[tagId] ?? tagId } : {}),
      ...(kind === 'boss' && bossDef.id === 'the_ox' && world.oxTargetHand ? { effect: `Playing a ${HAND_ID_TO_EN[world.oxTargetHand]} sets money to $0` } : {}),
    };
  }
  return blinds;
}

export function isCardDebuffedInSimRound(card, world) {
  if (card.debuff) return true;
  if (!world.activeRound || world.activeRound.bossDisabled) return false;
  const boss = world.activeRound.bossId;
  if (!boss || boss === 'none') return false;
  const jokers = factVal(world.state.observed.jokers) ?? [];
  const hasSmeared = jokers.some(j => j.catalogId === 'smeared');
  const hasPareidolia = jokers.some(j => j.catalogId === 'pareidolia');
  const bossSuit = SUIT_DEBUFF_BOSSES[boss];
  if (bossSuit) {
    if (card.enhancement === 'stone') return false;
    if (card.enhancement === 'wild') return true;
    if (hasSmeared) {
      return (['S', 'C'].includes(card.suit)) === (['S', 'C'].includes(bossSuit));
    }
    return card.suit === bossSuit;
  }
  if (boss === 'the_plant') {
    return hasPareidolia || (card.enhancement !== 'stone' && ['J', 'Q', 'K'].includes(card.rank));
  }
  if (boss === 'the_pillar') {
    return world.playedCardIdsThisAnte.has(card.instanceId);
  }
  if (boss === 'verdant_leaf' && !world.activeRound.verdantLeafCleared) {
    return true;
  }
  return false;
}

/** Build a BalatroBot-compatible H1-sanitized `visible` snapshot from the authoritative `SimWorld`. */
export function buildVisibleFromWorld(world) {
  const s = world.state;
  const jokers = factVal(s.observed.jokers) ?? [];
  const jctx = factVal(s.observed.jokerContext) ?? {};
  const consumables = factVal(jctx.consumables) ?? [];
  const consLimit = factVal(jctx.consumableSlots) ?? 2;
  const jokerLimit = factVal(s.observed.resources.jokerSlots) ?? 5;
  const vouchers = factVal(s.observed.outOfScope)?.vouchers ?? [];
  const deckCards = factVal(s.observed.deck)?.cards ?? [];
  const money = factVal(s.observed.money) ?? 0;

  const isAmberAcorn = world.phase === 'SELECTING_HAND'
    && world.activeRound?.bossId === 'amber_acorn'
    && !world.activeRound?.bossDisabled;
  const crimsonDebuffedId = world.phase === 'SELECTING_HAND'
    && world.activeRound?.bossId === 'crimson_heart'
    && !world.activeRound?.bossDisabled
    ? world.activeRound.crimsonDebuffedJokerId
    : null;

  const visJokers = jokers.map(j => visibleJokerCard(j, world.ensureApiId(j.instanceId), {
    hidden: isAmberAcorn,
    debuffed: crimsonDebuffedId === j.instanceId,
    world,
  }));

  const visCons = consumables.map(c => visibleConsumableCard(c, world.ensureApiId(c.instanceId)));

  let visHand = [];
  if (world.phase === 'SELECTING_HAND' && world.activeRound) {
    const byId = new Map(deckCards.map(c => [c.instanceId, c]));
    visHand = world.activeRound.round.hand.map(cardId => {
      const card = byId.get(cardId);
      const hidden = world.activeRound.hiddenHandIds.has(cardId);
      const debuffed = card ? isCardDebuffedInSimRound(card, world) : false;
      const forced = world.activeRound.forcedCardId === cardId;
      return visibleCardFromDeckCard(card, world.ensureApiId(cardId), { hidden, debuffed, forced });
    });
  } else if (world.phase === 'SMODS_BOOSTER_OPENED' && world.openPack?.handCardIds?.length) {
    const byId = new Map(deckCards.map(c => [c.instanceId, c]));
    visHand = world.openPack.handCardIds.map(cardId => {
      const card = byId.get(cardId);
      return visibleCardFromDeckCard(card, world.ensureApiId(cardId), { hidden: false, debuffed: false });
    });
  }

  const visShopCards = [];
  const visVouchers = [];
  const visPacks = [];
  if (world.phase === 'SHOP' && s.observed.shop.status === 'known') {
    const shop = s.observed.shop.value;
    for (const o of shop.cardOffers) {
      const apiId = world.apiIdFromOfferId(o.offerId);
      const buyPrice = factVal(o.price) ?? 0;
      if (o.kind === 'joker') {
        const canon = normalizeCanonicalJokerId(o.catalogId);
        const fact = ALL_JOKER_FACTS[canon];
        const ed = factVal(o.edition) ?? 'base';
        const st = factVal(o.stickers) ?? [];
        const q = quoteShopPrice(s, { kind: 'joker', catalogId: canon, edition: ed, stickers: st, couponed: Boolean(o.couponed) });
        const sellPrice = q.sellValue.status === 'known' ? q.sellValue.value : Math.max(1, Math.floor(buyPrice / 2));
        const apiEd = apiEdition(ed);
        visShopCards.push({
          id: apiId,
          key: jokerArtId(canon),
          set: 'JOKER',
          label: fact?.name ?? canon,
          cost: { buy: buyPrice, sell: sellPrice },
          value: { effect: buildJokerEffectText({ catalogId: canon, counters: o.counters ?? {} }) },
          modifier: { ...(apiEd ? { edition: apiEd } : {}), eternal: st.includes('eternal'), perishable: 0, rental: st.includes('rental') },
          state: { hidden: false, debuff: false },
        });
      } else if (o.card) {
        const c = o.card;
        visShopCards.push({
          ...visibleCardFromDeckCard(c, apiId),
          cost: { buy: buyPrice, sell: 1 },
        });
      } else {
        const canon = normalizeCanonicalConsumableId(o.catalogId);
        const kind = (CONSUMABLE_KINDS[canon] ?? 'tarot').toUpperCase();
        visShopCards.push({
          id: apiId,
          key: canon,
          set: kind,
          label: o.label || canon,
          cost: { buy: buyPrice, sell: Math.max(1, Math.floor(buyPrice / 2)) },
          modifier: {},
          state: { hidden: false, debuff: false },
        });
      }
    }
    for (const v of shop.voucherOffers ?? []) {
      const apiId = world.apiIdFromOfferId(v.offerId);
      const def = VOUCHER_BY_ID.get(v.catalogId);
      visVouchers.push({
        id: apiId,
        key: v.catalogId,
        set: 'VOUCHER',
        label: def?.name ?? v.catalogId,
        cost: { buy: factVal(v.price) ?? 10, sell: 0 },
        state: { hidden: false, debuff: false },
      });
    }
    for (const p of shop.packOffers ?? []) {
      const apiId = world.apiIdFromOfferId(p.offerId);
      visPacks.push({
        id: apiId,
        key: packKeyFromCatalogId(p.catalogId),
        set: 'BOOSTER',
        label: p.catalogId,
        cost: { buy: factVal(p.price) ?? 4, sell: 0 },
        state: { hidden: false, debuff: false },
      });
    }
  }

  let visPackArea = { count: 0, limit: 0, cards: [] };
  if (world.phase === 'SMODS_BOOSTER_OPENED' && world.openPack) {
    const entries = world.openPack.entries.map(e => {
      const apiId = world.ensureApiId(e.entryId);
      if (e.kind === 'joker') {
        const canon = normalizeCanonicalJokerId(e.catalogId);
        const fact = ALL_JOKER_FACTS[canon];
        const ed = e.edition ?? 'base';
        const q = quoteShopPrice(s, { kind: 'joker', catalogId: canon, edition: ed, stickers: e.stickers ?? [] });
        const apiEd = apiEdition(ed);
        return {
          id: apiId,
          key: jokerArtId(canon),
          set: 'JOKER',
          label: fact?.name ?? canon,
          cost: { buy: 0, sell: q.sellValue.status === 'known' ? q.sellValue.value : (fact?.sell ?? 2) },
          value: { effect: buildJokerEffectText({ catalogId: canon, counters: e.counters ?? initialCounters(canon) }) },
          modifier: { ...(apiEd ? { edition: apiEd } : {}), eternal: false, perishable: 0, rental: false },
          state: { hidden: false, debuff: false },
        };
      }
      if (e.kind === 'playing_card' && e.card) {
        return visibleCardFromDeckCard({ ...e.card, extraChips: 0, instanceId: e.entryId }, apiId);
      }
      const canon = normalizeCanonicalConsumableId(e.catalogId);
      const kind = (CONSUMABLE_KINDS[canon] ?? e.kind ?? 'tarot').toUpperCase();
      return {
        id: apiId,
        key: canon,
        set: kind,
        label: canon,
        cost: { buy: 0, sell: 1 },
        modifier: {},
        state: { hidden: false, debuff: false },
      };
    });
    visPackArea = { count: entries.length, limit: entries.length, cards: entries };
  }

  const rerollCost = factVal(jctx.visibleRerollCost) ?? (factVal(jctx.freeRerolls) > 0 ? 0 : (factVal(jctx.rerollCost) ?? 5));
  const roundObj = world.activeRound
    ? {
        hands_left: world.activeRound.round.handsLeft,
        discards_left: world.activeRound.round.discardsLeft,
        hands_played: world.activeRound.round.initialHands - world.activeRound.round.handsLeft,
        discards_used: world.activeRound.round.initialDiscards - world.activeRound.round.discardsLeft,
        chips: world.activeRound.round.score,
        reroll_cost: rerollCost,
      }
    : {
        hands_left: factVal(s.observed.resources.handsPerRound) ?? 5,
        discards_left: factVal(s.observed.resources.discardsPerRound) ?? 3,
        hands_played: 0,
        discards_used: 0,
        chips: 0,
        reroll_cost: rerollCost,
      };

  const betweenRounds = (world.phase === 'SHOP' || world.phase === 'BLIND_SELECT') && visHand.length === 0;
  const visible = {
    state: world.phase,
    ante_num: world.ante,
    round_num: world.roundNum,
    won: Boolean(world.won),
    money,
    deck: 'BLUE',
    stake: 'WHITE',
    round: roundObj,
    hand: { count: visHand.length, limit: factVal(s.observed.resources.handSize) ?? 8, cards: visHand },
    jokers: { count: visJokers.length, limit: jokerLimit, cards: visJokers },
    consumables: { count: visCons.length, limit: consLimit, cards: visCons },
    used_vouchers: Object.fromEntries(vouchers.map(v => [v, true])),
    blinds: blindStatusMap(world),
    hands: buildHandsTable(s),
    shop: { count: visShopCards.length, limit: visShopCards.length, cards: visShopCards },
    vouchers: { count: visVouchers.length, limit: visVouchers.length, cards: visVouchers },
    packs: { count: visPacks.length, limit: visPacks.length, cards: visPacks },
    pack: visPackArea,
    ...(betweenRounds && deckCards.length > 0 ? { deckMultiset: buildBetweenRoundDeckMultiset(deckCards) } : {}),
  };
  return visible;
}

/** Hydrate an authoritative `SimWorld` from a real BalatroBot `visible` + `tracker` snapshot
 * (e.g. an Ante 1 / Ante 4 shop or a `BLIND_SELECT` / `SELECTING_HAND` prefix from `train_cal`). */
export function hydrateStateFromSnapshot(visible, tracker = null) {
  const created = createNewRun({
    runId: tracker?.runId ?? 'sim-hydrated',
    updatedAt: '2026-12-22T00:00:00Z',
    deckId: 'blue',
    profileConfirmed: true,
  });
  if (!created.ok) throw new Error(`No se pudo inicializar GameStateV02: ${JSON.stringify(created.errors)}`);
  const state = created.value;

  const vouchers = Object.keys(visible.used_vouchers ?? {}).filter(Boolean);
  state.observed.money = knownFact(Number.isSafeInteger(visible.money) ? visible.money : 4);
  state.observed.outOfScope = knownFact({
    vouchers,
    consumables: [],
    pendingTags: [],
    otherModifiers: [],
  });

  // Deck cards: prefer deckMultiset (between rounds) or tracker.deckCards, else standardDeck().
  let deckCards = null;
  if (Array.isArray(visible.deckMultiset) && visible.deckMultiset.length > 0) {
    deckCards = canonicalDeckCardsFromMultiset(visible.deckMultiset);
  } else if (Array.isArray(tracker?.deckCards) && tracker.deckCards.length > 0) {
    deckCards = structuredClone(tracker.deckCards);
  }
  if (!deckCards || !deckCards.length) deckCards = standardDeck();
  state.observed.deck = knownFact({ cards: deckCards });

  // Hand bases & played counts
  const handValues = {};
  const handCounts = {};
  const roundHandCounts = {};
  for (const handId of HAND_ORDER) {
    const en = HAND_ID_TO_EN[handId];
    const h = visible.hands?.[en];
    const [baseC, baseM] = HAND_BASES[handId];
    handValues[handId] = knownFact({
      level: Number.isSafeInteger(h?.level) ? h.level : 1,
      chips: Number.isSafeInteger(h?.chips) ? h.chips : baseC,
      mult: Number.isSafeInteger(h?.mult) ? h.mult : baseM,
    });
    handCounts[handId] = knownFact(Number.isSafeInteger(h?.played) ? h.played : 0);
    roundHandCounts[handId] = knownFact(Number.isSafeInteger(h?.played_this_round) ? h.played_this_round : 0);
  }
  state.observed.handBases = knownFact({ values: handValues });

  // Jokers + public counter recovery from visible tooltips
  const apiIdByInstance = new Map();
  let nextApiId = 1000;
  const jokers = [];
  for (const rawJ of visible.jokers?.cards ?? []) {
    if (!rawJ || rawJ.state?.hidden) continue;
    const canon = normalizeCanonicalJokerId(
      Object.keys(ALL_JOKER_FACTS).find(id => ALL_JOKER_FACTS[id].artId === rawJ.key) ?? rawJ.key ?? 'joker',
    );
    const apiId = Number.isSafeInteger(rawJ.id) ? rawJ.id : nextApiId++;
    if (apiId >= nextApiId) nextApiId = apiId + 1;
    const instanceId = `api-joker-${apiId}`;
    apiIdByInstance.set(instanceId, apiId);
    const ed = internalEdition(rawJ.modifier?.edition);
    const stickers = [];
    if (rawJ.modifier?.eternal) stickers.push('eternal');
    if (rawJ.modifier?.rental) stickers.push('rental');
    if (rawJ.modifier?.perishable > 0) stickers.push('perishable');
    const counters = canon === 'green_joker'
      ? { greenMult: knownFact(0) }
      : { ...initialCounters(canon) };
    // Apply public tooltip counters first (exact Phase A parser)
    for (const obs of parseBalatroBotJokerTooltip(rawJ, instanceId, canon)) {
      if (Object.hasOwn(counters, obs.counterKey) || Object.hasOwn(counterSpecs(canon), obs.counterKey) || obs.counterKey === 'greenMult') {
        counters[obs.counterKey] = knownFact(obs.value);
      }
    }
    // Ensure any remaining counter spec has its legal initial value (never unknown in authoritative sim)
    for (const [k, spec] of Object.entries(counterSpecs(canon))) {
      if (!counters[k] || counters[k].status !== 'known') counters[k] = knownFact(spec.initial);
    }
    const baseQuote = quoteShopPrice(state, { kind: 'joker', catalogId: canon, edition: ed, stickers });
    const sellVal = Number.isSafeInteger(rawJ.cost?.sell) ? rawJ.cost.sell : (baseQuote.sellValue.status === 'known' ? baseQuote.sellValue.value : 2);
    if (baseQuote.sellValue.status === 'known' && sellVal > baseQuote.sellValue.value) {
      counters.extraSell = knownFact(sellVal - baseQuote.sellValue.value);
    }
    jokers.push({
      instanceId,
      catalogId: canon,
      edition: knownFact(ed),
      stickers: knownFact(stickers),
      sellValue: knownFact(sellVal),
      counters,
    });
  }
  state.observed.jokers = knownFact(jokers);

  // Consumables
  const consumables = [];
  for (const rawC of visible.consumables?.cards ?? []) {
    if (!rawC || rawC.state?.hidden) continue;
    const apiId = Number.isSafeInteger(rawC.id) ? rawC.id : nextApiId++;
    if (apiId >= nextApiId) nextApiId = apiId + 1;
    const instanceId = `api-consumable-${apiId}`;
    apiIdByInstance.set(instanceId, apiId);
    const canon = normalizeCanonicalConsumableId(rawC.key ?? '');
    const kind = CONSUMABLE_KINDS[canon] ?? String(rawC.set ?? 'tarot').toLowerCase();
    consumables.push({
      instanceId,
      catalogId: canon,
      kind,
      edition: internalEdition(rawC.modifier?.edition) === 'negative' ? 'negative' : 'base',
      sellValue: Number.isSafeInteger(rawC.cost?.sell) ? rawC.cost.sell : 1,
      ...(kind === 'planet' && PLANET_HANDS[canon] ? { handId: PLANET_HANDS[canon] } : {}),
    });
  }

  // Resources
  const resBase = voucherResources('blue', vouchers);
  const resDelta = jokerResourceDelta(jokers.map(j => j.catalogId));
  const beanDelta = jokers.reduce((sum, j) => sum + (j.catalogId === 'turtle_bean' ? (factVal(j.counters?.hSize) ?? 0) : 0), 0);
  const negJokers = jokers.filter(j => factVal(j.edition) === 'negative').length;
  const jokerSlots = Number.isSafeInteger(visible.jokers?.limit) ? visible.jokers.limit : (5 + (vouchers.includes('v_antimatter') ? 1 : 0) + negJokers);
  const expectedHandSize = resBase.handSize + resDelta.handSize + beanDelta;
  const observedHandLimit = Number.isSafeInteger(visible.hand?.limit) && visible.hand.limit >= 1 ? visible.hand.limit : expectedHandSize;
  const ectoplasmPenalty = Math.max(0, expectedHandSize - observedHandLimit);
  state.observed.resources = {
    handsPerRound: knownFact(resBase.hands + resDelta.hands),
    discardsPerRound: knownFact(resBase.discards + resDelta.discards),
    handSize: knownFact(Math.max(1, expectedHandSize - ectoplasmPenalty)),
    jokerSlots: knownFact(jokerSlots),
  };

  // Context
  const rerollBase = Math.max(0, 5 - 2 * ['v_reroll_surplus', 'v_reroll_glut'].filter(v => vouchers.includes(v)).length);
  const visReroll = Number.isSafeInteger(visible.round?.reroll_cost) ? visible.round.reroll_cost : rerollBase;
  const chaosCount = jokers.filter(j => j.catalogId === 'chaos').length;
  state.observed.jokerContext = knownFact({
    consumables: knownFact(consumables),
    consumableSlots: knownFact(Number.isSafeInteger(visible.consumables?.limit) ? visible.consumables.limit : voucherConsumableSlots('blue', vouchers)),
    tags: knownFact(Array.isArray(tracker?.pendingTags) ? [...tracker.pendingTags] : []),
    blindsSkipped: knownFact(Number.isSafeInteger(tracker?.skips) ? tracker.skips : 0),
    startingDeckSize: knownFact(52),
    tarotsUsed: knownFact(Number.isSafeInteger(tracker?.tarotsUsed) ? tracker.tarotsUsed : 0),
    planetsUsed: knownFact(Array.isArray(tracker?.planetsUsed) ? [...tracker.planetsUsed] : []),
    handCounts,
    roundHandCounts,
    rerollCost: knownFact(visReroll > 0 ? visReroll : rerollBase),
    freeRerolls: knownFact(visReroll === 0 ? Math.max(1, chaosCount) : 0),
    ...(visible.state === 'SHOP' ? { visibleRerollCost: knownFact(visReroll) } : {}),
  });

  // Current boss & blind tags
  const bossName = String(visible.blinds?.boss?.name ?? '').toLowerCase();
  const bossDef = BOSS_BY_NAME.get(bossName) ?? BOSS_CATALOG[0];
  const parseTag = name => TAG_EN_TO_ID[String(name ?? '').trim().toLowerCase()] ?? null;
  const anteTags = {
    small: parseTag(visible.blinds?.small?.tag_name) ?? 'tag_economy',
    big: parseTag(visible.blinds?.big?.tag_name) ?? 'tag_investment',
  };

  // Hydrate visible shop offers when starting inside SHOP
  if (visible.state === 'SHOP') {
    const cardOffers = [];
    for (const c of visible.shop?.cards ?? []) {
      if (!c || c.state?.hidden) continue;
      const apiId = Number.isSafeInteger(c.id) ? c.id : nextApiId++;
      if (apiId >= nextApiId) nextApiId = apiId + 1;
      const offerId = `api-card-${apiId}`;
      apiIdByInstance.set(offerId, apiId);
      const price = Number.isSafeInteger(c.cost?.buy) ? c.cost.buy : 4;
      if (c.set === 'JOKER') {
        const canon = normalizeCanonicalJokerId(
          Object.keys(ALL_JOKER_FACTS).find(id => ALL_JOKER_FACTS[id].artId === c.key) ?? c.key ?? 'joker',
        );
        const ed = internalEdition(c.modifier?.edition);
        const st = [];
        if (c.modifier?.eternal) st.push('eternal');
        if (c.modifier?.rental) st.push('rental');
        // B1: Preserve public objectives/counters displayed on shop joker offers
        // (Ancient suit, Castle suit, Mail-In Rebate rank, Idol rank/suit, To Do List hand, etc.)
        const parsedOfferObs = parseBalatroBotJokerTooltip(c, offerId, canon);
        const offerCounters = {};
        for (const obs of parsedOfferObs) {
          offerCounters[obs.counterKey] = knownFact(obs.value);
        }
        cardOffers.push({
          offerId,
          catalogId: canon,
          label: c.label || ALL_JOKER_FACTS[canon]?.name || canon,
          kind: 'joker',
          price: knownFact(price),
          edition: knownFact(ed),
          stickers: knownFact(st),
          ...(Object.keys(offerCounters).length ? { counters: offerCounters } : {}),
          ...(price === 0 ? { couponed: true } : {}),
        });
      } else if (['DEFAULT', 'ENHANCED'].includes(c.set)) {
        const rank = c.value?.rank === 'T' ? '10' : String(c.value?.rank ?? 'A');
        const suit = String(c.value?.suit ?? 'S');
        const enh = internalEnhancement(c.modifier?.enhancement);
        const ed = internalEdition(c.modifier?.edition);
        const seal = internalSeal(c.modifier?.seal);
        const bonus = parseCardPermanentBonus(c, rank, enh) ?? 0;
        cardOffers.push({
          offerId,
          catalogId: 'playing_card',
          label: `${rank}${suit}`,
          kind: 'unsupported',
          price: knownFact(price),
          edition: knownFact(ed),
          stickers: knownFact([]),
          ...(price === 0 ? { couponed: true } : {}),
          card: { instanceId: `shop-card-${apiId}`, rank, suit, enhancement: enh, edition: ed, seal, extraChips: bonus },
        });
      } else {
        const canon = normalizeCanonicalConsumableId(c.key ?? '');
        cardOffers.push({
          offerId,
          catalogId: canon,
          label: c.label || canon,
          kind: 'unsupported',
          price: knownFact(price),
          edition: knownFact('base'),
          stickers: knownFact([]),
          ...(price === 0 ? { couponed: true } : {}),
        });
      }
    }
    const voucherOffers = [];
    for (const v of visible.vouchers?.cards ?? []) {
      if (!v || v.state?.hidden) continue;
      const apiId = Number.isSafeInteger(v.id) ? v.id : nextApiId++;
      if (apiId >= nextApiId) nextApiId = apiId + 1;
      const offerId = `api-voucher-${apiId}`;
      apiIdByInstance.set(offerId, apiId);
      voucherOffers.push({ offerId, catalogId: v.key, price: knownFact(Number.isSafeInteger(v.cost?.buy) ? v.cost.buy : 10) });
    }
    const packOffers = [];
    for (const p of visible.packs?.cards ?? []) {
      if (!p || p.state?.hidden) continue;
      const catId = packCatalogIdFromKey(p.key);
      if (!catId) continue;
      const apiId = Number.isSafeInteger(p.id) ? p.id : nextApiId++;
      if (apiId >= nextApiId) nextApiId = apiId + 1;
      const offerId = `api-pack-${apiId}`;
      apiIdByInstance.set(offerId, apiId);
      const price = Number.isSafeInteger(p.cost?.buy) ? p.cost.buy : 4;
      packOffers.push({ offerId, catalogId: catId, price: knownFact(price), ...(price === 0 ? { couponed: true } : {}) });
    }
    state.phase = 'shop';
    state.phaseData = { origin: knownFact(tracker?.lastCleared ?? { ante: visible.ante_num ?? 1, kind: 'small' }) };
    state.observed.shop = knownFact({
      shopId: `sim-shop-${visible.round_num ?? 1}`,
      cardOffers,
      voucherOffers,
      packOffers,
      ignoredOtherOffers: [],
    });
  }

  return { state, bossId: bossDef.id, anteTags, apiIdByInstance, nextApiId: nextApiId + 100, ectoplasmPenalty };
}

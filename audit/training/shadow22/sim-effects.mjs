/** Deterministic CRN resolver for Balatro 1.0.1o EffectChoices, Tarots/Spectrals outside
 * `src/rules/tarot.ts`, end-round rotating joker targets, and White Stake Skip Tags. */
import { ALL_JOKER_FACTS } from '../../../dist/src/catalog/all-joker-facts.js';
import { HAND_BASES, RANKS } from '../../../dist/src/catalog/initial.js';
import { TAGS } from '../../../dist/src/catalog/tags.js';
import { applyPlanetUse, PLANET_HANDS } from '../../../dist/src/rules/planet.js';
import { levelUp } from '../../../dist/src/rules/random-jokers.js';
import { applyTargetedTarotUse, tarotDefinition } from '../../../dist/src/rules/tarot.js';
import { applyMoneyTarotUse, moneyTarotDefinition } from '../../../dist/src/rules/tarot-money.js';
import { freshJokerInstance } from '../../../dist/src/rules/shop.js';
import { generationCardsAdded, generationCardsDestroyed, generationEvent } from '../../../dist/src/rules/generation-jokers.js';
import { quoteShopPrice } from '../../../dist/src/rules/shop-pricing.js';
import {
  buildEligibleConsumablePool,
  buildEligibleJokerPool,
  normalizeCanonicalConsumableId,
  sampleJokerEdition,
  sampleShopCardOffers,
} from '../../../dist/src/advisor/shadow22/pool.js';
import { crnDrawWithoutReplacement } from './crn.mjs';
import { HAND_ORDER, knownFact } from './sim-visible.mjs';

const SUITS = ['S', 'H', 'D', 'C'];
const SEALS = ['gold', 'red', 'blue', 'purple'];
const LEGENDARY_JOKERS = ['caino', 'triboulet', 'yorick', 'chicot', 'perkeo'];
const STANDARD_HANDS = HAND_ORDER.slice(0, 9);
const ENHANCEMENTS = ['bonus', 'mult', 'wild', 'glass', 'steel', 'stone', 'gold', 'lucky'];
const FACE_RANKS = ['J', 'Q', 'K'];
const NUMBER_RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10'];

const factVal = f => (f?.status === 'known' ? f.value : undefined);

function probNumerator(state) {
  const jokers = factVal(state.observed.jokers) ?? [];
  return 2 ** jokers.filter(j => j.catalogId === 'oops').length;
}

function rollChance(state, denominator, stream) {
  const num = probNumerator(state);
  if (num >= denominator) return true;
  return stream.nextFloat() < num / denominator;
}

function nextUniqueId(existingSet, prefix) {
  let n = 1;
  while (existingSet.has(`${prefix}:${n}`)) n++;
  const id = `${prefix}:${n}`;
  existingSet.add(id);
  return id;
}

function sampleRandomConsumableObj(world, kind, stream, useHierophantSpelling = false) {
  const state = world.state;
  const pool = buildEligibleConsumablePool(state, kind, world.poolContext(), { excludeVisibleOffers: false });
  let catalogId = pool.length ? stream.pickUniform(pool) : (kind === 'tarot' ? 'c_strength' : kind === 'planet' ? 'c_pluto' : 'c_wraith');
  if (useHierophantSpelling && catalogId === 'c_heirophant') catalogId = 'c_hierophant';
  if (!useHierophantSpelling && catalogId === 'c_hierophant') catalogId = 'c_heirophant';
  const apiId = world.allocApiId();
  const instanceId = `api-consumable-${apiId}`;
  world.registerApiId(instanceId, apiId);
  return {
    instanceId,
    catalogId,
    kind,
    edition: 'base',
    sellValue: kind === 'spectral' ? 2 : 1,
    ...(kind === 'planet' && PLANET_HANDS[catalogId] ? { handId: PLANET_HANDS[catalogId] } : {}),
  };
}

function sampleRandomCardObj(world, mode, stream) {
  const cards = factVal(world.state.observed.deck)?.cards ?? [];
  const existing = new Set(cards.map(c => c.instanceId));
  const rank = mode === 'face' ? stream.pickUniform(FACE_RANKS)
    : mode === 'ace' ? 'A'
    : mode === 'number' ? stream.pickUniform(NUMBER_RANKS)
    : stream.pickUniform(RANKS);
  const suit = stream.pickUniform(SUITS);
  const enhancement = mode === 'stone' ? 'stone'
    : mode === 'certificate' ? 'none'
    : stream.pickUniform(ENHANCEMENTS);
  const seal = mode === 'certificate' ? stream.pickUniform(SEALS) : 'none';
  return {
    instanceId: nextUniqueId(existing, `gen-card-${rank}${suit}`),
    rank,
    suit,
    edition: 'base',
    enhancement,
    seal,
    extraChips: 0,
  };
}

const RANK_NUM_MAP = Object.freeze({
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10,
  J: 11, Q: 12, K: 13, A: 14,
});

/** Resolve or initialize the run's per-round public rotating targets (`ancient`, `castle`, `mail`,
 * `idol`, `todo_list`) once per round so shop offers and newly acquired jokers ALWAYS preserve the
 * exact public objective displayed in the shop instead of re-rolling on purchase (B1). */
export function getRoundRotatingTargets(world, stream) {
  world.roundRotatingTargets ??= {};
  const t = world.roundRotatingTargets;
  const nonStoneDeck = (factVal(world.state.observed.deck)?.cards ?? []).filter(c => c.enhancement !== 'stone');

  if (!Number.isSafeInteger(t.ancientSuit)) {
    t.ancientSuit = stream.nextInt(4);
  }
  if (!Number.isSafeInteger(t.castleSuit)) {
    const picked = nonStoneDeck.length ? stream.pickUniform(nonStoneDeck) : null;
    t.castleSuit = picked ? Math.max(0, SUITS.indexOf(picked.suit)) : stream.nextInt(4);
  }
  if (!Number.isSafeInteger(t.mailRank)) {
    const picked = nonStoneDeck.length ? stream.pickUniform(nonStoneDeck) : null;
    t.mailRank = picked ? (RANK_NUM_MAP[picked.rank] ?? 14) : 14;
  }
  if (!Number.isSafeInteger(t.idolRank) || !Number.isSafeInteger(t.idolSuit)) {
    const picked = nonStoneDeck.length ? stream.pickUniform(nonStoneDeck) : null;
    t.idolRank = picked ? (RANK_NUM_MAP[picked.rank] ?? 14) : 14;
    t.idolSuit = picked ? Math.max(0, SUITS.indexOf(picked.suit)) : 0;
  }
  if (!Number.isSafeInteger(t.todoHandIndex)) {
    t.todoHandIndex = stream.nextInt(STANDARD_HANDS.length);
  }
  return t;
}

/** Adopt any publicly observed rotating joker targets from owned jokers or visible shop offers. */
export function adoptObservedRotatingTargets(world) {
  world.roundRotatingTargets ??= {};
  const t = world.roundRotatingTargets;
  const adoptOne = (catalogId, counters) => {
    if (!counters) return;
    if (catalogId === 'ancient' && counters.suit?.status === 'known') t.ancientSuit = counters.suit.value;
    else if (catalogId === 'castle' && counters.suit?.status === 'known') t.castleSuit = counters.suit.value;
    else if (catalogId === 'mail' && counters.rank?.status === 'known') t.mailRank = counters.rank.value;
    else if (catalogId === 'idol') {
      if (counters.rank?.status === 'known') t.idolRank = counters.rank.value;
      if (counters.suit?.status === 'known') t.idolSuit = counters.suit.value;
    } else if (catalogId === 'todo_list' && counters.handIndex?.status === 'known') {
      t.todoHandIndex = counters.handIndex.value;
    }
  };
  for (const j of factVal(world.state.observed.jokers) ?? []) adoptOne(j.catalogId, j.counters);
  for (const o of factVal(world.state.observed.shop)?.cardOffers ?? []) {
    if (o.kind === 'joker' && o.counters) adoptOne(o.catalogId, o.counters);
  }
}

/** Return canonical shop-offer `counters` for rotating-target jokers so freshly generated shop offers
 * expose their exact public objective before purchase and preserve it verbatim on buy/swap (B1). */
export function getOfferRotatingCounters(world, catalogId, stream) {
  if (!['ancient', 'castle', 'mail', 'idol', 'todo_list'].includes(catalogId)) return null;
  const t = getRoundRotatingTargets(world, stream);
  if (catalogId === 'ancient') return { suit: knownFact(t.ancientSuit) };
  if (catalogId === 'castle') return { chips: knownFact(0), suit: knownFact(t.castleSuit) };
  if (catalogId === 'mail') return { rank: knownFact(t.mailRank) };
  if (catalogId === 'idol') return { rank: knownFact(t.idolRank), suit: knownFact(t.idolSuit) };
  if (catalogId === 'todo_list') return { handIndex: knownFact(t.todoHandIndex) };
  return null;
}

/** Initialize any unknown rotating-target joker counters (`ancient`, `castle`, `mail`, `idol`, `todo_list`)
 * ONLY when `status !== 'known'`, drawing strictly from `world.roundRotatingTargets` so known public
 * targets observed in shop offers are NEVER overwritten on purchase/swap (B1). */
export function ensureKnownRotatingCounters(world, stream) {
  const jokers = factVal(world.state.observed.jokers) ?? [];
  const needsAny = jokers.some(j =>
    (j.catalogId === 'ancient' && j.counters?.suit?.status !== 'known')
    || (j.catalogId === 'castle' && j.counters?.suit?.status !== 'known')
    || (j.catalogId === 'mail' && j.counters?.rank?.status !== 'known')
    || (j.catalogId === 'idol' && (j.counters?.rank?.status !== 'known' || j.counters?.suit?.status !== 'known'))
    || (j.catalogId === 'todo_list' && j.counters?.handIndex?.status !== 'known'),
  );
  if (!needsAny) return;
  const t = getRoundRotatingTargets(world, stream);
  for (const j of jokers) {
    if (j.catalogId === 'ancient') {
      if (j.counters?.suit?.status !== 'known') j.counters.suit = knownFact(t.ancientSuit);
    } else if (j.catalogId === 'castle') {
      if (j.counters?.suit?.status !== 'known') j.counters.suit = knownFact(t.castleSuit);
    } else if (j.catalogId === 'mail') {
      if (j.counters?.rank?.status !== 'known') j.counters.rank = knownFact(t.mailRank);
    } else if (j.catalogId === 'idol') {
      if (j.counters?.rank?.status !== 'known') j.counters.rank = knownFact(t.idolRank);
      if (j.counters?.suit?.status !== 'known') j.counters.suit = knownFact(t.idolSuit);
    } else if (j.catalogId === 'todo_list') {
      if (j.counters?.handIndex?.status !== 'known') j.counters.handIndex = knownFact(t.todoHandIndex);
    }
  }
}

/** Pre-build rotating end-of-round targets so `history-jokers` / `generation-jokers` keep counters known
 * AND rotate `world.roundRotatingTargets` once per round per Balatro 1.0.1o rules. */
export function buildEndRoundRotatingChoices(world, stream) {
  const state = world.state;
  const jokers = factVal(state.observed.jokers) ?? [];
  const deckCards = (factVal(state.observed.deck)?.cards ?? []).filter(c => c.enhancement !== 'stone');
  world.roundRotatingTargets ??= {};
  const t = world.roundRotatingTargets;
  const choices = [];
  for (const j of jokers) {
    if (j.catalogId === 'ancient') {
      const curSuit = factVal(j.counters?.suit) ?? t.ancientSuit ?? 0;
      const otherSuits = SUITS.filter((_, idx) => idx !== curSuit);
      const nextSuit = stream.pickUniform(otherSuits);
      t.ancientSuit = Math.max(0, SUITS.indexOf(nextSuit));
      choices.push({ key: `${j.instanceId}:target`, kind: 'target', value: nextSuit, knowledge: 'hypothetical', basis: 'sim-crn' });
    } else if (j.catalogId === 'castle' || j.catalogId === 'mail' || j.catalogId === 'idol') {
      if (deckCards.length > 0) {
        const picked = structuredClone(stream.pickUniform(deckCards));
        delete picked.debuff;
        if (j.catalogId === 'castle') t.castleSuit = Math.max(0, SUITS.indexOf(picked.suit));
        else if (j.catalogId === 'mail') t.mailRank = RANK_NUM_MAP[picked.rank] ?? 14;
        else if (j.catalogId === 'idol') {
          t.idolRank = RANK_NUM_MAP[picked.rank] ?? 14;
          t.idolSuit = Math.max(0, SUITS.indexOf(picked.suit));
        }
        choices.push({
          key: `${j.instanceId}:target`,
          kind: 'target',
          value: picked,
          knowledge: 'hypothetical',
          basis: 'sim-crn',
        });
      }
    } else if (j.catalogId === 'todo_list') {
      const curIdx = factVal(j.counters?.handIndex) ?? t.todoHandIndex ?? 0;
      const jctx = factVal(state.observed.jokerContext);
      const visibleHands = factVal(jctx?.visibleHands) ?? STANDARD_HANDS;
      const eligible = visibleHands.map(h => HAND_ORDER.indexOf(h)).filter(idx => idx >= 0 && idx !== curIdx);
      if (eligible.length > 0) {
        const nextIdx = stream.pickUniform(eligible);
        t.todoHandIndex = nextIdx;
        choices.push({
          key: `${j.instanceId}:todo_list`,
          kind: 'integer',
          value: nextIdx,
          knowledge: 'hypothetical',
          basis: 'sim-crn',
        });
      }
    }
  }
  if (!jokers.some(j => j.catalogId === 'ancient')) delete t.ancientSuit;
  if (!jokers.some(j => j.catalogId === 'castle')) delete t.castleSuit;
  if (!jokers.some(j => j.catalogId === 'mail')) delete t.mailRank;
  if (!jokers.some(j => j.catalogId === 'idol')) { delete t.idolRank; delete t.idolSuit; }
  if (!jokers.some(j => j.catalogId === 'todo_list')) delete t.todoHandIndex;
  return choices;
}

/** Synthesize one legal EffectChoice for a `$choices.<key>` error returned by `src/rules/*`. */
export function synthesizeCrnChoice(world, key, errorMessage, stream) {
  const state = world.state;
  const jokers = factVal(state.observed.jokers) ?? [];

  // Boolean probability checks (effectKey format `stage:catalogId:instanceId:cardId:act` or `id:hallucination_trigger`)
  if (key.includes(':gros_michel:')) {
    return { key, kind: 'boolean', value: rollChance(state, 6, stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.includes(':cavendish:')) {
    return { key, kind: 'boolean', value: rollChance(state, 1000, stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.includes(':space:') || key.includes(':glass:') || (key.includes(':8_ball:') && !key.endsWith(':created'))) {
    return { key, kind: 'boolean', value: rollChance(state, 4, stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.includes(':lucky_mult:')) {
    return { key, kind: 'boolean', value: rollChance(state, 5, stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.includes(':lucky_money:')) {
    return { key, kind: 'boolean', value: rollChance(state, 15, stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.includes(':business:') || key.includes(':bloodstone:') || key.includes(':reserved_parking:') || key.endsWith(':hallucination_trigger')) {
    return { key, kind: 'boolean', value: rollChance(state, 2, stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.endsWith(':boss_triggered')) {
    return { key, kind: 'boolean', value: false, knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Misprint integer 0..23
  if (key.includes(':misprint:')) {
    return { key, kind: 'integer', value: stream.nextInt(24), knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Consumable generation (8_ball, purple seal, cartomancer, vagabond, superposition, hallucination, seance, sixth_sense)
  if (key.endsWith(':created') && key.includes(':8_ball:')) {
    return { key, kind: 'consumable', value: sampleRandomConsumableObj(world, 'tarot', stream, true), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.includes(':purple:') || key.endsWith(':cartomancer') || key.endsWith(':vagabond') || key.endsWith(':superposition') || key.endsWith(':hallucination')) {
    return { key, kind: 'consumable', value: sampleRandomConsumableObj(world, 'tarot', stream, false), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.endsWith(':seance') || key.endsWith(':sixth_sense')) {
    return { key, kind: 'consumable', value: sampleRandomConsumableObj(world, 'spectral', stream, false), knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Card generation (marble -> stone, certificate -> sealed)
  if (key.endsWith(':marble')) {
    return { key, kind: 'card', value: sampleRandomCardObj(world, 'stone', stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (key.endsWith(':certificate')) {
    return { key, kind: 'card', value: sampleRandomCardObj(world, 'certificate', stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Riff-Raff common joker generation
  if (key.includes(':riff_raff:')) {
    const pool = buildEligibleJokerPool(state, 1, world.poolContext(), { excludeVisibleOffers: false });
    const catalogId = pool.length ? stream.pickUniform(pool) : 'joker';
    const existing = new Set(jokers.map(j => j.instanceId));
    const instId = nextUniqueId(existing, `api-joker-${world.allocApiId()}`);
    const created = freshJokerInstance(catalogId, instId, 'base', state);
    if (created.counters?.suit?.status === 'unknown') created.counters.suit = knownFact(stream.nextInt(4));
    if (created.counters?.rank?.status === 'unknown') created.counters.rank = knownFact(14);
    if (created.counters?.handIndex?.status === 'unknown') created.counters.handIndex = knownFact(stream.nextInt(STANDARD_HANDS.length));
    return { key, kind: 'joker', value: created, knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Madness destroy target (avoid destroying a Negative joker while src/rules/history-jokers.ts
  // does not decrement jokerSlots on Madness destruction — logged in backlog).
  if (key.endsWith(':destroy')) {
    const actorId = key.slice(0, -':destroy'.length);
    const cands = jokers.filter(j => j.instanceId !== actorId && !(factVal(j.stickers) ?? []).includes('eternal'));
    const nonNeg = cands.filter(j => factVal(j.edition) !== 'negative');
    const pool = nonNeg.length ? nonNeg : cands;
    const chosen = pool.length ? stream.pickUniform(pool) : jokers[0];
    return { key, kind: 'joker', value: chosen.instanceId, knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Invisible Joker copy target
  if (key.endsWith(':invisible')) {
    const actorId = key.slice(0, -':invisible'.length);
    const cands = jokers.filter(j => j.instanceId !== actorId);
    const chosen = cands.length ? stream.pickUniform(cands) : jokers[0];
    return { key, kind: 'target', value: chosen.instanceId, knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Perkeo copy target
  if (key.endsWith(':perkeo')) {
    const items = factVal(factVal(state.observed.jokerContext)?.consumables) ?? [];
    const chosen = items.length ? stream.pickUniform(items) : null;
    return { key, kind: 'target', value: chosen?.instanceId ?? '', knowledge: 'hypothetical', basis: 'sim-crn' };
  }

  // Generic fallback guided by error message
  if (/\bboolean\b/i.test(errorMessage)) {
    return { key, kind: 'boolean', value: rollChance(state, 2, stream), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (/\bconsumable\b/i.test(errorMessage)) {
    return { key, kind: 'consumable', value: sampleRandomConsumableObj(world, 'tarot', stream, false), knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  if (/\binteger\b/i.test(errorMessage)) {
    return { key, kind: 'integer', value: 0, knowledge: 'hypothetical', basis: 'sim-crn' };
  }
  throw new Error(`EffectChoice no resuelto en sim-effects: key=${key}, msg=${errorMessage}`);
}

/** Run any `src/rules/*` function, dynamically supplying legal CRN EffectChoices if requested. */
export function runWithCrnChoices(fn, world, stream, initialChoices = []) {
  const choices = [...initialChoices];
  const seenKeys = new Set(choices.map(c => c.key));
  for (let attempt = 0; attempt < 32; attempt++) {
    const res = fn(choices);
    if (res.ok) return { res, choices };
    const err = res.errors?.[0];
    if (!err || !['needs_outcome', 'missing_outcome'].includes(err.code) || !String(err.path ?? '').startsWith('$choices.')) {
      return { res, choices };
    }
    const key = String(err.path).slice('$choices.'.length);
    if (seenKeys.has(key)) return { res, choices };
    seenKeys.add(key);
    choices.push(synthesizeCrnChoice(world, key, err.message ?? '', stream));
  }
  return { res: fn(choices), choices };
}

function addJokerDirectly(world, catalogId, edition = 'base', stream = null) {
  const state = world.state;
  const jokers = factVal(state.observed.jokers) ?? [];
  const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
  if (edition !== 'negative' && jokers.length >= slots) return null;
  const apiId = world.allocApiId();
  const instanceId = `api-joker-${apiId}`;
  world.registerApiId(instanceId, apiId);
  const created = freshJokerInstance(catalogId, instanceId, edition, state);
  jokers.push(created);
  if (stream) ensureKnownRotatingCounters(world, stream);
  if (edition === 'negative') {
    state.observed.resources.jokerSlots = knownFact(slots + 1);
  }
  world.syncResources();
  return created;
}

function incrementTarotsUsed(state, used, cards = []) {
  const jctx = factVal(state.observed.jokerContext);
  if (jctx && jctx.tarotsUsed?.status === 'known') {
    const trace = [];
    const use = () => {};
    generationEvent({ state, stage: 'use_consumable', cards, consumable: used, trace, use });
  }
}

/** Apply ANY consumable (Planet, Tarot, or Spectral) onto `world.state` cleanly.
 * `availableCardIds` are the currently visible held cards (for targeted Tarots/Spectrals). */
export function applySimConsumableUse(world, consumable, targetCardIds = [], availableCardIds = [], stream) {
  const state = world.state;
  const canon = normalizeCanonicalConsumableId(consumable.catalogId);
  const trace = [];
  const use = () => {};
  const limitations = [];

  // 1. Planet cards
  if (consumable.kind === 'planet' || PLANET_HANDS[canon]) {
    const hand = PLANET_HANDS[canon];
    if (!hand) return { ok: false, reason: `Planeta desconocido: ${canon}` };
    applyPlanetUse(state, { ...consumable, catalogId: canon, kind: 'planet', handId: hand }, trace, use);
    return { ok: true, kind: 'planet', hand };
  }

  // 2. Targeted enhancement/suit Tarots supported directly by `src/rules/tarot.ts`
  const tarotIdForRules = canon === 'c_heirophant' ? 'c_hierophant' : canon;
  if (tarotDefinition(tarotIdForRules)) {
    const def = tarotDefinition(tarotIdForRules);
    const validTargets = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, def.maxTargets);
    if (!validTargets.length) return { ok: false, reason: `Sin cartas objetivo para ${tarotIdForRules}` };
    applyTargetedTarotUse(
      state,
      { ...consumable, catalogId: tarotIdForRules, kind: 'tarot' },
      validTargets,
      availableCardIds,
      trace,
      use,
      limitations,
    );
    return { ok: true, kind: 'tarot', catalogId: canon };
  }

  // 3. Money Tarots (`c_hermit`, `c_temperance`) via `src/rules/tarot-money.ts`
  if (moneyTarotDefinition(canon)) {
    applyMoneyTarotUse(state, { ...consumable, catalogId: canon, kind: 'tarot' }, [], trace, use, limitations);
    return { ok: true, kind: 'tarot', catalogId: canon };
  }

  const deckCards = factVal(state.observed.deck)?.cards ?? [];
  const jokers = factVal(state.observed.jokers) ?? [];
  const jctx = factVal(state.observed.jokerContext);
  const consItems = factVal(jctx?.consumables) ?? [];
  const consSlots = factVal(jctx?.consumableSlots) ?? 2;
  const usedObj = { ...consumable, catalogId: canon, kind: consumable.kind };

  // 4. Remaining Tarots
  if (canon === 'c_wheel_of_fortune') {
    incrementTarotsUsed(state, usedObj);
    const eligible = jokers.filter(j => (factVal(j.edition) ?? 'base') === 'base');
    if (eligible.length && rollChance(state, 4, stream)) {
      const target = stream.pickUniform(eligible);
      const r = stream.nextFloat();
      const ed = r < 0.50 ? 'foil' : r < 0.85 ? 'holographic' : 'polychrome';
      target.edition = knownFact(ed);
      const q = quoteShopPrice(state, { kind: 'joker', catalogId: target.catalogId, edition: ed, stickers: factVal(target.stickers) ?? [], extraSell: factVal(target.counters?.extraSell) ?? 0 });
      if (q.sellValue.status === 'known') target.sellValue = q.sellValue;
    }
    return { ok: true, kind: 'tarot', catalogId: canon };
  }
  if (canon === 'c_judgement') {
    incrementTarotsUsed(state, usedObj);
    const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
    if (jokers.length < slots) {
      const sampled = sampleShopCardOffers(state, world.poolContext(), { count: 1, excludeVisibleOffers: false, stream });
      const jOffer = sampled[0]?.kind === 'joker' ? sampled[0] : null;
      const catId = jOffer ? jOffer.catalogId : (buildEligibleJokerPool(state, 1, world.poolContext(), { excludeVisibleOffers: false })[0] ?? 'joker');
      const ed = jOffer && jOffer.edition !== 'negative' ? jOffer.edition : 'base';
      addJokerDirectly(world, catId, ed, stream);
    }
    return { ok: true, kind: 'tarot', catalogId: canon };
  }
  if (canon === 'c_high_priestess' || canon === 'c_emperor') {
    incrementTarotsUsed(state, usedObj);
    const kind = canon === 'c_high_priestess' ? 'planet' : 'tarot';
    for (let k = 0; k < 2; k++) {
      if (consItems.filter(c => c.edition !== 'negative').length >= consSlots) break;
      const created = sampleRandomConsumableObj(world, kind, stream, false);
      const apiId = world.allocApiId();
      created.instanceId = `api-consumable-${apiId}`;
      world.registerApiId(created.instanceId, apiId);
      consItems.push(created);
    }
    return { ok: true, kind: 'tarot', catalogId: canon };
  }
  if (canon === 'c_strength') {
    const valid = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, 2);
    incrementTarotsUsed(state, usedObj);
    for (const id of valid) {
      const c = deckCards.find(x => x.instanceId === id);
      if (!c) continue;
      const idx = RANKS.indexOf(c.rank);
      if (idx >= 0) c.rank = RANKS[(idx + 1) % RANKS.length];
    }
    return { ok: true, kind: 'tarot', catalogId: canon };
  }
  if (canon === 'c_hanged_man') {
    const valid = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, 2);
    const removed = deckCards.filter(c => valid.includes(c.instanceId));
    incrementTarotsUsed(state, usedObj, removed);
    if (removed.length) {
      const remSet = new Set(removed.map(c => c.instanceId));
      state.observed.deck = knownFact({ cards: deckCards.filter(c => !remSet.has(c.instanceId)) });
      generationCardsDestroyed(state, removed, [], trace, use);
      world.removeFromActiveHand(remSet);
    }
    return { ok: true, kind: 'tarot', catalogId: canon };
  }
  if (canon === 'c_death') {
    const valid = targetCardIds.filter(id => availableCardIds.includes(id)).slice(0, 2);
    incrementTarotsUsed(state, usedObj);
    if (valid.length === 2) {
      const left = deckCards.find(c => c.instanceId === valid[0]);
      const right = deckCards.find(c => c.instanceId === valid[1]);
      if (left && right) {
        left.rank = right.rank;
        left.suit = right.suit;
        left.enhancement = right.enhancement;
        left.edition = right.edition;
        left.seal = right.seal;
        left.extraChips = right.extraChips;
      }
    }
    return { ok: true, kind: 'tarot', catalogId: canon };
  }
  if (canon === 'c_fool') {
    incrementTarotsUsed(state, usedObj);
    return { ok: true, kind: 'tarot', catalogId: canon };
  }

  // 5. Spectrals
  if (canon === 'c_black_hole') {
    for (const h of HAND_ORDER) levelUp(state, h);
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_soul') {
    const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
    if (jokers.length < slots) {
      const owned = new Set(jokers.map(j => j.catalogId));
      const pool = LEGENDARY_JOKERS.filter(id => !owned.has(id));
      const picked = stream.pickUniform(pool.length ? pool : LEGENDARY_JOKERS);
      addJokerDirectly(world, picked, 'base', stream);
    }
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_immolate') {
    const poolIds = availableCardIds.length ? availableCardIds : deckCards.map(c => c.instanceId);
    const { picked } = crnDrawWithoutReplacement(poolIds, Math.min(5, poolIds.length), stream);
    const remSet = new Set(picked);
    const removed = deckCards.filter(c => remSet.has(c.instanceId));
    state.observed.deck = knownFact({ cards: deckCards.filter(c => !remSet.has(c.instanceId)) });
    generationCardsDestroyed(state, removed, [], trace, use);
    world.removeFromActiveHand(remSet);
    const money = factVal(state.observed.money) ?? 0;
    state.observed.money = knownFact(money + 20);
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_talisman' || canon === 'c_deja_vu' || canon === 'c_trance' || canon === 'c_medium') {
    const seal = canon === 'c_talisman' ? 'gold' : canon === 'c_deja_vu' ? 'red' : canon === 'c_trance' ? 'blue' : 'purple';
    const targetId = targetCardIds.find(id => availableCardIds.includes(id)) ?? availableCardIds[0];
    const card = deckCards.find(c => c.instanceId === targetId);
    if (card) card.seal = seal;
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_aura') {
    const targetId = targetCardIds.find(id => availableCardIds.includes(id)) ?? availableCardIds[0];
    const card = deckCards.find(c => c.instanceId === targetId);
    if (card) {
      const r = stream.nextFloat();
      card.edition = r < 0.50 ? 'foil' : r < 0.85 ? 'holographic' : 'polychrome';
    }
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_wraith') {
    const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
    if (jokers.length < slots) {
      const pool = buildEligibleJokerPool(state, 3, world.poolContext(), { excludeVisibleOffers: false });
      const catId = pool.length ? stream.pickUniform(pool) : 'joker';
      addJokerDirectly(world, catId, 'base', stream);
    }
    state.observed.money = knownFact(0);
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_hex' || canon === 'c_ankh') {
    if (jokers.length > 0) {
      const chosen = stream.pickUniform(jokers);
      const keep = [chosen];
      if (canon === 'c_hex') {
        chosen.edition = knownFact('polychrome');
      } else {
        const apiId = world.allocApiId();
        const copyId = `api-joker-${apiId}`;
        world.registerApiId(copyId, apiId);
        const copy = structuredClone(chosen);
        copy.instanceId = copyId;
        if (factVal(copy.edition) === 'negative') copy.edition = knownFact('base');
        keep.push(copy);
      }
      state.observed.jokers = knownFact(keep);
      world.syncResources();
    }
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_ectoplasm') {
    const eligible = jokers.filter(j => (factVal(j.edition) ?? 'base') === 'base');
    if (eligible.length) {
      const chosen = stream.pickUniform(eligible);
      chosen.edition = knownFact('negative');
      world.ectoplasmPenalty = (world.ectoplasmPenalty ?? 0) + 1;
      world.syncResources();
    }
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_familiar' || canon === 'c_grim' || canon === 'c_incantation') {
    const poolIds = availableCardIds.length ? availableCardIds : deckCards.map(c => c.instanceId);
    if (poolIds.length) {
      const victimId = stream.pickUniform(poolIds);
      const removed = deckCards.filter(c => c.instanceId === victimId);
      state.observed.deck = knownFact({ cards: deckCards.filter(c => c.instanceId !== victimId) });
      generationCardsDestroyed(state, removed, [], trace, use);
      world.removeFromActiveHand(new Set([victimId]));
    }
    const mode = canon === 'c_familiar' ? 'face' : canon === 'c_grim' ? 'ace' : 'number';
    const count = canon === 'c_familiar' ? 3 : canon === 'c_grim' ? 2 : 4;
    const added = [];
    for (let k = 0; k < count; k++) added.push(sampleRandomCardObj(world, mode, stream));
    const curCards = factVal(state.observed.deck)?.cards ?? [];
    state.observed.deck = knownFact({ cards: [...curCards, ...added] });
    generationCardsAdded(state, added, trace, use);
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_sigil' || canon === 'c_ouija') {
    const suit = stream.pickUniform(SUITS);
    const rank = stream.pickUniform(RANKS);
    for (const id of availableCardIds) {
      const c = deckCards.find(x => x.instanceId === id);
      if (!c) continue;
      if (canon === 'c_sigil') c.suit = suit;
      else c.rank = rank;
    }
    if (canon === 'c_ouija') {
      world.ectoplasmPenalty = (world.ectoplasmPenalty ?? 0) + 1;
      world.syncResources();
    }
    return { ok: true, kind: 'spectral', catalogId: canon };
  }
  if (canon === 'c_cryptid') {
    const targetId = targetCardIds.find(id => availableCardIds.includes(id)) ?? availableCardIds[0];
    const src = deckCards.find(c => c.instanceId === targetId);
    if (src) {
      const existing = new Set(deckCards.map(c => c.instanceId));
      const added = [0, 1].map(() => ({ ...structuredClone(src), instanceId: nextUniqueId(existing, `cryptid-${src.rank}${src.suit}`) }));
      state.observed.deck = knownFact({ cards: [...deckCards, ...added] });
      generationCardsAdded(state, added, trace, use);
    }
    return { ok: true, kind: 'spectral', catalogId: canon };
  }

  return { ok: false, reason: `Consumible sin efecto en sim-effects: ${canon}` };
}

/** Sample legal Skip Tags for Small and Big blind of `ante` using isolated CRN stream. */
export function sampleAnteSkipTags(ante, stream) {
  const eligible = TAGS.filter(t => t.minimumAnte === null || t.minimumAnte <= ante).map(t => t.id);
  const small = stream.pickUniform(eligible);
  const rem = eligible.filter(id => id !== small);
  const big = stream.pickUniform(rem.length ? rem : eligible);
  return { small, big };
}

/** Apply a White Stake Skip Tag cleanly to `world` (returns `{ openPackCatalogId? }` if immediate booster). */
export function applySimSkipTag(world, tagId, stream) {
  const state = world.state;
  const jctx = factVal(state.observed.jokerContext);
  const money = factVal(state.observed.money) ?? 0;

  // Handle queued Double Tag duplication
  const pendingTags = factVal(jctx?.tags) ?? [];
  const doubleCount = tagId === 'tag_double' ? 0 : pendingTags.filter(t => t === 'tag_double').length;
  if (doubleCount > 0) {
    jctx.tags = knownFact(pendingTags.filter(t => t !== 'tag_double'));
  }
  const activations = 1 + doubleCount;
  const immediatePacks = [];

  for (let a = 0; a < activations; a++) {
    const curMoney = factVal(state.observed.money) ?? 0;
    const curTags = factVal(jctx?.tags) ?? [];
    switch (tagId) {
      case 'tag_economy': {
        const gain = Math.min(40, Math.max(0, curMoney));
        state.observed.money = knownFact(curMoney + gain);
        break;
      }
      case 'tag_investment':
      case 'tag_coupon':
      case 'tag_d_six':
      case 'tag_voucher':
      case 'tag_juggle':
      case 'tag_double':
      case 'tag_uncommon':
      case 'tag_rare':
      case 'tag_foil':
      case 'tag_holo':
      case 'tag_polychrome':
      case 'tag_negative': {
        jctx.tags = knownFact([...curTags, tagId]);
        break;
      }
      case 'tag_handy': {
        state.observed.money = knownFact(curMoney + (world.totalHandsPlayed ?? 0));
        break;
      }
      case 'tag_garbage': {
        state.observed.money = knownFact(curMoney + (world.totalUnusedDiscards ?? 0));
        break;
      }
      case 'tag_skip': {
        const skips = factVal(jctx?.blindsSkipped) ?? 1;
        state.observed.money = knownFact(curMoney + 5 * skips);
        break;
      }
      case 'tag_charm':
        immediatePacks.push('arcana-mega');
        break;
      case 'tag_meteor':
        immediatePacks.push('celestial-mega');
        break;
      case 'tag_buffoon':
        immediatePacks.push('buffoon-mega');
        break;
      case 'tag_standard':
        immediatePacks.push('standard-mega');
        break;
      case 'tag_ethereal':
        immediatePacks.push('spectral-normal');
        break;
      case 'tag_orbital': {
        const hand = stream.pickUniform(STANDARD_HANDS);
        for (let lv = 0; lv < 3; lv++) levelUp(state, hand);
        break;
      }
      case 'tag_top_up': {
        for (let k = 0; k < 2; k++) {
          const jokers = factVal(state.observed.jokers) ?? [];
          const slots = factVal(state.observed.resources.jokerSlots) ?? 5;
          if (jokers.length >= slots) break;
          const pool = buildEligibleJokerPool(state, 1, world.poolContext(), { excludeVisibleOffers: false });
          if (!pool.length) break;
          addJokerDirectly(world, stream.pickUniform(pool), 'base', stream);
        }
        break;
      }
      case 'tag_boss': {
        world.rerollCurrentAnteBoss(stream);
        break;
      }
      default:
        break;
    }
  }
  void money;
  return { immediatePacks };
}

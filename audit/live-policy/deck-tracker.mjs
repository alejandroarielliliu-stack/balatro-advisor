/** H1-strict incremental observed-deck tracker for live BalatroBot sessions and journal replay.
 * Never reads hidden G.deck order or unseen draws; fails closed to unknown whenever an
 * unobservable or non-deterministic mutation occurs (e.g. Glass played, Immolate, Vampire). */
import { RANKS, standardDeck } from '../../dist/src/catalog/initial.js';
import {
  canonicalDeckCardsFromMultiset,
  isStandardUnmodifiedMultiset,
  parseCardPermanentBonus,
  projectBetweenRoundDeckMultiset,
} from '../../tools/playtest-visible-state.mjs';

export const NON_MODIFYING_TAROTS = new Set([
  'c_fool', 'c_high_priestess', 'c_emperor', 'c_hermit',
  'c_wheel_of_fortune', 'c_temperance', 'c_judgement',
]);

export const NON_MODIFYING_SPECTRALS = new Set([
  'c_black_hole', 'c_hex', 'c_ankh', 'c_wraith', 'c_soul',
]);

export const PLAY_DECK_EFFECTS = new Set(['j_dna', 'j_hiker', 'j_vampire', 'j_midas_mask', 'j_sixth_sense']);
export const ENTER_DECK_EFFECTS = new Set(['j_marble', 'j_certificate']);
export const DISCARD_DECK_EFFECTS = new Set(['j_trading']);

const ENHANCEMENT_TAROTS = {
  c_chariot: 'steel',
  c_justice: 'glass',
  c_empress: 'mult',
  c_heirophant: 'bonus',
  c_hierophant: 'bonus',
  c_magician: 'lucky',
  c_devil: 'gold',
  c_tower: 'stone',
  c_lovers: 'wild',
};

const SUIT_TAROTS = {
  c_star: 'D',
  c_moon: 'C',
  c_sun: 'H',
  c_world: 'S',
};

const SEAL_SPECTRALS = {
  c_deja_vu: 'red',
  c_trance: 'blue',
  c_medium: 'purple',
  c_talisman: 'gold',
};

const VALID_RANKS = new Set(RANKS);
const VALID_SUITS = new Set(['S', 'H', 'D', 'C']);

const EDITION_MAP = {
  NONE: 'base',
  BASE: 'base',
  FOIL: 'foil',
  HOLO: 'holographic',
  HOLOGRAPHIC: 'holographic',
  POLYCHROME: 'polychrome',
  NEGATIVE: 'negative',
};

const ENHANCEMENT_MAP = {
  NONE: 'none',
  BONUS: 'bonus',
  MULT: 'mult',
  WILD: 'wild',
  GLASS: 'glass',
  STEEL: 'steel',
  STONE: 'stone',
  GOLD: 'gold',
  LUCKY: 'lucky',
};

const SEAL_MAP = {
  NONE: 'none',
  GOLD: 'gold',
  RED: 'red',
  BLUE: 'blue',
  PURPLE: 'purple',
};

function normEnum(raw, map) {
  if (raw === undefined || raw === null || raw === '') return map.NONE;
  const upper = String(raw).trim().toUpperCase();
  return Object.hasOwn(map, upper) ? map[upper] : null;
}

/** Parse a visible BalatroBot playing card into H1 Card attributes (without instanceId). */
export function parseVisiblePlayingCard(card) {
  if (!card || card.state?.hidden) return null;
  const rawRank = card.value?.rank === 'T' ? '10' : String(card.value?.rank ?? '');
  const suit = String(card.value?.suit ?? '');
  if (!VALID_RANKS.has(rawRank) || !VALID_SUITS.has(suit)) return null;
  const mod = card.modifier && !Array.isArray(card.modifier) ? card.modifier : {};
  const edition = normEnum(mod.edition, EDITION_MAP);
  const enhancement = normEnum(mod.enhancement, ENHANCEMENT_MAP);
  const seal = normEnum(mod.seal, SEAL_MAP);
  if (edition === null || enhancement === null || seal === null) return null;
  const extraChips = parseCardPermanentBonus(card, rawRank, enhancement) ?? 0;
  return { rank: rawRank, suit, edition, enhancement, seal, extraChips };
}

function cardSignature(card) {
  return `${card.rank}|${card.suit}|${card.edition}|${card.enhancement}|${card.seal}|${card.extraChips ?? 0}`;
}

function cardBaseSignature(card) {
  return `${card.rank}|${card.suit}|${card.edition}|${card.enhancement}|${card.seal}`;
}

/** Match visible non-hidden hand cards injectively to indices in deckCards.
 * Returns array of matched deck indices (same order as visibleCards), or null on any mismatch. */
export function matchVisibleCardsToDeckIndices(visibleCards, deckCards) {
  if (!Array.isArray(visibleCards) || !Array.isArray(deckCards)) return null;
  const used = new Set();
  const matched = [];
  for (const visCard of visibleCards) {
    const parsed = parseVisiblePlayingCard(visCard);
    if (!parsed) return null;
    const sig = cardSignature(parsed);
    let idx = -1;
    // Prefer an exact api-deck-<id> binding when present and matching attributes.
    if (Number.isSafeInteger(visCard.id)) {
      const apiId = `api-deck-${visCard.id}`;
      idx = deckCards.findIndex((d, i) => !used.has(i) && d.instanceId === apiId && cardSignature(d) === sig);
    }
    if (idx < 0) {
      idx = deckCards.findIndex((d, i) => !used.has(i) && cardSignature(d) === sig);
    }
    // Debuffed cards hide tooltip chip bonuses in BalatroBot; fall back to matching all other attributes.
    if (idx < 0 && visCard.state?.debuff) {
      const baseSig = cardBaseSignature(parsed);
      idx = deckCards.findIndex((d, i) => !used.has(i) && cardBaseSignature(d) === baseSig);
    }
    if (idx < 0) return null;
    used.add(idx);
    matched.push(idx);
  }
  return matched;
}

/** Match visible hand cards to explicit instanceIds in deckCards for SELECTING_HAND consistency. */
export function matchHandToDeckInstanceIds(visibleHandCards, deckCards) {
  const indices = matchVisibleCardsToDeckIndices(visibleHandCards, deckCards);
  if (!indices) return null;
  return indices.map(i => deckCards[i].instanceId);
}

export function deckTrackingModeOf(tracker) {
  if (tracker?.knownDeckUnmodified === true) return 'unmodified_standard';
  if (Array.isArray(tracker?.deckCards)) {
    return tracker.deckTrackingMode === 'between_round_multiset_h1'
      ? 'between_round_multiset_h1'
      : 'incremental_h1';
  }
  return 'unknown_fallback';
}

/** Sync tracker deck composition from a strict between-round H1 multiset (SHOP / BLIND_SELECT, empty hand).
 * Preserves unmodified_standard when the deck still matches standard 52; otherwise updates canonical cards
 * and recovers from unknown after nondeterministic mutations (Glass, Aura, Immolate, Marble, Hiker, etc.). */
export function syncDeckFromBetweenRoundMultiset(tracker, visible) {
  if (!tracker || typeof tracker !== 'object') return false;
  const multiset = projectBetweenRoundDeckMultiset(visible);
  if (!multiset) return false;
  if (tracker.knownDeckUnmodified === true && isStandardUnmodifiedMultiset(multiset)) {
    tracker.deckTrackingMode = 'unmodified_standard';
    delete tracker.deckUnknownReason;
    return true;
  }
  const cards = canonicalDeckCardsFromMultiset(multiset);
  if (!cards) return false;
  tracker.deckCards = cards;
  tracker.knownDeckUnmodified = false;
  tracker.deckTrackingMode = 'between_round_multiset_h1';
  delete tracker.deckUnknownReason;
  return true;
}

function nextDeckCardId(tracker, rawCard, spec) {
  tracker.deckSeq = (tracker.deckSeq ?? 0) + 1;
  const base = Number.isSafeInteger(rawCard?.id) ? `api-deck-${rawCard.id}` : `${spec.rank}${spec.suit}-m${tracker.deckSeq}`;
  const existing = new Set((tracker.deckCards ?? []).map(c => c.instanceId));
  if (!existing.has(base)) return base;
  return `${base}-${tracker.deckSeq}`;
}

function dropDeck(next, reason) {
  next.knownDeckUnmodified = false;
  next.deckCards = null;
  next.deckTrackingMode = 'unknown_fallback';
  next.deckUnknownReason = reason;
}

function ensureMaterialized(next) {
  if (next.knownDeckUnmodified === true) {
    next.deckCards = standardDeck();
    next.knownDeckUnmodified = false;
    next.deckTrackingMode = 'incremental_h1';
    next.deckSeq = next.deckSeq ?? 0;
    delete next.deckUnknownReason;
    return next.deckCards;
  }
  if (Array.isArray(next.deckCards)) {
    next.deckTrackingMode = 'incremental_h1';
    return next.deckCards;
  }
  return null;
}

function extractTargetIndices(params) {
  const raw = Array.isArray(params?.targets) ? params.targets
    : Array.isArray(params?.cards) ? params.cards
    : null;
  if (!raw || raw.length === 0) return null;
  if (!raw.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  if (new Set(raw).size !== raw.length) return null;
  return raw;
}

function selectedItem(area, index) {
  return Number.isSafeInteger(index) && index >= 0 ? area?.cards?.[index] : undefined;
}

function hasGlassInDeck(tracker) {
  return Array.isArray(tracker?.deckCards) && tracker.deckCards.some(c => c.enhancement === 'glass');
}

function isFacePlayingCard(card, hasPareidolia) {
  if (!card || card.state?.hidden) return true; // fail closed on hidden
  const enh = String(card.modifier?.enhancement ?? '').toUpperCase();
  if (enh === 'STONE') return false;
  if (hasPareidolia) return true;
  const rank = String(card.value?.rank ?? '');
  return rank === 'J' || rank === 'Q' || rank === 'K';
}

function hasAnyEnhancement(card) {
  if (!card || card.state?.hidden) return true; // fail closed on hidden
  const enh = String(card.modifier?.enhancement ?? '').trim().toUpperCase();
  return enh !== '' && enh !== 'NONE';
}

/** Update incremental H1 deck state on `next` (mutates `next` in place after caller cloned `previous`). */
export function advanceDeckState(next, visible, decision) {
  if (visible?.state === 'SHOP' || visible?.state === 'BLIND_SELECT') {
    syncDeckFromBetweenRoundMultiset(next, visible);
  }
  const { method, params = {} } = decision;
  const jokerCards = visible.jokers?.cards ?? [];
  const owns = effect => jokerCards.some(joker => effect.has(joker.key));
  const ownsKey = key => jokerCards.some(joker => joker.key === key);

  // Self-consistency check whenever a fully visible hand is on screen.
  if (Array.isArray(next.deckCards) && visible.state === 'SELECTING_HAND') {
    const handCards = visible.hand?.cards ?? [];
    if (handCards.length > 0 && !handCards.some(c => c.state?.hidden)) {
      if (!matchVisibleCardsToDeckIndices(handCards, next.deckCards)) {
        dropDeck(next, 'hand_divergence');
        return;
      }
    }
  }

  // If already lost, stay honestly unknown.
  if (next.knownDeckUnmodified !== true && !Array.isArray(next.deckCards)) {
    next.deckTrackingMode = 'unknown_fallback';
    return;
  }

  if (method === 'select') {
    if (owns(ENTER_DECK_EFFECTS)) dropDeck(next, 'enter_deck_joker');
    return;
  }

  if (method === 'discard') {
    if (owns(DISCARD_DECK_EFFECTS)) {
      // Trading Card destroys the single discarded card ONLY on the first discard of the round.
      const discIndices = Array.isArray(params.cards) ? params.cards : [];
      const discardsUsed = visible.round?.discards_used;
      if (discardsUsed === undefined || discardsUsed === null) {
        dropDeck(next, 'discard_deck_joker');
        return;
      }
      if (discardsUsed === 0 && discIndices.length === 1) {
        const card = visible.hand?.cards?.[discIndices[0]];
        if (!card || card.state?.hidden) {
          dropDeck(next, 'discard_deck_joker');
          return;
        }
        const cards = ensureMaterialized(next);
        if (!cards) return;
        const matched = matchVisibleCardsToDeckIndices([card], cards);
        if (!matched) {
          dropDeck(next, 'discard_deck_joker');
          return;
        }
        cards.splice(matched[0], 1);
      }
    }
    return;
  }

  if (method === 'play') {
    const handCards = visible.hand?.cards ?? [];
    const playedIndices = Array.isArray(params.cards) ? params.cards : [];
    const playedCards = playedIndices.map(idx => handCards[idx]);

    // Check Glass shatter risk strictly on PLAYED cards:
    // - Unplayed face-down cards remaining in hand can never shatter.
    // - Playing a face-down card can only risk Glass shatter if the tracked deck actually has >= 1 Glass card.
    const glassInDeck = hasGlassInDeck(next);
    for (const card of playedCards) {
      if (!card) {
        dropDeck(next, 'hidden_hand_card');
        return;
      }
      if (card.state?.hidden) {
        if (glassInDeck) {
          dropDeck(next, 'hidden_hand_card');
          return;
        }
        continue;
      }
      if (String(card.modifier?.enhancement ?? '').toUpperCase() === 'GLASS') {
        dropDeck(next, 'glass_card_played');
        return;
      }
    }

    if (owns(PLAY_DECK_EFFECTS)) {
      // Hiker modifies extraChips on scoring cards (not exposed by BalatroBot): always fail closed.
      if (ownsKey('j_hiker')) {
        dropDeck(next, 'play_deck_joker');
        return;
      }
      const hasPareidolia = ownsKey('j_pareidolia');
      // Vampire only mutates enhanced scoring cards; safe no-op if no played card is enhanced.
      if (ownsKey('j_vampire') && playedCards.some(hasAnyEnhancement)) {
        dropDeck(next, 'play_deck_joker');
        return;
      }
      // Midas Mask only mutates scoring face cards; safe no-op if no played card is a face card.
      if (ownsKey('j_midas_mask') && playedCards.some(c => isFacePlayingCard(c, hasPareidolia))) {
        dropDeck(next, 'play_deck_joker');
        return;
      }

      const handsPlayed = visible.round?.hands_played;
      const isSinglePlay = playedCards.length === 1;
      const singleCard = isSinglePlay ? playedCards[0] : null;
      const hasCopier = ownsKey('j_blueprint') || ownsKey('j_brainstorm');

      // DNA triggers ONLY on the first hand of round with exactly 1 played card.
      if (ownsKey('j_dna') && isSinglePlay) {
        if (handsPlayed === undefined || handsPlayed === null) {
          dropDeck(next, 'play_deck_joker');
          return;
        }
        if (handsPlayed === 0) {
          if (!singleCard || singleCard.state?.hidden || hasCopier) {
            dropDeck(next, 'play_deck_joker');
            return;
          }
          const cards = ensureMaterialized(next);
          if (!cards) return;
          const matched = matchVisibleCardsToDeckIndices([singleCard], cards);
          if (!matched) {
            dropDeck(next, 'play_deck_joker');
            return;
          }
          const template = cards[matched[0]];
          cards.push({
            ...structuredClone(template),
            instanceId: nextDeckCardId(next, null, template),
          });
        }
      }

      // Sixth Sense triggers ONLY on the first hand of round with a single non-Stone 6.
      if (ownsKey('j_sixth_sense') && isSinglePlay) {
        if (handsPlayed === undefined || handsPlayed === null) {
          dropDeck(next, 'play_deck_joker');
          return;
        }
        if (handsPlayed === 0) {
          if (!singleCard || singleCard.state?.hidden) {
            dropDeck(next, 'play_deck_joker');
            return;
          }
          const enh = String(singleCard.modifier?.enhancement ?? '').toUpperCase();
          if (enh !== 'STONE' && String(singleCard.value?.rank ?? '') === '6') {
            const cards = ensureMaterialized(next);
            if (!cards) return;
            const matched = matchVisibleCardsToDeckIndices([singleCard], cards);
            if (!matched) {
              dropDeck(next, 'play_deck_joker');
              return;
            }
            cards.splice(matched[0], 1);
          }
        }
      }
    }
    return;
  }

  // Shop playing card purchase (Magic Trick / Illusion).
  if (method === 'buy') {
    const bought = selectedItem(visible.shop, params.card);
    if (bought && ['DEFAULT', 'ENHANCED'].includes(bought.set)) {
      const spec = parseVisiblePlayingCard(bought);
      if (!spec) {
        dropDeck(next, 'unparsed_shop_card');
        return;
      }
      const cards = ensureMaterialized(next);
      if (cards) cards.push({ ...spec, instanceId: nextDeckCardId(next, bought, spec) });
    }
    return;
  }

  // Booster pack pick or consumable use.
  const consumed = method === 'pack' ? selectedItem(visible.pack, params.card)
    : method === 'use' ? selectedItem(visible.consumables, params.consumable)
    : undefined;
  if (!consumed) return;

  if (consumed.set === 'PLANET' || consumed.set === 'JOKER') return;
  if (consumed.set === 'TAROT' && NON_MODIFYING_TAROTS.has(consumed.key)) return;
  if (consumed.set === 'SPECTRAL' && NON_MODIFYING_SPECTRALS.has(consumed.key)) return;

  // Standard pack playing card added to deck.
  if (['DEFAULT', 'ENHANCED'].includes(consumed.set)) {
    const spec = parseVisiblePlayingCard(consumed);
    if (!spec) {
      dropDeck(next, 'unparsed_pack_card');
      return;
    }
    const cards = ensureMaterialized(next);
    if (cards) cards.push({ ...spec, instanceId: nextDeckCardId(next, consumed, spec) });
    return;
  }

  const key = consumed.key;
  const handCards = visible.hand?.cards ?? [];

  // Deterministic targeted Tarots & Spectrals.
  const isEnhTarot = Object.hasOwn(ENHANCEMENT_TAROTS, key);
  const isSuitTarot = Object.hasOwn(SUIT_TAROTS, key);
  const isSealSpectral = Object.hasOwn(SEAL_SPECTRALS, key);
  const isDeterministicTargeted = isEnhTarot || isSuitTarot || isSealSpectral
    || key === 'c_hanged_man' || key === 'c_strength' || key === 'c_death' || key === 'c_cryptid';

  if (!isDeterministicTargeted) {
    dropDeck(next, `nondeterministic:${key ?? consumed.set ?? 'unknown'}`);
    return;
  }

  const targetIndices = extractTargetIndices(params);
  if (!targetIndices) {
    dropDeck(next, `missing_targets:${key}`);
    return;
  }
  if (key === 'c_death' && targetIndices.length !== 2) {
    dropDeck(next, 'invalid_death_targets');
    return;
  }
  if (key === 'c_cryptid' && targetIndices.length !== 1) {
    dropDeck(next, 'invalid_cryptid_targets');
    return;
  }

  const targetCards = targetIndices.map(i => handCards[i]);
  if (targetCards.some(c => !c || c.state?.hidden)) {
    dropDeck(next, `hidden_or_missing_target:${key}`);
    return;
  }

  const cards = ensureMaterialized(next);
  if (!cards) return;

  const matchedDeckIndices = matchVisibleCardsToDeckIndices(targetCards, cards);
  if (!matchedDeckIndices) {
    dropDeck(next, `unmatched_target:${key}`);
    return;
  }

  if (isEnhTarot) {
    const enh = ENHANCEMENT_TAROTS[key];
    for (const di of matchedDeckIndices) cards[di].enhancement = enh;
    return;
  }
  if (isSuitTarot) {
    const suit = SUIT_TAROTS[key];
    for (const di of matchedDeckIndices) cards[di].suit = suit;
    return;
  }
  if (isSealSpectral) {
    const seal = SEAL_SPECTRALS[key];
    for (const di of matchedDeckIndices) cards[di].seal = seal;
    return;
  }
  if (key === 'c_strength') {
    for (const di of matchedDeckIndices) {
      const idx = RANKS.indexOf(cards[di].rank);
      cards[di].rank = RANKS[(idx + 1) % RANKS.length];
    }
    return;
  }
  if (key === 'c_hanged_man') {
    for (const di of [...matchedDeckIndices].sort((a, b) => b - a)) {
      cards.splice(di, 1);
    }
    return;
  }
  if (key === 'c_death') {
    // In Balatro, Death converts the LEFTmost selected card into the RIGHTmost selected card.
    const leftPos = targetIndices[0] < targetIndices[1] ? 0 : 1;
    const rightPos = 1 - leftPos;
    const leftCard = cards[matchedDeckIndices[leftPos]];
    const rightCard = cards[matchedDeckIndices[rightPos]];
    leftCard.rank = rightCard.rank;
    leftCard.suit = rightCard.suit;
    leftCard.edition = rightCard.edition;
    leftCard.enhancement = rightCard.enhancement;
    leftCard.seal = rightCard.seal;
    leftCard.extraChips = rightCard.extraChips;
    return;
  }
  if (key === 'c_cryptid') {
    const template = cards[matchedDeckIndices[0]];
    for (let copy = 0; copy < 2; copy++) {
      cards.push({
        ...structuredClone(template),
        instanceId: nextDeckCardId(next, null, template),
      });
    }
  }
}

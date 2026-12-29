/** Ephemeral, H1-strict per-blind draw-pile belief tracker (Section 4 of pilot-v3-p1-spec).
 * Lives strictly outside `visible`, `state.observed`, and persistent `tracker`.
 * Output to the round engine is exclusively `DrawBelief` (`exact` | `exchangeable` | `unknown`).
 * Fails closed to `unknown` on any unreconcilable mutation, negative count, or divergence. */
import { RANKS, standardDeck } from '../../dist/src/catalog/initial.js';
import { classifyHand } from '../../dist/src/rules/scoring.js';
import {
  canonicalDeckCardsFromMultiset,
  parseCardPermanentBonus,
  projectBetweenRoundDeckMultiset,
} from '../../tools/playtest-visible-state.mjs';
import {
  ENTER_DECK_EFFECTS,
  NON_MODIFYING_SPECTRALS,
  NON_MODIFYING_TAROTS,
} from './deck-tracker.mjs';
import {
  buildRoundInput,
  canonicalizeJokerMultiset,
  normalizeJokerCatalogId,
  translateVisibleJoker,
} from './round-adapter.mjs';
import { filterConsistentAmberAcornPermutations } from './round-engine/scorer.ts';

const JOKER_ROSTER_MUTATING_CONSUMABLES = new Set([
  'c_judgement', 'c_wraith', 'c_soul', 'c_ankh', 'c_hex', 'c_ectoplasm', 'c_wheel_of_fortune',
]);
const OBSERVED_HAND_TO_ID = {
  'High Card': 'high_card',
  Pair: 'pair',
  'Two Pair': 'two_pair',
  'Three of a Kind': 'three_kind',
  Straight: 'straight',
  Flush: 'flush',
  'Full House': 'full_house',
  'Four of a Kind': 'four_kind',
  'Straight Flush': 'straight_flush',
  'Five of a Kind': 'five_kind',
  'Flush House': 'flush_house',
  'Flush Five': 'flush_five',
};
const CONTAINED_TWO_PAIR = new Set(['two_pair', 'full_house', 'flush_house']);
const CONTAINED_STRAIGHT = new Set(['straight', 'straight_flush']);

function matchesSuitPublic(card, targetSuit, hasSmeared) {
  if (isHiddenCard(card)) return false;
  const enh = String(card.modifier?.enhancement ?? '').toUpperCase();
  if (enh === 'STONE') return false;
  if (enh === 'WILD') return true;
  const suit = String(card.value?.suit ?? '');
  if (!hasSmeared) return suit === targetSuit;
  const redA = suit === 'H' || suit === 'D';
  const redB = targetSuit === 'H' || targetSuit === 'D';
  return redA === redB;
}

function inferPlayedHandIdFromPublicHands(beforeVisible, afterVisible) {
  const beforeHands = beforeVisible?.hands;
  const afterHands = afterVisible?.hands;
  if (!beforeHands || !afterHands) return null;
  const incremented = [];
  for (const [name, id] of Object.entries(OBSERVED_HAND_TO_ID)) {
    const b = beforeHands[name]?.played_this_round;
    const a = afterHands[name]?.played_this_round;
    if (Number.isSafeInteger(b) && Number.isSafeInteger(a) && a > b) {
      incremented.push(id);
    }
  }
  return incremented.length === 1 ? incremented[0] : null;
}

const VALID_RANKS = new Set(RANKS);
const VALID_SUITS = new Set(['S', 'H', 'D', 'C']);
const SUIT_ORDER = { S: 0, H: 1, D: 2, C: 3 };
const RANK_ORDER = Object.fromEntries(RANKS.map((r, i) => [r, i]));
const ENHANCEMENT_MAP = {
  NONE: 'none', BONUS: 'bonus', MULT: 'mult', WILD: 'wild',
  GLASS: 'glass', STEEL: 'steel', STONE: 'stone', GOLD: 'gold', LUCKY: 'lucky',
};
const EDITION_MAP = {
  NONE: 'base', BASE: 'base', FOIL: 'foil', HOLO: 'holographic',
  HOLOGRAPHIC: 'holographic', POLYCHROME: 'polychrome', NEGATIVE: 'negative',
};
const SEAL_MAP = { NONE: 'none', GOLD: 'gold', RED: 'red', BLUE: 'blue', PURPLE: 'purple' };
const ENH_ORDER = { none: 0, bonus: 1, mult: 2, wild: 3, glass: 4, steel: 5, stone: 6, gold: 7, lucky: 8 };
const ED_ORDER = { base: 0, foil: 1, holographic: 2, polychrome: 3, negative: 4 };
const SEAL_ORDER = { none: 0, gold: 1, red: 2, blue: 3, purple: 4 };

const ENHANCEMENT_TAROTS = {
  c_chariot: 'steel', c_justice: 'glass', c_empress: 'mult',
  c_heirophant: 'bonus', c_hierophant: 'bonus', c_magician: 'lucky',
  c_devil: 'gold', c_tower: 'stone', c_lovers: 'wild',
};
const SUIT_TAROTS = { c_star: 'D', c_moon: 'C', c_sun: 'H', c_world: 'S' };
const SEAL_SPECTRALS = { c_deja_vu: 'red', c_trance: 'blue', c_medium: 'purple', c_talisman: 'gold' };

function isHiddenCard(card) {
  return !card || Boolean(card.state?.hidden) || (Array.isArray(card.state) && card.state.includes('HIDDEN'));
}

function isDebuffedCard(card) {
  return Boolean(card?.state?.debuff) || (Array.isArray(card?.state) && card.state.includes('DEBUFF'));
}

function normEnum(raw, map) {
  if (raw === undefined || raw === null || raw === '') return map.NONE;
  const upper = String(raw).trim().toUpperCase();
  return Object.hasOwn(map, upper) ? map[upper] : null;
}

function cardSpecKey(spec) {
  return `${spec.rank}|${spec.suit}|${spec.enhancement}|${spec.edition}|${spec.seal}|${spec.extraChips}`;
}

function cardBaseKey(spec) {
  return `${spec.rank}|${spec.suit}|${spec.enhancement}|${spec.edition}|${spec.seal}`;
}

function compareCardSpecs(a, b) {
  return (SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit])
    || (RANK_ORDER[a.rank] - RANK_ORDER[b.rank])
    || (ENH_ORDER[a.enhancement] - ENH_ORDER[b.enhancement])
    || (ED_ORDER[a.edition] - ED_ORDER[b.edition])
    || (SEAL_ORDER[a.seal] - SEAL_ORDER[b.seal])
    || ((a.extraChips ?? 0) - (b.extraChips ?? 0));
}

function parseVisibleHandCardSpec(card) {
  if (isHiddenCard(card)) return null;
  const rawRank = card.value?.rank === 'T' ? '10' : String(card.value?.rank ?? '');
  const suit = String(card.value?.suit ?? '');
  if (!VALID_RANKS.has(rawRank) || !VALID_SUITS.has(suit)) return null;
  const mod = card.modifier && !Array.isArray(card.modifier) ? card.modifier : {};
  const enhancement = normEnum(mod.enhancement, ENHANCEMENT_MAP);
  const edition = normEnum(mod.edition, EDITION_MAP);
  const seal = normEnum(mod.seal, SEAL_MAP);
  if (enhancement === null || edition === null || seal === null) return null;
  const debuffed = isDebuffedCard(card);
  const extraChips = debuffed ? null : (parseCardPermanentBonus(card, rawRank, enhancement) ?? 0);
  return { rank: rawRank, suit, enhancement, edition, seal, extraChips, debuffed };
}

function fromDeckCardsToMap(deckCards) {
  const pool = new Map();
  for (const c of deckCards) {
    const spec = {
      rank: c.rank,
      suit: c.suit,
      enhancement: c.enhancement ?? 'none',
      edition: c.edition ?? 'base',
      seal: c.seal ?? 'none',
      extraChips: Number.isSafeInteger(c.extraChips) ? c.extraChips : 0,
    };
    const key = cardSpecKey(spec);
    const existing = pool.get(key);
    if (existing) existing.count += 1;
    else pool.set(key, { card: spec, count: 1 });
  }
  return pool;
}

function clonePoolMap(pool) {
  const copy = new Map();
  for (const [k, v] of pool.entries()) {
    copy.set(k, { card: { ...v.card }, count: v.count });
  }
  return copy;
}

function sumPool(pool) {
  let s = 0;
  for (const v of pool.values()) s += v.count;
  return s;
}

function poolToCanonicalArray(pool) {
  return [...pool.values()]
    .filter(e => e.count > 0)
    .sort((a, b) => compareCardSpecs(a.card, b.card))
    .map(e => ({ card: { ...e.card }, count: e.count }));
}

function activeBossName(visible) {
  const active = Object.values(visible?.blinds ?? {}).find(b => b?.status === 'CURRENT');
  return active?.type === 'BOSS' ? String(active.name ?? '') : '';
}

function currentSelectedBossName(visible) {
  const active = Object.values(visible?.blinds ?? {}).find(b => b?.status === 'SELECT' || b?.status === 'CURRENT');
  return active?.type === 'BOSS' ? String(active.name ?? '') : '';
}

function isFaceCardObj(card, hasPareidolia) {
  if (isHiddenCard(card)) return true;
  const enh = String(card.modifier?.enhancement ?? '').toUpperCase();
  if (enh === 'STONE') return false;
  if (hasPareidolia) return true;
  const r = String(card.value?.rank ?? '');
  return r === 'J' || r === 'Q' || r === 'K';
}

function hasAnyEnhancementObj(card) {
  if (isHiddenCard(card)) return true;
  const enh = String(card.modifier?.enhancement ?? '').trim().toUpperCase();
  return enh !== '' && enh !== 'NONE';
}

/** Subtract a single observed card from `pool` (returns false if impossible or ambiguous). */
function subtractCardFromPool(pool, spec) {
  if (!spec.debuffed && spec.extraChips !== null) {
    const key = cardSpecKey(spec);
    const entry = pool.get(key);
    if (!entry || entry.count <= 0) return { ok: false, reason: 'impossible_card_arrival' };
    entry.count -= 1;
    if (entry.count === 0) pool.delete(key);
    return { ok: true, resolvedKey: key, resolvedCard: entry.card };
  }
  // Debuffed card hides permanent bonus tooltip: allow ONLY if a unique signature matches in pool.
  const base = cardBaseKey(spec);
  const matches = [];
  for (const [k, entry] of pool.entries()) {
    if (entry.count > 0 && cardBaseKey(entry.card) === base) matches.push([k, entry]);
  }
  if (matches.length === 0) return { ok: false, reason: 'impossible_debuffed_card' };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous_debuffed_bonus' };
  const [key, entry] = matches[0];
  entry.count -= 1;
  if (entry.count === 0) pool.delete(key);
  return { ok: true, resolvedKey: key, resolvedCard: entry.card };
}

function multisetCount(specs) {
  const map = new Map();
  for (const s of specs) {
    const k = cardSpecKey(s);
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return map;
}

/** Create a per-session ephemeral round belief controller. */
export function createRoundBeliefTracker() {
  let capturedD0 = null; // Map<sig, { card, count }> captured between rounds (empty hand)
  let capturedD0Count = 0;
  let capturedJokers = null; // canonical unordered VisibleJoker[] captured strictly in SHOP / BLIND_SELECT

  let inBlind = false;
  let blindKey = null; // `${ante}:${round}:${boss}`
  let activeJokerBelief = null; // canonical unordered VisibleJoker[] active ONLY when hidden jokers are present
  let activeConsistentPerms = null; // H1-clean canonical index permutations consistent with observed public scoreDelta(s)
  let loyaltyTracker = null; // BUG-07: { rem: number, crimsonDebuffed: boolean } | null when Crimson Heart desyncs tooltip
  let mode = 'unknown'; // 'exact' | 'exchangeable' | 'unknown'
  let unknownReason = 'Sin composición inicial de ciega confirmada.';
  let unknownDrawCount = null;
  let poolU = null; // remaining unknown identities U = D0 - visible arrivals
  let drawCount = 0;
  let hiddenInHand = 0;
  let hiddenRemoved = 0;
  let prevHandResolved = []; // array aligned with previous visible.hand.cards: null (hidden) | CardSpec (resolved exact extraChips)
  const appliedActionIds = new Set();

  function dropToUnknown(reason, knownSize = null) {
    mode = 'unknown';
    unknownReason = reason;
    unknownDrawCount = Number.isSafeInteger(knownSize) && knownSize >= 0 ? knownSize : null;
    poolU = null;
  }

  function resetBlind() {
    inBlind = false;
    blindKey = null;
    activeJokerBelief = null;
    activeConsistentPerms = null;
    mode = 'unknown';
    unknownReason = 'Fuera de ciega activa.';
    unknownDrawCount = null;
    poolU = null;
    drawCount = 0;
    hiddenInHand = 0;
    hiddenRemoved = 0;
    prevHandResolved = [];
    loyaltyTracker = null;
  }

  function syncLoyaltyFromVisible(visible, boss) {
    const rawJokers = visible?.jokers?.cards;
    if (!Array.isArray(rawJokers)) return;
    const lc = rawJokers.find(j => j && !isHiddenCard(j) && j.key === 'j_loyalty_card');
    if (!lc) {
      loyaltyTracker = null;
      return;
    }
    const debuffed = Boolean(lc.state?.debuff) || (Array.isArray(lc.state) && lc.state.includes('DEBUFF'));
    if (debuffed) {
      if (loyaltyTracker && boss === 'Crimson Heart') loyaltyTracker.crimsonDebuffed = true;
      return;
    }
    const eff = String(lc.value?.effect ?? '');
    const m = /(\d+)\s+remaining/i.exec(eff);
    const parsedRem = /active/i.test(eff) || (m && Number(m[1]) === 0)
      ? 0
      : (m ? Number(m[1]) : null);
    if (!loyaltyTracker && parsedRem !== null && Number.isSafeInteger(parsedRem)) {
      loyaltyTracker = { rem: parsedRem, crimsonDebuffed: false };
    } else if (loyaltyTracker && parsedRem !== null && Number.isSafeInteger(parsedRem)) {
      if (!loyaltyTracker.crimsonDebuffed) {
        loyaltyTracker.rem = parsedRem;
      } else if (parsedRem === loyaltyTracker.rem) {
        loyaltyTracker.crimsonDebuffed = false;
      }
    }
  }

  function captureBetweenRoundJokers(visible) {
    if (!visible || (visible.state !== 'SHOP' && visible.state !== 'BLIND_SELECT')) return false;
    const rawJokers = visible.jokers?.cards;
    if (!Array.isArray(rawJokers)) {
      capturedJokers = null;
      return false;
    }
    const translated = [];
    for (const j of rawJokers) {
      if (isHiddenCard(j)) {
        capturedJokers = null;
        return false;
      }
      const tr = translateVisibleJoker(j);
      if (!tr) {
        capturedJokers = null;
        return false;
      }
      translated.push(tr);
    }
    capturedJokers = canonicalizeJokerMultiset(translated);
    return true;
  }

  function activateJokerBeliefFromSelect(beforeVisible, afterVisible, boss) {
    activeJokerBelief = null;
    activeConsistentPerms = null;
    const afterJokers = afterVisible?.jokers?.cards;
    if (!Array.isArray(afterJokers) || !afterJokers.some(isHiddenCard)) return;
    if (!capturedJokers || afterJokers.length !== capturedJokers.length) return;
    // Fail closed if any enter-blind joker could silently mutate/destroy/create jokers (e.g. Ceremonial Dagger, Riff-Raff).
    if (capturedJokers.some(j => !j.debuffed && (
      j.catalogId === 'ceremonial'
      || j.catalogId === 'riff_raff'
      || (j.catalogId === 'madness' && boss !== 'Amber Acorn')
    ))) {
      return;
    }
    const cloned = canonicalizeJokerMultiset(capturedJokers);
    const initialHandLen = afterVisible.hand?.cards?.length ?? 0;
    const hasMarble = cloned.some(j => !j.debuffed && j.catalogId === 'marble');
    const hasCertificate = cloned.some(j => !j.debuffed && j.catalogId === 'certificate');
    for (const j of cloned) {
      if (j.debuffed) continue;
      if (j.catalogId === 'blue_joker') {
        if (hasMarble || hasCertificate) j.counters.chips = null;
        else if (Number.isSafeInteger(j.counters.chips)) {
          j.counters.chips = Math.max(0, j.counters.chips - 2 * initialHandLen);
        }
      } else if (j.catalogId === 'stone' && hasMarble) {
        j.counters.chips = null;
      }
    }
    activeJokerBelief = canonicalizeJokerMultiset(cloned);
  }

  function reconcileJokerBeliefInBlind(beforeVisible, decision, afterVisible, boss) {
    if (!activeJokerBelief) return;
    const afterJokers = afterVisible?.jokers?.cards;
    if (!Array.isArray(afterJokers) || !afterJokers.some(isHiddenCard)) {
      activeJokerBelief = null;
      activeConsistentPerms = null;
      return;
    }
    if (afterJokers.length !== activeJokerBelief.length) {
      // Fail closed on any joker count divergence.
      activeJokerBelief = null;
      activeConsistentPerms = null;
      return;
    }

    const method = decision?.method;
    const params = decision?.params ?? {};
    if (method === 'rearrange') {
      activeConsistentPerms = null;
      return;
    }
    if (method === 'sell') {
      activeJokerBelief = null;
      activeConsistentPerms = null;
      return;
    }

    // Preserve stable index ordering across the blind so `activeConsistentPerms` indices never drift.
    const next = activeJokerBelief.map(j => ({
      ...j,
      counters: { ...j.counters },
    }));
    const hasActiveId = id => next.some(j => !j.debuffed && j.catalogId === id);

    if (method === 'use') {
      const cons = beforeVisible?.consumables?.cards?.[params.consumable];
      if (!cons || isHiddenCard(cons) || JOKER_ROSTER_MUTATING_CONSUMABLES.has(cons.key)) {
        activeJokerBelief = null;
        return;
      }
      if (cons.set === 'PLANET') {
        for (const j of next) {
          if (!j.debuffed && j.catalogId === 'constellation' && Number.isSafeInteger(j.counters.x100)) {
            j.counters.x100 += 10;
          }
        }
      } else if (cons.set === 'TAROT') {
        for (const j of next) {
          if (!j.debuffed && j.catalogId === 'fortune_teller' && Number.isSafeInteger(j.counters.mult)) {
            j.counters.mult += 1;
          }
        }
      }
      if (cons.set !== 'PLANET' && !NON_MODIFYING_TAROTS.has(cons.key) && !NON_MODIFYING_SPECTRALS.has(cons.key)) {
        // Card/deck-mutating consumable: conservatively null deck-dependent counters without dropping identity.
        for (const j of next) {
          if (j.debuffed) continue;
          if (j.catalogId === 'steel_joker' || j.catalogId === 'hologram' || j.catalogId === 'glass' || j.catalogId === 'caino') {
            j.counters.x100 = null;
          } else if (j.catalogId === 'stone' || j.catalogId === 'blue_joker') {
            j.counters.chips = null;
          } else if (j.catalogId === 'erosion') {
            j.counters.mult = null;
          } else if (j.catalogId === 'drivers_license') {
            j.counters.enhanced = null;
          }
        }
      }
      activeJokerBelief = activeConsistentPerms ? next : canonicalizeJokerMultiset(next);
      return;
    }

    const beforeHand = beforeVisible?.hand?.cards ?? [];
    const afterHand = afterVisible?.hand?.cards ?? [];
    const indices = Array.isArray(params.cards) ? params.cards : [];
    const actedCards = indices.map(i => beforeHand[i]);
    const anyHiddenActed = actedCards.some(isHiddenCard);
    const drawnCount = Math.max(0, afterHand.length - (beforeHand.length - indices.length));
    const hasSmeared = hasActiveId('smeared');
    const hasPareidolia = hasActiveId('pareidolia');

    if (method === 'discard') {
      const tradingFired = hasActiveId('trading') && indices.length === 1 && (beforeVisible?.round?.discards_used ?? 0) === 0;
      for (const j of next) {
        if (j.debuffed) continue;
        if (j.catalogId === 'ramen') {
          if (Number.isSafeInteger(j.counters.x100)) {
            const nx = j.counters.x100 - indices.length;
            if (nx <= 100) {
              // Ramen self-destructs -> fail closed.
              activeJokerBelief = null;
              return;
            }
            j.counters.x100 = nx;
          }
        } else if (j.catalogId === 'green_joker') {
          const cur = Number.isSafeInteger(j.counters.mult) ? j.counters.mult
            : Number.isSafeInteger(j.counters.greenMult) ? j.counters.greenMult : null;
          if (cur !== null) {
            const nm = Math.max(0, cur - 1);
            j.counters.mult = nm;
            j.counters.greenMult = nm;
          }
        } else if (j.catalogId === 'blue_joker') {
          if (Number.isSafeInteger(j.counters.chips)) {
            j.counters.chips = Math.max(0, j.counters.chips - 2 * drawnCount);
          }
        } else if (j.catalogId === 'yorick') {
          if (Number.isSafeInteger(j.counters.remaining) && j.counters.remaining > 0) {
            let rem = j.counters.remaining - indices.length;
            let procs = 0;
            while (rem <= 0) {
              procs++;
              rem += 23;
            }
            j.counters.remaining = rem;
            if (procs > 0 && Number.isSafeInteger(j.counters.x100)) {
              j.counters.x100 += procs * 100;
            }
          }
        } else if (j.catalogId === 'castle') {
          if (anyHiddenActed) {
            j.counters.chips = null;
          } else if (j.targetSuit !== null && Number.isSafeInteger(j.counters.chips)) {
            let matches = 0;
            for (const c of actedCards) {
              if (!isDebuffedCard(c) && matchesSuitPublic(c, j.targetSuit, hasSmeared)) matches++;
            }
            j.counters.chips += 3 * matches;
          }
        } else if (j.catalogId === 'hit_the_road') {
          if (anyHiddenActed) {
            j.counters.x100 = null;
          } else if (Number.isSafeInteger(j.counters.x100)) {
            let jacks = 0;
            for (const c of actedCards) {
              if (!isDebuffedCard(c) && String(c?.modifier?.enhancement ?? '').toUpperCase() !== 'STONE' && String(c?.value?.rank ?? '') === 'J') {
                jacks++;
              }
            }
            j.counters.x100 += 50 * jacks;
          }
        } else if (j.catalogId === 'erosion' && tradingFired) {
          j.counters.mult = null;
        }
      }
      activeJokerBelief = activeConsistentPerms ? next : canonicalizeJokerMultiset(next);
      return;
    }

    if (method === 'play') {
      // Online H1-clean Amber Acorn permutation posterior: condition on public scoreDelta BEFORE advancing counters.
      if (boss === 'Amber Acorn' && !anyHiddenActed && indices.length > 0) {
        const beforeChips = Number(beforeVisible?.round?.chips ?? NaN);
        const afterChips = Number(afterVisible?.round?.chips ?? NaN);
        const observedDelta = afterChips - beforeChips;
        if (Number.isFinite(observedDelta) && observedDelta > 0) {
          try {
            const beforeJb = {
              kind: 'unordered_multiset',
              jokers: activeJokerBelief,
              ...(activeConsistentPerms ? { consistentPermutations: activeConsistentPerms } : {}),
            };
            const beforeInput = buildRoundInput(beforeVisible, null, undefined, null, beforeJb);
            const filtered = filterConsistentAmberAcornPermutations(beforeInput, indices, observedDelta, activeConsistentPerms);
            if (filtered && filtered.length > 0) {
              activeConsistentPerms = filtered;
            }
          } catch {
            // Partial fixtures without full v1 hands skip calibration cleanly without crashing.
          }
        }
      }

      const playedHandId = inferPlayedHandIdFromPublicHands(beforeVisible, afterVisible);
      const anyEnhanced = actedCards.some(hasAnyEnhancementObj);
      const anyGlass = actedCards.some(c => isHiddenCard(c) || String(c?.modifier?.enhancement ?? '').toUpperCase() === 'GLASS');
      const anyLucky = actedCards.some(c => isHiddenCard(c) || String(c?.modifier?.enhancement ?? '').toUpperCase() === 'LUCKY');
      const anyFace = actedCards.some(c => isFaceCardObj(c, hasPareidolia));
      const allNonFaceVisible = !anyHiddenActed && !anyFace;
      const anyTwo = actedCards.some(c => isHiddenCard(c) || String(c?.value?.rank ?? '') === '2');
      const dnaFired = hasActiveId('dna') && indices.length === 1 && (beforeVisible?.round?.hands_played ?? 0) === 0;

      // Classify exact scoring played cards when all played cards are visible (fixes Vampire/Ride the Bus/Wee counter wipes!).
      let scoringActedCards = null;
      if (!anyHiddenActed && actedCards.length > 0) {
        const catCards = [];
        let okCat = true;
        for (let k = 0; k < actedCards.length; k++) {
          const spec = parseVisibleHandCardSpec(actedCards[k]);
          if (!spec) { okCat = false; break; }
          catCards.push({
            instanceId: String(k),
            rank: spec.rank,
            suit: spec.suit,
            edition: spec.edition ?? 'base',
            enhancement: spec.enhancement ?? 'none',
            seal: spec.seal ?? 'none',
            extraChips: spec.extraChips ?? 0,
            debuff: spec.debuffed,
          });
        }
        if (okCat && catCards.length > 0) {
          const roster = next.filter(j => !j.debuffed).map(j => j.catalogId);
          const classified = classifyHand(catCards, roster);
          const scIdx = hasActiveId('splash')
            ? actedCards.map((_, k) => k)
            : classified.scoring.map(c => Number(c.instanceId));
          scoringActedCards = scIdx.map(k => actedCards[k]).filter(c => c && !isDebuffedCard(c));
        }
      }
      const hasMidasMask = hasActiveId('midas_mask');
      const hasAnyRetrigger = hasActiveId('hanging_chad') || hasActiveId('sock_and_buskin')
        || hasActiveId('hack') || hasActiveId('selzer') || hasActiveId('dusk');

      for (const j of next) {
        if (j.debuffed) continue;
        if (j.catalogId === 'green_joker') {
          const cur = Number.isSafeInteger(j.counters.mult) ? j.counters.mult
            : Number.isSafeInteger(j.counters.greenMult) ? j.counters.greenMult : null;
          if (cur !== null) {
            const hookDiscardsHeld = boss === 'The Hook' && (beforeVisible?.hand?.cards?.length ?? 0) > indices.length;
            const nextVal = Math.max(0, cur + (hookDiscardsHeld ? 0 : 1));
            j.counters.mult = nextVal;
            j.counters.greenMult = nextVal;
          }
        } else if (j.catalogId === 'ice_cream') {
          if (Number.isSafeInteger(j.counters.chips)) {
            const nc = j.counters.chips - 5;
            if (nc <= 0) {
              activeJokerBelief = null;
              activeConsistentPerms = null;
              return;
            }
            j.counters.chips = nc;
          }
        } else if (j.catalogId === 'selzer') {
          if (Number.isSafeInteger(j.counters.hands)) {
            const nh = j.counters.hands - 1;
            if (nh <= 0) {
              activeJokerBelief = null;
              activeConsistentPerms = null;
              return;
            }
            j.counters.hands = nh;
          }
        } else if (j.catalogId === 'loyalty_card') {
          if (Number.isSafeInteger(j.counters.remaining)) {
            j.counters.remaining = j.counters.remaining === 0 ? 5 : j.counters.remaining - 1;
          }
        } else if (j.catalogId === 'square') {
          if (indices.length === 4 && Number.isSafeInteger(j.counters.chips)) {
            j.counters.chips += 4;
          }
        } else if (j.catalogId === 'blue_joker') {
          if (boss === 'The Hook' || dnaFired) j.counters.chips = null;
          else if (Number.isSafeInteger(j.counters.chips)) {
            j.counters.chips = Math.max(0, j.counters.chips - 2 * drawnCount);
          }
        } else if (j.catalogId === 'trousers') {
          if (playedHandId === null) j.counters.mult = null;
          else if (CONTAINED_TWO_PAIR.has(playedHandId) && Number.isSafeInteger(j.counters.mult)) {
            j.counters.mult += 2;
          }
        } else if (j.catalogId === 'runner') {
          if (playedHandId === null) j.counters.chips = null;
          else if (CONTAINED_STRAIGHT.has(playedHandId) && Number.isSafeInteger(j.counters.chips)) {
            j.counters.chips += 15;
          }
        } else if (j.catalogId === 'ride_the_bus') {
          if (scoringActedCards !== null) {
            const scoringFace = scoringActedCards.some(c => isFaceCardObj(c, hasPareidolia));
            if (scoringFace) j.counters.mult = 0;
            else if (Number.isSafeInteger(j.counters.mult)) j.counters.mult += 1;
          } else if (allNonFaceVisible) {
            if (Number.isSafeInteger(j.counters.mult)) j.counters.mult += 1;
          } else {
            j.counters.mult = null;
          }
        } else if (j.catalogId === 'wee') {
          if (anyTwo) {
            if (scoringActedCards !== null && !hasAnyRetrigger && !scoringActedCards.some(c => String(c?.modifier?.seal ?? '').toUpperCase() === 'RED')) {
              const twos = scoringActedCards.filter(c => String(c?.value?.rank ?? '') === '2' && String(c?.modifier?.enhancement ?? '').toUpperCase() !== 'STONE').length;
              if (Number.isSafeInteger(j.counters.chips)) j.counters.chips += 8 * twos;
            } else {
              j.counters.chips = null;
            }
          }
        } else if (j.catalogId === 'obelisk') {
          j.counters.x100 = null;
        } else if (j.catalogId === 'vampire' && anyEnhanced) {
          if (scoringActedCards !== null && !hasMidasMask) {
            const stripped = scoringActedCards.filter(hasAnyEnhancementObj).length;
            if (Number.isSafeInteger(j.counters.x100)) j.counters.x100 += 10 * stripped;
          } else {
            j.counters.x100 = null;
          }
        } else if (j.catalogId === 'lucky_cat' && anyLucky) {
          j.counters.x100 = null;
        } else if ((j.catalogId === 'glass' || j.catalogId === 'caino') && anyGlass) {
          j.counters.x100 = null;
        } else if (j.catalogId === 'hologram' && dnaFired) {
          j.counters.x100 = null;
        }
      }
      activeJokerBelief = activeConsistentPerms ? next : canonicalizeJokerMultiset(next);
      return;
    }

    // Any unexpected method inside a hidden-joker blind fails closed.
    activeJokerBelief = null;
    activeConsistentPerms = null;
  }

  function captureBetweenRound(visible, tracker) {
    if (!visible || (visible.state !== 'SHOP' && visible.state !== 'BLIND_SELECT')) return false;
    captureBetweenRoundJokers(visible);
    if ((visible.hand?.cards?.length ?? 0) > 0 || (visible.hand?.count ?? 0) > 0) return false;
    const multiset = projectBetweenRoundDeckMultiset(visible);
    if (multiset) {
      const cards = canonicalDeckCardsFromMultiset(multiset);
      if (cards && cards.length > 0) {
        capturedD0 = fromDeckCardsToMap(cards);
        capturedD0Count = cards.length;
        return true;
      }
    }
    if (Array.isArray(tracker?.deckCards) && tracker.deckCards.length > 0) {
      capturedD0 = fromDeckCardsToMap(tracker.deckCards);
      capturedD0Count = tracker.deckCards.length;
      return true;
    }
    if (tracker?.knownDeckUnmodified === true) {
      const std = standardDeck();
      capturedD0 = fromDeckCardsToMap(std);
      capturedD0Count = std.length;
      return true;
    }
    capturedD0 = null;
    capturedD0Count = 0;
    return false;
  }

  function activateBlindFromSelect(beforeVisible, afterVisible, tracker) {
    resetBlind();
    // Refresh D0 from beforeVisible (which was BLIND_SELECT with empty hand) if available.
    if (!capturedD0) captureBetweenRound(beforeVisible, tracker);
    else if (beforeVisible?.state === 'BLIND_SELECT' && (beforeVisible.hand?.cards?.length ?? 0) === 0) {
      captureBetweenRound(beforeVisible, tracker);
    }

    if (afterVisible?.state !== 'SELECTING_HAND') return;
    inBlind = true;
    const boss = activeBossName(afterVisible) || currentSelectedBossName(beforeVisible);
    blindKey = `${afterVisible.ante_num ?? 0}:${afterVisible.round_num ?? 0}:${boss}`;
    activateJokerBeliefFromSelect(beforeVisible, afterVisible, boss);
    // BUG-07: Seed Loyalty Card tracker before entering Crimson Heart in case it is debuffed on entry.
    syncLoyaltyFromVisible(beforeVisible, boss);
    syncLoyaltyFromVisible(afterVisible, boss);

    const jokers = [...(beforeVisible?.jokers?.cards ?? []), ...(afterVisible.jokers?.cards ?? [])];
    if (jokers.some(j => j && !isHiddenCard(j) && ENTER_DECK_EFFECTS.has(j.key))) {
      dropToUnknown('enter_deck_joker_mutation', null);
      return;
    }
    if (boss === 'The Mark') {
      const rem = capturedD0 ? Math.max(0, capturedD0Count - (afterVisible.hand?.cards?.length ?? 0)) : null;
      dropToUnknown('the_mark_conditional_hiding', rem);
      return;
    }
    if (!capturedD0) {
      dropToUnknown('missing_between_round_deck', null);
      return;
    }

    const u = clonePoolMap(capturedD0);
    const handCards = afterVisible.hand?.cards ?? [];
    const resolved = [];
    let hid = 0;
    for (const c of handCards) {
      if (isHiddenCard(c)) {
        hid++;
        resolved.push(null);
      } else {
        const parsed = parseVisibleHandCardSpec(c);
        if (!parsed) {
          dropToUnknown('unparseable_initial_hand_card', null);
          return;
        }
        const sub = subtractCardFromPool(u, parsed);
        if (!sub.ok) {
          dropToUnknown(sub.reason, null);
          return;
        }
        resolved.push(sub.resolvedCard);
      }
    }

    const totalInitial = capturedD0Count;
    const nextDrawCount = totalInitial - handCards.length;
    if (nextDrawCount < 0 || sumPool(u) !== nextDrawCount + hid) {
      dropToUnknown('initial_accounting_mismatch', null);
      return;
    }

    poolU = u;
    drawCount = nextDrawCount;
    hiddenInHand = hid;
    hiddenRemoved = 0;
    prevHandResolved = resolved;
    mode = hid > 0 ? 'exchangeable' : 'exact';
    unknownReason = '';
    unknownDrawCount = null;
  }

  function applyKnownInRoundTransform(beforeVisible, decision) {
    const method = decision?.method;
    const params = decision?.params ?? {};
    if (method !== 'use') return { ok: true, retainedSpecs: null };
    const cons = beforeVisible.consumables?.cards?.[params.consumable];
    if (!cons) return { ok: false, reason: 'missing_consumable' };
    if (cons.set === 'PLANET' || (cons.set === 'TAROT' && NON_MODIFYING_TAROTS.has(cons.key))
      || (cons.set === 'SPECTRAL' && NON_MODIFYING_SPECTRALS.has(cons.key))) {
      return { ok: true, retainedSpecs: prevHandResolved.map(x => (x ? { ...x } : null)), handMutated: false };
    }

    const key = cons.key;
    const isEnh = Object.hasOwn(ENHANCEMENT_TAROTS, key);
    const isSuit = Object.hasOwn(SUIT_TAROTS, key);
    const isSeal = Object.hasOwn(SEAL_SPECTRALS, key);
    const isDet = isEnh || isSuit || isSeal || key === 'c_hanged_man' || key === 'c_strength' || key === 'c_death' || key === 'c_cryptid';
    if (!isDet) return { ok: false, reason: `nondeterministic_consumable:${key ?? 'unknown'}` };

    const targets = Array.isArray(params.cards) ? params.cards
      : Array.isArray(params.targets) ? params.targets : null;
    if (!targets || targets.length === 0) return { ok: false, reason: `missing_consumable_targets:${key}` };
    if (targets.some(i => !Number.isSafeInteger(i) || i < 0 || i >= prevHandResolved.length || prevHandResolved[i] === null)) {
      return { ok: false, reason: `hidden_or_invalid_target:${key}` };
    }

    const updated = prevHandResolved.map(x => (x ? { ...x } : null));
    if (isEnh) {
      for (const i of targets) updated[i].enhancement = ENHANCEMENT_TAROTS[key];
      return { ok: true, retainedSpecs: updated, handMutated: true };
    }
    if (isSuit) {
      for (const i of targets) updated[i].suit = SUIT_TAROTS[key];
      return { ok: true, retainedSpecs: updated, handMutated: true };
    }
    if (isSeal) {
      for (const i of targets) updated[i].seal = SEAL_SPECTRALS[key];
      return { ok: true, retainedSpecs: updated, handMutated: true };
    }
    if (key === 'c_strength') {
      for (const i of targets) {
        const idx = RANKS.indexOf(updated[i].rank);
        updated[i].rank = RANKS[(idx + 1) % RANKS.length];
      }
      return { ok: true, retainedSpecs: updated, handMutated: true };
    }
    if (key === 'c_hanged_man') {
      const rm = new Set(targets);
      return { ok: true, retainedSpecs: updated.filter((_, i) => !rm.has(i)), handMutated: true };
    }
    if (key === 'c_death') {
      if (targets.length !== 2) return { ok: false, reason: 'invalid_death_targets' };
      const left = Math.min(targets[0], targets[1]);
      const right = Math.max(targets[0], targets[1]);
      updated[left] = { ...updated[right] };
      return { ok: true, retainedSpecs: updated, handMutated: true };
    }
    if (key === 'c_cryptid') {
      if (targets.length !== 1) return { ok: false, reason: 'invalid_cryptid_targets' };
      const copy = { ...updated[targets[0]] };
      updated.push({ ...copy }, { ...copy });
      return { ok: true, retainedSpecs: updated, handMutated: true };
    }
    return { ok: false, reason: `unhandled_consumable:${key}` };
  }

  function reconcileInBlindAction(beforeVisible, decision, afterVisible) {
    if (afterVisible?.state !== 'SELECTING_HAND') {
      resetBlind();
      return;
    }

    const boss = activeBossName(afterVisible) || activeBossName(beforeVisible);
    const curKey = `${afterVisible.ante_num ?? 0}:${afterVisible.round_num ?? 0}:${boss}`;
    if (!inBlind || blindKey !== curKey) {
      // Resumed mid-blind without valid prefix -> must stay unknown for deck draws,
      // while still tracking Loyalty Card countdown independently across Crimson Heart debuffs.
      inBlind = true;
      blindKey = curKey;
      activeJokerBelief = null;
      loyaltyTracker = null;
      syncLoyaltyFromVisible(beforeVisible, boss);
      if (decision?.method === 'play' && loyaltyTracker) {
        loyaltyTracker.rem = loyaltyTracker.rem === 0 ? 5 : loyaltyTracker.rem - 1;
      }
      syncLoyaltyFromVisible(afterVisible, boss);
      dropToUnknown('resumed_without_blind_prefix', null);
      return;
    }
    reconcileJokerBeliefInBlind(beforeVisible, decision, afterVisible, boss);
    // BUG-07: Track Loyalty Card countdown independently across Crimson Heart debuffs.
    syncLoyaltyFromVisible(beforeVisible, boss);
    if (decision?.method === 'play' && loyaltyTracker) {
      loyaltyTracker.rem = loyaltyTracker.rem === 0 ? 5 : loyaltyTracker.rem - 1;
    }
    syncLoyaltyFromVisible(afterVisible, boss);
    if (boss === 'The Mark') {
      dropToUnknown('the_mark_conditional_hiding', mode !== 'unknown' ? drawCount : unknownDrawCount);
      return;
    }
    if (mode === 'unknown' || !poolU) {
      // Never spuriously recover inside a blind once unknown; optionally update unknownDrawCount if safe.
      if (unknownDrawCount !== null && (decision?.method === 'play' || decision?.method === 'discard')) {
        const prevLen = beforeVisible?.hand?.cards?.length ?? 0;
        const removed = Array.isArray(decision.params?.cards) ? decision.params.cards.length : 0;
        const afterLen = afterVisible.hand?.cards?.length ?? 0;
        const drawn = afterLen - (prevLen - removed);
        if (boss !== 'The Hook' && drawn >= 0 && drawn <= unknownDrawCount) {
          unknownDrawCount -= drawn;
        } else {
          unknownDrawCount = null;
        }
      }
      return;
    }

    const method = decision?.method;
    const params = decision?.params ?? {};
    const jokers = beforeVisible?.jokers?.cards ?? [];
    const owns = key => {
      if (jokers.some(j => j && !isHiddenCard(j) && j.key === key && !j.state?.debuff)) return true;
      if (activeJokerBelief) {
        const cat = normalizeJokerCatalogId(key);
        return activeJokerBelief.some(j => !j.debuffed && j.catalogId === cat);
      }
      return false;
    };

    // 1. Rearrange or in-round joker sell (e.g. Verdant Leaf) consumes zero cards; verify hand unchanged.
    if (method === 'rearrange' || method === 'sell') {
      const afterCards = afterVisible.hand?.cards ?? [];
      if (afterCards.length !== prevHandResolved.length) {
        dropToUnknown(`${method}_hand_length_mismatch`, null);
      }
      return;
    }

    // 2. Consumable use inside SELECTING_HAND.
    if (method === 'use') {
      const tr = applyKnownInRoundTransform(beforeVisible, decision);
      if (!tr.ok) {
        dropToUnknown(tr.reason, null);
        return;
      }
      const expectedRetained = tr.retainedSpecs;
      const afterCards = afterVisible.hand?.cards ?? [];
      if (afterCards.length !== expectedRetained.length) {
        dropToUnknown('consumable_hand_length_divergence', null);
        return;
      }
      const nextResolved = [];
      const expectedVisibleCounts = multisetCount(expectedRetained.filter(Boolean));
      const expectedHid = expectedRetained.filter(x => x === null).length;
      let afterHid = 0;
      for (const c of afterCards) {
        if (isHiddenCard(c)) {
          afterHid++;
          nextResolved.push(null);
        } else {
          const parsed = parseVisibleHandCardSpec(c);
          if (!parsed) { dropToUnknown('unparseable_post_consumable_card', null); return; }
          // Match against expectedRetained (exact or unique debuffed match).
          let matchedKey = null;
          if (!parsed.debuffed && parsed.extraChips !== null) {
            const k = cardSpecKey(parsed);
            if ((expectedVisibleCounts.get(k) ?? 0) > 0) matchedKey = k;
          } else {
            const base = cardBaseKey(parsed);
            const candidates = [...expectedVisibleCounts.entries()].filter(([k, cnt]) => cnt > 0 && k.startsWith(base + '|'));
            if (candidates.length === 1) matchedKey = candidates[0][0];
          }
          if (!matchedKey) { dropToUnknown('post_consumable_hand_divergence', null); return; }
          expectedVisibleCounts.set(matchedKey, expectedVisibleCounts.get(matchedKey) - 1);
          const parts = matchedKey.split('|');
          nextResolved.push({
            rank: parts[0], suit: parts[1], enhancement: parts[2],
            edition: parts[3], seal: parts[4], extraChips: Number(parts[5]),
          });
        }
      }
      if (afterHid !== expectedHid) {
        dropToUnknown('post_consumable_hidden_divergence', null);
        return;
      }
      prevHandResolved = nextResolved;
      return;
    }

    // 3. Play or discard.
    if (method !== 'play' && method !== 'discard') {
      dropToUnknown(`unexpected_in_blind_method:${String(method)}`, null);
      return;
    }

    const beforeCards = beforeVisible?.hand?.cards ?? [];
    if (beforeCards.length !== prevHandResolved.length) {
      dropToUnknown('hand_prefix_desync', null);
      return;
    }
    const actionIndices = Array.isArray(params.cards) ? params.cards : [];
    const actionSet = new Set(actionIndices);
    const actedCards = actionIndices.map(i => beforeCards[i]);

    // Check fail-closed deck/card mutations on play/discard.
    if (method === 'play') {
      const hasGlassInU = [...poolU.values()].some(e => e.count > 0 && e.card.enhancement === 'glass');
      for (const i of actionIndices) {
        const prev = prevHandResolved[i];
        const rawC = beforeCards[i];
        if (!rawC) { dropToUnknown('missing_played_card', null); return; }
        if (isHiddenCard(rawC)) {
          if (hasGlassInU) { dropToUnknown('hidden_glass_risk', null); return; }
        } else if (prev?.enhancement === 'glass' || String(rawC.modifier?.enhancement ?? '').toUpperCase() === 'GLASS') {
          dropToUnknown('glass_card_played', null);
          return;
        }
      }
      if (owns('j_hiker')) { dropToUnknown('hiker_mutation', null); return; }
      if (owns('j_vampire') && actedCards.some(hasAnyEnhancementObj)) { dropToUnknown('vampire_mutation', null); return; }
      const hasPar = owns('j_pareidolia');
      if (owns('j_midas_mask') && actedCards.some(c => isFaceCardObj(c, hasPar))) { dropToUnknown('midas_mutation', null); return; }
      if (owns('j_dna') && actionIndices.length === 1 && (beforeVisible.round?.hands_played ?? 0) === 0) {
        dropToUnknown('dna_mutation', null);
        return;
      }
      if (owns('j_sixth_sense') && actionIndices.length === 1 && (beforeVisible.round?.hands_played ?? 0) === 0) {
        const sc = actedCards[0];
        if (isHiddenCard(sc) || String(sc?.value?.rank ?? '') === '6') {
          dropToUnknown('sixth_sense_mutation', null);
          return;
        }
      }
      if (owns('j_certificate') || owns('j_marble')) {
        dropToUnknown('deck_generator_joker', null);
        return;
      }
    } else if (method === 'discard') {
      if (owns('j_trading') && actionIndices.length === 1 && (beforeVisible.round?.discards_used ?? 0) === 0) {
        const dc = actedCards[0];
        if (isHiddenCard(dc)) { dropToUnknown('trading_hidden_card', null); return; }
      }
    }

    // Partition previous hand into removed vs retained.
    let removedHidden = 0;
    let retainedHidden = 0;
    const retainedVisible = [];
    for (let i = 0; i < prevHandResolved.length; i++) {
      const prev = prevHandResolved[i];
      if (actionSet.has(i)) {
        if (prev === null) removedHidden++;
      } else {
        if (prev === null) retainedHidden++;
        else retainedVisible.push(prev);
      }
    }

    // On The Hook after play, up to 2 retained cards are randomly discarded before refill.
    // Fail closed whenever any retained card could collide ambiguously with newly drawn duplicates or hidden cards.
    const isHookPlay = method === 'play' && boss === 'The Hook';
    if (isHookPlay && retainedHidden > 0) {
      dropToUnknown('hook_hidden_discard_ambiguity', null);
      return;
    }

    const retainedPool = multisetCount(retainedVisible);
    const afterCards = afterVisible.hand?.cards ?? [];
    const nextU = clonePoolMap(poolU);
    const nextResolved = [];
    let afterHidden = 0;
    let newVisibleCount = 0;

    // First match exact retained cards (preserving exact extraChips without touching U),
    // then subtract any genuine new visible arrivals from nextU!
    const unmatchedAfterVisible = [];
    for (let pos = 0; pos < afterCards.length; pos++) {
      const c = afterCards[pos];
      if (isHiddenCard(c)) {
        afterHidden++;
        nextResolved.push(null);
        continue;
      }
      const parsed = parseVisibleHandCardSpec(c);
      if (!parsed) {
        dropToUnknown('unparseable_after_hand_card', null);
        return;
      }
      let matchedRetainedKey = null;
      if (!parsed.debuffed && parsed.extraChips !== null) {
        const k = cardSpecKey(parsed);
        if ((retainedPool.get(k) ?? 0) > 0) matchedRetainedKey = k;
      } else {
        const base = cardBaseKey(parsed);
        const cands = [...retainedPool.entries()].filter(([k, cnt]) => cnt > 0 && k.startsWith(base + '|'));
        if (cands.length === 1) matchedRetainedKey = cands[0][0];
      }
      if (matchedRetainedKey) {
        retainedPool.set(matchedRetainedKey, retainedPool.get(matchedRetainedKey) - 1);
        const parts = matchedRetainedKey.split('|');
        nextResolved.push({
          rank: parts[0], suit: parts[1], enhancement: parts[2],
          edition: parts[3], seal: parts[4], extraChips: Number(parts[5]),
        });
      } else {
        nextResolved.push(null); // placeholder to fill below
        unmatchedAfterVisible.push({ pos, parsed });
      }
    }

    // Verify retained cards didn't unexpectedly disappear (except up to 2 on The Hook play).
    let missingRetained = 0;
    for (const [k, rem] of retainedPool.entries()) {
      if (rem > 0) {
        missingRetained += rem;
        // On The Hook, if a Hook-discarded signature also has copies in nextU and appeared in afterCards,
        // the draw count is ambiguous -> fail closed.
        if (isHookPlay && nextU.has(k)) {
          dropToUnknown('hook_duplicate_ambiguity', null);
          return;
        }
      }
    }
    if (!isHookPlay && missingRetained > 0) {
      dropToUnknown('retained_card_divergence', null);
      return;
    }
    if (isHookPlay && missingRetained > 2) {
      dropToUnknown('hook_excess_missing_cards', null);
      return;
    }

    // Subtract genuinely new visible arrivals from nextU.
    for (const { pos, parsed } of unmatchedAfterVisible) {
      const sub = subtractCardFromPool(nextU, parsed);
      if (!sub.ok) {
        dropToUnknown(sub.reason, null);
        return;
      }
      nextResolved[pos] = sub.resolvedCard;
      newVisibleCount++;
    }

    const newHiddenCount = afterHidden - retainedHidden;
    if (newHiddenCount < 0) {
      dropToUnknown('hidden_count_decreased_unexpectedly', null);
      return;
    }

    const totalDrawn = newVisibleCount + newHiddenCount;
    const nextDrawCount = drawCount - totalDrawn;
    const nextHiddenInHand = afterHidden;
    const nextHiddenRemoved = hiddenRemoved + removedHidden;
    const sumU = sumPool(nextU);

    if (nextDrawCount < 0 || sumU !== nextDrawCount + nextHiddenInHand + nextHiddenRemoved) {
      dropToUnknown('accounting_identity_failed', null);
      return;
    }

    poolU = nextU;
    drawCount = nextDrawCount;
    hiddenInHand = nextHiddenInHand;
    hiddenRemoved = nextHiddenRemoved;
    prevHandResolved = nextResolved;
    mode = (nextHiddenInHand > 0 || nextHiddenRemoved > 0) ? 'exchangeable' : 'exact';
    unknownReason = '';
    unknownDrawCount = null;
  }

  return {
    /** Observe an initial or settled between-round snapshot (SHOP / BLIND_SELECT with empty hand). */
    observeBetweenRound(visible, tracker) {
      if (visible?.state === 'SHOP' || visible?.state === 'BLIND_SELECT') {
        resetBlind();
        captureBetweenRound(visible, tracker);
      }
    },

    /** Confirm ONE applied action (idempotent by actionId). Never call on intent, RPC error, or retry. */
    confirmAction({ actionId = null, beforeVisible, decision, afterVisible, tracker }) {
      if (actionId !== null && appliedActionIds.has(actionId)) return;
      if (actionId !== null) appliedActionIds.add(actionId);

      if (decision?.method === 'select' && afterVisible?.state === 'SELECTING_HAND') {
        activateBlindFromSelect(beforeVisible, afterVisible, tracker);
        return;
      }

      if (afterVisible?.state === 'SHOP' || afterVisible?.state === 'BLIND_SELECT') {
        resetBlind();
        captureBetweenRound(afterVisible, tracker);
        return;
      }

      if (afterVisible?.state === 'SELECTING_HAND') {
        reconcileInBlindAction(beforeVisible, decision, afterVisible);
        return;
      }

      resetBlind();
    },

    /** Pure H1 DrawBelief output for RoundInput. */
    getDrawBelief() {
      if (mode === 'exact' && poolU) {
        return {
          kind: 'exact',
          pool: poolToCanonicalArray(poolU),
          drawCount,
        };
      }
      if (mode === 'exchangeable' && poolU) {
        return {
          kind: 'exchangeable',
          pool: poolToCanonicalArray(poolU),
          hiddenInHand,
          hiddenRemoved,
          drawCount,
        };
      }
      return {
        kind: 'unknown',
        drawCount: unknownDrawCount,
        reason: unknownReason || 'Composición de robo desconocida.',
      };
    },

    /** Pure H1 unordered joker multiset belief for hidden-joker blinds (e.g. Amber Acorn), or null. */
    getJokerBelief() {
      if (!activeJokerBelief) return null;
      if (activeConsistentPerms && activeConsistentPerms.length > 0) {
        return {
          kind: 'unordered_multiset',
          jokers: activeJokerBelief.map(j => ({ ...j, counters: { ...j.counters } })),
          consistentPermutations: activeConsistentPerms.map(p => [...p]),
        };
      }
      return {
        kind: 'unordered_multiset',
        jokers: canonicalizeJokerMultiset(activeJokerBelief),
      };
    },

    /** BUG-07: Independent Loyalty Card remaining count when Crimson Heart desyncs tooltip, else null. */
    getLoyaltyRemainingOverride() {
      return loyaltyTracker?.crimsonDebuffed ? loyaltyTracker.rem : null;
    },

    /** Hard reset on new session / run. */
    reset() {
      capturedD0 = null;
      capturedD0Count = 0;
      capturedJokers = null;
      appliedActionIds.clear();
      resetBlind();
    },
  };
}

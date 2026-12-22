/** BalatroBot public tooltip adapter -> canonical PublicCounterObservation[].
 *
 * Strictly separated from `src/advisor/shadow22/public-state.ts` so the canonical
 * state representation and reconciler remain 100% reusable from the web frontend.
 *
 * Rules (H1-strict):
 * - Skips hidden jokers (`state.hidden`) and disabled/debuffed jokers (`All abilities are disabled`).
 * - Never invents defaults when a tooltip does not explicitly display the counter value.
 * - Preserves exact units, ranges, and provenance (`public_tooltip`) via `buildPublicCounterObservation`.
 */
import { HAND_BASES } from '../../dist/src/catalog/initial.js';
import { normalizeCanonicalJokerId } from '../../dist/src/advisor/shadow22/contract.js';
import { buildPublicCounterObservation } from '../../dist/src/advisor/shadow22/public-state.js';

const HAND_INDEX_BY_NAME = Object.freeze({
  'high card': 0,
  pair: 1,
  'two pair': 2,
  'three of a kind': 3,
  straight: 4,
  flush: 5,
  'full house': 6,
  'four of a kind': 7,
  'straight flush': 8,
  'five of a kind': 9,
  'flush house': 10,
  'flush five': 11,
});
void HAND_BASES;

const RANK_NUM = Object.freeze({
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10,
  jack: 11, queen: 12, king: 13, ace: 14,
});

const X100_CURRENTLY_JOKERS = new Set([
  'hologram', 'constellation', 'vampire', 'campfire', 'obelisk',
  'madness', 'lucky_cat', 'glass', 'caino', 'hit_the_road', 'yorick',
]);

const CHIPS_CURRENTLY_JOKERS = new Set(['runner', 'square', 'wee', 'castle']);
const MULT_CURRENTLY_JOKERS = new Set(['ride_the_bus', 'red_card', 'flash', 'ceremonial', 'trousers']);

function parseSuitIndex(text) {
  if (/\bSpades?\b/i.test(text)) return 0;
  if (/\bHearts?\b/i.test(text)) return 1;
  if (/\bDiamonds?\b/i.test(text)) return 2;
  if (/\bClubs?\b/i.test(text)) return 3;
  return null;
}

function isHiddenOrDisabled(rawCard) {
  if (!rawCard || typeof rawCard !== 'object') return true;
  if (rawCard.state?.hidden || (Array.isArray(rawCard.state) && rawCard.state.includes('HIDDEN'))) return true;
  const eff = String(rawCard.value?.effect ?? '');
  if (!eff.trim() || /all abilities are disabled/i.test(eff)) return true;
  return false;
}

/** Parse public counters displayed in one BalatroBot visible joker card into canonical observations. */
export function parseBalatroBotJokerTooltip(rawCard, instanceId, rawCatalogId) {
  if (isHiddenOrDisabled(rawCard)) return [];
  const catalogId = normalizeCanonicalJokerId(rawCatalogId || rawCard.key || '');
  const eff = String(rawCard.value?.effect ?? '');
  const rawObs = [];

  const push = (counterKey, value) => {
    if (!Number.isSafeInteger(value)) return;
    const built = buildPublicCounterObservation({
      instanceId,
      catalogId,
      counterKey,
      value,
      provenance: 'public_tooltip',
    });
    if (built.ok) rawObs.push(built.observation);
  };

  if (catalogId === 'ramen') {
    const m = /^X(\d+(?:\.\d+)?)\s+Mult\b/i.exec(eff) ?? /Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff);
    if (m) push('x100', Math.round(Number(m[1]) * 100));
  } else if (X100_CURRENTLY_JOKERS.has(catalogId)) {
    const m = /Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff);
    if (m) push('x100', Math.round(Number(m[1]) * 100));
    if (catalogId === 'yorick') {
      const rem = /\[(\d+)\]|(\d+)\s+remaining/i.exec(eff);
      if (rem) push('remaining', Number(rem[1] ?? rem[2]));
    }
  } else if (catalogId === 'green_joker') {
    const m = /Currently\s+\+?(\d+)\s+Mult/i.exec(eff);
    if (m) push('greenMult', Number(m[1]));
  } else if (MULT_CURRENTLY_JOKERS.has(catalogId)) {
    const m = /Currently\s+\+?(\d+)\s+Mult/i.exec(eff);
    if (m) push('mult', Number(m[1]));
  } else if (CHIPS_CURRENTLY_JOKERS.has(catalogId)) {
    // Note: Square Joker displays "(Currently 8 Chips)" without a '+' sign.
    const m = /Currently\s+\+?(\d+)\s+Chips/i.exec(eff);
    if (m) push('chips', Number(m[1]));
    if (catalogId === 'castle') {
      const sm = /discarded\s+(Spades?|Hearts?|Diamonds?|Clubs?)\s+card/i.exec(eff);
      const suitIdx = sm ? parseSuitIndex(sm[1]) : null;
      if (suitIdx !== null) push('suit', suitIdx);
    }
  } else if (catalogId === 'ice_cream') {
    const m = /^\s*\+(\d+)\s+Chips\b/i.exec(eff) ?? /Currently\s+\+?(\d+)\s+Chips/i.exec(eff);
    if (m) push('chips', Number(m[1]));
  } else if (catalogId === 'popcorn') {
    const m = /^\s*\+(\d+)\s+Mult\b/i.exec(eff) ?? /Currently\s+\+?(\d+)\s+Mult/i.exec(eff);
    if (m) push('mult', Number(m[1]));
  } else if (catalogId === 'selzer') {
    const m = /next\s+(\d+)\s+hands?/i.exec(eff);
    if (m) push('hands', Number(m[1]));
  } else if (catalogId === 'loyalty_card') {
    // In rules/history-jokers.ts: triggers on hands > 0 && hands % 6 === 0 AFTER +1 pre-play increment.
    // "5 remaining" => hands=0 (6th hand from now triggers); "active" / "0 remaining" => hands=5 (next hand triggers).
    if (/\bactive\b/i.test(eff)) {
      push('hands', 5);
    } else {
      const m = /(\d+)\s+remaining/i.exec(eff);
      if (m) {
        const rem = Number(m[1]);
        if (Number.isSafeInteger(rem) && rem >= 0 && rem <= 5) push('hands', 5 - rem);
      }
    }
  } else if (catalogId === 'rocket') {
    const m = /Earn\s+\$(\d+)\s+at\s+end\s+of\s+round/i.exec(eff);
    if (m) push('dollars', Number(m[1]));
  } else if (catalogId === 'turtle_bean') {
    const m = /^\s*\+(\d+)\s+hand\s+size/i.exec(eff);
    if (m) push('hSize', Number(m[1]));
  } else if (catalogId === 'ancient') {
    const suitIdx = parseSuitIndex(eff);
    if (suitIdx !== null) push('suit', suitIdx);
  } else if (catalogId === 'mail') {
    const m = /discarded\s+(Ace|King|Queen|Jack|10|[2-9])\b/i.exec(eff);
    if (m) {
      const r = RANK_NUM[m[1].toLowerCase()];
      if (r !== undefined) push('rank', r);
    }
  } else if (catalogId === 'idol') {
    const m = /\b(Ace|King|Queen|Jack|10|[2-9])\s+of\s+(Spades?|Hearts?|Diamonds?|Clubs?)\b/i.exec(eff);
    if (m) {
      const r = RANK_NUM[m[1].toLowerCase()];
      const s = parseSuitIndex(m[2]);
      if (r !== undefined) push('rank', r);
      if (s !== null) push('suit', s);
    }
  } else if (catalogId === 'invisible') {
    const m = /Currently\s+(\d+)\s*\/\s*2\b/i.exec(eff);
    if (m) push('rounds', Number(m[1]));
  } else if (catalogId === 'todo_list') {
    const m = /poker\s+hand\s+is\s+a\s+(High Card|Pair|Two Pair|Three of a Kind|Straight|Flush|Full House|Four of a Kind|Straight Flush|Five of a Kind|Flush House|Flush Five)\b/i.exec(eff);
    if (m) {
      const idx = HAND_INDEX_BY_NAME[m[1].toLowerCase()];
      if (idx !== undefined) push('handIndex', idx);
    }
  }

  return rawObs;
}

/** Extract all canonical public counter observations from a sanitized BalatroBot visible state
 * aligned with the adapted `GameStateV02` joker roster (`api-joker-<id>`). */
export function extractBalatroBotPublicCounters(visible, roster) {
  const rawCards = visible?.jokers?.cards ?? [];
  if (!Array.isArray(rawCards) || !Array.isArray(roster)) return [];
  const rawById = new Map(
    rawCards
      .filter(c => c && !c.state?.hidden && Number.isSafeInteger(c.id))
      .map(c => [c.id, c]),
  );
  const out = [];
  for (const joker of roster) {
    if (!joker?.instanceId?.startsWith('api-joker-')) continue;
    const cardId = Number(joker.instanceId.slice('api-joker-'.length));
    const raw = rawById.get(cardId);
    if (!raw) continue;
    out.push(...parseBalatroBotJokerTooltip(raw, joker.instanceId, joker.catalogId));
  }
  return out;
}

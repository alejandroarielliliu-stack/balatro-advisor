/** Legal action bounds, boss constraints, draw counts, and single root enumeration (Stage A.2).
 * Never uses 32-bit bitmasks so hands with >31 cards remain completely safe. */
import { ALL_RANKS, ALL_SUITS } from './contract.ts';
import type { CardSpec, HandId, Rank, RoundInput, Suit, VisibleJoker } from './contract.ts';

export const MAX_ROOT_SUBSETS = 1585;

export interface RootEnumerationResult {
  readonly visibleIndices: readonly number[];
  readonly hiddenIndices: readonly number[];
  readonly selections: readonly (readonly number[])[];
  readonly truncated: boolean;
  readonly psychicShortHand: boolean;
}

export function maxSelectionSize(input: RoundInput): number {
  return Math.min(5, input.selectionLimit, input.hand.length);
}

export function visibleAndHiddenIndices(input: RoundInput): {
  readonly visibleIndices: number[];
  readonly hiddenIndices: number[];
} {
  const visibleIndices: number[] = [];
  const hiddenIndices: number[] = [];
  for (let i = 0; i < input.hand.length; i++) {
    const card = input.hand[i];
    if (!card || card.visibility === 'hidden') hiddenIndices.push(i);
    else visibleIndices.push(i);
  }
  return { visibleIndices, hiddenIndices };
}

export function canDiscard(input: RoundInput): boolean {
  if (input.discardsLeft <= 0) return false;
  if (input.blind.bossId === 'the_water') return false;
  if (maxSelectionSize(input) <= 0) return false;
  return true;
}

export function knownDrawCount(input: RoundInput): number | null {
  return input.drawBelief.drawCount;
}

/** Deterministic number of replacement cards actually drawn after removing `removedCount` cards. */
export function effectiveDrawCount(input: RoundInput, removedCount: number): number {
  if (removedCount <= 0) return 0;
  const want = input.blind.bossId === 'the_serpent'
    ? 3
    : Math.max(0, input.handSize - (input.hand.length - removedCount));
  const cap = knownDrawCount(input);
  if (cap === null) return want;
  return Math.max(0, Math.min(want, cap));
}

export function isHandCategoryAllowed(input: RoundInput, handId: HandId): boolean {
  const boss = input.blind.bossId;
  if (boss === 'the_eye' && input.hands[handId].playedRound > 0) return false;
  if (boss === 'the_mouth') {
    if (input.blind.mouthLock !== null) return handId === input.blind.mouthLock;
    if (input.handsUsed > 0 && input.hands[handId].playedRound === 0) return false;
  }
  return true;
}

/** True when hidden joker slots are backed by a valid H1 unordered multiset belief (e.g. Amber Acorn). */
export function usesUnorderedJokerBelief(input: RoundInput): boolean {
  return input.jokers.some(j => j === null)
    && input.jokerBelief?.kind === 'unordered_multiset'
    && input.jokerBelief.jokers.length === input.jokers.length;
}

/** Order-free list of known jokers: live visible jokers, or the H1 unordered multiset when jokers are flipped. */
export function effectiveKnownJokers(input: RoundInput): readonly VisibleJoker[] {
  if (usesUnorderedJokerBelief(input) && input.jokerBelief?.kind === 'unordered_multiset') {
    return input.jokerBelief.jokers;
  }
  return input.jokers.filter((j): j is VisibleJoker => j !== null);
}

export function activeJokerSet(input: RoundInput): Set<string> {
  const set = new Set<string>();
  for (const j of effectiveKnownJokers(input)) {
    if (!j.debuffed) set.add(j.catalogId);
  }
  return set;
}

export function matchesSuit(card: CardSpec, target: Suit, hasSmeared: boolean, debuffed = false): boolean {
  if (card.enhancement === 'stone') return false;
  if (card.enhancement === 'wild' && !debuffed) return true;
  if (!hasSmeared) return card.suit === target;
  const redA = card.suit === 'H' || card.suit === 'D';
  const redB = target === 'H' || target === 'D';
  return redA === redB;
}

export function compareIndexArrays(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function makeSortedSelection(base: readonly number[], forced: readonly number[], limit: number): number[] | null {
  const seen = new Set<number>();
  for (const idx of forced) seen.add(idx);
  for (const idx of base) {
    if (seen.size >= limit && !seen.has(idx)) continue;
    seen.add(idx);
  }
  if (seen.size === 0 || seen.size > limit) return null;
  return [...seen].sort((a, b) => a - b);
}

function visibleCardAt(input: RoundInput, index: number): { card: CardSpec; debuffed: boolean } | null {
  const entry = input.hand[index];
  if (!entry || entry.visibility !== 'visible') return null;
  return entry;
}

function seedLargeHandRepresentatives(
  input: RoundInput,
  visibleIndices: readonly number[],
  forced: readonly number[],
  limit: number,
  exactLength: number | null,
): number[][] {
  const active = activeJokerSet(input);
  const hasSmeared = active.has('smeared');
  const hasFourFingers = active.has('four_fingers');
  const hasShortcut = active.has('shortcut');
  const seeds: number[][] = [];
  const dedup = new Set<string>();
  const push = (raw: readonly number[]) => {
    const sel = makeSortedSelection(raw, forced, limit);
    if (!sel) return;
    if (exactLength !== null && sel.length !== exactLength) return;
    const key = sel.join(',');
    if (dedup.has(key)) return;
    dedup.add(key);
    seeds.push(sel);
  };

  // 1. Legal forced-only selection if valid.
  if (forced.length > 0 && (exactLength === null || forced.length === exactLength)) {
    push(forced);
  }

  // 2. Rank groups (pairs, trips, quads, fives, two-pair, full-house representatives).
  const byRank = new Map<Rank, number[]>();
  for (const idx of visibleIndices) {
    const vc = visibleCardAt(input, idx);
    if (!vc || vc.card.enhancement === 'stone') continue;
    const list = byRank.get(vc.card.rank) ?? [];
    list.push(idx);
    byRank.set(vc.card.rank, list);
  }
  const groups = [...byRank.entries()].sort((a, b) => b[1].length - a[1].length || ALL_RANKS.indexOf(b[0]) - ALL_RANKS.indexOf(a[0]));
  for (const [, group] of groups) {
    if (group.length >= 2) push(group.slice(0, Math.min(limit, group.length)));
    if (group.length >= 3) push(group.slice(0, 3));
    if (group.length >= 4) push(group.slice(0, 4));
    if (group.length >= 5) push(group.slice(0, 5));
  }
  for (let i = 0; i < Math.min(groups.length, 6); i++) {
    const g1 = groups[i]?.[1];
    if (!g1 || g1.length < 2) continue;
    for (let j = i + 1; j < Math.min(groups.length, 6); j++) {
      const g2 = groups[j]?.[1];
      if (!g2 || g2.length < 2) continue;
      push([...g1.slice(0, 2), ...g2.slice(0, 2)]);
      if (g1.length >= 3 && limit >= 5) push([...g1.slice(0, 3), ...g2.slice(0, 2)]);
      if (g2.length >= 3 && limit >= 5) push([...g1.slice(0, 2), ...g2.slice(0, 3)]);
    }
  }

  // 3. Flush representatives (highest ranks per suit).
  const flushLen = hasFourFingers ? 4 : 5;
  const suitsToCheck: readonly Suit[] = hasSmeared ? ['H', 'S'] : ALL_SUITS;
  for (const suit of suitsToCheck) {
    const matching = visibleIndices
      .filter(idx => {
        const vc = visibleCardAt(input, idx);
        return vc !== null && matchesSuit(vc.card, suit, hasSmeared, vc.debuffed);
      })
      .sort((a, b) => {
        const ca = visibleCardAt(input, a);
        const cb = visibleCardAt(input, b);
        const ra = ca ? ALL_RANKS.indexOf(ca.card.rank) : -1;
        const rb = cb ? ALL_RANKS.indexOf(cb.card.rank) : -1;
        return rb - ra || a - b;
      });
    if (matching.length >= flushLen && limit >= flushLen) {
      push(matching.slice(0, Math.min(limit, 5)));
      if (flushLen === 4) push(matching.slice(0, 4));
    }
  }

  // 4. Straight representatives (standard + Ace-low + Shortcut/Four Fingers).
  const straightLen = hasFourFingers ? 4 : 5;
  const sequences: Rank[][] = [
    ['A', '2', '3', '4', '5'],
    ...ALL_RANKS.slice(0, ALL_RANKS.length - 4).map((_, i) => [...ALL_RANKS.slice(i, i + 5)]),
  ];
  if (hasFourFingers) {
    sequences.push(['A', '2', '3', '4']);
    for (let i = 0; i <= ALL_RANKS.length - 4; i++) {
      sequences.push([...ALL_RANKS.slice(i, i + 4)]);
    }
  }
  for (const seq of sequences) {
    const picked: number[] = [];
    for (const r of seq) {
      const list = byRank.get(r);
      if (list && list.length > 0 && list[0] !== undefined) picked.push(list[0]);
    }
    if (picked.length >= straightLen && limit >= straightLen) {
      push(picked.slice(0, Math.min(limit, picked.length)));
    }
  }
  if (hasShortcut && limit >= straightLen) {
    const presentRanks = [...byRank.keys()].sort((a, b) => ALL_RANKS.indexOf(a) - ALL_RANKS.indexOf(b));
    for (let start = 0; start < presentRanks.length; start++) {
      const chain: number[] = [];
      let prevPos = -10;
      for (let i = start; i < presentRanks.length && chain.length < straightLen; i++) {
        const rank = presentRanks[i];
        if (!rank) continue;
        const pos = ALL_RANKS.indexOf(rank);
        if (chain.length === 0 || (pos - prevPos >= 1 && pos - prevPos <= 2)) {
          const idx = byRank.get(rank)?.[0];
          if (idx !== undefined) {
            chain.push(idx);
            prevPos = pos;
          }
        }
      }
      if (chain.length >= straightLen) push(chain);
    }
  }

  // 5. Pad any exactLength=5 seeds if needed using lowest remaining visible indices.
  if (exactLength !== null) {
    const padded: number[][] = [];
    const seenPad = new Set<string>();
    for (const s of seeds) {
      if (s.length === exactLength) {
        const k = s.join(',');
        if (!seenPad.has(k)) { seenPad.add(k); padded.push(s); }
      }
    }
    return padded;
  }

  return seeds;
}

/** Enumerate all legal visible play selections ONCE in deterministic order.
 * Exact counts for fully visible hands without restrictions:
 * 7 -> 119, 8 -> 218, 9 -> 381, 12 -> 1585. Truncates >12 cards cleanly at 1585. */
export function enumerateLegalVisibleSelections(input: RoundInput): RootEnumerationResult {
  const { visibleIndices, hiddenIndices } = visibleAndHiddenIndices(input);
  const limit = maxSelectionSize(input);
  const forced = input.blind.forcedIndices;

  // If any forced index is hidden, no purely visible legal play exists.
  const visibleSet = new Set<number>(visibleIndices);
  for (const idx of forced) {
    if (!visibleSet.has(idx)) {
      return {
        visibleIndices,
        hiddenIndices,
        selections: [],
        truncated: false,
        psychicShortHand: false,
      };
    }
  }

  const isPsychic = input.blind.bossId === 'the_psychic';
  const psychicShortHand = isPsychic && visibleIndices.length < 5;
  const exactLength = isPsychic && visibleIndices.length >= 5 && limit >= 5 ? 5 : null;
  if (isPsychic && visibleIndices.length < 5 && hiddenIndices.length > 0) {
    // Wait for hidden-hand path to include hidden cards up to 5 when needed.
    // Still score whatever visible subsets exist only if not Psychic; on Psychic <5 visible scores 0.
    return {
      visibleIndices,
      hiddenIndices,
      selections: [],
      truncated: false,
      psychicShortHand: true,
    };
  }

  const forcedSet = new Set<number>(forced);
  const freeVisible = visibleIndices.filter(i => !forcedSet.has(i));
  const minSize = exactLength ?? Math.max(1, forced.length);
  const maxSize = exactLength ?? limit;

  if (minSize > maxSize || freeVisible.length + forced.length < minSize) {
    return {
      visibleIndices,
      hiddenIndices,
      selections: [],
      truncated: false,
      psychicShortHand,
    };
  }

  const selections: number[][] = [];
  const seen = new Set<string>();
  let truncated = false;

  const addSelection = (sel: number[]): boolean => {
    const key = sel.join(',');
    if (seen.has(key)) return true;
    if (selections.length >= MAX_ROOT_SUBSETS) {
      truncated = true;
      return false;
    }
    seen.add(key);
    selections.push(sel);
    return true;
  };

  if (visibleIndices.length > 12) {
    const reps = seedLargeHandRepresentatives(input, visibleIndices, forced, limit, exactLength);
    for (const rep of reps) {
      if (!addSelection(rep)) break;
    }
  }

  const chosenFree: number[] = [];
  const chooseK = (start: number, remaining: number): boolean => {
    if (remaining === 0) {
      const merged = forced.length === 0
        ? chosenFree.slice()
        : [...forced, ...chosenFree].sort((a, b) => a - b);
      return addSelection(merged);
    }
    for (let i = start; i <= freeVisible.length - remaining; i++) {
      const idx = freeVisible[i];
      if (idx === undefined) continue;
      chosenFree.push(idx);
      const keepGoing = chooseK(i + 1, remaining - 1);
      chosenFree.pop();
      if (!keepGoing) return false;
    }
    return true;
  };

  for (let size = minSize; size <= maxSize; size++) {
    const needFree = size - forced.length;
    if (needFree < 0 || needFree > freeVisible.length) continue;
    if (!chooseK(0, needFree)) break;
  }

  return {
    visibleIndices,
    hiddenIndices,
    selections,
    truncated,
    psychicShortHand,
  };
}

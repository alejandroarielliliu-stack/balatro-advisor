/** Stage B: Derive per-card marginal play, hold, and cycle values EXCLUSIVELY from Stage A rows.
 * Hard cost invariant: ZERO classifier calls, ZERO scorer calls, ZERO re-enumerations, ZERO table copies. */
import type { CardSpec, HandId, RoundInput } from './contract.ts';
import { activeJokerSet, effectiveKnownJokers, matchesSuit, usesUnorderedJokerBelief } from './legal-actions.ts';
import { cardBaseChips, isFaceCard } from './scorer.ts';
import type { ScoredPlayRow } from './scorer.ts';

export interface CardMarginalValue {
  readonly index: number;
  /** Best positive gain from scoring card `i` over best distinct substitution (or category-without-i). */
  readonly playMarginal: number;
  /** Best positive gain from scoring card `i` over the typical/baseline substitution in same group. */
  readonly playAboveBaseline: number;
  /** Best positive gain from holding card `i` in hand vs adding it as filler (under matched conditions). */
  readonly holdMarginal: number;
  /** V(i) = max(0, playMarginal, holdMarginal). */
  readonly V: number;
  /** Best allowed score achieved by any row that scores `i`. */
  readonly bestScoringRowScore: number;
  /** Witness row index achieving bestScoringRowScore (or null). */
  readonly bestScoringRowIndex: number | null;
  /** Best score per category where card `i` is a scoring card. */
  readonly bestByCategory: Readonly<Partial<Record<HandId, number>>>;
  /** Active held multiplier/bonus verified by current jokers/enhancements (not debuffed). */
  readonly heldTriggerActive: boolean;
  /** Pure-economy held trigger (e.g. Reserved Parking face card): protected on plays/farming, never blocks behind-pace survival discards. */
  readonly heldEconTrigger: boolean;
  /** Active per-card scoring synergy verified by current jokers/card modifiers (not debuffed). */
  readonly scoringSynergyActive: boolean;
  /** Matching joker indices that directly credit this card's active scoring/held role. */
  readonly creditedScoringJokers: readonly number[];
  readonly creditedHeldJokers: readonly number[];
  /** P0-compatible protection against plain filler (even when debuffed: Steel/Gold/Blue Seal/Baron K/Shoot Q). */
  readonly protectFromPlainFiller: boolean;
  /** Active end-of-round resource card (Blue Seal / Gold Card, not debuffed). */
  readonly endOfRoundResource: boolean;
  /** Active Purple Seal discard value when consumable slot is free. */
  readonly purpleDiscardUseful: boolean;
  /** Intrinsic card modification / cycle protection weight (for deterministic discard ordering). */
  readonly modifierTier: number;
  readonly baseChips: number;
}

export interface StageBAnalysis {
  readonly byIndex: ReadonlyMap<number, CardMarginalValue>;
}

function cardActiveScoringJokers(
  input: RoundInput,
  card: CardSpec,
  debuffed: boolean,
  hasPareidolia: boolean,
  hasSmeared: boolean,
): { readonly active: boolean; readonly indices: number[] } {
  if (debuffed) return { active: false, indices: [] };
  const face = isFaceCard(card, hasPareidolia);
  const unordered = usesUnorderedJokerBelief(input);
  const source: readonly (import('./contract.ts').VisibleJoker | null)[] = unordered
    ? effectiveKnownJokers(input)
    : input.jokers;
  let active = false;
  const credited: number[] = [];
  for (let ji = 0; ji < source.length; ji++) {
    const j = source[ji];
    if (!j || j.debuffed) continue;
    const k = j.catalogId;
    if (
      (k === 'photograph' && face)
      || (k === 'triboulet' && (card.rank === 'K' || card.rank === 'Q'))
      || (k === 'sock_and_buskin' && face)
      || (k === 'scary_face' && face)
      || (k === 'smiley' && face)
      || (k === 'scholar' && card.rank === 'A')
      || (k === 'fibonacci' && (card.rank === 'A' || card.rank === '2' || card.rank === '3' || card.rank === '5' || card.rank === '8'))
      || (k === 'even_steven' && (card.rank === '2' || card.rank === '4' || card.rank === '6' || card.rank === '8' || card.rank === '10'))
      || (k === 'odd_todd' && (card.rank === 'A' || card.rank === '3' || card.rank === '5' || card.rank === '7' || card.rank === '9'))
      || (k === 'walkie_talkie' && (card.rank === '10' || card.rank === '4'))
      || (k === 'hack' && (card.rank === '2' || card.rank === '3' || card.rank === '4' || card.rank === '5'))
      || (k === 'wee' && card.rank === '2' && card.enhancement !== 'stone')
      || (k === 'greedy_joker' && matchesSuit(card, 'D', hasSmeared))
      || (k === 'lusty_joker' && matchesSuit(card, 'H', hasSmeared))
      || (k === 'wrathful_joker' && matchesSuit(card, 'S', hasSmeared))
      || (k === 'gluttenous_joker' && matchesSuit(card, 'C', hasSmeared))
      || (k === 'arrowhead' && matchesSuit(card, 'S', hasSmeared))
      || (k === 'onyx_agate' && matchesSuit(card, 'C', hasSmeared))
      || (k === 'bloodstone' && matchesSuit(card, 'H', hasSmeared))
      || (k === 'ancient' && j.targetSuit !== null && matchesSuit(card, j.targetSuit, hasSmeared))
      || (k === 'idol' && j.targetRank !== null && j.targetSuit !== null && card.rank === j.targetRank && matchesSuit(card, j.targetSuit, hasSmeared))
      || (k === 'seeing_double' && matchesSuit(card, 'C', hasSmeared))
    ) {
      active = true;
      if (!unordered) credited.push(ji);
    }
  }
  return { active, indices: credited };
}

function cardActiveHeldJokers(
  input: RoundInput,
  card: CardSpec,
  debuffed: boolean,
  hasPareidolia: boolean,
): { readonly active: boolean; readonly indices: number[] } {
  if (debuffed) return { active: false, indices: [] };
  const face = isFaceCard(card, hasPareidolia);
  const unordered = usesUnorderedJokerBelief(input);
  const source: readonly (import('./contract.ts').VisibleJoker | null)[] = unordered
    ? effectiveKnownJokers(input)
    : input.jokers;
  let active = false;
  const credited: number[] = [];
  for (let ji = 0; ji < source.length; ji++) {
    const j = source[ji];
    if (!j || j.debuffed) continue;
    const k = j.catalogId;
    if (
      (k === 'baron' && card.rank === 'K')
      || (k === 'shoot_the_moon' && card.rank === 'Q')
      || (k === 'mime' && (card.enhancement === 'steel' || card.enhancement === 'gold' || card.seal === 'blue'))
    ) {
      active = true;
      if (!unordered) credited.push(ji);
    }
  }
  return { active, indices: credited };
}

/** Reduce Stage A's scored rows in a single pass over grouped keys (zero extra scoring calls). */
export function computeStageBCardValues(
  input: RoundInput,
  rows: readonly ScoredPlayRow[],
): StageBAnalysis {
  const active = activeJokerSet(input);
  const hasPareidolia = active.has('pareidolia');
  const hasSmeared = active.has('smeared');
  const isTooth = input.blind.bossId === 'the_tooth';
  const cashSensitive = active.has('bull') || active.has('bootstraps');

  const allowedRows = rows.filter(r => r.allowed);

  // 1. Track best row per card & per (category, card), plus category-level top2/without-i contrast.
  const bestScoringScore = new Map<number, number>();
  const bestScoringWitness = new Map<number, number>();
  const bestByCatPerCard = new Map<number, Partial<Record<HandId, number>>>();
  const catBestRow = new Map<HandId, ScoredPlayRow>();
  const catRows = new Map<HandId, ScoredPlayRow[]>();

  // Group for "Al jugar": key = `${handId}|${len}|${scoringLen}|${coreWithoutOne}|${fillerKey}` -> list of { cardIdx, score }
  const playSubGroups = new Map<string, { cardIdx: number; score: number }[]>();

  // Group for "Al retener":
  // (a) Exact scoring+filler lookup: key = `${handId}|${scoringKey}|${fillerKey}` -> row
  const holdExactMap = new Map<string, ScoredPlayRow>();
  // (b) Same-length filler-swap groups (immune to Tooth/Half/Square size shifts!):
  // key = `${handId}|${scoringKey}|${len}|${breaksHalf?1:0}|${triggersSquare?1:0}|${moneyDelta}` -> rows[]
  const holdSameLenGroups = new Map<string, ScoredPlayRow[]>();

  const hasCleanRowForCat = new Set<HandId>();
  for (const row of allowedRows) {
    if (row.fillerIndices.length === 0) hasCleanRowForCat.add(row.handId);
  }

  for (const row of allowedRows) {
    const existingCatBest = catBestRow.get(row.handId);
    if (!existingCatBest || row.score > existingCatBest.score) {
      catBestRow.set(row.handId, row);
    }
    const cList = catRows.get(row.handId) ?? [];
    cList.push(row);
    catRows.set(row.handId, cList);

    const scoringKey = row.scoringIndices.join(',');
    const fillerKey = row.fillerIndices.join(',');
    holdExactMap.set(`${row.handId}|${scoringKey}|${fillerKey}`, row);

    if (row.fillerIndices.length >= 1) {
      const slKey = `${row.handId}|${scoringKey}|${row.indices.length}|${row.breaksHalf ? 1 : 0}|${row.triggersSquare ? 1 : 0}|${row.moneyDelta}`;
      const sl = holdSameLenGroups.get(slKey) ?? [];
      sl.push(row);
      holdSameLenGroups.set(slKey, sl);
    }

    const useForPlaySub = row.fillerIndices.length === 0 || !hasCleanRowForCat.has(row.handId);
    for (let p = 0; p < row.scoringIndices.length; p++) {
      const idx = row.scoringIndices[p];
      if (idx === undefined) continue;
      const prev = bestScoringScore.get(idx) ?? -1;
      if (row.score > prev) {
        bestScoringScore.set(idx, row.score);
        bestScoringWitness.set(idx, row.rowIndex);
      }
      let mapForCard = bestByCatPerCard.get(idx);
      if (!mapForCard) {
        mapForCard = {};
        bestByCatPerCard.set(idx, mapForCard);
      }
      const prevCat = mapForCard[row.handId] ?? -1;
      if (row.score > prevCat) mapForCard[row.handId] = row.score;

      if (!useForPlaySub) continue;
      // Leave-one-out core key for legal substitutions with the exact same filler (clean core rows preferred
      // so filler cards never block stronger legal substitutions).
      const coreWithout = row.scoringIndices.length === 1
        ? ''
        : row.scoringIndices.filter((_, k) => k !== p).join(',');
      const gKey = `${row.handId}|${row.indices.length}|${row.scoringIndices.length}|${coreWithout}|${fillerKey}`;
      const list = playSubGroups.get(gKey) ?? [];
      list.push({ cardIdx: idx, score: row.score });
      playSubGroups.set(gKey, list);
    }
  }

  // 2. Reduce "Al jugar" substitution groups (strictly from A's rows).
  const playMarginal = new Map<number, number>();
  const playAboveBaseline = new Map<number, number>();

  for (const entries of playSubGroups.values()) {
    if (entries.length < 2) continue;
    // Deduplicate best score per cardIdx inside the group.
    const perCard = new Map<number, number>();
    for (const e of entries) {
      const prev = perCard.get(e.cardIdx);
      if (prev === undefined || e.score > prev) perCard.set(e.cardIdx, e.score);
    }
    if (perCard.size < 2) continue;

    const pairs = [...perCard.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const top1 = pairs[0];
    const top2 = pairs[1];
    if (!top1 || !top2) continue;
    const medianScore = pairs[Math.floor(pairs.length / 2)]?.[1] ?? top2[1];

    for (const [cardIdx, sc] of pairs) {
      const bestOther = cardIdx === top1[0] ? top2[1] : top1[1];
      const gainStrict = Math.max(0, sc - bestOther);
      if (gainStrict > (playMarginal.get(cardIdx) ?? 0)) {
        playMarginal.set(cardIdx, gainStrict);
      }
      const gainBaseline = Math.max(0, sc - medianScore);
      if (gainBaseline > (playAboveBaseline.get(cardIdx) ?? 0)) {
        playAboveBaseline.set(cardIdx, gainBaseline);
      }
    }
  }

  // Also check irreplaceable cores per category: max(category) vs max(category without i), if it exists.
  for (const [handId, topRow] of catBestRow.entries()) {
    const list = catRows.get(handId) ?? [];
    if (list.length < 2) continue;
    for (const idx of topRow.scoringIndices) {
      let bestWithout = -1;
      for (const other of list) {
        if (other.scoringIndices.includes(idx)) continue;
        if (other.score > bestWithout) bestWithout = other.score;
      }
      if (bestWithout >= 0) {
        const diff = Math.max(0, topRow.score - bestWithout);
        if (diff > (playMarginal.get(idx) ?? 0)) {
          playMarginal.set(idx, diff);
        }
      }
    }
  }

  // 3. Reduce "Al retener" contrasts (direct filler addition + same-length filler swap).
  const holdMarginal = new Map<number, number>();
  const bumpHold = (idx: number, diff: number) => {
    if (diff > (holdMarginal.get(idx) ?? 0)) holdMarginal.set(idx, diff);
  };

  // (a) Direct pair: row (keeps i) vs rowPlusI (adds i as sole filler change), ONLY when Half/Square/Tooth/money don't confound.
  if (!isTooth) {
    for (const row of allowedRows) {
      const scoringKey = row.scoringIndices.join(',');
      for (const heldIdx of row.heldVisibleIndices) {
        const nextFiller = [...row.fillerIndices, heldIdx].sort((a, b) => a - b);
        const plusRow = holdExactMap.get(`${row.handId}|${scoringKey}|${nextFiller.join(',')}`);
        if (!plusRow) continue;
        if (plusRow.breaksHalf !== row.breaksHalf) continue;
        if (plusRow.triggersSquare !== row.triggersSquare) continue;
        if (cashSensitive && plusRow.moneyDelta !== row.moneyDelta) continue;
        const diff = row.score - plusRow.score;
        if (diff > 0) bumpHold(heldIdx, diff);
      }
    }
  }

  // (b) Same-length filler-swap pairs (identical size, identical Half/Square/Tooth/money!).
  // Works even on The Tooth (e.g. VL5A3GTZ with Baron + Bull), Half Joker, Square Joker, and The Psychic!
  for (const group of holdSameLenGroups.values()) {
    if (group.length < 2) continue;
    // Compare rows with single filler card first (exact 1-for-1 swap: keeps i vs plays i as filler).
    const singleFillers = group.filter(r => r.fillerIndices.length === 1);
    if (singleFillers.length >= 2) {
      let maxScore = -1;
      let secondScore = -1;
      let maxFillerCard = -1;
      for (const r of singleFillers) {
        const fc = r.fillerIndices[0] ?? -1;
        if (r.score > maxScore) {
          secondScore = maxScore;
          maxScore = r.score;
          maxFillerCard = fc;
        } else if (r.score > secondScore) {
          secondScore = r.score;
        }
      }
      for (const r of singleFillers) {
        const fc = r.fillerIndices[0];
        if (fc === undefined) continue;
        const bestKeepingFc = fc === maxFillerCard ? secondScore : maxScore;
        const diff = bestKeepingFc - r.score;
        if (diff > 0) bumpHold(fc, diff);
      }
    }
  }

  // 4. Assemble per-visible-card summary (separating active triggers, resources, and cycle tiers).
  const byIndex = new Map<number, CardMarginalValue>();
  for (let i = 0; i < input.hand.length; i++) {
    const hc = input.hand[i];
    if (!hc || hc.visibility !== 'visible') continue;
    const card = hc.card;
    const pm = playMarginal.get(i) ?? 0;
    const pab = playAboveBaseline.get(i) ?? 0;
    const hm = holdMarginal.get(i) ?? 0;
    const scoringMatch = cardActiveScoringJokers(input, card, hc.debuffed, hasPareidolia, hasSmeared);
    const heldMatch = cardActiveHeldJokers(input, card, hc.debuffed, hasPareidolia);
    const creditedScoringJokers = scoringMatch.indices;
    const creditedHeldJokers = heldMatch.indices;

    const activeSteel = !hc.debuffed && card.enhancement === 'steel';
    const heldTriggerActive = activeSteel || heldMatch.active;
    const heldEconTrigger = !hc.debuffed && isFaceCard(card, hasPareidolia) && active.has('reserved_parking');
    const hasCardScoringBoost = !hc.debuffed && (
      card.enhancement === 'glass' || card.enhancement === 'mult' || card.enhancement === 'bonus'
      || card.enhancement === 'lucky' || card.enhancement === 'wild'
      || (card.edition !== null && card.edition !== 'base')
      || card.seal === 'red' || card.seal === 'gold'
      || (card.extraChips ?? 0) > 0
    );
    const scoringSynergyActive = scoringMatch.active || hasCardScoringBoost;

    // P0 filler protection (even when debuffed: Steel, Gold, Blue Seal, Baron K, Shoot Q).
    const protectFromPlainFiller = card.enhancement === 'steel'
      || card.enhancement === 'gold'
      || card.seal === 'blue'
      || (card.rank === 'K' && active.has('baron'))
      || (card.rank === 'Q' && active.has('shoot_the_moon'));

    const endOfRoundResource = !hc.debuffed && (card.seal === 'blue' || card.enhancement === 'gold');
    const purpleDiscardUseful = !hc.debuffed && card.seal === 'purple' && input.freeConsumableSlots > 0;

    let modifierTier = 0;
    if (card.seal === 'blue') modifierTier += 80;
    if (card.enhancement === 'steel') modifierTier += 70;
    if (card.enhancement === 'gold') modifierTier += 45;
    if (card.enhancement === 'glass') modifierTier += 40;
    if (card.seal === 'red') modifierTier += 35;
    if (card.edition !== null && card.edition !== 'base') modifierTier += 35;
    if (card.enhancement === 'mult' || card.enhancement === 'lucky' || card.enhancement === 'bonus' || card.enhancement === 'wild') {
      modifierTier += 25;
    }
    if ((card.extraChips ?? 0) > 0) modifierTier += Math.min(20, card.extraChips ?? 0);

    byIndex.set(i, {
      index: i,
      playMarginal: pm,
      playAboveBaseline: pab,
      holdMarginal: hm,
      V: Math.max(0, pm, hm),
      bestScoringRowScore: bestScoringScore.get(i) ?? 0,
      bestScoringRowIndex: bestScoringWitness.get(i) ?? null,
      bestByCategory: bestByCatPerCard.get(i) ?? {},
      heldTriggerActive,
      heldEconTrigger,
      scoringSynergyActive,
      creditedScoringJokers,
      creditedHeldJokers,
      protectFromPlainFiller,
      endOfRoundResource,
      purpleDiscardUseful,
      modifierTier,
      baseChips: cardBaseChips(card),
    });
  }

  return { byIndex };
}

/** Deterministic round & persistent resource transitions for hypothetical discard / play deltas.
 * Never mutates input; never imputes unknown counters; never persists hypothetical state. */
import type { JokerBelief, RoundInput, VisibleJoker } from './contract.ts';
import { activeJokerSet, effectiveDrawCount, matchesSuit, usesUnorderedJokerBelief } from './legal-actions.ts';
import { isFaceCard } from './scorer.ts';

export interface DiscardResourceDelta {
  readonly drawnCount: number;
  readonly ramenExhausted: boolean;
  readonly ramenLossX100: number;
  readonly greenMultLoss: number;
  readonly bannerChipsLoss: number;
  readonly blueJokerChipsLoss: number;
  readonly mysticSummitActivated: boolean;
  readonly breaksDelayedGrat: boolean;
  readonly castleChipsGain: number;
  readonly yorickX100Gain: number;
  readonly hitTheRoadX100Gain: number;
  readonly moneyGain: number;
  readonly purpleSealCount: number;
  readonly affectedJokerIndices: readonly number[];
  readonly permanentLossRank: number;
  readonly roundLossRank: number;
}

export interface DiscardTransitionResult {
  readonly nextInput: RoundInput;
  readonly delta: DiscardResourceDelta;
  readonly unknownWholeHandSensitive: boolean;
}

function getIntCounter(joker: VisibleJoker, ...keys: readonly string[]): number | null {
  for (const k of keys) {
    const v = joker.counters[k];
    if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  }
  return null;
}

/** Project deterministic post-discard state for evaluating a surviving fixed hand selection in Stage C.
 * Keeps original hand indices aligned by replacing discarded cards with `{ visibility: 'hidden' }` ONLY
 * outside the surviving play, OR returning a hand-index mapping for clean scoring without unknown replacement gains. */
export function projectDiscardTransition(
  input: RoundInput,
  discardIndices: readonly number[],
): DiscardTransitionResult {
  const discardSet = new Set<number>(discardIndices);
  const drawnCount = effectiveDrawCount(input, discardIndices.length);
  const nextDiscardsLeft = Math.max(0, input.discardsLeft - 1);
  const nextDiscardsUsed = input.discardsUsed + 1;

  const active = activeJokerSet(input);
  const hasSmeared = active.has('smeared');
  const hasPareidolia = active.has('pareidolia');

  let ramenExhausted = false;
  let ramenLossX100 = 0;
  let greenMultLoss = 0;
  let bannerChipsLoss = 0;
  let blueJokerChipsLoss = 0;
  let mysticSummitActivated = false;
  let breaksDelayedGrat = false;
  let castleChipsGain = 0;
  let yorickX100Gain = 0;
  let hitTheRoadX100Gain = 0;
  let moneyGain = 0;
  let purpleSealCount = 0;
  const affectedJokerIndices: number[] = [];

  // Count discarded card traits (non-debuffed visible cards only).
  let discardedFaces = 0;
  let discardedJacks = 0;
  let discardedSpecialPermanent = 0;
  for (const idx of discardIndices) {
    const hc = input.hand[idx];
    if (!hc || hc.visibility !== 'visible') continue;
    const c = hc.card;
    if (!hc.debuffed) {
      if (isFaceCard(c, hasPareidolia)) discardedFaces++;
      if (c.rank === 'J' && c.enhancement !== 'stone') discardedJacks++;
      if (c.seal === 'purple' && input.freeConsumableSlots > 0) purpleSealCount++;
      if (c.seal === 'blue' || c.seal === 'red' || c.enhancement === 'steel' || c.enhancement === 'gold'
        || c.enhancement === 'glass' || (c.edition !== null && c.edition !== 'base')) {
        discardedSpecialPermanent++;
      }
    }
  }

  const unordered = usesUnorderedJokerBelief(input);
  const applyJokerDiscard = (joker: VisibleJoker | null, ji: number): VisibleJoker | null => {
    if (!joker || joker.debuffed) return joker;
    const recordAffected = () => {
      if (!unordered) affectedJokerIndices.push(ji);
    };
    const k = joker.catalogId;

    if (k === 'ramen') {
      const cur = getIntCounter(joker, 'x100');
      recordAffected();
      ramenLossX100 += discardIndices.length;
      if (cur === null) return joker;
      const nextX100 = cur - discardIndices.length;
      if (nextX100 <= 100) {
        ramenExhausted = true;
        return { ...joker, debuffed: true, counters: { ...joker.counters, x100: 100 } };
      }
      return { ...joker, counters: { ...joker.counters, x100: nextX100 } };
    }

    if (k === 'green_joker') {
      const cur = getIntCounter(joker, 'mult', 'greenMult');
      recordAffected();
      if (cur === null) {
        greenMultLoss += 1;
        return joker;
      }
      const nextMult = Math.max(0, cur - 1);
      greenMultLoss += cur - nextMult;
      const updatedCounters: Record<string, number | null> = { ...joker.counters };
      if ('mult' in updatedCounters) updatedCounters.mult = nextMult;
      if ('greenMult' in updatedCounters) updatedCounters.greenMult = nextMult;
      if (!('mult' in updatedCounters) && !('greenMult' in updatedCounters)) updatedCounters.mult = nextMult;
      return { ...joker, counters: updatedCounters };
    }

    if (k === 'banner') {
      recordAffected();
      bannerChipsLoss += 30;
      return joker;
    }

    if (k === 'mystic_summit') {
      if (input.discardsLeft === 1 && nextDiscardsLeft === 0) {
        recordAffected();
        mysticSummitActivated = true;
      }
      return joker;
    }

    if (k === 'delayed_grat') {
      if (input.discardsUsed === 0) {
        recordAffected();
        breaksDelayedGrat = true;
      }
      return joker;
    }

    if (k === 'blue_joker') {
      const cur = getIntCounter(joker, 'chips');
      const chipDelta = 2 * drawnCount;
      if (chipDelta > 0) {
        recordAffected();
        blueJokerChipsLoss += chipDelta;
      }
      if (cur === null) return joker;
      return { ...joker, counters: { ...joker.counters, chips: Math.max(0, cur - chipDelta) } };
    }

    if (k === 'castle') {
      const cur = getIntCounter(joker, 'chips');
      if (joker.targetSuit !== null) {
        let suitMatches = 0;
        for (const idx of discardIndices) {
          const hc = input.hand[idx];
          if (hc?.visibility === 'visible' && !hc.debuffed && matchesSuit(hc.card, joker.targetSuit, hasSmeared)) {
            suitMatches++;
          }
        }
        if (suitMatches > 0) {
          recordAffected();
          castleChipsGain += 3 * suitMatches;
          if (cur !== null) {
            return { ...joker, counters: { ...joker.counters, chips: cur + 3 * suitMatches } };
          }
        }
      }
      return joker;
    }

    if (k === 'hit_the_road') {
      const cur = getIntCounter(joker, 'x100');
      if (discardedJacks > 0) {
        recordAffected();
        hitTheRoadX100Gain += 50 * discardedJacks;
        if (cur !== null) {
          return { ...joker, counters: { ...joker.counters, x100: cur + 50 * discardedJacks } };
        }
      }
      return joker;
    }

    if (k === 'yorick') {
      const cur = getIntCounter(joker, 'x100');
      const rem = getIntCounter(joker, 'remaining');
      if (rem !== null && rem > 0) {
        let r = rem - discardIndices.length;
        let procs = 0;
        while (r <= 0) {
          procs++;
          r += 23;
        }
        if (procs > 0) {
          recordAffected();
          yorickX100Gain += procs * 100;
          if (cur !== null) {
            return { ...joker, counters: { ...joker.counters, x100: cur + procs * 100, remaining: r } };
          }
        }
        return { ...joker, counters: { ...joker.counters, remaining: r } };
      }
      return joker;
    }

    if (k === 'mail' && joker.targetRank !== null) {
      let matches = 0;
      for (const idx of discardIndices) {
        const hc = input.hand[idx];
        if (hc?.visibility === 'visible' && !hc.debuffed && hc.card.enhancement !== 'stone' && hc.card.rank === joker.targetRank) {
          matches++;
        }
      }
      if (matches > 0) {
        recordAffected();
        moneyGain += 5 * matches;
      }
      return joker;
    }

    if (k === 'faceless' && discardedFaces >= 3) {
      recordAffected();
      moneyGain += 5;
      return joker;
    }

    if (k === 'trading' && input.discardsUsed === 0 && discardIndices.length === 1) {
      recordAffected();
      moneyGain += 3;
      return joker;
    }

    return joker;
  };

  const nextJokers: (VisibleJoker | null)[] = unordered
    ? [...input.jokers]
    : input.jokers.map((joker, ji) => applyJokerDiscard(joker, ji));
  const nextJokerBelief: JokerBelief | null | undefined =
    unordered && input.jokerBelief?.kind === 'unordered_multiset'
      ? {
          kind: 'unordered_multiset',
          jokers: input.jokerBelief.jokers.map((joker, ji) => applyJokerDiscard(joker, ji) ?? joker),
          ...(input.jokerBelief.consistentPermutations
            ? { consistentPermutations: input.jokerBelief.consistentPermutations }
            : {}),
        }
      : input.jokerBelief;

  // Surviving cards only (no fabricated unknown replacements).
  const survivingHand = input.hand.filter((_, i) => !discardSet.has(i));
  const unknownWholeHandSensitive = drawnCount > 0 && (active.has('blackboard') || active.has('raised_fist'));

  const nextInput: RoundInput = {
    ...input,
    money: input.money + moneyGain,
    discardsLeft: nextDiscardsLeft,
    discardsUsed: nextDiscardsUsed,
    hand: survivingHand,
    jokers: nextJokers,
    ...(nextJokerBelief !== undefined ? { jokerBelief: nextJokerBelief } : {}),
  };

  // Tie-break penalty ranks: permanent losses strictly prioritized before round losses.
  const permanentLossRank = (ramenExhausted ? 10_000 : 0)
    + ramenLossX100 * 10
    + greenMultLoss * 25
    + discardedSpecialPermanent * 5;
  const roundLossRank = (breaksDelayedGrat ? 100 : 0)
    + bannerChipsLoss
    + blueJokerChipsLoss
    - purpleSealCount * 15;

  return {
    nextInput,
    delta: {
      drawnCount,
      ramenExhausted,
      ramenLossX100,
      greenMultLoss,
      bannerChipsLoss,
      blueJokerChipsLoss,
      mysticSummitActivated,
      breaksDelayedGrat,
      castleChipsGain,
      yorickX100Gain,
      hitTheRoadX100Gain,
      moneyGain,
      purpleSealCount,
      affectedJokerIndices: [...new Set(affectedJokerIndices)].sort((a, b) => a - b),
      permanentLossRank,
      roundLossRank,
    },
    unknownWholeHandSensitive,
  };
}

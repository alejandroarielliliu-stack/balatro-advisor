/** T-VERDANT-LEAF-SELL: legal, H1-strict in-round joker sacrifice planner for Verdant Leaf.
 *
 * When Verdant Leaf is active and hand cards are still debuffed, evaluates selling each
 * non-eternal, non-hidden joker by comparing the projected immediate hand score (using the
 * exact P1 chooseHand / EFHIII scorer) before vs. after lifting the debuff. Never sells
 * if the debuffed hand already clears comfortably or if no sacrifice strictly improves scoring. */
import { chooseHand } from './choose_hand.mjs';

const PROTECT_PRIORITY = new Set([
  'j_blueprint', 'j_brainstorm', 'j_cavendish', 'j_constellation', 'j_hologram',
  'j_card_sharp', 'j_blackboard', 'j_baseball', 'j_ramen', 'j_photograph',
  'j_baron', 'j_triboulet', 'j_yorick', 'j_canio', 'j_duo', 'j_trio',
  'j_family', 'j_order', 'j_tribe', 'j_drivers_license', 'j_acrobat',
]);

// Pure sacrifice / utility / end-of-round economy jokers with zero direct in-round scoring:
// in Ante 8 Verdant Leaf these should always be sacrificed before active +Mult/+Chips/xMult jokers.
const PURE_SACRIFICE_OR_ECON_KEYS = new Set([
  'j_diet_cola', 'j_mr_bones', 'j_invisible', 'j_egg', 'j_gift',
  'j_golden', 'j_cloud_9', 'j_rocket', 'j_to_the_moon', 'j_delayed_grat',
  'j_mail', 'j_todo_list', 'j_reserved_parking', 'j_business', 'j_faceless',
  'j_chaos', 'j_credit_card', 'j_astronomer', 'j_cartomancer', 'j_hallucination',
  'j_riff_raff', 'j_burglar', 'j_drunkard', 'j_juggler', 'j_troubadour',
  'j_turtle_bean', 'j_four_fingers', 'j_shortcut', 'j_smeared', 'j_splash',
  'j_pareidolia', 'j_showman', 'j_ring_master', 'j_chicot', 'j_vagabond',
  'j_seance', 'j_sixth_sense', 'j_8_ball', 'j_superposition', 'j_space',
  'j_dna', 'j_trading', 'j_midas_mask', 'j_marble', 'j_certificate',
  'j_hiker', 'j_matador', 'j_oops',
]);

function sacrificeTier(key) {
  if (key === 'j_luchador') return 0;
  if (PURE_SACRIFICE_OR_ECON_KEYS.has(key)) return 1;
  if (PROTECT_PRIORITY.has(key)) return 3;
  return 2;
}

function isCardDebuffed(card) {
  if (!card) return false;
  if (Array.isArray(card.state) && card.state.includes('DEBUFF')) return true;
  if (card.state?.debuff) return true;
  return /all abilities are disabled|scores no chips/i.test(String(card.value?.effect ?? ''));
}

function isJokerHidden(joker) {
  if (!joker || !joker.key) return true;
  if (Array.isArray(joker.state)) return joker.state.includes('HIDDEN');
  return Boolean(joker.state?.hidden);
}

function isJokerEternal(joker) {
  if (!joker) return true;
  if (joker.modifier?.eternal || joker.state?.eternal) return true;
  if (Array.isArray(joker.state) && joker.state.includes('ETERNAL')) return true;
  if (Array.isArray(joker.stickers) && joker.stickers.includes('eternal')) return true;
  return /\bEternal\b/i.test(String(joker.value?.effect ?? ''));
}

function activeBossBlind(visible) {
  const blinds = visible?.blinds ?? {};
  for (const blind of Object.values(blinds)) {
    if (blind && blind.status === 'CURRENT') return blind;
  }
  return null;
}

function cloneWithoutDebuffAndJoker(visible, sellIdx) {
  const clone = structuredClone(visible);
  const jokers = clone.jokers?.cards ?? [];
  const sold = jokers[sellIdx];
  const sellGain = Number.isFinite(sold?.cost?.sell) ? sold.cost.sell : 0;
  clone.jokers.cards = jokers.filter((_, i) => i !== sellIdx);
  if (Number.isFinite(clone.jokers.count)) clone.jokers.count = clone.jokers.cards.length;
  clone.money = Number(clone.money ?? 0) + sellGain;
  for (const card of clone.hand?.cards ?? []) {
    if (Array.isArray(card.state)) {
      card.state = card.state.filter(s => s !== 'DEBUFF');
    } else if (card.state && typeof card.state === 'object') {
      card.state.debuff = false;
    }
    if (card.value && typeof card.value.effect === 'string' && /all abilities are disabled|scores no chips/i.test(card.value.effect)) {
      card.value.effect = '';
    }
  }
  return clone;
}

function projectedRoundMultiplier(jokers, handsLeft, handsPlayed) {
  let mult = handsLeft;
  // On Hand 1 (handsPlayed === 0), Card Sharp (×3) is inactive for the immediate hand but triples
  // the remaining (handsLeft - 1) hands if kept; Acrobat (×3) triples the final hand.
  if (handsLeft >= 2 && handsPlayed === 0 && jokers.some(j => j?.key === 'j_card_sharp')) {
    mult += (handsLeft - 1) * 2;
  }
  if (handsLeft >= 2 && jokers.some(j => j?.key === 'j_acrobat')) {
    mult += 2;
  }
  return mult;
}

/** Decide whether to legally sell the lowest-impact joker before playing on Verdant Leaf.
 * Returns `{ method: 'sell', params: { joker: idx }, reason, diagnostics }` or `null`. */
export function planVerdantLeafSell(visible, adapted = null, mouthLock = null, drawBelief = null) {
  if (visible?.state !== 'SELECTING_HAND') return null;
  const boss = activeBossBlind(visible);
  if (!boss || boss.name !== 'Verdant Leaf') return null;

  const handCards = visible.hand?.cards ?? [];
  if (!handCards.some(isCardDebuffed)) return null;

  const jokers = visible.jokers?.cards ?? [];
  const sellable = [];
  for (let i = 0; i < jokers.length; i++) {
    const j = jokers[i];
    if (!isJokerHidden(j) && !isJokerEternal(j)) sellable.push({ idx: i, joker: j });
  }
  if (!sellable.length) return null;

  const target = Number(boss.score ?? 0);
  const currentChips = Number(visible.round?.chips ?? 0);
  const remaining = Math.max(1, target - currentChips);
  const handsLeft = Math.max(1, Number(visible.round?.hands_left ?? 1));
  const handsPlayed = Number(visible.round?.hands_played ?? 0);

  const baseChoice = chooseHand(visible, adapted, mouthLock, drawBelief);
  const baseScore = Number(baseChoice?.best?.score ?? 0);
  const baseRoundProjected = baseScore * projectedRoundMultiplier(jokers, handsLeft, handsPlayed);

  // Never sell if debuffed hand already clears right now or comfortably beats pace.
  if (baseScore >= remaining) return null;
  if (baseRoundProjected >= remaining * 1.25) return null;

  const candidates = [];
  for (const { idx, joker } of sellable) {
    const afterVis = cloneWithoutDebuffAndJoker(visible, idx);
    const afterChoice = chooseHand(afterVis, null, mouthLock, drawBelief);
    const afterScore = Number(afterChoice?.best?.score ?? 0);
    const afterRoundProjected = afterScore * projectedRoundMultiplier(afterVis.jokers?.cards ?? [], handsLeft, handsPlayed);
    const isProtected = PROTECT_PRIORITY.has(joker.key);
    const sellValue = Number(joker.cost?.sell ?? 0);
    candidates.push({
      idx,
      key: joker.key,
      label: joker.label || joker.key,
      afterScore,
      afterRoundProjected,
      finishesNow: afterScore >= remaining,
      meetsPace: afterRoundProjected >= remaining,
      isProtected,
      tier: sacrificeTier(joker.key),
      sellValue,
    });
  }

  candidates.sort((a, b) => {
    // Luchador disables Verdant Leaf directly while preserving every scoring joker (even under Baseball Card).
    if ((a.key === 'j_luchador') !== (b.key === 'j_luchador')) {
      return a.key === 'j_luchador' ? -1 : 1;
    }
    if (a.finishesNow !== b.finishesNow) return Number(b.finishesNow) - Number(a.finishesNow);
    // Within 3% projected round score band, prefer sacrificing pure utility/econ jokers before active scoring sources.
    const maxS = Math.max(a.afterRoundProjected, b.afterRoundProjected, 1);
    if (Math.abs(a.afterRoundProjected - b.afterRoundProjected) / maxS > 0.03) {
      return b.afterRoundProjected - a.afterRoundProjected;
    }
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.isProtected !== b.isProtected) return Number(a.isProtected) - Number(b.isProtected);
    if (a.sellValue !== b.sellValue) return a.sellValue - b.sellValue;
    return b.afterScore - a.afterScore || a.idx - b.idx;
  });

  const best = candidates[0];
  if (!best) return null;

  const baseMeetsPace = baseRoundProjected >= remaining;
  const liftsToFinish = best.finishesNow && baseScore < remaining;
  const liftsToPace = best.meetsPace && !baseMeetsPace && best.afterRoundProjected > baseRoundProjected;
  const strongScoreGain = best.afterRoundProjected > baseRoundProjected * 1.08 && (best.afterRoundProjected - baseRoundProjected) >= 500;

  if (!liftsToFinish && !liftsToPace && !strongScoreGain) return null;

  return {
    method: 'sell',
    params: { joker: best.idx },
    reason: `Verdant Leaf: vende ${best.label} (${best.key}) para levantar debuff de cartas (${baseScore} -> ${best.afterScore} pts/mano; ronda ${Math.round(baseRoundProjected)} -> ${Math.round(best.afterRoundProjected)}).`,
    diagnostics: {
      baseScore,
      afterScore: best.afterScore,
      baseRoundProjected,
      afterRoundProjected: best.afterRoundProjected,
      remaining,
      handsLeft,
      soldKey: best.key,
    },
  };
}

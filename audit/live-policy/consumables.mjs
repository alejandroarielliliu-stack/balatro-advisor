/** Deterministic, H1-strict consumable planner for Tier-0 live-policy sweeps.
 * Never inspects hidden cards/jokers and only uses The Fool (`c_fool`) when `lastTarotPlanet` is explicitly observed and safe. */

const RANK_SCORE = {
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
  '10': 10, T: 10, J: 11, Q: 12, K: 13, A: 14,
};

// Relative enhancement strength for scoring played cards (higher = stronger, never overwritten by weaker/equal).
const PLAYED_ENH_STRENGTH = {
  NONE: 0,
  WILD: 1,
  LUCKY: 2,
  BONUS: 3,
  MULT: 3,
  GOLD: 5,
  STONE: 6,
  STEEL: 7,
  GLASS: 8,
};

const SCORING_PLAYED_TAROTS = [
  { key: 'c_justice', targetEnh: 'GLASS', strength: PLAYED_ENH_STRENGTH.GLASS, maxCards: 1, label: 'Justice (Glass)' },
  { key: 'c_empress', targetEnh: 'MULT', strength: PLAYED_ENH_STRENGTH.MULT, maxCards: 2, label: 'The Empress (+4 Mult)' },
  { key: 'c_heirophant', targetEnh: 'BONUS', strength: PLAYED_ENH_STRENGTH.BONUS, maxCards: 2, label: 'The Hierophant (+30 Chips)' },
  { key: 'c_hierophant', targetEnh: 'BONUS', strength: PLAYED_ENH_STRENGTH.BONUS, maxCards: 2, label: 'The Hierophant (+30 Chips)' },
  { key: 'c_magician', targetEnh: 'LUCKY', strength: PLAYED_ENH_STRENGTH.LUCKY, maxCards: 2, label: 'The Magician (Lucky)' },
  { key: 'c_lovers', targetEnh: 'WILD', strength: PLAYED_ENH_STRENGTH.WILD, maxCards: 1, label: 'The Lovers (Wild)' },
];

const NEVER_OVERWRITE_PLAYED = new Set(['GLASS', 'STEEL', 'STONE', 'GOLD']);
const NEVER_OVERWRITE_HELD_STEEL = new Set(['STEEL', 'GOLD', 'GLASS']);

function isHidden(card) {
  return !card || Boolean(card.state?.hidden) || (Array.isArray(card.state) && card.state.includes('HIDDEN'));
}

function isDebuffed(card) {
  if (!card) return true;
  if (card.state?.debuff || (Array.isArray(card.state) && card.state.includes('DEBUFF'))) return true;
  return /All abilities are disabled/i.test(String(card.value?.effect ?? ''));
}

function normModifier(raw) {
  const s = String(raw ?? 'NONE').trim().toUpperCase();
  return s || 'NONE';
}

function hasNoEdition(joker) {
  if (isHidden(joker)) return false;
  const ed = normModifier(joker.modifier?.edition);
  return ed === 'NONE' || ed === 'BASE';
}

function activeBossName(visible) {
  const active = Object.values(visible?.blinds ?? {}).find(b => b?.status === 'CURRENT');
  return active?.type === 'BOSS' ? String(active.name ?? '') : '';
}

function isForcedHighlighted(card, isCeruleanBell) {
  if (!card) return false;
  if (
    card.forced
    || card.forced_highlight
    || card.state?.forced
    || card.state?.forced_highlight
    || (Array.isArray(card.state) && (card.state.includes('FORCED') || card.state.includes('FORCED_HIGHLIGHT')))
  ) {
    return true;
  }
  if (isCeruleanBell) {
    return Boolean(
      card.highlight
      || card.state?.highlight
      || (Array.isArray(card.state) && card.state.includes('HIGHLIGHT')),
    );
  }
  return false;
}

function getForcedHandIndices(visible) {
  const handCards = visible?.hand?.cards ?? [];
  const isCeruleanBell = activeBossName(visible) === 'Cerulean Bell';
  const out = [];
  for (let i = 0; i < handCards.length; i++) {
    if (isForcedHighlighted(handCards[i], isCeruleanBell)) out.push(i);
  }
  return out;
}

function selectWithForced(rankedIndices, forcedIndices, { minCards = 1, maxCards, allowedSet = null } = {}) {
  const forced = Array.isArray(forcedIndices) ? [...new Set(forcedIndices)] : [];
  if (forced.length === 0) {
    const out = [];
    const seen = new Set();
    for (const idx of rankedIndices) {
      if (seen.has(idx)) continue;
      seen.add(idx);
      out.push(idx);
      if (out.length >= maxCards) break;
    }
    return out.length >= minCards ? out.sort((a, b) => a - b) : null;
  }
  if (forced.length > maxCards) return null;
  const effectiveAllowed = allowedSet ?? new Set(rankedIndices);
  for (const fi of forced) {
    if (!effectiveAllowed.has(fi)) return null;
  }
  const chosen = [...forced];
  const chosenSet = new Set(chosen);
  for (const idx of rankedIndices) {
    if (chosen.length >= maxCards) break;
    if (chosenSet.has(idx)) continue;
    chosenSet.add(idx);
    chosen.push(idx);
  }
  return chosen.length >= minCards ? chosen.sort((a, b) => a - b) : null;
}

const SAFE_FOOL_PLANET_KEYS = new Set([
  'c_pluto', 'c_mercury', 'c_uranus', 'c_venus', 'c_saturn', 'c_jupiter',
  'c_earth', 'c_mars', 'c_neptune', 'c_planet_x', 'c_ceres', 'c_eris',
]);

/** Plan a single risk-free non-targeted consumable use in SHOP or SELECTING_HAND.
 * Includes Planets, Hermit, Temperance, plus Wheel of Fortune (if a visible editionless joker exists),
 * Judgement (if a joker slot is free), High Priestess / Emperor (if a consumable slot is free),
 * and The Fool (`c_fool`) ONLY when `options.lastTarotPlanet` is explicitly observed and safe. */
export function planSafeConsumableUse(visible, options = {}) {
  if (!['SHOP', 'SELECTING_HAND'].includes(visible?.state)) return null;
  const cons = visible.consumables?.cards ?? [];
  if (!cons.length) return null;

  const jokers = visible.jokers?.cards ?? [];
  const hasActiveStencil = jokers.some(j => !isHidden(j) && !isDebuffed(j) && j?.key === 'j_stencil');
  const hasPerkeo = visible.state === 'SHOP' && jokers.some(j => !isHidden(j) && !isDebuffed(j) && j?.key === 'j_perkeo');
  const hasObservatory = Boolean(visible.used_vouchers && Object.hasOwn(visible.used_vouchers, 'v_observatory'));
  const jokerCount = Math.max(visible.jokers?.count ?? 0, jokers.length);
  const jokerLimit = visible.jokers?.limit ?? 5;
  const consCount = Math.max(visible.consumables?.count ?? 0, cons.length);
  const consLimit = visible.consumables?.limit ?? 2;

  // Perkeo duplicates 1 random owned consumable as Negative when leaving SHOP — keep at least 1 copyable item.
  const keepForPerkeo = hasPerkeo && cons.length <= 1;

  // 1. Owned Planets, Hermit, Temperance (always legal and immediately valuable, respecting Perkeo/Observatory).
  for (let i = 0; i < cons.length; i++) {
    const c = cons[i];
    if (!c || c.key === 'c_fool') continue;
    if (c.set === 'PLANET') {
      if (hasObservatory || keepForPerkeo) continue;
      return {
        method: 'use',
        params: { consumable: i },
        reason: `Uso seguro automático de ${c.label || c.key}.`,
      };
    }
    if (c.set === 'TAROT' && (c.key === 'c_hermit' || c.key === 'c_temperance')) {
      if (keepForPerkeo) continue;
      return {
        method: 'use',
        params: { consumable: i },
        reason: `Uso seguro automático de ${c.label || c.key}.`,
      };
    }
  }

  // 2. Risk-free Tarots conditioned on free slot / eligible editionless joker.
  for (let i = 0; i < cons.length; i++) {
    const c = cons[i];
    if (!c || c.set !== 'TAROT' || c.key === 'c_fool') continue;

    if (c.key === 'c_wheel_of_fortune') {
      if (jokers.some(hasNoEdition)) {
        return {
          method: 'use',
          params: { consumable: i },
          reason: 'Uso seguro de Wheel of Fortune (comodín visible sin edición disponible).',
        };
      }
      continue;
    }

    if (c.key === 'c_judgement') {
      if (jokerCount < jokerLimit && !(hasActiveStencil && jokerCount >= 2 && visible.state === 'SELECTING_HAND')) {
        return {
          method: 'use',
          params: { consumable: i },
          reason: `Uso seguro de Judgement (hueco de comodín libre: ${jokerCount}/${jokerLimit}).`,
        };
      }
      continue;
    }

    if (c.key === 'c_high_priestess' || c.key === 'c_emperor') {
      if (consCount < consLimit) {
        return {
          method: 'use',
          params: { consumable: i },
          reason: `Uso seguro de ${c.label || c.key} (hueco de consumible libre: ${consCount}/${consLimit}).`,
        };
      }
    }
  }

  // 3. The Fool (`c_fool`): strict H1 — only use when `options.lastTarotPlanet` was explicitly observed,
  // is not `'c_fool'` (Balatro 1.0.1o rejects consecutive Fools), respects Perkeo, and copies a verified safe card.
  // Note: using `c_fool` from the consumables tray replaces itself in-place, so it is legal even at 2/2 full tray.
  const lastTarotPlanet = typeof options?.lastTarotPlanet === 'string' && options.lastTarotPlanet
    ? options.lastTarotPlanet
    : null;
  if (lastTarotPlanet && lastTarotPlanet !== 'c_fool' && !keepForPerkeo) {
    const foolIdx = cons.findIndex(c => c && !isHidden(c) && c.key === 'c_fool');
    if (foolIdx >= 0) {
      const canCopySafely =
        SAFE_FOOL_PLANET_KEYS.has(lastTarotPlanet)
        || (lastTarotPlanet === 'c_hermit' && (visible.money ?? 0) >= 4)
        || (lastTarotPlanet === 'c_temperance' && jokers.length >= 1)
        || ((lastTarotPlanet === 'c_emperor' || lastTarotPlanet === 'c_high_priestess') && consCount < consLimit)
        || (lastTarotPlanet === 'c_judgement' && jokerCount < jokerLimit && !(hasActiveStencil && jokerCount >= 2 && visible.state === 'SELECTING_HAND'))
        || (lastTarotPlanet === 'c_wheel_of_fortune' && jokers.some(hasNoEdition));
      if (canCopySafely) {
        return {
          method: 'use',
          params: { consumable: foolIdx },
          reason: `Uso seguro de The Fool (copia ${lastTarotPlanet} observado).`,
        };
      }
    }
  }

  return null;
}

function playedTargetPriority(card, activeJokerKeys) {
  const enh = normModifier(card.modifier?.enhancement);
  const enhStrength = PLAYED_ENH_STRENGTH[enh] ?? 4;
  const seal = normModifier(card.modifier?.seal);
  const ed = normModifier(card.modifier?.edition);
  const rank = RANK_SCORE[card.value?.rank] ?? 0;
  const isFace = ['J', 'Q', 'K'].includes(card.value?.rank) || activeJokerKeys.has('j_pareidolia');
  const faceSynergy = isFace && (activeJokerKeys.has('j_photograph') || activeJokerKeys.has('j_triboulet')
    || activeJokerKeys.has('j_sock_and_buskin') || activeJokerKeys.has('j_smiley') || activeJokerKeys.has('j_scary_face')) ? 1 : 0;
  return {
    enhStrength,
    hasRedSeal: seal === 'RED' ? 1 : 0,
    hasEdition: ed !== 'NONE' && ed !== 'BASE' ? 1 : 0,
    faceSynergy,
    rank,
  };
}

function heldSteelPriority(card, activeJokerKeys) {
  const enh = normModifier(card.modifier?.enhancement);
  const enhStrength = PLAYED_ENH_STRENGTH[enh] ?? 4;
  const seal = normModifier(card.modifier?.seal);
  const rank = RANK_SCORE[card.value?.rank] ?? 0;
  const keepBonus = (seal === 'RED' ? 3 : 0)
    + (seal === 'BLUE' ? 2 : 0)
    + (card.value?.rank === 'K' && activeJokerKeys.has('j_baron') ? 2 : 0)
    + (card.value?.rank === 'Q' && activeJokerKeys.has('j_shoot_the_moon') ? 1 : 0);
  return { enhStrength, keepBonus, rank };
}

/** Plan a deterministic in-round scoring Tarot use in SELECTING_HAND before playing a hand.
 * Triggers ONLY when `handDecision.method === 'play'`, the hand does not already beat `need`,
 * and we are under blind pace, facing `The Needle`, or on the last 2 hands.
 * - `c_justice`, `c_empress`, `c_heirophant`, `c_magician`: target ONLY scoring cards of the chosen hand,
 *   strictly prioritizing unenhanced cards and never overwriting equal/stronger enhancements.
 * - `c_chariot`: targets a held non-played visible card (preferring unenhanced cards, never overwriting Steel/Gold/Glass). */
export function planInRoundScoringConsumable(visible, handDecision) {
  if (visible?.state !== 'SELECTING_HAND') return null;
  if (!handDecision || handDecision.method !== 'play' || !handDecision.best) return null;

  const cons = visible.consumables?.cards ?? [];
  const handCards = visible.hand?.cards ?? [];
  if (!cons.length || !handCards.length) return null;

  const activeBlind = Object.values(visible.blinds ?? {}).find(b => b?.status === 'CURRENT');
  const need = Number.isFinite(handDecision.need)
    ? handDecision.need
    : Math.max(0, (activeBlind?.score ?? 0) - (visible.round?.chips ?? 0));
  const bestScore = handDecision.best.score ?? 0;

  const handsLeft = Math.max(1, visible.round?.hands_left ?? 1);
  const pace = need > 0 ? need / handsLeft : 0;
  const boss = activeBossName(visible);
  const activeJokerKeys = new Set((visible.jokers?.cards ?? [])
    .filter(j => !isHidden(j) && !isDebuffed(j))
    .map(j => j.key));
  const ownsVampire = activeJokerKeys.has('j_vampire');
  const pressured = need > 0 && bestScore < need && (bestScore < pace || boss === 'The Needle' || handsLeft <= 2);
  if (!pressured && !ownsVampire) return null;

  const playedIndices = Array.isArray(handDecision.params?.cards) ? handDecision.params.cards : [];
  const playedSet = new Set(playedIndices);

  // Resolve 0-based indices of visible, non-debuffed scoring cards in the chosen play.
  const scoringIndices = [...new Set(
    (handDecision.best.scoring ?? [])
      .map(id => {
        const m = /^visible-(\d+)$/.exec(String(id));
        return m ? Number(m[1]) : -1;
      })
      .filter(i => i >= 0 && i < handCards.length && playedSet.has(i) && !isHidden(handCards[i]) && !isDebuffed(handCards[i])),
  )];

  // Resolve 0-based indices of visible, non-debuffed held (non-played) cards.
  const heldIndices = handCards
    .map((c, i) => ({ c, i }))
    .filter(({ c, i }) => !playedSet.has(i) && !isHidden(c) && !isDebuffed(c))
    .map(({ i }) => i);

  const findConsIndex = key => cons.findIndex(c => c && c.set === 'TAROT' && c.key === key);
  const forcedIndices = getForcedHandIndices(visible);

  // Helper to select scoring targets for a played-card enhancement Tarot.
  const pickPlayedTarot = spec => {
    const consIdx = findConsIndex(spec.key);
    if (consIdx < 0 || !scoringIndices.length) return null;
    const isEnhEligible = i => {
      const card = handCards[i];
      if (!card || isHidden(card) || isDebuffed(card)) return false;
      const enh = normModifier(card.modifier?.enhancement);
      return !NEVER_OVERWRITE_PLAYED.has(enh) && (PLAYED_ENH_STRENGTH[enh] ?? 4) < spec.strength;
    };
    const rankedScoring = scoringIndices
      .filter(isEnhEligible)
      .map(i => ({ i, card: handCards[i] }))
      .sort((a, b) => {
        const pa = playedTargetPriority(a.card, activeJokerKeys);
        const pb = playedTargetPriority(b.card, activeJokerKeys);
        return (pa.enhStrength - pb.enhStrength)
          || (pb.hasRedSeal - pa.hasRedSeal)
          || (pb.faceSynergy - pa.faceSynergy)
          || (pb.hasEdition - pa.hasEdition)
          || (pb.rank - pa.rank)
          || (a.i - b.i);
      })
      .map(x => x.i);

    if (!rankedScoring.length) return null;
    const scoringSet = new Set(rankedScoring);
    const allowedSet = forcedIndices.length > 0
      ? new Set([...rankedScoring, ...forcedIndices.filter(isEnhEligible)])
      : null;
    const eligible = selectWithForced(rankedScoring, forcedIndices, {
      minCards: 1,
      maxCards: spec.maxCards,
      allowedSet,
    });
    if (!eligible || !eligible.some(i => scoringSet.has(i))) return null;
    return {
      method: 'use',
      params: { consumable: consIdx, cards: eligible },
      reason: `Uso en ciega de ${spec.label} sobre cartas puntuables [${eligible.join(',')}] (bajo ritmo/presión).`,
    };
  };

  // Helper to select a held non-played target for The Chariot (Steel).
  const pickChariot = () => {
    const consIdx = findConsIndex('c_chariot');
    if (consIdx < 0 || !heldIndices.length) return null;
    const eligibleIndices = heldIndices
      .map(i => ({ i, card: handCards[i], enh: normModifier(handCards[i].modifier?.enhancement) }))
      .filter(({ enh }) => !NEVER_OVERWRITE_HELD_STEEL.has(enh))
      .sort((a, b) => {
        const pa = heldSteelPriority(a.card, activeJokerKeys);
        const pb = heldSteelPriority(b.card, activeJokerKeys);
        return (pa.enhStrength - pb.enhStrength)
          || (pb.keepBonus - pa.keepBonus)
          || (pa.rank - pb.rank)
          || (a.i - b.i);
      })
      .map(x => x.i);

    const chosen = selectWithForced(eligibleIndices, forcedIndices, { minCards: 1, maxCards: 1 });
    if (!chosen) return null;
    const target = chosen[0];
    return {
      method: 'use',
      params: { consumable: consIdx, cards: [target] },
      reason: `Uso en ciega de The Chariot (Steel) sobre carta retenida [${target}] (bajo ritmo/presión).`,
    };
  };

  // Priority: when pressured, multiplicative first (Justice x2, Chariot x1.5), then flat scoring;
  // when not pressured (Vampire feeding only), spend flat enhancement tarots on plain scoring cards so Vampire drains them.
  if (!pressured && ownsVampire) {
    const isPlainVisible = i => {
      const c = handCards[i];
      if (!c || isHidden(c) || isDebuffed(c)) return false;
      const enh = normModifier(c.modifier?.enhancement);
      return enh === 'NONE' || enh === 'BASE';
    };
    for (const spec of SCORING_PLAYED_TAROTS.slice(1)) {
      const consIdx = findConsIndex(spec.key);
      if (consIdx < 0 || !scoringIndices.length) continue;
      const eligibleScoring = scoringIndices.filter(isPlainVisible);
      if (!eligibleScoring.length) continue;
      const scoringSet = new Set(eligibleScoring);
      const allowedSet = forcedIndices.length > 0
        ? new Set([...eligibleScoring, ...forcedIndices.filter(isPlainVisible)])
        : null;
      const eligible = selectWithForced(eligibleScoring, forcedIndices, {
        minCards: 1,
        maxCards: spec.maxCards,
        allowedSet,
      });
      if (eligible && eligible.some(i => scoringSet.has(i))) {
        return {
          method: 'use',
          params: { consumable: consIdx, cards: eligible },
          reason: `Uso en ciega de ${spec.label} para alimentar a Vampire sobre cartas puntuables [${eligible.join(',')}].`,
        };
      }
    }
    return null;
  }

  return pickPlayedTarot(SCORING_PLAYED_TAROTS[0])
    ?? pickChariot()
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[1])
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[2])
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[3])
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[4]);
}

const SUIT_TAROT_TO_SUIT = {
  c_world: 'S',
  c_sun: 'H',
  c_moon: 'C',
  c_star: 'D',
};

const SUIT_TAROT_JOKERS = {
  S: new Set(['j_wrathful_joker', 'j_arrowhead', 'j_blackboard']),
  H: new Set(['j_lusty_joker', 'j_bloodstone']),
  C: new Set(['j_gluttenous_joker', 'j_gluttonous_joker', 'j_onyx_agate', 'j_blackboard', 'j_seeing_double']),
  D: new Set(['j_greedy_joker', 'j_rough_gem']),
};

function isPlainVisibleHandCard(card) {
  if (!card || isHidden(card) || isDebuffed(card)) return false;
  const enh = normModifier(card.modifier?.enhancement);
  const seal = normModifier(card.modifier?.seal);
  const ed = normModifier(card.modifier?.edition);
  return (enh === 'NONE' || enh === 'BASE') && (seal === 'NONE' || seal === 'BASE') && (ed === 'NONE' || ed === 'BASE');
}

function modScoreForHandCard(card) {
  if (!card || isHidden(card)) return 0;
  let s = 0;
  const seal = normModifier(card.modifier?.seal);
  const enh = normModifier(card.modifier?.enhancement);
  const ed = normModifier(card.modifier?.edition);
  if (seal === 'BLUE') s += 100;
  else if (seal === 'PURPLE') s += 80;
  else if (seal === 'RED') s += 75;
  else if (seal === 'GOLD') s += 55;
  if (enh === 'STEEL') s += 50;
  else if (enh === 'GLASS') s += 45;
  else if (enh === 'GOLD') s += 30;
  else if (enh === 'LUCKY' || enh === 'MULT' || enh === 'BONUS') s += 20;
  if (ed === 'POLYCHROME') s += 60;
  else if (ed === 'HOLO' || ed === 'HOLOGRAPHIC') s += 35;
  else if (ed === 'FOIL') s += 20;
  return s;
}

/** Proactively use held hand-targeted Tarots during SELECTING_HAND so they do not sit stuck
 * in inventory for 10+ rounds (BUG-02). Strictly H1-clean, never overwrites stronger enhancements. */
export function planInRoundDeckTarotUse(visible, handDecision = null) {
  if (visible?.state !== 'SELECTING_HAND') return null;
  const cons = visible.consumables?.cards ?? [];
  const handCards = visible.hand?.cards ?? [];
  if (!cons.length || !handCards.length) return null;

  const activeJokerKeys = new Set((visible.jokers?.cards ?? [])
    .filter(j => !isHidden(j) && !isDebuffed(j))
    .map(j => j.key));
  const consCount = Math.max(visible.consumables?.count ?? 0, cons.length);
  const consLimit = visible.consumables?.limit ?? 2;
  const isTrayFull = consCount >= consLimit;
  const wantsEnhancements = activeJokerKeys.has('j_vampire') || activeJokerKeys.has('j_drivers_license');

  const playedSet = new Set(
    handDecision?.method === 'play' && Array.isArray(handDecision.params?.cards)
      ? handDecision.params.cards
      : [],
  );
  const scoringIndices = [...new Set(
    (handDecision?.best?.scoring ?? [])
      .map(id => {
        const m = /^visible-(\d+)$/.exec(String(id));
        return m ? Number(m[1]) : -1;
      })
      .filter(i => i >= 0 && i < handCards.length && playedSet.has(i) && !isHidden(handCards[i]) && !isDebuffed(handCards[i])),
  )];
  const heldPlain = handCards
    .map((card, i) => ({ i, card, rank: RANK_SCORE[card?.value?.rank] ?? 0 }))
    .filter(({ i, card }) => !playedSet.has(i) && isPlainVisibleHandCard(card));
  const allPlain = handCards
    .map((card, i) => ({ i, card, rank: RANK_SCORE[card?.value?.rank] ?? 0 }))
    .filter(({ card }) => isPlainVisibleHandCard(card));

  const findTarot = key => cons.findIndex(c => c && c.set === 'TAROT' && c.key === key);
  const forcedIndices = getForcedHandIndices(visible);

  // 1. The Devil (Gold card = +$3/round when held): always valuable to apply immediately to a low plain held card.
  const devilIdx = findTarot('c_devil');
  if (devilIdx >= 0) {
    const pool = heldPlain.length ? heldPlain : allPlain;
    if (pool.length) {
      const sortedPool = [...pool].sort((a, b) => (a.rank - b.rank) || (a.i - b.i)).map(x => x.i);
      const targets = selectWithForced(sortedPool, forcedIndices, { minCards: 1, maxCards: 1 });
      if (targets) {
        return {
          method: 'use',
          params: { consumable: devilIdx, cards: targets },
          reason: `Uso proactivo de The Devil (Gold +$3) sobre carta [${targets[0]}] para evitar atasco.`,
        };
      }
    }
  }

  // 2. The Hanged Man: destroy up to 2 low-rank plain non-played cards (protecting faces/2s when synergized).
  const hangedIdx = findTarot('c_hanged_man');
  if (hangedIdx >= 0 && heldPlain.length >= 2) {
    const deckCount = (visible.cards?.count ?? visible.cards?.cards?.length ?? 40) + handCards.length;
    if (deckCount >= 22) {
      const protectFaces = activeJokerKeys.has('j_photograph') || activeJokerKeys.has('j_triboulet')
        || activeJokerKeys.has('j_baron') || activeJokerKeys.has('j_sock_and_buskin')
        || activeJokerKeys.has('j_smiley') || activeJokerKeys.has('j_scary_face') || activeJokerKeys.has('j_business');
      const protectTwos = activeJokerKeys.has('j_wee') || activeJokerKeys.has('j_hack');
      const eligibleHeldIndices = heldPlain
        .filter(({ card }) => {
          const r = card?.value?.rank;
          if (protectFaces && ['J', 'Q', 'K'].includes(r)) return false;
          if (protectTwos && r === '2') return false;
          return true;
        })
        .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
        .map(x => x.i);
      const candidates = selectWithForced(eligibleHeldIndices, forcedIndices, { minCards: 2, maxCards: 2 });
      if (candidates) {
        return {
          method: 'use',
          params: { consumable: hangedIdx, cards: candidates },
          reason: `Uso proactivo de The Hanged Man sobre cartas planas bajas [${candidates.join(',')}].`,
        };
      }
    }
  }

  // 3. Death: convert left plain low card into right high-value enhanced/sealed card (respecting Balatro left->right order).
  const deathIdx = findTarot('c_death');
  if (deathIdx >= 0 && handCards.length >= 2 && forcedIndices.length <= 2) {
    let bestPair = null;
    let bestGain = 40;
    for (let i = 0; i < handCards.length; i++) {
      if (!isPlainVisibleHandCard(handCards[i])) continue;
      for (let j = i + 1; j < handCards.length; j++) {
        if (forcedIndices.length > 0 && !forcedIndices.every(fi => fi === i || fi === j)) continue;
        const right = handCards[j];
        if (isHidden(right) || isDebuffed(right)) continue;
        const gain = modScoreForHandCard(right);
        if (gain > bestGain) {
          bestGain = gain;
          bestPair = [i, j];
        }
      }
    }
    if (bestPair) {
      return {
        method: 'use',
        params: { consumable: deathIdx, cards: bestPair },
        reason: `Uso proactivo de Death duplicando carta valiosa [${bestPair[1]}] sobre [${bestPair[0]}].`,
      };
    }
  }

  // 4. Proactive deck enhancements (Empress, Hierophant, Magician, Chariot, Justice) when tray is full or Vampire/Driver's License/synergy active.
  const enhanceSpecs = [
    { key: 'c_chariot', kind: 'held', active: isTrayFull || wantsEnhancements || activeJokerKeys.has('j_steel_joker') || activeJokerKeys.has('j_mime') || activeJokerKeys.has('j_baron'), maxCards: 1, label: 'The Chariot (Steel)' },
    { key: 'c_empress', kind: 'played', active: isTrayFull || wantsEnhancements, maxCards: 2, label: 'The Empress (+4 Mult)' },
    { key: 'c_heirophant', kind: 'played', active: isTrayFull || wantsEnhancements, maxCards: 2, label: 'The Hierophant (+30 Chips)' },
    { key: 'c_hierophant', kind: 'played', active: isTrayFull || wantsEnhancements, maxCards: 2, label: 'The Hierophant (+30 Chips)' },
    { key: 'c_magician', kind: 'played', active: isTrayFull || wantsEnhancements || activeJokerKeys.has('j_lucky_cat'), maxCards: 2, label: 'The Magician (Lucky)' },
    { key: 'c_justice', kind: 'played', active: (isTrayFull && (visible.ante_num ?? 1) >= 4) || wantsEnhancements || activeJokerKeys.has('j_glass'), maxCards: 1, label: 'Justice (Glass)' },
  ];
  for (const spec of enhanceSpecs) {
    if (!spec.active) continue;
    const idx = findTarot(spec.key);
    if (idx < 0) continue;
    if (spec.kind === 'held') {
      const pool = heldPlain.length ? heldPlain : allPlain;
      if (!pool.length) continue;
      const sortedPool = [...pool].sort((a, b) => (a.rank - b.rank) || (a.i - b.i)).map(x => x.i);
      const targets = selectWithForced(sortedPool, forcedIndices, { minCards: 1, maxCards: 1 });
      if (!targets) continue;
      return {
        method: 'use',
        params: { consumable: idx, cards: targets },
        reason: `Uso proactivo de ${spec.label} sobre carta [${targets[0]}] (libera bandeja/escala mazo).`,
      };
    }
    const scoringPlainSorted = scoringIndices
      .map(i => ({ i, card: handCards[i], rank: RANK_SCORE[handCards[i]?.value?.rank] ?? 0 }))
      .filter(({ card }) => isPlainVisibleHandCard(card))
      .sort((a, b) => (b.rank - a.rank) || (a.i - b.i))
      .map(x => x.i);
    const allPlainSorted = [...allPlain]
      .sort((a, b) => (b.rank - a.rank) || (a.i - b.i))
      .map(x => x.i);
    if (!scoringPlainSorted.length && !allPlainSorted.length) continue;
    const targets = forcedIndices.length === 0
      ? selectWithForced(scoringPlainSorted.length ? scoringPlainSorted : allPlainSorted, forcedIndices, { minCards: 1, maxCards: spec.maxCards })
      : selectWithForced([...scoringPlainSorted, ...allPlainSorted], forcedIndices, {
          minCards: 1,
          maxCards: spec.maxCards,
          allowedSet: new Set(allPlainSorted),
        });
    if (!targets) continue;
    return {
      method: 'use',
      params: { consumable: idx, cards: targets },
      reason: `Uso proactivo de ${spec.label} sobre [${targets.join(',')}] (libera bandeja/escala mazo).`,
    };
  }

  // 5. Strength: when tray is full, upgrade up to 2 plain cards (avoiding K->A with Baron and 2->3 with Wee).
  const strengthIdx = findTarot('c_strength');
  if (strengthIdx >= 0 && isTrayFull && allPlain.length >= 1) {
    const avoidKing = activeJokerKeys.has('j_baron');
    const avoidTwo = activeJokerKeys.has('j_wee');
    const eligibleIndices = (heldPlain.length ? heldPlain : allPlain)
      .filter(({ card }) => {
        const r = card?.value?.rank;
        if (r === 'A') return false;
        if (avoidKing && r === 'K') return false;
        if (avoidTwo && r === '2') return false;
        return true;
      })
      .sort((a, b) => (b.rank - a.rank) || (a.i - b.i))
      .map(x => x.i);
    const pool = selectWithForced(eligibleIndices, forcedIndices, { minCards: 1, maxCards: 2 });
    if (pool) {
      return {
        method: 'use',
        params: { consumable: strengthIdx, cards: pool },
        reason: `Uso proactivo de Strength sobre [${pool.join(',')}] para desatascar bandeja.`,
      };
    }
  }

  // 6. Suit-changing tarots (World/Sun/Moon/Star): use when matching active suit synergy (or tray full + Flush build).
  for (const [key, suit] of Object.entries(SUIT_TAROT_TO_SUIT)) {
    const idx = findTarot(key);
    if (idx < 0) continue;
    const jokersForSuit = SUIT_TAROT_JOKERS[suit];
    const hasSuitMatch = [...activeJokerKeys].some(k => jokersForSuit.has(k));
    if (!hasSuitMatch && !(isTrayFull && hasVisibleSuitOrFlushSynergy(visible))) continue;
    const eligibleIndices = allPlain
      .filter(({ card }) => card?.value?.suit !== suit)
      .sort((a, b) => (b.rank - a.rank) || (a.i - b.i))
      .map(x => x.i);
    const targets = selectWithForced(eligibleIndices, forcedIndices, { minCards: 1, maxCards: 3 });
    if (targets) {
      return {
        method: 'use',
        params: { consumable: idx, cards: targets },
        reason: `Uso de ${key} alineado con sinergia de palo (${suit}) sobre [${targets.join(',')}].`,
      };
    }
  }

  return null;
}

/** Sell low-value stuck consumables in SHOP (e.g. expendable suit tarots without suit/flush synergy,
 * or Tower without Stone Joker when holding Campfire) to free slots and feed Campfire (+0.25x). */
export function planShopConsumableCleanup(visible, options = {}) {
  if (visible?.state !== 'SHOP') return null;
  if (options.bridgeSupportsConsumableSell !== true) return null;
  const cons = visible.consumables?.cards ?? [];
  if (!cons.length) return null;
  const jokers = visible.jokers?.cards ?? [];
  const hasPerkeo = jokers.some(j => !isHidden(j) && !isDebuffed(j) && j?.key === 'j_perkeo');
  if (hasPerkeo) return null;

  const hasCampfire = jokers.some(j => !isHidden(j) && !isDebuffed(j) && j?.key === 'j_campfire');
  const hasStoneJoker = jokers.some(j => !isHidden(j) && !isDebuffed(j) && j?.key === 'j_stone');
  const hasSuitBuild = hasVisibleSuitOrFlushSynergy(visible);
  const consCount = Math.max(visible.consumables?.count ?? 0, cons.length);
  const consLimit = visible.consumables?.limit ?? 2;
  const isTrayFull = consCount >= consLimit;

  if (!hasCampfire && !isTrayFull) return null;

  for (let i = 0; i < cons.length; i++) {
    const c = cons[i];
    if (!c || isHidden(c) || PROTECTED_CONSUMABLE_KEYS.has(c.key) || GENERATOR_CONSUMABLE_KEYS.has(c.key)) continue;
    if (EXPENDABLE_SUIT_TAROT_KEYS.has(c.key) && !hasSuitBuild) {
      return {
        method: 'sell',
        params: { consumable: i },
        reason: hasCampfire
          ? `Vende tarot de palo sin sinergia (${c.label || c.key}) para escalar Campfire (+0,25x) y liberar bandeja.`
          : `Vende tarot de palo atascado sin sinergia (${c.label || c.key}) para liberar bandeja llena.`,
      };
    }
    if (hasCampfire && c.key === 'c_tower' && !hasStoneJoker) {
      return {
        method: 'sell',
        params: { consumable: i },
        reason: `Vende ${c.label || c.key} sin Stone Joker para escalar Campfire (+0,25x) y liberar bandeja.`,
      };
    }
  }
  return null;
}

/** High-value consumables that must NEVER be auto-sold to free a tray slot. */
export const PROTECTED_CONSUMABLE_KEYS = new Set([
  'c_fool',
  'c_hermit',
  'c_temperance',
  'c_death',
  'c_hanged_man',
  'c_soul',
  'c_immolate',
  'c_cryptid',
  'c_deja_vu',
  'c_trance',
  'c_black_hole',
  'c_ectoplasm',
  'c_wraith',
]);

/** Generator consumables that create items and cannot free a full tray by use. */
export const GENERATOR_CONSUMABLE_KEYS = new Set([
  'c_high_priestess',
  'c_emperor',
  'c_judgement',
]);

/** Conservative protection: The Tower is never auto-sold unless bridge support AND net benefit are explicitly certified. */
export const CONSERVATIVE_PROTECTED_CONSUMABLE_KEYS = new Set([
  'c_tower',
]);

/** Consumables whose value depends on uncertain future hand/deck targets (protected by default). */
export const UNCERTAIN_TARGET_CONSUMABLE_KEYS = new Set([
  'c_justice',
  'c_chariot',
  'c_empress',
  'c_heirophant',
  'c_hierophant',
  'c_magician',
  'c_strength',
  'c_devil',
  'c_wheel_of_fortune',
  'c_familiar',
  'c_grim',
  'c_incantation',
  'c_talisman',
  'c_aura',
  'c_sigil',
  'c_ouija',
  'c_medium',
  'c_hex',
  'c_ankh',
]);

/** Suit-changer Tarots that may be sold ONLY with certified bridge support, proven target net benefit, and no flush/suit build. */
export const EXPENDABLE_SUIT_TAROT_KEYS = new Set([
  'c_lovers',
  'c_world',
  'c_moon',
  'c_sun',
  'c_star',
]);

const SUIT_SYNERGY_JOKERS = new Set([
  'j_greedy_joker', 'j_lusty_joker', 'j_wrathful_joker', 'j_gluttenous_joker', 'j_gluttonous_joker',
  'j_bloodstone', 'j_arrowhead', 'j_onyx_agate', 'j_rough_gem', 'j_tribe', 'j_ancient', 'j_smeared',
  'j_droll', 'j_crafty', 'j_blackboard', 'j_flower_pot', 'j_seeing_double',
]);

function hasVisibleSuitOrFlushSynergy(visible) {
  const jokers = visible?.jokers?.cards ?? [];
  if (jokers.some(j => !isHidden(j) && !isDebuffed(j) && SUIT_SYNERGY_JOKERS.has(j?.key))) {
    return true;
  }
  const hands = visible?.hands ?? {};
  const flush = hands.Flush;
  const flushLevel = flush?.level ?? 1;
  const flushPlayed = flush?.played ?? 0;
  let maxLevel = 1;
  let maxPlayed = 0;
  for (const h of Object.values(hands)) {
    if ((h?.level ?? 1) > maxLevel) maxLevel = h.level;
    if ((h?.played ?? 0) > maxPlayed) maxPlayed = h.played;
  }
  if (flushPlayed >= 4 && flushPlayed * 3 >= maxPlayed) return true;
  if (flushLevel >= 2 && flushPlayed >= 2 && flushLevel >= maxLevel) return true;
  return false;
}

function evaluateTargetConsumableNetBenefit(visible, targetOffer, options = {}) {
  if (options.demonstratedNetBenefit === false) {
    return { proven: false, reason: 'target_net_benefit_unproven' };
  }
  if (options.demonstratedNetBenefit === true) {
    return { proven: true, reason: 'caller_verified_net_benefit' };
  }
  if (!targetOffer || isHidden(targetOffer)) {
    return { proven: false, reason: 'target_offer_unknown' };
  }
  const buyPrice = Number(targetOffer.cost?.buy);
  if (!Number.isFinite(buyPrice)) {
    return { proven: false, reason: 'target_price_unknown' };
  }
  const key = String(targetOffer.key ?? '');
  const set = String(targetOffer.set ?? '');
  if (buyPrice === 0 && (set === 'PLANET' || key === 'c_hermit' || key === 'c_temperance')) {
    return { proven: true, reason: 'free_target_consumable' };
  }
  if (key === 'c_hermit') {
    const money = Number(visible?.money);
    if (Number.isFinite(money) && money >= 10 && Math.min(20, money - buyPrice) - buyPrice >= 6) {
      return { proven: true, reason: 'hermit_net_cash_gain' };
    }
    return { proven: false, reason: 'target_net_benefit_unproven' };
  }
  if (key === 'c_temperance') {
    const jokers = visible?.jokers?.cards ?? [];
    if (jokers.length > 0 && jokers.every(j => !isHidden(j) && Number.isFinite(j?.cost?.sell))) {
      const sellSum = Math.min(50, jokers.reduce((s, j) => s + Number(j.cost.sell), 0));
      if (sellSum - buyPrice >= 6) {
        return { proven: true, reason: 'temperance_net_cash_gain' };
      }
    }
    return { proven: false, reason: 'target_net_benefit_unproven' };
  }
  if (set === 'PLANET') {
    const hasConstellation = (visible?.jokers?.cards ?? []).some(j => !isHidden(j) && !isDebuffed(j) && j?.key === 'j_constellation');
    if (hasConstellation) return { proven: true, reason: 'constellation_planet_scaling' };
    if (Number.isFinite(options.targetMarginOverHold) && options.targetMarginOverHold >= 0.35) {
      return { proven: true, reason: 'planet_verified_margin' };
    }
  }
  return { proven: false, reason: 'target_net_benefit_unproven' };
}

function classifyConsumableForReleaseSale(card, visible, options = {}) {
  if (!card || isHidden(card) || typeof card.key !== 'string' || !card.key) {
    return { sellable: false, reason: 'hidden_or_unknown_consumable' };
  }
  const sellValue = Number(card.cost?.sell);
  if (!Number.isFinite(sellValue) || sellValue < 0) {
    return { sellable: false, reason: 'unknown_sell_value' };
  }
  if (PROTECTED_CONSUMABLE_KEYS.has(card.key)) {
    return { sellable: false, reason: 'protected_consumable' };
  }
  if (GENERATOR_CONSUMABLE_KEYS.has(card.key)) {
    return { sellable: false, reason: 'generator_without_slot' };
  }
  if (CONSERVATIVE_PROTECTED_CONSUMABLE_KEYS.has(card.key)) {
    if (options.allowConservativeTowerSale === true) {
      return { sellable: true, priority: 2, sellValue, reason: 'certified_tower_sale' };
    }
    return { sellable: false, reason: 'conservative_tower_protected' };
  }
  if (UNCERTAIN_TARGET_CONSUMABLE_KEYS.has(card.key)) {
    return { sellable: false, reason: 'uncertain_target_consumable' };
  }
  if (EXPENDABLE_SUIT_TAROT_KEYS.has(card.key)) {
    if (hasVisibleSuitOrFlushSynergy(visible)) {
      return { sellable: false, reason: 'suit_synergy_protected' };
    }
    return { sellable: true, priority: 1, sellValue, reason: 'expendable_suit_tarot' };
  }
  return { sellable: false, reason: 'unclassified_consumable_protected' };
}

/** Evaluate whether a full consumable tray can be legally and safely released in SHOP to buy a recommended consumable.
 * 1. Reuses `planSafeConsumableUse` first (zero-risk slot-freeing use).
 * 2. Only considers selling a single observable consumable if `bridgeSupportsConsumableSell === true`,
 *    target net benefit is clearly proven, and the held consumable is NOT protected.
 * 3. Conservatively refuses destructive sales (never auto-sells Fool, Hermit, Temperance, Death, Hanged Man,
 *    hidden cards, full-tray generators, uncertain-target tarots, or Tower without explicit proof),
 *    returning an explicit impossibility code so sweeps never misclassify tray locks as strategic rejections. */
export function planTrayRelease(visible, targetOffer = null, options = {}) {
  const started = performance.now();
  const done = payload => ({ ...payload, evaluatedMs: Number((performance.now() - started).toFixed(3)) });

  const cons = visible?.consumables?.cards ?? [];
  const consCount = Math.max(visible?.consumables?.count ?? 0, cons.length);
  const consLimit = visible?.consumables?.limit ?? 2;
  if (consCount < consLimit) {
    return done({
      status: 'tray_has_room',
      kind: 'none',
      action: null,
      releaseReason: 'tray_has_room',
      detail: `La bandeja ya tiene hueco disponible (${consCount}/${consLimit}).`,
    });
  }
  if (visible?.state && visible.state !== 'SHOP') {
    return done({
      status: 'impossible',
      kind: 'none',
      action: null,
      releaseReason: 'not_in_shop',
      detail: `La liberación de bandeja solo aplica en SHOP (estado=${visible.state}).`,
    });
  }

  // Step 1: Reuse existing risk-free consumable use planner when it actually frees a tray slot.
  const safeUse = planSafeConsumableUse(visible?.state ? visible : { ...visible, state: 'SHOP' });
  if (safeUse) {
    const usedCard = cons[safeUse.params?.consumable];
    if (usedCard && !GENERATOR_CONSUMABLE_KEYS.has(usedCard.key)) {
      return done({
        status: 'release',
        kind: 'safe_use',
        action: safeUse,
        consumedKey: usedCard.key ?? null,
        consumedId: usedCard.id ?? null,
        releaseReason: 'safe_consumable_use',
        detail: safeUse.reason,
      });
    }
  }

  // Step 2: Observable single-item sale requires certified bridge support.
  if (options.bridgeSupportsConsumableSell !== true) {
    return done({
      status: 'impossible',
      kind: 'none',
      action: null,
      releaseReason: 'bridge_consumable_sell_uncertified',
      detail: 'Sin uso seguro automático y el puente no tiene acción de venta de consumible certificada.',
    });
  }

  // Step 3: Target purchase must demonstrate clear net benefit.
  const benefit = evaluateTargetConsumableNetBenefit(visible, targetOffer, options);
  if (!benefit.proven) {
    return done({
      status: 'impossible',
      kind: 'none',
      action: null,
      releaseReason: benefit.reason,
      detail: 'La compra objetivo no demuestra beneficio neto claro; se evita una venta destructiva.',
    });
  }

  // Step 4: Find an unprotected, observable consumable eligible for sale.
  const evaluations = cons.map((card, idx) => ({
    idx,
    card,
    eval: classifyConsumableForReleaseSale(card, visible, options),
  }));
  const sellable = evaluations
    .filter(x => x.eval.sellable)
    .sort((a, b) => (a.eval.priority - b.eval.priority) || (a.eval.sellValue - b.eval.sellValue) || (a.idx - b.idx));

  if (!sellable.length) {
    return done({
      status: 'impossible',
      kind: 'none',
      action: null,
      releaseReason: 'all_consumables_protected',
      protectedReasons: evaluations.map(x => ({ key: x.card?.key ?? null, reason: x.eval.reason })),
      detail: 'Todos los consumibles retenidos están protegidos o tienen objetivos inciertos; se registra imposibilidad verificada.',
    });
  }

  const pick = sellable[0];
  return done({
    status: 'release',
    kind: 'certified_sell',
    action: {
      method: 'sell',
      params: { consumable: pick.idx },
      reason: `Liberación certificada de bandeja: vender ${pick.card.label || pick.card.key} ($${pick.eval.sellValue}) para comprar ${targetOffer?.label || targetOffer?.key || 'consumible objetivo'}.`,
    },
    soldKey: pick.card.key,
    soldId: pick.card.id ?? null,
    releaseReason: pick.eval.reason,
    benefitReason: benefit.reason,
    detail: `Venta individual certificada de ${pick.card.key} (${pick.eval.reason}, beneficio=${benefit.reason}).`,
  });
}

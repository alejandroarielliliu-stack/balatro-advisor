/** Deterministic, H1-strict consumable planner for Tier-0 live-policy sweeps.
 * Never inspects hidden cards/jokers and never auto-uses The Fool (`c_fool`). */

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

/** Plan a single risk-free non-targeted consumable use in SHOP or SELECTING_HAND.
 * Includes Planets, Hermit, Temperance, plus Wheel of Fortune (if a visible editionless joker exists),
 * Judgement (if a joker slot is free), and High Priestess / Emperor (if a consumable slot is free).
 * Explicitly excludes The Fool (`c_fool`). */
export function planSafeConsumableUse(visible) {
  if (!['SHOP', 'SELECTING_HAND'].includes(visible?.state)) return null;
  const cons = visible.consumables?.cards ?? [];
  if (!cons.length) return null;

  const jokers = visible.jokers?.cards ?? [];
  const jokerCount = Math.max(visible.jokers?.count ?? 0, jokers.length);
  const jokerLimit = visible.jokers?.limit ?? 5;
  const consCount = Math.max(visible.consumables?.count ?? 0, cons.length);
  const consLimit = visible.consumables?.limit ?? 2;

  // 1. Owned Planets, Hermit, Temperance (always legal and immediately valuable).
  for (let i = 0; i < cons.length; i++) {
    const c = cons[i];
    if (!c || c.key === 'c_fool') continue;
    if (c.set === 'PLANET' || (c.set === 'TAROT' && (c.key === 'c_hermit' || c.key === 'c_temperance'))) {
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
      if (jokerCount < jokerLimit) {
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
  if (need <= 0 || bestScore >= need) return null;

  const handsLeft = Math.max(1, visible.round?.hands_left ?? 1);
  const pace = need / handsLeft;
  const boss = activeBossName(visible);
  const pressured = bestScore < pace || boss === 'The Needle' || handsLeft <= 2;
  if (!pressured) return null;

  const playedIndices = Array.isArray(handDecision.params?.cards) ? handDecision.params.cards : [];
  const playedSet = new Set(playedIndices);
  const activeJokerKeys = new Set((visible.jokers?.cards ?? [])
    .filter(j => !isHidden(j) && !isDebuffed(j))
    .map(j => j.key));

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

  // Helper to select scoring targets for a played-card enhancement Tarot.
  const pickPlayedTarot = spec => {
    const consIdx = findConsIndex(spec.key);
    if (consIdx < 0 || !scoringIndices.length) return null;
    const eligible = scoringIndices
      .map(i => ({ i, card: handCards[i], enh: normModifier(handCards[i].modifier?.enhancement) }))
      .filter(({ enh }) => !NEVER_OVERWRITE_PLAYED.has(enh) && (PLAYED_ENH_STRENGTH[enh] ?? 4) < spec.strength)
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
      .slice(0, spec.maxCards)
      .map(x => x.i)
      .sort((a, b) => a - b);

    if (!eligible.length) return null;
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
    const eligible = heldIndices
      .map(i => ({ i, card: handCards[i], enh: normModifier(handCards[i].modifier?.enhancement) }))
      .filter(({ enh }) => !NEVER_OVERWRITE_HELD_STEEL.has(enh))
      .sort((a, b) => {
        const pa = heldSteelPriority(a.card, activeJokerKeys);
        const pb = heldSteelPriority(b.card, activeJokerKeys);
        return (pa.enhStrength - pb.enhStrength)
          || (pb.keepBonus - pa.keepBonus)
          || (pa.rank - pb.rank)
          || (a.i - b.i);
      });

    if (!eligible.length) return null;
    const target = eligible[0].i;
    return {
      method: 'use',
      params: { consumable: consIdx, cards: [target] },
      reason: `Uso en ciega de The Chariot (Steel) sobre carta retenida [${target}] (bajo ritmo/presión).`,
    };
  };

  // Priority: multiplicative first (Justice x2, Chariot x1.5), then flat scoring (Empress, Hierophant, Magician).
  return pickPlayedTarot(SCORING_PLAYED_TAROTS[0])
    ?? pickChariot()
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[1])
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[2])
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[3])
    ?? pickPlayedTarot(SCORING_PLAYED_TAROTS[4]);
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
  const flush = visible?.hands?.Flush;
  if ((flush?.level ?? 1) >= 2 || (flush?.played ?? 0) >= 4) return true;
  const jokers = visible?.jokers?.cards ?? [];
  return jokers.some(j => !isHidden(j) && SUIT_SYNERGY_JOKERS.has(j?.key));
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

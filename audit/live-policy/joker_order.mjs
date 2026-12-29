/** Deterministic, H1-strict Joker ordering planner shared by all live-play policies (1.9 and 2.1).
 * Never inspects hidden jokers (Amber Acorn safe), never sacrifices core jokers to Ceremonial Dagger,
 * and optimizes left-to-right +Mult -> Polychrome +Mult -> xMult, Baseball Card Uncommons, and Blueprint/Brainstorm. */
import { ALL_JOKER_FACTS } from '../../dist/src/catalog/all-joker-facts.js';

const BY_ART_ID = new Map(Object.values(ALL_JOKER_FACTS).map(fact => [fact.artId, fact]));
// BalatroBot key aliases that differ from catalog artId.
const KEY_ALIASES = {
  j_seltzer: 'j_selzer',
  j_ring_master: 'j_ring_master',
  j_gluttonous_joker: 'j_gluttenous_joker',
  j_spare_trousers: 'j_trousers',
  j_caino: 'j_canio',
};

function factFor(joker) {
  const key = KEY_ALIASES[joker?.key] ?? joker?.key;
  return BY_ART_ID.get(key) ?? null;
}

function isHidden(joker) {
  return !joker || !joker.key || Boolean(joker.state?.hidden)
    || (Array.isArray(joker.state) && joker.state.includes('HIDDEN'));
}

function isDebuffed(joker) {
  if (!joker) return true;
  if (joker.state?.debuff || (Array.isArray(joker.state) && joker.state.includes('DEBUFF'))) return true;
  return /All abilities are disabled/i.test(String(joker.value?.effect ?? ''));
}

function editionOf(joker) {
  const ed = String(joker?.modifier?.edition ?? 'base').toLowerCase();
  return ed === 'holo' ? 'holographic' : ed;
}

function parseTooltipCurrent(joker) {
  const eff = String(joker?.value?.effect ?? '');
  if (!eff || /All abilities are disabled/i.test(eff)) return { chips: 0, mult: 0, xmult: 1 };
  const curX = /Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff);
  if (curX) return { chips: 0, mult: 0, xmult: Number(curX[1]) };
  const curChips = /Currently\s+\+(\d+)\s+Chips/i.exec(eff);
  if (curChips) return { chips: Number(curChips[1]), mult: 0, xmult: 1 };
  const curMult = /Currently\s+\+(\d+)\s+Mult/i.exec(eff);
  if (curMult) return { chips: 0, mult: Number(curMult[1]), xmult: 1 };
  const curBare = /Currently\s+\+(\d+)\b/i.exec(eff);
  if (curBare) {
    if (/\bChips\b/i.test(eff) && !/\bMult\b/i.test(eff)) return { chips: Number(curBare[1]), mult: 0, xmult: 1 };
    return { chips: 0, mult: Number(curBare[1]), xmult: 1 };
  }
  const leadX = /^X(\d+(?:\.\d+)?)\s+Mult\b/i.exec(eff);
  if (leadX) return { chips: 0, mult: 0, xmult: Number(leadX[1]) };
  const leadMult = /^\+(\d+)\s+Mult\b/i.exec(eff);
  if (leadMult) return { chips: 0, mult: Number(leadMult[1]), xmult: 1 };
  const leadChips = /^\+(\d+)\s+Chips\b/i.exec(eff);
  if (leadChips) return { chips: Number(leadChips[1]), mult: 0, xmult: 1 };
  return { chips: 0, mult: 0, xmult: 1 };
}

const SLOT_XMULT_KEYS = new Set([
  'j_cavendish', 'j_stencil', 'j_card_sharp', 'j_blackboard', 'j_ramen', 'j_acrobat',
  'j_duo', 'j_trio', 'j_family', 'j_order', 'j_tribe', 'j_throwback', 'j_constellation',
  'j_steel_joker', 'j_drivers_license', 'j_hologram', 'j_vampire', 'j_campfire', 'j_obelisk',
  'j_lucky_cat', 'j_glass', 'j_hit_the_road', 'j_canio', 'j_yorick', 'j_flower_pot',
  'j_seeing_double', 'j_madness', 'j_loyalty_card',
]);

const SLOT_PLUS_MULT_KEYS = new Set([
  'j_joker', 'j_half', 'j_abstract', 'j_gros_michel', 'j_popcorn', 'j_mystic_summit',
  'j_misprint', 'j_jolly', 'j_mad', 'j_zany', 'j_crazy', 'j_droll', 'j_supernova',
  'j_fortune_teller', 'j_green_joker', 'j_ride_the_bus', 'j_red_card', 'j_trousers',
  'j_flash', 'j_bootstraps', 'j_swashbuckler', 'j_erosion',
]);

const CARD_TRIGGER_PLUS_MULT_KEYS = new Set([
  'j_even_steven', 'j_fibonacci', 'j_smiley', 'j_scholar', 'j_walkie_talkie',
  'j_greedy_joker', 'j_lusty_joker', 'j_wrathful_joker', 'j_gluttenous_joker', 'j_gluttonous_joker',
  'j_onyx_agate', 'j_shoot_the_moon', 'j_raised_fist',
]);

const CARD_TRIGGER_XMULT_KEYS = new Set([
  'j_photograph', 'j_triboulet', 'j_baron', 'j_bloodstone', 'j_ancient', 'j_idol',
]);

const RETRIGGER_KEYS = new Set([
  'j_hanging_chad', 'j_sock_and_buskin', 'j_hack', 'j_mime', 'j_dusk', 'j_selzer', 'j_seltzer',
]);

function baseBucket(joker, { protectDagger, hasBaseball }) {
  const key = KEY_ALIASES[joker.key] ?? joker.key;
  if (key === 'j_ceremonial' && protectDagger) return 99;
  if (isDebuffed(joker)) return 0;

  const ed = editionOf(joker);
  const cur = parseTooltipCurrent(joker);
  // Baseball Card fires x1.5 in the closing joker-slot phase immediately after each Uncommon joker.
  const rarity = factFor(joker)?.rarity ?? 1;
  const hasPhase3XMult = ed === 'polychrome' || (hasBaseball && rarity === 2);

  const isCardXMult = CARD_TRIGGER_XMULT_KEYS.has(key);
  const isCardPlusMult = CARD_TRIGGER_PLUS_MULT_KEYS.has(key);
  const isSlotXMult = !isCardXMult && (SLOT_XMULT_KEYS.has(key) || cur.xmult > 1.01);
  const isSlotPlusMult = !isCardPlusMult && !isCardXMult && (
    SLOT_PLUS_MULT_KEYS.has(key)
    || (key === 'j_ceremonial' && !protectDagger)
    || (!isSlotXMult && cur.mult > 0)
  );

  // Buckets 0..4 simultaneously satisfy:
  // - Card-trigger phase (on-scored & on-held): +Mult (1 / 2 / 2.4) strictly LEFT of xMult (2.6 / 3.5 / 4).
  // - Joker-slot closing phase: pure +Mult/Holo (2) -> card-+Mult Poly/Baseball (2.4) -> card-xMult base/Holo (2.6) -> slot-+Mult Poly/Baseball (3) -> slot-xMult Holo (3.5) -> pure xMult/Poly/Baseball (4).
  if (isSlotXMult) return ed === 'holographic' ? 3.5 : 4;
  if (isCardXMult) return hasPhase3XMult ? (ed === 'holographic' ? 3.5 : 4) : 2.6;
  if (isSlotPlusMult) return hasPhase3XMult ? 3 : 2;
  if (isCardPlusMult) {
    if (hasPhase3XMult) return 2.4;
    if (ed === 'holographic') return 2;
    return 1;
  }
  if (hasPhase3XMult) return 4;
  if (ed === 'holographic') return 2;
  return 0;
}

function estimateCopyValue(joker, visible, activeKeys, loyaltyRemainingOverride = null) {
  if (isDebuffed(joker)) return -1;
  const fact = factFor(joker);
  if (!fact || !fact.blueprint) return -1;

  const key = joker.key;
  const cur = parseTooltipCurrent(joker);
  const round = visible.round ?? {};

  // Active xMult jokers (highest priority for Blueprint / Brainstorm).
  if (SLOT_XMULT_KEYS.has(key)) {
    let x = cur.xmult > 1 ? cur.xmult : 1;
    if (key === 'j_cavendish') x = 3;
    else if (key === 'j_card_sharp') x = 2.6;
    else if (key === 'j_blackboard') x = 2.5;
    else if (key === 'j_acrobat') x = round.hands_left === 1 ? 3 : 1.1;
    else if (key === 'j_duo' || key === 'j_tribe') x = 2;
    else if (key === 'j_trio' || key === 'j_order' || key === 'j_flower_pot') x = 2.8;
    else if (key === 'j_family') x = 3.2;
    else if (key === 'j_seeing_double') x = 1.9;
    else if (key === 'j_stencil') {
      const count = visible.jokers?.cards?.length ?? 1;
      const limit = visible.jokers?.limit ?? 5;
      const stencils = (visible.jokers?.cards ?? []).filter(j => j.key === 'j_stencil').length;
      x = Math.max(1, limit - count + stencils);
    } else if (key === 'j_drivers_license') {
      const m = /\((\d+)\/16\)/.exec(String(joker.value?.effect ?? ''));
      x = m && Number(m[1]) >= 16 ? 3 : 1;
    } else if (key === 'j_loyalty_card') {
      if (loyaltyRemainingOverride !== null && Number.isSafeInteger(loyaltyRemainingOverride)) {
        x = loyaltyRemainingOverride === 0 ? 4 : 1;
      } else {
        x = /\b0\s+remaining|active/i.test(String(joker.value?.effect ?? '')) ? 4 : 1;
      }
    }
    return x > 1.01 ? 100 + x * 25 : 8;
  }

  if (CARD_TRIGGER_XMULT_KEYS.has(key)) {
    if (key === 'j_photograph') return activeKeys.has('j_hanging_chad') ? 190 : 145;
    if (key === 'j_triboulet') return 185;
    if (key === 'j_baron') return 165;
    if (key === 'j_ancient' || key === 'j_bloodstone') return 150;
    return 135;
  }

  if (RETRIGGER_KEYS.has(key)) {
    const hasCardX = [...CARD_TRIGGER_XMULT_KEYS].some(k => activeKeys.has(k));
    if (key === 'j_hanging_chad' && activeKeys.has('j_photograph')) return 180;
    if (key === 'j_sock_and_buskin' && (activeKeys.has('j_triboulet') || activeKeys.has('j_photograph'))) return 175;
    if (key === 'j_mime' && activeKeys.has('j_baron')) return 175;
    return hasCardX ? 130 : 35;
  }

  // +Mult jokers.
  if (SLOT_PLUS_MULT_KEYS.has(key) || cur.mult > 0) {
    let m = cur.mult;
    if (!m) {
      if (key === 'j_half') m = 20;
      else if (key === 'j_gros_michel') m = 15;
      else if (key === 'j_mystic_summit') m = round.discards_left === 0 ? 15 : 2;
      else if (key === 'j_abstract') m = 3 * (visible.jokers?.cards?.length ?? 1);
      else if (key === 'j_bootstraps') m = 2 * Math.floor(Math.max(0, visible.money ?? 0) / 5);
      else if (key === 'j_supernova') m = 10;
      else if (key === 'j_swashbuckler') m = 10;
      else if (key === 'j_zany' || key === 'j_crazy') m = 12;
      else if (key === 'j_mad' || key === 'j_droll') m = 10;
      else if (key === 'j_jolly') m = 8;
      else if (key === 'j_joker') m = 4;
      else m = 6;
    }
    return 25 + m;
  }

  if (CARD_TRIGGER_PLUS_MULT_KEYS.has(key)) return 32;

  // +Chips jokers.
  if (key === 'j_stuntman') return 22;
  if (cur.chips > 0) return 10 + cur.chips / 20;
  if (key === 'j_banner') return 10 + (30 * (round.discards_left ?? 0)) / 20;
  if (key === 'j_bull') return 10 + (2 * Math.max(0, visible.money ?? 0)) / 20;
  return 5;
}

// Keep unrelated positions stable, including the protected Dagger tail.
function orderMidasBeforeVampire(ordered) {
  const pair = ordered.filter(x => ['j_midas_mask', 'j_vampire'].includes(x.joker.key));
  if (pair.length < 2) return;
  const positions = pair.map(x => ordered.indexOf(x));
  pair.sort((a, b) => Number(a.joker.key === 'j_vampire') - Number(b.joker.key === 'j_vampire'));
  positions.forEach((pos, i) => { ordered[pos] = pair[i]; });
}

/** Compute an optimal 0-based permutation of `visible.jokers.cards` or return `null` if no reorder is needed.
 * Strictly H1-safe: abstains whenever any joker is hidden (e.g. Amber Acorn). */
export function planJokerOrder(visible, { protectDagger = true, loyaltyRemainingOverride = null } = {}) {
  const jokers = visible?.jokers?.cards;
  if (!Array.isArray(jokers) || jokers.length < 2) return null;
  if (jokers.some(isHidden)) return null;

  const activeKeys = new Set(jokers.filter(j => !isDebuffed(j)).map(j => j.key));
  const hasBaseball = activeKeys.has('j_baseball');

  const indexed = jokers.map((joker, index) => ({ joker, index }));
  const blueprints = indexed.filter(x => x.joker.key === 'j_blueprint' && !isDebuffed(x.joker));
  const brainstorms = indexed.filter(x => x.joker.key === 'j_brainstorm' && !isDebuffed(x.joker));
  const debuffedCopiers = indexed.filter(x => (x.joker.key === 'j_blueprint' || x.joker.key === 'j_brainstorm') && isDebuffed(x.joker));
  const regulars = indexed.filter(x => x.joker.key !== 'j_blueprint' && x.joker.key !== 'j_brainstorm');

  // Sort non-copier jokers stably by left-to-right scoring bucket.
  const ordered = [
    ...debuffedCopiers.map(x => ({ ...x, bucket: 0 })),
    ...regulars.map(x => ({ ...x, bucket: baseBucket(x.joker, { protectDagger, hasBaseball }) })),
  ].sort((a, b) => (a.bucket - b.bucket) || (a.index - b.index));

  // Choose the strongest Blueprint/Brainstorm target (never Ceremonial Dagger when protected).
  const eligibleTargets = regulars
    .filter(x => !(protectDagger && x.joker.key === 'j_ceremonial'))
    .map(x => ({ ...x, copyVal: estimateCopyValue(x.joker, visible, activeKeys, loyaltyRemainingOverride) }))
    .filter(x => x.copyVal > 0)
    .sort((a, b) => (b.copyVal - a.copyVal) || (a.index - b.index));

  const bestTarget = eligibleTargets[0] ?? null;

  // If Brainstorm is owned and a valid target exists, move that target to slot 0.
  if (brainstorms.length > 0 && bestTarget) {
    const pos = ordered.findIndex(x => x.index === bestTarget.index);
    if (pos > 0) {
      const [picked] = ordered.splice(pos, 1);
      ordered.unshift(picked);
    }
  }

  // Insert Blueprints immediately to the LEFT of the best target (if any).
  // Note: when Brainstorm is also owned and bestTarget is at index 0, placing Blueprint
  // at index 0 ahead of bestTarget chains Brainstorm -> Blueprint -> bestTarget (3x!).
  // When no eligible target exists and Dagger is protected, avoid placing Blueprint immediately
  // left of Ceremonial Dagger if another non-Dagger joker can separate them.
  if (blueprints.length > 0) {
    if (bestTarget) {
      const targetPos = ordered.findIndex(x => x.index === bestTarget.index);
      ordered.splice(targetPos, 0, ...blueprints.map(x => ({ ...x, bucket: ordered[targetPos].bucket })));
    } else {
      const daggerPos = ordered.findIndex(x => x.bucket >= 99);
      const insertAt = protectDagger && daggerPos > 0 ? 0 : (daggerPos >= 0 ? daggerPos : ordered.length);
      ordered.splice(insertAt, 0, ...blueprints.map(x => ({ ...x, bucket: 4 })));
    }
  }

  // Place Brainstorms after +Mult (bucket 4 when copying xMult) and before Ceremonial Dagger (bucket 99), never at index 0.
  if (brainstorms.length > 0) {
    const targetKey = bestTarget ? (KEY_ALIASES[bestTarget.joker.key] ?? bestTarget.joker.key) : null;
    const targetIsXMult = Boolean(bestTarget && (
      SLOT_XMULT_KEYS.has(targetKey)
      || CARD_TRIGGER_XMULT_KEYS.has(targetKey)
      || parseTooltipCurrent(bestTarget.joker).xmult > 1.01
    ));
    const targetIsCardPlusMult = Boolean(targetKey && CARD_TRIGGER_PLUS_MULT_KEYS.has(targetKey));
    const bsBucket = targetIsXMult ? 4 : (targetIsCardPlusMult ? 1 : 2);
    const minPos = Math.min(ordered.length, bestTarget ? 1 + blueprints.length : 1);
    let insertAt = -1;
    for (let i = minPos; i < ordered.length; i++) {
      if (ordered[i].bucket > bsBucket) { insertAt = i; break; }
    }
    if (insertAt < 0) {
      const daggerPos = ordered.findIndex(x => x.bucket >= 99);
      insertAt = daggerPos >= 0 ? Math.max(minPos, daggerPos) : ordered.length;
    }
    ordered.splice(insertAt, 0, ...brainstorms.map(x => ({ ...x, bucket: bsBucket })));
  }

  orderMidasBeforeVampire(ordered);
  const permutation = ordered.map(x => x.index);
  if (permutation.length !== jokers.length) return null;
  if (permutation.every((oldIdx, newIdx) => oldIdx === newIdx)) return null;

  const summary = ordered.map(x => x.joker.label || x.joker.key).join(' | ');
  return {
    method: 'rearrange',
    params: { jokers: permutation },
    reason: `Reorden determinista de comodines (${permutation.join(',')}): ${summary}.`,
  };
}

/** Resolve which physical joker index a copier (`j_blueprint` / `j_brainstorm`) points to in `list`. */
function resolvedCopyTargetKey(list, pos, depth = 0) {
  if (depth > 8 || pos < 0 || pos >= list.length) return null;
  const item = list[pos];
  if (!item || isDebuffed(item.joker)) return null;
  if (item.joker.key === 'j_blueprint') return resolvedCopyTargetKey(list, pos + 1, depth + 1);
  if (item.joker.key === 'j_brainstorm') return pos > 0 ? resolvedCopyTargetKey(list, 0, depth + 1) : null;
  return item.joker.key;
}

const DAGGER_EXPENDABLE_UTILITY_KEYS = new Set([
  'j_joker', 'j_splash', 'j_chaos', 'j_8_ball', 'j_seance', 'j_superposition',
  'j_credit_card', 'j_diet_cola', 'j_riff_raff', 'j_ring_master', 'j_drunkard',
  'j_juggler', 'j_troubadour', 'j_merry_andy', 'j_turtle_bean',
]);
const DAGGER_EXPENDABLE_DECAY_KEYS = new Set([
  'j_popcorn', 'j_ice_cream', 'j_gros_michel', 'j_selzer', 'j_ramen',
]);
const DAGGER_EXPENDABLE_LATE_ECON_KEYS = new Set([
  'j_golden', 'j_faceless', 'j_business', 'j_delayed_grat', 'j_egg',
  'j_cloud_9', 'j_reserved_parking', 'j_todo_list', 'j_mail', 'j_gift',
]);

function pickDaggerFeedCandidate(others, ante) {
  let best = null;
  let bestScore = -1;
  for (const item of others) {
    const j = item.joker;
    if (!j || isDebuffed(j)) continue;
    if (j.state?.eternal || j.modifier?.eternal) continue;
    const key = String(j.key ?? '');
    if (key === 'j_blueprint' || key === 'j_brainstorm' || key === 'j_luchador' || key === 'j_chicot' || key === 'j_ceremonial') continue;
    const ed = String(j.modifier?.edition ?? 'NONE').toUpperCase();
    if (ed !== 'NONE' && ed !== 'BASE' && ed !== '') continue;
    const sell = Number(j.cost?.sell ?? 0);
    if (!Number.isFinite(sell) || sell < 2) continue;

    let tier = 0;
    if (DAGGER_EXPENDABLE_UTILITY_KEYS.has(key)) tier = 3;
    else if (DAGGER_EXPENDABLE_DECAY_KEYS.has(key) && ante >= 4) tier = 2;
    else if (DAGGER_EXPENDABLE_LATE_ECON_KEYS.has(key) && ante >= 5) tier = 2;
    if (tier <= 0) continue;

    // Higher sell value gives more permanent Mult (+2 * sell); prefer weaker tier & higher sell.
    const candScore = tier * 100 + sell * 10;
    if (candScore > bestScore) {
      bestScore = candScore;
      best = item;
    }
  }
  return best;
}

/** Pre-blind Joker ordering executed right before leaving SHOP (`next_round`) -> BLIND_SELECT -> `select`.
 * Strictly H1-safe (abstains if any joker is hidden). Moves Ceremonial Dagger to the rightmost slot
 * (or immediately left of an expendable fodder joker when `options.allowFeed === true` and `jokers.length >= 4`)
 * and guarantees neither Blueprint nor Brainstorm resolves to Ceremonial Dagger when a safe separator exists. */
export function planPreBlindJokerOrder(visible, options = {}) {
  const jokers = visible?.jokers?.cards;
  if (!Array.isArray(jokers) || jokers.length < 2) return null;
  if (jokers.some(isHidden)) return null;

  const hasDagger = jokers.some(j => j.key === 'j_ceremonial');
  if (!hasDagger) return null;

  const indexed = jokers.map((joker, index) => ({ joker, index }));
  const daggers = indexed.filter(x => x.joker.key === 'j_ceremonial');
  const others = indexed.filter(x => x.joker.key !== 'j_ceremonial');
  if (!others.length) return null;

  // Start from the normal protected ordering (which already keeps Dagger rightmost and picks safe copy targets),
  // or keep current order with Dagger moved to the right when already optimal.
  const basePlan = planJokerOrder(visible, { protectDagger: true });
  let ordered = basePlan
    ? basePlan.params.jokers.map(i => indexed[i])
    : [...others, ...daggers];

  const ante = Number(visible?.ante_num ?? 1);
  const feedTarget = options?.allowFeed === true && jokers.length >= 4 && daggers.length === 1
    ? pickDaggerFeedCandidate(others, ante)
    : null;

  if (feedTarget) {
    // Place Dagger at len-2 and expendable fodder strictly rightmost (len-1) so Dagger consumes fodder (+2*sell Mult).
    ordered = [
      ...ordered.filter(x => x.joker.key !== 'j_ceremonial' && x.index !== feedTarget.index),
      ...daggers,
      feedTarget,
    ];
  } else {
    // Guarantee all Ceremonial Daggers sit strictly rightmost.
    ordered = [
      ...ordered.filter(x => x.joker.key !== 'j_ceremonial'),
      ...ordered.filter(x => x.joker.key === 'j_ceremonial'),
    ];
  }

  // Guarantee Blueprint is never immediately left of Ceremonial Dagger if a non-Blueprint separator exists.
  const firstDaggerPos = ordered.findIndex(x => x.joker.key === 'j_ceremonial');
  const nonDaggerCount = firstDaggerPos >= 0 ? firstDaggerPos : ordered.length - daggers.length;
  if (nonDaggerCount >= 2) {
    const separatorIdx = ordered.slice(0, nonDaggerCount).findIndex(x => x.joker.key !== 'j_blueprint' && x.joker.key !== 'j_brainstorm');
    const anyNonBlueprintIdx = separatorIdx >= 0
      ? separatorIdx
      : ordered.slice(0, nonDaggerCount).findIndex(x => x.joker.key !== 'j_blueprint');
    if (anyNonBlueprintIdx >= 0) {
      // Check if any Blueprint or Brainstorm currently resolves to j_ceremonial.
      const copierHitsDagger = list => list.some((x, pos) =>
        (x.joker.key === 'j_blueprint' || x.joker.key === 'j_brainstorm')
        && resolvedCopyTargetKey(list, pos) === 'j_ceremonial');
      if (copierHitsDagger(ordered)) {
        // Place a non-Blueprint separator immediately to the left of the first Ceremonial Dagger.
        const [sep] = ordered.splice(anyNonBlueprintIdx, 1);
        ordered.splice(nonDaggerCount - 1, 0, sep);
      }
    }
  }

  orderMidasBeforeVampire(ordered);
  const permutation = ordered.map(x => x.index);
  if (permutation.length !== jokers.length) return null;
  if (permutation.every((oldIdx, newIdx) => oldIdx === newIdx)) return null;

  const summary = ordered.map(x => x.joker.label || x.joker.key).join(' | ');
  return {
    method: 'rearrange',
    params: { jokers: permutation },
    reason: feedTarget
      ? `Reorden pre-ciega (Ceremonial Dagger alimenta a ${feedTarget.joker.label || feedTarget.joker.key}): ${summary}.`
      : `Reorden pre-ciega (Ceremonial Dagger al extremo derecho, sin copia de Blueprint/Brainstorm): ${summary}.`,
  };
}

/** Pure helper returning a shallow copy of `visible` with `jokers.cards` permuted. */
export function applyJokerOrderToVisible(visible, permutation) {
  if (!Array.isArray(permutation) || !Array.isArray(visible?.jokers?.cards)) return visible;
  return {
    ...visible,
    jokers: {
      ...visible.jokers,
      cards: permutation.map(i => visible.jokers.cards[i]),
    },
  };
}

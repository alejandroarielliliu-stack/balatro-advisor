/** Strictly opt-in, H1-pure, reproducible targeted shop exploration for Shadow 2.2 `train_core`.
 *
 * Guarantees:
 * - Zero impact when `exploreMode !== 'targeted'` (default `'none'`; `A0`/`A2` stay bit-for-bit untouched).
 * - Protects Antes 1-2 (`ante < 3`), Ante 8 (`ante > 7`), `'survival'` regime, and fragile states (`baseWinRate < 0.85`).
 * - Targets strictly under-explored decisions (`SLOT_LOCK_5_5` and constructive `OVERCAP_SPEND`).
 * - Strictly forbids destructive overrides: never chooses standalone `sell_joker`, never skips `$0` packs,
 *   never sells unknown-counter scalers / core xMult / copiers, never breaks the interest cap on a bare reroll,
 *   never emits illegal swaps (`validateSwapPreSell`), and enforces `candidateWinRate >= baseWinRate - 0.05`.
 * - Enforces hard caps (`<= 2` perturbations/run, `<= 1`/shop visit) and logs exact behavioral propensities.
 * - Strictly H1-pure deterministic PRNG keyed on `canonicalPublicPoolHash(state)` (zero seed/runId/physical-ID access). */
import { createHash } from 'node:crypto';
import { estimateFastBlindMc } from '../../../dist/src/advisor/fast-blind-mc.js';
import { validateSwapPreSell } from '../../../dist/src/advisor/shadow22/actions.js';
import { normalizeCanonicalJokerId } from '../../../dist/src/advisor/shadow22/contract.js';
import { canonicalPublicPoolHash } from '../../../dist/src/advisor/shadow22/pool.js';
import {
  ownsCashScalingJoker,
  shopAnte,
  TIER2_SCALING_JOKERS,
  TIER3_XMULT_JOKERS,
} from '../../../dist/src/advisor/shop-fallback.js';
import { interestCap } from '../../../dist/src/catalog/economy-vouchers.js';

export const EXPLORE_MODES = Object.freeze(['none', 'targeted']);

export const TARGETED_EXPLORE_DEFAULTS = Object.freeze({
  minAnte: 3,
  maxAnte: 7,
  minBaseWinRate: 0.85,
  maxWinRateDrop: 0.05,
  maxPerRun: 2,
  maxPerVisit: 1,
  minRemainingShopSteps: 2,
  overcapMarginDollars: 5,
  pSlotLock: 0.25,
  pOvercapSpend: 0.45,
  mcVerifySamples: 32,
});

const COPIER_JOKERS = new Set(['blueprint', 'brainstorm']);
const PROTECTED_SELL_JOKERS = new Set([...TIER3_XMULT_JOKERS, ...COPIER_JOKERS]);
const SLOT_LOCK_TARGET_JOKERS = new Set([...TIER3_XMULT_JOKERS, ...TIER2_SCALING_JOKERS, ...COPIER_JOKERS]);
const EXCLUDED_OVERCAP_JOKERS = new Set(['credit_card', 'vagabond', 'seance', 'obelisk', 'sixth_sense']);
const EXCLUDED_EXPLORE_VOUCHERS = new Set(['v_hieroglyph', 'v_petroglyph']);
const CONSTRUCTIVE_OVERCAP_KINDS = new Set([
  'swap_joker',
  'buy_joker',
  'open_pack',
  'buy_voucher',
  'buy_use_planet',
  'buy_use_tarot',
  'buy_consumable',
  'reroll',
]);

function factVal(fact) {
  return fact?.status === 'known' ? fact.value : undefined;
}

function deterministicUnitFloat(text) {
  const hex = createHash('sha256').update(text).digest('hex').slice(0, 8);
  return parseInt(hex, 16) / 0x100000000;
}

function round6(x) {
  return Number.isFinite(x) ? Number(x.toFixed(6)) : null;
}

function resolveCandidateWinRate(entry, { shadow, baseWinRate, strictObservedCounters, mcVerifySamples, mcCache }) {
  const act = entry.candidate?.action;
  if (!act) return null;
  const existing = shadow.selectiveSim?.simByActionId?.get(act.actionId);
  if (existing && Number.isFinite(existing.candidateWinRate)) {
    return existing.candidateWinRate;
  }
  if (act.kind === 'reroll' || act.kind === 'open_pack' || act.kind === 'buy_voucher') {
    return baseWinRate;
  }
  if (!entry.candidate?.nextState) return null;
  if (mcCache.has(act.actionId)) return mcCache.get(act.actionId);
  const est = estimateFastBlindMc(entry.candidate.nextState, {
    samples: mcVerifySamples,
    ...(strictObservedCounters ? { strictObservedCounters: true } : {}),
  });
  const winProb = est.status === 'estimated' && Number.isFinite(est.winProb) ? est.winProb : null;
  mcCache.set(act.actionId, winProb);
  return winProb;
}

function isSafeExploratoryEntry(entry, ctx) {
  const {
    state,
    shadow,
    ante,
    baseWinRate,
    maxWinRateDrop,
    remainingShopSteps,
    strictObservedCounters,
    mcVerifySamples,
    mcCache,
    hasFreePack,
    hasFreeOffer,
    jokersFull,
    trayFull,
    shopOffersById,
    voucherOffersById,
    packOffersById,
    ownedJokerCanons,
  } = ctx;

  const act = entry?.candidate?.action;
  if (!act) return { ok: false, winRate: null };
  if (act.kind === 'hold' || act.kind === 'sell_joker' || act.kind === 'buy_playing_card') {
    return { ok: false, winRate: null };
  }
  if (hasFreePack && act.kind !== 'open_pack') return { ok: false, winRate: null };
  if (act.metadata?.sellsAstronomer && hasFreeOffer) return { ok: false, winRate: null };
  if ((entry.features?.values?.sellsUnknownCounterScaler ?? 0) > 0) return { ok: false, winRate: null };

  if (act.kind === 'buy_voucher') {
    const vOffer = voucherOffersById.get(act.offerId);
    if (!vOffer || EXCLUDED_EXPLORE_VOUCHERS.has(vOffer.catalogId)) return { ok: false, winRate: null };
  }

  if (act.kind === 'buy_use_planet' || act.kind === 'buy_use_tarot' || act.kind === 'buy_consumable') {
    if (trayFull) return { ok: false, winRate: null };
  }

  if (act.kind === 'buy_joker') {
    const offer = shopOffersById.get(act.offerId);
    if (!offer) return { ok: false, winRate: null };
    if (jokersFull && factVal(offer.edition) === 'negative') return { ok: false, winRate: null };
  }

  if (act.kind === 'open_pack') {
    const pOffer = packOffersById.get(act.offerId);
    const pId = String(pOffer?.catalogId ?? '');
    if (jokersFull && ante >= 6 && pId.startsWith('spectral')) return { ok: false, winRate: null };
    if (jokersFull && pId.startsWith('buffoon')) return { ok: false, winRate: null };
    if (pId.startsWith('standard') && !ownedJokerCanons.has('hologram') && !ownedJokerCanons.has('vampire')) {
      return { ok: false, winRate: null };
    }
  }

  if (act.kind === 'swap_joker') {
    if (!act.sellInstanceId || !act.offerId) return { ok: false, winRate: null };
    const soldCanon = normalizeCanonicalJokerId(entry.candidate.soldJokerCatalogId ?? '');
    if (soldCanon && PROTECTED_SELL_JOKERS.has(soldCanon)) return { ok: false, winRate: null };
    const legal = validateSwapPreSell(state, act.sellInstanceId, act.offerId, {
      rejectNegativeBuyWhenFull: true,
      remainingShopSteps,
      allowCreditCardDebt: true,
    });
    if (!legal.ok) return { ok: false, winRate: null };
  }

  const candWinRate = resolveCandidateWinRate(entry, {
    shadow,
    baseWinRate,
    strictObservedCounters,
    mcVerifySamples,
    mcCache,
  });
  if (candWinRate === null || candWinRate < baseWinRate - maxWinRateDrop) {
    return { ok: false, winRate: candWinRate };
  }
  return { ok: true, winRate: candWinRate };
}

/** Normalize CLI/option exploreMode strictly. */
export function resolveExploreMode(raw) {
  if (raw === undefined || raw === null || raw === '') return 'none';
  const norm = String(raw).trim().toLowerCase();
  if (!EXPLORE_MODES.includes(norm)) {
    throw new Error(`--explore-mode inválido: "${raw}" (usa: ${EXPLORE_MODES.join(' | ')}).`);
  }
  return norm;
}

/** Build a chosenShop object matching `advice.mjs` conventions for an exploratory candidate. */
export function buildExploratoryShopRecommendation(act, triggerKind, propensity) {
  const tag = `exploración dirigida (${triggerKind}, p=${propensity}): ${act.steps.join(' → ')}`;
  if (act.kind === 'hold') return { kind: 'hold', reason: tag };
  if (act.kind === 'reroll') return { kind: 'reroll', reason: tag };
  if (act.kind === 'open_pack' && act.offerId) {
    return {
      kind: 'pack',
      offerId: act.offerId,
      ...(act.metadata?.isFree ? { free: true, basis: 'free' } : { basis: 'pool_ev' }),
      reason: tag,
    };
  }
  if ((act.kind === 'buy_joker' || act.kind === 'buy_voucher' || act.kind === 'buy_playing_card') && act.offerId) {
    const offerKind = act.kind === 'buy_joker' ? 'joker' : act.kind === 'buy_voucher' ? 'voucher' : 'playing_card';
    return { kind: 'buy', offerKind, offerId: act.offerId, moneyAfter: act.moneyAfter ?? 0, reason: tag };
  }
  if ((act.kind === 'buy_use_planet' || act.kind === 'buy_use_tarot' || act.kind === 'buy_consumable') && act.offerId) {
    return {
      kind: 'plan',
      title: act.steps.join(' → '),
      moneyAfter: act.moneyAfter,
      partial: false,
      reason: tag,
      visiblePurchase: { offerId: act.offerId, kind: 'consumable' },
    };
  }
  return {
    kind: 'plan',
    title: act.steps.join(' → '),
    moneyAfter: act.moneyAfter,
    partial: false,
    reason: tag,
  };
}

/** Evaluate strictly opt-in targeted exploration for a single `SHOP` consult.
 * Returns `null` when `exploreMode !== 'targeted'`.
 * When `exploreMode === 'targeted'`, always returns `{ entry, exploration }`:
 * - `entry`: chosen exploratory ranked entry (or `null` when keeping `π₀`).
 * - `exploration`: structured propensity + diagnostic record for `journal.jsonl`. */
export function evaluateTargetedExploration(shadow, state, options = {}) {
  const mode = resolveExploreMode(options.exploreMode);
  if (mode !== 'targeted') return null;

  const cfg = { ...TARGETED_EXPLORE_DEFAULTS, ...(options.config ?? {}) };
  const runCount = Number(options.runCount ?? 0);
  const visitCount = Number(options.visitCount ?? 0);
  const visitStep = Number(options.visitStep ?? 0);
  const remainingShopSteps = Number(options.remainingShopSteps ?? 10);
  const strictObservedCounters = options.strictObservedCounters !== false;

  const pi0Action = shadow?.selectedAction ?? null;
  const pi0ActionId = pi0Action?.actionId ?? null;
  const pi0ActionKind = pi0Action?.kind ?? null;
  const baseWinRate = Number.isFinite(shadow?.selectiveSim?.baseWinRate)
    ? shadow.selectiveSim.baseWinRate
    : null;
  const ante = shopAnte(state) ?? 1;

  const makeRecord = (extra = {}) => ({
    mode: 'targeted',
    ante,
    regime: shadow?.regime ?? null,
    eligible: false,
    guardReason: 'unknown',
    eligibleTriggers: [],
    triggerKind: null,
    explored: false,
    propensity: 1,
    triggerProb: 0,
    u: null,
    pi0ActionId,
    pi0ActionKind,
    executedActionId: pi0ActionId,
    executedActionKind: pi0ActionKind,
    baseWinRate: round6(baseWinRate),
    candidateWinRate: round6(baseWinRate),
    deltaWinRate: 0,
    runExploreCountBefore: runCount,
    visitExploreCountBefore: visitCount,
    ...extra,
  });

  if (!shadow || !Array.isArray(shadow.ranked) || shadow.ranked.length < 2 || !pi0Action) {
    return { entry: null, exploration: makeRecord({ guardReason: 'insufficient_candidates' }) };
  }
  if (ante < cfg.minAnte || ante > cfg.maxAnte) {
    return { entry: null, exploration: makeRecord({ guardReason: 'ante_out_of_range' }) };
  }
  if (shadow.regime === 'survival') {
    return { entry: null, exploration: makeRecord({ guardReason: 'regime_survival' }) };
  }
  if (baseWinRate === null || baseWinRate < cfg.minBaseWinRate) {
    return { entry: null, exploration: makeRecord({ guardReason: 'low_base_win_rate' }) };
  }
  if (runCount >= cfg.maxPerRun) {
    return { entry: null, exploration: makeRecord({ guardReason: 'run_cap' }) };
  }
  if (visitCount >= cfg.maxPerVisit) {
    return { entry: null, exploration: makeRecord({ guardReason: 'visit_cap' }) };
  }
  if (remainingShopSteps < cfg.minRemainingShopSteps) {
    return { entry: null, exploration: makeRecord({ guardReason: 'low_shop_step_budget' }) };
  }
  if (pi0Action.kind === 'open_pack' && pi0Action.metadata?.isFree) {
    return { entry: null, exploration: makeRecord({ guardReason: 'free_pack_selected' }) };
  }

  const ownedJokers = factVal(state.observed.jokers) ?? [];
  const ownedJokerCanons = new Set(ownedJokers.map(j => normalizeCanonicalJokerId(j.catalogId)));
  const jokerSlots = factVal(state.observed.resources.jokerSlots) ?? 5;
  const jokersFull = ownedJokers.length >= jokerSlots;
  const jctx = factVal(state.observed.jokerContext);
  const consumables = factVal(jctx?.consumables) ?? [];
  const consumableSlots = factVal(jctx?.consumableSlots) ?? 2;
  const trayFull = consumables.filter(c => c.edition !== 'negative').length >= consumableSlots;
  const money = factVal(state.observed.money) ?? 0;
  const vouchers = factVal(state.observed.outOfScope)?.vouchers ?? [];
  const cap = 5 * interestCap(vouchers);
  const rerollCost = factVal(jctx?.visibleRerollCost) ?? 5;
  const shop = factVal(state.observed.shop);
  const shopOffersById = new Map((shop?.cardOffers ?? []).map(o => [o.offerId, o]));
  const voucherOffersById = new Map((shop?.voucherOffers ?? []).map(o => [o.offerId, o]));
  const packOffersById = new Map((shop?.packOffers ?? []).map(o => [o.offerId, o]));
  const hasFreePack = shadow.ranked.some(r => r.candidate?.action?.kind === 'open_pack' && r.candidate?.action?.metadata?.isFree);
  const hasFreeOffer = hasFreePack
    || (shop?.cardOffers ?? []).some(o => factVal(o.price) === 0)
    || (shop?.packOffers ?? []).some(o => factVal(o.price) === 0);

  const mcCache = new Map();
  const safetyCtx = {
    state,
    shadow,
    ante,
    baseWinRate,
    maxWinRateDrop: cfg.maxWinRateDrop,
    remainingShopSteps,
    strictObservedCounters,
    mcVerifySamples: cfg.mcVerifySamples,
    mcCache,
    hasFreePack,
    hasFreeOffer,
    jokersFull,
    trayFull,
    shopOffersById,
    voucherOffersById,
    packOffersById,
    ownedJokerCanons,
  };

  let slotLockMatch = null;
  if (jokersFull && (pi0ActionKind === 'hold' || pi0ActionKind === 'reroll')) {
    for (const entry of shadow.ranked) {
      const act = entry.candidate?.action;
      if (!act || act.kind !== 'swap_joker') continue;
      const boughtCanon = normalizeCanonicalJokerId(entry.candidate.boughtJokerCatalogId ?? '');
      if (!boughtCanon || !SLOT_LOCK_TARGET_JOKERS.has(boughtCanon)) continue;
      const check = isSafeExploratoryEntry(entry, safetyCtx);
      if (check.ok) {
        slotLockMatch = { entry, candWinRate: check.winRate };
        break;
      }
    }
  }

  let overcapMatch = null;
  if (pi0ActionKind === 'hold' && !ownsCashScalingJoker(state) && money >= cap + cfg.overcapMarginDollars) {
    for (const entry of shadow.ranked) {
      const act = entry.candidate?.action;
      if (!act || !CONSTRUCTIVE_OVERCAP_KINDS.has(act.kind)) continue;
      if (act.kind === 'reroll' && money - rerollCost < cap) continue;
      if (act.kind === 'buy_joker' || act.kind === 'swap_joker') {
        const boughtCanon = normalizeCanonicalJokerId(entry.candidate.boughtJokerCatalogId ?? '');
        if (boughtCanon && EXCLUDED_OVERCAP_JOKERS.has(boughtCanon)) continue;
      }
      const check = isSafeExploratoryEntry(entry, safetyCtx);
      if (check.ok) {
        overcapMatch = { entry, candWinRate: check.winRate };
        break;
      }
    }
  }

  const eligibleTriggers = [];
  if (slotLockMatch) eligibleTriggers.push('SLOT_LOCK_5_5');
  if (overcapMatch) eligibleTriggers.push('OVERCAP_SPEND');

  if (!eligibleTriggers.length) {
    return { entry: null, exploration: makeRecord({ guardReason: 'no_trigger' }) };
  }

  const triggerKind = slotLockMatch ? 'SLOT_LOCK_5_5' : 'OVERCAP_SPEND';
  const match = slotLockMatch ?? overcapMatch;
  const triggerProb = triggerKind === 'SLOT_LOCK_5_5' ? cfg.pSlotLock : cfg.pOvercapSpend;
  const poolHash = canonicalPublicPoolHash(state, { unlockProfile: 'initially_unlocked' });
  const u = deterministicUnitFloat(`shadow22-expT:v1:${poolHash}:a${ante}:s${visitStep}:${triggerKind}`);
  const explored = u < triggerProb;
  const propensity = explored ? triggerProb : round6(1 - triggerProb);
  const candAction = match.entry.candidate.action;

  return {
    entry: explored ? match.entry : null,
    exploration: makeRecord({
      eligible: true,
      guardReason: 'ok',
      eligibleTriggers,
      triggerKind,
      explored,
      propensity,
      triggerProb,
      u: round6(u),
      executedActionId: explored ? candAction.actionId : pi0ActionId,
      executedActionKind: explored ? candAction.kind : pi0ActionKind,
      candidateWinRate: round6(explored ? match.candWinRate : baseWinRate),
      deltaWinRate: round6(explored ? (match.candWinRate - baseWinRate) : 0),
      interestCap: cap,
      money,
      ...(explored && match.entry.candidate.boughtJokerCatalogId ? { boughtJokerCatalogId: match.entry.candidate.boughtJokerCatalogId } : {}),
      ...(explored && match.entry.candidate.soldJokerCatalogId ? { soldJokerCatalogId: match.entry.candidate.soldJokerCatalogId } : {}),
    }),
  };
}

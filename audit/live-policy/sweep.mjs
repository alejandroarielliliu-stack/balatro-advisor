import { planTacticalLuchador } from './tactical-luchador.mjs';
import { createRoundTelemetry, recordRoundTelemetry } from './round-telemetry.mjs';
/** Tier-0 zero-token White Stake sweep: lets Advisor itself drive BLIND_SELECT and SHOP
 * across a frozen seed batch, paired with the deterministic chooseHand pilot.
 * Surfaces crashes, timeouts (incomplete_calc), compare/tradeoff stalls, hold-with-excess-cash,
 * late-game pack traps, and survival deaths before spending any LLM tokens. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { adaptLiveState, createLiveAdvisor, visibleState } from './advice.mjs';
import { resolvePhaseAConfig, normalizeCanonicalJokerId } from '../../dist/src/advisor/shadow22/contract.js';
import { validateSwapPreSell, revalidateSwapPostSell, confirmSwapPostBuy } from '../../dist/src/advisor/shadow22/actions.js';
import { classifyVisibleHandIntent, HAND_ID_TO_BALATRO_NAME, PLANET_CATALOG_TO_HAND_ID } from '../../dist/src/advisor/hand-intent.js';
import { resolveShopPolicyProfile } from '../../dist/src/advisor/shop-policy-profile.js';
import { interestCap } from '../../dist/src/catalog/economy-vouchers.js';
import { ALL_JOKER_FACTS } from '../../dist/src/catalog/all-joker-facts.js';
import { chooseHand, observedMouthLock } from './choose_hand.mjs';
import {
  planInRoundDeckTarotUse,
  planInRoundScoringConsumable,
  planSafeConsumableUse,
  planShopConsumableCleanup,
  planTrayRelease,
} from './consumables.mjs';
import { planJokerOrder, planPreBlindJokerOrder } from './joker_order.mjs';
import { openPrivateGame, parseBackend, parsePort, resetToMenu } from './private_game.mjs';
import { syncDeckFromBetweenRoundMultiset } from './deck-tracker.mjs';
import { chooseHandWithExternalTiming } from './round-adapter.mjs';
import { createRoundBeliefTracker } from './round-belief.mjs';
import {
  BossEntryDesyncError,
  bossTagRerollExpectedFrom,
  detectBossEntryDesync,
  settleVisibleWithMeta,
} from './rpc-settle.mjs';
import { planVerdantLeafSell } from './verdant_leaf.mjs';
import { advanceTracker, initialTracker } from './session.mjs';
import { resolveExploreMode } from '../training/shadow22/targeted-explore.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = v => createHash('sha256').update(v).digest('hex');
const currentBlind = v => Object.entries(v.blinds ?? {}).find(([, b]) => ['SELECT', 'CURRENT'].includes(b.status));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PLANET_TO_HAND = {
  c_pluto: 'High Card', c_mercury: 'Pair', c_uranus: 'Two Pair', c_venus: 'Three of a Kind',
  c_saturn: 'Straight', c_jupiter: 'Flush', c_earth: 'Full House', c_mars: 'Four of a Kind',
  c_neptune: 'Straight Flush', c_planet_x: 'Five of a Kind', c_ceres: 'Flush House', c_eris: 'Flush Five',
};

const INSTANT_TAROTS = new Set([
  'c_high_priestess', 'c_emperor', 'c_hermit',
  'c_wheel_of_fortune', 'c_temperance', 'c_judgement',
]);

const LOW_PRIORITY_BUFFOON_JOKERS = new Set([
  'j_vagabond', 'j_seance', 'j_obelisk', 'j_credit_card', 'j_erosion', 'j_sixth_sense',
]);

const HIGH_PRIORITY_JOKERS = [
  'j_blueprint', 'j_brainstorm', 'j_hologram', 'j_constellation', 'j_cavendish',
  'j_card_sharp', 'j_blackboard', 'j_photograph', 'j_baseball', 'j_hanging_chad', 'j_ramen',
  'j_drivers_license', 'j_steel_joker', 'j_supernova', 'j_fortune_teller',
  'j_green_joker', 'j_ride_the_bus', 'j_red_card', 'j_spare_trousers', 'j_trousers',
  'j_popcorn', 'j_gros_michel', 'j_abstract', 'j_half', 'j_blue_joker',
  'j_golden', 'j_rocket', 'j_cloud_9', 'j_mail', 'j_business', 'j_riff_raff',
  'j_jolly', 'j_mad', 'j_zany', 'j_droll', 'j_crazy', 'j_sly', 'j_clever', 'j_wily',
  'j_walkie_talkie', 'j_smiley', 'j_scary_face', 'j_even_steven', 'j_odd_todd', 'j_flash',
];

const RANK_ORDER = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, T: 10, '10': 10, J: 11, Q: 12, K: 13, A: 14 };

export const MANIFEST_DEPENDENCY_PATHS = Object.freeze([
  'dist/src/advisor/run-diagnosis.js',
  'dist/src/advisor/blind-guidance.js',
  'dist/src/advisor/deck-hygiene.js',
  'dist/src/advisor/selective-sim.js',
  'dist/src/advisor/fast-blind-mc.js',
  'dist/src/advisor/utility-policy.js',
  'dist/src/advisor/strategic-features.js',
  'dist/src/advisor/candidate-generator.js',
  'dist/src/advisor/boss-scenario.js',
  'dist/src/advisor/hand-intent.js',
  'dist/src/advisor/decision-contract.js',
  'dist/src/advisor/shop-policy-profile.js',
  'dist/src/advisor/shop-fallback.js',
  'dist/src/advisor/shop-continuation.js',
  'dist/src/advisor/models/shop-reveal-b2.js',
  'dist/src/advisor/pack-ev.js',
  'dist/src/advisor/partial-score-proxy.js',
  'dist/src/advisor/models/utility-v2.0-seed.js',
  'dist/src/advisor/models/utility-v2.1-bt.js',
  'dist/src/advisor/models/utility-b2-bt.js',
  'dist/src/advisor/models/utility-v2.2.js',
  'dist/src/advisor/models/value-v2.2.js',
  'dist/src/reference/efhiii-scoring.js',
  'tools/reference/efhiii/provenance.json',
  'audit/live-policy/sweep.mjs',
  'audit/live-policy/advice.mjs',
  'audit/live-policy/choose_hand.mjs',
  'audit/live-policy/joker_order.mjs',
  'audit/live-policy/verdant_leaf.mjs',
  'audit/live-policy/tactical-luchador.mjs',
  'audit/live-policy/consumables.mjs',
  'audit/live-policy/round-adapter.mjs',
  'audit/live-policy/round-belief.mjs',
  'audit/live-policy/rpc-settle.mjs',
  'audit/live-policy/deck-tracker.mjs',
  'audit/live-policy/public-counters-adapter.mjs',
  'audit/live-policy/pilot_efhiii.mjs',
  'audit/live-policy/round-engine/recommend.ts',
  'audit/live-policy/round-engine/discard-candidates.ts',
  'audit/live-policy/round-engine/scorer.ts',
  'audit/live-policy/round-engine/legal-actions.ts',
  'audit/live-policy/round-engine/transitions.ts',
  'audit/live-policy/round-engine/contract.ts',
]);

let cachedStaticManifest = null;

function computeStaticManifest() {
  if (cachedStaticManifest) return cachedStaticManifest;
  const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', windowsHide: true });
  const patch = git('diff', 'HEAD', '--', 'src/advisor', 'src/rules', 'src/run', 'src/state', 'src/catalog', 'audit/live-policy');
  const workerHashes = {};
  for (const p of MANIFEST_DEPENDENCY_PATHS) {
    const abs = resolve(REPO, p);
    if (existsSync(abs)) workerHashes[p] = sha(readFileSync(abs));
  }
  cachedStaticManifest = Object.freeze({
    schemaVersion: 'b1.1-manifest-v1',
    git: git('rev-parse', 'HEAD').trim(),
    workerHashes: Object.freeze(workerHashes),
    localPatch: patch,
  });
  return cachedStaticManifest;
}

export function versionManifest(effectiveConfig = null) {
  const base = computeStaticManifest();
  if (!effectiveConfig) return { ...base, workerHashes: { ...base.workerHashes } };
  return {
    ...base,
    workerHashes: { ...base.workerHashes },
    effectiveConfig,
    configHash: sha(JSON.stringify(effectiveConfig)),
  };
}

function cardRankNum(c) {
  return RANK_ORDER[c?.value?.rank] ?? 0;
}

function isHiddenCard(c) {
  return !c || Boolean(c.state?.hidden) || (Array.isArray(c.state) && c.state.includes('HIDDEN'));
}

function hasNoEditionCard(c) {
  if (isHiddenCard(c)) return false;
  const ed = String(c.modifier?.edition ?? 'NONE').trim().toUpperCase();
  return ed === 'NONE' || ed === 'BASE' || !ed;
}

function isPlainCard(c) {
  const enh = String(c?.modifier?.enhancement ?? 'NONE').toUpperCase();
  const seal = String(c?.modifier?.seal ?? 'NONE').toUpperCase();
  return hasNoEditionCard(c) && (enh === 'NONE' || !enh) && (seal === 'NONE' || !seal);
}

const isConsumable = card => ['PLANET', 'TAROT', 'SPECTRAL'].includes(card?.set)
  || (!card?.set && card?.key?.startsWith('c_'));
const trayFull = ({ consumables }) =>
  Math.max(consumables?.count ?? 0, consumables?.cards?.length ?? 0) >= (consumables?.limit ?? 2);
const jokersFull = ({ jokers }) =>
  Math.max(jokers?.count ?? 0, jokers?.cards?.length ?? 0) >= (jokers?.limit ?? 5);
const isNegativeJoker = card =>
  card?.set === 'JOKER' && String(card?.modifier?.edition ?? '').toUpperCase() === 'NEGATIVE';
const isNegativeConsumable = card =>
  isConsumable(card) && String(card?.modifier?.edition ?? '').toUpperCase() === 'NEGATIVE';

/** Check whether a shop consumable can be legally executed via Balatro's native Buy & Use
 * (`buy({ card, use: true })`) without needing a free consumable slot. */
export function isDirectlyUsableShopConsumable(card, visible) {
  if (isHiddenCard(card)) return false;
  if (card.set === 'PLANET') return true;
  if (card.set !== 'TAROT') return false;
  if (card.key === 'c_hermit' || card.key === 'c_temperance') return true;
  if (card.key === 'c_wheel_of_fortune') {
    return (visible?.jokers?.cards ?? []).some(hasNoEditionCard);
  }
  if (card.key === 'c_judgement') return !jokersFull(visible ?? {});
  if (card.key === 'c_emperor' || card.key === 'c_high_priestess') return !trayFull(visible ?? {});
  return false;
}

function canUseInstantFromTray(card, visible) {
  if (isHiddenCard(card)) return false;
  if (card.set === 'PLANET') return true;
  if (card.set !== 'TAROT' || !INSTANT_TAROTS.has(card.key)) return false;
  if (card.key === 'c_wheel_of_fortune') {
    return (visible?.jokers?.cards ?? []).some(hasNoEditionCard);
  }
  if (card.key === 'c_judgement') return !jokersFull(visible ?? {});
  return true;
}
const isEternalCard = card => Boolean(
  card?.modifier?.eternal
  || card?.state?.eternal
  || (Array.isArray(card?.state) && card.state.includes('ETERNAL'))
  || (Array.isArray(card?.stickers) && card.stickers.includes('eternal'))
  || /\bEternal\b/i.test(String(card?.value?.effect ?? '')),
);
const visibleCreditLimit = (jokerCards, excludeIdx = -1) =>
  (jokerCards ?? []).reduce((sum, c, idx) => sum + (idx !== excludeIdx && c?.key === 'j_credit_card' ? 20 : 0), 0);

const BRIDGE_UNSUPPORTED_BLOCK_CODES = new Set([
  'api_negative_full_slot',
  'executor_negative_full_slot',
  'consumables_full',
  'bridge_consumable_sell_uncertified',
]);

/** Distinguish BalatroBot bridge limitations from genuine game-rule illegality. */
export function classifyBlockCategory(code) {
  if (!code) return null;
  if (BRIDGE_UNSUPPORTED_BLOCK_CODES.has(code)) return 'bridgeUnsupported';
  return 'illegal';
}

/** Validate full pre-sell swap legality against live visible BalatroBot state + executor caps. */
export function shopStepCost(method, shop2B) {
  if (!shop2B) return 1;
  return method === 'next_round' ? 0 : method === 'swap' ? 2 : 1;
}

export function shopVisitLimit(shop2B) {
  return shop2B === true ? 24 : 10;
}

export function validateVisibleSwapPreSell(visible, sellId, buyId, options = {}) {
  const remainingShopSteps = options.remainingShopSteps;
  const rejectNegativeBuyWhenFull = options.rejectNegativeBuyWhenFull !== false;
  const allowCreditCardDebt = options.allowCreditCardDebt !== false;
  if (visible?.state !== 'SHOP') {
    return { ok: false, code: 'not_in_shop', reason: 'Un reemplazo solo puede ejecutarse en SHOP.' };
  }
  if (remainingShopSteps !== undefined && remainingShopSteps < 2) {
    return { ok: false, code: 'insufficient_step_budget', reason: `Presupuesto de tienda insuficiente para venta+compra (restan ${remainingShopSteps}).` };
  }
  const jokers = visible.jokers?.cards ?? [];
  const sellIdx = jokers.findIndex(c => c.id === sellId);
  if (sellIdx < 0) return { ok: false, code: 'missing_sell_joker', reason: `Comodín a vender no encontrado (id=${sellId}).` };
  const sellCard = jokers[sellIdx];
  if (sellCard.state?.hidden) return { ok: false, code: 'hidden_inventory', reason: 'No se puede vender un comodín oculto.' };
  if (isEternalCard(sellCard)) return { ok: false, code: 'eternal_joker', reason: `Comodín Eternal no vendible (${sellCard.key}).` };

  const shopCards = visible.shop?.cards ?? [];
  const buyIdx = shopCards.findIndex(c => c.id === buyId);
  if (buyIdx < 0) return { ok: false, code: 'missing_offer', reason: `Oferta destino no encontrada en tienda (id=${buyId}).` };
  const buyCard = shopCards[buyIdx];
  if (buyCard.state?.hidden || buyCard.set !== 'JOKER') {
    return { ok: false, code: 'unsupported_offer', reason: `Oferta destino no es un comodín visible (${buyCard.set ?? '?'}).` };
  }

  const slotsNow = visible.jokers?.limit ?? 5;
  const sellIsNegative = isNegativeJoker(sellCard);
  const buyIsNegative = isNegativeJoker(buyCard);
  const slotsAfterSell = slotsNow - (sellIsNegative ? 1 : 0);
  const occupiedAfterSell = jokers.length - 1;
  if (buyIsNegative && rejectNegativeBuyWhenFull && occupiedAfterSell >= slotsAfterSell) {
    return { ok: false, code: 'executor_negative_full_slot', reason: `BalatroBot buy.lua:134 bloquea Negativo tras vender (${occupiedAfterSell}/${slotsAfterSell}).` };
  }
  if (!buyIsNegative && occupiedAfterSell >= slotsAfterSell) {
    return { ok: false, code: 'no_slots_after_sell', reason: `Sin hueco tras vender ${sellCard.key} (${sellIsNegative ? 'NEGATIVE' : 'normal'}): ${occupiedAfterSell}/${slotsAfterSell}.` };
  }

  const moneyNow = Number(visible.money ?? 0);
  const sellValue = Number(sellCard.cost?.sell ?? 0);
  const buyPrice = Number(buyCard.cost?.buy ?? 0);
  const creditAfterSell = allowCreditCardDebt ? visibleCreditLimit(jokers, sellIdx) : 0;
  const moneyAfterSell = moneyNow + sellValue;
  const moneyAfterBuy = moneyAfterSell - buyPrice;
  if (moneyAfterBuy < -creditAfterSell) {
    return {
      ok: false,
      code: 'insufficient_money_after_sell',
      reason: `Saldo insuficiente tras vender ($${moneyAfterSell} - $${buyPrice} = $${moneyAfterBuy} < límite -$${creditAfterSell}).`,
    };
  }

  if (options.adaptedState && options.sellOfferId && options.buyOfferId) {
    const h2Check = validateSwapPreSell(options.adaptedState, options.sellOfferId, options.buyOfferId, {
      rejectNegativeBuyWhenFull,
      remainingShopSteps,
      allowCreditCardDebt,
    });
    if (!h2Check.ok) return h2Check;
  }

  return {
    ok: true,
    sellIdx,
    buyIdx,
    sellValue,
    buyPrice,
    moneyAfterSell,
    moneyAfterBuy,
    creditAfterSell,
    slotsAfterSell,
    occupiedAfterSell,
  };
}

/** Revalidate the committed buy leg of a swap against the refreshed post-sell visible state. */
export function revalidateVisibleSwapPostSell(visibleAfterSell, buyId, expectedCatalogId, options = {}) {
  const rejectNegativeBuyWhenFull = options.rejectNegativeBuyWhenFull !== false;
  const allowCreditCardDebt = options.allowCreditCardDebt !== false;
  if (visibleAfterSell?.state !== 'SHOP') {
    return { ok: false, code: 'not_in_shop', reason: `Fase tras venta es ${visibleAfterSell?.state ?? '?'}, no SHOP.` };
  }
  const shopCards = visibleAfterSell.shop?.cards ?? [];
  const buyIdx = shopCards.findIndex(c => c.id === buyId);
  if (buyIdx < 0) {
    return { ok: false, code: 'missing_offer', reason: `Oferta comprometida (id=${buyId}) desapareció tras la venta.` };
  }
  const buyCard = shopCards[buyIdx];
  if (buyCard.state?.hidden || buyCard.set !== 'JOKER') {
    return { ok: false, code: 'unsupported_offer', reason: `Oferta ${buyId} ya no es un comodín visible.` };
  }
  if (expectedCatalogId && normalizeCanonicalJokerId(buyCard.key) !== normalizeCanonicalJokerId(expectedCatalogId)) {
    return { ok: false, code: 'catalog_mismatch', reason: `Identidad divergente en oferta ${buyId}: esperado ${expectedCatalogId}, visto ${buyCard.key}.` };
  }
  const jokers = visibleAfterSell.jokers?.cards ?? [];
  const slots = visibleAfterSell.jokers?.limit ?? 5;
  const buyIsNegative = isNegativeJoker(buyCard);
  if (buyIsNegative && rejectNegativeBuyWhenFull && jokers.length >= slots) {
    return { ok: false, code: 'executor_negative_full_slot', reason: `BalatroBot bloquea Negativo tras venta (${jokers.length}/${slots}).` };
  }
  if (!buyIsNegative && jokers.length >= slots) {
    return { ok: false, code: 'no_slots_after_sell', reason: `Sin hueco disponible tras venta (${jokers.length}/${slots}).` };
  }
  const moneyAfterSell = Number(visibleAfterSell.money ?? 0);
  const buyPrice = Number(buyCard.cost?.buy ?? 0);
  const creditAfterSell = allowCreditCardDebt ? visibleCreditLimit(jokers) : 0;
  if (moneyAfterSell - buyPrice < -creditAfterSell) {
    return { ok: false, code: 'insufficient_money_after_sell', reason: `Saldo real tras venta insuficiente ($${moneyAfterSell} < $${buyPrice}, crédito -$${creditAfterSell}).` };
  }
  if (options.adaptedStateAfterSell && options.buyOfferId) {
    const h2Post = revalidateSwapPostSell(options.adaptedStateAfterSell, options.buyOfferId, expectedCatalogId, {
      rejectNegativeBuyWhenFull,
      allowCreditCardDebt,
    });
    if (!h2Post.ok) return h2Post;
  }
  return { ok: true, buyIdx, buyPrice, moneyAfterSell, moneyAfterBuy: moneyAfterSell - buyPrice };
}

/** Snapshot immutable post-sell inventory/money facts BEFORE running step 2 (buy),
 * so in-place mocks or subsequent state transitions cannot alias the pre-buy baseline. */
export function snapshotVisiblePostSell(visibleAfterSell) {
  const jokers = (visibleAfterSell?.jokers?.cards ?? []).map(c => ({
    id: c.id,
    cat: normalizeCanonicalJokerId(c.key ?? ''),
  }));
  return {
    jokerIds: new Set(jokers.map(j => j.id)),
    catalogCounts: jokers.reduce((acc, j) => {
      acc.set(j.cat, (acc.get(j.cat) ?? 0) + 1);
      return acc;
    }, new Map()),
    moneyAfterSell: Number(visibleAfterSell?.money),
  };
}

/** Confirm post-buy visible state after step 2 (buy) of a swap:
 * sold joker absent, a new joker instance appeared AND bought catalog count increased by +1,
 * bought offer disappeared from shop, and balance matches exact `moneyAfterSell - buyPrice`. */
export function confirmVisibleSwapPostBuy(postSellSnapshot, visibleAfterBuy, expected, options = {}) {
  const { sellId, buyId, boughtCatalogId, buyPrice } = expected;
  if (visibleAfterBuy?.state !== 'SHOP') {
    return { ok: false, code: 'not_in_shop', reason: `Fase tras compra es ${visibleAfterBuy?.state ?? '?'}, no SHOP.` };
  }
  const jokersAfter = visibleAfterBuy.jokers?.cards ?? [];
  const shopAfter = visibleAfterBuy.shop?.cards ?? [];
  const moneyAfterBuy = Number(visibleAfterBuy.money);
  if (!Number.isFinite(postSellSnapshot?.moneyAfterSell) || !Number.isFinite(moneyAfterBuy)) {
    return { ok: false, code: 'incomplete_state', reason: 'Saldo incompleto tras la compra para confirmar el swap.' };
  }
  if (jokersAfter.some(j => j.id === sellId)) {
    return { ok: false, code: 'sold_joker_still_present', reason: `Comodín vendido (id=${sellId}) sigue presente tras la compra.` };
  }
  const expectedCat = normalizeCanonicalJokerId(boughtCatalogId ?? '');
  const addedMatching = jokersAfter.filter(
    j => !postSellSnapshot.jokerIds.has(j.id) && (!expectedCat || normalizeCanonicalJokerId(j.key ?? '') === expectedCat),
  );
  const countBefore = expectedCat ? (postSellSnapshot.catalogCounts.get(expectedCat) ?? 0) : postSellSnapshot.jokerIds.size;
  const countAfter = expectedCat
    ? jokersAfter.filter(j => normalizeCanonicalJokerId(j.key ?? '') === expectedCat).length
    : jokersAfter.length;
  if (addedMatching.length !== 1 || countAfter !== countBefore + 1) {
    return {
      ok: false,
      code: 'bought_joker_missing',
      reason: `No se confirmó una nueva instancia de ${boughtCatalogId || buyId} (añadidas=${addedMatching.length}, conteo ${countBefore} -> ${countAfter}).`,
    };
  }
  if (shopAfter.some(c => c.id === buyId)) {
    return { ok: false, code: 'offer_still_present', reason: `La oferta comprada (id=${buyId}) sigue en tienda tras la compra.` };
  }
  const expectedMoneyAfterBuy = postSellSnapshot.moneyAfterSell - buyPrice;
  if (moneyAfterBuy !== expectedMoneyAfterBuy) {
    return {
      ok: false,
      code: 'money_mismatch',
      reason: `Saldo posterior divergente: esperado $${expectedMoneyAfterBuy} ($${postSellSnapshot.moneyAfterSell} - $${buyPrice}), observado $${moneyAfterBuy}.`,
      expectedMoneyAfterBuy,
      actualMoneyAfterBuy: moneyAfterBuy,
    };
  }
  if (options.adaptedStateAfterSell && options.adaptedStateAfterBuy && options.sellInstanceId && options.buyOfferId && boughtCatalogId) {
    const h2Confirm = confirmSwapPostBuy(options.adaptedStateAfterSell, options.adaptedStateAfterBuy, {
      sellInstanceId: options.sellInstanceId,
      buyOfferId: options.buyOfferId,
      boughtCatalogId,
      buyPrice,
    });
    if (!h2Confirm.ok) return h2Confirm;
  }
  return {
    ok: true,
    acquiredId: addedMatching[0].id,
    expectedMoneyAfterBuy,
    actualMoneyAfterBuy: moneyAfterBuy,
  };
}

/** Execute a verified 2-step structured swap (sell -> revalidate -> buy -> confirm), logging explicit divergence on failure. */
export async function executeStructuredSwap({ mapped, title, execStep, getVisible, getTracker, phaseA, writeRow, anomalies, step, swaps }) {
  await execStep(
    { method: 'sell', params: { joker: mapped.sell.joker }, reason: `Sweep Swap (1/2 venta): ${title || mapped.sell.catalogId || mapped.sell.id}.` },
    'swap_sell',
  );
  const afterSellVis = getVisible();
  const postSellSnapshot = snapshotVisiblePostSell(afterSellVis);
  const buyCardBeforeBuy = (afterSellVis?.shop?.cards ?? []).find(c => c.id === mapped.buy.id);
  const expectedBoughtCatalog = mapped.buy.catalogId || buyCardBeforeBuy?.key || '';
  let adaptedAfterSell = null;
  try {
    if (afterSellVis?.state === 'SHOP' && getTracker) {
      adaptedAfterSell = adaptLiveState(afterSellVis, getTracker(), { phaseA }).state;
    }
  } catch { /* fallback cleanly to direct visible revalidation */ }
  const postCheck = revalidateVisibleSwapPostSell(afterSellVis, mapped.buy.id, mapped.buy.catalogId, {
    adaptedStateAfterSell: adaptedAfterSell,
    buyOfferId: mapped.buy.offerId,
  });
  if (!postCheck.ok) {
    if (swaps) {
      swaps.orphanSells++;
      swaps.divergences++;
    }
    if (anomalies) {
      anomalies.push({
        kind: 'orphan_sell',
        step,
        ante: afterSellVis?.ante_num ?? 0,
        money: afterSellVis?.money ?? 0,
        detail: `Divergencia post-venta (${postCheck.code}): ${postCheck.reason}`,
      });
    }
    if (writeRow) {
      writeRow({
        type: 'swap_divergence',
        step,
        sell: mapped.sell,
        buy: mapped.buy,
        code: postCheck.code,
        reason: postCheck.reason,
        moneyAfterSell: afterSellVis?.money ?? null,
      });
    }
    return { completed: false, orphanSell: true, postCheck };
  }
  await execStep(
    { method: 'buy', params: { card: postCheck.buyIdx }, reason: `Sweep Swap (2/2 compra): ${title || mapped.buy.catalogId || mapped.buy.id}.` },
    'swap_buy',
  );
  const afterBuyVis = getVisible();
  let adaptedAfterBuy = null;
  try {
    if (afterBuyVis?.state === 'SHOP' && getTracker) {
      adaptedAfterBuy = adaptLiveState(afterBuyVis, getTracker(), { phaseA }).state;
    }
  } catch { /* fallback cleanly to direct visible confirmation */ }
  const postBuyCheck = confirmVisibleSwapPostBuy(
    postSellSnapshot,
    afterBuyVis,
    {
      sellId: mapped.sell.id,
      buyId: mapped.buy.id,
      boughtCatalogId: expectedBoughtCatalog,
      buyPrice: postCheck.buyPrice,
    },
    {
      adaptedStateAfterSell: adaptedAfterSell,
      adaptedStateAfterBuy: adaptedAfterBuy,
      sellInstanceId: mapped.sell.offerId,
      buyOfferId: mapped.buy.offerId,
    },
  );
  if (!postBuyCheck.ok) {
    if (swaps) {
      swaps.orphanSells++;
      swaps.divergences++;
    }
    if (anomalies) {
      anomalies.push({
        kind: 'swap_post_buy_divergence',
        step,
        ante: afterBuyVis?.ante_num ?? 0,
        money: afterBuyVis?.money ?? 0,
        detail: `Divergencia post-compra (${postBuyCheck.code}): ${postBuyCheck.reason}`,
      });
    }
    if (writeRow) {
      writeRow({
        type: 'swap_post_buy_divergence',
        step,
        sell: mapped.sell,
        buy: { ...mapped.buy, card: postCheck.buyIdx },
        code: postBuyCheck.code,
        reason: postBuyCheck.reason,
        moneyAfter: afterBuyVis?.money ?? null,
      });
    }
    return { completed: false, orphanSell: true, postCheck, postBuyCheck };
  }
  if (swaps) swaps.completed++;
  if (writeRow) {
    writeRow({
      type: 'swap_confirmed',
      step,
      sell: mapped.sell,
      buy: { ...mapped.buy, card: postCheck.buyIdx },
      acquiredId: postBuyCheck.acquiredId,
      moneyAfter: afterBuyVis?.money ?? null,
    });
  }
  return { completed: true, orphanSell: false, postCheck, postBuyCheck };
}

/** BalatroBot only supports buy then use (rejecting buy_use on full tray) and its
 * v1.5.2 buy.lua:134 also rejects legal NEGATIVE jokers when joker slots are full.
 * On `consumables_full`, evaluates `planTrayRelease` first (max 1 release per offer,
 * refreshing state and verifying offer presence before re-consulting). If no safe
 * release is possible, logs explicit impossibility (`blockedBy` + `releaseReason`)
 * and re-consults once without consumable offers for the next executable alternative. */
export async function consultSweepShop(
  advisor,
  visible,
  tracker,
  exploreContext = undefined,
  dpVisitHistory = undefined,
  releaseOptions = undefined,
) {
  const consultOpts = (exploreContext || dpVisitHistory)
    ? {
        ...(exploreContext ? { exploreContext } : {}),
        ...(dpVisitHistory ? { dpVisitHistory } : {}),
      }
    : undefined;
  const firstStart = performance.now();
  const advice = await advisor.consult(visible, tracker, consultOpts);
  const firstElapsedMs = Number.isFinite(advice.elapsedMs) ? advice.elapsedMs : (performance.now() - firstStart);
  const action = advice.action;
  if (advice.status !== 'ready') {
    return { advice, blocked: null, blockedBy: null, releaseReason: null, trayRelease: null };
  }
  const retryBudgetMs = Math.max(0, Math.floor(32 - firstElapsedMs));
  const retryOpts = {
    ...(exploreContext ? { exploreContext: { ...exploreContext, disabled: true } } : {}),
    ...(dpVisitHistory ? { dpVisitHistory } : {}),
    selectiveSimBudgetMs: retryBudgetMs,
  };
  const bridgeSupportsDirectBuyUse = releaseOptions?.bridgeSupportsDirectBuyUse === true;
  const bridgeSupportsNegativeFullSlot = releaseOptions?.bridgeSupportsNegativeFullSlot === true;
  if (action?.method === 'swap' && action.sell && action.buy) {
    const pre = validateVisibleSwapPreSell(visible, action.sell.id, action.buy.id, {
      rejectNegativeBuyWhenFull: !bridgeSupportsNegativeFullSlot,
    });
    if (!pre.ok && pre.code === 'executor_negative_full_slot') {
      const cards = (visible.shop?.cards ?? []).filter(c => !isNegativeJoker(c));
      const filtered = { ...visible, shop: { ...visible.shop, cards, count: cards.length } };
      return { advice: await advisor.consult(filtered, tracker, retryOpts), blocked: advice, blockedBy: 'api_negative_full_slot', releaseReason: null, trayRelease: null };
    }
    return { advice, blocked: null, blockedBy: null, releaseReason: null, trayRelease: null };
  }
  const isBuyConsumableMethod = action?.method === 'buy' || action?.method === 'buy_and_use';
  if (!isBuyConsumableMethod || action.area !== 'card') {
    return { advice, blocked: null, blockedBy: null, releaseReason: null, trayRelease: null };
  }
  const target = visible.shop?.cards?.find(c => c.id === action.id);
  const wantsDirectUse = action.method === 'buy_and_use' || action.kind === 'buy_use';
  if (target && isConsumable(target) && trayFull(visible)) {
    if (
      (bridgeSupportsDirectBuyUse && wantsDirectUse && isDirectlyUsableShopConsumable(target, visible))
      || (bridgeSupportsNegativeFullSlot && isNegativeConsumable(target))
    ) {
      return { advice, blocked: null, blockedBy: null, releaseReason: null, trayRelease: null };
    }
    const releasedOfferIds = releaseOptions?.releasedOfferIds;
    const alreadyReleased = Boolean(releasedOfferIds?.has(target.id));
    const releasePlan = alreadyReleased
      ? {
          status: 'impossible',
          kind: 'none',
          action: null,
          releaseReason: 'max_release_per_offer_reached',
          detail: `Límite de 1 liberación por oferta alcanzado (offerId=${target.id}); se evita bucle.`,
          evaluatedMs: 0,
        }
      : planTrayRelease(visible, target, {
          bridgeSupportsConsumableSell: releaseOptions?.bridgeSupportsConsumableSell === true,
          demonstratedNetBenefit: releaseOptions?.demonstratedNetBenefit,
          allowConservativeTowerSale: releaseOptions?.allowConservativeTowerSale === true,
          targetMarginOverHold: releaseOptions?.targetMarginOverHold,
        });

    if (releasePlan.status === 'release' && typeof releaseOptions?.executeRelease === 'function') {
      releasedOfferIds?.add(target.id);
      const afterRelease = await releaseOptions.executeRelease(releasePlan.action, releasePlan);
      const refreshedVisible = afterRelease?.visible ?? visible;
      const refreshedTracker = afterRelease?.tracker ?? tracker;
      const stillInShop = refreshedVisible?.state === 'SHOP'
        || (!refreshedVisible?.state && Array.isArray(refreshedVisible?.shop?.cards));
      const trayNowHasRoom = !trayFull(refreshedVisible);
      const offerStillPresent = stillInShop
        && Boolean((refreshedVisible.shop?.cards ?? []).some(c => c.id === target.id));
      if (!stillInShop) {
        return {
          advice: { status: 'not_applicable', action: null, elapsedMs: 0 },
          blocked: advice,
          blockedBy: 'consumables_full',
          releaseReason: 'left_shop_after_release',
          trayRelease: {
            attempted: true,
            executed: true,
            kind: releasePlan.kind,
            action: releasePlan.action,
            releaseReason: releasePlan.releaseReason,
            outcome: 'left_shop_after_release',
            offerStillPresent: false,
            trayNowHasRoom,
            evaluatedMs: releasePlan.evaluatedMs,
            totalElapsedMs: advice.elapsedMs ?? 0,
          },
          refreshedVisible,
          refreshedTracker,
        };
      }
      if (offerStillPresent && trayNowHasRoom) {
        const nextAdvice = await advisor.consult(refreshedVisible, refreshedTracker, retryOpts);
        return {
          advice: nextAdvice,
          blocked: advice,
          blockedBy: 'consumables_full',
          releaseReason: releasePlan.releaseReason,
          trayRelease: {
            attempted: true,
            executed: true,
            kind: releasePlan.kind,
            action: releasePlan.action,
            releaseReason: releasePlan.releaseReason,
            outcome: 'released_and_reconsulted',
            offerStillPresent: true,
            trayNowHasRoom: true,
            evaluatedMs: releasePlan.evaluatedMs,
            totalElapsedMs: (advice.elapsedMs ?? 0) + (nextAdvice.elapsedMs ?? 0),
          },
          refreshedVisible,
          refreshedTracker,
        };
      }
      const outcome = !offerStillPresent ? 'offer_disappeared_after_release' : 'tray_still_full_after_release';
      const retryVis = trayNowHasRoom
        ? refreshedVisible
        : {
            ...refreshedVisible,
            shop: {
              ...refreshedVisible.shop,
              cards: (refreshedVisible.shop?.cards ?? []).filter(c => !isConsumable(c)),
              count: (refreshedVisible.shop?.cards ?? []).filter(c => !isConsumable(c)).length,
            },
          };
      const nextAdvice = await advisor.consult(retryVis, refreshedTracker, retryOpts);
      return {
        advice: nextAdvice,
        blocked: advice,
        blockedBy: 'consumables_full',
        releaseReason: outcome,
        trayRelease: {
          attempted: true,
          executed: true,
          kind: releasePlan.kind,
          action: releasePlan.action,
          releaseReason: releasePlan.releaseReason,
          outcome,
          offerStillPresent,
          trayNowHasRoom,
          evaluatedMs: releasePlan.evaluatedMs,
          totalElapsedMs: (advice.elapsedMs ?? 0) + (nextAdvice.elapsedMs ?? 0),
        },
        refreshedVisible,
        refreshedTracker,
      };
    }

    const cards = visible.shop.cards.filter(c => !isConsumable(c));
    const filtered = { ...visible, shop: { ...visible.shop, cards, count: cards.length } };
    const fallbackAdvice = await advisor.consult(filtered, tracker, retryOpts);
    const effectiveReason = releasePlan.status === 'release' ? 'no_release_executor' : releasePlan.releaseReason;
    return {
      advice: fallbackAdvice,
      blocked: advice,
      blockedBy: 'consumables_full',
      releaseReason: effectiveReason,
      trayRelease: {
        attempted: false,
        executed: false,
        status: releasePlan.status,
        kind: releasePlan.kind,
        releaseReason: effectiveReason,
        detail: releasePlan.detail,
        ...(releasePlan.protectedReasons ? { protectedReasons: releasePlan.protectedReasons } : {}),
        evaluatedMs: releasePlan.evaluatedMs,
        totalElapsedMs: (advice.elapsedMs ?? 0) + (fallbackAdvice.elapsedMs ?? 0),
      },
    };
  }
  if (target && isNegativeJoker(target) && jokersFull(visible) && !bridgeSupportsNegativeFullSlot) {
    const cards = visible.shop.cards.filter(c => !isNegativeJoker(c));
    const filtered = { ...visible, shop: { ...visible.shop, cards, count: cards.length } };
    return { advice: await advisor.consult(filtered, tracker, retryOpts), blocked: advice, blockedBy: 'api_negative_full_slot', releaseReason: null, trayRelease: null };
  }
  return { advice, blocked: null, blockedBy: null, releaseReason: null, trayRelease: null };
}

/** Map an Advisor shop response to a concrete BalatroBot RPC action (or null if compare/unavailable/unmapped). */
export function mapAdvisorShopAction(advice, visible, options = {}) {
  if (!advice || advice.status !== 'ready' || !advice.action?.method) return null;
  const { method, area, id, kind } = advice.action;
  if (method === 'next_round') return { method: 'next_round', params: {}, followUpUse: false };
  if (method === 'reroll') {
    const cost = visible.round?.reroll_cost ?? 5;
    const credit = visibleCreditLimit(visible.jokers?.cards);
    if ((visible.money ?? 0) - cost < -credit) return null;
    return { method: 'reroll', params: {}, followUpUse: false };
  }
  if (method === 'swap') {
    const sellRef = advice.action.sell;
    const buyRef = advice.action.buy;
    if (!sellRef || !buyRef || !Number.isSafeInteger(sellRef.id) || !Number.isSafeInteger(buyRef.id)) return null;
    const validation = validateVisibleSwapPreSell(visible, sellRef.id, buyRef.id, {
      remainingShopSteps: options.remainingShopSteps,
      adaptedState: options.adaptedState,
      sellOfferId: sellRef.offerId,
      buyOfferId: buyRef.buyOfferId ?? buyRef.offerId,
      rejectNegativeBuyWhenFull: options.bridgeSupportsNegativeFullSlot !== true,
    });
    if (!validation.ok) return null;
    return {
      method: 'swap',
      sell: { joker: validation.sellIdx, id: sellRef.id, offerId: sellRef.offerId, catalogId: sellRef.catalogId },
      buy: { card: validation.buyIdx, id: buyRef.id, offerId: buyRef.offerId, catalogId: buyRef.catalogId },
      followUpUse: false,
      validation,
    };
  }
  if (method === 'buy' || method === 'buy_and_use') {
    const map = { card: 'shop', voucher: 'vouchers', pack: 'packs' };
    const areaKey = map[area];
    if (!areaKey) return null;
    const cards = visible[areaKey]?.cards ?? [];
    const idx = cards.findIndex(c => c.id === id);
    if (idx < 0) return null;
    const price = cards[idx]?.cost?.buy ?? 0;
    const credit = visibleCreditLimit(visible.jokers?.cards);
    if ((visible.money ?? 0) - price < -credit) return null;
    const wantsDirectUse = method === 'buy_and_use' || kind === 'buy_use';
    if (area === 'card' && isConsumable(cards[idx])) {
      if (options.bridgeSupportsDirectBuyUse === true && wantsDirectUse && isDirectlyUsableShopConsumable(cards[idx], visible)) {
        return { method: 'buy', params: { card: idx, use: true }, followUpUse: false };
      }
      if (trayFull(visible) && !(options.bridgeSupportsNegativeFullSlot === true && isNegativeConsumable(cards[idx]))) {
        if (typeof options.onBlocked === 'function') {
          options.onBlocked({
            blockedBy: 'consumables_full',
            trayRelease: planTrayRelease(visible, cards[idx], options),
          });
        }
        return null;
      }
    }
    if (area === 'card' && isNegativeJoker(cards[idx]) && jokersFull(visible) && options.bridgeSupportsNegativeFullSlot !== true) return null;
    return { method: 'buy', params: { [area]: idx }, followUpUse: wantsDirectUse };
  }
  if (method === 'sell') {
    const map = { joker: 'jokers', consumable: 'consumables' };
    const areaKey = map[area];
    if (!areaKey) return null;
    if (area === 'consumable' && options.bridgeSupportsConsumableSell !== true) {
      if (typeof options.onBlocked === 'function') {
        options.onBlocked({ blockedBy: 'bridge_consumable_sell_uncertified', trayRelease: null });
      }
      return null;
    }
    const cards = visible[areaKey]?.cards ?? [];
    const idx = cards.findIndex(c => c.id === id);
    if (idx < 0) return null;
    if (area === 'joker' && isEternalCard(cards[idx])) return null;
    return { method: 'sell', params: { [area]: idx }, followUpUse: false };
  }
  return null;
}

// The RPC can encode a redeemed voucher with an empty string.
export const shopInterestCeiling = visible => 5 * interestCap(Object.keys(visible.used_vouchers ?? {}));
export const isSurplusHold = visible => {
  const cashScalers = (visible.jokers?.cards ?? []).some(j => j.key === 'j_bull' || j.key === 'j_bootstraps');
  return !cashScalers && visible.money >= 35 && visible.money > shopInterestCeiling(visible);
};

/** Legacy compatibility for run-diagnosis-1.5 only.
 * Deterministic tie-breaker when Advisor explicitly asks the user to spend surplus cash ("Aprovecha el excedente...").
 * Always logged as compare_stall so the sweep never hides indecisive compare responses, while letting runs reach Antes 4–8. */
export function resolveSurplusCompareFallback(advice, visible) {
  const title = String(advice?.advice?.shop?.title ?? '');
  if (advice?.action?.kind !== 'compare' || !/excedente|jefe final/i.test(title)) return null;
  const money = visible.money ?? 0;
  const cap = shopInterestCeiling(visible);
  const surplus = /jefe final/i.test(title) ? money : Math.max(0, money - cap);
  if (surplus <= 0) return null;
  const hasSlot = (visible.jokers?.cards?.length ?? 0) < (visible.jokers?.limit ?? 5);
  const ownsStencil = (visible.jokers?.cards ?? []).some(j => j.key === 'j_stencil');
  if (hasSlot && !ownsStencil) {
    const jIdx = (visible.shop?.cards ?? []).findIndex(c => c.set === 'JOKER' && (c.cost?.buy ?? Infinity) <= surplus && c.key !== 'j_credit_card');
    if (jIdx >= 0) return { method: 'buy', params: { card: jIdx }, followUpUse: false, label: `surplus-buy:${visible.shop.cards[jIdx].key}` };
  }
  const pIdx = (visible.packs?.cards ?? []).findIndex(c => {
    if ((c.cost?.buy ?? Infinity) > surplus) return false;
    const key = c.key ?? '';
    if (/^p_standard/.test(key)) return false;
    if (/^p_buffoon/.test(key) && !hasSlot) return false;
    if (/^p_spectral/.test(key) && !hasSlot && (visible.ante_num ?? 1) >= 7) return false;
    return true;
  });
  if (pIdx >= 0) return { method: 'buy', params: { pack: pIdx }, followUpUse: false, label: `surplus-pack:${visible.packs.cards[pIdx].key}` };
  const rerollCost = visible.round?.reroll_cost ?? 5;
  if (rerollCost <= surplus && rerollCost <= 7) {
    return { method: 'reroll', params: {}, followUpUse: false, label: `surplus-reroll:$${rerollCost}` };
  }
  return null;
}

const RED_CARD_TOP_BUFFOON_JOKERS = new Set([
  'j_blueprint', 'j_brainstorm', 'j_triboulet', 'j_yorick', 'j_canio', 'j_caino', 'j_chicot', 'j_perkeo',
  'j_cavendish', 'j_hologram', 'j_constellation', 'j_card_sharp', 'j_blackboard', 'j_baseball', 'j_ramen',
  'j_stencil', 'j_drivers_license', 'j_steel_joker', 'j_lucky_cat', 'j_glass', 'j_acrobat',
  'j_duo', 'j_trio', 'j_family', 'j_order', 'j_tribe', 'j_throwback', 'j_campfire',
  'j_ancient', 'j_bloodstone', 'j_baron', 'j_photograph', 'j_hanging_chad', 'j_sock_and_buskin',
]);

const RED_CARD_SOLID_OPEN_SLOT_JOKERS = new Set([
  'j_supernova', 'j_fortune_teller', 'j_green_joker', 'j_ride_the_bus', 'j_red_card',
  'j_spare_trousers', 'j_trousers', 'j_flash', 'j_bootstraps', 'j_swashbuckler',
  'j_castle', 'j_runner', 'j_wee', 'j_blue_joker', 'j_stuntman', 'j_bull',
  'j_gros_michel', 'j_abstract', 'j_mystic_summit', 'j_half', 'j_misprint',
  'j_fibonacci', 'j_onyx_agate', 'j_arrowhead',
]);

const RED_CARD_EARLY_ECON_JOKERS = new Set([
  'j_golden', 'j_rocket', 'j_mail', 'j_cloud_9', 'j_to_the_moon', 'j_delayed_grat', 'j_trading',
]);

const RED_CARD_EARLY_SURVIVAL_JOKERS = new Set([
  'j_popcorn', 'j_jolly', 'j_mad', 'j_zany', 'j_droll', 'j_crazy',
  'j_even_steven', 'j_smiley', 'j_scholar', 'j_riff_raff',
]);

function hasActiveVisibleJoker(visible, ...keys) {
  const target = new Set(keys);
  return (visible?.jokers?.cards ?? []).some(
    j => j && target.has(j.key)
      && !j.state?.hidden
      && !(Array.isArray(j.state) && j.state.includes('HIDDEN'))
      && !j.state?.debuff
      && !(Array.isArray(j.state) && j.state.includes('DEBUFF'))
      && !/All abilities are disabled/i.test(String(j.value?.effect ?? '')),
  );
}

export function buildHandsForRedCard(visible, precomputedIntent = null) {
  const intent = precomputedIntent ?? classifyVisibleHandIntent(visible);
  return new Set(intent.onBuild.map(id => HAND_ID_TO_BALATRO_NAME[id]).filter(Boolean));
}

const STANDARD_BUILDABLE_HAND_IDS = new Set(['two_pair', 'pair', 'flush', 'full_house']);

function scoreCelestialChoiceByIntent(planetKey, intent, backedRankMap, rankedIndexMap) {
  const handId = PLANET_CATALOG_TO_HAND_ID[planetKey];
  if (!handId) return -1;
  const backed = backedRankMap.get(handId);
  if (backed) {
    // Backed candidates strictly outrank unbacked hands (anti-level-loop protects backed Pair/Two Pair over 0-use Neptune L5/0).
    // Ordered by level DESC, tiebroken by uses DESC; only exact level+uses ties consult buildable hand preference.
    return 1_000_000 + backed.stat.level * 10_000 + backed.stat.uses * 100
      + (STANDARD_BUILDABLE_HAND_IDS.has(handId) ? 4 : 0);
  }
  const rankIdx = rankedIndexMap.get(handId);
  const stat = rankIdx !== undefined ? intent.ranked[rankIdx] : null;
  return (stat ? stat.level * 100 + stat.uses * 10 : 0)
    + (STANDARD_BUILDABLE_HAND_IDS.has(handId) ? 4 : 0);
}

function scoreStandardPackCard(c, visible = null) {
  let s = 0;
  const seal = String(c?.modifier?.seal ?? 'NONE').toUpperCase();
  const enh = String(c?.modifier?.enhancement ?? 'NONE').toUpperCase();
  const ed = String(c?.modifier?.edition ?? 'NONE').toUpperCase();
  const rank = String(c?.value?.rank ?? '').toUpperCase();
  if (seal === 'BLUE') s += 100;
  else if (seal === 'PURPLE') s += 80;
  else if (seal === 'RED') s += 75;
  else if (seal === 'GOLD') s += 55;
  if (enh === 'STEEL') s += 50;
  else if (enh === 'GLASS') s += 45;
  else if (enh === 'LUCKY' || enh === 'MULT') s += 20;
  else if (enh === 'BONUS' || enh === 'GOLD' || enh === 'WILD' || enh === 'STONE') s += 10;
  if (ed === 'POLYCHROME') s += 60;
  else if (ed === 'HOLO' || ed === 'HOLOGRAPHIC') s += 35;
  else if (ed === 'FOIL') s += 20;
  if (visible) {
    if (enh === 'LUCKY' && hasActiveVisibleJoker(visible, 'j_lucky_cat', 'lucky_cat')) s += 55;
    if (enh === 'STONE' && hasActiveVisibleJoker(visible, 'j_stone', 'stone')) s += 45;
    if (enh !== 'NONE' && hasActiveVisibleJoker(visible, 'j_vampire', 'vampire', 'j_drivers_license', 'drivers_license')) s += 30;
    if (rank === 'K' && hasActiveVisibleJoker(visible, 'j_baron', 'baron')) s += 40;
    if ((rank === 'K' || rank === 'Q') && hasActiveVisibleJoker(visible, 'j_triboulet', 'triboulet')) s += 35;
    if (['J', 'Q', 'K'].includes(rank) && hasActiveVisibleJoker(visible, 'j_caino', 'j_canio', 'caino', 'canio')) s += 25;
    if (rank === '2' && hasActiveVisibleJoker(visible, 'j_wee', 'wee')) s += 35;
    if (hasActiveVisibleJoker(visible, 'j_blue_joker', 'blue_joker')) s += 5;
  }
  return s;
}

const BUFFOON_TOP_XMULT_KEYS = new Set([
  'j_blueprint', 'j_brainstorm', 'j_triboulet', 'j_yorick', 'j_canio', 'j_caino',
  'j_cavendish', 'j_card_sharp', 'j_blackboard',
  'j_ramen', 'j_photograph', 'j_hanging_chad', 'j_drivers_license', 'j_steel_joker',
  'j_duo', 'j_trio', 'j_family', 'j_order', 'j_tribe',
]);
const BUFFOON_X1_RAMP_XMULT_KEYS = new Set([
  'j_constellation', 'j_hologram', 'j_campfire', 'j_lucky_cat', 'j_glass',
]);
const BUFFOON_CHIPS_PROVIDER_KEYS = new Set([
  'j_banner', 'j_blue_joker', 'j_runner', 'j_stuntman', 'j_bull',
  'j_castle', 'j_square', 'j_wee', 'j_sly', 'j_wily', 'j_clever', 'j_devious', 'j_crafty',
  'j_odd_todd', 'j_scary_face', 'j_arrowhead', 'j_walkie_talkie', 'j_hiker', 'j_stone',
]);
const BUFFOON_SCALING_KEYS = new Set([
  'j_supernova', 'j_fortune_teller', 'j_green_joker', 'j_ride_the_bus', 'j_red_card',
  'j_spare_trousers', 'j_trousers', 'j_runner', 'j_wee', 'j_square', 'j_bull',
  'j_bootstraps', 'j_blue_joker', 'j_vampire', 'j_castle', 'j_flash', 'j_throwback', 'j_acrobat',
]);
const BUFFOON_STRONG_ECON_KEYS = new Set([
  'j_golden', 'j_rocket', 'j_mail', 'j_cloud_9', 'j_to_the_moon', 'j_delayed_grat', 'j_trading', 'j_riff_raff',
]);
const BUFFOON_WEAK_UTILITY_KEYS = new Set([
  'j_business', 'j_egg', 'j_faceless', 'j_hallucination', 'j_cartomancer',
  'j_reserved_parking', 'j_credit_card', 'j_juggler', 'j_drunkard',
  'j_chaos', 'j_splash', 'j_diet_cola', 'j_vagabond', 'j_seance', 'j_sixth_sense',
  'j_pareidolia', 'j_four_fingers', 'j_shortcut', 'j_mr_bones', 'j_matador',
]);
const BUFFOON_DECAYING_KEYS = new Set(['j_ice_cream', 'j_popcorn', 'j_gros_michel', 'j_selzer', 'j_turtle_bean']);

const BUFFOON_HAND_SPECIFIC_JOKERS = Object.freeze({
  j_jolly: ['Pair', 'Two Pair', 'Three of a Kind', 'Full House', 'Four of a Kind', 'Five of a Kind', 'Flush House', 'Flush Five'],
  j_sly: ['Pair', 'Two Pair', 'Three of a Kind', 'Full House', 'Four of a Kind', 'Five of a Kind', 'Flush House', 'Flush Five'],
  j_mad: ['Two Pair', 'Full House', 'Flush House'],
  j_clever: ['Two Pair', 'Full House', 'Flush House'],
  j_zany: ['Three of a Kind', 'Full House', 'Four of a Kind', 'Five of a Kind', 'Flush House', 'Flush Five'],
  j_wily: ['Three of a Kind', 'Full House', 'Four of a Kind', 'Five of a Kind', 'Flush House', 'Flush Five'],
  j_crazy: ['Straight', 'Straight Flush'],
  j_devious: ['Straight', 'Straight Flush'],
  j_droll: ['Flush', 'Straight Flush', 'Flush House', 'Flush Five'],
  j_crafty: ['Flush', 'Straight Flush', 'Flush House', 'Flush Five'],
});

function isHandActiveForBuffoon(visible, handName) {
  const h = visible?.hands?.[handName];
  if (!h) return false;
  return Number(h.level ?? 1) >= 3 || Number(h.played ?? 0) >= 5;
}

function isHandSpecificFlatOffBuild(key, visible, ante) {
  if (ante < 4) return false;
  const handsList = BUFFOON_HAND_SPECIFIC_JOKERS[key];
  if (!handsList || !visible?.hands || Object.keys(visible.hands).length === 0) return false;
  return handsList.every(name => {
    const h = visible.hands[name];
    return !h || (Number(h.played ?? 0) === 0 && Number(h.level ?? 1) <= 1);
  });
}

function parseTurtleBeanHandSizeBonus(card, isOwned) {
  const eff = String(card?.value?.effect ?? '');
  const m = /\+(\d+)\s+hand\s+size/i.exec(eff);
  const hSize = m ? Number(m[1]) : (!isOwned ? 5 : 0);
  return Number.isFinite(hSize) && hSize >= 2 ? hSize * 35 : 0;
}

function isActiveChipsProvider(j, visible, ante) {
  if (!j || j.state?.hidden) return false;
  if (String(j.modifier?.edition ?? '').toUpperCase() === 'FOIL') return true;
  if (!BUFFOON_CHIPS_PROVIDER_KEYS.has(j.key)) return false;
  if (isHandSpecificFlatOffBuild(j.key, visible, ante)) return false;
  return true;
}

function parseVisibleCounterBonus(card, visible = null) {
  const eff = String(card?.value?.effect ?? '');
  let bonus = 0;
  if (eff) {
    const xMatch = /Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff) ?? /^X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff);
    if (xMatch) {
      const x = Number(xMatch[1]);
      if (Number.isFinite(x) && x > 1.05) bonus += Math.min(450, Math.round((x - 1) * 180));
    }
    const mMatch = /Currently\s+\+(\d+)\s+Mult/i.exec(eff);
    if (mMatch) {
      const m = Number(mMatch[1]);
      if (Number.isFinite(m) && m > 0) bonus += Math.min(260, m * 5);
    }
    const cMatch = /Currently\s+\+(\d+)\s+Chips/i.exec(eff);
    if (cMatch) {
      const c = Number(cMatch[1]);
      if (Number.isFinite(c) && c > 0) bonus += Math.min(180, Math.round(c * 0.9));
    }
  }
  if (bonus === 0 && card?.key === 'j_supernova' && visible?.hands) {
    const maxPlayed = Math.max(
      0,
      ...Object.values(visible.hands).map(h => Number(h?.played ?? 0)).filter(Number.isFinite),
    );
    if (maxPlayed > 0) bonus += Math.min(260, maxPlayed * 5);
  }
  if (bonus === 0 && card?.key === 'j_banner') {
    const discards = Math.max(2, Number(visible?.round?.discards_left ?? 3));
    bonus += Math.min(180, Math.round(discards * 30 * 0.9));
  }
  return bonus;
}

function countOwnedUncommons(visible, excludeIdx = -1) {
  const jokers = visible.jokers?.cards ?? [];
  let count = 0;
  for (let i = 0; i < jokers.length; i++) {
    if (i === excludeIdx) continue;
    const j = jokers[i];
    if (!j || j.state?.hidden) continue;
    const canon = normalizeCanonicalJokerId(j.key ?? '');
    if (ALL_JOKER_FACTS[canon]?.rarity === 2) count++;
  }
  return count;
}

export function scoreBuffoonSwapJoker(card, visible, { isOwned = false, ownedIdx = -1 } = {}) {
  if (!card || card.state?.hidden) return 0;
  const key = String(card.key ?? '');
  const ante = Number(visible.ante_num ?? 1);
  const ed = String(card.modifier?.edition ?? 'NONE').toUpperCase();
  let score = 320;

  if (key === 'j_baseball') {
    const unc = countOwnedUncommons(visible, isOwned ? ownedIdx : -1);
    score = unc >= 2 ? 930 : unc === 1 ? 660 : 120;
  } else if (key === 'j_luchador') {
    // Protect owned Luchador from accidental Buffoon auto-sell before an upcoming boss.
    score = isOwned ? 700 : 200;
  } else if (key === 'j_erosion') {
    const deckSize = (visible.cards?.count ?? visible.cards?.cards?.length ?? 52) + (visible.hand?.cards?.length ?? 0);
    score = deckSize < 48 ? 620 : 140;
  } else if (key === 'j_baron') {
    score = 210;
  } else if (BUFFOON_TOP_XMULT_KEYS.has(key)) {
    const hiIdx = HIGH_PRIORITY_JOKERS.indexOf(key);
    score = hiIdx >= 0 ? 960 - Math.min(120, hiIdx * 5) : 840;
  } else if (BUFFOON_X1_RAMP_XMULT_KEYS.has(key)) {
    score = isOwned ? 680 : ante >= 7 ? 360 : ante >= 5 ? 540 : 760;
  } else if (BUFFOON_SCALING_KEYS.has(key)) {
    score = ante >= 6 && !isOwned ? 460 : 620;
  } else if (BUFFOON_DECAYING_KEYS.has(key)) {
    const emptyBoardEarly = !isOwned && ante <= 2 && (visible.jokers?.cards?.length ?? 0) === 0;
    score = ante >= 5 ? 240 : emptyBoardEarly ? 420 : 380;
    if (key === 'j_turtle_bean') score += parseTurtleBeanHandSizeBonus(card, isOwned);
  } else if (BUFFOON_STRONG_ECON_KEYS.has(key)) {
    score = ante >= 5 ? 190 : 380;
  } else if (BUFFOON_WEAK_UTILITY_KEYS.has(key)) {
    const straightActive = isHandActiveForBuffoon(visible, 'Straight')
      || isHandActiveForBuffoon(visible, 'Straight Flush')
      || hasActiveVisibleJoker(visible, 'j_runner', 'runner')
      || hasActiveVisibleJoker(visible, 'j_order', 'order');
    const flushActive = isHandActiveForBuffoon(visible, 'Flush')
      || isHandActiveForBuffoon(visible, 'Straight Flush')
      || hasActiveVisibleJoker(visible, 'j_tribe', 'tribe');
    if ((key === 'j_shortcut' && straightActive) || (key === 'j_four_fingers' && (straightActive || flushActive))) {
      score = isOwned ? 520 : 420;
    } else {
      score = ante >= 4 ? 170 : 280;
    }
  } else if (LOW_PRIORITY_BUFFOON_JOKERS.has(key)) {
    score = 130;
  } else if (isHandSpecificFlatOffBuild(key, visible, ante)) {
    score = 140;
  } else {
    const hiIdx = HIGH_PRIORITY_JOKERS.indexOf(key);
    if (hiIdx >= 0) score = 460 - Math.min(120, hiIdx * 2);
  }

  if (key !== 'j_baseball' && hasActiveVisibleJoker(visible, 'j_baseball', 'baseball')) {
    const canon = normalizeCanonicalJokerId(key);
    if (ALL_JOKER_FACTS[canon]?.rarity === 2) score += 220;
  }

  if (ed === 'POLYCHROME') score += 240;
  else if (ed === 'HOLO' || ed === 'HOLOGRAPHIC') score += 100;
  else if (ed === 'FOIL') score += 50;
  if (isOwned) score += parseVisibleCounterBonus(card, visible);
  return score;
}

/** Deterministic zero-token booster pack chooser for Tier-0 White Stake sweeps. */
export function pickDeterministicPack(visible, options = {}) {
  const packCards = visible.pack?.cards ?? [];
  const hand = visible.hand?.cards ?? [];
  if (!packCards.length) return { method: 'pack', params: { skip: true }, reason: 'Sweep: sobre vacío, omitir.' };

  const hasRedCard = hasActiveVisibleJoker(visible, 'j_red_card', 'red_card');
  const bridgeSupportsBoosterSell = options.bridgeSupportsBoosterSell !== false;

  const blackHole = packCards.findIndex(c => c.key === 'c_black_hole' && !c.state?.hidden);
  if (blackHole >= 0) return { method: 'pack', params: { card: blackHole }, reason: 'Agujero negro visible. Sube un nivel a todas las manos.' };
  const firstSet = packCards[0]?.set;
  // 1. Celestial Pack: shared hand-intent classification (anti-level-loop, backed level->uses order, Constellation & Red Card synergies).
  if (packCards.every(c => c.set === 'PLANET')) {
    const intent = classifyVisibleHandIntent(visible);
    const backedRankMap = new Map(intent.backed.map((stat, idx) => [stat.handId, { stat, idx }]));
    const rankedIndexMap = new Map(intent.ranked.map((stat, idx) => [stat.handId, idx]));
    const hasConstellation = hasActiveVisibleJoker(visible, 'j_constellation', 'constellation');
    if (hasRedCard && !hasConstellation) {
      const onBuildHands = buildHandsForRedCard(visible, intent);
      let bestIdx = -1, bestScore = -1;
      for (let i = 0; i < packCards.length; i++) {
        const hName = PLANET_TO_HAND[packCards[i].key];
        if (!onBuildHands.has(hName)) continue;
        const score = scoreCelestialChoiceByIntent(packCards[i].key, intent, backedRankMap, rankedIndexMap);
        if (score > bestScore) { bestScore = score; bestIdx = i; }
      }
      if (bestIdx < 0) {
        return { method: 'pack', params: { skip: true }, reason: 'Sweep Celestial (Red Card): sin planeta principal/secundario del build, omitir (+3 Mult).' };
      }
      return { method: 'pack', params: { card: bestIdx }, reason: `Sweep Celestial: ${packCards[bestIdx].label || packCards[bestIdx].key}.` };
    }
    let bestIdx = 0, bestScore = -1;
    for (let i = 0; i < packCards.length; i++) {
      const score = scoreCelestialChoiceByIntent(packCards[i].key, intent, backedRankMap, rankedIndexMap);
      if (score > bestScore) { bestScore = score; bestIdx = i; }
    }
    return { method: 'pack', params: { card: bestIdx }, reason: `Sweep Celestial: ${packCards[bestIdx].label || packCards[bestIdx].key}.` };
  }

  // 2. Buffoon Pack: pick best scoring/econ joker (supports NEGATIVE and sell+pick upgrades at 5/5 with patched BalatroBot).
  if (packCards.every(c => c.set === 'JOKER')) {
    const ownedJokers = visible.jokers?.cards ?? [];
    const curJokers = Math.max(visible.jokers?.count ?? 0, ownedJokers.length);
    const limit = visible.jokers?.limit ?? 5;
    const hasFreeSlot = curJokers < limit;
    const ownsStencil = hasActiveVisibleJoker(visible, 'j_stencil', 'stencil');
    const STENCIL_BUFFOON_KEEP_KEYS = new Set([
      'j_stencil', 'j_blueprint', 'j_brainstorm', 'j_triboulet', 'j_yorick', 'j_canio', 'j_caino',
      'j_cavendish', 'j_card_sharp', 'j_blackboard', 'j_ramen', 'j_drivers_license',
      'j_duo', 'j_trio', 'j_family', 'j_order', 'j_tribe',
      'j_photograph', 'j_hanging_chad', 'j_acrobat',
    ]);
    const STENCIL_SOLO_EARLY_KEYS = new Set([
      'j_gros_michel', 'j_abstract', 'j_half', 'j_mystic_summit', 'j_misprint', 'j_popcorn',
    ]);
    const filterStencilBuffoon = list => {
      if (!ownsStencil || !hasFreeSlot) return list;
      return list.filter(({ c }) => {
        if (isNegativeJoker(c) || c.key === 'j_stencil') return true;
        const ed = String(c.modifier?.edition ?? 'NONE').toUpperCase();
        if (curJokers >= 2) {
          if (STENCIL_BUFFOON_KEEP_KEYS.has(c.key)) return true;
          if (curJokers === 2 && ed === 'POLYCHROME') return true;
          if (c.key === 'j_baseball' && countOwnedUncommons(visible) >= 2) return true;
          return false;
        }
        return STENCIL_BUFFOON_KEEP_KEYS.has(c.key)
          || BUFFOON_TOP_XMULT_KEYS.has(c.key)
          || (Number(visible.ante_num ?? 1) <= 5 && BUFFOON_X1_RAMP_XMULT_KEYS.has(c.key))
          || BUFFOON_SCALING_KEYS.has(c.key)
          || ed === 'POLYCHROME' || ed === 'HOLO' || ed === 'HOLOGRAPHIC'
          || STENCIL_SOLO_EARLY_KEYS.has(c.key);
      });
    };
    const filterRedCardBuffoon = list => {
      if (!hasRedCard) return list;
      const ante = Number(visible.ante_num ?? 1);
      return list.filter(({ c }) => {
        const ed = String(c.modifier?.edition ?? 'NONE').toUpperCase();
        if (ed === 'POLYCHROME' || ed === 'NEGATIVE') return true;
        if (RED_CARD_TOP_BUFFOON_JOKERS.has(c.key)) {
          if (c.key === 'j_baseball' && countOwnedUncommons(visible) === 0) return false;
          return true;
        }
        if (ownsStencil) return false;
        if (ed === 'HOLO' || ed === 'HOLOGRAPHIC') return true;
        if (hasFreeSlot && RED_CARD_SOLID_OPEN_SLOT_JOKERS.has(c.key)) return true;
        if (hasFreeSlot && ante <= 5 && RED_CARD_EARLY_ECON_JOKERS.has(c.key)) return true;
        if (hasFreeSlot && ante <= 2 && curJokers <= 2 && RED_CARD_EARLY_SURVIVAL_JOKERS.has(c.key)) return true;
        return false;
      });
    };

    // 2a. Directly pickable jokers (any card when slot is free, or NEGATIVE joker at full slots).
    let eligible = packCards.map((c, idx) => ({ c, idx }))
      .filter(({ c }) => hasFreeSlot || (bridgeSupportsBoosterSell && isNegativeJoker(c)));
    if (eligible.length) {
      if (ownsStencil && hasFreeSlot) {
        eligible = filterStencilBuffoon(eligible);
        if (!eligible.length) {
          return {
            method: 'pack',
            params: { skip: true },
            reason: hasRedCard
              ? 'Sweep Buffoon (Red Card): sin comodín que supere +3 Mult permanente, omitir.'
              : 'Sweep Buffoon (Stencil): sin comodín que compense perder ranura de Stencil, omitir.',
          };
        }
      }
      eligible = filterRedCardBuffoon(eligible);
      if (!eligible.length) {
        return { method: 'pack', params: { skip: true }, reason: 'Sweep Buffoon (Red Card): sin comodín que supere +3 Mult permanente, omitir.' };
      }
      eligible.sort((a, b) => {
        const sa = scoreBuffoonSwapJoker(a.c, visible);
        const sb = scoreBuffoonSwapJoker(b.c, visible);
        return sb - sa || (b.c.cost?.sell ?? 0) - (a.c.cost?.sell ?? 0);
      });
      const pick = eligible[0];
      return { method: 'pack', params: { card: pick.idx }, reason: `Sweep Buffoon: ${pick.c.label || pick.c.key}.` };
    }

    // 2b. Full slots (e.g. 5/5): sell weakest non-eternal owned joker inside SMODS_BOOSTER_OPENED if an offered joker is a clear upgrade.
    if (bridgeSupportsBoosterSell) {
      const ante = Number(visible.ante_num ?? 1);
      const chipsProviderCount = ownedJokers.filter(j => isActiveChipsProvider(j, visible, ante)).length;
      const candidates = filterRedCardBuffoon(packCards.map((c, idx) => ({ c, idx })).filter(({ c }) => !c.state?.hidden))
        .map(item => ({ ...item, score: scoreBuffoonSwapJoker(item.c, visible) }))
        .sort((a, b) => b.score - a.score);
      const bestOfferIsX1Ramp = candidates.length > 0 && BUFFOON_X1_RAMP_XMULT_KEYS.has(candidates[0].c.key);
      const sellableOwned = ownedJokers
        .map((j, idx) => ({ j, idx }))
        .filter(({ j }) => j && !j.state?.hidden && !isEternalCard(j) && !isNegativeJoker(j))
        .filter(({ j }) => !(bestOfferIsX1Ramp && chipsProviderCount === 1 && isActiveChipsProvider(j, visible, ante)))
        .map(item => ({ ...item, score: scoreBuffoonSwapJoker(item.j, visible, { isOwned: true, ownedIdx: item.idx }) }))
        .sort((a, b) => a.score - b.score);
      if (candidates.length && sellableOwned.length) {
        const bestOffer = candidates[0];
        const weakestOwned = sellableOwned[0];
        const requiredMargin = hasRedCard ? 260 : 200;
        if (bestOffer.score >= weakestOwned.score + requiredMargin) {
          return {
            method: 'sell',
            params: { joker: weakestOwned.idx },
            reason: `Sweep Buffoon (5/5 swap): vende ${weakestOwned.j.label || weakestOwned.j.key} para coger ${bestOffer.c.label || bestOffer.c.key}.`,
          };
        }
      }
    }
    return { method: 'pack', params: { skip: true }, reason: 'Sweep Buffoon: ranuras de comodín llenas sin mejora suficiente.' };
  }

  // 3. Standard Pack: take seals or strong enhancements/editions, else skip to avoid diluting deck (stricter with Red Card unless Hologram is active).
  if (packCards.every(c => ['DEFAULT', 'ENHANCED'].includes(c.set))) {
    const hasHologram = hasActiveVisibleJoker(visible, 'j_hologram', 'hologram');
    const hasErosion = hasActiveVisibleJoker(visible, 'j_erosion', 'erosion');
    const ranked = packCards.map((c, idx) => ({ c, idx, s: scoreStandardPackCard(c, visible) })).sort((a, b) => b.s - a.s);
    // BUG-06a: Hologram adds permanent +0.25x Mult per card added -> always pick the highest-value card (minScore = 0),
    // even if all cards are base/Foil/Bonus/Lucky or Red Card is also owned (+0.25x Mult dominates +3 flat Mult).
    // Conversely, active Erosion without Hologram penalizes deck additions (-4 Mult each), raising the threshold.
    const minScore = hasHologram
      ? 0
      : hasRedCard
        ? 95
        : hasErosion
          ? 85
          : 35;
    if (ranked[0].s >= minScore) {
      const tag = hasHologram ? ' (Hologram +0.25x)' : '';
      return { method: 'pack', params: { card: ranked[0].idx }, reason: `Sweep Standard${tag}: valor ${ranked[0].s}.` };
    }
    return {
      method: 'pack',
      params: { skip: true },
      reason: hasRedCard
        ? 'Sweep Standard (Red Card): sin carta crítica, omitir (+3 Mult).'
        : hasErosion
          ? 'Sweep Standard (Erosion): evitar diluir mazo sin carta crítica, omitir.'
          : 'Sweep Standard: sin sello ni mejora prioritaria, omitir.',
    };
  }

  // Helper indices for hand-targeting Tarots / Spectrals.
  const handRanked = hand.map((c, idx) => ({
    c,
    idx,
    rank: cardRankNum(c),
    plain: isPlainCard(c),
    modScore: scoreStandardPackCard(c),
  })).filter(x => !x.c.state?.hidden);
  const lowPlain = [...handRanked].sort((a, b) => (b.plain - a.plain) || (a.rank - b.rank));
  const highPlain = [...handRanked].sort((a, b) => (b.plain - a.plain) || (b.rank - a.rank));
  const jokersCount = Math.max(visible.jokers?.count ?? 0, visible.jokers?.cards?.length ?? 0);
  const jokerLimit = visible.jokers?.limit ?? 5;
  const consCount = Math.max(visible.consumables?.count ?? 0, visible.consumables?.cards?.length ?? 0);
  const consFree = (visible.consumables?.limit ?? 2) - consCount;

  // 4. Arcana / Spectral Packs.
  if (firstSet === 'TAROT' || firstSet === 'SPECTRAL') {
    const findKey = key => packCards.findIndex(c => c.key === key && !c.state?.hidden);
    let idx;
    // POL-06: Shared Death helper — Balatro converts LEFT selected card into RIGHT selected card (left.idx < right.idx).
    // Hand is sorted descending by rank, so rank-only gain rarely fires; prioritize copying high-mod cards
    // (Glass/Steel/Red or Blue Seal/Edition) sitting to the right of a plain card, as well as strict rank upgrades.
    const pickBestDeathPair = () => {
      if (handRanked.length < 2) return null;
      let bestPair = null, bestGain = 5;
      for (let i = 0; i < handRanked.length; i++) {
        const left = handRanked[i];
        if (!left.plain) continue;
        const leftVal = left.rank + left.modScore;
        for (let j = i + 1; j < handRanked.length; j++) {
          const right = handRanked[j];
          if (right.idx <= left.idx) continue;
          const modGain = right.modScore - left.modScore;
          const totalGain = (right.rank + right.modScore) - leftVal;
          // If right card has a strong real modifier (Steel/Glass/Seal/Edition), cloning it onto a plain card
          // is strongly positive even when right.rank < left.rank (Balatro's descending hand sort).
          const effectiveGain = modGain >= 25 ? Math.max(totalGain, modGain - 10) : totalGain;
          if (effectiveGain > bestGain) {
            bestGain = effectiveGain;
            bestPair = [left.idx, right.idx];
          }
        }
      }
      return bestPair;
    };

    const ownsStencil = hasActiveVisibleJoker(visible, 'j_stencil', 'stencil');
    if (hasRedCard) {
      const moneyNow = visible.money ?? 10;
      const sellSum = (visible.jokers?.cards ?? []).reduce((s, j) => s + Number(j?.cost?.sell ?? 4), 0);
      const anteNow = Number(visible.ante_num ?? 1);
      const ownsCoreXMult = (visible.jokers?.cards ?? []).some(j =>
        j && !j.state?.hidden && !j.state?.debuff && BUFFOON_TOP_XMULT_KEYS.has(String(j.key ?? '')));
      if ((idx = findKey('c_soul')) >= 0 && jokersCount < jokerLimit) {
        return { method: 'pack', params: { card: idx }, reason: 'Sweep Spectral: The Soul.' };
      }
      if ((idx = findKey('c_immolate')) >= 0 && hand.length >= 1) {
        return { method: 'pack', params: { card: idx }, reason: 'Sweep Spectral: Immolate (+$20, adelgaza).' };
      }
      if ((idx = findKey('c_hermit')) >= 0 && moneyNow >= 8) {
        return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: The Hermit.' };
      }
      if ((idx = findKey('c_temperance')) >= 0 && jokersCount >= 2 && sellSum >= 8) {
        return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: Temperance.' };
      }
      if ((idx = findKey('c_trance')) >= 0 && lowPlain.length >= 1) {
        return { method: 'pack', params: { card: idx, targets: [lowPlain[0].idx] }, reason: 'Sweep Spectral: Blue Seal.' };
      }
      if ((idx = findKey('c_deja_vu')) >= 0 && highPlain.length >= 1) {
        return { method: 'pack', params: { card: idx, targets: [highPlain[0].idx] }, reason: 'Sweep Spectral: Red Seal.' };
      }
      if ((idx = findKey('c_cryptid')) >= 0) {
        const bestMod = [...handRanked].sort((a, b) => (b.modScore - a.modScore) || (b.rank - a.rank))[0];
        if (bestMod && bestMod.modScore >= 45) {
          return { method: 'pack', params: { card: idx, targets: [bestMod.idx] }, reason: 'Sweep Spectral: Cryptid.' };
        }
      }
      if ((idx = findKey('c_death')) >= 0) {
        const bestPair = pickBestDeathPair();
        if (bestPair) {
          return { method: 'pack', params: { card: idx, targets: bestPair }, reason: 'Sweep Arcana: Death.' };
        }
      }
      if ((idx = findKey('c_hanged_man')) >= 0 && lowPlain.length >= 2 && lowPlain[0].plain && lowPlain[1].plain) {
        return { method: 'pack', params: { card: idx, targets: lowPlain.slice(0, 2).map(x => x.idx) }, reason: 'Sweep Arcana: The Hanged Man.' };
      }
      if ((idx = findKey('c_chariot')) >= 0 && lowPlain.length >= 1
        && (hasActiveVisibleJoker(visible, 'j_steel_joker', 'steel_joker', 'j_mime', 'mime', 'j_baron', 'baron')
          || (anteNow >= 5 && !ownsCoreXMult))) {
        return { method: 'pack', params: { card: idx, targets: [lowPlain[0].idx] }, reason: 'Sweep Arcana: The Chariot (Steel).' };
      }
      if ((idx = findKey('c_justice')) >= 0 && highPlain.length >= 1
        && (hasActiveVisibleJoker(visible, 'j_glass', 'glass') || (anteNow >= 5 && !ownsCoreXMult))) {
        return { method: 'pack', params: { card: idx, targets: [highPlain[0].idx] }, reason: 'Sweep Arcana: Justice (Glass).' };
      }
      if ((idx = findKey('c_judgement')) >= 0 && !ownsStencil && anteNow <= 2 && (jokerLimit - jokersCount) >= 2) {
        return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: Judgement.' };
      }
      return { method: 'pack', params: { skip: true }, reason: 'Sweep Arcana/Spectral (Red Card): sin Tarot/Espectral de alto impacto, omitir (+3 Mult).' };
    }
    if ((idx = findKey('c_immolate')) >= 0 && hand.length >= 1) return { method: 'pack', params: { card: idx }, reason: 'Sweep Spectral: Immolate (+$20, adelgaza).' };
    if ((idx = findKey('c_hermit')) >= 0 && (visible.money ?? 0) >= 8) return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: The Hermit.' };
    if ((idx = findKey('c_temperance')) >= 0 && jokersCount >= 2) return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: Temperance.' };
    if ((idx = findKey('c_judgement')) >= 0 && jokersCount < jokerLimit && (!ownsStencil || jokersCount <= 1)) return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: Judgement.' };
    if ((idx = findKey('c_trance')) >= 0 && lowPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: [lowPlain[0].idx] }, reason: 'Sweep Spectral: Blue Seal.' };
    if ((idx = findKey('c_deja_vu')) >= 0 && highPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: [highPlain[0].idx] }, reason: 'Sweep Spectral: Red Seal.' };
    if ((idx = findKey('c_medium')) >= 0 && lowPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: [lowPlain[0].idx] }, reason: 'Sweep Spectral: Purple Seal.' };
    if ((idx = findKey('c_talisman')) >= 0 && highPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: [highPlain[0].idx] }, reason: 'Sweep Spectral: Gold Seal.' };
    if ((idx = findKey('c_aura')) >= 0) {
      const auraTargets = highPlain.filter(x => hasNoEditionCard(x.c));
      if (auraTargets.length >= 1) return { method: 'pack', params: { card: idx, targets: [auraTargets[0].idx] }, reason: 'Sweep Spectral: Aura.' };
    }
    if ((idx = findKey('c_death')) >= 0) {
      const bestPair = pickBestDeathPair();
      if (bestPair) return { method: 'pack', params: { card: idx, targets: bestPair }, reason: 'Sweep Arcana: Death.' };
    }
    if ((idx = findKey('c_chariot')) >= 0 && lowPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: [lowPlain[0].idx] }, reason: 'Sweep Arcana: The Chariot (Steel).' };
    if ((idx = findKey('c_justice')) >= 0 && highPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: [highPlain[0].idx] }, reason: 'Sweep Arcana: Justice (Glass).' };
    if ((idx = findKey('c_empress')) >= 0 && highPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: highPlain.slice(0, 2).map(x => x.idx) }, reason: 'Sweep Arcana: The Empress.' };
    if ((idx = findKey('c_magician')) >= 0 && highPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: highPlain.slice(0, 2).map(x => x.idx) }, reason: 'Sweep Arcana: The Magician.' };
    if (((idx = findKey('c_heirophant')) >= 0 || (idx = findKey('c_hierophant')) >= 0) && highPlain.length >= 1) {
      return { method: 'pack', params: { card: idx, targets: highPlain.slice(0, 2).map(x => x.idx) }, reason: 'Sweep Arcana: The Hierophant.' };
    }
    if ((idx = findKey('c_hanged_man')) >= 0 && lowPlain.length >= 2) return { method: 'pack', params: { card: idx, targets: lowPlain.slice(0, 2).map(x => x.idx) }, reason: 'Sweep Arcana: The Hanged Man.' };
    if ((idx = findKey('c_emperor')) >= 0 && consFree >= 1) return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: The Emperor.' };
    if ((idx = findKey('c_high_priestess')) >= 0 && consFree >= 1) return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: High Priestess.' };
    if ((idx = findKey('c_devil')) >= 0 && lowPlain.length >= 1) return { method: 'pack', params: { card: idx, targets: [lowPlain[0].idx] }, reason: 'Sweep Arcana: The Devil.' };
    if ((idx = findKey('c_wheel_of_fortune')) >= 0 && (visible.jokers?.cards ?? []).some(hasNoEditionCard)) return { method: 'pack', params: { card: idx }, reason: 'Sweep Arcana: Wheel of Fortune.' };
    return { method: 'pack', params: { skip: true }, reason: 'Sweep Arcana/Spectral: sin carta segura aplicable, omitir.' };
  }

  return { method: 'pack', params: { skip: true }, reason: 'Sweep: tipo de sobre no prioritario, omitir.' };
}

/** Determine whether a BalatroBot visible state represents a genuine Ante 8 Boss clear.
 * Upstream BalatroBot emits `visible.won = true` on `GAME_OVER` when losing to the Ante 8 Boss
 * (`chips < target`), so `GAME_OVER` at Ante <= 8 is NEVER a victory. */
export function isTrueVictoryState(vis) {
  if (!vis) return false;
  const ante = Number(vis.ante_num ?? 0);
  if (vis.state === 'GAME_OVER') {
    return ante >= 9;
  }
  if (!vis.won) return false;
  if (ante >= 9) return true;
  if (ante >= 8 && (vis.state === 'ROUND_EVAL' || vis.state === 'SHOP' || vis.state === 'BLIND_SELECT')) {
    return true;
  }
  return false;
}

/** Classify final sweep outcome while preserving raw BalatroBot `visible.won` for traceability. */
export function resolveSweepOutcome(vis, options = {}) {
  const rawVisibleWon = Boolean(vis?.won);
  const won = Boolean(options.sawTrueWin || isTrueVictoryState(vis));
  const outcome = won ? 'won' : vis?.state === 'GAME_OVER' ? 'lost' : 'aborted';
  const active = vis ? currentBlind(vis)?.[1] : null;
  const finalChips = Number.isFinite(vis?.round?.chips) ? vis.round.chips : null;
  const finalTarget = Number.isFinite(active?.score) ? active.score : null;
  return {
    outcome,
    won,
    rawVisibleWon,
    finalState: vis?.state ?? null,
    finalChips,
    finalTarget,
  };
}

/** Build structured anomaly scorecard for a single Advisor-driven sweep run. */
export function summarizeSweepRun(telemetry) {
  const { runId, seed, profile, outcome, finalAnte, finalRound, finalMoney, finalJokers, decisions, hands, anomalies, elapsedSec } = telemetry;
  const anomalyCounts = {};
  for (const a of anomalies) anomalyCounts[a.kind] = (anomalyCounts[a.kind] ?? 0) + 1;
  const rawVisibleWon = typeof telemetry.rawVisibleWon === 'boolean' ? telemetry.rawVisibleWon : outcome === 'won';
  return {
    runId,
    seed,
    port: telemetry.port ?? parsePort(),
    profile,
    outcome,
    won: outcome === 'won',
    rawVisibleWon,
    ...(telemetry.finalState !== undefined ? { finalState: telemetry.finalState } : {}),
    ...(telemetry.finalChips !== undefined ? { finalChips: telemetry.finalChips } : {}),
    ...(telemetry.finalTarget !== undefined ? { finalTarget: telemetry.finalTarget } : {}),
    finalAnte,
    finalRound,
    finalMoney,
    finalJokers,
    elapsedSec,
    shopConsults: decisions.filter(d => d.phase === 'SHOP').length,
    blindConsults: decisions.filter(d => d.phase === 'BLIND_SELECT').length,
    handsAuto: hands.total,
    handsEfhiii: hands.efhiii,
    handsHeuristic: hands.heuristic,
    ...(telemetry.phaseA ? { phaseA: telemetry.phaseA } : {}),
    ...(telemetry.swaps ? { swaps: telemetry.swaps } : {}),
    ...(telemetry.exploration && telemetry.exploration.mode !== 'none' ? { exploration: telemetry.exploration } : {}),
    anomalyCounts,
    anomalies,
  };
}

/** Render compact batch sweep report in Markdown (~3–6 KB for 5–10 White Stake runs). */
export function renderSweepReport(batch) {
  const wins = batch.runs.filter(r => r.outcome === 'won').length;
  const lines = [
    `# Barrido Automático Nivel 0 (0 tokens LLM) — ${batch.deck}/${batch.stake}`,
    '',
    `- Fecha: ${batch.startedAt} · Puerto: ${batch.port ?? parsePort()} · Semillas: **${batch.runs.length}** · Victorias: **${wins}/${batch.runs.length}**`,
    `- Propósito: detectar fallos duros del Advisor (muertes tempranas, timeouts \`incomplete_calc\`, bloqueos \`compare\`/\`unmapped_plan\`, \`hold\` con exceso de caja, bucles de sobre) antes de lanzar partidas ciegas con LLM.`,
    '',
    '| Run | Seed | Resultado | Ante | Ronda | Saldo | Consultas de tienda | Timeouts | Comparaciones | Ahorros con excedente | Otros avisos | Tiempo |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of batch.runs) {
    const ac = r.anomalyCounts ?? {};
    const other = Object.entries(ac)
      .filter(([k]) => !['incomplete_calc', 'compare_stall', 'excess_cash_hold'].includes(k))
      .reduce((s, [, n]) => s + n, 0);
    lines.push(`| ${r.runId} | ${r.seed} | **${r.outcome}** | ${r.finalAnte} | ${r.finalRound} | $${r.finalMoney} | ${r.shopConsults} | ${ac.incomplete_calc ?? 0} | ${ac.compare_stall ?? 0} | ${ac.excess_cash_hold ?? 0} | ${other} | ${r.elapsedSec}s |`);
  }

  lines.push('', '## Anomalías destacadas por semilla');
  for (const r of batch.runs) {
    if (!r.anomalies.length && r.outcome === 'won') continue;
    lines.push('', `### ${r.runId} (${r.seed}) — ${r.outcome} (Ante ${r.finalAnte} R${r.finalRound}, $${r.finalMoney}, jokers=[${(r.finalJokers ?? []).join(',')}])`);
    const grouped = new Map();
    for (const a of r.anomalies) {
      const k = a.kind;
      const list = grouped.get(k) ?? [];
      list.push(a);
      grouped.set(k, list);
    }
    for (const [kind, list] of grouped) {
      const sample = list[0];
      lines.push(`- **${kind}** (${list.length}×): ej. Ante ${sample.ante} paso #${sample.step} ($${sample.money}) — ${sample.detail}`);
    }
  }
  return lines.join('\n') + '\n';
}

export async function runSingleSweepSeed({ rpc, advisor, runId, seed, deck, stake, outDir, maxActions, port, backend = 'balatrobot', fastRpc = false, unlockProfile = 'initially_unlocked' }) {
  const startedAt = Date.now();
  const runDir = resolve(outDir, runId);
  mkdirSync(runDir, { recursive: true });
  const journalPath = resolve(runDir, 'journal.jsonl');
  writeFileSync(journalPath, '', { flag: 'wx' });

  let idSeq = 1;
  const writeRow = row => appendFileSync(journalPath, JSON.stringify({ ...row, recordedAt: new Date().toISOString() }) + '\n');

  let cur = visibleState(await rpc('gamestate'));
  if (cur.state !== 'MENU') {
    if (backend === 'jackdaw') {
      cur = visibleState(await rpc('menu'));
    } else {
      resetToMenu(port);
      cur = visibleState(await rpc('gamestate'));
    }
  }
  assert.equal(cur.state, 'MENU', 'No se pudo volver a MENU para sweep.');

  const profile = { deck, stake, ...(seed ? { seed } : {}) };
  const startParams = backend === 'jackdaw' ? { ...profile, unlock_profile: unlockProfile } : profile;
  const effectiveConfig = {
    deck,
    stake,
    backend,
    fastRpc,
    ...(backend === 'jackdaw' ? { unlockProfile } : {}),
    policy: advisor.policy ?? null,
    phaseA: advisor.phaseA ?? null,
    ...(advisor.policyProfile ? {
      extractorVersion: advisor.policyProfile.extractorVersion,
      b2Flags: advisor.policyProfile.b2Flags,
    } : {}),
    epsilon: advisor.epsilon ?? 0,
    exploreMode: advisor.exploreMode ?? 'none',
    maxActions,
  };
  writeRow({ type: 'session', runId, port, backend, profile, mode: 'tier0-advisor-sweep', actualModsPresent: backend !== 'jackdaw', version: versionManifest(effectiveConfig) });
  let vis = visibleState(await rpc('start', startParams));
  let tracker = initialTracker(runId);
  syncDeckFromBetweenRoundMultiset(tracker, vis);
  const roundBelief = createRoundBeliefTracker();
  roundBelief.observeBetweenRound(vis, tracker);
  writeRow({ type: 'applied', id: 0, visible: vis, tracker });

  const decisions = [];
  const anomalies = [];
  const hands = { total: 0, efhiii: 0, heuristic: 0, reorders: 0 };
  const swaps = { recommended: 0, executable: 0, completed: 0, rejectedPreSell: 0, orphanSells: 0, divergences: 0 };
  const exploration = {
    mode: advisor.exploreMode ?? 'none',
    total: 0,
    eligible: 0,
    byTrigger: { SLOT_LOCK_5_5: 0, OVERCAP_SPEND: 0 },
    events: [],
  };
  const shop2B = advisor.phaseA?.shop2B === true;
  const shopLimit = shopVisitLimit(shop2B);
  let shopSteps = 0;
  let visitExploredCount = 0;
  let shopConsUses = 0;
  let roundConsUses = 0;
  let lastConsRound = -1;
  let verdantSellAttemptedRound = -1;
  let bossDisabledRound = -1;
  let seenShopAdvice = new Set();
  let releasedOfferIds = new Set();
  let dpVisitState = {
    seenStateActionKeys: new Set(),
    soldJokerCatalogIds: new Set(),
    boughtJokerCatalogIds: new Set(),
    rerollsInVisit: 0,
  };
  let skipTagPackActive = false;
  let mouthLock;
  let lastRearrangeSig = '';

  const roundTelemetry = createRoundTelemetry();
  const execStep = async (decision, origin, pilotTiming = null) => {
    const id = idSeq++;
    const nextTracker = advanceTracker(tracker, vis, decision);
    writeRow({ type: 'intent', id, origin, visible: vis, tracker, decision, ...(pilotTiming ? { pilotTiming } : {}) });
    const wasSkip = vis.state === 'BLIND_SELECT' && decision.method === 'skip';
    const bossTagFrom = bossTagRerollExpectedFrom(vis, decision);
    let raw;
    try {
      // Upstream BalatroBot v1.5.2 pack.lua waits for G.STATE == SHOP when closing a booster,
      // which never fires on Skip Tag packs that return directly to BLIND_SELECT.
      const rpcOpts = decision.method === 'pack' && skipTagPackActive ? { timeoutMs: 6000 } : {};
      raw = await rpc(decision.method, decision.params ?? {}, rpcOpts);
    } catch (err) {
      if (decision.method === 'pack' && err?.name === 'TimeoutError') {
        const beforePackSig = (vis.pack?.cards ?? []).map(c => c.id ?? c.key).join(',');
        await sleep(300);
        raw = await rpc('gamestate');
        const afterPackSig = (raw?.pack?.cards ?? []).map(c => c.id ?? c.key).join(',');
        if (raw?.state === 'SMODS_BOOSTER_OPENED' && afterPackSig === beforePackSig) throw err;
      } else {
        throw err;
      }
    }
    const needsSettle = !fastRpc && ['buy', 'sell', 'pack', 'select', 'play', 'discard', 'use', 'cash_out', 'skip'].includes(decision.method);
    const settled = needsSettle
      ? await settleVisibleWithMeta(rpc, raw, { expectBossChangeFrom: bossTagFrom, fast: fastRpc })
      : { visible: visibleState(raw), bossRerollTimedOut: false };
    const after = settled.visible;
    if (settled.bossRerollTimedOut) {
      anomalies.push({
        kind: 'boss_tag_reroll_timeout',
        step,
        ante: after.ante_num,
        money: after.money,
        detail: `Boss Tag no cambió el jefe (${settled.bossBefore}) tras ${settled.elapsedMs}ms (${settled.polls} lecturas).`,
      });
      writeRow({
        type: 'boss_tag_reroll_timeout',
        id,
        bossBefore: settled.bossBefore,
        bossAfter: settled.bossAfter,
        elapsedMs: settled.elapsedMs,
        polls: settled.polls,
      });
    }
    syncDeckFromBetweenRoundMultiset(nextTracker, after);
    // Confirm exactly once after settled observation and before replacing previous state (Section 4.3).
    roundBelief.confirmAction({ actionId: id, beforeVisible: vis, decision, afterVisible: after, tracker: nextTracker });
    if (wasSkip && after.state === 'SMODS_BOOSTER_OPENED') skipTagPackActive = true;
    else if (after.state !== 'SMODS_BOOSTER_OPENED') skipTagPackActive = false;
    const scoreDelta = decision.method === 'play' && Number.isFinite(after.round?.chips)
      && Number.isFinite(vis.round?.chips) ? after.round.chips - vis.round.chips : null;
    writeRow({ type: 'applied', id, visible: after, tracker: nextTracker, scoreDelta });
    recordRoundTelemetry(roundTelemetry, writeRow, { id, before: vis, decision, after, origin });
    const desync = detectBossEntryDesync(vis, decision, after);
    vis = after;
    tracker = nextTracker;
    if (desync) {
      anomalies.push({
        kind: 'boss_entry_desync',
        step,
        ante: desync.ante ?? after.ante_num,
        money: after.money,
        detail: desync.message,
      });
      writeRow({ type: 'boss_desync', id, ...desync });
      throw new BossEntryDesyncError(desync);
    }
    return { id, scoreDelta };
  };

  let step = 0;
  let decisionSeq = 0;
  let sawTrueWin = false;
  while (++step <= maxActions) {
    if (isTrueVictoryState(vis)) {
      sawTrueWin = true;
      break;
    }
    if (vis.state === 'GAME_OVER') break;

    if (vis.state === 'BLIND_SELECT') {
      shopSteps = 0;
      visitExploredCount = 0;
      shopConsUses = 0;
      seenShopAdvice = new Set();
      releasedOfferIds = new Set();
      dpVisitState = {
        seenStateActionKeys: new Set(),
        soldJokerCatalogIds: new Set(),
        boughtJokerCatalogIds: new Set(),
        rerollsInVisit: 0,
      };
      const blind = currentBlind(vis);
      const kind = blind?.[0];
      if (kind === 'boss') {
        await execStep({ method: 'select', params: {}, reason: `Sweep jefe obligatorio (${blind[1]?.name}).` }, 'sweep_policy');
        continue;
      }
      const advice = await advisor.consult(vis, tracker);
      decisions.push({ step, phase: 'BLIND_SELECT', ante: vis.ante_num, action: advice.action, status: advice.status });
      if (advice.status !== 'ready') {
        anomalies.push({ kind: 'blind_unavailable', step, ante: vis.ante_num, money: vis.money, detail: advice.error ?? advice.status });
      } else if (advice.action?.kind === 'tradeoff') {
        anomalies.push({ kind: 'blind_tradeoff', step, ante: vis.ante_num, money: vis.money, detail: `${blind?.[1]?.tag_name ?? '?'} -> fallback select` });
      }
      const method = advice.action?.method === 'skip' ? 'skip' : 'select';
      await execStep({ method, params: {}, reason: `Sweep Advisor blind (${advice.action?.kind ?? advice.status}).` }, 'sweep_policy');
      continue;
    }

    if (vis.state === 'SELECTING_HAND') {
      if (vis.round_num !== lastConsRound) {
        lastConsRound = vis.round_num;
        roundConsUses = 0;
      }
      if (roundConsUses < 6) {
        const safeUse = planSafeConsumableUse(vis, { lastTarotPlanet: tracker.lastTarotPlanet });
        if (safeUse) {
          roundConsUses++;
          await execStep(safeUse, 'consumable_tool');
          continue;
        }
      }
      // Inside SELECTING_HAND the blind already started (Ceremonial Dagger cannot slice now),
      // so apply normal left-to-right scoring order; pre-blind protection runs before next_round in SHOP.
      const reorder = planJokerOrder(vis, {
        protectDagger: false,
        loyaltyRemainingOverride: roundBelief.getLoyaltyRemainingOverride(),
      });
      const jSig = `${vis.ante_num}:${vis.round_num}:${(vis.jokers?.cards ?? []).map(j => `${j.id ?? j.key}:${j.state?.hidden ? 'H' : 'V'}`).join(',')}`;
      if (reorder && lastRearrangeSig !== jSig) {
        lastRearrangeSig = jSig;
        await execStep(reorder, 'joker_order');
        hands.reorders++;
        continue;
      }
      let adapted = null;
      try { adapted = adaptLiveState(vis, tracker); } catch { /* pilot fallback handles cleanly */ }
      const bossDisabled = bossDisabledRound === vis.round_num;
      mouthLock = bossDisabled ? null : observedMouthLock(vis, mouthLock);
      if (!bossDisabled && verdantSellAttemptedRound !== vis.round_num) {
        const verdantSell = planVerdantLeafSell(vis, adapted, mouthLock, roundBelief.getDrawBelief());
        const bossSale = verdantSell ?? (advisor.phaseA?.shop2B === true ? planTacticalLuchador(vis, adapted?.state) : null);
        if (bossSale) {
          verdantSellAttemptedRound = vis.round_num;
          if (!verdantSell) bossDisabledRound = vis.round_num;
          await execStep(bossSale, verdantSell ? 'verdant_leaf_tool' : 'luchador_tool');
          continue;
        }
      }
      const { result: ch, timing: pilotTiming } = chooseHandWithExternalTiming(
        vis, adapted, mouthLock, roundBelief.getDrawBelief(), roundBelief.getJokerBelief(),
        roundBelief.getLoyaltyRemainingOverride(),
        { bossDisabled },
      );
      if (roundConsUses < 6) {
        const scoringUse = planInRoundScoringConsumable(vis, ch) ?? planInRoundDeckTarotUse(vis, ch);
        if (scoringUse) {
          roundConsUses++;
          await execStep(scoringUse, 'consumable_tool');
          continue;
        }
      }
      await execStep(ch, 'hand_tool', pilotTiming);
      hands.total++;
      if (ch.referenceCount > 0) hands.efhiii++;
      else if (ch.mode === 'pilot-heuristic') hands.heuristic++;
      continue;
    }

    if (vis.state === 'ROUND_EVAL') {
      await execStep({ method: 'cash_out', params: {}, reason: 'Sweep cash_out.' }, 'hand_tool');
      continue;
    }

    if (vis.state === 'SMODS_BOOSTER_OPENED') {
      const pick = pickDeterministicPack(vis);
      await execStep(pick, 'pack_tool');
      continue;
    }

    if (vis.state === 'SHOP') {
      // First auto-use risk-free owned consumables (respecting Perkeo/Observatory) and clean stuck expendable tarots.
      if (shopConsUses < 8) {
        const safeUse = planSafeConsumableUse(vis, { lastTarotPlanet: tracker.lastTarotPlanet }) ?? planShopConsumableCleanup(vis, { bridgeSupportsConsumableSell: true });
        if (safeUse) {
          shopConsUses++;
          await execStep(safeUse, 'consumable_tool');
          continue;
        }
      }

      const exitShopToBlind = async reason => {
        // BalatroBot rearrange.lua accepts SHOP/SELECTING_HAND (not BLIND_SELECT),
        // so order Ceremonial Dagger safely (feeding expendable fodder when >=4 jokers, otherwise rightmost).
        const preBlind = planPreBlindJokerOrder(vis, { allowFeed: true });
        if (preBlind) {
          await execStep(preBlind, 'joker_order');
          hands.reorders++;
        }
        await execStep({ method: 'next_round', params: {}, reason }, 'sweep_policy');
      };

      const remainingShopStepsNow = Math.max(0, shopLimit - shopSteps);
      const exploreContext = exploration.mode !== 'none'
        ? {
            runCount: exploration.total,
            visitCount: visitExploredCount,
            visitStep: shopSteps,
            remainingShopSteps: remainingShopStepsNow,
          }
        : undefined;
      const dpVisitHistory = advisor.policy === 'shadow-2.2-dp'
        ? {
            remainingShopSteps: remainingShopStepsNow,
            seenStateActionKeys: [...dpVisitState.seenStateActionKeys],
            soldJokerCatalogIds: [...dpVisitState.soldJokerCatalogIds],
            boughtJokerCatalogIds: [...dpVisitState.boughtJokerCatalogIds],
            rerollsInVisit: dpVisitState.rerollsInVisit,
          }
        : undefined;
      const decisionId = `shop-${step}-${++decisionSeq}`;
      const { advice, blocked, blockedBy, releaseReason, trayRelease } = await consultSweepShop(
        advisor,
        vis,
        tracker,
        exploreContext,
        dpVisitHistory,
        {
          bridgeSupportsDirectBuyUse: true,
          bridgeSupportsConsumableSell: true,
          bridgeSupportsNegativeFullSlot: true,
          releasedOfferIds,
          executeRelease: async (relAction, relPlan) => {
            await execStep(relAction, relPlan.kind === 'safe_use' ? 'tray_release_use' : 'tray_release_sell');
            return { visible: vis, tracker };
          },
        },
      );
      if (blocked) {
        decisions.push({ step, phase: 'SHOP', ante: vis.ante_num, action: blocked.action, status: blocked.status, money: vis.money });
        if (blockedBy === 'api_negative_full_slot') {
          anomalies.push({
            kind: 'api_negative_full_slot',
            step,
            ante: vis.ante_num,
            money: vis.money,
            detail: `BalatroBot buy.lua:134 bloquea comodín NEGATIVE con huecos llenos (${blocked.advice?.shop?.title || blocked.action?.offerId || '?'})`,
          });
        }
        writeRow({ type: 'shop_advice', step, id: idSeq, decisionId, attempt: 1, policy: blocked.policy, status: blocked.status,
          action: blocked.action, proposedAction: blocked.action, blockedBy,
          ...(releaseReason ? { releaseReason } : {}),
          ...(trayRelease ? { trayRelease } : {}),
          ...(blocked.advice?.shadow ? { shadow: blocked.advice.shadow } : {}),
          executedAction: null,
          title: blocked.advice?.shop?.title, reason: blocked.advice?.shop?.reason,
          elapsedMs: blocked.elapsedMs, mapped: null });
      }
      if (vis.state !== 'SHOP') continue;
      decisions.push({ step, phase: 'SHOP', ante: vis.ante_num, action: advice.action, status: advice.status, money: vis.money });
      const title = advice.advice?.shop?.title ?? '';
      const reason = advice.advice?.shop?.reason ?? '';
      const sig = advice.action?.method === 'swap'
        ? `${advice.status}:swap:${advice.action.sell?.id ?? ''}:${advice.action.buy?.id ?? ''}`
        : `${advice.status}:${advice.action?.kind ?? ''}:${advice.action?.area ?? ''}:${advice.action?.id ?? ''}`;

      if (advice.status !== 'ready') {
        anomalies.push({ kind: 'shop_unavailable', step, ante: vis.ante_num, money: vis.money, detail: advice.error ?? advice.status });
      } else if (/tiempo de cálculo|cálculo incompleto/i.test(title + ' ' + reason)) {
        anomalies.push({ kind: 'incomplete_calc', step, ante: vis.ante_num, money: vis.money, detail: `${title || advice.action?.kind} — ${reason.slice(0, 100)}` });
      } else if (advice.action?.kind === 'compare') {
        anomalies.push({ kind: 'compare_stall', step, ante: vis.ante_num, money: vis.money, detail: `${title} — ${reason.slice(0, 100)}` });
      } else if (advice.action?.kind === 'unmapped_plan') {
        anomalies.push({ kind: 'unmapped_plan', step, ante: vis.ante_num, money: vis.money, detail: title });
      } else if (advice.action?.kind === 'hold' && isSurplusHold(vis)) {
        anomalies.push({ kind: 'excess_cash_hold', step, ante: vis.ante_num, money: vis.money, detail: `hold con $${vis.money} (jokers=${vis.jokers?.cards?.length ?? 0}/${vis.jokers?.limit ?? '?'})` });
      } else if (advice.action?.kind === 'pack' && vis.ante_num >= 6 && (vis.jokers?.cards?.length ?? 0) >= (vis.jokers?.limit ?? 5)) {
        const pCard = (vis.packs?.cards ?? []).find(c => c.id === advice.action.id);
        if (pCard && /^p_spectral/.test(pCard.key ?? '')) {
          anomalies.push({ kind: 'spectral_late_buy', step, ante: vis.ante_num, money: vis.money, detail: `Spectral Pack en Ante ${vis.ante_num} con jokers llenos` });
        }
      }

      const remainingShopSteps = Math.max(0, shopLimit - shopSteps);
      let adaptedForSwap = null;
      if (advice.action?.method === 'swap') {
        swaps.recommended++;
        try { adaptedForSwap = adaptLiveState(vis, tracker, { phaseA: advisor.phaseA }).state; } catch { /* ignore */ }
      }
      let mapped = mapAdvisorShopAction(advice, vis, {
        remainingShopSteps,
        adaptedState: adaptedForSwap,
        bridgeSupportsDirectBuyUse: true,
        bridgeSupportsConsumableSell: true,
        bridgeSupportsNegativeFullSlot: true,
      });
      if (advice.action?.method === 'swap') {
        if (mapped) swaps.executable++;
        else swaps.rejectedPreSell++;
      }
      let resolvedViaSurplus = null;
      if (!mapped && advice.action?.kind === 'compare' && advice.policy === 'run-diagnosis-1.5') {
        const surplusPick = resolveSurplusCompareFallback(advice, vis);
        if (surplusPick) {
          mapped = surplusPick;
          resolvedViaSurplus = surplusPick.label;
        }
      }
      const loopKey = resolvedViaSurplus ? `${sig}:${resolvedViaSurplus}` : sig;
      const isLoop = mapped && mapped.method !== 'reroll' && mapped.method !== 'next_round' && seenShopAdvice.has(loopKey);
      const nextShopSteps = mapped ? shopSteps + shopStepCost(mapped.method, shop2B) : shopSteps;
      const exceedsShopLimit = mapped && nextShopSteps > shopLimit;
      const finalBlockedBy = !mapped ? 'unmapped_action' : isLoop ? 'shop_loop_guard' : exceedsShopLimit ? 'shop_step_limit' : null;
      const executedAction = finalBlockedBy
        ? { method: 'next_round', params: {}, fallbackReason: finalBlockedBy }
        : mapped.method === 'swap'
          ? { method: 'swap', sell: mapped.sell, buy: mapped.buy }
          : { method: mapped.method, params: mapped.params ?? {}, followUpUse: Boolean(mapped.followUpUse) };
      // Persist what was advised separately from what the pilot eventually did.
      writeRow({ type:'shop_advice', step, id:idSeq, decisionId, attempt: blocked ? 2 : 1,
        policy:advice.policy, status:advice.status, action:advice.action, proposedAction:advice.action,
        blockedBy: finalBlockedBy, executedAction,
        title, reason, mapped, resolvedViaSurplus, elapsedMs:advice.elapsedMs,
        deckKnown:Boolean(advice.input?.deckKnown),
        ...(advice.phaseA ? { phaseA: advice.phaseA } : {}),
        ...(advice.input?.counterRecovery ? { counterRecoveryCount: advice.input.counterRecovery.recovered?.length ?? 0 } : {}),
        ...(advice.advice?.shadow ? { shadow: advice.advice.shadow } : {}),
        ...(blocked && {
          retry: blockedBy === 'api_negative_full_slot'
            ? 'without_negative_joker_offers'
            : trayRelease?.executed
              ? 'after_tray_release'
              : 'without_consumable_offers',
          ...(releaseReason ? { releaseReason } : {}),
          ...(trayRelease ? { trayRelease } : {}),
        }) });
      if (!mapped && advice.action?.method) anomalies.push({ kind:'unmapped_action', step, ante:vis.ante_num, money:vis.money, detail:advice.action.kind });
      if (!mapped || isLoop || (shopSteps += shopStepCost(mapped.method, shop2B)) > shopLimit) {
        if (shopSteps > shopLimit) anomalies.push({ kind:'shop_step_limit', step, ante:vis.ante_num, money:vis.money, detail:shop2B ? 'Límite de 24 acciones efectivas por visita.' : 'Límite de diez acciones por visita.' });
        if (isLoop) anomalies.push({ kind: 'shop_loop_guard', step, ante: vis.ante_num, money: vis.money, detail: `Repetición de ${loopKey}` });
        await exitShopToBlind(`Sweep salida de tienda (${mapped ? 'guardia de bucle' : advice.action?.kind ?? advice.status}).`);
        continue;
      }
      seenShopAdvice.add(loopKey);
      const expMeta = advice.advice?.shadow?.exploration;
      if (expMeta) {
        if (expMeta.eligible) exploration.eligible++;
        if (expMeta.explored) {
          exploration.total++;
          visitExploredCount++;
          if (expMeta.triggerKind) {
            exploration.byTrigger[expMeta.triggerKind] = (exploration.byTrigger[expMeta.triggerKind] ?? 0) + 1;
          }
          exploration.events.push({
            step,
            ante: vis.ante_num,
            triggerKind: expMeta.triggerKind,
            propensity: expMeta.propensity,
            pi0ActionKind: expMeta.pi0ActionKind,
            executedActionKind: expMeta.executedActionKind,
            deltaWinRate: expMeta.deltaWinRate,
          });
        }
      }
      if (mapped.method === 'next_round') {
        await exitShopToBlind(`Sweep Advisor: ${title || advice.action?.kind}.`);
        continue;
      }
      if (mapped.method === 'swap') {
        if (advisor.policy === 'shadow-2.2-dp') {
          if (advice.advice?.shadow?.visitStateActionKey) dpVisitState.seenStateActionKeys.add(advice.advice.shadow.visitStateActionKey);
          const soldCat = normalizeCanonicalJokerId(mapped.sell.catalogId ?? vis.jokers?.cards?.[mapped.sell.joker]?.key ?? '');
          const boughtCat = normalizeCanonicalJokerId(mapped.buy.catalogId ?? vis.shop?.cards?.[mapped.buy.card]?.key ?? '');
          if (soldCat) dpVisitState.soldJokerCatalogIds.add(soldCat);
          if (boughtCat) dpVisitState.boughtJokerCatalogIds.add(boughtCat);
        }
        await executeStructuredSwap({
          mapped,
          title,
          execStep,
          getVisible: () => vis,
          getTracker: () => tracker,
          phaseA: advisor.phaseA,
          writeRow,
          anomalies,
          step,
          swaps,
        });
        if (!shop2B) shopSteps++;
        continue;
      }
      if (advisor.policy === 'shadow-2.2-dp') {
        if (advice.advice?.shadow?.visitStateActionKey) dpVisitState.seenStateActionKeys.add(advice.advice.shadow.visitStateActionKey);
        if (mapped.method === 'reroll') dpVisitState.rerollsInVisit++;
        if (mapped.method === 'sell' && Number.isSafeInteger(mapped.params?.joker)) {
          const soldKey = vis.jokers?.cards?.[mapped.params.joker]?.key ?? '';
          const soldCat = normalizeCanonicalJokerId(soldKey);
          if (soldCat) dpVisitState.soldJokerCatalogIds.add(soldCat);
        }
        if (mapped.method === 'buy' && Number.isSafeInteger(mapped.params?.card)) {
          const boughtCard = vis.shop?.cards?.[mapped.params.card];
          if (boughtCard?.set === 'JOKER') {
            const boughtCat = normalizeCanonicalJokerId(boughtCard.key ?? '');
            if (boughtCat) dpVisitState.boughtJokerCatalogIds.add(boughtCat);
          }
        }
      }
      const beforeConsIds = new Set((vis.consumables?.cards ?? []).map(c => c.id));
      await execStep({ method: mapped.method, params: mapped.params, reason: resolvedViaSurplus ? `Sweep desempate compare (${resolvedViaSurplus}).` : `Sweep Advisor: ${title || advice.action?.kind}.` }, 'sweep_policy');
      if (mapped.followUpUse && vis.state === 'SHOP') {
        const afterCons = vis.consumables?.cards ?? [];
        const newIdx = afterCons.findIndex(c => !beforeConsIds.has(c.id));
        if (newIdx >= 0 && canUseInstantFromTray(afterCons[newIdx], vis)) {
          await execStep({ method: 'use', params: { consumable: newIdx }, reason: `Sweep buy_use: ${afterCons[newIdx].key}.` }, 'sweep_policy');
        }
      }
      continue;
    }

    anomalies.push({ kind: 'unhandled_phase', step, ante: vis.ante_num, money: vis.money, detail: vis.state });
    break;
  }

  const resolved = resolveSweepOutcome(vis, { sawTrueWin });
  const { outcome, rawVisibleWon, finalState, finalChips, finalTarget } = resolved;
  if (outcome === 'lost') {
    const active = currentBlind(vis)?.[1];
    const falseFlagNote = rawVisibleWon ? ' [rawVisibleWon=true]' : '';
    anomalies.push({
      kind: 'death_diagnostic',
      step,
      ante: vis.ante_num,
      money: vis.money,
      detail: `Muerte en ${active?.name ?? '?'} (meta=${active?.score ?? '?'}, chips=${vis.round?.chips ?? '?'})${falseFlagNote}`,
    });
  }

  const summary = summarizeSweepRun({
    runId, seed, port, profile, outcome,
    rawVisibleWon, finalState, finalChips, finalTarget,
    finalAnte: vis.ante_num, finalRound: vis.round_num, finalMoney: vis.money,
    finalJokers: (vis.jokers?.cards ?? []).map(j => j.key),
    decisions, hands, swaps, phaseA: advisor.phaseA, exploration, anomalies,
    elapsedSec: Math.round((Date.now() - startedAt) / 100) / 10,
  });
  if (outcome === 'lost') summary.deathTelemetry = roundTelemetry.snapshot(vis);
  writeFileSync(resolve(runDir, 'sweep-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

export function parseSweepArgs(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: {
      lote: { type: 'string' },
      seeds: { type: 'string' },
      output: { type: 'string' },
      deck: { type: 'string' },
      stake: { type: 'string' },
      port: { type: 'string' },
      backend: { type: 'string' },
      'fast-rpc': { type: 'boolean' },
      'unlock-profile': { type: 'string' },
      'jackdaw-python': { type: 'string' },
      workers: { type: 'string' },
      policy: { type: 'string' },
      epsilon: { type: 'string' },
      'explore-mode': { type: 'string' },
      'phase-a': { type: 'string' },
      'recover-counters': { type: 'boolean' },
      'structured-swaps': { type: 'boolean' },
      'dp-tau': { type: 'string' },
      'dp-samples-m': { type: 'string' },
      'max-actions': { type: 'string' },
      resume: { type: 'boolean' },
    },
  });
  if (!values.output || (!values.lote && !values.seeds)) {
    throw new Error('Uso: node audit/live-policy/sweep.mjs --output <dir> (--lote <lote.json> | --seeds S1,S2,...) [--port 12346] [--policy utility-2.1-mc|utility-2.1-bt|legacy-1.9|shadow-2.2|shadow-2.2-dp] [--dp-tau 0.04] [--dp-samples-m 6] [--phase-a A0|A1|A2|A2-cal|A2-2b] [--epsilon 0] [--explore-mode none|targeted] [--deck BLUE] [--stake WHITE] [--max-actions 600] [--resume]');
  }
  const epsilon = values.epsilon ? Number(values.epsilon) : 0;
  if (!Number.isFinite(epsilon) || epsilon < 0 || epsilon > 0.5) {
    throw new Error('--epsilon debe estar entre 0 y 0.5.');
  }
  const exploreMode = resolveExploreMode(values['explore-mode']);
  if (exploreMode !== 'none' && epsilon > 0) {
    throw new Error('No se puede combinar --explore-mode targeted con --epsilon > 0.');
  }
  const dpMarginTau = values['dp-tau'] !== undefined ? Number(values['dp-tau']) : undefined;
  if (dpMarginTau !== undefined && (!Number.isFinite(dpMarginTau) || dpMarginTau < 0 || dpMarginTau > 0.5)) {
    throw new Error('--dp-tau debe estar entre 0 y 0.5.');
  }
  const dpStochasticM = values['dp-samples-m'] !== undefined ? Number(values['dp-samples-m']) : undefined;
  if (dpStochasticM !== undefined && (!Number.isSafeInteger(dpStochasticM) || dpStochasticM < 1 || dpStochasticM > 32)) {
    throw new Error('--dp-samples-m debe ser un entero entre 1 y 32.');
  }
  const policy = values.policy ?? 'utility-2.1-mc';
  const hasExplicitPhaseA = values['phase-a'] !== undefined || values['recover-counters'] !== undefined || values['structured-swaps'] !== undefined;
  const phaseA = policy === 'shadow-2.2-dp'
    ? resolvePhaseAConfig(
        hasExplicitPhaseA
          ? {
              arm: values['phase-a'],
              recoverCounters: values['recover-counters'],
              structuredSwaps: values['structured-swaps'],
            }
          : { arm: 'A2' },
      )
    : resolveShopPolicyProfile({
        policy,
        phaseA: hasExplicitPhaseA
          ? {
              arm: values['phase-a'],
              recoverCounters: values['recover-counters'],
              structuredSwaps: values['structured-swaps'],
            }
          : undefined,
        consumer: 'sweep',
      }).phaseA;
  const backend = parseBackend(values.backend ?? 'balatrobot');
  const fastRpc = values['fast-rpc'] === true || backend === 'jackdaw';
  const unlockProfile = values['unlock-profile'] ?? 'initially_unlocked';
  if (!['initially_unlocked', 'full_collection'].includes(unlockProfile)) {
    throw new Error('--unlock-profile debe ser initially_unlocked o full_collection.');
  }
  const workers = values.workers !== undefined ? Number(values.workers) : 1;
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 32) {
    throw new Error('--workers debe ser un entero entre 1 y 32.');
  }
  return {
    ...values,
    port: parsePort(values.port),
    backend,
    fastRpc,
    unlockProfile,
    workers,
    policy,
    dpMarginTau,
    dpStochasticM,
    epsilon,
    exploreMode,
    phaseA,
  };
}

async function main() {
  const values = parseSweepArgs();
  const { port } = values;
  const outDir = resolve(values.output);
  let deck = (values.deck ?? 'BLUE').toUpperCase();
  let stake = (values.stake ?? 'WHITE').toUpperCase();
  let runsSpec = [];
  if (values.lote) {
    const lote = JSON.parse(readFileSync(resolve(values.lote), 'utf8'));
    deck = (values.deck ?? lote.profile?.deck ?? 'BLUE').toUpperCase();
    stake = (values.stake ?? lote.profile?.stake ?? 'WHITE').toUpperCase();
    runsSpec = lote.runs.map(r => ({ runId: r.runId, seed: r.seed }));
  } else {
    runsSpec = values.seeds.split(',').map(s => s.trim()).filter(Boolean)
      .map((seed, i) => ({ runId: `sweep-${String(i + 1).padStart(2, '0')}-${seed}`, seed }));
  }
  assert.ok(runsSpec.length > 0, 'Se requiere al menos una semilla.');
  const maxActions = values['max-actions'] ? Number(values['max-actions']) : 600;
  mkdirSync(outDir, { recursive: true });
  const cfgPath = resolve(outDir, 'sweep-config.json');
  const batchProfile = values.policy === 'shadow-2.2-dp'
    ? null
    : resolveShopPolicyProfile({ policy: values.policy, phaseA: values.phaseA, consumer: 'sweep' });
  const effectiveConfig = {
    deck, stake,
    backend: values.backend,
    fastRpc: values.fastRpc,
    ...(values.backend === 'jackdaw' ? { unlockProfile: values.unlockProfile } : {}),
    policy: values.policy,
    ...(batchProfile ? {
      extractorVersion: batchProfile.extractorVersion,
      b2Flags: batchProfile.b2Flags,
    } : {}),
    ...(values.dpMarginTau !== undefined ? { dpMarginTau: values.dpMarginTau } : {}),
    ...(values.dpStochasticM !== undefined ? { dpStochasticM: values.dpStochasticM } : {}),
    epsilon: values.epsilon, exploreMode: values.exploreMode, phaseA: values.phaseA, maxActions,
  };
  const batchConfig = {
    startedAt: new Date().toISOString(),
    ...effectiveConfig,
    port,
    runs: runsSpec,
    version: versionManifest(effectiveConfig),
  };
  if (existsSync(cfgPath)) {
    if (!values.resume) throw new Error('El directorio de sweep ya existe. Usa un directorio nuevo o --resume para conservar resultados previos.');
    const previous = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(previous.port ?? parsePort(), port, 'El barrido pertenece a otro puerto. Usa un directorio de salida distinto.');
  } else {
    writeFileSync(cfgPath, JSON.stringify(batchConfig, null, 2) + '\n', { flag: 'wx' });
  }

  const game = openPrivateGame({ readOnly: false, port, backend: values.backend });
  // A fully resumed sweep or a journal collision must not reset an untouched game.
  let needsReset = false;
  const rpc = (...args) => {
    needsReset = true;
    return game(...args);
  };
  const cleanup = async () => {
    if (!needsReset) return;
    try {
      if (values.backend === 'jackdaw') await rpc('menu');
      else resetToMenu(port);
      needsReset = false;
    } catch { /* best effort */ }
  };
  const advisor = createLiveAdvisor({
    policy: values.policy,
    ...(values.dpMarginTau !== undefined ? { dpMarginTau: values.dpMarginTau } : {}),
    ...(values.dpStochasticM !== undefined ? { dpStochasticM: values.dpStochasticM } : {}),
    epsilon: values.epsilon,
    exploreMode: values.exploreMode,
    phaseA: values.phaseA,
  });
  const summaries = [];
  try {
    for (const spec of runsSpec) {
      const existing = resolve(outDir, spec.runId, 'sweep-summary.json');
      if (values.resume && existsSync(existing)) {
        summaries.push(JSON.parse(readFileSync(existing, 'utf8')));
        continue;
      }
      let res;
      try {
        res = await runSingleSweepSeed({
          rpc, advisor, ...spec, deck, stake, outDir, maxActions, port,
          backend: values.backend, fastRpc: values.fastRpc, unlockProfile: values.unlockProfile,
        });
      } catch (err) {
        console.error(`SWEEP ERROR ${spec.runId} (${spec.seed}):`, err?.message ?? err);
        const errKind = err?.code === 'BOSS_ENTRY_DESYNC' ? 'boss_entry_desync' : 'rpc_error';
        res = summarizeSweepRun({
          runId: spec.runId, seed: spec.seed, port, profile: { deck, stake, seed: spec.seed },
          outcome: 'error', finalAnte: err?.desync?.ante ?? 0, finalRound: err?.desync?.round ?? 0, finalMoney: 0, finalJokers: [],
          decisions: [], hands: { total: 0, efhiii: 0, heuristic: 0 },
          anomalies: [{ kind: errKind, step: 0, ante: err?.desync?.ante ?? 0, money: 0, detail: String(err?.message ?? err) }],
          elapsedSec: 0,
        });
        await cleanup();
      }
      summaries.push(res);
      console.log(`SWEEP ${res.runId} (${res.seed}): ${res.outcome} Ante=${res.finalAnte} $${res.finalMoney} anomalies=${res.anomalies.length} (${res.elapsedSec}s)`);
    }
  } finally {
    try { await advisor.close(); } finally { await cleanup(); }
  }

  const batch = { startedAt: batchConfig.startedAt, deck, stake, port, version: batchConfig.version, runs: summaries };
  writeFileSync(resolve(outDir, 'sweep-batch.json'), JSON.stringify(batch, null, 2) + '\n');
  writeFileSync(resolve(outDir, 'sweep-report.md'), renderSweepReport(batch));
  console.log(JSON.stringify({
    port,
    total: summaries.length,
    won: summaries.filter(r => r.outcome === 'won').length,
    report: resolve(outDir, 'sweep-report.md'),
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

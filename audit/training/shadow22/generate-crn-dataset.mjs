/** Stage 2.1d/2.1e: CRN counterfactual dataset generator & auditor for Shadow 2.2 DP.
 *
 * Guarantees (Etapa 2.1d audited):
 * - B1: Shop joker offer public counters (`Ancient`, `Castle`, `Mail`, `Idol`, `To Do List`)
 *   are preserved verbatim across hydration, purchase, and swap (`0` unjustified target drift).
 * - B2: Hieroglyph/Petroglyph Ante & blind reconstruction preserved (`0` Ante/target jumps).
 * - B3: Determinism classified empirically by `canonicalValueStateHash` equality across all K
 *   CRN worlds (automatically catching `Overstock`, `Hieroglyph` boss rerolls, random tarots,
 *   rerolls, and packs as stochastic per-world reveal observations).
 * - B4: `The Pillar` `playedCardIdsThisAnte` reconstructed from chronological run history;
 *   unrecoverable or deck-mismatched Pillar prefixes are explicitly excluded in `manifest.json`.
 * - B5: Exact parity of shop step budget (`swap` = 2 steps), loop guard (`seenShopAdvice`),
 *   auto-consumable counter (`shopConsUses`), `consultSweepShop` API-block retries, and
 *   optional live `verifyPi0Parity` assertion against unforced `simulateRun`.
 * - B6: Strict action-specific postconditions + `validateCurrentState` on every root execution
 *   (`0` silent no-ops allowed).
 * - B7: Aligned with canonical `exitShop()` and `resolveOpenPackMacroPi0` in `transition.ts`.
 * - B9/B10: Explicit `unlockProfile: 'initially_unlocked'`, isolated `CRN_SCOPES.TEACHER_CRN`,
 *   per-world tactical survival telemetry (`survivedNextBlind`, `survivedNextBoss`),
 *   non-destructive `--resume` `manifest.json` with hashes & full prefix inventory, and
 *   cluster-robust SE by run + exhaustive balanced CRN partition sensitivity in `auditCrnDataset`.
 *
 * Usage:
 *   node audit/training/shadow22/generate-crn-dataset.mjs \
 *     --runs audit/training/runs/tr23-core-100-a2exp --split train_core \
 *     --out audit/training/runs/crn-dataset-v2/train_core --prefixes 600 --worlds 6 --workers 10 [--resume] */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { assessShopWithSelectiveSim, FAST_MC_SELECTIVE_BUDGET_MS, FAST_MC_SELECTIVE_MAX_CANDIDATES, FAST_MC_SELECTIVE_SAMPLES } from '../../../dist/src/advisor/selective-sim.js';
import { UTILITY_MODEL_V2_1_BT } from '../../../dist/src/advisor/models/utility-v2.1-bt.js';
import { buildStructuredShopPlan } from '../../../dist/src/advisor/shadow22/actions.js';
import { normalizeCanonicalJokerId, resolvePhaseAConfig } from '../../../dist/src/advisor/shadow22/contract.js';
import {
  canonicalValueStateHash,
  normalizeCanonicalConsumableId,
  SHADOW22_TARGET_UNLOCK_PROFILE,
  SHADOW22_VALUE_HASH_VERSION,
} from '../../../dist/src/advisor/shadow22/pool.js';
import { ownsCashScalingJoker, TIER2_SCALING_JOKERS, TIER3_XMULT_JOKERS } from '../../../dist/src/advisor/shop-fallback.js';
import { BOSS_CATALOG } from '../../../dist/src/catalog/bosses.js';
import { interestCap } from '../../../dist/src/catalog/economy-vouchers.js';
import { PLANET_HANDS } from '../../../dist/src/rules/planet.js';
import { validateCurrentState } from '../../../dist/src/state/validation.js';
import { parseCardPermanentBonus } from '../../../tools/playtest-visible-state.mjs';
import { adaptLiveState, visibleState } from '../../live-policy/advice.mjs';
import { planSafeConsumableUse } from '../../live-policy/consumables.mjs';
import { syncDeckFromBetweenRoundMultiset } from '../../live-policy/deck-tracker.mjs';
import { planPreBlindJokerOrder } from '../../live-policy/joker_order.mjs';
import { parseBalatroBotJokerTooltip } from '../../live-policy/public-counters-adapter.mjs';
import { advanceTracker } from '../../live-policy/session.mjs';
import {
  confirmVisibleSwapPostBuy,
  consultSweepShop,
  mapAdvisorShopAction,
  pickDeterministicPack,
  revalidateVisibleSwapPostSell,
  snapshotVisiblePostSell,
  validateVisibleSwapPreSell,
} from '../../live-policy/sweep.mjs';
import { loadShadow22Splits } from '../shadow22-splits.mjs';
import { CRN_SCOPES } from './crn.mjs';
import {
  createInProcessAdvisor,
  hydrateSimWorldFromSnapshot,
  matchPlayedCardSpecsToDeckIds,
  simulateRun,
} from './sim-run.mjs';
import { buildVisibleFromWorld, HAND_ID_TO_EN, hydrateStateFromSnapshot } from './sim-visible.mjs';

export const CRN_DATASET_VERSION = 'shadow22-crn-dataset-2';
export const SIM_ENGINE_VERSION = 'shadow22-sim-2.1d';

const PHASE_A2 = resolvePhaseAConfig({ arm: 'A2' });
const COPIER_JOKERS = new Set(['blueprint', 'brainstorm']);
const XMULT_OR_COPIER = new Set([...TIER3_XMULT_JOKERS, ...COPIER_JOKERS]);
const SCALING_JOKERS = new Set([...TIER2_SCALING_JOKERS]);
const INSTANT_TAROTS = new Set([
  'c_high_priestess', 'c_emperor', 'c_hermit',
  'c_wheel_of_fortune', 'c_temperance', 'c_judgement',
]);
const BOSS_NAME_TO_ID = new Map(BOSS_CATALOG.map(b => [b.name.toLowerCase(), b.id]));
const ALLOWED_TRACKER_KEYS = [
  'revision', 'lastCleared', 'activeBlind', 'knownDeckUnmodified', 'deckCards',
  'deckTrackingMode', 'deckSeq', 'skips', 'pendingTags', 'handsPlayed',
  'unusedDiscards', 'tarotsUsed', 'planetsUsed', 'jokerCounters',
];
const ALL_SEED_PATTERN = /\b(?:VL5A|DV2A|EX1A|EX8A|TR22|TR23|VN5A)[A-Z0-9]{4}\b/u;
const FORBIDDEN_H1_KEYS = ['"sort_id"', '"scoreDelta"', '"finalAnte"', '"rawSeed"', '"factualBlindOutcome"'];

const ENH_MAP = Object.freeze({
  NONE: 'none', BONUS: 'bonus', MULT: 'mult', WILD: 'wild',
  GLASS: 'glass', STEEL: 'steel', STONE: 'stone', GOLD: 'gold', LUCKY: 'lucky',
});
const ED_MAP = Object.freeze({
  NONE: 'base', BASE: 'base', FOIL: 'foil', HOLO: 'holographic',
  HOLOGRAPHIC: 'holographic', POLYCHROME: 'polychrome', NEGATIVE: 'negative',
});
const SEAL_MAP = Object.freeze({
  NONE: 'none', GOLD: 'gold', RED: 'red', BLUE: 'blue', PURPLE: 'purple',
});

export const DEFAULT_ANTE_STRATA_WEIGHTS = Object.freeze({
  A1_A2: 0.20,
  A3_A5: 0.44,
  A6_A7: 0.24,
  A8: 0.12,
});

const factVal = f => (f?.status === 'known' ? f.value : undefined);

function shaFloat(text) {
  const hex = createHash('sha256').update(text).digest('hex').slice(0, 8);
  return parseInt(hex, 16) / 0x100000000;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function round4(x) {
  return Number.isFinite(x) ? Number(x.toFixed(4)) : null;
}

function anteStratum(ante) {
  if (ante <= 2) return 'A1_A2';
  if (ante <= 5) return 'A3_A5';
  if (ante <= 7) return 'A6_A7';
  return 'A8';
}

function getGitMeta() {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim();
    return { commit, dirty: status.length > 0 };
  } catch {
    return { commit: 'unknown', dirty: true };
  }
}

function findRunDirs(rootDir) {
  const dirs = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = resolve(dir, name);
      if (!statSync(p).isDirectory()) continue;
      if (name.startsWith('sweep-')) dirs.push(p);
      else walk(p);
    }
  };
  walk(resolve(rootDir));
  return dirs.sort();
}

function cardToPublicSpec(c) {
  if (!c || c.state?.hidden || !c.value?.rank || !c.value?.suit) return null;
  const rank = c.value.rank === 'T' ? '10' : String(c.value.rank);
  const suit = String(c.value.suit);
  const enhancement = ENH_MAP[String(c.modifier?.enhancement ?? 'NONE').toUpperCase()] ?? 'none';
  const edition = ED_MAP[String(c.modifier?.edition ?? 'NONE').toUpperCase()] ?? 'base';
  const seal = SEAL_MAP[String(c.modifier?.seal ?? 'NONE').toUpperCase()] ?? 'none';
  const extraChips = parseCardPermanentBonus(c, rank, enhancement) ?? 0;
  return { rank, suit, enhancement, edition, seal, extraChips };
}

/** Canonical loop-guard signature matching `sweep.mjs` and `sim-run.mjs` verbatim (B5). */
export function shopAdviceSignature(advice) {
  const action = advice?.action;
  const status = advice?.status ?? 'ready';
  if (action?.method === 'swap') {
    return `${status}:swap:${action.sell?.id ?? ''}:${action.buy?.id ?? ''}`;
  }
  return `${status}:${action?.kind ?? ''}:${action?.area ?? ''}:${action?.id ?? ''}`;
}

/** Build a compact, strictly H1-sanitized & pseudonymized snapshot (`visible` + `tracker`).
 * Drops redundant `tracker.deckCards` whenever `visible.deckMultiset` is present (preserving exact
 * `adaptLiveState` parity while cutting JSONL size ~3x). */
export function compactSanitizedSnapshot(rawVisible, rawTracker, pseudoRunId) {
  const cleanVisible = visibleState(rawVisible);
  const cleanTracker = { runId: pseudoRunId };
  for (const key of ALLOWED_TRACKER_KEYS) {
    if (key === 'deckCards' && cleanVisible.deckMultiset) continue;
    if (rawTracker?.[key] !== undefined) cleanTracker[key] = structuredClone(rawTracker[key]);
  }
  return { visible: cleanVisible, tracker: cleanTracker };
}

/** Verify strictly that an emitted dataset record contains ZERO raw seeds or H1-forbidden keys. */
export function assertDatasetRecordH1Clean(record, forbiddenSeed = null) {
  const serialized = JSON.stringify(record);
  if (forbiddenSeed && serialized.includes(String(forbiddenSeed))) {
    throw new Error(`Seed leak detected inside CRN dataset record (prefix=${record?.prefixId ?? '?'}).`);
  }
  if (ALL_SEED_PATTERN.test(serialized)) {
    throw new Error(`Split seed pattern matched inside CRN dataset record (prefix=${record?.prefixId ?? '?'}).`);
  }
  for (const key of FORBIDDEN_H1_KEYS) {
    if (serialized.includes(key)) {
      throw new Error(`Forbidden H1 key ${key} found inside CRN dataset record (prefix=${record?.prefixId ?? '?'}).`);
    }
  }
  return true;
}

function sourceChoice(offerId) {
  const match = /^api-(card|voucher|pack|joker|consumable)-(\d+)$/.exec(offerId ?? '');
  return match ? { offerId, area: match[1], id: Number(match[2]) } : {};
}

/** Convert a `GeneratedShopCandidate` entry into the exact `advice` object expected by `mapAdvisorShopAction`. */
export function candidateEntryToAdvice(entry, policyTag = 'utility-2.1-mc') {
  const act = entry.candidate.action;
  const structuredPlan = buildStructuredShopPlan(act, {
    soldCatalogId: entry.candidate.soldJokerCatalogId,
    boughtCatalogId: entry.candidate.boughtJokerCatalogId,
  });
  let action;
  if (structuredPlan.actionKind === 'hold') {
    action = { kind: 'hold', method: 'next_round', plan: structuredPlan };
  } else if (structuredPlan.actionKind === 'reroll') {
    action = { kind: 'reroll', method: 'reroll', plan: structuredPlan };
  } else if (structuredPlan.actionKind === 'swap_joker' && structuredPlan.sellInstanceId && structuredPlan.offerId) {
    action = {
      kind: 'swap_joker',
      method: 'swap',
      sell: { ...sourceChoice(structuredPlan.sellInstanceId), ...(structuredPlan.soldCatalogId ? { catalogId: structuredPlan.soldCatalogId } : {}) },
      buy: { ...sourceChoice(structuredPlan.offerId), ...(structuredPlan.boughtCatalogId ? { catalogId: structuredPlan.boughtCatalogId } : {}) },
      plan: structuredPlan,
    };
  } else if (structuredPlan.actionKind === 'sell_joker' && structuredPlan.sellInstanceId) {
    action = {
      kind: 'sell_joker',
      method: 'sell',
      ...sourceChoice(structuredPlan.sellInstanceId),
      plan: structuredPlan,
    };
  } else if (structuredPlan.actionKind === 'open_pack' && structuredPlan.offerId) {
    action = { kind: 'pack', method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
  } else if ((structuredPlan.actionKind === 'buy_use_planet' || structuredPlan.actionKind === 'buy_use_tarot') && structuredPlan.offerId) {
    action = { kind: 'buy_use', method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
  } else if (structuredPlan.offerId) {
    action = { kind: structuredPlan.actionKind, method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
  } else {
    action = { kind: structuredPlan.actionKind, method: null, plan: structuredPlan };
  }
  return {
    status: 'ready',
    policy: policyTag,
    action,
    advice: {
      shop: { title: act.steps.join(' → '), reason: act.steps.join(' → ') },
      structuredPlan,
    },
  };
}

/** Extract all eligible H1 shop prefixes from a sweep root, preserving chronological public history
 * (`seenBossIds`, `grosMichelExtinct`, `playedCardSpecsThisAnte` for B4 The Pillar, and exact
 * `shopStepsUsed` / `shopConsUsesInVisit` / `seenShopAdviceInVisit` for B5 parity). */
export function extractCandidatePrefixes(runsRoot, { splitName, seedToFold, allowedSeeds = null }) {
  const dirs = findRunDirs(runsRoot);
  const candidates = [];
  const excludedPrefixes = [];
  let validRuns = 0;

  for (const dir of dirs) {
    const summaryPath = resolve(dir, 'sweep-summary.json');
    if (!existsSync(summaryPath)) continue;
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    if (summary.outcome !== 'won' && summary.outcome !== 'lost') continue;
    const rawSeed = summary.seed;
    if (allowedSeeds && !allowedSeeds.has(rawSeed)) {
      throw new Error(`Semilla fuera del split autorizado (${splitName}) detectada en ${dir}.`);
    }
    const fold = splitName === 'train_core' ? (seedToFold.get(rawSeed) ?? null) : 'train_cal';
    if (!fold) {
      throw new Error(`Semilla sin fold asignado en ${splitName}.`);
    }

    validRuns++;
    const runKey = `${fold}:r${String(validRuns).padStart(3, '0')}`;
    const rows = readFileSync(resolve(dir, 'journal.jsonl'), 'utf8')
      .split(/\r?\n/u)
      .filter(Boolean)
      .map(line => JSON.parse(line));

    const intentById = new Map();
    for (const r of rows) {
      if (r.type === 'intent' && Number.isSafeInteger(r.id)) intentById.set(r.id, r);
    }

    const seenBossIds = new Set();
    let grosMichelPresentPrev = false;
    let grosMichelSoldId = null;
    let grosMichelExtinct = false;

    // B4: Chronological played-card history within current Ante (for The Pillar)
    let playedThisAnte = new Map();
    let pillarHistoryUncertain = false;
    let inBossBlind = false;

    // B5: Exact per-shop-visit execution counters matching sweep.mjs / sim-run.mjs
    let shopStepsUsed = 0;
    let shopConsUsesInVisit = 0;
    let seenShopAdviceInVisit = new Set();
    let lastVisitKey = '';
    let prefixSeqInRun = 0;

    for (const r of rows) {
      // 1. Update chronological public history strictly BEFORE evaluating any shop_advice at this row
      if (r.type === 'intent') {
        const st = r.visible?.state;
        if (st === 'BLIND_SELECT') {
          shopStepsUsed = 0;
          shopConsUsesInVisit = 0;
          seenShopAdviceInVisit = new Set();
          lastVisitKey = '';
        } else if (st === 'SELECTING_HAND') {
          inBossBlind = r.visible.blinds?.boss?.status === 'CURRENT';
          if (r.decision?.method === 'play' && Array.isArray(r.decision?.params?.cards)) {
            for (const idx of r.decision.params.cards) {
              const card = r.visible.hand?.cards?.[idx];
              const spec = cardToPublicSpec(card);
              if (!spec) {
                pillarHistoryUncertain = true;
              } else {
                const key = Number.isSafeInteger(card.id) ? `id:${card.id}` : `idx:${playedThisAnte.size}`;
                playedThisAnte.set(key, spec);
              }
            }
          }
        } else if (st === 'ROUND_EVAL' && r.decision?.method === 'cash_out') {
          if (inBossBlind || r.visible.blinds?.boss?.status === 'CURRENT') {
            playedThisAnte = new Map();
            pillarHistoryUncertain = false;
            inBossBlind = false;
          }
        } else if (st === 'SHOP') {
          const vk = `${r.visible.ante_num}:${r.visible.round_num}`;
          if (vk !== lastVisitKey) {
            lastVisitKey = vk;
            shopStepsUsed = 0;
            shopConsUsesInVisit = 0;
            seenShopAdviceInVisit = new Set();
          }
          if (r.decision?.method === 'sell' && Number.isSafeInteger(r.decision?.params?.joker)) {
            const jCard = r.visible?.jokers?.cards?.[r.decision.params.joker];
            if (jCard?.key === 'j_gros_michel') grosMichelSoldId = jCard.id;
          }
          // Count actual shop steps executed (swap = +2 via swap_sell + swap_buy; buy_use followUpUse = 0)
          if (r.origin === 'consumable_tool') {
            shopConsUsesInVisit++;
          } else if (r.origin === 'swap_sell' || r.origin === 'swap_buy') {
            shopStepsUsed++;
          } else if (r.origin === 'sweep_policy' && r.decision?.method !== 'use' && r.decision?.method !== 'next_round') {
            shopStepsUsed++;
          }
        }
        continue;
      }

      if (r.type === 'applied' && r.visible) {
        const vis = r.visible;
        const bossName = vis.blinds?.boss?.name;
        const bossStatus = vis.blinds?.boss?.status;
        if (bossName && (bossStatus === 'DEFEATED' || bossStatus === 'CURRENT')) {
          const bid = BOSS_NAME_TO_ID.get(String(bossName).toLowerCase());
          if (bid) seenBossIds.add(bid);
        }
        const jCards = vis.jokers?.cards ?? [];
        const hasGros = jCards.some(j => j.key === 'j_gros_michel');
        if (vis.state === 'SHOP' && grosMichelPresentPrev && !hasGros && grosMichelSoldId === null) {
          grosMichelExtinct = true;
        }
        if (hasGros) {
          grosMichelPresentPrev = true;
          grosMichelSoldId = null;
        } else if (vis.state !== 'ROUND_EVAL') {
          grosMichelPresentPrev = false;
          grosMichelSoldId = null;
        }
        continue;
      }

      if (r.type !== 'shop_advice') continue;
      if (r.blockedBy) continue;

      const intent = intentById.get(r.id);
      const sigHere = shopAdviceSignature(r);
      const shouldRecordSig = Boolean(r.mapped && r.mapped.method !== 'reroll' && r.mapped.method !== 'next_round');

      if (r.retry || !intent || intent.visible?.state !== 'SHOP') {
        if (shouldRecordSig) seenShopAdviceInVisit.add(sigHere);
        continue;
      }

      const vis = intent.visible;
      const tracker = intent.tracker;
      const visitKey = `${vis.ante_num}:${vis.round_num}`;
      if (visitKey !== lastVisitKey) {
        lastVisitKey = visitKey;
        shopStepsUsed = 0;
        shopConsUsesInVisit = 0;
        seenShopAdviceInVisit = new Set();
      }

      const ante = Number(vis.ante_num ?? 1);
      const round = Number(vis.round_num ?? 0);
      const remainingShopSteps = Math.max(0, 10 - shopStepsUsed);

      prefixSeqInRun++;
      const prefixId = `${splitName}:${runKey}:p${String(prefixSeqInRun).padStart(3, '0')}`;
      const recordExcluded = (reason, detail = null) => {
        excludedPrefixes.push({
          prefixId,
          splitName,
          fold,
          runKey,
          ante,
          round,
          visitStep: shopStepsUsed,
          reason,
          ...(detail ? { detail } : {}),
        });
      };

      // B5 exclusion 1: need >= 2 remaining shop steps so swaps are legal counterfactuals
      if (remainingShopSteps < 2) {
        recordExcluded('insufficient_remaining_shop_steps', `shopStepsUsed=${shopStepsUsed}`);
        if (shouldRecordSig) seenShopAdviceInVisit.add(sigHere);
        continue;
      }

      // B5 exclusion 2: if a safe consumable auto-use would preempt shop advice in simulateRun
      if (shopConsUsesInVisit < 8 && planSafeConsumableUse(vis) !== null) {
        recordExcluded('pending_safe_consumable');
        if (shouldRecordSig) seenShopAdviceInVisit.add(sigHere);
        continue;
      }

      const money = Number(vis.money ?? 0);
      const jokers = vis.jokers?.cards ?? [];
      const creditLim = jokers.reduce((s, j) => s + (j.key === 'j_credit_card' ? 20 : 0), 0);
      const buyBudget = money + creditLim;
      const rerollCost = Number(vis.round?.reroll_cost ?? 5);
      const anyShopBuyable = (vis.shop?.cards ?? []).some(c => Number(c.cost?.buy ?? 99) <= buyBudget)
        || (vis.packs?.cards ?? []).some(p => Number(p.cost?.buy ?? 99) <= buyBudget)
        || (vis.vouchers?.cards ?? []).some(v => Number(v.cost?.buy ?? 99) <= buyBudget)
        || rerollCost <= buyBudget;
      if (!anyShopBuyable && jokers.length === 0) {
        recordExcluded('degenerate_hold_only');
        if (shouldRecordSig) seenShopAdviceInVisit.add(sigHere);
        continue;
      }

      // B4: Reconstruct & verify played-card history for The Pillar (never silently default to empty!)
      let playedCardSpecsThisAnte = [];
      const isUpcomingPillar = vis.blinds?.boss?.name === 'The Pillar' && vis.blinds?.boss?.status === 'UPCOMING';
      if (isUpcomingPillar) {
        if (pillarHistoryUncertain) {
          recordExcluded('pillar_history_unrecoverable', 'hidden_card_played_in_ante');
          if (shouldRecordSig) seenShopAdviceInVisit.add(sigHere);
          continue;
        }
        playedCardSpecsThisAnte = [...playedThisAnte.values()].map(sp => ({
          rank: sp.rank,
          suit: sp.suit,
          enhancement: sp.enhancement,
          edition: sp.edition,
          seal: sp.seal,
          extraChips: sp.extraChips,
        }));
        if (playedCardSpecsThisAnte.length > 0) {
          const { state: checkState } = hydrateStateFromSnapshot(vis, tracker);
          const deckCards = factVal(checkState.observed.deck)?.cards ?? [];
          const match = matchPlayedCardSpecsToDeckIds(playedCardSpecsThisAnte, deckCards);
          if (!match.ok) {
            recordExcluded('pillar_history_deck_mismatch', JSON.stringify(match.unmatchedSpec));
            if (shouldRecordSig) seenShopAdviceInVisit.add(sigHere);
            continue;
          }
        }
      }

      // Compute clean H1 priority metadata (strictly from visible pre-decision state!)
      const jokerLimit = Number(vis.jokers?.limit ?? 5);
      const jokersFull = jokers.length >= jokerLimit;
      const shopCards = vis.shop?.cards ?? [];
      const hasShopJoker = shopCards.some(c => c.set === 'JOKER');
      const hasXMultOrScalerOffer = shopCards.some(c => {
        if (c.set !== 'JOKER') return false;
        const canon = normalizeCanonicalJokerId(c.key ?? '');
        return XMULT_OR_COPIER.has(canon) || SCALING_JOKERS.has(canon);
      });
      const usedVouchers = Object.keys(vis.used_vouchers ?? {});
      const cap = 5 * interestCap(usedVouchers);
      const hasCashScaler = jokers.some(j => j.key === 'j_bull' || j.key === 'j_bootstraps');
      const hasAffordableVoucher = (vis.vouchers?.cards ?? []).some(v => Number(v.cost?.buy ?? 99) <= money);
      const hasAffordablePack = (vis.packs?.cards ?? []).some(p => Number(p.cost?.buy ?? 99) <= money);
      const pi0Kind = r.shadow?.exploration?.pi0ActionKind ?? r.action?.kind ?? null;
      const wasExploredStep = Boolean(r.shadow?.exploration?.explored);
      const baseWr = Number.isFinite(r.shadow?.selectiveSim?.baseWinRate) ? r.shadow.selectiveSim.baseWinRate : null;

      const tags = [];
      if (jokersFull && hasXMultOrScalerOffer) tags.push('SLOT_LOCK_5_5_KEY_OFFER');
      else if (jokersFull && hasShopJoker) tags.push('SLOT_LOCK_5_5');
      if (!hasCashScaler && money >= cap + 5 && pi0Kind === 'hold') tags.push('OVERCAP_HOLD');
      else if (!hasCashScaler && money >= cap + 8) tags.push('OVERCAP_STATE');
      if (wasExploredStep) tags.push('EXPLORED_STEP');
      if (hasAffordableVoucher) tags.push('AFFORDABLE_VOUCHER');
      if (hasAffordablePack && shopStepsUsed === 0) tags.push('PACK_ENTRY');
      if (baseWr !== null && baseWr >= 0.15 && baseWr <= 0.92) tags.push('PIVOTAL_SURVIVAL');
      if (ante === 8) tags.push('ANTE8_CLOSING');
      if (ante <= 2) tags.push('EARLY_ECONOMY');
      if (isUpcomingPillar) tags.push('THE_PILLAR_UPCOMING');

      let priority = 0;
      if (tags.includes('SLOT_LOCK_5_5_KEY_OFFER')) priority += 100;
      else if (tags.includes('SLOT_LOCK_5_5')) priority += 55;
      if (tags.includes('OVERCAP_HOLD')) priority += 85;
      else if (tags.includes('OVERCAP_STATE')) priority += 30;
      if (wasExploredStep) priority += 70;
      if (tags.includes('PIVOTAL_SURVIVAL')) priority += 40;
      if (tags.includes('AFFORDABLE_VOUCHER')) priority += 25;
      if (tags.includes('ANTE8_CLOSING')) priority += 35;
      if (tags.includes('EARLY_ECONOMY') && shopStepsUsed === 0) priority += 20;

      const snapshot = compactSanitizedSnapshot(vis, tracker, prefixId);

      candidates.push({
        prefixId,
        splitName,
        fold,
        runKey,
        rawSeed, // Used ONLY in-memory for leak verification; NEVER written to disk!
        ante,
        round,
        stratum: anteStratum(ante),
        visitKey,
        visitStep: shopStepsUsed,
        shopStepsUsed,
        remainingShopSteps,
        shopConsUsesInVisit,
        seenShopAdviceInVisit: [...seenShopAdviceInVisit],
        seenBossIds: [...seenBossIds].sort(),
        grosMichelExtinct,
        playedCardSpecsThisAnte,
        tags,
        priority,
        snapshot,
      });

      // Record this advice signature strictly AFTER capturing the pre-decision prefix
      if (shouldRecordSig) seenShopAdviceInVisit.add(sigHere);
    }
  }

  return { validRuns, candidates, excludedPrefixes };
}

/** Deterministic stratified selection balanced by fold and Ante stratum (~75% high-priority bifurcations,
 * ~25% uniform routine shop visits, capped per visit and per run). */
export function selectStratifiedPrefixes(candidates, {
  targetTotal,
  strataWeights = DEFAULT_ANTE_STRATA_WEIGHTS,
  routineFraction = 0.25,
  maxPerVisit = 1,
  seedSalt = 'shadow22-crn-select-v2',
}) {
  const folds = [...new Set(candidates.map(c => c.fold))].sort();
  if (!folds.length) return [];
  const basePerFold = Math.floor(targetTotal / folds.length);
  const remainderFolds = targetTotal - basePerFold * folds.length;
  const selected = [];

  for (let fIdx = 0; fIdx < folds.length; fIdx++) {
    const fold = folds[fIdx];
    const foldQuota = basePerFold + (fIdx < remainderFolds ? 1 : 0);
    const foldCands = candidates.filter(c => c.fold === fold);
    const runKeys = [...new Set(foldCands.map(c => c.runKey))];
    const maxPerRun = Math.max(4, Math.ceil((foldQuota / Math.max(1, runKeys.length)) * 1.65));

    const pickedIds = new Set();
    const visitCounts = new Map();
    const runCounts = new Map();
    const foldPicked = [];

    const canTake = c => {
      if (pickedIds.has(c.prefixId)) return false;
      const vk = `${c.runKey}|${c.visitKey}`;
      const visitCap = c.tags.includes('SLOT_LOCK_5_5_KEY_OFFER') ? Math.max(maxPerVisit, 2) : maxPerVisit;
      if ((visitCounts.get(vk) ?? 0) >= visitCap) return false;
      if ((runCounts.get(c.runKey) ?? 0) >= maxPerRun) return false;
      return true;
    };

    const take = (c, bucket) => {
      pickedIds.add(c.prefixId);
      const vk = `${c.runKey}|${c.visitKey}`;
      visitCounts.set(vk, (visitCounts.get(vk) ?? 0) + 1);
      runCounts.set(c.runKey, (runCounts.get(c.runKey) ?? 0) + 1);
      foldPicked.push({ ...c, selectionBucket: bucket });
    };

    const strataOrder = ['A1_A2', 'A3_A5', 'A6_A7', 'A8'];
    const stratumQuotas = {};
    let allocated = 0;
    for (let i = 0; i < strataOrder.length; i++) {
      const s = strataOrder[i];
      const q = i === strataOrder.length - 1
        ? Math.max(0, foldQuota - allocated)
        : Math.round(foldQuota * (strataWeights[s] ?? 0.25));
      stratumQuotas[s] = q;
      allocated += q;
    }

    for (const s of strataOrder) {
      const q = stratumQuotas[s];
      if (q <= 0) continue;
      const routineTarget = Math.max(1, Math.round(q * routineFraction));
      const priorityTarget = Math.max(0, q - routineTarget);
      const pool = foldCands.filter(c => c.stratum === s);

      const byPriority = [...pool].sort((a, b) =>
        (b.priority - a.priority)
        || (shaFloat(`${seedSalt}:p:${a.prefixId}`) - shaFloat(`${seedSalt}:p:${b.prefixId}`)),
      );
      let takenHere = 0;
      for (const c of byPriority) {
        if (takenHere >= priorityTarget) break;
        if (!canTake(c)) continue;
        take(c, 'bifurcation');
        takenHere++;
      }

      const byUniform = [...pool].sort((a, b) =>
        shaFloat(`${seedSalt}:u:${a.prefixId}`) - shaFloat(`${seedSalt}:u:${b.prefixId}`),
      );
      for (const c of byUniform) {
        if (takenHere >= q) break;
        if (!canTake(c)) continue;
        take(c, 'routine');
        takenHere++;
      }
    }

    if (foldPicked.length < foldQuota) {
      const rest = [...foldCands].sort((a, b) =>
        (b.priority - a.priority)
        || (shaFloat(`${seedSalt}:bf:${a.prefixId}`) - shaFloat(`${seedSalt}:bf:${b.prefixId}`)),
      );
      for (const c of rest) {
        if (foldPicked.length >= foldQuota) break;
        if (pickedIds.has(c.prefixId)) continue;
        const vk = `${c.runKey}|${c.visitKey}`;
        if ((visitCounts.get(vk) ?? 0) >= 2) continue;
        take(c, 'backfill');
      }
    }

    selected.push(...foldPicked);
  }

  return selected;
}

function mappedActionsEquivalent(a, b) {
  if (!a || !b || a.method !== b.method) return false;
  if (a.method === 'next_round' || a.method === 'reroll') return true;
  if (a.method === 'swap') {
    return a.sell?.id === b.sell?.id && a.buy?.id === b.buy?.id;
  }
  return JSON.stringify(a.params ?? {}) === JSON.stringify(b.params ?? {})
    && Boolean(a.followUpUse) === Boolean(b.followUpUse);
}

/** Select exact `pi0` (via `consultSweepShop` + loop guard for B5 parity) + `hold` +
 * 1-2 highest-information H2-legal & BalatroBot-executable counterfactual actions. */
export async function selectRootCounterfactualActions(vis, tracker, {
  remainingShopSteps = 10,
  seenShopAdvice = [],
  prefixId = 'p0',
  advisor = null,
} = {}) {
  const adapted = adaptLiveState(vis, tracker, { phaseA: PHASE_A2 }).state;
  const shadow = assessShopWithSelectiveSim(adapted, {
    model: UTILITY_MODEL_V2_1_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    selectiveSim: {
      engine: 'fast-mc',
      samples: FAST_MC_SELECTIVE_SAMPLES,
      maxCandidates: FAST_MC_SELECTIVE_MAX_CANDIDATES,
      uncertaintyThreshold: 0,
      budgetMs: FAST_MC_SELECTIVE_BUDGET_MS,
      strictObservedCounters: true,
    },
  });

  const isExecutable = entry => {
    const advice = candidateEntryToAdvice(entry);
    const mapped = mapAdvisorShopAction(advice, vis, { remainingShopSteps, adaptedState: adapted });
    if (!mapped) return null;
    if (mapped.method === 'swap') {
      const check = validateVisibleSwapPreSell(vis, mapped.sell.id, mapped.buy.id, {
        remainingShopSteps,
        adaptedState: adapted,
        sellOfferId: mapped.sell.offerId,
        buyOfferId: mapped.buy.offerId,
      });
      if (!check.ok) return null;
    }
    return { entry, advice, mapped, sig: shopAdviceSignature(advice) };
  };

  const execEntries = [];
  const seenActionIds = new Set();
  for (const entry of shadow.ranked) {
    const aid = entry.candidate?.action?.actionId;
    if (!aid || seenActionIds.has(aid)) continue;
    const ok = isExecutable(entry);
    if (ok) {
      seenActionIds.add(aid);
      execEntries.push(ok);
    }
  }

  if (execEntries.length < 2) {
    return { shadow, adapted, selected: [], pi0Meta: { resolvedViaExit: false, blockedBy: null } };
  }

  const holdItem = execEntries.find(x => x.entry.candidate.action.kind === 'hold') ?? null;
  const seenSet = new Set(Array.isArray(seenShopAdvice) ? seenShopAdvice : []);

  // B5: Consult exact `consultSweepShop` to reproduce simulateRun/sweep π₀ bit-for-bit!
  const ownAdvisor = !advisor;
  const activeAdvisor = advisor ?? createInProcessAdvisor({ phaseA: 'A2' });
  let pi0Item = null;
  const pi0Meta = { resolvedViaExit: false, exitReason: null, blockedBy: null };
  try {
    const { advice: liveAdvice, blockedBy } = await consultSweepShop(activeAdvisor, vis, tracker);
    pi0Meta.blockedBy = blockedBy ?? null;
    const liveSig = shopAdviceSignature(liveAdvice);
    const liveMapped = mapAdvisorShopAction(liveAdvice, vis, { remainingShopSteps, adaptedState: adapted });
    const liveIsLoop = Boolean(
      liveMapped
      && liveMapped.method !== 'reroll'
      && liveMapped.method !== 'next_round'
      && seenSet.has(liveSig),
    );
    if (!liveMapped || liveIsLoop || remainingShopSteps < 1) {
      pi0Meta.resolvedViaExit = true;
      pi0Meta.exitReason = !liveMapped ? 'non_executable' : liveIsLoop ? 'loop_guard' : 'step_limit';
      pi0Item = holdItem;
    } else {
      const livePlanId = liveAdvice.advice?.structuredPlan?.actionId ?? null;
      const matched = (livePlanId ? execEntries.find(x => x.entry.candidate.action.actionId === livePlanId) : null)
        ?? execEntries.find(x => mappedActionsEquivalent(x.mapped, liveMapped))
        ?? null;
      if (matched) {
        pi0Item = { ...matched, advice: liveAdvice, mapped: liveMapped, sig: liveSig };
      } else {
        // Rare edge: filtered retry produced a valid executable action not ranked in unfiltered shadow
        pi0Item = holdItem;
        pi0Meta.resolvedViaExit = true;
        pi0Meta.exitReason = 'unmatched_filtered_advice';
      }
    }
  } finally {
    if (ownAdvisor) await activeAdvisor.close();
  }

  if (!pi0Item) {
    return { shadow, adapted, selected: [], pi0Meta };
  }

  const picked = [];
  const pickedIds = new Set();
  const addPick = (item, role) => {
    if (!item) return false;
    const aid = item.entry.candidate.action.actionId;
    if (pickedIds.has(aid)) return false;
    pickedIds.add(aid);
    picked.push({ ...item, role });
    return true;
  };

  addPick(pi0Item, 'pi0');
  if (holdItem && holdItem.entry.candidate.action.actionId !== pi0Item.entry.candidate.action.actionId) {
    addPick(holdItem, 'hold_baseline');
  }

  const others = execEntries.filter(x => !pickedIds.has(x.entry.candidate.action.actionId));
  const bestOf = pred => others.find(x => !pickedIds.has(x.entry.candidate.action.actionId) && pred(x));

  const jokers = vis.jokers?.cards ?? [];
  const jokersFull = jokers.length >= (vis.jokers?.limit ?? 5);
  const money = Number(vis.money ?? 0);
  const cap = 5 * interestCap(Object.keys(vis.used_vouchers ?? {}));
  const isOvercap = !ownsCashScalingJoker(adapted) && money >= cap + 5;
  const maxActions = (jokersFull || isOvercap) ? 4 : 3;

  // Priority A: best legal swap acquiring xMult/copier or scaling joker
  const bestKeySwap = bestOf(x => {
    if (x.entry.candidate.action.kind !== 'swap_joker') return false;
    const bought = normalizeCanonicalJokerId(x.entry.candidate.boughtJokerCatalogId ?? '');
    return XMULT_OR_COPIER.has(bought) || SCALING_JOKERS.has(bought);
  });
  if (bestKeySwap && picked.length < maxActions) addPick(bestKeySwap, 'cf_key_swap');

  // Priority B: best legal buy_joker (free slot) or other swap_joker
  const bestJokerMove = bestOf(x => x.entry.candidate.action.kind === 'buy_joker' || x.entry.candidate.action.kind === 'swap_joker');
  if (bestJokerMove && picked.length < maxActions) addPick(bestJokerMove, 'cf_joker');

  // Priority C: best legal buy_voucher
  const bestVoucher = bestOf(x => x.entry.candidate.action.kind === 'buy_voucher');
  if (bestVoucher && picked.length < maxActions) addPick(bestVoucher, 'cf_voucher');

  // Priority D: best legal open_pack
  const bestPack = bestOf(x => x.entry.candidate.action.kind === 'open_pack');
  if (bestPack && picked.length < maxActions) addPick(bestPack, 'cf_pack');

  // Priority E: best legal reroll or buy_use consumable
  const bestSpend = bestOf(x => ['reroll', 'buy_use_planet', 'buy_use_tarot', 'buy_consumable'].includes(x.entry.candidate.action.kind));
  if (bestSpend && picked.length < maxActions) addPick(bestSpend, 'cf_spend_or_reroll');

  // Priority F: top remaining non-sell candidate by A2 score
  const bestOtherNonSell = bestOf(x => x.entry.candidate.action.kind !== 'sell_joker');
  if (bestOtherNonSell && picked.length < 3) addPick(bestOtherNonSell, 'cf_runner_up');

  // Occasional contrastive isolated sell_joker (~5% of prefixes)
  if (picked.length < maxActions && shaFloat(`sell-contrast:${prefixId}`) < 0.05) {
    const sellCand = bestOf(x => x.entry.candidate.action.kind === 'sell_joker');
    if (sellCand) addPick(sellCand, 'cf_sell_contrast');
  }

  return { shadow, adapted, selected: picked, pi0Meta };
}

/** Classify a counterfactual action compared against `pi0` for causal advantage auditing. */
export function classifyComparisonCategory({ ante, vis, adapted, pi0ActionKind, altItem }) {
  const altKind = altItem.entry.candidate.action.kind;
  const jokers = vis.jokers?.cards ?? [];
  const jokersFull = jokers.length >= (vis.jokers?.limit ?? 5);
  const money = Number(vis.money ?? 0);
  const cap = 5 * interestCap(Object.keys(vis.used_vouchers ?? {}));
  const isOvercap = !ownsCashScalingJoker(adapted) && money >= cap + 5;
  const boughtCanon = normalizeCanonicalJokerId(altItem.entry.candidate.boughtJokerCatalogId ?? '');

  if (altKind === 'sell_joker') return 'SELL_JOKER_CONTRAST';
  if (ante === 8) return 'A8_CLOSING_ALT';
  if (ante <= 2 && (pi0ActionKind === 'hold' || altKind === 'hold')) return 'A1_A2_INTEREST_VS_SPEND';
  if (jokersFull && altKind === 'swap_joker') {
    if (XMULT_OR_COPIER.has(boughtCanon)) return 'SLOT_LOCK_SWAP_XMULT';
    if (SCALING_JOKERS.has(boughtCanon)) return 'SLOT_LOCK_SWAP_SCALER';
    return 'SLOT_LOCK_SWAP_OTHER';
  }
  if (isOvercap && pi0ActionKind === 'hold') {
    if (altKind === 'open_pack') return 'OVERCAP_HOLD_VS_PACK';
    if (altKind === 'buy_voucher') return 'OVERCAP_HOLD_VS_VOUCHER';
    if (altKind === 'reroll') return 'OVERCAP_HOLD_VS_REROLL';
    return 'OVERCAP_HOLD_VS_BUY';
  }
  if (altKind === 'buy_voucher') return 'VOUCHER_ALT';
  if (altKind === 'open_pack') return 'PACK_ALT';
  if (altKind === 'reroll') return 'REROLL_ALT';
  if (altKind === 'buy_joker') return 'BUY_JOKER_FREE_SLOT';
  if (altKind === 'hold') return `HOLD_VS_PI0_${pi0ActionKind.toUpperCase()}`;
  return `OTHER_${altKind.toUpperCase()}`;
}

/** Verify B1 invariant: every public counter observed on a shop joker offer before purchase/swap
 * MUST match the acquired joker's counter verbatim (`0` unjustified target drift). */
function verifyOfferCountersPreserved(beforeOfferCard, acquiredJokerInstance) {
  if (!beforeOfferCard || beforeOfferCard.set !== 'JOKER' || !acquiredJokerInstance) return { ok: true };
  const expectedObs = parseBalatroBotJokerTooltip(
    beforeOfferCard,
    `api-card-${beforeOfferCard.id}`,
    acquiredJokerInstance.catalogId,
  );
  for (const obs of expectedObs) {
    const actualFact = acquiredJokerInstance.counters?.[obs.counterKey];
    const actualVal = factVal(actualFact);
    if (actualVal !== obs.value) {
      return {
        ok: false,
        code: 'b1_target_drift',
        detail: `joker=${acquiredJokerInstance.catalogId} counter=${obs.counterKey} expected=${obs.value} actual=${actualVal}`,
      };
    }
  }
  return { ok: true };
}

/** Execute exactly one root shop action on a fresh hydrated `SimWorld` with strict B6 postconditions
 * and B1/B2 invariants (`0` silent no-ops allowed). */
export function executeRootShopAction({ world, tracker, actionItem, remainingShopSteps = 10, pseudoRunId = 'sim' }) {
  let curTracker = structuredClone(tracker);
  let vis = buildVisibleFromWorld(world);
  syncDeckFromBetweenRoundMultiset(curTracker, vis);

  const beforeVis = structuredClone(vis);
  const beforeMoney = Number(beforeVis.money ?? 0);
  const beforeAnte = world.ante;
  const beforeJokers = [...(beforeVis.jokers?.cards ?? [])];
  const beforeJokerIds = new Set(beforeJokers.map(j => j.id));
  const beforeCardOffers = [...(beforeVis.shop?.cards ?? [])];
  const beforeCardOfferIds = new Set(beforeCardOffers.map(c => c.id));
  const beforeVouchers = [...(beforeVis.vouchers?.cards ?? [])];
  const beforePacks = [...(beforeVis.packs?.cards ?? [])];
  const beforeRerollCount = world.rerollCountInShop;
  const beforeRerollCost = Number(beforeVis.round?.reroll_cost ?? 5);
  const beforePackOpenCount = world.packOpenCountInRun;
  const beforeConsCount = (beforeVis.consumables?.cards ?? []).length;
  const beforeTarotsUsed = Number(factVal(factVal(world.state.observed.jokerContext)?.tarotsUsed) ?? 0);
  const beforeDeckLen = (factVal(world.state.observed.deck)?.cards ?? []).length;
  const beforeRes = {
    hands: factVal(world.state.observed.resources.handsPerRound) ?? 4,
    discards: factVal(world.state.observed.resources.discardsPerRound) ?? 3,
    handSize: factVal(world.state.observed.resources.handSize) ?? 8,
    jokerSlots: factVal(world.state.observed.resources.jokerSlots) ?? 5,
    consSlots: factVal(factVal(world.state.observed.jokerContext)?.consumableSlots) ?? 2,
  };
  const beforeFlashMults = (factVal(world.state.observed.jokers) ?? [])
    .filter(j => j.catalogId === 'flash')
    .map(j => ({ id: j.instanceId, mult: factVal(j.counters?.mult) ?? 0 }));
  const beforeHandLevels = Object.fromEntries(
    Object.entries(beforeVis.hands ?? {}).map(([name, h]) => [name, Number(h.level ?? 1)]),
  );

  const applyOne = decision => {
    const preVis = vis;
    const nextTracker = advanceTracker(curTracker, preVis, decision);
    if (preVis.state === 'SHOP') {
      world.stepShop(decision);
    } else if (preVis.state === 'SMODS_BOOSTER_OPENED') {
      world.stepPack(decision);
    } else {
      throw new Error(`executeRootShopAction fase inesperada: ${preVis.state}`);
    }
    vis = buildVisibleFromWorld(world);
    syncDeckFromBetweenRoundMultiset(nextTracker, vis);
    curTracker = nextTracker;
  };

  const fail = (code, reason, extra = {}) => ({
    ok: false,
    error: `${code}:${reason}`,
    errorCode: code,
    postconditionFailure: true,
    ...extra,
  });

  const validateAfter = () => {
    const checked = validateCurrentState(world.state);
    if (!checked.ok) {
      return fail('postcond_invalid_state', JSON.stringify(checked.errors).slice(0, 240));
    }
    return null;
  };

  const { mapped, entry } = actionItem;
  const act = entry.candidate.action;

  // 1. HOLD -> BLIND_SELECT (B7 canonical exitShop + B2 Ante/score preservation)
  if (mapped.method === 'next_round') {
    const preBlind = planPreBlindJokerOrder(vis);
    if (preBlind) applyOne(preBlind);
    applyOne({ method: 'next_round', params: {}, reason: 'CRN root hold.' });
    const invErr = validateAfter();
    if (invErr) return invErr;
    if (world.phase !== 'BLIND_SELECT' || vis.state !== 'BLIND_SELECT') {
      return fail('postcond_hold_phase', `expected BLIND_SELECT got ${world.phase}/${vis.state}`);
    }
    if ((vis.shop?.cards ?? []).length !== 0) {
      return fail('postcond_hold_shop_not_cleared', `shop cards remaining=${vis.shop?.cards?.length}`);
    }
    if (world.ante !== beforeAnte || vis.ante_num !== beforeVis.ante_num) {
      return fail('b2_ante_jump', `ante jumped ${beforeVis.ante_num} -> ${vis.ante_num}`, { b2AnteJump: true });
    }
    const beforeBossScore = beforeVis.blinds?.boss?.score;
    const afterBossScore = vis.blinds?.boss?.score;
    if (Number.isFinite(beforeBossScore) && Number.isFinite(afterBossScore) && beforeBossScore !== afterBossScore) {
      return fail('b2_blind_score_jump', `boss score jumped ${beforeBossScore} -> ${afterBossScore}`, { b2AnteJump: true });
    }
    const jAfter = vis.jokers?.cards ?? [];
    if (jAfter.length >= 2 && jAfter.some(j => j.key === 'j_ceremonial')) {
      if (jAfter[jAfter.length - 1].key !== 'j_ceremonial') {
        return fail('postcond_hold_dagger_order', 'Ceremonial Dagger not moved rightmost before blind.');
      }
    }
    return {
      ok: true,
      head: 'B',
      shopStepsAdded: 0,
      rootSig: null,
      postVisible: vis,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:B`),
      trackerAfter: curTracker,
    };
  }

  // 2. SWAP_JOKER (2-step verified swap + B1 offer counter preservation + B6 strict postconditions)
  if (mapped.method === 'swap') {
    const adaptedPre = adaptLiveState(vis, curTracker, { phaseA: PHASE_A2 }).state;
    const preCheck = validateVisibleSwapPreSell(vis, mapped.sell.id, mapped.buy.id, {
      remainingShopSteps,
      adaptedState: adaptedPre,
      sellOfferId: mapped.sell.offerId,
      buyOfferId: mapped.buy.offerId,
    });
    if (!preCheck.ok) return fail(`pre_sell_${preCheck.code}`, preCheck.reason);

    const beforeOfferCard = beforeCardOffers.find(c => c.id === mapped.buy.id) ?? null;

    applyOne({ method: 'sell', params: { joker: preCheck.sellIdx }, reason: 'CRN root swap sell.' });
    const postSellSnap = snapshotVisiblePostSell(vis);
    const adaptedPostSell = adaptLiveState(vis, curTracker, { phaseA: PHASE_A2 }).state;
    const postCheck = revalidateVisibleSwapPostSell(vis, mapped.buy.id, mapped.buy.catalogId, {
      adaptedStateAfterSell: adaptedPostSell,
      buyOfferId: mapped.buy.offerId,
    });
    if (!postCheck.ok) return fail(`post_sell_${postCheck.code}`, postCheck.reason);

    applyOne({ method: 'buy', params: { card: postCheck.buyIdx }, reason: 'CRN root swap buy.' });
    const adaptedPostBuy = adaptLiveState(vis, curTracker, { phaseA: PHASE_A2 }).state;
    const confirm = confirmVisibleSwapPostBuy(
      postSellSnap,
      vis,
      {
        sellId: mapped.sell.id,
        buyId: mapped.buy.id,
        boughtCatalogId: mapped.buy.catalogId ?? entry.candidate.boughtJokerCatalogId ?? '',
        buyPrice: postCheck.buyPrice,
      },
      {
        adaptedStateAfterSell: adaptedPostSell,
        adaptedStateAfterBuy: adaptedPostBuy,
        sellInstanceId: mapped.sell.offerId,
        buyOfferId: mapped.buy.offerId,
      },
    );
    if (!confirm.ok) return fail(`post_buy_${confirm.code}`, confirm.reason);
    const invErr = validateAfter();
    if (invErr) return invErr;

    // B1 assertion: public counters displayed on shop offer MUST match acquired joker verbatim
    const acquiredInstance = (factVal(world.state.observed.jokers) ?? [])
      .find(j => j.instanceId === `api-joker-${confirm.acquiredId}`);
    const b1Check = verifyOfferCountersPreserved(beforeOfferCard, acquiredInstance);
    if (!b1Check.ok) return fail(b1Check.code, b1Check.detail, { b1TargetDrift: true });

    return {
      ok: true,
      head: 'H',
      shopStepsAdded: 2,
      rootSig: actionItem.sig ?? shopAdviceSignature(actionItem.advice),
      postVisible: vis,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  // 3. REROLL
  if (mapped.method === 'reroll') {
    applyOne({ method: 'reroll', params: {}, reason: 'CRN root reroll.' });
    const invErr = validateAfter();
    if (invErr) return invErr;
    if (world.phase !== 'SHOP') return fail('postcond_reroll_phase', `phase=${world.phase}`);
    if (world.rerollCountInShop !== beforeRerollCount + 1) {
      return fail('postcond_reroll_count', `${beforeRerollCount} -> ${world.rerollCountInShop}`);
    }
    if (vis.money !== beforeMoney - beforeRerollCost) {
      return fail('postcond_reroll_money', `expected ${beforeMoney - beforeRerollCost} got ${vis.money}`);
    }
    const afterCardIds = (vis.shop?.cards ?? []).map(c => c.id);
    if (beforeCardOfferIds.size > 0 && afterCardIds.some(id => beforeCardOfferIds.has(id))) {
      return fail('postcond_reroll_offers_not_refreshed', 'old shop offer ID remained after reroll');
    }
    const afterJokersState = factVal(world.state.observed.jokers) ?? [];
    for (const bf of beforeFlashMults) {
      const af = afterJokersState.find(j => j.instanceId === bf.id);
      if (af && (factVal(af.counters?.mult) ?? 0) !== bf.mult + 2) {
        return fail('postcond_reroll_flash_card', `Flash Card mult ${bf.mult} -> ${factVal(af.counters?.mult)}`);
      }
    }
    return {
      ok: true,
      head: 'H',
      shopStepsAdded: 1,
      rootSig: null, // reroll is never added to loop guard
      postVisible: vis,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  // 4. OPEN_PACK (B7 macro aligned with choosePackPickPi0 / pickDeterministicPack + B6 postconditions)
  if (mapped.method === 'buy' && Number.isSafeInteger(mapped.params?.pack)) {
    const packOffer = beforePacks[mapped.params.pack];
    if (!packOffer) return fail('postcond_pack_missing_offer', `idx=${mapped.params.pack}`);
    const buyPrice = Number(packOffer.cost?.buy ?? 0);
    applyOne({ method: 'buy', params: mapped.params, reason: 'CRN root open_pack.' });
    if (vis.money !== beforeMoney - buyPrice) {
      return fail('postcond_pack_debit', `expected ${beforeMoney - buyPrice} got ${vis.money}`);
    }
    if (world.packOpenCountInRun < beforePackOpenCount + 1) {
      return fail('postcond_pack_not_opened', `packOpenCount=${world.packOpenCountInRun}`);
    }
    let packGuard = 0;
    let packPicks = 0;
    while (world.phase === 'SMODS_BOOSTER_OPENED' && ++packGuard <= 6) {
      const pick = pickDeterministicPack(vis);
      applyOne(pick);
      packPicks++;
    }
    const invErr = validateAfter();
    if (invErr) return invErr;
    if (world.phase !== 'SHOP') return fail('postcond_pack_not_closed', `phase=${world.phase}`);
    if (packPicks < 1) return fail('postcond_pack_zero_picks', 'pack resolved with 0 picks');
    if ((vis.packs?.cards ?? []).some(p => p.id === packOffer.id)) {
      return fail('postcond_pack_offer_remained', `pack id=${packOffer.id}`);
    }
    return {
      ok: true,
      head: 'H',
      shopStepsAdded: 1,
      rootSig: actionItem.sig ?? shopAdviceSignature(actionItem.advice),
      postVisible: vis,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  // 5. BUY_VOUCHER
  if (mapped.method === 'buy' && Number.isSafeInteger(mapped.params?.voucher)) {
    const voucherOffer = beforeVouchers[mapped.params.voucher];
    if (!voucherOffer) return fail('postcond_voucher_missing', `idx=${mapped.params.voucher}`);
    const vKey = voucherOffer.key;
    const buyPrice = Number(voucherOffer.cost?.buy ?? 10);
    applyOne({ method: 'buy', params: mapped.params, reason: `CRN root buy_voucher ${vKey}.` });
    const invErr = validateAfter();
    if (invErr) return invErr;
    if (world.phase !== 'SHOP') return fail('postcond_voucher_phase', `phase=${world.phase}`);
    if ((vis.vouchers?.cards ?? []).some(v => v.id === voucherOffer.id)) {
      return fail('postcond_voucher_offer_remained', `voucher=${vKey}`);
    }
    if (!Object.hasOwn(vis.used_vouchers ?? {}, vKey)) {
      return fail('postcond_voucher_not_redeemed', `voucher=${vKey}`);
    }
    if (vis.money !== beforeMoney - buyPrice) {
      return fail('postcond_voucher_money', `expected ${beforeMoney - buyPrice} got ${vis.money}`);
    }
    const afterHands = factVal(world.state.observed.resources.handsPerRound) ?? 4;
    const afterDiscards = factVal(world.state.observed.resources.discardsPerRound) ?? 3;
    const afterHandSize = factVal(world.state.observed.resources.handSize) ?? 8;
    const afterJSlots = factVal(world.state.observed.resources.jokerSlots) ?? 5;
    const afterCSlots = factVal(factVal(world.state.observed.jokerContext)?.consumableSlots) ?? 2;
    if (vKey === 'v_hieroglyph') {
      if (beforeAnte > 1 && world.ante !== beforeAnte - 1) return fail('postcond_hiero_ante', `${beforeAnte} -> ${world.ante}`);
      if (afterHands !== Math.max(1, beforeRes.hands - 1)) return fail('postcond_hiero_hands', `${beforeRes.hands} -> ${afterHands}`);
    } else if (vKey === 'v_petroglyph') {
      if (beforeAnte > 1 && world.ante !== beforeAnte - 1) return fail('postcond_petro_ante', `${beforeAnte} -> ${world.ante}`);
      if (afterDiscards !== Math.max(0, beforeRes.discards - 1)) return fail('postcond_petro_discards', `${beforeRes.discards} -> ${afterDiscards}`);
    } else if (vKey === 'v_grabber' || vKey === 'v_nacho_tong') {
      if (afterHands !== beforeRes.hands + 1) return fail('postcond_grabber_hands', `${beforeRes.hands} -> ${afterHands}`);
    } else if (vKey === 'v_wasteful' || vKey === 'v_recyclomancy') {
      if (afterDiscards !== beforeRes.discards + 1) return fail('postcond_wasteful_discards', `${beforeRes.discards} -> ${afterDiscards}`);
    } else if (vKey === 'v_overstock_norm' || vKey === 'v_overstock_plus') {
      if ((vis.shop?.cards ?? []).length < beforeCardOffers.length + 1) {
        return fail('postcond_overstock_slots', `${beforeCardOffers.length} -> ${(vis.shop?.cards ?? []).length}`);
      }
    } else if (vKey === 'v_paint_brush' || vKey === 'v_palette') {
      if (afterHandSize !== beforeRes.handSize + 1) return fail('postcond_hand_size', `${beforeRes.handSize} -> ${afterHandSize}`);
    } else if (vKey === 'v_antimatter') {
      if (afterJSlots !== beforeRes.jokerSlots + 1) return fail('postcond_antimatter', `${beforeRes.jokerSlots} -> ${afterJSlots}`);
    } else if (vKey === 'v_crystal_ball') {
      if (afterCSlots !== beforeRes.consSlots + 1) return fail('postcond_crystal_ball', `${beforeRes.consSlots} -> ${afterCSlots}`);
    }
    return {
      ok: true,
      head: 'H',
      shopStepsAdded: 1,
      rootSig: actionItem.sig ?? shopAdviceSignature(actionItem.advice),
      postVisible: vis,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  // 6. SELL_JOKER (isolated)
  if (mapped.method === 'sell' && Number.isSafeInteger(mapped.params?.joker)) {
    const soldCard = beforeJokers[mapped.params.joker];
    if (!soldCard) return fail('postcond_sell_missing', `idx=${mapped.params.joker}`);
    const sellPrice = Number(soldCard.cost?.sell ?? 0);
    const wasReadyInvisible = soldCard.key === 'j_invisible' && /2\s*\/\s*2/.test(String(soldCard.value?.effect ?? ''));
    applyOne({ method: 'sell', params: mapped.params, reason: `CRN root sell_joker ${soldCard.key}.` });
    const invErr = validateAfter();
    if (invErr) return invErr;
    if (world.phase !== 'SHOP') return fail('postcond_sell_phase', `phase=${world.phase}`);
    const afterJokers = vis.jokers?.cards ?? [];
    if (afterJokers.some(j => j.id === soldCard.id)) return fail('postcond_sell_still_present', `id=${soldCard.id}`);
    if (!wasReadyInvisible && afterJokers.length !== beforeJokers.length - 1) {
      return fail('postcond_sell_count', `${beforeJokers.length} -> ${afterJokers.length}`);
    }
    if (vis.money !== beforeMoney + sellPrice) {
      return fail('postcond_sell_money', `expected ${beforeMoney + sellPrice} got ${vis.money}`);
    }
    return {
      ok: true,
      head: 'H',
      shopStepsAdded: 1,
      rootSig: actionItem.sig ?? shopAdviceSignature(actionItem.advice),
      postVisible: vis,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  // 7. BUY CARD (buy_joker / buy_playing_card / buy_use_planet / buy_use_tarot / buy_consumable)
  if (mapped.method === 'buy' && Number.isSafeInteger(mapped.params?.card)) {
    const offerCard = beforeCardOffers[mapped.params.card];
    if (!offerCard) return fail('postcond_buy_card_missing', `idx=${mapped.params.card}`);
    const buyPrice = Number(offerCard.cost?.buy ?? 0);
    const beforeConsIds = new Set((vis.consumables?.cards ?? []).map(c => c.id));

    applyOne({ method: 'buy', params: mapped.params, reason: `CRN root ${act.kind}.` });
    let usedFollowUp = false;
    let usedConsKey = null;
    if (mapped.followUpUse && vis.state === 'SHOP') {
      const afterCons = vis.consumables?.cards ?? [];
      const newIdx = afterCons.findIndex(c => !beforeConsIds.has(c.id));
      if (newIdx >= 0 && (afterCons[newIdx].set === 'PLANET' || INSTANT_TAROTS.has(afterCons[newIdx].key))) {
        usedConsKey = afterCons[newIdx].key;
        applyOne({ method: 'use', params: { consumable: newIdx }, reason: `CRN root followUpUse ${usedConsKey}.` });
        usedFollowUp = true;
      }
    }
    const invErr = validateAfter();
    if (invErr) return invErr;
    if (world.phase !== 'SHOP') return fail('postcond_buy_phase', `phase=${world.phase}`);
    if ((vis.shop?.cards ?? []).some(c => c.id === offerCard.id)) {
      return fail('postcond_buy_offer_remained', `id=${offerCard.id}`);
    }

    if (offerCard.set === 'JOKER') {
      const afterJokers = vis.jokers?.cards ?? [];
      const added = afterJokers.filter(j => !beforeJokerIds.has(j.id));
      if (added.length !== 1 || afterJokers.length !== beforeJokers.length + 1) {
        return fail('postcond_buy_joker_count', `added=${added.length} count=${beforeJokers.length}->${afterJokers.length}`);
      }
      if (normalizeCanonicalJokerId(added[0].key) !== normalizeCanonicalJokerId(offerCard.key)) {
        return fail('postcond_buy_joker_identity', `expected ${offerCard.key} got ${added[0].key}`);
      }
      if (vis.money !== beforeMoney - buyPrice) {
        return fail('postcond_buy_joker_money', `expected ${beforeMoney - buyPrice} got ${vis.money}`);
      }
      // B1 assertion: public counters on shop offer preserved verbatim on acquired joker
      const acquiredInst = (factVal(world.state.observed.jokers) ?? [])
        .find(j => j.instanceId === `api-joker-${added[0].id}`);
      const b1Check = verifyOfferCountersPreserved(offerCard, acquiredInst);
      if (!b1Check.ok) return fail(b1Check.code, b1Check.detail, { b1TargetDrift: true });
    } else if (['DEFAULT', 'ENHANCED'].includes(offerCard.set)) {
      const afterDeckLen = (factVal(world.state.observed.deck)?.cards ?? []).length;
      if (afterDeckLen !== beforeDeckLen + 1) {
        return fail('postcond_buy_playing_card_deck', `${beforeDeckLen} -> ${afterDeckLen}`);
      }
      if (vis.money !== beforeMoney - buyPrice) {
        return fail('postcond_buy_playing_card_money', `expected ${beforeMoney - buyPrice} got ${vis.money}`);
      }
    } else if (offerCard.set === 'PLANET') {
      if (vis.money !== beforeMoney - buyPrice) {
        return fail('postcond_buy_planet_money', `expected ${beforeMoney - buyPrice} got ${vis.money}`);
      }
      if (usedFollowUp) {
        const canon = normalizeCanonicalConsumableId(usedConsKey ?? offerCard.key);
        const hId = PLANET_HANDS[canon];
        const hName = hId ? HAND_ID_TO_EN[hId] : null;
        if (hName && Number(vis.hands?.[hName]?.level ?? 1) !== (beforeHandLevels[hName] ?? 1) + 1) {
          return fail('postcond_buy_planet_level', `${hName} level did not increment`);
        }
      } else if ((vis.consumables?.cards ?? []).length !== beforeConsCount + 1) {
        return fail('postcond_buy_planet_tray', `${beforeConsCount} -> ${(vis.consumables?.cards ?? []).length}`);
      }
    } else {
      // Tarot / Spectral
      const afterTarotsUsed = Number(factVal(factVal(world.state.observed.jokerContext)?.tarotsUsed) ?? 0);
      const afterConsCount = (vis.consumables?.cards ?? []).length;
      if (usedFollowUp) {
        if (offerCard.set === 'TAROT' && afterTarotsUsed !== beforeTarotsUsed + 1) {
          return fail('postcond_buy_tarot_used', `tarotsUsed ${beforeTarotsUsed} -> ${afterTarotsUsed}`);
        }
      } else {
        if (afterConsCount !== beforeConsCount + 1) {
          return fail('postcond_buy_consumable_tray', `${beforeConsCount} -> ${afterConsCount}`);
        }
        if (vis.money !== beforeMoney - buyPrice) {
          return fail('postcond_buy_consumable_money', `expected ${beforeMoney - buyPrice} got ${vis.money}`);
        }
      }
    }

    return {
      ok: true,
      head: 'H',
      shopStepsAdded: 1,
      rootSig: actionItem.sig ?? shopAdviceSignature(actionItem.advice),
      postVisible: vis,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  return fail('postcond_unsupported_root_action', `${mapped.method}:${act.kind}`);
}

/** Evaluate one selected prefix across all its counterfactual root actions using K coupled CRN worlds. */
export async function evaluatePrefixBundle(prefix, {
  worldsK = 6,
  advisor,
  storePostRevealStates = true,
  maxActions = 600,
  rngScope = CRN_SCOPES.TEACHER_CRN,
  verifyPi0Parity = false,
}) {
  const started = performance.now();
  const { visible: rootVis, tracker: rootTracker } = prefix.snapshot;
  const shopStepsUsed = Number.isSafeInteger(prefix.shopStepsUsed) ? prefix.shopStepsUsed : Number(prefix.visitStep ?? 0);
  const remainingShopSteps = Number.isSafeInteger(prefix.remainingShopSteps)
    ? prefix.remainingShopSteps
    : Math.max(0, 10 - shopStepsUsed);
  const shopConsUsesInVisit = Number.isSafeInteger(prefix.shopConsUsesInVisit) ? prefix.shopConsUsesInVisit : 0;
  const seenShopAdviceInVisit = Array.isArray(prefix.seenShopAdviceInVisit) ? prefix.seenShopAdviceInVisit : [];

  const { shadow, adapted, selected, pi0Meta } = await selectRootCounterfactualActions(rootVis, rootTracker, {
    remainingShopSteps,
    seenShopAdvice: seenShopAdviceInVisit,
    prefixId: prefix.prefixId,
    advisor,
  });

  if (selected.length < 2) {
    return { skipped: true, reason: 'fewer_than_2_executable_actions', prefixId: prefix.prefixId };
  }

  const pi0Item = selected[0];
  const pi0Kind = pi0Item.entry.candidate.action.kind;
  const worldKeys = Array.from({ length: worldsK }, (_, k) => `crn:${prefix.prefixId}:w${k}`);
  const branches = [];
  let totalRollouts = 0;
  let totalErrors = 0;
  const gateStats = {
    b1TargetDrifts: 0,
    b2AnteJumps: 0,
    b6PostconditionFailures: 0,
    b5Pi0ParityChecked: 0,
    b5Pi0ParityMismatches: 0,
  };

  for (let aIdx = 0; aIdx < selected.length; aIdx++) {
    const item = selected[aIdx];
    const act = item.entry.candidate.action;
    const perWorldOutcomes = [];
    let branchHead = act.kind === 'hold' ? 'B' : 'H';
    let branchErrors = 0;
    let orphanSells = 0;

    for (let k = 0; k < worldsK; k++) {
      const worldKey = worldKeys[k];
      const world = hydrateSimWorldFromSnapshot({
        visible: rootVis,
        tracker: rootTracker,
        worldKey,
        rngScope,
        unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
        seenBossIds: prefix.seenBossIds,
        grosMichelExtinct: prefix.grosMichelExtinct,
        playedCardSpecsThisAnte: prefix.playedCardSpecsThisAnte ?? null,
      });

      // B2 hydration guard: when the blind panel is NOT a stale post-Boss capture,
      // hydrated world.ante MUST equal visible.ante_num (preserving Hieroglyph/Petroglyph rewinds).
      const allUpcomingRoot = ['small', 'big', 'boss'].every(bk => rootVis.blinds?.[bk]?.status === 'UPCOMING');
      const staleBossPanelRoot = rootTracker?.lastCleared?.kind === 'boss' && !allUpcomingRoot;
      if (!staleBossPanelRoot && Number.isSafeInteger(rootVis.ante_num) && world.ante !== rootVis.ante_num) {
        branchErrors++;
        totalErrors++;
        gateStats.b2AnteJumps++;
        continue;
      }

      const rootExec = executeRootShopAction({
        world,
        tracker: rootTracker,
        actionItem: item,
        remainingShopSteps,
        pseudoRunId: `${prefix.prefixId}:a${aIdx}:w${k}`,
      });
      if (!rootExec.ok) {
        branchErrors++;
        totalErrors++;
        if (rootExec.b1TargetDrift) gateStats.b1TargetDrifts++;
        if (rootExec.b2AnteJump) gateStats.b2AnteJumps++;
        if (rootExec.postconditionFailure) gateStats.b6PostconditionFailures++;
        continue;
      }
      branchHead = rootExec.head;

      // B3: Compute empirical canonical post-state hash on authoritative `world.state` BEFORE rollout
      const nextRemainingSteps = rootExec.head === 'B'
        ? 0
        : Math.max(0, 10 - (shopStepsUsed + rootExec.shopStepsAdded));
      const postValueHash = canonicalValueStateHash(world.state, {
        unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
        seenBossIds: world.seenBossIds,
        grosMichelExtinct: Boolean(factVal(factVal(world.state.observed.jokerContext)?.grosMichelExtinct)),
        remainingShopSteps: nextRemainingSteps,
        shopConsUses: rootExec.head === 'B' ? 0 : shopConsUsesInVisit,
      });

      const nextSeenAdvice = rootExec.head === 'B'
        ? []
        : [...seenShopAdviceInVisit, ...(rootExec.rootSig ? [rootExec.rootSig] : [])];

      const simRes = await simulateRun({
        world,
        advisor,
        tracker: rootExec.trackerAfter,
        maxActions,
        initialShopSteps: rootExec.head === 'B' ? 0 : (shopStepsUsed + rootExec.shopStepsAdded),
        initialShopConsUses: rootExec.head === 'B' ? 0 : shopConsUsesInVisit,
        initialSeenShopAdvice: nextSeenAdvice,
      });
      totalRollouts++;
      if (simRes.outcome === 'aborted') {
        branchErrors++;
        totalErrors++;
        continue;
      }

      // B5 optional live parity verification on π₀ world 0 against unforced simulateRun
      if (verifyPi0Parity && aIdx === 0 && k === 0) {
        gateStats.b5Pi0ParityChecked++;
        const refWorld = hydrateSimWorldFromSnapshot({
          visible: rootVis,
          tracker: rootTracker,
          worldKey,
          rngScope,
          unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
          seenBossIds: prefix.seenBossIds,
          grosMichelExtinct: prefix.grosMichelExtinct,
          playedCardSpecsThisAnte: prefix.playedCardSpecsThisAnte ?? null,
        });
        const refRes = await simulateRun({
          world: refWorld,
          advisor,
          tracker: rootTracker,
          maxActions,
          initialShopSteps: shopStepsUsed,
          initialShopConsUses: shopConsUsesInVisit,
          initialSeenShopAdvice: seenShopAdviceInVisit,
        });
        const same = refRes.outcome === simRes.outcome
          && refRes.won === simRes.won
          && refRes.finalAnte === simRes.finalAnte
          && refRes.finalRound === simRes.finalRound
          && refRes.finalMoney === simRes.finalMoney
          && refRes.blindsCleared === simRes.blindsCleared;
        if (!same) {
          gateStats.b5Pi0ParityMismatches++;
        }
      }

      orphanSells += Number(simRes.swaps?.orphanSells ?? 0);
      const y = simRes.won ? 1 : 0;
      const finalAnteScore = simRes.won ? 9 : Math.min(8, simRes.finalAnte);
      const survivedNextBlind = simRes.survivedNextBlind ? 1 : 0;
      const survivedNextBoss = simRes.survivedNextBoss ? 1 : 0;
      perWorldOutcomes.push({
        worldIdx: k,
        y,
        finalAnteScore,
        survivedNextBlind,
        survivedNextBoss,
        postValueHash,
        postSnapshot: rootExec.postSnapshot,
      });
    }

    const n = perWorldOutcomes.length;
    const perWorldWins = perWorldOutcomes.map(o => o.y);
    const perWorldFinalAnte = perWorldOutcomes.map(o => o.finalAnteScore);
    const perWorldSurvivedNextBlind = perWorldOutcomes.map(o => o.survivedNextBlind);
    const perWorldSurvivedNextBoss = perWorldOutcomes.map(o => o.survivedNextBoss);
    const postHashes = perWorldOutcomes.map(o => o.postValueHash);
    const uniquePostStateCount = new Set(postHashes).size;
    // B3: Determinism determined strictly by canonical post-state hash equality across all K worlds!
    const deterministic = n > 0 && uniquePostStateCount === 1;
    const stochastic = n > 0 && !deterministic;

    const wins = perWorldWins.reduce((s, v) => s + v, 0);
    const meanWin = n > 0 ? wins / n : null;
    const meanAnte = n > 0 ? perWorldFinalAnte.reduce((s, v) => s + v, 0) / n : null;
    const nextBlindRate = n > 0 ? perWorldSurvivedNextBlind.reduce((s, v) => s + v, 0) / n : null;
    const nextBossRate = n > 0 ? perWorldSurvivedNextBoss.reduce((s, v) => s + v, 0) / n : null;

    const sharedPostSnapshot = deterministic ? perWorldOutcomes[0].postSnapshot : null;
    const postRevealStates = (stochastic && storePostRevealStates)
      ? perWorldOutcomes.map(o => ({
          worldIdx: o.worldIdx,
          head: branchHead,
          postValueHash: o.postValueHash,
          y: o.y,
          survivedNextBlind: o.survivedNextBlind,
          survivedNextBoss: o.survivedNextBoss,
          postSnapshot: o.postSnapshot,
        }))
      : [];

    const category = item.role === 'pi0'
      ? 'PI0_BASELINE'
      : classifyComparisonCategory({ ante: prefix.ante, vis: rootVis, adapted, pi0ActionKind: pi0Kind, altItem: item });

    branches.push({
      actionIndex: aIdx,
      role: item.role,
      category,
      actionId: act.actionId,
      actionKind: act.kind,
      head: branchHead,
      deterministic,
      stochastic,
      uniquePostStateCount,
      postValueHash: deterministic ? postHashes[0] : null,
      boughtJokerCatalogId: item.entry.candidate.boughtJokerCatalogId ?? null,
      soldJokerCatalogId: item.entry.candidate.soldJokerCatalogId ?? null,
      moneyAfter: act.moneyAfter ?? null,
      a2Score: round4(item.entry.score),
      nWorlds: n,
      wins,
      winProb: round4(meanWin),
      meanFinalAnte: round4(meanAnte),
      nextBlindSurvivalRate: round4(nextBlindRate),
      nextBossSurvivalRate: round4(nextBossRate),
      perWorldWins,
      perWorldFinalAnte,
      perWorldSurvivedNextBlind,
      perWorldSurvivedNextBoss,
      errors: branchErrors,
      orphanSells,
      ...(sharedPostSnapshot ? { postSnapshot: sharedPostSnapshot } : {}),
      ...(postRevealStates.length ? { postRevealStates } : {}),
    });
  }

  // Paired CRN comparisons strictly vs pi0 (index 0) on identical world indices
  const pi0Branch = branches[0];
  const pairsVsPi0 = [];
  for (let i = 1; i < branches.length; i++) {
    const alt = branches[i];
    const m = Math.min(pi0Branch.perWorldWins.length, alt.perWorldWins.length);
    if (m === 0) continue;
    const diffs = [];
    const nextBlindDiffs = [];
    const nextBossDiffs = [];
    for (let k = 0; k < m; k++) {
      diffs.push(alt.perWorldWins[k] - pi0Branch.perWorldWins[k]);
      nextBlindDiffs.push(alt.perWorldSurvivedNextBlind[k] - pi0Branch.perWorldSurvivedNextBlind[k]);
      nextBossDiffs.push(alt.perWorldSurvivedNextBoss[k] - pi0Branch.perWorldSurvivedNextBoss[k]);
    }
    const meanDiff = diffs.reduce((s, d) => s + d, 0) / m;
    const meanNextBlindDiff = nextBlindDiffs.reduce((s, d) => s + d, 0) / m;
    const meanNextBossDiff = nextBossDiffs.reduce((s, d) => s + d, 0) / m;
    const betterWorlds = diffs.filter(d => d > 0).length;
    const worseWorlds = diffs.filter(d => d < 0).length;
    pairsVsPi0.push({
      altActionIndex: i,
      altActionId: alt.actionId,
      altActionKind: alt.actionKind,
      role: alt.role,
      category: alt.category,
      nWorlds: m,
      pi0WinProb: pi0Branch.winProb,
      altWinProb: alt.winProb,
      deltaWinProb: round4(meanDiff),
      deltaNextBlindProb: round4(meanNextBlindDiff),
      deltaNextBossProb: round4(meanNextBossDiff),
      betterWorlds,
      worseWorlds,
      tiedWorlds: m - betterWorlds - worseWorlds,
      perWorldDiffs: diffs,
    });
  }

  const record = {
    version: CRN_DATASET_VERSION,
    simVersion: SIM_ENGINE_VERSION,
    valueHashVersion: SHADOW22_VALUE_HASH_VERSION,
    rngScope,
    prefixId: prefix.prefixId,
    splitName: prefix.splitName,
    fold: prefix.fold,
    runKey: prefix.runKey,
    ante: prefix.ante,
    round: prefix.round,
    stratum: prefix.stratum,
    visitStep: shopStepsUsed,
    remainingShopSteps,
    shopConsUsesInVisit,
    selectionBucket: prefix.selectionBucket ?? 'selected',
    tags: prefix.tags,
    seenBossIds: prefix.seenBossIds,
    grosMichelExtinct: prefix.grosMichelExtinct,
    ...(prefix.playedCardSpecsThisAnte?.length ? { playedCardSpecsThisAnte: prefix.playedCardSpecsThisAnte } : {}),
    pi0Policy: 'utility-2.1-mc:A2:P1-2A.1',
    pi0Meta,
    unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
    worldsK,
    pi0Regime: shadow.regime,
    pi0BaseFastMcWin: round4(shadow.selectiveSim?.baseWinRate ?? null),
    pi0ActionId: pi0Branch.actionId,
    pi0ActionKind: pi0Branch.actionKind,
    rootWinProbPi0: pi0Branch.winProb,
    rootSnapshot: prefix.snapshot,
    branches,
    pairsVsPi0,
    stats: {
      rollouts: totalRollouts,
      errors: totalErrors,
      ...gateStats,
      elapsedMs: Math.round(performance.now() - started),
    },
  };

  assertDatasetRecordH1Clean(record, prefix.rawSeed);
  return { skipped: false, record };
}

/** Cluster-robust mean & SE grouped by `runKey` (Liang-Zeger / CR1 finite-cluster df correction). */
export function computeClusteredMeanStats(observations) {
  const n = observations.length;
  if (n === 0) return { n: 0, uniqueRuns: 0, meanPp: null, naiveSePp: null, clusterSePp: null };
  const mean = observations.reduce((s, o) => s + o.value, 0) / n;
  const naiveVar = n > 1
    ? observations.reduce((s, o) => s + (o.value - mean) ** 2, 0) / (n - 1)
    : 0;
  const naiveSe = Math.sqrt(naiveVar / n);

  const byRun = new Map();
  for (const o of observations) {
    const cur = byRun.get(o.runKey) ?? { sum: 0, count: 0 };
    cur.sum += o.value;
    cur.count += 1;
    byRun.set(o.runKey, cur);
  }
  const G = byRun.size;
  let clusterSe = naiveSe;
  if (G >= 2) {
    let sumSq = 0;
    for (const { sum, count } of byRun.values()) {
      const u = sum - count * mean;
      sumSq += u * u;
    }
    clusterSe = Math.sqrt((G / (G - 1)) * (sumSq / (n * n)));
  }
  return {
    n,
    uniqueRuns: G,
    meanPp: +(mean * 100).toFixed(2),
    naiveSePp: +(naiveSe * 100).toFixed(2),
    clusterSePp: +(clusterSe * 100).toFixed(2),
  };
}

/** Generate all combinations of size `r` from `[0..n-1]`. */
function combinations(n, r) {
  const out = [];
  const cur = [];
  const dfs = start => {
    if (cur.length === r) {
      out.push([...cur]);
      return;
    }
    for (let i = start; i <= n - (r - cur.length); i++) {
      cur.push(i);
      dfs(i + 1);
      cur.pop();
    }
  };
  dfs(0);
  return out;
}

/** Exhaustive cross-fitted CRN headroom over ALL balanced world partitions (10 symmetric / 20 directed
 * for K=6; 35 symmetric / 70 directed for K=8), with cluster-robust SE by run. */
export function computeExhaustivePartitionSensitivity(records) {
  const eligible = records.filter(r =>
    Number.isSafeInteger(r.worldsK)
    && r.worldsK >= 2
    && r.worldsK % 2 === 0
    && (r.branches?.length ?? 0) >= 2
    && r.branches.every(b => b.perWorldWins?.length === r.worldsK),
  );
  if (!eligible.length) return null;

  // Use modal even K across records
  const kCounts = new Map();
  for (const r of eligible) kCounts.set(r.worldsK, (kCounts.get(r.worldsK) ?? 0) + 1);
  const K = [...kCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const group = eligible.filter(r => r.worldsK === K);
  const half = K / 2;
  const allHalves = combinations(K, half);

  const evalDirection = (selIdx, evalIdx) => {
    let sum = 0;
    const perRec = [];
    for (const r of group) {
      let bestIdx = 0;
      let bestSelVal = -Infinity;
      for (let b = 0; b < r.branches.length; b++) {
        const w = r.branches[b].perWorldWins;
        let s = 0;
        for (const wi of selIdx) s += w[wi];
        const v = s / half;
        // Strict > preserves π₀ (index 0) on ties — never inflates headroom on ties!
        if (v > bestSelVal) {
          bestSelVal = v;
          bestIdx = b;
        }
      }
      const wBest = r.branches[bestIdx].perWorldWins;
      const wPi0 = r.branches[0].perWorldWins;
      let gain = 0;
      for (const wi of evalIdx) gain += (wBest[wi] - wPi0[wi]);
      gain /= half;
      sum += gain;
      perRec.push({ runKey: r.runKey, value: gain });
    }
    return { mean: sum / group.length, perRec };
  };

  const directedMeans = [];
  const symmetricMeans = [];
  const perPrefixSum = new Array(group.length).fill(0);

  for (const A of allHalves) {
    const aSet = new Set(A);
    const B = [];
    for (let i = 0; i < K; i++) if (!aSet.has(i)) B.push(i);
    const dirAB = evalDirection(A, B);
    directedMeans.push(dirAB.mean);
    for (let i = 0; i < group.length; i++) perPrefixSum[i] += dirAB.perRec[i].value;

    // Symmetric unordered partition: index 0 in A deduplicates {A, B} once
    if (A[0] === 0) {
      const dirBA = evalDirection(B, A);
      symmetricMeans.push(0.5 * (dirAB.mean + dirBA.mean));
    }
  }

  const avgPrefixObs = group.map((r, i) => ({
    runKey: r.runKey,
    value: perPrefixSum[i] / allHalves.length,
  }));
  const clusteredAvg = computeClusteredMeanStats(avgPrefixObs);

  const summarize = arr => ({
    count: arr.length,
    minPp: +(Math.min(...arr) * 100).toFixed(2),
    meanPp: +((arr.reduce((s, v) => s + v, 0) / arr.length) * 100).toFixed(2),
    maxPp: +(Math.max(...arr) * 100).toFixed(2),
    nonPositiveCount: arr.filter(v => v <= 0).length,
  });

  return {
    worldsK: K,
    prefixes: group.length,
    uniqueRuns: clusteredAvg.uniqueRuns,
    symmetricPartitions: summarize(symmetricMeans),
    directedHalves: summarize(directedMeans),
    clusterSeOfAvgPp: clusteredAvg.clusterSePp,
    naiveSeOfAvgPp: clusteredAvg.naiveSePp,
  };
}

/** Audit one or more CRN JSONL files: volume, Gate-A counters, H1 check, CRN variance reduction,
 * cluster-robust SE by run, exhaustive balanced CRN partitions, joker breakdown, and tactical survival. */
export function auditCrnDataset(jsonlPaths) {
  const paths = Array.isArray(jsonlPaths) ? jsonlPaths : [jsonlPaths];
  const records = [];
  const summary = {
    files: paths.length,
    prefixes: 0,
    uniqueRuns: 0,
    totalRollouts: 0,
    totalErrors: 0,
    totalOrphanSells: 0,
    h1Violations: 0,
    gateA: {
      b1TargetDrifts: 0,
      b2AnteJumps: 0,
      b5Pi0ParityChecked: 0,
      b5Pi0ParityMismatches: 0,
      b6PostconditionFailures: 0,
      stochasticNonRerollNonPackBranches: 0,
      deterministicRerollOrPackBranches: 0,
    },
    heads: {
      B_exitStates: 0,
      B_rollouts: 0,
      H_rootStates: 0,
      H_detPostStates: 0,
      H_detRollouts: 0,
      H_revealPostStates: 0,
      H_revealRollouts: 0,
    },
    tacticalSurvival: {
      pi0NextBlindRate: null,
      pi0NextBossRate: null,
      pi0WinRate: null,
      byStratum: {},
    },
    byFold: {},
    byAnte: {},
    byStratum: {},
    bySelectionBucket: {},
    byActionKind: {},
    totalPairsVsPi0: 0,
    crnVarianceReduction: null,
    exhaustivePartitionHeadroom: null,
    causalByCategory: {},
    jokerSwapHighlights: {},
  };

  let sumCrnVar = 0;
  let sumIndepVar = 0;
  let crnVarPairs = 0;
  const runSet = new Set();
  const catAcc = new Map();
  const jokerAcc = new Map();
  const pi0NextBlind = [];
  const pi0NextBoss = [];
  const pi0Wins = [];
  const stratumSurv = new Map();

  for (const filePath of paths) {
    if (!existsSync(filePath)) continue;
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/u).filter(Boolean);
    for (const line of lines) {
      if (ALL_SEED_PATTERN.test(line)) summary.h1Violations++;
      for (const fk of FORBIDDEN_H1_KEYS) {
        if (line.includes(fk)) summary.h1Violations++;
      }
      const rec = JSON.parse(line);
      records.push(rec);
      runSet.add(rec.runKey);
      summary.prefixes++;
      summary.totalRollouts += Number(rec.stats?.rollouts ?? 0);
      summary.totalErrors += Number(rec.stats?.errors ?? 0);
      summary.gateA.b1TargetDrifts += Number(rec.stats?.b1TargetDrifts ?? 0);
      summary.gateA.b2AnteJumps += Number(rec.stats?.b2AnteJumps ?? 0);
      summary.gateA.b5Pi0ParityChecked += Number(rec.stats?.b5Pi0ParityChecked ?? 0);
      summary.gateA.b5Pi0ParityMismatches += Number(rec.stats?.b5Pi0ParityMismatches ?? 0);
      summary.gateA.b6PostconditionFailures += Number(rec.stats?.b6PostconditionFailures ?? 0);
      summary.byFold[rec.fold] = (summary.byFold[rec.fold] ?? 0) + 1;
      summary.byAnte[rec.ante] = (summary.byAnte[rec.ante] ?? 0) + 1;
      summary.byStratum[rec.stratum] = (summary.byStratum[rec.stratum] ?? 0) + 1;
      summary.bySelectionBucket[rec.selectionBucket ?? 'unknown'] = (summary.bySelectionBucket[rec.selectionBucket ?? 'unknown'] ?? 0) + 1;
      summary.heads.H_rootStates++;

      for (const br of rec.branches ?? []) {
        summary.totalOrphanSells += Number(br.orphanSells ?? 0);
        summary.byActionKind[br.actionKind] = (summary.byActionKind[br.actionKind] ?? 0) + 1;
        if (br.stochastic && br.actionKind !== 'reroll' && br.actionKind !== 'open_pack') {
          summary.gateA.stochasticNonRerollNonPackBranches++;
        }
        if (br.deterministic && (br.actionKind === 'reroll' || br.actionKind === 'open_pack')) {
          summary.gateA.deterministicRerollOrPackBranches++;
        }
        if (br.head === 'B') {
          summary.heads.B_exitStates++;
          summary.heads.B_rollouts += Number(br.nWorlds ?? 0);
        } else if (!br.stochastic) {
          summary.heads.H_detPostStates++;
          summary.heads.H_detRollouts += Number(br.nWorlds ?? 0);
        } else {
          summary.heads.H_revealPostStates += Number(br.postRevealStates?.length ?? 0);
          summary.heads.H_revealRollouts += Number(br.nWorlds ?? 0);
        }
      }

      const pi0Br = rec.branches?.[0];
      if (pi0Br && Number.isFinite(pi0Br.winProb)) {
        pi0Wins.push(pi0Br.winProb);
        if (Number.isFinite(pi0Br.nextBlindSurvivalRate)) pi0NextBlind.push(pi0Br.nextBlindSurvivalRate);
        if (Number.isFinite(pi0Br.nextBossSurvivalRate)) pi0NextBoss.push(pi0Br.nextBossSurvivalRate);
        const ss = stratumSurv.get(rec.stratum) ?? { n: 0, nb: 0, boss: 0, win: 0 };
        ss.n++;
        ss.nb += Number(pi0Br.nextBlindSurvivalRate ?? 0);
        ss.boss += Number(pi0Br.nextBossSurvivalRate ?? 0);
        ss.win += Number(pi0Br.winProb ?? 0);
        stratumSurv.set(rec.stratum, ss);
      }

      for (const pair of rec.pairsVsPi0 ?? []) {
        summary.totalPairsVsPi0++;
        const altBr = rec.branches?.[pair.altActionIndex];
        const m = pair.nWorlds;
        if (m >= 2 && pi0Br && altBr) {
          const dBar = pair.deltaWinProb;
          const crnVar = pair.perWorldDiffs.reduce((s, d) => s + (d - dBar) ** 2, 0) / (m - 1);
          const p0 = pi0Br.winProb;
          const p1 = altBr.winProb;
          const indepVar = (m / (m - 1)) * (p0 * (1 - p0) + p1 * (1 - p1));
          if (indepVar > 0) {
            sumCrnVar += crnVar;
            sumIndepVar += indepVar;
            crnVarPairs++;
          }
        }

        const cat = pair.category ?? 'UNKNOWN';
        const acc = catAcc.get(cat) ?? {
          obs: [],
          nbObs: [],
          bossObs: [],
          altBetterCount: 0,
          altWorseCount: 0,
          tiedCount: 0,
          sumPi0: 0,
          sumAlt: 0,
          strongAdvCount: 0,
        };
        acc.obs.push({ runKey: rec.runKey, value: pair.deltaWinProb });
        if (Number.isFinite(pair.deltaNextBlindProb)) acc.nbObs.push({ runKey: rec.runKey, value: pair.deltaNextBlindProb });
        if (Number.isFinite(pair.deltaNextBossProb)) acc.bossObs.push({ runKey: rec.runKey, value: pair.deltaNextBossProb });
        acc.sumPi0 += pair.pi0WinProb;
        acc.sumAlt += pair.altWinProb;
        if (pair.deltaWinProb > 0) acc.altBetterCount++;
        else if (pair.deltaWinProb < 0) acc.altWorseCount++;
        else acc.tiedCount++;
        if (pair.deltaWinProb >= 0.15) acc.strongAdvCount++;
        catAcc.set(cat, acc);

        if (altBr && (altBr.actionKind === 'swap_joker' || altBr.actionKind === 'buy_joker') && altBr.boughtJokerCatalogId) {
          const jid = normalizeCanonicalJokerId(altBr.boughtJokerCatalogId);
          const jAcc = jokerAcc.get(jid) ?? [];
          jAcc.push({ runKey: rec.runKey, value: pair.deltaWinProb });
          jokerAcc.set(jid, jAcc);
        }
      }
    }
  }

  summary.uniqueRuns = runSet.size;
  const meanOf = arr => (arr.length ? round4(arr.reduce((s, v) => s + v, 0) / arr.length) : null);
  summary.tacticalSurvival.pi0NextBlindRate = meanOf(pi0NextBlind);
  summary.tacticalSurvival.pi0NextBossRate = meanOf(pi0NextBoss);
  summary.tacticalSurvival.pi0WinRate = meanOf(pi0Wins);
  summary.tacticalSurvival.byStratum = Object.fromEntries(
    [...stratumSurv.entries()].sort().map(([st, v]) => [st, {
      prefixes: v.n,
      pi0NextBlindRate: round4(v.nb / v.n),
      pi0NextBossRate: round4(v.boss / v.n),
      pi0WinRate: round4(v.win / v.n),
    }]),
  );

  summary.crnVarianceReduction = crnVarPairs > 0 && sumCrnVar > 0
    ? {
        informativePairs: crnVarPairs,
        meanIndepSampleVar: round4(sumIndepVar / crnVarPairs),
        meanCrnSampleVar: round4(sumCrnVar / crnVarPairs),
        varianceReductionFactor: round4(sumIndepVar / sumCrnVar),
        varianceReductionPct: round4(100 * (1 - sumCrnVar / sumIndepVar)),
      }
    : null;

  summary.exhaustivePartitionHeadroom = computeExhaustivePartitionSensitivity(records);

  summary.causalByCategory = Object.fromEntries(
    [...catAcc.entries()]
      .sort((a, b) => b[1].obs.length - a[1].obs.length)
      .map(([cat, acc]) => {
        const st = computeClusteredMeanStats(acc.obs);
        const nbSt = computeClusteredMeanStats(acc.nbObs);
        const bossSt = computeClusteredMeanStats(acc.bossObs);
        const n = st.n;
        return [cat, {
          pairs: n,
          uniqueRuns: st.uniqueRuns,
          meanPi0Win: round4(acc.sumPi0 / n),
          meanAltWin: round4(acc.sumAlt / n),
          meanDeltaPp: st.meanPp,
          clusterSePp: st.clusterSePp,
          naiveSePp: st.naiveSePp,
          deltaNextBlindPp: nbSt.meanPp,
          deltaNextBossPp: bossSt.meanPp,
          altBetterPct: +((100 * acc.altBetterCount) / n).toFixed(1),
          altWorsePct: +((100 * acc.altWorseCount) / n).toFixed(1),
          strongAdvGe15pp: acc.strongAdvCount,
        }];
      }),
  );

  summary.jokerSwapHighlights = Object.fromEntries(
    [...jokerAcc.entries()]
      .filter(([jid, obs]) => jid === 'ancient' || obs.length >= 5)
      .map(([jid, obs]) => [jid, computeClusteredMeanStats(obs)])
      .sort((a, b) => (b[1].meanPp ?? -999) - (a[1].meanPp ?? -999)),
  );

  return summary;
}

/** Merge/build a reproducible non-destructive `manifest.json` on fresh run or `--resume` (B10). */
export function buildReproducibleManifest({
  outDir,
  prevManifest = null,
  splitName,
  runsRoot,
  validRuns,
  targetPrefixes,
  worldsK,
  workers,
  storePostRevealStates,
  verifyPi0Parity,
  rngScope,
  wallElapsedSec,
  runFoldStats,
  requestedFolds,
  candidatesCount,
  excludedPrefixes,
  selectedPrefixes,
}) {
  const git = getGitMeta();
  const nowIso = new Date().toISOString();
  const allJsonlNames = readdirSync(outDir).filter(f => f.endsWith('.jsonl')).sort();
  const fileHashes = {};
  const completedIds = new Set();
  const mergedFoldStats = { ...(prevManifest?.foldStats ?? {}) };

  for (const name of allJsonlNames) {
    const full = resolve(outDir, name);
    fileHashes[name] = sha256File(full);
    const foldName = name.replace(/\.jsonl$/u, '');
    const lines = readFileSync(full, 'utf8').split(/\r?\n/u).filter(Boolean);
    let foldRollouts = 0;
    let foldErrors = 0;
    for (const ln of lines) {
      const rec = JSON.parse(ln);
      if (rec.prefixId) completedIds.add(rec.prefixId);
      foldRollouts += Number(rec.stats?.rollouts ?? 0);
      foldErrors += Number(rec.stats?.errors ?? 0);
    }
    const thisRun = runFoldStats[foldName] ?? null;
    mergedFoldStats[foldName] = {
      ...(mergedFoldStats[foldName] ?? {}),
      totalCompletedOnDisk: lines.length,
      totalRolloutsOnDisk: foldRollouts,
      totalErrorsOnDisk: foldErrors,
      ...(thisRun ? { lastRun: thisRun } : {}),
    };
  }

  const excludedByReason = {};
  for (const ex of excludedPrefixes ?? []) {
    excludedByReason[ex.reason] = (excludedByReason[ex.reason] ?? 0) + 1;
  }

  const resumeEntry = {
    finishedAt: nowIso,
    gitCommit: git.commit,
    gitDirty: git.dirty,
    requestedFolds: requestedFolds ?? 'all',
    wallElapsedSec,
    runFoldStats,
  };

  return {
    version: CRN_DATASET_VERSION,
    simVersion: SIM_ENGINE_VERSION,
    valueHashVersion: SHADOW22_VALUE_HASH_VERSION,
    unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
    rngScope,
    gitCommit: git.commit,
    gitDirty: git.dirty,
    createdAt: prevManifest?.createdAt ?? nowIso,
    updatedAt: nowIso,
    splitName,
    runsRoot,
    validRuns,
    params: {
      targetPrefixes,
      worldsK,
      workers,
      storePostRevealStates,
      verifyPi0Parity,
      strataWeights: DEFAULT_ANTE_STRATA_WEIGHTS,
    },
    fileHashes,
    foldStats: mergedFoldStats,
    resumeHistory: [...(prevManifest?.resumeHistory ?? []), resumeEntry],
    prefixInventory: {
      totalEligibleCandidates: candidatesCount,
      excludedCount: (excludedPrefixes ?? []).length,
      excludedByReason,
      selectedCount: (selectedPrefixes ?? []).length,
      completedOnDiskCount: completedIds.size,
      selected: (selectedPrefixes ?? []).map(p => ({
        prefixId: p.prefixId,
        fold: p.fold,
        runKey: p.runKey,
        ante: p.ante,
        round: p.round,
        stratum: p.stratum,
        selectionBucket: p.selectionBucket ?? 'selected',
        status: completedIds.has(p.prefixId) ? 'completed' : 'skipped_or_pending',
      })),
      excluded: excludedPrefixes ?? [],
    },
  };
}

// ---------- Worker thread entrypoint ----------
async function runWorker() {
  const { worldsK, storePostRevealStates, maxActions, rngScope, verifyPi0Parity } = workerData;
  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  try {
    parentPort.on('message', async msg => {
      if (msg?.type === 'shutdown') {
        await advisor.close();
        parentPort.postMessage({ type: 'bye' });
        process.exit(0);
      }
      if (msg?.type === 'task') {
        try {
          const res = await evaluatePrefixBundle(msg.prefix, {
            worldsK,
            advisor,
            storePostRevealStates,
            maxActions,
            rngScope,
            verifyPi0Parity,
          });
          parentPort.postMessage({ type: 'result', taskId: msg.taskId, ok: true, res });
        } catch (error) {
          parentPort.postMessage({
            type: 'result',
            taskId: msg.taskId,
            ok: false,
            prefixId: msg.prefix?.prefixId ?? '?',
            error: String(error?.stack ?? error),
          });
        }
      }
    });
    parentPort.postMessage({ type: 'ready' });
  } catch (error) {
    parentPort.postMessage({ type: 'fatal', error: String(error?.stack ?? error) });
    process.exit(1);
  }
}

async function runFoldParallel(prefixes, {
  outFile,
  worldsK,
  workers,
  storePostRevealStates = true,
  maxActions = 600,
  rngScope = CRN_SCOPES.TEACHER_CRN,
  verifyPi0Parity = false,
}) {
  if (!prefixes.length) return { completed: 0, skipped: 0, errors: 0, rollouts: 0 };
  const nWorkers = Math.max(1, Math.min(workers, prefixes.length));
  const pool = [];
  let nextIdx = 0;
  let completed = 0;
  let skipped = 0;
  let errors = 0;
  let rollouts = 0;

  await new Promise((resolveDone, rejectDone) => {
    let activeWorkers = nWorkers;
    const dispatch = w => {
      if (nextIdx >= prefixes.length) {
        w.postMessage({ type: 'shutdown' });
        return;
      }
      const idx = nextIdx++;
      w.postMessage({ type: 'task', taskId: idx, prefix: prefixes[idx] });
    };

    for (let i = 0; i < nWorkers; i++) {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { worldsK, storePostRevealStates, maxActions, rngScope, verifyPi0Parity },
      });
      pool.push(w);
      w.on('message', msg => {
        if (msg.type === 'ready') {
          dispatch(w);
        } else if (msg.type === 'result') {
          if (!msg.ok) {
            errors++;
            console.error(`CRN_ERROR prefix=${msg.prefixId}: ${msg.error}`);
          } else if (msg.res.skipped) {
            skipped++;
          } else {
            appendFileSync(outFile, JSON.stringify(msg.res.record) + '\n');
            completed++;
            rollouts += msg.res.record.stats.rollouts;
          }
          dispatch(w);
        } else if (msg.type === 'bye') {
          void w.terminate();
          if (--activeWorkers === 0) resolveDone();
        } else if (msg.type === 'fatal') {
          rejectDone(new Error(msg.error));
        }
      });
      w.on('error', err => rejectDone(err));
    }
  });

  return { completed, skipped, errors, rollouts };
}

async function main() {
  const { values } = parseArgs({
    options: {
      runs: { type: 'string' },
      split: { type: 'string' },
      out: { type: 'string' },
      prefixes: { type: 'string' },
      worlds: { type: 'string' },
      workers: { type: 'string' },
      folds: { type: 'string' },
      'prefix-ids': { type: 'string' },
      'rng-scope': { type: 'string' },
      'verify-pi0-parity': { type: 'boolean' },
      resume: { type: 'boolean' },
      'audit-only': { type: 'boolean' },
      'no-reveal-states': { type: 'boolean' },
    },
  });

  const outDir = resolve(values.out ?? 'audit/training/runs/crn-dataset-v2/train_core');
  if (values['audit-only']) {
    const files = readdirSync(outDir).filter(f => f.endsWith('.jsonl')).sort().map(f => resolve(outDir, f));
    const report = auditCrnDataset(files);
    writeFileSync(resolve(outDir, 'audit-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const splitName = String(values.split ?? 'train_core');
  if (!['train_core', 'train_cal'].includes(splitName)) {
    throw new Error(`Split no autorizado para generación CRN: "${splitName}" (solo train_core o train_cal).`);
  }
  const runsRoot = resolve(values.runs ?? (splitName === 'train_core'
    ? 'audit/training/runs/tr23-core-100-a2exp'
    : 'audit/training/runs/tr23-cal-20-a2'));
  const targetPrefixes = Number(values.prefixes ?? (splitName === 'train_core' ? 600 : 100));
  const worldsK = Number(values.worlds ?? (splitName === 'train_core' ? 6 : 8));
  const workers = Number(values.workers ?? Math.min(10, Math.max(4, availableParallelism() - 4)));
  const storePostRevealStates = !values['no-reveal-states'];
  const verifyPi0Parity = Boolean(values['verify-pi0-parity']);
  const rngScope = String(values['rng-scope'] ?? CRN_SCOPES.TEACHER_CRN);

  const splitsPayload = loadShadow22Splits();
  const allowedSeeds = new Set(splitsPayload.splits[splitName]);
  const seedToFold = new Map();
  for (const [foldName, seeds] of Object.entries(splitsPayload.train_core_folds ?? {})) {
    for (const s of seeds) seedToFold.set(s, foldName);
  }

  mkdirSync(outDir, { recursive: true });
  const manifestPath = resolve(outDir, 'manifest.json');
  const prevManifest = (values.resume && existsSync(manifestPath))
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : null;

  const startedAll = performance.now();
  const { validRuns, candidates, excludedPrefixes } = extractCandidatePrefixes(runsRoot, {
    splitName,
    seedToFold,
    allowedSeeds,
  });

  let selected;
  if (values['prefix-ids']) {
    const wantedList = JSON.parse(readFileSync(resolve(values['prefix-ids']), 'utf8'));
    const wantedSet = new Set(wantedList);
    selected = candidates.filter(c => wantedSet.has(c.prefixId)).map(c => ({ ...c, selectionBucket: 'targeted_pilot' }));
  } else {
    selected = selectStratifiedPrefixes(candidates, { targetTotal: targetPrefixes });
  }

  const requestedFolds = values.folds
    ? values.folds.split(',').map(s => s.trim()).filter(Boolean)
    : null;
  const requestedSet = requestedFolds ? new Set(requestedFolds) : null;
  const foldsPresent = [...new Set(selected.map(p => p.fold))].sort()
    .filter(f => !requestedSet || requestedSet.has(f));

  console.log(`CRN_GEN_START v=${CRN_DATASET_VERSION} split=${splitName} validRuns=${validRuns} candidates=${candidates.length} excluded=${excludedPrefixes.length} selected=${selected.length} worldsK=${worldsK} workers=${workers} scope=${rngScope} parity=${verifyPi0Parity} folds=${foldsPresent.join(',')}`);

  const runFoldStats = {};
  for (const fold of foldsPresent) {
    const outFile = resolve(outDir, `${fold}.jsonl`);
    const doneIds = new Set();
    if (existsSync(outFile)) {
      if (!values.resume) {
        throw new Error(`Archivo ya existe (${outFile}). Usa --resume o un directorio limpio.`);
      }
      for (const line of readFileSync(outFile, 'utf8').split(/\r?\n/u).filter(Boolean)) {
        const rec = JSON.parse(line);
        if (rec.prefixId) doneIds.add(rec.prefixId);
      }
    } else {
      writeFileSync(outFile, '', { flag: 'wx' });
    }
    const pending = selected.filter(p => p.fold === fold && !doneIds.has(p.prefixId));
    const fStart = performance.now();
    const res = await runFoldParallel(pending, {
      outFile,
      worldsK,
      workers,
      storePostRevealStates,
      rngScope,
      verifyPi0Parity,
    });
    const fSec = +((performance.now() - fStart) / 1000).toFixed(1);
    runFoldStats[fold] = { previouslyDone: doneIds.size, ...res, elapsedSec: fSec };
    console.log(`CRN_FOLD_DONE fold=${fold} completed=${res.completed} prev=${doneIds.size} skipped=${res.skipped} errors=${res.errors} rollouts=${res.rollouts} (${fSec}s)`);
  }

  const allJsonl = readdirSync(outDir).filter(f => f.endsWith('.jsonl')).sort().map(f => resolve(outDir, f));
  const audit = auditCrnDataset(allJsonl);
  const manifest = buildReproducibleManifest({
    outDir,
    prevManifest,
    splitName,
    runsRoot,
    validRuns,
    targetPrefixes,
    worldsK,
    workers,
    storePostRevealStates,
    verifyPi0Parity,
    rngScope,
    wallElapsedSec: +((performance.now() - startedAll) / 1000).toFixed(1),
    runFoldStats,
    requestedFolds,
    candidatesCount: candidates.length,
    excludedPrefixes,
    selectedPrefixes: selected,
  });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(resolve(outDir, 'audit-report.json'), JSON.stringify(audit, null, 2) + '\n');
  console.log(JSON.stringify({ manifestSummary: { ...manifest, prefixInventory: { ...manifest.prefixInventory, selected: `(${manifest.prefixInventory.selected.length})`, excluded: `(${manifest.prefixInventory.excluded.length})` } }, audit }, null, 2));
}

if (!isMainThread) {
  await runWorker();
} else if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

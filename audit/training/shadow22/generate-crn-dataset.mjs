/** Stage 2.1c: CRN counterfactual dataset generator & auditor for Shadow 2.2 DP.
 *
 * Guarantees:
 * - Zero circularity: every continuation after the evaluated root action runs strictly
 *   under frozen π₀ = A2 + P1-2A.1 (`exploreMode: 'none'`, `unlockProfile: 'initially_unlocked'`),
 *   with binary terminal label (`1` = Ante 8 Boss clear / A9 victory, `0` = defeat).
 * - Strict Common Random Numbers (CRN): all compared root actions from the same prefix
 *   share identical `worldKey` streams `(worldKey, ante, round, domain, subIndex)`.
 * - Full coverage for both heads (`B(y)` via `hold` exit states, `H(s)` via root states,
 *   deterministic post-action shop states, and post-reveal shop states after reroll/pack)
 *   across the entire Ante 1-8 arc (`A1-A2`, `A3-A5`, `A6-A7`, `A8`).
 * - Strict split discipline: `train_core` keeps its 5 seed-grouped folds (`fold_0..fold_4`)
 *   separate; `train_cal` is emitted into its own isolated directory. Zero usage of
 *   `dev-20`, `val-50`, `val_new`, or `exam-100`.
 * - Strict H1 sanitization: strips raw seeds, pseudonymizes runIds, verifies zero H1/seed
 *   leaks on every emitted JSONL line, and supports per-fold `--resume`.
 *
 * Usage:
 *   node audit/training/shadow22/generate-crn-dataset.mjs \
 *     --runs audit/training/runs/tr23-core-100-a2exp --split train_core \
 *     --out audit/training/runs/crn-dataset-v1/train_core --prefixes 900 --worlds 6 --workers 8 [--resume] */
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
import { ownsCashScalingJoker, TIER2_SCALING_JOKERS, TIER3_XMULT_JOKERS } from '../../../dist/src/advisor/shop-fallback.js';
import { BOSS_CATALOG } from '../../../dist/src/catalog/bosses.js';
import { interestCap } from '../../../dist/src/catalog/economy-vouchers.js';
import { adaptLiveState, visibleState } from '../../live-policy/advice.mjs';
import { syncDeckFromBetweenRoundMultiset } from '../../live-policy/deck-tracker.mjs';
import { planPreBlindJokerOrder } from '../../live-policy/joker_order.mjs';
import { advanceTracker } from '../../live-policy/session.mjs';
import {
  confirmVisibleSwapPostBuy,
  mapAdvisorShopAction,
  pickDeterministicPack,
  revalidateVisibleSwapPostSell,
  snapshotVisiblePostSell,
  validateVisibleSwapPreSell,
} from '../../live-policy/sweep.mjs';
import { loadShadow22Splits } from '../shadow22-splits.mjs';
import { createInProcessAdvisor, hydrateSimWorldFromSnapshot, simulateRun } from './sim-run.mjs';
import { buildVisibleFromWorld } from './sim-visible.mjs';

export const CRN_DATASET_VERSION = 'shadow22-crn-dataset-1';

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

export const DEFAULT_ANTE_STRATA_WEIGHTS = Object.freeze({
  A1_A2: 0.20,
  A3_A5: 0.44,
  A6_A7: 0.24,
  A8: 0.12,
});

function shaFloat(text) {
  const hex = createHash('sha256').update(text).digest('hex').slice(0, 8);
  return parseInt(hex, 16) / 0x100000000;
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
 * (`seenBossIds`, `grosMichelExtinct`, `shopStepsSoFar`) and strict fold grouping. */
export function extractCandidatePrefixes(runsRoot, { splitName, seedToFold, allowedSeeds = null }) {
  const dirs = findRunDirs(runsRoot);
  const candidates = [];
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
    let lastVisitKey = '';
    let visitStepIdx = 0;
    let prefixSeqInRun = 0;

    for (const r of rows) {
      // Update public historical state strictly BEFORE using any shop_advice at this step
      if (r.type === 'intent' && r.decision?.method === 'sell' && Number.isSafeInteger(r.decision?.params?.joker)) {
        const jCard = r.visible?.jokers?.cards?.[r.decision.params.joker];
        if (jCard?.key === 'j_gros_michel') grosMichelSoldId = jCard.id;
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
      }

      if (r.type !== 'shop_advice' || r.blockedBy || r.retry) continue;
      const intent = intentById.get(r.id);
      if (!intent || intent.visible?.state !== 'SHOP') continue;
      const vis = intent.visible;
      const tracker = intent.tracker;
      const visitKey = `${vis.ante_num}:${vis.round_num}`;
      if (visitKey !== lastVisitKey) {
        lastVisitKey = visitKey;
        visitStepIdx = 0;
      }
      const curVisitStep = visitStepIdx++;
      if (curVisitStep > 7) continue; // Ensure >= 2 remaining shop steps so swaps are legal

      // Compute clean H1 priority metadata (strictly from visible pre-decision state!)
      const ante = Number(vis.ante_num ?? 1);
      const money = Number(vis.money ?? 0);
      const jokers = vis.jokers?.cards ?? [];
      const creditLim = jokers.reduce((s, j) => s + (j.key === 'j_credit_card' ? 20 : 0), 0);
      const buyBudget = money + creditLim;
      const rerollCost = Number(vis.round?.reroll_cost ?? 5);
      const anyShopBuyable = (vis.shop?.cards ?? []).some(c => Number(c.cost?.buy ?? 99) <= buyBudget)
        || (vis.packs?.cards ?? []).some(p => Number(p.cost?.buy ?? 99) <= buyBudget)
        || (vis.vouchers?.cards ?? []).some(v => Number(v.cost?.buy ?? 99) <= buyBudget)
        || rerollCost <= buyBudget;
      if (!anyShopBuyable && jokers.length === 0) continue; // Degenerate hold-only prefix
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
      if (hasAffordablePack && curVisitStep === 0) tags.push('PACK_ENTRY');
      if (baseWr !== null && baseWr >= 0.15 && baseWr <= 0.92) tags.push('PIVOTAL_SURVIVAL');
      if (ante === 8) tags.push('ANTE8_CLOSING');
      if (ante <= 2) tags.push('EARLY_ECONOMY');

      // Priority score favors rich bifurcations while leaving room for uniform routine coverage
      let priority = 0;
      if (tags.includes('SLOT_LOCK_5_5_KEY_OFFER')) priority += 100;
      else if (tags.includes('SLOT_LOCK_5_5')) priority += 55;
      if (tags.includes('OVERCAP_HOLD')) priority += 85;
      else if (tags.includes('OVERCAP_STATE')) priority += 30;
      if (wasExploredStep) priority += 70;
      if (tags.includes('PIVOTAL_SURVIVAL')) priority += 40;
      if (tags.includes('AFFORDABLE_VOUCHER')) priority += 25;
      if (tags.includes('ANTE8_CLOSING')) priority += 35;
      if (tags.includes('EARLY_ECONOMY') && curVisitStep === 0) priority += 20;

      prefixSeqInRun++;
      const prefixId = `${splitName}:${runKey}:p${String(prefixSeqInRun).padStart(3, '0')}`;
      const snapshot = compactSanitizedSnapshot(vis, tracker, prefixId);

      candidates.push({
        prefixId,
        splitName,
        fold,
        runKey,
        rawSeed, // Used ONLY in-memory for leak verification; NEVER written to disk!
        ante,
        round: Number(vis.round_num ?? 0),
        stratum: anteStratum(ante),
        visitKey,
        visitStep: curVisitStep,
        remainingShopSteps: Math.max(2, 10 - curVisitStep),
        seenBossIds: [...seenBossIds].sort(),
        grosMichelExtinct,
        tags,
        priority,
        snapshot,
      });
    }
  }

  return { validRuns, candidates };
}

/** Deterministic stratified selection balanced by fold and Ante stratum (~75% high-priority bifurcations,
 * ~25% uniform routine shop visits, capped per visit and per run). */
export function selectStratifiedPrefixes(candidates, {
  targetTotal,
  strataWeights = DEFAULT_ANTE_STRATA_WEIGHTS,
  routineFraction = 0.25,
  maxPerVisit = 1,
  seedSalt = 'shadow22-crn-select-v1',
}) {
  const folds = [...new Set(candidates.map(c => c.fold))].sort();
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

      // 1. Priority bifurcations (deterministic tie-break by hash + run balance)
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

      // 2. Uniform routine visits within the same stratum (eliminates selection bias!)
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

    // Backfill if any stratum fell short (relaxing per-run cap slightly if needed)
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

/** Select `pi0` + `hold` + 1-2 highest-information H2-legal & BalatroBot-executable counterfactual actions. */
export function selectRootCounterfactualActions(vis, tracker, { remainingShopSteps = 10, prefixId = 'p0' } = {}) {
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
    return { entry, advice, mapped };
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
    return { shadow, adapted, selected: [] };
  }

  // Exact frozen π₀ action (first executable match for shadow.selectedAction, else top executable)
  const pi0Item = execEntries.find(x => x.entry.candidate.action.actionId === shadow.selectedAction.actionId) ?? execEntries[0];
  const holdItem = execEntries.find(x => x.entry.candidate.action.kind === 'hold') ?? null;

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

  // Priority A: best legal swap acquiring xMult/copier or scaling joker (breaks SLOT_LOCK_5_5 blind spot!)
  const bestKeySwap = bestOf(x => {
    if (x.entry.candidate.action.kind !== 'swap_joker') return false;
    const bought = normalizeCanonicalJokerId(x.entry.candidate.boughtJokerCatalogId ?? '');
    return XMULT_OR_COPIER.has(bought) || SCALING_JOKERS.has(bought);
  });
  if (bestKeySwap && picked.length < maxActions) addPick(bestKeySwap, 'cf_key_swap');

  // Priority B: best legal buy_joker (free slot) or other swap_joker
  const bestJokerMove = bestOf(x => x.entry.candidate.action.kind === 'buy_joker' || x.entry.candidate.action.kind === 'swap_joker');
  if (bestJokerMove && picked.length < maxActions) addPick(bestJokerMove, 'cf_joker');

  // Priority C: best legal buy_voucher (true multi-ante ROI)
  const bestVoucher = bestOf(x => x.entry.candidate.action.kind === 'buy_voucher');
  if (bestVoucher && picked.length < maxActions) addPick(bestVoucher, 'cf_voucher');

  // Priority D: best legal open_pack (true multi-ante EV vs scalar pack-ev.ts)
  const bestPack = bestOf(x => x.entry.candidate.action.kind === 'open_pack');
  if (bestPack && picked.length < maxActions) addPick(bestPack, 'cf_pack');

  // Priority E: best legal reroll or buy_use consumable
  const bestSpend = bestOf(x => ['reroll', 'buy_use_planet', 'buy_use_tarot', 'buy_consumable'].includes(x.entry.candidate.action.kind));
  if (bestSpend && picked.length < maxActions) addPick(bestSpend, 'cf_spend_or_reroll');

  // Priority F: top remaining non-sell candidate by A2 score
  const bestOtherNonSell = bestOf(x => x.entry.candidate.action.kind !== 'sell_joker');
  if (bestOtherNonSell && picked.length < 3) addPick(bestOtherNonSell, 'cf_runner_up');

  // Occasional contrastive isolated sell_joker (~5% of prefixes when slots remain) so H(s) sees negative examples
  if (picked.length < maxActions && shaFloat(`sell-contrast:${prefixId}`) < 0.05) {
    const sellCand = bestOf(x => x.entry.candidate.action.kind === 'sell_joker');
    if (sellCand) addPick(sellCand, 'cf_sell_contrast');
  }

  return { shadow, adapted, selected: picked };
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

/** Execute exactly one root shop action on a fresh hydrated `SimWorld`, returning the resulting
 * post-action state (`head = 'B'` for `hold`, `head = 'H'` for in-shop / post-reveal actions). */
export function executeRootShopAction({ world, tracker, actionItem, remainingShopSteps = 10, pseudoRunId = 'sim' }) {
  let curTracker = structuredClone(tracker);
  let vis = buildVisibleFromWorld(world);
  syncDeckFromBetweenRoundMultiset(curTracker, vis);

  const applyOne = decision => {
    const beforeVis = vis;
    const nextTracker = advanceTracker(curTracker, beforeVis, decision);
    if (beforeVis.state === 'SHOP') {
      world.stepShop(decision);
    } else if (beforeVis.state === 'SMODS_BOOSTER_OPENED') {
      world.stepPack(decision);
    } else {
      throw new Error(`executeRootShopAction fase inesperada: ${beforeVis.state}`);
    }
    vis = buildVisibleFromWorld(world);
    syncDeckFromBetweenRoundMultiset(nextTracker, vis);
    curTracker = nextTracker;
  };

  const { mapped, entry } = actionItem;
  const act = entry.candidate.action;

  if (mapped.method === 'next_round') {
    const preBlind = planPreBlindJokerOrder(vis);
    if (preBlind) applyOne(preBlind);
    applyOne({ method: 'next_round', params: {}, reason: 'CRN root hold.' });
    return {
      ok: world.phase === 'BLIND_SELECT',
      head: 'B',
      stochastic: false,
      shopStepsAdded: 0,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:B`),
      trackerAfter: curTracker,
    };
  }

  if (mapped.method === 'swap') {
    const adaptedPre = adaptLiveState(vis, curTracker, { phaseA: PHASE_A2 }).state;
    const preCheck = validateVisibleSwapPreSell(vis, mapped.sell.id, mapped.buy.id, {
      remainingShopSteps,
      adaptedState: adaptedPre,
      sellOfferId: mapped.sell.offerId,
      buyOfferId: mapped.buy.offerId,
    });
    if (!preCheck.ok) return { ok: false, error: `pre_sell:${preCheck.code}:${preCheck.reason}` };

    applyOne({ method: 'sell', params: { joker: preCheck.sellIdx }, reason: 'CRN root swap sell.' });
    const postSellSnap = snapshotVisiblePostSell(vis);
    const adaptedPostSell = adaptLiveState(vis, curTracker, { phaseA: PHASE_A2 }).state;
    const postCheck = revalidateVisibleSwapPostSell(vis, mapped.buy.id, mapped.buy.catalogId, {
      adaptedStateAfterSell: adaptedPostSell,
      buyOfferId: mapped.buy.offerId,
    });
    if (!postCheck.ok) return { ok: false, error: `post_sell:${postCheck.code}:${postCheck.reason}` };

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
    if (!confirm.ok) return { ok: false, error: `post_buy:${confirm.code}:${confirm.reason}` };
    return {
      ok: true,
      head: 'H',
      stochastic: false,
      shopStepsAdded: 2,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  if (mapped.method === 'reroll') {
    applyOne({ method: 'reroll', params: {}, reason: 'CRN root reroll.' });
    return {
      ok: world.phase === 'SHOP',
      head: 'H',
      stochastic: true,
      shopStepsAdded: 1,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  if (mapped.method === 'buy' && Number.isSafeInteger(mapped.params?.pack)) {
    applyOne({ method: 'buy', params: mapped.params, reason: 'CRN root open_pack.' });
    let packGuard = 0;
    while (world.phase === 'SMODS_BOOSTER_OPENED' && ++packGuard <= 6) {
      const pick = pickDeterministicPack(vis);
      applyOne(pick);
    }
    return {
      ok: world.phase === 'SHOP',
      head: 'H',
      stochastic: true,
      shopStepsAdded: 1,
      postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
      trackerAfter: curTracker,
    };
  }

  // Deterministic buy (joker / voucher / buy_use consumable) or sell_joker
  const beforeConsIds = new Set((vis.consumables?.cards ?? []).map(c => c.id));
  applyOne({ method: mapped.method, params: mapped.params, reason: `CRN root ${act.kind}.` });
  if (mapped.followUpUse && vis.state === 'SHOP') {
    const afterCons = vis.consumables?.cards ?? [];
    const newIdx = afterCons.findIndex(c => !beforeConsIds.has(c.id));
    if (newIdx >= 0 && (afterCons[newIdx].set === 'PLANET' || INSTANT_TAROTS.has(afterCons[newIdx].key))) {
      applyOne({ method: 'use', params: { consumable: newIdx }, reason: `CRN root followUpUse ${afterCons[newIdx].key}.` });
    }
  }
  return {
    ok: world.phase === 'SHOP',
    head: 'H',
    stochastic: false,
    shopStepsAdded: 1,
    postSnapshot: compactSanitizedSnapshot(vis, curTracker, `${pseudoRunId}:H`),
    trackerAfter: curTracker,
  };
}

/** Evaluate one selected prefix across all its counterfactual root actions using K coupled CRN worlds. */
export async function evaluatePrefixBundle(prefix, {
  worldsK = 6,
  advisor,
  storePostRevealStates = true,
  maxActions = 600,
}) {
  const started = performance.now();
  const { visible: rootVis, tracker: rootTracker } = prefix.snapshot;
  const { shadow, adapted, selected } = selectRootCounterfactualActions(rootVis, rootTracker, {
    remainingShopSteps: prefix.remainingShopSteps,
    prefixId: prefix.prefixId,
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

  for (let aIdx = 0; aIdx < selected.length; aIdx++) {
    const item = selected[aIdx];
    const act = item.entry.candidate.action;
    const perWorldWins = [];
    const perWorldFinalAnte = [];
    let sharedPostSnapshot = null;
    const postRevealStates = [];
    let branchHead = act.kind === 'hold' ? 'B' : 'H';
    let branchStochastic = act.kind === 'reroll' || act.kind === 'open_pack';
    let branchErrors = 0;
    let orphanSells = 0;

    for (let k = 0; k < worldsK; k++) {
      const worldKey = worldKeys[k];
      const world = hydrateSimWorldFromSnapshot({
        visible: rootVis,
        tracker: rootTracker,
        worldKey,
        unlockProfile: 'initially_unlocked',
        seenBossIds: prefix.seenBossIds,
        grosMichelExtinct: prefix.grosMichelExtinct,
      });

      const rootExec = executeRootShopAction({
        world,
        tracker: rootTracker,
        actionItem: item,
        remainingShopSteps: prefix.remainingShopSteps,
        pseudoRunId: `${prefix.prefixId}:a${aIdx}:w${k}`,
      });
      if (!rootExec.ok) {
        branchErrors++;
        totalErrors++;
        continue;
      }
      branchHead = rootExec.head;
      branchStochastic = rootExec.stochastic;
      if (!rootExec.stochastic && !sharedPostSnapshot) {
        sharedPostSnapshot = rootExec.postSnapshot;
      }

      const simRes = await simulateRun({
        world,
        advisor,
        tracker: rootExec.trackerAfter,
        maxActions,
        initialShopSteps: prefix.visitStep + rootExec.shopStepsAdded,
      });
      totalRollouts++;
      if (simRes.outcome === 'aborted') {
        branchErrors++;
        totalErrors++;
        continue;
      }
      orphanSells += Number(simRes.swaps?.orphanSells ?? 0);
      const y = simRes.won ? 1 : 0;
      perWorldWins.push(y);
      perWorldFinalAnte.push(simRes.won ? 9 : Math.min(8, simRes.finalAnte));
      if (rootExec.stochastic && storePostRevealStates) {
        postRevealStates.push({
          worldIdx: k,
          head: 'H',
          y,
          postSnapshot: rootExec.postSnapshot,
        });
      }
    }

    const n = perWorldWins.length;
    const wins = perWorldWins.reduce((s, v) => s + v, 0);
    const meanWin = n > 0 ? wins / n : null;
    const meanAnte = n > 0 ? perWorldFinalAnte.reduce((s, v) => s + v, 0) / n : null;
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
      stochastic: branchStochastic,
      boughtJokerCatalogId: item.entry.candidate.boughtJokerCatalogId ?? null,
      soldJokerCatalogId: item.entry.candidate.soldJokerCatalogId ?? null,
      moneyAfter: act.moneyAfter ?? null,
      a2Score: round4(item.entry.score),
      nWorlds: n,
      wins,
      winProb: round4(meanWin),
      meanFinalAnte: round4(meanAnte),
      perWorldWins,
      perWorldFinalAnte,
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
    for (let k = 0; k < m; k++) diffs.push(alt.perWorldWins[k] - pi0Branch.perWorldWins[k]);
    const meanDiff = diffs.reduce((s, d) => s + d, 0) / m;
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
      betterWorlds,
      worseWorlds,
      tiedWorlds: m - betterWorlds - worseWorlds,
      perWorldDiffs: diffs,
    });
  }

  const record = {
    version: CRN_DATASET_VERSION,
    prefixId: prefix.prefixId,
    splitName: prefix.splitName,
    fold: prefix.fold,
    runKey: prefix.runKey,
    ante: prefix.ante,
    round: prefix.round,
    stratum: prefix.stratum,
    visitStep: prefix.visitStep,
    selectionBucket: prefix.selectionBucket ?? 'selected',
    tags: prefix.tags,
    seenBossIds: prefix.seenBossIds,
    grosMichelExtinct: prefix.grosMichelExtinct,
    pi0Policy: 'utility-2.1-mc:A2:P1-2A.1',
    unlockProfile: 'initially_unlocked',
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
      elapsedMs: Math.round(performance.now() - started),
    },
  };

  // Hard H1 & seed leak assertion on EVERY emitted record before returning!
  assertDatasetRecordH1Clean(record, prefix.rawSeed);
  return { skipped: false, record };
}

/** Audit one or more CRN JSONL files: volume, error rate, H1 check, CRN variance reduction factor,
 * Ante/action coverage, and causal advantage by bifurcation category. */
export function auditCrnDataset(jsonlPaths) {
  const paths = Array.isArray(jsonlPaths) ? jsonlPaths : [jsonlPaths];
  const summary = {
    files: paths.length,
    prefixes: 0,
    totalRollouts: 0,
    totalErrors: 0,
    totalOrphanSells: 0,
    h1Violations: 0,
    heads: {
      B_exitStates: 0,
      B_rollouts: 0,
      H_rootStates: 0,
      H_detPostStates: 0,
      H_detRollouts: 0,
      H_revealPostStates: 0,
      H_revealRollouts: 0,
    },
    byFold: {},
    byAnte: {},
    byStratum: {},
    bySelectionBucket: {},
    byActionKind: {},
    totalPairsVsPi0: 0,
    crnVarianceReduction: null,
    causalByCategory: {},
  };

  let sumCrnVar = 0;
  let sumIndepVar = 0;
  let crnVarPairs = 0;
  const catAcc = new Map();

  for (const filePath of paths) {
    if (!existsSync(filePath)) continue;
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/u).filter(Boolean);
    for (const line of lines) {
      if (ALL_SEED_PATTERN.test(line)) summary.h1Violations++;
      for (const fk of FORBIDDEN_H1_KEYS) {
        if (line.includes(fk)) summary.h1Violations++;
      }
      const rec = JSON.parse(line);
      summary.prefixes++;
      summary.totalRollouts += Number(rec.stats?.rollouts ?? 0);
      summary.totalErrors += Number(rec.stats?.errors ?? 0);
      summary.byFold[rec.fold] = (summary.byFold[rec.fold] ?? 0) + 1;
      summary.byAnte[rec.ante] = (summary.byAnte[rec.ante] ?? 0) + 1;
      summary.byStratum[rec.stratum] = (summary.byStratum[rec.stratum] ?? 0) + 1;
      summary.bySelectionBucket[rec.selectionBucket ?? 'unknown'] = (summary.bySelectionBucket[rec.selectionBucket ?? 'unknown'] ?? 0) + 1;
      summary.heads.H_rootStates++;

      for (const br of rec.branches ?? []) {
        summary.totalOrphanSells += Number(br.orphanSells ?? 0);
        summary.byActionKind[br.actionKind] = (summary.byActionKind[br.actionKind] ?? 0) + 1;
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
          pairs: 0,
          deltas: [],
          altBetterCount: 0,
          altWorseCount: 0,
          tiedCount: 0,
          sumPi0: 0,
          sumAlt: 0,
          strongAdvCount: 0, // delta >= +0.15
        };
        acc.pairs++;
        acc.deltas.push(pair.deltaWinProb);
        acc.sumPi0 += pair.pi0WinProb;
        acc.sumAlt += pair.altWinProb;
        if (pair.deltaWinProb > 0) acc.altBetterCount++;
        else if (pair.deltaWinProb < 0) acc.altWorseCount++;
        else acc.tiedCount++;
        if (pair.deltaWinProb >= 0.15) acc.strongAdvCount++;
        catAcc.set(cat, acc);
      }
    }
  }

  summary.crnVarianceReduction = crnVarPairs > 0 && sumCrnVar > 0
    ? {
        informativePairs: crnVarPairs,
        meanIndepSampleVar: round4(sumIndepVar / crnVarPairs),
        meanCrnSampleVar: round4(sumCrnVar / crnVarPairs),
        varianceReductionFactor: round4(sumIndepVar / sumCrnVar),
        varianceReductionPct: round4(100 * (1 - sumCrnVar / sumIndepVar)),
      }
    : null;

  summary.causalByCategory = Object.fromEntries(
    [...catAcc.entries()]
      .sort((a, b) => b[1].pairs - a[1].pairs)
      .map(([cat, acc]) => {
        const n = acc.pairs;
        const meanDelta = acc.deltas.reduce((s, x) => s + x, 0) / n;
        const variance = n > 1 ? acc.deltas.reduce((s, x) => s + (x - meanDelta) ** 2, 0) / (n - 1) : 0;
        const se = n > 0 ? Math.sqrt(variance / n) : 0;
        return [cat, {
          pairs: n,
          meanPi0Win: round4(acc.sumPi0 / n),
          meanAltWin: round4(acc.sumAlt / n),
          meanDeltaPp: +(meanDelta * 100).toFixed(2),
          sePp: +(se * 100).toFixed(2),
          altBetterPct: +((100 * acc.altBetterCount) / n).toFixed(1),
          altWorsePct: +((100 * acc.altWorseCount) / n).toFixed(1),
          strongAdvGe15pp: acc.strongAdvCount,
        }];
      }),
  );

  return summary;
}

// ---------- Worker thread entrypoint ----------
async function runWorker() {
  const { worldsK, storePostRevealStates, maxActions } = workerData;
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

async function runFoldParallel(prefixes, { outFile, worldsK, workers, storePostRevealStates = true, maxActions = 600 }) {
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
        workerData: { worldsK, storePostRevealStates, maxActions },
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
      resume: { type: 'boolean' },
      'audit-only': { type: 'boolean' },
      'no-reveal-states': { type: 'boolean' },
    },
  });

  const outDir = resolve(values.out ?? 'audit/training/runs/crn-dataset-v1/train_core');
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
  const targetPrefixes = Number(values.prefixes ?? (splitName === 'train_core' ? 900 : 120));
  const worldsK = Number(values.worlds ?? (splitName === 'train_core' ? 6 : 10));
  const workers = Number(values.workers ?? Math.min(8, Math.max(4, availableParallelism() - 4)));
  const storePostRevealStates = !values['no-reveal-states'];

  const splitsPayload = loadShadow22Splits();
  const allowedSeeds = new Set(splitsPayload.splits[splitName]);
  const seedToFold = new Map();
  for (const [foldName, seeds] of Object.entries(splitsPayload.train_core_folds ?? {})) {
    for (const s of seeds) seedToFold.set(s, foldName);
  }

  mkdirSync(outDir, { recursive: true });
  const startedAll = performance.now();
  const { validRuns, candidates } = extractCandidatePrefixes(runsRoot, { splitName, seedToFold, allowedSeeds });
  const selected = selectStratifiedPrefixes(candidates, { targetTotal: targetPrefixes });

  const requestedFolds = values.folds
    ? new Set(values.folds.split(',').map(s => s.trim()).filter(Boolean))
    : null;
  const foldsPresent = [...new Set(selected.map(p => p.fold))].sort()
    .filter(f => !requestedFolds || requestedFolds.has(f));

  console.log(`CRN_GEN_START split=${splitName} validRuns=${validRuns} candidates=${candidates.length} selected=${selected.length} worldsK=${worldsK} workers=${workers} folds=${foldsPresent.join(',')}`);

  const foldStats = {};
  const writtenFiles = [];
  for (const fold of foldsPresent) {
    const outFile = resolve(outDir, `${fold}.jsonl`);
    writtenFiles.push(outFile);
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
    const res = await runFoldParallel(pending, { outFile, worldsK, workers, storePostRevealStates });
    const fSec = +((performance.now() - fStart) / 1000).toFixed(1);
    foldStats[fold] = { previouslyDone: doneIds.size, ...res, elapsedSec: fSec };
    console.log(`CRN_FOLD_DONE fold=${fold} completed=${res.completed} prev=${doneIds.size} skipped=${res.skipped} errors=${res.errors} rollouts=${res.rollouts} (${fSec}s)`);
  }

  const allJsonl = readdirSync(outDir).filter(f => f.endsWith('.jsonl')).sort().map(f => resolve(outDir, f));
  const audit = auditCrnDataset(allJsonl);
  const manifest = {
    version: CRN_DATASET_VERSION,
    generatedAt: new Date().toISOString(),
    splitName,
    runsRoot,
    validRuns,
    targetPrefixes,
    worldsK,
    workers,
    storePostRevealStates,
    wallElapsedSec: +((performance.now() - startedAll) / 1000).toFixed(1),
    foldStats,
  };
  writeFileSync(resolve(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(resolve(outDir, 'audit-report.json'), JSON.stringify(audit, null, 2) + '\n');
  console.log(JSON.stringify({ manifest, audit }, null, 2));
}

if (!isMainThread) {
  await runWorker();
} else if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

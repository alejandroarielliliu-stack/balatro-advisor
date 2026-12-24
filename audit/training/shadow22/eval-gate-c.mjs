/** Etapa 2.2b: Gate C offline calibration (`τ ∈ {2,3,4,5,6} pp` + Fast-MC guardrail on `crn-dataset-v2`)
 * and offline shadow replay of `assessShopShadow22Dp` on saved `train_cal` traces (`tr23-cal-20-a2`).
 *
 * Strictly offline, strictly H1-pure, zero BalatroBot execution, zero access to val-50/val_new/exam-100.
 * Usage:
 *   node audit/training/shadow22/eval-gate-c.mjs [--tau 0.04] [--samples-m 4] */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { BOSS_CATALOG } from '../../../dist/src/catalog/bosses.js';
import { SHADOW22_FEATURE_KEYS } from '../../../dist/src/advisor/shadow22/features.js';
import { predictShadow22Value, predictShadow22ValueFromVector } from '../../../dist/src/advisor/shadow22/gbdt-inference.js';
import { SHADOW22_GBDT_MODEL } from '../../../dist/src/advisor/shadow22/gbdt-model.js';
import {
  DEFAULT_FAST_MC_GUARDRAIL_POLICY,
  estimateGuardrailFastMcWin,
  evaluateFastMcGuardrail,
} from '../../../dist/src/advisor/shadow22/guardrail.js';
import { SHADOW22_TARGET_UNLOCK_PROFILE } from '../../../dist/src/advisor/shadow22/pool.js';
import {
  assessShopShadow22Dp,
  SHADOW22_DP_DEFAULT_BUDGET_MS,
  SHADOW22_DP_DEFAULT_MARGIN_TAU,
  SHADOW22_DP_DEFAULT_STOCHASTIC_M,
} from '../../../dist/src/advisor/shadow22/search-d1.js';
import { normalizeCanonicalJokerId, resolvePhaseAConfig } from '../../../dist/src/advisor/shadow22/contract.js';
import { adaptLiveState } from '../../live-policy/advice.mjs';
import { extractShopVisitCases } from '../../live-policy/replay-shop.mjs';
import { mapAdvisorShopAction, validateVisibleSwapPreSell } from '../../live-policy/sweep.mjs';
import { computeClusteredMeanStats } from './generate-crn-dataset.mjs';
import { hydrateSimWorldFromSnapshot } from './sim-run.mjs';
import {
  buildMonotoneConstraintArray,
  buildTrainingCrnPairs,
  computeHierarchicalWeights,
  fitGbdt,
  loadAndProjectCrnSplit,
} from './train-gbdt.mjs';

const FOLD_NAMES = ['fold_0', 'fold_1', 'fold_2', 'fold_3', 'fold_4'];
const DATASET_ROOT = resolve(process.cwd(), 'audit/training/runs/crn-dataset-v2');
const TRAIN_CAL_RUNS = resolve(process.cwd(), 'audit/training/runs/tr23-cal-20-a2');
const CASH_SCALING_JOKERS = new Set(['bull', 'bootstraps', 'vagabond']);
const TACTICAL_VOUCHERS = new Set([
  'v_grabber', 'v_nacho_tong', 'v_wasteful', 'v_recyclomancy',
  'v_paint_brush', 'v_palette', 'v_hieroglyph', 'v_petroglyph',
  'v_observatory', 'v_directors_cut', 'v_retcon',
]);
const PHASE_A2 = resolvePhaseAConfig({ arm: 'A2' });
const BOSS_BY_NAME_EN = new Map(BOSS_CATALOG.map(b => [b.nameEn.toLowerCase(), b.id]));
const factVal = f => (f?.status === 'known' ? f.value : undefined);

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function meanOf(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

/** Recompute exact bit-for-bit 5-fold OOF predictions for a Gate-B variant using `gate-b-report.json`'s inner-CV configs. */
export function computeExactM1OofProbs(core, gateBReport, variantKeyOverride = null) {
  const winnerKey = variantKeyOverride ?? gateBReport.winnerVariant ?? 'M1';
  const outerConfigs = gateBReport.experiments[winnerKey].outerConfigs;
  const allFeatIdx = SHADOW22_FEATURE_KEYS.map((_, i) => i);
  const monoArr = buildMonotoneConstraintArray();
  const oofProbs = new Float64Array(core.rows.length);

  for (let fIdx = 0; fIdx < FOLD_NAMES.length; fIdx++) {
    const valFold = FOLD_NAMES[fIdx];
    const cfg = outerConfigs.find(c => c.fold === valFold);
    if (!cfg) throw new Error(`Missing outerConfig for ${valFold}`);
    const trainFoldSet = new Set(FOLD_NAMES.filter(f => f !== valFold));
    const trainPrefixSet = new Set(core.prefixes.filter(p => trainFoldSet.has(p.fold)).map(p => p.prefixIdx));
    const fullTrainWeights = computeHierarchicalWeights(core.prefixes, core.rows, trainPrefixSet);
    const trainRowIndices = core.rows.filter(r => trainPrefixSet.has(r.prefixIdx)).map(r => r.rowIdx);
    const valRowIndices = core.rows.filter(r => r.fold === valFold).map(r => r.rowIdx);
    const crnPairs = (cfg.deltaAuxLambda ?? 0) > 0 ? buildTrainingCrnPairs(core.prefixes, trainPrefixSet) : [];

    const model = fitGbdt({
      rows: core.rows,
      trainRowIndices,
      weights: fullTrainWeights,
      featureIndices: allFeatIdx,
      crnPairs,
      numTrees: cfg.numTrees,
      maxDepth: cfg.maxDepth,
      learningRate: cfg.learningRate,
      lambdaL2: cfg.lambdaL2,
      minChildWeight: cfg.minChildWeight,
      gammaMinGain: 0.02,
      colSubsample: 0.75,
      deltaAuxLambda: cfg.deltaAuxLambda ?? 0,
      monotoneConstraints: monoArr,
      seed: 1000 + fIdx * 97,
    });
    model.temperature = cfg.temperature ?? 1;
    model.shopLogitOffset = cfg.shopOffset ?? 0;
    model.exitLogitOffset = cfg.exitOffset ?? 0;

    for (const ri of valRowIndices) {
      const r = core.rows[ri];
      oofProbs[ri] = predictShadow22ValueFromVector(r.x, r.phase, model).winProb;
    }
  }
  return oofProbs;
}

/** Hydrate CRN JSONL records and attach real Fast-MC tactical survival probabilities (`base` & per-branch). */
function loadCrnRecordsWithFastMc(splitDir, loadedSplit) {
  const rawRecords = [];
  const prefixById = new Map(loadedSplit.prefixes.map(p => [p.prefixId, p]));
  const files = splitDir.endsWith('train_cal')
    ? ['train_cal.jsonl']
    : FOLD_NAMES.map(f => `${f}.jsonl`);
  for (const f of files) {
    const lines = readFileSync(resolve(splitDir, f), 'utf8').split(/\r?\n/u).filter(Boolean);
    for (const line of lines) rawRecords.push(JSON.parse(line));
  }

  const enriched = [];
  for (const rec of rawRecords) {
    const pref = prefixById.get(rec.prefixId);
    if (!pref) throw new Error(`Prefix mismatch: ${rec.prefixId}`);
    const rootState = hydrateSimWorldFromSnapshot({
      visible: rec.rootSnapshot.visible,
      tracker: rec.rootSnapshot.tracker,
      grosMichelExtinct: Boolean(rec.grosMichelExtinct),
    }).state;
    const baseMc = estimateGuardrailFastMcWin(rootState, { samples: 32 });
    const rootJokers = factVal(rootState.observed.jokers) ?? [];
    const hasCashScaler = rootJokers.some(j => CASH_SCALING_JOKERS.has(normalizeCanonicalJokerId(j.catalogId)));

    const branchMc = new Map();
    for (const br of rec.branches) {
      let candWin = baseMc.winProb;
      const isInvariant = br.actionKind === 'hold'
        || (!hasCashScaler && (br.actionKind === 'reroll' || br.actionKind === 'buy_consumable'))
        || (!hasCashScaler && br.actionKind === 'buy_voucher' && !TACTICAL_VOUCHERS.has(String(br.actionId ?? '').split(':')[1] ?? ''));
      if (!isInvariant) {
        if (!br.stochastic && br.postSnapshot) {
          const postSt = hydrateSimWorldFromSnapshot({
            visible: br.postSnapshot.visible,
            tracker: br.postSnapshot.tracker,
            grosMichelExtinct: Boolean(rec.grosMichelExtinct),
          }).state;
          candWin = estimateGuardrailFastMcWin(postSt, { samples: 32 }).winProb;
        } else if (br.stochastic && Array.isArray(br.postRevealStates) && br.postRevealStates.length > 0) {
          const sampleRevs = br.postRevealStates.slice(0, 3);
          let sSum = 0;
          let sCnt = 0;
          for (const rev of sampleRevs) {
            const postSt = hydrateSimWorldFromSnapshot({
              visible: rev.postSnapshot.visible,
              tracker: rev.postSnapshot.tracker,
              grosMichelExtinct: Boolean(rec.grosMichelExtinct),
            }).state;
            const w = estimateGuardrailFastMcWin(postSt, { samples: 32 }).winProb;
            if (w !== null) {
              sSum += w;
              sCnt++;
            }
          }
          candWin = sCnt > 0 ? sSum / sCnt : baseMc.winProb;
        }
      }
      const gEval = evaluateFastMcGuardrail({
        baseFastMcWin: baseMc.winProb,
        candFastMcWin: candWin,
        ante: rec.ante,
        actionKind: br.actionKind,
        policy: DEFAULT_FAST_MC_GUARDRAIL_POLICY,
      });
      // Also capture observed CRN next-blind survival delta if present
      const pi0Br = rec.branches[0];
      const pi0NextBlind = Array.isArray(pi0Br.perWorldSurvivedNextBlind)
        ? meanOf(pi0Br.perWorldSurvivedNextBlind)
        : null;
      const brNextBlind = Array.isArray(br.perWorldSurvivedNextBlind)
        ? meanOf(br.perWorldSurvivedNextBlind)
        : null;
      branchMc.set(br.actionIndex, {
        candFastMcWin: candWin,
        guardrail: gEval,
        obsDeltaNextBlind: pi0NextBlind !== null && brNextBlind !== null ? brNextBlind - pi0NextBlind : null,
      });
    }

    enriched.push({
      rec,
      pref,
      baseFastMcWin: baseMc.winProb,
      branchMc,
    });
  }
  return enriched;
}

/** Evaluate decision curve across `tauListPp` with and without Fast-MC guardrail. */
function evaluateTauCurve(enriched, probs, tauListPp, useGuardrail) {
  const qOfBranch = br => {
    let s = 0;
    for (const ri of br.rowIndices) s += probs[ri];
    return s / br.rowIndices.length;
  };

  const results = {};
  for (const tauPp of tauListPp) {
    const tau = tauPp / 100;
    const gainObs = [];
    const byFoldObs = new Map();
    let switches = 0;
    let swapCandidatesClearingTau = 0;
    let swapBlockedByGuardrail = 0;
    let anyOverrideBlocked = 0;
    let scalerBlockedCount = 0;
    const scalerBlockedWinDeltas = [];
    const scalerBlockedNextBlindDeltas = [];
    let scalerAllowedCount = 0;
    const scalerAllowedWinDeltas = [];
    const scalerAllowedNextBlindDeltas = [];
    const switchByKind = {};
    const blockReasons = {};

    for (const item of enriched) {
      const { pref, branchMc } = item;
      const pi0 = pref.branches[0];
      const qPi0 = qOfBranch(pi0);

      const ranked = pref.branches
        .map(br => ({ br, q: qOfBranch(br), deltaPred: qOfBranch(br) - qPi0 }))
        .sort((a, b) => {
          if (Math.abs(b.q - a.q) > 1e-12) return b.q - a.q;
          return a.br.actionIndex - b.br.actionIndex;
        });

      let chosen = pi0;
      let prefixBlocked = false;

      for (const cand of ranked) {
        if (cand.br.actionIndex === pi0.actionIndex) {
          chosen = pi0;
          break;
        }
        if (cand.deltaPred <= tau) {
          chosen = pi0;
          break;
        }
        const mcInfo = branchMc.get(cand.br.actionIndex);
        const isSwap = cand.br.actionKind === 'swap_joker';
        const isScalerSwap = cand.br.category === 'SLOT_LOCK_SWAP_SCALER';
        if (isSwap) swapCandidatesClearingTau++;

        if (useGuardrail && mcInfo && !mcInfo.guardrail.allowed) {
          prefixBlocked = true;
          if (isSwap) swapBlockedByGuardrail++;
          const rsn = mcInfo.guardrail.blockReason ?? 'unknown';
          blockReasons[rsn] = (blockReasons[rsn] ?? 0) + 1;
          if (isScalerSwap) {
            scalerBlockedCount++;
            scalerBlockedWinDeltas.push(cand.br.winProb - pi0.winProb);
            if (mcInfo.obsDeltaNextBlind !== null) scalerBlockedNextBlindDeltas.push(mcInfo.obsDeltaNextBlind);
          }
          continue;
        }

        if (isScalerSwap) {
          scalerAllowedCount++;
          scalerAllowedWinDeltas.push(cand.br.winProb - pi0.winProb);
          if (mcInfo?.obsDeltaNextBlind !== null && mcInfo?.obsDeltaNextBlind !== undefined) {
            scalerAllowedNextBlindDeltas.push(mcInfo.obsDeltaNextBlind);
          }
        }
        chosen = cand.br;
        break;
      }

      if (prefixBlocked && chosen.actionIndex === pi0.actionIndex) anyOverrideBlocked++;
      if (chosen.actionIndex !== pi0.actionIndex) {
        switches++;
        switchByKind[chosen.actionKind] = (switchByKind[chosen.actionKind] ?? 0) + 1;
      }
      const gain = chosen.winProb - pi0.winProb;
      gainObs.push({ runKey: pref.runKey, value: gain });
      const fList = byFoldObs.get(pref.fold) ?? [];
      fList.push({ runKey: pref.runKey, value: gain });
      byFoldObs.set(pref.fold, fList);
    }

    const stats = computeClusteredMeanStats(gainObs);
    const byFold = {};
    let positiveFolds = 0;
    let nonNegFolds = 0;
    for (const [f, list] of [...byFoldObs.entries()].sort()) {
      const fs = computeClusteredMeanStats(list);
      byFold[f] = { prefixes: fs.n, runs: fs.uniqueRuns, gainPp: fs.meanPp, clusterSePp: fs.clusterSePp };
      if (fs.meanPp > 0) positiveFolds++;
      if (fs.meanPp >= 0) nonNegFolds++;
    }

    results[`tau${tauPp}pp`] = {
      tauPp,
      useGuardrail,
      prefixes: enriched.length,
      switches,
      switchRatePct: Number(((switches / Math.max(1, enriched.length)) * 100).toFixed(1)),
      meanGainPp: stats.meanPp,
      clusterSePp: stats.clusterSePp,
      positiveFolds,
      nonNegFolds,
      totalFolds: byFoldObs.size,
      byFold,
      swapCandidatesClearingTau,
      swapBlockedByGuardrail,
      swapBlockedPct: swapCandidatesClearingTau > 0
        ? Number(((swapBlockedByGuardrail / swapCandidatesClearingTau) * 100).toFixed(1))
        : 0,
      prefixesRevertedToPi0ByGuardrail: anyOverrideBlocked,
      blockReasons,
      switchByKind,
      slotLockSwapScaler: {
        blockedCount: scalerBlockedCount,
        blockedMeanDeltaWinPp: scalerBlockedWinDeltas.length ? Number((meanOf(scalerBlockedWinDeltas) * 100).toFixed(2)) : null,
        blockedMeanDeltaNextBlindPp: scalerBlockedNextBlindDeltas.length ? Number((meanOf(scalerBlockedNextBlindDeltas) * 100).toFixed(2)) : null,
        allowedCount: scalerAllowedCount,
        allowedMeanDeltaWinPp: scalerAllowedWinDeltas.length ? Number((meanOf(scalerAllowedWinDeltas) * 100).toFixed(2)) : null,
        allowedMeanDeltaNextBlindPp: scalerAllowedNextBlindDeltas.length ? Number((meanOf(scalerAllowedNextBlindDeltas) * 100).toFixed(2)) : null,
      },
    };
  }
  return results;
}

/** Verify executability of a `Shadow22DpAssessment` decision against the live BalatroBot executor contract. */
function verifyExecutableDecision(dp, visible, adaptedState, remainingShopSteps) {
  const plan = dp.structuredPlan;
  const action = dp.selectedAction;
  if (action.kind === 'hold') return { ok: true, reason: null };
  if (action.kind === 'reroll') {
    const mapped = mapAdvisorShopAction({ status: 'ready', action: { kind: 'reroll', method: 'reroll', plan } }, visible);
    return mapped ? { ok: true, reason: null } : { ok: false, reason: 'reroll_unexecutable' };
  }
  if (action.kind === 'swap_joker') {
    const sellMatch = /^api-joker-(\d+)$/.exec(plan.sellInstanceId ?? '');
    const buyMatch = /^api-card-(\d+)$/.exec(plan.offerId ?? '');
    if (!sellMatch || !buyMatch) return { ok: false, reason: 'swap_missing_api_id' };
    const pre = validateVisibleSwapPreSell(visible, Number(sellMatch[1]), Number(buyMatch[1]), {
      remainingShopSteps,
      adaptedState,
      sellOfferId: plan.sellInstanceId,
      buyOfferId: plan.offerId,
    });
    return pre.ok ? { ok: true, reason: null } : { ok: false, reason: `swap_illegal:${pre.code}` };
  }
  if (action.kind === 'sell_joker') {
    const m = /^api-joker-(\d+)$/.exec(plan.sellInstanceId ?? '');
    if (!m) return { ok: false, reason: 'sell_missing_api_id' };
    const mapped = mapAdvisorShopAction({ status: 'ready', action: { kind: 'sell_joker', method: 'sell', area: 'joker', id: Number(m[1]), plan } }, visible);
    return mapped ? { ok: true, reason: null } : { ok: false, reason: 'sell_unexecutable' };
  }
  const m = /^api-(card|voucher|pack)-(\d+)$/.exec(plan.offerId ?? '');
  if (!m) return { ok: false, reason: `buy_missing_api_id:${action.kind}` };
  const mappedKind = action.kind === 'open_pack' ? 'pack'
    : (action.kind === 'buy_use_planet' || action.kind === 'buy_use_tarot') ? 'buy_use'
    : action.kind;
  const mapped = mapAdvisorShopAction({
    status: 'ready',
    action: { kind: mappedKind, method: 'buy', area: m[1], id: Number(m[2]), plan },
  }, visible);
  return mapped ? { ok: true, reason: null } : { ok: false, reason: `buy_unexecutable:${action.kind}` };
}

/** Run offline shadow replay of full `assessShopShadow22Dp` on all saved `train_cal` visits (`tr23-cal-20-a2`). */
export function runTrainCalShadowReplay({ marginTau, stochasticSamplesM, budgetMs = SHADOW22_DP_DEFAULT_BUDGET_MS, model = SHADOW22_GBDT_MODEL }) {
  const extracted = extractShopVisitCases(TRAIN_CAL_RUNS);
  const allCases = [...extracted.earlyCases, ...extracted.lateCases]
    .sort((a, b) => a.caseId.localeCompare(b.caseId));

  // Group chronologically by visitId so we simulate realistic visitHistory tracking
  const byVisit = new Map();
  for (const c of allCases) {
    const vid = c.context.visitId ?? c.caseId;
    const list = byVisit.get(vid) ?? [];
    list.push(c);
    byVisit.set(vid, list);
  }

  const totalLatencies = [];
  const pi0Latencies = [];
  const d1OnlyLatencies = [];
  const fastMcLatencies = [];
  const modelEvalLatencies = [];
  const leavesList = [];
  let errors = 0;
  let illegalActions = 0;
  let visitLoops = 0;
  let budgetExhaustedCount = 0;
  let switchedCount = 0;
  let realDisagreementCount = 0;
  let zeroDeltaHoldFallbacks = 0;
  let stencilSellJokerOverrides = 0;
  let guardrailEvaluatedVisits = 0;
  let guardrailBlockedTotal = 0;
  let guardrailRevertedToPi0 = 0;
  const blockReasons = {};
  let domainGuardBlockedTotal = 0;
  const domainGuardReasons = {};
  const forbiddenOverrideCounts = {
    sell_joker: 0,
    v_blank: 0,
    madness: 0,
    v_planet_merchant: 0,
    v_tarot_merchant: 0,
    v_magic_trick: 0,
  };
  const transitionMatrix = {};
  const pi0KindCounts = {};
  const dpKindCounts = {};
  const illegalExamples = [];
  let standardPackOverridesNoHologram = 0;
  let holdToStandardPackNoHologram = 0;

  const blindKinds = ['small', 'big', 'boss'];
  let processed = 0;
  for (const [, visitCases] of byVisit.entries()) {
    visitCases.sort((a, b) => (a.context.visitStepIndex ?? 0) - (b.context.visitStepIndex ?? 0));
    const seenKeys = new Set();
    const soldCats = new Set();
    const boughtCats = new Set();
    let rerolls = 0;

    for (let sIdx = 0; sIdx < visitCases.length; sIdx++) {
      const c = visitCases[sIdx];
      processed++;
      if (processed % 400 === 0) {
        console.log(`    ... ${processed}/${allCases.length} decisions replayed (M=${stochasticSamplesM})`);
      }
      const { visible, tracker } = c;
      const remainingShopSteps = Math.max(1, 10 - (c.context.visitStepIndex ?? sIdx));

      try {
        const adapted = adaptLiveState(visible, tracker, { phaseA: PHASE_A2 });
        const origin = tracker?.lastCleared;
        const nextKind = origin && blindKinds.includes(origin.kind)
          ? blindKinds[(blindKinds.indexOf(origin.kind) + 1) % 3]
          : factVal(adapted.state.observed.nextBlind)?.kind;
        const expectedAnte = origin && Number.isSafeInteger(origin.ante)
          ? origin.ante + Number(origin.kind === 'boss')
          : visible.ante_num;
        const staleBossPanel = Boolean(
          origin?.kind === 'boss'
          && (visible.ante_num !== expectedAnte || !blindKinds.every(k => visible.blinds?.[k]?.status === 'UPCOMING')),
        );
        const bossName = String(visible.blinds?.boss?.name ?? '').trim().toLowerCase();
        const visibleBossId = !staleBossPanel ? BOSS_BY_NAME_EN.get(bossName) : undefined;
        const bossTarget = !staleBossPanel ? visible.blinds?.boss?.score : undefined;
        const nextTarget = !staleBossPanel && nextKind ? visible.blinds?.[nextKind]?.score : undefined;
        const visibleAnte = !staleBossPanel && Number.isSafeInteger(visible.ante_num) ? visible.ante_num : undefined;
        const dp = assessShopShadow22Dp(adapted.state, {
          unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
          marginTau,
          stochasticSamplesM,
          budgetMs,
          model,
          ...(visibleAnte !== undefined ? { visibleAnte } : {}),
          ...(Number.isFinite(nextTarget) && nextTarget > 0 ? { visibleNextBlindTarget: nextTarget } : {}),
          ...(visibleBossId ? { visibleBossId } : {}),
          ...(Number.isFinite(bossTarget) && bossTarget > 0 ? { visibleBossTarget: bossTarget } : {}),
          visitHistory: {
            remainingShopSteps,
            seenStateActionKeys: seenKeys,
            soldJokerCatalogIds: soldCats,
            boughtJokerCatalogIds: boughtCats,
            rerollsInVisit: rerolls,
          },
        });

        totalLatencies.push(dp.timing.totalMs);
        pi0Latencies.push(dp.timing.pi0Ms);
        d1OnlyLatencies.push(dp.timing.d1SearchMs);
        fastMcLatencies.push(dp.timing.fastMcMs);
        modelEvalLatencies.push(dp.timing.modelEvalMs);
        leavesList.push(dp.timing.leavesEvaluated);
        if (dp.timing.budgetExhausted) budgetExhaustedCount++;

        const pi0Kind = dp.candidates.find(x => x.isPi0)?.action.kind ?? dp.pi0Assessment.selectedAction.kind;
        const dpKind = dp.selectedAction.kind;
        pi0KindCounts[pi0Kind] = (pi0KindCounts[pi0Kind] ?? 0) + 1;
        dpKindCounts[dpKind] = (dpKindCounts[dpKind] ?? 0) + 1;

        if (dp.switchedFromPi0) {
          switchedCount++;
          if (dp.deltaValueOverPi0 > 0) {
            realDisagreementCount++;
          } else if (dpKind === 'hold') {
            zeroDeltaHoldFallbacks++;
          }
          const key = `${pi0Kind} -> ${dpKind}`;
          transitionMatrix[key] = (transitionMatrix[key] ?? 0) + 1;
          if (dpKind === 'sell_joker') {
            const ownedKeys = (visible.jokers?.cards ?? []).map(j => normalizeCanonicalJokerId(j.key ?? ''));
            const soldCat = normalizeCanonicalJokerId(dp.structuredPlan.soldCatalogId ?? dp.selectedAction.metadata?.catalogId ?? '');
            if (ownedKeys.includes('stencil') && soldCat && soldCat !== 'stencil') {
              stencilSellJokerOverrides++;
            } else {
              forbiddenOverrideCounts.sell_joker++;
            }
          }
          if (dpKind === 'buy_voucher') {
            const vid = dp.selectedAction.metadata?.catalogId ?? '';
            if (Object.hasOwn(forbiddenOverrideCounts, vid)) forbiddenOverrideCounts[vid]++;
          }
          if (dpKind === 'buy_joker' || dpKind === 'swap_joker') {
            const bCat = normalizeCanonicalJokerId(dp.structuredPlan.boughtCatalogId ?? dp.selectedAction.metadata?.catalogId ?? '');
            if (bCat === 'madness') forbiddenOverrideCounts.madness++;
          }
          if (dpKind === 'open_pack') {
            const pCat = String(dp.structuredPlan.boughtCatalogId ?? dp.selectedAction.metadata?.catalogId ?? '');
            const hasHolo = (visible.jokers?.cards ?? []).some(j => normalizeCanonicalJokerId(j.key ?? '') === 'hologram');
            if (pCat.startsWith('standard-') && !hasHolo) {
              standardPackOverridesNoHologram++;
              if (pi0Kind === 'hold') holdToStandardPackNoHologram++;
            }
          }
        }

        if (dp.guardrail.evaluatedCount > 0) guardrailEvaluatedVisits++;
        guardrailBlockedTotal += dp.guardrail.blockedCandidates.length;
        if (dp.guardrail.blockedByGuardrail) guardrailRevertedToPi0++;
        for (const bc of dp.guardrail.blockedCandidates) {
          blockReasons[bc.blockReason] = (blockReasons[bc.blockReason] ?? 0) + 1;
        }
        domainGuardBlockedTotal += dp.domainGuard.blockedCount;
        for (const [rk, rv] of Object.entries(dp.domainGuard.reasons)) {
          domainGuardReasons[rk] = (domainGuardReasons[rk] ?? 0) + rv;
        }

        const execCheck = verifyExecutableDecision(dp, visible, adapted.state, remainingShopSteps);
        if (!execCheck.ok) {
          illegalActions++;
          if (illegalExamples.length < 10) {
            illegalExamples.push({ caseId: c.caseId, actionId: dp.selectedAction.actionId, reason: execCheck.reason });
          }
        }

        if (dp.selectedAction.kind !== 'hold' && seenKeys.has(dp.visitStateActionKey)) {
          visitLoops++;
        }
        seenKeys.add(dp.visitStateActionKey);
        if (dp.selectedAction.kind === 'reroll') rerolls++;
        if (dp.structuredPlan.soldCatalogId) soldCats.add(normalizeCanonicalJokerId(dp.structuredPlan.soldCatalogId));
        if (dp.structuredPlan.boughtCatalogId) boughtCats.add(normalizeCanonicalJokerId(dp.structuredPlan.boughtCatalogId));
      } catch (err) {
        errors++;
        if (illegalExamples.length < 10) {
          illegalExamples.push({ caseId: c.caseId, error: String(err?.message ?? err) });
        }
      }
    }
  }

  // Strict H1 permutation invariance check on 25 real train_cal shop decisions (including stochastic packs/rerolls!)
  const h1Sample = allCases.slice(0, 25);
  let h1Checked = 0;
  let h1Violations = 0;
  let h1MaxValueDiff = 0;
  for (const c of h1Sample) {
    const visA = structuredClone(c.visible);
    const trA = structuredClone(c.tracker);
    const visB = structuredClone(c.visible);
    const trB = structuredClone(c.tracker);

    trB.runId = 'H1_MUTATED_RUN_999999';
    if (Array.isArray(visB.deckMultiset)) {
      visB.deckMultiset = [...visB.deckMultiset].reverse();
    }
    if (Array.isArray(trB.deckCards)) {
      trB.deckCards = [...trB.deckCards].reverse().map((x, i) => ({ ...x, instanceId: `perm-c-${i}` }));
    }
    if (Array.isArray(visB.shop?.cards)) {
      visB.shop.cards = [...visB.shop.cards].reverse().map((x, i) => ({ ...x, id: 80000 + i }));
    }
    if (Array.isArray(visB.packs?.cards)) {
      visB.packs.cards = [...visB.packs.cards].reverse().map((x, i) => ({ ...x, id: 85000 + i }));
    }
    if (Array.isArray(visB.consumables?.cards)) {
      visB.consumables.cards = [...visB.consumables.cards].reverse().map((x, i) => ({ ...x, id: 88000 + i }));
    }
    const stA = adaptLiveState(visA, trA, { phaseA: PHASE_A2 }).state;
    const stB = adaptLiveState(visB, trB, { phaseA: PHASE_A2 }).state;
    // Also mutate joker instanceIds on stB (keeping physical left-to-right order)
    if (stB.observed.jokers.status === 'known') {
      stB.observed.jokers.value = stB.observed.jokers.value.map((j, i) => ({ ...j, instanceId: `mut-j-${900 + i}` }));
    }

    const dpA = assessShopShadow22Dp(stA, { unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE, marginTau, stochasticSamplesM, budgetMs: 500, model });
    const dpB = assessShopShadow22Dp(stB, { unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE, marginTau, stochasticSamplesM, budgetMs: 500, model });
    h1Checked++;
    const diff = Math.abs(dpA.chosenValue - dpB.chosenValue) + Math.abs(dpA.pi0Value - dpB.pi0Value);
    if (diff > h1MaxValueDiff) h1MaxValueDiff = diff;
    const keyA = dpA.candidates.find(x => x.action.actionId === dpA.selectedAction.actionId)?.canonicalActionKey;
    const keyB = dpB.candidates.find(x => x.action.actionId === dpB.selectedAction.actionId)?.canonicalActionKey;
    if (diff > 0 || keyA !== keyB) {
      h1Violations++;
    }
  }

  const sortNum = arr => [...arr].sort((a, b) => a - b);
  const sTot = sortNum(totalLatencies);
  const sPi0 = sortNum(pi0Latencies);
  const sD1 = sortNum(d1OnlyLatencies);
  const sMc = sortNum(fastMcLatencies);
  const sMod = sortNum(modelEvalLatencies);

  return {
    marginTauPp: Number((marginTau * 100).toFixed(2)),
    stochasticSamplesM,
    budgetMs,
    runsIncluded: extracted.runsIncluded,
    visitsTotal: byVisit.size,
    decisionsTotal: allCases.length,
    errors,
    illegalActions,
    visitLoops,
    budgetExhaustedCount,
    disagreementCount: switchedCount,
    disagreementRatePct: Number(((switchedCount / Math.max(1, allCases.length)) * 100).toFixed(2)),
    realDisagreementCount,
    realDisagreementRatePct: Number(((realDisagreementCount / Math.max(1, allCases.length)) * 100).toFixed(2)),
    zeroDeltaHoldFallbacks,
    stencilSellJokerOverrides,
    guardrail: {
      evaluatedDecisions: guardrailEvaluatedVisits,
      blockedCandidatesTotal: guardrailBlockedTotal,
      revertedToPi0Count: guardrailRevertedToPi0,
      blockReasons,
    },
    domainGuard: {
      blockedCandidatesTotal: domainGuardBlockedTotal,
      reasons: domainGuardReasons,
      forbiddenOverrideCounts,
    },
    latencyMs: {
      total: { p50: percentile(sTot, 50), p95: percentile(sTot, 95), p99: percentile(sTot, 99), max: percentile(sTot, 100), mean: Number(meanOf(totalLatencies).toFixed(2)) },
      pi0: { p50: percentile(sPi0, 50), p95: percentile(sPi0, 95), p99: percentile(sPi0, 99), max: percentile(sPi0, 100) },
      d1Search: { p50: percentile(sD1, 50), p95: percentile(sD1, 95), p99: percentile(sD1, 99), max: percentile(sD1, 100) },
      guardrailFastMc: { p50: percentile(sMc, 50), p95: percentile(sMc, 95), p99: percentile(sMc, 99), max: percentile(sMc, 100) },
      modelM1Eval: { p50: percentile(sMod, 50), p95: percentile(sMod, 95), p99: percentile(sMod, 99), max: percentile(sMod, 100) },
      meanLeavesEvaluated: Number(meanOf(leavesList).toFixed(2)),
    },
    pi0KindCounts,
    dpKindCounts,
    standardPackOverridesNoHologram,
    holdToStandardPackNoHologram,
    transitionMatrix: Object.fromEntries(Object.entries(transitionMatrix).sort((a, b) => b[1] - a[1])),
    h1Invariance: { checked: h1Checked, violations: h1Violations, maxValueDiff: h1MaxValueDiff },
    illegalExamples,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      tau: { type: 'string', default: '' },
      'samples-m': { type: 'string', default: '' },
    },
  });

  const started = performance.now();
  console.log('[Gate C] Loading crn-dataset-v2 and gate-b-report.json...');
  const gateB = JSON.parse(readFileSync(resolve(DATASET_ROOT, 'gate-b-report.json'), 'utf8'));
  const core = loadAndProjectCrnSplit(resolve(DATASET_ROOT, 'train_core'));
  const cal = loadAndProjectCrnSplit(resolve(DATASET_ROOT, 'train_cal'));

  console.log('[Gate C] Recomputing exact 5-fold OOF M1 probabilities + train_cal M1 probabilities...');
  const oofProbs = computeExactM1OofProbs(core, gateB);
  const calProbs = new Float64Array(cal.rows.length);
  for (const r of cal.rows) {
    calProbs[r.rowIdx] = predictShadow22Value(r.publicState, SHADOW22_GBDT_MODEL).winProb;
  }

  console.log('[Gate C] Evaluating real Fast-MC guardrail on 592 train_core + 100 train_cal prefixes...');
  const coreEnriched = loadCrnRecordsWithFastMc(resolve(DATASET_ROOT, 'train_core'), core);
  const calEnriched = loadCrnRecordsWithFastMc(resolve(DATASET_ROOT, 'train_cal'), cal);

  const tauList = [0, 2, 3, 4, 5, 6];
  const oofNoGuard = evaluateTauCurve(coreEnriched, oofProbs, tauList, false);
  const oofWithGuard = evaluateTauCurve(coreEnriched, oofProbs, tauList, true);
  const calNoGuard = evaluateTauCurve(calEnriched, calProbs, tauList, false);
  const calWithGuard = evaluateTauCurve(calEnriched, calProbs, tauList, true);

  // Verify exact OOF parity with Gate B winner at tau=3pp without guardrail (avoids 1-ULP 1e-16 float64 ties at tau=0)
  const winnerKey = gateB.winnerVariant ?? 'M1';
  const oofDiff = Math.abs(oofNoGuard.tau3pp.meanGainPp - gateB.experiments[winnerKey].oof.decisionPolicy.tau3pp.meanGainPp);
  console.log(`[Gate C] OOF ${winnerKey} parity check vs Gate B (tau=3pp): diff = ${oofDiff.toFixed(4)} pp (expected 0.0000)`);

  console.log('\n=== CURVA τ + GUARDRAIL FAST-MC — OOF train_core (592 prefijos / 90 runs) ===');
  for (const t of tauList) {
    const ng = oofNoGuard[`tau${t}pp`];
    const wg = oofWithGuard[`tau${t}pp`];
    const fStr = Object.entries(wg.byFold).map(([k, v]) => `${k.slice(-1)}:${v.gainPp >= 0 ? '+' : ''}${v.gainPp}`).join(' ');
    console.log(
      `tau=${t}pp | NO-GRD: ${ng.meanGainPp >= 0 ? '+' : ''}${ng.meanGainPp}±${ng.clusterSePp} (sw ${ng.switchRatePct}%)`
      + ` | +FAST-MC: ${wg.meanGainPp >= 0 ? '+' : ''}${wg.meanGainPp}±${wg.clusterSePp} (sw ${wg.switchRatePct}%, folds+ ${wg.positiveFolds}/5 [${fStr}], swapsBlk ${wg.swapBlockedByGuardrail}/${wg.swapCandidatesClearingTau}=${wg.swapBlockedPct}%)`,
    );
    const sc = wg.slotLockSwapScaler;
    console.log(
      `   SLOT_LOCK_SWAP_SCALER -> blocked=${sc.blockedCount} (dWin=${sc.blockedMeanDeltaWinPp}pp, dNextBlind=${sc.blockedMeanDeltaNextBlindPp}pp) | allowed=${sc.allowedCount} (dWin=${sc.allowedMeanDeltaWinPp}pp, dNextBlind=${sc.allowedMeanDeltaNextBlindPp}pp)`,
    );
  }

  console.log('\n=== CURVA τ + GUARDRAIL FAST-MC — train_cal VIRGEN (100 prefijos / 18 runs, K=8) ===');
  for (const t of tauList) {
    const ng = calNoGuard[`tau${t}pp`];
    const wg = calWithGuard[`tau${t}pp`];
    const sc = wg.slotLockSwapScaler;
    console.log(
      `tau=${t}pp | NO-GRD: ${ng.meanGainPp >= 0 ? '+' : ''}${ng.meanGainPp}±${ng.clusterSePp} (sw ${ng.switchRatePct}%)`
      + ` | +FAST-MC: ${wg.meanGainPp >= 0 ? '+' : ''}${wg.meanGainPp}±${wg.clusterSePp} (sw ${wg.switchRatePct}%, swapsBlk ${wg.swapBlockedByGuardrail}/${wg.swapCandidatesClearingTau}=${wg.swapBlockedPct}%)`
      + ` | SCALER blk=${sc.blockedCount}(dWin=${sc.blockedMeanDeltaWinPp},dNB=${sc.blockedMeanDeltaNextBlindPp}) allow=${sc.allowedCount}(dWin=${sc.allowedMeanDeltaWinPp},dNB=${sc.allowedMeanDeltaNextBlindPp})`,
    );
  }

  // Report OOF argmax separately; default replay to locked `SHADOW22_DP_DEFAULT_MARGIN_TAU` (`4 pp`) unless CLI overrides
  const oofSorted = [2, 3, 4, 5, 6]
    .map(t => oofWithGuard[`tau${t}pp`])
    .sort((a, b) =>
      (b.positiveFolds - a.positiveFolds)
      || (b.meanGainPp - a.meanGainPp)
      || (a.clusterSePp - b.clusterSePp),
    );
  const oofBestRawTauPp = oofSorted[0].tauPp;
  const selectedTau = values.tau ? Number(values.tau) : SHADOW22_DP_DEFAULT_MARGIN_TAU;

  const samplesMList = values['samples-m'] ? [Number(values['samples-m'])] : [4, 6];
  const replays = {};
  for (const m of samplesMList) {
    console.log(`\n[Gate C] Running offline shadow replay on saved train_cal traces (τ=${(selectedTau * 100).toFixed(0)}pp, M=${m})...`);
    const rep = runTrainCalShadowReplay({ marginTau: selectedTau, stochasticSamplesM: m });
    replays[`M${m}`] = rep;
    console.log(
      `  M=${m}: ${rep.decisionsTotal} decisions (${rep.visitsTotal} visits, ${rep.runsIncluded} runs) | err=${rep.errors} illegal=${rep.illegalActions} loops=${rep.visitLoops} budgetExh=${rep.budgetExhaustedCount}`,
    );
    console.log(
      `  Latency total P50=${rep.latencyMs.total.p50} / P95=${rep.latencyMs.total.p95} / P99=${rep.latencyMs.total.p99} / Max=${rep.latencyMs.total.max} ms`
      + ` (pi0 P95=${rep.latencyMs.pi0.p95}, d1 P95=${rep.latencyMs.d1Search.p95}, fastMC P95=${rep.latencyMs.guardrailFastMc.p95}, M1 P95=${rep.latencyMs.modelM1Eval.p95}, leaves=${rep.latencyMs.meanLeavesEvaluated})`,
    );
    console.log(
      `  Disagreement vs A2: ${rep.disagreementCount}/${rep.decisionsTotal} (${rep.disagreementRatePct}%, real ΔQ>0: ${rep.realDisagreementCount}/${rep.decisionsTotal} = ${rep.realDisagreementRatePct}%, zeroHoldFallback=${rep.zeroDeltaHoldFallbacks}) | StdPack(noHolo)=${rep.standardPackOverridesNoHologram} (hold->std=${rep.holdToStandardPackNoHologram}) | StencilSell=${rep.stencilSellJokerOverrides} | Guardrail evals=${rep.guardrail.evaluatedDecisions}, blockedCands=${rep.guardrail.blockedCandidatesTotal}, reverted=${rep.guardrail.revertedToPi0Count} | DomainGuard blocked=${rep.domainGuard.blockedCandidatesTotal} ${JSON.stringify(rep.domainGuard.reasons)} | Forbidden=${JSON.stringify(rep.domainGuard.forbiddenOverrideCounts)} | H1=${rep.h1Invariance.violations}/${rep.h1Invariance.checked} (maxDiff=${rep.h1Invariance.maxValueDiff})`,
    );
    console.log('  Top transitions:', rep.transitionMatrix);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    selectedTau: selectedTau,
    oofBestRawTauPp,
    oofM1ParityDiffPp: Number(oofDiff.toFixed(4)),
    elapsedSec: Number(((performance.now() - started) / 1000).toFixed(2)),
    calibration: {
      oofNoGuardrail: oofNoGuard,
      oofWithGuardrail: oofWithGuard,
      calNoGuardrail: calNoGuard,
      calWithGuardrail: calWithGuard,
    },
    trainCalShadowReplay: replays,
  };

  const outPath = resolve(DATASET_ROOT, 'gate-c-report.json');
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\n[Gate C] Full report written to ${outPath} in ${report.elapsedSec}s.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

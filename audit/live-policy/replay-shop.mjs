/** Offline H1-legal Shop Advisor benchmark (Fase A: full visits + legacy 198 exits + calibration).
 *
 * Supports:
 * - Full-visit extraction across BOTH wins and defeats (`extractShopVisitCases`), linking
 *   `shop_advice`, `intent`, and `applied` by visit while keeping blocked retries and auto
 *   consumable uses separate.
 * - Distinct evaluation banks:
 *   - Early bank (A1-A3)
 *   - Late bank (A4-A8)
 *   - Historical 198 late defeat exits (`extractShopExitCases`, backward compatible)
 *   - Fatal exits subset
 * - Strict separation between recommended, executable/dispatched, and confirmed actions
 *   (standalone `sell_joker` is NEVER counted as a completed swap or strategic upgrade).
 * - Factual calibration (Brier score, log-loss, ECE) computed strictly on shop exits whose
 *   upcoming blind was actually played without intervening shop decisions (never on counterfactuals). */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { adaptLiveState, createLiveAdvisor, visibleState } from './advice.mjs';
import { mapAdvisorShopAction, validateVisibleSwapPreSell } from './sweep.mjs';
import { resolvePhaseAConfig } from '../../dist/src/advisor/shadow22/contract.js';
import {
  inspectRunJournal,
  reconcileRunOutcome,
  XMULT_JOKERS,
} from '../competition/compare-policies.mjs';

const BLIND_KINDS = ['small', 'big', 'boss'];
const SEED_PATTERN = /\b(?:VL5A|DV2A|EX1A|TR22)[A-Z0-9]{4}\b/u;
const TOUGH_BOSSES = new Set([
  'The Wall', 'The Ox', 'The Psychic', 'The Eye', 'The Water',
  'Crimson Heart', 'Amber Acorn', 'Verdant Leaf', 'Violet Vessel',
]);
const ALLOWED_TRACKER_KEYS = [
  'revision', 'lastCleared', 'activeBlind', 'knownDeckUnmodified', 'deckCards',
  'deckTrackingMode', 'deckSeq', 'skips', 'pendingTags', 'handsPlayed',
  'unusedDiscards', 'tarotsUsed', 'planetsUsed', 'jokerCounters',
];

function percentileNearest(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function collectRunDirs(rootDir) {
  const out = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'sweep-summary.json') out.push(dir);
    }
  };
  walk(resolve(rootDir));
  out.sort();
  return out;
}

/** Verify strictly that an advisor-bound `{ visible, tracker }` payload has zero H1 or seed leaks. */
export function assertNoH1OrSeedLeak(payload, forbiddenSeed = null) {
  if (!payload || payload.visible?.state !== 'SHOP') {
    throw new Error('H1 violation: replay-shop case must have visible.state === "SHOP".');
  }
  const serialized = JSON.stringify(payload);
  if (forbiddenSeed && serialized.includes(String(forbiddenSeed))) {
    throw new Error('Seed leak: raw seed appeared inside sanitized replay-shop advisor input.');
  }
  if (SEED_PATTERN.test(serialized)) {
    throw new Error('Seed leak: split seed identifier matched inside sanitized replay-shop advisor input.');
  }
  for (const forbiddenKey of ['"sort_id"', '"scoreDelta"', '"finalAnte"', '"rawSeed"', '"outcome"', '"factualBlindOutcome"']) {
    if (serialized.includes(forbiddenKey)) {
      throw new Error(`H1 leak: forbidden key ${forbiddenKey} found inside sanitized replay-shop advisor input.`);
    }
  }
  return true;
}

/** Build a strictly H1-legal, pseudonymized shop decision case from a raw journal intent row. */
export function sanitizeShopExitCase(intentRow, {
  caseId,
  isFatalBlindExit = false,
  rawSeed = null,
  runKey = null,
  runOutcome = null,
  visitId = null,
  visitStepIndex = 0,
  isVisitEntry = false,
  isVisitExit = true,
  factualBlindOutcome = null,
  historical = null,
} = {}) {
  const cleanVisible = visibleState(intentRow.visible);
  const rawTracker = intentRow.tracker ?? {};
  const cleanTracker = { runId: caseId };
  for (const key of ALLOWED_TRACKER_KEYS) {
    if (rawTracker[key] !== undefined) cleanTracker[key] = structuredClone(rawTracker[key]);
  }
  const advisorInput = { visible: cleanVisible, tracker: cleanTracker };
  assertNoH1OrSeedLeak(advisorInput, rawSeed);

  const origin = cleanTracker.lastCleared;
  let nextAnte = Number(cleanVisible.ante_num ?? 0);
  let nextBlindKind = 'small';
  if (origin && BLIND_KINDS.includes(origin.kind) && Number.isSafeInteger(origin.ante)) {
    nextBlindKind = BLIND_KINDS[(BLIND_KINDS.indexOf(origin.kind) + 1) % 3];
    nextAnte = origin.ante + Number(origin.kind === 'boss');
  }

  const jokers = (cleanVisible.jokers?.cards ?? []).map(j => ({
    id: j.id,
    key: j.key,
    sell: Number(j.cost?.sell ?? 0),
  }));
  const jokerKeys = jokers.map(j => j.key);
  const jokerLimit = Number(cleanVisible.jokers?.limit ?? 5);
  const xMultCount = jokerKeys.filter(k => XMULT_JOKERS.has(k)).length;
  const money = Number(cleanVisible.money ?? 0);
  const maxSell = jokers.reduce((m, j) => Math.max(m, j.sell), 0);

  const shopCards = cleanVisible.shop?.cards ?? [];
  const shopXMultOffers = shopCards
    .filter(c => XMULT_JOKERS.has(c.key))
    .map(c => ({
      id: c.id,
      key: c.key,
      buy: Number(c.cost?.buy ?? 0),
      affordableNow: Number(c.cost?.buy ?? 0) <= money,
      affordableWithSell: Number(c.cost?.buy ?? 0) <= money + maxSell,
    }));

  const upcomingBoss = cleanVisible.blinds?.boss?.name ?? null;
  const context = {
    caseId,
    ...(runKey ? { runKey } : {}),
    ...(runOutcome ? { runOutcome } : {}),
    ...(visitId ? { visitId } : {}),
    visitStepIndex,
    isVisitEntry: Boolean(isVisitEntry),
    isVisitExit: Boolean(isVisitExit),
    ante: nextAnte,
    shopAnte: Number(cleanVisible.ante_num ?? 0),
    round: Number(cleanVisible.round_num ?? 0),
    nextBlindKind,
    upcomingBoss,
    isFatalBlindExit: Boolean(isFatalBlindExit),
    money,
    rerollCost: Number(cleanVisible.round?.reroll_cost ?? 5),
    jokerCount: jokerKeys.length,
    jokerLimit,
    jokerKeys,
    xMultCount,
    isSlotLock55: jokerKeys.length >= jokerLimit && xMultCount <= 1,
    shopXMultOffers,
    hasXMultInShop: shopXMultOffers.length > 0,
    hasAffordableXMultInShop: shopXMultOffers.some(o => o.affordableNow || o.affordableWithSell),
    hasDeadCash30: money >= 30,
    isPreBoss: nextBlindKind === 'boss',
    isToughBoss: Boolean(upcomingBoss && TOUGH_BOSSES.has(upcomingBoss)),
    packCount: (cleanVisible.packs?.cards ?? []).length,
    voucherCount: (cleanVisible.vouchers?.cards ?? []).length,
    factualBlindOutcome,
    ...(historical ? { historical } : {}),
  };

  return {
    caseId,
    context,
    visible: cleanVisible,
    tracker: cleanTracker,
  };
}

/** Determine factual binary outcome (1 = cleared, 0 = died, null = skipped/uncomparable)
 * of the upcoming blind immediately following a shop exit `next_round` intent at `exitRowIdx`.
 * Strictly factual ex-post evaluation metadata; never exposed inside `{ visible, tracker }`. */
function inferFactualBlindOutcomeAfterExit(rows, exitRowIdx) {
  let sawSelect = false;
  let playedBlind = false;
  for (let i = exitRowIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.type === 'intent' && r.visible?.state === 'BLIND_SELECT') {
      if (r.decision?.method === 'skip') return null; // Skipped blind: not comparable to playing it.
      if (r.decision?.method === 'select') sawSelect = true;
    }
    if (r.type === 'applied') {
      const st = r.visible?.state;
      if (st === 'SELECTING_HAND') playedBlind = true;
      if (sawSelect && st === 'ROUND_EVAL') return 1;
      if (sawSelect && st === 'GAME_OVER') return 0;
      if (playedBlind && st === 'SHOP') return 1;
    }
  }
  return null;
}

/** Extract all H1-legal Ante 4-8 shop-exit states from genuine Ante 4-8 defeats in `runDir`
 * (historical 198-exit bank preserved for backwards compatibility). */
export function extractShopExitCases(runDir, options = {}) {
  const minAnte = options.minAnte ?? 4;
  const onlyFatalExit = Boolean(options.onlyFatalExit);
  const dirs = collectRunDirs(runDir);
  const cases = [];
  let defeatsIncluded = 0;
  let seq = 0;

  for (let dIdx = 0; dIdx < dirs.length; dIdx++) {
    const dir = dirs[dIdx];
    const summary = JSON.parse(readFileSync(join(dir, 'sweep-summary.json'), 'utf8'));
    const info = inspectRunJournal(dir);
    const reconciled = reconcileRunOutcome(summary, info);
    if (reconciled.outcome !== 'lost' || Number(reconciled.finalAnte ?? 0) < minAnte) continue;

    const journalPath = join(dir, 'journal.jsonl');
    if (!existsSync(journalPath)) continue;
    const rows = readFileSync(journalPath, 'utf8')
      .split(/\r?\n/u)
      .filter(Boolean)
      .map(line => JSON.parse(line));

    const exitIndices = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.type === 'intent' && r.origin === 'sweep_policy' && r.visible?.state === 'SHOP' && r.decision?.method === 'next_round') {
        exitIndices.push(i);
      }
    }
    if (!exitIndices.length) continue;

    defeatsIncluded++;
    const lastIdx = exitIndices[exitIndices.length - 1];
    const selectedIndices = onlyFatalExit
      ? [lastIdx]
      : exitIndices.filter(i => Number(rows[i].visible?.ante_num ?? 0) >= minAnte);

    const runKey = `defeat-${String(defeatsIncluded).padStart(2, '0')}`;
    for (const rowIdx of selectedIndices) {
      const row = rows[rowIdx];
      seq++;
      const caseId = `shop-a${minAnte}8-${String(seq).padStart(3, '0')}`;
      cases.push(sanitizeShopExitCase(row, {
        caseId,
        runKey,
        runOutcome: 'lost',
        isVisitExit: true,
        isFatalBlindExit: rowIdx === lastIdx,
        rawSeed: summary.seed,
        factualBlindOutcome: inferFactualBlindOutcomeAfterExit(rows, rowIdx),
      }));
    }
  }

  return {
    sourceDir: resolve(runDir),
    bankMode: 'legacy-198',
    minAnte,
    onlyFatalExit,
    defeatsIncluded,
    totalCases: cases.length,
    fatalExitCases: cases.filter(c => c.context.isFatalBlindExit).length,
    cases,
  };
}

/** Extract full-visit shop decisions (entries, intermediates, and exits across BOTH wins and defeats),
 * linking `shop_advice`, `intent`, and `applied` by visit while keeping blocked retries and auto
 * consumable uses cleanly separated. Returns early (A1-A3) and late (A4-A8) banks separately. */
export function extractShopVisitCases(runDir, options = {}) {
  const dirs = collectRunDirs(runDir);
  const earlyCases = [];
  const lateCases = [];
  let runsIncluded = 0;
  let winsIncluded = 0;
  let defeatsIncluded = 0;
  let visitsTotal = 0;
  let earlyVisits = 0;
  let lateVisits = 0;
  let seq = 0;

  for (const dir of dirs) {
    const summary = JSON.parse(readFileSync(join(dir, 'sweep-summary.json'), 'utf8'));
    const info = inspectRunJournal(dir);
    const reconciled = reconcileRunOutcome(summary, info);
    if (reconciled.outcome !== 'won' && reconciled.outcome !== 'lost') continue;

    const journalPath = join(dir, 'journal.jsonl');
    if (!existsSync(journalPath)) continue;
    const rows = readFileSync(journalPath, 'utf8')
      .split(/\r?\n/u)
      .filter(Boolean)
      .map(line => JSON.parse(line));

    runsIncluded++;
    if (reconciled.outcome === 'won') winsIncluded++;
    else defeatsIncluded++;
    const runKey = `run-${String(runsIncluded).padStart(2, '0')}`;

    const appliedById = new Map();
    const adviceById = new Map();
    const blockedById = new Map();
    for (const r of rows) {
      if (r.type === 'applied' && Number.isSafeInteger(r.id)) appliedById.set(r.id, r);
      if (r.type === 'shop_advice' && Number.isSafeInteger(r.id)) {
        if (r.blockedBy) {
          const list = blockedById.get(r.id) ?? [];
          list.push(r.blockedBy);
          blockedById.set(r.id, list);
        } else {
          adviceById.set(r.id, r);
        }
      }
    }

    // Identify last next_round in SHOP for defeat runs (marks fatal blind exit).
    let lastShopExitIdx = -1;
    if (reconciled.outcome === 'lost') {
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (r.type === 'intent' && r.origin === 'sweep_policy' && r.visible?.state === 'SHOP' && r.decision?.method === 'next_round') {
          lastShopExitIdx = i;
          break;
        }
      }
    }

    // Group shop decisions by visit (a visit starts when entering SHOP from non-SHOP/non-pack and ends on next_round).
    let inVisit = false;
    let currentVisitId = null;
    let visitStepIdx = 0;
    let visitStartAnte = 0;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.type !== 'intent') continue;

      if (r.visible?.state !== 'SHOP') {
        if (r.visible?.state === 'BLIND_SELECT' || r.visible?.state === 'SELECTING_HAND') {
          inVisit = false;
          currentVisitId = null;
          visitStepIdx = 0;
        }
        continue;
      }

      // Skip automatic non-advisor shop operations (pre-blind joker reorder, auto consumable use, follow-up buy_use 'use', swap step 2 'swap_buy').
      if (r.origin !== 'sweep_policy' && r.origin !== 'swap_sell') continue;
      if (r.origin === 'sweep_policy' && r.decision?.method === 'use') continue;

      if (!inVisit) {
        inVisit = true;
        visitsTotal++;
        visitStepIdx = 0;
        visitStartAnte = Number(r.visible?.ante_num ?? 0);
        if (visitStartAnte <= 3) earlyVisits++;
        else lateVisits++;
        currentVisitId = `${runKey}-v${String(visitsTotal).padStart(3, '0')}`;
      }

      const isExit = r.decision?.method === 'next_round';
      // Match shop_advice either at exact id or at id-1 when pre-blind joker_order ran right before next_round.
      const matchedAdvice = adviceById.get(r.id) ?? (isExit ? adviceById.get(r.id - 1) : null);
      const blockedReasons = blockedById.get(r.id) ?? (isExit ? (blockedById.get(r.id - 1) ?? []) : []);
      const confirmedApplied = appliedById.has(r.id);

      const shopAnte = Number(r.visible?.ante_num ?? 0);
      seq++;
      const bucketTag = shopAnte <= 3 ? 'a13' : 'a48';
      const caseId = `visit-${bucketTag}-${String(seq).padStart(4, '0')}`;
      const factualBlindOutcome = isExit ? inferFactualBlindOutcomeAfterExit(rows, i) : null;

      const entry = sanitizeShopExitCase(r, {
        caseId,
        runKey,
        runOutcome: reconciled.outcome,
        visitId: currentVisitId,
        visitStepIndex: visitStepIdx,
        isVisitEntry: visitStepIdx === 0,
        isVisitExit: isExit,
        isFatalBlindExit: i === lastShopExitIdx,
        rawSeed: summary.seed,
        factualBlindOutcome,
        historical: {
          advisedActionKind: matchedAdvice?.action?.kind ?? null,
          dispatchedMethod: r.decision?.method ?? null,
          confirmedInApplied: confirmedApplied,
          blockedRetries: blockedReasons,
          origin: r.origin,
        },
      });

      if (shopAnte <= 3) earlyCases.push(entry);
      else lateCases.push(entry);
      visitStepIdx++;

      if (isExit) {
        inVisit = false;
        currentVisitId = null;
      }
    }
  }

  return {
    sourceDir: resolve(runDir),
    bankMode: 'full-visits',
    runsIncluded,
    winsIncluded,
    defeatsIncluded,
    visitsTotal,
    earlyVisits,
    lateVisits,
    earlyCases,
    lateCases,
    allCases: [...earlyCases, ...lateCases],
  };
}

/** Deterministically sample up to `count` cases evenly stratified across runs for fast smoke banks. */
export function selectBalancedSmokeCases(cases, count = 48) {
  if (cases.length <= count) return [...cases];
  const byRun = new Map();
  for (const c of cases) {
    const rk = c.context?.runKey ?? 'default';
    const arr = byRun.get(rk) ?? [];
    arr.push(c);
    byRun.set(rk, arr);
  }
  const runKeys = [...byRun.keys()].sort();
  const out = [];
  let cursor = 0;
  while (out.length < count) {
    let added = false;
    for (const rk of runKeys) {
      if (out.length >= count) break;
      const arr = byRun.get(rk);
      if (cursor < arr.length) {
        out.push(arr[cursor]);
        added = true;
      }
    }
    if (!added) break;
    cursor++;
  }
  return out;
}

function classifyAdviceBehavior(entry, res, phaseA) {
  const ctx = entry.context;
  const action = res.action ?? {};
  const kind = action.kind ?? res.status ?? 'unknown';
  const recommendedKind = res.advice?.shadow?.selectedActionKind ?? kind;
  const title = res.advice?.shop?.title ?? '';
  const isHold = kind === 'hold';

  // Strict distinction between recommended, executable, standalone sell, and verified swap.
  let adaptedState = null;
  try { adaptedState = adaptLiveState(entry.visible, entry.tracker, { phaseA }).state; } catch { /* ignore */ }
  const mapped = mapAdvisorShopAction(res, entry.visible, { remainingShopSteps: 10, adaptedState });
  const isExecutable = Boolean(mapped);

  const swapRecommended = recommendedKind === 'swap_joker' || kind === 'swap_joker';
  const swapExecutable = Boolean(swapRecommended && mapped?.method === 'swap');
  const swapDowngradedToSell = Boolean(swapRecommended && kind === 'sell_joker' && mapped?.method === 'sell');
  const swapCompletedVerified = Boolean(
    swapExecutable
    && validateVisibleSwapPreSell(entry.visible, action.sell.id, action.buy.id, {
      remainingShopSteps: 10,
      adaptedState,
      sellOfferId: action.sell.offerId,
      buyOfferId: action.buy.offerId,
    }).ok,
  );
  const isStandaloneSell = !swapRecommended && (recommendedKind === 'sell_joker' || kind === 'sell_joker');

  // Strict structured ID check for xMult acquisition (NEVER substring-matching Spanish titles!).
  const xMultIds = new Set(ctx.shopXMultOffers.map(o => o.id));
  const buysXMultDirect = kind === 'buy_joker' && isExecutable && xMultIds.has(action.id);
  const buysXMultSwap = swapCompletedVerified && xMultIds.has(action.buy?.id);
  const buysXMult = buysXMultDirect || buysXMultSwap;

  // Standalone sell_joker is NEVER counted as spending cash, breaking slot-lock, or boss prep upgrade!
  const spendsCash = !isHold && isExecutable && !isStandaloneSell && !swapDowngradedToSell && (
    kind === 'reroll'
    || kind === 'pack'
    || kind.startsWith('buy')
    || swapCompletedVerified
  );
  const breaksSlotLock = Boolean(ctx.isSlotLock55 && swapCompletedVerified);
  const preparesBoss = Boolean(ctx.isPreBoss && !isHold && isExecutable && !isStandaloneSell && !swapDowngradedToSell);

  const baseWinRate = res.advice?.shadow?.selectiveSim?.baseWinRate ?? null;
  const regime = res.advice?.shadow?.regime ?? null;
  const recovery = res.input?.counterRecovery ?? null;
  const recoveredCounters = Array.isArray(recovery?.recovered) ? recovery.recovered : [];

  return {
    caseId: entry.caseId,
    runKey: ctx.runKey ?? null,
    runOutcome: ctx.runOutcome ?? null,
    visitId: ctx.visitId ?? null,
    visitStepIndex: ctx.visitStepIndex ?? 0,
    isVisitEntry: Boolean(ctx.isVisitEntry),
    isVisitExit: ctx.isVisitExit !== false,
    ante: ctx.ante,
    shopAnte: ctx.shopAnte ?? ctx.ante,
    nextBlindKind: ctx.nextBlindKind,
    upcomingBoss: ctx.upcomingBoss,
    isFatalBlindExit: Boolean(ctx.isFatalBlindExit),
    factualBlindOutcome: ctx.factualBlindOutcome ?? null,
    money: ctx.money,
    isSlotLock55: ctx.isSlotLock55,
    hasXMultInShop: ctx.hasXMultInShop,
    hasAffordableXMultInShop: ctx.hasAffordableXMultInShop,
    shopXMultKeys: ctx.shopXMultOffers.map(o => o.key),
    hasDeadCash30: ctx.hasDeadCash30,
    isPreBoss: ctx.isPreBoss,
    isToughBoss: ctx.isToughBoss,
    status: res.status,
    policy: res.policy,
    phaseA: res.phaseA ?? phaseA,
    recommendedKind,
    actionKind: kind,
    executable: isExecutable,
    mappedMethod: mapped?.method ?? null,
    title,
    reason: res.advice?.shop?.reason ?? '',
    deckKnown: Boolean(res.input?.deckKnown),
    baseWinRate,
    regime,
    elapsedMs: Number((res.elapsedMs ?? 0).toFixed(2)),
    isHold,
    isStandaloneSell,
    swapRecommended,
    swapExecutable,
    swapDowngradedToSell,
    swapCompletedVerified,
    breaksSlotLock,
    actsInSlotLock: Boolean(ctx.isSlotLock55 && !isHold && isExecutable && !isStandaloneSell),
    buysXMult,
    spendsDeadCash: Boolean(ctx.hasDeadCash30 && spendsCash),
    preparesBoss,
    urgentPreBoss: Boolean(ctx.isPreBoss && Number.isFinite(baseWinRate) && baseWinRate < 0.65),
    preparesUrgentBoss: Boolean(ctx.isPreBoss && Number.isFinite(baseWinRate) && baseWinRate < 0.65 && preparesBoss),
    recoveredCounters: recoveredCounters.map(c => `${c.catalogId}.${c.counterKey}`),
    counterConflicts: recovery?.conflicts?.length ?? 0,
    counterRejected: recovery?.rejected?.length ?? 0,
    historical: ctx.historical ?? null,
  };
}

function computeCalibration(rows) {
  // Strictly evaluate ONLY factual exits where the upcoming blind was actually played without intervening shop changes.
  const comparable = rows.filter(
    r => r.isVisitExit && (r.factualBlindOutcome === 0 || r.factualBlindOutcome === 1) && Number.isFinite(r.baseWinRate),
  );
  if (!comparable.length) {
    return { comparableCount: 0, factualClearRate: null, meanPredWinProb: null, brierScore: null, logLoss: null, ece: null, bins: [] };
  }
  const n = comparable.length;
  let brierSum = 0;
  let logLossSum = 0;
  let predSum = 0;
  let ySum = 0;
  const binSpecs = [
    { label: '[0.00, 0.20)', lo: 0, hi: 0.2 },
    { label: '[0.20, 0.40)', lo: 0.2, hi: 0.4 },
    { label: '[0.40, 0.65)', lo: 0.4, hi: 0.65 },
    { label: '[0.65, 0.85)', lo: 0.65, hi: 0.85 },
    { label: '[0.85, 1.00]', lo: 0.85, hi: 1.0001 },
  ];
  const bins = binSpecs.map(b => ({ label: b.label, count: 0, predSum: 0, ySum: 0 }));

  for (const r of comparable) {
    const p = Math.max(0, Math.min(1, Number(r.baseWinRate)));
    const y = r.factualBlindOutcome;
    const pClip = Math.max(1e-4, Math.min(1 - 1e-4, p));
    brierSum += (p - y) ** 2;
    logLossSum += -(y * Math.log(pClip) + (1 - y) * Math.log(1 - pClip));
    predSum += p;
    ySum += y;
    const binIdx = binSpecs.findIndex(b => p >= b.lo && p < b.hi);
    if (binIdx >= 0) {
      bins[binIdx].count++;
      bins[binIdx].predSum += p;
      bins[binIdx].ySum += y;
    }
  }

  let ece = 0;
  const formattedBins = bins.map(b => {
    const avgPred = b.count ? b.predSum / b.count : null;
    const avgObs = b.count ? b.ySum / b.count : null;
    if (b.count) ece += (b.count / n) * Math.abs(avgPred - avgObs);
    return {
      label: b.label,
      count: b.count,
      meanPred: avgPred !== null ? Number(avgPred.toFixed(4)) : null,
      obsRate: avgObs !== null ? Number(avgObs.toFixed(4)) : null,
    };
  });

  return {
    comparableCount: n,
    factualClearRate: Number((ySum / n).toFixed(4)),
    meanPredWinProb: Number((predSum / n).toFixed(4)),
    brierScore: Number((brierSum / n).toFixed(5)),
    logLoss: Number((logLossSum / n).toFixed(5)),
    ece: Number(ece.toFixed(5)),
    bins: formattedBins,
  };
}

function aggregateRows(rows) {
  const n = rows.length;
  const actionCounts = {};
  const recommendedCounts = {};
  const executableCounts = {};
  const recoveredByType = {};
  let recoveredTotal = 0;
  let statesWithRecovered = 0;
  let counterConflicts = 0;

  for (const r of rows) {
    actionCounts[r.actionKind] = (actionCounts[r.actionKind] ?? 0) + 1;
    recommendedCounts[r.recommendedKind] = (recommendedCounts[r.recommendedKind] ?? 0) + 1;
    if (r.executable) executableCounts[r.mappedMethod ?? r.actionKind] = (executableCounts[r.mappedMethod ?? r.actionKind] ?? 0) + 1;
    if (r.recoveredCounters?.length) {
      statesWithRecovered++;
      recoveredTotal += r.recoveredCounters.length;
      for (const k of r.recoveredCounters) recoveredByType[k] = (recoveredByType[k] ?? 0) + 1;
    }
    counterConflicts += r.counterConflicts ?? 0;
  }

  const slotLock = rows.filter(r => r.isSlotLock55);
  const xMultAvail = rows.filter(r => r.hasXMultInShop);
  const xMultAfford = rows.filter(r => r.hasAffordableXMultInShop);
  const deadCash = rows.filter(r => r.hasDeadCash30);
  const preBoss = rows.filter(r => r.isPreBoss);
  const urgentBoss = rows.filter(r => r.urgentPreBoss);
  const latencies = rows.map(r => r.elapsedMs).sort((a, b) => a - b);
  const mcValues = rows.filter(r => Number.isFinite(r.baseWinRate)).map(r => Number(r.baseWinRate)).sort((a, b) => a - b);

  const pct = (num, den) => (den ? Number(((num / den) * 100).toFixed(1)) : 0);
  const holds = rows.filter(r => r.isHold).length;
  const nonHoldRecommended = rows.filter(r => r.recommendedKind !== 'hold').length;
  const nonHoldExecutable = rows.filter(r => !r.isHold && r.executable).length;
  const slotBreaks = slotLock.filter(r => r.breaksSlotLock).length;
  const slotActs = slotLock.filter(r => r.actsInSlotLock).length;
  const xBought = xMultAvail.filter(r => r.buysXMult).length;
  const xAffBought = xMultAfford.filter(r => r.buysXMult).length;
  const cashSpent = deadCash.filter(r => r.spendsDeadCash).length;
  const bossPrep = preBoss.filter(r => r.preparesBoss).length;
  const urgentBossPrep = urgentBoss.filter(r => r.preparesUrgentBoss).length;

  const swapsRecommended = rows.filter(r => r.swapRecommended).length;
  const swapsExecutable = rows.filter(r => r.swapExecutable).length;
  const swapsDowngradedToSell = rows.filter(r => r.swapDowngradedToSell).length;
  const swapsCompletedVerified = rows.filter(r => r.swapCompletedVerified).length;
  const standaloneSells = rows.filter(r => r.isStandaloneSell).length;

  return {
    totalCases: n,
    holds,
    holdRatePct: pct(holds, n),
    nonHoldActions: n - holds,
    nonHoldRatePct: pct(n - holds, n),
    deckKnownRatePct: pct(rows.filter(r => r.deckKnown).length, n),
    actionCounts,
    recommendedCounts,
    executableCounts,
    execution: {
      recommendedNonHold: nonHoldRecommended,
      executableNonHold: nonHoldExecutable,
      unmappedOrBlocked: rows.filter(r => !r.executable).length,
      standaloneSells,
    },
    swaps: {
      recommended: swapsRecommended,
      executable: swapsExecutable,
      downgradedToSell: swapsDowngradedToSell,
      completedVerified: swapsCompletedVerified,
    },
    counters: {
      recoveredTotal,
      statesWithRecovered,
      conflicts: counterConflicts,
      byType: Object.fromEntries(Object.entries(recoveredByType).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    },
    fastMc: {
      count: mcValues.length,
      mean: mcValues.length ? Number((mcValues.reduce((s, x) => s + x, 0) / mcValues.length).toFixed(4)) : null,
      p10: mcValues.length ? percentileNearest(mcValues, 10) : null,
      p50: mcValues.length ? percentileNearest(mcValues, 50) : null,
      p90: mcValues.length ? percentileNearest(mcValues, 90) : null,
      under065: mcValues.filter(v => v < 0.65).length,
      under040: mcValues.filter(v => v < 0.40).length,
      exactZero: mcValues.filter(v => v === 0).length,
      exactOne: mcValues.filter(v => v === 1).length,
    },
    calibration: computeCalibration(rows),
    slotLock55: {
      cases: slotLock.length,
      breaksViaSellSwap: slotBreaks,
      breakRatePct: pct(slotBreaks, slotLock.length),
      anyAction: slotActs,
      anyActionRatePct: pct(slotActs, slotLock.length),
    },
    xMultOffered: {
      cases: xMultAvail.length,
      affordableCases: xMultAfford.length,
      bought: xBought,
      boughtRatePct: pct(xBought, xMultAvail.length),
      affordableBought: xAffBought,
      affordableBoughtRatePct: pct(xAffBought, xMultAfford.length),
    },
    deadCash30: {
      cases: deadCash.length,
      spent: cashSpent,
      spentRatePct: pct(cashSpent, deadCash.length),
    },
    preBoss: {
      cases: preBoss.length,
      acted: bossPrep,
      actedRatePct: pct(bossPrep, preBoss.length),
      urgentCases: urgentBoss.length,
      urgentActed: urgentBossPrep,
      urgentActedRatePct: pct(urgentBossPrep, urgentBoss.length),
    },
    latencyMs: {
      p50: percentileNearest(latencies, 50),
      p95: percentileNearest(latencies, 95),
      max: latencies.length ? latencies[latencies.length - 1] : 0,
      totalSec: Number((latencies.reduce((s, x) => s + x, 0) / 1000).toFixed(2)),
    },
  };
}

/** Compare two evaluated Fase A arms (e.g. A0 vs A1 or A1 vs A2) on the exact same case array. */
export function compareReplayArms(refResult, candResult) {
  const refById = new Map(refResult.rows.map(r => [r.caseId, r]));
  let paired = 0;
  let mcChanged = 0;
  let mcUp = 0;
  let mcDown = 0;
  let actionChanged = 0;
  let recChanged = 0;
  let dangerLeft = 0;
  let dangerEntered = 0;
  for (const c of candResult.rows) {
    const r = refById.get(c.caseId);
    if (!r) continue;
    paired++;
    if (Number.isFinite(r.baseWinRate) && Number.isFinite(c.baseWinRate)) {
      const d = c.baseWinRate - r.baseWinRate;
      if (Math.abs(d) > 1e-6) {
        mcChanged++;
        if (d > 0) mcUp++;
        else mcDown++;
      }
      if (r.baseWinRate < 0.65 && c.baseWinRate >= 0.65) dangerLeft++;
      if (r.baseWinRate >= 0.65 && c.baseWinRate < 0.65) dangerEntered++;
    }
    if (r.actionKind !== c.actionKind || r.title !== c.title) actionChanged++;
    if (r.recommendedKind !== c.recommendedKind) recChanged++;
  }
  return {
    paired,
    mcChanged,
    mcUp,
    mcDown,
    dangerLeft,
    dangerEntered,
    actionChanged,
    recChanged,
    brierRef: refResult.all.calibration.brierScore,
    brierCand: candResult.all.calibration.brierScore,
  };
}

/** Evaluate extracted H1 shop cases offline against a Shop Advisor policy & Fase A arm. */
export async function evaluateShopCases(cases, options = {}) {
  const policy = options.policy ?? 'utility-2.1-mc';
  const epsilon = options.epsilon ?? 0;
  const phaseA = resolvePhaseAConfig(
    options.phaseA ?? (options.arm !== undefined || options.recoverCounters !== undefined || options.structuredSwaps !== undefined
      ? { arm: options.arm, recoverCounters: options.recoverCounters, structuredSwaps: options.structuredSwaps }
      : undefined),
  );
  const startedAt = Date.now();
  const advisor = createLiveAdvisor({ policy, epsilon, phaseA });
  const rows = [];
  try {
    for (const entry of cases) {
      assertNoH1OrSeedLeak({ visible: entry.visible, tracker: entry.tracker });
      const res = await advisor.consult(entry.visible, entry.tracker);
      rows.push(classifyAdviceBehavior(entry, res, phaseA));
    }
  } finally {
    await advisor.close();
  }
  const wallSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
  const fatalRows = rows.filter(r => r.isFatalBlindExit);
  const earlyRows = rows.filter(r => r.shopAnte <= 3);
  const lateRows = rows.filter(r => r.shopAnte >= 4);
  return {
    policy,
    epsilon,
    phaseA,
    wallSec,
    all: aggregateRows(rows),
    fatalOnly: aggregateRows(fatalRows),
    earlyOnly: aggregateRows(earlyRows),
    lateOnly: aggregateRows(lateRows),
    rows,
  };
}

export function renderShopReplayMarkdown(result, meta = {}) {
  const fmtSlice = (title, s) => {
    const cal = s.calibration;
    const calLine = cal.comparableCount > 0
      ? `Brier=${cal.brierScore} · LogLoss=${cal.logLoss} · ECE=${cal.ece} (n=${cal.comparableCount}, pred=${cal.meanPredWinProb}, real=${cal.factualClearRate})`
      : 'sin desenlaces factuales comparables en este corte';
    return [
      `### ${title} (${s.totalCases} estados · \`deckKnown\` ${s.deckKnownRatePct} % · latencia P50 ${s.latencyMs.p50} ms / P95 ${s.latencyMs.p95} ms / máx. ${s.latencyMs.max} ms)`,
      '',
      '| Dimensión | Resultado | Tasa |',
      '|---|---:|---:|',
      `| Recomendadas activas vs. \`hold\` | ${s.nonHoldActions}/${s.totalCases} (${s.execution.executableNonHold} ejecutables · ${s.holds} \`hold\`) | ${s.nonHoldRatePct} % |`,
      `| Contadores recuperados | ${s.counters.recoveredTotal} en ${s.counters.statesWithRecovered} estados (conflictos=${s.counters.conflicts}) | — |`,
      `| Distribución \`fast-mc\` | media=${s.fastMc.mean ?? 'n/d'} · P50=${s.fastMc.p50 ?? 'n/d'} · \`p<0.65\`=${s.fastMc.under065}/${s.fastMc.count} | — |`,
      `| Swaps recomendados / ejecutables / completados | rec=${s.swaps.recommended} · exec=${s.swaps.executable} · ok=${s.swaps.completedVerified} (degradados a sell=${s.swaps.downgradedToSell}) | — |`,
      `| Rompe \`slot-lock 5/5\` (swap verificado) | ${s.slotLock55.breaksViaSellSwap}/${s.slotLock55.cases} (${s.slotLock55.anyAction} con acción ejecutable) | ${s.slotLock55.breakRatePct} % (${s.slotLock55.anyActionRatePct} %) |`,
      `| Compra \`xMult\` ofrecido (ID estructurado) | ${s.xMultOffered.bought}/${s.xMultOffered.cases} (${s.xMultOffered.affordableBought}/${s.xMultOffered.affordableCases} costeables) | ${s.xMultOffered.boughtRatePct} % (${s.xMultOffered.affordableBoughtRatePct} %) |`,
      `| Gasta dinero muerto (\`$30+\`, sin ventas aisladas) | ${s.deadCash30.spent}/${s.deadCash30.cases} | ${s.deadCash30.spentRatePct} % |`,
      `| Prepara Boss Blind (acción ejecutable) | ${s.preBoss.acted}/${s.preBoss.cases} (${s.preBoss.urgentActed}/${s.preBoss.urgentCases} con \`fast-mc < 0.65\`) | ${s.preBoss.actedRatePct} % (${s.preBoss.urgentActedRatePct} %) |`,
      '',
      `- Calibración factual: ${calLine}`,
      `- Acciones recomendadas: \`${JSON.stringify(s.recommendedCounts)}\` · Acciones emitidas: \`${JSON.stringify(s.actionCounts)}\``,
    ];
  };

  const armTag = result.phaseA?.arm ?? 'A0';
  const lines = [
    `# Replay Offline de Tienda (H1 sin semillas) — Política \`${result.policy}\` · Brazo \`${armTag}\``,
    '',
    `- Origen: \`${meta.sourceDir ?? 'bank'}\` · Modo: \`${meta.bankMode ?? 'legacy-198'}\` · Tiempo pared: **${result.wallSec} s**`,
    '',
    ...fmtSlice('Corte completo evaluado', result.all),
  ];
  if (result.fatalOnly.totalCases > 0 && result.fatalOnly.totalCases < result.all.totalCases) {
    lines.push('', ...fmtSlice('Subconjunto salidas fatales', result.fatalOnly));
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      bank: { type: 'string' },
      'save-bank': { type: 'string' },
      mode: { type: 'string' }, // 'legacy-198' | 'early' | 'late' | 'all-visits' | 'smoke-early' | 'smoke-late'
      policy: { type: 'string' },
      'phase-a': { type: 'string' },
      'fatal-only': { type: 'boolean' },
      out: { type: 'string' },
    },
  });

  const policy = values.policy ?? 'utility-2.1-mc';
  const phaseA = resolvePhaseAConfig(values['phase-a'] ?? 'A0');
  const mode = values.mode ?? 'legacy-198';
  let extracted;
  if (values.bank) {
    const bankLines = readFileSync(resolve(values.bank), 'utf8').split(/\r?\n/u).filter(Boolean).map(l => JSON.parse(l));
    extracted = {
      sourceDir: resolve(values.bank),
      bankMode: 'jsonl-bank',
      defeatsIncluded: bankLines.filter(c => c.context?.isFatalBlindExit).length,
      totalCases: bankLines.length,
      fatalExitCases: bankLines.filter(c => c.context?.isFatalBlindExit).length,
      cases: bankLines,
    };
  } else {
    const fromDir = values.from ?? 'audit/competition/runs/val50-mc-p1-01';
    if (mode === 'legacy-198') {
      extracted = extractShopExitCases(fromDir, { minAnte: 4, onlyFatalExit: Boolean(values['fatal-only']) });
    } else {
      const visits = extractShopVisitCases(fromDir);
      const selected = mode === 'early' ? visits.earlyCases
        : mode === 'late' ? visits.lateCases
        : mode === 'smoke-early' ? selectBalancedSmokeCases(visits.earlyCases, 48)
        : mode === 'smoke-late' ? selectBalancedSmokeCases(visits.lateCases, 48)
        : visits.allCases;
      extracted = {
        ...visits,
        bankMode: mode,
        totalCases: selected.length,
        fatalExitCases: selected.filter(c => c.context?.isFatalBlindExit).length,
        cases: selected,
      };
    }
  }

  if (values['save-bank']) {
    const jsonl = extracted.cases.map(c => JSON.stringify(c)).join('\n') + '\n';
    writeFileSync(resolve(values['save-bank']), jsonl);
  }

  const result = await evaluateShopCases(extracted.cases, { policy, epsilon: 0, phaseA });
  if (values.out) {
    writeFileSync(resolve(values.out), JSON.stringify({ meta: { ...extracted, cases: undefined, earlyCases: undefined, lateCases: undefined, allCases: undefined }, result }, null, 2) + '\n');
  }
  console.log(renderShopReplayMarkdown(result, extracted));
}

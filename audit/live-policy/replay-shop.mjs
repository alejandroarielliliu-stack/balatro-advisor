/** Offline H1-legal Shop Advisor benchmark extracted from Ante 4-8 real defeats.
 *
 * Extracts pseudonymized, seed-free shop-exit states (H1 legal observation only) from a sweep run
 * directory (default: `audit/competition/runs/val50-mc-p1-01`), evaluates a chosen Shop Advisor
 * policy in seconds, and measures:
 * - Slot-lock 5/5 break & action rates
 * - Offered xMult joker acquisition rate
 * - Dead cash (>= $30) deployment rate
 * - Pre-Boss Blind preparation rate
 * - Action distribution and consultation latency P50/P95/max. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createLiveAdvisor, visibleState } from './advice.mjs';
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
  for (const forbiddenKey of ['"sort_id"', '"scoreDelta"', '"finalAnte"', '"rawSeed"', '"outcome"']) {
    if (serialized.includes(forbiddenKey)) {
      throw new Error(`H1 leak: forbidden key ${forbiddenKey} found inside replay-shop advisor input.`);
    }
  }
  return true;
}

/** Build a strictly H1-legal, pseudonymized shop-exit case from a raw journal intent row. */
export function sanitizeShopExitCase(intentRow, { caseId, isFatalBlindExit = false, rawSeed = null } = {}) {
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
  };

  return {
    caseId,
    context,
    visible: cleanVisible,
    tracker: cleanTracker,
  };
}

/** Extract all H1-legal Ante 4-8 shop-exit states from genuine Ante 4-8 defeats in `runDir`. */
export function extractShopExitCases(runDir, options = {}) {
  const minAnte = options.minAnte ?? 4;
  const onlyFatalExit = Boolean(options.onlyFatalExit);
  const dirs = collectRunDirs(runDir);
  const cases = [];
  let defeatsIncluded = 0;
  let seq = 0;

  for (const dir of dirs) {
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

    const shopExits = rows.filter(
      r => r.type === 'intent'
        && r.origin === 'sweep_policy'
        && r.visible?.state === 'SHOP'
        && r.decision?.method === 'next_round',
    );
    if (!shopExits.length) continue;

    defeatsIncluded++;
    const lastExit = shopExits[shopExits.length - 1];
    const selected = onlyFatalExit
      ? [lastExit]
      : shopExits.filter(r => Number(r.visible?.ante_num ?? 0) >= minAnte);

    for (const row of selected) {
      seq++;
      const caseId = `shop-a${minAnte}8-${String(seq).padStart(3, '0')}`;
      cases.push(sanitizeShopExitCase(row, {
        caseId,
        isFatalBlindExit: row === lastExit,
        rawSeed: summary.seed,
      }));
    }
  }

  return {
    sourceDir: resolve(runDir),
    minAnte,
    onlyFatalExit,
    defeatsIncluded,
    totalCases: cases.length,
    fatalExitCases: cases.filter(c => c.context.isFatalBlindExit).length,
    cases,
  };
}

function classifyAdviceBehavior(entry, res) {
  const ctx = entry.context;
  const action = res.action ?? {};
  const kind = action.kind ?? res.status ?? 'unknown';
  const title = res.advice?.shop?.title ?? '';
  const isHold = kind === 'hold';
  const isSellOrSwap = kind === 'sell_joker' || title.startsWith('Vende ');

  const xMultIds = new Set(ctx.shopXMultOffers.map(o => o.id));
  const xMultKeys = new Set(ctx.shopXMultOffers.map(o => o.key));
  const buysXMultDirect = kind === 'buy_joker' && xMultIds.has(action.id);
  const swapMentionsXMult = isSellOrSwap && (
    xMultIds.has(res.advice?.shop?.visiblePurchase?.offerId ? Number(String(res.advice.shop.visiblePurchase.offerId).split('-').pop()) : -1)
    || [...xMultKeys].some(k => title.toLowerCase().includes(k.replace(/^j_/, '').replace(/_/g, ' ')))
  );
  const buysXMult = buysXMultDirect || swapMentionsXMult;
  const spendsCash = !isHold && (
    kind === 'reroll'
    || kind === 'pack'
    || kind.startsWith('buy')
    || isSellOrSwap
  );
  const baseWinRate = res.advice?.shadow?.selectiveSim?.baseWinRate ?? null;
  const regime = res.advice?.shadow?.regime ?? null;

  return {
    caseId: entry.caseId,
    ante: ctx.ante,
    nextBlindKind: ctx.nextBlindKind,
    upcomingBoss: ctx.upcomingBoss,
    isFatalBlindExit: ctx.isFatalBlindExit,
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
    actionKind: kind,
    title,
    reason: res.advice?.shop?.reason ?? '',
    deckKnown: Boolean(res.input?.deckKnown),
    baseWinRate,
    regime,
    elapsedMs: Number((res.elapsedMs ?? 0).toFixed(2)),
    isHold,
    breaksSlotLock: ctx.isSlotLock55 && isSellOrSwap,
    actsInSlotLock: ctx.isSlotLock55 && !isHold,
    buysXMult,
    spendsDeadCash: ctx.hasDeadCash30 && spendsCash,
    preparesBoss: ctx.isPreBoss && !isHold,
    urgentPreBoss: ctx.isPreBoss && Number.isFinite(baseWinRate) && baseWinRate < 0.65,
    preparesUrgentBoss: ctx.isPreBoss && Number.isFinite(baseWinRate) && baseWinRate < 0.65 && !isHold,
  };
}

function aggregateRows(rows) {
  const n = rows.length;
  const actionCounts = {};
  for (const r of rows) actionCounts[r.actionKind] = (actionCounts[r.actionKind] ?? 0) + 1;

  const slotLock = rows.filter(r => r.isSlotLock55);
  const xMultAvail = rows.filter(r => r.hasXMultInShop);
  const xMultAfford = rows.filter(r => r.hasAffordableXMultInShop);
  const deadCash = rows.filter(r => r.hasDeadCash30);
  const preBoss = rows.filter(r => r.isPreBoss);
  const urgentBoss = rows.filter(r => r.urgentPreBoss);
  const latencies = rows.map(r => r.elapsedMs).sort((a, b) => a - b);

  const pct = (num, den) => (den ? Number(((num / den) * 100).toFixed(1)) : 0);
  const holds = rows.filter(r => r.isHold).length;
  const slotBreaks = slotLock.filter(r => r.breaksSlotLock).length;
  const slotActs = slotLock.filter(r => r.actsInSlotLock).length;
  const xBought = xMultAvail.filter(r => r.buysXMult).length;
  const xAffBought = xMultAfford.filter(r => r.buysXMult).length;
  const cashSpent = deadCash.filter(r => r.spendsDeadCash).length;
  const bossPrep = preBoss.filter(r => r.preparesBoss).length;
  const urgentBossPrep = urgentBoss.filter(r => r.preparesUrgentBoss).length;

  return {
    totalCases: n,
    holds,
    holdRatePct: pct(holds, n),
    nonHoldActions: n - holds,
    nonHoldRatePct: pct(n - holds, n),
    deckKnownRatePct: pct(rows.filter(r => r.deckKnown).length, n),
    actionCounts,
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

/** Evaluate extracted H1 shop-exit cases offline against a Shop Advisor policy. */
export async function evaluateShopCases(cases, options = {}) {
  const policy = options.policy ?? 'utility-2.1-mc';
  const epsilon = options.epsilon ?? 0;
  const startedAt = Date.now();
  const advisor = createLiveAdvisor({ policy, epsilon });
  const rows = [];
  try {
    for (const entry of cases) {
      assertNoH1OrSeedLeak({ visible: entry.visible, tracker: entry.tracker });
      const res = await advisor.consult(entry.visible, entry.tracker);
      rows.push(classifyAdviceBehavior(entry, res));
    }
  } finally {
    await advisor.close();
  }
  const wallSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
  const fatalRows = rows.filter(r => r.isFatalBlindExit);
  return {
    policy,
    epsilon,
    wallSec,
    all: aggregateRows(rows),
    fatalOnly: aggregateRows(fatalRows),
    rows,
  };
}

export function renderShopReplayMarkdown(result, meta = {}) {
  const fmtSlice = (title, s) => [
    `### ${title} (${s.totalCases} estados · \`deckKnown\` ${s.deckKnownRatePct} % · latencia P50 ${s.latencyMs.p50} ms / P95 ${s.latencyMs.p95} ms / máx. ${s.latencyMs.max} ms)`,
    '',
    '| Dimensión | Resultado | Tasa |',
    '|---|---:|---:|',
    `| Acciones activas vs. \`hold\` | ${s.nonHoldActions}/${s.totalCases} activas (${s.holds} \`hold\`) | ${s.nonHoldRatePct} % |`,
    `| Rompe \`slot-lock 5/5\` (venta/reemplazo) | ${s.slotLock55.breaksViaSellSwap}/${s.slotLock55.cases} (${s.slotLock55.anyAction} con cualquier acción) | ${s.slotLock55.breakRatePct} % (${s.slotLock55.anyActionRatePct} %) |`,
    `| Compra \`xMult\` ofrecido en tienda | ${s.xMultOffered.bought}/${s.xMultOffered.cases} (${s.xMultOffered.affordableBought}/${s.xMultOffered.affordableCases} costeables) | ${s.xMultOffered.boughtRatePct} % (${s.xMultOffered.affordableBoughtRatePct} %) |`,
    `| Gasta dinero muerto (\`$30+\`) | ${s.deadCash30.spent}/${s.deadCash30.cases} | ${s.deadCash30.spentRatePct} % |`,
    `| Prepara Boss Blind (previo a jefe) | ${s.preBoss.acted}/${s.preBoss.cases} (${s.preBoss.urgentActed}/${s.preBoss.urgentCases} con \`fast-mc < 0.65\`) | ${s.preBoss.actedRatePct} % (${s.preBoss.urgentActedRatePct} %) |`,
    '',
    `- Distribución de acciones: \`${JSON.stringify(s.actionCounts)}\``,
  ];

  const lines = [
    `# Replay Offline de Tienda (H1 sin semillas) — Política \`${result.policy}\``,
    '',
    `- Origen: \`${meta.sourceDir ?? 'bank'}\` · Derrotas Ante 4–8 cubiertas: **${meta.defeatsIncluded ?? '?'}** · Tiempo pared: **${result.wallSec} s**`,
    '',
    ...fmtSlice('Todas las salidas de tienda Ante 4–8', result.all),
    '',
    ...fmtSlice('Solo última salida antes de la ciega fatal', result.fatalOnly),
  ];

  const missedXMult = result.rows.filter(r => r.hasAffordableXMultInShop && !r.buysXMult).slice(0, 8);
  if (missedXMult.length) {
    lines.push('', '### Muestra de `xMult` costeables ignorados', '', '| Caso | Ante | Jefe | Saldo | xMult en tienda | Decisión | `fast-mc` |', '|---|---:|---|---:|---|---|---:|');
    for (const r of missedXMult) {
      lines.push(`| ${r.caseId} | A${r.ante} (${r.nextBlindKind}) | ${r.upcomingBoss ?? '?'} | $${r.money} | ${r.shopXMultKeys.join(', ')} | \`${r.actionKind}\` | ${r.baseWinRate ?? 'n/d'} |`);
    }
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      bank: { type: 'string' },
      'save-bank': { type: 'string' },
      policy: { type: 'string' },
      'fatal-only': { type: 'boolean' },
      out: { type: 'string' },
    },
  });

  const policy = values.policy ?? 'utility-2.1-mc';
  let extracted;
  if (values.bank) {
    const bankLines = readFileSync(resolve(values.bank), 'utf8').split(/\r?\n/u).filter(Boolean).map(l => JSON.parse(l));
    extracted = {
      sourceDir: resolve(values.bank),
      defeatsIncluded: bankLines.filter(c => c.context?.isFatalBlindExit).length,
      totalCases: bankLines.length,
      fatalExitCases: bankLines.filter(c => c.context?.isFatalBlindExit).length,
      cases: bankLines,
    };
  } else {
    const fromDir = values.from ?? 'audit/competition/runs/val50-mc-p1-01';
    extracted = extractShopExitCases(fromDir, { minAnte: 4, onlyFatalExit: Boolean(values['fatal-only']) });
  }

  if (values['save-bank']) {
    const jsonl = extracted.cases.map(c => JSON.stringify(c)).join('\n') + '\n';
    writeFileSync(resolve(values['save-bank']), jsonl);
  }

  const result = await evaluateShopCases(extracted.cases, { policy, epsilon: 0 });
  if (values.out) {
    writeFileSync(resolve(values.out), JSON.stringify({ meta: { ...extracted, cases: undefined }, result }, null, 2) + '\n');
  }
  console.log(renderShopReplayMarkdown(result, extracted));
}

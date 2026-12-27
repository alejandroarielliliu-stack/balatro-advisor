/** Offline compiler for PR B2.5 reveal continuation table (`src/advisor/models/shop-reveal-b2.ts`).
 * Strictly trains on `split=train` known-deck shop states (zero dev/val/exam/Replay50 access),
 * computes 64 independent public H1 rollouts per reveal action via `evaluateRevealContinuationReference`,
 * aggregates state -> seed -> cross-seed means across 3 backoff levels (n >= 30 seeds),
 * measures held-out internal train coverage and regret vs B2.4, and emits a SHA-256 versioned TS module. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateShopCandidates } from '../../dist/src/advisor/candidate-generator.js';
import { shopDeckHygiene } from '../../dist/src/advisor/deck-hygiene.js';
import { estimateFastBlindMc } from '../../dist/src/advisor/fast-blind-mc.js';
import { UTILITY_MODEL_V2_1_BT } from '../../dist/src/advisor/models/utility-v2.1-bt.js';
import { SHOP_REVEAL_MIN_SEEDS, SHOP_REVEAL_TABLE_VERSION } from '../../dist/src/advisor/models/shop-reveal-b2.js';
import {
  buildRevealBucketKeys,
  evaluateRevealContinuationReference,
  lookupRevealTableEntry,
} from '../../dist/src/advisor/shop-continuation.js';
import { assessShopShadow } from '../../dist/src/advisor/utility-policy.js';
import { SHADOW22_TARGET_UNLOCK_PROFILE } from '../../dist/src/advisor/shadow22/pool.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = text => createHash('sha256').update(text).digest('hex');

/** Pure hierarchical aggregator: state mean -> seed mean -> cross-seed mean + standard error across 3 backoff levels. */
export function aggregateRevealSamples(records, minSeeds = SHOP_REVEAL_MIN_SEEDS) {
  // Map: bucketKey -> { level, bySeed: Map<seedKey, Array<{ meanDeltaF, meanDeltaJ }>> }
  const buckets = new Map();
  for (const rec of records) {
    const keys = rec.keys;
    if (!keys) continue;
    for (let level = 0; level < 3; level++) {
      const key = keys[level];
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { level, bySeed: new Map() };
        buckets.set(key, bucket);
      }
      let seedArr = bucket.bySeed.get(rec.seedKey);
      if (!seedArr) {
        seedArr = [];
        bucket.bySeed.set(rec.seedKey, seedArr);
      }
      seedArr.push({ meanDeltaF: rec.meanDeltaF, meanDeltaJ: rec.meanDeltaJ });
    }
  }

  const entries = {};
  const sortedKeys = [...buckets.keys()].sort();
  for (const key of sortedKeys) {
    const bucket = buckets.get(key);
    const seedCount = bucket.bySeed.size;
    if (seedCount < minSeeds) continue;

    let stateCount = 0;
    const seedMeanFList = [];
    const seedMeanJList = [];
    const allFeatureKeys = new Set();

    for (const states of bucket.bySeed.values()) {
      stateCount += states.length;
      const sumF = {};
      let sumJ = 0;
      for (const st of states) {
        sumJ += st.meanDeltaJ;
        for (const [fk, fv] of Object.entries(st.meanDeltaF)) {
          sumF[fk] = (sumF[fk] ?? 0) + fv;
          allFeatureKeys.add(fk);
        }
      }
      const meanF = {};
      for (const [fk, sv] of Object.entries(sumF)) {
        meanF[fk] = sv / states.length;
      }
      seedMeanFList.push(meanF);
      seedMeanJList.push(sumJ / states.length);
    }

    const crossMeanF = {};
    for (const fk of [...allFeatureKeys].sort()) {
      let s = 0;
      for (const mf of seedMeanFList) s += mf[fk] ?? 0;
      const avg = s / seedCount;
      if (Math.abs(avg) >= 1e-6) crossMeanF[fk] = Number(avg.toFixed(6));
    }

    const crossMeanJ = seedMeanJList.reduce((a, b) => a + b, 0) / seedCount;
    let varJ = 0;
    for (const mj of seedMeanJList) varJ += (mj - crossMeanJ) ** 2;
    const seJ = seedCount > 1 ? Math.sqrt(varJ / (seedCount * (seedCount - 1))) : 0;

    entries[key] = {
      meanDeltaF: crossMeanF,
      meanDeltaJ: Number(crossMeanJ.toFixed(6)),
      seedCount,
      stateCount,
      standardErrorJ: Number(seJ.toFixed(6)),
      backoffLevel: bucket.level,
    };
  }
  return entries;
}

/** Build a complete versioned `ShopRevealTableArtifact` with deterministic SHA-256 hash. */
export function buildShopRevealTableArtifact({
  entries,
  unlockProfile = SHADOW22_TARGET_UNLOCK_PROFILE,
  minSeeds = SHOP_REVEAL_MIN_SEEDS,
  coveragePct = 0,
  tableRegretVsRef = null,
  b24RegretVsRef = null,
  trainSeedCount = 0,
  corpusHash = '',
  compiledAt = new Date().toISOString(),
}) {
  const promoted = Boolean(
    coveragePct >= 90
    && tableRegretVsRef !== null
    && b24RegretVsRef !== null
    && tableRegretVsRef <= b24RegretVsRef,
  );
  const tableHash = sha(JSON.stringify({
    tableVersion: SHOP_REVEAL_TABLE_VERSION,
    unlockProfile,
    minSeeds,
    entries,
  }));
  return {
    tableVersion: SHOP_REVEAL_TABLE_VERSION,
    compiledAt,
    unlockProfile,
    minSeeds,
    coveragePct: Number(coveragePct.toFixed(2)),
    tableRegretVsRef: tableRegretVsRef !== null ? Number(tableRegretVsRef.toFixed(6)) : null,
    b24RegretVsRef: b24RegretVsRef !== null ? Number(b24RegretVsRef.toFixed(6)) : null,
    promoted,
    trainSeedCount,
    corpusHash,
    tableHash,
    entries,
  };
}

/** Measure held-out internal train coverage (% of reveal decisions where ALL reveal offers have table support)
 * and mean regret vs fresh-stream reference for both the compiled table and B2.4. */
export function evaluateRevealTableValidation(heldOutCases, table, options = {}) {
  const samples = options.samples ?? 16;
  const mcSamples = options.mcSamples ?? 32;
  const unlockProfile = options.unlockProfile ?? table.unlockProfile;

  let totalRevealDecisions = 0;
  let coveredRevealDecisions = 0;
  let tableRegretSum = 0;
  let b24RegretSum = 0;
  let regretCases = 0;

  for (const item of heldOutCases) {
    const state = item.state;
    if (state.phase !== 'shop' || state.observed.deck.status !== 'known') continue;
    const baseEst = estimateFastBlindMc(state, { samples: mcSamples, strictObservedCounters: true, shop2B: true });
    if (baseEst.status !== 'estimated') continue;
    const nb = state.observed.nextBlind.status === 'known' ? state.observed.nextBlind.value : null;
    const holdSim = {
      baseWinRate: baseEst.winProb,
      candidateWinRate: baseEst.winProb,
      candidateSpareHandRate: baseEst.spareHandRate,
      scenario: {
        blindKind: nb?.kind ?? 'unknown',
        ante: nb?.ante ?? null,
        bossName: nb?.kind === 'boss' && baseEst.bossId !== 'none' ? baseEst.bossId : null,
        targetChips: baseEst.target,
      },
      samples: baseEst.samples,
      winCount: baseEst.winCount,
      relativeDeficit: baseEst.meanRelativeDeficit,
      quantiles: { p10: baseEst.p10Score, p50: baseEst.medianScore, p90: baseEst.p90Score },
      handsPerRound: baseEst.handsPerRound,
      provenance: 'simulated',
    };

    const hyg = shopDeckHygiene(state);
    const cands = generateShopCandidates(state).filter(c => hyg.permits(c));
    const reveals = cands.filter(c => c.action.kind === 'reroll' || c.action.kind === 'open_pack');
    if (reveals.length === 0) continue;
    totalRevealDecisions++;

    let allHit = true;
    for (const r of reveals) {
      const keys = buildRevealBucketKeys(state, r, holdSim.baseWinRate, { unlockProfile });
      if (!lookupRevealTableEntry(table, keys)) {
        allHit = false;
        break;
      }
    }
    if (allHit) coveredRevealDecisions++;

    if (options.computeRegret && allHit) {
      const simMap = new Map([['hold', holdSim]]);
      for (const c of cands) {
        if (c.action.actionId !== 'hold') simMap.set(c.action.actionId, { ...holdSim, provenance: 'inherited' });
      }
      const refMarginById = new Map([['hold', 0]]);
      let okAll = true;
      for (const r of reveals) {
        const ref = evaluateRevealContinuationReference(state, r, {
          samples,
          mcSamples,
          unlockProfile,
          baseSim: holdSim,
          streamSalt: 'val-regret-v1',
        });
        if (!ref.ok) {
          okAll = false;
          break;
        }
        refMarginById.set(r.action.actionId, ref.totalMargin);
      }
      if (!okAll) continue;

      const commonOpts = {
        model: UTILITY_MODEL_V2_1_BT,
        calibrated: true,
        mcRegime: true,
        strictObservedCounters: true,
        shop2B: true,
        nextBlindScenario: true,
        continuousDeficit: true,
        swapOpportunityCost: true,
        simByActionId: simMap,
      };
      const b24Assess = assessShopShadow(state, commonOpts);
      const tabAssess = assessShopShadow(state, {
        ...commonOpts,
        cashOnce: true,
        revealContinuation: true,
        revealTable: table,
        allowShadowRevealTable: true,
      });
      // Populate reference margins for deterministic actions from the unified B2.5 scale
      for (const itemR of tabAssess.ranked) {
        const id = itemR.candidate.action.actionId;
        if (!refMarginById.has(id)) refMarginById.set(id, itemR.marginOverHold);
      }
      const bestRef = Math.max(...refMarginById.values());
      const tabRefVal = refMarginById.get(tabAssess.selectedAction.actionId) ?? 0;
      const b24RefVal = refMarginById.get(b24Assess.selectedAction.actionId) ?? 0;
      tableRegretSum += Math.max(0, bestRef - tabRefVal);
      b24RegretSum += Math.max(0, bestRef - b24RefVal);
      regretCases++;
    }
  }

  const coveragePct = totalRevealDecisions > 0 ? (100 * coveredRevealDecisions) / totalRevealDecisions : 0;
  return {
    totalRevealDecisions,
    coveredRevealDecisions,
    coveragePct,
    regretCases,
    tableRegretVsRef: regretCases > 0 ? tableRegretSum / regretCases : null,
    b24RegretVsRef: regretCases > 0 ? b24RegretSum / regretCases : null,
  };
}

/** Serialize a `ShopRevealTableArtifact` into `src/advisor/models/shop-reveal-b2.ts`. */
export function serializeShopRevealTableTs(artifact) {
  return `export const SHOP_REVEAL_TABLE_VERSION = 'shop-reveal-b2-1' as const;
export const SHOP_REVEAL_MIN_SEEDS = ${artifact.minSeeds} as const;

export interface ShopRevealTableEntry {
  readonly meanDeltaF: Readonly<Record<string, number>>;
  readonly meanDeltaJ: number;
  readonly seedCount: number;
  readonly stateCount: number;
  readonly standardErrorJ: number;
  readonly backoffLevel: 0 | 1 | 2;
}

export interface ShopRevealTableArtifact {
  readonly tableVersion: typeof SHOP_REVEAL_TABLE_VERSION;
  readonly compiledAt: string;
  readonly unlockProfile: 'initially_unlocked' | 'full_collection';
  readonly minSeeds: number;
  readonly coveragePct: number;
  readonly tableRegretVsRef: number | null;
  readonly b24RegretVsRef: number | null;
  readonly promoted: boolean;
  readonly trainSeedCount: number;
  readonly corpusHash: string;
  readonly tableHash: string;
  readonly entries: Readonly<Record<string, ShopRevealTableEntry>>;
}

/** Preloaded versioned B2.5 reveal continuation table compiled strictly from split=train.
 * Generated by \`audit/training/build-shop-reveal-b2.mjs\`; zero runtime I/O. */
export const SHOP_REVEAL_TABLE_B2: ShopRevealTableArtifact = Object.freeze(${JSON.stringify(artifact, null, 2)} as ShopRevealTableArtifact);
`;
}

function loadTrainShopCases(paths, maxPerSeed = 6) {
  const bySeed = new Map();
  const hashInputs = [];
  for (const p of paths) {
    const abs = resolve(REPO, p);
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const rec = JSON.parse(line);
      if (rec.split !== 'train') throw new Error(`Fuga de split detectada en ${p}: split=${rec.split}`);
      if (rec.phase !== 'shop') continue;
      if (rec.state?.observed?.deck?.status !== 'known') continue;
      const seedKey = rec.runId;
      let arr = bySeed.get(seedKey);
      if (!arr) {
        arr = [];
        bySeed.set(seedKey, arr);
      }
      arr.push(rec);
    }
    hashInputs.push(`${p}:${lines.length}`);
  }
  const selected = [];
  const seeds = [...bySeed.keys()].sort();
  for (const seedKey of seeds) {
    const arr = bySeed.get(seedKey);
    // Deterministic stride across the seed's shop visits to cover early/mid/late Antes evenly.
    const stride = Math.max(1, Math.floor(arr.length / maxPerSeed));
    let taken = 0;
    for (let i = 0; i < arr.length && taken < maxPerSeed; i += stride) {
      selected.push({ seedKey, caseId: arr[i].caseId, state: arr[i].state });
      taken++;
    }
  }
  return { seeds, selected, corpusHash: sha(hashInputs.join('|') + '|' + seeds.join(',')) };
}

async function main() {
  setTimeout(() => {
    console.error('build-shop-reveal-b2 WATCHDOG TIMEOUT');
    process.exit(124);
  }, 180_000).unref();

  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const samplesArg = args.find(a => a.startsWith('--samples='));
  const samples = samplesArg ? Number(samplesArg.split('=')[1]) : 64;
  const maxPerSeedArg = args.find(a => a.startsWith('--max-per-seed='));
  const maxPerSeed = maxPerSeedArg ? Number(maxPerSeedArg.split('=')[1]) : 6;

  const { seeds, selected, corpusHash } = loadTrainShopCases([
    'audit/training/data/phase22-bank/cases.jsonl',
    'audit/decision-bank/data/cases.jsonl',
  ], maxPerSeed);

  console.log(`Loaded ${selected.length} known-deck train shop states across ${seeds.length} unique train seeds.`);

  // 80/20 seed-grouped internal train validation split (by SHA-256 of seedKey).
  const valSeeds = new Set(seeds.filter(s => (parseInt(sha(`b25-val|${s}`).slice(0, 8), 16) % 5) === 0));
  const fitCases = selected.filter(c => !valSeeds.has(c.seedKey));
  const valCases = selected.filter(c => valSeeds.has(c.seedKey));

  const records = [];
  let evalCount = 0;
  for (const item of selected) {
    const state = item.state;
    const baseEst = estimateFastBlindMc(state, { samples: 32, strictObservedCounters: true, shop2B: true });
    if (baseEst.status !== 'estimated') continue;
    const nb = state.observed.nextBlind.status === 'known' ? state.observed.nextBlind.value : null;
    const holdSim = {
      baseWinRate: baseEst.winProb,
      candidateWinRate: baseEst.winProb,
      candidateSpareHandRate: baseEst.spareHandRate,
      scenario: {
        blindKind: nb?.kind ?? 'unknown',
        ante: nb?.ante ?? null,
        bossName: nb?.kind === 'boss' && baseEst.bossId !== 'none' ? baseEst.bossId : null,
        targetChips: baseEst.target,
      },
      samples: baseEst.samples,
      winCount: baseEst.winCount,
      relativeDeficit: baseEst.meanRelativeDeficit,
      quantiles: { p10: baseEst.p10Score, p50: baseEst.medianScore, p90: baseEst.p90Score },
      handsPerRound: baseEst.handsPerRound,
      provenance: 'simulated',
    };
    const hyg = shopDeckHygiene(state);
    const cands = generateShopCandidates(state).filter(c => hyg.permits(c));
    const reveals = cands.filter(c => c.action.kind === 'reroll' || c.action.kind === 'open_pack');
    for (const r of reveals) {
      const keys = buildRevealBucketKeys(state, r, holdSim.baseWinRate, {
        unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
      });
      if (!keys) continue;
      const ref = evaluateRevealContinuationReference(state, r, {
        samples,
        mcSamples: 32,
        unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
        baseSim: holdSim,
      });
      evalCount++;
      if (!ref.ok) continue;
      records.push({
        seedKey: item.seedKey,
        isVal: valSeeds.has(item.seedKey),
        keys,
        meanDeltaF: ref.meanDeltaF,
        meanDeltaJ: ref.meanDeltaJ,
      });
    }
  }

  // Internal held-out validation using ONLY fitRecords (never peeks valCases!).
  const fitEntries = aggregateRevealSamples(records.filter(r => !r.isVal), SHOP_REVEAL_MIN_SEEDS);
  const fitTable = buildShopRevealTableArtifact({
    entries: fitEntries,
    trainSeedCount: seeds.length - valSeeds.size,
    corpusHash,
  });
  const valReport = evaluateRevealTableValidation(valCases, fitTable, {
    samples: Math.min(samples, 16),
    computeRegret: true,
  });

  // Final artifact refit on all train seeds with the measured internal validation metrics.
  const allEntries = aggregateRevealSamples(records, SHOP_REVEAL_MIN_SEEDS);
  const artifact = buildShopRevealTableArtifact({
    entries: allEntries,
    coveragePct: valReport.coveragePct,
    tableRegretVsRef: valReport.tableRegretVsRef,
    b24RegretVsRef: valReport.b24RegretVsRef,
    trainSeedCount: seeds.length,
    corpusHash,
  });

  console.log(JSON.stringify({
    evaluatedReveals: evalCount,
    validRecords: records.length,
    trainSeeds: seeds.length,
    valSeeds: valSeeds.size,
    valDecisions: valReport.totalRevealDecisions,
    valCovered: valReport.coveredRevealDecisions,
    coveragePct: artifact.coveragePct,
    tableRegretVsRef: artifact.tableRegretVsRef,
    b24RegretVsRef: artifact.b24RegretVsRef,
    promoted: artifact.promoted,
    compiledBuckets: Object.keys(artifact.entries).length,
    tableHash: artifact.tableHash,
  }, null, 2));

  if (!dryRun) {
    const outPath = resolve(REPO, 'src/advisor/models/shop-reveal-b2.ts');
    writeFileSync(outPath, serializeShopRevealTableTs(artifact), 'utf8');
    console.log(`Wrote ${outPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

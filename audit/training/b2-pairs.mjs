/** PR B2.6 strictly anti-leakage `split=train` pair builder for `features-b2-5`.
 *
 * Guarantees:
 * - Accepts ONLY authorized `split=train` CRN records (`train_core`, `train_cal` from `shadow22-splits.json`),
 *   hard-rejecting unknown splits, duplicate prefixes, Replay50, dev, val-50, val_new, and exam-100 seeds.
 * - Enforces max 1 prefix per shop visit via deterministic minimum public hash and excludes cross-seed
 *   duplicate public states so no state leaks across CV folds.
 * - Extracts exact production `features-b2-5` vectors, `survivalMix`, and `J` adjustments via
 *   `assessShopWithSelectiveSim` + `B2_DEV_SHOP_POLICY_PROFILE` (frozen `UTILITY_MODEL_V2_1_BT` pass-1 prior),
 *   guaranteeing `< 1e-6` train/serving parity.
 * - Forms CRN discordant A8-victory pairs `(n_+, n_-)` with `y = (n_+ + 0.5) / (n_+ + n_- + 1)`,
 *   weighted by `n_+ + n_-`, normalized within each seed, and averaged across seeds. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSeedSplits, REPLAY50_DEV_SEEDS } from '../decision-bank/seed-splits.mjs';
import { loadShadow22Splits } from './shadow22-splits.mjs';
import { adaptLiveState } from '../live-policy/advice.mjs';
import { UTILITY_MODEL_V2_1_BT } from '../../dist/src/advisor/models/utility-v2.1-bt.js';
import { assessShopWithSelectiveSim } from '../../dist/src/advisor/selective-sim.js';
import {
  B2_DEV_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveShopPolicyProfile,
} from '../../dist/src/advisor/shop-policy-profile.js';
import { resolveLiquidityDeltaWeight } from '../../dist/src/advisor/strategic-features.js';
import { interpolateRegimeParams, scoreFeatureVectorWithParams } from '../../dist/src/advisor/utility-policy.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = text => createHash('sha256').update(String(text)).digest('hex');

export const B2_REGIMES = Object.freeze(['survival', 'growth', 'endgame']);

/** 8 legacy cash/interest/horizon features replaced by unified `liquidityDeltaNorm` in `features-b2-5`. */
export const B2_LEGACY_DEAD_CASH_KEYS = Object.freeze(new Set([
  'moneyAfterNorm',
  'interestLostNorm',
  'staysAboveInterestCap',
  'exceedsInterestCapBefore',
  'holdExcessCashOverCap',
  'immediateNetCashGainNorm',
  'deltaHorizonCash3RNorm',
  'spendRatio',
]));

/** Safety guards, constant state features, and collinear twins frozen at prior during B2.6 calibration. */
export const B2_FROZEN_FEATURE_KEYS = Object.freeze(new Set([
  'sellsAstronomerWithFreeOffers',
  'sellsScalingOrEconWithOpenSlot',
  'sellsUnknownCounterScaler',
  'nerfsStencil',
  'boughtIsRental',
  'isLateFullSlotSpectral',
  'isDormantXMultWhenStarving',
  'openSlotRatio',
  'anteProgress',
  // Collapse collinear twins (p vs Δp and proxyLog vs ΔproxyLog) by freezing the level twin at prior.
  'simWinRate',
  'proxyLogScoreToNext',
  'proxyLogScoreToBoss',
  // Fixed class bias for hold (threshold stays explicit in holdThreshold).
  'isHoldAction',
]));

const V21_BASE_KEYS = Object.keys(UTILITY_MODEL_V2_1_BT.regimes.growth.weights);

/** Ordered active feature keys for `features-b2-5` BT optimization (never includes diagnostic `addsUnmodeledEconEngine`). */
export const B2_ACTIVE_FEATURE_KEYS = Object.freeze([
  ...V21_BASE_KEYS.filter(k => !B2_LEGACY_DEAD_CASH_KEYS.has(k)),
  'liquidityDeltaNorm',
  'isOffBuildPlanet',
]);

export const DEFAULT_B2_CRN_FILES = Object.freeze([
  resolve(REPO, 'audit', 'training', 'runs', 'crn-dataset-v1', 'train_core', 'fold_0.jsonl'),
  resolve(REPO, 'audit', 'training', 'runs', 'crn-dataset-v1', 'train_core', 'fold_1.jsonl'),
  resolve(REPO, 'audit', 'training', 'runs', 'crn-dataset-v1', 'train_core', 'fold_2.jsonl'),
  resolve(REPO, 'audit', 'training', 'runs', 'crn-dataset-v1', 'train_core', 'fold_3.jsonl'),
  resolve(REPO, 'audit', 'training', 'runs', 'crn-dataset-v1', 'train_core', 'fold_4.jsonl'),
  resolve(REPO, 'audit', 'training', 'runs', 'crn-dataset-v1', 'train_cal', 'train_cal.jsonl'),
]);

const ALLOWED_TRAIN_CRN_SPLITS = new Set(['train_core', 'train_cal']);

/** Build the prior `θ_0` mapped cleanly from `UTILITY_MODEL_V2_1_BT` to `B2_ACTIVE_FEATURE_KEYS`. */
export function buildB2PriorVector(priorModel = UTILITY_MODEL_V2_1_BT) {
  const D = B2_ACTIVE_FEATURE_KEYS.length;
  const vec = new Float64Array(B2_REGIMES.length * D);
  for (let r = 0; r < B2_REGIMES.length; r++) {
    const w0 = priorModel.regimes[B2_REGIMES[r]].weights;
    for (let k = 0; k < D; k++) {
      const key = B2_ACTIVE_FEATURE_KEYS[k];
      if (key === 'liquidityDeltaNorm') {
        vec[r * D + k] = Number((resolveLiquidityDeltaWeight(w0) ?? 0).toFixed(4));
      } else if (key === 'isOffBuildPlanet') {
        vec[r * D + k] = w0.isOffBuildPlanet ?? w0.isPureUtilityEarly ?? -2.0;
      } else {
        vec[r * D + k] = w0[key] ?? 0;
      }
    }
  }
  return vec;
}

/** Deterministic seed-grouped K-fold assignment sorting by SHA-256(`${salt}|${seed}`). */
export function assignB2SeedFolds(seedKeys, numFolds = 5, salt = 'b2-fold-v1') {
  const unique = [...new Set(seedKeys)].sort();
  if (unique.length === 0) return new Map();
  const k = Math.max(2, Math.min(numFolds, unique.length));
  const ordered = unique
    .map(s => ({ s, h: sha(`${salt}|${s}`) }))
    .sort((a, b) => a.h.localeCompare(b.h) || a.s.localeCompare(b.s))
    .map(x => x.s);
  const foldOf = new Map();
  for (let i = 0; i < ordered.length; i++) foldOf.set(ordered[i], i % k);
  return foldOf;
}

/** Collect all forbidden non-train seeds (Replay50, dev, val-50, val_new, exam-100). */
export function collectForbiddenNonTrainSeeds() {
  const baseSplits = loadSeedSplits();
  const s22Splits = loadShadow22Splits();
  const forbidden = new Set([
    ...REPLAY50_DEV_SEEDS,
    ...baseSplits.splits.dev,
    ...baseSplits.splits.val,
    ...baseSplits.splits.exam,
    ...s22Splits.splits.val_new,
  ]);
  const allowedS22Train = new Set([
    ...s22Splits.splits.train_core,
    ...s22Splits.splits.train_cal,
  ]);
  for (const s of allowedS22Train) {
    if (forbidden.has(s)) {
      throw new Error(`Fuga crítica en manifiesto de splits: semilla train solapa con conjunto prohibido.`);
    }
  }
  return {
    forbidden,
    allowedS22Train,
    baseIntegrityHash: baseSplits.integrityHash,
    s22IntegrityHash: s22Splits.integrityHash,
  };
}

/** Strictly validate authorized `split=train` CRN records: reject unknown splits, forbidden seeds, and duplicates. */
export function validateB2TrainRecords(records) {
  const { forbidden, allowedS22Train } = collectForbiddenNonTrainSeeds();
  const seenPrefixIds = new Set();
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || typeof rec !== 'object') {
      throw new Error(`Registro CRN inválido en índice ${i}.`);
    }
    if (!ALLOWED_TRAIN_CRN_SPLITS.has(rec.splitName)) {
      throw new Error(`Fuga de split detectada en ${rec.prefixId ?? i}: splitName=${rec.splitName} no autorizado para entrenamiento.`);
    }
    if (!rec.prefixId || typeof rec.prefixId !== 'string') {
      throw new Error(`Registro CRN sin prefixId en índice ${i}.`);
    }
    if (seenPrefixIds.has(rec.prefixId)) {
      throw new Error(`prefixId duplicado detectado en corpus train: ${rec.prefixId}.`);
    }
    seenPrefixIds.add(rec.prefixId);
    if (!rec.runKey || typeof rec.runKey !== 'string') {
      throw new Error(`Registro CRN sin runKey en ${rec.prefixId}.`);
    }
    const rawSeed = rec.seed ?? rec.rootSnapshot?.visible?.seed ?? null;
    if (rawSeed !== null) {
      const norm = String(rawSeed).trim().toUpperCase();
      if (forbidden.has(norm) || !allowedS22Train.has(norm)) {
        throw new Error(`Fuga de semilla prohibida o no-train detectada en ${rec.prefixId}.`);
      }
    }
    // Check runKey / prefixId against forbidden seed tokens as an additional defense in depth.
    const upperKey = `${rec.runKey}|${rec.prefixId}`.toUpperCase();
    for (const bad of forbidden) {
      if (upperKey.includes(bad)) {
        throw new Error(`Fuga de token de semilla prohibida en ${rec.prefixId}.`);
      }
    }
  }
  return { ok: true, count: records.length };
}

/** Deterministic public state signature (strictly H1 observed shop state; zero IDs, hashes, or outcomes). */
export function computePublicShopSignature(visible, ante, round) {
  const jokers = (visible?.jokers?.cards ?? []).map(c => `${c.key}:${c.cost?.sell ?? 0}:${c.value?.effect ?? ''}`);
  const shopCards = (visible?.shop?.cards ?? []).map(c => `${c.key}:${c.cost?.buy ?? 0}`);
  const vouchers = (visible?.vouchers?.cards ?? []).map(c => `${c.key}:${c.cost?.buy ?? 0}`);
  const packs = (visible?.packs?.cards ?? []).map(c => `${c.key}:${c.cost?.buy ?? 0}`);
  const usedVouchers = Array.isArray(visible?.used_vouchers)
    ? [...visible.used_vouchers].sort()
    : Object.keys(visible?.used_vouchers ?? {}).sort();
  return sha(JSON.stringify({
    ante,
    round,
    money: visible?.money ?? 0,
    rerollCost: visible?.round?.reroll_cost ?? 5,
    jokers,
    shopCards,
    vouchers,
    packs,
    usedVouchers,
    boss: visible?.blinds?.boss?.name ?? '',
  }));
}

/** Keep at most 1 prefix per `(seedKey, ante, round)` visit (minimum public hash) and exclude cross-seed identical public states. */
export function deduplicateB2TrainPrefixes(records) {
  const visitMap = new Map();
  for (const rec of records) {
    const seedKey = `crn:${rec.runKey}`;
    const vk = `${seedKey}|A${rec.ante}|R${rec.round}`;
    const pubHash = computePublicShopSignature(rec.rootSnapshot?.visible, rec.ante, rec.round);
    let arr = visitMap.get(vk);
    if (!arr) {
      arr = [];
      visitMap.set(vk, arr);
    }
    arr.push({ rec, seedKey, pubHash });
  }
  const perVisit = [];
  for (const [, arr] of [...visitMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    arr.sort((a, b) => a.pubHash.localeCompare(b.pubHash) || a.rec.prefixId.localeCompare(b.rec.prefixId));
    perVisit.push(arr[0]);
  }
  const seedsPerPubHash = new Map();
  for (const item of perVisit) {
    let set = seedsPerPubHash.get(item.pubHash);
    if (!set) {
      set = new Set();
      seedsPerPubHash.set(item.pubHash, set);
    }
    set.add(item.seedKey);
  }
  const kept = [];
  let crossSeedExcluded = 0;
  for (const item of perVisit) {
    if (seedsPerPubHash.get(item.pubHash).size > 1) {
      crossSeedExcluded++;
      continue;
    }
    kept.push(item);
  }
  return {
    kept,
    rawCount: records.length,
    uniqueVisits: perVisit.length,
    multiVisitDropped: records.length - perVisit.length,
    crossSeedExcluded,
  };
}

/** Extract exact production `features-b2-5` vectors, regimeMix, and `J` adjustments using the frozen B2 prior. */
export function extractB2FeaturesForState(state, options = {}) {
  const priorModel = options.priorModel ?? UTILITY_MODEL_V2_1_BT;
  const profile = options.profile ?? resolveShopPolicyProfile({
    policy: B2_DEV_SHOP_POLICY_PROFILE.id,
    b2Flags: { btRecalibrated: false, revealContinuation: false },
    consumer: 'sweep',
  });
  const simOpts = buildSelectiveSimOptionsForProfile(profile, {
    computeContributions: 'none',
    ...(options.now ? { now: options.now } : {}),
  });
  // Preserve exact N=32, K=4 production simulation while avoiding CPU-speed nondeterminism offline.
  const evalOpts = {
    ...simOpts,
    model: priorModel,
    pass1Model: priorModel,
    selectiveSim: simOpts.selectiveSim && typeof simOpts.selectiveSim === 'object'
      ? { ...simOpts.selectiveSim, budgetMs: options.budgetMs ?? 9999 }
      : simOpts.selectiveSim,
  };
  const res = assessShopWithSelectiveSim(state, evalOpts);
  const mix = res.regimeMix ?? {
    survival: res.regime === 'survival' ? 1 : 0,
    growth: res.regime === 'growth' ? 1 : 0,
    endgame: res.regime === 'endgame' ? 1 : 0,
  };
  const otherRegime = mix.endgame > 0 || res.regime === 'endgame' ? 'endgame' : 'growth';
  const params = res.regimeMix
    ? interpolateRegimeParams(priorModel, { survival: mix.survival, otherRegime })
    : priorModel.regimes[res.regime];

  const byId = {};
  for (const item of res.ranked) {
    const rawBaseUtility = scoreFeatureVectorWithParams(item.features, params, false);
    const baseUtility = Number(rawBaseUtility.toFixed(4));
    const J = Number((item.score - baseUtility).toFixed(6));
    byId[item.candidate.action.actionId] = {
      kind: item.candidate.action.kind,
      values: item.features.values,
      knownFlags: item.features.knownFlags,
      J,
      priorScore: item.score,
      rawBaseUtility,
      marginOverHold: item.marginOverHold,
    };
  }
  return {
    regime: res.regime,
    regimeMix: mix,
    otherRegime,
    holdThreshold: res.effectiveHoldThreshold ?? priorModel.regimes[res.regime].holdThreshold,
    selectedActionId: res.selectedAction.actionId,
    scenario: res.selectiveSim.scenario,
    eligibleOrder: res.ranked.map(r => r.candidate.action.actionId),
    byId,
    assessment: res,
  };
}

/** Build a single regime-mixed feature difference vector `[s_surv * ΔF, s_growth * ΔF, s_endgame * ΔF]`. */
export function buildB2DiffVector(featA, featB, regimeMix) {
  const D = B2_ACTIVE_FEATURE_KEYS.length;
  const diff = new Float64Array(B2_REGIMES.length * D);
  const m = [regimeMix.survival, regimeMix.growth, regimeMix.endgame];
  let nonZero = false;
  for (let k = 0; k < D; k++) {
    const key = B2_ACTIVE_FEATURE_KEYS[k];
    const dv = (featA.values[key] ?? 0) - (featB.values[key] ?? 0);
    if (Math.abs(dv) <= 1e-9) continue;
    nonZero = true;
    for (let r = 0; r < B2_REGIMES.length; r++) {
      if (m[r] > 0) diff[r * D + k] = m[r] * dv;
    }
  }
  const dJ = Number(((featA.J ?? 0) - (featB.J ?? 0)).toFixed(6));
  if (!nonZero && Math.abs(dJ) <= 1e-9) return null;
  return { diff, dJ };
}

/** Normalize pair weights first within each seed, then average uniformly across unique seeds. */
export function normalizeB2PairsPerSeed(rawPairs) {
  const sumBySeed = new Map();
  for (const p of rawPairs) {
    sumBySeed.set(p.seedKey, (sumBySeed.get(p.seedKey) ?? 0) + p.rawWeight);
  }
  const nSeeds = sumBySeed.size || 1;
  return rawPairs.map(p => ({
    ...p,
    weight: p.rawWeight / (sumBySeed.get(p.seedKey) * nSeeds),
  }));
}

/** Form CRN discordant A8-victory pairs `(a, b)` with `y = (n_+ + 0.5) / (n_+ + n_- + 1)` and per-seed normalization. */
export function buildB2CrnPairs(extractedExamples, options = {}) {
  const allBranchPairs = options.allBranchPairs !== false;
  const raw = [];
  for (const ex of extractedExamples) {
    const br = ex.branches ?? [];
    const pairs = [];
    if (allBranchPairs) {
      for (let i = 0; i < br.length; i++) {
        for (let j = i + 1; j < br.length; j++) pairs.push([br[i], br[j]]);
      }
    } else {
      const pi0 = br.find(b => b.actionId === ex.pi0ActionId) ?? br[0];
      for (const b of br) {
        if (b.actionId !== pi0.actionId) pairs.push([pi0, b]);
      }
    }
    for (const [a, b] of pairs) {
      const wa = a.perWorldWins ?? [];
      const wb = b.perWorldWins ?? [];
      const nW = Math.min(wa.length, wb.length);
      let np = 0;
      let nm = 0;
      for (let w = 0; w < nW; w++) {
        if (wa[w] > wb[w]) np++;
        else if (wb[w] > wa[w]) nm++;
      }
      const disc = np + nm;
      if (disc <= 0) continue;
      const fa = ex.featuresById[a.actionId];
      const fb = ex.featuresById[b.actionId];
      if (!fa || !fb) continue;
      const built = buildB2DiffVector(fa, fb, ex.regimeMix);
      if (!built) continue;
      raw.push({
        seedKey: ex.seedKey,
        prefixId: ex.prefixId,
        actionA: a.actionId,
        actionB: b.actionId,
        regime: ex.regime,
        diff: built.diff,
        dJ: built.dJ,
        nPos: np,
        nNeg: nm,
        discordances: disc,
        y: (np + 0.5) / (disc + 1),
        rawWeight: disc,
        hardWinner: np > nm ? 1 : (nm > np ? 0 : 0.5),
      });
    }
  }
  return normalizeB2PairsPerSeed(raw);
}

/** Load, validate, deduplicate, and extract `features-b2-5` for all authorized `split=train` CRN files. */
export function loadAndExtractB2TrainCorpus(options = {}) {
  const crnPaths = (options.crnPaths?.length ? options.crnPaths : DEFAULT_B2_CRN_FILES)
    .map(p => resolve(p))
    .filter(p => existsSync(p));
  if (crnPaths.length === 0) {
    throw new Error('No se encontraron archivos CRN autorizados en split=train.');
  }
  const rawRecords = [];
  const corpusHash = createHash('sha256');
  for (const p of crnPaths) {
    const content = readFileSync(p, 'utf8');
    corpusHash.update(content);
    for (const line of content.split(/\r?\n/u)) {
      if (!line) continue;
      rawRecords.push(JSON.parse(line));
    }
  }
  validateB2TrainRecords(rawRecords);
  const dedup = deduplicateB2TrainPrefixes(rawRecords);
  const extracted = [];
  for (const item of dedup.kept) {
    const rec = item.rec;
    const { state } = adaptLiveState(rec.rootSnapshot.visible, rec.rootSnapshot.tracker, { phaseA: 'A2-2b' });
    const info = extractB2FeaturesForState(state, { priorModel: options.priorModel ?? UTILITY_MODEL_V2_1_BT });
    const branches = [];
    for (const b of rec.branches ?? []) {
      if (!info.byId[b.actionId]) continue;
      branches.push({
        actionId: b.actionId,
        actionKind: b.actionKind,
        role: b.role,
        category: b.category,
        nWorlds: b.nWorlds,
        wins: b.wins,
        perWorldWins: b.perWorldWins,
      });
    }
    if (branches.length < 2) continue;
    const featuresById = Object.fromEntries(branches.map(b => [b.actionId, info.byId[b.actionId]]));
    if (info.byId.hold) featuresById.hold = info.byId.hold;
    extracted.push({
      source: rec.splitName,
      prefixId: rec.prefixId,
      seedKey: item.seedKey,
      pubHash: item.pubHash,
      ante: rec.ante,
      round: rec.round,
      regime: info.regime,
      regimeMix: info.regimeMix,
      otherRegime: info.otherRegime,
      holdThreshold: info.holdThreshold,
      pi0ActionId: rec.pi0ActionId,
      priorSelectedActionId: info.selectedActionId,
      branches,
      featuresById,
    });
  }
  return {
    corpusHash: corpusHash.digest('hex').slice(0, 16),
    crnPaths,
    dedupStats: {
      rawPrefixes: dedup.rawCount,
      uniqueVisits: dedup.uniqueVisits,
      multiVisitDropped: dedup.multiVisitDropped,
      crossSeedExcluded: dedup.crossSeedExcluded,
      extractedExamples: extracted.length,
    },
    examples: extracted,
  };
}

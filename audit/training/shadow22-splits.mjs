/** Frozen disjoint Shadow 2.2 seed splits manifest generator and validator.
 * Keeps `evaluation/seed-splits.json` untouched while reserving:
 * - `train_core` (100 seeds, 5 grouped folds x 20, prefix TR23)
 * - `train_cal`  (20 seeds, pure pi_0 epsilon=0 calibration/refutation, prefix TR23)
 * - `val_new`    (50 seeds, SEALED virgin generalization check, prefix VN5A)
 * Never logs or prints raw seeds from `exam-100` or sealed `val_new`. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_SPLITS_PATH, loadSeedSplits } from '../decision-bank/seed-splits.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_SHADOW22_SPLITS_PATH = resolve(REPO, 'audit', 'training', 'data', 'shadow22-splits.json');
export const DEFAULT_PHASE22_SEEDS_PATH = resolve(REPO, 'audit', 'training', 'data', 'phase22-train-seeds.json');

// Same unambiguous Balatro keyboard alphabet as seed-splits.mjs (no 0/O/I).
const SEED_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ123456789';

const sha = str => createHash('sha256').update(String(str)).digest('hex');

function collectExternalReservedSeeds({
  baseSplitsPath = DEFAULT_SPLITS_PATH,
  phase22Path = DEFAULT_PHASE22_SEEDS_PATH,
} = {}) {
  const reserved = new Map();
  const base = loadSeedSplits(baseSplitsPath);
  for (const [splitName, list] of Object.entries(base.splits)) {
    for (const seed of list) reserved.set(String(seed).trim().toUpperCase(), `base:${splitName}`);
  }
  if (existsSync(phase22Path)) {
    const p22 = JSON.parse(readFileSync(phase22Path, 'utf8'));
    for (const list of Object.values(p22.ports ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const seed of list) reserved.set(String(seed).trim().toUpperCase(), 'phase22:train');
    }
  }
  return { reserved, baseIntegrityHash: base.integrityHash };
}

function generateDeterministicSeeds(prefix, count, salt, forbidden) {
  const out = [];
  let counter = 0;
  while (out.length < count) {
    const digest = createHash('sha256').update(`${salt}:${counter++}`).digest();
    let suffix = '';
    for (let k = 0; k < 8 - prefix.length; k++) {
      suffix += SEED_ALPHABET[digest[k] % SEED_ALPHABET.length];
    }
    const candidate = `${prefix}${suffix}`;
    if (!forbidden.has(candidate)) {
      forbidden.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

export function buildShadow22SplitsPayload(options = {}) {
  const { reserved, baseIntegrityHash } = collectExternalReservedSeeds(options);
  const seen = new Set(reserved.keys());

  const trainCore = generateDeterministicSeeds('TR23', 100, 'balatro-advisor-shadow22-train-core-100-v1', seen);
  const trainCal = generateDeterministicSeeds('TR23', 20, 'balatro-advisor-shadow22-train-cal-20-v1', seen);
  const valNew = generateDeterministicSeeds('VN5A', 50, 'balatro-advisor-shadow22-val-new-50-v1', seen);

  const trainCoreFolds = {};
  for (let f = 0; f < 5; f++) {
    trainCoreFolds[`fold_${f}`] = trainCore.slice(f * 20, (f + 1) * 20);
  }

  const splits = {
    train_core: trainCore,
    train_cal: trainCal,
    val_new: valNew,
  };
  const integrityHash = sha(JSON.stringify({ splits, train_core_folds: trainCoreFolds }));

  return {
    version: 'shadow22-splits-1',
    createdAt: '2026-12-22T00:00:00Z',
    profile: { deck: 'BLUE', stake: 'WHITE' },
    disjointFromBaseSplitsHash: baseIntegrityHash,
    sealPolicy: {
      groupBySeed: true,
      trainCalPurePi0Only: true,
      valNewSealed: true,
      examSealed: true,
      notes: 'train_core (100, 5x20 folds) para entrenamiento/contrafactuales; train_cal (20) estrictamente a epsilon=0 con pi_0 puro; val_new (50) SELLADO para una unica confirmacion virgen tras val-50. Disjunto de evaluation/seed-splits.json y phase22-train-seeds.json.',
    },
    splits,
    train_core_folds: trainCoreFolds,
    integrityHash,
  };
}

export function validateShadow22Splits(payload, options = {}) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || !payload.splits || !payload.train_core_folds) {
    return { ok: false, errors: ['Faltan splits o train_core_folds en shadow22-splits.json.'] };
  }
  const { splits, train_core_folds: folds } = payload;
  const expectedHash = sha(JSON.stringify({ splits, train_core_folds: folds }));
  if (payload.integrityHash !== expectedHash) {
    errors.push(`integrityHash inválido: esperado ${expectedHash}, recibido ${payload.integrityHash}`);
  }
  if (!payload.sealPolicy?.valNewSealed) {
    errors.push('sealPolicy.valNewSealed debe permanecer true.');
  }

  const expectedSpec = [
    ['train_core', 100, 'TR23'],
    ['train_cal', 20, 'TR23'],
    ['val_new', 50, 'VN5A'],
  ];

  const { reserved } = collectExternalReservedSeeds(options);
  const internalOwner = new Map();

  for (const [name, exactCount, prefix] of expectedSpec) {
    const list = splits[name];
    if (!Array.isArray(list) || list.length !== exactCount) {
      errors.push(`Split ${name} requiere exactamente ${exactCount} semillas.`);
      continue;
    }
    for (let i = 0; i < list.length; i++) {
      const seed = list[i];
      const maskedRef = name === 'val_new' ? `${name}[${i}]#${sha(seed).slice(0, 8)}` : `${name}[${i}]`;
      if (typeof seed !== 'string' || !/^[A-Z0-9]{8}$/.test(seed) || !seed.startsWith(prefix)) {
        errors.push(`Formato/prefijo inválido en ${maskedRef} (esperado prefijo ${prefix}).`);
      }
      if (internalOwner.has(seed)) {
        errors.push(`Solapamiento interno en ${maskedRef} con ${internalOwner.get(seed)}.`);
      } else {
        internalOwner.set(seed, name);
      }
      if (reserved.has(seed)) {
        // Never print raw seed values to avoid leaking exam-100 or val_new.
        errors.push(`Solapamiento externo en ${maskedRef} con ${reserved.get(seed)}.`);
      }
    }
  }

  // Verify 5x20 grouped folds partition train_core exactly.
  const foldSeeds = [];
  for (let f = 0; f < 5; f++) {
    const fold = folds[`fold_${f}`];
    if (!Array.isArray(fold) || fold.length !== 20) {
      errors.push(`train_core_folds.fold_${f} requiere exactamente 20 semillas.`);
      continue;
    }
    foldSeeds.push(...fold);
  }
  if (foldSeeds.length !== 100 || new Set(foldSeeds).size !== 100) {
    errors.push('train_core_folds debe particionar exactamente las 100 semillas únicas de train_core.');
  } else if (Array.isArray(splits.train_core)) {
    const coreSet = new Set(splits.train_core);
    if (!foldSeeds.every(s => coreSet.has(s))) {
      errors.push('train_core_folds contiene semillas fuera de splits.train_core.');
    }
  }

  return { ok: errors.length === 0, errors };
}

export function loadShadow22Splits(path = DEFAULT_SHADOW22_SPLITS_PATH, options = {}) {
  const payload = JSON.parse(readFileSync(path, 'utf8'));
  const check = validateShadow22Splits(payload, options);
  if (!check.ok) {
    throw new Error(`shadow22-splits.json inválido:\n${check.errors.join('\n')}`);
  }
  return payload;
}

export function resolveShadow22Split(seed, payload) {
  if (!seed) return null;
  const norm = String(seed).trim().toUpperCase();
  for (const name of ['train_core', 'train_cal', 'val_new']) {
    if (payload.splits[name]?.includes(norm)) return name;
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const payload = buildShadow22SplitsPayload();
  const check = validateShadow22Splits(payload);
  if (!check.ok) throw new Error(check.errors.join('\n'));
  mkdirSync(dirname(DEFAULT_SHADOW22_SPLITS_PATH), { recursive: true });
  writeFileSync(DEFAULT_SHADOW22_SPLITS_PATH, JSON.stringify(payload, null, 2) + '\n');
  console.log(JSON.stringify({
    ok: true,
    path: DEFAULT_SHADOW22_SPLITS_PATH,
    integrityHash: payload.integrityHash,
    counts: {
      train_core: payload.splits.train_core.length,
      train_core_folds: Object.fromEntries(Object.entries(payload.train_core_folds).map(([k, v]) => [k, v.length])),
      train_cal: payload.splits.train_cal.length,
      val_new: payload.splits.val_new.length,
    },
    valNewSealed: payload.sealPolicy.valNewSealed,
  }, null, 2));
}

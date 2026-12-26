/** Frozen disjoint seed split generator, validator, and seed->split resolver. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_SPLITS_PATH = resolve(REPO, 'evaluation', 'seed-splits.json');

export const HISTORICAL_TRAIN_SEEDS = Object.freeze([
  'LIVE1A01', 'LIVE1B02', 'LIVE1C03', 'LIVE1D04', 'LIVE1E05',
  'WHITE2A1', 'WHITE2B2', 'WHITE2C3', 'WHITE2D4', 'WHITE2E5',
  'WHITE3A1', 'WHITE3B2', 'WHITE3C3', 'WHITE3D4', 'WHITE3E5',
  'WHITE4A1', 'WHITE4B2', 'WHITE4C3', 'WHITE4D4', 'WHITE4E5',
  'WHITE5A1', 'WHITE5B2', 'WHITE5C3', 'WHITE5D4', 'WHITE5E5',
]);

/** Frozen Replay50 development batch (audit/competition/runs/replay50-pr2b1-clean). Disjoint from val-50/exam-100. */
export const REPLAY50_DEV_SEEDS = Object.freeze([
  '2CVFWB48', '2G5XSCRU', '2UAGHR62', '3T8LGY7S', '4PPGEHHM',
  '578337T4', '6EYNQ82B', '6JFTEFRX', '6WX7YT9F', '78QA8GHE',
  '8DEAC8L3', '8PD2463P', '953EWEKR', 'A75D4EEN', 'AJL7LCXX',
  'AVT65S33', 'B5TQR2U3', 'BAJUDHNN', 'BER3LEWU', 'BJF87T34',
  'C6MQL8AS', 'E5WL4JQ6', 'E6242SB2', 'EN57U7TM', 'FDZYJX5H',
  'FHN3A8ZF', 'FJ54AWCB', 'FJYPXGXY', 'G8B9EDKE', 'GJTXLZLL',
  'H4T6KY72', 'HEKGDSV4', 'JXMZPZAS', 'K9G9BQ2E', 'KJYN9SC3',
  'LTV3FZJK', 'M4ZNSKWV', 'MH5JDFJM', 'P2NLJM2L', 'PU8SFDJY',
  'QN7DV3EL', 'RQYJFAT8', 'SDZEUPDH', 'SLYYLEGV', 'TGCEQ5K7',
  'TRS3AWRB', 'WK5RLDBQ', 'WP556CWE', 'Z79CZJCA', 'ZJ8LXE6Q',
]);

export const REPLAY50_DEV_SEED_SET = new Set(REPLAY50_DEV_SEEDS);

// Omit 0/O/I to avoid visual or Balatro UI keyboard ambiguity; max 8 uppercase alphanumeric chars.
const SEED_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ123456789';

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

export function buildSeedSplitsPayload() {
  const seen = new Set(HISTORICAL_TRAIN_SEEDS);
  const dev = generateDeterministicSeeds('DV2A', 20, 'balatro-advisor-dev-20-v1', seen);
  const val = generateDeterministicSeeds('VL5A', 50, 'balatro-advisor-val-50-v1', seen);
  const exam = generateDeterministicSeeds('EX8A', 100, 'balatro-advisor-exam-100-v1', seen);
  const splits = {
    historical_train: [...HISTORICAL_TRAIN_SEEDS],
    dev,
    val,
    exam,
  };
  const integrityHash = createHash('sha256').update(JSON.stringify(splits)).digest('hex');
  return {
    version: 'seed-splits-1',
    createdAt: '2026-12-20T00:00:00Z',
    profile: { deck: 'BLUE', stake: 'WHITE' },
    sealPolicy: {
      groupBySeed: true,
      examSealed: true,
      allowInconclusive: true,
      notes: 'Todas las repeticiones de una misma semilla pertenecen al mismo split. exam-100 está sellado: nunca adaptar políticas repetidamente contra exam-100.',
    },
    splits,
    integrityHash,
  };
}

export function validateSeedSplits(payload, extraHistoricalSeeds = []) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || !payload.splits) {
    return { ok: false, errors: ['Falta objeto splits en seed-splits.json.'] };
  }
  const { splits } = payload;
  const required = [
    ['historical_train', 25],
    ['dev', 20],
    ['val', 50],
    ['exam', 100],
  ];
  const expectedHash = createHash('sha256').update(JSON.stringify(splits)).digest('hex');
  if (payload.integrityHash !== expectedHash) {
    errors.push(`integrityHash inválido: esperado ${expectedHash}, recibido ${payload.integrityHash}`);
  }
  const owner = new Map();
  for (const [name, minCount] of required) {
    const list = splits[name];
    if (!Array.isArray(list) || list.length < minCount) {
      errors.push(`Split ${name} requiere al menos ${minCount} semillas.`);
      continue;
    }
    for (const seed of list) {
      if (typeof seed !== 'string' || !/^[A-Z0-9]{4,8}$/.test(seed)) {
        errors.push(`Semilla inválida en ${name}: ${seed}`);
      }
      if (owner.has(seed)) {
        errors.push(`Solapamiento de semilla ${seed} entre ${owner.get(seed)} y ${name}.`);
      } else {
        owner.set(seed, name);
      }
    }
  }
  for (const seed of extraHistoricalSeeds) {
    const existing = owner.get(seed);
    if (existing && existing !== 'historical_train') {
      errors.push(`Semilla histórica ${seed} contamina el split ${existing}.`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function loadSeedSplits(path = DEFAULT_SPLITS_PATH) {
  const payload = JSON.parse(readFileSync(path, 'utf8'));
  const check = validateSeedSplits(payload);
  if (!check.ok) {
    throw new Error(`seed-splits.json inválido:\n${check.errors.join('\n')}`);
  }
  return payload;
}

export function resolveSeedSplit(seed, splitsPayload) {
  if (!seed) return 'train';
  const normalized = String(seed).trim().toUpperCase();
  const { splits } = splitsPayload;
  if (splits.dev.includes(normalized) || REPLAY50_DEV_SEED_SET.has(normalized)) return 'dev';
  if (splits.val.includes(normalized)) return 'val';
  if (splits.exam.includes(normalized)) return 'exam';
  return 'train';
}

export function allKnownSplitSeeds(splitsPayload) {
  const { splits } = splitsPayload;
  return [
    ...(splits.historical_train ?? []),
    ...(splits.dev ?? []),
    ...(splits.val ?? []),
    ...(splits.exam ?? []),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const payload = buildSeedSplitsPayload();
  const check = validateSeedSplits(payload);
  if (!check.ok) throw new Error(check.errors.join('\n'));
  if (process.argv.includes('--init')) {
    writeFileSync(DEFAULT_SPLITS_PATH, JSON.stringify(payload, null, 2) + '\n');
  }
  console.log(JSON.stringify({
    path: DEFAULT_SPLITS_PATH,
    counts: Object.fromEntries(Object.entries(payload.splits).map(([k, v]) => [k, v.length])),
    integrityHash: payload.integrityHash,
  }, null, 2));
}

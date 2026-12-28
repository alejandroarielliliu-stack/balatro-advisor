/** Sync and verify Balatro Advisor's git-tracked BalatroBot v1.5.2 Lua patch overlay
 * against the local ignored runtime (.browser-runtime/balatro-api/mods-1221 + slots). */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const PATCH_ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(PATCH_ROOT, '..', '..');
const MANIFEST_PATH = path.join(PATCH_ROOT, 'manifest.json');
const FILES_ROOT = path.join(PATCH_ROOT, 'files');

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function loadPatchManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
}

/** Verify that every file in tools/balatrobot-patch/files matches manifest.patchedSha256. */
export function verifyOverlayIntegrity(manifest = loadPatchManifest()) {
  const errors = [];
  for (const entry of manifest.files) {
    const srcPath = path.join(FILES_ROOT, entry.path);
    if (!existsSync(srcPath)) {
      errors.push(`Missing overlay file: ${entry.path}`);
      continue;
    }
    const actual = sha256File(srcPath);
    if (actual !== entry.patchedSha256) {
      errors.push(`Overlay hash mismatch for ${entry.path}: expected ${entry.patchedSha256}, got ${actual}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Discover all BalatroBot mod targets inside a runtime dir (base mods-1221 + every port slot). */
export function discoverTargets(runtimeDir) {
  const targets = [];
  const baseMod = path.join(runtimeDir, 'mods-1221', 'balatrobot');
  if (existsSync(baseMod)) {
    targets.push({ label: 'mods-1221', dir: baseMod });
  }
  const slotsDir = path.join(runtimeDir, 'slots');
  if (existsSync(slotsDir)) {
    const entries = readdirSync(slotsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      const slotMod = path.join(slotsDir, d.name, 'mods-1221', 'balatrobot');
      if (existsSync(slotMod)) {
        targets.push({ label: `slots/${d.name}`, dir: slotMod });
      }
    }
  }
  return targets;
}

/** Check or apply the git-tracked BalatroBot patch overlay to a runtime directory. */
export function syncBalatroBotPatch({
  runtimeDir = path.join(REPO_ROOT, '.browser-runtime', 'balatro-api'),
  apply = false,
  verifyUpstream = true,
} = {}) {
  const manifest = loadPatchManifest();
  const integrity = verifyOverlayIntegrity(manifest);
  if (!integrity.ok) {
    return {
      ok: false,
      patchVersion: manifest.patchVersion,
      runtimeDir,
      targets: [],
      errors: integrity.errors,
    };
  }

  const errors = [];
  const upstreamChecks = [];
  const upstreamDir = path.join(runtimeDir, 'mods', 'balatrobot');
  if (verifyUpstream && existsSync(upstreamDir)) {
    for (const entry of manifest.files) {
      const upPath = path.join(upstreamDir, entry.path);
      if (!existsSync(upPath)) {
        upstreamChecks.push({ path: entry.path, status: 'missing' });
        continue;
      }
      const actual = sha256File(upPath);
      const match = actual === entry.upstreamSha256;
      upstreamChecks.push({ path: entry.path, status: match ? 'ok' : 'mismatch', actual, expected: entry.upstreamSha256 });
      if (!match) {
        errors.push(`Upstream v1.5.2 baseline mismatch in mods/balatrobot/${entry.path}`);
      }
    }
  }

  const targets = discoverTargets(runtimeDir);
  if (targets.length === 0) {
    errors.push(`No mods-1221/balatrobot targets found under ${runtimeDir}`);
  }

  const targetReports = [];
  for (const target of targets) {
    const fileReports = [];
    for (const entry of manifest.files) {
      const srcPath = path.join(FILES_ROOT, entry.path);
      const dstPath = path.join(target.dir, entry.path);
      const existed = existsSync(dstPath);
      const beforeHash = existed ? sha256File(dstPath) : null;
      const alreadySynced = beforeHash === entry.patchedSha256;

      if (alreadySynced) {
        fileReports.push({ path: entry.path, status: 'synced' });
        continue;
      }

      if (apply) {
        mkdirSync(path.dirname(dstPath), { recursive: true });
        copyFileSync(srcPath, dstPath);
        const afterHash = sha256File(dstPath);
        if (afterHash !== entry.patchedSha256) {
          errors.push(`Post-copy hash mismatch for ${target.label}/${entry.path}`);
          fileReports.push({ path: entry.path, status: 'error' });
        } else {
          fileReports.push({ path: entry.path, status: existed ? 'updated' : 'created' });
        }
      } else {
        const reason = !existed ? 'missing' : beforeHash === entry.upstreamSha256 ? 'unpatched' : 'drifted';
        errors.push(`${target.label}/${entry.path} is ${reason}`);
        fileReports.push({ path: entry.path, status: reason });
      }
    }
    targetReports.push({ label: target.label, dir: target.dir, files: fileReports });
  }

  return {
    ok: errors.length === 0,
    patchVersion: manifest.patchVersion,
    mode: apply ? 'apply' : 'check',
    runtimeDir,
    upstreamChecks,
    targets: targetReports,
    errors,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      runtime: { type: 'string' },
      json: { type: 'boolean', default: false },
      'skip-upstream-check': { type: 'boolean', default: false },
    },
  });

  if (values.apply && values.check) {
    console.error('Use either --apply or --check (not both).');
    process.exit(2);
  }

  const report = syncBalatroBotPatch({
    runtimeDir: values.runtime ? path.resolve(values.runtime) : undefined,
    apply: Boolean(values.apply),
    verifyUpstream: !values['skip-upstream-check'],
  });

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[balatrobot-patch ${report.patchVersion}] mode=${report.mode} ok=${report.ok}`);
    for (const t of report.targets) {
      const counts = t.files.reduce((acc, f) => {
        acc[f.status] = (acc[f.status] || 0) + 1;
        return acc;
      }, {});
      console.log(`  - ${t.label}: ${JSON.stringify(counts)}`);
    }
    if (report.errors.length > 0) {
      for (const e of report.errors) console.error(`  ! ${e}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}

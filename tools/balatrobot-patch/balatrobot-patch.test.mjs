import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  discoverTargets,
  loadPatchManifest,
  sha256File,
  syncBalatroBotPatch,
  verifyOverlayIntegrity,
} from './apply.mjs';

const PATCH_ROOT = path.dirname(fileURLToPath(import.meta.url));
const FILES_ROOT = path.join(PATCH_ROOT, 'files');

test('overlay manifest integrity matches every git-tracked patched Lua file (LF normalized)', () => {
  const manifest = loadPatchManifest();
  assert.equal(manifest.upstream.tag, 'v1.5.2');
  assert.equal(manifest.files.length, 7);

  const integrity = verifyOverlayIntegrity(manifest);
  assert.equal(integrity.ok, true, integrity.errors.join('\n'));

  for (const entry of manifest.files) {
    const content = readFileSync(path.join(FILES_ROOT, entry.path), 'utf8');
    assert.equal(content.includes('\r\n'), false, `${entry.path} must use LF line endings`);
  }
});

test('patched Lua endpoints include all required vanilla-parity guards', () => {
  const buyLua = readFileSync(path.join(FILES_ROOT, 'src/lua/endpoints/buy.lua'), 'utf8');
  assert.match(buyLua, /use\s*=\s*\{/);
  assert.match(buyLua, /can_use_consumeable\(false,\s*true\)/);
  assert.match(buyLua, /id\s*=\s*"buy_and_use"/);
  assert.match(buyLua, /edition\.negative/);
  assert.match(buyLua, /SMODS\.OPENED_BOOSTER/);
  assert.match(buyLua, /center\.draw_hand\s*==\s*true/);
  assert.doesNotMatch(buyLua, /pack_key\s*==\s*"Tarot"\s*or\s*pack_key\s*==\s*"Spectral"/);

  const sellLua = readFileSync(path.join(FILES_ROOT, 'src/lua/endpoints/sell.lua'), 'utf8');
  assert.match(sellLua, /requires_state\s*=\s*\{[^}]*G\.STATES\.SMODS_BOOSTER_OPENED/);
  assert.match(sellLua, /is_eternal/);
  assert.match(sellLua, /locks\.selling_card/);

  const packLua = readFileSync(path.join(FILES_ROOT, 'src/lua/endpoints/pack.lua'), 'utf8');
  assert.match(packLua, /edition\.negative/);
  assert.match(packLua, /G\.GAME\.PACK_INTERRUPT/);
  assert.match(packLua, /chained booster opened/);
  assert.match(packLua, /opened_booster_needs_hand/);
  assert.doesNotMatch(packLua, /pack_key\s*==\s*"Tarot"\s*or\s*pack_key\s*==\s*"Spectral"/);

  const skipLua = readFileSync(path.join(FILES_ROOT, 'src/lua/endpoints/skip.lua'), 'utf8');
  assert.match(skipLua, /skip_dispatch_done/);
  assert.match(skipLua, /boss_reroll/);
  assert.match(skipLua, /G\.STATES\.SMODS_BOOSTER_OPENED/);
  assert.match(skipLua, /opened_booster_needs_hand/);
  assert.doesNotMatch(skipLua, /pack_key\s*==\s*"Tarot"\s*or\s*pack_key\s*==\s*"Spectral"/);

  const gsLua = readFileSync(path.join(FILES_ROOT, 'src/lua/utils/gamestate.lua'), 'utf8');
  assert.match(gsLua, /blind_config\.key\s*==\s*"bl_ox"/);
  assert.match(gsLua, /most_played_poker_hand/);
});

test('syncBalatroBotPatch detects drift, applies to base + all slots, and passes check cleanly', () => {
  const manifest = loadPatchManifest();
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'balatrobot-patch-test-'));
  try {
    const baseMod = path.join(tempRoot, 'mods-1221', 'balatrobot');
    const slotA = path.join(tempRoot, 'slots', 'port-12347', 'mods-1221', 'balatrobot');
    const slotB = path.join(tempRoot, 'slots', 'port-12348', 'mods-1221', 'balatrobot');
    for (const dir of [baseMod, slotA, slotB]) {
      mkdirSync(path.join(dir, 'src/lua/endpoints'), { recursive: true });
      mkdirSync(path.join(dir, 'src/lua/utils'), { recursive: true });
      for (const entry of manifest.files) {
        writeFileSync(path.join(dir, entry.path), '-- stale upstream stub\n', 'utf8');
      }
    }

    const targets = discoverTargets(tempRoot);
    assert.deepEqual(
      targets.map((t) => t.label),
      ['mods-1221', 'slots/port-12347', 'slots/port-12348'],
    );

    const checkBefore = syncBalatroBotPatch({ runtimeDir: tempRoot, apply: false, verifyUpstream: false });
    assert.equal(checkBefore.ok, false);
    assert.equal(checkBefore.errors.length, manifest.files.length * 3);

    const applied = syncBalatroBotPatch({ runtimeDir: tempRoot, apply: true, verifyUpstream: false });
    assert.equal(applied.ok, true, applied.errors.join('\n'));
    assert.equal(applied.targets.length, 3);
    for (const t of applied.targets) {
      assert.ok(t.files.every((f) => f.status === 'updated'));
    }

    const checkAfter = syncBalatroBotPatch({ runtimeDir: tempRoot, apply: false, verifyUpstream: false });
    assert.equal(checkAfter.ok, true, checkAfter.errors.join('\n'));
    for (const t of checkAfter.targets) {
      assert.ok(t.files.every((f) => f.status === 'synced'));
    }
    for (const entry of manifest.files) {
      assert.equal(sha256File(path.join(slotB, entry.path)), entry.patchedSha256);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

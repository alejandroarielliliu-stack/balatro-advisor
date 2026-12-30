import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const launcher = fileURLToPath(new URL('../../tools/balatro-api.ps1', import.meta.url));
const readMethods = new Set(['health', 'gamestate']);
const playMethods = new Set([
  'start', 'select', 'skip', 'play', 'discard', 'cash_out', 'buy',
  'sell', 'next_round', 'pack', 'use', 'reroll', 'rearrange', 'menu',
]);
const validBackends = new Set(['balatrobot', 'jackdaw']);

export function parseBackend(value = 'balatrobot') {
  const normalized = String(value ?? 'balatrobot').trim().toLowerCase();
  if (!validBackends.has(normalized)) {
    throw new Error(`--backend debe ser 'balatrobot' o 'jackdaw' (recibido: ${value}).`);
  }
  return normalized;
}

export function parsePort(value = 12346) {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      !/^[0-9]{1,5}$/.test(String(value)) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error('--port debe ser un entero entre 1 y 65535.');
  }
  return Number(value);
}

// El mismo lanzador comprueba PID, ejecutable, hora de inicio y listener de cada puerto.
export function controlPrivateGame(action, port, extra = [], options = {}) {
  return execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-File', launcher, '-Action', action, '-Port', String(parsePort(port)), ...extra,
  ], { windowsHide: true, encoding: 'utf8', ...options });
}

export function resetToMenu(port) {
  controlPrivateGame('rpc', port, ['-Method', 'menu'], { timeout: 35_000 });
}

export function openPrivateGame({ readOnly = true, verifyCacheMs = 10_000, port = 12346, backend = 'balatrobot' } = {}) {
  port = parsePort(port);
  backend = parseBackend(backend);
  const skipVerify = backend === 'jackdaw';
  const endpoint = `http://127.0.0.1:${port}/`;
  let requestId = 0;
  let lastVerifiedAt = 0;
  return async function rpc(method, params = {}, { timeoutMs = 45000 } = {}) {
    if (!readMethods.has(method) && (readOnly || !playMethods.has(method))) {
      throw new Error('Método fuera del modo seleccionado: ' + method);
    }
    if (!skipVerify) {
      const now = Date.now();
      if (!lastVerifiedAt || now - lastVerifiedAt >= verifyCacheMs) {
        controlPrivateGame('verify', port, [], { timeout: 12_000 });
        lastVerifiedAt = now;
      }
    }
    const id = ++requestId;
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastVerifiedAt = 0;
      throw error;
    }
    if (!response.ok) {
      lastVerifiedAt = 0;
      throw new Error('HTTP ' + response.status + ' en ' + method);
    }
    const body = await response.json();
    assert.equal(body.id, id, 'Identificador RPC inesperado.');
    if (body.error) {
      throw new Error(method + ': ' + (body.error.message ?? 'error RPC') + ' (' + body.error.code + ')');
    }
    return body.result;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { port: { type: 'string' } } });
  const port = parsePort(values.port);
  const rpc = openPrivateGame({ port });
  console.log(JSON.stringify({ port, health: await rpc('health') }));
}

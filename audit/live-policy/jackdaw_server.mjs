/** Managed lifecycle helper for isolated `tools/jackdaw-rpc-server.py` processes. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_SCRIPT = resolve(REPO, 'tools', 'jackdaw-rpc-server.py');

export function resolveJackdawPython(explicitPath = null) {
  const candidates = [
    explicitPath,
    process.env.JACKDAW_PYTHON,
    resolve(REPO, '.venv-jackdaw', 'Scripts', 'python.exe'),
    resolve(REPO, '.venv-jackdaw', 'bin', 'python'),
    'python',
  ].filter(Boolean);
  for (const cand of candidates) {
    if (cand === 'python' || existsSync(cand)) return cand;
  }
  return 'python';
}

async function probeHealth(endpoint, timeoutMs = 1500) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'health', params: {} }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return body?.result?.status === 'ok';
}

/** Spawn an isolated Jackdaw JSON-RPC server on `host:port` and wait for `health`.
 * `stop()` terminates ONLY this child PID. */
export async function startJackdawServer({
  port = 12399,
  host = '127.0.0.1',
  unlockProfile = 'initially_unlocked',
  debug = false,
  pythonPath = null,
  startupTimeoutMs = 15_000,
} = {}) {
  const py = resolveJackdawPython(pythonPath);
  const args = [
    SERVER_SCRIPT,
    '--host', String(host),
    '--port', String(port),
    '--unlock-profile', String(unlockProfile),
  ];
  if (debug) args.push('--debug');

  let stderr = '';
  let stdout = '';
  const child = spawn(py, args, {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', d => { stdout += d.toString(); });
  child.stderr.on('data', d => { stderr += d.toString(); });

  const endpoint = `http://${host}:${port}/`;
  let stopped = false;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null) return;
    try {
      child.kill();
    } catch { /* ignore */ }
    await new Promise(resolveWait => {
      const timer = setTimeout(() => {
        if (child.exitCode === null && process.platform === 'win32' && child.pid) {
          try {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          } catch { /* ignore */ }
        }
        resolveWait();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolveWait();
      });
    });
  };

  try {
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`jackdaw-rpc-server exited early (code=${child.exitCode}): ${stderr || stdout}`);
      }
      try {
        if (await probeHealth(endpoint, 1500)) {
          return { port, host, endpoint, pid: child.pid, unlockProfile, debug, stop, getLogs: () => ({ stdout, stderr }) };
        }
      } catch {
        await new Promise(r => setTimeout(r, 80));
      }
    }
    throw new Error(`Timed out waiting for jackdaw-rpc-server on ${endpoint}. stderr=${stderr}`);
  } catch (err) {
    await stop();
    throw err;
  }
}

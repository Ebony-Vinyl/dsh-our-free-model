import { accessSync, constants, existsSync, mkdirSync, statSync, writeFileSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { DATA_DIR_NAME, resolveDshHome } from './store.js';

/**
 * The worker source, inlined so the published package stays inside the
 * historical updater's 80-file ceiling (adding a second file overran it).
 * It is written once to the plugin data directory and reused for the process
 * lifetime, re-created when an external sweep deletes it. It speaks one JSON
 * line on stdin and returns one metadata line plus raw response bytes on
 * stdout; no request content is evaluated.
 */
const WORKER_SOURCE = `import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const init = { method: request.method, headers: request.headers, redirect: request.redirect ?? 'error' };
  if (request.body !== null) init.body = Buffer.from(request.body, 'base64');
  if (request.proxy !== undefined) init.proxy = request.proxy;
  const response = await fetch(request.url, init);
  const headers = [...response.headers].filter(([key]) => ![
    'content-encoding', 'content-length', 'transfer-encoding', 'connection',
    'keep-alive', 'trailer', 'upgrade',
  ].includes(key.toLowerCase()));
  const metadata = Buffer.from(JSON.stringify({ status: response.status, statusText: response.statusText, headers }) + '\\n');
  await pipeline(Readable.from((async function* () {
    yield metadata;
    if (response.body) for await (const chunk of response.body) yield chunk;
  })()), process.stdout);
} catch {
  process.exitCode = 1;
}
`;

let workerPath;

/**
 * Materialize the inlined worker; never executes request content.
 *
 * The file lives under the plugin's own data directory rather than the OS temp
 * directory, and its existence is re-checked on every call. Both details are
 * load-bearing: the path used to be memoized into `tmpdir()`, so a temp sweep
 * that deleted `ofm-bun-worker-*` left every later request in that process
 * failing with `Bun worker failed before completing the response` — bun exits 1
 * on a missing entry script, before it can reach the network — until the whole
 * plugin was restarted. Re-materializing a missing file makes the sweep
 * self-healing, and an unwritable home still falls back to temp so the lane
 * degrades to the previous behavior rather than failing to start.
 */
export function bunWorkerPath() {
  if (workerPath !== undefined && existsSync(workerPath)) return workerPath;
  try {
    const dir = join(resolveDshHome(), DATA_DIR_NAME, 'run');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'worker.mjs');
    writeFileSync(file, WORKER_SOURCE, { mode: 0o600 });
    workerPath = file;
  } catch {
    // mkdir may succeed for an existing directory even when writing the worker
    // fails. Both operations must be covered by the fallback.
    const dir = mkdtempSync(join(tmpdir(), 'ofm-bun-worker-'));
    workerPath = join(dir, 'worker.mjs');
    writeFileSync(workerPath, WORKER_SOURCE, { mode: 0o600 });
  }
  return workerPath;
}

/**
 * Candidate discovery also works for GUI hosts whose inherited PATH is stale.
 *
 * Beyond the spawn PATH and the well-known manager locations, probe pnpm and
 * yarn global bins directly (#1204): a GUI host launched without the shell's
 * PATH edits (pnpm setup appends to .bashrc, not to the desktop session)
 * never sees a pnpm/yarn-installed bun even though `bun --version` works in
 * the user's terminal. Only native binaries count — the finder's .exe/X_OK
 * checks skip yarn's JS shims, pnpm's shell wrappers and npm's .cmd files.
 */
export function bunExecutableCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const name = platform === 'win32' ? 'bun.exe' : 'bun';
  const sep = platform === 'win32' ? ';' : ':';
  const pathParts = (env.PATH || '').split(sep).filter(Boolean).map(p => p.replace(/^"|"$/g, ''));
  // pnpm's global bin dir lands on PATH only after `pnpm setup` edits the
  // shell profile; GUI hosts miss it. Probe the default locations instead.
  const pnpmBins = [
    env.PNPM_HOME && join(env.PNPM_HOME, name),
    platform === 'win32'
      ? env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'pnpm', name)
      : join(home, '.local', 'share', 'pnpm', 'bin', name),
    // pnpm's own store layout (pnpm-managed global installs on any OS).
    join(home, '.local', 'share', 'pnpm', 'global', '5', 'node_modules', '.bin', name),
    join(home, 'Library', 'pnpm', name),
  ].filter(Boolean);
  // Yarn classic puts global shims in ~/.yarn/bin (added to PATH by yarn's
  // installer, again shell-only). Yarn 2+ global cache is pm-agnostic and
  // not probed: its bins are JS entrypoints, which the X_OK gate rejects.
  const yarnBins = [join(home, '.yarn', 'bin', name)];
  return [env.OUR_FREE_MODEL_BUN,
    env.BUN_INSTALL && join(env.BUN_INSTALL, 'bin', name),
    join(home, '.bun', 'bin', name),
    ...pnpmBins,
    ...yarnBins,
    ...pathParts.map(p => join(p, name)),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/bun', '/usr/local/bin/bun', '/opt/local/bin/bun'] : []),
    ...(platform === 'win32' ? [
      env.APPDATA && join(env.APPDATA, 'npm', 'node_modules', 'bun', 'bin', name),
      join(home, 'scoop', 'apps', 'bun', 'current', name),
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', name),
    ] : []),
  ].filter(Boolean);
}

/** Locate a native executable, never a shell shim. No installation or download. */
export function findBunExecutable() {
  for (const candidate of bunExecutableCandidates()) {
    try {
      const path = resolve(candidate);
      if (process.platform === 'win32' && !path.toLowerCase().endsWith('.exe')) continue;
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* try next native executable */ }
  }
  return undefined;
}

/** String/Uint8Array request bodies; init.signal controls the entire response lifetime.
 * options.proxy is passed only over stdin. Omit it to retain Bun's environment proxy.
 * Redirects default to error; no retries. Errors never include worker stderr or input.
 */
export async function bunFetch(url, init = {}, options = {}) {
  const { signal } = init;
  signal?.throwIfAborted();
  const executable = options.executable || findBunExecutable();
  if (!executable) throw new Error('Bun executable not found; set OUR_FREE_MODEL_BUN to a native executable.');
  if (init.body != null && typeof init.body !== 'string' && !(init.body instanceof Uint8Array)) {
    throw new TypeError('bunFetch body must be a string or Uint8Array.');
  }
  let payload;
  try {
    payload = JSON.stringify({ url: String(url), method: init.method || 'GET',
      headers: [...new Headers(init.headers)],
      body: init.body == null ? null : Buffer.from(init.body).toString('base64'),
      proxy: options.proxy, redirect: init.redirect ?? 'error' });
  } catch { throw new TypeError('Invalid bunFetch request.'); }
  return new Promise((resolveResponse, reject) => {
    let child;
    let body;
    let header = Buffer.alloc(0);
    let receivedHeaders = false;
    let stopped = false;
    const stop = () => { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
    const fail = error => {
      if (stopped) return;
      stopped = true;
      reject(error);
      body?.destroy(error);
      stop();
    };
    const onAbort = () => fail(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    try { child = spawn(executable, [bunWorkerPath()], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch { reject(new Error('Bun worker failed to start.')); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => fail(new Error('Bun worker failed to start.')));
    child.stdin.on('error', () => fail(new Error('Bun worker input failed.')));
    child.stderr.resume(); // Never surface diagnostics containing URLs, credentials or bodies.
    child.stdout.on('error', () => fail(new Error('Bun worker output failed.')));
    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (!stopped) {
        if (code !== 0 || !receivedHeaders) fail(new Error('Bun worker failed before completing the response.'));
        else { stopped = true; body?.end(); }
      }
    });
    const onData = chunk => {
      if (stopped) return;
      header = Buffer.concat([header, chunk]);
      const newline = header.indexOf(10);
      if (newline > 1024 * 1024 || (newline < 0 && header.length > 1024 * 1024)) {
        fail(new Error('Invalid Bun worker response headers.'));
        return;
      }
      if (newline < 0) return;
      child.stdout.pause();
      child.stdout.removeListener('data', onData);
      try {
        const meta = JSON.parse(header.subarray(0, newline).toString('utf8'));
        if (!Number.isInteger(meta.status) || meta.status < 200 || meta.status > 599 || !Array.isArray(meta.headers)) throw new Error();
        const headers = new Headers(meta.headers);
        for (const key of ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'trailer', 'upgrade']) headers.delete(key);
        const empty = init.method?.toUpperCase() === 'HEAD' || [204, 205, 304].includes(meta.status);
        const rest = header.subarray(newline + 1);
        header = null;
        if (!empty) {
          body = new PassThrough();
          // toWeb propagates cancel() to destroy(); destroy terminates the worker.
          body.on('close', () => { if (!stopped) { stopped = true; stop(); } });
          const webBody = Readable.toWeb(body, { strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength } });
          const response = new Response(webBody, { status: meta.status, statusText: meta.statusText, headers });
          receivedHeaders = true;
          if (rest.length) child.stdout.unshift(rest);
          child.stdout.pipe(body, { end: false });
          resolveResponse(response);
        } else {
          receivedHeaders = true;
          resolveResponse(new Response(null, { status: meta.status, statusText: meta.statusText, headers }));
          child.stdout.resume();
        }
      } catch { fail(new Error('Invalid Bun worker response headers.')); }
    };
    child.stdout.on('data', onData);
    if (signal?.aborted) onAbort();
    if (!stopped) child.stdin.end(payload);
  });
}

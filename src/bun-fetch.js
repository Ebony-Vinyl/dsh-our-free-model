import { accessSync, constants, existsSync, mkdirSync, statSync, writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DATA_DIR_NAME, resolveDshHome } from './store.js';
import { hasEnginePayload, materializeEngine } from './engine-payload.js';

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

/** Candidate discovery also works for GUI hosts whose inherited PATH is stale. */
export function bunExecutableCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const name = platform === 'win32' ? 'bun.exe' : 'bun';
  return [env.OUR_FREE_MODEL_BUN,
    env.BUN_INSTALL && join(env.BUN_INSTALL, 'bin', name),
    join(home, '.bun', 'bin', name),
    ...(env.PATH || '').split(platform === 'win32' ? ';' : ':').filter(Boolean).map(p => join(p.replace(/^"|"$/g, ''), name)),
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

const packageDirectory = fileURLToPath(new URL('../', import.meta.url));

function bundledBunEntry() {
  try {
    const metadata = JSON.parse(readFileSync(join(packageDirectory, 'vendor/bun/runtime.json'), 'utf8'));
    if (metadata.schemaVersion !== 1 || metadata.name !== 'bun' || !metadata.binaries || typeof metadata.binaries !== 'object') throw new Error();
    return metadata.binaries[`${process.platform}-${process.arch}`];
  } catch (error) {
    if (error.code === 'ENOENT' && !existsSync(join(packageDirectory, 'vendor/bun'))) return undefined;
    throw new Error('Bundled Bun metadata is invalid. Reinstall the complete plugin package.');
  }
}

/** Readiness includes the offline payload without extracting it on the UI thread. */
export function hasBunRuntime() {
  const external = findBunExecutable();
  if (process.env.OUR_FREE_MODEL_BUN && external === resolve(process.env.OUR_FREE_MODEL_BUN)) return true;
  try {
    const entry = bundledBunEntry();
    return entry ? hasEnginePayload(packageDirectory, entry) : external !== undefined;
  } catch { return false; }
}

/** An explicit native override wins; otherwise prefer the verified offline runtime. */
export async function resolveBunExecutable() {
  const external = findBunExecutable();
  if (process.env.OUR_FREE_MODEL_BUN && external === resolve(process.env.OUR_FREE_MODEL_BUN)) return external;
  try {
    const entry = bundledBunEntry();
    if (entry) {
      return await materializeEngine({ pkgDir: packageDirectory,
        dataDir: join(resolveDshHome(), DATA_DIR_NAME, 'bun'), entry });
    }
  } catch {
    // A broken shipped payload must not silently execute an unrelated PATH binary.
    const error = new Error('内置 Bun 校验或还原失败，请重新安装完整插件包，或设置 OUR_FREE_MODEL_BUN。 / Bundled Bun verification or extraction failed; reinstall the complete plugin or set OUR_FREE_MODEL_BUN.');
    error.laneConfig = true;
    throw error;
  }
  return external;
}

/** String/Uint8Array request bodies; init.signal controls the entire response lifetime.
 * options.proxy is passed only over stdin. Omit it to retain Bun's environment proxy.
 * Redirects default to error; no retries. Errors never include worker stderr or input.
 */
export async function bunFetch(url, init = {}, options = {}) {
  const { signal } = init;
  signal?.throwIfAborted();
  const executable = options.executable || await resolveBunExecutable();
  signal?.throwIfAborted();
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

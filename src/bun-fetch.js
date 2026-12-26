import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { DATA_DIR_NAME, resolveDshHome } from './store.js';

/**
 * The worker source, inlined so the published package stays inside the
 * historical updater's 80-file ceiling (adding a second file overran it).
 * It is written once to the plugin data directory and reused for the process
 * lifetime, re-created when an external sweep deletes it. It speaks one JSON
 * line on stdin and returns one metadata line plus raw response bytes on
 * stdout; no request content is evaluated.
 */
const WORKER_ERROR_PREFIX = 'OFM_BUN_ERROR=';

const WORKER_SOURCE = `import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
const classifyFailure = error => {
  try {
    const MAX_DEPTH = 5;
    const MAX_NODES = 64;
    const MAX_CHILDREN = 16;
    const seen = new Set();
    const nodes = [];
    let hasCause = false;
    const pending = [{ value: error, depth: 0 }];
    while (pending.length > 0 && nodes.length < MAX_NODES) {
      const entry = pending.shift();
      const value = entry.value;
      if (value === null || (typeof value !== 'object' && typeof value !== 'function')) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      nodes.push(value);
      const cause = value.cause;
      if (cause !== undefined && cause !== null) {
        hasCause = true;
        if (entry.depth < MAX_DEPTH) pending.push({ value: cause, depth: entry.depth + 1 });
      }
      const errors = value.errors;
      if (entry.depth < MAX_DEPTH && Array.isArray(errors)) {
        const limit = Math.min(errors.length, MAX_CHILDREN);
        for (let index = 0; index < limit; index += 1) pending.push({ value: errors[index], depth: entry.depth + 1 });
      }
    }
    const codes = new Set();
    const names = new Set();
    for (const node of nodes) {
      if (typeof node.code === 'string') codes.add(node.code);
      if (typeof node.name === 'string') names.add(node.name);
    }
    const anyCode = list => list.some(code => codes.has(code));
    let invalidPrefix = false;
    for (const code of codes) if (code.startsWith('ERR_INVALID_')) invalidPrefix = true;
    if (names.has('AbortError') || anyCode(['ABORT_ERR', 'ERR_ABORTED', 'ECANCELED', 'UND_ERR_ABORTED'])) return 'aborted';
    if (names.has('TimeoutError') || anyCode(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ERR_SOCKET_TIMEOUT', 'ERR_TLS_HANDSHAKE_TIMEOUT'])) return 'timeout';
    if (names.has('ProxyError') || anyCode(['ERR_PROXY_CONNECTION_FAILED', 'ERR_PROXY_TUNNEL', 'ERR_PROXY_AUTH_FAILED', 'ProxyConnectionFailed'])) return 'proxy';
    if (names.has('TLSException') || anyCode(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_UNKNOWN_CIPHER', 'ERR_SSL_NO_CIPHER_MATCH', 'ERR_SSL_CERTIFICATE_VERIFY_FAILED', 'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA', 'ERR_SSL_TLSV1_ALERT_CERTIFICATE_UNKNOWN', 'ERR_SSL_TLSV1_ALERT_HANDSHAKE_FAILURE', 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', 'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE'])) return 'tls';
    if (names.has('DNSException') || anyCode(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'EAI_NODATA', 'ENODATA'])) return 'dns';
    if (anyCode(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'ENETRESET', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ConnectionRefused', 'ConnectionReset', 'ConnectionClosed', 'FailedToOpenSocket', 'SocketClosed', 'UND_ERR_SOCKET', 'UnableToConnect'])) return 'connect';
    if (anyCode(['ERR_INVALID_URL', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_HTTP_TOKEN', 'ERR_INVALID_CHAR', 'ERR_INVALID_PROTOCOL', 'ERR_UNESCAPED_CHARACTERS', 'ERR_HTTP_INVALID_HEADER_VALUE', 'InvalidURL']) || invalidPrefix) return 'invalid_request';
    if (!hasCause && (names.has('TypeError') || names.has('SyntaxError') || names.has('URIError'))) return 'invalid_request';
  } catch {}
  return 'worker_error';
};
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  new URL(request.url);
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
} catch (error) {
  try { process.stderr.write('${WORKER_ERROR_PREFIX}' + classifyFailure(error) + '\\n'); } catch {}
  process.exitCode = 1;
}
`;

const WORKER_FAILURE_BASE = 'Bun worker failed before completing the response.';
const WORKER_DIAGNOSTIC_LIMIT = 64;
const WORKER_REASON_PATTERN = /^[a-z_]{1,24}$/;
const WORKER_FAILURE_REASONS = new Set([
  'tls', 'dns', 'connect', 'proxy', 'timeout', 'aborted', 'invalid_request', 'worker_error',
]);
const WORKER_FAILURE_SIGNALS = new Set([
  'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE',
  'SIGKILL', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM', 'SIGTERM',
  'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGURG',
  'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH', 'SIGIO', 'SIGPWR',
  'SIGSYS', 'SIGBREAK',
]);

function workerFailureReason(buffer, overflow) {
  if (overflow || buffer.length === 0) return undefined;
  const line = buffer.toString('utf8');
  if (!line.startsWith(WORKER_ERROR_PREFIX)) return undefined;
  const match = /^([a-z_]{1,24})(?:\r?\n)?$/.exec(line.slice(WORKER_ERROR_PREFIX.length));
  if (!match || !WORKER_REASON_PATTERN.test(match[1]) || !WORKER_FAILURE_REASONS.has(match[1])) return undefined;
  return match[1];
}

function workerFailureMessage(code, signal, reason) {
  const details = [];
  if (Number.isInteger(code) && code >= 0 && code <= 0xffffffff) details.push(`code=${code}`);
  if (typeof signal === 'string' && WORKER_FAILURE_SIGNALS.has(signal)) details.push(`signal=${signal}`);
  if (reason && WORKER_FAILURE_REASONS.has(reason)) details.push(`reason=${reason}`);
  return details.length ? `${WORKER_FAILURE_BASE} (${details.join(', ')})` : WORKER_FAILURE_BASE;
}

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

function managedBunCandidates({ platform, dshHome, env, home }) {
  const name = platform === 'win32' ? 'bun.exe' : 'bun'
  const dataRoot = join(dshHome, DATA_DIR_NAME)
  const configuredHome = typeof env.OFM_HOME === 'string' ? env.OFM_HOME.trim() : ''
  const standaloneRoot = configuredHome ? resolve(configuredHome) : join(home, '.our-free-model')
  const roots = [...new Set([
    join(standaloneRoot, 'local-hub', 'runtime', 'bun'), join(standaloneRoot, 'runtime', 'bun'),
    join(dataRoot, 'runtime', 'bun'), join(dataRoot, 'local-hub', 'runtime', 'bun'),
  ])]
  const candidates = []
  for (const root of roots) {
    try {
      const rootStat = lstatSync(root)
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) continue
      const active = join(root, 'active.json')
      const activeStat = lstatSync(active)
      if (!activeStat.isFile() || activeStat.isSymbolicLink() || activeStat.size > 4096 || activeStat.nlink !== 1) continue
      const record = JSON.parse(readFileSync(active, 'utf8'))
      if (!record || Object.getPrototypeOf(record) !== Object.prototype
        || Object.keys(record).some(key => !['version', 'path', 'sha256', 'installedAt'].includes(key))
        || typeof record.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(record.version)
        || typeof record.path !== 'string' || !isAbsolute(record.path)
        || typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(record.sha256)
        || typeof record.installedAt !== 'string' || !Number.isFinite(Date.parse(record.installedAt))) continue
      const expected = resolve(root, record.version, name)
      if (resolve(record.path) !== expected || platform === 'win32' && !expected.toLowerCase().endsWith('.exe')) continue
      const executable = lstatSync(expected)
      if (!executable.isFile() || executable.isSymbolicLink() || executable.size < 1 || executable.nlink !== 1) continue
      candidates.push(expected)
    } catch { /* Ignore an unreadable or invalid managed runtime record. */ }
  }
  return candidates
}

function filePrefix(file, limit) {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size < 64) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(limit);
    return buffer.subarray(0, readSync(fd, buffer, 0, limit, 0));
  } finally { closeSync(fd); }
}

function pnpmHomeFor(platform, env, home) {
  if (env.PNPM_HOME && isAbsolute(env.PNPM_HOME)) return env.PNPM_HOME;
  if (env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)) return join(env.XDG_DATA_HOME, 'pnpm');
  if (platform === 'darwin') return join(home, 'Library', 'pnpm');
  if (platform === 'win32') return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'pnpm') : join(home, '.pnpm');
  return join(home, '.local', 'share', 'pnpm');
}

function pnpmV11Bun(pnpmHome, platform) {
  const shim = join(pnpmHome, 'bin', platform === 'win32' ? 'bun.cmd' : 'bun');
  try {
    const text = filePrefix(shim, 8192)?.toString().replaceAll('\\', '/');
    const group = text?.match(/\/global\/v11\/([a-f0-9-]+)\/node_modules\/bun\/bin\/bun\.exe(?=["'\s]|$)/i)?.[1];
    if (group) return join(pnpmHome, 'global', 'v11', group, 'node_modules', 'bun', 'bin', 'bun.exe');
  } catch { return undefined; }
}

/** Keep explicit choices and PATH ahead of GUI fallbacks. Read only the active pnpm v11 shim, never the global store. */
function* bunPaths({ platform = process.platform, env = process.env, home = homedir(), dshHome = resolveDshHome() } = {}) {
  const name = platform === 'win32' ? 'bun.exe' : 'bun';
  const sep = platform === 'win32' ? ';' : ':';
  if (env.OUR_FREE_MODEL_BUN) yield env.OUR_FREE_MODEL_BUN;
  yield* managedBunCandidates({ platform, dshHome, env, home });
  if (env.BUN_INSTALL) yield join(env.BUN_INSTALL, 'bin', name);
  yield join(home, '.bun', 'bin', name);
  for (const part of (env.PATH || '').split(sep)) {
    const dir = part.replace(/^"|"$/g, '');
    if (dir) yield join(dir, name);
  }

  const pnpmHome = pnpmHomeFor(platform, env, home);
  yield join(pnpmHome, 'bin', name);
  const activeBun = pnpmV11Bun(pnpmHome, platform);
  if (activeBun) yield activeBun;
  yield join(pnpmHome, name);
  yield join(pnpmHome, 'global', '5', 'node_modules', 'bun', 'bin', 'bun.exe');
  yield join(pnpmHome, 'global', '5', 'node_modules', '.bin', name);

  yield join(home, '.yarn', 'bin', name);
  if (platform === 'win32' && env.LOCALAPPDATA) {
    yield join(env.LOCALAPPDATA, 'Yarn', 'bin', name);
    yield join(env.LOCALAPPDATA, 'Yarn', 'Data', 'global', 'node_modules', 'bun', 'bin', 'bun.exe');
  } else {
    const data = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, '.config');
    yield join(data, 'yarn', 'global', 'node_modules', 'bun', 'bin', 'bun.exe');
  }
  yield* [
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/bun', '/usr/local/bin/bun', '/opt/local/bin/bun'] : []),
    ...(platform === 'win32' ? [
      env.APPDATA && join(env.APPDATA, 'npm', 'node_modules', 'bun', 'bin', name),
      join(home, 'scoop', 'apps', 'bun', 'current', name),
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', name),
      // A GUI host can start the process without APPDATA/LOCALAPPDATA in its
      // environment. The per-user npm and WinGet roots still live under the
      // account home, so derive them from `home` instead of losing the
      // installed Bun (issue: the free lane reported "Bun not found" while
      // `npm i -g bun` had put it exactly there).
      ...(home ? [
        join(home, 'AppData', 'Roaming', 'npm', 'node_modules', 'bun', 'bin', name),
        join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', name),
      ] : []),
    ] : []),
  ].filter(Boolean);
}

export function bunExecutableCandidates(options) {
  return [...bunPaths(options)];
}

function nativeHeader(header, platform) {
  if (header?.length !== 4) return false;
  if (platform === 'win32') return header.readUInt16BE() === 0x4d5a;
  if (platform === 'darwin') return [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcafebabf].includes(header.readUInt32BE());
  return header.readUInt32BE() === 0x7f454c46;
}

/** Locate a native executable, never a shell shim. No installation or download. */
export function findBunExecutable(options = {}) {
  const platform = options.platform ?? process.platform;
  for (const candidate of bunPaths(options)) {
    try {
      const path = resolve(candidate);
      if (platform === 'win32' && !path.toLowerCase().endsWith('.exe')) continue;
      accessSync(path, constants.X_OK);
      if (nativeHeader(filePrefix(path, 4), platform)) return path;
    } catch { /* try next native executable */ }
  }
  return undefined;
}

/** String/Uint8Array request bodies; init.signal controls the entire response lifetime.
 * options.proxy is passed only over stdin. Omit it to retain Bun's environment proxy.
 * Redirects default to error; no retries. Errors never include raw worker stderr or input,
 * only sanitized exit metadata and allowlisted failure reason tokens.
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
    let stderrDiagnostic = Buffer.alloc(0);
    let stderrOverflow = false;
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
    // Keep only a bounded, strictly validated OFM_BUN_ERROR=<code> line; never surface raw stderr.
    child.stderr.on('data', chunk => {
      if (stderrOverflow) return;
      const remaining = WORKER_DIAGNOSTIC_LIMIT - stderrDiagnostic.length;
      if (chunk.length > remaining) {
        stderrDiagnostic = Buffer.concat([stderrDiagnostic, chunk.subarray(0, remaining)]);
        stderrOverflow = true;
        return;
      }
      stderrDiagnostic = Buffer.concat([stderrDiagnostic, chunk]);
    });
    child.stderr.on('error', () => {});
    child.stdout.on('error', () => fail(new Error('Bun worker output failed.')));
    child.on('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', onAbort);
      if (!stopped) {
        if (code !== 0 || !receivedHeaders) {
          const reason = workerFailureReason(stderrDiagnostic, stderrOverflow);
          fail(new Error(workerFailureMessage(code, exitSignal, reason)));
        }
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
          let cancelled = false;
          const iterator = body[Symbol.asyncIterator]();
          const webBody = new ReadableStream({
            async pull(controller) {
              try {
                const { done, value } = await iterator.next();
                if (cancelled) return;
                if (done) controller.close();
                else controller.enqueue(value);
              } catch (error) {
                if (!cancelled) controller.error(error);
              }
            },
            cancel() {
              cancelled = true;
              stopped = true;
              child.stdout.unpipe(body);
              body.destroy();
              stop();
            },
          }, { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength });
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

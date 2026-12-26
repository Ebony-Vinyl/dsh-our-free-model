import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { bunFetch, bunWorkerPath, findBunExecutable, bunExecutableCandidates } from '../src/bun-fetch.js';

const server = http.createServer();
const sockets = new Set();
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
let release;
let hits = 0;
server.on('request', async (req, res) => {
  hits++;
  if (req.url === '/wait') return;
  if (req.url === '/stream' || req.url === '/broken') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('first');
    release = () => req.url === '/broken' ? res.destroy() : res.end('second');
    return;
  }
  if (req.url === '/empty') { res.writeHead(204); res.end(); return; }
  if (req.url === '/redirect') { res.writeHead(302, { location: '/echo' }); res.end(); return; }
  if (req.url === '/gzip') {
    const data = gzipSync('decoded ✓');
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': data.length }); res.end(data); return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  res.writeHead(req.url === '/error' ? 418 : 200, { 'x-observed': req.headers['x-test'] || '', 'content-type': 'application/octet-stream' });
  res.end(Buffer.concat(chunks));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
let passed = 0;
async function test(name, fn) {
  deadline.refresh();
  await fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}
function nativeFixture(file, platform = process.platform) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (platform === process.platform && platform !== 'win32') {
    fs.symlinkSync(process.execPath, file);
    return;
  }
  const header = Buffer.alloc(128);
  header.writeUInt32BE({ win32: 0x4d5a9000, darwin: 0xcffaedfe, linux: 0x7f454c46 }[platform]);
  fs.writeFileSync(file, header, { mode: 0o755 });
}
function nodePreload(source) {
  return `--import=data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}
async function withNodePreload(source, fn) {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = nodePreload(source);
  try { return await fn(); } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous;
  }
}
function stderrExitPreload(text, code) {
  return `await new Promise(resolve => process.stderr.write(${JSON.stringify(text)}, resolve));
await new Promise(resolve => setTimeout(resolve, 20));
process.exit(${code});`;
}
function throwingFetchPreload(expression) {
  return `globalThis.fetch = async () => { throw ${expression}; };`;
}
const nodeOptions = { executable: process.execPath };
const call = (path, init = {}, options = nodeOptions) => bunFetch(base + path, init, options);
const deadline = setTimeout(() => { console.error('Test deadline exceeded'); process.exit(1); }, 30000);
try {
  await test('GUI discovery includes macOS package managers and Windows native installs with empty PATH (#852)', async () => {
    const home = path.join(os.tmpdir(), 'ofm-detection-home');
    const mac = bunExecutableCandidates({ platform: 'darwin', env: {}, home });
    for (const candidate of ['/opt/homebrew/bin/bun', '/usr/local/bin/bun', '/opt/local/bin/bun']) assert.ok(mac.includes(candidate));
    const win = bunExecutableCandidates({ platform: 'win32', env: { APPDATA: home, LOCALAPPDATA: home }, home });
    assert.ok(win.includes(path.join(home, 'scoop', 'apps', 'bun', 'current', 'bun.exe')));
    assert.ok(win.includes(path.join(home, 'Microsoft', 'WinGet', 'Links', 'bun.exe')));
    assert.ok(win.includes(path.join(home, 'npm', 'node_modules', 'bun', 'bin', 'bun.exe')));
    assert.equal(bunExecutableCandidates({ platform: 'darwin', env: { OUR_FREE_MODEL_BUN: '/chosen/bun' }, home })[0], '/chosen/bun');
    assert.ok(mac.every(candidate => !candidate.endsWith('.cmd')));
  });
  await test('stale PATH falls back to pnpm and Yarn Classic native installs (#1204)', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-global-'));
    try {
      const windows = { LOCALAPPDATA: path.join(home, 'Local') };
      const xdg = { XDG_DATA_HOME: path.join(home, 'data') };
      const custom = { PNPM_HOME: path.join(home, 'custom') };
      for (const [platform, env, relative] of [
        ['linux', {}, '.local/share/pnpm/bun'],
        ['linux', {}, '.local/share/pnpm/bin/bun'],
        ['linux', xdg, 'data/pnpm/global/5/node_modules/bun/bin/bun.exe'],
        ['darwin', {}, 'Library/pnpm/bun'],
        ['darwin', {}, 'Library/pnpm/bin/bun'],
        ['darwin', custom, 'custom/bin/bun'],
        ['linux', custom, 'custom/bun'],
        ['win32', windows, 'Local/pnpm/bun.exe'],
        ['win32', windows, 'Local/pnpm/global/5/node_modules/bun/bin/bun.exe'],
        ['win32', custom, 'custom/bin/bun.exe'],
        ['linux', {}, '.yarn/bin/bun'],
        ['darwin', {}, '.config/yarn/global/node_modules/bun/bin/bun.exe'],
        ['linux', xdg, 'data/yarn/global/node_modules/bun/bin/bun.exe'],
        ['win32', windows, 'Local/Yarn/Data/global/node_modules/bun/bin/bun.exe'],
        ['win32', windows, 'Local/Yarn/bin/bun.exe'],
        ['win32', {}, '.yarn/bin/bun.exe'],
      ]) {
        const file = path.join(home, relative);
        nativeFixture(file, platform);
        assert.equal(findBunExecutable({ platform, env, home, dshHome: path.join(home, 'dsh') }), file, relative);
        fs.unlinkSync(file);
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  await test('pnpm v11 shims identify the active native package on POSIX and Windows (#1204)', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-pnpm-'));
    try {
      for (const platform of ['linux', 'win32']) {
        const pnpm = path.join(home, platform);
        const target = 'global/v11/ab-1234-0123456789abcdef/node_modules/bun/bin/bun.exe';
        const shim = platform === 'win32' ? 'bun.cmd' : 'bun';
        const source = platform === 'win32'
          ? `@"%~dp0\\..\\${target.replaceAll('/', '\\')}" %*\r\n`
          : `#!/bin/sh\nexec "$basedir/../${target}" "$@"\n`;
        fs.mkdirSync(path.join(pnpm, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(pnpm, 'bin', shim), source, { mode: 0o755 });
        nativeFixture(path.join(pnpm, target), platform);
        nativeFixture(path.join(pnpm, 'global/5/node_modules/bun/bin/bun.exe'), platform);
        assert.equal(findBunExecutable({ platform, home, dshHome: path.join(home, 'dsh'), env: { PNPM_HOME: pnpm } }), path.join(pnpm, target));
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  await test('PATH wins over manager fallbacks and invalid candidates are skipped (#1204)', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-precedence-'));
    const pnpm = path.join(home, 'pnpm');
    // The platform must match the real style of these paths: on Windows the fixture
    // paths carry a drive letter, and bunPaths splits PATH by the *requested*
    // platform's separator. Asking for 'linux' there would split `C:\...` at the
    // drive colon into a relative fragment that resolves against the *current*
    // drive, so the case went red or green depending on where the repo was checked
    // out (#1305). Keep the precedence logic under test, not the path flavour.
    const platform = process.platform === 'win32' ? 'win32' : 'linux';
    const name = platform === 'win32' ? 'bun.exe' : 'bun';
    const selected = path.join(home, 'selected', name);
    const yarn = path.join(home, '.yarn', 'bin', name);
    const env = { PATH: path.dirname(selected), PNPM_HOME: pnpm };
    // A managed Bun under ambient DSH_HOME takes priority over PATH.
    const detect = () => findBunExecutable({ platform, home, env, dshHome: path.join(home, 'dsh') });
    try {
      nativeFixture(selected, platform);
      nativeFixture(path.join(pnpm, name), platform);
      nativeFixture(yarn, platform);
      assert.equal(detect(), selected);
      env.OUR_FREE_MODEL_BUN = yarn;
      assert.equal(detect(), yarn);
      delete env.OUR_FREE_MODEL_BUN;
      fs.unlinkSync(selected);
      fs.mkdirSync(selected);
      fs.unlinkSync(path.join(pnpm, name));
      fs.writeFileSync(path.join(pnpm, name), '#!/bin/sh\nexec "$basedir/global/5/node_modules/bun/bin/bun.exe" "$@"\n', { mode: 0o755 });
      const pkg = path.join(pnpm, 'global/5/node_modules/bun/bin/bun.exe');
      fs.mkdirSync(path.dirname(pkg), { recursive: true });
      fs.writeFileSync(pkg, 'echo "Error: Bun postinstall did not run. Reinstall the package with scripts enabled."\nexit 1\n', { mode: 0o755 });
      assert.equal(detect(), yarn);
      fs.unlinkSync(yarn);
      fs.writeFileSync(yarn, '', { mode: 0o755 });
      assert.equal(detect(), undefined);
      if (platform !== 'win32') {
        // A wrong magic for this platform (ELF magic is only valid on linux) and the
        // missing execute bit must both be rejected; the correct one must be accepted.
        fs.unlinkSync(yarn);
        fs.writeFileSync(yarn, Buffer.alloc(128, Buffer.from(platform === 'linux' ? '7f454c46' : 'cffaedfe', 'hex')), { mode: 0o644 });
        assert.equal(detect(), undefined);
        fs.chmodSync(yarn, 0o755);
        assert.equal(detect(), yarn);
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  await test('string and byte bodies / request and response headers', async () => {
    for (const body of ['hello ✓\u0000', Uint8Array.from([0, 255, 128, 10, 13])]) {
      const response = await call('/echo', { method: 'POST', headers: { 'x-test': 'kept', authorization: 'Bearer PRIVATE' }, body });
      assert(response instanceof Response);
      assert.equal(response.headers.get('x-observed'), 'kept');
      assert.equal(response.headers.get('transfer-encoding'), null);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(body));
    }
  });
  await test('non-200 and empty response', async () => {
    const response = await call('/error', { method: 'POST', body: 'teapot' });
    assert.equal(response.status, 418); assert.equal(await response.text(), 'teapot');
    const empty = await call('/empty'); assert.equal(empty.status, 204); assert.equal(empty.body, null);
    const head = await call('/echo', { method: 'HEAD' }); assert.equal(head.body, null);
  });
  await test('automatic decompression removes stale headers', async () => {
    const response = await call('/gzip');
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(response.headers.get('content-length'), null);
    assert.equal(await response.text(), 'decoded ✓');
  });
  await test('real streaming: first read precedes releasing second chunk', async () => {
    const response = await call('/stream');
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'first');
    release();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'second');
    assert.equal((await reader.read()).done, true);
  });
  await test('redirect defaults to error; explicit follow works', async () => {
    await assert.rejects(call('/redirect'), /Bun worker/);
    const response = await call('/redirect', { redirect: 'follow' });
    assert.equal(response.status, 200); await response.text();
  });
  await test('abort before spawn never sends a request', async () => {
    const count = hits;
    const controller = new AbortController(); controller.abort();
    await assert.rejects(call('/echo', { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(hits, count);
  });
  await test('timeout before headers and in-flight abort', async () => {
    await assert.rejects(call('/wait', { signal: AbortSignal.timeout(150) }), { name: 'TimeoutError' });
    const controller = new AbortController();
    const request = call('/wait', { signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    await assert.rejects(request, { name: 'AbortError' });
  });
  await test('midstream abort errors response body', async () => {
    const controller = new AbortController();
    const response = await call('/stream', { signal: controller.signal });
    const reader = response.body.getReader(); await reader.read(); controller.abort();
    await assert.rejects(reader.read(), { name: 'AbortError' });
  });
  await test('timeout while consuming response body', async () => {
    // Start the deadline only after the first chunk has arrived: a loaded
    // machine may take longer than the old 500ms budget just to deliver it,
    // which made this test fail for startup latency rather than body timeout.
    const controller = new AbortController();
    const response = await call('/stream', { signal: controller.signal });
    const reader = response.body.getReader(); await reader.read();
    const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 500);
    try { await assert.rejects(reader.read(), { name: 'TimeoutError' }); } finally { clearTimeout(timer); }
  });
  await test('Response.body.cancel terminates worker without retry', async () => {
    const count = hits;
    const response = await call('/stream'); await response.body.cancel();
    await delay(150); assert.equal(hits, count + 1);
  });
  await test('failure after headers errors body', async () => {
    const response = await call('/broken'); const reader = response.body.getReader();
    await reader.read(); release(); await assert.rejects(reader.read(), /Bun worker/);
  });
  await test('worker early exit / stdin EPIPE and spawn errors are redacted', async () => {
    const old = process.env.NODE_OPTIONS;
    try {
      process.env.NODE_OPTIONS = '--import=data:text/javascript,process.exit(7)';
      await assert.rejects(call('/echo', { method: 'POST', body: 'PRIVATE'.repeat(200000), headers: { authorization: 'SECRET' } },
        { executable: process.execPath, proxy: 'http://user:PASSWORD@127.0.0.1:1' }), error => {
        assert.match(error.message, /Bun worker/);
        assert.doesNotMatch(error.message, /PRIVATE|SECRET|PASSWORD|user/); return true;
      });
    } finally { if (old === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = old; }
    await assert.rejects(call('/echo', {}, { executable: 'missing-bun-executable-123456' }), /Bun worker failed to start/);
  });
  await test('worker non-zero exit before headers reports sanitized code and never leaks stderr', async () => {
    const secret = 'https://user:PASSWORD@example.invalid/path?token=SECRET_1428';
    await withNodePreload(stderrExitPreload(secret + '\n', 7), async () => {
      await assert.rejects(call('/echo'), error => {
        assert.match(error.message, /^Bun worker failed before completing the response\./);
        assert.match(error.message, /\(code=7\)$/);
        assert.equal(error.message, 'Bun worker failed before completing the response. (code=7)');
        assert.doesNotMatch(error.message, /PASSWORD|SECRET_1428|example\.invalid|https?:\/\//);
        return true;
      });
    });
  });
  await test('worker fetch failure reports only allowlisted sanitized reason', async () => {
    await assert.rejects(bunFetch('not a valid url?token=SECRET_URL_TOKEN', {}, nodeOptions), error => {
      assert.match(error.message, /^Bun worker failed before completing the response\./);
      assert.equal(error.message, 'Bun worker failed before completing the response. (code=1, reason=invalid_request)');
      assert.doesNotMatch(error.message, /SECRET_URL_TOKEN|not a valid url/);
      return true;
    });
  });
  await test('worker sanitized reason token is parsed from bounded stderr', async () => {
    await withNodePreload(stderrExitPreload('OFM_BUN_ERROR=tls\n', 1), async () => {
      await assert.rejects(call('/echo'), error => {
        assert.equal(error.message, 'Bun worker failed before completing the response. (code=1, reason=tls)');
        return true;
      });
    });
  });
  await test('invalid or oversized worker reason tokens are ignored', async () => {
    const cases = [
      ['invalid characters', 'OFM_BUN_ERROR=SECRET_URL?token=1\n', /SECRET_URL|token=1/],
      ['not allowlisted', 'OFM_BUN_ERROR=not_allowed\n', /not_allowed/],
      ['oversized', `OFM_BUN_ERROR=${'a'.repeat(80)}\n`, /aaaaaaaa/],
      ['extra lines', 'SECRET_LINE\nOFM_BUN_ERROR=tls\n', /SECRET_LINE|reason=/],
    ];
    for (const [name, stderr, forbidden] of cases) {
      await withNodePreload(stderrExitPreload(stderr, 1), async () => {
        await assert.rejects(call('/echo'), error => {
          assert.equal(error.message, 'Bun worker failed before completing the response. (code=1)', name);
          assert.doesNotMatch(error.message, forbidden, name);
          return true;
        });
      });
    }
  });
  await test('refused loopback port reports connect without leaking the request URL', async () => {
    const scratch = net.createServer();
    scratch.listen(0, '127.0.0.1');
    await once(scratch, 'listening');
    const port = scratch.address().port;
    await new Promise(resolve => scratch.close(resolve));
    await assert.rejects(bunFetch('http://127.0.0.1:' + port + '/secret-path?token=fixture-secret', {}, nodeOptions), error => {
      assert.equal(error.message, 'Bun worker failed before completing the response. (code=1, reason=connect)');
      assert.doesNotMatch(error.message, /secret-path|fixture-secret|127\.0\.0\.1/);
      return true;
    });
  });
  await test('network failures are classified from the cause chain, not the bare TypeError', async () => {
    const cases = [
      ['dns', "Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })"],
      ['tls', "Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } })"],
      ['connect', "Object.assign(new TypeError('fetch failed'), { cause: new AggregateError([Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })]) })"],
      ['worker_error', "Object.assign(new TypeError('fetch failed'), { cause: { code: 'SOME_UNKNOWN' } })"],
      ['invalid_request', "new TypeError('fetch failed')"],
    ];
    for (const [reason, expression] of cases) {
      await withNodePreload(throwingFetchPreload(expression), async () => {
        await assert.rejects(call('/echo'), error => {
          assert.equal(error.message, 'Bun worker failed before completing the response. (code=1, reason=' + reason + ')', expression);
          return true;
        });
      });
    }
  });
  await test('cyclic cause graphs stay bounded and fall back to worker_error', async () => {
    await withNodePreload("const error = new TypeError('fetch failed'); error.cause = error; globalThis.fetch = async () => { throw error; };", async () => {
      await assert.rejects(call('/echo'), error => {
        assert.equal(error.message, 'Bun worker failed before completing the response. (code=1, reason=worker_error)');
        return true;
      });
    });
  });
  await test('worker close signal is surfaced only when allowlisted', async () => {
    const originalSpawn = childProcess.spawn;
    const fakeChild = exitSignal => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => {};
      child.stdin.once('finish', () => {
        child.signalCode = exitSignal;
        child.emit('close', null, exitSignal);
      });
      return child;
    };
    try {
      childProcess.spawn = () => fakeChild('SIGTERM');
      syncBuiltinESMExports();
      await assert.rejects(bunFetch('http://127.0.0.1:1/', {}, { executable: process.execPath }), error => {
        assert.equal(error.message, 'Bun worker failed before completing the response. (signal=SIGTERM)');
        return true;
      });
      childProcess.spawn = () => fakeChild('SIGSECRET');
      syncBuiltinESMExports();
      await assert.rejects(bunFetch('http://127.0.0.1:1/', {}, { executable: process.execPath }), error => {
        assert.equal(error.message, 'Bun worker failed before completing the response.');
        return true;
      });
    } finally {
      childProcess.spawn = originalSpawn;
      syncBuiltinESMExports();
    }
  });
  await test('worker survives a temp sweep: missing file is re-materialized', async () => {
    // A fresh module instance has its own memoized path, so this exercises the
    // real lifecycle without disturbing the instance the suite already uses.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-sweep-'));
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = scratch;
    try {
      const fresh = await import('../src/bun-fetch.js?sweep=1');
      const first = fresh.bunWorkerPath();
      assert.equal(first, path.join(scratch, 'our-free-model', 'run', 'worker.mjs'),
        'the worker must live under the plugin data directory, not the OS temp directory');
      assert(fs.existsSync(first));

      // What an external temp sweep does to the old layout.
      fs.rmSync(first, { force: true });
      assert.equal(fs.existsSync(first), false);

      const second = fresh.bunWorkerPath();
      assert.equal(second, first, 'the path stays stable across re-materialization');
      assert(fs.existsSync(second), 'a missing worker must be rewritten, not left missing');
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
  await test('worker falls back when creating the data directory or writing the file fails', async () => {
    const previousHome = process.env.DSH_HOME;
    for (const failure of ['mkdir', 'write']) {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-worker-fallback-'));
      let fallback;
      try {
        process.env.DSH_HOME = scratch;
        if (failure === 'mkdir') fs.writeFileSync(path.join(scratch, 'our-free-model'), 'blocked');
        else fs.mkdirSync(path.join(scratch, 'our-free-model', 'run', 'worker.mjs'), { recursive: true });
        const fresh = await import(`../src/bun-fetch.js?fallback=${failure}`);
        fallback = fresh.bunWorkerPath();
        assert.notEqual(fallback, path.join(scratch, 'our-free-model', 'run', 'worker.mjs'));
        assert.match(path.basename(path.dirname(fallback)), /^ofm-bun-worker-/);
        assert(fs.statSync(fallback).isFile());
        // Exercise the actual child transport after fallback, then delete the
        // worker and verify a second request recovers without a plugin restart.
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await fresh.bunFetch(base + '/echo', { method: 'POST', body: failure }, nodeOptions);
          assert.equal(await response.text(), failure);
          fs.rmSync(fallback);
          const next = fresh.bunWorkerPath();
          if (next !== fallback) fs.rmSync(path.dirname(fallback), { recursive: true, force: true });
          fallback = next;
        }
      } finally {
        if (fallback) fs.rmSync(path.dirname(fallback), { recursive: true, force: true });
        fs.rmSync(scratch, { recursive: true, force: true });
        if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
      }
    }
  });
  await test('detection prefers OUR_FREE_MODEL_BUN and finds the standard ~/.bun/bin install', async () => {
    const keys = ['OUR_FREE_MODEL_BUN', 'BUN_INSTALL', 'APPDATA', 'PATH', 'USERPROFILE', 'HOME', 'DSH_HOME', 'OFM_HOME'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-detect-'));
    const name = process.platform === 'win32' ? 'bun.exe' : 'bun';
    try {
      const home = path.join(scratch, 'home');
      const standard = path.join(home, '.bun', 'bin', name);
      nativeFixture(standard);
      process.env.USERPROFILE = home;
      process.env.HOME = home;
      process.env.DSH_HOME = path.join(scratch, 'dsh');
      process.env.OFM_HOME = path.join(scratch, 'standalone');
      delete process.env.OUR_FREE_MODEL_BUN;
      delete process.env.BUN_INSTALL;
      delete process.env.APPDATA;
      process.env.PATH = '';
      assert.equal(findBunExecutable(), path.resolve(standard));
      // The explicit override remains the highest-priority candidate.
      process.env.OUR_FREE_MODEL_BUN = process.execPath;
      assert.equal(findBunExecutable(), path.resolve(process.execPath));
      // A stale or mistyped override is skipped, not fatal.
      process.env.OUR_FREE_MODEL_BUN = path.join(scratch, 'missing', name);
      assert.equal(findBunExecutable(), path.resolve(standard));
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
      }
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
  await test('Windows npm-global Bun is found from the account home without APPDATA', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-npm-global-'));
    try {
      const relative = path.join('AppData', 'Roaming', 'npm', 'node_modules', 'bun', 'bin', 'bun.exe');
      const installed = path.join(home, relative);
      nativeFixture(installed, 'win32');
      // A GUI host can start the process without APPDATA in its environment.
      const env = { PATH: '' };
      assert.ok(bunExecutableCandidates({ platform: 'win32', env, home }).includes(installed));
      assert.equal(findBunExecutable({ platform: 'win32', env, home }), installed);
      // The explicit environment root still resolves to the same file.
      assert.equal(findBunExecutable({ platform: 'win32', env: { PATH: '', APPDATA: path.join(home, 'AppData', 'Roaming') }, home }), installed);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  const bun = findBunExecutable();
  if (bun) {
    await test('native Bun loopback byte and streaming verification', async () => {
      const response = await call('/echo', { method: 'POST', body: Uint8Array.from([0, 255, 123]), headers: { 'x-test': 'bun' } }, { executable: bun });
      assert.equal(response.headers.get('x-observed'), 'bun');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0, 255, 123]));
      const decoded = await call('/gzip', {}, { executable: bun });
      assert.equal(decoded.headers.get('content-encoding'), null);
      assert.equal(decoded.headers.get('content-length'), null);
      assert.equal(await decoded.text(), 'decoded ✓');
      const stream = await call('/stream', {}, { executable: bun });
      const reader = stream.body.getReader();
      assert.equal(Buffer.from((await reader.read()).value).toString(), 'first'); release();
      assert.equal(Buffer.from((await reader.read()).value).toString(), 'second'); assert.equal((await reader.read()).done, true);
    });
    console.log(`Native executable: ${bun}`);
  } else console.log('SKIP native Bun loopback: no executable found');
  await test('all workers and server connections released', async () => {
    for (let i = 0; i < 100; i++) {
      if (!process._getActiveHandles().some(h => h.constructor?.name === 'ChildProcess') && sockets.size === 0) break;
      await delay(20);
    }
    assert.equal(process._getActiveHandles().filter(h => h.constructor?.name === 'ChildProcess').length, 0);
    assert.equal(sockets.size, 0);
  });
  console.log(`PASS ${passed} tests. Loopback only; no upstream TLS claim.`);
} finally {
  clearTimeout(deadline);
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => server.close(resolve));
}

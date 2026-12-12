import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { once } from 'node:events';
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
  await fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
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
  await test('managed Bun receipt is read safely and follows the explicit override before system candidates', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-managed-discovery-'));
    const dshHome = path.join(scratch, 'dsh'), dataRoot = path.join(dshHome, 'our-free-model')
    const managedRoot = path.join(dataRoot, 'local-hub', 'runtime', 'bun')
    const versionDir = path.join(managedRoot, '1.4.5')
    const name = process.platform === 'win32' ? 'bun.exe' : 'bun'
    const executable = path.join(versionDir, name)
    try {
      fs.mkdirSync(versionDir, { recursive: true }); fs.writeFileSync(executable, 'synthetic managed executable')
      if (process.platform !== 'win32') fs.chmodSync(executable, 0o755)
      const active = path.join(managedRoot, 'active.json')
      const record = { version: '1.4.5', path: executable, sha256: 'a'.repeat(64), installedAt: '2026-12-12T00:00:00.000Z' }
      fs.writeFileSync(active, JSON.stringify(record))
      const explicit = path.join(scratch, 'explicit', name)
      const systemDirectory = path.join(scratch, 'system')
      const system = path.join(systemDirectory, name)
      const candidates = bunExecutableCandidates({ platform: process.platform, env: { OUR_FREE_MODEL_BUN: explicit, PATH: systemDirectory }, home: scratch, dshHome })
      assert.equal(candidates[0], explicit)
      assert.equal(candidates[1], executable)
      assert.ok(candidates.indexOf(system) > 1)

      // An absolute path outside the managed version directory is ignored.
      fs.writeFileSync(active, JSON.stringify({ ...record, path: system }))
      assert.equal(bunExecutableCandidates({ platform: process.platform, env: {}, home: scratch, dshHome }).includes(system), false)

      // Invalid JSON and a symbolic executable never become candidates.
      fs.writeFileSync(active, '{invalid json')
      assert.equal(bunExecutableCandidates({ platform: process.platform, env: {}, home: scratch, dshHome }).includes(executable), false)
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  });
  await test('managed discovery reuses the standalone default and configured OFM_HOME without PATH changes', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-standalone-discovery-'));
    const name = process.platform === 'win32' ? 'bun.exe' : 'bun';
    const dshHome = path.join(scratch, 'dsh');
    try {
      for (const configured of [false, true]) {
        const dataRoot = configured ? path.join(scratch, 'custom-data') : path.join(scratch, '.our-free-model');
        const root = path.join(dataRoot, 'local-hub', 'runtime', 'bun');
        const executable = path.join(root, '1.4.5', name);
        fs.mkdirSync(path.dirname(executable), { recursive: true });
        fs.writeFileSync(executable, 'managed standalone discovery fixture');
        fs.writeFileSync(path.join(root, 'active.json'), JSON.stringify({
          version: '1.4.5', path: executable, sha256: 'a'.repeat(64), installedAt: '2026-12-12T00:00:00.000Z',
        }));
        const env = configured ? { OFM_HOME: ` ${dataRoot} ` } : {};
        const candidates = bunExecutableCandidates({ platform: process.platform, env, home: scratch, dshHome });
        assert.equal(candidates[0], executable);
        if (configured) assert.ok(!candidates.includes(path.join(scratch, '.our-free-model', 'local-hub', 'runtime', 'bun', '1.4.5', name)));
      }
    } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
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
    const keys = ['OUR_FREE_MODEL_BUN', 'BUN_INSTALL', 'APPDATA', 'PATH', 'USERPROFILE', 'HOME'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-detect-'));
    const name = process.platform === 'win32' ? 'bun.exe' : 'bun';
    try {
      const home = path.join(scratch, 'home');
      const standard = path.join(home, '.bun', 'bin', name);
      fs.mkdirSync(path.dirname(standard), { recursive: true });
      fs.writeFileSync(standard, '');
      if (process.platform !== 'win32') fs.chmodSync(standard, 0o755);
      process.env.USERPROFILE = home;
      process.env.HOME = home;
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

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { inspect } from 'node:util'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createWorkbenchLauncher } from '../launcher.mjs'
import { createHostWorkbenchLauncher } from '../host-launcher.mjs'
import { openWorkbenchDownload, assetName, LATEST_URL } from '../index.mjs'
import { digest } from '../source.mjs'
import { hashFile } from '../../plugin-platform/helpers/filesystem.mjs'

test.describe('real Windows ownership and workbench launcher', { skip: process.platform !== 'win32' }, () => {
// This is an OFM-owned CLI fixture interpreted by a verified copy of local Node.
// It is not upstream Magpie code, and no downloaded third-party CLI is executed.
const fixture = String.raw`
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),net=require('node:net'),{spawn}=require('node:child_process');
const opts=JSON.parse(fs.readFileSync('fixture-options.json','utf8'));
const args=process.argv.slice(2);if(args.length!==3||args[0]!=='--addr'||args[2]!=='--no-open')process.exit(42);
const webPort=Number(args[1].split(':')[1]),gatewayPort=Number(process.env.MAGPIE_ADDR.split(':')[1]);
const config=path.join(process.env.XDG_CONFIG_HOME,'magpie','settings.json');
const key=process.env.MAGPIE_WEB_KEY;
const observed={pid:process.pid,args,cwd:process.cwd(),home:process.env.HOME,userprofile:process.env.USERPROFILE,appdata:process.env.APPDATA,localappdata:process.env.LOCALAPPDATA,config:process.env.XDG_CONFIG_HOME,pathEmpty:process.env.PATH==='',nodeOptionsAbsent:!process.env.NODE_OPTIONS,secretAbsent:!process.env.OFM_LAUNCHER_TEST_SECRET,discovery:process.env.MAGPIE_NO_ACCOUNTS,noInstall:process.env.MAGPIE_NO_INSTALL};
function publish(){fs.writeFileSync('fixture-observed.json',JSON.stringify(observed));}
if(opts.tree){
 const childCode="const{spawn}=require('node:child_process');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true});process.stdout.write(JSON.stringify({child:process.pid,grandchild:g.pid})+'\\n');setInterval(()=>{},1000);";
 const c=spawn(process.execPath,['-e',childCode],{stdio:['ignore','pipe','ignore'],detached:true});
 let held='';c.stdout.on('data',bytes=>{held+=bytes;if(held.includes('\n')){Object.assign(observed,JSON.parse(held.trim()));publish();}});
}else publish();
if(opts.foreignListener&&!process.env.OFM_FIXTURE_INNER){const c=spawn(process.execPath,[process.argv[1],...args],{env:{...process.env,OFM_FIXTURE_INNER:'1'},stdio:'ignore',detached:true});observed.listenerChild=c.pid;publish();setInterval(()=>{},1000);return;}
if(opts.exitMs)setTimeout(()=>process.exit(27),opts.exitMs);
if(opts.noListen){setInterval(()=>{},1000);return;}
const server=http.createServer((req,res)=>{
 if(opts.hang)return;
 if(!opts.noAuth&&req.headers.cookie!=='magpie_web_'+webPort+'='+key){res.writeHead(401);res.end('private');return;}
 if(opts.enableDiscovery&&req.method==='POST'&&req.url==='/api/settings/account-discovery'){
  let raw='';req.on('data',chunk=>{raw+=chunk;if(raw.length>65536)req.destroy();});req.on('end',()=>{
   const change=JSON.parse(raw);const saved=JSON.parse(fs.readFileSync(config,'utf8'));
   if(change.off===false)delete saved.noAccountDiscovery;else if(change.off===true)saved.noAccountDiscovery=true;
   fs.writeFileSync(config,JSON.stringify(saved));
   res.setHeader('content-type','application/json');res.end(JSON.stringify({...saved,version:'1.2.3',dir:path.dirname(config)}));
  });return;
 }
 if(req.url!=='/api/settings'){res.writeHead(404);res.end();return;}
 const saved=JSON.parse(fs.readFileSync(config,'utf8'));
 if(opts.omitFalse){delete saved.lan;delete saved.autoRestart;fs.writeFileSync(config,JSON.stringify(saved));}
 const body={...saved,version:opts.wrongVersion?'0.0.1':'1.2.3',dir:path.dirname(config)};
 res.setHeader('content-type','application/json');res.end(opts.malformed?'not-json':JSON.stringify(body));
});
const gateway=net.createServer(socket=>socket.destroy());
gateway.listen(gatewayPort,'127.0.0.1');server.listen(webPort,'127.0.0.1');
process.stdout.write('CLI diagnostic secret is never an F24 frame: '+key+'\\n');
process.on('SIGTERM',()=>{});
`
let root, engine, node, launcher
const created = new Set(), evidence = []
const elapsed = ms => new Promise(resolve => setTimeout(resolve, ms))
const code = expected => error => { assert.equal(error.code, expected); assert.equal(error.message, expected); return true }
async function eventually(fn, timeoutMs = 7000) {
  const until = Date.now() + timeoutMs
  for (;;) { if (await fn()) return; if (Date.now() > until) throw new Error('FIXTURE_DEADLINE'); await elapsed(30) }
}
async function profile(t, mode = {}) {
  const directory = await fs.mkdtemp(path.join(root, 'profile-'))
  await fs.writeFile(path.join(directory, 'web'), fixture)
  await fs.writeFile(path.join(directory, 'fixture-options.json'), JSON.stringify(mode))
  t.after(async () => { for (const handle of [...created]) { await handle.stop(); created.delete(handle) } })
  return directory
}
const input = directory => ({ executable: engine, dataDir: directory, version: 'v1.2.3', platform: `${process.platform}-${process.arch}`, sha256: node.sha256, args: ['web'] })
async function start(directory, current = launcher, options = {}) { const handle = await current.start({ ...input(directory), ...options }); created.add(handle); return handle }
const isAlive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }

test.before(async () => {
  assert.equal(process.platform, 'win32', 'This suite requires the actual Windows ownership oracle')
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-f14-launcher-'))
  const bin = path.join(root, 'bin'); await fs.mkdir(bin); engine = path.join(bin, 'fixture-cli.exe'); await fs.copyFile(process.execPath, engine)
  node = { executable: process.execPath, ...await hashFile(process.execPath), version: process.versions.node, platform: `${process.platform}-${process.arch}` }
  const notice = path.join(root, 'FIXTURE-NOTICE.node')
  await fs.writeFile(notice, 'OFM-owned mechanism fixture notice only. This is not the Node.js license. Actual Node license inventory: NOT_VERIFIED. No downloaded runtime.\n')
  node.license = { path: notice, ...await hashFile(notice), spdx: 'MIT', kind: 'fixture-notice', source: 'fixture:ofm/local-node-license-not-inventoried' }
  launcher = await createWorkbenchLauncher({ directory: path.join(root, 'manager'), nodeRuntime: node, purpose: 'mechanism-fixture', policy: () => true, authorize: () => true, readyTimeoutMs: 20000 })
})
test.after(async () => {
  for (const handle of created) await handle.stop()
  await launcher?.close()
  const report = { at: new Date().toISOString(), actualMagpieWeb: 'NOT_RUN', actualNodeLicenseInventory: 'NOT_VERIFIED', fixtureNotice: 'Explicit fixture-only declaration, rejected by production purpose', cases: evidence }
  const destination = path.resolve('.verify/F14-launcher-agent')
  await fs.mkdir(destination, { recursive: true }); await fs.writeFile(path.join(destination, 'observed-fixtures.json'), JSON.stringify(report, null, 2))
  if (root) { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('ofm-f14-launcher-')); await fs.rm(root, { recursive: true, force: true }) }
})

test('production refuses missing and fixture-only Node license provenance and verifies exact runtime bytes', { timeout: 15000 }, async () => {
  const base = { directory: path.join(root, 'unused'), nodeRuntime: node, policy: () => true, authorize: () => true }
  await assert.rejects(createWorkbenchLauncher(base), code('MAGPIE_LAUNCHER_LICENSE_NOT_READY'))
  await assert.rejects(createWorkbenchLauncher({ ...base, nodeRuntime: { ...node, license: null } }), code('MAGPIE_LAUNCHER_LICENSE_NOT_READY'))
  await assert.rejects(createWorkbenchLauncher({ ...base, purpose: 'mechanism-fixture', nodeRuntime: { ...node, sha256: '0'.repeat(64) } }), code('MAGPIE_LAUNCHER_DIGEST_MISMATCH'))
  evidence.push({ case: 'runtime-lock-license', productionFixtureNoticeRejected: true, actualNodeLicenseInventory: 'NOT_VERIFIED' })
})

test('creation and host authorization failures use fixed codes without paths, inherited error fields or CLI execution', { timeout: 30000 }, async t => {
  const base = { directory: path.join(root, 'refusal-manager'), nodeRuntime: node, purpose: 'mechanism-fixture', policy: () => true, authorize: () => true }
  await assert.rejects(createWorkbenchLauncher({ ...base, nodeRuntime: { ...node, executable: path.join(root, 'missing-runtime.exe') } }), code('MAGPIE_LAUNCHER_FAILED'))
  await assert.rejects(createWorkbenchLauncher({ ...base, nodeRuntime: { ...node, license: { ...node.license, path: path.join(root, 'missing-license.txt') } } }), code('MAGPIE_LAUNCHER_FAILED'))
  let throws = false
  const denied = await createWorkbenchLauncher({ ...base, authorize(_scope, details) {
    if (details?.operation !== 'workbench.launch') return true
    if (throws) throw Object.assign(new Error('Host callback private diagnostic at ' + root), { code: 'toString' })
    return false
  } })
  t.after(() => denied.close())
  const directory = await profile(t)
  await assert.rejects(start(directory, denied), code('MAGPIE_LAUNCHER_DENIED'))
  throws = true
  await assert.rejects(start(directory, denied), code('MAGPIE_LAUNCHER_FAILED'))
  assert.equal(await fs.stat(path.join(directory, 'fixture-observed.json')).then(() => true, () => false), false)
  assert.equal(denied.status().active, 0)
  evidence.push({ case: 'creation-authorization-refusal', fixedCodes: true, pathsAndInheritedFieldsRemoved: true, cliNotExecuted: true })
})

test('real CLI starts with isolated profile, fixed loopback/auth and true F24-owned process identity', { timeout: 45000 }, async t => {
  const directory = await profile(t), handle = await start(directory)
  assert.deepEqual(await handle.ready(), { ready: true, owned: true })
  assert.equal(launcher.status().platform, `win32-${process.arch}`)
  const connection = handle.connection(), observed = JSON.parse(await fs.readFile(path.join(directory, 'fixture-observed.json'), 'utf8'))
  assert.equal(observed.pid, connection.pid); assert.ok(isAlive(observed.pid)); assert.equal(observed.cwd, directory)
  assert.equal(observed.home, path.join(directory, 'home')); assert.equal(observed.userprofile, observed.home)
  assert.equal(observed.appdata, path.join(directory, 'appdata')); assert.equal(observed.localappdata, path.join(directory, 'localappdata'))
  assert.equal(observed.pathEmpty, true); assert.equal(observed.nodeOptionsAbsent, true); assert.equal(observed.secretAbsent, true)
  assert.equal(observed.discovery, undefined); assert.equal(observed.noInstall, '1')
  assert.match(connection.origin, /^http:\/\/127\.0\.0\.1:\d+$/); assert.notEqual(connection.origin, connection.gatewayOrigin)
  assert.equal((await fetch(connection.origin + '/api/settings')).status, 401)
  const headers = connection.headersFor({ method: 'GET', path: '/api/settings' })
  const authorized = await fetch(connection.origin + '/api/settings', { headers, redirect: 'manual' }); assert.equal(authorized.status, 200)
  const settings = await authorized.json(); assert.equal(settings.noAutoUpdate, true); assert.equal(settings.noAutoDownload, true); assert.equal(settings.autoRestart, false); assert.equal(settings.noAccountDiscovery, true)
  const token = headers.cookie.split('=')[1]
  assert.equal(connection.cookie, undefined)
  for (const method of ['GET', 'POST', 'HEAD', 'DELETE']) for (const target of ['/api/update', '/api/update/check', '/api/update/install', '/api/restart', '/api/quit/disconnect']) assert.throws(() => connection.headersFor({ method, path: target }), code('MAGPIE_LAUNCHER_REQUEST_DENIED'))
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) for (const target of ['/api/settings', '/api/settings/accounts', '/api/settings/lan', '/api/settings/port', '/api/settings/join', '/api/settings/https', '/api/settings/mtls', '/api/settings/cors', '/api/settings/allowips']) assert.throws(() => connection.headersFor({ method, path: target }), code('MAGPIE_LAUNCHER_REQUEST_DENIED'))
  for (const target of ['/api/settings/redact-actions', '/api/settings/redact-rules', '/api/settings/redact-route', '/api/settings/redact-allow', '/api/settings/text-size']) assert.equal(connection.headersFor({ method: 'POST', path: target }).cookie, headers.cookie)
  for (const target of ['//foreign.invalid/api/settings', '/api/%75pdate/check', '/api//update/check', '/api/test/../update/check', '/api\\update', '/api/settings#x']) assert.throws(() => connection.headersFor({ method: 'GET', path: target }), code('MAGPIE_LAUNCHER_REQUEST_DENIED'))
  for (const value of [JSON.stringify(handle), inspect(handle), JSON.stringify(launcher), JSON.stringify(connection), inspect(connection), JSON.stringify(headers), inspect(headers)]) { assert.equal(value.includes(token), false); assert.equal(value.includes(directory), false) }
  evidence.push({ case: 'real-cli-ready', pid: observed.pid, loopback: true, authenticated: true, isolated: true, nodeLicense: handle.status().nodeLicense })
})

test('separate runs use fresh tokens and ports and successful startup signals do not own later lifetime', { timeout: 55000 }, async t => {
  const firstDir = await profile(t), secondDir = await profile(t), controller = new AbortController()
  const first = await start(firstDir, launcher, { signal: controller.signal }), a = first.connection()
  controller.abort(); await elapsed(50); assert.equal(first.status().state, 'ready'); assert.deepEqual(await first.ready(), { ready: true, owned: true })
  const second = await start(secondDir), b = second.connection()
  assert.notEqual(a.headersFor({ method: 'GET', path: '/api/settings' }).cookie, b.headersFor({ method: 'GET', path: '/api/settings' }).cookie); assert.notEqual(a.origin, b.origin); assert.notEqual(a.pid, b.pid)
  await first.stop(); assert.equal(first.status().state, 'stopped'); assert.equal(second.status().state, 'ready')
  assert.throws(() => a.headersFor({ method: 'GET', path: '/api/settings' }), code('MAGPIE_LAUNCHER_NOT_READY'))
  evidence.push({ case: 'per-run-isolation', uniqueTokens: true, uniquePorts: true, startupAbortDetached: true })
})

test('stop kills detached CLI children and grandchildren and shares one confirmed completion', { timeout: 45000 }, async t => {
  const directory = await profile(t, { tree: true }), handle = await start(directory)
  let observed
  await eventually(async () => { observed = JSON.parse(await fs.readFile(path.join(directory, 'fixture-observed.json'), 'utf8').catch(() => '{}')); return !!observed.grandchild })
  assert.ok([observed.pid, observed.child, observed.grandchild].every(isAlive))
  const first = handle.stop(), second = handle.stop(); assert.equal(first, second)
  assert.deepEqual(await first, { stopped: true })
  await eventually(() => [observed.pid, observed.child, observed.grandchild].every(pid => !isAlive(pid)))
  evidence.push({ case: 'job-descendant-termination', pids: [observed.pid, observed.child, observed.grandchild], allGone: true })
})

test('missing auth and wrong version never produce ready and leak no CLI diagnostics', { timeout: 65000 }, async t => {
  for (const mode of [{ noAuth: true }, { wrongVersion: true }, { malformed: true }]) {
    const directory = await profile(t, mode)
    await assert.rejects(start(directory), error => { assert.equal(error.message, error.code); assert.equal(error.message.includes('diagnostic'), false); return true })
    const observed = JSON.parse(await fs.readFile(path.join(directory, 'fixture-observed.json'), 'utf8'))
    await eventually(() => !isAlive(observed.pid))
  }
  evidence.push({ case: 'auth-version-json-refusal', allStopped: true })
})

test('persistent settings drift terminates the owned process and preserves update prohibition', { timeout: 40000 }, async t => {
  const directory = await profile(t), handle = await start(directory), pid = handle.connection().pid
  const file = path.join(directory, 'config', 'magpie', 'settings.json'), settings = JSON.parse(await fs.readFile(file, 'utf8'))
  await fs.writeFile(file, JSON.stringify({ ...settings, noAutoUpdate: false }))
  await eventually(() => !isAlive(pid)); await eventually(() => handle.status().state !== 'ready')
  assert.equal(handle.status().owned, false); await handle.stop()
  evidence.push({ case: 'persistent-update-settings-drift', childTerminated: true, reportedReady: false })
})

test('omitted default-false settings written by the official CLI keep the workbench healthy', { timeout: 40000 }, async t => {
  const directory = await profile(t, { omitFalse: true }), handle = await start(directory), pid = handle.connection().pid
  const file = path.join(directory, 'config', 'magpie', 'settings.json')
  await eventually(async () => {
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    return saved.lan === undefined && saved.autoRestart === undefined
  })
  await elapsed(700)
  assert.equal(isAlive(pid), true)
  assert.equal(handle.status().state, 'ready')
  assert.deepEqual(await handle.ready(), { ready: true, owned: true })
  evidence.push({ case: 'omitted-default-false-settings', stillReady: true })
})

test('enabling subscription accounts through the official route keeps the workbench alive and stays enabled after restart', { timeout: 45000 }, async t => {
  const directory = await profile(t, { enableDiscovery: true }), handle = await start(directory), connection = handle.connection(), pid = connection.pid
  const file = path.join(directory, 'config', 'magpie', 'settings.json')
  const headers = connection.headersFor({ method: 'POST', path: '/api/settings/account-discovery' })
  const response = await fetch(connection.origin + '/api/settings/account-discovery', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ off: false }), redirect: 'manual' })
  assert.equal(response.status, 200)
  assert.equal(Boolean((await response.json()).noAccountDiscovery), false)
  await elapsed(700)
  assert.equal(isAlive(pid), true)
  assert.equal(handle.status().state, 'ready')
  assert.deepEqual(await handle.ready(), { ready: true, owned: true })
  assert.equal(Boolean(JSON.parse(await fs.readFile(file, 'utf8')).noAccountDiscovery), false)
  await handle.stop()
  const restarted = await start(directory)
  await elapsed(400)
  assert.equal(isAlive(restarted.connection().pid), true)
  assert.equal(restarted.status().state, 'ready')
  assert.equal(Boolean(JSON.parse(await fs.readFile(file, 'utf8')).noAccountDiscovery), false)
  evidence.push({ case: 'enable-subscription-accounts', stillReady: true, persistedAcrossRestart: true })
})

test('an authenticated listener owned by the CLI child cannot impersonate the exact selected CLI PID', { timeout: 40000 }, async t => {
  const directory = await profile(t, { foreignListener: true })
  await assert.rejects(start(directory), code('MAGPIE_LAUNCHER_OWNERSHIP_FAILED'))
  const observed = JSON.parse(await fs.readFile(path.join(directory, 'fixture-observed.json'), 'utf8'))
  await eventually(() => !isAlive(observed.pid))
  evidence.push({ case: 'foreign-listener-pid-refused', authenticatedHealthAloneInsufficient: true, allOwnedProcessesStopped: true })
})

test('a replaced private profile directory and an unexpected CLI exit revoke readiness and kill descendants', { timeout: 65000 }, async t => {
  const directory = await profile(t), handle = await start(directory), pid = handle.connection().pid
  const foreign = await fs.mkdtemp(path.join(root, 'foreign-profile-')); await fs.writeFile(path.join(foreign, 'sentinel'), 'untouched')
  await fs.rename(path.join(directory, 'home'), path.join(directory, 'saved-home'))
  await fs.symlink(foreign, path.join(directory, 'home'), 'junction')
  await eventually(() => !isAlive(pid)); assert.equal(await fs.readFile(path.join(foreign, 'sentinel'), 'utf8'), 'untouched'); await handle.stop()
  const treeDir = await profile(t, { tree: true }), live = await start(treeDir), connection = live.connection()
  let observed
  await eventually(async () => { observed = JSON.parse(await fs.readFile(path.join(treeDir, 'fixture-observed.json'), 'utf8').catch(() => '{}')); return !!observed.grandchild })
  process.kill(connection.pid)
  await eventually(() => [observed.pid, observed.child, observed.grandchild].every(value => !isAlive(value)))
  await eventually(() => live.status().state !== 'ready'); assert.equal(live.status().owned, false)
  evidence.push({ case: 'directory-drift-and-cli-exit', foreignProfileUnchanged: true, descendantsGone: true, automaticRestart: false })
})

test('digest, profile ownership, pre-cancel and finite startup timeout refuse unbounded work', { timeout: 65000 }, async t => {
  const directory = await profile(t), controller = new AbortController(); controller.abort()
  await assert.rejects(start(directory, launcher, { signal: controller.signal }), code('MAGPIE_LAUNCHER_CANCELLED'))
  await assert.rejects(start(directory, launcher, { sha256: '0'.repeat(64) }), code('MAGPIE_LAUNCHER_DIGEST_MISMATCH'))
  const handle = await start(directory)
  await assert.rejects(start(directory), error => { assert.equal(error.message, error.code); return true })
  assert.equal(handle.status().state, 'ready')
  await handle.stop()
  const limited = await createWorkbenchLauncher({ directory: path.join(root, 'limited-manager'), nodeRuntime: node, purpose: 'mechanism-fixture', policy: () => true, authorize: () => true, readyTimeoutMs: 7000 })
  try {
    const stalled = await profile(t, { noListen: true })
    const started = Date.now(); await assert.rejects(start(stalled, limited), error => { assert.equal(error.message, error.code); return true }); assert.ok(Date.now() - started < 20000)
    const observed = JSON.parse(await fs.readFile(path.join(stalled, 'fixture-observed.json'), 'utf8').catch(() => '{}'))
    if (observed.pid) await eventually(() => !isAlive(observed.pid))
  } finally { await limited.close() }
  evidence.push({ case: 'digest-owner-cancel-deadline', finite: true, originalOwnerPreserved: true })
})

test('caller abort during actual CLI health wait and ready cancellation stop owned work', { timeout: 55000 }, async t => {
  const directory = await profile(t, { noListen: true }), controller = new AbortController()
  const starting = start(directory, launcher, { signal: controller.signal }), expected = assert.rejects(starting, error => { assert.equal(error.message, error.code); return true })
  let observed
  await eventually(async () => { observed = JSON.parse(await fs.readFile(path.join(directory, 'fixture-observed.json'), 'utf8').catch(() => '{}')); return !!observed.pid }, 18000)
  controller.abort(); await expected; await eventually(() => !isAlive(observed.pid))
  const live = await start(await profile(t)), pid = live.connection().pid, cancelled = new AbortController(); cancelled.abort()
  await assert.rejects(live.ready({ signal: cancelled.signal }), code('MAGPIE_LAUNCHER_CANCELLED')); await eventually(() => !isAlive(pid))
  evidence.push({ case: 'in-flight-cancel', realCliStarted: true, allGone: true })
})

test('downloaded signed fixture bytes reach READY only through the trusted launcher and disable confirms termination', { timeout: 65000 }, async t => {
  const bytes = await fs.readFile(engine), key = generateKeyPairSync('ed25519'), name = assetName(node.platform)
  const sums = Buffer.from(`${node.sha256}  ${name}\n`), signature = Buffer.from(sign(null, Buffer.concat([Buffer.from('magpie release 1.2.3\n'), sums]), key.privateKey).toString('base64') + '\n')
  const files = new Map([[name, bytes], ['SHA256SUMS', sums], ['SHA256SUMS.sig', signature]])
  const base = 'https://github.com/yetone/magpie-releases/releases/download/v1.2.3/'
  const assets = []
  for (const [filename, body] of files) assets.push({ id: 100 + assets.length, name: filename, size: body.length, digest: `sha256:${digest(body)}`, browser_download_url: base + filename })
  const metadata = Buffer.from(JSON.stringify({ id: 99, tag_name: 'v1.2.3', draft: false, prerelease: false, assets })), sockets = new Set(), requests = []
  const server = http.createServer((req, res) => {
    const target = new URL(req.url, 'http://127.0.0.1').searchParams.get('url'); requests.push(target)
    const body = target === LATEST_URL ? metadata : target?.startsWith(base) ? files.get(target.slice(base.length)) : null
    if (!body) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-length': body.length }); res.end(body)
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`, directory = path.join(root, 'download-store')
  let host, captured
  t.after(async () => { await host?.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)) })
  const request = async (url, config) => {
    const response = await fetch(`${origin}/route?url=${encodeURIComponent(url)}`, { signal: config.signal, redirect: 'manual' })
    return { status: response.status, headers: response.headers, body: response.body, cancel: () => response.body.cancel() }
  }
  host = await openWorkbenchDownload({ directory, platform: node.platform, request, launcher: { async start(value) { captured = await launcher.start(value); created.add(captured); return captured } }, trustedKeys: [{ id: 'local-fixture-only', publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }), source: 'Ephemeral OFM mechanism fixture key, never an official Magpie key.' }], readyTimeoutMs: 30000, stopTimeoutMs: 30000, timeoutMs: 60000 })
  const plan = await host.check({ action: 'download' }), installed = await host.download({ action: 'download', planId: plan.planId })
  assert.equal(installed.signature.state, 'VERIFIED'); assert.equal(installed.readiness, 'READY_BYTES_ONLY'); assert.equal(captured, undefined)
  const data = path.join(directory, 'data', plan.planId); await fs.mkdir(data)
  await fs.writeFile(path.join(data, 'web'), fixture); await fs.writeFile(path.join(data, 'fixture-options.json'), '{}')
  assert.equal((await host.enable()).state, 'READY'); assert.equal(host.status().ready, true)
  const pid = captured.connection().pid
  assert.ok(isAlive(pid)); await host.disable(); await eventually(() => !isAlive(pid)); assert.equal((await host.readiness()).processConnected, false)
  assert.equal(requests.length, 4)
  evidence.push({ case: 'downloader-launcher-integration', fixtureSignatureVerified: true, downloadDidNotExecute: true, realOwnedCliReachedReady: true, disableConfirmedGone: true, actualMagpie: 'NOT_RUN' })
})

test('host facade authorizes the real helper dependency closure and owns its session', { timeout: 45000 }, async t => {
  const dataDir = path.join(root, 'host-facade'), slot = digest(await fs.readFile(engine))
  const executable = path.join(dataDir, 'versions', slot, 'magpie.exe'), profileDir = path.join(dataDir, 'data', slot)
  await fs.mkdir(path.dirname(executable), { recursive: true }); await fs.mkdir(profileDir, { recursive: true })
  await fs.copyFile(engine, executable); await fs.writeFile(path.join(profileDir, 'web'), fixture); await fs.writeFile(path.join(profileDir, 'fixture-options.json'), '{}')
  const hostLauncher = createHostWorkbenchLauncher({ directory: path.join(dataDir, 'windows-launcher'), purpose: 'mechanism-fixture', resolveRuntime: async () => node,
    createLauncher: options => createWorkbenchLauncher({ ...options, readyTimeoutMs: 20000 }) })
  t.after(() => hostLauncher.close())
  const handle = await hostLauncher.start({ executable, dataDir: profileDir, version: 'v1.2.3', platform: node.platform, sha256: slot, args: ['web'] })
  assert.deepEqual(await handle.ready(), { ready: true, owned: true })
  assert.equal(JSON.parse(await fs.readFile(path.join(profileDir, 'fixture-observed.json'), 'utf8')).nodeOptionsAbsent, true)
  assert.deepEqual(await handle.stop(), { stopped: true })
  const running = await hostLauncher.start({ executable, dataDir: profileDir, version: 'v1.2.3', platform: node.platform, sha256: slot, args: ['web'] })
  assert.deepEqual(await running.ready(), { ready: true, owned: true })
  const pid = running.connection().pid, closing = hostLauncher.close()
  assert.equal(hostLauncher.close(), closing)
  await closing
  await eventually(() => !isAlive(pid))
  await assert.rejects(hostLauncher.start({ executable, dataDir: profileDir, version: 'v1.2.3', platform: node.platform, sha256: slot, args: ['web'] }), code('MAGPIE_LAUNCHER_CLOSED'))
  evidence.push({ case: 'host-facade-helper-integration', actualLauncher: true, ownedSessionStopped: true, directCloseTerminatedSession: true })
})

test('launcher close drains pending startup and stops all independent owned sessions', { timeout: 65000 }, async t => {
  const live = await start(await profile(t)), pid = live.connection().pid
  const directory = await profile(t, { noListen: true }), pending = start(directory)
  const expected = assert.rejects(pending, error => { assert.equal(error.message, error.code); return true })
  let observed
  await eventually(async () => { observed = JSON.parse(await fs.readFile(path.join(directory, 'fixture-observed.json'), 'utf8').catch(() => '{}')); return !!observed.pid }, 18000)
  const first = launcher.close(), second = launcher.close(); assert.equal(first, second)
  await first; await expected
  await eventually(() => !isAlive(pid) && !isAlive(observed.pid))
  assert.equal(launcher.status().state, 'closed'); assert.equal(launcher.status().active, 0)
  await assert.rejects(start(directory), code('MAGPIE_LAUNCHER_CLOSED'))
  evidence.push({ case: 'launcher-close', pendingStartupDrained: true, independentSessionsGone: true, newWorkRefused: true })
})

})

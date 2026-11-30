import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { openHelperManager } from '../index.mjs'
import { fixtureLock, finalize } from './fixture-lock.mjs'
import { createProductionProcessPorts, validateProcessAccount } from '../../production-process.mjs'

test('locked CLI byte profiles isolate homes, preserve renewal, validate scope and cancel the owned process', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-byte-process-'))
  let manager
  t.after(async () => { await manager?.close(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true }) })
  const script = `import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
    process.stdout.write(JSON.stringify({home:process.env.HOME,grok:process.env.GROK_HOME,path:process.env.PATH,private:process.env.OFM_BYTE_PRIVATE_ENV??null})+'\\n');
    readline.createInterface({input:process.stdin}).on('line',text=>{const value=JSON.parse(text);if(value.write){fs.writeFileSync(path.join(process.env.HOME,'auth.json'),value.write);process.stdout.write('saved\\n')}if(value.exit)process.exit(0)});`
  const scriptFile = path.join(root, 'byte.mjs'); await fs.writeFile(scriptFile, script)
  const setup = fixtureLock()
  setup.helper.files = [{ path: 'helper.mjs', size: Buffer.byteLength(script), sha256: createHash('sha256').update(script).digest('hex'), source: { kind: 'local', path: scriptFile } }]
  setup.helper.descriptor.size = Buffer.byteLength(script); finalize(setup.helper)
  setup.ref = { id: setup.helper.descriptor.id, version: setup.helper.descriptor.version, sha256: setup.helper.descriptor.sha256 }
  manager = await openHelperManager({ directory: path.join(root, 'manager'), lock: setup.lock, policy: () => true, authorize: () => true })
  await manager.prepare(setup.ref)
  let allowed = true
  const artifactDigest = 'a'.repeat(64), ref = { packageId: 'test-cli', providerId: 'test-cli', accountId: 'dedicated-fixture' }
  const manifest = { permissions: { helpers: ['fixture'], storage: true, network: [] }, contributes: { providers: [{ id: 'test-cli' }] } }
  const ports = createProductionProcessPorts({ manager, profiles: { 'fixture/acp': { dependency: setup.ref, homeEnvironment: ['GROK_HOME'] } }, packageId: ref.packageId, artifactDigest, manifest,
    validateScope: async () => { if (!allowed) throw Error('revoked') },
  })
  const input = { helperId: 'fixture', profileId: 'acp', accountRef: ref, artifactDigest, sessionId: 'fixture-session', homeId: 'login-one', isolatedHome: true, privateFiles: [{ root: 'home', path: 'auth.json', text: 'original-private-token' }] }
  const handles = []; t.after(async () => { await Promise.allSettled(handles.map(handle => handle.close())) })
  const start = async value => { const handle = await ports.open({ ...input, ...value }); handles.push(handle); return { handle, output: handle.output[Symbol.asyncIterator]() } }
  const prior = process.env.OFM_BYTE_PRIVATE_ENV; process.env.OFM_BYTE_PRIVATE_ENV = 'must-not-inherit'
  let first
  try { first = await start() } finally { if (prior === undefined) delete process.env.OFM_BYTE_PRIVATE_ENV; else process.env.OFM_BYTE_PRIVATE_ENV = prior }
  const environment = JSON.parse(Buffer.from((await first.output.next()).value).toString().trim())
  assert.equal(environment.home, environment.grok); assert.equal(environment.path, ''); assert.equal(environment.private, null)
  assert.ok(path.relative(root, environment.home).startsWith('manager'))
  await first.handle.write(Buffer.from(JSON.stringify({ write: 'renewed-private-token' }) + '\n')); await first.output.next()
  await first.handle.write(Buffer.from('{"exit":true}\n')); assert.equal((await first.handle.exit).code, 0)
  assert.equal(await first.handle.readPrivateFile({ root: 'home', path: 'auth.json' }), 'renewed-private-token'); await first.handle.close()
  const second = await start(); await second.output.next()
  assert.equal(await second.handle.readPrivateFile({ root: 'home', path: 'auth.json' }), 'renewed-private-token')
  await assert.rejects(second.handle.readPrivateFile({ root: 'home', path: '../elsewhere' }), { code: 'HELPER_FILE_BOUNDARY' })
  await second.handle.close()
  const controller = new AbortController(), third = await start({ homeId: 'login-two', signal: controller.signal }); await third.output.next()
  assert.equal(await third.handle.readPrivateFile({ root: 'home', path: 'auth.json' }), 'original-private-token')
  controller.abort(); await third.handle.exit; await third.handle.close()
  await assert.rejects(ports.open({ ...input, command: process.execPath }), { code: 'NATIVE_PROCESS_SCOPE_DENIED' })
  await assert.rejects(ports.open({ ...input, environment: { NODE_OPTIONS: '--inspect' } }), { code: 'NATIVE_PROCESS_SCOPE_DENIED' })
  await assert.rejects(ports.open({ ...input, profileId: 'unreviewed' }), { code: 'NATIVE_PROCESS_PROFILE_NOT_READY' })
  allowed = false; await assert.rejects(ports.open(input), /revoked/)
  const account = { enabled: true, state: 'expired', revision: 4, credential: { id: 'private-ref', revision: 4 } }
  const authority = { accounts: { get: () => account } }
  validateProcessAccount(authority, ref.packageId, { accountRef: ref, expectedRevision: 4 })
  assert.throws(() => validateProcessAccount(authority, ref.packageId, { accountRef: ref, expectedRevision: 3 }), { code: 'NATIVE_PROCESS_SCOPE_DENIED' })
})

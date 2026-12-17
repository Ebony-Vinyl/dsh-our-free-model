import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { openOperations, validateOutput } from '../index.mjs'
import { createTransport } from '../../transport/index.mjs'
import { assertContract } from '../../../../packages/plugin-sdk/src/index.mjs'

const accountRef = { packageId: 'fixture-ops', providerId: 'fixture-provider', accountId: 'fixture-account' }
const scope = { packageIds: [accountRef.packageId], permissions: ['operations', 'resources'] }
const options = { scope }
const request = (kind = 'action', input = {}, extra = {}) => ({ requestId: 'fixture-operation', accountRef, kind, input, ...extra })
const code = value => error => { assert.equal(error.code, value); assert.equal(error.message, value); return true }
const collect = async input => { const result = []; for await (const item of input) result.push(item); return result }
const bytes = async input => Buffer.concat(await collect(input))
const cleanupHooks = new WeakMap()
function cleanup(t, fn) {
  let hooks = cleanupHooks.get(t)
  if (!hooks) {
    hooks = []; cleanupHooks.set(t, hooks)
    t.after(async () => {
      const failures = []
      for (const close of hooks.reverse()) { try { await close() } catch (error) { failures.push(error) } }
      if (failures.length) throw new AggregateError(failures, 'Fixture cleanup failed')
    })
  }
  hooks.push(fn)
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-f26-'))
  cleanup(t, async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('ofm-f26-')); await fs.rm(root, { recursive: true, force: true }) })
  return root
}
async function host(t, config = {}) {
  const value = await openOperations({ directory: config.directory ?? await directory(t), authorize: (_operation, current) => current.permissions.includes('operations'), timeoutMs: 1500, pollMs: 5, ...config })
  cleanup(t, () => value.close()); return value
}
function register(value, adapter, extra = {}) { return value.register({ packageId: accountRef.packageId, providerId: accountRef.providerId, version: '1.0.0', kinds: ['chat', 'responses', 'messages', 'embedding', 'rerank', 'decision', 'image', 'video', 'audio', 'action', 'tool'], adapter, ...extra }) }
async function server(t, handler) {
  const instance = http.createServer(handler), sockets = new Set()
  instance.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {}) })
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve))
  cleanup(t, async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => instance.close(resolve)) })
  return { instance, origin: `http://127.0.0.1:${instance.address().port}` }
}
async function media(t, { payload = Buffer.alloc(200_123, 7), mimeType = 'image/png', handler, ...config } = {}) {
  const target = await server(t, handler ?? ((_req, res) => { res.setHeader('content-type', mimeType); for (let offset = 0; offset < payload.length; offset += 8191) res.write(payload.subarray(offset, offset + 8191)); res.end() }))
  const transport = createTransport({ allowedOrigins: [target.origin], environment: {}, timeoutMs: 1500 }); cleanup(t, () => transport.shutdown())
  const operation = await host(t, { transport, ...config })
  const spec = { plan: { requestId: 'fixture-download', transport: 'binary', url: target.origin, method: 'GET' }, options: { permissions: { network: [target.origin] } }, mimeType }
  return { operation, transport, payload, spec, target }
}
async function child(directory, mode) {
  const processChild = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/restart-child.mjs', import.meta.url)), directory, mode], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let output = '', error = ''
  // Subscribe before waiting for readiness: an early exit must never be lost.
  const closed = new Promise((resolve, reject) => {
    processChild.once('error', reject)
    processChild.once('close', (exitCode, signal) => resolve({ exitCode, signal }))
  })
  let ready
  const started = new Promise(resolve => { ready = resolve })
  processChild.stdout.setEncoding('utf8'); processChild.stdout.on('data', data => { output += data; if (output.includes('\n')) ready() }); processChild.stderr.on('data', data => { error += data })
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; processChild.kill() }, 10_000)
  try {
    if (mode === 'crash') {
      await Promise.race([started, closed.then(result => { throw new Error(`Restart fixture exited before crash readiness: ${JSON.stringify(result)} ${error}`) })])
      assert.equal(processChild.kill(), true)
    }
    const result = await closed
    assert.equal(timedOut, false, `Restart fixture deadline: ${error}`)
    if (mode !== 'crash') assert.equal(result.exitCode, 0, error)
    else assert.ok(result.signal !== null || result.exitCode !== 0, 'Crash fixture must actually be terminated')
    return JSON.parse(output.trim())
  } finally { clearTimeout(timer); if (processChild.exitCode === null && processChild.signalCode === null) processChild.kill(); await closed.catch(() => {}) }
}

test('typed operation adapters preserve chat/tool/action, embeddings, rerank and partial decision refusal', async t => {
  const operation = await host(t)
  const outputs = {
    chat: { text: 'upstream chat' }, responses: { response: 'native' }, messages: { content: [{ text: 'message' }] }, action: { performed: true }, tool: { value: 7 },
    embedding: { vectors: [{ index: 0, values: [0.25, -0.5] }, { index: 1, values: [0.5, 0.25] }], nativeField: 'preserved' },
    rerank: { results: [{ index: 1, score: 0.9 }, { index: 0, score: 0.2 }] },
    decision: { answers: [{ id: 'a', type: 'choice', value: 'yes', probabilities: { yes: 0.8, no: 0.2 } }, { id: 'b', type: 'boolean', refusal: 'not answered' }, { id: 'c', type: 'score', value: 0.75, probability: 0.9 }] },
  }
  register(operation, { create: async req => ({ state: 'succeeded', output: outputs[req.kind] }) })
  for (const kind of Object.keys(outputs)) {
    const input = kind === 'decision' ? { questions: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } : kind === 'embedding' ? { input: ['one', 'two'], dimensions: 2 } : kind === 'rerank' ? { query: 'q', documents: ['one', 'two'], topN: 2 } : {}
    const handle = await operation.create(request(kind, input), options); assertContract('OperationHandle', handle)
    const result = await operation.result(handle.jobId, options); assertContract('OperationResult', result)
    assert.deepEqual(result.output, outputs[kind]); assert.equal(result.kind, kind); assert.equal(result.usage, undefined)
    assert.equal(handle.upstreamJobId, undefined); assert.equal(handle.extensions?.adapterVersion, undefined)
  }
})

test('semantic validation refuses invalid vectors, rank indices/order, missing decisions and non-probabilities', () => {
  assert.throws(() => validateOutput('embedding', { vectors: [{ index: 0, values: [1] }, { index: 1, values: [1, 2] }] }, {}), code('INVALID_EMBEDDING'))
  assert.throws(() => validateOutput('embedding', { vectors: [{ index: 2, values: [1] }] }, { input: ['x'] }), code('INVALID_EMBEDDING'))
  assert.throws(() => validateOutput('rerank', { results: [{ index: 1, score: 0.2 }, { index: 0, score: 0.9 }] }, { documents: ['a', 'b'] }), code('INVALID_RERANK'))
  assert.throws(() => validateOutput('decision', { answers: [{ id: 'a', type: 'boolean', value: true, probability: 1.5 }] }, {}), code('INVALID_DECISION'))
  assert.throws(() => validateOutput('decision', { answers: [{ id: 'a', type: 'choice', value: 'x', probabilities: { x: 0.3, y: 0.3 } }] }, {}), code('INVALID_DECISION'))
  assert.throws(() => validateOutput('decision', { answers: [{ id: 'a', type: 'boolean', refusal: 'no' }] }, { questions: [{ id: 'a' }, { id: 'b' }] }), code('INVALID_DECISION'))
})

test('async create/get/watch/result retain actual upstream ID and account, with no automatic adapter fallback', async t => {
  const operation = await host(t), observed = []; let polls = 0
  register(operation, {
    create: async (_req, ctx) => { observed.push(ctx.accountRef); return { state: 'running', upstreamJobId: 'real-fixture-job', progress: 0.1 } },
    get: async (_handle, ctx) => { observed.push(ctx.accountRef); assert.equal(ctx.upstreamJobId, 'real-fixture-job'); return ++polls === 2 ? { state: 'succeeded', output: { complete: true }, progress: 1 } : { state: 'running', progress: 0.5 } },
    cancel: async () => ({ state: 'cancelled' }),
  }, { async: true })
  const created = await operation.create(request(), options)
  await assert.rejects(operation.result(created.jobId, options), code('RESULT_NOT_READY'))
  const states = await collect(operation.watch(created.jobId, options))
  assert.deepEqual(states.map(value => value.state), ['running', 'succeeded'])
  assert.deepEqual((await operation.result(created.jobId, options)).output, { complete: true })
  assert.ok(observed.every(value => JSON.stringify(value) === JSON.stringify(accountRef)))
  await assert.rejects(operation.get(created.jobId, { scope: { ...scope, accountRef: { ...accountRef, accountId: 'other' } } }), code('FORBIDDEN'))
})

test('real child-process restart restores job binding and rejects adapter version replacement', async t => {
  const root = await directory(t), created = await child(root, 'resume')
  const operation = await host(t, { directory: root })
  const release = register(operation, { create: async () => ({}), get: async (_handle, ctx) => { assert.equal(ctx.upstreamJobId, 'fixture-upstream-original'); assert.deepEqual(ctx.accountRef, accountRef); return { state: 'running', progress: 0.75 } } })
  assert.equal((await operation.get(created.jobId, options)).progress, 0.75)
  release(); register(operation, { create: async () => ({}) }, { version: '2.0.0' })
  await assert.rejects(operation.get(created.jobId, options), code('ADAPTER_VERSION_MISMATCH'))
})

test('crashed create is marked submission-interrupted on restart and never silently resubmitted', async t => {
  const root = await directory(t), interrupted = await child(root, 'crash'), operation = await host(t, { directory: root })
  let calls = 0; register(operation, { create: async () => { calls++; return {} } })
  const handle = await operation.get(interrupted.jobId, options)
  assert.equal(handle.state, 'failed'); assert.equal(handle.error.code, 'SUBMISSION_INTERRUPTED'); assert.equal(calls, 0)
})

test('cancel interrupts pending status, stays bound, and only acknowledges adapter-confirmed cancellation', async t => {
  const operation = await host(t); let pending = false, cancelled = 0
  register(operation, { create: async () => ({ state: 'running', upstreamJobId: 'cancel-fixture' }), get: async () => { pending = true; return new Promise(() => {}) }, cancel: async (_handle, ctx) => { assert.equal(ctx.upstreamJobId, 'cancel-fixture'); cancelled++; return cancelled === 1 ? { state: 'running' } : { state: 'cancelled' } } }, { async: true })
  const handle = await operation.create(request(), options), status = operation.get(handle.jobId, options)
  while (!pending) await delay(2)
  const first = operation.cancel(handle.jobId, options)
  await assert.rejects(status, code('CANCELLED')); assert.equal((await first).state, 'running')
  assert.equal((await operation.cancel(handle.jobId, options)).state, 'cancelled')
  assert.equal(cancelled, 2)
})

test('finite timeout, caller abort, revoked adapter and shutdown abort actual pending host ports', async t => {
  const operation = await host(t, { timeoutMs: 30 })
  const release = register(operation, { create: async () => ({ state: 'running', upstreamJobId: 'bounded' }), get: async () => new Promise(() => {}) })
  const handle = await operation.create(request(), options)
  await assert.rejects(operation.get(handle.jobId, options), code('TIMEOUT'))
  const controller = new AbortController(), status = operation.get(handle.jobId, { ...options, signal: controller.signal, timeoutMs: 1000 }); setTimeout(() => controller.abort(), 10)
  await assert.rejects(status, code('CANCELLED'))
  const revoked = operation.get(handle.jobId, { ...options, timeoutMs: 1000 }); await delay(5); release()
  await assert.rejects(revoked, code('ADAPTER_REVOKED'))
  register(operation, { create: async () => ({}), get: async () => new Promise(() => {}) })
  const closed = operation.get(handle.jobId, { ...options, timeoutMs: 1000 }), closedAssertion = assert.rejects(closed, code('CANCELLED'))
  await delay(5); await operation.close(); await closedAssertion; assert.equal(operation.stats().active, 0)
})

test('close drains an immediately admitted create and concurrent callers retain the same owner lifetime', { timeout: 10000 }, async t => {
  const root = await directory(t), operation = await host(t, { directory: root })
  let calls = 0, settled = false
  register(operation, { create: async () => { calls++; return { state: 'succeeded', output: {} } } })
  const pending = operation.create(request(), options).finally(() => { settled = true })
  const expected = assert.rejects(pending, code('OPERATIONS_CLOSED'))
  const first = operation.close(), second = operation.close()
  assert.equal(first, second)
  await second
  assert.equal(settled, true, 'close must drain every admitted create before releasing ownership')
  await expected
  assert.equal(calls, 0, 'a closed host must never execute a queued adapter')
  assert.equal(operation.stats().active, 0)
  const replacement = await host(t, { directory: root })
  register(replacement, { create: async () => ({ state: 'succeeded', output: { owner: 'replacement' } }) })
  assert.equal((await replacement.create(request(), options)).state, 'succeeded')
})

test('origin-authorized F04 bytes become persisted digest/size/MIME resources without public signed URLs', async t => {
  const h = await media(t)
  register(h.operation, { create: async (_req, ctx) => { const resource = await ctx.download(h.spec); assertContract('ResourceRef', resource); return { state: 'succeeded', output: { width: 1, height: 1 }, resources: [resource] } } })
  const handle = await h.operation.create(request('image'), options), result = await h.operation.result(handle.jobId, options), resource = result.resources[0]
  assert.equal(resource.byteLength, h.payload.length); assert.equal(resource.sha256, createHash('sha256').update(h.payload).digest('hex')); assert.equal(resource.mimeType, 'image/png'); assert.equal(resource.download.kind, 'host')
  const response = await h.operation.resources.read(resource.id, options), chunks = await collect(response.body)
  assert.ok(chunks.length > 1 && chunks.every(value => value.length <= 65536)); assert.deepEqual(Buffer.concat(chunks), h.payload)
  assert.equal((await h.operation.resources.list(options)).length, 1)
  await assert.rejects(h.operation.resources.read(resource.id, { scope: { packageIds: ['other-package'], permissions: ['operations'] } }), code('FORBIDDEN'))
})

test('media kinds require resource sinks and execute emits real typed resource/result events', async t => {
  const h = await media(t)
  register(h.operation, { create: async (req, ctx) => {
    if (req.input.noResource) return { state: 'succeeded', output: {} }
    await ctx.download(h.spec); return { state: 'succeeded', output: { kind: req.kind } }
  } })
  await assert.rejects(h.operation.create(request('video', { noResource: true }), options), code('MEDIA_RESOURCE_REQUIRED'))
  for (const kind of ['image', 'video', 'audio']) {
    const events = await collect(h.operation.execute(request(kind), options)); events.forEach(event => assertContract('ExecuteEvent', event))
    assert.equal(events.find(event => event.type === 'resource').resource.mimeType, 'image/png'); assert.equal(events.at(-1).result.kind, kind)
    assert.deepEqual(events.map(event => event.sequence), events.map((_, index) => index))
  }
})

test('resource expiry and authorization are checked again between chunks', async t => {
  let now = Date.now(), allowed = true
  const h = await media(t, { now: () => now, authorize: () => allowed })
  register(h.operation, { create: async (_req, ctx) => { await ctx.download({ ...h.spec, expiresAt: now + 100 }); return { state: 'succeeded', output: {} } } })
  const handle = await h.operation.create(request('image'), options), ref = (await h.operation.result(handle.jobId, options)).resources[0]
  const first = await h.operation.resources.read(ref.id, options); await first.body.next(); allowed = false
  await assert.rejects(first.body.next(), code('FORBIDDEN')); allowed = true
  const second = await h.operation.resources.read(ref.id, options); await second.body.next(); now += 101
  await assert.rejects(second.body.next(), code('RESOURCE_EXPIRED'))
  await assert.rejects(h.operation.resources.read(ref.id, options), code('RESOURCE_EXPIRED'))
  assert.deepEqual(await h.operation.resources.list(options), [])
})

test('resource MIME, expected digest, byte cap and interrupted upstream clean partial files', async t => {
  const root = await directory(t), h = await media(t, { directory: root })
  register(h.operation, { create: async (req, ctx) => { await ctx.download({ ...h.spec, ...req.input }); return { state: 'succeeded', output: {} } } })
  await assert.rejects(h.operation.create(request('image', { expectedSha256: '0'.repeat(64) }), options), code('RESOURCE_INTEGRITY_MISMATCH'))
  await assert.rejects(h.operation.create(request('image', { mimeType: 'video/mp4' }), options), code('RESOURCE_MIME_MISMATCH'))
  assert.deepEqual(await fs.readdir(path.join(root, 'blobs')), [])
  const limited = await media(t, { maxResourceBytes: 1000 })
  register(limited.operation, { create: async (_req, ctx) => { await ctx.download(limited.spec); return { state: 'succeeded', output: {} } } })
  await assert.rejects(limited.operation.create(request('image'), options), code('OPERATION_FAILED'))
  const broken = await media(t, { handler: (_req, res) => { res.setHeader('content-type', 'image/png'); res.write('partial'); setTimeout(() => res.destroy(), 5) } })
  register(broken.operation, { create: async (_req, ctx) => { await ctx.download(broken.spec); return { state: 'succeeded', output: {} } } })
  await assert.rejects(broken.operation.create(request('image'), options), code('OPERATION_FAILED'))
  assert.equal((await broken.operation.resources.list(options)).length, 0)
})

test('resource bytes and metadata survive host restart and tampered blobs fail integrity', async t => {
  const root = await directory(t), h = await media(t, { directory: root })
  register(h.operation, { create: async (_req, ctx) => { await ctx.download(h.spec); return { state: 'succeeded', output: {} } } })
  const handle = await h.operation.create(request('image'), options), resource = (await h.operation.result(handle.jobId, options)).resources[0]
  await h.operation.close()
  const restarted = await host(t, { directory: root }); register(restarted, { create: async () => ({}) })
  const response = await restarted.resources.read(resource.id, options); assert.deepEqual(await bytes(response.body), h.payload)
  await fs.writeFile(path.join(root, 'blobs', `${resource.id}.blob`), Buffer.alloc(h.payload.length, 8))
  await assert.rejects(bytes((await restarted.resources.read(resource.id, options)).body), code('RESOURCE_CORRUPTED'))
})

test('unknown adapters/kinds, private output, unowned refs and schema versions fail explicitly', async t => {
  const operation = await host(t)
  await assert.rejects(operation.create(request(), options), code('ADAPTER_NOT_READY'))
  const release = register(operation, { create: async () => ({ state: 'succeeded', output: { url: 'https://fixture.invalid/file?token=private' } }) }, { kinds: ['action'] })
  await assert.rejects(operation.create(request('embedding'), options), code('OPERATION_KIND_NOT_READY'))
  await assert.rejects(operation.create(request(), options), code('PRIVATE_OUTPUT_DENIED')); release()
  register(operation, { create: async () => ({ state: 'succeeded', output: {}, resources: [{ id: 'forged' }] }) })
  await assert.rejects(operation.create(request(), options), code('RESOURCE_NOT_OWNED'))
  const root = await directory(t)
  await fs.mkdir(path.join(root, 'jobs'), { mode: 0o700 }); await fs.writeFile(path.join(root, 'jobs', 'fixture.json'), '{"schemaVersion":2}', { mode: 0o600 })
  await assert.rejects(openOperations({ directory: root, authorize: () => true }), code('OPERATION_VERSION_NOT_READY'))
})

test('store ownership prevents simultaneous writers and operation expiry blocks future activity', async t => {
  const root = await directory(t); let now = Date.now()
  const operation = await host(t, { directory: root, now: () => now, ttlMs: 100 })
  await assert.rejects(openOperations({ directory: root, authorize: () => true }), code('STORE_LOCKED'))
  register(operation, { create: async () => ({ state: 'running', upstreamJobId: 'expiry' }), get: async () => ({ state: 'running' }) })
  const handle = await operation.create(request(), options); now += 101
  assert.equal((await operation.get(handle.jobId, options)).state, 'expired')
  await assert.rejects(operation.result(handle.jobId, options), code('OPERATION_EXPIRED'))
})

test('watch return and event facade return abort already pending adapter reads promptly', async t => {
  const operation = await host(t); let reads = 0
  register(operation, { create: async () => ({ state: 'running', upstreamJobId: 'iterator-fixture' }), get: async () => { reads++; return new Promise(() => {}) } })
  const handle = await operation.create(request(), options), watched = operation.watch(handle.jobId, options)
  const reading = watched.next(), expected = assert.rejects(reading, code('CANCELLED'))
  while (!reads) await delay(2)
  const started = Date.now(); await watched.return(); await expected; assert.ok(Date.now() - started < 500)
  const events = operation.execute(request(), options); await events.next()
  const pending = events.next(); while (reads < 2) await delay(2)
  await events.return(); const cancelled = await pending; assert.equal(cancelled.value.type, 'cancelled')
  assert.equal(operation.stats().active, 0)
})

test('late authorization revocation blocks success and missing completion results stay explicit', async t => {
  let allowed = true
  const operation = await host(t, { authorize: () => allowed }); let resolveCreate
  const release = register(operation, { create: async () => new Promise(resolve => { resolveCreate = resolve }) })
  const creating = operation.create(request(), options), rejected = assert.rejects(creating, code('FORBIDDEN'))
  while (!resolveCreate) await delay(2)
  allowed = false; resolveCreate({ state: 'succeeded', output: {} }); await rejected
  allowed = true; release(); const releaseSecond = register(operation, { create: async () => ({ state: 'succeeded' }) })
  await assert.rejects(operation.create(request(), options), code('RESULT_REQUIRED')); releaseSecond()
  register(operation, { create: async () => ({ state: 'succeeded' }), result: async () => ({ output: { fetched: true } }) })
  const handle = await operation.create(request(), options)
  assert.deepEqual((await operation.result(handle.jobId, options)).output, { fetched: true })
})

test('resource store quota is enforced across jobs and partial quota failures release reservations', async t => {
  const h = await media(t, { maxStoreBytes: 250_000 })
  register(h.operation, { create: async (_req, ctx) => { await ctx.download(h.spec); return { state: 'succeeded', output: {} } } })
  await h.operation.create(request('image'), options)
  await assert.rejects(h.operation.create(request('image'), options), code('RESOURCE_QUOTA_EXCEEDED'))
  assert.deepEqual(h.operation.resources.stats(), { bytes: h.payload.length, resources: 1, activeReads: 0 })
  const countLimited = await media(t, { maxResources: 1 })
  register(countLimited.operation, { create: async (_req, ctx) => { await ctx.download(countLimited.spec); return { state: 'succeeded', output: {} } } })
  await countLimited.operation.create(request('image'), options)
  await assert.rejects(countLimited.operation.create(request('image'), options), code('RESOURCE_QUOTA_EXCEEDED'))
})

test('resource cancel and operation host shutdown close paused file streams with no active read lease', async t => {
  const h = await media(t)
  register(h.operation, { create: async (_req, ctx) => { await ctx.download(h.spec); return { state: 'succeeded', output: {} } } })
  const handle = await h.operation.create(request('image'), options), ref = (await h.operation.result(handle.jobId, options)).resources[0]
  const first = await h.operation.resources.read(ref.id, options); await first.body.next(); await first.cancel()
  assert.equal(h.operation.resources.stats().activeReads, 0)
  const second = await h.operation.resources.read(ref.id, options); await second.body.next(); await h.operation.close()
  assert.equal(h.operation.resources.stats().activeReads, 0)
})

test('authorized expiry cleanup frees quota while expired bytes never regain download permission', async t => {
  let now = Date.now()
  const h = await media(t, { now: () => now, ttlMs: 100, maxResources: 1 })
  register(h.operation, { create: async (_req, ctx) => { await ctx.download(h.spec); return { state: 'succeeded', output: {} } } })
  const handle = await h.operation.create(request('image'), options), ref = (await h.operation.result(handle.jobId, options)).resources[0]
  now += 101
  await assert.rejects(h.operation.resources.read(ref.id, options), code('OPERATION_EXPIRED'))
  await assert.rejects(h.operation.resources.remove(ref.id, { scope: { packageIds: ['other-package'], permissions: ['operations'] } }), code('FORBIDDEN'))
  await h.operation.resources.remove(ref.id, options)
  assert.deepEqual(h.operation.resources.stats(), { bytes: 0, resources: 0, activeReads: 0 })
  await assert.rejects(h.operation.resources.read(ref.id, options), code('RESOURCE_NOT_FOUND'))
  await h.operation.create(request('image'), options)
})

test('authorized resource cleanup remains available after its provider adapter is unregistered', async t => {
  const h = await media(t)
  const unregister = register(h.operation, { create: async (_req, ctx) => { await ctx.download(h.spec); return { state: 'succeeded', output: {} } } })
  const handle = await h.operation.create(request('image'), options), ref = (await h.operation.result(handle.jobId, options)).resources[0]
  unregister()
  await assert.rejects(h.operation.resources.read(ref.id, options), code('ADAPTER_NOT_READY'))
  await assert.rejects(h.operation.resources.remove(ref.id, { scope: { packageIds: ['other-package'], permissions: ['operations'] } }), code('FORBIDDEN'))
  await h.operation.resources.remove(ref.id, options)
  assert.equal(h.operation.resources.stats().resources, 0)
})

test('simultaneous stale-owner recovery admits one operation writer and preserves the new owner', async t => {
  const root = await directory(t), initial = await host(t, { directory: root })
  await initial.close()
  await fs.writeFile(path.join(root, '.authority.lock'), JSON.stringify({ format: 'ofm-auth-lock/1', pid: 2147483647, nonce: '00000000-0000-4000-8000-000000000001' }), { mode: 0o600 })
  const results = await Promise.allSettled([1, 2].map(() => openOperations({ directory: root, authorize: () => true })))
  const accepted = results.filter(result => result.status === 'fulfilled'), rejected = results.filter(result => result.status === 'rejected')
  try {
    assert.equal(accepted.length, 1); assert.equal(rejected.length, 1); assert.equal(rejected[0].reason.code, 'STORE_LOCKED')
    const owner = JSON.parse(await fs.readFile(path.join(root, '.authority.lock'), 'utf8'))
    assert.equal(owner.pid, process.pid)
    await assert.rejects(openOperations({ directory: root, authorize: () => true }), code('STORE_LOCKED'))
  } finally { await Promise.all(accepted.map(result => result.value.close())) }
})

test('job count, adapter concurrency and request byte budgets fail before unbounded work', async t => {
  const operation = await host(t, { maxActive: 1 }); let entered = false
  register(operation, { create: async () => { entered = true; return new Promise(() => {}) } })
  const controller = new AbortController(), pending = operation.create(request(), { ...options, signal: controller.signal }), cancelled = assert.rejects(pending, code('CANCELLED'))
  while (!entered) await delay(2)
  await assert.rejects(operation.create(request(), options), code('OPERATION_LIMIT'))
  controller.abort(); await cancelled
  await assert.rejects(operation.create(request('action', { data: 'x'.repeat(1024 * 1024) }), options), code('REQUEST_TOO_LARGE'))
  const limited = await host(t, { maxJobs: 1 }); register(limited, { create: async () => ({ state: 'succeeded', output: {} }) })
  await limited.create(request(), options)
  await assert.rejects(limited.create(request(), options), code('OPERATION_LIMIT'))
})

// The formal F26 selector includes actual HTTP and child-process stdio clients.
import '../../mcp/tests/mcp.test.mjs'

/**
 * Qoder WASM ownership (#895) — regression guard for the shipped artifact.
 *
 * #895 was reported as `unreachable` on every Qoder model. The cause was the
 * WASM glue freeing its *input* strings a second time: the Qoder exports take
 * `&str` by ownership, so the Rust side already dropped them, and the JS-side
 * free trapped the instance (`RuntimeError: unreachable`) before the request
 * ever left the machine.
 *
 * Two independent things have to stay true, and each is checked here:
 *
 * 1. The runtime path (`vendor/channel-pack/src/qoder-wasm.ts`) survives many
 *    request cycles without trapping, and `dispose()` is idempotent. This is
 *    the behaviour a user observes.
 * 2. The *generated* bundle (`packages/standalone/channels/business.mjs`, which
 *    the standalone service and the Tauri desktop app run) still carries that
 *    fix. It is a build artifact of `pack.js`; when it goes stale, every
 *    source-level suite stays green while the shipped product regresses — which
 *    is exactly how #895 survived its own fix. Structural assertions here fail
 *    loudly against a stale bundle; the freshness gate in `scripts/test-all.mjs`
 *    prevents writing one.
 *
 * Runs offline: no Qoder account, no network, no quota.
 *
 * Run: node scripts/qoder-wasm-ownership-test.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const ts = (await import('typescript')).default

// `qoder-wasm.ts` is TypeScript with parameter properties, which Node's
// strip-only transform refuses. Transpile it the same way the channel-pack
// suite does, and resolve its `./x.js` specifiers onto the sibling `.ts`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
      }
    }
    return nextLoad(url, context)
  },
})

let failures = 0
const check = async (name, body) => {
  try {
    await body()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${name}: ${error?.stack ?? error}`)
  }
}

const read = file => fs.readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8')

await check('WASM 输入串归 Rust 所有：40 轮 create → prepareInfer → dispose 不 trap', async () => {
  const { QoderEncryptedInfer } = await import('../vendor/channel-pack/src/qoder-wasm.ts')
  const user = { uid: 'fixture', securityOauthToken: 'fixture-token' }
  const metadata = { client_type: 'test', business_product: 'test', business_type: 'test', scene: 'test' }
  const ask = { modelKey: 'fixture', userText: '你是谁？', isReasoning: false }
  const heaps = []

  // Mirrors the adapter's per-request lifecycle (`buildRequest`):
  // create → prepareInfer → dispose.
  for (let round = 0; round < 40; round += 1) {
    const client = await QoderEncryptedInfer.create({
      user, machineId: 'fixture-machine', metadata, host: 'api2.qoder.sh',
    })
    try {
      const request = client.prepareInfer(ask)
      assert.ok(request.url.length > 0, 'url must be produced')
      assert.ok(request.body.length > 0, 'body must be produced')
      assert.ok(Object.keys(request.headers).length > 0, 'headers must be produced')
    } finally {
      client.dispose()
    }
    if (round % 10 === 9) {
      const size = client.g?.exports?.memory?.buffer?.byteLength
      if (Number.isInteger(size) && size > 0) heaps.push(size)
    }
  }

  // A double free throws `RuntimeError: unreachable` at the first cycle, long
  // before reaching here; a leaked context (#826) shows up as monotonic growth.
  if (heaps.length > 1) {
    const growth = heaps[heaps.length - 1] - heaps[0]
    assert.ok(growth <= 256 * 1024, `WASM heap grew ${growth} bytes across 40 request cycles`)
  }
})

await check('dispose() 幂等：重复调用不再触碰已释放的 QoderContext', async () => {
  const { QoderEncryptedInfer } = await import('../vendor/channel-pack/src/qoder-wasm.ts')
  const client = await QoderEncryptedInfer.create({
    user: { uid: 'fixture', securityOauthToken: 'fixture-token' },
    machineId: 'fixture-machine',
    metadata: { client_type: 'test', business_product: 'test', business_type: 'test', scene: 'test' },
    host: 'api2.qoder.sh',
  })
  client.dispose()
  client.dispose()
})

await check('独立端生成物不含输入串二次释放（freeString）', () => {
  const bundle = read('packages/standalone/channels/business.mjs')
  assert.equal(bundle.includes('freeString'), false,
    'the generated bundle still frees WASM input strings — regenerate it with scripts/build-standalone-channels.mjs')
})

await check('独立端生成物释放 QoderContext 与 RequestResult', () => {
  const bundle = read('packages/standalone/channels/business.mjs')
  assert.ok(bundle.includes('__wbg_requestresult_free'), 'prepareInfer must release its RequestResult')
  assert.ok(bundle.includes('__wbg_qodercontext_free'), 'dispose() must release its QoderContext')
  assert.ok(bundle.includes('client.dispose()'), 'buildRequest must dispose the per-request client')
})

await check('独立端生成物与当前 pack.js 同源', () => {
  const bundle = read('packages/standalone/channels/business.mjs')
  const declared = /^\/\/ 原渠道包 SHA256: ([0-9a-f]{64})$/m.exec(bundle)?.[1]
  assert.ok(declared !== undefined, 'the generated bundle must record the pack.js digest it came from')
  const actual = createHash('sha256')
    .update(fs.readFileSync(fileURLToPath(new URL('../vendor/channel-pack/pack.js', import.meta.url))))
    .digest('hex')
  assert.equal(declared, actual, 'the generated bundle is stale — run node scripts/build-standalone-channels.mjs')
})

console.log(failures === 0 ? '\nall qoder-wasm ownership checks passed' : `\n${failures} qoder-wasm ownership check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1

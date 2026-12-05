import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const packUrl = new URL('../vendor/channel-pack/pack.js', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context)
    if (url !== packUrl) return loaded
    // Expose the bundled adapter and request signer without changing the published exports.
    return { ...loaded, source: `${loaded.source}\nexport { QoderAdapter, QoderEncryptedInfer };\n` }
  },
})
const { QoderAdapter, QoderEncryptedInfer } = await import(packUrl)
hooks.deregister()

const fixtureUrl = 'https://qoder.invalid/infer'
const envelope = body => `data: ${JSON.stringify({ body: JSON.stringify(body) })}\n\n`

for (const [retryAfterSeconds, expectedWait] of [[60, 60_000], [600, 90_000]]) {
  test(`Qoder queue retryAfterSeconds=${retryAfterSeconds} waits ${expectedWait} ms and succeeds`, async t => {
    t.mock.method(QoderEncryptedInfer, 'create', async () => ({
      prepareInfer: () => ({ url: fixtureUrl, headers: {}, body: '{}' }),
      dispose() {},
    }))
    const originalTimeout = process.env.DSH_QODER_QUEUE_TIMEOUT_MS
    process.env.DSH_QODER_QUEUE_TIMEOUT_MS = '1800000'
    t.after(() => {
      if (originalTimeout === undefined) delete process.env.DSH_QODER_QUEUE_TIMEOUT_MS
      else process.env.DSH_QODER_QUEUE_TIMEOUT_MS = originalTimeout
    })

    let now = 0
    const events = []
    const adapter = new QoderAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => ({
        access_token: 'fixture', security_oauth_token: 'fixture', machine_id: 'fixture', uid: 'fixture',
      }),
      refresh: async () => assert.fail('a queue retry must not refresh credentials'),
      now: () => now,
      sleep: async ms => {
        events.push(['sleep', ms])
        now += ms
      },
      fetchImpl: async url => {
        assert.equal(url, fixtureUrl)
        events.push(['fetch', now])
        assert.ok(events.length <= 3, 'unexpected additional fetch')
        const body = events.length === 1
          ? envelope({
              code: '10605',
              message: JSON.stringify({ isQueued: true, retryAfterSeconds, subCode: 'RESOURCE_LIMIT' }),
            })
          : envelope({ choices: [{ delta: { content: 'queue cleared' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      },
    })

    const chunks = []
    for await (const chunk of adapter.stream({
      model: 'fixture-qoder-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) chunks.push(chunk)
    assert.deepEqual(events, [['fetch', 0], ['sleep', expectedWait], ['fetch', expectedWait]])
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'queue cleared'))
    assert.equal(chunks.at(-1)?.type, 'finish')
  })
}

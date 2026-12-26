import assert from 'node:assert/strict'
import { startForwardServer } from '../src/forward.js'

const server = await startForwardServer({
  config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'test-key' }),
  complete: async () => { throw new Error('unexpected chat call') },
  modelRows: () => [{ id: 'ofm_local/sdxl', name: 'SDXL', channel: 'local', routable: true }],
  media: {
    listedModelRows: () => [],
    openAiModelRows: () => [{ id: 'ofm_local/sdxl', name: 'SDXL', channel: 'local', routable: true }],
    images: async body => {
      assert.equal(body.prompt, 'a boat')
      return { created: 1, data: [{ b64_json: 'AA==' }] }
    },
  },
})
const base = `http://127.0.0.1:${server.port}`
const headers = { authorization: 'Bearer test-key', 'content-type': 'application/json' }
try {
  const generated = await fetch(`${base}/v1/images/generations`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'ofm_local/sdxl', prompt: 'a boat', size: '64x64' }),
  })
  assert.equal(generated.status, 200)
  assert.deepEqual(await generated.json(), { created: 1, data: [{ b64_json: 'AA==' }] })
  const edits = await fetch(`${base}/v1/images/edits`, { method: 'POST', headers, body: JSON.stringify({ model: 'ofm_local/sdxl' }) })
  assert.equal(edits.status, 501)
  const body = await edits.json()
  assert.equal(body.error.code, 'not_supported')
  console.log('gateway-image: generation route and explicit edits refusal passed')
} finally {
  await server.close()
}

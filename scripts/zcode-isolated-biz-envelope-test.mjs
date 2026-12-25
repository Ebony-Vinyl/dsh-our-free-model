import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = new URL('../vendor/channel-pack/src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(root) && url.endsWith('.ts')) return {
      format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    }
    return next(url, context)
  },
})
try {
  const { fetchCodingPlanApiKey, describeChannels } = await import('../vendor/channel-pack/src/zcode-transport.ts')
  const credential = { zcode_jwt: 'fixture-jwt', bigmodel_access_token: 'fixture-oauth' }
  const customer = { organizations: [{ organizationId: 'org', projects: [{ projectId: 'project', projectType: 1 }] }] }
  for (const wrapped of [true, false]) {
    const calls = []
    const fakeFetch = async (url, options) => {
      calls.push({ url, method: options.method })
      if (url.endsWith('getCustomerInfo')) return Response.json({ data: customer })
      if (url.endsWith('/api_keys')) return Response.json(wrapped ? { code: 200, success: true, data: [{ name: 'zcode-api-key', apiKey: 'fixture-id' }] } : [{ name: 'zcode-api-key', apiKey: 'fixture-id' }])
      if (url.endsWith('/copy/fixture-id')) return Response.json(wrapped ? { code: 200, success: true, data: { secretKey: 'fixture-secret' } } : { secretKey: 'fixture-secret' })
      throw new Error('unexpected request')
    }
    const result = await fetchCodingPlanApiKey(credential, fakeFetch)
    assert.equal(result.key, 'fixture-id.fixture-secret', `wrapped=${wrapped}`)
    assert.deepEqual(calls.map(c => c.method), ['GET', 'GET', 'GET'])
    assert.equal(describeChannels({ ...credential, coding_plan_key_zai: result.key })[1].available, true)
  }
  const calls = []
  const result = await fetchCodingPlanApiKey(credential, async (url, options) => {
    calls.push(options.method)
    return Response.json(url.endsWith('getCustomerInfo') ? { data: customer } : { code: 200, success: true, data: [] })
  })
  assert.equal(result.reason, 'no-key')
  assert.deepEqual(calls, ['GET', 'GET'])
  for (const status of [403, 404]) {
    const methods = []
    const refused = await fetchCodingPlanApiKey(credential, async (url, options) => {
      methods.push(options.method)
      if (url.endsWith('getCustomerInfo')) return Response.json({ data: customer })
      if (url.endsWith('/api_keys')) return Response.json({ code: 200, success: true, data: [{ name: 'zcode-api-key', apiKey: 'fixture-id' }] })
      return Response.json({ code: status, success: false }, { status })
    })
    assert.equal(refused.location?.apiKeyId, 'fixture-id')
    assert.deepEqual(methods, ['GET', 'GET', 'GET'])
    assert.equal(describeChannels(credential)[1].available, false)
  }
  const denied = await fetchCodingPlanApiKey(credential, async url => {
    if (url.endsWith('getCustomerInfo')) return Response.json({ data: customer })
    return Response.json({ code: 403, success: false, data: [{ name: 'zcode-api-key', apiKey: 'fixture-id' }] })
  })
  assert.equal(denied.reason, 'no-key')
  console.log('ZCode isolated business envelopes: passed')
} finally { hooks.deregister() }

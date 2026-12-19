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
    if (url.startsWith(root) && url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText }
    return next(url, context)
  },
})
try {
  const { fetchZcodeModels } = await import('../vendor/channel-pack/src/zcode-upstream.ts')
  const raw = { code: 0, data: { configs: { builtin_provider_config_json: 'https://cdn-zcode.z.ai/zcode/config/fixture.json' } } }
  const url = raw.data.configs.builtin_provider_config_json
  const config = { config: {
    providerConfigRules: { providerRules: [
      { providerId: 'account:zai-start-plan', builtinModelIds: ['GLM-5.3-Flash', 'GLM-5.4'] },
      { providerId: 'account:bigmodel-individual-coding-plan', builtinModelIds: ['GLM-5.3'] },
    ] },
    modelConfigRules: { builtinProviderModelRules: [{ providerId: 'account:zai-start-plan', modelId: 'GLM-5.4', config: { enabled: false } }],
      modelRules: [{ modelMatch: 'GLM-5\\.3-Flash', config: { properties: { contextWindow: 1_000_000, inputFormat: { supportsImage: true } }, optionSpecs: { maxOutputTokens: { max: 128_000 }, reasoningLevel: { values: ['low', 'high', 'max'] } } } }] },
  } }
  const calls = []
  const credential = { zcode_jwt: 'fixture-jwt', device_mid: 'fixture-device', coding_plan_key_bigmodel: 'fixture-key' }
  const fetcher = async (target, init) => {
    calls.push({ target: String(target), headers: init.headers })
    if (String(target).includes('/api/v1/client/configs')) return Response.json(raw)
    if (String(target) === url) return Response.json(config)
    throw Error('unexpected network request')
  }
  const models = await fetchZcodeModels(credential, fetcher)
  assert.ok(models?.some(m => m.id === 'GLM-5.3-Flash' && m.contextWindow === 1_000_000 && m.maxTokens === 128_000 && m.supportsImage && m.reasoningLevels.includes('max')))
  assert.ok(models.some(m => m.id === 'GLM-5.3'))
  assert.ok(!models.some(m => m.id === 'GLM-5.4'))
  assert.equal(calls.length, 2)
  assert.equal(new Headers(calls[1].headers).has('Authorization'), false)
  const oldCredential = { zcode_jwt: 'fixture-old', device_mid: 'old-device', bigmodel_access_token: 'fixture-oauth' }
  assert.ok((await fetchZcodeModels(oldCredential, fetcher)).some(m => m.id === 'GLM-5.3'), 'an existing account can still discover its plan on first use')
  const rejected = await fetchZcodeModels(credential, async target => String(target).includes('client/configs') ? Response.json({ data: { configs: { builtin_provider_config_json: 'https://attacker.invalid/config' } } }) : (() => { throw Error('untrusted destination') })())
  assert.equal(rejected, undefined)
  const legacy = await fetchZcodeModels(credential, async () => Response.json({ data: { builtinModels: { 0: { modelId: 'GLM-5.3-Flash', contextWindow: 200_000, capabilities: { vision: false } } } } }))
  assert.equal(legacy[0].contextWindow, 200_000)
  assert.equal(legacy[0].supportsImage, false)
  console.log('ZCode community catalog shape and safe fallback: passed')
} finally { hooks.deregister() }

import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const out = await build({ entryPoints: ['vendor/channel-pack/src/trae.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
const module = { exports: {} }
new Function('module', 'exports', 'require', out.outputFiles[0].text)(module, module.exports, require)
const { parseTraeExchangeResponse, applyTraeRefresh } = module.exports
for (const response of [
  { Result: { Token: 'new', RefreshToken: 'rotated', TokenExpireAt: 2000000000 } },
  { result: { token: 'new', refreshToken: 'rotated', tokenExpireAt: 2000000000 } },
  { Token: 'new', RefreshToken: 'rotated', TokenExpireAt: 2000000000 },
]) {
  const payload = parseTraeExchangeResponse(response)
  assert.equal(payload?.accessToken, 'new', 'valid exchange response must not be rejected')
  const next = applyTraeRefresh({ access_token: 'old', refresh_token: 'old-refresh', uid: 'a', device_id: 'd', machine_id: 'm', legacy_marker: 'keep' }, payload)
  assert.equal(next.refresh_token, 'rotated')
  assert.equal(next.legacy_marker, 'keep')
}
assert.equal(parseTraeExchangeResponse({ error: 'refused' }), undefined)
console.log('ok TRAE: nested and bare exchange responses preserve legacy identity')

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { compareVersions, parseVersion } from '../src/semver.js'

const index = JSON.parse(readFileSync(new URL('../market/index.json', import.meta.url), 'utf8'))
assert.equal(index.format, 1)
assert.equal(index.plugins.length, 1)
const [plugin] = index.plugins
assert.equal(plugin.name, '@ebony-vinyl/dsh-our-free-model')
for (const entry of [index, plugin]) {
  for (const field of ['title', 'description']) {
    for (const lang of ['zh', 'en']) assert.ok(entry[field][lang].trim())
  }
}

const seen = new Set()
const stable = []
for (const { version, publishTimestamp, source, engines } of plugin.versions) {
  const parsed = parseVersion(version)
  assert.ok(parsed && version === version.trim(), `invalid version: ${version}`)
  // The updater also accepts zero-padded numbers. Format 1 requires exact SemVer.
  assert.equal(version.split(/[-+]/, 1)[0], [parsed.major, parsed.minor, parsed.patch].join('.'))
  assert.ok(!parsed.pre?.some(part => /^0\d+$/.test(part)))
  assert.ok(!seen.has(version), `duplicate version: ${version}`)
  seen.add(version)
  if (parsed.pre === null) stable.push(version)
  assert.ok(Number.isInteger(publishTimestamp) && publishTimestamp > 0 && publishTimestamp < 1e11, 'use npm publish time in Unix seconds')
  assert.deepEqual(source, { type: 'npm' })
  // Discover evaluates the index before it has the npm manifest and its DSH peers.
  assert.ok(engines.dsh.trim(), `missing DSH range for ${version}`)
}
assert.ok(stable.length > 0)
assert.equal(plugin['dist-tags'].latest, stable.sort(compareVersions).at(-1))
console.log(`ok  DSH market index: ${seen.size} versions, latest stable ${plugin['dist-tags'].latest}`)

// Keep contributor runs offline. For release verification, point NODE_PATH at
// the temporary DSH installation and pass --require-validator to this script.
const require = createRequire(import.meta.url)
let validator
try {
  validator = require.resolve('@deepseek-ai/dsh-plugin-market-index')
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND' || process.argv.includes('--require-validator')) throw error
}
if (validator) {
  const { parseMarketIndex, marketInstallTarget } = require(validator)
  const parsed = parseMarketIndex(index, 'https://cdn.jsdelivr.net/gh/Ebony-Vinyl/dsh-our-free-model@main/market/index.json')
  for (const version of parsed.plugins[0].versions) {
    assert.equal(marketInstallTarget(plugin.name, version).spec, `${plugin.name}@${version.version}`)
  }
  console.log('ok  DSH format 1 and exact npm install targets')
} else {
  console.log('skip DSH upstream validator: optional package not installed')
}

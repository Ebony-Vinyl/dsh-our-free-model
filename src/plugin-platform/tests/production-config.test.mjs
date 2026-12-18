import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { resolveProductionMode } from '../production-config.mjs'

test('production stays disabled by default and leaves the locked bundle default to assembly', () => {
  assert.deepEqual(resolveProductionMode(), { enabled: false, candidateOptions: {} })
  assert.deepEqual(resolveProductionMode({ nativeCandidate: 'auto' }), { enabled: true, candidateOptions: {} })
})

for (const value of [undefined, '1', '0', '', 'true', 'auto', 'AUTO', ' 1', '1 ', '\t1\n', 1, 0, null]) {
  test(`environment opt-in preserves strict matching for ${JSON.stringify(value)}`, () => {
    const env = Object.freeze({ OFM_NATIVE_PRODUCTION: value })
    assert.equal(resolveProductionMode({ env }).enabled, value === '1')
    assert.equal(resolveProductionMode({ nativeCandidate: 'auto', env }).enabled, true)
  })
}

for (const nativeCandidate of [undefined, 'auto', 'AUTO', ' auto ', '1', '0', 'unknown', '', false, null, true, 0, {}]) {
  test(`candidate precedence preserves ${JSON.stringify(nativeCandidate)}`, () => {
    for (const value of [undefined, '1', '0', '', 'true', ' 1 ']) {
      const env = Object.freeze({ OFM_NATIVE_PRODUCTION: value })
      const expected = nativeCandidate === 'auto' || (nativeCandidate === undefined && value === '1')
      assert.equal(resolveProductionMode({ nativeCandidate, env }).enabled, expected)
    }
  })
}

for (const [label, paths, expected] of [
  ['locked bundle by default', {}, {}],
  ['explicit bundle', { OFM_NATIVE_BUNDLE_ROOT: '/locked' }, { bundleRoot: '/locked' }],
  ['explicit development root', { OFM_EXTENSIONS_ROOT: '/development' }, { extensionsRoot: '/development' }],
  ['development root before explicit bundle', { OFM_EXTENSIONS_ROOT: '/development', OFM_NATIVE_BUNDLE_ROOT: '/locked' }, { extensionsRoot: '/development' }],
  ['empty development root falls back to bundle', { OFM_EXTENSIONS_ROOT: '', OFM_NATIVE_BUNDLE_ROOT: '/locked' }, { bundleRoot: '/locked' }],
  ['empty paths use locked bundle default', { OFM_EXTENSIONS_ROOT: '', OFM_NATIVE_BUNDLE_ROOT: '' }, {}],
  ['development path whitespace is preserved', { OFM_EXTENSIONS_ROOT: ' ', OFM_NATIVE_BUNDLE_ROOT: '/locked' }, { extensionsRoot: ' ' }],
  ['bundle path whitespace is preserved', { OFM_NATIVE_BUNDLE_ROOT: ' /locked ' }, { bundleRoot: ' /locked ' }],
]) {
  test(`production source uses ${label}`, () => {
    const env = Object.freeze({ OFM_NATIVE_PRODUCTION: '1', ...paths })
    const result = resolveProductionMode({ env })
    assert.deepEqual(result, { enabled: true, candidateOptions: expected })
    assert.equal(resolveProductionMode({ env: Object.freeze({ ...paths }) }).enabled, false)
    assert.deepEqual(resolveProductionMode({ env }), result)
  })
}

test('source selection preserves the existing production factory branch for all path combinations', () => {
  for (const extensionsRoot of [undefined, '', ' ', '/development']) {
    for (const bundleRoot of [undefined, '', ' ', '/locked']) {
      const { candidateOptions } = resolveProductionMode({ env: { OFM_EXTENSIONS_ROOT: extensionsRoot, OFM_NATIVE_BUNDLE_ROOT: bundleRoot } })
      assert.deepEqual(candidateOptions, extensionsRoot ? { extensionsRoot } : bundleRoot ? { bundleRoot } : {})
    }
  }
})

for (const [entry, modulePath, candidateArgument] of [
  ['../../../index.js', './src/plugin-platform/production-config.mjs', 'nativeCandidate: nativeCandidateOptions'],
  ['../../../packages/standalone/service.mjs', '../../src/plugin-platform/production-config.mjs', 'nativeCandidate'],
]) {
  test(`${entry} consumes the shared production mode and candidate options`, () => {
    const source = fs.readFileSync(new URL(entry, import.meta.url), 'utf8')
    assert.ok(source.includes(`import { resolveProductionMode } from '${modulePath}'`))
    assert.ok(source.includes(`const productionMode = resolveProductionMode({ ${candidateArgument}, env: process.env })`))
    assert.match(source, /if \(productionMode\.enabled\) \{/)
    assert.match(source, /createProductionNativeCandidate\(\{ \.\.\.productionMode\.candidateOptions, dataDir: nativeDirectory, logger(?:, signal: startup\.signal)? \}\)/)
    assert.doesNotMatch(source, /process\.env\.(?:OFM_NATIVE_PRODUCTION|OFM_EXTENSIONS_ROOT|OFM_NATIVE_BUNDLE_ROOT)/)
  })
}

test('both distribution lists ship the shared production configuration module', () => {
  const modulePath = 'src/plugin-platform/production-config.mjs'
  const packageJson = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
  assert.ok(packageJson.files.includes(modulePath))
  const standalonePack = fs.readFileSync(new URL('../../../scripts/pack-standalone.mjs', import.meta.url), 'utf8')
  assert.ok(standalonePack.includes(`'${modulePath}'`))
})

test('production host initializers are skipped for packages disabled in the restored installation', () => {
  const source = fs.readFileSync(new URL('../production.mjs', import.meta.url), 'utf8')
  assert.match(source, /async initialize\(\{ isPackageEnabled = \(\) => true \} = \{\}\)[\s\S]*?if \(isPackageEnabled\(packageId\)\) await initialize\(\)/)
})

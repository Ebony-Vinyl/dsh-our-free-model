import { minimalManifest, fullManifest } from './vectors.mjs'

/** Shared raw format fixtures intentionally distinguish market admission. */
export function manifestEntryVectors() {
  const legacy = { id: 'fixture-legacy', version: '1.0.0', type: 'channel' }
  const page = {
    schemaVersion: 2, id: 'fixture-page', version: '1.0.0', kind: 'page', apiVersion: '^2',
    files: ['ui/index.html'], contributes: { pages: [{ id: 'settings', entry: 'ui/index.html' }] },
  }
  return structuredClone([
    { id: 'legacy-implicit-v1', valid: true, value: legacy },
    { id: 'legacy-explicit-v1', valid: true, value: { ...legacy, schemaVersion: 1 } },
    { id: 'legacy-trimmed-required-fields', valid: true, value: { ...legacy, id: ' fixture-legacy ', version: ' 1.0.0 ' } },
    { id: 'legacy-optional-defaults-not-market-policy', valid: true, value: { ...legacy, name: null, description: 42, author: false, license: [], minHost: 'invalid-falls-back', permissions: false, config: 'ignored', files: null, hooks: [null, 'unknown'], main: '' } },
    { id: 'legacy-invalid-optional-rows-are-discarded', valid: true, value: { ...legacy, files: ['../discarded.mjs', 'main.mjs'], config: [null, { key: '__proto__' }], pages: [{ id: 'INVALID', entry: '../ignored.html' }] } },
    { id: 'legacy-registry-main-descriptor', valid: true, value: { ...legacy, main: { url: 'https://example.invalid/main.mjs', size: 12, sha256: 'a'.repeat(64) } } },
    { id: 'legacy-v2-page-without-market-metadata', valid: true, value: page },
    { id: 'legacy-v2-bundle', valid: true, value: { ...page, id: 'fixture-bundle', kind: 'bundle', main: 'main.mjs', files: ['main.mjs', 'ui/index.html'], contributes: { ...page.contributes, channels: [{ models: [{ id: 'model-1' }] }], enhancements: { hooks: ['onRequest'] } } } },
    { id: 'legacy-v2-null-api-range', valid: true, value: { ...page, apiVersion: null } },
    { id: 'native-minimal', valid: true, value: minimalManifest },
    { id: 'native-mixed', valid: true, value: fullManifest },
    { id: 'unknown-format-not-legacy', valid: false, value: { ...legacy, schemaVersion: 4 } },
    { id: 'string-format-not-legacy', valid: false, value: { ...legacy, schemaVersion: '1' } },
    { id: 'null-format-not-legacy', valid: false, value: { ...legacy, schemaVersion: null } },
    { id: 'missing-id', valid: false, value: { version: '1.0.0' } },
    { id: 'invalid-id', valid: false, value: { ...legacy, id: 'UPPERCASE' } },
    { id: 'invalid-version', valid: false, value: { ...legacy, version: '1' } },
    { id: 'legacy-v2-invalid-api-range', valid: false, value: { ...page, apiVersion: 'future or later' } },
    { id: 'legacy-main-unsafe-path', valid: false, value: { ...legacy, main: '../main.mjs' } },
    { id: 'native-unknown-property', valid: false, value: { ...minimalManifest, accidental: true } },
  ])
}

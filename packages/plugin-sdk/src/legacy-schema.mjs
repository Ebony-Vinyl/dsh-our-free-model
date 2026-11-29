/** Raw legacy format envelope, not a second normalizer or marketplace policy.
 * The shared legacy.mjs parser remains authoritative for coercion, truncation,
 * dropped rows, file/page cross references and the normalized output.
 */
import { schemaDocument } from './spec.mjs'

const anything = { description: 'Optional legacy input. parseLegacyManifest supplies defaults, coerces, truncates or discards invalid values; marketplace policy may reject more.' }
const legacyId = { type: 'string', pattern: '^\\s*[a-z][a-z0-9-]{1,47}\\s*$' }
const legacyVersion = { type: 'string', pattern: '^\\s*\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?\\s*$' }
const apiRange = { anyOf: [
  { type: 'null' }, { const: '' },
  { type: 'string', maxLength: 32, pattern: '^\\s*(?:(?:\\^|~)?\\d+(?:\\.\\d+){0,2}(?:\\.x)?|\\*\\*|\\*|>=\\s*\\d+(?:\\.\\d+){0,2}(?:\\s+<\\s*\\d+(?:\\.\\d+){0,2})?)\\s*$' },
] }
const mainPathPattern = '^\\s*(?:(?!\\.{1,2}(?:/|$))(?!.*?/\\.{1,2}(?:/|$))[A-Za-z0-9._@+-]+(?:/[A-Za-z0-9._@+-]+)*\\.[mM][jJ][sS])?\\s*$'
const mainString = { type: 'string', pattern: mainPathPattern }
const main = {
  description: 'Plain main file or a signed registry descriptor. Missing, empty and non-object/non-string values use the legacy default. Descriptor path coercion and declared file membership are checked by parseLegacyManifest.',
  anyOf: [mainString, { type: 'object', properties: { path: { anyOf: [mainString, { not: { type: 'string' } }] } }, additionalProperties: true }, { not: { anyOf: [{ type: 'string' }, { type: 'object' }] } }],
}
const properties = {
  id: legacyId, version: legacyVersion, type: anything, kind: anything, name: anything,
  description: anything, author: anything, license: anything, homepage: anything,
  repository: anything, icon: anything, cover: anything, minHost: anything,
  main, files: anything, permissions: anything, requires: anything, provides: anything,
  replaces: anything, hooks: anything, models: anything, config: anything,
  pages: anything, contributes: anything, essential: anything,
  summary: anything, tags: anything, publishedAt: anything, changelog: anything,
}

/** These definitions deliberately allow tolerated optional legacy raw values. */
export const LEGACY_MANIFEST_SCHEMAS = {
  LegacyPageCandidate: {
    type: 'object', properties: { id: anything, title: anything, entry: anything, group: anything, order: anything, icon: anything },
    additionalProperties: true,
    description: 'Documentation shape for a page candidate. The parser drops invalid/duplicate IDs before checking the retained entry and file membership; do not validate every raw candidate as a normalized page.',
  },
  LegacyContributionsRaw: {
    type: 'object', properties: { channels: anything, enhancements: anything, pages: anything }, additionalProperties: true,
    description: 'Legacy optional contributions container. Non-object contributes inputs are treated as empty by the parser; nested channel/page/hook rows are normalized there.',
  },
  LegacyManifestV1Raw: {
    type: 'object', properties: { ...properties, schemaVersion: { const: 1 }, apiVersion: anything },
    required: ['id', 'version'], additionalProperties: true,
    description: 'Shared legacy v1 raw structural envelope. Missing schemaVersion means v1. Does not impose strict market metadata/permission/config publication policy.',
  },
  LegacyManifestV2Raw: {
    type: 'object', properties: { ...properties, schemaVersion: { const: 2 }, apiVersion: apiRange },
    required: ['schemaVersion', 'id', 'version'], additionalProperties: true,
    description: 'Shared legacy v2 raw structural envelope, including page/bundle contributions. Exact normalization and cross-field checks remain parseLegacyManifest responsibilities.',
  },
}

/** v3 definitions are obtained from the existing single spec, never copied. */
export function allManifestSchemaDocument() {
  const native = schemaDocument()
  return {
    $schema: native.$schema,
    $id: 'https://ofm.local/contracts/all-manifests',
    title: 'OFM shared manifest structural entry (legacy v1/v2 and native v3)',
    description: 'Format selection and structural validation only. parseCommonManifest applies the SDK common normalizer; parseManifestStrict additionally applies marketplace publication policy. This entry alone proves neither publication eligibility nor runtime compatibility.',
    $defs: { ...native.$defs, ...LEGACY_MANIFEST_SCHEMAS },
    anyOf: [
      { $ref: '#/$defs/LegacyManifestV1Raw' },
      { $ref: '#/$defs/LegacyManifestV2Raw' },
      { $ref: '#/$defs/ManifestV3' },
    ],
  }
}

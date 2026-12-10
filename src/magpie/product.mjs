import path from 'node:path'
import { openWorkbenchDownload } from './index.mjs'
import { WorkbenchError, safe } from './errors.mjs'
import { MAGPIE_RELEASE_KEY_ID, MAGPIE_RELEASE_KEY_SOURCE, PINNED_MAGPIE_RELEASE_PUBLIC_KEY_SPKI } from './source.mjs'

/** The reviewed upstream release-signing anchor (see source.mjs). */
const spkiToPem = derBase64 => {
  const lines = derBase64.match(/.{1,64}/g) ?? []
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`
}
export const PINNED_MAGPIE_TRUSTED_KEYS = Object.freeze([
  Object.freeze({ id: MAGPIE_RELEASE_KEY_ID, publicKey: spkiToPem(PINNED_MAGPIE_RELEASE_PUBLIC_KEY_SPKI), source: MAGPIE_RELEASE_KEY_SOURCE }),
])

const fields = Object.freeze({
  check: ['action'], download: ['action', 'planId'], retry: ['action', 'planId'],
  enable: ['version'], disable: [], rollback: ['version'], remove: ['version', 'purgeData'], cancel: [],
})
const fail = code => { throw new WorkbenchError(code) }

/** Thin host-owned product seam over the existing optional download manager.
 * Construction has no filesystem, network or process side effects. Neither a
 * status read nor restoring a previously selected version starts a process. */
export function createOptionalWorkbench({ dataDir, logger, managerOptions = {} } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || !managerOptions || typeof managerOptions !== 'object' || Array.isArray(managerOptions)) throw new TypeError('optional workbench requires an absolute dataDir and host options')
  const directory = path.join(dataDir, 'optional-magpie')
  let manager, opening, closed = false, closing
  const assertOpen = () => { if (closed) fail('MAGPIE_CLOSED') }
  const open = async () => {
    assertOpen()
    // The pinned upstream release anchor is the default trust source (#1168).
    // An explicitly empty `trustedKeys: []` opts out entirely (tests and
    // deployments that manage their own anchor); any other injected keys are
    // appended to the pin rather than replacing it, so enable can verify
    // official releases out of the box and a reviewed extra anchor can be
    // added without code changes.
    const injected = Array.isArray(managerOptions.trustedKeys) ? managerOptions.trustedKeys : []
    const trustedKeys = injected.length === 0 && managerOptions.trustedKeys !== undefined ? [] : [...PINNED_MAGPIE_TRUSTED_KEYS, ...injected]
    opening ??= openWorkbenchDownload({
      ...managerOptions,
      directory,
      trustedKeys,
    }).then(value => { manager = value; return value })
    const value = await opening
    assertOpen()
    return value
  }
  const snapshot = async () => {
    const current = await open()
    const [versions, readiness] = await Promise.all([current.listVersions(), current.readiness()])
    assertOpen()
    return { status: current.status(), versions, readiness }
  }
  return {
    snapshot,
    async withConnection(operation) {
      assertOpen()
      if (typeof operation !== 'function') fail('MAGPIE_INVALID_INPUT')
      return (await open()).withConnection(operation)
    },
    async dispatch(action, input = {}, { signal } = {}) {
      assertOpen()
      const allowed = typeof action === 'string' && Object.hasOwn(fields, action) ? fields[action] : null
      if (!allowed || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) fail('MAGPIE_INVALID_INPUT')
      if (['check', 'download', 'retry'].includes(action) && input.action !== 'download') fail('MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED')
      if (['download', 'retry'].includes(action) && (typeof input.planId !== 'string' || !/^[a-f0-9]{64}$/.test(input.planId))) fail('MAGPIE_PLAN_INVALID')
      if (input.version !== undefined && (typeof input.version !== 'string' || !/^(?:v\d+\.\d+\.\d+|[a-f0-9]{64})$/.test(input.version))) fail('MAGPIE_INVALID_INPUT')
      if (input.purgeData !== undefined && typeof input.purgeData !== 'boolean') fail('MAGPIE_INVALID_INPUT')
      if (signal?.aborted) fail('MAGPIE_CANCELLED')
      const current = await open()
      try {
        const result = action === 'cancel' ? { cancelled: current.cancel() }
          : action === 'check' ? await current.check({ action: 'download', signal })
            : ['download', 'retry'].includes(action) ? await current[action]({ action: 'download', planId: input.planId, signal })
              : ['enable', 'rollback'].includes(action) ? await current[action]({ version: input.version, signal })
                : action === 'remove' ? await current.remove({ version: input.version, purgeData: input.purgeData ?? false })
                  : await current.disable()
        const value = await snapshot()
        return { ...value, result, ...(action === 'check' ? { plan: result } : {}) }
      } catch (error) {
        const failure = safe(error)
        // Fixed codes only: no upstream stderr, selected private paths, query
        // strings, cookies, raw profiles, launcher handles or trust keys.
        try { logger?.warn?.(`our-free-model optional workbench: ${failure.code}`) } catch {}
        throw failure
      }
    },
    close() {
      if (closing) return closing
      closed = true
      closing = (async () => { await opening?.catch(() => {}); await manager?.close() })()
      closing.catch(() => { closing = null })
      return closing
    },
  }
}

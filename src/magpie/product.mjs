import path from 'node:path'
import { prepareWindowsLauncher } from './deployment.mjs'
import { openWorkbenchDownload } from './index.mjs'
import { WorkbenchError, safe } from './errors.mjs'
import { createPosixWorkbenchLauncher, posixWorkbench } from './posix-launcher.mjs'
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
export function createOptionalWorkbench({ dataDir, logger, managerOptions = {}, nodeRuntime } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || !managerOptions || typeof managerOptions !== 'object' || Array.isArray(managerOptions)) throw new TypeError('optional workbench requires an absolute dataDir and host options')
  const directory = path.join(dataDir, 'optional-magpie')
  let manager, opening, ownedLauncher, closed = false, closing
  const assertOpen = () => { if (closed) fail('MAGPIE_CLOSED') }
  const initialize = async () => {
    // Default to the reviewed upstream anchor (#1168). Only an explicit []
    // opts out; a non-empty array adds anchors to the pin. Pass malformed
    // values through to the download manager's trust validator.
    let trustedKeys = managerOptions.trustedKeys
    if (trustedKeys === undefined) trustedKeys = PINNED_MAGPIE_TRUSTED_KEYS
    else if (Array.isArray(trustedKeys) && trustedKeys.length > 0) trustedKeys = [...PINNED_MAGPIE_TRUSTED_KEYS, ...trustedKeys]
    let launcher = managerOptions.launcher
    const platform = process.platform + '-' + process.arch
    if (launcher === undefined && process.platform === 'win32' && nodeRuntime !== undefined && (managerOptions.platform ?? platform) === platform) {
      // A sibling prevents launcher preparation from precreating the user's
      // download store with Windows' default ACL before the store can secure it.
      ownedLauncher = await prepareWindowsLauncher(nodeRuntime, path.join(dataDir, 'optional-magpie-windows-launcher'), logger)
      launcher = ownedLauncher
    }
    if (launcher === undefined && posixWorkbench && (managerOptions.platform ?? platform) === platform) {
      launcher = createPosixWorkbenchLauncher({ directory: path.join(directory, 'posix-profile') })
    }
    return openWorkbenchDownload({
      ...managerOptions,
      directory,
      trustedKeys,
      launcher,
    }).then(value => { manager = value; return value })
  }
  const open = async () => {
    assertOpen()
    const value = await (opening ??= initialize())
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
      closing = (async () => { await opening?.catch(() => {}); try { await manager?.close() } finally { await ownedLauncher?.close() } })()
      closing.catch(() => { closing = null })
      return closing
    },
  }
}

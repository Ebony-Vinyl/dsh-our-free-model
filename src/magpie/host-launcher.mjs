import fs from 'node:fs/promises'
import path from 'node:path'
import { createWorkbenchLauncher, workbenchDependencyRefs, WorkbenchLauncherError } from './launcher.mjs'
import { hashFile, plain } from '../plugin-platform/helpers/filesystem.mjs'

const platform = `${process.platform}-${process.arch}`
const SHA = /^[a-f0-9]{64}$/, VERSION = /^\d+\.\d+\.\d+$/
const fail = code => { throw new WorkbenchLauncherError(code) }
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
async function canonical(file, directory = false) {
  await plain(file, { directory })
  if (!samePath(await fs.realpath(file), file)) fail('MAGPIE_LAUNCHER_UNSAFE_PATH')
  return file
}

/** Inventory the host's existing Node; never search PATH or use an Electron shim. */
export async function resolveHostNodeRuntime({ runtimeRoot = process.env.DSH_PRIMARY_RUNTIME, executable = process.execPath, version = process.versions.node, electron = process.versions.electron } = {}) {
  try {
    if (process.platform !== 'win32') fail('MAGPIE_LAUNCHER_PLATFORM_NOT_READY')
    let licensePath
    if (runtimeRoot) {
      if (typeof runtimeRoot !== 'string' || !path.isAbsolute(runtimeRoot)) fail('MAGPIE_LAUNCHER_INVALID')
      await canonical(runtimeRoot, true)
      const manifestPath = path.join(runtimeRoot, 'runtime.json')
      if ((await plain(manifestPath)).size > 65536) fail('MAGPIE_LAUNCHER_INVALID')
      const manifest = JSON.parse(await fs.readFile(await canonical(manifestPath), 'utf8'))
      if (manifest.platform !== process.platform || manifest.arch !== process.arch || !VERSION.test(manifest.node)) fail('MAGPIE_LAUNCHER_PLATFORM_NOT_READY')
      version = manifest.node
      executable = path.join(runtimeRoot, 'dependencies', 'node', 'bin', 'node.exe')
      licensePath = path.join(runtimeRoot, 'dependencies', 'node', 'LICENSE')
    } else {
      if (electron || typeof executable !== 'string' || !path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== 'node.exe' || !VERSION.test(version)) fail('MAGPIE_LAUNCHER_INVALID')
      const bin = path.dirname(executable)
      licensePath = path.join(bin, 'LICENSE')
      if (!await fs.lstat(licensePath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) licensePath = path.join(bin, '..', 'LICENSE')
    }
    await canonical(executable); await canonical(licensePath)
    const handle = await fs.open(executable, 'r')
    try {
      const header = Buffer.alloc(2)
      if ((await handle.read(header, 0, 2, 0)).bytesRead !== 2 || header.toString('ascii') !== 'MZ') fail('MAGPIE_LAUNCHER_INVALID')
    } finally { await handle.close() }
    if ((await plain(licensePath)).size > 1024 * 1024) fail('MAGPIE_LAUNCHER_LICENSE_NOT_READY')
    const notice = await fs.readFile(licensePath, 'utf8')
    if (!notice.includes('Node.js is licensed for use as follows:') || !notice.includes('Permission is hereby granted, free of charge')) fail('MAGPIE_LAUNCHER_LICENSE_NOT_READY')
    return { executable, ...await hashFile(executable), version, platform,
      license: { path: licensePath, ...await hashFile(licensePath), spdx: 'MIT', kind: 'host-reviewed', source: `https://raw.githubusercontent.com/nodejs/node/v${version}/LICENSE` } }
  } catch (error) {
    if (error instanceof WorkbenchLauncherError) throw error
    fail('MAGPIE_LAUNCHER_FAILED')
  }
}

const subjectAllowed = subject => subject?.packageId === 'ofm-workbench' && Object.keys(subject).length === 1
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const permissionsAllowed = (value, ports) => exactKeys(value, ['process', 'files', 'ports', 'network']) && value.process === true && value.files === 'session' && value.ports === ports && Array.isArray(value.network) && value.network.length === 0
function waitForSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new WorkbenchLauncherError('MAGPIE_LAUNCHER_CANCELLED'))
  let cancel
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(new WorkbenchLauncherError('MAGPIE_LAUNCHER_CANCELLED'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', cancel))
}

/** Product-owned facade. Runtime hashing and helper preparation happen at start only.
 * Runtime/launcher ports also let standalone embedders supply their reviewed host runtime. */
export function createHostWorkbenchLauncher({ directory, resolveRuntime = resolveHostNodeRuntime, createLauncher = createWorkbenchLauncher, purpose = 'production' } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || typeof resolveRuntime !== 'function' || typeof createLauncher !== 'function' || !['production', 'mechanism-fixture'].includes(purpose) || purpose === 'mechanism-fixture' && (resolveRuntime === resolveHostNodeRuntime || createLauncher === createWorkbenchLauncher)) fail('MAGPIE_LAUNCHER_INVALID')
  const root = path.dirname(directory), active = new Set()
  let launcher, opening, node, refs, closed = false, closing
  const policy = (subject, action) => !closed && active.size > 0 && subjectAllowed(subject) && action === 'use'
  const authorize = (subject, details) => {
    if (!policy(subject, 'use') || !details || !node) return false
    if (details.operation === 'workbench.launch') {
      const license = node.license
      const licenseAllowed = purpose === 'production'
        ? license?.kind === 'host-reviewed' && license.spdx === 'MIT' && /^https:\/\//.test(license.source)
        : license?.kind === 'fixture-notice' && license.spdx === 'MIT' && license.source.startsWith('fixture:')
      return Object.keys(details).length === 8 && details.loopback === true && licenseAllowed && details.nodeLicense === license.kind && [...active].some(input =>
        samePath(details.executable, input.executable) && samePath(details.dataDir, input.dataDir) && details.version === input.version && details.sha256 === input.sha256 && details.platform === input.platform)
    }
    const dependencies = details.dependencies
    if (!exactKeys(details, ['dependency', 'permissions', 'dependencies', 'hostOperations']) || !exactKeys(details.dependency, ['id', 'version', 'sha256']) ||
      details.dependency.id !== 'ofm-workbench-launcher' || details.dependency.version !== refs?.wrapper.version || details.dependency.sha256 !== refs?.wrapper.sha256 ||
      !permissionsAllowed(details.permissions, 'loopback') || !Array.isArray(details.hostOperations) || details.hostOperations.length !== 0 ||
      !Array.isArray(dependencies) || dependencies.length !== 2 || new Set(dependencies.map(row => row.dependency?.id)).size !== 2) return false
    return dependencies.every(row => {
      if (!exactKeys(row, ['dependency', 'permissions', 'purpose']) || !exactKeys(row.dependency, ['id', 'version', 'sha256']) || typeof row.purpose !== 'string') return false
      const ref = row.dependency, runtime = ref.id === 'ofm-workbench-node', expected = runtime ? refs?.runtime : ref.id === 'ofm-workbench-launcher' ? refs?.wrapper : null
      return !!expected && ref.version === expected.version && ref.sha256 === expected.sha256 && permissionsAllowed(row.permissions, runtime ? 'none' : 'loopback')
    })
  }
  const open = () => opening ??= (async () => {
    node = await resolveRuntime()
    if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
    if (active.size === 0) fail('MAGPIE_LAUNCHER_CANCELLED')
    refs = await workbenchDependencyRefs(node)
    if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
    if (active.size === 0) fail('MAGPIE_LAUNCHER_CANCELLED')
    const current = await createLauncher({ directory, nodeRuntime: node, policy, authorize, purpose })
    if (closed || active.size === 0) {
      await current.close()
      if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
      fail('MAGPIE_LAUNCHER_CANCELLED')
    }
    launcher = current
    return current
  })().catch(error => { opening = null; throw error })
  return {
    async start(input = {}) {
      if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
      if (input.signal?.aborted) fail('MAGPIE_LAUNCHER_CANCELLED')
      // Only the download manager's verified version slot and matching private profile.
      const slot = typeof input.executable === 'string' ? path.basename(path.dirname(input.executable)) : ''
      if (!SHA.test(slot) || !samePath(input.executable, path.join(root, 'versions', slot, 'magpie.exe')) || !samePath(input.dataDir, path.join(root, 'data', slot)) ||
        input.platform !== platform || !/^v\d+\.\d+\.\d+$/.test(input.version) || !SHA.test(input.sha256) || JSON.stringify(input.args) !== '["web"]') fail('MAGPIE_LAUNCHER_INVALID')
      const selected = { ...input, args: ['web'] }
      active.add(selected)
      let retained = false
      try {
        const current = await waitForSignal(open(), input.signal)
        if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
        if (input.signal?.aborted) fail('MAGPIE_LAUNCHER_CANCELLED')
        const handle = await current.start(selected)
        if (!handle || typeof handle.stop !== 'function') fail('MAGPIE_LAUNCHER_NOT_READY')
        retained = true
        let stopping
        return { ...handle, stop() {
          if (stopping) return stopping
          stopping = Promise.resolve().then(() => handle.stop()).then(result => {
            if (result?.stopped === true) active.delete(selected)
            stopping = null
            return result
          }, error => { stopping = null; throw error })
          return stopping
        } }
      } finally { if (!retained) active.delete(selected) }
    },
    close() {
      if (closing) return closing
      closed = true
      closing = (async () => { await opening?.catch(() => {}); await launcher?.close() })().catch(error => { closing = null; throw error })
      return closing
    },
  }
}

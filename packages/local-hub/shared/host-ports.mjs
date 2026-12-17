import fs from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { startByteProcess } from '../../../src/plugin-platform/helpers/process.mjs'
import { boundary, contained, hashFile, plain, removeOwned } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { localDirectFetch } from '../../../src/local-models.js'
import { fail } from '../contracts.mjs'

const environmentKeys = new Set(['OMP_NUM_THREADS', 'GGML_LOG_LEVEL', 'CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES', 'VK_VISIBLE_DEVICES', 'GGML_VK_VISIBLE_DEVICES', 'PYTHONUTF8', 'PYTHONNOUSERSITE', 'PYTHONDONTWRITEBYTECODE', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_HUB_DISABLE_TELEMETRY', 'DO_NOT_TRACK'])
const privateCacheKeys = ['HF_HOME', 'TORCH_HOME', 'XDG_CACHE_HOME']

export async function checkedPath(root, target, { directory = false, missing = false } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) fail('LH_INVALID_INPUT')
  const absolute = contained(root, target)
  const relative = path.relative(root, absolute)
  let current = root
  await plain(root, { directory: true })
  for (const piece of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, piece)
    await plain(current, { directory: true })
  }
  await plain(absolute, { directory, missing })
  return absolute
}

export function createHostPorts({ dataDir, verifyExecutable, signal: hubSignal } = {}) {
  const children = new Set(), reservations = new Set()
  let closed = false
  const network = Object.freeze({
    async loopbackFetch(url, opts = {}) {
      if (closed) fail('LH_CLOSED', 503)
      let target
      try { target = new URL(url) } catch { fail('LH_INVALID_INPUT') }
      if (!['http:', 'https:'].includes(target.protocol) || !['127.0.0.1', '[::1]'].includes(target.hostname) || target.username || target.password || target.hash) fail('LH_INVALID_INPUT')
      return localDirectFetch(target.href, { ...opts, signal: opts.signal && hubSignal ? AbortSignal.any([opts.signal, hubSignal]) : opts.signal ?? hubSignal, redirect: 'error' })
    },
  })
  const processPort = Object.freeze({
    async reservePort({ host = '127.0.0.1' } = {}) {
      if (closed) fail('LH_CLOSED', 503)
      if (host !== '127.0.0.1') fail('LH_INVALID_INPUT')
      const server = net.createServer(socket => socket.destroy())
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host, port: 0, exclusive: true }, resolve) })
      let released = false
      const release = async () => {
        if (released) return
        released = true
        reservations.delete(release)
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      }
      reservations.add(release)
      if (closed) { await release(); fail('LH_CLOSED', 503) }
      return { port: server.address().port, release }
    },
    async spawn(argv, { cwd, env = {}, signal, onStdout, onStderr, onExit } = {}) {
      if (closed) fail('LH_CLOSED', 503)
      if (!Array.isArray(argv) || !argv.length || argv.length > 200 || argv.some(item => typeof item !== 'string' || item.length > 8192 || item.includes('\0')) || !path.isAbsolute(argv[0])) fail('LH_INVALID_INPUT')
      if (Object.entries(env).some(([key, value]) => (!environmentKeys.has(key) && !privateCacheKeys.includes(key)) || typeof value !== 'string' || value.length > 500 || /[\r\n\0]/.test(value))) fail('LH_INVALID_INPUT')
      for (const key of ['HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_HUB_DISABLE_TELEMETRY', 'DO_NOT_TRACK']) if (env[key] !== undefined && env[key] !== '1') fail('LH_INVALID_INPUT')
      if (typeof verifyExecutable !== 'function') fail('LH_NOT_READY', 503)
      const executable = await checkedPath(dataDir, argv[0])
      const before = await hashFile(executable, { executable: true })
      const identity = await plain(executable)
      if (await verifyExecutable({ path: executable, ...before }) !== true) fail('LH_NOT_READY', 503)
      cwd = await checkedPath(dataDir, cwd, { directory: true })
      for (const key of privateCacheKeys) if (env[key] !== undefined) contained(cwd, path.resolve(env[key]))
      // A private cwd also identifies detached descendants for the existing
      // POSIX supervisor. Keep application data in explicitly passed argv paths.
      const session = path.join(cwd, `.session-${randomUUID()}`)
      await fs.mkdir(session, { mode: 0o700 })
      const privateEnvironment = { ...env }
      for (const key of privateCacheKeys) {
        const cache = path.join(session, key.toLowerCase())
        await fs.mkdir(cache, { mode: 0o700 })
        privateEnvironment[key] = cache
      }
      const combined = signal && hubSignal ? AbortSignal.any([signal, hubSignal]) : signal ?? hubSignal
      let handle, ended = false
      const stop = async () => { await handle?.close(); children.delete(stop) }
      const validate = async () => {
        if (closed || combined?.aborted) fail('LH_CANCELLED')
        const live = await plain(executable)
        if (live.size !== identity.size || live.mtimeMs !== identity.mtimeMs || live.ino !== identity.ino || live.ctimeMs !== identity.ctimeMs) fail('LH_STORAGE_UNSAFE', 500)
      }
      try {
        handle = await startByteProcess({
          entry: { launch: { maxProcesses: 32, maxMemoryBytes: 32 * 1024 ** 3 } }, directory: session, home: session,
          executable, args: argv.slice(1), environment: privateEnvironment, signal: combined,
          validate, lifetimeMs: 24 * 60 * 60_000,
          onClose: async () => { await removeOwned(dataDir, session) },
        })
        const forward = callback => chunk => { try { callback?.(Buffer.from(chunk)) } catch { void stop().catch(() => {}) } }
        handle.output.on('data', forward(onStdout))
        handle.stderr.on('data', forward(onStderr))
        children.add(stop)
        handle.exit.then(result => {
          ended = true
          try { onExit?.(result) } finally { void stop().catch(() => {}) }
        }).catch(() => {})
        if (closed || combined?.aborted) { await stop(); fail('LH_CANCELLED') }
        // The helper's owner file is private and written before its child exits.
        const ownerFile = await boundary(session, '.process-owner')
        let pid = null
        for (let attempt = 0; attempt < 600 && !ended; attempt++) {
          try { pid = Number(await fs.readFile(ownerFile, 'utf8')); if (Number.isSafeInteger(pid) && pid > 0) break } catch (error) { if (error.code !== 'ENOENT') throw error }
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        if (!Number.isSafeInteger(pid) || pid < 1) { await stop(); fail('LH_OPERATION_FAILED', 500) }
        return { pid, stop }
      } catch (error) {
        await stop().catch(() => {})
        if (!handle) await removeOwned(dataDir, session).catch(() => {})
        throw error
      }
    },
    async close() {
      if (closed) return
      closed = true
      const results = await Promise.allSettled([...reservations, ...children].map(close => close()))
      if (results.some(result => result.status === 'rejected')) fail('LH_OPERATION_FAILED', 500)
    },
  })
  return { network, process: processPort }
}

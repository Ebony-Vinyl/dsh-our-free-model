import fs from 'node:fs/promises'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { managerLock, protectDirectory, removeOwned } from './helpers/filesystem.mjs'

const cancelled = () => Object.assign(new Error('NATIVE_BUILTIN_PREPARATION_CANCELLED'), { code: 'NATIVE_BUILTIN_PREPARATION_CANCELLED' })

async function removeInterruptedArchives(cacheDirectory) {
  for (const entry of await fs.readdir(cacheDirectory, { withFileTypes: true })) {
    if (/^(?:ofm-native-archive-[A-Za-z0-9]{6}|[a-f0-9]{64}\.invalid-[0-9a-f-]+)$/.test(entry.name)) {
      await removeOwned(cacheDirectory, path.join(cacheDirectory, entry.name))
    }
  }
}

export async function prepareBuiltinCatalog(options, { onPhase, signal } = {}) {
  if (signal?.aborted) throw cancelled()
  const directory = await protectDirectory(options.directory)
  if (signal?.aborted) throw cancelled()
  const release = await managerLock(directory)
  try {
    const cacheDirectory = await protectDirectory(path.join(directory, 'bundle-cache'))
    await removeInterruptedArchives(cacheDirectory)
    onPhase?.({ phase: 'bundle-verification' })
    if (signal?.aborted) throw cancelled()
    try { return await runWorker({ ...options, directory }, onPhase, signal) }
    catch (error) { await removeInterruptedArchives(cacheDirectory); throw error }
  } finally { await release() }
}

function runWorker(options, onPhase, signal) {
  return new Promise((resolve, reject) => {
    const cancellation = new Int32Array(new SharedArrayBuffer(4))
    const worker = new Worker(new URL('./builtin-catalog-worker.mjs', import.meta.url), {
      workerData: { options, cancellation },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    })
    // The worker spends most of its time in synchronous filesystem and hash
    // calls. A posted message cannot interrupt them, and forced termination in
    // a native call can crash the Windows host. Poll between verified files.
    let failure, result
    const stop = error => {
      failure ??= error
      Atomics.store(cancellation, 0, 1)
    }
    const timer = setTimeout(() => stop(Object.assign(new Error('NATIVE_BUILTIN_PREPARATION_TIMEOUT'), { code: 'NATIVE_BUILTIN_PREPARATION_TIMEOUT' })), 300_000)
    const abort = () => stop(cancelled())
    signal?.addEventListener('abort', abort, { once: true })
    worker.once('error', stop)
    worker.once('exit', () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else if (result) resolve(result)
      else reject(Object.assign(new Error('NATIVE_BUILTIN_PREPARATION_FAILED'), { code: 'NATIVE_BUILTIN_PREPARATION_FAILED' }))
    })
    worker.on('message', message => {
      if (message.started === true) {
        try { onPhase?.({ phase: 'bundle-verification-running' }) }
        catch (error) { stop(error) }
        return
      }
      if (message.error) stop(Object.assign(new Error(message.error), { code: message.error }))
      else result = message.result
    })
  })
}

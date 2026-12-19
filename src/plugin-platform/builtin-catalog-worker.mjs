import { parentPort, workerData } from 'node:worker_threads'
import { builtinCatalog } from './builtin-catalog.mjs'

try {
  parentPort.postMessage({ started: true })
  const checkCancelled = () => {
    if (Atomics.load(workerData.cancellation, 0)) throw new Error('NATIVE_BUILTIN_PREPARATION_CANCELLED')
  }
  parentPort.postMessage({ result: builtinCatalog({ ...workerData.options, checkCancelled }) })
} catch (error) {
  parentPort.postMessage({ error: /^[A-Z][A-Z0-9_]+$/.test(error?.code) ? error.code : 'NATIVE_BUILTIN_PREPARATION_FAILED' })
}

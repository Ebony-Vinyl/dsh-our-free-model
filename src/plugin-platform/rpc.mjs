import { Worker } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { serialize } from 'node:v8'
import { LOADER_CONTRACT, MAX_RPC_BYTES } from './loader.mjs'
import { platformError } from './capabilities.mjs'

/** Pull/credit-1 IPC: the host never accumulates a plugin's entire stream. */
export class WorkerRpc {
  #pending = new Map()
  #closed = false
  #expectedExit = false
  #readySettled = false
  #termination
  constructor(checked, { activationTimeoutMs = 10000, onExit = () => {} } = {}) {
    this.worker = new Worker(new URL('./loader.mjs', import.meta.url), {
      workerData: { contract: LOADER_CONTRACT, manifest: checked.descriptor.manifest, sources: checked.sources },
      execArgv: ['--experimental-vm-modules'],
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    })
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = () => { if (!this.#readySettled) { this.#readySettled = true; clearTimeout(timer); resolve() } }
      this.rejectReady = error => { if (!this.#readySettled) { this.#readySettled = true; clearTimeout(timer); reject(error) } }
      const timer = setTimeout(() => { void this.terminate(platformError('ACTIVATION_TIMEOUT'), { unexpected: true }) }, activationTimeoutMs)
    })
    this.ready.catch(() => {})
    this.worker.on('message', message => {
      if (message.type === 'ready') { this.resolveReady(); return }
      if (message.type === 'activation-error') { void this.terminate(platformError(message.error.code, message.error.message), { unexpected: true }); return }
      const request = this.#pending.get(message.requestId)
      if (!request) return
      if (message.type === 'stream') request.startStream()
      else if (message.type === 'stream-chunk') request.chunk(message)
      else if (message.type === 'result') request.resolve(message.result)
      else if (message.type === 'error') request.reject(platformError(message.error.code, message.error.message))
    })
    this.worker.on('error', error => { void this.terminate(platformError('WORKER_CRASHED', error.message), { unexpected: true }) })
    this.worker.on('exit', code => {
      this.#failAll(platformError('WORKER_EXITED', `worker exited (${code})`))
      onExit({ code, intentional: this.#expectedExit })
    })
  }

  #failAll(error) {
    this.#closed = true
    this.rejectReady(error)
    for (const request of [...this.#pending.values()]) request.reject(error)
  }

  call(request, { signal, timeoutMs = 30000 } = {}) {
    if (this.#closed) return Promise.reject(platformError('WORKER_CLOSED'))
    if (signal?.aborted) return Promise.reject(platformError('CANCELLED'))
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) return Promise.reject(platformError('INVALID_RPC_TIMEOUT'))
    let payload
    try {
      payload = structuredClone(request)
      if (serialize(payload).byteLength > MAX_RPC_BYTES) throw platformError('RPC_PAYLOAD_TOO_LARGE')
    }
    catch (error) { return Promise.reject(error.code ? error : platformError('RPC_SERIALIZATION_FAILED', error.message)) }
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      let stream, settled = false, ended = false, failure, pull, resolveCompletion, rejectCompletion
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#pending.delete(requestId) }
      const stop = code => {
        // Uncooperative iterators and timers must end before this worker is reused.
        try { this.worker.postMessage({ type: 'cancel', requestId }) } catch {}
        return this.terminate(platformError(code), { unexpected: code === 'RPC_TIMEOUT' })
      }
      const abort = () => { void stop('CANCELLED') }
      const timer = setTimeout(() => { void stop('RPC_TIMEOUT') }, timeoutMs)
      const finish = () => {
        ended = true
        cleanup()
        resolveCompletion?.()
        if (pull) { pull.resolve({ done: true, value: undefined }); pull = null }
      }
      const state = {
        resolve: value => { if (!settled) { settled = true; cleanup(); resolve(value) } },
        reject: error => {
          if (ended) return
          failure = error; ended = true; cleanup()
          if (!settled) { settled = true; reject(error) }
          rejectCompletion?.(error)
          if (pull) { pull.reject(error); pull = null }
        },
        startStream: () => {
          if (settled) return
          settled = true
          const completion = new Promise((done, fail) => { resolveCompletion = done; rejectCompletion = fail })
          completion.catch(() => {})
          stream = {
            completion,
            [Symbol.asyncIterator]() { return this },
            next: () => {
              if (failure) return Promise.reject(failure)
              if (ended) return Promise.resolve({ done: true, value: undefined })
              if (pull) return Promise.reject(platformError('STREAM_PULL_BUSY'))
              return new Promise((done, fail) => {
                pull = { resolve: done, reject: fail }
                try { this.worker.postMessage({ type: 'pull', requestId, credit: 1 }) }
                catch (error) { state.reject(platformError('RPC_SERIALIZATION_FAILED', error.message)) }
              })
            },
            return: async () => {
              if (!ended) {
                finish()
                await stop('CANCELLED')
              }
              return { done: true, value: undefined }
            },
            throw: async error => { await stream.return(); throw error },
          }
          resolve(stream)
        },
        chunk: message => {
          if (!stream || !pull || ended) { void stop('RPC_PROTOCOL_ERROR'); return }
          if (message.done) { finish(); return }
          const current = pull; pull = null
          current.resolve({ done: false, value: message.value })
        },
      }
      this.#pending.set(requestId, state)
      signal?.addEventListener('abort', abort, { once: true })
      try { this.worker.postMessage({ type: 'call', ...payload, requestId }) }
      catch (error) { state.reject(platformError('RPC_SERIALIZATION_FAILED', error.message)) }
    })
  }

  terminate(error = platformError('WORKER_STOPPED'), { unexpected = false } = {}) {
    if (!this.#termination) {
      this.#expectedExit = !unexpected
      this.#failAll(error)
      this.#termination = this.worker.terminate()
    }
    return this.#termination
  }
  get pending() { return this.#pending.size }
  get closed() { return this.#closed }
}

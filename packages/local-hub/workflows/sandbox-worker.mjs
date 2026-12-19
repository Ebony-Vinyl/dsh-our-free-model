import { parentPort, workerData } from 'node:worker_threads'
import vm from 'node:vm'

const logs = []
const capture = level => (...args) => {
  if (logs.length >= 100) return
  logs.push({ level, text: args.map(value => {
    if (typeof value === 'string') return value
    try { return JSON.stringify(value) } catch { return String(value) }
  }).join(' ').slice(0, 2000) })
}

const sandbox = {
  input: workerData.input,
  vars: workerData.vars,
  steps: workerData.steps,
  Math, JSON, Date, Number, String, Boolean, Array, Object, Map, Set, RegExp,
  parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
  console: { log: capture('log'), info: capture('info'), warn: capture('warn'), error: capture('error') },
}
vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })

const finish = (payload) => {
  try { parentPort.postMessage({ ...payload, logs: logs.slice(0, 100) }) }
  catch (error) { parentPort.postMessage({ ok: false, error: 'RESULT_NOT_SERIALIZABLE', logs: logs.slice(0, 100) }) }
}

function finishValue(value) {
  try {
    if (value !== undefined) {
      const encoded = JSON.stringify(value)
      if (encoded.length > 256 * 1024) { finish({ ok: false, error: 'RESULT_TOO_LARGE' }); return }
      finish({ ok: true, result: JSON.parse(encoded) })
    } else finish({ ok: true, result: null })
  } catch { finish({ ok: false, error: 'RESULT_NOT_SERIALIZABLE' }) }
}
function finishError(error) {
  const message = typeof error?.message === 'string' ? error.message.slice(0, 500) : 'CODE_FAILED'
  finish({ ok: false, error: /timed out/i.test(message) ? 'CODE_TIMEOUT' : message })
}

try {
  const wrapped = `(async () => {\n${workerData.code}\n})()`
  const script = new vm.Script(wrapped, { filename: 'workflow-code.mjs' })
  const value = script.runInContext(sandbox, { timeout: workerData.timeoutMs })
  Promise.resolve(value).then(finishValue, finishError)
  // Keep the worker alive for intentionally pending promises; the parent's
  // timeout terminates it, which surfaces as a cancellation to the caller.
  setInterval(() => {}, 1 << 30)
} catch (error) {
  finishError(error)
}

import { types } from 'node:util'
import vm from 'node:vm'
import { parentPort, workerData } from 'node:worker_threads'

const MAX_LOGS = 100
const MAX_LOG_TEXT = 2000
const MAX_RESULT_CHARS = 256 * 1024
const LOG_LEVELS = new Set(['log', 'info', 'warn', 'error'])
const MAX_ENCODED_LOG_CHARS = MAX_LOGS * (MAX_LOG_TEXT * 9 + 16)

const jsString = value => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
function encodeData(value) {
  try {
    const encoded = JSON.stringify(value === undefined ? null : value)
    return encoded === undefined ? 'null' : encoded
  } catch {
    return 'null'
  }
}

const inputJson = encodeData(workerData.input)
const varsJson = encodeData(workerData.vars ?? {})
const stepsJson = encodeData(workerData.steps ?? null)

let readLogs = () => ''

function decodeLogs(encoded) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > MAX_ENCODED_LOG_CHARS) return []
  const logs = []
  for (const row of encoded.split('|')) {
    if (logs.length >= MAX_LOGS) break
    const separator = row.indexOf(':')
    if (separator < 1) continue
    const level = row.slice(0, separator)
    if (!LOG_LEVELS.has(level)) continue
    let text
    try { text = decodeURIComponent(row.slice(separator + 1)) } catch { continue }
    logs.push({ level, text: text.slice(0, MAX_LOG_TEXT) })
  }
  return logs
}

function finish(payload) {
  let logs = []
  try { logs = decodeLogs(readLogs()) } catch { /* Best-effort logs never block a result. */ }
  try { parentPort.postMessage({ ...payload, logs }) }
  catch { parentPort.postMessage({ ok: false, error: 'RESULT_NOT_SERIALIZABLE', logs: [] }) }
}

function finishError(error) {
  const raw = typeof error === 'string'
    ? error
    : error && typeof error === 'object' && typeof error.message === 'string' ? error.message : ''
  const message = raw ? raw.slice(0, 500) : 'CODE_FAILED'
  finish({ ok: false, error: error?.code === 'CODE_TIMEOUT' || /timed out/i.test(message) ? 'CODE_TIMEOUT' : message })
}

async function main() {
  const deadline = Date.now() + workerData.timeoutMs
  const remaining = () => Math.max(0, deadline - Date.now())
  let keepalive
  try {
    const context = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    })
    const bootstrap = new vm.Script(`(() => {
      const parse = JSON.parse;
      const stringify = JSON.stringify;
      const stringValue = String;
      const stringSlice = Function.prototype.call.bind(String.prototype.slice);
      const encode = encodeURIComponent;
      let logText = '';
      let logCount = 0;
      const render = value => {
        if (typeof value === 'string') return value;
        if (value === null || typeof value !== 'object') return stringValue(value);
        try {
          const encoded = stringify(value);
          return encoded === undefined ? stringValue(value) : stringSlice(encoded, 0, 8192);
        } catch { return '[unserializable]'; }
      };
      const capture = level => function () {
        if (logCount >= ${MAX_LOGS}) return;
        let text = '';
        for (let index = 0; index < arguments.length; index += 1) {
          if (index) text += ' ';
          text += render(arguments[index]);
          if (text.length > ${MAX_LOG_TEXT * 2}) {
            text = stringSlice(text, 0, ${MAX_LOG_TEXT * 2});
            break;
          }
        }
        text = stringSlice(text, 0, ${MAX_LOG_TEXT});
        logCount += 1;
        let encoded;
        try { encoded = encode(text); } catch { encoded = encode('[unencodable]'); }
        logText += (logCount === 1 ? '' : '|') + level + ':' + encoded;
      };
      globalThis.input = parse(${jsString(inputJson)});
      globalThis.vars = parse(${jsString(varsJson)});
      globalThis.steps = parse(${jsString(stepsJson)});
      globalThis.console = Object.freeze({
        log: capture('log'), info: capture('info'), warn: capture('warn'), error: capture('error'),
      });
      let resultValue;
      const setResult = value => { resultValue = value; };
      const serializeResult = () => {
        try {
          const encoded = resultValue === undefined ? 'null' : stringify(resultValue);
          return typeof encoded === 'string' ? encoded : null;
        } catch { return null; }
      };
      Object.defineProperty(globalThis, '__ofmReadLogs', {
        value: Object.freeze(() => logText), writable: false, configurable: false, enumerable: false,
      });
      Object.defineProperty(globalThis, '__ofmSerializeResult', {
        value: Object.freeze(serializeResult), writable: false, configurable: false, enumerable: false,
      });
      return Object.freeze(setResult);
    })()`, { filename: 'workflow-bootstrap.mjs' })
    const setResult = bootstrap.runInContext(context, { timeout: workerData.timeoutMs })
    if (typeof setResult !== 'function') throw new Error('BOOTSTRAP_FAILED')
    const readScript = new vm.Script('__ofmReadLogs()', { filename: 'workflow-logs.mjs' })
    const serializeScript = new vm.Script('__ofmSerializeResult()', { filename: 'workflow-serialize.mjs' })
    readLogs = () => {
      const budget = Math.min(250, remaining())
      if (budget <= 0) return ''
      try { return readScript.runInContext(context, { timeout: budget }) } catch { return '' }
    }
    const promiseThen = new vm.Script('Promise.prototype.then', { filename: 'workflow-intrinsics.mjs' })
      .runInContext(context, { timeout: workerData.timeoutMs })

    const budgetForCode = remaining()
    if (budgetForCode <= 0) throw Object.assign(new Error('Script execution timed out.'), { code: 'CODE_TIMEOUT' })
    const script = new vm.Script(`(async () => {\n${workerData.code}\n})()`, { filename: 'workflow-code.mjs' })
    const value = script.runInContext(context, { timeout: budgetForCode })
    keepalive = setInterval(() => {}, 1 << 30)
    let result = value
    if (types.isPromise(value)) {
      result = await new Promise((resolve, reject) => {
        try { Reflect.apply(promiseThen, value, [resolve, reject]) }
        catch (error) { reject(error) }
      })
    }
    clearInterval(keepalive)
    keepalive = undefined
    setResult(result)
    const budgetForResult = remaining()
    if (budgetForResult <= 0) throw Object.assign(new Error('Script execution timed out.'), { code: 'CODE_TIMEOUT' })
    const encoded = serializeScript.runInContext(context, { timeout: budgetForResult })
    if (typeof encoded !== 'string') { finish({ ok: false, error: 'RESULT_NOT_SERIALIZABLE' }); return }
    if (encoded.length > MAX_RESULT_CHARS) { finish({ ok: false, error: 'RESULT_TOO_LARGE' }); return }
    finish({ ok: true, result: JSON.parse(encoded) })
  } catch (error) {
    finishError(error)
  } finally {
    if (keepalive) clearInterval(keepalive)
  }
}

await main()

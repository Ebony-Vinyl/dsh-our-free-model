import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { removeSync } from '../safe-remove.mjs'

const failure = code => Object.assign(new Error(code), { code })
const runFile = promisify(execFile)
const MAX_TOKEN_LENGTH = 65536
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const DEFAULT_TIMEOUT_MS = 300000
const MAX_TIMEOUT_MS = 600000
const pause = (ms, signal) => new Promise((resolve, reject) => {
  const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(failure('CANCELLED')) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
  signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
})
async function settledWithin(promise, ms) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve(promise).then(() => true, () => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); timer.unref?.() }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
async function cleanupProfile(directory, removeImpl) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await removeImpl(directory, { recursive: true, force: true })
      return true
    } catch {
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  return false
}
export function browserTokenValid(token) {
  return typeof token === 'string' && token.trim().length > 0 && token.length <= MAX_TOKEN_LENGTH && !CONTROL_CHARS.test(token)
}
export function loopbackDebuggerAllowed(url, expectedPort) {
  if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65535) return false
  try {
    const parsed = new URL(url)
    const port = parsed.port || (parsed.protocol === 'ws:' ? '80' : '')
    return parsed.protocol === 'ws:' && parsed.hostname === '127.0.0.1'
      && port === String(expectedPort) && !parsed.username && !parsed.password
  } catch {
    return false
  }
}
async function terminateBrowserProcess(child, exit) {
  if (process.platform === 'win32' && typeof child.spawnfile === 'string' && Number.isInteger(child.pid)) {
    const taskkill = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    try { await runFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true }) } catch {}
    if (await settledWithin(exit, 1500)) return true
  }
  try { child.kill() } catch {}
  if (await settledWithin(exit, 1000)) return true
  if (process.platform === 'win32') return settledWithin(exit, 500)
  try { child.kill('SIGKILL') } catch {}
  return settledWithin(exit, 1000)
}
async function browserExecutable(selected) {
  const paths = selected ? [selected] : process.platform === 'win32'
    ? [path.join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'), path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'), path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'Google/Chrome/Application/chrome.exe')]
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
  for (const file of paths) { try { if ((await fs.stat(file)).isFile()) return file } catch {} }
  throw failure('NATIVE_AUTH_BROWSER_NOT_INSTALLED')
}
async function connect(url, signal, port) {
  if (typeof WebSocket !== 'function') throw failure('NATIVE_AUTH_BROWSER_RUNTIME_UNSUPPORTED')
  if (!loopbackDebuggerAllowed(url, port)) throw failure('NATIVE_AUTH_BROWSER_DEBUGGER_DENIED')
  const socket = new WebSocket(url), pending = new Map()
  let nextId = 0
  const stop = () => {
    signal?.removeEventListener('abort', stop)
    try { socket.close() } catch {}
    for (const item of pending.values()) item.reject(failure(signal?.aborted ? 'CANCELLED' : 'NATIVE_AUTH_BROWSER_CLOSED'))
    pending.clear()
  }
  socket.addEventListener('message', event => {
    let value; try { value = JSON.parse(String(event.data)) } catch { return }
    const item = pending.get(value.id); if (!item) return
    pending.delete(value.id); if (value.error) item.reject(failure('NATIVE_AUTH_BROWSER_COMMAND_FAILED')); else item.resolve(value.result)
  })
  socket.addEventListener('close', stop, { once: true })
  signal?.addEventListener('abort', stop, { once: true })
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', () => reject(failure('NATIVE_AUTH_BROWSER_CONNECTION_FAILED')), { once: true }); socket.addEventListener('close', () => reject(failure('NATIVE_AUTH_BROWSER_CLOSED')), { once: true })
    if (signal?.aborted) { stop(); reject(failure('CANCELLED')) }
  })
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId
        pending.set(id, { resolve, reject })
        try { socket.send(JSON.stringify({ id, method, params })) }
        catch { pending.delete(id); reject(failure('NATIVE_AUTH_BROWSER_CLOSED')) }
      })
    },
    close() { stop() },
  }
}

/** Visible, throwaway browser profile; never attaches to the user's normal browser. */
export async function authorizeBrowserSession(input, {
  executable, signal = input.signal, spawnImpl = spawn, fetchImpl = fetch, connectImpl = connect, removeImpl = removeSync,
} = {}) {
  const controller = new AbortController(), abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
  const budget = Number.isFinite(input.timeoutMs) ? Math.min(Math.max(1, Math.trunc(input.timeoutMs)), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
  const timeout = setTimeout(abort, budget)
  let directory, child, page, browser, exit, exited = false, launched = false, captured = false
  try {
    const command = await browserExecutable(executable)
    if (controller.signal.aborted) throw failure('CANCELLED')
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-auth-browser-'))
    await fs.chmod(directory, 0o700)
    child = spawnImpl(command, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${directory}`, '--no-first-run', '--no-default-browser-check', '--new-window', input.url], { stdio: 'ignore', windowsHide: false })
    let spawnError
    child.once('error', error => { spawnError = error })
    exit = new Promise(resolve => {
      const done = () => { exited = true; resolve() }
      child.once('exit', done)
      child.once('error', done)
    })
    let port
    while (!port) {
      if (spawnError || exited) throw failure('NATIVE_AUTH_BROWSER_LAUNCH_FAILED')
      try { const text = await fs.readFile(path.join(directory, 'DevToolsActivePort'), 'utf8'); port = Number(text.split('\n')[0]); if (!Number.isInteger(port) || port < 1 || port > 65535) port = undefined } catch {}
      if (!port) await pause(100, controller.signal)
    }
    const origin = `http://127.0.0.1:${port}`
    launched = true
    const version = await fetchImpl(`${origin}/json/version`, { signal: controller.signal, redirect: 'error' }).then(response => response.json())
    if (!loopbackDebuggerAllowed(version?.webSocketDebuggerUrl, port)) throw failure('NATIVE_AUTH_BROWSER_DEBUGGER_DENIED')
    browser = await connectImpl(version.webSocketDebuggerUrl, controller.signal, port)
    const expression = `(() => { if (!${JSON.stringify(input.allowedOrigins)}.includes(location.origin)) return null; try { return localStorage.getItem(${JSON.stringify(input.token.key)}); } catch { return null; } })()`
    while (true) {
      if (exited) throw failure('NATIVE_AUTH_BROWSER_CLOSED')
      const targets = await fetchImpl(`${origin}/json/list`, { signal: controller.signal, redirect: 'error' }).then(response => response.json())
      const target = targets.find(row => { try { return row.type === 'page' && input.allowedOrigins.includes(new URL(row.url).origin) } catch { return false } })
      if (target) {
        if (!loopbackDebuggerAllowed(target.webSocketDebuggerUrl, port)) throw failure('NATIVE_AUTH_BROWSER_DEBUGGER_DENIED')
        page = await connectImpl(target.webSocketDebuggerUrl, controller.signal, port)
        try {
          const result = await page.send('Runtime.evaluate', { expression, returnByValue: true })
          const token = result?.result?.value
          if (browserTokenValid(token)) { captured = true; return { token } }
        } finally {
          try { page.close() } catch {}
          page = undefined
        }
      }
      await pause(500, controller.signal)
    }
  } catch (error) {
    if (controller.signal.aborted) throw failure(signal?.aborted ? 'CANCELLED' : 'NATIVE_AUTH_BROWSER_TIMEOUT')
    if (launched && exited) throw failure('NATIVE_AUTH_BROWSER_CLOSED')
    if (/^NATIVE_AUTH_|^CANCELLED$/.test(error.code ?? '')) throw error
    throw failure('NATIVE_AUTH_BROWSER_FAILED')
  } finally {
    clearTimeout(timeout); signal?.removeEventListener('abort', abort)
    try { page?.close() } catch {}
    if (browser) {
      let closing
      try { closing = browser.send('Browser.close') } catch { closing = Promise.resolve() }
      await settledWithin(closing, 1000)
    }
    try { browser?.close() } catch {}
    controller.abort()
    if (child && !exited) {
      if (!browser || !await settledWithin(exit, 1000)) await terminateBrowserProcess(child, exit)
    }
    if (directory) {
      const removed = await cleanupProfile(directory, removeImpl)
      if (!removed && (captured || launched)) throw failure('NATIVE_AUTH_BROWSER_CLEANUP_FAILED')
      if (captured && child && !exited) throw failure('NATIVE_AUTH_BROWSER_CLEANUP_FAILED')
    }
  }
}

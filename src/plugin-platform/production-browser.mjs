import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

const failure = code => Object.assign(new Error(code), { code })
const pause = (ms, signal) => new Promise((resolve, reject) => {
  const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(failure('CANCELLED')) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
  signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
})
async function browserExecutable(selected) {
  const paths = selected ? [selected] : process.platform === 'win32'
    ? [path.join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'), path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'), path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'Google/Chrome/Application/chrome.exe')]
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
  for (const file of paths) { try { if ((await fs.stat(file)).isFile()) return file } catch {} }
  throw failure('NATIVE_AUTH_BROWSER_NOT_INSTALLED')
}
async function connect(url, signal) {
  if (typeof WebSocket !== 'function') throw failure('NATIVE_AUTH_BROWSER_RUNTIME_UNSUPPORTED')
  const parsed = new URL(url)
  if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1') throw failure('NATIVE_AUTH_BROWSER_DEBUGGER_DENIED')
  const socket = new WebSocket(url), pending = new Map()
  let nextId = 0
  const stop = () => { socket.close(); for (const item of pending.values()) item.reject(failure(signal?.aborted ? 'CANCELLED' : 'NATIVE_AUTH_BROWSER_CLOSED')); pending.clear() }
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
    send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })) }) },
    close() { signal?.removeEventListener('abort', stop); stop() },
  }
}

/** Visible, throwaway browser profile; never attaches to the user's normal browser. */
export async function authorizeBrowserSession(input, { executable, signal = input.signal } = {}) {
  const controller = new AbortController(), abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
  const timeout = setTimeout(abort, Math.min(input.timeoutMs ?? 300000, 600000))
  let directory, child, page, browser, exit, exited = false
  try {
    const command = await browserExecutable(executable)
    if (controller.signal.aborted) throw failure('CANCELLED')
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-auth-browser-'))
    await fs.chmod(directory, 0o700)
    child = spawn(command, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${directory}`, '--no-first-run', '--no-default-browser-check', '--new-window', input.url], { stdio: 'ignore', windowsHide: false })
    let spawnError
    child.once('error', error => { spawnError = error })
    exit = new Promise(resolve => { child.once('exit', () => { exited = true; resolve() }); child.once('error', resolve) })
    let port
    while (!port) {
      if (spawnError || exited) throw failure('NATIVE_AUTH_BROWSER_LAUNCH_FAILED')
      try { const text = await fs.readFile(path.join(directory, 'DevToolsActivePort'), 'utf8'); port = Number(text.split('\n')[0]); if (!Number.isInteger(port) || port < 1 || port > 65535) port = undefined } catch {}
      if (!port) await pause(100, controller.signal)
    }
    const origin = `http://127.0.0.1:${port}`
    const version = await fetch(`${origin}/json/version`, { signal: controller.signal, redirect: 'error' }).then(response => response.json())
    browser = await connect(version.webSocketDebuggerUrl, controller.signal)
    const expression = `(() => { if (!${JSON.stringify(input.allowedOrigins)}.includes(location.origin)) return null; try { return localStorage.getItem(${JSON.stringify(input.token.key)}); } catch { return null; } })()`
    while (true) {
      if (exited) throw failure('NATIVE_AUTH_BROWSER_CLOSED')
      const targets = await fetch(`${origin}/json/list`, { signal: controller.signal, redirect: 'error' }).then(response => response.json())
      const target = targets.find(row => { try { return row.type === 'page' && input.allowedOrigins.includes(new URL(row.url).origin) } catch { return false } })
      if (target) {
        page = await connect(target.webSocketDebuggerUrl, controller.signal)
        try {
          const result = await page.send('Runtime.evaluate', { expression, returnByValue: true })
          const token = result?.result?.value
          if (typeof token === 'string' && token.trim() && token.length <= 65536 && !/[\u0000-\u001f\u007f]/.test(token)) return { token }
        } finally { page.close(); page = undefined }
      }
      await pause(500, controller.signal)
    }
  } catch (error) {
    if (controller.signal.aborted) throw failure(signal?.aborted ? 'CANCELLED' : 'NATIVE_AUTH_BROWSER_TIMEOUT')
    if (/^NATIVE_AUTH_|^CANCELLED$/.test(error.code ?? '')) throw error
    throw failure('NATIVE_AUTH_BROWSER_FAILED')
  } finally {
    clearTimeout(timeout); signal?.removeEventListener('abort', abort); page?.close()
    try { if (browser) await Promise.race([browser.send('Browser.close'), new Promise(resolve => setTimeout(resolve, 1000))]) } catch {}
    browser?.close(); controller.abort()
    if (child && !exited) { child.kill(); await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 2000))]) }
    if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {})
  }
}

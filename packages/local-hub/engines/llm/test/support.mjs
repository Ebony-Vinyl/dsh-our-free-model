import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { localDirectFetch } from '../../../../../src/local-models.js'

export const job = () => ({ signal: new AbortController().signal, update() {}, log() {} })
export async function fakeContext() {
  const dataDir = await mkdtemp(join(tmpdir(), 'ofm-llm-'))
  const source = await readFile(fileURLToPath(new URL('./fake-server.mjs', import.meta.url)))
  const archive = join(dataDir, 'fake.zip'); await writeFile(archive, source)
  const sha256 = createHash('sha256').update(source).digest('hex'), size = source.length
  const children = new Set(), events = [], count = { spawns: 0, stops: 0, aborts: 0 }
  const ctx = {
    dataDir, clock: Date.now, events: { publish: (type, data) => events.push({ type, data }) },
    catalog: { resolveEngine: async () => ({ trusted: true, entryId: 'llama-test', version: 'b12977', backend: 'cpu', file: { name: 'fake.zip', size, sha256, url: ['https://github.com/ggml-org/llama.cpp/releases/download/b12977/fake.zip'] }, executables: [{ path: process.platform === 'win32' ? 'llama-server.exe' : 'llama-server', size, sha256 }], capabilities: {} }) },
    downloads: { ensure: async () => ({ files: [{ path: archive, size, sha256 }] }) },
    archive: { extract: async (_, dest) => { await mkdir(dest, { recursive: true }); await writeFile(join(dest, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), source); return { files: [] } } },
    network: { loopbackFetch: localDirectFetch },
    process: {
      reservePort: async () => {
        const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening')
        const port = server.address().port; let released = false
        return { port, release: async () => { if (released) return; released = true; await new Promise(resolve => server.close(resolve)) } }
      },
      spawn: async (argv, opts) => {
        count.spawns++
        const child = spawn(process.execPath, [fileURLToPath(new URL('./fake-server.mjs', import.meta.url)), ...argv.slice(1)], { cwd: opts.cwd, env: opts.env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        children.add(child)
        const done = new Promise(resolve => { child.once('exit', (c, s) => { children.delete(child); opts.onExit?.(c, s); resolve() }); child.once('error', resolve) })
        child.stdout.on('data', opts.onStdout); child.stderr.on('data', opts.onStderr)
        const stop = async () => { count.stops++; child.kill(); await done }
        opts.signal?.addEventListener('abort', () => { count.aborts++; void stop() }, { once: true })
        return { pid: child.pid, stop }
      },
    },
  }
  return { ctx, children, count, events }
}
export const fakeTuning = async (_, __, intent) => ({ refused: false, argv: ['-m', intent.modelPath, '--api-key', intent.token, '--host', '127.0.0.1', '--port', String(intent.port)], explanation: [], warnings: [], estimates: { ram: 1, vram: [] }, tier: 'tier0', resolved: {} })

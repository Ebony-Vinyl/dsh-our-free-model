import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const logDirectory = path.join(root, '.verify', 'F03-agent')
await mkdir(logDirectory, { recursive: true })
const command = ['--test', fileURLToPath(new URL('../tests/auth.test.mjs', import.meta.url))]
const startedAt = new Date().toISOString(), output = []
const child = spawn(process.execPath, command, { cwd: root, windowsHide: true, timeout: 420_000, stdio: ['ignore', 'pipe', 'pipe'] })
for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output.push(Buffer.from(bytes)); process.stdout.write(bytes) })
const result = await new Promise(resolve => {
  child.once('error', () => resolve({ rc: 1, signal: 'SPAWN_ERROR' }))
  child.once('exit', (code, signal) => resolve({ rc: code ?? 124, signal }))
})
const report = { command: ['node', ...command], timeoutMs: 420_000, startedAt, finishedAt: new Date().toISOString(), ...result }
await writeFile(path.join(logDirectory, 'auth-tests.log'), Buffer.concat([Buffer.from(JSON.stringify(report) + '\n'), ...output]))
await writeFile(path.join(logDirectory, 'auth-test-run.json'), JSON.stringify(report, null, 2) + '\n')
process.exitCode = result.rc

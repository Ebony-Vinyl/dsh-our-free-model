import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../../../../', import.meta.url)), logs = path.join(root, '.verify', 'F24-agent')
await mkdir(logs, { recursive: true })
const args = ['--test', fileURLToPath(new URL('../tests/helpers.test.mjs', import.meta.url))]
const report = { command: ['node', ...args], timeoutMs: 420_000, startedAt: new Date().toISOString() }, output = []
const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, timeout: report.timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] })
for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output.push(Buffer.from(bytes)); process.stdout.write(bytes) })
const outcome = await new Promise(resolve => { child.once('error', () => resolve({ rc: 1, signal: 'SPAWN_ERROR' })); child.once('exit', (code, signal) => resolve({ rc: code ?? 124, signal })) })
Object.assign(report, outcome, { finishedAt: new Date().toISOString() })
await writeFile(path.join(logs, 'helpers-test-run.json'), JSON.stringify(report, null, 2) + '\n')
await writeFile(path.join(logs, 'helpers-tests.log'), Buffer.concat([Buffer.from(JSON.stringify(report) + '\n'), ...output]))
process.exitCode = outcome.rc

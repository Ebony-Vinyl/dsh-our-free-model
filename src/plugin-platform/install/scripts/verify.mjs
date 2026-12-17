import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../../../../', import.meta.url)), logs = path.join(root, '.verify/F08-agent')
await mkdir(logs, { recursive: true })
const args = ['--test', '--test-reporter=tap', fileURLToPath(new URL('../tests/transactions.test.mjs', import.meta.url))]
const report = { command: [process.execPath, ...args], timeoutMs: 420_000, startedAt: new Date().toISOString() }, output = []
const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, timeout: report.timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] })
for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output.push(Buffer.from(bytes)); process.stdout.write(bytes) })
const outcome = await new Promise(resolve => { child.once('error', () => resolve({ rc: 1, signal: 'SPAWN_ERROR' })); child.once('exit', (code, signal) => resolve({ rc: code ?? 124, signal })) })
const text = Buffer.concat(output).toString('utf8'), tests = Number(/^# tests (\d+)$/m.exec(text)?.[1] ?? 0), failed = Number(/^# fail (\d+)$/m.exec(text)?.[1] ?? 0), cancelled = Number(/^# cancelled (\d+)$/m.exec(text)?.[1] ?? 0), skipped = Number(/^# skipped (\d+)$/m.exec(text)?.[1] ?? 0)
Object.assign(report, outcome, { tests, failed, cancelled, skipped, durationMs: Number(/^# duration_ms ([\d.]+)$/m.exec(text)?.[1] ?? 0), finishedAt: new Date().toISOString() })
if (!tests || failed || cancelled || skipped) report.rc = report.rc || 1
await writeFile(path.join(logs, 'transactions-test-run.json'), JSON.stringify(report, null, 2) + '\n')
await writeFile(path.join(logs, 'transactions-tests.log'), Buffer.concat([Buffer.from(JSON.stringify(report) + '\n'), ...output]))
process.exitCode = report.rc

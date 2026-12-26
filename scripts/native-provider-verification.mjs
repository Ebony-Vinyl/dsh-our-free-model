#!/usr/bin/env node
/**
 * Exact-artifact provider verification.
 *
 * Every package in the active immutable bundle is extracted to a temporary
 * tree, its bundled contract tests are run with the repository SDK, and the
 * manifest/protocol surface is recorded. This proves the packaged artifact
 * loads and its adapters satisfy their own protocol contracts. It does not
 * prove a real upstream account works: that stays `realUpstream: NOT_RUN`.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readProductionBundle, defaultProductionBundleRoot } from '../src/plugin-platform/production-bundle.mjs'
import { PRODUCTION_PACKAGE_FACTORIES } from '../src/plugin-platform/production.mjs'

const HOST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXTENSIONS = path.resolve(process.env.OFM_EXTENSIONS_ROOT || path.join(HOST, '../ofm-extensions'))
const OUT = path.resolve(process.env.OFM_VERIFY_OUT || path.join(HOST, '../.ofm-task-data/upgrade-audit-20261226'))
const moduleUrl = file => pathToFileURL(file).href

function writeTree(root, resources) {
  for (const [file, bytes] of resources) {
    const target = path.join(root, ...file.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, bytes)
  }
}

// A few artifacts were built from a workspace where their tests used the
// monorepo-relative `dsh-our-free-model/...` checkout path. The runtime files
// are self-contained; only the test sources need that path rebound to this
// checkout so the exact packaged tests can execute.
function rebindWorkspaceImports(directory) {
  const host = `${pathToFileURL(HOST).href}/`
  for (const file of fs.readdirSync(directory)) {
    const target = path.join(directory, file)
    if (!fs.statSync(target).isFile() || !file.endsWith('.mjs')) continue
    const source = fs.readFileSync(target, 'utf8')
    const next = source.replaceAll('../../../../dsh-our-free-model/', host)
    if (next !== source) fs.writeFileSync(target, next)
  }
}

function run(command, args, { cwd, timeoutMs = 180_000, env = {} } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const timer = setTimeout(() => { output += '\n[verification] package tests timed out'; child.kill('SIGKILL') }, timeoutMs)
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-80_000) })
    child.stderr.on('data', chunk => { output = (output + chunk).slice(-80_000) })
    child.once('error', error => { clearTimeout(timer); resolve({ code: -1, output: output + '\n' + error.message }) })
    child.once('exit', code => { clearTimeout(timer); resolve({ code, output }) })
  })
}

function testCounts(output) {
  const pass = /^# pass (\d+)$/m.exec(output) ?? /^ℹ pass (\d+)$/m.exec(output)
  const fail = /^# fail (\d+)$/m.exec(output) ?? /^ℹ fail (\d+)$/m.exec(output)
  return { pass: pass ? Number(pass[1]) : null, fail: fail ? Number(fail[1]) : null }
}

async function main() {
  const bundle = readProductionBundle(defaultProductionBundleRoot())
  const only = new Set((process.env.OFM_VERIFY_PACKAGES ?? '').split(',').map(row => row.trim()).filter(Boolean))
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-provider-verify-'))
  const jobs = []
  try {
    fs.cpSync(path.join(EXTENSIONS, 'sdk'), path.join(work, 'sdk'), { recursive: true })
    fs.cpSync(path.join(EXTENSIONS, 'scripts'), path.join(work, 'scripts'), { recursive: true })
    for (const row of bundle.packages) {
      if (only.size && !only.has(row.id)) continue
      const manifest = row.checked.runtime.manifest
      const providers = (manifest.contributes?.providers ?? []).map(provider => ({
        id: provider.id,
        name: provider.name,
        authMethods: (provider.authMethods ?? []).length,
        actions: (provider.actions ?? []).length,
        models: (provider.models ?? []).length,
        operations: Object.keys(provider.operations ?? {}),
      }))
      const dir = path.join(work, 'packages', row.id)
      writeTree(dir, row.checked.resources)
      if (fs.existsSync(path.join(dir, 'tests'))) rebindWorkspaceImports(path.join(dir, 'tests'))
      const tests = fs.existsSync(path.join(dir, 'tests'))
        ? fs.readdirSync(path.join(dir, 'tests')).filter(file => file.endsWith('.test.mjs')).sort()
        : []
      jobs.push({ row, manifest, providers, dir, tests })
    }
    const results = new Array(jobs.length)
    let next = 0
    const worker = async () => {
      while (next < jobs.length) {
        const index = next++
        const job = jobs[index]
        let factory = null, hostExportError = null
        try {
          const imported = await import(moduleUrl(path.join(job.dir, job.manifest.kind === 'tool' && !PRODUCTION_PACKAGE_FACTORIES[job.row.id] ? 'protocol.mjs' : 'host.mjs')))
          const name = PRODUCTION_PACKAGE_FACTORIES[job.row.id]
          if (name) factory = typeof imported[name] === 'function' ? name : null
          else factory = 'hostless'
        } catch (error) { hostExportError = error.message }
        const runResult = job.tests.length
          ? await run(process.execPath, ['--test', ...job.tests.map(file => `tests/${file}`)], { cwd: job.dir })
          : { code: 0, output: 'no bundled tests' }
        const counts = testCounts(runResult.output)
        results[index] = {
          id: job.row.id,
          version: job.row.checked.descriptor.version,
          digest: job.row.checked.descriptor.digest,
          kind: job.manifest.kind,
          providers: job.providers,
          factory,
          hostExportError,
          tests: job.tests,
          testStatus: job.tests.length ? (runResult.code === 0 ? 'PASS' : 'FAIL') : 'NO_TESTS',
          pass: counts.pass,
          fail: counts.fail,
          outputTail: runResult.code === 0 ? undefined : runResult.output.split('\n').slice(-30).join('\n'),
          realUpstream: 'NOT_RUN',
          realUpstreamReason: 'No real account credentials were used in this verification environment.',
        }
        process.stderr.write(`${results[index].testStatus.padEnd(7)} ${job.row.id}\n`)
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker))
    results.sort((a, b) => a.id.localeCompare(b.id, 'en'))
    const summary = {
      generatedAt: new Date().toISOString(),
      bundle: bundle.digest,
      packageCount: results.length,
      providerCount: results.reduce((sum, row) => sum + row.providers.length, 0),
      testPass: results.filter(row => row.testStatus === 'PASS').length,
      testFail: results.filter(row => row.testStatus === 'FAIL').length,
      noTests: results.filter(row => row.testStatus === 'NO_TESTS').map(row => row.id),
      hostLoadFail: results.filter(row => row.factory === null).map(row => ({ id: row.id, error: row.hostExportError })),
      realUpstream: 'NOT_RUN',
      packages: results,
    }
    fs.mkdirSync(OUT, { recursive: true })
    fs.writeFileSync(path.join(OUT, 'provider-verification.json'), JSON.stringify(summary, null, 2) + '\n')
    const lines = [
      '# 锁定渠道制品验证',
      '',
      `生成时间：${summary.generatedAt}`,
      `Bundle：\`${summary.bundle}\``,
      `包：${summary.packageCount}；provider 记录：${summary.providerCount}；契约测试通过：${summary.testPass}；失败：${summary.testFail}`,
      '',
      '真实上游账号登录、真实额度读取和真实模型调用未在本环境执行，均标记为 `NOT_RUN`；下表只证明锁定制品的协议契约与宿主导出可用。',
      '',
      '| 包 | 版本 | 类型 | Provider | 认证方式 | 动作 | 契约测试 | 通过/失败 |',
      '| --- | --- | --- | --- | ---: | ---: | --- | --- |',
      ...results.map(row => `| ${row.id} | ${row.version} | ${row.kind} | ${row.providers.map(provider => provider.id).join(', ') || '—'} | ${row.providers.reduce((sum, provider) => sum + provider.authMethods, 0)} | ${row.providers.reduce((sum, provider) => sum + provider.actions, 0)} | ${row.testStatus} | ${row.pass ?? '—'}/${row.fail ?? '—'} |`),
      '',
      ...(summary.noTests.length ? [`无捆绑测试的包：${summary.noTests.join(', ')}`, ''] : []),
      ...(summary.hostLoadFail.length ? [`宿主导出失败：${summary.hostLoadFail.map(row => `${row.id} (${row.error})`).join('; ')}`, ''] : []),
      '契约测试使用各包随制品分发的 `tests/*.test.mjs`，运行在临时解包目录；它们使用合成请求/响应，不代表真实供应商可用性。',
    ]
    fs.writeFileSync(path.join(OUT, 'CHANNEL_VERIFICATION.md'), lines.join('\n') + '\n')
    console.log(`verified ${results.length} packages, tests ${summary.testPass} pass / ${summary.testFail} fail, providers ${summary.providerCount}`)
    if (summary.hostLoadFail.length || summary.testFail) process.exitCode = 1
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

await main()

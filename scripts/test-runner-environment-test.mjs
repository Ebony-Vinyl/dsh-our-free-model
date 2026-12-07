import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { testEnvironment } from './test-environment.mjs'

const scriptsDir = fileURLToPath(new URL('.', import.meta.url))
const scratch = fs.mkdtempSync(path.join(scriptsDir, '.runner-environment-'))
const operatingEnvironment = {
  PATH: path.join(scratch, 'bin'),
  HOME: path.join(scratch, 'home'),
  USERPROFILE: path.join(scratch, 'profile'),
  LANG: 'en_US.UTF-8',
}
const infrastructureEnvironment = {
  OFM_PLAYWRIGHT_MODULE: path.join(scratch, 'playwright', 'index.mjs'),
  OFM_BROWSER_EXECUTABLE: path.join(scratch, 'browser'),
  OFM_ESBUILD_DIR: path.join(scratch, 'esbuild'),
  CODEX_MCP_NODE_PATH: path.join(scratch, 'node_modules'),
}
const sensitiveKeys = [
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy',
  'GITHUB_TOKEN', 'CUSTOM_TOKEN', 'CUSTOM_KEY', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'OFM_MANIFEST_KEY', 'CUSTOM_SECRET',
  'CUSTOM_PASSWORD', 'CUSTOM_CREDENTIAL', 'CUSTOM_AUTH', 'CUSTOM_COOKIE',
  'PRIVATE_CONFIGURATION', 'custom_token', 'custom_key',
]
const privateEnvironment = {
  DSH_HOME: path.join(scratch, 'private-profile'),
  OUR_FREE_MODEL_BASE: 'http://127.0.0.1:9',
  OFM_RUNNER_UNLISTED: 'private-configuration',
  NODE_OPTIONS: '--no-warnings',
}
const probeKeys = [
  ...Object.keys(operatingEnvironment), ...Object.keys(infrastructureEnvironment),
  ...sensitiveKeys, ...Object.keys(privateEnvironment), 'OUR_FREE_MODEL_FREE_TRANSPORT',
]
const probePrefix = 'runner-environment-probe:'
let checks = 0
const check = (name, run) => {
  run()
  checks += 1
  console.log(`ok  ${name}`)
}

try {
  for (const filename of ['test-all.mjs', 'test-environment.mjs']) {
    fs.copyFileSync(path.join(scriptsDir, filename), path.join(scratch, filename))
  }
  fs.mkdirSync(path.join(scratch, 'lib'))
  fs.copyFileSync(path.join(scriptsDir, 'lib/offline-preload.mjs'), path.join(scratch, 'lib/offline-preload.mjs'))
  fs.writeFileSync(path.join(scratch, 'test-runner-environment-test.mjs'), `
const visible = {}
for (const name of ${JSON.stringify(probeKeys)}) {
  if (Object.hasOwn(process.env, name)) visible[name] = process.env[name]
}
console.log(${JSON.stringify(probePrefix)} + JSON.stringify(visible))
`)
  const run = spawnSync(process.execPath, [path.join(scratch, 'test-all.mjs'), '--only', 'runner-environment'], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...testEnvironment(),
      ...operatingEnvironment,
      ...infrastructureEnvironment,
      ...Object.fromEntries(sensitiveKeys.map(name => [name, 'synthetic-sensitive-value'])),
      ...privateEnvironment,
      OUR_FREE_MODEL_FREE_TRANSPORT: 'bun',
    },
  })
  check('the registered environment suite runs through the real runner', () => {
    assert.ifError(run.error)
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
    assert.match(run.stdout, /1\/1 suites passed/)
  })
  const probeLine = run.stdout.split(/\r?\n/).find(line => line.startsWith(probePrefix))
  assert.ok(probeLine, 'the runner must execute the child environment probe')
  const visible = JSON.parse(probeLine.slice(probePrefix.length))
  check('PATH, HOME and operating system settings reach the child', () => {
    for (const [name, value] of Object.entries(operatingEnvironment)) assert.equal(visible[name], value, name)
  })
  check('explicit build and browser infrastructure paths reach the child', () => {
    for (const [name, value] of Object.entries(infrastructureEnvironment)) assert.equal(visible[name], value, name)
  })
  check('proxy and credential variables do not reach the child', () => {
    for (const name of sensitiveKeys) assert.equal(Object.hasOwn(visible, name), false, name)
  })
  check('private product configuration and injected Node options do not reach the child', () => {
    for (const name of Object.keys(privateEnvironment).filter(name => name !== 'NODE_OPTIONS')) assert.equal(Object.hasOwn(visible, name), false, name)
    const localPreload = `--import "${pathToFileURL(path.join(scratch, 'lib/offline-preload.mjs')).href}"`
    const inheritedPreload = `--import "${pathToFileURL(path.join(scriptsDir, 'lib/offline-preload.mjs')).href}"`
    assert.equal(visible.NODE_OPTIONS, [localPreload, ...(process.env.NODE_OPTIONS?.includes(inheritedPreload) ? [inheritedPreload] : [])].join(' '))
  })
  check('offline suites always use the Node transport', () => {
    assert.equal(visible.OUR_FREE_MODEL_FREE_TRANSPORT, 'node')
  })
} finally {
  const relative = path.relative(scriptsDir, path.resolve(scratch))
  assert.ok(relative.startsWith('.runner-environment-') && !relative.includes(path.sep))
  fs.rmSync(scratch, { recursive: true, force: true })
}

console.log(`\nok ${checks}/${checks} runner environment checks passed`)

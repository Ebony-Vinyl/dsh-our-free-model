/** Qoder machine identity sources: new .bin layout, umid-cache fallback, legacy file, degradation (offline, no spawn). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  findRuntimeInfoExecutable,
  resolveQoderMachineIdentityAsync,
  resolveQoderMachineIdentity,
  resetQoderMachineIdentityCache,
  runtimeInfoArgs,
  withQoderMachineHeadersAsync,
} from '../vendor/channel-pack/src/qoder-machine.ts'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-qoder-machine-'))
const envNames = ['HOME', 'USERPROFILE', 'APPDATA', 'QODER_RUNTIME_INFO', 'QODER_UMID_CACHE_PATH', 'QODER_MACHINE_TOKEN_PATH']
const savedEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]))

function setEnv(name, value) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
function homeWith(files) {
  const home = fs.mkdtempSync(path.join(scratch, 'home-'))
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(home, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, contents, { mode: 0o755 })
  }
  return home
}

try {
  // No machine lookups outside the disposable home, even when testing default paths.
  const home = homeWith({})
  for (const name of envNames) setEnv(name, undefined)
  setEnv('HOME', home)
  setEnv('USERPROFILE', home)
  setEnv('APPDATA', path.join(home, 'AppData', 'Roaming'))
  setEnv('QODER_RUNTIME_INFO', path.join(scratch, 'missing-runtime-info'))
  assert.equal(os.homedir(), home)
  assert.deepEqual(runtimeInfoArgs(), ['3', '--account-stdin'], 'runtime-info still gets environment + account-stdin')

  // Qoder CN 0.6.x puts the executable directly under .bin/ with a platform/arch/hash suffix.
  const ext = process.platform === 'win32' ? '.exe' : ''
  const base = `runtime-info-${process.platform}-${process.arch}-deadbeef`
  const current = `.qoder-cn/.bin/${base}${ext}`
  const legacy = `.qoder/.bin/umid-${process.platform}-${process.arch}-hash/runtime-info${ext}`
  for (const file of [current, legacy]) {
    const root = homeWith({ [file]: '' })
    assert.equal(findRuntimeInfoExecutable(root), path.join(root, file), file)
  }
  assert.equal(findRuntimeInfoExecutable(homeWith({})), undefined, 'missing data directory')
  assert.equal(findRuntimeInfoExecutable(homeWith({ [current + '/nested']: '' })), undefined, 'directory')
  const leftovers = homeWith({
    ['.qoder/.bin/' + base + ext + '.map']: '',
    ['.qoder/.bin/runtime-info-unknown-x64-aabbccdd' + ext]: '',
    ['.another-app/.bin/' + base + ext]: '',
    [legacy]: '',
    '.qoder/.bin/umid-000/incomplete': '',
  })
  assert.equal(findRuntimeInfoExecutable(leftovers), path.join(leftovers, legacy), 'skip unrelated files and incomplete installs')
  if (process.platform !== 'win32') {
    const root = homeWith({ [current]: '' })
    fs.chmodSync(path.join(root, current), 0o644)
    assert.equal(findRuntimeInfoExecutable(root), undefined, 'not executable')
    const other = path.join(root, 'another-app')
    fs.renameSync(path.join(root, current), other)
    fs.symlinkSync(other, path.join(root, current))
    assert.equal(findRuntimeInfoExecutable(root), undefined, 'linked file in another application')
  }

  // Real spawn is disabled for isolation; the current-session umid-cache is the first fallback.
  const umidCache = path.join(home, '.qoder-cn', 'umid-cache.json')
  fs.mkdirSync(path.dirname(umidCache))
  fs.writeFileSync(umidCache, JSON.stringify({
    version: 1, environment: 0, platform: process.platform, arch: process.arch,
    info: { machineToken: 'P1gA-current', machineType: '5eb7-current', machineCode: '0798' },
  }))
  // Exercise the default cache location without a path override.
  setEnv('QODER_MACHINE_TOKEN_PATH', path.join(scratch, 'missing-machine-token.json'))
  resetQoderMachineIdentityCache()
  assert.deepEqual(
    await resolveQoderMachineIdentityAsync(),
    { token: 'P1gA-current', type: '5eb7-current' },
    'umid-cache supplies the paired identity when runtime-info cannot be spawned',
  )
  assert.deepEqual(
    await withQoderMachineHeadersAsync({ Accept: 'application/json' }),
    { Accept: 'application/json', 'Cosy-MachineToken': 'P1gA-current', 'Cosy-MachineType': '5eb7-current' },
    'paired machine headers are added',
  )

  const appRoot = process.platform === 'win32' ? process.env.APPDATA
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : path.join(home, '.config')
  const appCache = path.join(appRoot, 'Qoder CN', 'umid-cache.json')
  fs.mkdirSync(path.dirname(appCache), { recursive: true })
  fs.renameSync(umidCache, appCache)
  resetQoderMachineIdentityCache()
  assert.deepEqual(resolveQoderMachineIdentity(), { token: 'P1gA-current', type: '5eb7-current' }, 'app data cache')
  const otherApp = path.join(appRoot, 'Another App')
  fs.renameSync(path.dirname(appCache), otherApp)
  resetQoderMachineIdentityCache()
  assert.equal(await resolveQoderMachineIdentityAsync(), undefined, 'ignore matching cache in an unrelated app')
  if (process.platform !== 'win32') {
    fs.symlinkSync(otherApp, path.dirname(appCache), 'dir')
    resetQoderMachineIdentityCache()
    assert.equal(resolveQoderMachineIdentity(), undefined, 'ignore linked application directory')
  }

  // The stale machine_token.json remains the last fallback.
  const machineToken = path.join(scratch, 'machine_token.json')
  fs.writeFileSync(machineToken, JSON.stringify({ token: 'P1gA-legacy', type: '5eb7-legacy' }))
  setEnv('QODER_UMID_CACHE_PATH', path.join(scratch, 'missing-umid-cache.json'))
  setEnv('QODER_MACHINE_TOKEN_PATH', machineToken)
  resetQoderMachineIdentityCache()
  assert.deepEqual(
    await resolveQoderMachineIdentityAsync(),
    { token: 'P1gA-legacy', type: '5eb7-legacy' },
    'legacy machine_token.json still works',
  )

  // Malformed umid-cache must not poison the fallback chain.
  const malformed = path.join(scratch, 'malformed-umid.json')
  fs.writeFileSync(malformed, JSON.stringify({ version: 1, info: { machineToken: 'only-token' } }))
  setEnv('QODER_UMID_CACHE_PATH', malformed)
  resetQoderMachineIdentityCache()
  assert.deepEqual(
    await resolveQoderMachineIdentityAsync(),
    { token: 'P1gA-legacy', type: '5eb7-legacy' },
    'unpaired/malformed umid-cache is skipped instead of sending half an identity',
  )

  const info = { machineToken: 'abc', machineType: 'def' }
  for (const body of [
    '{',
    JSON.stringify({ version: 2, info }),
    JSON.stringify({ version: 1, platform: 'other', info }),
    JSON.stringify({ version: 1, arch: 'other', info }),
    JSON.stringify({ version: 1, info: { ...info, machineToken: ' ' } }),
    JSON.stringify({ version: 1, info: { ...info, machineType: 'bad\nfield' } }),
  ]) {
    fs.writeFileSync(malformed, body)
    resetQoderMachineIdentityCache()
    assert.deepEqual(resolveQoderMachineIdentity(), { token: 'P1gA-legacy', type: '5eb7-legacy' }, 'invalid cache falls back')
  }

  // Everything missing: conservative degradation, no empty headers.
  setEnv('QODER_RUNTIME_INFO', path.join(scratch, 'missing-runtime-info'))
  setEnv('QODER_UMID_CACHE_PATH', path.join(scratch, 'missing-umid.json'))
  setEnv('QODER_MACHINE_TOKEN_PATH', path.join(scratch, 'missing-machine-token.json'))
  resetQoderMachineIdentityCache()
  assert.equal(await resolveQoderMachineIdentityAsync(), undefined)
  const headers = { Accept: 'application/json' }
  assert.deepEqual(await withQoderMachineHeadersAsync(headers), headers, 'no identity means unchanged headers')
  assert.equal(resolveQoderMachineIdentity(), undefined, 'sync resolver shares the conservative result')
  console.log('ok Qoder machine identity: new .bin layout, current umid-cache preferred over stale machine_token, legacy layouts, paired headers, conservative degradation')
} finally {
  for (const [name, value] of Object.entries(savedEnv)) setEnv(name, value)
  fs.rmSync(scratch, { recursive: true, force: true })
}

/** Qoder machine identity sources: new .bin layout, umid-cache fallback, legacy file, degradation (offline, no spawn). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { registerHooks } from 'node:module'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-qoder-machine-'))
const envNames = ['QODER_RUNTIME_INFO', 'QODER_UMID_CACHE_PATH', 'QODER_MACHINE_TOKEN_PATH']
const savedEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]))
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(new URL(url).pathname)) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: ts.transpileModule(fs.readFileSync(new URL(url).pathname, 'utf8'), {
        fileName: new URL(url).pathname, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText }
    }
    return next(url, context)
  },
})

function setEnv(name, value) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
function homeWith(files) {
  const home = fs.mkdtempSync(path.join(scratch, 'home-'))
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(home, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, contents)
  }
  return home
}

try {
  const {
    findRuntimeInfoExecutable,
    resolveQoderMachineIdentityAsync,
    resolveQoderMachineIdentity,
    resetQoderMachineIdentityCache,
    runtimeInfoArgs,
    withQoderMachineHeadersAsync,
  } = await import('../vendor/channel-pack/src/qoder-machine.ts')

  assert.deepEqual(runtimeInfoArgs(), ['3', '--account-stdin'], 'runtime-info still gets environment + account-stdin')

  // Qoder CN 0.6.x puts the executable directly under .bin/ with a platform/arch/hash suffix.
  const newHome = homeWith({ '.qoder-cn/.bin/runtime-info-linux-x64-deadbeef': '' })
  assert.equal(
    findRuntimeInfoExecutable(newHome),
    path.join(newHome, '.qoder-cn', '.bin', 'runtime-info-linux-x64-deadbeef'),
    'new .bin/runtime-info-<platform>-<arch>-<hash> layout is found',
  )
  // Legacy layout stays supported: .bin/umid-<platform>-<hash>/runtime-info(.exe).
  const legacyHome = homeWith({ '.qoder/.bin/umid-linux-x64-hash/runtime-info': '' })
  assert.equal(
    findRuntimeInfoExecutable(legacyHome),
    path.join(legacyHome, '.qoder', '.bin', 'umid-linux-x64-hash', 'runtime-info'),
    'legacy umid-<hash> directory layout is still found',
  )
  assert.equal(findRuntimeInfoExecutable(homeWith({})), undefined, 'missing data dir degrades to undefined')
  // A directory named like the executable must not be mistaken for it.
  const dirAsExe = homeWith({ '.qoder-cn/.bin/runtime-info-linux-x64-fake/nested': '' })
  assert.equal(findRuntimeInfoExecutable(dirAsExe), undefined, 'only real executable files are accepted')

  // Real spawn is disabled for isolation; the current-session umid-cache is the first fallback.
  const umidCache = path.join(scratch, 'umid-cache.json')
  fs.writeFileSync(umidCache, JSON.stringify({
    version: 1, environment: 0, platform: 'linux', arch: 'x64',
    info: { machineToken: 'P1gA-current', machineType: '5eb7-current', machineCode: '0798' },
  }))
  setEnv('QODER_RUNTIME_INFO', path.join(scratch, 'missing-runtime-info'))
  setEnv('QODER_UMID_CACHE_PATH', umidCache)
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
  hooks.deregister()
  fs.rmSync(scratch, { recursive: true, force: true })
}

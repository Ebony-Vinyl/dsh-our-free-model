import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stageDesktopService, checkedDesktopResourceDirectory, resourceDirectory } from './prepare-desktop.mjs'
import { standaloneSourceFiles } from './pack-standalone.mjs'
import { bundleDirectory, platformAssets } from './release-platform-files.mjs'

// Exercise the real shared source authority and locked native artifact consumer.
// No official Magpie download, executable, Node license fetch or installer build.
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const temporaryRoot = path.resolve(os.tmpdir())
function workspace(t) {
  const scratch = fs.mkdtempSync(path.join(temporaryRoot, 'ofm desktop optional ')), links = []
  t.after(() => {
    for (const link of links) fs.unlinkSync(link)
    const resolved = path.resolve(scratch)
    assert.equal(path.dirname(resolved), temporaryRoot)
    assert.ok(path.basename(resolved).startsWith('ofm desktop optional '))
    assert.ok(!fs.lstatSync(resolved).isSymbolicLink())
    fs.rmSync(resolved, { recursive: true, force: true })
  })
  return { scratch, links }
}
const write = (root, relative, bytes = '// fixture\n') => {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, bytes)
}
const treeFiles = (directory, prefix = '') => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const relative = prefix ? `${prefix}/${entry.name}` : entry.name
  return entry.isDirectory() ? treeFiles(path.join(directory, entry.name), relative) : [relative]
})

test('desktop stages the shared source authority, optional notices and consumable locked native bundle', t => {
  const { scratch } = workspace(t), service = path.join(scratch, 'resources', 'service')
  const sources = standaloneSourceFiles()
  stageDesktopService(service, { requireWorkspace: true }) // Legacy option must no longer require an upstream binary.
  const config = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'packages/desktop/src-tauri/tauri.conf.json')))
  assert.equal(config.bundle.resources['resources/service/'], 'service/')
  assert.equal(config.bundle.resources['resources/runtime/'], 'runtime/')
  for (const relative of sources) {
    const target = relative === 'scripts/standalone-third-party.txt' ? 'THIRD_PARTY_NOTICES.txt' : relative
    assert.deepEqual(fs.readFileSync(path.join(service, target)), fs.readFileSync(path.join(repositoryRoot, relative)), relative)
  }
  for (const relative of ['packages/standalone/web/splash.html', 'packages/desktop/service-host.mjs']) {
    assert.deepEqual(fs.readFileSync(path.join(service, relative)), fs.readFileSync(path.join(repositoryRoot, relative)))
  }
  assert.deepEqual(fs.readFileSync(path.join(scratch, 'resources/icon.svg')), fs.readFileSync(path.join(repositoryRoot, 'icon.svg')))
  assert.ok(sources.some(file => file.startsWith('packages/plugin-sdk/generated/')))
  assert.ok(sources.some(file => file.startsWith('src/plugin-platform/artifacts/consumer/')))
  assert.ok(sources.some(file => file === 'vendor/ofm-native/active.json'))
  t.diagnostic(`Desktop copied ${sources.length} shared files without maintaining a second list`)

  const staged = treeFiles(service)
  assert.ok(!staged.some(file => /^vendor\/magpie\/(?!LICENSE$|NOTICE\.md$)/.test(file) || /^src\/engine-parts\//.test(file)), 'Magpie executable, manifest and compressed payload must not be bundled')
  assert.ok(!staged.some(file => /(^|\/)(?:node_modules|\.git|settings\.json|channel-credentials\.json|service\.lock|\.env)(\/|$)/.test(file)))
  const platformEntries = ['host', 'loader', 'rpc', 'runtime'].map(name => `${bundleDirectory}/${name}.mjs`)
  for (const relative of [...platformEntries, ...platformAssets, 'vendor/magpie/LICENSE', 'vendor/magpie/NOTICE.md', 'vendor/channel-pack/qoder-auth-wasm.wasm', 'vendor/channel-pack/LICENSE', 'vendor/channel-pack/NOTICE.md', 'THIRD_PARTY_NOTICES.txt']) assert.ok(staged.includes(relative), relative)
  assert.ok(!staged.includes('src/plugin-platform/production.mjs'))

  const bundleModule = pathToFileURL(path.join(service, bundleDirectory, 'host.mjs')).href
  const { bundleDigest } = JSON.parse(fs.readFileSync(path.join(service, 'vendor/ofm-native/active.json')))
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { readProductionBundle, createOptionalWorkbench, createWorkbenchLauncher } from ${JSON.stringify(bundleModule)}
    assert.equal(typeof createOptionalWorkbench, 'function')
    assert.equal(typeof createWorkbenchLauncher, 'function')
    const bundle = readProductionBundle()
    assert.equal(bundle.digest, ${JSON.stringify(bundleDigest)})
    assert.ok(bundle.packages.length > 0)
    assert.ok(bundle.files.includes('active.json'))
    console.log(JSON.stringify({digest:bundle.digest,packages:bundle.packages.map(row=>row.id)}))
  `], { cwd: temporaryRoot, env: { ...process.env, PATH: '', NODE_PATH: '', NODE_OPTIONS: '' }, windowsHide: true, encoding: 'utf8', timeout: 20000 })
  const consumed = JSON.parse(result)
  assert.equal(consumed.digest, bundleDigest)
  assert.match(execFileSync(process.execPath, [path.join(service, 'packages/standalone/cli.mjs'), '--help'], {
    cwd: temporaryRoot, env: { ...process.env, PATH: '', NODE_PATH: '', NODE_OPTIONS: '' }, windowsHide: true, encoding: 'utf8', timeout: 20000,
  }), /--data-dir/)
  t.diagnostic(`Isolated CLI loads with an empty PATH; ${consumed.packages.length} actual locked artifacts verified`)
})

test('clean desktop fixture needs no Magpie binary and refuses redirected write or cleanup targets', async t => {
  const { scratch, links } = workspace(t)
  // Tiny authority fixture proves packaging never consults vendor/magpie even
  // when an older caller passes requireWorkspace:true and no vendor tree exists.
  const fixture = path.join(scratch, 'tiny-repository')
  write(fixture, 'scripts/prepare-desktop.mjs', fs.readFileSync(new URL('./prepare-desktop.mjs', import.meta.url)))
  write(fixture, 'scripts/pack-standalone.mjs', "export function standaloneSourceFiles(){return ['src/fixture.mjs']}\n")
  write(fixture, 'src/fixture.mjs', 'export const fixture=true\n')
  write(fixture, 'packages/desktop/service-host.mjs')
  write(fixture, 'packages/standalone/web/splash.html', '<!doctype html><title>fixture</title>')
  write(fixture, 'icon.svg', '<svg/>')
  fs.mkdirSync(path.join(fixture, 'packages/desktop/src-tauri'), { recursive: true })
  const isolated = await import(pathToFileURL(path.join(fixture, 'scripts/prepare-desktop.mjs')))
  const tinyService = path.join(scratch, 'tiny-resources/service')
  isolated.stageDesktopService(tinyService, { requireWorkspace: true })
  assert.deepEqual(await import(pathToFileURL(path.join(tinyService, 'src/fixture.mjs'))).then(module => module.fixture), true)
  assert.equal(fs.existsSync(path.join(tinyService, 'vendor/magpie')), false)

  assert.equal(checkedDesktopResourceDirectory(), resourceDirectory)
  for (const invalid of [repositoryRoot, temporaryRoot, path.join(resourceDirectory, 'child'), 'resources']) assert.throws(() => checkedDesktopResourceDirectory(invalid), /桌面资源清理/)
  const outside = path.join(scratch, 'user-sentinel'), sentinel = path.join(outside, 'keep.txt')
  fs.mkdirSync(outside); fs.writeFileSync(sentinel, 'untouched-user-data')
  fs.symlinkSync(outside, isolated.resourceDirectory, process.platform === 'win32' ? 'junction' : 'dir')
  links.push(isolated.resourceDirectory)
  assert.throws(() => isolated.checkedDesktopResourceDirectory(), /桌面资源清理不能跟随链接/)
  assert.throws(() => isolated.stageDesktopService(path.join(isolated.resourceDirectory, 'do-not-create')), /桌面服务资源不能写入重定向目录/)
  assert.equal(fs.existsSync(path.join(outside, 'do-not-create')), false)
  fs.unlinkSync(links.pop())
  const redirectedParent = path.dirname(isolated.resourceDirectory)
  fs.rmdirSync(redirectedParent)
  fs.symlinkSync(outside, redirectedParent, process.platform === 'win32' ? 'junction' : 'dir')
  links.push(redirectedParent)
  assert.throws(() => isolated.checkedDesktopResourceDirectory(), /桌面资源清理超出固定生成目录/)
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched-user-data')
})

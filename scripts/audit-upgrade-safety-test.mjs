/**
 * Regression coverage for the upgrade-safety audit findings.
 *
 * Run: node scripts/audit-upgrade-safety-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  backupPackage, installStagedFiles, restoreBackup,
} from '../src/upgrade-files.js'
import { PluginUpdater, isPackageManagerOwned, ownershipReadDecision } from '../src/updater.js'

const workspaceRoot = fileURLToPath(new URL('..', import.meta.url))
const scratch = fs.mkdtempSync(path.join(workspaceRoot, '.audit-upgrade-safety-'))
let failures = 0

function writeFiles(root, files) {
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(root, ...relativePath.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, contents)
  }
}

async function check(name, fn) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL  ${name} — ${error.message}`)
  }
}

const sourceFiles = {
  'client/src/10-copy.js': 'export const copy = true\n',
  'src/foo.test.mjs': 'export const test = true\n',
  'contracts/a.json': '{"contract":true}\n',
  'server/b.mjs': 'export const server = true\n',
  'market/listing.json': '{"market":true}\n',
  'config/app.json': '{"config":true}\n',
  'test-fixtures/fixture.json': '{"fixture":true}\n',
  'LICENSES/LICENSE': 'license text\n',
  'AGENTS.md': '# Local instructions\n',
  'PROJECT_STATE.md': '# Local state\n',
}

try {
  await check('zip/tar installs sweep only manifest-allowlisted runtime files', async () => {
    const pkg = path.join(scratch, 'archive-pkg')
    const stage = path.join(scratch, 'archive-stage')
    writeFiles(pkg, {
      'package.json': JSON.stringify({
        name: 'fixture', version: '1.0.0',
        files: ['index.js', 'client.js', 'package.json', 'obsolete-runtime.js'],
      }),
      'index.js': 'old index\n',
      'client.js': 'old client\n',
      'obsolete-runtime.js': 'old runtime\n',
      ...sourceFiles,
    })
    writeFiles(stage, {
      'package.json': JSON.stringify({
        name: 'fixture', version: '1.1.0', files: ['index.js', 'client.js', 'package.json'],
      }),
      'index.js': 'new index\n',
      'client.js': 'new client\n',
    })
    await installStagedFiles(stage, pkg, ['package.json', 'index.js', 'client.js'])
    assert.equal(fs.existsSync(path.join(pkg, 'obsolete-runtime.js')), false, 'listed old runtime file is swept')
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), 'new index\n')
    for (const [relativePath, contents] of Object.entries(sourceFiles)) {
      assert.equal(fs.readFileSync(path.join(pkg, ...relativePath.split('/')), 'utf8'), contents,
        `${relativePath} survives the archive install sweep`)
    }
  })

  await check('source checkouts without package.json#files skip install sweeps', async () => {
    const pkg = path.join(scratch, 'unlisted-pkg')
    const stage = path.join(scratch, 'unlisted-stage')
    fs.mkdirSync(path.join(pkg, '.git'), { recursive: true })
    writeFiles(pkg, {
      'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0' }),
      'index.js': 'old index\n',
      'client.js': 'old client\n',
      'obsolete-runtime.js': 'old runtime\n',
      ...sourceFiles,
    })
    writeFiles(stage, {
      'package.json': JSON.stringify({ name: 'fixture', version: '1.1.0' }),
      'index.js': 'new index\n',
      'client.js': 'new client\n',
    })
    await installStagedFiles(stage, pkg, ['package.json', 'index.js', 'client.js'])
    for (const relativePath of ['obsolete-runtime.js', ...Object.keys(sourceFiles)]) {
      assert.equal(fs.existsSync(path.join(pkg, ...relativePath.split('/'))), true,
        `${relativePath} survives when the manifest has no allowlist`)
    }
  })

  await check('legacy release installs without package.json#files still sweep obsolete runtime files', async () => {
    const pkg = path.join(scratch, 'legacy-release-pkg')
    const stage = path.join(scratch, 'legacy-release-stage')
    writeFiles(pkg, {
      'package.json': JSON.stringify({ name: 'fixture', version: '3.0.5' }),
      'index.js': 'old index\n',
      'client.js': 'old client\n',
      'src/obsolete.js': 'old runtime\n',
    })
    writeFiles(stage, {
      'package.json': JSON.stringify({ name: 'fixture', version: '3.1.0' }),
      'index.js': 'new index\n',
      'client.js': 'new client\n',
    })
    await installStagedFiles(stage, pkg, ['package.json', 'index.js', 'client.js'])
    assert.equal(fs.existsSync(path.join(pkg, 'src/obsolete.js')), false)
  })

  await check('manual restore on a source checkout without package.json#files preserves unlisted source files', async () => {
    const pkg = path.join(scratch, 'restore-pkg')
    const backup = path.join(scratch, 'restore-backup')
    fs.mkdirSync(path.join(pkg, '.git'), { recursive: true })
    writeFiles(pkg, {
      'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0' }),
      'index.js': 'old index\n',
      'client.js': 'old client\n',
      ...sourceFiles,
    })
    await backupPackage(pkg, backup)
    fs.writeFileSync(path.join(pkg, 'index.js'), 'partially replaced index\n')
    restoreBackup(backup, pkg)
    for (const [relativePath, contents] of Object.entries(sourceFiles)) {
      assert.equal(fs.readFileSync(path.join(pkg, ...relativePath.split('/')), 'utf8'), contents,
        `${relativePath} is restored from the consistent backup set`)
    }
    fs.writeFileSync(path.join(pkg, 'local-note.md'), 'not in the backup\n')
    restoreBackup(backup, pkg)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), 'old index\n', 'tracked runtime file is rolled back')
    assert.equal(fs.readFileSync(path.join(pkg, 'local-note.md'), 'utf8'), 'not in the backup\n',
      'manual restore never sweeps an unlisted user file without an allowlist')
  })

  await check('deferred cleanup merges entries written concurrently', async () => {
    const pkg = path.join(scratch, 'cleanup-pkg')
    const data = path.join(scratch, 'cleanup-data')
    const first = 'vendor/magpie/bin/first.bin'
    const second = 'vendor/magpie/bin/second.bin'
    writeFiles(pkg, {
      'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', files: ['index.js', 'client.js'] }),
      'index.js': 'index\n',
      'client.js': 'client\n',
      [first]: 'first engine\n',
      [second]: 'second engine\n',
    })
    const cleanupFile = path.join(data, 'upgrade-cleanup.json')
    fs.mkdirSync(data, { recursive: true })
    fs.writeFileSync(cleanupFile, JSON.stringify({
      pkgDir: path.resolve(pkg),
      files: [{ path: first, code: 'pending' }],
    }))
    const updater = new PluginUpdater({
      pkgDir: pkg, dataDir: data, settings: () => ({}), managed: true,
    })
    const originalRemove = fs.rmSync
    let injected = false
    try {
      fs.rmSync = (target, options) => {
        const result = originalRemove(target, options)
        if (!injected && target === path.join(pkg, ...first.split('/'))) {
          injected = true
          fs.writeFileSync(cleanupFile, JSON.stringify({
            pkgDir: path.resolve(pkg),
            files: [{ path: second, code: 'pending' }],
          }))
        }
        return result
      }
      updater.retryDeferredCleanup({ force: true })
    } finally {
      fs.rmSync = originalRemove
    }
    assert.equal(injected, true, 'concurrent receipt write was exercised')
    assert.equal(fs.existsSync(path.join(pkg, ...first.split('/'))), false, 'processed entry is removed')
    assert.equal(fs.existsSync(path.join(pkg, ...second.split('/'))), true, 'concurrent entry is not swept early')
    assert.deepEqual(
      JSON.parse(fs.readFileSync(cleanupFile, 'utf8')).files.map(file => file.path),
      [second],
      'concurrent receipt entry survives the final write',
    )
    updater.retryDeferredCleanup({ force: true })
    assert.equal(fs.existsSync(path.join(pkg, ...second.split('/'))), false)
    assert.deepEqual(JSON.parse(fs.readFileSync(cleanupFile, 'utf8')).files, [])
  })

  await check('deferred cleanup removes its unique temporary file after a failed rename', async () => {
    const pkg = path.join(scratch, 'cleanup-fail-pkg')
    const data = path.join(scratch, 'cleanup-fail-data')
    const legacyFile = 'vendor/magpie/bin/fail.bin'
    writeFiles(pkg, {
      'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', files: ['index.js', 'client.js'] }),
      'index.js': 'index\n',
      'client.js': 'client\n',
      [legacyFile]: 'engine\n',
    })
    const cleanupFile = path.join(data, 'upgrade-cleanup.json')
    fs.mkdirSync(data, { recursive: true })
    fs.writeFileSync(cleanupFile, JSON.stringify({
      pkgDir: path.resolve(pkg),
      files: [{ path: legacyFile, code: 'pending' }],
    }))
    const updater = new PluginUpdater({
      pkgDir: pkg, dataDir: data, settings: () => ({}), managed: true,
    })
    const originalRename = fs.renameSync
    try {
      fs.renameSync = (source, destination, ...args) => {
        if (destination === cleanupFile) throw Object.assign(new Error('rename refused'), { code: 'EPERM' })
        return originalRename(source, destination, ...args)
      }
      updater.retryDeferredCleanup({ force: true })
    } finally {
      fs.renameSync = originalRename
    }
    const temporaryFiles = fs.readdirSync(data).filter(name => name.startsWith('upgrade-cleanup.json.') && name.endsWith('.tmp'))
    assert.deepEqual(temporaryFiles, [], 'failed receipt writes clean up their per-process temp file')
  })

  await check('pnpm ownership fails closed when a lockfile or ownership record is unreadable', async () => {
    assert.equal(ownershipReadDecision({ exists: true, unreadable: true }, false), true)
    assert.equal(ownershipReadDecision({ exists: true, unreadable: false }, true), true)
    assert.equal(ownershipReadDecision({ exists: true, unreadable: false }, false), false)
    assert.equal(ownershipReadDecision({ exists: false, unreadable: false }, false), false)

    const profile = path.join(scratch, 'pnpm-profile')
    const pkg = path.join(profile, 'node_modules', 'dsh-our-free-model')
    writeFiles(pkg, {
      'package.json': JSON.stringify({ name: 'dsh-our-free-model', version: '1.0.0' }),
      'index.js': 'index\n',
      'client.js': 'client\n',
    })
    const lockfilePath = path.join(profile, 'pnpm-lock.yaml')
    fs.writeFileSync(lockfilePath, [
      "lockfileVersion: '9.0'", '',
      'importers:', '',
      '  .:', '    dependencies:',
      '      dsh-our-free-model:',
      '        specifier: file:../dsh-our-free-model-1.0.0.tgz',
      '        version: file:../dsh-our-free-model-1.0.0.tgz', '',
    ].join('\n'))
    const originalRead = fs.readFileSync
    try {
      fs.readFileSync = (file, ...args) => {
        if (path.resolve(String(file)) === path.resolve(lockfilePath)) {
          throw Object.assign(new Error('lockfile access denied'), { code: 'EACCES' })
        }
        return originalRead(file, ...args)
      }
      assert.equal(isPackageManagerOwned(pkg), true, 'unreadable pnpm-lock.yaml is treated as pnpm-owned')
    } finally {
      fs.readFileSync = originalRead
    }
    assert.equal(isPackageManagerOwned(pkg), true, 'readable lockfile still declares pnpm ownership')
    fs.unlinkSync(lockfilePath)
    assert.equal(isPackageManagerOwned(pkg), false, 'a genuinely absent lockfile stays self-managed')
  })
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}

if (failures === 0) console.log('audit-upgrade-safety-test: OK')
else {
  console.error(`audit-upgrade-safety-test: ${failures} failure(s)`)
  process.exit(1)
}

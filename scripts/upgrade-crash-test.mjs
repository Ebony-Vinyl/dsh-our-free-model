// Kill a real installer between filesystem operations. Every boot runs in a
// new process, without the old ESM graph or a chance to run finally handlers.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { listPackageFiles, parseManifest, PluginUpdater, signManifest } from '../src/updater.js'

const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const put = (root, rel, data) => {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}
const before = '3.0.5', after = '3.1.0'
const old = {
  'package.json': JSON.stringify({ type: 'module', version: before }),
  'index.js': "import { legacy } from './src/aggregate.js'; export const version = legacy; export function apply() { return version }",
  'src/aggregate.js': "export const legacy = '3.0.5'",
  'src/late.js': 'export const prior = true',
  'src/obsolete.js': 'export const old = true',
}
const next = Object.fromEntries(Array.from({ length: 32 }, (_, i) => {
  // Reproduce the 3.1.0 order. A second dependency leaves a mismatch at #29 too.
  if (i === 5) return ['index.js', "import { setFixtureAccessReader } from './src/aggregate.js'; export const version = setFixtureAccessReader(); export function apply() { return version }"]
  if (i === 9) return ['package.json', JSON.stringify({ type: 'module', version: after })]
  if (i === 28) return ['src/aggregate.js', "import { late } from './late.js'; export const setFixtureAccessReader = () => late && '3.1.0'"]
  if (i === 30) return ['src/late.js', 'export const late = true']
  return ['src/file-' + i + '.js', 'export const value = ' + i]
}))
const source = 'https://fixture.invalid/feed/manifest.json'
const options = root => ({
  pkgDir: path.join(root, 'pkg'), dataDir: path.join(root, 'data'), settings: () => ({}),
  manifestPublicKey: fs.readFileSync(path.join(root, 'public'), 'utf8'),
})
const boot = async root => {
  const { pkgDir } = options(root)
  const plugin = await import(pathToFileURL(path.join(pkgDir, 'index.js')))
  assert.equal(await plugin.apply(), plugin.version)
  console.log(plugin.version)
}

if (process.argv[2] === 'contend') {
  const config = options(process.argv[3])
  config[process.argv[4]] += '-other'
  for (const [rel, body] of Object.entries(old)) {
    if (process.argv[4] === 'pkgDir') put(config.pkgDir, rel, body)
  }
  const updater = new PluginUpdater({ ...config, defaultSources: [source],
    fetchImpl: async () => { throw new Error('second writer started download') } })
  await assert.rejects(updater.apply(), /upgrade is already running/)
} else if (process.argv[2] === 'install') {
  const [, , , root, when] = process.argv
  if (when === 'cold-import') next['index.js'] = "import { absent } from './src/aggregate.js'; export const version = absent"
  if (when === 'cold-apply') next['index.js'] += "; apply = () => { throw new Error('sync startup failed') }"
  if (when === 'cold-reject') next['index.js'] += "; apply = async () => { throw new Error('async startup failed') }"
  if (when === 'cold-kill') next['index.js'] += "; apply = () => process.kill(process.pid, 'SIGKILL')"
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  put(root, 'public', publicKey.export({ format: 'der', type: 'spki' }).toString('base64'))
  const manifest = parseManifest({ version: after, base: '../',
    files: Object.entries(next).map(([path, body]) => ({ path, size: Buffer.byteLength(body), sha256: sha(body) })) })
  manifest.signature = signManifest(manifest, privateKey)
  const updater = new PluginUpdater({
    ...options(root), defaultSources: [source],
    beforeInstall() {
      if (when !== 'contend') return
      for (const different of ['dataDir', 'pkgDir']) {
        const attempt = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'contend', root, different],
          { encoding: 'utf8', timeout: 10_000 })
        assert.equal(attempt.status, 0, attempt.stderr)
      }
    },
    fetchImpl: async url => {
      const name = new URL(url).pathname.slice(1)
      return name === 'feed/manifest.json' ? Response.json(manifest) : new Response(next[name])
    },
  })
  const rename = fs.renameSync
  const flushed = new Set()
  if (when === 'flush') {
    const open = fs.openSync, sync = fs.fsyncSync
    const files = new Map()
    fs.openSync = (file, ...args) => {
      const fd = open(file, ...args)
      files.set(fd, String(file))
      return fd
    }
    fs.fsyncSync = fd => {
      sync(fd)
      if (files.has(fd)) flushed.add(files.get(fd))
    }
  }
  let writes = 0
  fs.renameSync = (from, to) => {
    rename(from, to)
    if (!to.startsWith(updater.deps.pkgDir + path.sep)) return
    writes++
    if (when === 'live' && writes === 10) {
      const attempt = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'boot', root], {
        encoding: 'utf8', timeout: 10_000,
      })
      assert.notEqual(attempt.status, 0)
      assert.match(attempt.stderr, /upgrade in progress/)
      put(root, 'cut', 'live')
      process.kill(process.pid, 'SIGKILL')
    }
    const published = to === path.join(updater.deps.pkgDir, 'index.js') && fs.readFileSync(to, 'utf8') === next['index.js']
    if ((when === 'contend' && writes === 6) || writes === Number(when) || (when === 'commit' && published)
      || (when === 'rollback' && from.endsWith('package.json.ofm-old'))) {
      put(root, 'cut', String(writes))
      process.kill(process.pid, 'SIGKILL')
    }
  }
  if (when === 'flush') {
    await updater.apply({ activate: async () => ({ ok: true, version: after }) })
    const paths = [...flushed].map(file => path.relative(root, file).split(path.sep).join('/'))
    for (const pattern of [/^data\/upgrade-stage\/index.js$/, /\/\.ofm-backup.json$/, /\/upgrade-state.json\./,
      /^pkg\/index.js.ofm-new$/, /^pkg\/src\/aggregate.js.ofm-new$/, /^pkg\/\.ofm-candidate-/]) {
      assert.ok(paths.some(file => pattern.test(file)), 'missing fsync for ' + pattern)
    }
    if (process.platform !== 'win32') {
      for (const dir of ['pkg', 'pkg/src', 'data', 'data/upgrade-stage']) assert.ok(paths.includes(dir), dir)
    }
    process.exit(0)
  }
  if (when.startsWith('cold-')) {
    await updater.apply({ activate: async () => ({ restartRequired: true, restored: true, ok: false }) })
    process.exit(0)
  }
  await updater.apply({ activate: async () => {
    if (when === 'commit') return { ok: true, version: after }
    throw new Error('reload refused')
  } })
  assert.fail('installation should have been interrupted')
} else if (process.argv[2] === 'boot') {
  if (process.argv[4]?.startsWith('confirm-')) {
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      const commit = to === path.join(process.argv[3], 'pkg/index.js')
      if (commit && process.argv[4] === 'confirm-before') process.kill(process.pid, 'SIGKILL')
      rename(from, to)
      if (commit && process.argv[4] === 'confirm-after') process.kill(process.pid, 'SIGKILL')
    }
  }
  if (process.argv[4] === 'interrupt-restore') {
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (from.endsWith('package.json.ofm-old')) process.kill(process.pid, 'SIGKILL')
    }
  }
  await boot(process.argv[3])
} else {
  function run(root, mode, at) {
    return spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode, root, String(at)], {
      encoding: 'utf8', timeout: 15_000, env: { ...process.env, NODE_OPTIONS: '' },
    })
  }
  function prepare(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm crash # '))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    for (const [rel, body] of Object.entries(old)) put(path.join(root, 'pkg'), rel, body)
    return root
  }
  function interrupt(t, at) {
    const root = prepare(t)
    const cut = run(root, 'install', at)
    assert.ifError(cut.error)
    assert.ok(fs.existsSync(path.join(root, 'cut')), cut.stderr)
    assert.notEqual(cut.status, 0)
    if (process.platform !== 'win32') assert.equal(cut.signal, 'SIGKILL')
    if (typeof at === 'number') assert.equal(fs.readFileSync(path.join(root, 'cut'), 'utf8'), String(at))
    return root
  }
  function restart(root, expected) {
    const first = run(root, 'boot')
    assert.equal(first.status, 0, first.stderr.slice(0, 900))
    const config = options(root)
    assert.equal(first.stdout.trim(), expected)
    const files = expected === before ? old : next
    assert.deepEqual(listPackageFiles(config.pkgDir).sort(), Object.keys(files).sort())
    for (const [rel, body] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(config.pkgDir, rel), 'utf8'), body, rel)
    const updater = new PluginUpdater(config)
    assert.equal(updater.status().recoveryRequired, false)
    assert.equal(updater.status().phase, expected === before ? 'rolled-back' : 'complete')
    assert.equal(run(root, 'boot').stdout.trim(), expected)
  }
  test('flush staged, backup, journal, replacements and their directories', t => {
    const attempt = run(prepare(t), 'install', 'flush')
    assert.equal(attempt.status, 0, attempt.stderr)
  })
  function cold(t, mode) {
    const root = prepare(t)
    const install = run(root, 'install', mode)
    assert.equal(install.status, 0, install.stderr)
    return root
  }
  for (const mode of ['cold-import', 'cold-apply', 'cold-reject', 'cold-kill']) {
    test(mode + ' cannot strand the package on a broken generation', t => {
      const root = cold(t, mode)
      const failed = run(root, 'boot')
      assert.notEqual(failed.status, 0)
      if (mode === 'cold-kill' && process.platform !== 'win32') assert.equal(failed.signal, 'SIGKILL')
      else if (mode !== 'cold-kill') assert.match(failed.stderr, /absent|startup failed/)
      restart(root, before)
    })
  }
  for (const at of ['confirm-before', 'confirm-after']) {
    test('a kill at the atomic startup confirmation boundary: ' + at, t => {
      const root = cold(t, 'cold-good')
      const killed = run(root, 'boot', at)
      assert.notEqual(killed.status, 0)
      if (process.platform !== 'win32') assert.equal(killed.signal, 'SIGKILL')
      restart(root, at === 'confirm-before' ? before : after)
    })
  }
  for (const drift of ['manifest', 'dependency', 'entry']) {
    test('cold trial rechecks the old entry’s pinned ' + drift + ' before import', t => {
      const root = cold(t, 'cold-good')
      const { pkgDir, dataDir } = options(root)
      if (drift === 'manifest') {
        const journal = path.join(dataDir, 'upgrade-state.json')
        const state = JSON.parse(fs.readFileSync(journal))
        state.pendingManifest.signature = ''
        fs.writeFileSync(journal, JSON.stringify(state))
      } else {
        const rel = drift === 'dependency' ? 'src/late.js' : fs.readdirSync(pkgDir).find(f => f.startsWith('.ofm-candidate-'))
        put(pkgDir, rel, "throw new Error('should never be imported')")
      }
      const failed = run(root, 'boot')
      assert.match(failed.stderr, /pending manifest changed|installed hash drift/)
      restart(root, before)
    })
  }
  test('only the first successful apply publishes the signed entry', t => {
    const root = cold(t, 'cold-good')
    const config = options(root)
    assert.equal(new PluginUpdater(config).status().phase, 'awaiting-start')
    assert.notEqual(fs.readFileSync(path.join(config.pkgDir, 'index.js'), 'utf8'), next['index.js'])
    restart(root, after)
  })
  for (const at of [1, 6, 10, 29, 'commit', 'rollback']) {
    test('SIGKILL after package rename ' + at + ' boots a complete generation', t => {
      restart(interrupt(t, at), at === 'commit' ? after : before)
    })
  }
  test('a second interruption during restore leaves the recovery entry armed', t => {
    const root = interrupt(t, 29)
    const cut = run(root, 'boot', 'interrupt-restore')
    assert.ifError(cut.error)
    assert.notEqual(cut.status, 0)
    if (process.platform !== 'win32') assert.equal(cut.signal, 'SIGKILL')
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'pkg/package.json'))).version, before)
    restart(root, before)
  })
  test('two installers cannot share either root, even before the first swap', t => {
    restart(interrupt(t, 'contend'), before)
  })
  test('a live or unverifiable PID never loses its claim, including PID reuse', async t => {
    const root = interrupt(t, 6)
    const { dataDir } = options(root)
    for (const pid of [process.pid, 'unknown']) {
      const claim = path.join(dataDir, '.ofm-upgrade-lock-' + pid + '-' + crypto.randomUUID())
      fs.mkdirSync(claim)
      const blocked = run(root, 'boot')
      assert.match(blocked.stderr, /upgrade in progress/)
      fs.rmdirSync(claim)
    }
    restart(root, before)
  })
  test('a second host cannot roll back an active writer', t => {
    restart(interrupt(t, 'live'), before)
  })
  test('a partial scratch copy is cleaned, and a redirect blocks all writes until removed', t => {
    const root = interrupt(t, 10)
    const pkg = path.join(root, 'pkg')
    const entry = fs.readFileSync(path.join(pkg, 'index.js'))
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    const scratch = path.join(pkg, 'index.js.ofm-new')
    fs.symlinkSync(outside, scratch, process.platform === 'win32' ? 'junction' : 'dir')
    const blocked = run(root, 'boot')
    assert.notEqual(blocked.status, 0)
    assert.match(blocked.stderr, /unsafe package path/)
    assert.deepEqual(fs.readFileSync(path.join(pkg, 'index.js')), entry)
    assert.equal(JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'))).version, after)
    assert.deepEqual(fs.readdirSync(outside), [])
    fs.unlinkSync(scratch)
    fs.writeFileSync(scratch, 'not executable')
    restart(root, before)
    assert.equal(fs.existsSync(scratch), false)
  })
  test('a published version must still match its signed manifest before clearing the blocker', t => {
    const root = interrupt(t, 'commit')
    const config = options(root)
    const file = path.join(config.dataDir, 'upgrade-state.json')
    const state = JSON.parse(fs.readFileSync(file))
    const signature = state.pendingManifest.signature
    state.pendingManifest.signature = ''
    fs.writeFileSync(file, JSON.stringify(state))
    assert.equal(new PluginUpdater(config).status().recoveryRequired, true)
    state.pendingManifest.signature = signature
    fs.writeFileSync(file, JSON.stringify(state))
    put(config.pkgDir, 'src/file-0.js', 'drift')
    assert.equal(new PluginUpdater(config).status().recoveryRequired, true)
    put(config.pkgDir, 'src/file-0.js', next['src/file-0.js'])
    restart(root, after)
  })
  test('an unexpected file is preserved during automatic recovery', t => {
    const root = interrupt(t, 10)
    const extra = path.join(root, 'pkg/local-note.txt')
    fs.writeFileSync(extra, 'keep')
    const result = run(root, 'boot')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unexpected files/)
    assert.equal(fs.readFileSync(extra, 'utf8'), 'keep')
    fs.unlinkSync(extra)
    restart(root, before)
  })
  test('a changed rollback receipt cannot authorize modified backup bytes', t => {
    const root = interrupt(t, 10)
    const rollback = path.join(root, 'data/rollback')
    const receipt = JSON.parse(fs.readFileSync(path.join(rollback, '.ofm-backup.json')))
    const original = fs.readFileSync(path.join(root, 'pkg/index.js'))
    const receiptBytes = fs.readFileSync(path.join(rollback, '.ofm-backup.json'))
    put(rollback, 'index.js', 'throw new Error("unexpected entry")')
    const bytes = fs.readFileSync(path.join(rollback, 'index.js'))
    Object.assign(receipt.files.find(f => f.path === 'index.js'), { size: bytes.length, sha256: sha(bytes) })
    put(rollback, '.ofm-backup.json', JSON.stringify(receipt))
    const result = run(root, 'boot')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /rollback receipt/i)
    assert.deepEqual(fs.readFileSync(path.join(root, 'pkg/index.js')), original)
    put(rollback, '.ofm-backup.json', receiptBytes)
    assert.match(run(root, 'boot').stderr, /rollback hash drift/)
    put(rollback, 'index.js', old['index.js'])
    restart(root, before)
  })
  test('the recovery entry forwards exactly the exports of the shipped index.js', async () => {
    // ESM export names are static, so the temporary entry lists them by hand.
    // A name added to index.js without updating that list would be undefined
    // for the host on the one boot that recovers an interrupted install.
    const recovery = fs.readFileSync(new URL('../src/upgrade-files.js', import.meta.url), 'utf8')
    const list = recovery.match(/export const \{([^}]+)\} =\s*await recoverBeforeImport\(/)
    assert.ok(list, 'recovery entry export list not found')
    const forwarded = list[1].split(',').map(name => name.trim()).filter(Boolean).sort()
    const shipped = Object.keys(await import('../index.js')).sort()
    assert.deepEqual(forwarded, shipped)
  })
}

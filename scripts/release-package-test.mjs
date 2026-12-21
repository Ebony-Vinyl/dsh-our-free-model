import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { localHubSourceFiles, standaloneSourceFiles, repositoryRoot as root } from './pack-standalone.mjs'
import { buildReleasePlatform, checkReleasePlatform } from './release-platform-build.mjs'
import { listPackageFiles, MAX_FILES } from '../src/updater.js'
import { testEnvironment } from './test-environment.mjs'
import { bundleDirectory, consumerDirectory, platformAssets, platformBundleFiles } from './release-platform-files.mjs'
import { CANDIDATE_CAPABILITIES, openCandidateHost, prepareCandidateDirectory } from '../src/plugin-platform/candidate.mjs'
import { contentHash } from '../src/plugin-platform/loader.mjs'
import { readProductionBundle } from '../src/plugin-platform/production-bundle.mjs'
import { createNativeRuntime } from '../src/plugin-platform/runtime.mjs'
import { createOptionalWorkbench } from '../src/magpie/product.mjs'
import { workbenchHttpFailure } from '../src/magpie/errors.mjs'
import { minimalManifest } from '../packages/plugin-sdk/src/vectors.mjs'

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const disallowedPath = /(?:^|\/)(?:__tests__|tests?|fixtures?|test-fixtures|__snapshots__|snapshots?|engine-parts|readme(?:\.[^/]+)?|evidence(?:[_.-][^/]+)?)(?:\/|$)/i
const keyPath = /(?:^|\/)(?:id_(?:rsa|ed25519|ecdsa|dsa)|[^/]*(?:private[_. -]?key|signing[_. -]?key)[^/]*|[^/]+\.(?:key|p12|pfx))$/i

// The trusted prepare-release script expands exact Git paths and directory
// prefixes while excluding dot paths and node_modules. Also check that the
// working tree ships the same files, as legacy upgrades use those bytes.
function expandReleaseFiles() {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
  const visible = name => !name.startsWith('.') && name !== 'node_modules'
  // A listed directory can also hold gitignored runtime state —
  // `vendor/ofm-native/bundles/` is written by the native runtime — and that is
  // not part of the release. Ask git rather than enumerating the disk, so this
  // walk agrees with scripts/build-manifest.mjs about what ships.
  const ignored = relative => {
    try {
      execFileSync('git', ['check-ignore', '--quiet', '--', relative], { cwd: root, stdio: 'ignore' })
      return true
    } catch (error) { return error?.status === 0 }
  }
  const files = new Set()
  function add(relative) {
    const target = path.join(root, relative)
    const stat = fs.lstatSync(target)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target).filter(visible)) {
        const child = `${relative}/${name}`
        if (ignored(child)) continue
        add(child)
      }
    } else {
      assert.ok(stat.isFile(), `Expected a regular release file: ${relative}`)
      assert.ok(!files.has(relative), `Overlapping release entry: ${relative}`)
      files.add(relative)
    }
  }
  // The signer's real ceiling is MAX_FILES (512) in src/updater.js; this entry
  // count is bounded by it too, since every entry expands to at least one file.
  // The old 80 was a self-imposed cap from fitting the C08 platform into the
  // release budget, and it contradicted the 128-file check below it: 80 entries
  // expand to well over 128 files, so the pair could never both hold as the
  // tree grew. Historical readers keep their own 80 — see legacy-upgrade-test.
  assert.ok(pkg.files.length > 0 && pkg.files.length <= MAX_FILES, `Trusted signer accepts up to ${MAX_FILES} entries, found ${pkg.files.length}`)
  const fromGit = []
  for (const relative of ['package.json', ...pkg.files]) {
    assert.ok(/^[^\\:\0\r\n]+$/.test(relative) && relative === relative.trim()
      && relative.split('/').every(part => part && visible(part)), `Invalid release entry: ${relative}`)
    const matches = tracked.filter(file => file === relative || file.startsWith(`${relative}/`)
      && file.slice(relative.length + 1).split('/').every(visible))
    assert.ok(matches.length, `Release entry is missing from Git: ${relative}`)
    fromGit.push(...matches)
    add(relative)
  }
  assert.deepEqual([...files].sort(), fromGit.sort(), 'Release files differ from the Git selection')
  // Same ceiling as the signer: MAX_FILES (512). The old 128 came from the same
  // self-imposed budget as the entry cap above and is not a product constraint.
  assert.ok(files.size <= MAX_FILES, `Trusted signer accepts up to ${MAX_FILES} files, found ${files.size}`)
  return files
}

const releaseFiles = expandReleaseFiles()
// Hook scripts, the Python worker and workflow JSON are read by path. They
// would be invisible to a check that only follows the main entry's imports.
const hubRuntimeFiles = localHubSourceFiles().filter(file => !file.endsWith('.md'))
const hubEntrypoints = hubRuntimeFiles.filter(file => file.endsWith('.mjs'))

test('release file budgets and standalone runtime assets', t => {
  const standalone = new Set(standaloneSourceFiles())
  // Loaded via fs and import.meta.url, so the import graph cannot detect its absence.
  assert.ok(standalone.has('src/providers/eac-capabilities.json'), 'missing standalone embeddings capability table')
  for (const file of [...platformBundleFiles(root), ...platformAssets, `${consumerDirectory}/consumer.lock.json`]) {
    assert.ok(releaseFiles.has(file) && standalone.has(file), `Missing runtime asset: ${file}`)
  }
  assert.deepEqual([...releaseFiles].filter(file => file.startsWith('packages/local-hub/')).sort(), hubRuntimeFiles)
  assert.ok(releaseFiles.has('packages/standalone/workbench.mjs'), 'Missing Local Studio workbench runtime')
  assert.ok(releaseFiles.has('packages/standalone/library.mjs'), 'Missing Local Studio library runtime')
  assert.ok(releaseFiles.has('packages/standalone/client-terminal.mjs'), 'Missing Local Studio terminal runtime')
  assert.ok(releaseFiles.has('packages/standalone/web/assets.json'), 'Missing Local Studio static assets')
  for (const file of new Set([...releaseFiles, ...standalone])) {
    assert.ok(!disallowedPath.test(file) && !keyPath.test(file), `Development or private file in the package: ${file}`)
    const bytes = fs.readFileSync(path.join(root, file))
    assert.ok(!/(?:^|\n)[ \t]*-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(bytes.toString('latin1')), `Private key marker in ${file}`)
    if (releaseFiles.has(file)) assert.ok(bytes.length > 0 && bytes.length <= 4 * 1024 * 1024, `Invalid release file size: ${file}`)
  }
  t.diagnostic(`${pkg.files.length} release entries, ${releaseFiles.size} release files, ${standalone.size} standalone files`)
})

test('the offline npm tarball loads the plugin and contains Studio assets and the updater file set', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-plugin-npm-'))
  try {
    const windows = process.platform === 'win32'
    const npm = windows ? process.execPath : 'npm'
    const args = windows ? [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : []
    const env = testEnvironment()
    for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_MCP_NODE_PATH']) delete env[name]
    env.TEMP = scratch
    env.TMP = scratch
    const options = {
      cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 60000,
    }
    const [packed] = JSON.parse(execFileSync(npm, [...args,
      'pack', '--offline', '--ignore-scripts', '--json', '--no-update-notifier', '--pack-destination', scratch,
      '--cache', path.join(scratch, 'cache'), '--userconfig', path.join(scratch, 'user.npmrc'),
      '--globalconfig', path.join(scratch, 'global.npmrc'),
    ], options))
    // npm automatically includes the root README alongside package.json.
    const files = packed.files.map(file => file.path).filter(file => file !== 'README.md')
    assert.deepEqual(files.sort(), [...releaseFiles].sort())
    const tar = windows ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
    execFileSync(tar, ['-xf', path.join(scratch, packed.filename), '-C', scratch], options)
    const installed = path.join(scratch, 'package')
    const updaterFiles = new Set(listPackageFiles(installed))
    assert.deepEqual(files.filter(file => !updaterFiles.has(file)), [], 'npm files missing from updater backup or rollback')
    const entry = await import(pathToFileURL(path.join(installed, 'index.js')).href)
    assert.equal(entry.name, 'our-free-model')
    const web = path.join(installed, 'packages/standalone/web')
    const assets = JSON.parse(fs.readFileSync(path.join(web, 'assets.json'), 'utf8'))
    assert.ok(assets.includes('studio-app.js'), 'Rebuild the Studio frontend before packaging')
    const page = fs.readFileSync(path.join(web, 'studio.html'), 'utf8')
    assert.match(page, /src="\.\/assets\/studio-app\.js"/)
    assert.deepEqual(fs.readdirSync(web).filter(file => /\.(js|css)$/.test(file)).sort(), assets.sort())
    t.diagnostic(`${packed.entryCount} npm files, ${packed.size} archive bytes, ${packed.unpackedSize} extracted bytes, ${assets.length} web assets`)
  } finally {
    const resolved = path.resolve(scratch)
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()))
    assert.ok(path.basename(resolved).startsWith('ofm-plugin-npm-'))
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

test('esbuild output matches the committed bundle and both packages cover their import graphs', async () => {
  const result = await buildReleasePlatform()
  checkReleasePlatform(result)
  for (const name of ['index', 'sse', 'errors', 'http', 'models', 'stream']) {
    const source = `src/plugin-platform/adapters/${name}.mjs`
    assert.ok(Object.hasOwn(result.metafile.inputs, source), `Missing bundled adapter: ${source}`)
    if (name !== 'index') assert.ok(Object.values(result.metafile.outputs).some(output => output.inputs[source]?.bytesInOutput > 0), `Adapter has no shipped code: ${source}`)
  }
  const separateEntries = ['rpc', 'runtime', 'loader'].map(name => `${bundleDirectory}/${name}.mjs`)
  const assetEntries = platformAssets.filter(file => file.endsWith('.mjs'))
  const common = [...separateEntries, ...assetEntries, `${consumerDirectory}/scripts/artifact-lib/index.mjs`]
  async function assertGraph(entries, included) {
    const result = await build({ absWorkingDir: root, entryPoints: [...entries, ...common], outdir: 'dist/release-graph',
      bundle: true, splitting: true, packages: 'external', platform: 'node', format: 'esm', target: 'node22',
      metafile: true, write: false, logLevel: 'silent' })
    const missing = Object.keys(result.metafile.inputs).filter(file => !included.has(file))
    assert.deepEqual(missing, [], `Unpackaged dependencies of ${entries.join(', ')}`)
  }
  await assertGraph(['index.js', 'client.js', ...hubEntrypoints], releaseFiles)
  await assertGraph(['packages/standalone/cli.mjs'], new Set(standaloneSourceFiles()))
})

test('the minimal release matches source behavior for native workers, lazy install and Magpie errors', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm release paths '))
  try {
    const installedRoot = path.join(scratch, 'published')
    for (const relative of releaseFiles) {
      const target = path.join(installedRoot, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(root, relative), target)
    }
    const bundled = await import(pathToFileURL(path.join(installedRoot, bundleDirectory, 'host.mjs')).href)
    const entrypoint = await import(pathToFileURL(path.join(installedRoot, 'index.js')).href)
    assert.equal(entrypoint.name, 'our-free-model')
    assert.deepEqual(bundled.readProductionBundle().files, readProductionBundle().files)
    assert.equal(bundled.readProductionBundle().digest, readProductionBundle().digest)
    assert.equal(bundled.defaultExtensionsRoot(), path.join(scratch, 'ofm-extensions'))

    const plugin = path.join(scratch, 'worker-fixture')
    fs.mkdirSync(plugin)
    const contents = `export function createPlugin(ctx) {
      return { providers: { [ctx.packageId]: { async * echo(input) { yield input; yield 'worker complete' } } } }
    }`
    fs.writeFileSync(path.join(plugin, minimalManifest.main), contents)
    const input = { root: plugin, manifest: minimalManifest, files: { [minimalManifest.main]: contentHash(contents) } }
    async function probe(api, dir) {
      const native = api.createNativeRuntime({ host: { ...api.CANDIDATE_CAPABILITIES, hostVersion: pkg.version } })
      const directory = path.join(scratch, dir)
      const options = { id: 'release-test', purpose: 'mechanism-fixtures', installation: { authorize: () => false, catalog: { environment: {} } } }
      let candidate, workbench
      try {
        await native.install(input)
        const provider = minimalManifest.contributes.providers[0].id
        const stream = await native.invoke({ packageId: minimalManifest.id, kind: 'providers', id: provider, method: 'echo', input: 'fixture' })
        const messages = []
        for await (const value of stream) messages.push(value)
        await stream.completion
        assert.equal(native.stats().workersCreated, 1)
        await native.uninstall(minimalManifest.id)

        api.prepareCandidateDirectory(directory, options)
        let installation
        try {
          candidate = await api.openCandidateHost({ directory, options, extensions: { native }, hostVersion: pkg.version })
        } catch (error) {
          if (process.platform !== 'win32' || error.code !== 'INSTALL_STORAGE_FAILED') throw error
          installation = { error: error.code }
        }
        if (candidate) {
          const packages = await candidate.dispatch({ method: 'packages.status', params: {} })
          installation = { enabled: packages.enabled, verifier: packages.verifier.digest }
        }
        workbench = api.createOptionalWorkbench({ dataDir: directory })
        let failure
        await assert.rejects(workbench.dispatch('invalid'), error => {
          failure = api.workbenchHttpFailure(error)
          return error.code === 'MAGPIE_INVALID_INPUT'
        })
        return { messages, installation, failure }
      } finally {
        await workbench?.close()
        await candidate?.close()
        await native.shutdown()
      }
    }
    const source = { CANDIDATE_CAPABILITIES, createNativeRuntime, openCandidateHost, prepareCandidateDirectory, createOptionalWorkbench, workbenchHttpFailure }
    const expected = await probe(source, 'source')
    assert.deepEqual(expected.messages, ['fixture', 'worker complete'])
    if (expected.installation.error) t.diagnostic('Windows source installation returned INSTALL_STORAGE_FAILED; the bundle must report the same outcome.')
    else assert.equal(expected.installation.enabled, true)
    assert.deepEqual(expected.failure, { status: 400, error: 'MAGPIE_INVALID_INPUT' })
    assert.deepEqual(await probe(bundled, 'bundle'), expected)
  } finally {
    const resolved = path.resolve(scratch)
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()))
    assert.ok(path.basename(resolved).startsWith('ofm release paths '))
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

function runIsolatedModule(source, extraArgs = []) {
  const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }
  delete env.NODE_TEST_CONTEXT
  return spawnSync(process.execPath, [...extraArgs, '--input-type=module', '-e', source], {
    cwd: os.tmpdir(), env, encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024,
  })
}

function linkDirectory(target, link) {
  fs.symlinkSync(path.resolve(target), link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.ok(fs.lstatSync(link).isSymbolicLink())
}

test('hard-linked package-manager installs load and verify shipped native bundles (#1029)', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-hardlink-install-'))
  try {
    const store = path.join(scratch, 'pnpm-store')
    const installed = path.join(scratch, 'node_modules', 'dsh-our-free-model')
    for (const relative of releaseFiles) {
      const source = path.join(store, relative)
      const target = path.join(installed, relative)
      fs.mkdirSync(path.dirname(source), { recursive: true })
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(root, relative), source)
      fs.linkSync(source, target)
    }
    const consumerLock = path.join(installed, consumerDirectory, 'consumer.lock.json')
    const bundleActive = path.join(installed, 'vendor/ofm-native/active.json')
    assert.equal(fs.lstatSync(consumerLock).nlink, 2)
    assert.equal(fs.lstatSync(bundleActive).nlink, 2)

    const expected = readProductionBundle()
    const indexUrl = pathToFileURL(path.join(installed, 'index.js')).href
    const hostUrl = pathToFileURL(path.join(installed, bundleDirectory, 'host.mjs')).href
    const run = runIsolatedModule(`
      const entry = await import(${JSON.stringify(indexUrl)});
      const host = await import(${JSON.stringify(hostUrl)});
      const bundle = host.readProductionBundle();
      console.log(JSON.stringify({ name: entry.name, digest: bundle.digest, packages: bundle.packages.length, files: bundle.files }));
    `)
    assert.equal(run.status, 0, run.stderr + run.stdout)
    assert.deepEqual(JSON.parse(run.stdout), {
      name: 'our-free-model',
      digest: expected.digest,
      packages: expected.packages.length,
      files: expected.files,
    })
  } finally {
    const resolved = path.resolve(scratch)
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()))
    assert.ok(path.basename(resolved).startsWith('ofm-hardlink-install-'))
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

test('ancestor symlinks above install root stay usable while symlinks inside verifier or bundle roots stay refused', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ancestor-link-'))
  try {
    const realParent = path.join(scratch, 'real-parent')
    const realInstalled = path.join(realParent, 'dsh-our-free-model')
    for (const relative of releaseFiles) {
      const target = path.join(realInstalled, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(root, relative), target)
    }
    const linkedParent = path.join(scratch, 'linked-parent')
    linkDirectory(realParent, linkedParent)
    const linkedInstalled = path.join(linkedParent, 'dsh-our-free-model')

    const expected = readProductionBundle()
    const indexUrl = pathToFileURL(path.join(linkedInstalled, 'index.js')).href
    const hostUrl = pathToFileURL(path.join(linkedInstalled, bundleDirectory, 'host.mjs')).href
    const linkedBundleRoot = path.join(linkedInstalled, 'vendor/ofm-native')
    for (const extraArgs of [[], ['--preserve-symlinks', '--preserve-symlinks-main']]) {
      const run = runIsolatedModule(`
        const entry = await import(${JSON.stringify(indexUrl)});
        const host = await import(${JSON.stringify(hostUrl)});
        const byDefault = host.readProductionBundle();
        const byLinkedRoot = host.readProductionBundle(${JSON.stringify(linkedBundleRoot)});
        console.log(JSON.stringify({ name: entry.name, d1: byDefault.digest, d2: byLinkedRoot.digest, count: byLinkedRoot.packages.length }));
      `, extraArgs)
      assert.equal(run.status, 0, run.stderr + run.stdout)
      assert.deepEqual(JSON.parse(run.stdout), {
        name: 'our-free-model',
        d1: expected.digest,
        d2: expected.digest,
        count: expected.packages.length,
      })
    }

    // A symlink directly used as the bundle root itself must still be refused.
    const symlinkBundleRoot = path.join(scratch, 'linked-bundle-root')
    linkDirectory(path.join(realInstalled, 'vendor/ofm-native'), symlinkBundleRoot)
    assert.throws(() => readProductionBundle(symlinkBundleRoot), error => error.code === 'NATIVE_BUNDLE_PATH_UNSAFE')

    // A symlink inside an expanded bundle tree must still be refused.
    const expandedBundle = path.join(scratch, 'expanded-bundle')
    fs.mkdirSync(path.join(expandedBundle, 'bundles'), { recursive: true })
    fs.copyFileSync(path.join(realInstalled, 'vendor/ofm-native/active.json'), path.join(expandedBundle, 'active.json'))
    const linkedDigestDir = path.join(expandedBundle, 'bundles', expected.digest)
    linkDirectory(expected.directory, linkedDigestDir)
    assert.throws(() => readProductionBundle(expandedBundle), error => error.code === 'NATIVE_BUNDLE_PATH_UNSAFE')

    // A symlink inside the package replacing consumer/ or packages/plugin-sdk/src/ must still fail closed on import.
    for (const member of [consumerDirectory, 'packages/plugin-sdk/src']) {
      const tampered = path.join(scratch, `tampered-${member.replace(/[^a-z0-9]/gi, '-')}`)
      fs.cpSync(realInstalled, tampered, { recursive: true })
      const moved = path.join(scratch, `external-${member.replace(/[^a-z0-9]/gi, '-')}`)
      const target = path.join(tampered, member)
      fs.renameSync(target, moved)
      linkDirectory(moved, target)
      const tamperedHostUrl = pathToFileURL(path.join(tampered, bundleDirectory, 'host.mjs')).href
      const refused = runIsolatedModule(`
        try {
          await import(${JSON.stringify(tamperedHostUrl)});
          process.exitCode = 2;
        } catch (error) {
          console.log(error.code ?? '');
          if (error.code !== 'ARTIFACT_VERIFIER_SYMLINK') process.exitCode = 3;
        }
      `)
      assert.equal(refused.status, 0, refused.stderr + refused.stdout)
      assert.equal(refused.stdout.trim(), 'ARTIFACT_VERIFIER_SYMLINK')
    }
  } finally {
    const resolved = path.resolve(scratch)
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()))
    assert.ok(path.basename(resolved).startsWith('ofm-ancestor-link-'))
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

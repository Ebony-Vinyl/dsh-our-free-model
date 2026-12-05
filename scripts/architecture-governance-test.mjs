import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
const execute = promisify(execFile)
const read = (repositoryRoot, file) => fs.readFileSync(path.join(repositoryRoot, file), 'utf8')

export function checkClientHeader(repositoryRoot) {
  assert.match(read(repositoryRoot, 'client.js').split(/\r?\n/, 1)[0], /\bGENERATED\b/, 'client.js first line must contain GENERATED')
}

function checkGeneratedHeader(repositoryRoot, file, banner) {
  assert.ok(read(repositoryRoot, file).startsWith(banner), `${file} must start with its generator banner`)
}

export function checkManifestAuthority(repositoryRoot) {
  const source = ts.createSourceFile('build-manifest.mjs', read(repositoryRoot, 'scripts/build-manifest.mjs'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  assert.equal(source.parseDiagnostics.length, 0, 'build-manifest.mjs must parse')
  const imported = source.statements.some(statement => ts.isImportDeclaration(statement)
    && statement.moduleSpecifier.text === '../src/semver.js'
    && statement.importClause?.namedBindings
    && ts.isNamedImports(statement.importClause?.namedBindings)
    && statement.importClause.namedBindings.elements.some(element => (element.propertyName ?? element.name).text === 'compareVersions'))
  assert.ok(imported, 'build-manifest.mjs must import compareVersions from ../src/semver.js')
  function visit(node) {
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && ['rank', 'after'].includes(node.name?.text)) {
      assert.fail(`build-manifest.mjs must not define a private ${node.name.text} version comparator`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

export function checkDocumentedPaths(repositoryRoot, { extensionsRoot = path.resolve(repositoryRoot, '..', 'ofm-extensions') } = {}) {
  const document = read(repositoryRoot, 'docs/architecture-governance/README.md')
  const section = document.split(/^## 做什么用哪个\s*$/m)[1]?.split(/^## /m)[0]
  assert.ok(section, 'architecture README must contain the 做什么用哪个 table')
  const paths = []
  const uncheckedExternalPaths = []
  const mirrors = { 'scripts/artifact-lib/': 'src/plugin-platform/artifacts/consumer/scripts/artifact-lib/' }
  for (const row of section.split(/\r?\n/).filter(line => line.startsWith('|'))) {
    for (const cell of row.split('|')) {
      for (const match of cell.matchAll(/`([^`]+)`/g)) {
        const reference = match[1]
        if (!/^(?:(?:src|scripts|packages|vendor|docs|client)\/|client\.js$)/.test(reference)) continue
        const external = /扩展仓\s*$/.test(cell.slice(0, match.index))
        const useMirror = external && !fs.existsSync(extensionsRoot)
        const owner = external && !useMirror ? extensionsRoot : repositoryRoot
        const checkedReference = useMirror ? mirrors[reference] : reference
        assert.ok(checkedReference, `external authority path has no documented local consumer: ${reference}`)
        const target = path.resolve(owner, checkedReference)
        const relative = path.relative(owner, target)
        assert.ok(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `documented path escapes its repository: ${reference}`)
        assert.ok(fs.existsSync(target), `documented authority path does not exist: ${reference}`)
        paths.push(reference)
        if (useMirror) uncheckedExternalPaths.push(`ofm-extensions/${reference}`)
      }
    }
  }
  assert.ok(paths.includes('src/semver.js') && paths.includes('client.js') && paths.includes('scripts/artifact-lib/'), 'authority table must retain its key source paths')
  return { paths, uncheckedExternalPaths }
}

export function checkNativeTestRegistration(repositoryRoot) {
  const runner = ts.createSourceFile('test-all.mjs', read(repositoryRoot, 'scripts/test-all.mjs'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const registered = new Set()
  let foundRegistry = false
  function collect(node) {
    if (ts.isArrayLiteralExpression(node) && node.elements.length >= 3 && ts.isStringLiteralLike(node.elements[0]) && ts.isStringLiteralLike(node.elements[1])) {
      registered.add(path.resolve(repositoryRoot, 'scripts', node.elements[1].text))
    }
    ts.forEachChild(node, collect)
  }
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name?.text === 'suites') {
      foundRegistry = true
      collect(node.initializer)
    } else ts.forEachChild(node, visit)
  }
  visit(runner)
  assert.ok(foundRegistry, 'test-all.mjs must declare its suites registry')
  const directory = path.join(repositoryRoot, 'src/plugin-platform/tests')
  const files = fs.readdirSync(directory).filter(name => name.endsWith('.test.mjs'))
  assert.ok(files.length > 0, 'native platform test directory must not be empty')
  let exemptions = 0
  for (const file of files) {
    if (registered.has(path.join(directory, file))) continue
    const reason = /^\/\/ governance: not-registered (\S[^\r\n]*)$/m.exec(fs.readFileSync(path.join(directory, file), 'utf8'))
    assert.ok(reason, `${file} must be registered in scripts/test-all.mjs or declare // governance: not-registered <reason>`)
    exemptions += 1
  }
  return { total: files.length, registered: files.length - exemptions, exemptions }
}

async function checkGenerator(script, context) {
  try {
    await execute(process.execPath, [path.join(root, 'scripts', script), '--check'], {
      cwd: root, windowsHide: true, timeout: 45_000, signal: context.signal, maxBuffer: 2 * 1024 * 1024,
    })
  } catch (error) {
    throw new Error(`${script} --check failed\n${error.stdout ?? ''}${error.stderr ?? ''}`, { cause: error })
  }
}

function temporaryRepository(context) {
  const parent = fs.realpathSync(os.tmpdir())
  const directory = fs.mkdtempSync(path.join(parent, 'ofm-architecture-governance-'))
  context.after(() => {
    const relative = path.relative(parent, fs.realpathSync(directory))
    assert.ok(relative.startsWith('ofm-architecture-governance-') && !relative.includes(path.sep))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  test('architecture governance', { timeout: 60_000 }, async context => {
    await context.test('client generation banner and build are current', async child => {
      checkClientHeader(root)
      await checkGenerator('build-client.mjs', child)
    })
    await context.test('native platform generation banner and build are current', async child => {
      checkGeneratedHeader(root, 'src/plugin-platform/dist/host.mjs', '// Generated by scripts/release-platform-build.mjs')
      await checkGenerator('release-platform-build.mjs', child)
    })
    await context.test('standalone business retains its generator banner', () => {
      checkGeneratedHeader(root, 'packages/standalone/channels/business.mjs', '// 由 scripts/build-standalone-channels.mjs 生成，请勿手改。')
    })
    await context.test('standalone assets.json and generated UI are current', async child => {
      const assets = JSON.parse(read(root, 'packages/standalone/web/assets.json'))
      assert.ok(Array.isArray(assets) && assets.length > 0)
      for (const asset of assets) {
        assert.match(asset, /^[\w-]+\.(?:js|css)$/)
        assert.ok(fs.statSync(path.join(root, 'packages/standalone/web', asset)).isFile(), `missing standalone asset: ${asset}`)
      }
      await checkGenerator('build-standalone-ui.mjs', child)
    })
    await context.test('manifest version comparison uses its authority', () => checkManifestAuthority(root))
    await context.test('documented authority paths exist in their owning repositories', child => {
      const result = checkDocumentedPaths(root)
      child.diagnostic(`${result.paths.length} documented paths checked`)
      for (const reference of result.uncheckedExternalPaths) child.diagnostic(`external source not checked: ${reference}`)
    })
    await context.test('a main-only checkout checks the locked consumer for external references', child => {
      const directory = temporaryRepository(child)
      const result = checkDocumentedPaths(root, { extensionsRoot: path.join(directory, 'missing-extensions') })
      assert.deepEqual(result.uncheckedExternalPaths, ['ofm-extensions/scripts/artifact-lib/'])
      assert.throws(() => checkDocumentedPaths(root, { extensionsRoot: directory }), /documented authority path does not exist: scripts\/artifact-lib\//)
      child.diagnostic(`main-only fixture: external source not checked: ${result.uncheckedExternalPaths[0]}`)
    })
    await context.test('every native test is registered or has an explicit reason', child => {
      child.diagnostic(JSON.stringify(checkNativeTestRegistration(root)))
    })
    await context.test('deletion control: corrupt client header fails in a separate process', child => {
      const directory = temporaryRepository(child)
      fs.copyFileSync(path.join(root, 'client.js'), path.join(directory, 'client.js'))
      checkClientHeader(directory)
      fs.writeFileSync(path.join(directory, 'client.js'), read(directory, 'client.js').replace(/^[^\n]*/, '// Deliberately corrupted generated-file header.'))
      const probe = path.join(directory, 'check-header.mjs')
      fs.writeFileSync(probe, `import { checkClientHeader } from ${JSON.stringify(import.meta.url)}\ncheckClientHeader(${JSON.stringify(directory)})\n`)
      const result = spawnSync(process.execPath, [probe], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
      assert.ifError(result.error)
      assert.equal(result.signal, null)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /client\.js first line must contain GENERATED/)
      child.diagnostic('corrupted temporary client.js: exit 1; client.js first line must contain GENERATED')
    })
    await context.test('deletion control: an added unregistered test and an empty exemption fail', child => {
      const directory = temporaryRepository(child)
      fs.mkdirSync(path.join(directory, 'scripts'))
      fs.mkdirSync(path.join(directory, 'src/plugin-platform/tests'), { recursive: true })
      fs.writeFileSync(path.join(directory, 'scripts/test-all.mjs'), "const suites = [['registered', '../src/plugin-platform/tests/registered.test.mjs', []]]\n")
      fs.writeFileSync(path.join(directory, 'src/plugin-platform/tests/registered.test.mjs'), '')
      assert.deepEqual(checkNativeTestRegistration(directory), { total: 1, registered: 1, exemptions: 0 })
      const added = path.join(directory, 'src/plugin-platform/tests/forgotten.test.mjs')
      fs.writeFileSync(added, '')
      fs.appendFileSync(path.join(directory, 'scripts/test-all.mjs'), "// ['forgotten', '../src/plugin-platform/tests/forgotten.test.mjs', []]\n")
      assert.throws(() => checkNativeTestRegistration(directory), /forgotten\.test\.mjs must be registered/)
      fs.writeFileSync(added, '// governance: not-registered \n')
      assert.throws(() => checkNativeTestRegistration(directory), /forgotten\.test\.mjs must be registered/)
      fs.writeFileSync(added, '// governance: not-registered Dedicated real-host acceptance; run explicitly.\n')
      assert.deepEqual(checkNativeTestRegistration(directory), { total: 2, registered: 1, exemptions: 1 })
      child.diagnostic('unregistered test and blank exemption were both rejected')
    })
    await context.test('deletion control: missing authority import and private comparator fail', child => {
      const directory = temporaryRepository(child)
      fs.mkdirSync(path.join(directory, 'scripts'))
      const manifest = path.join(directory, 'scripts/build-manifest.mjs')
      const authority = "import { compareVersions } from '../src/semver.js'\n"
      fs.writeFileSync(manifest, authority)
      checkManifestAuthority(directory)
      fs.writeFileSync(manifest, '')
      assert.throws(() => checkManifestAuthority(directory), /must import compareVersions/)
      for (const comparator of ['function rank(version) { return version }', 'const after = (left, right) => left > right']) {
        fs.writeFileSync(manifest, authority + comparator)
        assert.throws(() => checkManifestAuthority(directory), /must not define a private (?:rank|after) version comparator/)
      }
      child.diagnostic('missing compareVersions import, rank declaration and after arrow were rejected')
    })
  })
}

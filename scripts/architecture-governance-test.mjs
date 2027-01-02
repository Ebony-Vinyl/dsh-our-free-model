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

function registeredTestSuites(repositoryRoot) {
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
  return registered
}

function checkTestRegistration(repositoryRoot, directories, label) {
  const registered = registeredTestSuites(repositoryRoot)
  let total = 0
  let exemptions = 0
  for (const relative of directories) {
    const directory = path.join(repositoryRoot, relative)
    const files = fs.readdirSync(directory).filter(name => name.endsWith('.test.mjs'))
    assert.ok(files.length > 0, `${label} test directory must not be empty: ${relative}`)
    total += files.length
    for (const file of files) {
      if (registered.has(path.join(directory, file))) continue
      const reason = /^\/\/ governance: not-registered (\S[^\r\n]*)$/m.exec(fs.readFileSync(path.join(directory, file), 'utf8'))
      assert.ok(reason, `${file} must be registered in scripts/test-all.mjs or declare // governance: not-registered <reason>`)
      exemptions += 1
    }
  }
  return { total, registered: total - exemptions, exemptions }
}

export function checkNativeTestRegistration(repositoryRoot) {
  return checkTestRegistration(repositoryRoot, ['src/plugin-platform/tests'], 'native platform')
}

const localHubTestRegistrationDirectories = Object.freeze([
  'packages/local-hub/workflows/tests',
  'packages/local-hub/memory/tests',
  'packages/local-hub/code-review/tests',
  'packages/local-hub/mcp/tests',
  'packages/local-hub/shared/tests',
  'packages/local-hub/guard/tests',
  'packages/local-hub/research/tests',
  'packages/local-hub/retrieval/tests',
  'packages/local-hub/review/tests',
  'packages/local-hub/router/tests',
  'packages/local-hub/vision',
  'packages/local-hub/structured/tests',
  'packages/local-hub/market/tests',
  'packages/local-hub/runtime/tests',
])

export function checkLocalHubTestRegistration(repositoryRoot) {
  return checkTestRegistration(repositoryRoot, localHubTestRegistrationDirectories, 'Local Hub managed')
}

const forbiddenFrontendModules = new Set(['fs', 'child_process', 'net', 'http', 'https', 'tls', 'path'])
const frontendStorageKeys = new Set([
  'ofm-lang', 'ofm-theme', 'ofm-motion',
  'ofm-workflow-plan-model', 'ofm-code-review-workspace',
  'ofm-agent-graph-view', 'ofm-agent-graph-fold', 'ofm-agent-graph-follow',
  'ofm-agent-favorites',
  'ofm-nav-collapsed',
])

function visitFrontend(repositoryRoot, inspect) {
  let files = 0
  function scan(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) scan(file)
      else if (entry.isFile() && /\.(?:ts|tsx|mjs)$/.test(entry.name)) {
        const relative = path.relative(repositoryRoot, file).split(path.sep).join('/')
        const kind = entry.name.endsWith('.tsx') ? ts.ScriptKind.TSX : entry.name.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
        const source = ts.createSourceFile(relative, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind)
        assert.equal(source.parseDiagnostics.length, 0, `${relative} must parse`)
        function visit(node) {
          inspect(node, source)
          ts.forEachChild(node, visit)
        }
        visit(source)
        files += 1
      }
    }
  }
  scan(path.join(repositoryRoot, 'packages/standalone/frontend'))
  assert.ok(files > 0, 'standalone frontend source directory must not be empty')
  return files
}

function frontendLocation(node, source) {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
  return `${source.fileName}:${line + 1}:${character + 1}`
}

export function checkFrontendRuntimeDependencies(repositoryRoot) {
  return visitFrontend(repositoryRoot, (node, source) => {
    let specifier
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) specifier = node.moduleReference.expression
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require')) specifier = node.arguments[0]
    if (!specifier || !ts.isStringLiteralLike(specifier)) return
    const module = specifier.text.replace(/^node:/, '').split('/')[0]
    assert.ok(!forbiddenFrontendModules.has(module), `${frontendLocation(node, source)} must not import Node runtime module ${specifier.text}`)
  })
}

function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
}

export function checkFrontendStorageKeys(repositoryRoot) {
  return visitFrontend(repositoryRoot, (node, source) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /(?:KEY|STORAGE)$/i.test(node.name.text)
      && node.initializer && ts.isStringLiteralLike(node.initializer) && node.initializer.text.startsWith('ofm-')) {
      assert.ok(frontendStorageKeys.has(node.initializer.text), `${frontendLocation(node.initializer, source)} localStorage preference constant ${JSON.stringify(node.initializer.text)} is not an approved UI preference; update the whitelist and architecture ADR/README for new keys`)
    }
    if (!ts.isCallExpression(node) || !['getItem', 'setItem', 'removeItem'].includes(memberName(node.expression))) return
    const storage = node.expression.expression
    const localStorage = ts.isIdentifier(storage) && storage.text === 'localStorage'
      || memberName(storage) === 'localStorage' && ts.isIdentifier(storage.expression) && ['window', 'globalThis'].includes(storage.expression.text)
    const key = node.arguments[0]
    if (!localStorage || !key || !ts.isStringLiteralLike(key)) return
    assert.ok(frontendStorageKeys.has(key.text), `${frontendLocation(node, source)} localStorage key ${JSON.stringify(key.text)} is not an approved UI preference; update the whitelist and architecture ADR/README for new keys`)
  })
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
    await context.test('standalone channels are current', async child => {
      await checkGenerator('build-standalone-channels.mjs', child)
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
    await context.test('every managed Local Hub test is registered or has an explicit reason', child => {
      child.diagnostic(JSON.stringify(checkLocalHubTestRegistration(root)))
    })
    await context.test('standalone frontend has no Node runtime dependencies', child => {
      child.diagnostic(`${checkFrontendRuntimeDependencies(root)} frontend source files checked`)
    })
    await context.test('standalone localStorage literals use only approved UI preferences', child => {
      child.diagnostic(`${checkFrontendStorageKeys(root)} frontend source files checked; allowed keys: ${[...frontendStorageKeys].join(', ')}`)
    })
    await context.test('deletion control: frontend Node imports fail while command text passes', child => {
      const directory = temporaryRepository(child)
      const frontend = path.join(directory, 'packages/standalone/frontend')
      fs.mkdirSync(frontend, { recursive: true })
      const fixture = path.join(frontend, 'boundary.tsx')
      for (const module of forbiddenFrontendModules) {
        for (const dependency of [
          `import dependency from 'node:${module}'`,
          `import 'node:${module}'`,
          `export { dependency } from 'node:${module}'`,
          `const dependency = import('node:${module}')`,
          `const dependency = require('${module}')`,
        ]) {
          fs.writeFileSync(fixture, dependency)
          assert.throws(() => checkFrontendRuntimeDependencies(directory), /boundary\.tsx:1:\d+ must not import Node runtime module/)
        }
      }
      fs.writeFileSync(fixture, "import fs from 'node:fs/promises'\n")
      assert.throws(() => checkFrontendRuntimeDependencies(directory), /must not import Node runtime module node:fs\/promises/)
      fs.writeFileSync(fixture, "const command = `node -e 'require(\"node:fs\")'`\n// import fs from 'node:fs'\nimport { useState } from 'react'\nexport const view = <div>{command}</div>\n")
      assert.equal(checkFrontendRuntimeDependencies(directory), 1)
      child.diagnostic('node:fs and all 7 forbidden runtime modules were rejected; command text, comments and browser imports passed')
    })
    await context.test('deletion control: business localStorage keys fail while UI preferences pass', child => {
      const directory = temporaryRepository(child)
      const frontend = path.join(directory, 'packages/standalone/frontend')
      fs.mkdirSync(frontend, { recursive: true })
      const fixture = path.join(frontend, 'storage.tsx')
      for (const operation of [
        "localStorage.setItem('installed-state', '{}')",
        "localStorage.getItem('installed-state')",
        "localStorage.removeItem('installed-state')",
        "window.localStorage?.setItem('installed-state', '{}')",
        "globalThis.localStorage['getItem']('installed-state')",
      ]) {
        fs.writeFileSync(fixture, operation)
        assert.throws(() => checkFrontendStorageKeys(directory), /localStorage key "installed-state" is not an approved UI preference/)
      }
      fs.writeFileSync(fixture, "const VIEW_KEY = 'ofm-unapproved-view'\nexport const view = VIEW_KEY\n")
      assert.throws(() => checkFrontendStorageKeys(directory), /localStorage preference constant "ofm-unapproved-view" is not an approved UI preference/)
      fs.writeFileSync(fixture, "const VIEW_KEY = 'ofm-agent-graph-view'\nexport const view = VIEW_KEY\n")
      assert.equal(checkFrontendStorageKeys(directory), 1)
      fs.writeFileSync(fixture, [...frontendStorageKeys].map(key => `localStorage.setItem('${key}', 'on'); window.localStorage?.getItem('${key}')`).join('\n'))
      assert.equal(checkFrontendStorageKeys(directory), 1)
      assert.equal(checkFrontendRuntimeDependencies(directory), 1)
      child.diagnostic('installed-state reads/writes/removals and an unapproved constant key were rejected; approved UI preferences passed both frontend checkers')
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
    await context.test('deletion control: duplicate dictionary keys fail on an in-memory source copy', () => {
      const original = read(root, 'scripts/client-lint.mjs')
      const fixture = original
        .replace("from './build-client.mjs'", `from ${JSON.stringify(pathToFileURL(path.join(root, 'scripts/build-client.mjs')).href)}`)
        .replace('const client = checkClientBuild()', `const client = checkClientBuild()
const fixtureCopy = client.parts.find(part => part.name === 'client/src/10-copy.js')
fixtureCopy.bytes = Buffer.from(fixtureCopy.bytes.toString('utf8').replace(/^(      (?:zh|en|ru): \\{)$/gm, "$1\\n        'tag.fast': '__duplicate__',"))
let startByte = 0
let startLine = 1
for (const part of client.parts) {
  part.startByte = startByte
  part.startLine = startLine
  startByte += part.bytes.length
  startLine += part.bytes.toString('utf8').split('\\n').length - 1
}
client.bytes = Buffer.concat(client.parts.map(part => part.bytes))`)
      assert.notEqual(fixture, original)
      const result = spawnSync(process.execPath, ['--input-type=module'], {
        input: fixture, encoding: 'utf8', windowsHide: true, timeout: 10_000,
      })
      assert.ifError(result.error)
      assert.equal(result.signal, null)
      assert.equal(result.status, 1, `${result.stdout}${result.stderr}`)
      assert.match(result.stdout, /client-lint: 3 problem\(s\)/, result.stderr)
      for (const language of ['zh', 'en', 'ru']) {
        assert.match(result.stdout, new RegExp(`client/src/10-copy\\.js:\\d+:\\d+: ${language} duplicate key 'tag\\.fast' \\(first defined at client/src/10-copy\\.js:\\d+:\\d+\\)`))
      }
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
    await context.test('deletion control: an added unregistered Local Hub test fails', child => {
      const directory = temporaryRepository(child)
      fs.mkdirSync(path.join(directory, 'scripts'))
      const suites = []
      for (const [index, relative] of localHubTestRegistrationDirectories.entries()) {
        const tests = path.join(directory, relative)
        fs.mkdirSync(tests, { recursive: true })
        const entry = `../${relative}/registered.test.mjs`
        fs.writeFileSync(path.join(tests, 'registered.test.mjs'), '')
        suites.push(`['local-hub-${index}-registered', '${entry}', []]`)
      }
      fs.writeFileSync(path.join(directory, 'scripts/test-all.mjs'), `const suites = [${suites.join(', ')}]\n`)
      assert.deepEqual(checkLocalHubTestRegistration(directory), {
        total: localHubTestRegistrationDirectories.length,
        registered: localHubTestRegistrationDirectories.length,
        exemptions: 0,
      })
      const added = path.join(directory, 'packages/local-hub/workflows/tests/forgotten.test.mjs')
      fs.writeFileSync(added, '')
      assert.throws(() => checkLocalHubTestRegistration(directory), /forgotten\.test\.mjs must be registered/)
      fs.writeFileSync(added, '// governance: not-registered Dedicated real-host acceptance; run explicitly.\n')
      assert.deepEqual(checkLocalHubTestRegistration(directory), {
        total: localHubTestRegistrationDirectories.length + 1,
        registered: localHubTestRegistrationDirectories.length,
        exemptions: 1,
      })
      child.diagnostic('unregistered Local Hub tests fail and explicit exemptions are counted')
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

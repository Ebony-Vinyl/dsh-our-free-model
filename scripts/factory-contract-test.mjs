import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { builtinCatalog } from '../src/plugin-platform/builtin-catalog.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const hostlessReasons = new Map([
  ['middleware-powercontext', 'Hook-only package uses context.services and the dedicated powerContextHost adapter instead of PACKAGE_FACTORIES.'],
])
const legacySourceIds = new Set([
  'ai-studio', 'amd-cloud', 'anthropic-compatible', 'context-compression',
  'context-folding', 'deepai-code', 'deepseek-web', 'history-recall', 'kilo-free',
  'model-filter', 'muse-web', 'openai-compatible', 'output-cleaner',
  'param-override', 'system-prompt', 'web-search',
])
const legacyReason = 'Retained schema-1 source belongs to the legacy plugin protocol, outside the API3 production factory table.'
const sorted = values => [...values].sort()
const difference = (left, right) => sorted([...left].filter(id => !right.has(id)))
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))

function declaration(source, name) {
  const matches = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(entry => ts.isIdentifier(entry.name) && entry.name.text === name)
  assert.equal(matches.length, 1, `expected one top-level ${name} declaration`)
  return matches[0].initializer
}

function frozenLiteral(initializer, predicate, label) {
  assert.ok(initializer && ts.isCallExpression(initializer)
    && ts.isPropertyAccessExpression(initializer.expression)
    && ts.isIdentifier(initializer.expression.expression)
    && initializer.expression.expression.text === 'Object'
    && initializer.expression.name.text === 'freeze'
    && initializer.arguments.length === 1 && predicate(initializer.arguments[0]),
  `${label} must be an Object.freeze literal`)
  return initializer.arguments[0]
}

export function readFactoryDeclarations(text) {
  const source = ts.createSourceFile('production.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  assert.equal(source.parseDiagnostics.length, 0, 'production.mjs must parse')
  const factories = frozenLiteral(declaration(source, 'PACKAGE_FACTORIES'), ts.isObjectLiteralExpression, 'PACKAGE_FACTORIES')
  const factoryIds = factories.properties.map(property => {
    assert.ok(ts.isPropertyAssignment(property), 'PACKAGE_FACTORIES must contain only explicit property assignments')
    const key = ts.isComputedPropertyName(property.name) ? property.name.expression : property.name
    assert.ok(ts.isIdentifier(key) || ts.isStringLiteralLike(key), 'factory keys must be static identifiers or strings')
    assert.ok(!ts.isComputedPropertyName(property.name) || ts.isStringLiteralLike(key), 'computed factory keys must be literal strings')
    assert.match(key.text, /^[a-z][a-z0-9-]{1,47}$/, 'factory key must be a package ID')
    assert.ok(ts.isStringLiteralLike(property.initializer) && property.initializer.text.length > 0, `factory ${key.text} must name an export`)
    return key.text
  })
  const hostless = frozenLiteral(declaration(source, 'PRODUCTION_HOSTLESS_PACKAGES'), ts.isArrayLiteralExpression, 'PRODUCTION_HOSTLESS_PACKAGES')
  const hostlessIds = hostless.elements.map(element => {
    assert.ok(ts.isStringLiteralLike(element), 'hostless IDs must be literal strings')
    return element.text
  })
  return { factoryIds, hostlessIds }
}

export function checkFactoryContract({ productionSource, profile, builtinIds = null, externalPackages = null }) {
  const critical = [], inventory = []
  let declarations
  try { declarations = readFactoryDeclarations(productionSource) }
  catch (error) { return { critical: [{ code: 'FACTORY_SOURCE_INVALID', detail: error.message }], inventory } }
  const { factoryIds, hostlessIds } = declarations
  const factories = new Set(factoryIds), hostless = new Set(hostlessIds)
  const duplicates = sorted(factories).filter(id => factoryIds.filter(key => key === id).length > 1)
  for (const id of duplicates) critical.push({ code: 'DUPLICATE_FACTORY_KEY', id })
  if (!factories.size) critical.push({ code: 'EMPTY_FACTORY_TABLE' })
  if (hostless.size !== hostlessIds.length) critical.push({ code: 'DUPLICATE_HOSTLESS_ID' })
  for (const id of hostless) {
    if (!hostlessReasons.has(id)) critical.push({ code: 'HOSTLESS_REASON_MISSING', id })
    else inventory.push({ code: 'HOSTLESS_EXCEPTION', id, reason: hostlessReasons.get(id) })
    if (factories.has(id)) critical.push({ code: 'HOSTLESS_FACTORY_OVERLAP', id })
  }
  const profileIds = profile?.packages
  if (profile?.schemaVersion !== 1 || !Array.isArray(profileIds) || !profileIds.length
    || profileIds.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,47}$/.test(id))
    || new Set(profileIds).size !== profileIds.length) {
    critical.push({ code: 'INVALID_PRODUCTION_PROFILE' })
    return { critical, inventory }
  }
  const selected = new Set(profileIds)
  for (const id of difference(selected, factories)) critical.push({ code: 'PROFILE_FACTORY_MISSING', id })
  inventory.push({ code: 'FACTORY_PROFILE_DIFFERENCE', factoryEntries: factoryIds.length, factoryCount: factories.size,
    profileCount: selected.size, factoryOnlyCount: difference(factories, selected).length,
    factoryOnly: difference(factories, selected), profileOnly: difference(selected, factories) })
  if (builtinIds !== null) {
    const builtin = new Set(builtinIds)
    const allowed = new Set([...factories, ...hostless].filter(id => factories.has(id) || hostlessReasons.has(id)))
    for (const id of difference(builtin, allowed)) critical.push({ code: 'BUILTIN_FACTORY_MISSING', id })
    inventory.push({ code: 'BUILTIN_PROFILE_DIFFERENCE', builtinCount: builtin.size,
      builtinOnly: difference(builtin, selected), profileOnly: difference(selected, builtin) })
  }
  if (externalPackages !== null) {
    const sourceIds = new Set(), legacy = []
    for (const { directory, manifest, error } of externalPackages) {
      if (error) { critical.push({ code: 'SOURCE_MANIFEST_UNREADABLE', id: directory, detail: error }); continue }
      if (manifest?.id !== directory) critical.push({ code: 'SOURCE_ID_MISMATCH', directory, id: manifest?.id })
      if (sourceIds.has(manifest?.id)) critical.push({ code: 'DUPLICATE_SOURCE_ID', id: manifest?.id })
      sourceIds.add(manifest?.id)
      if (factories.has(directory) || hostless.has(directory) && hostlessReasons.has(directory)) continue
      if (manifest?.schemaVersion === 1 && legacySourceIds.has(directory)) legacy.push(directory)
      else critical.push({ code: 'SOURCE_FACTORY_MISSING', id: directory, schemaVersion: manifest?.schemaVersion })
    }
    for (const id of difference(factories, sourceIds)) critical.push({ code: 'FACTORY_SOURCE_MISSING', id })
    inventory.push({ code: 'EXTERNAL_SOURCE_INVENTORY', packageCount: externalPackages.length,
      legacyCount: legacy.length, legacyIds: sorted(legacy), reason: legacyReason })
  }
  return { critical, inventory }
}

function temporaryDirectory(context) {
  const parent = fs.realpathSync(os.tmpdir())
  const directory = fs.mkdtempSync(path.join(parent, 'ofm-factory-contract-'))
  context.after(() => {
    const relative = path.relative(parent, fs.realpathSync(directory))
    assert.ok(relative.startsWith('ofm-factory-contract-') && !relative.includes(path.sep) && !path.isAbsolute(relative))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function readExternalPackages(extensionsRoot) {
  if (!fs.existsSync(extensionsRoot)) return null
  return fs.readdirSync(path.join(extensionsRoot, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).sort((left, right) => left.name.localeCompare(right.name, 'en'))
    .map(entry => {
      try { return { directory: entry.name, manifest: readJson(path.join(extensionsRoot, 'packages', entry.name, 'ofm-plugin.json')) } }
      catch (error) { return { directory: entry.name, error: error.message } }
    })
}

function requireNoCritical(result) {
  assert.equal(result.critical.length, 0, `factory contract critical violations: ${JSON.stringify(result.critical)}`)
}

function fixtureInputs(directory) {
  return {
    productionSource: fs.readFileSync(path.join(directory, 'production.mjs'), 'utf8'),
    profile: readJson(path.join(directory, 'profile.json')),
    builtinIds: ['alpha'],
  }
}

function fixtureFactory(entries) {
  return `const PACKAGE_FACTORIES = Object.freeze({${entries}})\nexport const PRODUCTION_HOSTLESS_PACKAGES = Object.freeze([])\n`
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  test('production factory contract', async context => {
    await context.test('built-ins stage and reopen under a Unicode path without recursive cpSync', child => {
      const directory = path.join(temporaryDirectory(child), '桌面 更新')
      // The Windows Node 22.23.5 shipped with 3.1.0 can terminate the process
      // inside cpSync before a JS exception can be caught.
      child.mock.method(fs, 'cpSync', () => assert.fail('recursive cpSync in built-in staging'))
      const copy = child.mock.method(fs, 'copyFileSync')
      copy.mock.mockImplementationOnce(() => { throw new Error('interrupted copy') }, 1)
      assert.throws(() => builtinCatalog({ directory }), /interrupted copy/)
      assert.deepEqual(fs.readdirSync(path.join(directory, 'artifacts')), [])
      copy.mock.restore()
      const first = builtinCatalog({ directory })
      assert.ok(first.initialRequests.length > 0)
      const reopened = builtinCatalog({ directory })
      assert.deepEqual(reopened.initialRequests, first.initialRequests)
      assert.deepEqual(reopened.catalog.sources[0], first.catalog.sources[0])
    })
    await context.test('incomplete or damaged built-in caches are rebuilt from the pinned bundle', child => {
      const directory = temporaryDirectory(child)
      const first = builtinCatalog({ directory })
      const mirror = first.catalog.sources[0].mirrors[0]
      const base = fileURLToPath(mirror.artifactBaseUrl)
      const index = fileURLToPath(mirror.indexUrl)
      const original = readJson(index).packages
      const { id, version } = first.initialRequests[0]
      fs.renameSync(path.join(base, id), path.join(directory, 'missing'))
      builtinCatalog({ directory })
      assert.deepEqual(readJson(index).packages.map(row => row.id), original.map(row => row.id))
      assert.deepEqual(fs.readdirSync(path.join(directory, 'artifacts')).filter(name => name.endsWith('.previous')), [],
        'rebuilt built-in cache removes its superseded copy')

      const file = path.join(base, id, version, 'artifact.json')
      const expected = fs.readFileSync(file)
      fs.writeFileSync(file, 'broken')
      const originalRename = fs.renameSync
      let renames = 0
      const rename = child.mock.method(fs, 'renameSync', (from, to) => {
        renames += 1
        if (renames === 2) throw new Error('swap failed')
        return originalRename(from, to)
      })
      assert.throws(() => builtinCatalog({ directory }), /swap failed/)
      assert.equal(renames, 3, 'the failed exchange restores the previous tree')
      assert.equal(fs.readFileSync(file, 'utf8'), 'broken', 'failed swap restored the previous tree')
      rename.mock.restore()
      builtinCatalog({ directory })
      assert.deepEqual(fs.readFileSync(file), expected)
      assert.deepEqual(readJson(index).packages, original)
      const oldIndex = fs.readFileSync(index)
      child.mock.method(fs, 'renameSync', () => { throw new Error('index busy') })
      assert.throws(() => builtinCatalog({ directory }), /index busy/)
      assert.deepEqual(fs.readFileSync(index), oldIndex)
      assert.ok(!fs.readdirSync(directory).some(name => name.endsWith('.tmp')))
    })
    await context.test('real factory, profile, builtin catalog and optional external source agree', child => {
      const directory = temporaryDirectory(child), inventory = []
      let builtinIds = null, catalog
      try {
        catalog = builtinCatalog({ bundleRoot: path.join(root, 'vendor/ofm-native'), directory })
      } catch (error) {
        inventory.push({ code: 'BUILTIN_BUNDLE_NOT_CHECKED', detail: error.code ?? error.message })
      }
      if (catalog) {
        builtinIds = catalog.initialRequests.map(row => row.id)
        assert.deepEqual(sorted(builtinIds), sorted(catalog.packages.map(row => row.id)))
      }
      const extensionsRoot = path.resolve(root, '..', 'ofm-extensions')
      const externalPackages = readExternalPackages(extensionsRoot)
      if (externalPackages === null) inventory.push({ code: 'EXTERNAL_SOURCE_NOT_CHECKED', detail: 'external source not checked', path: extensionsRoot })
      const result = checkFactoryContract({
        productionSource: fs.readFileSync(path.join(root, 'src/plugin-platform/production.mjs'), 'utf8'),
        profile: readJson(path.join(root, 'config/production-candidate-profile.json')),
        builtinIds, externalPackages,
      })
      result.inventory.push(...inventory)
      child.diagnostic(`critical: ${result.critical.length}; inventory: ${result.inventory.length} report groups`)
      for (const row of result.critical) child.diagnostic(`critical: ${JSON.stringify(row)}`)
      for (const row of result.inventory) child.diagnostic(`inventory: ${JSON.stringify(row)}`)
      requireNoCritical(result)
    })
    await context.test('deletion control: removing a selected factory is rejected', child => {
      const directory = temporaryDirectory(child)
      const sourceFile = path.join(directory, 'production.mjs')
      fs.writeFileSync(sourceFile, fixtureFactory("alpha: 'createAlpha', beta: 'createBeta'"))
      fs.writeFileSync(path.join(directory, 'profile.json'), JSON.stringify({ schemaVersion: 1, packages: ['alpha', 'beta'] }))
      requireNoCritical(checkFactoryContract(fixtureInputs(directory)))
      fs.writeFileSync(sourceFile, fixtureFactory("alpha: 'createAlpha'"))
      const result = checkFactoryContract(fixtureInputs(directory))
      assert.deepEqual(result.critical, [{ code: 'PROFILE_FACTORY_MISSING', id: 'beta' }])
      assert.throws(() => requireNoCritical(result), /PROFILE_FACTORY_MISSING.*beta/)
      child.diagnostic('temporary profile beta without a factory: checker rejected with PROFILE_FACTORY_MISSING')
    })
    await context.test('deletion control: duplicate factory keys are rejected before object evaluation', child => {
      const directory = temporaryDirectory(child)
      const sourceFile = path.join(directory, 'production.mjs')
      fs.writeFileSync(path.join(directory, 'profile.json'), JSON.stringify({ schemaVersion: 1, packages: ['alpha'] }))
      fs.writeFileSync(sourceFile, fixtureFactory("alpha: 'createAlpha'"))
      requireNoCritical(checkFactoryContract(fixtureInputs(directory)))
      for (const duplicate of ["'alpha'", "['alpha']"]) {
        fs.writeFileSync(sourceFile, fixtureFactory(`alpha: 'createAlpha', ${duplicate}: 'createReplacement'`))
        const result = checkFactoryContract(fixtureInputs(directory))
        assert.deepEqual(result.critical, [{ code: 'DUPLICATE_FACTORY_KEY', id: 'alpha' }])
        assert.throws(() => requireNoCritical(result), /DUPLICATE_FACTORY_KEY.*alpha/)
      }
      child.diagnostic('temporary duplicate alpha (quoted and computed literals): checker rejected with DUPLICATE_FACTORY_KEY')
    })
    await context.test('builtin and source gaps fail; documented hostless and legacy exceptions pass', () => {
      const input = { productionSource: fixtureFactory("alpha: 'createAlpha'"), profile: { schemaVersion: 1, packages: ['alpha'] } }
      assert.throws(() => requireNoCritical(checkFactoryContract({ ...input, builtinIds: ['unknown'] })), /BUILTIN_FACTORY_MISSING/)
      const hostlessSource = input.productionSource.replace('Object.freeze([])', "Object.freeze(['middleware-powercontext'])")
      requireNoCritical(checkFactoryContract({ ...input, productionSource: hostlessSource, builtinIds: ['middleware-powercontext'] }))
      const source = (directory, schemaVersion = 3, id = directory) => ({ directory, manifest: { id, schemaVersion } })
      const known = [source('alpha'), source('ai-studio', 1)]
      requireNoCritical(checkFactoryContract({ ...input, externalPackages: known }))
      assert.throws(() => requireNoCritical(checkFactoryContract({ ...input, externalPackages: [...known, source('unregistered')] })), /SOURCE_FACTORY_MISSING/)
      assert.throws(() => requireNoCritical(checkFactoryContract({ ...input, externalPackages: [source('alpha'), source('ai-studio')] })), /SOURCE_FACTORY_MISSING/)
      assert.throws(() => requireNoCritical(checkFactoryContract({ ...input, externalPackages: [source('alpha', 3, 'other')] })), /SOURCE_ID_MISMATCH/)
      assert.throws(() => requireNoCritical(checkFactoryContract({ ...input, externalPackages: [] })), /FACTORY_SOURCE_MISSING/)
    })
    await context.test('main-only checkout reports unavailable external source without skipping main data', child => {
      const directory = temporaryDirectory(child)
      assert.equal(readExternalPackages(path.join(directory, 'missing-extensions')), null)
      const result = checkFactoryContract({ productionSource: fixtureFactory("alpha: 'createAlpha'"),
        profile: { schemaVersion: 1, packages: ['missing'] }, externalPackages: null })
      assert.throws(() => requireNoCritical(result), /PROFILE_FACTORY_MISSING/)
      child.diagnostic('external source not checked: main-only fixture still rejects a profile/factory gap')
    })
  })
}

// Native filesystem boundaries for the F06 artifact authority.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HOST = fileURLToPath(new URL('../../', import.meta.url))
const EXT = path.resolve(HOST, '../ofm-extensions')
const { safeAbsolute, contained, readRegular, readJson, resourcePath, preparePackage, verifyArtifact, jsonBytes } = await import(pathToFileURL(path.join(EXT, 'scripts/artifact-lib/index.mjs')).href)

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-artifact-paths-')))
  t.after(() => {
    const real = fs.realpathSync(root)
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()))
    assert.match(path.basename(real), /^ofm-artifact-paths-/)
    fs.rmSync(real, { recursive: true, force: true })
  })
  return root
}
function owned(root, file) {
  const absolute = path.resolve(file), relative = path.relative(root, absolute)
  assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  return absolute
}
function move(root, source, destination) { fs.renameSync(owned(root, source), owned(root, destination)) }
function write(file, bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes) }
function json(file, value) { write(file, JSON.stringify(value) + '\n') }
function linkDirectory(target, link) {
  fs.symlinkSync(path.resolve(target), link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.ok(fs.lstatSync(link).isSymbolicLink())
}
function refusesLink(operation, link) { assert.throws(operation, { message: `SYMLINK_REFUSED:${path.resolve(link)}` }) }
function refusesAll(root, relative, link) {
  const file = path.join(root, ...relative.split('/'))
  for (const operation of [() => safeAbsolute(file), () => contained(root, relative), () => readRegular(file), () => readJson(file)]) refusesLink(operation, link)
}
function packageFixture(root) {
  const source = path.join(root, 'fixture-paths')
  const files = {
    'main.mjs': 'throw new Error("PACKAGE_CODE_MUST_NEVER_EXECUTE");\n',
    'data/catalog.json': '{"fixture":true}\n',
    LICENSE: 'MIT fixture only\n',
  }
  for (const [file, bytes] of Object.entries(files)) write(path.join(source, file), bytes)
  json(path.join(source, 'ofm-plugin.json'), {
    schemaVersion: 3, providerApi: 3, id: 'fixture-paths', version: '1.0.0', kind: 'tool', name: 'Path fixture',
    description: 'Filesystem contract fixture', author: 'OFM', license: 'MIT', main: 'main.mjs',
    files: ['main.mjs', 'data/catalog.json'], permissions: { network: [], secrets: [], storage: false },
    contributes: { tools: [{ id: 'echo', name: 'Echo', description: 'Fixture', inputSchema: {}, permissions: [], accountRequired: false, idempotent: true }] },
  })
  json(path.join(source, 'ofm-build.json'), {
    schemaVersion: 1, files: ['ofm-build.json', 'ofm-plugin.json', ...Object.keys(files)], licenseFiles: ['LICENSE'], noticeFiles: [],
  })
  return source
}
function artifactFixture(root, prepared) {
  write(path.join(root, 'artifact.json'), jsonBytes(prepared.descriptor))
  for (const [file, bytes] of prepared.resources) write(path.join(root, 'files', file), bytes)
  return root
}

test('regular paths and missing descendants retain their public behavior', t => {
  const root = workspace(t), file = path.join(root, 'data/value.json'), missing = path.join(root, 'missing/child.json')
  write(file, '\uFEFF{"value":7}\n')
  assert.equal(safeAbsolute(file), file)
  assert.equal(contained(root, 'data/value.json'), file)
  assert.equal(readRegular(file).toString(), '\uFEFF{"value":7}\n')
  assert.deepEqual(readJson(file), { value: 7 })
  assert.equal(safeAbsolute(missing), missing)
  assert.equal(contained(root, 'missing/child.json'), missing)
  assert.throws(() => readRegular(missing), { code: 'ENOENT' })
})

test('containment rejects traversal, absolute paths, ambiguous separators and Windows device names', t => {
  const root = workspace(t)
  for (const relative of ['', '.', '..', '../outside', 'a/../outside', 'a/./b', '/absolute', 'C:/drive', 'a\\b', 'a//b', 'a/', 'stream:secret', 'CON', 'nul.txt', 'data/COM1.log', 'trailing.']) {
    for (const operation of [() => resourcePath(relative), () => contained(root, relative)]) assert.throws(operation, /UNSAFE_(?:WINDOWS_)?RESOURCE_PATH/)
  }
})

test('a junction used as the public root is refused', t => {
  const space = workspace(t), target = path.join(space, 'real-root'), root = path.join(space, 'linked-root')
  json(path.join(target, 'data/value.json'), { outside: true })
  linkDirectory(target, root)
  refusesLink(() => safeAbsolute(root), root)
  refusesAll(root, 'data/value.json', root)
})

test('a junction above the public root is refused', t => {
  const space = workspace(t), target = path.join(space, 'real-ancestor'), link = path.join(space, 'linked-ancestor')
  json(path.join(target, 'nested-root/value.json'), { outside: true })
  linkDirectory(target, link)
  refusesAll(path.join(link, 'nested-root'), 'value.json', link)
})

test('a final target junction is refused before regular-file or JSON processing', t => {
  const space = workspace(t), root = path.join(space, 'root'), target = path.join(space, 'target'), link = path.join(root, 'member')
  fs.mkdirSync(root)
  json(path.join(target, 'value.json'), { outside: true })
  linkDirectory(target, link)
  refusesAll(root, 'member', link)
  refusesAll(root, 'member/value.json', link)
})

test('a dangling junction and its nonexistent descendants are refused', t => {
  const space = workspace(t), root = path.join(space, 'root'), target = path.join(space, 'removed-target'), link = path.join(root, 'dangling')
  fs.mkdirSync(root)
  fs.mkdirSync(target)
  linkDirectory(target, link)
  fs.rmSync(owned(space, target), { recursive: true })
  assert.equal(fs.existsSync(link), false)
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  refusesAll(root, 'dangling', link)
  refusesAll(root, 'dangling/missing.json', link)
})

test('paths are checked again after a previously regular ancestor becomes a junction', t => {
  const space = workspace(t), root = path.join(space, 'root'), directory = path.join(root, 'data'), target = path.join(space, 'moved-data')
  json(path.join(directory, 'value.json'), { original: true })
  assert.equal(contained(root, 'data/value.json'), safeAbsolute(path.join(directory, 'value.json')))
  assert.deepEqual(readJson(path.join(directory, 'value.json')), { original: true })
  move(space, directory, target)
  linkDirectory(target, directory)
  refusesAll(root, 'data/value.json', directory)
})

test('non-missing ancestor metadata errors propagate through every public reader', t => {
  const root = workspace(t), blocked = path.join(root, 'blocked'), file = path.join(blocked, 'value.json')
  json(file, { fixture: true })
  // Inject metadata failures because portable fixtures cannot grant or revoke
  // Windows ancestor permissions. The link tests above use the real filesystem.
  for (const code of ['EACCES', 'EIO']) {
    const failure = Object.assign(new Error(`fixture ancestor failure: ${code}`), { code }), lstat = fs.lstatSync
    const mocked = t.mock.method(fs, 'lstatSync', function (candidate, options) {
      if (path.resolve(candidate) === blocked) throw failure
      return lstat.call(fs, candidate, options)
    })
    try {
      for (const operation of [() => safeAbsolute(file), () => contained(root, 'blocked/value.json'), () => readRegular(file), () => readJson(file)]) assert.throws(operation, error => error === failure)
    } finally { mocked.mock.restore() }
  }
})

test('package preparation refuses links in both metadata reads and nested resources', async t => {
  const space = workspace(t), source = packageFixture(path.join(space, 'original'))
  assert.equal(preparePackage(source).descriptor.id, 'fixture-paths')
  for (const member of ['ofm-build.json', 'ofm-plugin.json', 'data']) await t.test(member, () => {
    const root = path.join(space, member.replaceAll('.', '-'), 'fixture-paths'), target = path.join(space, `target-${member}`)
    fs.cpSync(source, root, { recursive: true })
    const link = path.join(root, member)
    if (member === 'data') move(space, link, target)
    else { fs.unlinkSync(link); fs.mkdirSync(target) }
    linkDirectory(target, link)
    refusesLink(() => preparePackage(root), link)
  })
})

test('artifact verification refuses linked roots, ancestors, descriptors and resource directories', async t => {
  const space = workspace(t), prepared = preparePackage(packageFixture(path.join(space, 'packages')))
  const store = path.join(space, 'store'), artifact = artifactFixture(path.join(store, 'fixture-paths/1.0.0'), prepared)
  assert.deepEqual(verifyArtifact(artifact).descriptor, prepared.descriptor)
  await t.test('root', () => {
    const link = path.join(space, 'linked-artifact')
    linkDirectory(artifact, link)
    refusesLink(() => verifyArtifact(link), link)
  })
  await t.test('ancestor', () => {
    const link = path.join(space, 'linked-store')
    linkDirectory(store, link)
    refusesLink(() => verifyArtifact(path.join(link, 'fixture-paths/1.0.0')), link)
  })
  for (const member of ['artifact.json', 'files/data']) await t.test(member, () => {
    const root = path.join(space, member === 'artifact.json' ? 'descriptor-case' : 'resource-case'), target = path.join(space, member === 'artifact.json' ? 'descriptor-target' : 'resource-target')
    fs.cpSync(artifact, root, { recursive: true })
    const link = path.join(root, member)
    if (member === 'files/data') move(space, link, target)
    else { fs.unlinkSync(link); fs.mkdirSync(target) }
    linkDirectory(target, link)
    refusesLink(() => verifyArtifact(root), link)
  })
})

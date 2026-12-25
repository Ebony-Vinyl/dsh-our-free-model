// Verifies the OFM-owned verifier's same-source shipping boundary, not a provider.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { syncArtifactVerifier } from '../sync-artifact-verifier.mjs'
import { artifactVerifierBinding, verifyArtifact as shippedVerify } from '../../src/plugin-platform/artifacts/index.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url)), extensionsRoot = path.resolve(root, '../ofm-extensions')
const { buildPackage, verifyArtifact } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/artifact-lib/index.mjs')).href)
const consumer = path.join(root, 'src/plugin-platform/artifacts/consumer')
const lock = JSON.parse(fs.readFileSync(path.join(consumer, 'consumer.lock.json')))
function workspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-artifact-consumer-'))
  t.after(() => { const absolute = fs.realpathSync(directory); assert.equal(path.dirname(absolute), fs.realpathSync(os.tmpdir())); assert.match(path.basename(absolute), /^ofm-artifact-consumer-/); fs.rmSync(absolute, { recursive: true, force: true }) })
  return directory
}
function copy(source, destination) { fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.copyFileSync(source, destination) }
function owned(directory, file) {
  const absolute = path.resolve(file), relative = path.relative(directory, absolute)
  assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  return absolute
}
function remove(directory, file) { fs.rmSync(owned(directory, file), { recursive: true, force: true }) }
function move(directory, source, destination) { fs.renameSync(owned(directory, source), owned(directory, destination)) }
function snapshot(directory, prefix = '') {
  return fs.readdirSync(directory).sort().flatMap(name => {
    const file = path.join(directory, name), relative = prefix + name, stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) return [{ path: relative, kind: 'link', target: fs.readlinkSync(file) }]
    if (stat.isDirectory()) return [{ path: relative, kind: 'directory' }, ...snapshot(file, relative + '/')]
    return [{ path: relative, kind: 'file', bytes: fs.readFileSync(file), mtimeMs: stat.mtimeMs, nlink: stat.nlink }]
  })
}
function unchangedSnapshot(actual, expected, message) {
  const structure = rows => rows.map(({ bytes, mtimeMs, nlink, ...row }) => row)
  assert.deepEqual(structure(actual), structure(expected), message)
  for (let index = 0; index < expected.length; index++) {
    if (expected[index].kind !== 'file') continue
    const detail = `${message}: ${expected[index].path}`
    assert.ok(actual[index].bytes.equals(expected[index].bytes), detail)
    assert.equal(actual[index].mtimeMs, expected[index].mtimeMs, detail)
    assert.equal(actual[index].nlink, expected[index].nlink, detail)
  }
}
function syncFixture(t) {
  const directory = workspace(t), source = path.join(directory, 'authority'), destination = path.join(directory, 'output')
  fs.cpSync(consumer, source, { recursive: true })
  fs.cpSync(consumer, destination, { recursive: true })
  fs.writeFileSync(path.join(destination, 'scripts/artifact-lib/dependency-archive.mjs'), 'ORIGINAL_OUTPUT_MUST_SURVIVE\n')
  remove(directory, path.join(destination, 'scripts/artifact-lib/index.mjs'))
  return { directory, source, destination }
}
function linkDirectory(target, link) {
  fs.symlinkSync(path.resolve(target), link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.ok(fs.lstatSync(link).isSymbolicLink())
}
function refusesWithoutWriting(space, message) {
  const before = snapshot(space.directory), outcomes = []
  for (const check of [true, false]) {
    let failure
    try { syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination, check }) } catch (error) { failure = error }
    outcomes.push({ check, failure, after: snapshot(space.directory) })
  }
  for (const { check, after } of outcomes) unchangedSnapshot(after, before, `check=${check} changed the fixture`)
  for (const { check, failure } of outcomes) {
    assert.ok(failure, `check=${check} accepted an unsafe output`)
    assert.equal(failure.message, message, `check=${check}`)
  }
}
function isolate(directory) {
  const isolated = path.join(directory, 'host'), prefix = 'src/plugin-platform/artifacts/'
  for (const file of ['consumer.lock.json', ...lock.files.map(row => row.path)]) copy(path.join(consumer, file), path.join(isolated, prefix, 'consumer', file))
  copy(path.join(root, prefix, 'index.mjs'), path.join(isolated, prefix, 'index.mjs'))
  const sdk = JSON.parse(fs.readFileSync(path.join(consumer, 'sdk/sdk.lock.json')))
  for (const file of sdk.files) copy(path.join(root, 'packages/plugin-sdk', file.path.slice('artifact/'.length)), path.join(isolated, 'packages/plugin-sdk', file.path.slice('artifact/'.length)))
  fs.writeFileSync(path.join(isolated, 'package.json'), '{"type":"module"}\n')
  return { isolated, wrapper: pathToFileURL(path.join(isolated, prefix, 'index.mjs')).href }
}
function child(source) {
  const environment = { ...process.env, PATH: '', NODE_PATH: '', NODE_OPTIONS: '' }; delete environment.NODE_TEST_CONTEXT
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: os.tmpdir(), env: environment, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 })
}
test('the product verifier consists of exactly the extension authority bytes and matching authoritative SDK', () => {
  const result = syncArtifactVerifier({ extensionsRoot, check: true })
  assert.equal(result.digest, artifactVerifierBinding().digest)
  for (const row of lock.files) assert.deepEqual(fs.readFileSync(path.join(consumer, row.path)), fs.readFileSync(path.join(extensionsRoot, row.path)))
  assert.equal(result.sdkArtifactDigest, JSON.parse(fs.readFileSync(new URL('../../src/plugin-platform/artifacts/consumer/sdk/sdk.lock.json', import.meta.url))).artifactDigest)
})
test('an isolated product verifies an actual F06 artifact without a sibling checkout or executing its code', t => {
  const directory = workspace(t), sourceDirectory = path.join(directory, 'fixture-consumer')
  fs.mkdirSync(sourceDirectory)
  const files = { 'main.mjs': 'throw new Error("MUST_NEVER_EXECUTE_DURING_VERIFICATION")', LICENSE: 'MIT fixture only\n' }
  const manifest = { schemaVersion: 3, providerApi: 3, id: 'fixture-consumer', version: '1.0.0', kind: 'tool', name: 'Consumer fixture', description: 'Mechanism fixture', author: 'OFM', license: 'MIT', main: 'main.mjs', files: ['main.mjs'], permissions: { network: [], secrets: [], storage: false }, contributes: { tools: [{ id: 'echo', name: 'Echo', description: 'Fixture', inputSchema: {}, permissions: [], accountRequired: false, idempotent: true }] } }
  for (const [file, bytes] of Object.entries(files)) fs.writeFileSync(path.join(sourceDirectory, file), bytes)
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files: ['main.mjs', 'LICENSE', 'ofm-plugin.json', 'ofm-build.json'], licenseFiles: ['LICENSE'], noticeFiles: [] }))
  const built = buildPackage({ sourceDirectory, artifactsRoot: path.join(directory, 'artifacts') })
  assert.deepEqual(shippedVerify(built.path).descriptor, verifyArtifact(built.path).descriptor)
  const { wrapper } = isolate(directory)
  const checked = child(`const api=await import(${JSON.stringify(wrapper)});const result=api.verifyArtifact(${JSON.stringify(built.path)},{expectedDigest:${JSON.stringify(built.digest)}});console.log(JSON.stringify({id:result.descriptor.id,digest:result.descriptor.digest}))`)
  assert.equal(checked.status, 0, checked.stderr)
  assert.deepEqual(JSON.parse(checked.stdout), { id: 'fixture-consumer', digest: built.digest })
  fs.appendFileSync(path.join(built.path, 'files/main.mjs'), '\n// changed bytes')
  assert.throws(() => shippedVerify(built.path), /RESOURCE_DIGEST_MISMATCH/)
})
test('modified verifier code, unlocked members and SDK authority drift fail before importing consumer code', t => {
  for (const kind of ['code', 'extra', 'sdk']) {
    const directory = workspace(t), { isolated, wrapper } = isolate(directory)
    if (kind === 'code') fs.appendFileSync(path.join(isolated, 'src/plugin-platform/artifacts/consumer/scripts/artifact-lib/index.mjs'), '\nthrow new Error("UNVERIFIED_CODE_EXECUTED")\n')
    if (kind === 'extra') fs.writeFileSync(path.join(isolated, 'src/plugin-platform/artifacts/consumer/unlocked.mjs'), 'unlocked')
    if (kind === 'sdk') fs.appendFileSync(path.join(isolated, 'packages/plugin-sdk/src/policy.mjs'), '\n// drift\n')
    const checked = child(`try{await import(${JSON.stringify(wrapper)});process.exitCode=2}catch(error){console.log(error.code);if(!/^ARTIFACT_VERIFIER_(?:BYTES_MISMATCH|UNLOCKED_FILE|SDK_AUTHORITY_DRIFT)$/.test(error.code??''))process.exitCode=3}`)
    assert.equal(checked.status, 0, checked.stderr + checked.stdout)
    assert.ok(!checked.stdout.includes('UNVERIFIED_CODE_EXECUTED'))
  }
})

test('synchronizer check reports missing output without creating directories', t => {
  const space = syncFixture(t)
  space.destination = path.join(space.directory, 'new/missing/consumer')
  const before = snapshot(space.directory)
  assert.throws(() => syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination, check: true }), { message: 'VERIFIER_CONSUMER_MISSING' })
  unchangedSnapshot(snapshot(space.directory), before, 'missing output check changed the fixture')
})

test('synchronizer writes and checks a fresh tree and repairs drift without changing its source', t => {
  const space = syncFixture(t), before = snapshot(space.source)
  space.destination = path.join(space.directory, 'new/missing/consumer')
  const synced = syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination })
  assert.equal(synced.status, 'SYNCED')
  assert.equal(synced.files, lock.files.length + 1)
  for (const file of ['consumer.lock.json', ...lock.files.map(row => row.path)]) assert.deepEqual(fs.readFileSync(path.join(space.destination, file)), fs.readFileSync(path.join(consumer, file)))
  assert.equal(syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination, check: true }).digest, synced.digest)
  fs.writeFileSync(path.join(space.destination, 'sdk/index.mjs'), 'stale safe bytes\n')
  const drifted = snapshot(space.directory)
  assert.throws(() => syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination, check: true }), { message: 'VERIFIER_CONSUMER_DRIFT:sdk/index.mjs' })
  unchangedSnapshot(snapshot(space.directory), drifted, 'drift check changed the fixture')
  remove(space.directory, path.join(space.destination, 'sdk/artifact/generated'))
  const missing = snapshot(space.directory)
  assert.throws(() => syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination, check: true }), { message: 'VERIFIER_CONSUMER_MISSING' })
  unchangedSnapshot(snapshot(space.directory), missing, 'missing member check changed the fixture')
  syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination })
  assert.equal(syncArtifactVerifier({ extensionsRoot: space.source, destination: space.destination, check: true }).status, 'CHECKED')
  unchangedSnapshot(snapshot(space.source), before, 'safe synchronization changed its source')
})

for (const relative of ['', 'sdk/artifact', 'sdk/artifact/generated', 'consumer.lock.json']) {
  test(`synchronizer preflights an output ${relative || 'root'} junction before checking or writing any member`, t => {
    const space = syncFixture(t), target = path.join(space.directory, 'outside'), link = path.join(space.destination, relative)
    move(space.directory, link, target)
    if (relative === '') remove(space.directory, path.join(target, 'scripts/artifact-lib/dependency-archive.mjs'))
    linkDirectory(target, link)
    refusesWithoutWriting(space, 'VERIFIER_SYMLINK_REFUSED')
  })
}

test('synchronizer preflights a junction above a missing output root', t => {
  const space = syncFixture(t), outside = path.join(space.directory, 'outside'), link = path.join(space.directory, 'linked-parent')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'sentinel'), 'outside bytes must survive\n')
  linkDirectory(outside, link)
  space.destination = path.join(link, 'missing/consumer')
  refusesWithoutWriting(space, 'VERIFIER_SYMLINK_REFUSED')
})

for (const relative of ['', 'sdk', 'sdk/artifact', 'sdk/artifact/generated', 'sdk/index.mjs', 'consumer.lock.json']) {
  test(`synchronizer preflights the wrong type at ${relative || 'the output root'} before any member changes`, t => {
    const space = syncFixture(t), target = path.join(space.destination, relative)
    remove(space.directory, target)
    if (relative.endsWith('.mjs') || relative.endsWith('.json')) fs.mkdirSync(target)
    else fs.writeFileSync(target, 'not a directory\n')
    refusesWithoutWriting(space, relative.endsWith('.mjs') || relative.endsWith('.json') ? 'VERIFIER_FILE_UNSAFE' : 'VERIFIER_DIRECTORY_UNSAFE')
  })
}

test('synchronizer rejects a non-directory ancestor of a missing output root', t => {
  const space = syncFixture(t), ancestor = path.join(space.directory, 'not-a-directory')
  fs.writeFileSync(ancestor, 'preserved parent bytes\n')
  space.destination = path.join(ancestor, 'missing/consumer')
  refusesWithoutWriting(space, 'VERIFIER_DIRECTORY_UNSAFE')
})

for (const relative of ['unlocked.mjs', 'sdk/artifact/generated/unlocked.json', 'unknown/nested/unlocked.mjs']) {
  test(`synchronizer refuses the unlocked member ${relative} without deleting or rewriting files`, t => {
    const space = syncFixture(t), target = path.join(space.destination, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, 'unknown bytes must survive\n')
    refusesWithoutWriting(space, 'VERIFIER_UNLOCKED_EXISTING_FILE')
  })
}

test('synchronizer refuses an unlocked junction without traversing it', t => {
  const space = syncFixture(t), outside = path.join(space.directory, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'sentinel'), 'outside bytes must survive\n')
  linkDirectory(outside, path.join(space.destination, 'unknown'))
  refusesWithoutWriting(space, 'VERIFIER_SYMLINK_REFUSED')
})

for (const kind of ['hardlink', 'oversize']) {
  test(`synchronizer preflights a later ${kind} output with the existing plain-file safety limits`, t => {
    const space = syncFixture(t), target = path.join(space.destination, 'sdk/index.mjs')
    if (kind === 'hardlink') fs.linkSync(target, path.join(space.directory, 'outside.mjs'))
    else fs.writeFileSync(target, Buffer.alloc(4 * 1024 * 1024 + 1))
    refusesWithoutWriting(space, 'VERIFIER_FILE_UNSAFE')
  })
}

for (const dangling of [false, true]) {
  test(`synchronizer preflights a ${dangling ? 'dangling' : 'regular'} output file symlink`, t => {
    const space = syncFixture(t), target = path.join(space.destination, 'sdk/index.mjs'), outside = path.join(space.directory, 'outside.mjs')
    if (!dangling) fs.writeFileSync(outside, 'outside bytes must survive\n')
    remove(space.directory, target)
    try { fs.symlinkSync(outside, target, 'file') } catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip('Windows file symlinks need additional privileges; directory junctions are tested separately')
      throw error
    }
    refusesWithoutWriting(space, 'VERIFIER_SYMLINK_REFUSED')
  })
}

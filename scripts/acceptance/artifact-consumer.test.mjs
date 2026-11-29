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

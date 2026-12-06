import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkClientBuild } from '../scripts/build-client.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const project = path.join(root, 'packages/standalone')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
/* The re-sign runner installs nothing on purpose ("the suites are plain Node
   scripts"), and vite is a standalone-frontend devDependency. The chunk
   snapshot cannot run there, but the fragment build can — and that is the part
   a re-sign actually has to trust. Skipping loudly beats failing the gate on a
   missing bundler. */
let build
try { build = (await import(pathToFileURL(require.resolve('vite', { paths: [project] })).href)).build }
catch (error) {
  const withoutBundler = checkClientBuild()
  assert.equal(hash(withoutBundler.bytes), hash(checkClientBuild().bytes), 'client.js must be the fragment build and nothing else')
  console.log(`client.js is the fragment build (${hash(withoutBundler.bytes)})`)
  console.log(`standalone chunks skipped: ${String(error?.code ?? error)} — vite is not installed in this runner`)
  process.exit(0)
}
const normalize = (id, directory) => id.replaceAll('\\', '/').replaceAll(directory.replaceAll('\\', '/'), '<root>')
const firstDifference = (left, right) => {
  let offset = 0
  while (offset < left.length && offset < right.length && left[offset] === right[offset]) offset += 1
  return offset
}
const client = checkClientBuild()
const clientHash = hash(client.bytes)
const argumentsList = process.argv.slice(2)
const configLoader = argumentsList.includes('--bundle') ? 'bundle' : 'native'
const comparison = argumentsList.find(argument => argument !== '--bundle')

async function snapshot(directory) {
  const inputs = new Map()
  let temporary
  let configFile = path.join(directory, 'packages/standalone/vite.config.mjs')
  if (configLoader === 'bundle') {
    temporary = fs.mkdtempSync(path.join(root, 'client/.determinism-'))
    fs.mkdirSync(path.join(temporary, 'node_modules'))
    const relative = path.relative(temporary, configFile).replaceAll('\\', '/')
    configFile = path.join(temporary, 'vite.config.mjs')
    fs.writeFileSync(configFile, `export { default } from ${JSON.stringify(relative.startsWith('.') ? relative : './' + relative)}\n`)
  }
  let result
  try {
    result = await build({
      configFile,
      configLoader,
      logLevel: 'warn',
      build: { write: false },
      plugins: [{
        name: 'client-determinism-inputs',
        enforce: 'pre',
        transform(code, id) { inputs.set(normalize(id, directory), Buffer.from(code)) },
      }],
    })
  } finally {
    if (temporary) {
      const relative = path.relative(path.join(root, 'client'), temporary)
      if (relative.startsWith('..') || path.isAbsolute(relative) || !relative.startsWith('.determinism-')) throw new Error('Temporary config escaped client/')
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }
  const output = (Array.isArray(result) ? result.flatMap(value => value.output) : result.output)
    .filter(file => file.type === 'chunk')
  const chunks = new Map(output.map(file => [file.name, { name: file.fileName, bytes: Buffer.from(file.code) }]))
  return { inputs, chunks }
}

function compare(left, right, label) {
  const differences = []
  for (const name of new Set([...left.chunks.keys(), ...right.chunks.keys()])) {
    const before = left.chunks.get(name)
    const after = right.chunks.get(name)
    if (!before || !after || before.name !== after.name || !before.bytes.equals(after.bytes)) differences.push(name)
  }
  console.log(`${label}: ${differences.length === 0 ? 'identical' : `different chunks: ${differences.join(', ')}`}`)
  for (const name of differences) {
    const before = left.chunks.get(name)
    const after = right.chunks.get(name)
    console.log(`  output ${before?.name ?? '(missing)'} / ${after?.name ?? '(missing)'}: first differing byte ${before && after ? firstDifference(before.bytes, after.bytes) : 0}`)
  }
  if (differences.length > 0) {
    let inputDifferences = 0
    for (const id of [...new Set([...left.inputs.keys(), ...right.inputs.keys()])].sort()) {
      const before = left.inputs.get(id)
      const after = right.inputs.get(id)
      if (before && after && before.equals(after)) continue
      console.log(`  input ${id}: first differing byte ${before && after ? firstDifference(before, after) : 0}; sha256 ${before ? hash(before) : '(missing)'} / ${after ? hash(after) : '(missing)'}`)
      inputDifferences += 1
      if (inputDifferences === 5) break
    }
    if (inputDifferences === 0) console.log('  normalized transform inputs are identical; module IDs or later transforms require investigation')
  }
  return differences
}

execFileSync(process.execPath, [path.join(root, 'scripts/build-client.mjs')], { stdio: 'pipe' })
const firstClientHash = hash(fs.readFileSync(path.join(root, 'client.js')))
const first = await snapshot(root)
execFileSync(process.execPath, [path.join(root, 'scripts/build-client.mjs')], { stdio: 'pipe' })
const secondClientHash = hash(fs.readFileSync(path.join(root, 'client.js')))
const second = await snapshot(root)
assert.deepEqual(compare(first, second, 'same-worktree builds 1/2'), [])
assert.equal(firstClientHash, secondClientHash)
assert.equal(hash(checkClientBuild().bytes), clientHash)
console.log(`client.js builds 1/2: ${clientHash}`)
for (const chunk of [...first.chunks.values()].sort((left, right) => left.name.localeCompare(right.name))) {
  console.log(`packages/standalone/web/${chunk.name}: ${hash(chunk.bytes)}`)
}
if (comparison) {
  const directory = path.resolve(comparison)
  const before = fs.readFileSync(path.join(directory, 'client.js'))
  const other = await snapshot(directory)
  assert.deepEqual(fs.readFileSync(path.join(directory, 'client.js')), before)
  const factoryHash = bytes => {
    let record
    vm.runInNewContext(bytes.toString('utf8'), { window: { __ModuleLoader__: { load: value => { record = value } } } })
    return hash(record.factory.toString())
  }
  console.log(`comparison client.js: ${hash(before)}; factory sha256 current/comparison: ${factoryHash(client.bytes)} / ${factoryHash(before)}`)
  const differences = compare(first, other, 'cross-worktree build')
  for (const chunk of [...other.chunks.values()].sort((left, right) => left.name.localeCompare(right.name))) {
    console.log(`comparison packages/standalone/web/${chunk.name}: ${hash(chunk.bytes)}`)
  }
  if (differences.length > 0) process.exitCode = 1
}

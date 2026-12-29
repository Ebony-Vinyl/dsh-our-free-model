import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'

const root = new URL('../', import.meta.url)
export const clientFile = new URL('client.js', root)

export function readClientSource() {
  const directory = new URL('client/', root)
  const names = JSON.parse(fs.readFileSync(new URL('parts.json', directory), 'utf8'))
  if (!Array.isArray(names) || names.length === 0 || new Set(names).size !== names.length) {
    throw new Error('client/parts.json must contain a nonempty, unique list of source fragments')
  }
  const listed = new Set(names)
  for (const file of fs.readdirSync(new URL('src/60-pages/', directory)).filter(name => name.endsWith('.js'))) {
    const name = `src/60-pages/${file}`
    if (!listed.has(name)) throw new Error(`client page fragment is not listed in parts.json: ${name}`)
  }
  let startByte = 0
  let startLine = 1
  const parts = names.map(name => {
    const qr = name === '../vendor/channel-pack/src/raccoon-qr.ts'
    const shared = qr || ['../src/community.js', '../src/leaderboard-session.js', '../src/model-guide.js', '../src/semver.js'].includes(name)
    if (typeof name !== 'string' || (!shared && !/^src\/(?:[\w-]+\/)*[\w-]+\.js$/.test(name))) {
      throw new Error(`Invalid client source fragment: ${name}`)
    }
    let bytes = fs.readFileSync(new URL(name, directory))
    if (bytes.includes(13)) throw new Error(`client/${name} must use LF line endings`)
    if (shared) bytes = Buffer.from(bytes.toString('utf8').replace(/^export (?=(?:const|function) )/gm, ''))
    if (qr) {
      // Keep the existing encoder private to the fragment. Node's built-in
      // type stripping also works on the dependency-free signing runner.
      // Node 22 uses Unicode whitespace for erased non-ASCII comments.
      const js = stripTypeScriptTypes(bytes.toString('utf8')).replace(/[^\S\n]+$/gm, '')
      bytes = Buffer.from(`    const communityEncoder = (() => {\n${js}\n      return buildQrMatrix\n    })()\n`)
    }
    const lines = bytes.toString('utf8').split('\n').length - 1
    const part = { name: shared ? name.slice(3) : `client/${name}`, bytes, startByte, startLine }
    startByte += bytes.length
    startLine += lines
    return part
  })
  return { parts, bytes: Buffer.concat(parts.map(part => part.bytes)) }
}

export function clientLocation(source, byteOffset) {
  const part = source.parts.find(part => byteOffset < part.startByte + part.bytes.length) ?? source.parts.at(-1)
  const before = part.bytes.subarray(0, Math.max(0, byteOffset - part.startByte)).toString('utf8')
  const lines = before.split('\n')
  return `${part.name}:${lines.length}:${lines.at(-1).length + 1}`
}

export function checkClientBuild(source = readClientSource()) {
  if (!fs.existsSync(clientFile)) throw new Error('client.js is missing; run node scripts/build-client.mjs')
  const actual = fs.readFileSync(clientFile)
  if (!actual.equals(source.bytes)) {
    let offset = 0
    while (offset < actual.length && offset < source.bytes.length && actual[offset] === source.bytes[offset]) offset += 1
    throw new Error(`client.js differs at byte ${offset} (${clientLocation(source, offset)}); run node scripts/build-client.mjs`)
  }
  return source
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.slice(2).some(argument => argument !== '--check')) throw new Error('Usage: node scripts/build-client.mjs [--check]')
  const source = readClientSource()
  if (process.argv.includes('--check')) checkClientBuild(source)
  else fs.writeFileSync(clientFile, source.bytes)
  console.log(`client-build: OK (${source.parts.length} fragments, ${source.bytes.length} bytes)`)
}

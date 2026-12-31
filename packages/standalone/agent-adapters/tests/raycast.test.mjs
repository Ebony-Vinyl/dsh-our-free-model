import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import raycast, { providerFor, raycastPath } from '../adapters/raycast.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-raycast-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'relay/glm-4.6',
  ...extra,
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const raycastUser = `# my Raycast providers
providers:
  - id: lmstudio
    name: LM Studio
    base_url: http://localhost:1234/v1
    # No \`api_keys\` - the local server doesn't require authentication
    models:
      - id: qwen/qwen3-14b # use the model id shown in LM Studio's server page
        name: "Qwen 3 14B"
        context: 32000
        abilities:
          temperature:
            supported: true
          system_message:
            supported: true
          tools:
            supported: true

tools:
  web_search: &tavily
    provider: tavily
    api_key: TAVILY_KEY
  read_page: *tavily
`

test('connect adds magpie\'s entry, the user\'s provider, tools and comments untouched; disconnect restores the bytes', () => {
  const home = scratch()
  const file = raycastPath(context(home))
  assert.equal(file, path.join(home, '.config', 'raycast', 'ai', 'providers.yaml'))
  write(file, raycastUser)

  const entries = raycast.apply(context(home))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].format, 'yaml')
  assert.deepEqual(entries[0].before, {
    path: file, existed: true, bytes: Buffer.from(raycastUser).toString('base64'),
  })

  const text = fs.readFileSync(file, 'utf8')
  for (const kept of ['# my Raycast providers', '# No `api_keys`', '# use the model id shown', '&tavily', '*tavily', 'qwen/qwen3-14b']) {
    assert.ok(text.includes(kept), kept)
  }
  const ours = text.slice(text.indexOf('  - id: magpie'))
  assert.match(ours, /base_url: http:\/\/127\.0\.0\.1:18900\/v1\n/)
  assert.match(ours, /api_keys:\n      magpie: .+\n/)
  assert.match(ours, /models:\n      - id: relay\/glm-4\.6\n/)
  for (const ability of ['temperature', 'vision', 'system_message', 'tools', 'reasoning_effort']) {
    assert.match(ours, new RegExp(`${ability}:`))
  }
  assert.match(ours, /reasoning_effort:\n            supported: false/)

  disconnect(entries)
  assert.equal(fs.readFileSync(file, 'utf8'), raycastUser)
})

test('a key and a model description the user added to magpie\'s entry stay', () => {
  const home = scratch()
  const file = raycastPath(context(home))
  write(file, raycastUser)
  raycast.apply(context(home))

  const text = fs.readFileSync(file, 'utf8')
    .replace('    name: magpie\n', '    name: magpie\n    include_user_email: true # mine\n')
    .replace('        name: relay/glm-4.6\n', '        name: relay/glm-4.6\n        description: the one I use\n')
  write(file, text)
  raycast.apply(context(home))
  const next = fs.readFileSync(file, 'utf8')
  assert.ok(next.includes('include_user_email: true # mine'))
  assert.ok(next.includes('description: the one I use'))
  assert.equal(next.match(/- id: magpie/g).length, 1)
  assert.equal(next.match(/include_user_email/g).length, 1)
})

test('a providers that is not a list is refused, the file untouched', () => {
  const home = scratch()
  const file = raycastPath(context(home))
  const odd = 'providers:\n  lmstudio: {}\n'
  write(file, odd)
  assert.throws(() => raycast.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.equal(fs.readFileSync(file, 'utf8'), odd)
})

test('YAML this editor cannot splice is refused before anything is written', () => {
  const cases = [
    'providers:\n\t- id: x\n',
    'providers: [\n  {id: x},\n]\n',
    'providers:\n  - id: lmstudio\n    models:\n      - id: a\n        description: |\n          two\n          lines\n',
    'providers:\n  - id: a\n    name: x\n    name: y\n',
  ]
  for (const text of cases) {
    const home = scratch()
    const file = raycastPath(context(home))
    write(file, text)
    assert.throws(() => raycast.apply(context(home)), error => {
      assert.ok(['ADAPTER_CONFIG_UNSUPPORTED', 'ADAPTER_CONFIG_MALFORMED'].includes(error.code), error.code)
      return true
    })
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }
})

test('with no providers.yaml the file is made, and taken away on disconnect', () => {
  const home = scratch()
  const file = raycastPath(context(home))
  const entries = raycast.apply(context(home))
  assert.equal(entries[0].before.existed, false)
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /^providers:\n  - id: magpie\n/)
  disconnect(entries)
  assert.equal(fs.existsSync(file), false)
})

test('a file with a tools block alone gets providers beside it', () => {
  const home = scratch()
  const file = raycastPath(context(home))
  const tools = 'tools:\n  web_search: raycast # shorthand\n'
  write(file, tools)
  raycast.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.startsWith(tools))
  assert.match(text, /providers:\n  - id: magpie\n/)
})

test('the app on a Mac, its config folder elsewhere, is the detection', () => {
  const home = scratch()
  assert.equal(raycast.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.config', 'raycast'), { recursive: true })
  assert.equal(raycast.detect(context(home)), true)

  const mac = scratch()
  const bundle = path.join(mac, 'Applications', 'Raycast.app')
  fs.mkdirSync(path.join(bundle, 'Contents'), { recursive: true })
  fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'),
    '<plist><dict><key>CFBundleIdentifier</key><string>com.raycast.macos</string></dict></plist>')
  assert.equal(raycast.detect(context(mac, { platform: 'darwin' })), true)
})

test('a byte order mark and CRLF line endings stay', () => {
  const home = scratch()
  const file = raycastPath(context(home))
  const text = '\ufeff# mine\r\nproviders:\r\n  - id: x\r\n    name: X\r\n'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  raycast.apply(context(home))
  const next = fs.readFileSync(file, 'utf8')
  assert.equal(next.charCodeAt(0), 0xfeff)
  assert.ok(next.includes('\r\n  - id: magpie\r\n'))
  assert.ok(!/[^\r]\n/.test(next))
})

test('providerFor names every ability, and no model without an id or name', () => {
  const want = providerFor(context(scratch()))
  assert.equal(want.id, 'magpie')
  assert.equal(want.name, 'magpie')
  assert.equal(want.base_url, 'http://127.0.0.1:18900/v1')
  assert.deepEqual(want.api_keys, { magpie: testKey })
  assert.deepEqual(want.models.map(model => model.id), ['relay/glm-4.6'])
  assert.equal(want.models[0].name, 'relay/glm-4.6')
  assert.deepEqual(Object.keys(want.models[0].abilities).sort(),
    ['reasoning_effort', 'system_message', 'temperature', 'tools', 'vision'])
  assert.equal(want.models[0].abilities.temperature.supported, true)
  assert.equal(want.models[0].abilities.vision.supported, false)
  assert.equal(want.models[0].abilities.reasoning_effort.supported, false)
})

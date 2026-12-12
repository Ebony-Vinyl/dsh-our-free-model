import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createConfigWriter } from '../config-writer.mjs'
import { parseConfig } from '../formats.mjs'
import { sandbox } from './sandbox.mjs'

const server = { command: process.execPath, args: ['/fixed/ofm-bridge.mjs', '--service', 'mouth'] }
const fixtures = [
  ['json', '\uFEFF{\r\n  "theme": "dark",\r\n  "mcpServers": {"other":{"command":"keep"}}\r\n}\r\n'],
  ['jsonc', '{\r\n// keep this comment\r\n"theme":"dark", /* keep inline */\r\n"mcpServers": {"other": {"command":"keep"},},\r\n}\r\n'],
  ['toml', '# keep TOML\r\nmodel = "old" # inline\r\n[features]\r\n"check.key" = true\r\n[other]\r\ndata = { x = "a=b", y = [1, 2] }\r\n'],
]
for (const [format, original] of fixtures) test(`${format}: exact rollback, comments, repeat noop, unrelated edits survive`, async () => {
  const { home, journalDir } = await sandbox(format); await fs.mkdir(home)
  const target = path.join(home, `config.${format}`); await fs.writeFile(target, original)
  const writer = await createConfigWriter({ journalDir, allowedRoots: [home] })
  const operations = [{ path: [format === 'toml' ? 'mcp_servers' : 'mcpServers', 'ofm-mouth'], value: server }]
  let plan = writer.prepare(await writer.snapshot(target, format), operations)
  assert.equal(writer.preview(plan).changed, true)
  assert.equal(JSON.stringify(writer.preview(plan)).includes('keep'), false)
  const receipt = await writer.commit([plan])
  const installed = await fs.readFile(target, 'utf8')
  if (format !== 'json') assert.ok(installed.includes(format === 'toml' ? '# keep TOML' : '// keep this comment'))
  plan = writer.prepare(await writer.snapshot(target, format), operations)
  assert.equal(writer.preview(plan).changed, false)
  assert.equal((await writer.commit([plan])).state, 'unchanged')
  await writer.rollback(receipt.id)
  assert.deepEqual(await fs.readFile(target), Buffer.from(original))
  const second = await writer.commit([writer.prepare(await writer.snapshot(target, format), operations)])
  const edited = format === 'toml' ? (await fs.readFile(target, 'utf8')).replace('model = "old"', 'model = "user-new"') : (await fs.readFile(target, 'utf8')).replace('"dark"', '"user-new"')
  await fs.writeFile(target, edited)
  await writer.rollback(second.id)
  const restored = await fs.readFile(target, 'utf8')
  assert.ok(restored.includes('user-new')); assert.equal(restored.includes('ofm-mouth'), false)
  parseConfig(restored, format)
  assert.equal((await fs.readdir(path.join(journalDir, 'originals'))).length, 1)
})

test('CAS, malformed/unsupported files, safety keys, credentials and ownership fail closed', async () => {
  const { home, journalDir } = await sandbox('guards'); await fs.mkdir(home)
  const writer = await createConfigWriter({ journalDir, allowedRoots: [home] })
  const target = path.join(home, 'config.json'); await fs.writeFile(target, '{}')
  const op = [{ path: ['mcpServers', 'ofm-mouth'], value: server }]
  const plan = writer.prepare(await writer.snapshot(target, 'json'), op)
  await fs.writeFile(target, '{"user":true}')
  await assert.rejects(writer.commit([plan]), { code: 'CONFIG_CAS_CONFLICT' })
  assert.equal(await fs.readFile(target, 'utf8'), '{"user":true}')
  for (const text of ['{"x":1,"x":2}', '{"x":', '{"x":1,}', "{'x':1}"]) {
    await fs.writeFile(target, text); await assert.rejects(writer.snapshot(target, 'json'), { code: 'CONFIG_MALFORMED' })
  }
  await fs.writeFile(target, '{}'); const snapshot = await writer.snapshot(target, 'json')
  assert.throws(() => writer.prepare(snapshot, [{ path: ['approval_policy'], value: 'never' }]), { code: 'CONFIG_FORBIDDEN_KEY' })
  assert.throws(() => writer.prepare(snapshot, [{ path: ['mcpServers', 'ofm-mouth'], value: { ...server, env: { API_KEY: 'synthetic' } } }]), { code: 'CONFIG_FORBIDDEN_KEY' })
  await assert.rejects(writer.snapshot(path.join(home, 'auth.json'), 'json'), { code: 'CONFIG_UNSAFE_PATH' })
  await assert.rejects(writer.snapshot(path.join(home, 'x:stream'), 'json'), { code: 'CONFIG_UNSAFE_PATH' })
  await assert.rejects(writer.snapshot(path.join(home, '..', 'escape.json'), 'json'), { code: 'CONFIG_UNSAFE_PATH' })
  await fs.writeFile(target, '{"mcpServers":{"ofm-mouth":{"command":"somebody-else"}}}')
  assert.throws(() => writer.prepare({}, op), { code: 'CONFIG_INVALID_PATCH' })
  const collision = await writer.snapshot(target, 'json')
  assert.throws(() => writer.prepare(collision, op), { code: 'CONFIG_OWNERSHIP_CONFLICT' })
  await fs.writeFile(target, 'x: &anchor [1, 2]\ny: *anchor')
  await assert.rejects(writer.snapshot(target, 'yaml'), { code: 'CONFIG_UNSUPPORTED_FORMAT' })
})

test('missing files, managed instructions, owned edit conflicts and junction/hardlink guards', async () => {
  const { home, journalDir, root } = await sandbox('missing'); await fs.mkdir(home)
  const writer = await createConfigWriter({ journalDir, allowedRoots: [home] })
  const target = path.join(home, '.agent', 'settings.json')
  const receipt = await writer.commit([writer.prepare(await writer.snapshot(target, 'jsonc'), [{ path: ['mcpServers', 'ofm-mouth'], value: server }])])
  assert.ok((await fs.readFile(target, 'utf8')).includes('ofm-mouth'))
  await writer.rollback(receipt.id); await assert.rejects(fs.stat(target), { code: 'ENOENT' })
  const instructions = path.join(home, 'AGENTS.md'); const original = '# My rules\r\n\r\nKeep me.'
  await fs.writeFile(instructions, original)
  const op = [{ kind: 'instruction', text: 'When enabled, speak one safe short sentence.' }]
  const installed = await writer.commit([writer.prepare(await writer.snapshot(instructions, 'markdown'), op)])
  assert.equal(writer.preview(writer.prepare(await writer.snapshot(instructions, 'markdown'), op)).changed, false)
  await fs.appendFile(instructions, '\r\nUser rule added.')
  await writer.rollback(installed.id)
  assert.equal(await fs.readFile(instructions, 'utf8'), original + '\r\nUser rule added.')
  const second = await writer.commit([writer.prepare(await writer.snapshot(target, 'json'), [{ path: ['mcpServers', 'ofm-mouth'], value: server }])])
  await fs.writeFile(target, (await fs.readFile(target, 'utf8')).replace('--service', '--user-change'))
  await assert.rejects(writer.rollback(second.id), { code: 'CONFIG_OWNERSHIP_CONFLICT' })
  const outside = path.join(root, 'outside'); await fs.mkdir(outside)
  await fs.symlink(outside, path.join(home, 'junction'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(writer.snapshot(path.join(home, 'junction', 'settings.json'), 'json'), { code: 'CONFIG_UNSAFE_PATH' })
  await fs.link(target, path.join(home, 'linked.json'))
  await assert.rejects(writer.snapshot(target, 'json'), { code: 'CONFIG_UNSAFE_PATH' })
})

test('multi-file failure compensates the earlier write and persists a recovery record', async t => {
  const { home, journalDir } = await sandbox('transaction'); await fs.mkdir(home)
  const writer = await createConfigWriter({ journalDir, allowedRoots: [home] })
  const first = path.join(home, 'one.json'), second = path.join(home, 'two.json')
  await fs.writeFile(first, '{}'); await fs.writeFile(second, '{}')
  const operations = [{ path: ['mcpServers', 'ofm-mouth'], value: server }]
  const plans = [writer.prepare(await writer.snapshot(first, 'json'), operations), writer.prepare(await writer.snapshot(second, 'json'), operations)]
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from, to) => { if (to === second) throw Object.assign(new Error('simulated'), { code: 'EBUSY' }); return rename(from, to) })
  await assert.rejects(writer.commit(plans), { code: 'EBUSY' })
  assert.equal(await fs.readFile(first, 'utf8'), '{}'); assert.equal(await fs.readFile(second, 'utf8'), '{}')
  assert.deepEqual(await writer.recoveries(), [])
})

test('modified managed blocks and unowned matching MCP ids are not silently adopted', async () => {
  const { home, journalDir } = await sandbox('ownership'); await fs.mkdir(home)
  const writer = await createConfigWriter({ journalDir, allowedRoots: [home] })
  const target = path.join(home, 'config.json')
  await fs.writeFile(target, JSON.stringify({ mcpServers: { 'ofm-mouth': server } }))
  const snapshot = await writer.snapshot(target, 'json')
  assert.throws(() => writer.prepare(snapshot, [{ path: ['mcpServers', 'ofm-mouth'], value: server }]), { code: 'CONFIG_OWNERSHIP_CONFLICT' })
  const instructions = path.join(home, 'CLAUDE.md')
  const operations = [{ kind: 'instruction', text: 'Keep the original safety rules.' }]
  await writer.commit([writer.prepare(await writer.snapshot(instructions, 'markdown'), operations)])
  await fs.writeFile(instructions, (await fs.readFile(instructions, 'utf8')).replace('original', 'user modified'))
  const modified = await writer.snapshot(instructions, 'markdown')
  assert.throws(() => writer.prepare(modified, operations), { code: 'CONFIG_OWNERSHIP_CONFLICT' })
  await fs.chmod(target, 0o444)
  try { await assert.rejects(writer.snapshot(target, 'json'), { code: 'CONFIG_UNSAFE_PATH' }) } finally { await fs.chmod(target, 0o600) }
})

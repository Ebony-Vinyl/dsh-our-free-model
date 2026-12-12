import test from 'node:test'
import assert from 'node:assert/strict'
import { snapshotDifference } from '../snapshot-diff.mjs'

test('source refresh detects discovered providers, endpoint/model changes and partner regions', () => {
  const plugin = { repo: 'owner/provider', package: '@owner/provider', version: '1.0.0', magpie: { providers: ['first'] } }
  const discover = { plugins: [plugin] }
  const current = { plugins: [plugin, { ...plugin, repo: 'other/provider' }] }
  assert.equal(snapshotDifference('discovery', discover, current).added.length, 1)
  assert.equal(snapshotDifference('discovery', discover, { plugins: [{ ...plugin, version: '1.0.1' }] }).changed.length, 1)
  assert.equal(snapshotDifference('models', { first: { models: {} } }, { first: { models: { newModel: {} } }, added: { models: {} } }).changed[0], 'first')
  assert.equal(snapshotDifference('models', {}, { added: { models: {} } }).added[0], 'added')
  assert.deepEqual(snapshotDifference('partners', { partners: [{ id: 'kimi', regions: ['cn'] }] }, { partners: [{ id: 'kimi', regions: ['cn', 'global'] }] }).changed, ['kimi'])
})

test('same-name discover repositories and duplicate contributions never disappear in grouping', () => {
  const first = { repo: 'a/b', package: 'example', version: '1.0.0' }
  const second = { repo: 'a/c', package: 'example', version: '1.0.0' }
  assert.equal(snapshotDifference('discovery', { plugins: [first, second] }, { plugins: [first] }).removed.length, 1)
  assert.equal(snapshotDifference('discovery', { plugins: [first] }, { plugins: [first, first] }).changed.length, 1)
  assert.throws(() => snapshotDifference('discovery', { plugins: [] }, { plugins: [{}] }), /IDENTITY/)
})

test('popularity counts stay observations while new plugin and server identities require classification', () => {
  const old = { plugins: { first: { users: 2 } }, servers: {} }
  const next = { plugins: { first: { users: 3 }, added: { users: 1 } }, servers: { mcp: { users: 1 } } }
  const diff = snapshotDifference('stats', old, next)
  assert.deepEqual(diff.added, ['plugins:added', 'servers:mcp'])
  assert.deepEqual(diff.changed, [])
})

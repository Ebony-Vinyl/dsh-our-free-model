import test from 'node:test'
import assert from 'node:assert/strict'
import { compareSourceFiles, fileInventory, verifyFileInventory } from '../source-audit.mjs'

test('source proof binds every captured file rather than trusting a status or tree string', () => {
  const members = new Map([['root/pkg/package.json', Buffer.from('{}')], ['root/pkg/main.mjs', Buffer.from('export {}')], ['root/LICENSE', Buffer.from('test')]])
  const files = fileInventory(members, 'root/pkg/')
  assert.equal(files.length, 2)
  assert.doesNotThrow(() => verifyFileInventory(members, 'root/pkg/', files))
  const modified = new Map(members)
  modified.set('root/pkg/main.mjs', Buffer.from('changed'))
  assert.throws(() => verifyFileInventory(modified, 'root/pkg/', files), /MISMATCH/)
  assert.throws(() => verifyFileInventory(members, 'root/pkg/', files.slice(0, 1)), /MISMATCH/)
  assert.throws(() => verifyFileInventory(new Map(), 'root/pkg/', []), /EMPTY/)
})

test('revision comparison preserves additions, removals and body changes even at unchanged version', () => {
  const before = [{ path: 'a', sha256: '1' }, { path: 'b', sha256: '2' }]
  const after = [{ path: 'a', sha256: '3' }, { path: 'c', sha256: '4' }]
  assert.deepEqual(compareSourceFiles(before, after), { added: ['c'], removed: ['b'], changed: ['a'] })
  assert.deepEqual(compareSourceFiles(before, structuredClone(before)), { added: [], removed: [], changed: [] })
})

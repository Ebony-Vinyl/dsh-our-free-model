import assert from 'node:assert/strict'
import test from 'node:test'
import { channelPreferenceKey, normalizeChannelPreferences } from '../../channel-preferences.js'

test('channel preferences keep valid unique keys and drop the rest', () => {
  assert.deepEqual(normalizeChannelPreferences({
    order: ['classic:qoder', 'native:qoder/qoder', 'classic:qoder', 'bad', '../x', 42],
    hidden: ['native:tools-websearch/zhipu', 'classic:qoder'],
  }), {
    order: ['classic:qoder', 'native:qoder/qoder'],
    hidden: ['native:tools-websearch/zhipu', 'classic:qoder'],
  })
  assert.deepEqual(normalizeChannelPreferences(null), { order: [], hidden: [] })
  assert.equal(channelPreferenceKey('native', 'qoder/qoder'), 'native:qoder/qoder')
  assert.equal(channelPreferenceKey('classic', 'qoder'), 'classic:qoder')
})

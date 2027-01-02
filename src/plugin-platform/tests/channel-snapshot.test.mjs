import assert from 'node:assert/strict'
import test from 'node:test'
import { publicChannelRows, startNativeChannelSnapshot } from '../channel-snapshot.mjs'

test('native channel rows keep identity, counts and auth kinds without account secrets', () => {
  const rows = publicChannelRows({ channels: [{
    packageId: 'qoder', providerId: 'qoder', name: 'Qoder', kind: 'provider', state: 'ready',
    accounts: [{ enabled: true, state: 'ready', accessToken: 'secret' }, { enabled: false, state: 'error' }],
    authMethods: [{ kind: 'device-code' }, { kind: 'api-key' }],
    actions: [{ id: 'checkin' }],
    source: { version: '0.1.0', source: 'locked bundle', verifiedAt: null, evidenceRef: null },
  }] })
  assert.deepEqual(rows, [{
    packageId: 'qoder', providerId: 'qoder', id: 'qoder/qoder', name: 'Qoder', kind: 'provider', state: 'ready',
    accounts: { total: 2, enabled: 1, ready: 1, expired: 0, error: 1 },
    auth: { methods: 2, kinds: ['api-key', 'device-code'] },
    actions: 1,
    source: { version: '0.1.0', source: 'locked bundle', verifiedAt: null, evidenceRef: null },
  }])
  assert.equal(JSON.stringify(rows).includes('secret'), false)
})

test('a failed native refresh keeps the last complete directory', async () => {
  let ok = true
  const candidate = {
    dispatch: async () => {
      if (!ok) throw Object.assign(new Error('worker restarting'), { code: 'CANDIDATE_UNAVAILABLE' })
      return { channels: [{ packageId: 'p', providerId: 'q', name: 'Q', state: 'ready', accounts: [] }] }
    },
  }
  const snapshot = startNativeChannelSnapshot(Promise.resolve(candidate), { intervalMs: 60_000, logger: { warn() {} } })
  await snapshot.refresh()
  assert.equal(snapshot.list().length, 1)
  ok = false
  await snapshot.refresh()
  assert.equal(snapshot.list().length, 1, 'a failed read must not empty the directory')
  snapshot.close()
})

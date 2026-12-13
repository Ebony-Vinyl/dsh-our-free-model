import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createHubSecrets, QQ_CREDENTIALS_KEY } from '../secrets.mjs'

test('host secret adapter is lazy, encrypted, fixed-scope, exclusively owned and stable across restart', { timeout: 120000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-secret-fixture-'))
  const directory = path.join(root, 'state', 'host-auth')
  const fixtureValue = 'synthetic-qq-fixture-value-never-a-real-credential'
  let host = createHubSecrets({ dataDir: root }), competitor, borrowed
  const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex')
  try {
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' })
    assert.throws(() => host.secrets.get('unapproved.namespace'), { code: 'LH_FORBIDDEN' })
    assert.equal(await host.secrets.get(QQ_CREDENTIALS_KEY), null)
    await host.secrets.set(QQ_CREDENTIALS_KEY, fixtureValue)
    assert.equal(await host.secrets.get(QQ_CREDENTIALS_KEY), fixtureValue)
    const [one, two] = await Promise.all([host.withStateKey(bytes => { borrowed = bytes; return fingerprint(bytes) }), host.withStateKey(fingerprint)])
    assert.equal(one, two); assert.ok(borrowed.every(byte => byte === 0))
    const ciphertext = await fs.readFile(path.join(directory, 'vault.json'), 'utf8')
    assert.doesNotMatch(ciphertext, /synthetic-qq-fixture|credentials\.v1|state-key\.v1/)
    assert.equal(JSON.parse(ciphertext).algorithm, 'aes-256-gcm')
    competitor = createHubSecrets({ dataDir: root })
    await assert.rejects(competitor.secrets.get(QQ_CREDENTIALS_KEY), { code: 'LH_NOT_READY' })
    await competitor.close(); competitor = null
    await host.close(); await host.close()
    host = createHubSecrets({ dataDir: root })
    assert.equal(await host.secrets.get(QQ_CREDENTIALS_KEY), fixtureValue)
    assert.equal(await host.withStateKey(fingerprint), one)
    await host.secrets.delete(QQ_CREDENTIALS_KEY)
    assert.equal(await host.secrets.get(QQ_CREDENTIALS_KEY), null)
  } finally {
    await competitor?.close(); await host.close()
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

import { createAccountHealth } from '../src/account-health.js'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const model = 'glm-5'
const options = {
  provider: 'trae', model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
}
const credential = {
  access_token: 'fixture', machine_id: 'fixture', device_id: 'fixture',
  uid: 'fixture', refresh_token: '',
}

async function collect(adapter) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

export async function verifyTraeAccountRateLimits({ ctx, adapter, creds, outletState }) {
  const pool = ctx.accountPool
  const defaultRef = adapter.options.credentialRef
  const auth = ctx['our-free-model:traeAuth']
  const refreshAccountCredential = auth.refreshAccountCredential
  const softLimit = error => {
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.failure?.status, 429)
    assert.ok(error.failure?.providerRetryAfterMs > 0 && error.failure.providerRetryAfterMs <= 60_000)
    assert.match(error.message, /无需重新登录/)
    return true
  }
  const accounts = ['a', 'b'].map((name, index) => ({
    id: `trae-limited-${name}`, provider: 'trae', nickname: name, enabled: true,
    refreshable: false, credentialRef: `TRAE_LIMIT_FIXTURE_${name}`, createdAt: 1,
    modelRateLimits: { [model]: Date.now() + (index + 1) * 60_000 },
  }))
  try {
    for (const entry of accounts) {
      creds.set(entry.credentialRef, { value: JSON.stringify(credential) })
      await pool.addAccount(entry)
    }
    let refreshes = 0
    auth.refreshAccountCredential = async () => { refreshes++ }
    await assert.rejects(collect(adapter), softLimit, 'all accounts on cooldown stay a rate-limit error without refreshing')
    assert.equal(refreshes, 0, 'a proven pool cooldown must not trigger a meaningless token refresh')
    auth.refreshAccountCredential = refreshAccountCredential
    await assert.rejects(collect(adapter), softLimit, 'the restored refresh hook still reports the proven pool cooldown')
    // Disabled accounts do not participate in automatic selection, so the
    // single-credential fallback below is reachable only after they are out of
    // the way. Re-enabling is unnecessary: the finally block removes them.
    for (const entry of accounts) await pool.updateAccount(entry.id, { enabled: false })

    const priorOutlet = { ...outletState }
    try {
      creds.set(defaultRef, { value: JSON.stringify(credential) })
      outletState.active = true
      let headers
      outletState.respond = (_input, init) => {
        headers = new Headers(init?.headers)
        assert.match(headers.get('x-device-id'), /^\d{15}$/, 'mounted legacy requests normalize the device id')
        assert.match(headers.get('x-machine-id'), /^[0-9a-f]{64}$/, 'mounted legacy requests normalize the machine id')
        return new Response('event: output\ndata: {"response":"legacy-ok"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n')
      }
      assert.match(JSON.stringify(await collect(adapter)), /legacy-ok/, 'a usable legacy credential still works')
      const first = { device: headers.get('x-device-id'), machine: headers.get('x-machine-id') }
      for (const [device_id, machine_id] of [['', ''], ['1234567890123456', 'a'.repeat(32)], ['a'.repeat(32), 'old-machine']]) {
        creds.set(defaultRef, { value: JSON.stringify({ ...credential, device_id, machine_id }) })
        await collect(adapter)
        assert.equal(headers.get('x-device-id'), first.device, 'mounted requests keep one device per account across old credential shapes')
        assert.equal(headers.get('x-machine-id'), first.machine, 'mounted requests keep one machine per account across old credential shapes')
      }
      creds.set(defaultRef, { value: JSON.stringify({ ...credential, uid: 'another-fixture', device_id: '', machine_id: '' }) })
      await collect(adapter)
      assert.notEqual(headers.get('x-device-id'), first.device, 'mounted requests isolate account devices')
      assert.notEqual(headers.get('x-machine-id'), first.machine, 'mounted requests isolate account machines')
    } finally {
      Object.assign(outletState, priorOutlet)
      creds.delete(defaultRef)
    }
  } finally {
    auth.refreshAccountCredential = refreshAccountCredential
    for (const entry of accounts) {
      await pool.removeAccount(entry.id)
      creds.delete(entry.credentialRef)
    }
  }
  await assert.rejects(collect(adapter), { code: 'MISSING_CREDENTIAL' }, 'no credentials still requires login')
  console.log('ok  #1183: mounted TRAE separates limited accounts from no login and preserves refresh and legacy fallback')
}

export async function verifyTraeRateLimitCooldowns(TraeAdapter) {
  const now = Date.parse('2026-01-02T03:04:05Z')
  const { observeStream } = await import('../vendor/channel-pack/src/account-health.ts')
  const date = new Date(now + 1_200_000).toUTCString()
  for (const { label, status, body, retryAfter, delay, code } of [
    { label: 'HTTP 429 with seconds', status: 429, retryAfter: '45', delay: 45_000, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 without header', status: 429, delay: 60_000, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 with date', status: 429, retryAfter: date, delay: 1_200_000, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 with zero', status: 429, retryAfter: '0', delay: 0, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 with invalid header', status: 429, retryAfter: 'invalid', delay: 60_000, code: 'RATE_LIMIT' },
    { label: 'HTTP identity', status: 429, body: '{"code":4011}', delay: 60_000, code: 'RATE_LIMIT' },
    { label: 'HTTP quota', status: 429, body: '{"code":4008}', retryAfter: '45', delay: 3_600_000, code: 'QUOTA_EXCEEDED' },
    { label: 'SSE soft limit', status: 200, body: 'event: error\ndata: {"code":4011,"message":"slow down"}\n\n',
      retryAfter: '45', delay: 45_000, code: 'RATE_LIMIT' },
    { label: 'SSE quota', status: 200, body: 'event: error\ndata: {"code":4008,"message":"out of credits"}\n\n',
      retryAfter: '45', delay: 3_600_000, code: 'QUOTA_EXCEEDED' },
  ]) {
    const marks = []
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => credential,
      refresh: async () => { assert.fail('unexpected refresh') },
      accountPool: {
        findAccountIdByCredential: async () => 'fixture',
        updateModelRateLimit: async (...args) => { marks.push(args) },
        getAvailableAccount: async () => undefined,
      },
      fetchImpl: async () => new Response(body ?? 'slow down', {
        status, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
      }),
    })
    const dateNow = Date.now
    try {
      Date.now = () => now
      const samples = []
      const health = createAccountHealth({ emit: row => samples.push(row) })
      const stream = () => observeStream(health, 'trae', model, undefined, () => adapter.stream(options))
      await assert.rejects(collect({ stream }), { code }, label)
      assert.deepEqual(samples.map(row => row.kind), [body?.includes('4011') ? 'identity' : body ? 'quota' : 'rate_limit'], label)
      assert.equal(samples[0].cooldownUntil, delay ? now + delay : 0, label)
      assert.deepEqual(marks, [['fixture', model, now + delay]], label)
    } finally {
      Date.now = dateNow
    }
  }
  console.log('ok  #1183: TRAE honours Retry-After or falls back to 60 seconds for soft limits; quota stays at one hour')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./channel-pack-test.mjs', import.meta.url)), '--source', '--trae-only'], { stdio: 'inherit', windowsHide: true, timeout: 60000 })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { createJournal } from '../qq/journal.mjs'
import { createPolicy, parseCommand, validateConfig } from '../qq/policy.mjs'
import { normalizeDispatch } from '../qq/normalize.mjs'
import { createConnectorsModule } from '../index.mjs'
import { createRegistry } from '../../registry.mjs'
import { c2cFrame, FakeTime, memoryPersistence } from './helpers.mjs'

const config = () => validateConfig({ id: 'qq-a', credentialRef: 'fake', defaultModelId: 'ofm_local/tiny', approvedModelIds: ['ofm_local/tiny', 'ofm_local/other'], voiceProfileIds: ['local-a'] })
async function setup(overrides = {}) {
  const time = new FakeTime(), journal = await createJournal({ persistence: memoryPersistence(), clock: time.clock })
  const row = normalizeDispatch(c2cFrame(), { instanceId: 'qq-a', botId: 'bot', clock: time.clock })
  await journal.accept(row, 2)
  const revoked = []
  const policy = createPolicy({ journal, clock: time.clock, config: { ...config(), ...overrides }, onRevoke: (...args) => revoked.push(args) })
  return { time, journal, policy, event: row.event, revoked }
}

test('pairing requires matching conversation, expiry, one redemption, and local owner approval', async t => {
  const { journal, policy, event, time } = await setup(); t.after(() => journal.close())
  await assert.rejects(policy.reserve(event), { code: 'UNPAIRED' })
  const issued = await policy.issue(event.rawRef)
  assert.match(issued.code, /^[A-F0-9]{8}$/)
  assert.equal((await policy.redeem({ ...event, actorId: 'other' }, issued.code)).accepted, false)
  assert.equal((await policy.redeem({ ...event, scene: 'group', conversationId: 'group' }, issued.code)).accepted, false)
  assert.equal((await policy.redeem(event, 'BAD')).accepted, false)
  const pending = await policy.redeem(event, issued.code)
  assert.equal(pending.accepted, true); assert.equal(policy.allowed(event), false)
  assert.equal((await policy.redeem(event, issued.code)).accepted, false)
  await policy.approve(pending.approvalId)
  assert.equal(policy.allowed(event), true)
  await policy.reserve(event)
  const expired = await policy.issue(event.rawRef); time.now += 300_000
  assert.equal((await policy.redeem(event, expired.code)).accepted, false)
  await policy.revoke(pending.approvalId)
  assert.equal(policy.allowed(event), false)
})

test('atomic quota prevents concurrent overspend, reset preserves counters, scenes and identities remain isolated', async t => {
  const { journal, policy, event } = await setup({ allowOpenids: ['c2c-openid-A'], quotas: { perChatDay: 1, globalDay: 2 } }); t.after(() => journal.close())
  const results = await Promise.allSettled([policy.reserve(event), policy.reserve(event)])
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(results.find(row => row.status === 'rejected').reason.code, 'QUOTA')
  await policy.select(event, { modelId: 'ofm_local/other', voiceProfileId: 'local-a' })
  assert.equal(policy.session(event).modelId, 'ofm_local/other')
  assert.equal(policy.session({ ...event, actorId: 'B' }).modelId, 'ofm_local/tiny')
  assert.equal(policy.allowed({ ...event, scene: 'group', conversationId: 'same-openid' }), false)
  assert.notEqual(policy.scope(event), policy.scope({ ...event, scene: 'group' }))
  await assert.rejects(policy.select(event, { modelId: 'https://untrusted.example/provider' }), { code: 'PERMISSION' })
  await policy.reset(event)
  await assert.rejects(policy.reserve(event), { code: 'QUOTA' })
  await assert.rejects(policy.reserve({ ...event, threadId: 'another-untrusted-reference' }), { code: 'QUOTA' })
  assert.equal(policy.session(event).modelId, 'ofm_local/tiny')
})

test('group chatter is ignored, only own mention is stripped, other mentions stay structured, opt-out blocks sends', async t => {
  const { journal, policy, event } = await setup({ allowGroupOpenids: ['group-A'] }); t.after(() => journal.close())
  const group = { ...event, scene: 'group', conversationId: 'group-A', actorId: 'member-A', mentionsSelf: false }
  assert.equal((await policy.reserve(group)).ignored, true)
  assert.ok((await policy.reserve({ ...group, mentionsSelf: true })).sessionId)
  await policy.optOut('group', 'group-A')
  assert.equal(policy.allowed(group), false)
  const frame = { ...c2cFrame(), t: 'GROUP_AT_MESSAGE_CREATE', d: { id: 'group-msg', timestamp: new Date(1_800_000_000_000).toISOString(), group_openid: 'group-A', author: { member_openid: 'member-A' }, content: '<@bot> Hello <@other> and <@!bot>' } }
  const normalized = normalizeDispatch(frame, { instanceId: 'qq-a', botId: 'bot', clock: () => 1_800_000_000_000 })
  assert.deepEqual(normalized.event.parts.filter(part => part.type === 'mention'), [{ type: 'mention', actorId: 'other' }])
  assert.equal(normalized.event.actorId, 'member-A')
  assert.equal(normalizeDispatch({ ...frame, t: 'GROUP_MESSAGE_CREATE' }, { instanceId: 'qq-a', botId: 'bot' }), null)
  assert.equal(parseCommand({ ...event, parts: [{ type: 'text', text: '/model ../../file' }] }).verb, 'model')
  assert.equal(parseCommand({ ...event, parts: [{ type: 'text', text: '/exec rm' }] }).verb, 'unknown')
  const wrongBot = normalizeDispatch({ ...frame, d: { ...frame.d, content: '<@other-bot> hello' } }, { instanceId: 'qq-a', botId: 'bot', clock: () => 1_800_000_000_000 })
  assert.equal(wrongBot.event.mentionsSelf, false)
})

test('global and per-chat day boundaries reserve before work; UTC rollover permits a new day only', async t => {
  const { journal, policy, event, time } = await setup({ allowOpenids: ['c2c-openid-A', 'other'], quotas: { perChatDay: 5, globalDay: 1 } }); t.after(() => journal.close())
  await policy.reserve(event)
  await assert.rejects(policy.reserve({ ...event, actorId: 'other', conversationId: 'other' }), { code: 'QUOTA' })
  time.now += 86_400_000
  assert.ok((await policy.reserve({ ...event, actorId: 'other', conversationId: 'other' })).sessionId)
})

test('connector module registers safe management DTOs with B0 and starts no network before explicit owner job', async () => {
  const ctx = { clock: Date.now, events: { publish() {} }, jobs: { run: () => ({ id: 'fake-job', state: 'queued' }) } }
  const hub = await createRegistry(ctx, { factories: [createConnectorsModule] })
  const snapshot = await hub.snapshot()
  assert.equal(snapshot[0].state.channels[0].state, 'stopped')
  assert.equal(hub.routes().find(route => route.path.endsWith('/start')).method, 'POST')
  assert.ok(hub.routes().every(route => route.path.startsWith('/connectors/qq/')))
  await hub.close()
})

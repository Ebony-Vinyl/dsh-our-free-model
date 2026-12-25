import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { encodeFrame, decodeFrame, createFrameDecoder, createSpeechScheduler, createStreamTickets, FRAME } from '../stream.mjs'
import { deriveSpokenLine, createSpokenMiddleware } from '../spoken.mjs'
import { CPU_OFFLINE_LATENCY, GPU_LATENCY, CLOUD_LATENCY } from '../latency.mjs'
const pcm = () => ({ pcm: Buffer.alloc(1920, 1), sampleRate: 24000, channels: 1 })

test('OFVA framing decodes arbitrary fetch boundaries, rejects gaps and stale epochs', () => {
  const one = encodeFrame({ streamId: 7, epoch: 3, seq: 0, pcm: pcm().pcm })
  const end = encodeFrame({ streamId: 7, epoch: 3, seq: 1, ptsSamples: 960, flags: FRAME.END })
  const decoder = createFrameDecoder({ streamId: 7, epoch: 3 }), all = Buffer.concat([one, end]), frames = []
  for (let i = 0; i < all.length; i += 13) frames.push(...decoder.push(all.subarray(i, i + 13)))
  assert.equal(frames.length, 2); assert.equal(decoder.end(), true)
  const broken = createFrameDecoder({ streamId: 7, epoch: 3 })
  assert.throws(() => broken.push(end), /LH_INVALID_INPUT/)
  const stale = encodeFrame({ streamId: 7, epoch: 2, seq: 0, flags: FRAME.END })
  assert.deepEqual(createFrameDecoder({ streamId: 7, epoch: 3 }).push(stale), [])
  const invalid = Buffer.from(one); invalid.writeUInt32LE(65538, 28)
  assert.throws(() => decodeFrame(invalid), /LH_INVALID_INPUT/)
})
test('ordered parallel synthesis has measured first PCM latency and bounded prefetch', async t => {
  const started = [], scheduler = createSpeechScheduler({ prefetch: 2, firstAudioDeadlineMs: 300 })
  const provider = { async *synthesize({ text, signal }) { started.push(text); await delay(text.startsWith('First') ? 35 : 5, null, { signal }); yield pcm() } }
  const stream = scheduler.start({ sessionId: 'one', input: 'First sentence is ready. Second sentence is ready. Third sentence is ready.', provider })
  const frames = []
  for await (const bytes of stream.frames) frames.push(decodeFrame(bytes))
  assert.equal(frames.length, 4); assert.equal(stream.metrics.sentences, 3)
  assert.ok(stream.metrics.firstAudioMs >= 25 && stream.metrics.firstAudioMs < 300)
  assert.deepEqual(frames.map(f => f.seq), [0, 1, 2, 3])
  assert.equal(started.length, 3)
  t.diagnostic(`synthetic_first_pcm_ms=${stream.metrics.firstAudioMs.toFixed(2)}; not a real engine/device measurement`)
  scheduler.close()
})
test('barge-in aborts old provider, emits cancel frame and increments epoch', async () => {
  let aborted = false
  const scheduler = createSpeechScheduler(), provider = { async *synthesize({ signal }) { yield pcm(); try { await delay(300, null, { signal }); yield pcm() } catch { aborted = true; throw signal.reason } } }
  const first = scheduler.start({ sessionId: 'session', input: 'First.', provider })
  assert.equal(decodeFrame((await first.frames.next()).value).flags, 0)
  const second = scheduler.start({ sessionId: 'session', input: 'Second.', provider })
  assert.equal(second.epoch, first.epoch + 1)
  const cancelled = await first.frames.next()
  assert.equal(decodeFrame(cancelled.value).flags, FRAME.END | FRAME.DISCONTINUITY)
  await first.frames.return(); await second.frames.return(); scheduler.close()
  await delay(5); assert.equal(aborted, true)
})
test('hung first sentence has a hard deadline; slow reader bounds provider work', async () => {
  const scheduler = createSpeechScheduler({ prefetch: 1, firstAudioDeadlineMs: 25, bufferMs: 40 })
  const hanging = { async *synthesize({ signal }) { await delay(200, null, { signal }); yield pcm() } }
  const stream = scheduler.start({ sessionId: 'timeout', input: 'Sentence.', provider: hanging })
  await assert.rejects(stream.frames.next(), /LH_NOT_READY/)
  let generated = 0
  const many = { async *synthesize() { for (let i = 0; i < 100; i++) { generated++; yield pcm() } } }
  const slow = scheduler.start({ sessionId: 'slow', input: 'Sentence.', provider: many })
  await slow.frames.next(); await delay(5)
  assert.ok(generated <= 3, `generated=${generated}`)
  slow.cancel(); await slow.frames.return(); scheduler.close()
})
test('stream tickets require exact session + Origin, expire and are single-use', () => {
  let now = 0
  const tickets = createStreamTickets({ clock: () => now, lifetimeMs: 10 })
  const input = { origin: 'http://localhost:1234', session: 'private-cookie' }
  const one = tickets.issue(input)
  assert.throws(() => tickets.consume({ ...input, ticket: one.ticket, origin: 'https://evil.invalid' }), /LH_UNAUTHORIZED/)
  assert.throws(() => tickets.consume({ ...input, ticket: one.ticket }), /LH_UNAUTHORIZED/)
  const two = tickets.issue(input); tickets.consume({ ...input, ticket: two.ticket })
  const three = tickets.issue(input); now = 11
  assert.throws(() => tickets.consume({ ...input, ticket: three.ticket }), /LH_UNAUTHORIZED/)
})
test('spoken line is abbreviation-safe, skips secrets/URLs/code, dedupes and cancels on new turn', async () => {
  assert.equal(deriveSpokenLine('Dr. Smith is ready. More detail.').text, 'Doctor Smith is ready.')
  assert.equal(deriveSpokenLine('<speak emotion="calm">已经找到原因。</speak>Details.').text, '已经找到原因。')
  assert.equal(deriveSpokenLine('Use https://example.com now.').text, null)
  assert.equal(deriveSpokenLine('Token: abcdefghijklmnopqrstuvwxyz123456789.').text, null)
  assert.equal(deriveSpokenLine('`npm install bad`').text, null)
  assert.equal(deriveSpokenLine('No punctuation').text, null)
  let cancelled = 0, starts = 0
  const middleware = createSpokenMiddleware({ scheduler: { cancel: () => cancelled++, start: () => { starts++; return {} } }, resolveSpeech: async () => ({}) })
  middleware.beginTurn('s', 't1')
  assert.equal((await middleware.observe({ sessionId: 's', turnId: 't1', delta: 'All done.' })).spoken.source, 'first_sentence')
  middleware.beginTurn('s', 't2')
  assert.equal((await middleware.observe({ sessionId: 's', turnId: 't2', delta: 'All done.' })).skipped, 'duplicate')
  assert.equal(starts, 1); assert.equal(cancelled, 2); middleware.close()
})


test('single-worker provider is scheduled without overlapping prefetch', async () => {
  let active = 0, peak = 0
  const provider = { maxConcurrent: 1, async *synthesize({ signal }) { active++; peak = Math.max(peak, active); try { await delay(3, null, { signal }); yield pcm() } finally { active-- } } }
  const scheduler = createSpeechScheduler({ prefetch: 3 })
  const stream = scheduler.start({ sessionId: 'cpu', input: 'One. Two. Three.', provider })
  for await (const _bytes of stream.frames) {}
  assert.equal(peak, 1); scheduler.close()
})

test('late cancellation of old stream cannot abort replacement', async () => {
  const scheduler = createSpeechScheduler()
  const provider = { async *synthesize() { yield pcm() } }
  const old = scheduler.start({ sessionId: 'same', input: 'Old.', provider })
  await old.frames.next()
  const fresh = scheduler.start({ sessionId: 'same', input: 'Fresh.', provider })
  old.cancel()
  const frames = []
  for await (const bytes of fresh.frames) frames.push(decodeFrame(bytes))
  assert.equal(fresh.metrics.cancelled, false)
  assert.equal(frames.at(-1).flags, FRAME.END)
  await old.frames.return(); scheduler.close()
})

test('pre-aborted start does not allocate or replace a live session', async () => {
  const scheduler = createSpeechScheduler({ maxSessions: 1 })
  const provider = { async *synthesize() { yield pcm() } }
  const live = scheduler.start({ sessionId: 'live', input: 'Ready.', provider })
  const controller = new AbortController(); controller.abort(new Error('already_cancelled'))
  assert.throws(() => scheduler.start({ sessionId: 'live', input: 'Replacement.', provider, signal: controller.signal }), /already_cancelled/)
  const frames = []
  for await (const bytes of live.frames) frames.push(decodeFrame(bytes))
  assert.equal(live.metrics.cancelled, false)
  assert.equal(frames.at(-1).flags, FRAME.END)
  assert.throws(() => scheduler.start({ sessionId: 'other', input: 'Cancelled.', provider, signal: controller.signal }), /already_cancelled/)
  const fresh = scheduler.start({ sessionId: 'other', input: 'Next.', provider })
  for await (const _bytes of fresh.frames) {}
  scheduler.close()
})

test('CPU offline cannot create a browser stream; GPU/cloud first chunk budgets are explicit', async () => {
  const scheduler = createSpeechScheduler({ firstAudioDeadlineMs: 1 })
  assert.equal(CPU_OFFLINE_LATENCY.firstChunkBudgetMs, 20000)
  assert.equal(CPU_OFFLINE_LATENCY.playback, 'buffered-wav')
  assert.match(CPU_OFFLINE_LATENCY.warning.en, /cold start/)
  assert.equal(GPU_LATENCY.firstChunkBudgetMs, 3000)
  assert.equal(CLOUD_LATENCY.firstChunkBudgetMs, 3000)
  const provider = { latency: CPU_OFFLINE_LATENCY, async *synthesize() { assert.fail('offline CPU must not be framed as browser streaming') } }
  assert.throws(() => scheduler.start({ sessionId: 'cpu', input: 'Ready.', provider }), /LH_NOT_SUPPORTED/)
  const cloud = { latency: CLOUD_LATENCY, async *synthesize({ signal }) { await delay(5, null, { signal }); yield pcm() } }
  const stream = scheduler.start({ sessionId: 'cloud', input: 'Ready.', provider: cloud })
  for await (const _bytes of stream.frames) {}
  assert.equal(stream.metrics.cancelled, false)
  scheduler.close()
})

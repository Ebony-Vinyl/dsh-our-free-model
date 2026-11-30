// detectEgress must treat the caller's stop as a verdict of its own: no echo
// source is dialled after it, and one already stopped must dial none at all.
// An abort event fires once, so the old borrow-a-listener scheme silently
// missed a caller that was stopped before a later listener registered, and
// each remaining echo then waited out its full timeout for nothing.
import assert from 'node:assert/strict'
import { detectEgress } from '../src/probe.js'

let failures = 0
async function check(name, run) {
  try {
    await run()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures++
    console.log(`FAIL  ${name} — ${error?.message ?? error}`)
  }
}

const json = body => ({ ok: true, status: 200, json: async () => body })

await check('a caller abort during egress detection dials no further echo', async () => {
  const caller = new AbortController()
  let dials = 0
  const fetchImpl = async (url, init) => {
    dials++
    if (dials === 1) caller.abort()          // the caller gives up mid-detection
    if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    return json({ ip: '203.0.113.7' })
  }
  const seen = await detectEgress({ signal: caller.signal, fetchImpl })
  assert.equal(seen, undefined, 'an aborted detection reports no egress')
  assert.equal(dials, 1, 'the echo after the abort was still dialled')
})

await check('an already-stopped caller signal dials no echo at all', async () => {
  const caller = new AbortController()
  caller.abort()
  let dials = 0
  const seen = await detectEgress({ signal: caller.signal, fetchImpl: async () => { dials++; return json({ ip: 'x' }) } })
  assert.equal(seen, undefined)
  assert.equal(dials, 0)
})

await check('an answering echo is still reported when nobody stops the probe', async () => {
  const seen = await detectEgress({ fetchImpl: async () => json({ ip: '203.0.113.7', country: 'JP' }) })
  assert.deepEqual(seen, { ip: '203.0.113.7' }, 'the first echo answers, so its ip is the verdict (country belongs to the second source)')
})

await check('a country-bearing echo discloses it', async () => {
  const seen = await detectEgress({
    fetchImpl: async (url) => {
      if (String(url).includes('ipinfo')) return json({ ip: '203.0.113.9', country: 'JP' })
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    },
  })
  assert.deepEqual(seen, { ip: '203.0.113.9', country: 'JP' })
})

await check('a caller stop lands while an echo is in flight and cancels it', async () => {
  const caller = new AbortController()
  let dials = 0
  const fetchImpl = async (url, init) => {
    dials++
    return await new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      setTimeout(() => resolve(json({ ip: '203.0.113.9' })), 250)
    })
  }
  const started = Date.now()
  setTimeout(() => caller.abort(), 40)
  const seen = await detectEgress({ signal: caller.signal, fetchImpl })
  const elapsed = Date.now() - started
  assert.equal(seen, undefined)
  assert.equal(dials, 1, 'only the echo in flight was dialled')
  assert.ok(elapsed < 2000, `detection took ${elapsed}ms — it kept waiting out later echoes`)
})

console.log(failures === 0 ? '\nall green' : `\n${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)

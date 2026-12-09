import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const minute = 60_000
const hour = 60 * minute
const startupDelay = 40_000
const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

function section(start, end) {
  const first = source.indexOf(start)
  const last = source.indexOf(end, first)
  assert.ok(first >= 0 && last > first)
  return source.slice(first, last)
}

function clockFixture({ updateHours = 6, feedMinutes = 30, managed = false } = {}) {
  let now = 0
  const timers = new Map()
  const effects = []
  const feeds = []
  const checks = []
  const context = {
    managed,
    disposed: false,
    performance: { now: () => now },
    settings: { get: () => ({ updateCheckHours: updateHours, feedPollMinutes: feedMinutes }) },
    ctx: { effect: (effect) => effects.push(effect()) },
    feed: { poll: () => { feeds.push(now) } },
    updater: { check: async () => { checks.push(now) } },
    pushUpdate: () => {},
    setTimeout: (callback, delay) => {
      // Node clamps overlarge delays to one millisecond.
      const handle = { unref() {} }
      timers.set(handle, { callback, at: now + (delay > 0x7fffffff ? 1 : Math.max(1, delay)) })
      return handle
    },
    clearTimeout: (handle) => { timers.delete(handle) },
  }
  vm.runInNewContext([
    section('function positiveOr(', '/**\n * Coerce the settings'),
    section('// Feed poll:', '// Automatic availability probing'),
    section('// The first update check', '// Keep the module-level'),
  ].join('\n'), context)

  return {
    feeds,
    checks,
    advanceTo(target) {
      for (;;) {
        const event = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
        if (!event || event[1].at > target) break
        const [handle, { at, callback }] = event
        timers.delete(handle)
        now = at
        callback()
      }
      now = target
    },
    setUpdateHours(value) {
      updateHours = value
      context.syncAutomaticUpdateCheck?.()
    },
    dispose() {
      context.disposed = true
      for (const effect of effects) effect?.()
    },
  }
}

test('announcement polls leave the six-hour update schedule alone', () => {
  const clock = clockFixture()
  clock.advanceTo(startupDelay)
  assert.deepEqual(clock.checks, [startupDelay])
  clock.advanceTo(30 * minute)
  assert.deepEqual(clock.feeds, [12_000, 30 * minute])
  assert.deepEqual(clock.checks, [startupDelay])
  clock.advanceTo(startupDelay + 6 * hour)
  assert.deepEqual(clock.checks, [startupDelay, startupDelay + 6 * hour])
})

test('a slower announcement feed does not delay hourly update checks', () => {
  const clock = clockFixture({ updateHours: 1, feedMinutes: 120 })
  clock.advanceTo(startupDelay + hour)
  assert.deepEqual(clock.feeds, [12_000])
  assert.deepEqual(clock.checks, [startupDelay, startupDelay + hour])
})

test('settings changes reschedule the next check and zero stops checks', () => {
  const clock = clockFixture({ updateHours: 0 })
  clock.advanceTo(2 * minute)
  assert.deepEqual(clock.checks, [])
  clock.setUpdateHours(6)
  clock.advanceTo(2 * minute + 1)
  assert.deepEqual(clock.checks, [2 * minute + 1])
  clock.setUpdateHours(1)
  clock.advanceTo(2 * minute + 1 + hour)
  assert.deepEqual(clock.checks, [2 * minute + 1, 2 * minute + 1 + hour])
  clock.setUpdateHours(0)
  clock.advanceTo(24 * hour)
  assert.equal(clock.checks.length, 2)
})

test('managed installs and disposed timers never start an automatic check', () => {
  const managed = clockFixture({ managed: true })
  managed.advanceTo(8 * hour)
  assert.deepEqual(managed.checks, [])
  assert.deepEqual(managed.feeds, [])

  const disposed = clockFixture({ updateHours: 1 })
  disposed.advanceTo(startupDelay)
  disposed.dispose()
  disposed.setUpdateHours(1)
  disposed.advanceTo(8 * hour)
  assert.deepEqual(disposed.checks, [startupDelay])
})

test('periods above the Node timer limit do not schedule a premature check', () => {
  const clock = clockFixture({ feedMinutes: 500, updateHours: 700 })
  clock.advanceTo(startupDelay + 0x7fffffff + 1)
  assert.deepEqual(clock.checks, [startupDelay])
  clock.advanceTo(startupDelay + 700 * hour)
  assert.deepEqual(clock.checks, [startupDelay, startupDelay + 700 * hour])
})

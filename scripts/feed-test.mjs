/**
 * End-to-end tests for the announcement feed, against a local HTTP server that
 * stands in for the repository (so the test never touches the network).
 *
 * Covers: parsing and validation, expired/pinned handling, source failover,
 * cached-copy survival on failure, arrival detection (only genuinely new items
 * fire `onArrival`, and a fresh install stays silent), ack bookkeeping, and the
 * owner's feedUrl override.
 *
 * Run: node scripts/feed-test.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { parseFeed, releaseAnnouncement, fetchFeed, sortItems, AnnouncementFeed, DEFAULT_FEED_SOURCES } from '../src/feed.js'
// Controlled stand-ins for the shipped defaults: the suite must never reach
// the real GitHub sources (they answer 200 now that the repository is public).
const CONTROLLED_DEFAULTS = ['http://127.0.0.1:1/never.json']

let failures = 0
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}
const checkAsync = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}

const NOW = Date.parse('2026-09-25T12:00:00Z')
const item = overrides => ({ id: 'a-1', title: 'Hello', level: 'info', html: '<p>hi</p>', createdAt: '2026-09-25T00:00:00Z', ...overrides })

// ── parsing ──────────────────────────────────────────────────────────────────
check('upgrade notes match the exact OFM release, never a newer or unrelated announcement', () => {
  const release = version => ({ url: 'https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/tag/v' + version })
  const rows = [
    item({ level: 'update', link: release('3.1.10'), html: 'newer' }),
    item({ link: release('3.1.1'), html: 'unrelated' }),
    item({ level: 'update', link: release('3.1.1'), html: 'match' }),
  ]
  assert.equal(releaseAnnouncement(rows, '3.1.1'), 'match')
  assert.equal(releaseAnnouncement(rows, '3.1.0'), '')
})

check('valid feed parses', () => {
  const feed = parseFeed({ announcements: [item(), item({ id: 'a-2', level: 'urgent', pinned: true })] }, NOW)
  assert.equal(feed.announcements.length, 2)
  assert.equal(feed.announcements[0].id, 'a-2', 'pinned must sort first')
})
check('pinned beats recency, recency beats order', () => {
  const rows = parseFeed({ announcements: [item({ id: 'old', createdAt: '2026-01-01T00:00:00Z' }), item({ id: 'new', createdAt: '2026-09-24T00:00:00Z' })] }, NOW).announcements
  assert.equal(sortItems(rows)[0].id, 'new')
})
check('malformed documents rejected as a whole', () => {
  assert.throws(() => parseFeed(null, NOW))
  assert.throws(() => parseFeed([], NOW))
  assert.throws(() => parseFeed({ announcements: 'no' }, NOW))
})
check('bad rows skipped, good rows kept', () => {
  const feed = parseFeed({ announcements: [null, 'x', item({ id: '' }), item({ title: '' }), item(), item({ id: 'dup' }), item({ id: 'dup', title: 'again' })] }, NOW)
  assert.equal(feed.announcements.length, 2, 'one good + one dup')
})
check('expired items are dropped', () => {
  const feed = parseFeed({ announcements: [item({ expiresAt: '2026-09-20T00:00:00Z' }), item({ id: 'live', expiresAt: '2026-10-01T00:00:00Z' })] }, NOW)
  assert.deepEqual(feed.announcements.map(row => row.id), ['live'])
})
check('holdSeconds: kept in range, clamped/absent outside it', () => {
  const feed = parseFeed({ announcements: [
    item({ id: 'h-3', holdSeconds: 3 }),
    item({ id: 'h-0', holdSeconds: 0 }),
    item({ id: 'h-31', holdSeconds: 31 }),
    item({ id: 'h-neg', holdSeconds: -2 }),
    item({ id: 'h-frac', holdSeconds: 2.5 }),
    item({ id: 'h-str', holdSeconds: '3' }),
  ] }, NOW)
  const holdOf = id => feed.announcements.find(row => row.id === id)?.holdSeconds
  assert.equal(holdOf('h-3'), 3)
  assert.equal(holdOf('h-0'), undefined, '0 carries no field')
  assert.equal(holdOf('h-31'), undefined, 'above the 30s ceiling is dropped')
  assert.equal(holdOf('h-neg'), undefined)
  assert.equal(holdOf('h-frac'), undefined)
  assert.equal(holdOf('h-str'), undefined)
})

check('unknown level falls back to info; overlong html row dropped', () => {
  const feed = parseFeed({ announcements: [item({ level: 'shout' })] }, NOW)
  assert.equal(feed.announcements[0].level, 'info')
  const dropped = parseFeed({ announcements: [{ id: 'x', title: 't', html: '<p>' + 'y'.repeat(200 * 1024) + '</p>' }] }, NOW)
  assert.equal(dropped.announcements.length, 0)
})
check('the caps count bytes, not UTF-16 units', () => {
  // 40 000 CJK characters are 120 000 UTF-8 bytes — 25% over the 96 KiB item cap
  // the constant's name promises, while `html.length` still reads 40 000. The
  // product's first language is Chinese, so this is the common case, not a
  // corner one.
  const overCap = '内'.repeat(40_000)
  assert.equal(Buffer.byteLength(overCap, 'utf8'), 120_000)
  assert.equal(parseFeed({ announcements: [{ id: 'cjk', title: 't', html: overCap }] }, NOW).announcements.length, 0,
    'a body past the byte cap was kept because its character count was under it')
  const underCap = '内'.repeat(32_000) // 96 000 bytes, under the 96 KiB cap
  assert.equal(parseFeed({ announcements: [{ id: 'cjk-ok', title: 't', html: underCap }] }, NOW).announcements.length, 1)
})
check('link objects must be http(s)', () => {
  const feed = parseFeed({ announcements: [item({ link: { url: 'javascript:alert(1)' } }), item({ id: 'b', link: { url: 'https://ok.example/x', label: 'doc' } })] }, NOW)
  const withLink = feed.announcements.filter(row => row.link !== undefined)
  assert.equal(withLink.length, 1)
  assert.equal(withLink[0].link.label, 'doc')
})

// ── transport: a local "repository" ─────────────────────────────────────────
const goodFeed = JSON.stringify({ announcements: [item({ id: 'one', pinned: true }), item({ id: 'two' })] })
const newerFeed = JSON.stringify({ announcements: [...JSON.parse(goodFeed).announcements, item({ id: 'fresh', title: 'New!' })] })
const badFeed = '{"announcements": "not an array"}'
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/good.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(goodFeed); return }
  if (url.pathname === '/newer.json') { res.writeHead(200); res.end(newerFeed); return }
  if (url.pathname === '/empty.json') { res.writeHead(200); res.end('{"announcements":[]}'); return }
  if (url.pathname === '/bad.json') { res.writeHead(200); res.end(badFeed); return }
  if (url.pathname === '/boom.json') { res.writeHead(500); res.end('no'); return }
  if (url.pathname === '/slow.json') { setTimeout(() => { res.writeHead(200); res.end(goodFeed) }, 3000); return }
  if (url.pathname === '/huge.json') {
    // 200 000 CJK characters = 600 000 bytes: over the 512 KiB document cap by
    // bytes, under it by character count (which is how the cap used to be read).
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(`{"announcements":[],"pad":"${'内'.repeat(200_000)}"}`)
    return
  }
  res.writeHead(404); res.end()
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

await checkAsync('fetchFeed tries sources in order', async () => {
  const { feed, source } = await fetchFeed([`${base}/boom.json`, `${base}/good.json`])
  assert.equal(source, `${base}/good.json`)
  assert.equal(feed.announcements.length, 2)
})
await checkAsync('fetchFeed throws when every source fails', async () => {
  await assert.rejects(() => fetchFeed([`${base}/boom.json`, `${base}/nope.json`]))
})
await checkAsync('a document past the byte cap is refused, not parsed', async () => {
  await assert.rejects(() => fetchFeed([`${base}/huge.json`]), /no feed source answered/)
})
await checkAsync('a malformed feed is not accepted, next source wins', async () => {
  const { feed } = await fetchFeed([`${base}/bad.json`, `${base}/good.json`])
  assert.equal(feed.announcements.length, 2)
})

await checkAsync('watcher: first poll on a fresh install stays silent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const arrivals = []
  const feedStore = new AnnouncementFeed({
    settings: () => ({ feedUrl: `${base}/good.json` }),
    cacheFile: path.join(dir, 'feed.json'),
    onArrival: items => arrivals.push(...items),
    defaultSources: CONTROLLED_DEFAULTS,
  })
  feedStore.load()
  assert.equal(feedStore.neverFetched, true)
  await feedStore.poll()
  assert.equal(arrivals.length, 0, 'fresh install must not toast the whole backlog')
  assert.equal(feedStore.view({}).items.length, 2)
  fs.rmSync(dir, { recursive: true, force: true })
})
await checkAsync('watcher: only genuinely new items arrive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const arrivals = []
  const feedStore = new AnnouncementFeed({
    settings: () => ({ feedUrl: `${base}/good.json` }),
    cacheFile: path.join(dir, 'feed.json'),
    onArrival: items => arrivals.push(...items),
    defaultSources: CONTROLLED_DEFAULTS,
  })
  feedStore.load()
  await feedStore.poll()
  assert.equal(arrivals.length, 0)
  // the repository published a new announcement
  feedStore.deps.settings = () => ({ feedUrl: `${base}/newer.json` })
  await feedStore.poll()
  assert.deepEqual(arrivals.map(row => row.id), ['fresh'])
  assert.equal(feedStore.view({}).unread, 3)
  assert.equal(feedStore.view({ ackedIds: ['fresh', 'one', 'two'] }).unread, 0)
  fs.rmSync(dir, { recursive: true, force: true })
})
await checkAsync('watcher: cache survives a failed poll', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const cacheFile = path.join(dir, 'feed.json')
  const feedStore = new AnnouncementFeed({
    settings: () => ({ feedUrl: `${base}/good.json` }),
    cacheFile,
    onArrival: () => {},
    defaultSources: CONTROLLED_DEFAULTS,
  })
  feedStore.load()
  await feedStore.poll()
  feedStore.deps.settings = () => ({ feedUrl: `${base}/boom.json` })
  await feedStore.poll()
  assert.equal(feedStore.view({}).items.length, 2, 'cached items still served')
  assert.ok(feedStore.view({}).error !== '', 'the failure is surfaced')
  // and the cache was persisted, so a restart keeps serving it
  const reborn = new AnnouncementFeed({ settings: () => ({}), cacheFile, onArrival: () => {} })
  reborn.load()
  assert.equal(reborn.view({}).items.length, 2)
  assert.equal(reborn.view({}).source, `${base}/good.json`)
  fs.rmSync(dir, { recursive: true, force: true })
})
await checkAsync('mirror shrink and restart never announce previously seen ids again (#406)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-mirror-'))
  try {
    let source = `${base}/newer.json`
    const arrivals = []
    const deps = { settings: () => ({ feedUrl: source }), cacheFile: path.join(dir, 'feed.json'),
      onArrival: items => arrivals.push(...items), defaultSources: CONTROLLED_DEFAULTS }
    const store = new AnnouncementFeed(deps)
    store.load()
    await store.poll()
    source = `${base}/good.json`
    await store.poll()
    assert.equal(store.view({}).items.length, 2, 'the visible feed follows the current source')
    source = `${base}/newer.json`
    await store.poll()
    assert.deepEqual(arrivals, [], 'source recovery cannot replay an arrival')
    source = `${base}/empty.json`
    await store.poll()
    const reborn = new AnnouncementFeed(deps)
    reborn.load()
    source = `${base}/newer.json`
    await reborn.poll()
    assert.deepEqual(arrivals, [], 'seen ids survive a restart while the mirror is empty')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
await checkAsync('an initially empty feed still announces its first subsequent item', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-empty-'))
  try {
    let source = `${base}/empty.json`
    const arrivals = []
    const store = new AnnouncementFeed({
      settings: () => ({ feedUrl: source }), cacheFile: path.join(dir, 'feed.json'),
      onArrival: items => arrivals.push(...items), defaultSources: CONTROLLED_DEFAULTS,
    })
    store.load()
    await store.poll()
    source = `${base}/good.json`
    await store.poll()
    assert.deepEqual(arrivals.map(row => row.id), ['one', 'two'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
await checkAsync('watcher: concurrent polls share one request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const feedStore = new AnnouncementFeed({ settings: () => ({ feedUrl: `${base}/good.json` }), cacheFile: path.join(dir, 'f.json'), onArrival: () => {}, defaultSources: CONTROLLED_DEFAULTS })
  feedStore.load()
  const [a, b] = await Promise.all([feedStore.poll(), feedStore.poll()])
  assert.equal(a, b, 'same in-flight promise')
  fs.rmSync(dir, { recursive: true, force: true })
})
check('owner override is consulted first, {repo} expands', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const store = new AnnouncementFeed({ settings: () => ({ feedUrl: 'https://my.example/{repo}/feed.json' }), cacheFile: path.join(dir, 'f.json'), onArrival: () => {} })
  const sources = store.sources()
  assert.equal(sources[0], 'https://my.example/Ebony-Vinyl/dsh-our-free-model/feed.json')
  assert.ok(DEFAULT_FEED_SOURCES.every(source => sources.includes(source)), 'defaults stay as fallback')
  assert.equal(DEFAULT_FEED_SOURCES.some(source => source.includes('/master/')), false, 'defaults do not probe the removed master ref')
  fs.rmSync(dir, { recursive: true, force: true })
})
check('a plaintext, non-loopback override is refused (issue #19)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const logs = []
  const store = new AnnouncementFeed({ settings: () => ({ feedUrl: 'http://lan.example/feed.json' }), cacheFile: path.join(dir, 'f.json'), log: message => logs.push(message) })
  assert.deepEqual(store.sources(), DEFAULT_FEED_SOURCES, 'the override never reaches the source list')
  assert.ok(logs.some(message => message.includes('feedUrl')), 'the refusal is said out loud')
  fs.rmSync(dir, { recursive: true, force: true })
})
check('an override with embedded credentials is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const store = new AnnouncementFeed({ settings: () => ({ feedUrl: 'https://user:pass@example.com/feed.json' }), cacheFile: path.join(dir, 'f.json') })
  assert.deepEqual(store.sources(), DEFAULT_FEED_SOURCES)
  fs.rmSync(dir, { recursive: true, force: true })
})
check('a loopback http override stays allowed for local mirrors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const store = new AnnouncementFeed({ settings: () => ({ feedUrl: 'http://127.0.0.1:8099/announcements.json' }), cacheFile: path.join(dir, 'f.json') })
  assert.equal(store.sources()[0], 'http://127.0.0.1:8099/announcements.json')
  fs.rmSync(dir, { recursive: true, force: true })
})
check('a hostname that merely starts with 127. is not loopback', () => {
  // The plaintext exception exists because a loopback request never leaves the
  // machine. `127.0.0.1.evil.example` is a name, not an address: it resolves
  // wherever its owner points it, so the prefix test carried the http override
  // off the machine and the exception with it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  for (const feedUrl of ['http://127.0.0.1.evil.example/feed.json', 'http://127.example.com/x.json']) {
    const store = new AnnouncementFeed({ settings: () => ({ feedUrl }), cacheFile: path.join(dir, 'f.json'), log: () => {} })
    assert.deepEqual(store.sources(), DEFAULT_FEED_SOURCES, `${feedUrl} must be refused`)
  }
  // A real 127/8 address is still loopback, whatever the last octet.
  const store = new AnnouncementFeed({ settings: () => ({ feedUrl: 'http://127.9.8.7:8099/a.json' }), cacheFile: path.join(dir, 'f.json') })
  assert.equal(store.sources()[0], 'http://127.9.8.7:8099/a.json')
  fs.rmSync(dir, { recursive: true, force: true })
})

check('an announcement that expires while the process runs stops rendering (view recheck)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-'))
  const store = new AnnouncementFeed({ settings: () => ({}), cacheFile: path.join(dir, 'f.json'), onArrival: () => {}, defaultSources: CONTROLLED_DEFAULTS })
  store.load()
  // parseFeed only filters on ingest; a cache that outlives its expiry has to
  // drop the item at read time, not whenever the next poll happens to land.
  store.cache.announcements = [
    item({ id: 'gone', expiresAt: Date.now() - 60_000 }),
    item({ id: 'kept', expiresAt: Date.now() + 60_000 }),
    item({ id: 'plain' }),
  ]
  assert.deepEqual(store.view({}).items.map(row => row.id), ['kept', 'plain'], 'expired item filtered at read time')
  assert.equal(store.view({}).unread, 2)
  assert.equal(store.view({ ackedIds: ['kept'] }).unread, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

// A retracted announcement cannot reach an install that already cached the
// item: the cache is a snapshot of the old document, so it carries no
// `expiresAt` to filter on and the urgent modal keeps opening on every visit.
// The fix bounds the right to interrupt at the consumer instead of trusting a
// snapshot indefinitely.
check('a stale cache keeps the entry but loses the right to interrupt (retraction reaches old caches)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feed-stale-'))
  const cacheFile = path.join(dir, 'f.json')
  const write = fetchedAt => fs.writeFileSync(cacheFile, JSON.stringify({
    fetchedAt, source: 'raw',
    // Exactly the shape an install would hold: no expiresAt, because the
    // retraction had not been written yet when this copy was fetched.
    announcements: [item({ id: 'retracted', level: 'urgent', holdSeconds: 5 }), item({ id: 'normal' })],
  }))
  const open = () => {
    const store = new AnnouncementFeed({ settings: () => ({}), cacheFile, onArrival: () => {}, defaultSources: CONTROLLED_DEFAULTS })
    store.load()
    return store.view({}).items
  }

  // Fresh copy: the urgent item is allowed to interrupt.
  write(Date.now())
  assert.equal(open().find(row => row.id === 'retracted').muted, undefined, 'a fresh snapshot still raises the modal')
  assert.equal(open().find(row => row.id === 'normal').muted, undefined, 'non-urgent rows are never muted')

  // One hour old: still inside the window, still allowed (absorbs one missed poll).
  write(Date.now() - 60 * 60_000)
  assert.equal(open().find(row => row.id === 'retracted').muted, undefined)

  // Past the window: listed, but muted — this is what stops a retracted
  // announcement from interrupting forever on an unreachable network.
  write(Date.now() - 3 * 60 * 60_000)
  const stale = open()
  assert.ok(stale.some(row => row.id === 'retracted'), 'the entry is still listed; only the interruption is withheld')
  assert.equal(stale.find(row => row.id === 'retracted').muted, true, 'a stale snapshot may not open a full-screen modal')
  assert.equal(stale.find(row => row.id === 'normal').muted, undefined, 'muting is scoped to urgent rows')

  // A cache that never completed a poll is not trustworthy either.
  write(0)
  assert.equal(open().find(row => row.id === 'retracted').muted, true, 'never-fetched cache cannot interrupt')
  fs.rmSync(dir, { recursive: true, force: true })
})

server.close()
if (failures === 0) console.log('feed-test: OK')
else { console.error(`feed-test: ${failures} failure(s)`); process.exit(1) }

/**
 * Release announcement tests.
 *
 * Manual announcement feeds are retired. Announcements are created only after
 * an installed version changes, from the GitHub release/tag artifact for that
 * exact version, and release copy must not name model upstream channels.
 *
 * Run: node scripts/feed-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ReleaseAnnouncementStore, fetchFeed, fetchReleaseIntro, parseFeed, releaseAnnouncementItem,
} from '../src/feed.js'
import {
  RELEASE_REPOSITORY, fetchReleaseNotes, releaseNotesPubliclyAllowed, releaseNotesToHtml,
} from '../packages/standalone/release-notes.mjs'

let failures = 0
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}
const checkAsync = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}
const text = (body, status = 200) => new Response(body, { status })
const json = (body, status = 200) => Response.json(body, { status })

const rawV = `https://raw.githubusercontent.com/${RELEASE_REPOSITORY}/refs/tags/v3.1.5/docs/releases/v3.1.5.md`
const rawLegacy = `https://raw.githubusercontent.com/${RELEASE_REPOSITORY}/refs/tags/v3.1.5/docs/releases/3.1.5.md`
const cdnV = `https://cdn.jsdelivr.net/gh/${RELEASE_REPOSITORY}@v3.1.5/docs/releases/v3.1.5.md`
const api = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/tags/v3.1.5`

check('the manual announcement feed is empty', () => {
  const feed = JSON.parse(fs.readFileSync(new URL('../feed/announcements.json', import.meta.url), 'utf8'))
  assert.deepEqual(feed.announcements, [])
})

check('legacy feed items use the UTF-8 byte limit', () => {
  const html = '内'.repeat(32 * 1024)
  const rows = parseFeed({ announcements: [
    { id: 'at-limit', title: 'OK', html },
    { id: 'too-large', title: 'Large', html: html + '!' },
  ] })
  assert.deepEqual(rows.announcements.map(row => row.id), ['at-limit'])
})

await checkAsync('oversized legacy feed stops reading and falls back to the next source', async () => {
  let cancelled = false
  const large = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(JSON.stringify({ announcements: [], pad: '内'.repeat(200_000) })))
    },
    pull(controller) { controller.close() },
    cancel() { cancelled = true; return new Promise(() => {}) },
  }, { highWaterMark: 0 }))
  const fetchImpl = async url => url === 'large' ? large : text('\uFEFF{"announcements":[]}')
  const result = await fetchFeed(['large', 'small'], { fetchImpl })
  assert.equal(result.source, 'small')
  assert.equal(cancelled, true)
})

await checkAsync('legacy feed byte limit applies to text-only transports', async () => {
  const prefix = '{"announcements":[],"pad":"'
  const suffix = '"}'
  const pad = '😀'.repeat(Math.floor((512 * 1024 - prefix.length - suffix.length) / 4))
  const fetchImpl = async url => ({ ok: true, text: async () => prefix + pad + (url === 'large' ? '😀' : '') + suffix })
  const result = await fetchFeed(['large', 'small'], { fetchImpl })
  assert.equal(result.source, 'small')
})

check('release Markdown is escaped and rendered safely', () => {
  const html = releaseNotesToHtml('# OFM v3.1.5\n\n修复 **问题**。\n\n- 第一项\n- `code` [说明](https://example.com/a?x=1&y=2)\n\n<script>alert(1)</script>')
  assert.match(html, /<h2>OFM v3\.1\.5<\/h2>/)
  assert.match(html, /<strong>问题<\/strong>/)
  assert.match(html, /<li><code>code<\/code> <a href="https:\/\/example\.com\/a\?x=1&amp;y=2"/)
  assert.equal(html.includes('<script>'), false)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
})

check('inline code is literal and continuation lines stay inside the list item', () => {
  assert.equal(
    releaseNotesToHtml('`a **b** c` and `[x](https://example.com)`'),
    '<p><code>a **b** c</code> and <code>[x](https://example.com)</code></p>',
  )
  assert.equal(
    releaseNotesToHtml('**修复 `--flag` 的问题**'),
    '<p><strong>修复 <code>--flag</code> 的问题</strong></p>',
  )
  assert.equal(
    releaseNotesToHtml('[`--flag` 说明](https://example.com/docs)'),
    '<p><a href="https://example.com/docs" target="_blank" rel="noopener noreferrer"><code>--flag</code> 说明</a></p>',
  )
  assert.equal(releaseNotesToHtml('\u00000\u0000 `x`'), '<p>0 <code>x</code></p>')
  assert.equal(
    releaseNotesToHtml('- 第一项\n  续行 **重点**\n- 第二项'),
    '<ul><li>第一项<br>续行 <strong>重点</strong></li><li>第二项</li></ul>',
  )
  assert.equal(releaseNotesToHtml('## v3.1.6 ##'), '<h3>v3.1.6</h3>')
})

check('release copy rejects upstream model channel names', () => {
  assert.equal(releaseNotesPubliclyAllowed('修复上下文窗口和限流分类。'), true)
  assert.equal(releaseNotesPubliclyAllowed('由 Dahl Inference 提供服务。'), false)
  assert.equal(releaseNotesPubliclyAllowed('NVIDIA 模型渠道说明。'), false)
  assert.equal(releaseNotesPubliclyAllowed('TRAE 渠道上下文修复。'), false)
  assert.equal(releaseNotesPubliclyAllowed('Kilo 免费池调整。'), false)
  assert.equal(releaseNotesPubliclyAllowed('EAC 模型维护。'), false)
})

await checkAsync('release notes prefer the immutable tag artifact', async () => {
  const calls = []
  const result = await fetchReleaseNotes('v3.1.5', {
    fetchImpl: async url => {
      calls.push(url)
      if (url === rawV) return text('# OFM v3.1.5\n\n这一版修复了连接问题。')
      return text('', 404)
    },
  })
  assert.equal(result.source, rawV)
  assert.deepEqual(calls, [rawV])
  assert.match(result.html, /<h2>OFM v3\.1\.5<\/h2>/)
})

await checkAsync('legacy release filename and mirrors remain valid fallbacks', async () => {
  const legacy = await fetchReleaseNotes('v3.1.5', {
    fetchImpl: async url => url === rawLegacy
      ? text('旧文件名正文')
      : text('', 404),
  })
  assert.equal(legacy.source, rawLegacy)
  const mirrored = await fetchReleaseNotes('v3.1.5', {
    fetchImpl: async url => url === cdnV
      ? text('镜像正文')
      : text('', 404),
  })
  assert.equal(mirrored.source, cdnV)
  assert.equal(mirrored.notes, '镜像正文')
})

await checkAsync('the exact GitHub Release body is the final artifact fallback', async () => {
  const result = await fetchReleaseNotes('v3.1.5', {
    fetchImpl: async url => url === api
      ? json({ tag_name: 'v3.1.5', draft: false, prerelease: false, body: '# v3.1.5\n\nRelease API 正文', published_at: '2026-12-19T06:40:00Z' })
      : text('', 404),
  })
  assert.equal(result.source, api)
  assert.equal(result.notes, '# v3.1.5\n\nRelease API 正文')
  assert.equal(result.publishedAt, Date.parse('2026-12-19T06:40:00Z'))
})

await checkAsync('HTML error pages and forbidden channel names are rejected', async () => {
  const htmlPage = await fetchReleaseNotes('v3.1.5', {
    fetchImpl: async () => text('<html>gateway error</html>'),
  })
  assert.equal(htmlPage, null)
  const forbidden = await fetchReleaseNotes('v3.1.5', {
    fetchImpl: async url => url === rawV
      ? text('# v3.1.5\n\n由 Dahl Inference 提供。')
      : url === api
        ? json({ tag_name: 'v3.1.5', body: '# v3.1.5\n\nNVIDIA channel' })
        : text('', 404),
  })
  assert.equal(forbidden, null)
})

check('release announcement shape has no channel field and keeps the exact-version link', () => {
  const item = releaseAnnouncementItem({
    version: '3.1.5', html: '<p>更新</p>', publishedAt: Date.parse('2026-12-19T06:40:00Z'),
  })
  assert.equal(item.id, 'release-v3.1.5')
  assert.equal(item.title, 'v3.1.5 更新说明')
  assert.equal(item.level, 'update')
  assert.equal(item.link.url, `https://github.com/${RELEASE_REPOSITORY}/releases/tag/v3.1.5`)
  assert.equal(JSON.stringify(item).toLowerCase().includes('nvidia'), false)
})

await checkAsync('fresh installs stay silent until a version actually updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-release-ann-'))
  try {
    let calls = 0
    const store = new ReleaseAnnouncementStore({
      cacheFile: path.join(dir, 'release-announcements.json'),
      fetchIntro: async () => { calls += 1; return null },
    })
    store.load()
    await store.refresh()
    assert.equal(calls, 0)
    assert.equal(store.view().items.length, 0)
    assert.equal(store.pendingVersion, '')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await checkAsync('a version update fetches and persists its GitHub artifact introduction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-release-ann-'))
  const cacheFile = path.join(dir, 'release-announcements.json')
  try {
    const arrivals = []
    const observed = []
    const store = new ReleaseAnnouncementStore({
      cacheFile,
      fetchIntro: async (version, options) => {
        observed.push({ version, aborted: options?.signal?.aborted === true })
        return { version, html: '<p>版本介绍</p>', source: rawV }
      },
      onArrival: items => arrivals.push(...items),
    })
    store.load()
    assert.equal(store.noteUpdate('3.1.5'), '3.1.5')
    assert.deepEqual(observed, [])
    const result = await store.refresh()
    assert.deepEqual(observed, [{ version: '3.1.5', aborted: false }])
    assert.deepEqual(result.arrived.map(row => row.id), ['release-v3.1.5'])
    assert.deepEqual(arrivals.map(row => row.id), ['release-v3.1.5'])
    assert.equal(store.pendingVersion, '')
    assert.equal(store.view().unread, 1)
    await store.refresh()
    assert.deepEqual(arrivals.map(row => row.id), ['release-v3.1.5'], 'one announcement per updated version')
    assert.equal(fs.existsSync(cacheFile), true)

    const reborn = new ReleaseAnnouncementStore({ cacheFile, fetchIntro: async () => { throw new Error('must not fetch') } })
    reborn.load()
    assert.equal(reborn.pendingVersion, '')
    assert.equal(reborn.view({ ackedIds: ['release-v3.1.5'] }).unread, 0)
    assert.equal(reborn.view().items[0].title, 'v3.1.5 更新说明')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await checkAsync('failed introduction fetch keeps the update pending for retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-release-ann-'))
  try {
    let attempts = 0
    const store = new ReleaseAnnouncementStore({
      cacheFile: path.join(dir, 'release-announcements.json'),
      fetchIntro: async version => {
        attempts += 1
        if (attempts === 1) throw new Error('offline')
        return { version, html: '<p>重试成功</p>', source: rawV }
      },
    })
    store.load()
    store.noteUpdate('3.1.5')
    await store.refresh()
    assert.equal(store.pendingVersion, '3.1.5')
    assert.equal(store.view().items.length, 0)
    assert.match(store.view().error, /offline/)
    await store.refresh()
    assert.equal(store.pendingVersion, '')
    assert.equal(store.view().items.length, 1)
    assert.equal(store.view().error, '')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await checkAsync('legacy manual announcements in a cache file are ignored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-release-ann-'))
  const cacheFile = path.join(dir, 'release-announcements.json')
  try {
    fs.writeFileSync(cacheFile, JSON.stringify({
      fetchedAt: 1, source: 'legacy', pendingVersion: '',
      announcements: [{
        id: 'manual-warning', title: 'EAC Dahl notice', level: 'warn',
        html: '<p>NVIDIA / Dahl</p>', createdAt: 1,
      }],
    }))
    const store = new ReleaseAnnouncementStore({ cacheFile, fetchIntro: async () => null })
    store.load()
    assert.deepEqual(store.view().items, [])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await checkAsync('fetchReleaseIntro returns the store-ready artifact shape', async () => {
  const intro = await fetchReleaseIntro('3.1.5', {
    fetchImpl: async url => url === rawV
      ? text('# OFM v3.1.5\n\n更新正文')
      : text('', 404),
  })
  assert.equal(intro.version, '3.1.5')
  assert.equal(intro.id, 'release-v3.1.5')
  assert.match(intro.html, /更新正文/)
})

if (failures === 0) console.log('feed-test: OK')
else { console.error(`feed-test: ${failures} failure(s)`); process.exit(1) }

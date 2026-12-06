// Real end-to-end: a live native store, a live market, and one real install.
//
// This is not a unit test. It boots the production candidate (built from the
// shipped bundle plus the official market sources), serves the market through
// the real `createApiRoutes`, and installs one market package the store does not
// already own — through the market's own install route.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const OUT = 'D:/tmp/e2e-live.json'
const log = []
const say = (...args) => { log.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); fs.writeFileSync(OUT, JSON.stringify(log, null, 2)) }

process.env.SystemRoot ??= 'C:\\Windows'

const { createApiRoutes } = await import('../index.js')
const { createExtensionRuntime } = await import('../src/extensions.js')
const { createProductionNativeCandidate } = await import('../src/plugin-platform/production.mjs')
const { CANDIDATE_CAPABILITIES } = await import('../src/plugin-platform/candidate.mjs')

const dataDir = 'D:/tmp/ofm-live'
fs.rmSync(dataDir, { recursive: true, force: true })
fs.mkdirSync(dataDir, { recursive: true })

let candidate
try {
  say('building the native candidate…')
  candidate = await createProductionNativeCandidate({
    dataDir: path.join(dataDir, 'native-product'),
    logger: { warn(){}, info(){}, log(){} },
  })
  say('candidate purpose:', candidate.purpose)

  const extensions = createExtensionRuntime({
    dataDir,
    logger: { warn(){}, info(){}, log(){} },
    hostVersion: '2.9.3',
    nativeHost: CANDIDATE_CAPABILITIES,
  })

  // `createProductionNativeCandidate` returns a config object, not a live host:
  // the routes need the opened candidate, which is what `openCandidateHost`
  // produces in the real product.
  const { openCandidateHost } = await import('../src/plugin-platform/candidate.mjs')
  const ready = openCandidateHost({ directory: path.join(dataDir, 'native-product'), options: candidate, extensions, ready: extensions.init(), hostVersion: '2.9.3' })

  const settings = { get: () => ({}), update: () => {}, flush: () => {} }
  const handler = createApiRoutes({ settings, extensions, nativeCandidate: ready })

  const server = http.createServer((req, res) => { void handler(req, res).catch(error => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: String(error?.message ?? error) }))
  }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  say('serving on', base)

  const get = async p => (await fetch(base + p)).json()
  const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() } }

  let ext
  for (let i = 0; i < 40; i++) {
    ext = await get('/api/our-free-model/extensions')
    const rows = ext.registry?.plugins?.length ?? 0
    if (rows > 0) { say('market rows:', String(rows), 'after', String(i), 'polls'); break }
    await new Promise(r => setTimeout(r, 3000))
  }
  say('native block available:', String(ext.native?.available))
  say('store owns:', String((ext.native?.packages ?? []).length), 'packages')

  const rows = ext.registry?.plugins ?? []
  const nativeRows = rows.filter(r => r.nativeArtifact !== undefined)
  say('native rows in market:', String(nativeRows.length))
  const owned = new Set((ext.native?.packages ?? []).map(p => p.id))
  const fresh = nativeRows.find(r => !owned.has(r.id))
  if (fresh === undefined) {
    say('VERDICT: every native row is already owned by the store — nothing fresh to install')
  } else {
    say('installing:', fresh.id, 'v' + fresh.version, 'digest', String(fresh.artifactDigest).slice(0, 16))
    const res = await post('/api/our-free-model/extensions/install', { id: fresh.id })
    say('install status:', String(res.status))
    say('install record:', res.body.record)
    say('install error:', res.body.error ?? '(none)')
    const after = await get('/api/our-free-model/extensions')
    const nowOwned = (after.native?.packages ?? []).some(p => p.id === fresh.id)
    say('store now owns', String((after.native?.packages ?? []).length), 'packages')
    say('VERDICT installed-through-market-route:', String(nowOwned))
  }
  server.close()
} catch (error) {
  say('ERROR:', error?.code ?? '', String(error?.message ?? error).slice(0, 600))
} finally {
  say('DONE')
  try { await candidate?.close?.() } catch {}
}

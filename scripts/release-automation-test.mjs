/** Offline fixtures only: never creates tags or releases in the real repository. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { BETA_OBSERVATION_MS, parseReleaseTag, previousReleaseTag, checkVersions, inspectRelease, stageInstaller, collectAssets, renderNotes, publishRelease } from './release-automation.mjs'

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-release-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function write(directory, file, value) {
  const target = path.join(directory, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, typeof value === 'object' ? JSON.stringify(value) : value)
}

function versions(directory, version) {
  for (const prefix of ['', 'packages/standalone/', 'packages/desktop/']) {
    write(directory, `${prefix}package.json`, { version })
    write(directory, `${prefix}package-lock.json`, { version, packages: { '': { version } } })
  }
  write(directory, 'packages/desktop/src-tauri/tauri.conf.json', { version })
  write(directory, 'packages/desktop/src-tauri/Cargo.toml', `[package]\nname = "ofm-desktop"\nversion = "${version}"\n`)
  write(directory, 'packages/desktop/src-tauri/Cargo.lock', `[[package]]\nname = "ofm-desktop"\nversion = "${version}"\n`)
}

function assets(directory, version) {
  for (const name of [`dsh-our-free-model-${version}.tgz`, `ebony-vinyl-dsh-our-free-model-${version}.tgz`, `Our.Free.Model_${version}_x64-setup.exe`, `Our.Free.Model_${version}_aarch64.dmg`]) write(directory, name, `fixture ${name}`)
}

test('strict release tags and channel-specific changelog baselines', () => {
  const tags = ['v1.9.0', 'v1.10.0', 'v1.10.0-macos-unofficial', 'macos-v1.10.0-unofficial', 'v1.11.0-rc.1', 'v1.11.0-rc.2', 'v1.11.0-rc.10', 'v2.0.0-rc.1']
  for (const invalid of ['v01.2.3', '1.2.3', 'v1.2.3-beta.0', 'v1.2.3-rc.0', 'v1.2.3-rc.01', 'v1.2.3+meta', 'v1.2.3\n']) assert.throws(() => parseReleaseTag(invalid))
  assert.equal(previousReleaseTag(tags, parseReleaseTag('v1.11.0')), 'v1.10.0')
  assert.equal(previousReleaseTag(tags, parseReleaseTag('v1.11.0-rc.11')), 'v1.11.0-rc.10')
  assert.equal(previousReleaseTag(tags, parseReleaseTag('v1.11.0-rc.1')), 'v1.10.0')
  assert.equal(previousReleaseTag([], parseReleaseTag('v1.0.0')), undefined)
  assert.equal(previousReleaseTag([...tags, 'v1.11.0-beta.20261205'], parseReleaseTag('v1.11.0-beta.20261206')), 'v1.11.0-beta.20261205')
  assert.equal(parseReleaseTag('v3.0.0-beta.20261206').channel, 'beta')
})

test('all package, lockfile, Tauri and Cargo versions must match', t => {
  const directory = fixture(t)
  versions(directory, '3.0.0-rc.1')
  checkVersions(directory, '3.0.0-rc.1')
  for (const file of ['package.json', 'package-lock.json', 'packages/standalone/package.json', 'packages/standalone/package-lock.json', 'packages/desktop/package.json', 'packages/desktop/package-lock.json', 'packages/desktop/src-tauri/tauri.conf.json']) {
    const original = fs.readFileSync(path.join(directory, file))
    const changed = JSON.parse(original)
    changed.version = '2.0.0'
    write(directory, file, changed)
    assert.throws(() => checkVersions(directory, '3.0.0-rc.1'), undefined, file)
    fs.writeFileSync(path.join(directory, file), original)
  }
  write(directory, 'packages/desktop/src-tauri/Cargo.lock', '[[package]]\nname = "ofm-desktop"\nversion = "2.0.0"\n')
  assert.throws(() => checkVersions(directory, '3.0.0-rc.1'), /Cargo lock/)
})

test('source validation pins a real tag and keeps RC commits outside main', t => {
  const directory = fixture(t)
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q', '--initial-branch=main')
  git('config', 'user.name', 'release fixture')
  git('config', 'user.email', 'release@example.invalid')
  versions(directory, '3.0.0')
  git('add', '.')
  git('commit', '-qm', 'stable fixture')
  git('tag', 'v3.0.0')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  assert.equal(inspectRelease('v3.0.0', directory).prerelease, false)
  git('switch', '-qc', 'next')
  versions(directory, '3.1.0-rc.1')
  git('add', '.')
  git('commit', '-qm', 'RC fixture')
  git('tag', 'v3.1.0-rc.1')
  git('update-ref', 'refs/remotes/origin/next', 'HEAD')
  assert.equal(inspectRelease('v3.1.0-rc.1', directory).previous, 'v3.0.0')
  assert.throws(() => inspectRelease('v3.0.0', directory), /exact tagged commit/)
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  assert.throws(() => inspectRelease('v3.1.0-rc.1', directory), /outside the stable main/)
})

test('installer staging preserves actual architecture and rejects ambiguous outputs', t => {
  const directory = fixture(t)
  versions(directory, '3.0.0-rc.1')
  const source = path.join(directory, 'bundle')
  const output = path.join(directory, 'staged')
  write(source, 'Our Free Model.dmg', 'installer')
  stageInstaller('macos', source, output, directory, 'arm64')
  assert.ok(fs.existsSync(path.join(output, 'Our.Free.Model_3.0.0-rc.1_aarch64.dmg')))
  write(source, 'extra.dmg', 'unexpected')
  assert.throws(() => stageInstaller('macos', source, output, directory, 'arm64'), /exactly one/)
  assert.throws(() => stageInstaller('windows', source, output, directory, 'arm64'), /x64 only/)
})

test('missing, empty or extra assets stop publication before any API call', t => {
  const directory = fixture(t)
  assets(directory, '3.0.0')
  assert.equal(collectAssets(directory, '3.0.0').main.length, 3)
  write(directory, 'unexpected.txt', 'extra')
  const release = { ...parseReleaseTag('v3.0.0'), sha: 'a'.repeat(40) }
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, { api: () => assert.fail('must not reach GitHub') }), /Missing, extra/)
  fs.unlinkSync(path.join(directory, 'unexpected.txt'))
  write(directory, 'Our.Free.Model_3.0.0_x64-setup.exe', '')
  assert.throws(() => collectAssets(directory, '3.0.0'), /empty/)
})

test('native New Contributors is preserved, avatars are deduplicated and bots excluded', () => {
  const release = { ...parseReleaseTag('v3.1.0-rc.1'), sha: 'a'.repeat(40), previous: 'v3.0.0' }
  const generated = "## What's Changed\n* Fix by @alice in https://github.com/fixture/repo/pull/1\n\n## New Contributors\n* @bob made their first contribution in #2\n\n**Full Changelog**: old-link"
  const notes = renderNotes(release, 'fixture/repo', generated, [{ login: 'alice', type: 'User' }, { login: 'github-actions[bot]', type: 'Bot' }])
  assert.match(notes, /## 本次更新/)
  assert.match(notes, /Fix，由 @alice 贡献/)
  assert.match(notes, /## 首次贡献者\n\* @bob 首次贡献于 #2/)
  assert.equal((notes.match(/alt="@alice"/g) ?? []).length, 1)
  assert.match(notes, /alt="@bob"/)
  assert.doesNotMatch(notes, /github-actions/)
  assert.equal((notes.match(/\*\*完整变更记录\*\*/g) ?? []).length, 1)
  assert.doesNotMatch(notes, /What's Changed|New Contributors|Full Changelog|made their first contribution|## Downloads|Source:/)
  assert.match(notes, /compare\/v3.0.0\.\.\.v3.1.0-rc.1/)
  assert.doesNotMatch(renderNotes(release, 'fixture/repo', "## What's Changed\n* Fix by @alice in #1"), /## 首次贡献者/)
})

function githubFixture(release, { corrupt = false, existing = [], newerStable = false, emptyNotes = false } = {}) {
  const records = [...existing]
  if (newerStable) records.push({ id: 100, tag_name: 'v9.0.0', prerelease: false, draft: false })
  const requests = []
  const api = (endpoint, method = 'GET', body) => {
    requests.push({ endpoint, method, body })
    if (endpoint.endsWith(`/commits/${release.tag}`)) return { sha: release.sha }
    if (endpoint.includes('/git/matching-refs/')) return []
    if (endpoint.includes('/releases?')) return structuredClone(records)
    if (endpoint.endsWith('/generate-notes')) return { body: emptyNotes ? '**Full Changelog**: https://github.com/fixture/repo/compare/v2.9.0...v3.0.0' : "## What's Changed\n* Fix by @alice in #1\n\n## New Contributors\n* @alice made their first contribution in #1" }
    if (endpoint.includes('/compare/')) return { commits: [{ sha: 'b'.repeat(40), commit: { message: '修复登录失败\n\n详细说明' }, author: { login: 'alice', type: 'User' } }] }
    if (endpoint.endsWith('/releases') && method === 'POST') {
      const record = { ...body, id: records.length + 1, assets: [] }
      records.push(record)
      return structuredClone(record)
    }
    const record = records.find(row => endpoint.endsWith(`/releases/${row.id}`))
    assert.ok(record, `Unexpected API request: ${method} ${endpoint}`)
    if (method === 'PATCH') Object.assign(record, body)
    return structuredClone(record)
  }
  const upload = (tag, files) => {
    const record = records.find(row => row.tag_name === tag)
    assert.equal(record.draft, true, 'Uploads must never alter a published release')
    record.assets = files.map(file => ({ name: path.basename(file), size: fs.statSync(file).size, state: 'uploaded', digest: `sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}` }))
    if (corrupt) record.assets[0].digest = 'sha256:bad'
  }
  return { api, upload, requests, records }
}

for (const tag of ['v3.0.0', 'v3.0.0-rc.1']) {
  test(`${tag}: complete drafts become the correct channels, and reruns do not overwrite published assets`, t => {
    const directory = fixture(t)
    const release = { ...parseReleaseTag(tag), sha: 'a'.repeat(40), previous: 'v2.9.0' }
    assets(directory, release.version)
    const remote = githubFixture(release)
    publishRelease(release, 'fixture/repo', directory, remote)
    const publications = remote.requests.filter(row => row.method === 'PATCH' && row.body.draft === false)
    assert.equal(publications.length, 2)
    assert.equal(publications[0].body.make_latest, 'false', 'Community release must never become Latest')
    assert.equal(publications[1].body.make_latest, String(!release.prerelease))
    for (const record of remote.records) {
      assert.equal(record.draft, false)
      assert.equal(record.prerelease, release.prerelease)
      assert.ok(record.assets.some(asset => asset.name === 'SHA256SUMS'))
    }
    assert.equal(remote.requests.find(row => row.endpoint.endsWith('/generate-notes')).body.previous_tag_name, 'v2.9.0')
    const before = remote.requests.length
    publishRelease(release, 'fixture/repo', directory, remote)
    assert.ok(remote.requests.slice(before).every(row => row.method === 'GET' || row.endpoint.endsWith('/generate-notes')))
  })
}

test('daily beta combines all platforms in one prerelease with one complete checksum file', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0-beta.20261206'), sha: 'a'.repeat(40) }
  assets(directory, release.version)
  const remote = githubFixture(release)
  publishRelease(release, 'fixture/repo', directory, remote)
  assert.equal(remote.records.length, 1)
  assert.equal(remote.records[0].prerelease, true)
  assert.equal(remote.records[0].make_latest, 'false')
  assert.equal(remote.records[0].assets.length, 5)
  assert.ok(remote.records[0].assets.some(asset => asset.name.endsWith('.dmg')))
  assert.match(remote.records[0].body, /未签名、未公证/)
})

test('an older beta never replaces an already published newer beta', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0-beta.20261206'), sha: 'a'.repeat(40) }
  assets(directory, release.version)
  const remote = githubFixture(release, { existing: [{ id: 1, tag_name: 'v3.0.0-beta.20261207', prerelease: true, draft: false }] })
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, remote), /newer beta/)
  assert.ok(remote.requests.every(row => row.method === 'GET'))
})

test('the next beta stays in draft until the previous beta has a full 24-hour observation', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0-beta.20261206'), sha: 'a'.repeat(40) }
  assets(directory, release.version)
  const previous = { id: 1, tag_name: 'v3.0.0-beta.20261205', prerelease: true, draft: false, published_at: new Date().toISOString(), body: `<!-- ofm-release-source:${'b'.repeat(40)} -->` }
  const remote = githubFixture(release, { existing: [previous] })
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, remote), /24 hours/)
  assert.equal(remote.records.find(row => row.tag_name === release.tag).draft, true)
  assert.equal(remote.records.filter(row => !row.draft).length, 1)
  previous.published_at = new Date(Date.now() - BETA_OBSERVATION_MS - 1000).toISOString()
  publishRelease(release, 'fixture/repo', directory, remote)
  assert.equal(remote.records.find(row => row.tag_name === release.tag).draft, false)
})

test('bad upload hashes leave every release unpublished', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0'), sha: 'a'.repeat(40) }
  assets(directory, release.version)
  const remote = githubFixture(release, { corrupt: true })
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, remote), /SHA-256 differs/)
  assert.ok(remote.records.every(row => row.draft))
  assert.ok(!remote.requests.some(row => row.body?.draft === false))
})

test('unrelated drafts and moved source tags are never overwritten', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0'), sha: 'a'.repeat(40) }
  assets(directory, release.version)
  const remote = githubFixture(release, { existing: [{ id: 1, tag_name: release.tag, draft: true, body: 'Maintainer draft' }] })
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, remote), /unrelated release/)
  assert.ok(!remote.requests.some(row => row.method === 'PATCH'))
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, { api: () => ({ sha: 'b'.repeat(40) }) }), /tag moved/)
  const wrongCommunity = (endpoint, ...args) => endpoint.includes('/git/matching-refs/')
    ? [{ ref: 'refs/tags/macos-v3.0.0-unofficial' }]
    : endpoint.endsWith('/commits/macos-v3.0.0-unofficial') ? { sha: 'b'.repeat(40) } : remote.api(endpoint, ...args)
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, { api: wrongCommunity }), /Community tag points/)
})

test('publishing an older stable version cannot replace a newer Latest', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0'), sha: 'a'.repeat(40) }
  assets(directory, release.version)
  const remote = githubFixture(release, { newerStable: true })
  publishRelease(release, 'fixture/repo', directory, remote)
  assert.ok(remote.requests.filter(row => row.body?.draft === false).every(row => row.body.make_latest === 'false'))
})

test('forks without associated PRs get real commit entries instead of empty notes', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0'), sha: 'a'.repeat(40), previous: 'v2.9.0' }
  assets(directory, release.version)
  const remote = githubFixture(release, { emptyNotes: true })
  publishRelease(release, 'fixture/repo', directory, remote)
  const body = remote.records.find(row => row.tag_name === release.tag).body
  assert.match(body, /## 本次更新\n\* 修复登录失败，由 @alice 贡献/)
  assert.match(body, /commit\/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/)
  assert.doesNotMatch(body, /首次发行|首次贡献者|详细说明/)
})

test('a partially published run resumes without reuploading public community assets', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0'), sha: 'a'.repeat(40), previous: 'v2.9.0' }
  assets(directory, release.version)
  const remote = githubFixture(release)
  const interruptedApi = (endpoint, method, body) => {
    if (method === 'PATCH' && body?.draft === false && endpoint.endsWith('/releases/1')) throw new Error('publication interrupted')
    return remote.api(endpoint, method, body)
  }
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, { ...remote, api: interruptedApi }), /publication interrupted/)
  assert.equal(remote.records.find(row => row.tag_name === release.tag).draft, true)
  const community = structuredClone(remote.records.find(row => row.tag_name !== release.tag))
  assert.equal(community.draft, false)
  const uploads = []
  publishRelease(release, 'fixture/repo', directory, {
    ...remote,
    upload: (tag, files) => { uploads.push(tag); remote.upload(tag, files) },
  })
  assert.deepEqual(uploads, [release.tag])
  assert.deepEqual(remote.records.find(row => row.tag_name === community.tag_name), community)
  assert.equal(remote.records.find(row => row.tag_name === release.tag).draft, false)
})

test('a tag moved during upload stops publication while every release is still a draft', t => {
  const directory = fixture(t)
  const release = { ...parseReleaseTag('v3.0.0'), sha: 'a'.repeat(40) }
  assets(directory, release.version)
  const remote = githubFixture(release)
  let sourceReads = 0
  const api = (endpoint, ...args) => {
    if (endpoint.endsWith(`/commits/${release.tag}`) && ++sourceReads > 1) return { sha: 'b'.repeat(40) }
    return remote.api(endpoint, ...args)
  }
  assert.throws(() => publishRelease(release, 'fixture/repo', directory, { ...remote, api }), /tag moved/)
  assert.equal(sourceReads, 2)
  assert.ok(remote.records.every(row => row.draft))
})

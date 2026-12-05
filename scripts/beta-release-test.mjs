/** Isolated Git repositories and API fixtures only; no live votes, pushes or releases. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { OBSERVATION_MS, tallyVotes, betaCandidate, nextBetaVersion, setReleaseVersions, planBetaCycle, executeBetaPlan, applyBetaReleasePolicy } from './beta-release.mjs'
import { parseReleaseTag, checkVersions, inspectRelease } from './release-automation.mjs'
import { parseManifest, verifyManifestSignature } from '../src/updater.js'

const repository = 'fixture/repo'
const oldTime = () => new Date(Date.now() - OBSERVATION_MS - 10000).toISOString()
const reaction = (id, content = '+1', type = 'User') => ({ content, user: { id, type } })
const released = (id, tag, sha, extra = {}) => ({ id, tag_name: tag, draft: false, prerelease: true, author: { login: 'github-actions[bot]', type: 'Bot' }, published_at: oldTime(), body: `说明\n<!-- ofm-release-source:${sha} -->`, ...extra })
const voting = (id, tag, sha) => released(id, tag, sha, { body: `<!-- ofm-beta-vote:release-v1 -->\n<!-- ofm-release-source:${sha} -->` })

function write(directory, file, value) {
  const target = path.join(directory, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, typeof value === 'object' ? `${JSON.stringify(value, null, 2)}\n` : value)
}

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-beta-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function remoteFixture(directory) {
  const state = { releases: [], reactions: [], reactionsByRelease: {}, refs: [], runs: [], calls: [] }
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const api = (endpoint, method = 'GET', body) => {
    state.calls.push({ endpoint, method, body })
    if (endpoint.endsWith('/git/ref/heads/main')) return { object: { sha: git('rev-parse', 'refs/remotes/origin/main') } }
    if (endpoint.includes('/git/matching-refs/')) return state.refs.filter(row => endpoint.endsWith(row.ref.slice('refs/'.length)))
    if (endpoint.endsWith('/git/refs') && method === 'POST') {
      state.refs.push({ ref: body.ref, object: { sha: body.sha } })
      if (directory) git('update-ref', body.ref, body.sha)
      return state.refs.at(-1)
    }
    if (endpoint.includes('/commits/')) return { sha: state.refs.find(row => endpoint.endsWith(row.ref.slice('refs/tags/'.length)))?.object.sha }
    if (endpoint.includes('/workflows/release.yml/runs?')) return { workflow_runs: structuredClone(state.runs) }
    if (endpoint.endsWith('/dispatches') || endpoint.endsWith('/rerun-failed-jobs')) return null
    if (endpoint.includes('/releases?')) return structuredClone(state.releases)
    const reactions = /\/releases\/(\d+)\/reactions\?/.exec(endpoint)
    if (reactions) return structuredClone(state.reactionsByRelease[reactions[1]] ?? state.reactions)
    const index = state.releases.findIndex(row => endpoint.endsWith(`/releases/${row.id}`))
    if (index !== -1) {
      if (method === 'DELETE') { state.releases.splice(index, 1); return null }
      if (method === 'PATCH') Object.assign(state.releases[index], body)
      return structuredClone(state.releases[index])
    }
    assert.fail(`Unexpected API request: ${method} ${endpoint}`)
  }
  return { state, api }
}

function sourceFixture(t) {
  const directory = temporary(t)
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q', '--initial-branch=main')
  git('config', 'user.name', 'release fixture')
  git('config', 'user.email', 'release@example.invalid')
  git('config', 'core.autocrlf', 'false')
  for (const prefix of ['', 'packages/standalone/', 'packages/desktop/']) {
    write(directory, `${prefix}package.json`, { version: '1.0.0', files: ['index.js', 'README.md', 'README_EN.md'] })
    write(directory, `${prefix}package-lock.json`, { version: '1.0.0', packages: { '': { version: '1.0.0' } } })
  }
  write(directory, 'packages/desktop/src-tauri/tauri.conf.json', { version: '1.0.0' })
  write(directory, 'packages/desktop/src-tauri/Cargo.toml', '[package]\nname = "ofm-desktop"\nversion = "1.0.0"\n')
  write(directory, 'packages/desktop/src-tauri/Cargo.lock', '[[package]]\nname = "ofm-desktop"\nversion = "1.0.0"\n')
  for (const file of ['README.md', 'README_EN.md']) write(directory, file, '文档\n"dsh-our-free-model": "file:./vendor/dsh-our-free-model-1.0.0.tgz"\n')
  write(directory, 'feed/manifest.json', { version: '1.0.0', files: [] })
  write(directory, 'catalog/integrity.json', { version: '1.0.0', files: [] })
  write(directory, 'catalog/dsh-plugin.json', { version: '1.0.0', source: { revision: '0'.repeat(40) } })
  write(directory, 'catalog/provenance.json', { subject: { version: '1.0.0', sourceRevision: '0'.repeat(40) } })
  write(directory, 'index.js', 'export const version = 1\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', base)
  git('switch', '-qc', 'next')
  write(directory, 'index.js', 'throw new Error("candidate code must never execute during signing")\n')
  git('add', '.')
  git('commit', '-qm', 'candidate code')
  const source = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/next', source)
  git('switch', '-q', 'main')
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  const verificationKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const remote = remoteFixture(directory)
  const pushes = []
  const push = specs => {
    pushes.push(specs)
    for (const spec of specs) {
      const [sha, ref] = spec.split(':')
      git('update-ref', ref.replace('refs/heads/', 'refs/remotes/origin/'), sha)
    }
  }
  return { directory, git, base, source, ...remote, pushes, options: { directory, repository, api: remote.api, signingKey: privateKey, verificationKey, push }, verificationKey }
}

test('24 hours, actual unique voters, at least one vote, and an inclusive 70% threshold', () => {
  const start = '2026-12-01T00:00:00.000Z'
  const now = Date.parse(start) + OBSERVATION_MS
  assert.equal(tallyVotes([], start, now).eligible, false)
  assert.equal(tallyVotes([reaction(1)], start, now - 1).eligible, false)
  assert.equal(tallyVotes([reaction(1)], start, now).eligible, true)
  assert.deepEqual(tallyVotes([reaction(1, 'eyes')], start, now), { stable: 0, total: 1, eligible: false })
  assert.equal(tallyVotes(Array.from({ length: 10 }, (_, i) => reaction(i + 1, i < 7 ? '+1' : 'eyes')), start, now).eligible, true)
  assert.equal(tallyVotes(Array.from({ length: 10 }, (_, i) => reaction(i + 1, i < 6 ? '+1' : 'eyes')), start, now).eligible, false)
  assert.deepEqual(tallyVotes([reaction(1), reaction(1), reaction(1, 'eyes'), reaction(2, '+1', 'Bot'), reaction(3, 'heart'), reaction(4, '-1')], start, now), { stable: 0, total: 1, eligible: false })
  assert.equal(tallyVotes([reaction(1)], 'invalid time', now).eligible, false)
})

test('only source-bound public bot-created beta Releases are authoritative', () => {
  const release = released(1, 'v1.1.0-beta.20261206', 'a'.repeat(40))
  assert.equal(betaCandidate(release).releaseId, 1)
  assert.equal(betaCandidate({ ...release, author: { login: 'someone', type: 'User' } }), null)
  assert.equal(betaCandidate({ ...release, body: release.body.replace('a'.repeat(40), 'bad') }), null)
  assert.equal(betaCandidate({ ...release, draft: true }), null)
  assert.equal(betaCandidate(released(1, 'v1.1.0-rc.1', 'a'.repeat(40))), null)
})

test('daily versions use the Beijing calendar and the next unreleased stable version', () => {
  const now = Date.parse('2026-12-05T16:00:00.000Z')
  assert.equal(nextBetaVersion('1.9.9', '1.9.9', now), '1.9.10-beta.20261206')
  assert.equal(nextBetaVersion('1.9.9', '2.0.0-beta.1', now), '2.0.0-beta.20261206')
  assert.throws(() => nextBetaVersion('1.9.9-beta.1', '2.0.0', now), /main/)
})

test('version conversion updates all nine version files and both install examples', t => {
  const fixture = sourceFixture(t)
  setReleaseVersions(fixture.directory, '1.0.1-beta.20261206')
  checkVersions(fixture.directory, '1.0.1-beta.20261206')
  for (const file of ['README.md', 'README_EN.md']) assert.match(fs.readFileSync(path.join(fixture.directory, file), 'utf8'), /dsh-our-free-model-1.0.1-beta.20261206.tgz/)
  assert.equal(fixture.git('show', 'HEAD:index.js'), 'export const version = 1')
})

test('version conversion rejects linked directories before writing any release file', t => {
  const fixture = sourceFixture(t)
  const outside = temporary(t)
  const original = path.join(fixture.directory, 'packages/standalone')
  const moved = path.join(outside, 'standalone')
  fs.renameSync(original, moved)
  fs.symlinkSync(moved, original, 'junction')
  assert.throws(() => setReleaseVersions(fixture.directory, '1.0.1'), /regular release file/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.directory, 'package.json'))).version, '1.0.0')
  assert.equal(JSON.parse(fs.readFileSync(path.join(moved, 'package.json'))).version, '1.0.0')
})

test('Release voting instructions are idempotent; old beta pages are deleted without vote archives', () => {
  const { state, api } = remoteFixture()
  const release = { ...parseReleaseTag('v1.1.0-beta.20261206'), sha: 'b'.repeat(40) }
  state.releases.push(released(1, 'v1.1.0-beta.20261205', 'a'.repeat(40)), released(2, release.tag, release.sha), released(3, 'other-beta', 'c'.repeat(40), { body: 'manual' }), released(4, 'v1.0.0', 'd'.repeat(40), { prerelease: false }))
  applyBetaReleasePolicy(release, repository, api)
  assert.deepEqual(state.releases.map(row => row.id), [2, 3, 4])
  assert.match(state.releases[0].body, /^## Beta 稳定性投票/)
  assert.match(state.releases[0].body, /本发行页底部/)
  assert.match(state.releases[0].body, /👀：不稳定，反对晋升正式版/)
  assert.match(state.releases[0].body, /不保留计票或继续检验/)
  assert.doesNotMatch(state.releases[0].body, /issues\/|Issue|👎/)
  assert.ok(!state.calls.some(call => call.method === 'DELETE' && call.endpoint.includes('/git/refs/')))
  applyBetaReleasePolicy(release, repository, api)
  assert.ok(!state.calls.some(call => call.endpoint.includes('/issues') || call.endpoint.includes('/git/tags')))
  assert.equal(state.releases[0].body.split('<!-- ofm-beta-vote:release-v1 -->').length, 2)
})

test('failed Release voting instructions leave the previous beta available', () => {
  const { state, api } = remoteFixture()
  const release = { ...parseReleaseTag('v1.1.0-beta.20261206'), sha: 'b'.repeat(40) }
  state.releases.push(released(1, 'v1.1.0-beta.20261205', 'a'.repeat(40)), released(2, release.tag, release.sha))
  const failVote = (endpoint, method, body) => {
    if (endpoint.endsWith('/releases/2') && method === 'PATCH') throw new Error('vote unavailable')
    return api(endpoint, method, body)
  }
  assert.throws(() => applyBetaReleasePolicy(release, repository, failVote), /vote unavailable/)
  assert.equal(state.releases.length, 2)
})

test('stable publication does not create or maintain a separate voting resource', () => {
  const { state, api } = remoteFixture()
  applyBetaReleasePolicy({ ...parseReleaseTag('v1.1.0'), betaSource: 'v1.1.0-beta.20261205' }, repository, api)
  assert.equal(state.calls.length, 0)
})

test('daily snapshot is signed without executing candidate code and leaves main unchanged', t => {
  const fixture = sourceFixture(t)
  const plan = planBetaCycle('daily', fixture.options)
  assert.equal(plan.action, 'beta')
  const result = executeBetaPlan(plan, fixture.options)
  assert.equal(fixture.git('rev-parse', 'refs/heads/main'), fixture.base)
  assert.equal(fixture.pushes.length, 1)
  assert.equal(fixture.pushes[0].length, 1)
  const manifest = JSON.parse(fixture.git('show', `${result.sha}:feed/manifest.json`))
  assert.equal(verifyManifestSignature(parseManifest(manifest), fixture.verificationKey), true)
  fixture.git('switch', '--detach', result.sha)
  assert.equal(inspectRelease(result.tag, fixture.directory).channel, 'beta')
})

test('the latest public beta promotes its fixed source while newer next code remains intact', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  fixture.git('switch', '--detach', beta.sha)
  write(fixture.directory, 'index.js', 'export const newerUnvotedCode = true\n')
  fixture.git('add', 'index.js')
  fixture.git('commit', '-qm', 'newer beta source')
  const newer = fixture.git('rev-parse', 'HEAD')
  fixture.git('update-ref', 'refs/remotes/origin/next', newer)
  fixture.git('switch', 'main')
  fixture.state.releases.push(voting(1, beta.tag, beta.sha))
  fixture.state.reactions.push(reaction(1))
  assert.equal(planBetaCycle('hourly', fixture.options).action, 'stable')
  const stable = executeBetaPlan(planBetaCycle('hourly', fixture.options), fixture.options)
  assert.equal(stable.tag, 'v1.0.1')
  assert.equal(fixture.pushes.at(-1).length, 2, 'main and next must update atomically')
  assert.match(fixture.git('show', `${stable.sha}:index.js`), /candidate code must never execute/)
  assert.match(fixture.git('show', 'refs/remotes/origin/next:index.js'), /newerUnvotedCode/)
  const manifest = JSON.parse(fixture.git('show', `${stable.sha}:feed/manifest.json`))
  assert.equal(manifest.version, '1.0.1')
  assert.equal(verifyManifestSignature(parseManifest(manifest), fixture.verificationKey), true)
  fixture.git('switch', '--detach', stable.sha)
  assert.equal(inspectRelease(stable.tag, fixture.directory).betaSource, beta.tag)
  assert.match(planBetaCycle('daily', { ...fixture.options, now: Date.now() + OBSERVATION_MS }).tag, /^v1\.0\.2-beta\./)
})

test('hourly checks keep waiting at zero votes and resume the original failed release run', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  fixture.state.releases.push(voting(1, beta.tag, beta.sha))
  assert.equal(planBetaCycle('hourly', fixture.options).action, 'none')
  fixture.state.releases.length = 0
  fixture.state.runs.push({ id: 7, head_branch: beta.tag, status: 'completed', conclusion: 'failure' })
  const retryPlan = planBetaCycle('hourly', fixture.options)
  assert.equal(retryPlan.action, 'resume')
  const result = executeBetaPlan(retryPlan, fixture.options)
  assert.match(result.result, /原运行/)
  assert.ok(fixture.state.calls.some(call => call.endpoint.endsWith('/actions/runs/7/rerun-failed-jobs')))
})

test('a stable push interrupted before tag creation is resumed without signing or pushing again', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  fixture.state.releases.push(voting(1, beta.tag, beta.sha))
  fixture.state.reactions.push(reaction(1))
  const plan = planBetaCycle('hourly', fixture.options)
  const api = (endpoint, method, body) => {
    if (endpoint.endsWith('/git/refs') && method === 'POST' && body.ref === 'refs/tags/v1.0.1') throw new Error('tag service unavailable')
    return fixture.api(endpoint, method, body)
  }
  assert.throws(() => executeBetaPlan(plan, { ...fixture.options, api }), /tag service unavailable/)
  const stable = fixture.git('rev-parse', 'refs/remotes/origin/main')
  fixture.git('switch', '--detach', stable)
  const recovery = planBetaCycle('hourly', fixture.options)
  assert.equal(recovery.action, 'resume')
  assert.equal(recovery.sha, stable)
  executeBetaPlan(recovery, { ...fixture.options, signingKey: undefined, push: () => assert.fail('must not push twice') })
  assert.ok(fixture.state.refs.some(row => row.ref === 'refs/tags/v1.0.1'))
  fixture.state.releases.push(released(1, 'v1.0.1', stable, { prerelease: false }))
  assert.equal(planBetaCycle('hourly', fixture.options).action, 'none')
})

test('hourly recovery repairs a published beta vote without rebuilding its files', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  fixture.state.releases.push(released(1, beta.tag, beta.sha))
  const recovery = planBetaCycle('hourly', fixture.options)
  assert.equal(recovery.action, 'resume')
  const before = fixture.state.calls.filter(call => call.endpoint.endsWith('/dispatches')).length
  executeBetaPlan(recovery, { ...fixture.options, signingKey: undefined, push: () => assert.fail('already published') })
  assert.match(fixture.state.releases[0].body, /本发行页底部/)
  assert.equal(fixture.state.calls.filter(call => call.endpoint.endsWith('/dispatches')).length, before)
})

test('vote regression before branch publication blocks the atomic push', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  fixture.state.releases.push(voting(1, beta.tag, beta.sha))
  fixture.state.reactions.push(reaction(1))
  const plan = planBetaCycle('hourly', fixture.options)
  let checks = 0
  const api = (endpoint, ...args) => {
    if (/\/reactions\?/.test(endpoint) && ++checks > 1) return [reaction(1, 'eyes')]
    return fixture.api(endpoint, ...args)
  }
  assert.throws(() => executeBetaPlan(plan, { ...fixture.options, api }), /no longer meets/)
  assert.equal(fixture.pushes.length, 1)
  assert.equal(fixture.git('rev-parse', 'refs/remotes/origin/main'), fixture.base)
})

test('daily preparation has no dependency on Issues being enabled', t => {
  const fixture = sourceFixture(t)
  const plan = planBetaCycle('daily', { ...fixture.options, api: (endpoint, ...args) => {
    assert.ok(!endpoint.includes('/issues'))
    if (endpoint === `repos/${repository}`) return { has_issues: false }
    return fixture.api(endpoint, ...args)
  } })
  assert.equal(plan.action, 'beta')
})

test('replacing the old beta discards its votes and never resumes its retained source tag', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  const latestTag = 'v1.0.1-beta.99999999'
  fixture.state.releases.push(voting(1, beta.tag, beta.sha), released(2, latestTag, beta.sha))
  fixture.state.reactionsByRelease = { 1: [reaction(1)], 2: [] }
  applyBetaReleasePolicy({ ...parseReleaseTag(latestTag), sha: beta.sha }, repository, fixture.api)
  assert.deepEqual(fixture.state.releases.map(row => row.id), [2])
  const plan = planBetaCycle('hourly', fixture.options)
  assert.equal(plan.action, 'none')
  assert.equal(plan.observed.total, 0)
  assert.ok(!fixture.state.calls.some(call => call.endpoint.includes('/releases/1/reactions')))
  assert.ok(!fixture.state.calls.some(call => call.endpoint.includes('/issues') || call.endpoint.includes('ofm-beta-votes')))
})

test('a beta that disappears or is replaced during promotion cannot update main', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  fixture.state.releases.push(voting(1, beta.tag, beta.sha))
  fixture.state.reactions.push(reaction(1))
  const plan = planBetaCycle('hourly', fixture.options)
  fixture.state.releases.push(voting(2, 'v1.0.1-beta.99999999', beta.sha))
  assert.throws(() => executeBetaPlan(plan, fixture.options), /has been replaced/)
  assert.equal(fixture.pushes.length, 1)
})

test('hourly recovery waits for the current beta observation before resuming a newer draft', t => {
  const fixture = sourceFixture(t)
  const beta = executeBetaPlan(planBetaCycle('daily', fixture.options), fixture.options)
  fixture.state.releases.push({ ...voting(1, beta.tag, beta.sha), published_at: new Date().toISOString() })
  const tag = 'v1.0.1-beta.99999999'
  fixture.git('tag', tag, beta.sha)
  const plan = planBetaCycle('hourly', fixture.options)
  assert.equal(plan.action, 'none')
  assert.equal(plan.observed.eligible, false)
})

/** Daily beta snapshots and per-version stability votes; candidate code never runs with the signing key. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compareVersions } from '../src/semver.js'
import { prepareRelease } from './prepare-release.mjs'
import { BETA_OBSERVATION_MS, checkVersions, githubApi, paginated, parseReleaseTag } from './release-automation.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const SHA = /^[a-f\d]{40}$/
const VOTE_MARKER = '<!-- ofm-beta-vote:release-v1 -->'
export const OBSERVATION_MS = BETA_OBSERVATION_MS
export const VERSION_FILES = ['', 'packages/standalone/', 'packages/desktop/'].flatMap(prefix => [`${prefix}package.json`, `${prefix}package-lock.json`])
  .concat(['packages/desktop/src-tauri/tauri.conf.json', 'packages/desktop/src-tauri/Cargo.toml', 'packages/desktop/src-tauri/Cargo.lock', 'README.md', 'README_EN.md'])
const RECORD_FILES = ['feed/manifest.json', 'catalog/integrity.json', 'catalog/dsh-plugin.json', 'catalog/provenance.json']
const generatedFiles = new Set([...VERSION_FILES, ...RECORD_FILES])
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const git = (directory, ...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim()
const hasRef = (directory, ref) => spawnSync('git', ['show-ref', '--verify', '--quiet', ref], { cwd: directory }).status === 0
const ancestor = (directory, before, after) => spawnSync('git', ['merge-base', '--is-ancestor', before, after], { cwd: directory }).status === 0
const atVersion = (directory, sha) => JSON.parse(git(directory, 'show', `${sha}:package.json`)).version
const repositoryPath = repository => {
  assert.match(repository ?? '', /^[a-z\d_.-]+\/[a-z\d_.-]+$/i, 'Invalid GitHub repository')
  return `repos/${repository}`
}

export function tallyVotes(reactions, publishedAt, now = Date.now()) {
  const voters = new Map()
  for (const reaction of reactions) {
    if (!['+1', 'eyes'].includes(reaction.content) || !Number.isSafeInteger(reaction.user?.id) || reaction.user.id <= 0 || reaction.user.type !== 'User') continue
    const votes = voters.get(reaction.user.id) ?? new Set()
    votes.add(reaction.content)
    voters.set(reaction.user.id, votes)
  }
  const total = voters.size
  const stable = [...voters.values()].filter(votes => votes.has('+1') && !votes.has('eyes')).length
  const start = Date.parse(publishedAt)
  const elapsed = Number.isFinite(start) && now >= start ? now - start : 0
  return { stable, total, eligible: elapsed >= OBSERVATION_MS && total > 0 && stable * 10 >= total * 7 }
}

export function betaCandidate(release) {
  try {
    assert.equal(release.author?.login, 'github-actions[bot]')
    assert.equal(release.author.type, 'Bot')
    assert.equal(release.draft, false)
    assert.equal(release.prerelease, true)
    assert.equal(parseReleaseTag(release.tag_name).channel, 'beta')
    const sha = /<!-- ofm-release-source:([a-f\d]{40}) -->/.exec(release.body ?? '')?.[1]
    assert.match(sha, SHA)
    assert.ok(Number.isFinite(Date.parse(release.published_at)))
    assert.ok(Number.isSafeInteger(release.id) && release.id > 0)
    return { tag: release.tag_name, sha, publishedAt: release.published_at, releaseId: release.id }
  } catch { return null }
}

export function applyBetaReleasePolicy(release, repository, api = githubApi) {
  const endpoint = repositoryPath(repository)
  if (release.channel !== 'beta') return
  const releases = paginated(api, `${endpoint}/releases`)
  const current = releases.find(row => row.tag_name === release.tag && !row.draft && row.prerelease)
  assert.equal(betaCandidate(current)?.sha, release.sha, 'Beta release must be complete and source-bound before opening a vote')
  if (!current.body.includes(VOTE_MARKER)) {
    api(`${endpoint}/releases/${current.id}`, 'PATCH', { body: `## Beta 稳定性投票\n\n请实际使用后，直接在**本发行页底部**选择反应：\n\n- 👍：稳定，同意晋升正式版。\n- 👀：不稳定，反对晋升正式版。\n\n同一账号只计一票，两个都点按不稳定计，其他表情与机器人不计票。发布满24小时后，稳定票达到实际有效投票人数的70%即自动晋升；零票不晋升，未通过则每小时复查。\n只统计最新公开beta，换版后旧版投票结束，不保留计票或继续检验。\n${VOTE_MARKER}\n\n${current.body}` })
  }
  const managed = releases.filter(row => !row.draft && row.prerelease && /<!-- ofm-release-source:[a-f\d]{40} -->/.test(row.body ?? ''))
  const latest = managed.filter(row => {
    try { return parseReleaseTag(row.tag_name).channel === 'beta' } catch { return false }
  }).sort((a, b) => compareVersions(b.tag_name.slice(1), a.tag_name.slice(1)))[0]
  assert.ok(latest, 'No complete beta release to retain')
  for (const row of managed) {
    if (row.id === latest.id) continue
    try { parseReleaseTag(row.tag_name.replace(/^macos-/, '').replace(/-unofficial$/, '')) } catch { continue }
    const candidate = betaCandidate(row)
    if (candidate) assert.ok(Date.now() - Date.parse(candidate.publishedAt) >= OBSERVATION_MS, 'Cannot delete a beta before its 24-hour observation')
    api(`${endpoint}/releases/${row.id}`, 'DELETE')
  }
}

export function nextBetaVersion(mainVersion, sourceVersion, now) {
  const main = parseReleaseTag(`v${mainVersion}`)
  assert.equal(main.channel, 'stable', 'main 必须保持正式版本号')
  const source = parseReleaseTag(`v${sourceVersion}`)
  const parts = main.series.split('.').map(Number)
  const target = compareVersions(source.series, main.series) > 0 ? source.series : `${parts[0]}.${parts[1]}.${parts[2] + 1}`
  const day = new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10).replaceAll('-', '')
  return `${target}-beta.${day}`
}

export function planBetaCycle(mode, { directory = root, repository, api = githubApi, now = Date.now() } = {}) {
  assert.ok(['daily', 'hourly'].includes(mode), 'Invalid beta cycle')
  const endpoint = repositoryPath(repository)
  const base = git(directory, 'rev-parse', 'HEAD')
  assert.equal(base, git(directory, 'rev-parse', 'refs/remotes/origin/main'), 'Cycle must run trusted current main')
  const mainVersion = atVersion(directory, base)
  assert.equal(parseReleaseTag(`v${mainVersion}`).channel, 'stable', 'main must keep a stable version')
  const releases = paginated(api, `${endpoint}/releases`)
  const candidates = releases.map(betaCandidate).filter(Boolean).sort((a, b) => compareVersions(b.tag.slice(1), a.tag.slice(1)))
  const latest = candidates[0]
  if (mode === 'hourly') {
    const managed = releases.filter(row => !row.draft && row.prerelease && /<!-- ofm-release-source:[a-f\d]{40} -->/.test(row.body ?? ''))
    const latestBeta = managed.filter(row => {
      try { return parseReleaseTag(row.tag_name).channel === 'beta' } catch { return false }
    }).sort((a, b) => compareVersions(b.tag_name.slice(1), a.tag_name.slice(1)))[0]
    if (latestBeta && (!latestBeta.body.includes(VOTE_MARKER) || managed.length > 1)) {
      const sha = /<!-- ofm-release-source:([a-f\d]{40}) -->/.exec(latestBeta.body)[1]
      return { action: 'resume', base, tag: latestBeta.tag_name, sha }
    }
  }
  if (mode === 'hourly' && !releases.some(row => row.tag_name === `v${mainVersion}` && !row.draft)) {
    const sha = git(directory, 'log', '-1', '--format=%H', '--fixed-strings', '--grep=OFM-Beta-Source: ', base)
    if (SHA.test(sha) && atVersion(directory, sha) === mainVersion) {
      const betaSource = /^OFM-Beta-Source: (v[^\r\n]+)$/m.exec(git(directory, 'log', '-1', '--format=%B', sha))?.[1]
      if (betaSource) return { action: 'resume', base, sha, tag: `v${mainVersion}`, betaSource }
    }
  }
  if (mode === 'daily') {
    const next = hasRef(directory, 'refs/remotes/origin/next') ? git(directory, 'rev-parse', 'refs/remotes/origin/next') : base
    const source = ancestor(directory, next, base) ? base : next
    assert.ok(ancestor(directory, base, source), '请先将最新 main 合入 next；自动流程不会丢弃分支改动。')
    const version = nextBetaVersion(mainVersion, atVersion(directory, source), now)
    const tag = `v${version}`
    if (releases.some(row => row.tag_name === tag && !row.draft && row.body?.includes(VOTE_MARKER))) return { action: 'none', reason: '今天的 beta 已发布' }
    if (hasRef(directory, `refs/tags/${tag}`)) return { action: 'resume', base, tag, sha: git(directory, 'rev-parse', `refs/tags/${tag}^{commit}`) }
    if (atVersion(directory, next) === version && git(directory, 'log', '-1', '--format=%B', next).includes(`OFM-Daily-Beta: ${tag}`)) return { action: 'resume', base, tag, sha: next }
    return { action: 'beta', base, source, next, tag }
  }
  let observed
  if (latest && compareVersions(parseReleaseTag(latest.tag).series, mainVersion) > 0) {
    const votes = tallyVotes(paginated(api, `${endpoint}/releases/${latest.releaseId}/reactions`), latest.publishedAt, now)
    observed = { tag: latest.tag, ...votes }
    if (votes.eligible && hasRef(directory, `refs/tags/${latest.tag}`)) {
      const sha = git(directory, 'rev-parse', `refs/tags/${latest.tag}^{commit}`)
      if (sha === latest.sha && ancestor(directory, base, sha)) {
        return { action: 'stable', base, source: sha, betaSource: latest.tag, releaseId: latest.releaseId, tag: `v${parseReleaseTag(latest.tag).series}`, votes }
      }
    }
  }
  const pending = git(directory, 'tag', '--list', 'v*-beta.*').split('\n').flatMap(tag => {
    try { return [parseReleaseTag(tag)] } catch { return [] }
  }).filter(row => row.channel === 'beta' && compareVersions(row.series, mainVersion) > 0 && (!latest || compareVersions(row.version, latest.tag.slice(1)) > 0) && !releases.some(release => release.tag_name === row.tag && !release.draft))
    .sort((a, b) => compareVersions(b.version, a.version))[0]
  if (pending && (!latest || now - Date.parse(latest.publishedAt) >= OBSERVATION_MS)) {
    return { action: 'resume', base, tag: pending.tag, sha: git(directory, 'rev-parse', `refs/tags/${pending.tag}^{commit}`) }
  }
  return { action: 'none', reason: '最新beta尚未满足24小时、至少一票、70%稳定率及包含最新main的条件', ...(observed ? { observed } : {}) }
}

export function setReleaseVersions(directory, version) {
  parseReleaseTag(`v${version}`)
  for (const file of VERSION_FILES) {
    const parts = file.split('/')
    let current = directory
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part)
      const stat = fs.lstatSync(current)
      assert.ok(!stat.isSymbolicLink() && (index === parts.length - 1 ? stat.isFile() && stat.size <= 4 * 1024 * 1024 : stat.isDirectory()), `Expected a bounded regular release file: ${file}`)
    }
  }
  for (const file of VERSION_FILES.filter(file => file.endsWith('.json'))) {
    const value = readJson(path.join(directory, file))
    assert.equal(typeof value.version, 'string', `Missing version: ${file}`)
    value.version = version
    if (file.endsWith('package-lock.json')) {
      assert.ok(value.packages?.[''], `Missing lockfile root: ${file}`)
      value.packages[''].version = version
    }
    fs.writeFileSync(path.join(directory, file), `${JSON.stringify(value, null, 2)}\n`)
  }
  const replacements = [
    ['packages/desktop/src-tauri/Cargo.toml', /(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+("\r?\n)/],
    ['packages/desktop/src-tauri/Cargo.lock', /(\[\[package\]\]\r?\nname = "ofm-desktop"\r?\nversion = ")[^"]+("\r?\n)/],
  ]
  for (const [file, expression] of replacements) {
    const absolute = path.join(directory, file)
    const value = fs.readFileSync(absolute, 'utf8')
    assert.ok(expression.test(value), `Missing Cargo package version: ${file}`)
    fs.writeFileSync(absolute, value.replace(expression, (_, before, after) => `${before}${version}${after}`))
  }
  for (const file of ['README.md', 'README_EN.md']) {
    const absolute = path.join(directory, file)
    const value = fs.readFileSync(absolute, 'utf8')
    const expression = /("dsh-our-free-model": "file:\.\/vendor\/dsh-our-free-model-)[0-9A-Za-z.+-]+(\.tgz")/g
    assert.equal([...value.matchAll(expression)].length, 1, `Expected one pinned install example: ${file}`)
    fs.writeFileSync(absolute, value.replace(expression, (_, before, after) => `${before}${version}${after}`))
  }
  checkVersions(directory, version)
}

function startRelease(repository, tag, sha, api) {
  const endpoint = repositoryPath(repository)
  const refs = api(`${endpoint}/git/matching-refs/tags/${tag}`)
  if (refs.some(row => row.ref === `refs/tags/${tag}`)) assert.equal(api(`${endpoint}/commits/${tag}`).sha, sha, 'Release tag moved')
  else api(`${endpoint}/git/refs`, 'POST', { ref: `refs/tags/${tag}`, sha })
  const runs = paginated(api, `${endpoint}/actions/workflows/release.yml/runs?head_sha=${sha}`, value => value.workflow_runs)
    .filter(run => run.head_branch === tag).sort((a, b) => b.id - a.id)
  if (runs.some(run => ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(run.status))) return '发行任务已在运行'
  if (runs[0] && ['failure', 'cancelled', 'timed_out', 'action_required'].includes(runs[0].conclusion)) {
    api(`${endpoint}/actions/runs/${runs[0].id}/rerun-failed-jobs`, 'POST')
    return '已重试原运行的失败任务，保留原构建资产'
  }
  api(`${endpoint}/actions/workflows/release.yml/dispatches`, 'POST', { ref: tag, inputs: { tag } })
  return '已派发发行工作流'
}

export function executeBetaPlan(plan, { directory = root, repository, api = githubApi, signingKey, verificationKey, pushToken, push } = {}) {
  const endpoint = repositoryPath(repository)
  assert.ok(['beta', 'stable', 'resume'].includes(plan.action), 'Invalid beta plan')
  parseReleaseTag(plan.tag)
  assert.match(plan.base, SHA)
  assert.equal(git(directory, 'rev-parse', 'HEAD'), plan.base, 'Trusted main checkout changed')
  assert.equal(api(`${endpoint}/git/ref/heads/main`).object.sha, plan.base, 'main moved; retry the cycle on the new commit')
  if (plan.action === 'resume') {
    assert.match(plan.sha, SHA)
    assert.equal(atVersion(directory, plan.sha), parseReleaseTag(plan.tag).version)
    const published = paginated(api, `${endpoint}/releases`).find(row => row.tag_name === plan.tag && !row.draft)
    if (published) {
      assert.ok(published.body?.includes(`<!-- ofm-release-source:${plan.sha} -->`), 'Published release source differs')
      applyBetaReleasePolicy({ ...parseReleaseTag(plan.tag), sha: plan.sha, ...(plan.betaSource ? { betaSource: plan.betaSource } : {}) }, repository, api)
      return { tag: plan.tag, sha: plan.sha, result: '发行已公开，已补齐投票和保留状态' }
    }
    const onNext = hasRef(directory, 'refs/remotes/origin/next') && ancestor(directory, plan.sha, git(directory, 'rev-parse', 'refs/remotes/origin/next'))
    assert.ok(parseReleaseTag(plan.tag).channel === 'beta' ? onNext : ancestor(directory, plan.sha, plan.base), 'Resume source is outside its release branch')
    return { tag: plan.tag, sha: plan.sha, result: startRelease(repository, plan.tag, plan.sha, api) }
  }
  assert.match(plan.source, SHA)
  assert.ok(ancestor(directory, plan.base, plan.source), 'Candidate must contain trusted main')
  const recheckVotes = () => {
    if (plan.action !== 'stable') return
    const candidate = betaCandidate(api(`${endpoint}/releases/${plan.releaseId}`))
    assert.ok(candidate && candidate.tag === plan.betaSource && candidate.sha === plan.source, 'Vote source changed')
    assert.equal(plan.tag, `v${parseReleaseTag(candidate.tag).series}`)
    assert.equal(git(directory, 'rev-parse', `refs/tags/${candidate.tag}^{commit}`), plan.source, 'Beta tag moved')
    const latest = paginated(api, `${endpoint}/releases`).map(betaCandidate).filter(Boolean).sort((a, b) => compareVersions(b.tag.slice(1), a.tag.slice(1)))[0]
    assert.equal(latest?.releaseId, candidate.releaseId, 'Voted beta has been replaced')
    assert.ok(tallyVotes(paginated(api, `${endpoint}/releases/${plan.releaseId}/reactions`), candidate.publishedAt).eligible, 'Vote no longer meets the promotion rule')
  }
  recheckVotes()
  if (plan.action === 'beta') {
    assert.equal(parseReleaseTag(plan.tag).channel, 'beta')
    const currentNext = hasRef(directory, 'refs/remotes/origin/next') ? git(directory, 'rev-parse', 'refs/remotes/origin/next') : plan.base
    assert.equal(currentNext, plan.next, 'next moved')
    assert.equal(plan.source, ancestor(directory, currentNext, plan.base) ? plan.base : currentNext)
  } else assert.equal(parseReleaseTag(plan.tag).channel, 'stable')
  assert.ok(signingKey, 'RELEASE_MANIFEST_PRIVATE_KEY is required; signing is never bypassed')
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-beta-'))
  const hooks = path.join(scratch, 'hooks')
  fs.mkdirSync(hooks)
  const nativeGit = (at, ...args) => git(at, '-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false', '-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', ...args)
  const worktrees = []
  const checkout = (name, sha) => {
    const target = path.join(scratch, name)
    nativeGit(directory, 'worktree', 'add', '--detach', target, sha)
    worktrees.push(target)
    return target
  }
  try {
    const candidate = checkout('candidate', plan.source)
    const trailer = plan.action === 'beta' ? `OFM-Daily-Beta: ${plan.tag}` : `OFM-Beta-Source: ${plan.betaSource}\nOFM-Beta-Votes: ${plan.votes.stable}/${plan.votes.total}`
    setReleaseVersions(candidate, parseReleaseTag(plan.tag).version)
    nativeGit(candidate, 'add', '--', ...VERSION_FILES)
    nativeGit(candidate, 'commit', '-m', `release: prepare ${plan.tag}\n\n${trailer}`)
    const content = git(candidate, 'rev-parse', 'HEAD')
    const output = path.join(scratch, 'signature')
    prepareRelease({ repo: candidate, base: plan.base, candidate: content, signingKey: typeof signingKey === 'string' ? crypto.createPrivateKey(signingKey) : signingKey, output, ...(verificationKey ? { verificationKey } : {}) })
    nativeGit(candidate, 'apply', '--', path.join(output, 'release.patch'))
    nativeGit(candidate, 'add', '--', ...RECORD_FILES)
    nativeGit(candidate, 'commit', '-m', `release: sign ${plan.tag}\n\n${trailer}`)
    const sha = git(candidate, 'rev-parse', 'HEAD')
    assert.ok(git(candidate, 'diff', '--name-only', plan.source, sha).split('\n').every(file => generatedFiles.has(file)), 'Preparation changed non-release code')
    let specs = [`${sha}:refs/heads/next`]
    if (plan.action === 'stable') {
      const next = git(directory, 'rev-parse', 'refs/remotes/origin/next')
      assert.ok(ancestor(directory, plan.source, next), 'next no longer contains the voted beta')
      let integrated = sha
      if (next !== plan.source) {
        const integration = checkout('integration', next)
        // The stable side changes only generated release metadata; keep newer beta metadata on conflicts.
        nativeGit(integration, 'merge', '--no-ff', '-Xours', '-m', `release: integrate ${plan.tag} into next`, sha)
        integrated = git(integration, 'rev-parse', 'HEAD')
        assert.ok(git(integration, 'diff', '--name-only', next, integrated).split('\n').filter(Boolean).every(file => generatedFiles.has(file)), 'Integration changed newer beta code')
      }
      specs = [`${sha}:refs/heads/main`, `${integrated}:refs/heads/next`]
      recheckVotes()
    }
    if (push) push(specs)
    else {
      assert.ok(pushToken, 'OFM_RELEASE_PUSH_TOKEN is required for protected branch updates')
      const origin = git(directory, 'remote', 'get-url', 'origin').replace(/\.git$/, '')
      assert.equal(origin.toLowerCase(), `https://github.com/${repository}`.toLowerCase(), 'Push target differs from this repository')
      const auth = Buffer.from(`x-access-token:${pushToken}`).toString('base64')
      execFileSync('git', ['-c', `core.hooksPath=${hooks}`, 'push', '--atomic', 'origin', ...specs], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}` } })
    }
    return { tag: plan.tag, sha, result: startRelease(repository, plan.tag, sha, api) }
  } finally {
    for (const worktree of worktrees.reverse()) nativeGit(directory, 'worktree', 'remove', '--force', worktree)
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main', 'Beta automation must run the trusted main workflow')
  const repository = process.env.GITHUB_REPOSITORY
  const command = process.argv[2]
  if (command === 'plan') {
    const plan = planBetaCycle(process.env.BETA_CYCLE_MODE, { repository })
    console.log(JSON.stringify(plan, null, 2))
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `action=${plan.action}\nplan=${JSON.stringify(plan)}\n`)
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Beta 自动发行检查\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`)
  } else {
    assert.equal(command, 'execute', 'Usage: beta-release.mjs plan|execute')
    const signingKey = process.env.OFM_RELEASE_SIGNING_KEY
    const pushToken = process.env.OFM_RELEASE_PUSH_TOKEN
    delete process.env.OFM_RELEASE_SIGNING_KEY
    delete process.env.OFM_RELEASE_PUSH_TOKEN
    const result = executeBetaPlan(JSON.parse(process.env.BETA_PLAN), { repository, signingKey, pushToken })
    console.log(JSON.stringify(result, null, 2))
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Beta 自动发行处理\n\n版本：${result.tag}\n\n源码：${result.sha}\n\n${result.result}\n`)
  }
}

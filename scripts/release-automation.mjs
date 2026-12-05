/** Tag-driven GitHub releases. No version bump, signing key or npm publication. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compareVersions } from '../src/semver.js'

const root = fileURLToPath(new URL('../', import.meta.url))
export const BETA_OBSERVATION_MS = 24 * 60 * 60 * 1000
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

export function parseReleaseTag(tag) {
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(rc|beta)\.([1-9]\d*))?$/.exec(tag ?? '')
  assert.ok(match, 'Use vX.Y.Z, vX.Y.Z-beta.N or vX.Y.Z-rc.N (N starts at 1)')
  return { tag, version: tag.slice(1), series: tag.slice(1).split('-')[0], prerelease: Boolean(match[4]), channel: match[4] ?? 'stable' }
}

export function previousReleaseTag(tags, current) {
  const older = tags.flatMap(tag => {
    try { return [parseReleaseTag(tag)] } catch { return [] }
  }).filter(row => compareVersions(row.version, current.version) < 0)
  const candidates = current.prerelease
    ? older.filter(row => row.channel === current.channel && row.series === current.series)
    : []
  return (candidates.length ? candidates : older.filter(row => !row.prerelease))
    .sort((a, b) => compareVersions(b.version, a.version))[0]?.tag
}

export function checkVersions(directory, version) {
  for (const prefix of ['', 'packages/standalone/', 'packages/desktop/']) {
    const pkg = json(path.join(directory, prefix, 'package.json'))
    const lock = json(path.join(directory, prefix, 'package-lock.json'))
    assert.equal(pkg.version, version, `${prefix}package.json version differs from the tag`)
    assert.equal(lock.version, version, `${prefix}package-lock.json version differs from the tag`)
    assert.equal(lock.packages?.['']?.version, version, `${prefix}lockfile root version differs from the tag`)
  }
  assert.equal(json(path.join(directory, 'packages/desktop/src-tauri/tauri.conf.json')).version, version, 'Tauri version differs from the tag')
  const cargo = fs.readFileSync(path.join(directory, 'packages/desktop/src-tauri/Cargo.toml'), 'utf8')
  assert.equal(/\[package\][\s\S]*?\nversion = "([^"]+)"/.exec(cargo)?.[1], version, 'Cargo package version differs from the tag')
  const lock = fs.readFileSync(path.join(directory, 'packages/desktop/src-tauri/Cargo.lock'), 'utf8')
  assert.equal(/\[\[package\]\]\r?\nname = "ofm-desktop"\r?\nversion = "([^"]+)"/.exec(lock)?.[1], version, 'Cargo lock version differs from the tag')
}

export function inspectRelease(tag, directory = root) {
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim()
  const release = parseReleaseTag(tag)
  const sha = git('rev-parse', 'HEAD')
  assert.equal(git('rev-parse', `refs/tags/${tag}^{commit}`), sha, 'Checkout must be the exact tagged commit')
  const contains = branch => spawnSync('git', ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${branch}`], { cwd: directory }).status === 0
  assert.ok(contains(release.prerelease ? 'next' : 'main'), 'Stable tags must come from main; beta/RC tags must come from next')
  if (release.prerelease) assert.ok(!contains('main'), 'Prerelease source must stay outside the stable main update feed')
  checkVersions(directory, release.version)
  const previous = previousReleaseTag(git('tag', '--merged', sha).split('\n'), release)
  const betaSource = /^OFM-Beta-Source: (v[^\r\n]+)$/m.exec(git('log', '-1', '--format=%B'))?.[1]
  if (betaSource) assert.equal(parseReleaseTag(betaSource).channel, 'beta', 'Invalid beta promotion source')
  return { ...release, sha, previous, ...(betaSource ? { betaSource } : {}) }
}

export function stageInstaller(platform, source, destination, directory = root, arch = process.arch) {
  assert.ok(['windows', 'macos'].includes(platform), 'Unknown installer platform')
  assert.ok(['x64', 'arm64'].includes(arch), 'Unsupported installer architecture')
  if (platform === 'windows') assert.equal(arch, 'x64', 'The Windows updater currently supports x64 only')
  const extension = platform === 'windows' ? '.exe' : '.dmg'
  const files = fs.readdirSync(source).filter(name => name.endsWith(extension))
  assert.equal(files.length, 1, 'Expected exactly one installer')
  const sourceFile = path.join(source, files[0])
  assert.ok(fs.lstatSync(sourceFile).isFile() && fs.statSync(sourceFile).size > 0, 'Installer must be a nonempty regular file')
  const version = json(path.join(directory, 'packages/desktop/package.json')).version
  parseReleaseTag(`v${version}`)
  const suffix = platform === 'windows' ? 'x64-setup.exe' : `${arch === 'arm64' ? 'aarch64' : 'x64'}.dmg`
  fs.mkdirSync(destination, { recursive: true })
  fs.copyFileSync(sourceFile, path.join(destination, `Our.Free.Model_${version}_${suffix}`))
}

export function collectAssets(directory, version) {
  const main = [`dsh-our-free-model-${version}.tgz`, `ebony-vinyl-dsh-our-free-model-${version}.tgz`, `Our.Free.Model_${version}_x64-setup.exe`]
  const names = fs.readdirSync(directory)
  const mac = names.filter(name => ['aarch64', 'x64'].some(arch => name === `Our.Free.Model_${version}_${arch}.dmg`))
  assert.equal(mac.length, 1, 'Expected exactly one macOS community installer')
  assert.deepEqual(names.sort(), [...main, ...mac].sort(), 'Missing, extra or incorrectly versioned release assets')
  const read = name => {
    const file = path.join(directory, name)
    assert.ok(fs.lstatSync(file).isFile(), `Asset must be a regular file: ${name}`)
    const size = fs.statSync(file).size
    assert.ok(size > 0, `Asset is empty: ${name}`)
    return { name, file, size, digest: `sha256:${sha256(file)}` }
  }
  return { main: main.map(read), macos: mac.map(read) }
}

export function renderNotes(release, repository, generated, authors = [], community = false) {
  const logins = new Set(authors.filter(author => author?.type !== 'Bot').map(author => author?.login))
  for (const match of generated.matchAll(/\bby @([a-z\d-]+)(?=\s|$)/gi)) logins.add(match[1])
  for (const match of generated.matchAll(/^\* @([a-z\d-]+) made their first contribution/gmi)) logins.add(match[1])
  const people = [...logins].filter(login => /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(login ?? '')).sort((a, b) => a.localeCompare(b))
  const base = `https://github.com/${repository}`
  const intro = community
    ? '> macOS 非官方社区构建：未经过 Apple 签名与公证，首次运行可能被 Gatekeeper 拦截。本构建不改变 Latest。\n\n'
    : release.prerelease ? '> 预发行版本，仅供测试；正式版用户不会通过 main 更新源收到本版。\n\n' : ''
  const body = generated.replace(/\r\n/g, '\n').replace(/^\*\*Full Changelog\*\*:.*$/gm, '')
    .replace(/^## What's Changed$/gm, '## 本次更新')
    .replace(/^## New Contributors$/gm, '## 首次贡献者')
    .replace(/^([*-] @[a-z\d-]+) made their first contribution in (.+)$/gmi, '$1 首次贡献于 $2')
    .replace(/^([*-] .+) by (@[a-z\d[\]-]+) in (.+)$/gmi, '$1，由 $2 贡献（$3）').trim()
  const comparison = release.previous ? `${base}/compare/${release.previous}...${release.tag}` : `${base}/commits/${release.tag}`
  const contributors = people.length ? `\n\n## 贡献者\n${people.map(login => `<a href="https://github.com/${login}"><img src="https://github.com/${login}.png?size=64" width="48" height="48" alt="@${login}" /></a>`).join(' ')}\n\n${people.map(login => `@${login}`).join(' ')}` : ''
  const fallback = release.previous ? '本次没有可列出的拉取请求，请查看完整变更记录。' : '首次发行，完整记录见下方链接。'
  return `${intro}${body || `## 本次更新\n${fallback}`}\n\n**完整变更记录**：${comparison}${contributors}\n\n## 下载与校验\n${community ? '下载本页对应架构的 dmg。此包为未签名的社区构建。' : 'DSH 插件使用 tgz；Windows x64 桌面版使用 setup.exe。scoped 安装使用 ebony-vinyl 前缀的 tgz。'}${release.channel === 'beta' ? '\nmacOS dmg 为未签名、未公证的社区构建，首次运行可能被 Gatekeeper 拦截。' : ''}\n各文件的 SHA-256 见本页的 SHA256SUMS。\n\n源码提交：[${release.sha.slice(0, 7)}](${base}/commit/${release.sha})\n<!-- ofm-release-source:${release.sha} -->\n`
}

export function githubApi(endpoint, method = 'GET', body) {
  const args = ['api', '--method', method, endpoint]
  if (body !== undefined) args.push('--input', '-')
  const output = execFileSync('gh', args, { encoding: 'utf8', input: body === undefined ? undefined : JSON.stringify(body), maxBuffer: 16 * 1024 * 1024 })
  return output.trim() ? JSON.parse(output) : null
}

export function paginated(api, endpoint, select = value => value) {
  const rows = []
  for (let page = 1; ; page++) {
    const batch = select(api(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`))
    rows.push(...batch)
    if (batch.length < 100) return rows
  }
}

export function verifyUploadedAssets(release, expected) {
  const actual = release.assets ?? []
  assert.deepEqual(actual.map(asset => asset.name).sort(), expected.map(asset => asset.name).sort(), 'Uploaded asset names differ from the complete release')
  for (const asset of expected) {
    const remote = actual.find(row => row.name === asset.name)
    assert.equal(remote.state, 'uploaded', `Asset is not uploaded: ${asset.name}`)
    assert.equal(remote.size, asset.size, `Uploaded size differs: ${asset.name}`)
    assert.equal(remote.digest, asset.digest, `Uploaded SHA-256 differs: ${asset.name}`)
  }
}

export function publishRelease(release, repository, directory, { api = githubApi, upload = (tag, files) => execFileSync('gh', ['release', 'upload', tag, ...files, '--repo', repository, '--clobber'], { stdio: 'inherit' }) } = {}) {
  assert.match(repository ?? '', /^[a-z\d_.-]+\/[a-z\d_.-]+$/i, 'Invalid GitHub repository')
  const assets = collectAssets(directory, release.version)
  const endpoint = `repos/${repository}`
  const communityTag = `macos-v${release.version}-unofficial`
  const checkSource = () => {
    assert.equal(api(`${endpoint}/commits/${release.tag}`).sha, release.sha, 'Remote release tag moved since validation')
    const refs = release.channel === 'beta' ? [] : api(`${endpoint}/git/matching-refs/tags/${communityTag}`)
    if (refs.some(row => row.ref === `refs/tags/${communityTag}`)) {
      assert.equal(api(`${endpoint}/commits/${communityTag}`).sha, release.sha, 'Community tag points to a different source commit')
    }
  }
  checkSource()
  const releases = paginated(api, `${endpoint}/releases`)
  if (release.channel === 'beta') {
    assert.ok(!releases.some(row => {
      try { return !row.draft && row.prerelease && parseReleaseTag(row.tag_name).channel === 'beta' && compareVersions(row.tag_name.slice(1), release.version) > 0 } catch { return false }
    }), 'A newer beta is already published; an older beta cannot replace it')
  }
  let generated = api(`${endpoint}/releases/generate-notes`, 'POST', {
    tag_name: release.tag, target_commitish: release.sha,
    ...(release.previous ? { previous_tag_name: release.previous } : {}), configuration_file_path: '.github/release.yml',
  }).body
  const commits = release.previous ? paginated(api, `${endpoint}/compare/${release.previous}...${release.tag}`, result => result.commits) : []
  const authors = commits.map(commit => commit.author)
  // Forks may have the upstream commits but none of its PR associations.
  if (!generated.replace(/^\*\*Full Changelog\*\*:.*$/gm, '').trim()) {
    const changes = commits.filter(commit => commit.author?.type !== 'Bot').map(commit => {
      assert.match(commit.sha, /^[a-f\d]{40}$/i, 'Invalid commit SHA from GitHub')
      const title = String(commit.commit?.message ?? '').split('\n')[0].replace(/[\\`*_[\]<>]/g, '\\$&')
      const author = /^[a-z\d-]+$/i.test(commit.author?.login ?? '') ? `，由 @${commit.author.login} 贡献` : ''
      return `* ${title}${author}（[${commit.sha.slice(0, 7)}](https://github.com/${repository}/commit/${commit.sha})）`
    })
    if (changes.length) generated = `## 本次更新\n${changes.join('\n')}`
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-release-'))
  try {
    const groups = [
      { tag: release.tag, name: `Our Free Model ${release.version} — ${release.prerelease ? '预发行版' : '正式版'}`, files: release.channel === 'beta' ? [...assets.main, ...assets.macos] : assets.main, community: false },
      ...(release.channel === 'beta' ? [] : [{ tag: communityTag, name: `Our Free Model ${release.version} macOS — 社区构建`, files: assets.macos, community: true }]),
    ].map((group, index) => {
      const folder = path.join(scratch, String(index))
      fs.mkdirSync(folder)
      const sums = path.join(folder, 'SHA256SUMS')
      fs.writeFileSync(sums, group.files.map(file => `${file.digest.slice(7)} *${file.name}\n`).join(''))
      group.files.push({ name: 'SHA256SUMS', file: sums, size: fs.statSync(sums).size, digest: `sha256:${sha256(sums)}` })
      group.body = renderNotes(release, repository, generated, authors, group.community)
      group.existing = releases.find(row => row.tag_name === group.tag)
      if (group.existing) {
        assert.ok(group.existing.body?.includes(`<!-- ofm-release-source:${release.sha} -->`), `Refusing to overwrite an unrelated release: ${group.tag}`)
        assert.equal(group.existing.prerelease, release.prerelease, 'Existing release channel differs')
        if (!group.existing.draft) verifyUploadedAssets(group.existing, group.files)
      }
      return group
    })
    for (const group of groups) {
      if (group.existing && !group.existing.draft) continue
      const fields = { name: group.name, body: group.body, draft: true, prerelease: release.prerelease, make_latest: 'false' }
      const draft = group.existing
        ? api(`${endpoint}/releases/${group.existing.id}`, 'PATCH', fields)
        : api(`${endpoint}/releases`, 'POST', { ...fields, tag_name: group.tag, target_commitish: release.sha })
      group.id = draft.id
      upload(group.tag, group.files.map(file => file.file))
      verifyUploadedAssets(api(`${endpoint}/releases/${draft.id}`), group.files)
    }
    checkSource()
    if (release.channel === 'beta') for (const row of releases) {
      if (row.draft || !row.prerelease || row.tag_name === release.tag || !/<!-- ofm-release-source:[a-f\d]{40} -->/.test(row.body ?? '')) continue
      try { if (parseReleaseTag(row.tag_name).channel !== 'beta') continue } catch { continue }
      assert.ok(Date.now() - Date.parse(row.published_at) >= BETA_OBSERVATION_MS, 'Previous beta must remain available for 24 hours; hourly recovery will retry publication')
    }
    // Publish the community build first; a failure must leave the main release in draft.
    for (const group of [...groups].reverse()) {
      if (group.existing && !group.existing.draft) continue
      const newerStableExists = releases.some(row => {
        try { return !row.draft && !row.prerelease && !parseReleaseTag(row.tag_name).prerelease && compareVersions(row.tag_name.slice(1), release.version) > 0 } catch { return false }
      })
      const makeLatest = !group.community && !release.prerelease && !newerStableExists
      const published = api(`${endpoint}/releases/${group.id}`, 'PATCH', { draft: false, prerelease: release.prerelease, make_latest: String(makeLatest) })
      assert.equal(published.draft, false, 'Release remained in draft')
      assert.equal(published.prerelease, release.prerelease, 'Published release has the wrong channel')
      verifyUploadedAssets(published, group.files)
      console.log(`Published ${group.tag}${makeLatest ? ' (latest stable)' : ''}`)
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const command = process.argv[2]
  if (command === 'stage') {
    stageInstaller(...process.argv.slice(3))
  } else {
    assert.ok(['check', 'publish'].includes(command), 'Usage: release-automation.mjs check|publish|stage <windows|macos> <source> <destination>')
    const release = inspectRelease(process.env.RELEASE_TAG)
    if (command === 'publish') {
      publishRelease(release, process.env.GITHUB_REPOSITORY, process.env.RELEASE_ASSETS)
      const { applyBetaReleasePolicy } = await import('./beta-release.mjs')
      applyBetaReleasePolicy(release, process.env.GITHUB_REPOSITORY)
    }
    else {
      console.log(JSON.stringify(release, null, 2))
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `sha=${release.sha}\ntag=${release.tag}\nprerelease=${release.prerelease}\n`)
    }
  }
}

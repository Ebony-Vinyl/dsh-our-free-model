// Exercise the real 3.0.5 updater against two consecutive main snapshots.
// This repository is disposable, with no remote, release key or network.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { OUTPUT_FILES, prepareRelease } from '../prepare-release.mjs'
import { legacyBridgeActive } from '../legacy-release-bridge.mjs'

export async function exerciseLegacyBridge({ scratch, historical, pkgDir, tree, privateKey, verifyKey }) {
  const repo = path.join(scratch, 'legacy-main')
  const installation = path.join(scratch, 'legacy-install')
  fs.cpSync(pkgDir, installation, { recursive: true })
  fs.mkdirSync(repo)
  const git = (...args) => execFileSync('git', args, { cwd: repo, maxBuffer: 8 * 1024 * 1024 })
  const head = () => git('rev-parse', 'HEAD').toString().trim()
  const commit = message => {
    git('add', '-A')
    git('commit', '-qm', message)
  }
  git('init', '-q', '--initial-branch=main')
  git('config', 'user.name', 'OFM fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'core.autocrlf', 'false')
  git('config', 'commit.gpgsign', 'false')
  for (const file of [...tree.files.map(row => row.path), ...OUTPUT_FILES]) {
    const dest = path.join(repo, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, tree.readFile(file))
  }
  const refresh = () => {
    assert.ok(legacyBridgeActive(repo))
    const candidate = head()
    const output = path.join(scratch, candidate)
    const result = prepareRelease({ repo, base: candidate, candidate, signingKey: privateKey, verificationKey: verifyKey, output })
    assert.ok(result.changedPaths.includes('feed/manifest.json'))
    assert.ok(result.changedPaths.every(file => OUTPUT_FILES.includes(file)))
    git('apply', '--index', path.join(output, 'release.patch'))
    commit('刷新旧版清单及目录')
  }
  commit('合入渠道变更')
  refresh()
  const entry = path.join(repo, 'index.js')
  fs.appendFileSync(entry, '\n// later change to a shipped file\n')
  commit('首次发布前再次修改运行时文件')
  let snapshot = head()
  const updater = new historical.PluginUpdater({
    pkgDir: installation, dataDir: path.join(scratch, 'legacy-data'), manifestPublicKey: verifyKey, settings: () => ({}),
    fetchImpl: async raw => {
      const url = new URL(raw)
      if (url.hostname === 'api.github.com' && url.pathname.endsWith('/commits/main')) return Response.json({ sha: snapshot })
      const prefix = '/Ebony-Vinyl/dsh-our-free-model/' + snapshot + '/'
      assert.equal(url.hostname, 'raw.githubusercontent.com')
      assert.ok(url.pathname.startsWith(prefix), url.pathname)
      return new Response(fs.readFileSync(path.join(repo, decodeURIComponent(url.pathname.slice(prefix.length)))))
    },
  })
  await assert.rejects(updater.apply(), /staging failed.*index\.js/)
  assert.equal(updater.currentVersion(), '3.0.5')
  refresh()
  snapshot = head()
  await updater.apply()
  assert.equal(updater.currentVersion(), tree.pkg.version)
  for (const file of tree.files) {
    assert.ok(fs.readFileSync(path.join(installation, file.path)).equals(fs.readFileSync(path.join(repo, file.path))), file.path)
  }
  fs.mkdirSync(path.join(repo, 'feed/bootstrap'))
  fs.writeFileSync(path.join(repo, 'feed/bootstrap/entry'), 'frozen')
  commit('首次同步过渡包')
  assert.equal(legacyBridgeActive(repo), false)
  git('rm', '-qr', 'feed/bootstrap')
  commit('删除过渡包也不能重新开启旧版签名')
  assert.equal(legacyBridgeActive(repo), false)
  console.log('ok 3.0.5 rejected stale hashes, then installed all', tree.files.length, 'files after a second main push')
}

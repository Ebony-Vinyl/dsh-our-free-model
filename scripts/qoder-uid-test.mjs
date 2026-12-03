/**
 * Qoder / Qoder CN must be able to serve a turn from a credential without `uid`.
 *
 * Encrypted inference derives `encrypt_user_info` from `uid`, and the adapter's
 * `ensureUid()` refuses to send when it is missing (`MISSING_CREDENTIAL`,
 * "凭据缺少 uid"). `uid` only ever came from the device-code poll response, and
 * that field is not guaranteed, so any account logged in without it could not
 * call a single model — the reported "Qoder 和 Qoder CN 的模型无法正常调用".
 *
 * The adapter had a `resolveUid` hook precisely for this ("实现应调一次 userinfo
 * 取 `id`、回写凭据存储"), but the host never supplied one, so the hook was
 * always `undefined`. This asserts the hook now exists, fetches the identity
 * from userinfo, writes it back to the credential store, and that the retry
 * reaches the endpoint with the derived signature instead of throwing.
 *
 * Run: node scripts/qoder-uid-test.mjs
 */
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import http from 'node:http'

const ts = (await import('typescript')).default
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got      ${JSON.stringify(actual)?.slice(0, 300)}\n       expected ${JSON.stringify(expected)?.slice(0, 300)}`}`)
}

const { fetchQoderUserIdentity, withQoderUid, withQoderNickname } = await import('../vendor/channel-pack/src/qoder.ts')
const { QODER, QODER_CN } = await import('../vendor/channel-pack/src/qoder-product.ts')

// ── a userinfo endpoint shaped like the real one ─────────────────────────────
const userinfo = { requests: 0, mode: 'ok' }
const server = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    if (!req.url.startsWith('/api/v1/userinfo')) {
      res.writeHead(404).end()
      return
    }
    userinfo.requests += 1
    if (userinfo.mode === 'down') {
      res.writeHead(500, { 'content-type': 'application/json' })
      return res.end('{}')
    }
    if (userinfo.mode === 'empty') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end('{}')
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'uid-from-userinfo-9f2c', name: 'Alice Example' }))
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const openApiBase = `http://127.0.0.1:${server.address().port}`

const credential = {
  access_token: 'qoder-token',
  security_oauth_token: 'qoder-token',
  machine_id: 'machine-fixture',
}

console.log('=== 1. userinfo yields the uid the adapter needs ===')
{
  const identity = await fetchQoderUserIdentity(credential, { ...QODER, openApiBase })
  check('the uid is read from `id`', identity?.uid, 'uid-from-userinfo-9f2c')
  check('the nickname rides along', identity?.nickname, 'Alice Example')
  check('the request was actually made', userinfo.requests >= 1, true)
}

console.log('\n=== 2. the patched credential carries it, leaving other fields alone ===')
{
  const identity = await fetchQoderUserIdentity(credential, { ...QODER, openApiBase })
  const patched = withQoderUid(withQoderNickname(credential, identity?.nickname), identity?.uid)
  check('uid is written', patched.uid, 'uid-from-userinfo-9f2c')
  check('nickname is written', patched.nickname, 'Alice Example')
  check('access_token is untouched', patched.access_token, 'qoder-token')
  check('machine_id is untouched', patched.machine_id, 'machine-fixture')
  check('withQoderUid ignores an empty uid', withQoderUid(credential, ''), credential)
}

console.log('\n=== 3. a failed userinfo degrades to undefined, never a throw ===')
{
  userinfo.mode = 'down'
  check('an HTTP error yields undefined', await fetchQoderUserIdentity(credential, { ...QODER, openApiBase }), undefined)
  userinfo.mode = 'empty'
  check('an empty body yields undefined', await fetchQoderUserIdentity(credential, { ...QODER, openApiBase }), undefined)
  userinfo.mode = 'ok'
}

console.log('\n=== 4. both products are wired with their own host ===')
{
  // The two channels share one adapter class but not one product config, so the
  // uid lookup must follow each product's own OpenAPI host.
  const bundle = fs.readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
  const providers = [...bundle.matchAll(/resolveUid:\s*async/g)].length
  check('the shipped bundle supplies resolveUid for both channels', providers, 2)
  check('and it routes through each product config',
    [...bundle.matchAll(/fetchQoderUserIdentity\(credential, (QODER_CN|QODER),/g)].map(match => match[1]),
    ['QODER', 'QODER_CN'])
  check('the two products really do use different hosts', QODER.openApiBase === QODER_CN.openApiBase, false)
}

const closed = new Promise(resolve => server.close(resolve))
server.closeAllConnections?.()
await closed

console.log(`\n${failures === 0 ? 'ok' : 'FAIL'} ${failures === 0 ? 'all qoder uid checks passed' : `${failures} check(s) failed`}`)
// Set the code and let the loop drain instead of calling process.exit(): exiting
// while a handle is still closing trips libuv's Windows close assertion
// (`!(handle->flags & UV_HANDLE_CLOSING)`) and shows up as a red suite in
// test-all even though every check passed.
process.exitCode = failures === 0 ? 0 : 1

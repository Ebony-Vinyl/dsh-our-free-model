/** Real standalone owner session, native authority, artifact worker and product model bridge.
 * The upstream and authentication adapter are synthetic; no live channel acceptance is claimed. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startStandalone } from '../packages/standalone/service.mjs'
import { minimalManifest } from '../packages/plugin-sdk/src/vectors.mjs'
import { accountKey, formInput, importKindFor, nativeRpc, parseImportSnapshot, presentationUrl, publicModelId, sessionParams } from '../packages/standalone/frontend/native-data.mjs'
import { loadPlaywright } from './lib/playwright.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const playwright = loadPlaywright() ?? (() => { try { return require('D:/Cache/npm-global/node_modules/playwright') } catch { return null } })()
const quiet = { warn() {}, info() {}, log() {} }
const secret = 'synthetic-native-ui-key-never-a-personal-credential'
const scope = { packageId: 'tools-search1api', providerId: 'search1api' }

test('native input, URL, scope and submitted-secret error handling', async () => {
  const schema = { properties: { key: { type: 'string' }, enabled: { type: 'boolean' }, limit: { type: 'integer' }, choice: { type: 'string', enum: ['a', 'b'] } }, required: ['key'] }
  assert.deepEqual(formInput(schema, { key: ' value ', enabled: false, limit: '3', choice: 'a' }), { key: ' value ', enabled: false, limit: 3, choice: 'a' })
  assert.throws(() => formInput(schema, {}), /INPUT_REQUIRED/)
  assert.throws(() => formInput(schema, { key: 'a', limit: 'NaN' }), /INPUT_INVALID/)
  assert.equal(presentationUrl('javascript:alert(1)'), null)
  assert.equal(presentationUrl('https://user:secret@example.com/'), null)
  assert.equal(presentationUrl('http://example.com/'), null)
  assert.equal(presentationUrl('https://login.example.com/device?state=bound'), 'https://login.example.com/device?state=bound')
  const session = { transactionId: 'fixture', nonce: 'bound-nonce', callbackUri: 'ofm://callback', privateState: secret }
  assert.deepEqual(sessionParams(session), { transactionId: 'fixture', nonce: 'bound-nonce', callbackUri: 'ofm://callback' })
  assert.equal(publicModelId(scope, { id: 'provider/model' }), 'subscription:native:tools-search1api:search1api:provider%2Fmodel')
  assert.notEqual(accountKey({ ...scope, accountId: 'a' }), accountKey({ ...scope, accountId: 'b' }))
  assert.equal(importKindFor({ inputSchema: { properties: { selection: { 'x-ofm-importKind': 'cli' } } } }), 'cli')
  assert.equal(importKindFor({}), 'desktop')
  assert.deepEqual(parseImportSnapshot('\uFEFF{"config":{"fixture":true}}', 32), { config: { fixture: true } })
  assert.throws(() => parseImportSnapshot('{}', 192 * 1024 + 1), /IMPORT_FILE_SIZE_INVALID/)
  assert.throws(() => parseImportSnapshot('[1,2]', 5), /IMPORT_JSON_OBJECT_REQUIRED/)
  assert.throws(() => parseImportSnapshot('{"token":"' + secret + '"', 100), error => error.message === 'IMPORT_JSON_INVALID' && !error.message.includes(secret))
  let seen
  await nativeRpc(async (...args) => { seen = args; return { channels: [] } }, undefined, 'channels.list')
  assert.deepEqual(seen[1], { method: 'channels.list', params: {} })
  await assert.rejects(nativeRpc(async () => { throw new Error('Rejected ' + secret) }, scope, 'auth.begin', { input: { nested: { key: secret } } }), error => !error.message.includes(secret) && error.message.includes('[redacted]'))
  await assert.rejects(nativeRpc(async () => { throw new Error('Rejected ' + secret) }, scope, 'imports.select', { value: { keys: { key: secret } } }), error => !error.message.includes(secret))
})

test('native account UI runs through actual standalone APIs and persists account model selection', { timeout: 120000, skip: !playwright && 'Playwright is not installed' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-native-ui-'))
  let service, upstream, browser
  const originalFetch = globalThis.fetch, previousUpstream = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'http://127.0.0.1:1'
  globalThis.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? originalFetch(input, options) : Promise.resolve(Response.json({ data: [] }))
  }
  let blockedStarted = 0, blockedCancelled = 0, upstreamCalls = 0, actionCalls = 0, importCalls = 0, selectedImport
  try {
    upstream = http.createServer(async (req, res) => {
      if (req.url !== '/chat') { req.resume(); return res.end('{"data":[]}') }
      upstreamCalls++
      assert.match(req.headers.authorization, /^Bearer synthetic-/)
      for await (const _ of req) {}
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"choices":[{"index":0,"delta":{"content":"native-ui-fixture-answer"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${upstream.address().port}`
    const model = id => ({ id, name: id === 'fixture/one' ? 'Fixture One' : 'Fixture Two', providerId: scope.providerId, operationKinds: ['chat'], contextWindow: null, maxOutput: null, source: { version: '1.0.0', source: 'Synthetic UI mechanism fixture', verifiedAt: null, evidenceRef: null } })
    const models = [model('fixture/one'), model('fixture-two')]
    const method = (id, kind, properties = {}, required = []) => ({ id, kind, label: 'Fixture ' + id, inputSchema: { type: 'object', properties, required }, resumable: false })
    const methods = [method('key', 'api-key', { key: { type: 'string', title: 'Fixture key' } }, ['key']), method('sms', 'form', { phone: { type: 'string', title: 'Fixture phone' } }, ['phone']), method('device', 'device-code'), method('blocking', 'browser'), method('snapshot', 'manual', { selection: { type: 'string', 'x-ofm-importKind': 'cli' } }, ['selection'])]
    const manifest = structuredClone(minimalManifest)
    Object.assign(manifest, { id: scope.packageId, name: 'Synthetic native UI', version: '1.0.0', permissions: { network: [origin, 'https://login.fixture.example'], secrets: [], storage: false } })
    manifest.contributes.providers = [{ id: scope.providerId, name: 'Synthetic native UI', operationKinds: ['chat'], authMethods: methods,
      actions: [{ id: 'checkin', label: 'Fixture check-in', kind: 'checkin', inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'object' }, idempotent: true, reentrant: false, sideEffects: ['synthetic-checkin'] }] }]
    manifest.contributes.tools = [{ id: 'search', name: 'Fixture search', description: 'Synthetic Search1API form regression', inputSchema: { type: 'object', properties: {
      query: { type: 'string', title: 'Search query', minLength: 1, maxLength: 5000 },
      includeSites: { type: 'array', title: 'Include sites', items: { type: 'string', minLength: 1, maxLength: 253 }, maxItems: 20 },
    }, required: ['query'], additionalProperties: false }, permissions: ['tools.execute'], accountRequired: true, idempotent: true }]
    const sourceDirectory = path.join(directory, scope.packageId); fs.mkdirSync(sourceDirectory)
    fs.writeFileSync(path.join(sourceDirectory, 'main.mjs'), `export function createPlugin(){return {providers:{'${scope.providerId}':{'request.prepare'(input){return {requestId:input.requestId,transport:'sse',url:${JSON.stringify(origin + '/chat')},method:'POST',body:input.input,credentialRef:input.extensions.ofmCredentialRef,responseProtocol:'openai-chat'}}}},tools:{search:{call({input}){return {query:input.query,includeSites:input.includeSites??[]}}}}}}`)
    fs.writeFileSync(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
    fs.writeFileSync(path.join(sourceDirectory, 'LICENSE'), 'MIT synthetic fixture only\n')
    fs.writeFileSync(path.join(sourceDirectory, 'NOTICE'), 'Synthetic fixture, no real upstream validation\n')
    fs.writeFileSync(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files: ['main.mjs', 'ofm-plugin.json', 'ofm-build.json', 'LICENSE', 'NOTICE'], licenseFiles: ['LICENSE'], noticeFiles: ['NOTICE'] }))
    const { buildPackage, verifyArtifact } = await import(pathToFileURL(path.resolve(root, '../ofm-extensions/scripts/artifact-lib/index.mjs')).href)
    const artifact = buildPackage({ sourceDirectory, artifactsRoot: path.join(directory, 'artifacts') }), checked = verifyArtifact(artifact.path)
    const complete = () => ({ state: 'completed', credential: { secrets: { access: secret } } })
    const nativeCandidate = { id: 'fixture-native-ui', purpose: 'product', environment: {}, permissionGrants: { 'tools-search1api': ['tools.execute'] }, authHost: { browser: { open: async () => {} } },
      selectImport({ packageId, kind, value }) { importCalls++; assert.equal(packageId, scope.packageId); assert.equal(kind, 'cli'); assert.deepEqual(value, { config: { fixture: true }, keys: { access: secret } }); selectedImport = 'synthetic-import-selection'; return { selection: selectedImport, expiresAt: Date.now() + 900000, source: 'uploaded-json' } },
      snapshot: { contract: 'ofm-native-mechanism/1', packages: [{ root: path.join(artifact.path, 'files'), manifest: checked.runtime.manifest, files: checked.runtime.files, artifactDigest: checked.descriptor.digest, runtimeContentSha256: checked.descriptor.runtimeContentSha256, enabled: true }] },
      trustedProviders: [{ ...scope, artifactDigest: checked.descriptor.digest,
        adapter: { begin: async ({ method, input, signal }) => {
          if (method.id === 'blocking') { blockedStarted++; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => { blockedCancelled++; reject(signal.reason) }, { once: true })) }
          if (method.id === 'sms') return { state: 'waiting', privateState: { phone: input.phone }, presentation: { inputSchema: { type: 'object', properties: { code: { type: 'string', title: 'Fixture code' } }, required: ['code'] } } }
          if (method.id === 'device') return { state: 'waiting', privateState: { secret }, presentation: { url: 'https://login.fixture.example/device', userCode: 'FIXTURE-1234', pollIntervalMs: 600000, secret } }
          if (method.id === 'snapshot') { assert.equal(input.selection, selectedImport); return complete() }
          assert.equal(input.key, secret); return complete()
        }, step: async ({ method, input }) => { if (method.id === 'sms') assert.equal(input.code, '123456'); return complete() }, refresh: async () => ({ secrets: { access: secret } }) },
        credentialBindings: [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }],
        requestProfiles: { chat: { origin, path: '/chat', method: 'POST', credentialBindings: [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }] } },
        services: { services: {
          read: { methods: { 'models.list': async () => structuredClone(models), 'models.refresh': async () => structuredClone(models), 'usage.read': async ({ accountRef }) => ({ accountRef, state: 'unknown', fetchedAt: null, windows: [], plan: null, credits: null, calls: null }) } },
          actions: { invoke: async input => { actionCalls++; return { ...input, state: 'succeeded', result: { outcome: 'unconfirmed', fixture: true } } } },
        } },
      }],
    }
    const options = { dataDir: path.join(directory, 'host'), port: 0, refresh: false, nativeCandidate, logger: quiet }
    service = await startStandalone(options)
    const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
    browser = await playwright.chromium.launch({ headless: true, ...(process.env.OFM_BROWSER_PATH ? { executablePath: process.env.OFM_BROWSER_PATH } : fs.existsSync(edge) ? { executablePath: edge } : {}) })
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 } })
    const middlewareIds = ['middleware-nowledge-mem', 'middleware-aelios', 'middleware-respire-memory']
    const middlewarePackages = middlewareIds.map(id => ({ id, state: 'ready' }))
    const managedMiddlewareStatus = ({ nowledgeEnabled = true, aeliosEnabled = false } = {}) => ({
      packages: middlewarePackages,
      packagesManager: { enabled: true, packages: [
        { id: 'middleware-nowledge-mem', enabled: nowledgeEnabled },
        { id: 'middleware-aelios', enabled: aeliosEnabled },
        { id: 'middleware-respire-memory' },
      ] },
    })
    let controlledMiddlewareStatus = { packages: middlewarePackages, packagesManager: { enabled: false } }
    const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
    const pagesListCalls = []
    let middlewareStatusCalls = 0, pageCloseCalls = 0, pageViewCounter = 0, pageAssetsRequests = 0, openedPagePackage = '', delayedPageList, delayedPageOpen, delayedPageStatus
    let hasAeliosPage = true
    await context.route('**/api/management/native/status', async route => {
      middlewareStatusCalls++
      const response = structuredClone(controlledMiddlewareStatus)
      if (delayedPageStatus) {
        const pending = delayedPageStatus
        delayedPageStatus = undefined
        pending.started.resolve()
        await pending.release.promise
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(response) })
    })
    await context.route('**/api/management/native/rpc', async route => {
      let body
      try { body = route.request().postDataJSON() } catch {}
      if (body?.method !== 'pages.list') return route.continue()
      pagesListCalls.push(body.packageId)
      const rows = body.packageId === 'middleware-aelios' && !hasAeliosPage ? []
        : [{ packageId: body.packageId, id: 'settings', kind: 'pages', descriptor: { title: `${body.packageId} settings`, entry: 'settings.html' } }]
      if (delayedPageList?.packageId === body.packageId) {
        const pending = delayedPageList
        delayedPageList = undefined
        pending.started.resolve()
        await pending.release.promise
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) })
    })
    await context.route('**/api/management/native/pages/open', async route => {
      const body = route.request().postDataJSON()
      openedPagePackage = body.packageId
      const id = ++pageViewCounter
      if (delayedPageOpen?.packageId === body.packageId) {
        const pending = delayedPageOpen
        delayedPageOpen = undefined
        pending.started.resolve()
        await pending.release.promise
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ packageId: body.packageId, id: body.id, kind: body.kind, resourceTicket: String(id).padStart(64, 'a'), viewId: `controlled-view-${id}`, token: `controlled-token-${id}`, entry: 'settings.html', rpcMethods: [], expiresAt: Date.now() + 60000 }) })
    })
    await context.route('**/api/management/native/pages/close', async route => {
      pageCloseCalls++
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ closed: true }) })
    })
    await context.route('**/api/management/native/pages/assets/**', async route => {
      pageAssetsRequests++
      const packageId = JSON.stringify(openedPagePackage)
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><label>spaceId<input name="spaceId" value="saved-value"></label><script>setTimeout(() => parent.postMessage({type:'ofm:page:ready',packageId:${packageId},pageId:'settings'},'*'),25)</script>` })
    })
    const noSponsor = () => { if (window.top !== window) return; const day = new Date(); localStorage.setItem('ofm.sponsor.last-shown.v1', `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`) }
    await context.addInitScript(noSponsor)
    const page = await context.newPage(); page.setDefaultTimeout(10000)
    const errors = []; page.on('pageerror', error => errors.push(error.message))
    // Dismiss only the existing disclaimer; authentication is the actual bootstrap session.
    await page.goto(service.managementUrl)
    await page.locator('.ofm-disclaimer-dialog').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.ofm-disclaimer-dialog').waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '原生账户', exact: true }).click()
    await page.getByRole('button', { name: '管理账户与模型' }).click()
    const pageAction = packageId => page.locator('[data-testid="native-extension-pages"] button').filter({ hasText: packageId })
    for (const packageId of middlewareIds) await pageAction(packageId).waitFor({ state: 'visible' })
    assert.equal(middlewareStatusCalls >= 2, true, 'middleware card and page panel must read the controlled status endpoint')
    const initialPageListCount = pagesListCalls.length
    assert.ok(initialPageListCount >= middlewareIds.length, 'pages.list must be queried for every middleware entry')
    for (const packageId of middlewareIds) assert.ok(pagesListCalls.includes(packageId), `pages.list must run while package manager is disabled: ${packageId}`)
    await pageAction('middleware-nowledge-mem').click()
    const openedFrame = page.locator('iframe[title="middleware-nowledge-mem / settings"]')
    await openedFrame.waitFor({ state: 'visible' })
    const openedFrameSrc = await openedFrame.getAttribute('src')
    const spaceIdInput = page.frameLocator('iframe[title="middleware-nowledge-mem / settings"]').locator('[name="spaceId"]')
    await spaceIdInput.fill('unsaved-space-id')
    assert.ok(pageAssetsRequests > 0, 'controlled middleware iframe assets route must be used')
    const sameStateListCount = pagesListCalls.length, beforeSameStateRefresh = middlewareStatusCalls
    const statusRefresh = page.getByRole('button', { name: '刷新状态', exact: true })
    await statusRefresh.click()
    for (let attempt = 0; attempt < 100; attempt++) {
      if (middlewareStatusCalls > beforeSameStateRefresh && !(await statusRefresh.isDisabled())) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await page.waitForFunction(() => { const button = document.querySelector('.native-middleware-status button'); return !!button && !button.disabled })
    assert.ok(middlewareStatusCalls > beforeSameStateRefresh)
    for (let attempt = 0; attempt < 100 && pagesListCalls.length < sameStateListCount + middlewareIds.length; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(pagesListCalls.length, sameStateListCount + middlewareIds.length, 'status refresh must update the page list without remounting its open view')
    assert.equal(pageCloseCalls, 0, 'refreshing an unchanged status must keep the open middleware page alive')
    assert.equal(await openedFrame.getAttribute('src'), openedFrameSrc)
    assert.equal(await spaceIdInput.inputValue(), 'unsaved-space-id')
    const pageListRefresh = page.getByTestId('native-extension-pages').getByRole('button', { name: '刷新扩展页面', exact: true })
    const waitForPageList = () => pageListRefresh.and(page.locator('button:enabled')).waitFor()
    const aeliosAction = pageAction('middleware-aelios')
    const aeliosStatus = page.locator('.native-middleware-row').filter({ hasText: 'middleware-aelios' })
    for (const delayedPackageId of ['middleware-aelios', 'middleware-respire-memory']) {
      await t.test(`disabled page stays hidden while the follow-up list waits for status (${delayedPackageId} delayed)`, async () => {
        hasAeliosPage = false
        controlledMiddlewareStatus = managedMiddlewareStatus({ aeliosEnabled: true })
        const beforeHiddenList = pagesListCalls.length
        await statusRefresh.click()
        await aeliosStatus.getByText('已启用', { exact: true }).waitFor()
        for (let attempt = 0; attempt < 100 && pagesListCalls.length < beforeHiddenList + middlewareIds.length; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
        assert.deepEqual(pagesListCalls.slice(beforeHiddenList), middlewareIds)
        await waitForPageList()
        await aeliosAction.waitFor({ state: 'detached' })

        const beforeOverlap = pagesListCalls.length
        const staleList = { packageId: delayedPackageId, started: deferred(), release: deferred() }
        const followupStatus = { started: deferred(), release: deferred() }
        hasAeliosPage = true
        delayedPageList = staleList
        try {
          await pageListRefresh.click()
          await staleList.started.promise
          controlledMiddlewareStatus = managedMiddlewareStatus()
          await statusRefresh.click()
          await aeliosStatus.getByText('已停用', { exact: true }).waitFor()
          assert.equal(await aeliosAction.count(), 0, 'Aelios is hidden before the old list completes')
          delayedPageStatus = followupStatus
          staleList.release.resolve()
          await followupStatus.started.promise
          assert.deepEqual(pagesListCalls.slice(beforeOverlap), middlewareIds, 'only the old list batch has completed')
          assert.equal(await aeliosAction.count(), 0, 'the old list must keep Aelios hidden while the follow-up status is pending')
          assert.equal(pageCloseCalls, 0, 'disabling Aelios must preserve the open Nowledge page')
          assert.equal(await openedFrame.getAttribute('src'), openedFrameSrc)
          assert.equal(await spaceIdInput.inputValue(), 'unsaved-space-id')
        } finally {
          staleList.release.resolve()
          followupStatus.release.resolve()
          await waitForPageList()
        }
        assert.equal(await aeliosAction.count(), 0)
        assert.deepEqual(pagesListCalls.slice(beforeOverlap), [...middlewareIds, 'middleware-nowledge-mem', 'middleware-respire-memory'], 'the queued list refresh must omit disabled Aelios')
      })
    }
    await pageAction('middleware-nowledge-mem').waitFor({ state: 'visible' })
    await pageAction('middleware-respire-memory').waitFor({ state: 'visible' })
    assert.equal(await page.locator('.native-middleware-row').filter({ hasText: 'middleware-respire-memory' }).getByText('状态未知', { exact: true }).count(), 1)
    await t.test('disabling an open page closes it before its old list response arrives', async () => {
      const beforeCurrentDisabledLists = pagesListCalls.length
      const staleList = { packageId: 'middleware-nowledge-mem', started: deferred(), release: deferred() }
      delayedPageList = staleList
      try {
        await pageListRefresh.click()
        await staleList.started.promise
        controlledMiddlewareStatus = managedMiddlewareStatus({ nowledgeEnabled: false })
        await statusRefresh.click()
        await page.locator('.native-middleware-row').filter({ hasText: 'middleware-nowledge-mem' }).getByText('已停用', { exact: true }).waitFor()
        await openedFrame.waitFor({ state: 'detached', timeout: 3000 })
        assert.equal(await pageListRefresh.isDisabled(), true, 'the old list must still be loading after the iframe closes')
        for (let attempt = 0; attempt < 100 && pageCloseCalls === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
        assert.equal(pageCloseCalls, 1, 'the old list must still be held when the host view closes')
      } finally {
        staleList.release.resolve()
        await pageAction('middleware-nowledge-mem').waitFor({ state: 'detached' })
        await waitForPageList()
      }
      assert.deepEqual(pagesListCalls.slice(beforeCurrentDisabledLists), ['middleware-nowledge-mem', 'middleware-respire-memory', 'middleware-respire-memory'])
      assert.equal(pageCloseCalls, 1)
      assert.equal(await openedFrame.count(), 0)
      await pageAction('middleware-respire-memory').waitFor({ state: 'visible' })
    })
    const beforeReenableRefresh = middlewareStatusCalls, beforeReenableLists = pagesListCalls.length
    controlledMiddlewareStatus = managedMiddlewareStatus()
    await statusRefresh.click()
    await pageAction('middleware-nowledge-mem').waitFor({ state: 'visible' })
    for (let attempt = 0; attempt < 100 && (middlewareStatusCalls <= beforeReenableRefresh || pagesListCalls.length < beforeReenableLists + 2); attempt++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(middlewareStatusCalls > beforeReenableRefresh)
    assert.equal(pagesListCalls.length, beforeReenableLists + 2)
    const delayedOpenStarted = deferred(), releaseDelayedOpen = deferred()
    const closeCountBeforeDelayedOpen = pageCloseCalls
    delayedPageOpen = { packageId: 'middleware-nowledge-mem', started: delayedOpenStarted, release: releaseDelayedOpen }
    await pageAction('middleware-nowledge-mem').click()
    await delayedOpenStarted.promise
    assert.equal(await page.locator('iframe[title="middleware-nowledge-mem / settings"]').count(), 0, 'the delayed open response must not have mounted yet')
    assert.equal(pageCloseCalls, closeCountBeforeDelayedOpen, 'the delayed open has not produced a close yet')
    const beforeDisablePendingOpen = middlewareStatusCalls
    controlledMiddlewareStatus = managedMiddlewareStatus({ nowledgeEnabled: false })
    await statusRefresh.click()
    await pageAction('middleware-nowledge-mem').waitFor({ state: 'detached' })
    for (let attempt = 0; attempt < 100 && (middlewareStatusCalls <= beforeDisablePendingOpen || (await statusRefresh.isDisabled())); attempt++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(middlewareStatusCalls > beforeDisablePendingOpen)
    assert.equal(pageCloseCalls, closeCountBeforeDelayedOpen, 'disabling a package with an unresolved open request must wait for its view DTO')
    releaseDelayedOpen.resolve()
    for (let attempt = 0; attempt < 100 && pageCloseCalls < closeCountBeforeDelayedOpen + 1; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(pageCloseCalls, closeCountBeforeDelayedOpen + 1, 'the stale successful open response must be closed after it arrives')
    assert.equal(await page.locator('iframe[title="middleware-nowledge-mem / settings"]').count(), 0, 'a package disabled during pages.open must never mount an iframe')
    assert.equal(await pageAction('middleware-nowledge-mem').count(), 0)
    const add = async methodId => { await page.getByRole('button', { name: '添加账户', exact: true }).click(); await page.getByRole('combobox', { name: '登录方式' }).selectOption(methodId) }
    await add('blocking')
    await page.getByRole('button', { name: '开始登录', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.native-dialog-body button[data-busy]'))
    await page.getByRole('button', { name: '取消当前登录', exact: true }).click()
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(blockedStarted, 1); assert.equal(blockedCancelled, 1)
    await add('device')
    await page.getByRole('button', { name: '开始登录', exact: true }).click()
    await page.getByText('FIXTURE-1234', { exact: true }).waitFor()
    assert.equal(await page.getByRole('link', { name: '打开授权页面' }).getAttribute('href'), 'https://login.fixture.example/device')
    assert.ok(!(await page.locator('body').textContent()).includes(secret), 'presentation must not expose private state')
    await page.getByRole('button', { name: '取消登录', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click()
    assert.equal(await page.locator('.native-account-link').count(), 0)
    await add('snapshot')
    assert.equal(await page.getByRole('combobox', { name: 'JSON 快照来源' }).inputValue(), 'cli')
    const upload = page.getByLabel('选择 JSON 快照', { exact: true })
    await upload.setInputFiles({ name: 'oversized.json', mimeType: 'application/json', buffer: Buffer.alloc(192 * 1024 + 1, 32) })
    await page.getByText('请选择不超过 192 KiB 的非空 JSON 文件。', { exact: true }).waitFor()
    assert.equal(importCalls, 0)
    await upload.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"token":"' + secret + '"') })
    await page.getByText('文件必须是有效的 JSON 对象。', { exact: true }).waitFor()
    assert.ok(!(await page.locator('body').textContent()).includes(secret))
    await upload.setInputFiles({ name: 'selected-snapshot.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ config: { fixture: true }, keys: { access: secret } })) })
    await page.getByText('selected-snapshot.json', { exact: true }).waitFor()
    assert.equal(importCalls, 1)
    assert.ok(!(await page.locator('body').textContent()).includes(secret))
    assert.ok(!(await page.locator('body').textContent()).includes(selectedImport))
    await page.getByRole('button', { name: '开始登录', exact: true }).click()
    await page.getByText('登录完成', { exact: true }).waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click()
    await page.getByRole('button', { name: '移除账户', exact: true }).click()
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await page.getByRole('heading', { name: '先添加一个账户', exact: true }).waitFor()
    // An invalid code terminates this authority transaction. The UI must show
    // that terminal state instead of retaining an unusable waiting form.
    await add('sms')
    await page.getByLabel('Fixture phone').fill('13800000000')
    await page.getByRole('button', { name: '开始登录', exact: true }).click()
    await page.getByLabel('Fixture code').fill('bad-code')
    await page.getByRole('button', { name: '继续 / 检查授权', exact: true }).click()
    await page.getByText('操作失败', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('Fixture code').count(), 0)
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click()
    await add('sms')
    await page.getByLabel('Fixture phone').fill('13800000000')
    await page.getByRole('button', { name: '开始登录', exact: true }).click()
    await page.getByLabel('Fixture code').fill('123456')
    assert.equal(await page.getByLabel('Fixture code').getAttribute('type'), 'password')
    await page.getByRole('button', { name: '继续 / 检查授权', exact: true }).click()
    await page.getByText('登录完成', { exact: true }).waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click()
    await page.getByText('Fixture One', { exact: true }).waitFor()
    await page.getByLabel('账户名称').fill('Synthetic UI account')
    await page.getByRole('button', { name: '保存名称', exact: true }).click()
    await page.locator('.native-account-link').filter({ hasText: 'Synthetic UI account' }).waitFor()
    await page.getByLabel('仅所选模型', { exact: true }).check()
    assert.equal(await page.getByRole('button', { name: '保存模型选择' }).isEnabled(), false, 'empty selected set must not become allow-all')
    await page.locator('.native-model-row').filter({ hasText: 'Fixture One' }).getByRole('checkbox').check()
    await page.getByRole('button', { name: '保存模型选择' }).click()
    await page.getByText('操作完成', { exact: true }).waitFor()
    const saved = await page.evaluate(async () => (await (await fetch('/api/management/native/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'channels.list', params: {} }) })).json()).channels[0].accounts[0])
    assert.equal(saved.label, 'Synthetic UI account'); assert.deepEqual(saved.modelAllowlist, ['fixture/one'])
    await add('key')
    await page.getByRole('textbox', { name: 'Fixture key *', exact: true }).fill(secret)
    await page.getByRole('button', { name: '开始登录', exact: true }).click()
    await page.getByText('登录完成', { exact: true }).waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click()
    const accountFilter = page.getByLabel('按账号筛选模型', { exact: true })
    await page.waitForFunction(() => document.querySelector('select[aria-label="按账号筛选模型"]')?.options.length === 2)
    await page.setViewportSize({ width: 390, height: 844 })
    const secondAccount = await accountFilter.locator('option').nth(1).getAttribute('value')
    await accountFilter.focus()
    await accountFilter.press('ArrowDown')
    await page.waitForFunction(value => document.querySelector('select[aria-label="按账号筛选模型"]')?.value === value, secondAccount)
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '按账号筛选模型')
    assert.equal(await accountFilter.inputValue(), secondAccount, 'keyboard account switch must retain focus on the account filter')
    const accountNames = await page.locator('.native-account-link strong').allTextContents()
    const temporaryAccount = accountNames.find(name => name !== 'Synthetic UI account')
    assert.ok(temporaryAccount, 'focus regression requires a second account')
    await page.getByRole('button', { name: temporaryAccount, exact: false }).click()
    await page.getByRole('button', { name: '移除账户', exact: true }).click()
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await page.getByRole('heading', { name: 'Synthetic UI account', exact: true }).waitFor()
    await page.getByRole('button', { name: '使用工具', exact: true }).waitFor()
    const runSearch = async (separator, siteValues) => {
      await page.getByRole('button', { name: '使用工具', exact: true }).click()
      const queryInput = page.getByLabel('Search query')
      try { await queryInput.fill('fixture query') }
      catch { throw new Error(`Search tool form did not expose the expected query label: ${await page.locator('.native-tool-form').textContent()}`) }
      const includeSites = page.getByLabel('Include sites', { exact: true })
      await includeSites.fill(siteValues[0])
      await includeSites.press(separator)
      await includeSites.type(siteValues[1])
      assert.equal(await includeSites.inputValue(), siteValues[0] + (separator === 'Enter' ? '\n' : ',') + siteValues[1])
      await page.getByRole('button', { name: '执行工具', exact: true }).click()
      const resultNode = page.locator('[aria-label="工具调用结果"] pre')
      await resultNode.waitFor({ state: 'visible' })
      const result = await resultNode.textContent()
      assert.deepEqual(JSON.parse(result), { query: 'fixture query', includeSites: siteValues })
    }
    await runSearch('Enter', ['alpha.invalid', 'beta.invalid'])
    await runSearch(',', ['alpha.invalid', 'beta.invalid'])
    await page.locator('.native-model-row').filter({ hasText: 'Fixture One' }).getByRole('button', { name: '测试调用' }).click()
    await page.getByText('native-ui-fixture-answer', { exact: true }).waitFor()
    assert.equal(upstreamCalls, 1)
    await page.getByRole('button', { name: '读取额度', exact: true }).click()
    await page.getByText('额度未知，请以官方账户页面为准。', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Fixture check-in', exact: true }).click()
    await page.getByRole('button', { name: '确认执行', exact: true }).click()
    await page.locator('pre').filter({ hasText: 'unconfirmed' }).waitFor()
    assert.equal(actionCalls, 1)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, 'native page must fit narrow viewport')
    const screenshot = process.env.OFM_NATIVE_UI_SCREENSHOT
    if (screenshot) await page.screenshot({ path: path.resolve(screenshot), fullPage: true })
    await context.close()
    await service.close(); service = await startStandalone(options)
    const restarted = await browser.newContext({ viewport: { width: 1280, height: 960 } }), again = await restarted.newPage()
    await restarted.addInitScript(noSponsor)
    await again.goto(service.managementUrl)
    await again.getByRole('button', { name: '原生账户', exact: true }).click()
    await again.getByRole('button', { name: '管理账户与模型' }).click()
    await again.getByRole('heading', { name: 'Synthetic UI account', exact: true }).waitFor()
    assert.equal(await again.getByLabel('仅所选模型', { exact: true }).isChecked(), true)
    await again.getByRole('button', { name: '停用账户', exact: true }).click()
    await again.getByRole('button', { name: '启用账户', exact: true }).waitFor()
    await again.getByRole('button', { name: '启用账户', exact: true }).click()
    await again.getByRole('button', { name: '停用账户', exact: true }).waitFor()
    await again.getByRole('button', { name: '退出登录', exact: true }).click()
    await again.getByRole('button', { name: '确认', exact: true }).click()
    await again.getByText('已退出', { exact: true }).first().waitFor()
    await again.getByRole('button', { name: '移除账户', exact: true }).click()
    await again.getByRole('button', { name: '确认', exact: true }).click()
    await again.getByRole('heading', { name: '先添加一个账户', exact: true }).waitFor()
    assert.equal(await again.locator('.native-account-link').count(), 0)
    assert.deepEqual(errors, [])
    await restarted.close()
  } finally {
    globalThis.fetch = originalFetch
    if (previousUpstream === undefined) delete process.env.OFM_TEST_UPSTREAM; else process.env.OFM_TEST_UPSTREAM = previousUpstream
    await browser?.close(); await service?.close()
    if (upstream?.listening) { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) }
    assert.equal(path.dirname(directory).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase())
    assert.ok(path.basename(directory).startsWith('ofm-native-ui-'))
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { testEnvironment } from './test-environment.mjs'

const preloadUrl = new URL('./lib/offline-preload.mjs', import.meta.url).href
const preloadOption = `--import "${preloadUrl}"`
const checkBlocked = `const checkBlocked = error => error?.code === 'OFM_TEST_NETWORK_BLOCKED' && error.message === 'OFM_TEST_NETWORK_BLOCKED: only loopback network access is allowed'`

function probe(source, environment = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `import assert from 'node:assert/strict'\n${checkBlocked}\n${source}`], {
    env: { ...testEnvironment(), NODE_OPTIONS: preloadOption, ...environment },
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return result
}

test('offline preload allows fetch, HTTP, sockets and DNS on loopback', () => {
  probe(`
    import http from 'node:http'
    import net from 'node:net'
    import dns from 'node:dns'
    import { once } from 'node:events'
    import { promisify } from 'node:util'
    const server = http.createServer((_request, response) => response.end('loopback-ok'))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = 'http://127.0.0.1:' + server.address().port
    try {
      assert.equal(await (await fetch(address)).text(), 'loopback-ok')
      for (const request of [() => http.get(address), () => http.request(address), () => http.request({ hostname: '127.0.0.1', port: server.address().port })]) {
        const client = request()
        const response = once(client, 'response')
        client.end()
        const [message] = await response
        const chunks = []
        for await (const chunk of message) chunks.push(chunk)
        assert.equal(Buffer.concat(chunks).toString(), 'loopback-ok')
      }
      for (const connect of [net.connect, net.createConnection, options => new net.Socket().connect(options)]) {
        const socket = connect({ host: '127.0.0.1', port: server.address().port })
        await once(socket, 'connect')
        socket.destroy()
        await once(socket, 'close')
      }
      assert.equal((await dns.promises.lookup('127.0.0.1')).address, '127.0.0.1')
      assert.equal((await promisify(dns.lookup)('127.0.0.1')).address, '127.0.0.1')
      await new Promise((resolve, reject) => dns.lookup('127.0.0.1', (error, address) => {
        if (error) return reject(error)
        assert.equal(address, '127.0.0.1')
        resolve()
      }))
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  `)
})

test('offline preload rejects external fetch and non-HTTP URLs with a fixed error', () => {
  probe(`
    for (const target of ['https://example.com', 'http://example.com', 'file:///tmp/fixture', 'data:text/plain,fixture']) {
      await assert.rejects(fetch(target), checkBlocked)
    }
    await assert.rejects(fetch(new Request('https://example.com')), checkBlocked)
  `)
})

test('offline preload rejects HTTP and HTTPS URL and options targets, including ESM named imports', () => {
  probe(`
    import http, { request as httpRequest, get as httpGet } from 'node:http'
    import https, { request as httpsRequest, get as httpsGet } from 'node:https'
    for (const [module, scheme] of [[http, 'http:'], [https, 'https:']]) {
      for (const method of ['request', 'get']) {
        assert.throws(() => module[method](scheme + '//example.com'), checkBlocked)
        assert.throws(() => module[method](new URL(scheme + '//example.com')), checkBlocked)
        assert.throws(() => module[method]({ host: 'example.com', port: 443 }), checkBlocked)
        assert.throws(() => module[method](scheme + '//localhost', { hostname: 'example.com' }), checkBlocked)
      }
    }
    for (const request of [httpRequest, httpGet, httpsRequest, httpsGet]) {
      assert.throws(() => request({ hostname: 'example.com' }), checkBlocked)
    }
  `)
})

test('offline preload rejects external sockets and direct Socket.connect calls', () => {
  probe(`
    import net, { connect, createConnection } from 'node:net'
    for (const create of [net.connect, net.createConnection, connect, createConnection, (...args) => new net.Socket().connect(...args)]) {
      assert.throws(() => create(443, 'example.com'), checkBlocked)
      assert.throws(() => create({ host: '192.0.2.1', port: 443 }), checkBlocked)
    }
  `)
})

test('offline preload rejects callback, promise and promisified external DNS lookups', () => {
  probe(`
    import dns, { lookup } from 'node:dns'
    import { lookup as promiseLookup } from 'node:dns/promises'
    import { promisify } from 'node:util'
    for (const resolve of [dns.lookup, lookup]) {
      let synchronous = true
      await new Promise(done => {
        resolve('example.com', error => {
          assert.equal(synchronous, false)
          assert.ok(checkBlocked(error))
          done()
        })
        synchronous = false
      })
    }
    await assert.rejects(dns.promises.lookup('example.com'), checkBlocked)
    await assert.rejects(promiseLookup('example.com'), checkBlocked)
    await assert.rejects(promisify(dns.lookup)('example.com'), checkBlocked)
  `)
})

test('offline preload forces redirect error even when fetch requests redirect following', () => {
  probe(`
    import http from 'node:http'
    import { once } from 'node:events'
    let followed = 0
    const server = http.createServer((request, response) => {
      if (request.url === '/redirect') response.writeHead(302, { location: '/target' }).end()
      else { followed++; response.end('followed') }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = 'http://127.0.0.1:' + server.address().port + '/redirect'
      await assert.rejects(fetch(address, { redirect: 'follow' }), /fetch failed/)
      assert.equal(followed, 0)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  `)
})

test('offline preload preserves child Node options and guards children with an explicit empty NODE_OPTIONS', () => {
  probe(`
    import { spawn, spawnSync, exec, execSync, execFile, execFileSync, fork } from 'node:child_process'
    import fs from 'node:fs'
    import os from 'node:os'
    import path from 'node:path'
    import { promisify } from 'node:util'
    import { once } from 'node:events'
    const source = ${JSON.stringify(`import assert from 'node:assert/strict'\n${checkBlocked}\nassert.ok(process.env.NODE_OPTIONS.includes('--no-warnings'))\nawait assert.rejects(fetch('https://example.com'), checkBlocked)\nconsole.log('guarded-child')`)}
    const args = ['--input-type=module', '--eval', source]
    const environment = { ...process.env, NODE_OPTIONS: '--no-warnings' }
    assert.equal(spawnSync(process.execPath, args, { env: environment, encoding: 'utf8' }).status, 0)
    assert.match(execFileSync(process.execPath, args, { env: environment, encoding: 'utf8' }), /guarded-child/)
    const result = await promisify(execFile)(process.execPath, args, { env: environment, encoding: 'utf8' })
    assert.match(result.stdout, /guarded-child/)
    const temporaryRoot = fs.realpathSync(os.tmpdir())
    const scratch = fs.mkdtempSync(path.join(temporaryRoot, 'ofm-offline-child-'))
    try {
      const fixture = path.join(scratch, 'child.mjs')
      fs.writeFileSync(fixture, source)
      const command = '"' + process.execPath + '" "' + fixture + '"'
      assert.match(execSync(command, { env: environment, encoding: 'utf8' }), /guarded-child/)
      assert.match((await promisify(exec)(command, { env: environment, encoding: 'utf8' })).stdout, /guarded-child/)
      const forked = fork(fixture, [], { env: environment, execArgv: [], stdio: 'pipe' })
      let errors = ''
      forked.stderr.on('data', chunk => { errors += chunk })
      assert.equal((await once(forked, 'close'))[0], 0, errors)
    } finally {
      const relative = path.relative(temporaryRoot, fs.realpathSync(scratch))
      assert.ok(relative.startsWith('ofm-offline-child-') && !relative.includes(path.sep))
      fs.rmSync(scratch, { recursive: true, force: true })
    }
    const child = spawn(process.execPath, ['--input-type=module', '--eval', ${JSON.stringify(`import assert from 'node:assert/strict'\n${checkBlocked}\nawait assert.rejects(fetch('https://example.com'), checkBlocked)`)}], {
      env: { ...process.env, NODE_OPTIONS: '' }, stdio: 'pipe',
    })
    const [status] = await once(child, 'close')
    assert.equal(status, 0)
  `)
})

test('deletion control: explicit network opt-out leaves an injected fake fetch untouched', () => {
  const source = `
    let calls = 0
    const fakeFetch = async () => { calls++; return new Response('fake-network') }
    globalThis.fetch = fakeFetch
    await import(${JSON.stringify(`${preloadUrl}?deletion-control`)})
    if (process.env.OFM_TEST_ALLOW_NETWORK === '1') {
      assert.equal(globalThis.fetch, fakeFetch)
      assert.equal(await (await fetch('https://example.com')).text(), 'fake-network')
      assert.equal(calls, 1)
    } else {
      assert.notEqual(globalThis.fetch, fakeFetch)
      await assert.rejects(fetch('https://example.com'), checkBlocked)
      assert.equal(calls, 0)
    }
  `
  probe(source)
  probe(source, { OFM_TEST_ALLOW_NETWORK: '1' })
})

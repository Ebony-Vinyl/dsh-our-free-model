/**
 * 国内直连（#873 重做版）的离线回归。
 *
 * 回应审核的三点，全部**不关闭** OFM_DOMESTIC_DIRECT：
 * 1. 不绕过注入的 fetchImpl —— 国内请求经 fetchImpl 且携带实例 dispatcher；
 * 2. 传输归实例所有 —— close() 销毁国内 dispatcher（destroy 间谍验证）；
 * 3. 真实 DNS/TLS 接受度 —— 注入 resolve 指向回环 + 自签 TLS 服务器，经注入的
 *    undici fetch 真实握手，验证 Host/SNI 保留与解析被调用。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const packAt = process.argv.indexOf('--pack')
const useSource = packAt < 0
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const ts = useSource ? (await import('typescript')).default : undefined
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (useSource && context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (useSource && url.startsWith(sourceRoot) && url.endsWith('.ts')) {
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

const mod = useSource
  ? await import(pathToFileURL(path.resolve('vendor/channel-pack/src/index.ts')).href)
  : await import(pathToFileURL(path.resolve(process.argv[packAt + 1])).href)
const { createChannelFetch, isDomesticHost, isDomesticUrl, domesticDirectEnabled, createDomesticDispatcher } = mod
const undici = await import('undici')

// 一次性自签证书（CN/SAN=copilot.tencent.com / 127.0.0.1），仅离线测试用。
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDRfc1qI0/ptkj2
XsXvUFuDA513+FbgTmlg4o+45hYxAgMTSt2+ZWtAwqOJa7ELR8arexzF5StXlbri
UDnbCiskQM9Kkbk1o69CPS0c37JYF3oFXfJO+FWvy4aCDxjv76YtAwAlK1pr6AM4
A4dyQPez4Ef0iv/WX+bftUZTuASqbcHv1rc5HhYMnhRwSMXXWnB4jfPG/+hceh99
UMNC7k3YsMTJorOcShFhYEQO0sG94Y7JX4FZ0tddGdfZou82T6jTJkaKj+t9iexA
BM3r0WNGoxKn+vZqRhNZY5rfWMr5y7NKmSH5UA/Zc9VqLe2NhA+wegSj1rmnIM9r
jY2kTEwFAgMBAAECggEADsz+05Ihnf9DOebZwK3yfTfm6vg4eRoJH296XIOjCzzb
Z0RJlN9Y+8cUo0ugw02Dp49n6cJmdMZvIPiukb9u612J17iid3v0UK9+TbUvRkKI
XDM2QKaSdTxhqTQ0XJVXrgPxgW7F8Ww/t/gl3GhjJ8n/g3NDnouBhgoqaRVN/RVp
2OvxCUtkGaCqNAkkfZeyZnoWVSP+dyEjevBVkpa6e/YuIzzLZ5H9tkO3LA8H7Sqd
KfB5/O/Qo4rKbJK9jW/TLUsMeHjEu4GMRwbho3/DvjPbsdLnleRL5TdNW/TQFvfp
rYd4xOfQpPHxzyvWNYzbDrvlOpYbEnmsQsBH4KEe8QKBgQDwGCaVzXdvZ82rBj08
OFwgiRvmwFcN5Y5ShaHZz44isG7mF6BWlpzzTjpnPinbW14MSLiRCUsXAR1ZCOFA
ZpmlJHIO44Ne2a/0n/gqbWgSiceOanpxOXkXJr12OsD+HrQ+MxqKeudwu/ETo0GZ
EZj75Ynwclg7PXALmm3Szll+lQKBgQDfXqUzFgNSCZOlKALpPlateVmKeiAlf4bL
0OUNebeae/D6Kh0WaYwKD11ZIVCJKEdde+AuJVVIVe+khBcAAbZlJlJ68AfTIbNO
DQrDdQuaBkn5m5yOfYizoYFp3SE+v6QFQo5YqkL+seL5AQJzunW8MmKnGJwM9Mh0
87Da8xXrsQKBgDiVKHrDanNZ3lGA7euESMnuJiIykBGZWPo/vg4L6S5psCkPxlzB
sAlzFTaBovGsTbTNapnbu9OXEqiJ/DPmOi1+Mlcp7SrsWJhpHt443H8J83qvw11t
swjuu1XisNryt321I3shTev2jvEW133QdOJgjSqaeAq2BvLlGR7GPLclAoGAZt9p
CAEgYF0Gwa6OwKs0MkrMIUmjmoGELEQ16aHgHGbukdhpcxQDKfLvlAgS1khVrclK
cxZAk8L4TnWDPj6LqUQgAnyfre48bTr2dRRn1nUFBs9TKBDKr6g3OPFdyU9rk/yW
IGGx3ylAFlwPrAr5BEbURo6/9/uYgrxk/EGuG9ECgYAd3s5r7TqtBWr31269WXCs
pvMYhSdR+e9+0GbPv5ycWg2DNb/Mz1XzgN5W3V+kiHlfvAM1rFfG7oQvJkm4hbtU
3jrrPyj3Cg0kLI9BFJFDDbrSDeWsi/WHlCo30Jze6k1kKVMhmvY8srbuxscBvpXR
edjG2eOszVpDEW/v9Aa1LA==
-----END PRIVATE KEY-----`
const TEST_CRT = `-----BEGIN CERTIFICATE-----
MIIDQzCCAiugAwIBAgIUKVTmmErK0C4EWktmlb3kCmnVd7AwDQYJKoZIhvcNAQEL
BQAwHjEcMBoGA1UEAwwTY29waWxvdC50ZW5jZW50LmNvbTAeFw0yNjExMjgxMTI5
MTdaFw0zNjExMjUxMTI5MTdaMB4xHDAaBgNVBAMME2NvcGlsb3QudGVuY2VudC5j
b20wggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDRfc1qI0/ptkj2XsXv
UFuDA513+FbgTmlg4o+45hYxAgMTSt2+ZWtAwqOJa7ELR8arexzF5StXlbriUDnb
CiskQM9Kkbk1o69CPS0c37JYF3oFXfJO+FWvy4aCDxjv76YtAwAlK1pr6AM4A4dy
QPez4Ef0iv/WX+bftUZTuASqbcHv1rc5HhYMnhRwSMXXWnB4jfPG/+hceh99UMNC
7k3YsMTJorOcShFhYEQO0sG94Y7JX4FZ0tddGdfZou82T6jTJkaKj+t9iexABM3r
0WNGoxKn+vZqRhNZY5rfWMr5y7NKmSH5UA/Zc9VqLe2NhA+wegSj1rmnIM9rjY2k
TEwFAgMBAAGjeTB3MB0GA1UdDgQWBBRfBawEQIASjs6LwIu9YFVjW42DpDAfBgNV
HSMEGDAWgBRfBawEQIASjs6LwIu9YFVjW42DpDAPBgNVHRMBAf8EBTADAQH/MCQG
A1UdEQQdMBuCE2NvcGlsb3QudGVuY2VudC5jb22HBH8AAAEwDQYJKoZIhvcNAQEL
BQADggEBAEdwH9wS9lIBHdy2mgUqJN8AVdFAufatzM7hPhDq8VYUWox0mhlIzfoG
AzMVyD4hQhWDpHCu5+hpbP/sYE9241u3Yrs+AC35WHBVSEe+kqWzcpe1yt0j0JQR
bDfjS1HCG9Q9slnAkHuORet3e4MImftpFsG4SsGwqsx8VGFWFvMIDPEvKSvVo84j
L79dqtEDRii4kqqEf/Z+fnWrq4q/B4N0B5kU2HritR8Hx1tm0l7fdxfQZTPoydfm
NDV5/444b5ONwROdPIUyTvo2Gbsak7fLBLPU95YB+CofHyBtu/zsj0NCF7s7D2vK
dO1vGOfYNpLe73DbnykWsa/57O48Xj8=
-----END CERTIFICATE-----`

let checks = 0
async function check(name, run) { await run(); checks++; console.log(`ok  ${name}`) }
async function withFlag(value, run) {
  const saved = process.env.OFM_DOMESTIC_DIRECT
  if (value === undefined) delete process.env.OFM_DOMESTIC_DIRECT
  else process.env.OFM_DOMESTIC_DIRECT = value
  try { await run() } finally {
    if (saved === undefined) delete process.env.OFM_DOMESTIC_DIRECT
    else process.env.OFM_DOMESTIC_DIRECT = saved
  }
}

try {
  await check('域名判定与后缀边界', () => {
    for (const h of ['copilot.tencent.com', 'www.codebuddy.cn', 'openapi.qoder.com.cn']) assert.equal(isDomesticHost(h), true)
    for (const h of ['www.workbuddy.ai', 'evil-tencent.com', 'tencent.com.evil.io']) assert.equal(isDomesticHost(h), false)
    assert.equal(isDomesticUrl('not a url'), false)
  })

  await check('开关拼写（不依赖它来绕过注入）', async () => {
    for (const off of ['0', 'off', 'false']) await withFlag(off, () => assert.equal(domesticDirectEnabled(), false))
    for (const on of [undefined, '1']) await withFlag(on, () => assert.equal(domesticDirectEnabled(), true))
  })

  await check('国内请求经 fetchImpl 且携带实例 dispatcher（不绕过注入）', async () => {
    const seen = []
    const network = createChannelFetch({
      environment: {}, platform: 'linux',
      fetchImpl: async (input, init) => { seen.push({ url: String(input instanceof Request ? input.url : input), dispatcher: init?.dispatcher }); return new Response('ok') },
    })
    try {
      await network.fetch('https://copilot.tencent.com/v3/config')
      await network.fetch('https://www.workbuddy.ai/x')
      assert.equal(seen.length, 2)
      assert.notEqual(seen[0].dispatcher, undefined, '国内请求必须经 fetchImpl 且带 dispatcher')
      assert.equal(seen[1].dispatcher, undefined, '海外请求不带国内 dispatcher')
    } finally { await network.close() }
  })

  await check('调用方显式 dispatcher 原样透传', async () => {
    const sentinel = { dispatch() {}, close() {}, destroy: async () => {} }
    let got
    const network = createChannelFetch({
      environment: {}, platform: 'linux',
      fetchImpl: async (input, init) => { got = init?.dispatcher; return new Response('ok') },
    })
    try {
      await network.fetch('https://copilot.tencent.com/x', { dispatcher: sentinel })
      assert.equal(got, sentinel)
    } finally { await network.close() }
  })

  await check('真实 DNS/TLS 接受度：注入 resolve→回环，经注入 undici fetch 握手', async () => {
    const resolved = []
    let serverHost
    const server = https.createServer({ key: TEST_KEY, cert: TEST_CRT }, (req, res) => {
      serverHost = req.headers.host
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok')
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    const network = createChannelFetch({
      environment: {}, platform: 'linux',
      fetchImpl: undici.fetch, // 注入的传输，honor dispatcher
      domesticDispatcherFor: () => createDomesticDispatcher({
        resolve: async (h) => { resolved.push(h); return '127.0.0.1' },
        connect: { rejectUnauthorized: false },
      }),
    })
    try {
      const res = await network.fetch(`https://copilot.tencent.com:${port}/probe`)
      assert.equal(res.status, 200, '应真实完成 TLS 握手并拿到 200')
      assert.equal(await res.text(), 'ok')
      assert.ok(resolved.includes('copilot.tencent.com'), '注入的 resolve 应被调用')
      assert.equal(serverHost, `copilot.tencent.com:${port}`, 'Host 应保留原域名而非 IP')
    } finally {
      await network.close()
      await new Promise(r => server.close(r))
    }
  })

  await check('实例级清理：close() 销毁国内 dispatcher', async () => {
    let destroyed = 0
    const spy = { dispatch() {}, close() {}, destroy: async () => { destroyed++ } }
    const network = createChannelFetch({
      environment: {}, platform: 'linux',
      fetchImpl: async () => new Response('ok'),
      domesticDispatcherFor: () => spy,
    })
    await network.fetch('https://copilot.tencent.com/x')
    assert.equal(destroyed, 0, 'close 前不应销毁')
    await network.close()
    assert.equal(destroyed, 1, 'close 应销毁实例拥有的国内 dispatcher')
  })

  await check('代理优先级不被突破：环境代理命中时国内仍走代理', async () => {
    const seen = []
    const network = createChannelFetch({
      environment: { HTTPS_PROXY: 'http://127.0.0.1:7897' }, platform: 'linux',
      fetchImpl: async (input, init) => { seen.push(init?.dispatcher !== undefined); return new Response('ok') },
      dispatcherFor: () => ({ dispatch() {}, close() {}, destroy: async () => {} }),
    })
    try {
      await network.fetch('https://copilot.tencent.com/x')
      assert.equal(seen[0], true, '有环境代理时必须走代理 dispatcher')
    } finally { await network.close() }
  })

  console.log(`\ndomestic-direct: ${checks}/${checks} 项通过`)
} catch (error) {
  console.error('\nFAIL', error instanceof Error ? error.message : error)
  process.exitCode = 1
}

/**
 * 可选 Magpie 工作台的「两根线」离线检查。
 *
 * 工作台模块自己写明：受信密钥默认为空、只能由宿主注入；启动器是宿主端口。
 * 本仓库的插件入口两样都没传，于是任何干净安装都停在 READY_BYTES_ONLY ——
 * 先报 MAGPIE_SIGNATURE_TRUST_MISSING，补上钥匙之后还会报
 * MAGPIE_LAUNCHER_MISSING。这组检查钉住三件事：
 *
 *  1. 默认仍是空：没有配置就不注入任何东西，行为与本修复之前一致。
 *  2. 配置里的行必须是可编译的 Ed25519 公钥；坏行被丢弃而不是让插件启动失败。
 *  3. 运行时就位才构造启动器；读不到运行时就退回「没有启动器」，不吞成静默通过。
 *
 * Run: node --test scripts/magpie-workbench-wiring-test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { magpieNodeRuntime, magpieTrustedKeys, magpieWorkbenchLauncher } from '../index.js'

const quiet = { warn() {} }
const ed25519 = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' })

test('没有配置时密钥环保持为空', () => {
  assert.deepEqual(magpieTrustedKeys(undefined, quiet), [])
  assert.deepEqual(magpieTrustedKeys({}, quiet), [])
})

test('已审的 Ed25519 行原样透传', () => {
  const [key] = magpieTrustedKeys({
    magpieTrustedKeys: [{ id: 'yetone-release-1', publicKey: ed25519(), source: ' https://github.com/yetone/magpie-releases ' }],
  }, quiet)
  assert.equal(key.id, 'yetone-release-1')
  assert.equal(key.source, 'https://github.com/yetone/magpie-releases')
  assert.match(key.publicKey, /BEGIN PUBLIC KEY/)
})

test('编译不了的行被丢弃，不抛错', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'pem', type: 'spki' })
  const rows = [
    { id: 'ok', publicKey: ed25519(), source: 'https://example.com/ok' },
    { id: 'rsa', publicKey: rsa, source: 'https://example.com/rsa' },
    { id: 'broken', publicKey: 'not a key', source: 'https://example.com/broken' },
    { id: 'ok', publicKey: ed25519(), source: 'https://example.com/duplicate' },
    { id: '', publicKey: ed25519(), source: 'https://example.com/noid' },
    { id: 'nosource', publicKey: ed25519(), source: '   ' },
  ]
  const keys = magpieTrustedKeys({ magpieTrustedKeys: rows }, { warn() {} })
  assert.deepEqual(keys.map(row => row.id), ['ok'])
})

test('超过十六把钥匙整份拒绝', () => {
  const rows = Array.from({ length: 17 }, (_, index) => ({ id: `k${index}`, publicKey: ed25519(), source: 'https://example.com/k' }))
  assert.deepEqual(magpieTrustedKeys({ magpieTrustedKeys: rows }, quiet), [])
})

test('运行时必须给出可执行文件、许可文件与 https 来源', () => {
  assert.equal(magpieNodeRuntime({}), undefined)
  assert.equal(magpieNodeRuntime({ magpieNodeRuntime: { executable: 'node.exe', license: { path: '/lic', source: 'https://example.com' } } }), undefined)
  assert.equal(magpieNodeRuntime({ magpieNodeRuntime: { executable: '/node.exe', license: { path: '/lic', source: 'http://example.com' } } }), undefined)
  const runtime = magpieNodeRuntime({ magpieNodeRuntime: { executable: '/node.exe', version: '24.21.0', license: { path: '/lic', source: 'https://example.com/lic' } } })
  assert.equal(runtime.version, '24.21.0')
  assert.match(runtime.executable, /node\.exe$/)
})

test('读不到运行时就退回没有启动器，并留下一条告警', async () => {
  const warnings = []
  const launcher = await magpieWorkbenchLauncher({
    magpieNodeRuntime: {
      executable: '/definitely-missing/ofm-node.exe',
      license: { path: '/definitely-missing/LICENSE', source: 'https://example.com/license' },
    },
  }, '/definitely-missing/launcher', { warn: message => warnings.push(message) })
  assert.equal(launcher, undefined)
  assert.equal(warnings.length, 1)
})

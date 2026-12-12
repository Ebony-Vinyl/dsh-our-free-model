/** ZCode 4.0 client contract: identity block shape, 3-system-block cap, official headers, version fallback. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { registerHooks } from 'node:module'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(new URL(url).pathname)) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: ts.transpileModule(fs.readFileSync(new URL(url).pathname, 'utf8'), {
        fileName: new URL(url).pathname, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText }
    }
    return next(url, context)
  },
})

try {
  const identity = await import('../vendor/channel-pack/src/zcode-identity.ts')
  const upstream = await import('../vendor/channel-pack/src/zcode-upstream.ts')
  const zcode = await import('../vendor/channel-pack/src/zcode.ts')

  // Official 4.0 identity block: 35-char CLI prefix + a single 1229-char stable section.
  assert.equal(identity.OFFICIAL_CLI_PREFIX, 'You are ZCode, an interactive agent')
  assert.equal(identity.OFFICIAL_CLI_PREFIX.length, 35)
  assert.equal(identity.OFFICIAL_STABLE_SECTIONS.join('\n\n').length, 1229)
  assert.equal(identity.OFFICIAL_IDENTITY_CHARS, 1264)

  // The server caps system at 3 blocks since 4.0; the caller prompt must be merged
  // into the environment block instead of being appended as a 4th block.
  const blocks = identity.buildZcodeSystemBlocks('caller prompt', { cwd: '/tmp', model: 'GLM-5.4' })
  assert.equal(blocks.length, 3, '4.0 caps system at 3 blocks; a 4th yields 405/3012')
  assert.equal(blocks[0].text, identity.OFFICIAL_CLI_PREFIX)
  assert.deepEqual(blocks[1].cache_control, { type: 'ephemeral' })
  assert.ok(blocks[2].text.startsWith('# Environment'))
  assert.ok(blocks[2].text.includes('caller prompt'), 'caller system must be merged into the environment block')
  assert.equal(identity.buildZcodeSystemBlocks(undefined, { cwd: '/tmp' }).length, 3)

  // Headers must be overridden to the official 4.0 values; a stale credential
  // app_version (3.x) and the old channel/OS headers only produce a silent 200 ack.
  assert.equal(zcode.ZCODE_APP_VERSION_FALLBACK, '4.0.0')
  const headers = upstream.buildZcodeHeaders({ device_mid: 'device-mid', app_version: '3.14.3' })
  assert.equal(headers['X-ZCode-App-Version'], '4.0.0', 'stale credential app_version must be overridden')
  assert.equal(headers['User-Agent'], 'ZCode/4.0.0')
  assert.equal(headers['X-Release-Channel'], 'production')
  assert.equal(headers['X-Title'], 'Z Code@cli')
  assert.equal(headers['X-ZCode-Agent'], 'glm')
  assert.equal(headers['X-Os-Category'], process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux')
  assert.ok(typeof headers['X-Os-Version'] === 'string' && headers['X-Os-Version'].length > 0)

  console.log('ok ZCode 4.0 contract: 35-char prefix + 1229-char stable, 3 system blocks, official headers, 4.0 version fallback')
} finally {
  hooks.deregister()
}

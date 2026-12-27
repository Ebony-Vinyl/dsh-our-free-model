import fs from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const sourceRoot = new URL('../../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./channel-pack-kernel.mjs', import.meta.url).href

export function registerChannelPackTsHooks({ llmStub = null } = {}) {
  const cordis = `data:text/javascript,${encodeURIComponent(`export * from ${JSON.stringify(kernel)}; export class Context {}`)}`
  const llm = llmStub === null ? null : `data:text/javascript,${encodeURIComponent(llmStub.replaceAll('__KERNEL__', JSON.stringify(kernel)))}`
  return registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/cordis') return { url: cordis, shortCircuit: true }
      if (llm !== null && specifier === '@deepseek-ai/dsh-llm') return { url: llm, shortCircuit: true }
      if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
      if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
        const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
        if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
        return { format: 'module', shortCircuit: true,
          source: stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
      }
      return next(url, context)
    },
  })
}


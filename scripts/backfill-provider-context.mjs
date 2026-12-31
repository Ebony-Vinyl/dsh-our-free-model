/**
 * Backfill missing `contextWindow` values in src/providers/registry.json.
 *
 * The registry lists the same model id under several providers, but only some
 * rows declare the window. A row without one renders as "unknown" in the
 * picker, and the aggregate lane loses the window entirely (feedback #88:
 * DeepSeek and MiniMax rows showed a default 131K for every model).
 *
 * The fill value is not invented: it is the smallest window any provider
 * already declares for the exact same model id. Taking the conservative value
 * avoids advertising more context than a sibling route actually serves; a
 * model id no provider describes keeps `null`/missing, so "unknown" stays honest.
 *
 * Run to write:
 *
 *     node scripts/backfill-provider-context.mjs
 *
 * Run to verify there is nothing left to fill (the regression gate):
 *
 *     node scripts/backfill-provider-context.mjs --check
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const registryFile = path.join(fileURLToPath(new URL('..', import.meta.url)), 'src', 'providers', 'registry.json')

const positive = value => Number.isFinite(value) && value > 0

/**
 * The smallest declared window per exact model id.
 *
 * Model ids are the provider's own spelling, so `deepseek-v4.1-flash` on two
 * providers describes the same model. A rename (`MiniMax-M2.7` vs
 * `minimax-m2.7`) is a different id and is deliberately not matched: guessing
 * across spellings is how an invented number gets into the picker.
 *
 * @param {Array<{models?: Array<{id?: string, contextWindow?: number|null}>}>} providers
 * @returns {Map<string, number>}
 */
export function contextWindowsById(providers) {
  const windows = new Map()
  for (const provider of providers) {
    for (const model of provider.models ?? []) {
      if (typeof model?.id !== 'string' || model.id === '' || !positive(model.contextWindow)) continue
      const current = windows.get(model.id)
      if (current === undefined || model.contextWindow < current) windows.set(model.id, model.contextWindow)
    }
  }
  return windows
}

/**
 * Fill every row that lacks a window but has a sibling declaration.
 *
 * @param {Array<object>} providers - parsed registry, not mutated.
 * @returns {{providers: Array<object>, filled: Array<{provider: string, model: string, contextWindow: number}>}}
 */
export function backfillRegistry(providers) {
  const windows = contextWindowsById(providers)
  const filled = []
  const next = providers.map(provider => ({
    ...provider,
    models: (provider.models ?? []).map(model => {
      if (!positive(model?.contextWindow)) {
        const inherited = windows.get(model?.id)
        if (inherited !== undefined) {
          filled.push({ provider: provider.id, model: model.id, contextWindow: inherited })
          return { ...model, contextWindow: inherited }
        }
      }
      return model
    }),
  }))
  return { providers: next, filled }
}

function read() {
  return JSON.parse(fs.readFileSync(registryFile, 'utf8'))
}

function main() {
  const providers = read()
  const { providers: next, filled } = backfillRegistry(providers)
  if (process.argv.includes('--check')) {
    if (filled.length > 0) {
      for (const row of filled.slice(0, 20)) console.error(`  missing  ${row.provider}/${row.model} -> ${row.contextWindow}`)
      console.error(`backfill-provider-context: ${filled.length} row(s) can inherit a declared window; run without --check`)
      process.exit(1)
    }
    console.log('backfill-provider-context: OK — every row that can inherit a declared window already has it')
    return
  }
  if (filled.length === 0) {
    console.log('backfill-provider-context: nothing to fill')
    return
  }
  fs.writeFileSync(registryFile, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`backfill-provider-context: filled ${filled.length} row(s) from sibling provider declarations`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()

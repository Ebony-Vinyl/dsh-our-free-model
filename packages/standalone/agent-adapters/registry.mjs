import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const directory = path.join(fileURLToPath(new URL('.', import.meta.url)), 'adapters')
const adapters = []
const seen = new Set()

for (const file of fs.readdirSync(directory).filter(name => name.endsWith('.mjs')).sort()) {
  const module = await import(pathToFileURL(path.join(directory, file)).href)
  for (const value of Object.values(module)) {
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || typeof value.name !== 'string') continue
    if (seen.has(value.id)) continue
    seen.add(value.id)
    adapters.push(value)
  }
}

/** Every adapter is a source-level port of Magpie's MIT agent wiring. */
export const ADAPTERS = Object.freeze(adapters)

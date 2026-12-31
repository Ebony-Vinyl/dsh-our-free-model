import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const directory = path.join(import.meta.dirname, '..', 'packages/standalone/agent-adapters/tests')
const files = fs.readdirSync(directory).filter(name => name.endsWith('.test.mjs')).sort()
  .map(name => path.join(directory, name))
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' })
process.exit(result.status ?? 1)

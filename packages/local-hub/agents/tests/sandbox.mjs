import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after } from 'node:test'

const suiteRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ofm-agents-'))
after(() => fs.rm(suiteRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

export async function sandbox(name) {
  const root = await fs.mkdtemp(path.join(suiteRoot, name + '-'))
  return { root, home: path.join(root, 'home'), journalDir: path.join(root, 'hub-private', 'agent-journal') }
}

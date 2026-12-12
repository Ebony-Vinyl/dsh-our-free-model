import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// No os.homedir/os.tmpdir fallbacks: every fixture lives in the assigned HOME.
export const SANDBOX = fileURLToPath(new URL('../../../../../../.ofm-task-data/local-hub/sandbox-home/b5/', import.meta.url))
export async function sandbox(name) {
  await fs.mkdir(SANDBOX, { recursive: true })
  const root = await fs.mkdtemp(path.join(SANDBOX, name + '-'))
  return { root, home: path.join(root, 'home'), journalDir: path.join(root, 'hub-private', 'agent-journal') }
}

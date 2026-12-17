import { openHelperManager } from '../../index.mjs'
import * as fs from 'node:fs/promises'

const timer = setTimeout(() => process.exit(124), 40_000)
const [directory, inputFile] = process.argv.slice(2)
try {
  const input = JSON.parse(await fs.readFile(inputFile, 'utf8'))
  const manager = await openHelperManager({ directory, lock: input.lock, policy: () => true, authorize: () => true })
  await manager.prepare(input.ref)
  const session = await manager.start({ dependency: input.ref, packageId: 'fixture-package', sessionId: 'crash-fixture', permissions: { helpers: ['fixture-helper'], storage: true, network: [] } })
  const tree = await session.call('spawnTree', {})
  process.send?.({ ready: true, tree })
  process.on('message', async message => { if (message === 'close') { await manager.close(); clearTimeout(timer); process.exit(0) } })
} catch (error) { process.send?.({ ready: false, code: error.code ?? 'FIXTURE_FAILED' }); clearTimeout(timer); process.exitCode = 2 }

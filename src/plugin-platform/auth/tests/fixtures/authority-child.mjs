import { openAuthAuthority } from '../../index.mjs'
import { createHash } from 'node:crypto'

const [mode, directory, encodedRef] = process.argv.slice(2)
const watchdog = setTimeout(() => process.exit(124), 25_000)
try {
  const authority = await openAuthAuthority({ directory, policy: () => true })
  if (mode === 'probe') {
    await authority.close(); console.log('OPENED'); clearTimeout(watchdog)
  } else if (mode === 'read') {
    const ref = JSON.parse(encodedRef)
    const digest = await authority.withCredential(ref, ({ credential }) => createHash('sha256').update(JSON.stringify(credential)).digest('hex'))
    console.log(JSON.stringify({ revision: authority.accounts.get(ref).revision, digest }))
    await authority.close(); clearTimeout(watchdog)
  } else {
    if (mode === 'pending') {
      authority.registerProvider({ packageId: 'fixture-package', providerId: 'fixture-provider', methods: [{ id: 'key', label: 'Fixture API key', kind: 'api-key', inputSchema: {}, resumable: true }], adapter: { begin: () => new Promise(() => {}), step: () => new Promise(() => {}) } })
      authority.auth.begin({ packageId: 'fixture-package', providerId: 'fixture-provider', methodId: 'key', input: null }).catch(() => {})
      for (let attempt = 0; attempt < 100 && !authority.snapshot().sessions.length; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
    }
    process.send?.({ ready: true })
    process.on('message', async message => {
      if (message === 'close') { await authority.close(); clearTimeout(watchdog); process.exit(0) }
    })
  }
} catch (error) {
  console.log(JSON.stringify({ code: typeof error.code === 'string' ? error.code : 'CHILD_FAILED' }))
  clearTimeout(watchdog)
  process.exitCode = 2
}

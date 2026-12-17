import { openOperations } from '../../index.mjs'
const [directory, mode] = process.argv.slice(2)
// A pending Promise and the host's unref deadline do not keep Node alive.
// Hold the crash fixture until the parent actually terminates the OS process.
const keepAlive = mode === 'crash' ? setInterval(() => {}, 1000) : null
const host = await openOperations({ directory, authorize: () => true })
host.register({ packageId: 'fixture-ops', providerId: 'fixture-provider', version: '1.0.0', kinds: ['video', 'action'], async: true, adapter: {
  create: async (_request, context) => {
    if (mode === 'crash') { process.stdout.write(JSON.stringify({ jobId: context.handle.jobId }) + '\n'); await new Promise(() => {}) }
    return { state: 'running', upstreamJobId: 'fixture-upstream-original', progress: 0.25 }
  }, get: async () => ({ state: 'running' }), cancel: async () => ({ state: 'cancelled' }),
} })
const handle = await host.create({ requestId: 'restart-fixture', accountRef: { packageId: 'fixture-ops', providerId: 'fixture-provider', accountId: 'fixture-account' }, kind: mode === 'crash' ? 'action' : 'video', input: { prompt: 'synthetic fixture' } }, { scope: { packageIds: ['fixture-ops'], permissions: ['operations'] } })
process.stdout.write(JSON.stringify(handle) + '\n')
await host.close()
clearInterval(keepAlive)

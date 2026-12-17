import { createWorkbenchLauncher } from '../../../plugin-platform/dist/host.mjs'

process.once('message', async ({ directory, input }) => {
  try {
    const launcher = await createWorkbenchLauncher({ directory })
    const handle = await launcher.start(input)
    await handle.ready()
    process.send({ ready: true })
  } catch (error) {
    process.send({ error: error.code ?? 'FIXTURE_FAILURE' }, () => process.exit(1))
  }
})

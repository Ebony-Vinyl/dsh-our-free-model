import { openWorkbenchDownload } from '../../index.mjs'
const [directory, origin] = process.argv.slice(2)
const request = async (url, options) => {
  const response = await fetch(`${origin}/route?url=${encodeURIComponent(url)}`, { signal: options.signal, redirect: 'manual' })
  return { status: response.status, headers: response.headers, body: response.body, cancel: () => response.body.cancel() }
}
const host = await openWorkbenchDownload({ directory, platform: 'win32-x64', request })
const plan = await host.check({ action: 'download' })
process.send({ event: 'planned', planId: plan.planId })
await host.download({ action: 'download', planId: plan.planId, onProgress: value => { if (value.downloaded > 0) process.send({ event: 'bytes', value }) } })
await host.close()

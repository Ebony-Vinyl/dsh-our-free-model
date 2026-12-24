import fs from 'node:fs/promises'
import path from 'node:path'
import { localDirectFetch } from '../../../src/local-models.js'

const fail = () => { throw new Error('OFM_BINDING_UNAVAILABLE') }
function endpoint(value) {
  let url; try { url = new URL(value) } catch { fail() }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash || !url.pathname.startsWith('/api/local-hub-agents/')) fail()
  return url.href
}
/** A host-private descriptor contains scoped MCP/hook capability tokens, never
 * provider keys. Its path is installed in app config; tokens never enter argv. */
export async function readBinding(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== 'binding.json' || !file.split(/[\\/]/).includes('agent-journal') || /^(?:\\\\|\/\/)/.test(file)) fail()
  let cursor = path.parse(file).root
  for (const piece of path.relative(cursor, file).split(path.sep)) {
    cursor = path.join(cursor, piece)
    const info = await fs.lstat(cursor)
    if (info.isSymbolicLink() || (cursor === file ? !info.isFile() || info.nlink !== 1 || info.size > 4096 : !info.isDirectory())) fail()
    if (cursor === file && process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid())) fail()
  }
  const input = JSON.parse(await fs.readFile(file, 'utf8'))
  if (input.schemaVersion !== 1 || !/^[A-Za-z0-9._:-]{1,100}$/.test(input.instanceId ?? '') || !input.services || typeof input.services !== 'object') fail()
  const services = {}
  for (const [service, descriptor] of Object.entries(input.services)) {
    if (!['mouth', 'eyes', 'workflows'].includes(service) || typeof descriptor !== 'object' || !/^[A-Za-z0-9_-]{43}$/.test(descriptor.capability ?? '')) fail()
    services[service] = { address: endpoint(descriptor.address), capability: descriptor.capability }
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.hook?.capability ?? '')) fail()
  return { schemaVersion: 1, instanceId: input.instanceId, services, hook: { address: endpoint(input.hook.address), capability: input.hook.capability } }
}
export async function postHook(binding, agent, event, signal) {
  const response = await localDirectFetch(binding.hook.address, { method: 'POST', redirect: 'error', signal,
    headers: { authorization: `Bearer ${binding.hook.capability}`, 'content-type': 'application/json' }, body: JSON.stringify({ agent, event }) })
  await response.body?.cancel?.()
}
export const bindingRequest = (url, options) => localDirectFetch(url, { ...options, redirect: 'error' })

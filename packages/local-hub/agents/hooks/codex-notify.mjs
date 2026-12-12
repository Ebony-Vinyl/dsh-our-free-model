import { pathToFileURL } from 'node:url'
import { readBinding, postHook } from '../../mcp/binding-client.mjs'
import { spokenLine } from '../spoken.mjs'

export async function runCodexNotify({ value, bindingPath, send = postHook } = {}) {
  try {
    if (typeof value !== 'string' || Buffer.byteLength(value) > 64 * 1024) return
    const payload = JSON.parse(value)
    if (payload.type !== 'agent-turn-complete') return
    const event = Object.fromEntries(['type', 'thread-id', 'turn-id', 'last-assistant-message'].filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]]))
    if (typeof event['last-assistant-message'] === 'string') event['last-assistant-message'] = spokenLine(event['last-assistant-message']) ?? ''
    await send(await readBinding(bindingPath), 'codex', event, AbortSignal.timeout(150))
  } catch { /* notify is optional and must remain non-blocking */ }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = process.argv.indexOf('--binding')
  await runCodexNotify({ bindingPath: index >= 0 ? process.argv[index + 1] : undefined, value: process.argv.at(-1) })
}

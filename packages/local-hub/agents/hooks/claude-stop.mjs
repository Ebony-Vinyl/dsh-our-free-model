import { pathToFileURL } from 'node:url'
import { readBinding, postHook } from '../../mcp/binding-client.mjs'
import { spokenLine } from '../spoken.mjs'

export async function runClaudeHook({ input = process.stdin, output = process.stdout, bindingPath, send = postHook } = {}) {
  try {
    let bytes = 0; const parts = []
    for await (const chunk of input) { bytes += chunk.byteLength; if (bytes > 64 * 1024) return; parts.push(Buffer.from(chunk)) }
    const payload = JSON.parse(Buffer.concat(parts).toString('utf8'))
    // Keep the original prompt/transcript/tool fields out of the gateway.
    const event = Object.fromEntries(['hook_event_name', 'session_id', 'turn_id', 'stop_hook_active', 'last_assistant_message', 'notification_type'].filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]]))
    if (typeof event.last_assistant_message === 'string') event.last_assistant_message = spokenLine(event.last_assistant_message) ?? ''
    const binding = await readBinding(bindingPath)
    await send(binding, 'claude', event, AbortSignal.timeout(150))
  } catch { /* Hook failure cannot affect the assistant's text result. */ }
  finally { output.write('{}\n') }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = process.argv.indexOf('--binding')
  await runClaudeHook({ bindingPath: index >= 0 ? process.argv[index + 1] : undefined })
}

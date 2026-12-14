import { fail } from './errors.mjs'

/** Fatal UTF-8 decoding preserves multi-byte characters across socket chunks. */
export async function* lines(bytes, { maxFrameBytes = 1024 * 1024 } = {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let held = ''
  function* drain(final) {
    for (;;) {
      const match = /[\r\n]/.exec(held)
      if (!match) break
      const position = match.index
      if (!final && held[position] === '\r' && position === held.length - 1) break
      const line = held.slice(0, position)
      if (Buffer.byteLength(line) > maxFrameBytes) fail('FRAME_TOO_LARGE')
      held = held.slice(position + (held[position] === '\r' && held[position + 1] === '\n' ? 2 : 1))
      yield line
    }
    if (Buffer.byteLength(held) > maxFrameBytes) fail('FRAME_TOO_LARGE')
  }
  try {
    for await (const chunk of bytes) {
      held += decoder.decode(chunk, { stream: true })
      yield* drain(false)
    }
    held += decoder.decode()
  } catch (error) {
    if (error instanceof TypeError && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') fail('INVALID_UTF8')
    throw error
  }
  yield* drain(true)
  if (held !== '') yield held
}

export async function* sse(bytes, options = {}) {
  const max = options.maxFrameBytes ?? 1024 * 1024
  let data = [], event = '', id, size = 0
  for await (const line of lines(bytes, options)) {
    if (line === '') {
      if (data.length) yield { data: data.join('\n'), ...(event ? { event } : {}), ...(id === undefined ? {} : { id }) }
      data = []; event = ''; size = 0
      continue
    }
    if (line.startsWith(':')) continue
    const colon = line.indexOf(':'), field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    size += Buffer.byteLength(line)
    if (size > max) fail('FRAME_TOO_LARGE')
    if (field === 'data') data.push(value)
    else if (field === 'event') event = value
    else if (field === 'id' && !value.includes('\0')) id = value
  }
  if (data.length) fail('INCOMPLETE_SSE_FRAME')
}

export function parseJson(text) {
  try { return JSON.parse(text) } catch { fail('INVALID_JSON') }
}
export async function* ndjson(bytes, options = {}) {
  for await (const line of lines(bytes, options)) if (line.trim() !== '') yield parseJson(line)
}
export async function readJson(bytes, { maxJsonBytes = 4 * 1024 * 1024 } = {}) {
  const chunks = []; let size = 0
  for await (const chunk of bytes) {
    size += chunk.byteLength
    if (size > maxJsonBytes) fail('JSON_TOO_LARGE')
    chunks.push(chunk)
  }
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)) } catch { fail('INVALID_UTF8') }
  return parseJson(text.replace(/^\uFEFF/, ''))
}

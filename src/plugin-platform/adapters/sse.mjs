const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024
const textEncoder = new TextEncoder()

function failure(code) {
  return Object.assign(new Error(code), { code })
}

function bufferLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw failure('SSE_BUFFER_LIMIT_INVALID')
  return value
}

function cancelled() {
  return failure('CANCELLED')
}

function sourceFor(chunks) {
  if (chunks && typeof chunks.getReader === 'function') {
    const reader = chunks.getReader()
    let released = false, cancelling = false, pendingRead
    const release = () => {
      if (released) return
      try { reader.releaseLock() } catch { /* A read may still be settling. */ }
      released = true
    }
    return {
      iterator: { next: () => {
        pendingRead = reader.read()
        if (cancelling) pendingRead.then(release, release)
        return pendingRead
      } },
      cancel() {
        if (released || cancelling) return
        cancelling = true
        try { Promise.resolve(reader.cancel()).catch(() => {}) } catch { /* Cancellation is best effort. */ }
        if (pendingRead) pendingRead.then(release, release)
        else release()
      },
      release() {
        release()
      },
    }
  }

  const iterator = chunks?.[Symbol.asyncIterator]?.()
  if (!iterator || typeof iterator.next !== 'function') throw failure('SSE_SOURCE_INVALID')
  return {
    iterator,
    cancel() {
      try { Promise.resolve(iterator.return?.()).catch(() => {}) } catch { /* Cancellation is best effort. */ }
    },
    release() {},
  }
}

async function nextWithSignal(iterator, signal) {
  if (!signal) return iterator.next()
  if (signal.aborted) throw cancelled()
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(cancelled())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([iterator.next(), aborted]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

function bytesOf(chunk) {
  if (chunk instanceof Uint8Array) return chunk
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  throw failure('SSE_CHUNK_INVALID')
}

function parseOptions(options = {}) {
  const maxBufferBytes = bufferLimit(options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES)
  if (options.signal !== undefined && (options.signal === null || typeof options.signal.addEventListener !== 'function')) throw failure('SSE_SIGNAL_INVALID')
  return { maxBufferBytes, signal: options.signal }
}

async function* decodeSse(chunks, options) {
  const { maxBufferBytes, signal } = parseOptions(options)
  const source = sourceFor(chunks)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let naturalEnd = false
  let line = '', lineBytes = 0, dataLines = [], dataBytes = 0
  let eventName = '', eventBytes = 0, lastEventId, idBytes = 0
  let pendingCr = false

  const assertWithinLimit = extra => {
    if (lineBytes + dataBytes + eventBytes + idBytes + extra > maxBufferBytes) throw failure('SSE_BUFFER_LIMIT')
  }
  const processLine = value => {
    if (value === '') {
      if (!dataLines.length) { eventName = ''; eventBytes = 0; return null }
      const data = dataLines.join('\n')
      const frame = { data, ...(eventName ? { event: eventName } : {}), ...(lastEventId !== undefined ? { id: lastEventId } : {}) }
      dataLines = []; dataBytes = 0; eventName = ''; eventBytes = 0
      return frame
    }
    if (value.startsWith(':')) return null
    const colon = value.indexOf(':')
    const field = colon < 0 ? value : value.slice(0, colon)
    let fieldValue = colon < 0 ? '' : value.slice(colon + 1)
    if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1)
    if (field === 'data') {
      const size = textEncoder.encode(fieldValue).byteLength + (dataLines.length ? 1 : 0)
      dataBytes += size
      assertWithinLimit(0)
      dataLines.push(fieldValue)
    } else if (field === 'event') {
      eventName = fieldValue
      eventBytes = textEncoder.encode(eventName).byteLength
      assertWithinLimit(0)
    } else if (field === 'id' && !fieldValue.includes('\0')) {
      lastEventId = fieldValue
      idBytes = textEncoder.encode(lastEventId).byteLength
      assertWithinLimit(0)
    }
    return null
  }
  const flushLine = () => {
    const value = line
    line = ''; lineBytes = 0
    return processLine(value)
  }

  let completed = false
  try {
    while (true) {
      const part = await nextWithSignal(source.iterator, signal)
      if (part.done) { naturalEnd = true; break }
      let text
      try { text = decoder.decode(bytesOf(part.value), { stream: true }) }
      catch (error) { throw Object.assign(failure('SSE_INVALID_UTF8'), { cause: error }) }
      for (const character of text) {
        if (pendingCr) {
          pendingCr = false
          if (character === '\n') continue
        }
        if (character === '\r' || character === '\n') {
          const frame = flushLine()
          if (frame) {
            yield frame
            if (frame.data.trim() === '[DONE]') { completed = true; return }
          }
          if (character === '\r') pendingCr = true
          continue
        }
        line += character
        lineBytes += textEncoder.encode(character).byteLength
        assertWithinLimit(0)
      }
    }

    let tail
    try { tail = decoder.decode() }
    catch (error) { throw Object.assign(failure('SSE_INVALID_UTF8'), { cause: error }) }
    for (const character of tail) {
      if (character === '\r' || character === '\n') {
        const frame = flushLine()
        if (frame) {
          yield frame
          if (frame.data.trim() === '[DONE]') { completed = true; return }
        }
      } else {
        line += character
        lineBytes += textEncoder.encode(character).byteLength
        assertWithinLimit(0)
      }
    }
    if (line) {
      const frame = flushLine()
      if (frame) {
        yield frame
        if (frame.data.trim() === '[DONE]') { completed = true; return }
      }
    }
    const finalFrame = processLine('')
    if (finalFrame) {
      yield finalFrame
      if (finalFrame.data.trim() === '[DONE]') { completed = true; return }
    }
    completed = true
  } finally {
    if (!naturalEnd || !completed || signal?.aborted) source.cancel()
    else source.release()
  }
}

/** Decode OpenAI-style SSE frames. Data lines are joined with a newline. */
export async function* decodeOpenAI(chunks, options = {}) {
  yield* decodeSse(chunks, options)
}

/** Decode Anthropic-style SSE frames, retaining event names and event IDs. */
export async function* decodeAnthropic(chunks, options = {}) {
  yield* decodeSse(chunks, options)
}

/** Decode newline-delimited JSON values; [DONE] is yielded as a terminal marker. */
export async function* decodeJsonl(chunks, options = {}) {
  const { maxBufferBytes, signal } = parseOptions(options)
  const source = sourceFor(chunks)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let naturalEnd = false, completed = false, pendingCr = false
  let line = '', lineBytes = 0

  const parseLine = value => {
    const trimmed = value.trim()
    if (!trimmed || trimmed.startsWith(':') || trimmed.startsWith('#') || trimmed.startsWith('//')) return undefined
    if (trimmed === '[DONE]') return '[DONE]'
    try { return JSON.parse(trimmed) }
    catch (error) { throw Object.assign(failure('SSE_JSONL_INVALID'), { cause: error }) }
  }
  const append = character => {
    line += character
    lineBytes += textEncoder.encode(character).byteLength
    if (lineBytes > maxBufferBytes) throw failure('SSE_BUFFER_LIMIT')
  }

  try {
    while (true) {
      const part = await nextWithSignal(source.iterator, signal)
      if (part.done) { naturalEnd = true; break }
      let text
      try { text = decoder.decode(bytesOf(part.value), { stream: true }) }
      catch (error) { throw Object.assign(failure('SSE_INVALID_UTF8'), { cause: error }) }
      for (const character of text) {
        if (pendingCr) {
          pendingCr = false
          if (character === '\n') continue
        }
        if (character === '\r' || character === '\n') {
          const value = parseLine(line)
          line = ''; lineBytes = 0
          if (value !== undefined) {
            yield value
            if (value === '[DONE]') { completed = true; return }
          }
          if (character === '\r') pendingCr = true
        } else append(character)
      }
    }

    let tail
    try { tail = decoder.decode() }
    catch (error) { throw Object.assign(failure('SSE_INVALID_UTF8'), { cause: error }) }
    for (const character of tail) {
      if (character === '\r' || character === '\n') {
        const value = parseLine(line)
        line = ''; lineBytes = 0
        if (value !== undefined) {
          yield value
          if (value === '[DONE]') { completed = true; return }
        }
      } else append(character)
    }
    if (line) {
      const value = parseLine(line)
      if (value !== undefined) {
        yield value
        if (value === '[DONE]') { completed = true; return }
      }
    }
    completed = true
  } finally {
    if (!naturalEnd || !completed || signal?.aborted) source.cancel()
    else source.release()
  }
}

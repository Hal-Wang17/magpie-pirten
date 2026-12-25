import { turnFeedback } from "./turn-limits.mjs"

const CR = 13
const LF = 10

export function hasOutput(value) {
  return Boolean(value?.output?.length || value?.output_text || value?.delta ||
    value?.response?.output?.length || value?.response?.output_text || value?.response?.delta)
}

export async function inspectStream(response, remember, { peek = true, timeoutMs = 1000, maxBytes = 65536 } = {}) {
  if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type"))) return { response }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let started = false
  let ended = false
  let feedback
  let recorded = false
  let pending
  let complete = false
  let bytes = 0

  const parseEvent = block => {
    const lines = block.split(/\r\n|\r|\n/)
    const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim()
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
    if (!data) return
    if (data === "[DONE]") { ended = true; return }
    let value
    try { value = JSON.parse(data) } catch { started = true; return }
    const type = value?.type ?? event
    if (hasOutput(value)) started = true
    if (type === "response.failed" || type === "error" || value?.error || value?.response?.error || value?.code || type === "session_turn_limit_exceeded") {
      feedback = turnFeedback(value)
      ended = true
      return
    }
    if (["response.completed", "response.incomplete"].includes(type)) ended = true
    if (!["response.created", "response.in_progress", "ping"].includes(type)) started = true
  }

  // The last line ending (at most CRLF) only counts toward the event if another line follows.
  const buffer = new Uint8Array(maxBytes + 2)
  let size = 0
  let emptyLine = true
  let afterCR = false
  let oversized = false
  const finishEvent = () => {
    if (size && !oversized) parseEvent(decoder.decode(buffer.subarray(0, size)))
    size = 0
    oversized = false
  }
  const scan = (chunk, done = false) => {
    if (done) return finishEvent()
    for (const byte of chunk) {
      // CR ends the line immediately, even when its optional LF is in the next chunk.
      if (afterCR && byte === LF) {
        afterCR = false
        if (size && !oversized) buffer[size++] = byte
        continue
      }
      afterCR = byte === CR
      const newline = afterCR || byte === LF
      if (newline && emptyLine) {
        finishEvent()
        if (ended) return
        continue
      }
      emptyLine = newline
      if (oversized) continue
      if (!newline && size >= maxBytes) {
        // Ignore the rest of this event through its blank line, including across chunks.
        oversized = true
        started = true
        continue
      }
      buffer[size++] = byte
    }
  }
  const observe = async () => {
    if (!feedback || recorded) return
    recorded = true
    await remember(feedback)
  }
  try {
    const deadline = Date.now() + timeoutMs
    while (peek && !started && !ended && bytes < maxBytes && Date.now() < deadline) {
      pending = reader.read()
      let timer
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(undefined), deadline - Date.now()) })
      const chunk = await Promise.race([pending, timeout]).finally(() => clearTimeout(timer))
      if (!chunk) break
      pending = undefined
      if (chunk.done) { complete = true; scan(undefined, true); break }
      const prefix = chunk.value.subarray(0, maxBytes - bytes)
      chunks.push(prefix)
      bytes += prefix.byteLength
      scan(prefix)
      if (prefix.byteLength < chunk.value.byteLength) pending = Promise.resolve({ done: false, value: chunk.value.subarray(prefix.byteLength) })
    }
    await observe()
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    reader.releaseLock()
    throw error
  }
  // At EOF, a final JSON payload can inform the cache but lacks the SSE dispatch boundary.
  const initial = peek && !started && !complete ? { feedback } : {}
  let queued = 0
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        if (queued < chunks.length) {
          controller.enqueue(chunks[queued++])
          return
        }
        if (complete) { reader.releaseLock(); controller.close(); return }
        const next = await (pending ?? reader.read())
        pending = undefined
        complete = next.done
        if (!ended) {
          scan(next.value, complete)
          await observe()
        }
        if (complete) { reader.releaseLock(); controller.close(); return }
        controller.enqueue(next.value)
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        reader.releaseLock()
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason) } finally { reader.releaseLock() }
    },
  })
  const forwarded = new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
  for (const property of ["url", "redirected", "type"]) Object.defineProperty(forwarded, property, { value: response[property] })
  return { response: forwarded, ...initial }
}

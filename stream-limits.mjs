import { turnFeedback } from "./turn-limits.mjs"

export function hasOutput(value) {
  return Boolean(value?.output?.length || value?.output_text || value?.delta ||
    value?.response?.output?.length || value?.response?.output_text || value?.response?.delta)
}

export async function inspectStream(response, remember, { peek = true, timeoutMs = 1000, maxBytes = 65536 } = {}) {
  if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type"))) return { response }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let text = ""
  let started = false
  let ended = false
  let feedback
  let recorded = false
  let pending
  let complete = false
  let bytes = 0
  const scan = (chunk, done = false) => {
    text += decoder.decode(chunk, { stream: !done }) + (done ? "\n\n" : "")
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(text)
      if (!boundary) break
      const block = text.slice(0, boundary.index)
      text = text.slice(boundary.index + boundary[0].length)
      if (ended) continue
      if (block.length > maxBytes) { started = true; continue }
      const lines = block.split(/\r?\n/)
      const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim()
      const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
      if (!data) continue
      if (data === "[DONE]") { ended = true; continue }
      let value
      try { value = JSON.parse(data) } catch { started = true; continue }
      const type = value?.type ?? event
      if (hasOutput(value)) started = true
      if (type === "response.failed" || type === "error" || value?.error || value?.response?.error || value?.code || type === "session_turn_limit_exceeded") {
        feedback = turnFeedback(value)
        ended = true
        continue
      }
      if (["response.completed", "response.incomplete"].includes(type)) ended = true
      if (!["response.created", "response.in_progress", "ping"].includes(type)) started = true
    }
    if (text.length > maxBytes) text = ""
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
  const initial = peek && !started ? { feedback } : {}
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

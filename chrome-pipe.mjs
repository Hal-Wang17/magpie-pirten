import { StringDecoder } from "node:string_decoder"
import { WebError } from "./routes.mjs"

// Chrome's private DevTools pipe is inherited on fds 3 and 4. It stays inside
// this process and is never exposed as a listening port or a browser extension.
export function attachChromePipe(child, signal, { failureMessage = "Chrome 进程已退出，请重试" } = {}) {
  const input = child.stdio?.[3]
  const output = child.stdio?.[4]
  if (!input || !output) throw new WebError("Chrome 调试通道不可用")

  const pending = new Map()
  const ended = new AbortController()
  const closed = Promise.withResolvers()
  const decoder = new StringDecoder("utf8")
  let nextId = 0
  let buffered = ""
  let observe
  let closing

  function failed() {
    if (ended.signal.aborted) return
    const failure = new WebError(failureMessage)
    ended.abort(failure)
    for (const task of pending.values()) task.reject(failure)
    pending.clear()
  }

  function exited() {
    failed()
    closed.resolve()
  }

  function send(method, params = {}, sessionId) {
    if (ended.signal.aborted) return Promise.reject(ended.signal.reason)
    const id = ++nextId
    const task = Promise.withResolvers()
    pending.set(id, task)
    try {
      input.write(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }) + "\0", error => {
        if (error) failed()
      })
    } catch {
      failed()
    }
    return task.promise
  }

  child.once("error", exited)
  child.once("exit", exited)
  input.on("error", failed)
  output.on("error", failed)
  output.on("data", chunk => {
    buffered += decoder.write(chunk)
    if (buffered.length > 8 * 1024 * 1024) return failed()
    let end
    while ((end = buffered.indexOf("\0")) !== -1) {
      const data = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      let packet
      try { packet = JSON.parse(data) } catch { return failed() }
      if (packet.method === "Fetch.requestPaused") {
        observe?.(packet.sessionId, packet.params)
      } else if (pending.has(packet.id)) {
        const task = pending.get(packet.id)
        pending.delete(packet.id)
        if (packet.error) task.reject(new WebError("Chrome 无法完成当前操作，请重试"))
        else task.resolve(packet.result)
      }
    }
  })

  const abort = () => {
    child.kill()
    failed()
  }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  if (child.exitCode != null) exited()

  return {
    send,
    stopped: ended.signal,
    listen(handler) { observe = handler },
    async close() {
      if (!closing) {
        closing = (async () => {
          signal?.removeEventListener("abort", abort)
          const force = setTimeout(abort, 2_000)
          try {
            if (!ended.signal.aborted) await send("Browser.close").catch(() => {})
            await closed.promise
          } finally {
            clearTimeout(force)
            input.destroy()
            output.destroy()
          }
        })()
      }
      return closing
    },
  }
}

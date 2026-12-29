import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:net"
import { isAbsolute } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { executable, profileArgs } from "./chrome-identity.mjs"
import { WebError } from "./routes.mjs"

async function unusedPort() {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    return server.address().port
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

// Use the installed browser's own HTTP client identifier for the account API.
// After a host restart, query Chrome without ever creating a window or a tab.
const browserAgents = new Map()

export async function openChromeSession(url, options = {}) {
  const program = options.program ?? executable()
  const settings = { ...options, program }
  if (!options.background) return launchChrome(["--new-window", url], settings)
  if (!browserAgents.has(program)) {
    const version = await launchChrome(["--no-startup-window"], settings)
    await version.shutdown()
  }
  const agent = browserAgents.get(program)
  if (!agent) throw new WebError("无法确认 Chrome 版本，请更新 Chrome 后刷新账号统计")
  const session = await launchChrome(["--headless", "about:blank"], settings)
  session.reader.accountAgent = agent
  return session
}

async function launchChrome(args, {
  directory, signal, program, start = spawn,
  port: allocatePort = unusedPort, fetchImpl = globalThis.fetch,
  Socket = globalThis.WebSocket, timeoutMs = 15_000,
  background = false,
} = {}) {
  signal?.throwIfAborted()
  if (!isAbsolute(program) || !isAbsolute(directory)) throw new WebError("Chrome 路径无效")
  if (typeof Socket !== "function") throw new WebError("当前运行环境缺少 WebSocket，请更新 Magpie 或使用 Node.js 22.4 以上版本")
  const port = await allocatePort()
  signal?.throwIfAborted()
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new WebError("未能分配 Chrome 本机连接端口")
  const child = start(program, [
    ...profileArgs(directory),
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + port,
    ...args,
  ], { shell: false, windowsHide: background, stdio: "ignore" })
  const exited = Promise.withResolvers()
  const ended = new AbortController()
  const pending = new Map()
  let socket, nextId = 0, closing
  const failure = () => new WebError("Chrome 登录窗口已关闭或连接中断，请在 Magpie 中重新登录")
  function fail() {
    if (ended.signal.aborted) return
    ended.abort(failure())
    for (const task of pending.values()) task.reject(ended.signal.reason)
    pending.clear()
  }
  child.once("error", () => { fail(); exited.resolve() })
  child.once("exit", () => { fail(); exited.resolve() })
  function send(method, params = {}, sessionId) {
    if (ended.signal.aborted) return Promise.reject(ended.signal.reason)
    if (socket?.readyState !== 1) return Promise.reject(failure())
    const id = ++nextId
    const task = Promise.withResolvers()
    pending.set(id, task)
    try {
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    } catch {
      fail()
    }
    return task.promise
  }
  function close() {
    closing ??= (async () => {
      signal?.removeEventListener("abort", abort)
      const force = setTimeout(() => child.kill("SIGKILL"), 5_000)
      try {
        if (!ended.signal.aborted && socket?.readyState === 1) void send("Browser.close").catch(() => {})
        else child.kill()
        await exited.promise
      } finally {
        clearTimeout(force)
        socket?.close()
        fail()
      }
    })()
    return closing
  }
  const abort = () => { void close() }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    await once(child, "spawn")
    if (signal?.aborted) throw signal.reason
    const deadline = AbortSignal.timeout(timeoutMs)
    const stop = signal ? AbortSignal.any([signal, ended.signal, deadline]) : AbortSignal.any([ended.signal, deadline])
    let endpoint, agent
    while (!stop.aborted) {
      try {
        const response = await fetchImpl("http://127.0.0.1:" + port + "/json/version", {
          signal: AbortSignal.any([stop, AbortSignal.timeout(500)]), redirect: "error",
        })
        if (response.ok) {
          const version = await response.json()
          const address = new URL(version.webSocketDebuggerUrl)
          if (address.protocol === "ws:" && address.hostname === "127.0.0.1" &&
              address.port === String(port) && /^\/devtools\/browser\/[a-f0-9-]+$/i.test(address.pathname) &&
              !address.username && !address.password && !address.search && !address.hash) {
            endpoint = address.href
            agent = version["User-Agent"]
            break
          }
        }
      } catch {}
      await delay(100, undefined, { signal: stop }).catch(() => {})
    }
    if (!endpoint) throw new WebError("未能连接本次 Chrome 临时身份，请关闭该窗口后重新登录")
    socket = new Socket(endpoint)
    socket.addEventListener("message", event => {
      if (typeof event.data !== "string" || event.data.length > 4 * 1024 * 1024) return fail()
      let packet
      try { packet = JSON.parse(event.data) } catch { return fail() }
      const task = pending.get(packet.id)
      if (!task) return
      pending.delete(packet.id)
      if (packet.error) {
        const error = new WebError("Chrome 页面读取未完成，请等待官网登录页面加载后重试")
        error.pageChanged = /context.*(destroyed|not found)|cannot find.*context|no.*target|target.*closed/i.test(String(packet.error.message))
        task.reject(error)
      } else task.resolve(packet.result)
    })
    socket.addEventListener("close", fail)
    socket.addEventListener("error", fail)
    await once(socket, "open", { signal: stop })
    stop.throwIfAborted()
    if (!args.includes("--headless") && typeof agent === "string" && /^[ -~]{1,512}$/.test(agent)) {
      browserAgents.set(program, agent)
    }
    return {
      pid: child.pid, closed: exited.promise, close: abort, stop: abort, shutdown: close,
      reader: { send, stopped: ended.signal, live: !background },
    }
  } catch (error) {
    await close()
    signal?.throwIfAborted()
    if (error instanceof WebError) throw error
    throw new WebError("无法连接 Chrome 登录窗口，请检查 Chrome 版本后重新登录")
  }
}

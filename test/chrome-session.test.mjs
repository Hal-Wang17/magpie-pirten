import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { resolve } from "node:path"
import test from "node:test"
import { openChromeSession } from "../chrome-session.mjs"

function fixture({ endpoint, packetError, startupError, socketError } = {}) {
  const child = new EventEmitter()
  child.pid = 1234
  child.exitCode = null
  child.kill = () => {
    if (child.exitCode !== null) return
    child.exitCode = 0
    child.emit("exit", 0)
  }
  const commands = [], starts = [], visits = [], connections = []
  let socket
  class Socket extends EventTarget {
    constructor(address) {
      super()
      connections.push(address)
      socket = this
      this.readyState = 0
      queueMicrotask(() => {
        this.readyState = 1
        this.dispatchEvent(new Event(socketError ? "error" : "open"))
      })
    }
    send(message) {
      const packet = JSON.parse(message)
      commands.push(packet)
      if (packet.method === "Browser.close") return queueMicrotask(() => child.kill())
      if (packet.method === "Test.pending") return
      queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
          id: packet.id, ...(packetError ? { error: { message: packetError } } : { result: { ok: true } }),
        }) }))
      })
    }
    close() {
      this.readyState = 3
      this.dispatchEvent(new Event("close"))
    }
  }
  const options = {
    program: resolve("mock-chrome"), directory: resolve("mock-identity"), timeoutMs: 30,
    port: async () => 31555, Socket,
    start(program, args, settings) {
      starts.push({ program, args, settings })
      child.exitCode = null
      queueMicrotask(() => child.emit(startupError ? "error" : "spawn", startupError))
      return child
    },
    fetchImpl: async (url, settings) => {
      visits.push({ url, settings })
      return { ok: true, json: async () => ({
        webSocketDebuggerUrl: endpoint ?? "ws://127.0.0.1:31555/devtools/browser/abc-123",
        "User-Agent": starts.at(-1).args.includes("--headless") ? "HeadlessChrome fixture" : "Chrome fixture",
      }) }
    },
  }
  return { options, child, commands, starts, visits, connections, socket: () => socket }
}

test("原生 Chrome 使用非零本机 CDP 端口，同一会话正常关闭", async () => {
  const mock = fixture()
  const session = await openChromeSession("https://free.pirten.com/dashboard", mock.options)
  assert.equal(session.reader.live, true)
  assert.equal(session.pid, mock.child.pid)
  assert.equal(mock.starts.length, 1)
  const { args, settings } = mock.starts[0]
  assert.ok(args.includes("--remote-debugging-address=127.0.0.1"))
  assert.ok(args.includes("--remote-debugging-port=31555"))
  assert.ok(args.includes("--user-data-dir=" + mock.options.directory))
  assert.deepEqual(args.slice(-2), ["--new-window", "https://free.pirten.com/dashboard"])
  assert.ok(!args.some(arg => /headless|automation|debugging-pipe|stealth/.test(arg)))
  assert.equal(settings.shell, false)
  assert.equal(settings.windowsHide, false)
  assert.equal(mock.visits[0].url, "http://127.0.0.1:31555/json/version")
  assert.equal(mock.visits[0].settings.redirect, "error")
  assert.deepEqual(await session.reader.send("Runtime.enable", {}, "website"), { ok: true })
  assert.equal(mock.commands[0].sessionId, "website")
  await session.shutdown()
  await session.closed
  assert.equal(session.reader.stopped.aborted, true)
  assert.equal(mock.commands.at(-1).method, "Browser.close")
  await session.shutdown()
})

test("拒绝外部地址、不同端口和带凭据的 CDP 端点", async () => {
  for (const endpoint of [
    "ws://example.org:31555/devtools/browser/abc-123",
    "ws://127.0.0.1:31554/devtools/browser/abc-123",
    "wss://127.0.0.1:31555/devtools/browser/abc-123",
    "ws://local@127.0.0.1:31555/devtools/browser/abc-123",
    "ws://127.0.0.1:31555/devtools/browser/abc-123?query=1",
    "ws://127.0.0.1:31555/other",
  ]) {
    const mock = fixture({ endpoint })
    await assert.rejects(openChromeSession("about:blank", mock.options), /未能连接本次 Chrome/)
    assert.equal(mock.connections.length, 0)
    assert.equal(mock.child.exitCode, 0)
  }
})

test("启动参数或端口无效时不会启动 Chrome", async () => {
  for (const invalid of [{ program: "relative" }, { directory: "relative" }, { port: async () => 0 }, { Socket: null }]) {
    const mock = fixture()
    await assert.rejects(openChromeSession("about:blank", { ...mock.options, ...invalid }), /无效|端口|WebSocket/)
    assert.equal(mock.starts.length, 0)
  }
})

test("进程启动和 WebSocket 失败时清理子进程并保护错误正文", async () => {
  for (const error of [{ startupError: new Error("sensitive startup diagnostic") }, { socketError: true }]) {
    const mock = fixture(error)
    await assert.rejects(openChromeSession("about:blank", mock.options), failure => {
      assert.match(failure.message, /Chrome/)
      assert.doesNotMatch(failure.message, /sensitive/)
      return true
    })
    assert.equal(mock.child.exitCode, 0)
  }
})

test("页面切换错误标为可重试，CDP 原文留在内部", async () => {
  const mock = fixture({ packetError: "Execution context was destroyed: sensitive diagnostic" })
  const session = await openChromeSession("about:blank", mock.options)
  try {
    await assert.rejects(session.reader.send("Runtime.evaluate"), error => {
      assert.equal(error.pageChanged, true)
      assert.doesNotMatch(error.message, /sensitive/)
      return true
    })
  } finally {
    await session.shutdown()
  }
})

test("外部取消会关闭当前 Chrome 并拒绝尚未返回的命令", async () => {
  const mock = fixture()
  const controller = new AbortController()
  const session = await openChromeSession("about:blank", { ...mock.options, signal: controller.signal })
  const pending = assert.rejects(session.reader.send("Test.pending"), /窗口已关闭|连接中断/)
  controller.abort()
  await session.closed
  await pending
  assert.equal(session.reader.stopped.aborted, true)
  await session.shutdown()
})

test("宿主重启后只在首次查询时读取本机 Chrome 版本，每次统计使用无界面进程", async () => {
  const mock = fixture()
  for (let i = 0; i < 2; i++) {
    const session = await openChromeSession("about:blank", {
      ...mock.options, program: resolve("mock-chrome-background"), background: true,
    })
    assert.equal(session.reader.live, false)
    assert.equal(session.reader.accountAgent, "Chrome fixture")
    await session.shutdown()
  }
  assert.equal(mock.starts.length, 3)
  assert.ok(mock.starts[0].args.includes("--no-startup-window"))
  for (const { args, settings } of mock.starts) {
    assert.equal(settings.windowsHide, true)
    assert.ok(!args.includes("--new-window"))
    assert.ok(!args.some(arg => /user-agent|automation|debugging-pipe|favicon/.test(arg)))
  }
  for (const { args } of mock.starts.slice(1)) assert.deepEqual(args.slice(-2), ["--headless", "about:blank"])
  assert.deepEqual(mock.commands.map(command => command.method), Array(3).fill("Browser.close"))
})

test("刚完成交互登录时，统计沿用该程序的 HTTP 客户端标识并直接无界面启动", async () => {
  const mock = fixture()
  const options = { ...mock.options, program: resolve("mock-chrome-interactive") }
  await (await openChromeSession("about:blank", options)).shutdown()
  const refresh = await openChromeSession("about:blank", { ...options, background: true })
  assert.equal(mock.starts.length, 2)
  assert.ok(mock.starts[0].args.includes("--new-window"))
  assert.ok(mock.starts[1].args.includes("--headless"))
  assert.equal(refresh.reader.accountAgent, "Chrome fixture")
  await refresh.shutdown()
})

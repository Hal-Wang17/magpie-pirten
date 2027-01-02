import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { delimiter, isAbsolute, join, relative } from "node:path"
import { createInterface } from "node:readline"
import packageInfo from "./package.json" with { type: "json" }

const events = new Set([
  "turn/started", "turn/completed", "item/started", "item/completed",
  "rawResponse/completed", "rawResponseItem/completed", "thread/tokenUsage/updated",
  "model/rerouted", "thread/compacted", "error",
  "turn/diff/updated", "turn/plan/updated", "item/agentMessage/delta", "item/plan/delta",
  "item/commandExecution/outputDelta", "item/commandExecution/terminalInteraction",
  "item/fileChange/outputDelta", "item/mcpToolCall/progress",
  "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/reasoning/textDelta",
])

export function independentThread(info, cwd, model, provider, previous, { ephemeral = false } = {}) {
  const { thread, runtimeWorkspaceRoots } = info
  if (!thread?.id || thread.id !== thread.sessionId || previous.has(thread.id) ||
      (ephemeral ? thread.ephemeral !== true || thread.path != null : thread.ephemeral) ||
      thread.forkedFromId || thread.parentThreadId || thread.attachedToThreadId || thread.turns?.length) {
    throw new Error("Codex 未创建独立的新会话，已停止。")
  }
  if (info.model !== model || thread.model !== model || info.modelProvider !== provider || thread.modelProvider !== provider) {
    throw new Error("请先在 Codex 中通过 magpie 接入 " + model + "。")
  }
  const inProject = path => typeof path === "string" && relative(cwd, path) === ""
  if (!inProject(info.cwd) || !inProject(thread.cwd) || !Array.isArray(runtimeWorkspaceRoots) ||
      runtimeWorkspaceRoots.length !== 1 || !runtimeWorkspaceRoots.every(inProject)) {
    throw new Error("Codex 返回的沙箱工作目录与当前项目不一致，已停止。")
  }
  return thread.id
}

function spawnServer(cwd, inspect = false, worker = false) {
  // The hook inspector needs the local Codex profile and executable search
  // paths, without inheriting gateway or provider credentials from Magpie.
  const env = inspect || worker ? {} : { ...process.env }
  if (inspect || worker) {
    for (const name of ["PATH", "HOME", "USERPROFILE", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
      "SystemRoot", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramData", "APPDATA", "LOCALAPPDATA",
      "TMP", "TEMP", "TMPDIR", "WINDIR", "SystemDrive"]) {
      if (process.env[name]) env[name] = process.env[name]
    }
  }
  for (const name of ["CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_TURN_ID"]) delete env[name]
  const args = ["app-server", "--stdio"]
  if (!inspect) args.push("--disable", "async_compaction")
  if (worker) {
    args.push("-c", "model_providers.magpie.request_max_retries=0", "-c", "model_providers.magpie.stream_max_retries=0")
  }
  const options = { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }
  if (process.platform !== "win32") return spawn("codex", args, options)

  // Resolve PATH explicitly so neither CreateProcess nor cmd searches the project first.
  const dirs = (process.env.PATH ?? "").split(delimiter)
    .map(dir => dir.replace(/^"(.*)"$/, "$1"))
    .filter(dir => isAbsolute(dir) && relative(cwd, dir) !== "")
  const find = name => dirs.map(dir => join(dir, name)).find(existsSync)
  const native = find("codex.exe")
  if (native) return spawn(native, args, options)
  const shim = find("codex.cmd")
  if (!shim) throw new Error("无法启动 codex，请检查 Codex CLI 与 PATH。")
  env.PIRTEN_CODEX_SHIM = shim
  const cmd = process.env.ComSpec || join(process.env.SystemRoot, "System32", "cmd.exe")
  const command = '""%PIRTEN_CODEX_SHIM%" ' + args.join(" ") + '"'
  return spawn(cmd, ["/d", "/v:off", "/s", "/c", command], {
    ...options, windowsVerbatimArguments: true,
  })
}

export class AppServer extends EventEmitter {
  #pending = new Map()
  #nextId = 0
  #stop = new AbortController()
  #child
  #exited
  #active
  signal = this.#stop.signal

  constructor(cwd, child = spawnServer(cwd)) {
    super()
    this.#child = child
    // A descendant can keep a copy of the stdio pipes after app-server exits.
    this.#exited = new Promise(resolve => {
      child.once("exit", () => {
        this.stop(new Error("Codex app-server 已退出。"))
        resolve()
      })
      child.once("error", () => {
        this.stop(new Error("无法启动 codex，请检查 Codex CLI 与 PATH。"))
        resolve()
      })
    })
    child.stdin.on("error", () => this.stop(new Error("Codex app-server 输入管道已关闭。")))
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on("error", () => this.stop(new Error("无法读取 Codex app-server 输出。")))
    lines.on("line", line => {
      if (this.signal.aborted || !line.trim()) return
      try {
        this.#receive(JSON.parse(line))
      } catch {
        this.stop(new Error("Codex app-server 返回了无效的协议数据。"))
      }
    })
  }

  #send(message) {
    this.#child.stdin.write(JSON.stringify(message) + "\n")
  }

  #finishTurn(threadId, turnId) {
    if (this.#active?.threadId === threadId && this.#active?.turnId === turnId) this.#active = undefined
    for (const [id, pending] of this.#pending) {
      if (pending.threadId !== threadId) continue
      // Keep early completion IDs only until the corresponding start reply arrives.
      if (pending.method === "turn/start") pending.completed.add(turnId)
      if (pending.method === "turn/steer" && pending.expectedTurnId === turnId) {
        this.#pending.delete(id)
        clearTimeout(pending.timeout)
        pending.reject(Object.assign(new Error("Codex 轮次已结束。"), { turnEnded: true }))
      }
    }
  }

  #receive({ id, method, params, result, error }) {
    if (method && id != null) {
      if (method === "item/tool/call" && this.dynamicTool &&
          params.threadId === this.#active?.threadId && params.turnId === this.#active?.turnId) {
        Promise.resolve().then(() => this.dynamicTool(params)).then(result => {
          if (!this.signal.aborted) this.#send({ id, result })
        }).catch(() => this.stop(new Error("原聊天工具调用已停止。")))
        return
      }
      // Never approve an interactive server request on the user's behalf.
      this.#send({ id, error: { code: -32601, message: "Interactive request unavailable" } })
      this.stop(new Error("Codex 请求用户授权或输入，自动执行已停止。"))
      return
    }
    if (method) {
      if (method === "turn/started") this.#active = { threadId: params.threadId, turnId: params.turn.id }
      if (method === "turn/completed") this.#finishTurn(params.threadId, params.turn.id)
      if (events.has(method)) this.emit("notice", method, params)
      return
    }
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    clearTimeout(pending.timeout)
    if (!error) {
      if (pending.method === "turn/start" && result?.turn?.id) {
        const { id: turnId, status } = result.turn
        if (pending.completed.has(turnId) || ["completed", "failed", "interrupted"].includes(status)) {
          this.#finishTurn(pending.threadId, turnId)
        } else if (status === "inProgress") {
          this.#active = { threadId: pending.threadId, turnId }
        }
      }
      return pending.resolve(result)
    }
    // RPC errors can contain model output, local paths and upstream request details.
    const failure = new Error("Codex 拒绝了 " + pending.method + " 请求。请检查 CLI 版本、Magpie 配置与当前会话状态。")
    failure.turnEnded = /no active turn|turn (?:is )?not (?:active|in progress)|turn (?:has )?(?:already )?(?:completed|finished)/i.test(error.message)
    pending.reject(failure)
  }

  async initialize() {
    const info = await this.request("initialize", {
      clientInfo: { name: "pirten_codex", title: "Pirten Codex", version: packageInfo.version },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.#send({ method: "initialized", params: {} })
    return info
  }

  static forHandoff(directory) {
    return new AppServer(directory, spawnServer(directory, false, true))
  }

  static async inspectHooks(cwd, signal) {
    const server = new AppServer(cwd, spawnServer(cwd, true))
    const stop = () => server.stop(new Error("Codex 交接检查已中止"))
    const timeout = setTimeout(stop, 12_000)
    signal?.addEventListener("abort", stop, { once: true })
    try {
      signal?.throwIfAborted()
      const { codexHome } = await server.initialize()
      const { data: [listing] } = await server.request("hooks/list", { cwds: [cwd] })
      const features = await server.request("experimentalFeature/list", {
        names: ["hooks", "token_budget"],
      }).catch(() => ({}))
      const enabled = name => features.data?.find(feature => feature.name === name)?.enabled
      return { codexHome, listing, hooksEnabled: enabled("hooks"), tokenBudget: enabled("token_budget") }
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", stop)
      await server.close()
    }
  }

  async request(method, params) {
    this.signal.throwIfAborted()
    const id = ++this.#nextId
    const pending = Promise.withResolvers()
    pending.method = method
    pending.threadId = params?.threadId
    if (method === "turn/start") pending.completed = new Set()
    if (method === "turn/steer") pending.expectedTurnId = params.expectedTurnId
    pending.timeout = setTimeout(() => this.stop(new Error("Codex 请求超时，操作为 " + method)), 60000)
    this.#pending.set(id, pending)
    this.#send({ id, method, params })
    return pending.promise
  }

  stop(reason) {
    if (this.signal.aborted) return
    this.#stop.abort(reason)
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout)
      pending.reject(reason)
    }
    this.#pending.clear()
  }

  async close() {
    this.stop(new Error("已关闭 Codex app-server。"))
    if (this.#active && this.#child.stdin.writable) {
      this.#send({ id: ++this.#nextId, method: "turn/interrupt", params: this.#active })
    }
    this.#child.stdin.end()
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), 3000)
    await this.#exited
    clearTimeout(timer)
    this.#child.stdout.destroy()
    this.#child.stdin.destroy()
  }
}

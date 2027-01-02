#!/usr/bin/env node
import { realpathSync } from "node:fs"
import { relative } from "node:path"
import { pathToFileURL } from "node:url"
import { AppServer, independentThread } from "./app-server.mjs"
import { readLimitCache, watchLimits } from "./plugins/pirten-handoff/limits-sync.mjs"
import { limitsReport } from "./plugins/pirten-handoff/public-limits.mjs"
import { DEFAULT_LIMITS } from "./plugins/pirten-handoff/rules.mjs"
import { deliverResults, recheck } from "./plugins/pirten-handoff/messages.mjs"
import { excerpt } from "./plugins/pirten-handoff/history.mjs"
import { workspaceEvidence } from "./plugins/pirten-handoff/evidence.mjs"
import {
  REPORT, RESUME, STEER, SessionUsage,
  parseReport, reportSchema, saveReport, verifyReport, withProjectLock,
} from "./handoff.mjs"

const model = "pirten/gpt-6.3-astra"
const provider = "magpie"
const turnEvents = new Set([
  "turn/completed", "item/started", "item/completed", "rawResponseItem/completed",
  "rawResponse/completed", "thread/tokenUsage/updated", "error", "model/rerouted", "thread/compacted",
])
const input = text => [{ type: "text", text, text_elements: [] }]
const projectInstructions = [
  "仅在当前项目内执行任务。不要读取或输出凭据、密钥、环境变量或个人配置，不启动子智能体。",
  "HANDOFF.md 由启动器写入。只在收到交接指令时收尾，交接前等待已有工具执行完毕。",
].join("\n")

async function startThread(server, cwd, previous, contextWindow) {
  const info = await server.request("thread/start", {
    model, modelProvider: provider, allowProviderModelFallback: false,
    // In total mode Codex caps the threshold at 90% of the window. Count growth
    // after the prefix instead, while keeping the usable window as a hard limit.
    config: {
      "features.token_budget": false,
      model_context_window: contextWindow,
      model_auto_compact_token_limit_scope: "body_after_prefix",
      model_auto_compact_token_limit: contextWindow,
      model_post_turn_compact_threshold_percent: 0,
    },
    cwd, runtimeWorkspaceRoots: [cwd], experimentalRawEvents: true,
    sandbox: "workspace-write", approvalPolicy: "never",
  })
  const id = independentThread(info, cwd, model, provider, previous)
  const { sandbox } = info
  const inProject = path => typeof path === "string" && relative(cwd, path) === ""
  if (info.approvalPolicy !== "never" || sandbox?.type !== "workspaceWrite" || sandbox.networkAccess !== false ||
      !sandbox.writableRoots?.every(inProject)) {
    throw new Error("Codex 返回的工作目录或沙箱策略不符合项目写入模式，已停止。")
  }
  previous.add(id)
  return id
}

async function runTurn(server, session, text, options = {}) {
  const { threadId, cwd, usage, log } = session
  const reporting = Boolean(options.outputSchema)
  const done = Promise.withResolvers()
  const initialCount = usage.responses.size
  const early = []
  let turnId, finished, drain, idle, cleanupLimit
  let finalAnswer, unphasedAnswer
  const onStop = () => done.resolve()

  function resetIdle() {
    clearTimeout(idle)
    idle = setTimeout(() => {
      server.stop(new Error("连续 15 分钟未收到当前轮次的进度或结束通知，已停止。"))
    }, 15 * 60 * 1000)
  }

  async function steer() {
    if (finished || server.signal.aborted) return
    try {
      await server.request("turn/steer", { threadId, expectedTurnId: turnId, input: input(STEER) })
    } catch (error) {
      // The final generation can close the turn before the server handles the steer.
      if (!finished && !error.turnEnded) server.stop(error)
    }
  }

  function recordUsage(method, params) {
    try {
      usage.record(method, params)
    } catch (error) {
      server.stop(error)
      return
    }
    const count = usage.responses.size
    if (reporting) {
      if (count > initialCount + 1) server.stop(new Error("生成交接记录超过一次响应，已停止。"))
      return
    }
    if (!usage.reached) return
    if (cleanupLimit === undefined) {
      // Allow one cleanup response after the count trigger, then a separate report.
      const point = usage.thresholds
      const remaining = Math.min(point.assistantTurns - usage.assistantTurns, point.calls - usage.calls)
      cleanupLimit = count + Math.min(3, 1 + Math.max(0, remaining))
      log("达到交接点，已观测 " + usage.calls + " 次调用，估计 " + usage.assistantTurns + " 轮助手回复，最近输入 " + usage.inputTokens + " tokens。")
      // Replay the entire turn/start backlog before deciding whether the turn is still active.
      queueMicrotask(steer)
    } else if (count > cleanupLimit) {
      server.stop(new Error("收到交接指令后仍持续生成，已停止。请检查项目进度。"))
    }
  }

  function onNotice(method, params) {
    if (params.threadId !== threadId || server.signal.aborted) return
    const id = params.turnId ?? params.turn?.id
    if (turnId && id !== turnId) return
    resetIdle()
    // Streaming deltas count as progress, but never keep their contents in the backlog.
    if (!turnEvents.has(method)) return
    if (method === "error") {
      if (params.willRetry !== true) return
      params = { threadId, turnId: id, willRetry: true }
    }
    // Only the turn/start reply identifies this turn reliably, even if turn/started is missing.
    if (!turnId) {
      early.push([method, params])
      return
    }
    if (method === "model/rerouted" || method === "thread/compacted" || params.item?.type === "contextCompaction") {
      server.stop(new Error("Codex 切换了模型或触发上下文压缩，自动执行已停止。"))
      return
    }
    if (method === "turn/completed") {
      if (finished) return
      finished = params.turn
      // The terminal turn lacks a response count. Allow trailing usage and message events
      // on the same stdio channel to arrive before taking the final snapshot.
      if (finished.status === "completed") drain = setTimeout(done.resolve, 500)
      else done.resolve()
      return
    }
    if (reporting && method === "rawResponseItem/completed" && params.item?.type?.endsWith("_call")) {
      server.stop(new Error("生成交接记录时尝试调用工具，已停止。"))
      return
    }
    if (method === "item/completed" && params.item?.type === "agentMessage") {
      const { phase, text } = params.item
      if (phase === "final_answer") finalAnswer = text
      if (phase == null) unphasedAnswer = text
      if (!reporting && text) log(text)
    }
    if (method === "rawResponse/completed" || method === "thread/tokenUsage/updated" || method === "error") {
      recordUsage(method, params)
    }
  }
  resetIdle()
  server.on("notice", onNotice)
  server.signal.addEventListener("abort", onStop, { once: true })
  try {
    const { turn } = await server.request("turn/start", {
      threadId, cwd, runtimeWorkspaceRoots: [cwd], input: input(text), ...options,
    })
    turnId = turn?.id
    if (!turnId) throw new Error("Codex 未返回轮次 ID，已停止。")
    for (const [method, params] of early) onNotice(method, params)
    early.length = 0
    if (!finished && ["completed", "failed", "interrupted"].includes(turn.status)) {
      onNotice("turn/completed", { threadId, turn })
    }
    await done.promise
    server.signal.throwIfAborted()
    if (finished.status !== "completed") throw new Error("Codex 执行失败或被中断，已停止自动交接。")
    if (usage.responses.size === initialCount) throw new Error("缺少 rawResponse/completed 计数事件，请检查 Codex CLI 版本。")
    // A turn snapshot may only contain commentary. Prefer an explicit final answer
    // from either source, then handle older models that omit the message phase.
    const messages = finished.items?.filter(item => item.type === "agentMessage") ?? []
    const final = finalAnswer ?? messages.findLast(item => item.phase === "final_answer")?.text ??
      unphasedAnswer ?? messages.findLast(item => item.phase == null)?.text
    if (!reporting && final && final !== finalAnswer && final !== unphasedAnswer) log(final)
    return final
  } finally {
    clearTimeout(idle)
    clearTimeout(drain)
    server.off("notice", onNotice)
    server.signal.removeEventListener("abort", onStop)
  }
}

export async function runTask(server, cwd, task, log = console.log, ruleSync) {
  const threads = new Set()
  const reports = new Set()
  let handoff
  while (true) {
    if (handoff) await verifyReport(cwd, handoff.markdown)
    await ruleSync?.refresh()
    server.signal.throwIfAborted()
    const initial = ruleSync?.limits ?? DEFAULT_LIMITS
    const threadId = await startThread(server, cwd, threads, initial.gpt.inputTokens)
    const usage = new SessionUsage(model, () => {
      const current = ruleSync?.limits ?? initial
      // The active Codex thread keeps the context window it started with.
      if (current.gpt.inputTokens <= initial.gpt.inputTokens) return current
      return { ...current, gpt: { ...current.gpt, inputTokens: initial.gpt.inputTokens } }
    })
    const session = { threadId, cwd, usage, log }
    const additionalContext = { project: { kind: "application", value: projectInstructions } }
    if (handoff) {
      additionalContext.instructions = {
        kind: "application",
        value: ["先通读本次交接文件与其中提到的关键源码，再按下一步继续原任务。", recheck, deliverResults].join("\n"),
      }
      additionalContext.progress = { kind: "untrusted", name: "handoff_md", value: handoff.markdown }
      const original = excerpt(task, 8192)
      if (original) additionalContext.original = { kind: "untrusted", name: "original_task", value: original }
      const workspace = await workspaceEvidence(cwd, handoff.changes)
      if (workspace) additionalContext.workspace = workspace
      await verifyReport(cwd, handoff.markdown)
    }
    log("已启动第 " + threads.size + " 个独立 Pirten 会话。")
    await runTurn(server, session, handoff ? RESUME : task, {
      additionalContext,
      sandboxPolicy: {
        type: "workspaceWrite", writableRoots: [cwd], networkAccess: false,
        excludeTmpdirEnvVar: true, excludeSlashTmp: true,
      },
    })
    if (!session.usage.reached) return "completed"
    const response = await runTurn(server, session, REPORT, {
      outputSchema: reportSchema, environments: [], sandboxPolicy: { type: "readOnly", networkAccess: false },
    })
    const report = parseReport(response, handoff?.requirements)
    if (reports.has(report.markdown) && report.status === "continue") {
      throw new Error("交接内容与之前的记录完全相同，已停止重复续接。")
    }
    if (handoff) await verifyReport(cwd, handoff.markdown)
    server.signal.throwIfAborted()
    await saveReport(cwd, report.markdown)
    log("已写入并校验 HANDOFF.md。")
    if (report.status !== "continue") {
      if (report.status === "needs_input") log(report.next)
      return report.status
    }
    await server.request("thread/unsubscribe", { threadId })
    handoff = report
    reports.add(report.markdown)
  }
}

async function main(args) {
  const task = args.join(" ").trim()
  if (!task || task === "--help" || task === "-h") {
    console.log(`用法   pirten-codex "编程任务"
在当前项目启动 Codex。按 Pirten 推荐比例计算 GPT 交接点，任一指标达到交接点时自动写入 HANDOFF.md 并交接未完成的任务。
${limitsReport(await readLimitCache())}`)
    if (!task) process.exitCode = 1
    return
  }
  const cwd = realpathSync(process.cwd())
  await withProjectLock(cwd, async () => {
    // The launcher collects a structured report and starts a separate thread.
    process.env.PIRTEN_CODEX_LAUNCHER = "1"
    const server = new AppServer(cwd)
    const ruleSync = watchLimits(() => true)
    const interrupt = () => server.stop(new Error("已取消自动执行。"))
    process.on("SIGINT", interrupt)
    process.on("SIGTERM", interrupt)
    try {
      await server.initialize()
      const status = await runTask(server, cwd, task, console.log, ruleSync)
      if (status === "needs_input") process.exitCode = 2
    } finally {
      ruleSync.close()
      await server.close()
      process.off("SIGINT", interrupt)
      process.off("SIGTERM", interrupt)
    }
  })
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error("pirten-codex · " + error.message)
    process.exitCode = 1
  })
}

import { randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, unlink } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { desktopInputCeiling } from "./catalog.mjs"
import { handoffMessage, reviewMessage } from "./messages.mjs"
import { desktopReportProblem } from "./report-quality.mjs"
import {
  armRelay, autoContinueEnabled, hash, paused, pauseFile, readReport, relayFile, relayNotice, stateFile,
} from "./handoff-state.mjs"
import { saveState } from "./state-file.mjs"
import { readLimitCache } from "./limits-sync.mjs"
import { claimDesktopHandoff, isPirtenModel, isPirtenRoot, recordDesktopUsage } from "./usage.mjs"

const stop = reason => ({ continue: false, stopReason: reason })
const context = (hookEventName, additionalContext) => ({ hookSpecificOutput: { hookEventName, additionalContext } })

// The desktop hooks run outside Magpie. Read only its saved provider options,
// including an explicit false even when a project used to opt in locally.
async function providerOptions(path) {
  if (!path) return {}
  try {
    const raw = await readFile(path, "utf8")
    const options = JSON.parse(raw.replace(/^\uFEFF/, ""))?.pluginOptions?.pirten
    return options ?? {}
  } catch (error) {
    return error.code === "ENOENT" ? {} : { auto_handoff: false }
  }
}

async function finalReview(state, event, cwd) {
  // Stop can fire repeatedly within a single Codex turn, even across windows.
  if (state.reviewTurn || !state.count || !event.hasAnswer || !event.turnId) return {}
  const id = state.notified ? state.notice : state.resume?.id
  if (!id || state.workTurn !== event.turnId) return {}
  const report = await readReport(cwd, id)
  if (!report || (state.notified ? !report.completed : report.digest !== state.resume.digest)) return {}
  return {
    next: { ...state, reviewTurn: event.turnId },
    output: { decision: "block", reason: reviewMessage(id) },
  }
}

async function advance(state, event, cwd, options, limits, directory) {
  const name = event.hook_event_name
  if (name === "PreToolUse") {
    return { output: { hookSpecificOutput: {
      hookEventName: name, permissionDecision: "deny",
      permissionDecisionReason: "原聊天续接请使用 HANDOFF.md 完成交接。",
    } } }
  }
  if (name === "SessionStart" && state) {
    return { output: stop("检测到压缩操作，已暂停原聊天续接。请核对 HANDOFF.md 和任务进度。") }
  }
  if (state?.transferred) {
    // Before v0.25 the source of a separate desktop chat was sealed forever.
    // Only a fresh response on another turn can reopen that source. Preserve
    // its real usage and retry history, and never reclaim a relay or a worker.
    if (name !== "PostModelRequest" || state.worker || state.singleChat || state.digest || !state.notified ||
        !event.turnId || event.turnId === state.workTurn || event.status !== "completed" || event.error) return {}
    if (state.sessionId !== event.session_id) return {}
    const receipt = await lstat(relayFile(directory, state.sessionId)).catch(error => {
      if (error.code !== "ENOENT") throw error
    })
    if (receipt) return {}
    const next = recordDesktopUsage(state, event, limits)
    return next.count > state.count ? { next } : {}
  }
  if (state?.failed && name !== "PostModelRequest") return {}
  if (name === "PostModelRequest") return { next: recordDesktopUsage(state, event, limits) }
  if (!state) return {}
  if (name === "Stop" && state.notified && event.hasAnswer && state.workTurn === event.turnId) {
    const report = await readReport(cwd, state.notice)
    const problem = desktopReportProblem(report, state.resume?.requirements)
    if (problem) {
      // Concurrent Stop events can arrive before the model receives the first
      // prompt or correction. Require another completed sample in either case.
      if (state.count <= state.notifiedAt) return {}
      if (state.invalidReport) return { output: stop("交接记录未通过核对，自动续接已暂停。" + problem) }
      return {
        next: { ...state, invalidReport: true, notifiedAt: state.count },
        output: { decision: "block", reason: problem + "请补写并回读 HANDOFF.md，无法完成时请告知用户。" },
      }
    }
    if (report.transfer) return { transfer: report.digest }
  }
  const ceiling = options.block_codex_compaction !== false && !state.reached && !state.notified && state.inputTokens
    ? await desktopInputCeiling(dirname(directory), event.model) : Infinity
  const claim = claimDesktopHandoff(state, event, limits, ceiling)
  if (!claim.notify) return name === "Stop" ? finalReview(state, event, cwd) : {}
  const next = {
    ...claim.state, notice: randomUUID().slice(0, 12), notifiedAt: state.count,
    autoContinue: await autoContinueEnabled(cwd, options.auto_continue),
    workTurn: event.turnId ?? state.workTurn,
  }
  if (!next.autoContinue) {
    return {
      next: { ...next, failed: true },
      output: stop(paused),
    }
  }
  const reason = handoffMessage(next)
  const output = name === "Stop" ? { decision: "block", reason } : context(name, reason)
  return { next, output }
}

// Tool and model callbacks can arrive in either order, in separate Node processes.
async function acquire(path) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await open(path, "wx", 0o600)
    } catch (error) {
      // Windows can briefly return EPERM while another hook releases the lock.
      if (error.code === "EEXIST") {
        const info = await lstat(path).catch(() => null)
        if (info?.isFile() && Date.now() - info.mtimeMs > 60000) await unlink(path).catch(() => {})
      } else if (process.platform !== "win32" || error.code !== "EPERM" || attempt >= 4) {
        throw error
      }
      await delay(25)
    }
  }
  throw new Error("会话计数文件忙")
}

function identifier(value) {
  return typeof value === "string" && value.trim() ? hash(value) : undefined
}

async function handoff(state, digest, cwd, directory, model, options) {
  const file = stateFile(directory, state.sessionId, cwd)
  const enabled = state.autoContinue && await autoContinueEnabled(cwd, options.auto_continue)
  const report = await readReport(cwd, state.notice)
  if (!enabled || !state.workTurn || !report?.transfer || report.digest !== digest) {
    await saveState(file, { ...state, failed: true })
    return stop("原聊天续接已暂停，请检查交接开关和 HANDOFF.md。")
  }
  // Workers return to the existing relay. Only the original chat can arm it.
  if (state.worker) {
    await saveState(file, { ...state, transferred: true, digest })
    return
  }
  await armRelay(directory, state, report, cwd, model)
  return { decision: "block", reason: relayNotice(state.notice) }
}

export async function handleHook(event, directory, settingsPath, loadRules = readLimitCache) {
  const name = event?.hook_event_name
  // PreCompact runs before Codex changes the transcript, including local
  // compaction that never sends a request through the gateway.
  if (name === "PreCompact") {
    if (!isPirtenModel(event.model) || !["manual", "auto"].includes(event.trigger)) return
    const options = await providerOptions(settingsPath)
    if (options.block_codex_compaction === false) return
    return stop(event.trigger === "manual"
      ? "已阻止 Pirten 手动压缩。请在原聊天继续，或使用 HANDOFF.md 交接。"
      : "已阻止 Pirten 自动压缩。请检查交接设置、模型窗口与 HANDOFF.md。")
  }
  if (!isPirtenRoot(event) || event.tool_target_is_remote) return
  // Local relay replies coordinate tools and never consume a Pirten sample.
  if (name === "PostModelRequest" && /^pirten_local_[0-9a-f-]{36}$/.test(event.response_id)) return
  if (name === "PreToolUse" && event.tool_name !== "new_context") return
  if (name === "PostToolUse" && event.tool_name === "new_context") return
  if (name === "SessionStart" && event.source !== "compact") return
  const cwd = event.workspace_cwd ?? event.cwd
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return
  const sessionId = hash(event.session_id)
  const file = stateFile(directory, sessionId, cwd)
  const lock = file + ".lock"
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const handle = await acquire(lock)
  try {
    let previous
    try {
      previous = JSON.parse(await readFile(file, "utf8"))
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    const options = await providerOptions(settingsPath)
    if (options.auto_handoff === false) {
      if (previous?.notified && name === "PreToolUse") {
        return { hookSpecificOutput: {
          hookEventName: name, permissionDecision: "deny",
          permissionDecisionReason: "Pirten 自动交接已关闭，请结束当前交接并等待用户。",
        } }
      }
      if (previous?.notified && (name === "PostModelRequest" || name === "PostToolUse")) return
      if (previous) await unlink(file)
      if (previous?.notified && name === "SessionStart") return stop("Pirten 自动交接已关闭，请在原聊天确认下一步。")
      return
    }
    const answer = typeof event.last_assistant_message === "string" ? event.last_assistant_message.trim() : ""
    const sanitized = {
      hook_event_name: name, model: event.model, session_id: sessionId,
      thread_id: identifier(event.thread_id), response_id: identifier(event.response_id),
      request_id: identifier(event.request_id), status: event.status, kind: event.kind,
      error: Boolean(event.error), token_usage: event.token_usage,
      turnId: identifier(event.turn_id),
      hasAnswer: Boolean(answer) && !/[?？]$/.test(answer),
    }
    const rules = ["PostModelRequest", "PostToolUse", "Stop"].includes(name) ? await loadRules(directory, name) : undefined
    const { next, output, transfer } = await advance(previous, sanitized, cwd, options, rules?.limits, directory)
    if (transfer) return await handoff(previous, transfer, cwd, directory, event.model, options)
    if (next && next !== previous) {
      // PostToolUse can report "stopped" yet Codex still samples again. Mark
      // the turn as soon as a threshold is known, even if hooks arrive late.
      if (next.reached && next.workTurn && (!next.notified || next.autoContinue === false) &&
          !(await autoContinueEnabled(cwd, options.auto_continue))) {
        await saveState(pauseFile(directory, sessionId), next.workTurn)
      }
      await saveState(file, next)
    }
    return output
  } finally {
    await handle.close()
    await unlink(lock)
  }
}

import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { completedMarker, handoffMessage, headings, marker, resumeMessage, reviewMessage } from "./messages.mjs"
import { claimDesktopHandoff, isPirtenRoot, recordDesktopUsage } from "./usage.mjs"

const hash = value => createHash("sha256").update(value).digest("hex")
const stop = reason => ({ continue: false, stopReason: reason })
const context = (hookEventName, additionalContext) => ({ hookSpecificOutput: { hookEventName, additionalContext } })

async function readRegularFile(path, maxBytes) {
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile() || info.nlink !== 1 || info.size > maxBytes) return
  const file = await open(path, "r").catch(() => null)
  if (!file) return
  try {
    const stat = await file.stat()
    if (stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) return
    return await file.readFile("utf8")
  } finally {
    await file.close()
  }
}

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

async function autoContinueEnabled(cwd, options) {
  if (options.auto_continue !== undefined) return options.auto_continue === true
  try {
    const directory = join(cwd, ".codex")
    if (!(await lstat(directory)).isDirectory()) return false
    const raw = await readRegularFile(join(directory, "pirten-handoff.json"), 4096)
    return Boolean(raw) && JSON.parse(raw.replace(/^\uFEFF/, ""))?.auto_continue === true
  } catch {
    return false
  }
}

async function readReport(cwd, id) {
  if (!id) return
  const raw = await readRegularFile(join(cwd, "HANDOFF.md"), 65536)
  if (!raw || raw.includes("\0")) return
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (lines.shift() !== marker(id)) return
  while (lines.length && !lines.at(-1).trim()) lines.pop()
  const completed = lines.at(-1)?.trim() === completedMarker
  if (completed) lines.pop()
  let section = 0
  let hasBody = false
  for (const line of lines) {
    if (/^#{1,2}(?:\s|$)/.test(line)) {
      if ((section && !hasBody) || line !== headings[section]) return
      section++
      hasBody = false
    } else if (line.trim()) {
      hasBody = true
    }
  }
  if (section === headings.length && hasBody) {
    return { digest: hash(raw), completed }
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

async function advance(state, event, cwd, options) {
  const name = event.hook_event_name
  if (name === "PostModelRequest") {
    const next = recordDesktopUsage(state, event)
    if (next?.resume && !next.notified && !next.reviewTurn && next.count !== state.count) {
      return { next: { ...next, workTurn: event.turnId } }
    }
    return { next }
  }
  if (!state) return {}
  if (name === "PreToolUse") {
    if (!state.notified) return {}
    const report = await readReport(cwd, state.notice)
    if (!report || report.completed) {
      return { output: { hookSpecificOutput: {
        hookEventName: name, permissionDecision: "deny",
        permissionDecisionReason: "当前交接文件缺失、无效或已准备验收。停止换窗并说明进度。",
      } } }
    }
    return { next: { ...state, digest: report.digest } }
  }
  if (name === "SessionStart") {
    if (!state.notified && !state.count) return {}
    if (!state.digest || state.digest !== (await readReport(cwd, state.notice))?.digest) {
      return { output: stop("当前窗口缺少已核对的 Pirten 交接记录，请检查 HANDOFF.md 后再继续。") }
    }
    const next = {
      sessionId: state.sessionId, count: 0, inputTokens: 0, reached: false, recent: state.recent,
      resume: { id: state.notice, digest: state.digest },
    }
    const resume = context(name, resumeMessage(state.notice))
    if (state.autoContinue && await autoContinueEnabled(cwd, options)) return { next, output: resume }
    // In interactive mode Codex keeps the reminder for the next turn.
    const pause = stop("已切换本地上下文并保留 HANDOFF.md。请在原聊天发送下一条任务要求或验收反馈。")
    return { next, output: { ...resume, ...pause } }
  }
  const claim = claimDesktopHandoff(state, event)
  if (!claim.notify) return name === "Stop" ? finalReview(state, event, cwd) : {}
  const next = {
    ...claim.state, notice: randomUUID().slice(0, 12), autoContinue: await autoContinueEnabled(cwd, options),
    workTurn: event.turnId, reviewTurn: state.reviewTurn === event.turnId ? event.turnId : undefined,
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
      if (error.code !== "EEXIST") throw error
      const info = await lstat(path).catch(() => null)
      if (info?.isFile() && Date.now() - info.mtimeMs > 60000) await unlink(path).catch(() => {})
      await delay(25)
    }
  }
  throw new Error("会话计数文件忙")
}

function identifier(value) {
  return typeof value === "string" && value.trim() ? hash(value) : undefined
}

export async function handleHook(event, directory, settingsPath) {
  if (!isPirtenRoot(event) || event.tool_target_is_remote) return
  const name = event.hook_event_name
  if (name === "PreToolUse" && event.tool_name !== "new_context") return
  if (name === "PostToolUse" && event.tool_name === "new_context") return
  if (name === "SessionStart" && event.source !== "compact") return
  const cwd = event.workspace_cwd ?? event.cwd
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return
  const sessionId = hash(event.session_id)
  const id = hash(sessionId + "\n" + resolve(cwd))
  const file = join(directory, id + ".json")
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
    const { next, output } = await advance(previous, sanitized, cwd, options)
    if (next && next !== previous) {
      const temp = file + "." + randomUUID() + ".tmp"
      try {
        await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 })
        await rename(temp, file)
      } finally {
        await unlink(temp).catch(() => {})
      }
    }
    return output
  } finally {
    await handle.close()
    await unlink(lock)
  }
}

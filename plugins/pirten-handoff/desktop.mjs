import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { completedMarker, handoffMessage, headings, marker, reviewMessage, transferMarker } from "./messages.mjs"
import { transferSession } from "./session.mjs"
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
  const transfer = lines.at(-1)?.trim() === transferMarker
  if (completed || transfer) lines.pop()
  if (lines.some(line => [completedMarker, transferMarker].includes(line.trim()))) return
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
    return { digest: hash(raw), completed, transfer }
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
  if (state?.transferred || (state?.failed && name !== "PostModelRequest")) return {}
  if (name === "PostModelRequest") return { next: recordDesktopUsage(state, event) }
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
    // An in-flight pre-upgrade handoff may still have called new_context.
    return { transfer: state.digest }
  }
  if (name === "Stop" && state.notified && event.hasAnswer && state.workTurn === event.turnId) {
    const report = await readReport(cwd, state.notice)
    if (report?.transfer) return { transfer: report.digest }
    // A concurrent Stop can observe the notification before the model has
    // received it. Only request a correction after another completed sample.
    if (!report && !state.invalidReport && state.count > state.notifiedAt) {
      return {
        next: { ...state, invalidReport: true },
        output: { decision: "block", reason: "交接文件缺失或格式有误，请核对本次标记和五节正文后重试。无法完成时请告知用户。" },
      }
    }
  }
  const claim = claimDesktopHandoff(state, event)
  if (!claim.notify) return name === "Stop" ? finalReview(state, event, cwd) : {}
  const next = {
    ...claim.state, notice: randomUUID().slice(0, 12), notifiedAt: state.count,
    autoContinue: await autoContinueEnabled(cwd, options),
    workTurn: event.turnId ?? state.workTurn,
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

function stateFile(directory, sessionId, cwd) {
  return join(directory, hash(sessionId + "\n" + resolve(cwd)) + ".json")
}

async function saveState(file, state) {
  const temp = file + "." + randomUUID() + ".tmp"
  try {
    await writeFile(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 })
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

async function handoff(event, state, digest, cwd, directory, settingsPath, launch) {
  const notice = state.notice
  const job = { cwd, model: event.model, sourceId: event.session_id, notice }
  const file = stateFile(directory, state.sessionId, cwd)
  let preparedId
  const prepare = async id => {
    const options = await providerOptions(settingsPath)
    if (options.auto_handoff === false || (await readReport(cwd, notice))?.digest !== digest) {
      throw new Error("交接已关闭或交接文件已变化。")
    }
    const sessionId = hash(id)
    const target = stateFile(directory, sessionId, cwd)
    const initial = { sessionId, count: 0, calls: 0, assistantTurns: 0, inputTokens: 0, reached: false, recent: [], resume: { id: notice, digest } }
    // A replay or a nonempty destination must never launch a second turn.
    await writeFile(target, JSON.stringify(initial), { flag: "wx", mode: 0o600 })
    await saveState(file, { ...state, transferred: true })
    preparedId = id
    return state.autoContinue && await autoContinueEnabled(cwd, options)
  }
  let message
  try {
    const { id, started } = await launch(job, prepare)
    const link = "[打开新聊天](codex://threads/" + id + ")"
    message = started ? "已在独立新聊天中启动续接。" + link : "已创建独立新聊天，请打开后输入下一条消息。" + link
  } catch {
    await saveState(file, { ...state, failed: true })
    message = preparedId
      ? "自动交接未完成。请先[打开新聊天](codex://threads/" + preparedId + ")查看进度。如需继续，发送「阅读 HANDOFF.md 继续执行」。"
      : "自动交接未完成，请检查 Codex CLI 和交接文件。在同一项目新建聊天，发送「阅读 HANDOFF.md 继续执行」。"
  }
  if (event.hook_event_name === "SessionStart") return { ...stop(message), systemMessage: message }
  return { decision: "block", reason: "[pirten-handoff 自动指令] 在原聊天只向用户转达以下结果和完整链接，然后结束本轮，勿再执行任务或修改交接文件。\n" + message }
}

export async function handleHook(event, directory, settingsPath, launch = transferSession) {
  if (!isPirtenRoot(event) || event.tool_target_is_remote) return
  const name = event.hook_event_name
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
    const { next, output, transfer } = await advance(previous, sanitized, cwd, options)
    if (transfer) return await handoff(event, previous, transfer, cwd, directory, settingsPath, launch)
    if (next && next !== previous) await saveState(file, next)
    return output
  } finally {
    await handle.close()
    await unlink(lock)
  }
}

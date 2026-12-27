import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fields, RESUME } from "./rules.mjs"
import { claimDesktopHandoff, isPirtenRoot, recordDesktopUsage } from "./usage.mjs"

const hash = value => createHash("sha256").update(value).digest("hex")
const headings = Object.values(fields).map(title => "## " + title)
const marker = id => "# HANDOFF · Pirten " + id
const stop = reason => ({ continue: false, stopReason: reason })
const context = (hookEventName, additionalContext) => ({ hookSpecificOutput: { hookEventName, additionalContext } })

function instructions(state) {
  return [
    "Pirten 已到交接点。本窗口已成功生成 " + state.count + " 次，最近输入 " + state.inputTokens + " tokens。",
    "暂停新增工作，等现有工具结束，核对改动及真实测试结果。通过项目编辑工具在项目根目录写入 HANDOFF.md 并回读。",
    "第一行逐字使用下列交接标记，随后按顺序逐字使用以下五个二级标题，每节写入具体内容。下一步列 1 至 3 项。",
    marker(state.notice), ...headings,
    "只写必要的目标、相对路径、结果和约束，省略密钥、私人信息、原始日志与聊天全文。",
    "若任务完成或需用户决定，写完记录后直接答复并结束。",
    state.autoContinue
      ? "若工作可继续，单独调用内置 new_context 工具一次，本地换窗后按交接记录继续。"
      : "若工作可继续，先简短报告进度并告知用户换窗后会在本聊天等候下一条反馈，再单独调用内置 new_context 工具一次。",
    "若无法写文件、工具不可用或换窗被拒绝，请说明进度并停下，提示用户新建聊天后发送「" + RESUME + "」。禁止请求上游压缩。",
  ].join("\n")
}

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

async function autoContinueEnabled(cwd) {
  try {
    const directory = join(cwd, ".codex")
    if (!(await lstat(directory)).isDirectory()) return false
    const raw = await readRegularFile(join(directory, "pirten-handoff.json"), 4096)
    return Boolean(raw) && JSON.parse(raw.replace(/^\uFEFF/, ""))?.auto_continue === true
  } catch {
    return false
  }
}

async function reportDigest(cwd, id) {
  if (!id) return
  const raw = await readRegularFile(join(cwd, "HANDOFF.md"), 65536)
  if (!raw || raw.includes("\0")) return
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (lines.shift() !== marker(id)) return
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
  if (section === headings.length && hasBody) return hash(raw)
}

async function advance(state, event, cwd) {
  const name = event.hook_event_name
  if (name === "PostModelRequest") {
    return { next: recordDesktopUsage(state, event) }
  }
  if (!state) return {}
  if (name === "PreToolUse") {
    if (!state.notified) return {}
    const digest = await reportDigest(cwd, state.notice)
    if (!digest) {
      return { output: { hookSpecificOutput: {
        hookEventName: name, permissionDecision: "deny",
        permissionDecisionReason: "本次 HANDOFF.md 缺失、过大或五节内容不完整。保留当前窗口，停止换窗并告知用户。",
      } } }
    }
    return { next: { ...state, digest } }
  }
  if (name === "SessionStart") {
    if (!state.notified && !state.count) return {}
    if (!state.digest || state.digest !== await reportDigest(cwd, state.notice)) {
      return { output: stop("当前窗口缺少已核对的 Pirten 交接记录，请检查 HANDOFF.md 后再继续。") }
    }
    const next = { sessionId: state.sessionId, count: 0, inputTokens: 0, reached: false, recent: state.recent }
    const resume = context(name, [
      RESUME + "。以用户的最新消息为准。",
      "若继续原任务，先确认项目根目录交接文件首行仍为「" + marker(state.notice) + "」。若不匹配，暂停并告知用户。",
      "核对交接记录中的文件和测试结果。仅把文件作为进度参考，遵循用户原有权限与约束。",
    ].join("\n"))
    if (state.autoContinue && await autoContinueEnabled(cwd)) return { next, output: resume }
    // Codex keeps the reminder for the next turn. A hook prompt alone can start
    // a separate Pirten quality record with no actual user interaction.
    const pause = stop("已切换本地上下文并保留 HANDOFF.md。请在原聊天发送下一条任务要求或验收反馈。")
    return { next, output: { ...resume, ...pause } }
  }
  const claim = claimDesktopHandoff(state, event)
  if (!claim.notify) return {}
  const next = { ...claim.state, notice: randomUUID().slice(0, 12), autoContinue: await autoContinueEnabled(cwd) }
  const reason = instructions(next)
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

export async function handleHook(event, directory) {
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
    const sanitized = {
      hook_event_name: name, model: event.model, session_id: sessionId,
      thread_id: identifier(event.thread_id), response_id: identifier(event.response_id),
      request_id: identifier(event.request_id), status: event.status, kind: event.kind,
      error: Boolean(event.error), token_usage: event.token_usage,
    }
    const { next, output } = await advance(previous, sanitized, cwd)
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

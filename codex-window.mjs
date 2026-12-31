import { createHash } from "node:crypto"
import { mkdir, open, readdir, stat, unlink, utimes } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { withAccountLock } from "./account-lock.mjs"
import { readConfigObject, saveConfig } from "./config-file.mjs"
import { accountLabel, dailyMessage, dailyNotices, isDailyReply } from "./pirten-errors.mjs"

const DAY = 86_400_000
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
let nextSweep = 0

export function codexWindow(headers, data, slot, auth) {
  const window = headers.get("x-codex-window-id")?.trim() || ""
  const caller = headers.get("x-magpie-caller-agent")
  if (!window && !headers.has("x-codex-turn-metadata") && caller !== "codex") return
  const session = headers.get("session-id") || headers.get("session_id") ||
    headers.get("x-magpie-session") || headers.get("thread-id") || data.prompt_cache_key
  if ((!session && !window) || !data.model) return
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  if (!isAbsolute(root)) throw new Error("请为 XDG_CONFIG_HOME 指定绝对路径")
  const directory = join(root, "magpie", "pirten-windows")
  const subagent = headers.get("x-magpie-subagent")
  const key = digest([session, subagent, window, data.model])
  // A slot can be reused after sign-out. Web accounts can renew their keys.
  const account = digest([slot, auth.metadata?.pirtenOwner || auth.key || auth.access])
  const hasHistory = Array.isArray(data.input) && data.input.some(item =>
    item?.type === "reasoning" && typeof item.encrypted_content === "string" &&
    item.encrypted_content.startsWith("pirten_ref:"))
  const scope = typeof session === "string" && session && typeof data.model === "string"
    ? { session, subagent, model: data.model.replace(/^pirten\//, "") }
    : undefined
  return { directory, file: join(directory, key + ".json"), account, label: accountLabel(auth), scope, hasHistory }
}

function replyAccount(row, { session, subagent, model }) {
  if (row?.provider !== "pirten" || row.agent !== "codex" || row.kind || row.rejected) return
  if ((row.native_session || row.session) !== session || (row.subagent || null) !== subagent) return
  if (row.model !== model || (row.req && row.req !== "pirten/" + model && row.req !== model)) return
  if (row.ep && row.ep !== "/v1/responses") return
  if (row.status !== 200 || (row.upstream_status && row.upstream_status !== 200)) return
  if (row.err || row.err_type || (row.stop && row.stop !== "completed")) return
  if (typeof row.providerAccount === "string") return row.providerAccount.trim().toLowerCase()
}

// Magpie appends rows when calls finish. Scan from the end and keep just
// the unfinished row across blocks, even when an account ID spans blocks.
async function lastReply(path, history, signal) {
  const file = await open(path, "r")
  try {
    let end = (await file.stat()).size
    const block = Buffer.alloc(64 * 1024)
    let fragments = []
    const needle = JSON.stringify(history.session)
    while (end > 0) {
      signal?.throwIfAborted()
      const length = Math.min(end, block.length)
      end -= length
      const { bytesRead } = await file.read(block, 0, length, end)
      if (bytesRead !== length) return
      const chunk = block.subarray(0, length)
      const first = end === 0 ? 0 : chunk.indexOf(10) + 1
      if (!first && end > 0) {
        fragments.push(Buffer.from(chunk))
        continue
      }
      const lines = Buffer.concat([chunk.subarray(first), ...fragments.reverse()]).toString("utf8").split("\n")
      fragments = [Buffer.from(chunk.subarray(0, first))]
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes(needle)) continue
        let row
        try { row = JSON.parse(lines[i]) } catch { continue }
        const account = replyAccount(row, history)
        if (account) return account
      }
    }
  } finally {
    await file.close()
  }
}

async function previousAccount(directory, history, signal) {
  const { session, model, subagent } = history
  const recent = await lastReply(join(directory, "..", "usage.jsonl"), history, signal).catch(() => undefined)
  signal?.throwIfAborted()
  if (recent) return recent
  // Codex child threads can share their parent's Magpie affinity entry.
  if (subagent || session.includes("|") || model.includes("|")) return
  const stored = await readConfigObject(join(directory, "..", "affinity.json")).catch(() => undefined)
  const entry = stored?.config["pirten/" + model + "|" + session]
  if (entry?.model && entry.model !== model) return
  if (typeof entry?.who === "string" && entry.who.startsWith("pirten@")) {
    return entry.who.slice("pirten@".length).trim().toLowerCase()
  }
}

async function sweep(directory) {
  if (Date.now() < nextSweep) return
  nextSweep = Date.now() + DAY
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const file = join(directory, name)
    const info = await stat(file).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > 30 * DAY) {
      await withAccountLock(file + ".lock", undefined, async () => {
        if (Date.now() - (await stat(file)).mtimeMs > 30 * DAY) await unlink(file)
      }).catch(() => {})
    }
  }
}

// A fallback candidate may be the last reply the gateway shows. Remember
// only a recent status for this window and owner, never the response body.
const recentErrors = new Map()

function rememberError(key, response) {
  recentErrors.delete(key)
  const status = response.status
  let reason
  if (status === 401) reason = "账号认证失败，请检查登录状态。"
  else if (status === 403) reason = "账号访问被拒绝，请检查线路权限。"
  else if (status === 429 && !isDailyReply(response)) reason = "请求受限，请稍后重试。"
  else if (status >= 500) reason = "上游服务异常，请稍后重试。"
  if (!reason) return
  const entry = { message: "本窗口绑定的 Pirten 账号刚刚收到 HTTP " + status + "，" + reason }
  recentErrors.set(key, entry)
  setTimeout(() => {
    if (recentErrors.get(key) === entry) recentErrors.delete(key)
  }, 15000).unref()
}

async function unavailable(window, signal, binding, historyOwner) {
  // Magpie has already selected a candidate. Decline locally so the gateway
  // can try the bound account without resting or signing out this one.
  const notices = await dailyNotices(join(window.directory, ".."))
  let until
  if (binding?.owner) {
    for (const [label, time] of notices) {
      if (digest(label) === binding.owner) until = time
    }
  } else if (notices.size) {
    // Bindings created by v0.20.2 only have the account fingerprint.
    const owner = historyOwner ?? (window.scope && await previousAccount(window.directory, window.scope, signal))
    until = notices.get(owner)
  }
  const key = window.file + (historyOwner ? digest(historyOwner) : binding.account)
  const recent = recentErrors.get(key)
  let code = "pirten_window_bound"
  let message = historyOwner
    ? "本次请求带有 Pirten 历史引用。请恢复该会话上次成功应答的账号后重试，或新建独立聊天。"
    : "本窗口只能使用原绑定的 Pirten 账号。请检查该账号的可用状态，或新建独立聊天继续。"
  if (until) {
    code = "pirten_daily_spent"
    message = dailyMessage(until)
  } else if (recent) {
    code = "pirten_bound_error"
    message = recent.message
  }
  return Response.json({ error: { type: "invalid_request_error", code, message } }, {
    status: 422, headers: { "X-Magpie-Shape-Refused": "1" },
  })
}

async function sendBound(window, signal, send, historyOwner) {
  let response = await send(true)
  const seconds = Number(response.headers.get("retry-after"))
  if (response.status === 429 && !isDailyReply(response) && seconds > 0 && seconds <= 3) {
    await response.body?.cancel().catch(() => {})
    await delay(seconds * 1000, undefined, { signal })
    response = await send(true)
  }
  const key = window.file + (historyOwner ? digest(historyOwner) : window.account)
  rememberError(key, response)
  return response
}

// A Responses stream can return HTTP 200 and fail before any output. Read
// only the opening events on a copy. Keep the original bytes for Magpie.
async function answered(response) {
  if (!response.ok || !response.body) return false
  const type = response.headers.get("content-type") || ""
  const stream = /^text\/event-stream/i.test(type)
  if (!stream && !/application\/json/i.test(type)) return true
  const reader = response.clone().body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let size = 0
  try {
    while (size < 65536) {
      const { done, value } = await reader.read()
      if (done) {
        if (stream) return false
        const data = JSON.parse(text + decoder.decode())
        return !data.error && !["failed", "cancelled", "incomplete"].includes(data.status)
      }
      size += value.byteLength
      text += decoder.decode(value, { stream: true })
      if (!stream) continue
      const lines = text.split(/\r?\n/)
      text = lines.pop()
      for (const line of lines) {
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (!data) continue
        if (data === "[DONE]") return false
        const event = JSON.parse(data)
        if (event.type === "response.created" || event.type === "response.in_progress") continue
        return !event.error && !["error", "response.failed", "response.incomplete"].includes(event.type)
      }
    }
    return true
  } catch {
    return false
  } finally {
    reader.cancel().catch(() => {})
  }
}

export async function sendInWindow(window, signal, send) {
  const { directory, file, account, label, scope, hasHistory } = window
  await mkdir(directory, { recursive: true, mode: 0o700 })
  sweep(directory).catch(() => {})
  // Serialize first attempts even across plugin hosts. A failed attempt
  // leaves the window open. Release the lock before sending later calls.
  const first = await withAccountLock(file + ".lock", signal, async () => {
    const { info, config, source } = await readConfigObject(file)
    if (info && Date.now() - info.mtimeMs <= 30 * DAY) {
      if (config.account !== account) return unavailable(window, signal, config)
      if (Date.now() - info.mtimeMs >= DAY) {
        const now = new Date()
        await utimes(file, now, now)
      }
      return
    }
    // Strict mode may have been enabled while this window was already active.
    // Let Magpie try the original account before sending any vault references.
    const owner = hasHistory && scope && await previousAccount(directory, scope, signal)
    if (owner && owner !== label) {
      return unavailable(window, signal, undefined, owner)
    }
    const response = owner ? await sendBound(window, signal, send, owner) : await send()
    if (await answered(response)) {
      try {
        const binding = { account, owner: label && digest(label) }
        const saved = await saveConfig(file, info, source, JSON.stringify(binding))
        if (!saved) throw new Error("无法保存 Pirten 窗口绑定")
      } catch (error) {
        response.body?.cancel().catch(() => {})
        throw error
      }
    }
    return response
  })
  return first ?? sendBound(window, signal, send)
}

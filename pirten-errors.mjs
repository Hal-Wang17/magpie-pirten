import { join } from "node:path"
import { readConfigObject } from "./config-file.mjs"
import { redactErrorText } from "./redaction.mjs"

const DAY = 86_400_000
const BEIJING = 8 * 3_600_000
const daily = /(?:今日|今天|每日|当日)的?(?:免费)?(?:额度|配额)(?:已经?)?(?:用完|用尽|耗尽)/
const sessionFull = /(?:当前|本|单)会话\s*(?:累计(?:调用)?)?(?:已达(?:到)?)?\s*([1-9]\d{0,4})\s*(轮|次)(?:调用)?(?:的)?上限/
const unsafeMessage = /^[ \t]*(?:<|data:|event:)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/im
const dailyReplies = new WeakSet()
const boundMessages = new WeakMap()
const ERROR_BODY_LIMIT = 64 * 1024

export function isDailyReply(response) {
  return dailyReplies.has(response)
}

export function boundMessage(response) {
  return boundMessages.get(response)
}

export function accountLabel(auth) {
  const id = auth?.accountId?.trim()
  if (id) return id.toLowerCase()
  if (auth?.type === "api" && auth.key?.length >= 12) return "api key …" + auth.key.slice(-4).toLowerCase()
}

// This is the gateway's per-account notice, including rests that began
// before this plugin was installed. It is cleared on early recovery.
export async function dailyNotices(directory) {
  const file = join(directory, "limit-notices.json")
  const saved = await readConfigObject(file).catch(() => undefined)
  const notices = new Map()
  for (const [key, item] of Object.entries(saved?.config ?? {})) {
    if (!key.startsWith("pirten@") || item?.status !== 429 || !daily.test(item.error)) continue
    if (item.why !== "quota" && item.why !== "rate") continue
    if (item.agent && item.agent !== "plugin:pirten") continue
    const until = Date.parse(item.until)
    if (until > Date.now()) notices.set(key.slice("pirten@".length).toLowerCase(), until)
  }
  return notices
}

function recoveryTime(until) {
  const time = new Date(until + BEIJING).toISOString().slice(0, 16).replace("T", " ")
  return time + "（北京时间）"
}

export function dailyMessage(until) {
  // Magpie can replace a final quota error with a previous candidate's
  // refusal. Keep the quota classification on the 429 body, not this text.
  const when = until ? "预计 " + recoveryTime(until) + "恢复。" : "请查看账号的恢复时间。"
  return "本窗口绑定的 Pirten 账号今日免费配额已用完。" + when
}

// Inspect one bounded copy before the queue starts watching the original body.
async function readError(response, signal) {
  const type = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase()
  const json = type === "application/json" || type.endsWith("+json")
  if (type && !json && type !== "text/plain") return
  if (signal?.aborted || Number(response.headers.get("content-length")) > ERROR_BODY_LIMIT) return
  const reader = response.clone().body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let text = ""
  let size = 0
  let stopped = false
  const stop = () => {
    stopped = true
    // Cancelling a tee can wait for the other branch to be consumed.
    reader.cancel().catch(() => {})
  }
  const timer = setTimeout(stop, 1000)
  signal?.addEventListener("abort", stop, { once: true })
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (stopped) return
      if (done) break
      size += value.byteLength
      if (size > ERROR_BODY_LIMIT) return
      text += decoder.decode(value, { stream: true })
    }
    text = (text + decoder.decode()).trim()
    if (!text) return
    // A malformed object must never become a plain-text error message.
    const data = json || /^[\[{"]/.test(text) ? JSON.parse(text) : text
    return typeof data === "string" ? { error: { message: data } } : data
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", stop)
    if (!stopped) stop()
  }
}

function errorDetail(data) {
  // Some APIs return a short code in error alongside a human-readable message.
  for (const field of [data?.error, data, data?.detail]) {
    if (typeof field?.message === "string" && field.message.trim()) return field
  }
  for (const message of [data?.detail, data?.error]) {
    if (typeof message === "string" && message.trim()) return { message }
  }
}

function replaceError(response, data) {
  const { status, statusText } = response
  const headers = new Headers(response.headers)
  headers.set("content-type", "application/json; charset=utf-8")
  headers.delete("content-length")
  headers.delete("content-encoding")
  response.body.cancel().catch(() => {})
  return Response.json(data, { status, statusText, headers })
}

function resetTime(data, detail, headers, now) {
  const future = time => time > now && Number.isFinite(new Date(time + BEIJING).getTime())
  const absolute = value => {
    const number = Number(value)
    if (!Number.isFinite(number)) return Date.parse(value)
    return number >= 1e12 ? number : number * 1000
  }
  for (const item of [detail, data]) {
    const timestamp = absolute(item.resets_at)
    if (future(timestamp)) return timestamp
    const relative = now + Number(item.resets_in_seconds) * 1000
    if (future(relative)) return relative
  }
  const after = headers.get("retry-after")
  const retry = Number.isFinite(Number(after)) ? now + Number(after) * 1000 : Date.parse(after)
  if (future(retry)) return retry
  const retryMs = now + Number(headers.get("retry-after-ms"))
  if (future(retryMs)) return retryMs
  for (const [name, value] of headers) {
    if (!value || !name.includes("ratelimit") || !name.includes("reset")) continue
    const time = /^\d{1,9}(?:\.\d+)?s?$/.test(value) ? now + parseFloat(value) * 1000 : absolute(value)
    if (future(time)) return time
  }
}

function dailyResponse(response, data, detail, bound, now) {
  const reset = resetTime(data, detail, response.headers, now)
  if (reset !== undefined && !bound) return response
  const midnight = (Math.floor((now + BEIJING) / DAY) + 1) * DAY - BEIJING
  const until = reset ?? midnight
  if (bound) {
    detail.message = dailyMessage(until)
    detail.code = "pirten_daily_spent"
  }
  // Magpie caps Retry-After at one hour but honors an absolute resets_at.
  detail.resets_at = until / 1000
  if (detail !== data) data.error = detail
  const result = replaceError(response, data)
  dailyReplies.add(result)
  if (reset === undefined) result.headers.set("retry-after", new Date(midnight).toUTCString())
  return result
}

export async function pirtenResponse(response, bound, routeKey, signal) {
  const status = response?.status
  if (!response?.body || status < 400 || (!bound && status !== 400 && status !== 422 && status !== 429)) return response
  const now = Date.now()
  const data = await readError(response, signal).catch(() => undefined)
  const detail = errorDetail(data)
  if (!detail || unsafeMessage.test(detail.message)) return response
  let message = detail.message
  if (status === 429 && daily.test(message)) return dailyResponse(response, data, detail, bound, now)
  const match = (status === 400 || status === 422) && sessionFull.exec(message)
  if (match) {
    const count = match[2] === "次"
      ? "累计调用 " + match[1] + " 次，跨日不清零，重发也可能计次"
      : "达到 " + match[1] + " 轮，工具调用也可能计入轮次"
    // The gateway treats “上限” in a 400 as an account-wide quota.
    message = "本会话已" + count + "。请新建独立聊天继续，原聊天换窗无法重置计数。"
    response = replaceError(response, { error: { type: "invalid_request_error", code: "pirten_session_full", message } })
  }
  // Keep only the display text for a possible local refusal, never the raw payload.
  if (bound) boundMessages.set(response, redactErrorText(message, routeKey))
  return response
}

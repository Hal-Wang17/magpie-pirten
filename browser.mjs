import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { executable, existingIdentity, profileArgs } from "./chrome-identity.mjs"
import { WebError } from "./routes.mjs"

const site = "https://free.pirten.com"
const paths = {
  owner: "/api/v1/auth/me",
  quality: "/contribute/quality",
  stats: "/api/v1/usage/dashboard/stats",
  groups: "/api/v1/groups/available",
}
const qualityFields = ["pass_rate_pct", "passed", "judged", "concurrency", "concurrency_max"]
const statsFields = ["today_requests", "total_requests", "today_actual_cost", "total_actual_cost",
  "today_tokens", "total_tokens", "average_duration_ms"]
const expired = "官网未确认登录，请重新登录并等待仪表盘加载完成"
const unavailable = "无法读取控制台，请检查网络或稍后重新登录"

export class RetryableReadError extends WebError {}

function selectedData(name, body) {
  if (name === "owner") {
    const id = body?.data?.id
    if (!Number.isSafeInteger(id) && !(typeof id === "string" && id.trim())) return
    return createHash("sha256").update("pirten:" + id).digest("hex")
  }
  if (name === "groups") {
    const items = Array.isArray(body?.data) ? body.data : body?.data?.items
    if (!Array.isArray(items)) return
    return items.filter(item => item && typeof item === "object").map(({ id, name, status, rate_multiplier }) =>
      ({ id, name, status, rate_multiplier }))
  }
  const fields = name === "quality" ? qualityFields : statsFields
  const source = name === "quality" ? body?.summary : body?.data
  const result = {}
  for (const field of fields) {
    const value = source?.[field]
    if (Number.isFinite(value) && value >= 0) result[field] = value
  }
  if (Object.keys(result).length) return result
}

// Chrome speaks its pipe protocol on two inherited handles. The pipe is private
// to this child. Only the statistics phase, after interactive sign-in, uses it.
function startReader(directory, signal) {
  const child = spawn(executable(), [...profileArgs(directory), "--headless", "--remote-debugging-pipe", "about:blank"], {
    windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  })
  const input = child.stdio[3]
  const output = child.stdio[4]
  const pending = new Map()
  const ended = new AbortController()
  const closed = Promise.withResolvers()
  const decoder = new StringDecoder("utf8")
  let nextId = 0
  let buffered = ""
  let observe

  function send(method, params = {}, sessionId) {
    if (ended.signal.aborted) return Promise.reject(ended.signal.reason)
    const id = ++nextId
    const task = Promise.withResolvers()
    pending.set(id, task)
    input.write(JSON.stringify({ id, method, params, sessionId }) + "\0", error => { if (error) failed() })
    return task.promise
  }

  function failed() {
    if (ended.signal.aborted) return
    const failure = new WebError("Chrome 统计进程已退出，请关闭占用该身份的窗口后重试")
    ended.abort(failure)
    for (const task of pending.values()) task.reject(failure)
    pending.clear()
  }
  function exit() {
    failed()
    closed.resolve()
  }
  child.once("error", exit)
  child.once("exit", exit)
  input.on("error", failed)
  output.on("error", failed)
  output.on("data", chunk => {
    buffered += decoder.write(chunk)
    if (buffered.length > 4 * 1024 * 1024) return failed()
    let end
    while ((end = buffered.indexOf("\0")) !== -1) {
      const data = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      let packet
      try { packet = JSON.parse(data) } catch { return failed() }
      if (packet.method === "Fetch.requestPaused") {
        observe?.(packet.sessionId, packet.params)
      } else if (pending.has(packet.id)) {
        const task = pending.get(packet.id)
        pending.delete(packet.id)
        if (packet.error) task.reject(new WebError(unavailable))
        else task.resolve(packet.result)
      }
    }
  })
  const abort = () => {
    child.kill()
    failed()
  }
  signal.addEventListener("abort", abort, { once: true })
  if (signal.aborted) abort()

  return {
    send, stopped: ended.signal,
    listen(handler) { observe = handler },
    async close() {
      signal.removeEventListener("abort", abort)
      const force = setTimeout(abort, 2_000)
      if (ended.signal.aborted) abort()
      else send("Browser.close").catch(() => {})
      await closed.promise
      clearTimeout(force)
      input.destroy()
      output.destroy()
    },
  }
}

// The website issues and renews its own authorized requests. Restrict response
// access to these exact GET paths. Login, refresh and API key lists are excluded.
async function readPage(reader, origin, path, fields, timeoutMs) {
  const { send, stopped } = reader
  const { targetId } = await send("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true })
  const command = (method, params) => send(method, params, sessionId)
  const done = Promise.withResolvers()
  const values = {}
  const finish = () => done.resolve()
  let status
  const timer = setTimeout(finish, timeoutMs)
  stopped.addEventListener("abort", finish, { once: true })
  reader.listen(async (session, event) => {
    const { requestId, responseStatusCode } = event
    try {
      if (session !== sessionId || event.request.method !== "GET") return
      const url = new URL(event.request.url)
      const field = fields.find(key => url.origin === origin && url.pathname === paths[key])
      if (!field) return
      if (responseStatusCode !== 200) {
        // A 401 can precede a successful refresh and retry on the same page.
        if (field === "owner" || !status) status = responseStatusCode
        return
      }
      const response = await command("Fetch.getResponseBody", { requestId })
      const json = response.base64Encoded ? Buffer.from(response.body, "base64").toString("utf8") : response.body
      const value = selectedData(field, JSON.parse(json))
      if (value !== undefined) values[field] = value
    } catch {
      // Keep waiting for an official retry or another successful statistic.
    } finally {
      await send("Fetch.continueRequest", { requestId }, session).catch(() => {})
      if (fields.every(key => values[key] !== undefined)) finish()
    }
  })
  try {
    const patterns = fields.map(key => ({ urlPattern: origin + paths[key] + "*", requestStage: "Response" }))
    await command("Fetch.enable", { patterns })
    const navigation = await command("Page.navigate", { url: origin + path })
    if (navigation.errorText) throw new RetryableReadError(unavailable)
    await done.promise
    stopped.throwIfAborted()
    // Some versions of the keys page reuse the account already loaded in
    // the website. Only expose groups if this page confirms the same owner.
    if (path === "/keys" && !values.owner && !status) return {}
    if (!values.owner) {
      if (status === 401) throw new RetryableReadError("HTTP 401，" + expired)
      if (status === 403) throw new RetryableReadError("HTTP 403，官网要求重新验证访问权限，请在 Chrome 中重新登录")
      if (status === 429) throw new RetryableReadError("HTTP 429，访问频率过高，请稍后重试")
      throw new RetryableReadError("未能核对官网账号，请确认仪表盘和使用记录可以打开")
    }
    return values
  } finally {
    clearTimeout(timer)
    stopped.removeEventListener("abort", finish)
    await send("Target.closeTarget", { targetId }).catch(() => {})
    reader.listen(undefined)
  }
}

export async function readDashboard({ profile, owner, signal, groups = false }, {
  origin = site, start = startReader, timeoutMs = 12_000,
} = {}) {
  signal?.throwIfAborted()
  const directory = await existingIdentity(profile)
  const deadline = AbortSignal.timeout(timeoutMs * (groups ? 2 : 1) + 8_000)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
  stop.throwIfAborted()
  const reader = start(directory, stop)
  try {
    const result = await readPage(reader, origin, "/dashboard", ["owner", "quality", "stats"], timeoutMs)
    if (owner && owner !== result.owner) throw new WebError("控制台账号不一致，请使用原账号重新登录")
    if (!result.quality && !result.stats) throw new RetryableReadError("控制台暂时未返回统计，请稍后刷新")
    if (groups) {
      const catalog = await readPage(reader, origin, "/keys", ["owner", "groups"], timeoutMs)
      if (catalog.owner && catalog.owner !== result.owner) throw new WebError("分组页与控制台账号不一致，请重新登录")
      if (catalog.owner) result.groups = catalog.groups
    }
    return result
  } catch (error) {
    signal?.throwIfAborted()
    if (deadline.aborted) throw new RetryableReadError("Chrome 读取控制台超时，请检查网络并重试")
    if (error instanceof WebError) throw error
    throw new WebError(unavailable)
  } finally {
    await reader.close()
  }
}

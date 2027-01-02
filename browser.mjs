import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { setTimeout as delay } from "node:timers/promises"
import { executable, existingIdentity, profileArgs, withIdentityRead } from "./chrome-identity.mjs"
import { openChromeSession } from "./chrome-session.mjs"
import { publicModels, qualityTier, tierMetrics } from "./models.mjs"
import { WebError } from "./routes.mjs"

const site = "https://free.pirten.com"
const paths = {
  owner: "/api/v1/auth/me",
  quality: "/contribute/quality",
  stats: "/api/v1/usage/dashboard/stats",
  groups: "/api/v1/groups/available",
  keys: "/api/v1/keys",
}
const qualityFields = ["pass_rate_pct", "passed", "judged", "in_progress", "concurrency", "concurrency_max"]
const statsFields = ["today_requests", "total_requests", "today_actual_cost", "total_actual_cost",
  "today_tokens", "total_tokens", "average_duration_ms"]
const expired = "官网未确认登录，请重新登录并等待仪表盘加载完成"
const unavailable = "无法读取控制台，请检查网络或稍后重新登录"
const signedOut = "读取页面暂未取得 Pirten 登录状态，请保留登录窗口并等待官网完成账号核验"
// A static same-origin resource gives the reader access to localStorage without
// loading the dashboard application or presenting a challenge page to an
// automated browser.
const consolePage = "/favicon.ico"

export class RetryableReadError extends WebError {
  constructor(message, retryAfterMs = 0) {
    super(message)
    this.retryAfterMs = Number.isFinite(retryAfterMs) ? Math.min(2_147_483_647, Math.max(0, retryAfterMs)) : 0
  }
}

export class SignInPendingError extends RetryableReadError {}

function readFailure(message, retryAfterMs, ...statuses) {
  if (statuses.includes(429)) return new RetryableReadError("HTTP 429，访问频率过高，请稍后重试", retryAfterMs)
  if (statuses.every(status => status >= 400 && status < 500 && status !== 408)) {
    if (statuses.includes(403)) return new WebError("HTTP 403，官网要求重新验证访问权限，请在 Chrome 中重新登录")
    return new WebError(message)
  }
  return new RetryableReadError(message, retryAfterMs)
}

function authFailure(auth) {
  if (!auth || typeof auth !== "object") return "HTTP 401，" + expired
  const reasons = {
    missing: "未保存刷新令牌，无法续期登录",
    rejected: "刷新登录请求被官网拒绝",
    invalid: "刷新接口未返回有效登录令牌",
    application: "刷新接口报告登录续期失败",
    network: "刷新登录请求发生网络错误",
    accepted: "登录刷新已完成，使用新令牌核验账号仍被拒绝",
  }
  let detail = reasons[auth.refreshResult] ?? "登录凭据未通过官网核验"
  const serverReasons = {
    REFRESH_TOKEN_INVALID: "刷新令牌无效或已被轮换",
    REFRESH_TOKEN_EXPIRED: "刷新令牌已过期",
    REFRESH_TOKEN_REUSED: "刷新令牌已被使用",
    SESSION_BINDING_MISMATCH: "官网登录环境发生变化，服务端已撤销此登录",
    TOKEN_REVOKED: "官网已撤销此登录",
    USER_NOT_ACTIVE: "官网账号当前不可用",
  }
  if (serverReasons[auth.refreshCode]) detail += "，" + serverReasons[auth.refreshCode]
  if (Number.isInteger(auth.refreshStatus) && auth.refreshStatus >= 100 && auth.refreshStatus <= 599) {
    detail += "（刷新接口 HTTP " + auth.refreshStatus + "）"
  }
  const access = auth.accessPresent === true ? "存在" : "缺失"
  const refresh = auth.refreshPresent === true ? "存在" : "缺失"
  return "HTTP 401，账号核验未通过。" + detail + "。访问令牌" + access + "，刷新令牌" + refresh + "。"
}

function qualitySummary(body) {
  return body?.summary ?? body?.data?.summary ?? body?.data
}

function selectedData(name, body) {
  if (name === "owner") {
    const source = body?.data?.user ?? body?.data ?? body?.user ?? body
    const id = source?.id ?? source?.user_id
    if (!Number.isSafeInteger(id) && !(typeof id === "string" && id.trim())) return
    return createHash("sha256").update("pirten:" + id).digest("hex")
  }
  if (name === "groups") {
    const items = Array.isArray(body?.data) ? body.data : body?.data?.items ?? body?.data?.groups ?? body?.groups
    if (!Array.isArray(items)) return
    return items.filter(item => item && typeof item === "object").map(({ id, name, status, rate_multiplier, platform, supported_clients }) =>
      ({ id, name, status, rate_multiplier, ...(platform ? { platform } : {}), ...(Array.isArray(supported_clients) ? { supported_clients } : {}) }))
  }
  const fields = name === "quality" ? qualityFields : statsFields
  const source = name === "quality" ? qualitySummary(body) : (body?.data?.stats ?? body?.data ?? body?.stats)
  const result = {}
  if (name === "quality") {
    const tier = qualityTier(source)
    if (tier) result.tier = tier
  }
  for (const field of fields) {
    const value = source?.[field]
    if (Number.isFinite(value) && value >= 0) result[field] = value
  }
  if (Object.keys(result).length) return result
}

export function selectedKeyItems(items) {
  if (!Array.isArray(items)) return
  const result = []
  const seen = new Set()
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    if (typeof item.key !== "string" || !/^[!-~]{1,512}$/.test(item.key) || /[*]|\.\.\./.test(item.key)) continue
    const id = item.id ?? item.key
    const identity = String(id)
    if (seen.has(identity)) continue
    seen.add(identity)
    const group = item.group && typeof item.group === "object"
      ? (({ id, name, status, rate_multiplier, platform, supported_clients }) => ({
        id, name, status, rate_multiplier, ...(platform ? { platform } : {}), ...(Array.isArray(supported_clients) ? { supported_clients } : {}),
      }))(item.group)
      : undefined
    result.push({
      id, key: item.key, name: item.name, group_id: item.group_id, group,
      group_name: item.group_name, group_status: item.group_status, status: item.status, expires_at: item.expires_at,
      quota: item.quota, quota_used: item.quota_used, rate_multiplier: item.rate_multiplier,
    })
  }
  return result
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

export function bundleExpression(origin, { keys = true, refresh = true } = {}) {
  const config = JSON.stringify({ origin, paths: { owner: paths.owner, quality: paths.quality, stats: paths.stats, groups: paths.groups, keys: paths.keys }, pageSize: 100, keys, refresh })
  return `(async () => {
    const config = ${config};
    const storage = window.localStorage;
    const currentToken = () => storage.getItem("auth_token") || "";
    if (!currentToken() && !storage.getItem("refresh_token")) return { loginState: "missing" };
    const auth = {
      accessPresent: Boolean(currentToken()),
      refreshPresent: Boolean(storage.getItem("refresh_token")),
      refreshResult: "not-attempted",
    };
    const errorCode = body => {
      const code = body?.code ?? body?.error?.code;
      return ["REFRESH_TOKEN_INVALID", "REFRESH_TOKEN_EXPIRED", "REFRESH_TOKEN_REUSED", "SESSION_BINDING_MISMATCH", "TOKEN_REVOKED", "USER_NOT_ACTIVE"].includes(code) ? code : undefined;
    };
    let refreshPromise = null;
    async function refreshAccess(failedToken) {
      const current = currentToken();
      if (current && current !== failedToken) return current;
      if (!refreshPromise) {
        refreshPromise = (async () => {
          const refresh = storage.getItem("refresh_token") || "";
          if (!refresh) { auth.refreshResult = "missing"; return ""; }
          try {
            const refreshed = await fetch(new URL("/api/v1/auth/refresh", config.origin), {
              method: "POST", credentials: "same-origin", redirect: "error",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify({ refresh_token: refresh }),
            });
            auth.refreshStatus = refreshed.status;
            let raw;
            try { raw = await refreshed.json(); }
            catch { auth.refreshResult = refreshed.ok ? "invalid" : "rejected"; return ""; }
            const code = errorCode(raw);
            if (code) auth.refreshCode = code;
            if (!refreshed.ok) { auth.refreshResult = "rejected"; return ""; }
            if (raw && typeof raw === "object" && "code" in raw && raw.code !== 0) {
              auth.refreshResult = "application";
              return "";
            }
            const data = raw && typeof raw === "object" ? (raw.data ?? raw) : {};
            const access = data.access_token || data.token || data.accessToken;
            if (typeof access !== "string" || !access) { auth.refreshResult = "invalid"; return ""; }
            storage.setItem("auth_token", access);
            if (typeof data.refresh_token === "string" && data.refresh_token) storage.setItem("refresh_token", data.refresh_token);
            const expires = Number(data.expires_in);
            if (Number.isFinite(expires)) storage.setItem("token_expires_at", String(Date.now() + expires * 1000));
            try { window.dispatchEvent(new CustomEvent("pirtencore-auth-token-refresh", { detail: data })); } catch {}
            auth.refreshResult = "accepted";
            return access;
          } catch { auth.refreshResult = "network"; }
          return "";
        })().finally(() => { refreshPromise = null; });
      }
      return refreshPromise;
    }
    let retryAfterMs = 0;
    async function request(path, params, optional = false) {
      const url = new URL(path, config.origin);
      if (params) for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
      let bearer = currentToken();
      const send = () => fetch(url.href, {
        credentials: "same-origin", redirect: "error",
        signal: optional ? AbortSignal.timeout(3000) : undefined,
        headers: Object.assign({ accept: "application/json" }, bearer ? { authorization: "Bearer " + bearer } : {}),
      });
      let response = await send();
      if (optional && !response.ok) {
        await response.body?.cancel();
        return { status: response.status };
      }
      if (response.status === 401) {
        const failedToken = bearer;
        // Another website tab may be rotating the one-time refresh token.
        // Prefer its committed token before spending the refresh token here.
        for (let i = 0; i < 12; i++) {
          await new Promise(resolve => setTimeout(resolve, 80));
          const current = currentToken();
          if (current && current !== failedToken) {
            bearer = current;
            response = await send();
            break;
          }
        }
        if (response.status === 401 && config.refresh) {
          const access = await refreshAccess(bearer);
          if (access) {
            bearer = access;
            response = await send();
          }
        }
      }
      if (response.status === 429 || response.status === 503) {
        const hint = response.headers?.get("Retry-After")?.trim();
        if (hint) {
          const ms = /^[0-9]+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
          if (Number.isFinite(ms)) retryAfterMs = Math.max(retryAfterMs, ms);
        }
      }
      let body = null;
      try { body = await response.json(); } catch {}
      return { status: response.status, body };
    }
    const me = await request(config.paths.owner);
    if (me.status !== 200) return { ownerStatus: me.status, auth, retryAfterMs };
    const summaryOf = ${qualitySummary};
    const hourlyMetrics = ${tierMetrics};
    async function accountQuality() {
      const result = await request(config.paths.quality);
      const summary = summaryOf(result.body);
      if (result.status !== 200 || !summary || summary.tier != null) return result;
      const info = summary.quality_tier;
      if (typeof info === "string" || info?.tier != null || info?.active === false) return result;
      // Fall back to the compact view used by the website's model status page.
      try {
        const view = await request(config.paths.quality, { view: "tier" }, true);
        if (view.status === 200) summary.tier = view.body?.tier;
      } catch {}
      return result;
    }
    // Public feed: keep account authorization out of this request.
    async function modelStatus() {
      try {
        const response = await fetch(new URL("/contribute/model-status", config.origin), {
          credentials: "omit", redirect: "error", signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) return;
        const body = await response.json();
        if (!Array.isArray(body?.models)) return;
        return body.models.filter(Boolean).map(model => {
          const { name, status, ttft_ms, speed } = model;
          return { name, status, ttft_ms, speed, tiers: hourlyMetrics(model, body.updated_at) };
        });
      } catch {}
    }
    const [quality, stats, groups, modelMetrics] = await Promise.all([
      accountQuality(),
      request(config.paths.stats, { tz: -new Date().getTimezoneOffset() / 60 }),
      request(config.paths.groups),
      modelStatus(),
    ]);
    const items = [];
    const seen = new Set();
    let keysStatus = 200;
    let total = 0;
    let pages = 1;
    for (let page = 1; config.keys && page <= 100; page++) {
      const r = await request(config.paths.keys, { page, page_size: config.pageSize });
      if (r.status !== 200) { keysStatus = r.status; break; }
      const data = r.body?.data ?? r.body;
      const list = Array.isArray(data) ? data : data?.items ?? r.body?.items;
      if (!Array.isArray(list)) { keysStatus = 500; break; }
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const id = String(item.id ?? item.key ?? "");
        if (seen.has(id)) continue;
        seen.add(id);
        items.push(item);
      }
      const count = Number(data?.total ?? data?.total_count ?? data?.pagination?.total ?? 0);
      if (Number.isFinite(count) && count > 0) total = count;
      const reported = Number(data?.pages ?? data?.total_pages ?? data?.pagination?.pages ?? 0);
      if (Number.isFinite(reported) && reported > 0) pages = reported;
      else if (total) pages = Math.ceil(total / config.pageSize);
      if (!list.length || (total && items.length >= total) || page >= pages) break;
    }
    return {
      owner: me.body,
      quality: quality.body, qualityStatus: quality.status,
      stats: stats.body, statsStatus: stats.status,
      groups: groups.body, groupsStatus: groups.status,
      modelMetrics,
      keys: items, keysStatus, keysTotal: total, retryAfterMs,
    };
  })()`
}

async function waitForOrigin(command, origin, deadline, stopped, control, ready = false) {
  while (!stopped.aborted && !control?.aborted) {
    if (Date.now() >= deadline) break
    try {
      const current = await command("Runtime.evaluate", {
        expression: "({ origin: location.origin, ready: document.readyState })", returnByValue: true,
      })
      const value = current?.result?.value
      if (value?.origin === origin && (!ready || value.ready !== "loading")) return
    } catch {}
    await delay(80)
  }
  if (control?.aborted) throw new RetryableReadError("Chrome 读取控制台超时，请检查网络并重试")
  stopped.throwIfAborted()
  throw new RetryableReadError("Chrome 读取控制台超时，请检查网络并重试")
}

async function accountPage(reader, origin, signal) {
  const readyBy = Date.now() + 3_000
  do {
    signal.throwIfAborted()
    const { targetInfos } = await reader.send("Target.getTargets")
    const page = targetInfos?.find(target => {
      if (target.type !== "page") return false
      if (!reader.live) return target.url === "about:blank"
      try { return new URL(target.url).origin === origin } catch { return false }
    })
    if (page) return page.targetId
    if (reader.live) throw new SignInPendingError(signedOut)
    await delay(100, undefined, { signal })
  } while (Date.now() < readyBy)
  throw new RetryableReadError("Chrome 后台统计页面未就绪，请稍后刷新")
}

// Interactive sign-in reads the existing website page and lets the website
// rotate its token. Background refresh uses a static same-origin page and may
// renew once on 401. Login tokens stay in the page. Responses are filtered into
// account statistics and the selected API keys before saving account results.
export async function readAccountBundle({
  profile, owner, signal, reader, origin = site, timeoutMs = 30_000, keys = true,
} = {}) {
  signal?.throwIfAborted()
  const deadlineAt = Date.now() + timeoutMs
  const deadline = AbortSignal.timeout(timeoutMs)
  const control = signal ? AbortSignal.any([signal, deadline]) : deadline
  if (!reader) {
    const directory = await existingIdentity(profile)
    return withIdentityRead(directory, control, async () => {
      const session = await openChromeSession("about:blank", { directory, signal: control, background: true })
      try {
        return await readAccountBundle({ profile, owner, signal: control, reader: session.reader, origin, keys,
          timeoutMs: Math.max(1, deadlineAt - Date.now()) })
      } finally {
        await session.shutdown()
      }
    })
  }
  const pipe = reader
  let sessionId
  try {
    const targetId = await accountPage(pipe, origin, control)
    const attached = await pipe.send("Target.attachToTarget", { targetId, flatten: true })
    sessionId = attached.sessionId
    const command = (method, params) => pipe.send(method, params, sessionId)
    if (!pipe.live) {
      const navigation = await command("Page.navigate", { url: origin + consolePage })
      if (navigation.errorText) throw new RetryableReadError(unavailable)
    }
    await waitForOrigin(command, origin, deadlineAt, pipe.stopped, control, true)
    if (!pipe.live && pipe.accountAgent) {
      // Keep the session's HTTP client identifier on the account API requests.
      await command("Network.enable")
      await command("Network.setExtraHTTPHeaders", { headers: { "User-Agent": pipe.accountAgent } })
    }
    const evaluated = await command("Runtime.evaluate", {
      expression: bundleExpression(origin, { keys, refresh: !pipe.live }), awaitPromise: true, returnByValue: true, timeout: Math.max(1, deadlineAt - Date.now()),
    })
    if (evaluated.exceptionDetails) throw new RetryableReadError("未能读取 Pirten 控制台，请确认官网页面可以打开后重试")
    const value = evaluated.result?.value
    if (!value || typeof value !== "object") throw new RetryableReadError("未能读取 Pirten 控制台，请确认官网页面可以打开后重试")
    if (value.loginState === "missing") throw new SignInPendingError(signedOut)
    if (value.ownerStatus != null && value.ownerStatus !== 200) {
      if (pipe.live && value.ownerStatus === 401) throw new SignInPendingError("官网账号核验尚未完成，请等待仪表盘加载")
      if (value.ownerStatus === 401) throw new RetryableReadError(authFailure(value.auth))
      throw readFailure("未能核对官网账号，请确认仪表盘和使用记录可以打开", value.retryAfterMs, value.ownerStatus)
    }
    const result = {
      owner: selectedData("owner", value.owner),
      quality: selectedData("quality", value.quality),
      stats: selectedData("stats", value.stats),
      groups: selectedData("groups", value.groups),
      modelMetrics: publicModels(value.modelMetrics),
    }
    if (!result.owner) throw new RetryableReadError("未能核对官网账号，请确认仪表盘和使用记录可以打开")
    if (owner && owner !== result.owner) throw new WebError("控制台账号不一致，请使用原账号重新登录")
    if (!result.quality && !result.stats) {
      throw readFailure("控制台暂时未返回统计，请稍后刷新", value.retryAfterMs, value.qualityStatus, value.statsStatus)
    }
    if (keys) {
      if (value.keysStatus !== 200 || !Array.isArray(value.keys)) {
        throw readFailure("未能读取全部线路，请确认 API 密钥页可以打开后重试", value.retryAfterMs, value.keysStatus)
      }
      result.keys = selectedKeyItems(value.keys)
    }
    return result
  } catch (error) {
    signal?.throwIfAborted()
    if (deadline.aborted) throw new RetryableReadError("Chrome 读取控制台超时，请检查网络并重试")
    if (pipe.live && error.pageChanged) throw new SignInPendingError("官网登录页面正在切换，请等待仪表盘加载")
    if (error instanceof WebError) throw error
    throw new WebError(unavailable)
  } finally {
    if (sessionId) await pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {})
  }
}

// Account cards need only the console statistics. Reuse the same page-context
// request path (including the site's refresh-on-401 behavior) as the login
// capture, but do not read API keys for ordinary background refreshes.
export async function readDashboardPage({ profile, owner, signal, groups = false }, options = {}) {
  const result = await readAccountBundle({ ...options, profile, owner, signal, keys: false })
  if (groups) return result
  const { groups: _groups, ...rest } = result
  return rest
}

import { createHash } from "node:crypto"
import { WebError } from "./routes.mjs"
import { readDashboardPage } from "./browser.mjs"
import { startChromeImport, startChromeLogin } from "./chrome-login.mjs"
import { matchStatusModels, modelRoutes, publicModels, savedRoutes } from "./models.mjs"

const site = "https://free.pirten.com"
const dashboardActions = [
  { id: "quality", label: "查看会话质量" },
  { id: "dashboard", label: "打开控制台" },
]

const validCount = n => Number.isSafeInteger(n) && n >= 0
const count = n => validCount(n) ? n.toLocaleString("en-US") : "—"
const nonnegative = n => Number.isFinite(n) && n >= 0
const cost = n => nonnegative(n) ? "$" + n.toFixed(4) : "—"
const row = (name, display) => ({ name, display, aside: true })

const qualityFields = {
  pass_rate_pct: n => nonnegative(n) && n <= 100,
  passed: validCount, judged: validCount, concurrency: validCount, concurrency_max: validCount,
}
const statsFields = {
  today_requests: validCount, total_requests: validCount,
  today_actual_cost: nonnegative, total_actual_cost: nonnegative,
  today_tokens: validCount, total_tokens: validCount, average_duration_ms: nonnegative,
}

function numbers(source, fields) {
  const result = {}
  for (const [name, valid] of Object.entries(fields)) {
    const value = source?.[name]
    if (valid(value)) result[name] = value
  }
  return result
}

function complete(source, fields) {
  return Object.entries(fields).every(([name, valid]) => valid(source?.[name]))
}

function duration(ms) {
  if (!nonnegative(ms)) return "—"
  return ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s"
}

function usageLabel(period, requests, amount, tokens) {
  const label = period + " " + count(requests) + " 次 · " + cost(amount) + " · " + count(tokens) + " Token"
  if (label.length <= 40) return label
  const compact = value => {
    if (!nonnegative(value)) return "—"
    if (value >= 1e12) return value.toExponential(1)
    return value.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 2 })
  }
  const money = amount >= 10000 ? "$" + compact(amount) : cost(amount)
  return period + " " + compact(requests) + "次 · " + money + " · " + compact(tokens) + "Token"
}

function usageActions(stats) {
  if (!Object.keys(stats).some(field => field !== "average_duration_ms")) return dashboardActions
  return [
    { id: "usage-today", label: usageLabel("今日", stats.today_requests, stats.today_actual_cost, stats.today_tokens) },
    { id: "usage-total", label: usageLabel("累计", stats.total_requests, stats.total_actual_cost, stats.total_tokens) },
    ...dashboardActions,
  ]
}


const states = { healthy: "正常", unstable: "波动", degraded: "降级", unhealthy: "异常", offline: "离线", down: "离线" }
const protocols = { openai: "Responses", gemini: "Gemini", anthropic: "Messages" }

function hourRate(value, samples) {
  if (samples === 0 || !nonnegative(value) || value > 1) return "—"
  if (value > 0 && value < 0.001) return "<0.1%"
  return (value * 100).toFixed(1) + "%"
}

export function modelRows(routes, metrics = []) {
  const models = new Map()
  for (const entry of modelRoutes(matchStatusModels(routes, metrics)).values()) {
    const id = entry.model.id
    if (routes.some(route => route.key && id.includes(route.key))) continue
    if (!models.has(id) || entry.route.modelSource !== "status") models.set(id, entry)
  }
  if (!models.size) {
    const denied = routes.every(route => route.modelSource === "denied")
    return { message: denied ? "目录授权被拒绝" : "请刷新模型目录", rows: [] }
  }
  const inferred = [...models.values()].filter(entry => entry.route.modelSource === "status").length
  const source = inferred === 0 ? "密钥目录" : inferred === models.size ? "官网分组匹配" : "密钥目录 + 分组匹配"
  const rows = []
  for (const [id, entry] of models) {
    const data = metrics.find(item => item.id === id)
    const status = states[data?.status] ?? (data ? "暂无状态" : protocols[entry.protocol])
    const speed = nonnegative(data?.speed) ? data.speed.toFixed(1) + " t/s" : "—"
    const degraded = data?.samples === 0 ? "暂无样本" : hourRate(data?.degraded_1h, data?.samples)
    rows.push({
      id, status, first: duration(data?.ttft_ms), speed, degraded,
      normal: hourRate(data?.normal_1h, data?.samples), samples: count(data?.samples),
    })
  }
  return { source, rows }
}

export function usageCard(source, missing = "暂时无法获取，请刷新") {
  const quality = numbers(source.quality, qualityFields)
  const stats = numbers(source.stats, statsFields)
  const windows = []
  if (Object.keys(quality).length) {
    const rate = quality.pass_rate_pct
    windows.push(
      row("通过率", rate === undefined ? "统计中" : rate.toFixed(1) + "%"),
      row("合格 / 已判会话", count(quality.passed) + " / " + count(quality.judged)),
      row("并发上限", count(quality.concurrency) + " / " + count(quality.concurrency_max)),
    )
  } else {
    windows.push(row("会话质量", missing))
  }
  if (Object.keys(stats).length) {
    windows.push(row("平均响应", duration(stats.average_duration_ms)))
  } else {
    windows.push(row("用量", missing))
  }
  return { plan: "Pirten 开发者计划", windows, actions: usageActions(stats) }
}

function message(error) {
  if (error instanceof WebError) return error.message
  if (error?.name === "AbortError") return "已取消操作"
  if (error?.name === "TimeoutError") return "访问 Pirten 控制台超时，请重试"
  return "无法读取 Pirten 控制台，请检查浏览器和网络后重试"
}

async function keyUsage(fetchImpl, key, signal) {
  const card = { plan: "Pirten · 当前 API Key", actions: dashboardActions }
  const unavailable = { ...card, windows: [row("用量", "暂时无法获取，请打开控制台查看")] }
  const timeout = AbortSignal.timeout(8_000)
  try {
    const response = await fetchImpl(site + "/v1/usage", {
      method: "GET", redirect: "manual", credentials: "omit",
      headers: { authorization: "Bearer " + key, accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) {
      await response.body?.cancel()
      return unavailable
    }
    const body = await response.json()
    const usage = body?.usage ?? body?.data?.usage
    const stats = numbers({
      today_requests: usage?.today?.requests, total_requests: usage?.total?.requests,
      today_actual_cost: usage?.today?.actual_cost, total_actual_cost: usage?.total?.actual_cost,
      today_tokens: usage?.today?.total_tokens, total_tokens: usage?.total?.total_tokens,
      average_duration_ms: usage?.average_duration_ms,
    }, statsFields)
    if (!Object.keys(stats).length) return unavailable
    return { ...card, windows: [row("平均响应", duration(stats.average_duration_ms))], actions: usageActions(stats) }
  } catch {
    signal?.throwIfAborted()
    return unavailable
  }
}

function snapshot({ quality, stats }) {
  return JSON.stringify({
    at: Date.now(),
    quality: numbers(quality, qualityFields),
    stats: numbers(stats, statsFields),
  })
}

function accountId(account, owner, route) {
  const previous = account?.accountId
  const metadata = account?.metadata
  const sameRoute = metadata?.pirtenRoute ? metadata.pirtenRoute === route.id : (account?.key || account?.access) === route.key
  if (metadata?.pirtenOwner === owner && sameRoute &&
      typeof previous === "string" && previous.trim() &&
      ![account.key, account.access, route.key].some(key => key && previous.includes(key))) {
    return previous
  }
  const hash = createHash("sha256").update(JSON.stringify([owner, route.id])).digest("hex")
  return "Pirten · 网页账号 " + hash.slice(0, 12)
}

function snapshotCard(card, metadata) {
  let saved
  try {
    saved = JSON.parse(metadata.pirtenSnapshot ?? "null")
  } catch {
    // A damaged snapshot doesn't affect the current key's usage.
  }
  if (!Number.isSafeInteger(saved?.at) || !Number.isFinite(new Date(saved.at).getTime()) || !(saved.quality || saved.stats)) {
    return card
  }
  const windows = [row("账号快照", new Date(saved.at).toLocaleString("zh-CN", { hour12: false }))]
  const snapshot = usageCard(saved, "登录时未获取此项数据，请重新登录以更新快照")
  for (const item of snapshot.windows) windows.push(row("账号 · " + item.name, item.display))
  for (const item of card.windows) windows.push(row("当前密钥 · " + item.name, item.display))
  return { ...card, plan: "Pirten · 账号快照与当前密钥", windows }
}

export function webAccount({
  fetchImpl = globalThis.fetch, apiOrigin = site, dashboard = readDashboardPage,
  chromeOpen = startChromeLogin, chromeImport, discover = async routes => routes,
  reportModels, keyLabel,
} = {}) {
  const readings = new Map()
  const pending = new Map()
  let publicReading

  async function keyMetrics(signal, asked) {
    if (!asked && publicReading && Date.now() - publicReading.time < 60_000) return publicReading.metrics
    const timeout = AbortSignal.timeout(3_000)
    try {
      const response = await fetchImpl(site + "/contribute/model-status", {
        method: "GET", credentials: "omit", redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!response.ok) {
        await response.body?.cancel()
        return []
      }
      const metrics = publicModels((await response.json())?.models)
      publicReading = { metrics, time: Date.now() }
      return metrics
    } catch {
      signal?.throwIfAborted()
      return []
    }
  }

  // One website account owns all of its model routes and one statistics card.
  function remember(id, result) {
    const reading = { card: usageCard(result), metrics: result.modelMetrics ?? [], time: Date.now() }
    if (complete(result.quality, qualityFields) && complete(result.stats, statsFields)) {
      readings.set(id, reading)
    } else {
      readings.delete(id)
    }
    return reading
  }

  function connect(account, result, route, keep) {
    const { profile, owner } = result
    const metadata = {
      pirtenLogin: "chrome-temporary", pirtenOwner: owner,
      pirtenRouteName: route.name,
    }
    if (!route.keyOnly) metadata.pirtenRoute = route.id
    if (nonnegative(route.rate)) metadata.pirtenRate = String(route.rate)
    if (keep) {
      metadata.pirtenProfile = profile
      remember(JSON.stringify([profile, owner]), result)
    } else {
      metadata.pirtenSnapshot = snapshot(result)
    }
    return {
      type: "success", access: route.key, refresh: "",
      accountId: accountId(account, owner, route), metadata,
    }
  }

  async function connectMany(account, result, routes, keep, signal) {
    if (account?.metadata?.pirtenOwner && account.metadata.pirtenOwner !== result.owner) {
      throw new WebError("登录账号与原账号不同，请在 Magpie 中单独添加账号")
    }
    const verified = matchStatusModels(await discover(routes, signal), result.modelMetrics)
    signal?.throwIfAborted()
    if (!verified.length) throw new WebError("未能读取可用线路，请重新登录")
    const primary = verified.find(route => route.id === account?.metadata?.pirtenRoute)
      ?? verified.find(route => route.key === (account?.key ?? account?.access)) ?? verified[0]
    const metadata = {
      pirtenLogin: "chrome-account", pirtenOwner: result.owner,
      pirtenRouteCount: String(verified.length), plan: "Pirten · 账号统计",
      pirtenSnapshot: snapshot(result), ...(keep ? { pirtenProfile: result.profile } : {}),
    }
    if (keep) remember(JSON.stringify([result.profile, result.owner]), result)
    return [{
      type: "success", access: primary.key, refresh: "",
      accountId: "Pirten · 网页账号 " + result.owner.slice(0, 12), metadata,
      pirten: { version: 1, routes: verified },
    }]
  }

  function savedResults(outcome) {
    if (Array.isArray(outcome)) return outcome
    if (outcome?.type === "success" && Array.isArray(outcome.results)) return outcome.results
    if (outcome?.type === "success") return [outcome]
    return []
  }

  function finish(outcome) {
    const results = savedResults(outcome)
    if (!results.length) return outcome?.type === "failed" ? outcome : { type: "failed", error: "未能读取可用线路，请重新登录" }
    return results[0]
  }

  const chromeMethod = {
    type: "oauth",
    label: "Chrome 临时身份登录（自动导入全部线路）",
    async authorize(_values, { signal, account } = {}) {
      try {
        signal?.throwIfAborted()
        const capture = chromeImport ?? (chromeOpen !== startChromeLogin ? chromeOpen : startChromeImport)
        const outcome = await capture({
          signal, account,
          connect: (result, routes, keep) => Array.isArray(routes)
            ? connectMany(account, result, routes, keep, signal)
            : connect(account, result, routes, keep),
        })
        if (typeof outcome?.callback !== "function") return await finish(outcome)
        return {
          ...outcome,
          callback(code, options = {}) {
            const result = outcome.callback(code, options)
            return result && typeof result.then === "function" ? result.then(finish) : finish(result)
          },
        }
      } catch (error) {
        return { type: "failed", error: message(error) }
      }
    },
  }

  async function refresh(id, profile, owner, signal) {
    try {
      const result = await dashboard({ profile, owner, signal })
      if (result.owner !== owner) throw new WebError("控制台账号不一致，请重新登录")
      return remember(id, result)
    } catch (error) {
      readings.delete(id)
      // A lost website session says nothing about the model API key.
      signal?.throwIfAborted()
      return { card: { signIn: "kept", windows: [row("质量与用量", message(error))], actions: dashboardActions }, metrics: [] }
    }
  }

  function readAccount(profile, owner, signal, asked) {
    const id = JSON.stringify([profile, owner])
    const cached = readings.get(id)
    if (!asked && cached && Date.now() - cached.time < 60_000) return cached
    if (!pending.has(id)) {
      pending.set(id, refresh(id, profile, owner, signal).finally(() => pending.delete(id)))
    }
    return pending.get(id)
  }

  async function modelStatus(auth, signal) {
    const { pirtenProfile: profile, pirtenOwner: owner, pirtenLogin } = auth.metadata ?? {}
    if (!profile || !owner || pirtenLogin !== "chrome-account" || apiOrigin !== site) return []
    const reading = await readAccount(profile, owner, signal, false)
    return reading.metrics
  }

  async function report(auth, routes, metrics) {
    if (!reportModels) return
    try {
      await reportModels(auth.metadata?.pirtenOwner, modelRows(routes, metrics))
    } catch {}
  }

  async function usage(getAuth, _provider, { signal, asked } = {}) {
    const auth = await getAuth()
    if (!(auth?.key || auth?.access)) return { error: "请先登录 Pirten", windows: [] }
    signal?.throwIfAborted()
    const metadata = auth.metadata ?? {}
    const { pirtenProfile: profile, pirtenOwner: owner } = metadata
    // Profiles created by another browser must stay with that browser. A
    // previously saved model key can still supply current key usage.
    const needsChrome = metadata.pirtenBrowser && metadata.pirtenBrowser !== "chrome"
    if (metadata.pirtenLogin === "system-browser" || !profile || !owner || needsChrome) {
      const card = apiOrigin === site
        ? await keyUsage(fetchImpl, auth.key || auth.access, signal)
        : { plan: "Pirten API Key", windows: [row("用量", "请在自定义网关查看")] }
      if (needsChrome) {
        card.windows.unshift(row("账号统计", "请通过 Chrome 临时身份重新登录"))
        card.signIn = "kept"
      }
      if (apiOrigin === site && !needsChrome && reportModels) {
        if (!owner && keyLabel) card.plan = "Pirten · " + keyLabel()
        const models = Array.isArray(auth.pirten?.models) ? auth.pirten.models : []
        const key = auth.key || auth.access
        const metrics = models.length ? await keyMetrics(signal, asked) : []
        const routes = savedRoutes(auth)
        await report(auth, routes.length ? routes : [{ id: "single", key, models, modelSource: auth.pirten?.modelSource }], metrics)
      }
      return metadata.pirtenLogin === "chrome-temporary" ? snapshotCard(card, metadata) : card
    }
    const { card, metrics } = await readAccount(profile, owner, signal, asked)
    let { windows, actions } = card
    if (card.signIn === "kept" && metadata.pirtenSnapshot) {
      let saved
      try { saved = JSON.parse(metadata.pirtenSnapshot) } catch {}
      if (Number.isSafeInteger(saved?.at)) {
        const snapshot = usageCard(saved)
        windows = [...card.windows, row("登录时快照", new Date(saved.at).toLocaleString("zh-CN", { hour12: false })), ...snapshot.windows]
        actions = snapshot.actions
      }
    }
    const routes = savedRoutes(auth)
    if (routes.length) await report(auth, routes, metrics)
    return { ...card, plan: "Pirten · 账号统计", windows, actions }
  }

  function same(a, b) {
    const first = a?.key ?? a?.access
    const second = b?.key ?? b?.access
    const route = a?.metadata?.pirtenRoute
    const otherRoute = b?.metadata?.pirtenRoute
    const owner = a?.metadata?.pirtenOwner
    const otherOwner = b?.metadata?.pirtenOwner
    // A key-only login has its own usage scope, even if it is a website
    // account's primary key. Magpie replaces the matched record on sign-in.
    if (owner !== otherOwner) return false
    if (savedRoutes(a).length || savedRoutes(b).length) return Boolean(owner)
    if (route && otherRoute) return Boolean(owner && route === otherRoute)
    if (first && first === second) return true
    if (route || otherRoute || owner) return false
    return undefined
  }

  async function action(getAuth, _provider, { id }) {
    const auth = await getAuth()
    const usageLink = id === "usage-today" || id === "usage-total"
    if (!(auth?.key || auth?.access) || !(usageLink || id === "model-status" || dashboardActions.some(item => item.id === id))) {
      throw new WebError("当前账号不支持此操作")
    }
    return { url: site + "/" + (usageLink ? "usage" : id) }
  }

  return { chromeMethod, usage, same, action, modelStatus }
}

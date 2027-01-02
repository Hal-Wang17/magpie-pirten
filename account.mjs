import { createHash } from "node:crypto"
import { WebError } from "./routes.mjs"
import { readDashboardPage } from "./browser.mjs"
import { startChromeImport } from "./chrome-login.mjs"
import { listedModels, modelRoutes, publicModels, qualityTier, savedRoutes, tierLabels } from "./models.mjs"
import { IN_PROGRESS_ROW, MODEL_ROW, TIER_ROW } from "./overview.mjs"

const site = "https://free.pirten.com"
// Older Magpie cards can still send these page IDs until their next refresh.
const legacyPages = new Set(["quality", "dashboard", "model-status"])

const validCount = n => Number.isSafeInteger(n) && n >= 0
const count = n => validCount(n) ? n.toLocaleString("en-US") : "—"
const nonnegative = n => Number.isFinite(n) && n >= 0
const cost = n => nonnegative(n) ? "$" + n.toFixed(4) : "—"
const row = (name, display) => ({ name, display, aside: true })

// The tier and in_progress are live only. Keep both out of login snapshots
// and the fields required for the 60-second cache.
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

function usageRows(stats) {
  return [
    row("今日请求", count(stats.today_requests)), row("累计请求", count(stats.total_requests)),
    row("今日消费", cost(stats.today_actual_cost)), row("累计消费", cost(stats.total_actual_cost)),
    row("今日 Token", count(stats.today_tokens)), row("累计 Token", count(stats.total_tokens)),
  ]
}

const states = { healthy: "正常", unstable: "波动", degraded: "降级", unhealthy: "异常", offline: "离线", down: "离线" }
const protocols = { openai: "Responses", gemini: "Gemini", anthropic: "Messages" }

function qualityRate(value, samples) {
  if (!validCount(samples) || samples === 0 || !nonnegative(value) || value > 1) return "—"
  if (value > 0 && value < 0.00001) return "<0.001%"
  const precision = value > 0 && value < 0.001 ? 3 : 1
  return (value * 100).toFixed(precision) + "%"
}

// Magpie renders a text value in half a card. Each Braille cell fits two
// four-dot columns, so all 20 readings stay on one line even at 260px.
const leftDots = [0x40, 0x44, 0x46, 0x47]
const rightDots = [0x80, 0xa0, 0xb0, 0xb8]

function trendChart(points) {
  const rates = points.map(point => point.value).filter(Number.isFinite)
  if (!rates.length) return points.some(point => point.samples === 0) ? "暂无样本" : "暂无趋势数据"
  const low = Math.min(...rates)
  const high = Math.max(...rates)
  function column(value, dots) {
    if (value === null) return 0
    const height = high === low ? value : (value - low) / (high - low)
    return dots[Math.round(height * 3)]
  }
  let chart = ""
  for (let i = 0; i < points.length; i += 2) {
    const left = column(points[i].value, leftDots)
    const right = column(points[i + 1].value, rightDots)
    chart += String.fromCharCode(0x2800 | left | right)
  }
  return chart
}

// Older Chrome accounts and standalone keys store a single model catalog.
function usageRoutes(auth) {
  const routes = savedRoutes(auth)
  if (routes.length || !auth.pirten?.models) return routes
  const { models, modelSource } = auth.pirten
  return [{ id: "single", key: auth.key || auth.access, models, modelSource }]
}

export function modelRows(routes, metrics = [], tier) {
  const models = new Map()
  for (const entry of modelRoutes(routes).values()) {
    const id = entry.model.id
    if (routes.some(route => route.key && id.includes(route.key))) continue
    models.set(id, entry)
  }
  const rows = []
  const trends = []
  for (const [id, entry] of models) {
    const data = metrics.find(item => item.id === id)
    const status = states[data?.status] ?? (data ? "暂无状态" : protocols[entry.protocol])
    const speed = nonnegative(data?.speed) ? data.speed.toFixed(1) + " t/s" : "—"
    const details = [id, status, "首字 " + duration(data?.ttft_ms), "速度 " + speed]
    const hourly = tier && data?.tiers?.[tier]
    if (hourly) {
      const degraded = hourly.samples === 0 ? "暂无样本" : qualityRate(hourly.degraded_1h, hourly.samples)
      details.push(
        "近 1h 降智率 " + degraded,
        "正常率 " + qualityRate(hourly.normal_1h, hourly.samples), "样本 " + count(hourly.samples),
      )
      if (hourly.trend) trends.push({ id, points: hourly.trend })
    } else {
      details.push("近 1h 降智率 —（" + (tier ? "暂无分档数据" : "档位未知") + "）")
    }
    rows.push(row(MODEL_ROW, details.join(" · ")))
  }
  // These rows are visible on the overview, where Magpie hides MODEL_ROW.
  for (const { id, points } of trends) {
    const label = trends.length > 1 ? "近 1h 降智率趋势 · " + id : "近 1h 降智率趋势"
    const latest = points.at(-1)
    const rate = latest.samples === 0 ? "暂无样本" : qualityRate(latest.value, latest.samples)
    rows.push(row(label, trendChart(points)), row("最新 3 分钟", tierLabels[tier] + " · " + rate))
  }
  return rows
}

export function usageCard(source, missing = "暂时无法获取，请刷新") {
  const quality = numbers(source.quality, qualityFields)
  const inProgress = source.quality?.in_progress
  const stats = numbers(source.stats, statsFields)
  const windows = []
  const tier = qualityTier(source.quality)
  if (tier) windows.push(row(TIER_ROW, tierLabels[tier]))
  if (Object.keys(quality).length || validCount(inProgress)) {
    const rate = quality.pass_rate_pct
    windows.push(
      row("通过率", rate === undefined ? "统计中" : rate.toFixed(1) + "%"),
      row("合格 / 已判会话", count(quality.passed) + " / " + count(quality.judged)),
    )
    if (validCount(inProgress)) windows.push(row(IN_PROGRESS_ROW, count(inProgress)))
    windows.push(row("并发上限", count(quality.concurrency) + " / " + count(quality.concurrency_max)))
  } else {
    windows.push(row("会话质量", missing))
  }
  if (Object.keys(stats).length) {
    windows.push(row("平均响应", duration(stats.average_duration_ms)), ...usageRows(stats))
  } else {
    windows.push(row("用量", missing))
  }
  return { plan: "Pirten 开发者计划", windows, actions: [] }
}

function message(error) {
  if (error instanceof WebError) return error.message
  if (error?.name === "AbortError") return "已取消操作"
  if (error?.name === "TimeoutError") return "访问 Pirten 控制台超时，请重试"
  return "无法读取 Pirten 控制台，请检查浏览器和网络后重试"
}

async function keyUsage(fetchImpl, key, signal) {
  const card = { plan: "Pirten · 当前 API Key", actions: [] }
  const unavailable = { ...card, windows: [row("用量", "暂时无法获取，请前往 Pirten 官网查看")] }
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
    const tier = qualityTier(usage) ?? qualityTier(body?.data ?? body)
    return { ...card, tier, windows: [...usageRows(stats), row("平均响应", duration(stats.average_duration_ms))] }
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
  chromeOpen, chromeImport, discover = async routes => routes,
  accountSlot, onQuality, onLogin, showAccountRow = () => true,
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
      const body = await response.json()
      const metrics = publicModels(body?.models, body?.updated_at)
      publicReading = { metrics, time: Date.now() }
      return metrics
    } catch {
      signal?.throwIfAborted()
      return []
    }
  }

  // One website account owns all of its model routes and one statistics card.
  function remember(id, result) {
    const reading = {
      card: usageCard(result), tier: qualityTier(result.quality),
      metrics: result.modelMetrics ?? [], time: Date.now(),
    }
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
    const verified = await discover(routes, signal)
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
    const pirten = { version: 1, routes: verified }
    if (account?.metadata?.pirtenOwner === result.owner && account.pirten?.gatewayLimit) {
      pirten.gatewayLimit = account.pirten.gatewayLimit
    }
    return [{
      type: "success", access: primary.key, refresh: "",
      accountId: "Pirten · 网页账号 " + result.owner.slice(0, 12), metadata,
      pirten,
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
    onLogin?.()
    return results[0]
  }

  const chromeMethod = {
    type: "oauth",
    label: "Chrome 临时身份登录（自动导入全部线路）",
    async authorize(_values, { signal, account } = {}) {
      try {
        signal?.throwIfAborted()
        const capture = chromeImport ?? chromeOpen ?? startChromeImport
        const outcome = await capture({
          signal, account,
          connect: (result, routes, keep, readSignal = signal) => Array.isArray(routes)
            ? connectMany(account, result, routes, keep, readSignal)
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

  async function refresh(id, auth, signal) {
    const { pirtenProfile: profile, pirtenOwner: owner } = auth.metadata
    try {
      const result = await dashboard({ profile, owner, signal })
      if (result.owner !== owner) throw new WebError("控制台账号不一致，请重新登录")
      signal?.throwIfAborted()
      await onQuality?.(auth, result.quality)
      return remember(id, result)
    } catch (error) {
      readings.delete(id)
      // A lost website session says nothing about the model API key.
      signal?.throwIfAborted()
      return { card: { signIn: "kept", windows: [row("质量与用量", message(error))], actions: [] }, metrics: [] }
    }
  }

  function readAccount(auth, signal, asked) {
    const { pirtenProfile: profile, pirtenOwner: owner } = auth.metadata
    const id = JSON.stringify([profile, owner])
    const cached = readings.get(id)
    if (!asked && cached && Date.now() - cached.time < 60_000) return cached
    if (!pending.has(id)) {
      pending.set(id, refresh(id, auth, signal).finally(() => pending.delete(id)))
    }
    return pending.get(id)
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
      const { tier, ...card } = apiOrigin === site
        ? await keyUsage(fetchImpl, auth.key || auth.access, signal)
        : { plan: "Pirten API Key", windows: [row("用量", "请在自定义网关查看")] }
      if (needsChrome) {
        card.windows.unshift(row("账号统计", "请通过 Chrome 临时身份重新登录"))
        card.signIn = "kept"
      }
      const slot = !owner && accountSlot?.()
      if (slot && apiOrigin === site) {
        card.plan = "Pirten · 密钥 " + createHash("sha256").update(slot).digest("hex").slice(0, 6)
      }
      const result = metadata.pirtenLogin === "chrome-temporary" ? snapshotCard(card, metadata) : card
      if (tier && showAccountRow(TIER_ROW, result.windows)) result.windows.unshift(row(TIER_ROW, tierLabels[tier]))
      if (apiOrigin !== site || needsChrome || !auth.pirten || !showAccountRow(MODEL_ROW, result.windows)) return result
      const routes = usageRoutes(auth)
      const metrics = routes.some(route => listedModels(route).length) ? await keyMetrics(signal, asked) : []
      return { ...result, windows: [...result.windows, ...modelRows(routes, metrics, tier)] }
    }
    const { card, metrics, tier } = await readAccount(auth, signal, asked)
    let windows = card.windows
    if (card.signIn === "kept" && metadata.pirtenSnapshot) {
      let saved
      try { saved = JSON.parse(metadata.pirtenSnapshot) } catch {}
      if (Number.isSafeInteger(saved?.at)) {
        const snapshot = usageCard(saved)
        windows = [...card.windows, row("登录时快照", new Date(saved.at).toLocaleString("zh-CN", { hour12: false })), ...snapshot.windows]
      }
    }
    if (!showAccountRow(TIER_ROW, windows)) windows = windows.filter(w => w.name !== TIER_ROW)
    if (!showAccountRow(IN_PROGRESS_ROW, windows)) windows = windows.filter(w => w.name !== IN_PROGRESS_ROW)
    const models = showAccountRow(MODEL_ROW, windows) ? modelRows(usageRoutes(auth), metrics, tier) : []
    return { ...card, plan: "Pirten · 账号统计", windows: [...windows, ...models] }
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
    if (!(auth?.key || auth?.access) || !(usageLink || legacyPages.has(id))) {
      throw new WebError("当前账号不支持此操作")
    }
    return { url: site + "/" + (usageLink ? "usage" : id) }
  }

  return { chromeMethod, usage, same, action }
}

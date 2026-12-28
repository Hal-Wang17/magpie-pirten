import { createHash } from "node:crypto"
import { WebError } from "./routes.mjs"
import { readDashboard } from "./browser.mjs"
import { startChromeLogin } from "./chrome-login.mjs"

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

function usageRows(stats) {
  const pair = (today, total) => "今日 " + today + " · 累计 " + total
  const duration = stats.average_duration_ms
  return [
    row("请求", pair(count(stats.today_requests), count(stats.total_requests))),
    row("消费", pair(cost(stats.today_actual_cost), cost(stats.total_actual_cost))),
    row("Token", pair(count(stats.today_tokens), count(stats.total_tokens))),
    row("平均响应", nonnegative(duration) ? count(Math.round(duration)) + " ms" : "—"),
  ]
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
    windows.push(...usageRows(stats))
  } else {
    windows.push(row("用量", missing))
  }
  return { plan: "Pirten 开发者计划", windows }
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
    const stats = {
      today_requests: usage?.today?.requests, total_requests: usage?.total?.requests,
      today_actual_cost: usage?.today?.actual_cost, total_actual_cost: usage?.total?.actual_cost,
      today_tokens: usage?.today?.total_tokens, total_tokens: usage?.total?.total_tokens,
      average_duration_ms: usage?.average_duration_ms,
    }
    if (!Object.values(stats).some(nonnegative)) return unavailable
    return { ...card, windows: usageRows(stats) }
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

function routePlan({ pirtenRouteName: name, pirtenRate: rate }, source) {
  const value = typeof rate === "string" && rate.trim() ? Number(rate) : rate
  return ["Pirten", name, nonnegative(value) ? value + "×" : "", source].filter(Boolean).join(" · ")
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
  return "Pirten · " + route.name + " · " + hash.slice(0, 24)
}

function snapshotCard(card, metadata) {
  let saved
  try {
    saved = JSON.parse(metadata.pirtenSnapshot ?? "null")
  } catch {
    // A damaged snapshot doesn't affect the current key's usage.
  }
  if (!Number.isSafeInteger(saved?.at) || !Number.isFinite(new Date(saved.at).getTime()) || !(saved.quality || saved.stats)) {
    return { ...card, plan: routePlan(metadata, "当前密钥") }
  }
  const windows = [row("账号快照", new Date(saved.at).toLocaleString("zh-CN", { hour12: false }))]
  const snapshot = usageCard(saved, "登录时未获取此项数据，请重新登录以更新快照")
  for (const item of snapshot.windows) windows.push(row("账号 · " + item.name, item.display))
  for (const item of card.windows) windows.push(row("当前密钥 · " + item.name, item.display))
  return { ...card, plan: routePlan(metadata, "账号快照与当前密钥"), windows }
}

export function webAccount({
  fetchImpl = globalThis.fetch, apiOrigin = site, dashboard = readDashboard, chromeOpen = startChromeLogin,
} = {}) {
  const readings = new Map()
  const pending = new Map()

  // Routes on the same account share statistics, but each has its own plan label.
  function remember(id, result) {
    const card = usageCard(result)
    if (complete(result.quality, qualityFields) && complete(result.stats, statsFields)) {
      readings.set(id, { card, time: Date.now() })
    } else {
      readings.delete(id)
    }
    return card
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

  const chromeMethod = {
    type: "oauth",
    label: "Chrome 临时身份登录（多账号隔离）",
    async authorize(_values, { signal, account } = {}) {
      try {
        signal?.throwIfAborted()
        return await chromeOpen({
          signal, account,
          connect: (result, route, keep) => connect(account, result, route, keep),
        })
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
      return { plan: "Pirten 开发者计划", signIn: "kept", windows: [row("质量与用量", message(error))] }
    }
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
        card.plan = routePlan(metadata, "当前密钥")
        card.windows.unshift(row("账号统计", "请通过 Chrome 临时身份重新登录"))
        card.signIn = "kept"
      }
      return metadata.pirtenLogin === "chrome-temporary" ? snapshotCard(card, metadata) : card
    }
    const id = JSON.stringify([profile, owner])
    const cached = readings.get(id)
    let card
    if (!asked && cached && Date.now() - cached.time < 60_000) {
      card = cached.card
    } else {
      if (!pending.has(id)) {
        pending.set(id, refresh(id, profile, owner, signal).finally(() => pending.delete(id)))
      }
      card = await pending.get(id)
    }
    const plan = metadata.pirtenRouteName ? routePlan(metadata, "账号统计") : card.plan
    return { ...card, plan, actions: dashboardActions }
  }

  function same(a, b) {
    const first = a?.key ?? a?.access
    const second = b?.key ?? b?.access
    const route = a?.metadata?.pirtenRoute
    const otherRoute = b?.metadata?.pirtenRoute
    const owner = a?.metadata?.pirtenOwner
    const otherOwner = b?.metadata?.pirtenOwner
    if (owner && otherOwner && owner !== otherOwner) return false
    if (route && otherRoute) return Boolean(owner && owner === otherOwner && route === otherRoute)
    if (first && first === second) return true
    if (route || otherRoute || owner || otherOwner) return false
    return undefined
  }

  async function action(getAuth, _provider, { id }) {
    const auth = await getAuth()
    if (!(auth?.key || auth?.access) || !dashboardActions.some(item => item.id === id)) {
      throw new WebError("当前账号不支持此操作")
    }
    return { url: site + "/" + id }
  }

  return { chromeMethod, usage, same, action }
}

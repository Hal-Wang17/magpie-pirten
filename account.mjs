import { openLogin, readDashboard, WebError } from "./browser.mjs"
import { startSystemLogin, systemAccount, systemLogin } from "./system-login.mjs"

const site = "https://free.pirten.com"
const dashboardActions = [
  { id: "quality", label: "查看会话质量" },
  { id: "dashboard", label: "打开控制台" },
]

const count = n => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString("en-US") : "—"
const nonnegative = n => Number.isFinite(n) && n >= 0
const cost = n => nonnegative(n) ? "$" + n.toFixed(4) : "—"
const row = (name, display) => ({ name, display, aside: true })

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

export function usageCard({ quality, stats }) {
  const windows = []
  if (quality) {
    const rate = quality.pass_rate_pct
    windows.push(
      row("通过率", nonnegative(rate) && rate <= 100 ? rate.toFixed(1) + "%" : "统计中"),
      row("合格 / 已判会话", count(quality.passed) + " / " + count(quality.judged)),
      row("并发上限", count(quality.concurrency) + " / " + count(quality.concurrency_max)),
    )
  } else {
    windows.push(row("会话质量", "暂时无法获取，请刷新"))
  }
  if (stats) {
    windows.push(...usageRows(stats))
  } else {
    windows.push(row("用量", "暂时无法获取，请刷新"))
  }
  return { plan: "Pirten 开发者计划", windows }
}

function message(error) {
  if (error instanceof WebError) return error.message
  if (error?.name === "AbortError") return "已取消操作"
  if (error?.name === "TimeoutError") return "访问 Pirten 控制台超时，请重试"
  return "无法读取 Pirten 控制台，请检查浏览器和网络后重试"
}

async function systemUsage(fetchImpl, key, signal) {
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

export function webAccount({ login = openLogin, dashboard = readDashboard, systemReader, fetchImpl = globalThis.fetch } = {}) {
  const readings = new Map()
  const pending = new Map()

  function routeCard(card, routeName) {
    if (!routeName) return card
    return { ...card, plan: "Pirten · " + routeName + " · 账号统计", actions: dashboardActions }
  }

  function remember(profile, owner, result, routeName) {
    const card = routeCard(usageCard(result), routeName)
    readings.delete(profile)
    if (result.quality && result.stats) readings.set(profile, { owner, card, time: Date.now() })
    return card
  }

  const systemMethod = {
    type: "oauth",
    label: "系统默认浏览器登录（官网账号、选择线路、账号统计）",
    authorize(_values, { signal, account } = {}) {
      return startSystemLogin(signal, undefined, {
        read: systemReader,
        owner: account?.metadata?.pirtenOwner,
        routeId: account?.metadata?.pirtenRoute,
        connect(result, route) {
          const { profile, owner, family } = result
          if (result.quality && result.stats) remember(profile, owner, result, route.name)
          return {
            type: "success", access: route.key, refresh: "",
            accountId: "Pirten · " + route.name + " · " + owner.slice(0, 8) + "-" + route.id.slice(0, 8),
            metadata: {
              pirtenLogin: systemAccount, pirtenProfile: profile, pirtenOwner: owner, pirtenBrowser: family,
              pirtenRoute: route.id, pirtenRouteName: route.name,
            },
          }
        },
      })
    },
  }

  const method = {
    type: "oauth",
    label: "浏览器网页登录（账号统计，使用已有 API Key）",
    prompts: [{
      type: "text", key: "keyName", optional: true,
      message: "官网的 API Key 名称（多个可用密钥时填写，留空自动选择唯一可用密钥）",
    }],
    async authorize(values, { signal, account } = {}) {
      try {
        signal?.throwIfAborted()
        const session = await login(signal)
        return {
          url: "", method: "auto", opened: true,
          instructions: "请在独立浏览器窗口登录 Pirten 并进入控制台。将使用当前账号已有的 API Key，并在此浏览器中保留登录以刷新统计。",
          async callback(_code, { signal: callbackSignal } = {}) {
            try {
              const keyName = String(values?.keyName ?? "").trim()
              const previousKey = account?.key ?? account?.access
              const result = await session.complete({ keyName, previousKey, signal: callbackSignal ?? signal })
              const { key, profile, owner } = result
              remember(profile, owner, result)
              return {
                type: "success", access: key, refresh: "",
                accountId: "Pirten · " + owner.slice(0, 8),
                metadata: { pirtenProfile: profile, pirtenOwner: owner },
              }
            } catch (error) {
              return { type: "failed", error: message(error) }
            }
          },
        }
      } catch (error) {
        return { type: "failed", error: message(error) }
      }
    },
  }

  async function usage(getAuth, _provider, { signal, asked } = {}) {
    const auth = await getAuth()
    if (!(auth?.key || auth?.access)) return { error: "请先登录 Pirten", windows: [] }
    signal?.throwIfAborted()
    if (auth.metadata?.pirtenLogin === systemLogin) {
      return systemUsage(fetchImpl, auth.key ?? auth.access, signal)
    }
    const { pirtenProfile: profile, pirtenOwner: owner, pirtenBrowser: family, pirtenRouteName: routeName } = auth.metadata ?? {}
    if (!profile || !owner) {
      return { plan: "Pirten API Key", windows: [row("质量与用量", "请使用系统默认浏览器登录或浏览器网页登录查看")] }
    }
    const cached = readings.get(profile)
    if (!asked && cached?.owner === owner && Date.now() - cached.time < 60_000) return cached.card
    const request = profile + ":" + owner
    if (pending.has(request)) return pending.get(request)
    const task = dashboard({ profile, owner, family, signal })
      .then(result => remember(profile, owner, result, routeName))
      .catch(error => {
        readings.delete(profile)
        // A lost website session says nothing about the model API key.
        return routeCard({
          plan: "Pirten 开发者计划", signIn: "kept", windows: [row("质量与用量", message(error))],
        }, routeName)
      })
      .finally(() => pending.delete(request))
    pending.set(request, task)
    return task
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
    if (route || otherRoute) return false
    if (owner && otherOwner) return true
    return undefined
  }

  async function action(getAuth, _provider, { id }) {
    const auth = await getAuth()
    if (![systemLogin, systemAccount].includes(auth?.metadata?.pirtenLogin) || !dashboardActions.some(item => item.id === id)) {
      throw new WebError("当前账号不支持此操作")
    }
    return { url: site + "/" + id }
  }

  return { method, systemMethod, usage, same, action }
}

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { runInNewContext } from "node:vm"
import test from "node:test"
import { bundleExpression, readAccountBundle } from "../browser.mjs"

const origin = "https://free.pirten.com"

async function authenticate({ access = true, refresh = true, renew, rejectNew = false, readerRefresh = true, websiteRotation = false, modelStatus, quality } = {}) {
  const previous = randomUUID()
  const renewed = randomUUID()
  const refreshValue = randomUUID()
  const storage = new Map()
  if (access) storage.set("auth_token", previous)
  if (refresh) storage.set("refresh_token", refreshValue)
  const requests = []
  const value = await runInNewContext(bundleExpression(origin, { keys: false, refresh: readerRefresh }), {
    URL, AbortSignal,
    setTimeout: callback => queueMicrotask(callback),
    window: {
      localStorage: {
        getItem: name => storage.get(name) ?? null,
        setItem: (name, value) => storage.set(name, value),
      },
    },
    async fetch(target, options) {
      const url = new URL(target)
      if (url.pathname === "/contribute/model-status") return modelStatus?.(options) ?? Response.json({ models: [] })
      const bearer = options.headers.authorization
      requests.push({ path: url.pathname, method: options.method ?? "GET" })
      if (url.pathname === "/api/v1/auth/refresh") {
        assert.equal(options.method, "POST")
        assert.equal(JSON.parse(options.body).refresh_token, refreshValue)
        if (renew) return renew({ renewed, refreshValue, storage })
        return Response.json({ code: 0, data: { access_token: renewed, refresh_token: randomUUID(), expires_in: 3600 } })
      }
      if (url.pathname === "/api/v1/auth/me") {
        const accepted = (renew === undefined && access && bearer === "Bearer " + previous) ||
          (!rejectNew && bearer === "Bearer " + renewed)
        if (!accepted && websiteRotation) storage.set("auth_token", renewed)
        return Response.json(accepted ? { data: { id: 17 } } : { error: randomUUID() }, { status: accepted ? 200 : 401 })
      }
      if (url.pathname === "/contribute/quality") {
        return quality?.(url.searchParams.get("view")) ?? Response.json({ summary: { passed: 1, judged: 2 } })
      }
      if (url.pathname === "/api/v1/usage/dashboard/stats") return Response.json({ data: { total_requests: 5 } })
      if (url.pathname === "/api/v1/groups/available") return Response.json({ data: [] })
      throw new Error("unexpected endpoint " + url.pathname)
    },
  })
  return { value: JSON.parse(JSON.stringify(value)), requests, storage, previous, renewed, refreshValue }
}

async function accountError(value) {
  let message
  const reader = {
    stopped: new AbortController().signal,
    async send(method, params) {
      if (method === "Target.getTargets") return { targetInfos: [{ type: "page", targetId: "auth-tab", url: "about:blank" }] }
      if (method === "Target.attachToTarget") return { sessionId: "auth-session" }
      if (method === "Target.detachFromTarget" || method === "Page.navigate") return {}
      if (method === "Runtime.evaluate") {
        return { result: { value: params.expression.startsWith("({ origin:") ? { origin, ready: "complete" } : value } }
      }
      throw new Error("unexpected command " + method)
    },
  }
  await assert.rejects(readAccountBundle({ reader, keys: false, timeoutMs: 1000 }), error => {
    assert.equal(error.name, "Error")
    message = error.message
    return true
  })
  return message
}

test("有效登录读取统计时不会请求 API Key 列表", async () => {
  const result = await authenticate()
  assert.equal(result.value.owner.data.id, 17)
  assert.equal(result.requests.some(request => request.path === "/api/v1/keys"), false)
  assert.equal(result.requests.some(request => request.path === "/api/v1/auth/refresh"), false)
})

test("优先复用会话质量里的档位，缺少档位时再读官网精简视图，分档请求失败仍可显示统计", async () => {
  const full = await authenticate({ quality: () => Response.json({ summary: { quality_tier: { active: true, tier: "S" } } }) })
  assert.equal(full.requests.filter(r => r.path === "/contribute/quality").length, 1)
  assert.equal(full.value.quality.summary.quality_tier.tier, "S")
  const fallback = await authenticate({ quality: view => view === "tier" ? Response.json({ tier: "B" }) : undefined })
  assert.equal(fallback.value.quality.summary.tier, "B")
  const offline = await authenticate({ quality(view) {
    if (view === "tier") throw new Error("offline")
  } })
  assert.deepEqual(offline.value.quality.summary, { passed: 1, judged: 2 })
  const limited = await authenticate({ quality: () => new Response("", { status: 429 }) })
  assert.equal(limited.requests.filter(r => r.path === "/contribute/quality").length, 1)
  const rejected = await authenticate({ quality: view => view === "tier" ? new Response("", { status: 401 }) : undefined })
  assert.deepEqual(rejected.value.quality.summary, { passed: 1, judged: 2 })
  assert.equal(rejected.requests.some(r => r.path === "/api/v1/auth/refresh"), false)
})

test("官网模型状态通过独立公开请求读取，过滤全站数据和无效趋势，接口失效时仍显示账号统计", async () => {
  let settings
  const { value } = await authenticate({ modelStatus(options) {
    settings = options
    return Response.json({ models: [null, { name: "gpt-6.3-astra", status: "healthy", speed: 81.6, ttft_ms: 6493,
      degraded_1h: 0, normal_1h: 1, samples: 65, trend: [1, 2],
      tiers: { A: { degraded_1h: 0.25, normal_1h: 0.75, samples: 12, trend: [3] }, other: { samples: 6 } } }] })
  } })
  assert.equal(settings.credentials, "omit")
  assert.equal(settings.headers, undefined)
  assert.equal(settings.redirect, "error")
  assert.deepEqual(value.modelMetrics, [{ name: "gpt-6.3-astra", status: "healthy", speed: 81.6, ttft_ms: 6493,
    tiers: { A: { degraded_1h: 0.25, normal_1h: 0.75, samples: 12 } } }])
  for (const modelStatus of [() => { throw new Error("offline") }, () => new Response("", { status: 503 })]) {
    const failed = await authenticate({ modelStatus })
    assert.equal(failed.value.modelMetrics, undefined)
    assert.equal(failed.value.stats.data.total_requests, 5)
    assert.equal(failed.value.quality.summary.passed, 1)
  }
})

test("Chrome 只传递各档最近一小时的三分钟数据，缺测和零样本保留时间位置", async () => {
  const at = minute => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()
  const point = (minute, value, samples = 10) => ({ at: at(minute), value, samples, extra: "discard" })
  const trend = [
    point(54, 0.4), point(3, 0), point(0, 0.3), point(-3, 1), point(60, 1),
    point(6, 0.99, 0), point(9, 1.2), point(12, -1), point(15, "0.9"), point(18, 0.5, -1),
    point(54, null), null, { at: "bad", value: 1, samples: 8 },
  ]
  const { value } = await authenticate({ modelStatus: () => Response.json({
    updated_at: at(61), models: [
      { name: "gpt-6.3-astra", trend: [point(57, 1)], tiers: { new: { trend }, other: { trend } } },
      { name: "gemini-4-neon-high", service: { trend }, tiers: { new: { trend } } },
    ],
  }) })
  const [gpt, service] = value.modelMetrics
  assert.equal(gpt.trend, undefined)
  assert.deepEqual(Object.keys(gpt.tiers), ["new"])
  assert.equal(service.tiers, undefined)
  const points = gpt.tiers.new.trend
  assert.deepEqual(points.map(p => p.at), Array.from({ length: 20 }, (_, i) => at(i * 3)))
  assert.deepEqual(points[0], { at: at(0), value: 0.3, samples: 10 })
  assert.equal(points[1].value, 0)
  assert.equal(points[2].samples, 0)
  assert.ok(points.slice(2, 18).every(p => p.value === null))
  assert.equal(points[18].value, 0.4)
  assert.deepEqual(points[19], { at: at(57), value: null, samples: null })
  assert.ok(!JSON.stringify(value.modelMetrics).includes("discard"))
})

test("两种令牌都缺失时保留未登录分类且不发出请求", async () => {
  const result = await authenticate({ access: false, refresh: false })
  assert.deepEqual(result.value, { loginState: "missing" })
  assert.deepEqual(result.requests, [])
})

test("仅保留刷新令牌时可以续期后重新核验账号", async () => {
  const result = await authenticate({ access: false })
  assert.equal(result.value.owner.data.id, 17)
  assert.equal(result.storage.get("auth_token"), result.renewed)
  assert.equal(result.requests.filter(request => request.path === "/api/v1/auth/me").length, 2)
})

test("初次核验 401 后刷新返回 403 会明确显示刷新阶段与状态", async () => {
  const result = await authenticate({ renew: () => new Response("blocked", { status: 403 }) })
  assert.equal(result.value.ownerStatus, 401)
  assert.deepEqual(result.value.auth, { accessPresent: true, refreshPresent: true, refreshResult: "rejected", refreshStatus: 403 })
  const message = await accountError(result.value)
  assert.match(message, /刷新登录请求被官网拒绝/)
  assert.match(message, /刷新接口 HTTP 403/)
  for (const secret of [result.previous, result.renewed, result.refreshValue]) assert.equal(message.includes(secret), false)
})

test("刷新令牌缺失与刷新网络异常分别报告且隐藏异常正文", async () => {
  const missing = await authenticate({ refresh: false, renew: () => { throw new Error("not reached") } })
  assert.equal(missing.value.auth.refreshResult, "missing")
  assert.match(await accountError(missing.value), /未保存刷新令牌/)
  const sensitive = randomUUID()
  const failed = await authenticate({ renew: () => { throw new Error(sensitive) } })
  assert.equal(failed.value.auth.refreshResult, "network")
  const message = await accountError(failed.value)
  assert.match(message, /网络错误/)
  assert.equal(message.includes(sensitive), false)
  assert.equal(JSON.stringify(failed.value).includes(sensitive), false)
})

test("刷新接口的无效 JSON、缺少令牌和应用层失败均不会冒充刷新成功", async () => {
  for (const [renew, expected] of [
    [() => new Response("invalid response"), "invalid"],
    [() => Response.json({ code: 0, data: {} }), "invalid"],
    [({ renewed }) => Response.json({ code: 401, data: { access_token: renewed } }), "application"],
  ]) {
    const result = await authenticate({ renew })
    assert.equal(result.value.auth.refreshResult, expected)
    assert.equal(result.storage.get("auth_token"), result.previous)
    assert.match(await accountError(result.value), /刷新接口/)
  }
})

test("刷新成功而新令牌仍返回 401 时报告二次核验失败", async () => {
  const result = await authenticate({
    rejectNew: true,
    renew: ({ renewed }) => Response.json({ code: 0, data: { access_token: renewed } }),
  })
  assert.equal(result.value.auth.refreshResult, "accepted")
  assert.equal(result.value.auth.refreshStatus, 200)
  assert.equal(result.requests.filter(request => request.path === "/api/v1/auth/refresh").length, 1)
  assert.match(await accountError(result.value), /使用新令牌核验账号仍被拒绝/)
})

test("交互登录阶段等待官网轮换令牌，读取器不抢用刷新令牌", async () => {
  const waiting = await authenticate({ readerRefresh: false, renew: () => assert.fail("读取器不应刷新") })
  assert.equal(waiting.value.ownerStatus, 401)
  assert.equal(waiting.requests.some(request => request.path === "/api/v1/auth/refresh"), false)
  const rotated = await authenticate({
    readerRefresh: false, websiteRotation: true, renew: () => assert.fail("官网已完成令牌轮换"),
  })
  assert.equal(rotated.value.owner.data.id, 17)
  assert.equal(rotated.requests.filter(request => request.path === "/api/v1/auth/me").length, 2)
  assert.equal(rotated.requests.some(request => request.path === "/api/v1/auth/refresh"), false)
})

test("刷新 401 只接受固定服务端错误码，敏感原文留在本机", async () => {
  for (const [code, expected] of [
    ["REFRESH_TOKEN_INVALID", /无效或已被轮换/],
    ["SESSION_BINDING_MISMATCH", /登录环境发生变化/],
    ["REFRESH_TOKEN_EXPIRED", /刷新令牌已过期/],
    ["untrusted-code", /刷新登录请求被官网拒绝/],
  ]) {
    const secret = randomUUID()
    const result = await authenticate({ renew: () => Response.json({ code, message: secret }, { status: 401 }) })
    const message = await accountError(result.value)
    assert.match(message, expected)
    assert.equal(message.includes(secret), false)
    assert.equal(message.includes("untrusted-code"), false)
  }
})

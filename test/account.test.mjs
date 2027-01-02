import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { modelRows, usageCard, webAccount } from "../account.mjs"
import { availableRoutes, WebError } from "../routes.mjs"
import plugin from "../index.mjs"
import { publicModels } from "../models.mjs"

const quality = { pass_rate_pct: 66.6667, passed: 4, judged: 6, concurrency: 2, concurrency_max: 32 }
const stats = {
  today_requests: 80, total_requests: 1276, today_actual_cost: 0.003456, total_actual_cost: 4.2,
  today_cost: 20, total_cost: 30, today_tokens: 205001, total_tokens: 2200191, average_duration_ms: 642.5,
}
const fields = card => Object.fromEntries(card.windows.map(w => [w.name, w.display]))
const modelLines = card => card.windows.filter(item => item.name === "可用模型").map(item => item.display)
const account = () => ({ access: randomUUID(), metadata: { pirtenProfile: randomUUID(), pirtenOwner: randomUUID() } })

test("合并账号只有一张汇总卡，统计失败时保留带时间的快照和全部模型凭据", async () => {
  const data = fixture()
  data.quality = { ...quality, tier: "S" }
  data.routes[0].name = "Gemini 4 Neon"
  data.modelMetrics = publicModels([{ name: "gemini-4-neon-high", status: "healthy" }])
  let fail = false
  const web = webAccount({
    chromeImport: loginWith(data, data.routes, true),
    dashboard: async ({ owner }) => {
      if (fail) throw new WebError("HTTP 401，刷新令牌已过期")
      return { owner, quality, stats }
    },
  })
  const saved = await (await web.chromeMethod.authorize()).callback()
  const before = JSON.stringify(saved)
  const card = await web.usage(() => saved)
  assert.equal(card.plan, "Pirten · 账号统计")
  assert.equal(saved.metadata.plan, card.plan)
  assert.deepEqual(card.windows, usageCard(data).windows)
  assert.deepEqual(modelLines(card), [])
  assert.equal(saved.pirten.routes.length, 2)
  assert.ok(saved.pirten.routes.every(route => !route.models?.length))
  assert.equal(card.windows.filter(item => item.name === "通过率").length, 1)
  assert.equal(fields(card)["合格 / 已判会话"], "4 / 6")
  assert.doesNotMatch(JSON.stringify(card), /线路|倍率|×/)
  for (const route of data.routes) assert.equal(JSON.stringify(card).includes(route.key), false)
  fail = true
  const expired = await web.usage(() => saved, null, { asked: true })
  assert.equal(expired.signIn, "kept")
  assert.match(fields(expired)["质量与用量"], /401/)
  assert.ok(fields(expired)["登录时快照"])
  assert.doesNotMatch(JSON.stringify(expired), /线路|倍率|×/)
  assert.equal(fields(expired)["合格 / 已判会话"], "4 / 6")
  assert.equal(fields(card).账号档位, "S 档")
  assert.equal(fields(expired).账号档位, undefined)
  assert.deepEqual(expired.windows.slice(2), card.windows.filter(item => item.name !== "账号档位"))
  assert.equal(JSON.stringify(saved), before)
})

test("网页用量卡按五行双列排序，使用实际消费和账号通过率，所有项均为文本", () => {
  const card = usageCard({ quality, stats })
  assert.deepEqual(card.windows.map(item => [item.name, item.display]), [
    ["通过率", "66.7%"], ["合格 / 已判会话", "4 / 6"],
    ["并发上限", "2 / 32"], ["平均响应", "643 ms"],
    ["今日请求", "80"], ["累计请求", "1,276"],
    ["今日消费", "$0.0035"], ["累计消费", "$4.2000"],
    ["今日 Token", "205,001"], ["累计 Token", "2,200,191"],
  ])
  assert.deepEqual(card.actions, [])
  assert.ok(card.windows.every(w => w.aside && !Object.hasOwn(w, "used")))
})

test("进行中会话随账号统计刷新，零值正常显示，历史快照不冒充当前计数", async () => {
  const data = fixture()
  data.quality = { ...quality, in_progress: 3 }
  let live = 0
  const web = webAccount({
    chromeImport: loginWith(data, data.routes, true),
    dashboard: async ({ owner }) => {
      if (live === null) throw new WebError("刷新失败")
      return { owner, quality: { ...quality, in_progress: live }, stats }
    },
  })
  const saved = await (await web.chromeMethod.authorize()).callback()
  const read = asked => web.usage(() => saved, null, { asked })
  const initial = await read(false)
  assert.deepEqual(initial.windows[2], { name: "进行中会话", display: "3", aside: true })
  assert.deepEqual(initial.windows.filter(w => w.name !== "进行中会话"), usageCard({ quality, stats }).windows)
  assert.equal(fields(await read(true)).进行中会话, "0")
  assert.equal(fields(await read(false)).进行中会话, "0")
  for (live of [undefined, -1, 1.5, "3", null]) {
    const card = await read(true)
    assert.equal(fields(card).进行中会话, undefined)
    assert.equal(fields(card)["合格 / 已判会话"], "4 / 6")
    if (live === null) assert.ok(fields(card).登录时快照)
  }
})

test("账号与各模型使用同一档位，正常率和样本量来自该档，刷新不会叠加", async () => {
  const data = fixture()
  const ids = ["gpt-6.3-astra", "gpt-6.2-sol", "gemini-4-neon-high"]
  data.routes[0].models = ids.slice(0, 2).map(id => ({ id }))
  data.routes[1].models = [{ id: ids[2] }, { id: ids[0] }]
  data.stats = { ...stats, average_duration_ms: 11785 }
  data.quality = { ...quality, tier: "A" }
  data.modelMetrics = publicModels([
    { name: ids[2], status: "healthy", ttft_ms: 6493, speed: 81.6, service: true,
      degraded_1h: 0, normal_1h: 1, samples: 65, tiers: { A: { degraded_1h: 0, samples: 65 } } },
    { name: ids[0], status: "unstable", ttft_ms: 6240, speed: 56.1, degraded_1h: 0.73, normal_1h: 0.27, samples: 800000,
      tiers: { A: { degraded_1h: 0.1, normal_1h: 0.9, samples: 419984 }, B: { degraded_1h: 0.7, samples: 4 } } },
    { name: ids[1], status: "unstable", tiers: { A: { degraded_1h: 0, normal_1h: 0, samples: 0 } } },
    { name: "claude-other", status: "healthy", samples: 30 },
  ])
  const web = webAccount({ chromeImport: loginWith(data, data.routes, true) })
  const saved = await (await web.chromeMethod.authorize()).callback()
  const card = await web.usage(() => saved)
  assert.equal(fields(card).账号档位, "A 档")
  assert.equal(JSON.parse(saved.metadata.pirtenSnapshot).quality.tier, undefined)
  const overview = card.windows.filter(item => item.name !== "可用模型")
  assert.deepEqual(overview, usageCard(data).windows)
  assert.equal(fields(card).平均响应, "11.79 s")
  assert.deepEqual(modelLines(card), [
    "gpt-6.3-astra · 波动 · 首字 6.24 s · 速度 56.1 t/s · 近 1h 降智率 10.0% · 正常率 90.0% · 样本 419,984",
    "gpt-6.2-sol · 波动 · 首字 — · 速度 — · 近 1h 降智率 暂无样本 · 正常率 — · 样本 0",
    "gemini-4-neon-high · 正常 · 首字 6.49 s · 速度 81.6 t/s · 近 1h 降智率 —（暂无分档数据）",
  ])
  assert.equal(card.windows.length, 14)
  assert.deepEqual(await web.usage(() => saved), card)
  assert.equal(card.windows.length, 14)
  assert.doesNotMatch(JSON.stringify(card), /claude-other|线路|倍率/)
  for (const route of data.routes) assert.ok(!JSON.stringify(card).includes(route.key))
  assert.ok(card.windows.every(item => item.aside && item.used === undefined))
})

test("两个账号并行刷新时按各自档位取数，手动刷新切档不影响另一账号的缓存", async () => {
  const first = account()
  const second = account()
  const { routes } = fixture()
  routes[0].name = "Gemini 4 Neon"
  routes[0].models = [{ id: "gemini-4-neon-high" }]
  routes[1].models = [{ id: "gpt-6.2-sol" }]
  first.pirten = { routes }
  second.pirten = { routes: [{ ...routes[0], modelSource: "status" }, routes[1]] }
  let firstTier = "S"
  const tiers = {
    S: { degraded_1h: 0, normal_1h: 1, samples: 23 },
    B: { degraded_1h: 0.125, normal_1h: 0.875, samples: 8 },
    new: { degraded_1h: 0.5, normal_1h: 0.5, samples: 2 },
  }
  const web = webAccount({ dashboard: async ({ owner }) => ({
    owner, quality: { ...quality, tier: owner === first.metadata.pirtenOwner ? firstTier : "B" }, stats,
    modelMetrics: publicModels([
      { name: "gemini-4-neon-high", status: "healthy" },
      { name: "gpt-6.2-sol", status: "unstable", tiers },
    ]),
  }) })
  const [one, two] = await Promise.all([web.usage(() => first), web.usage(() => second)])
  assert.equal(modelLines(one).length, 2)
  assert.equal(fields(one).账号档位, "S 档")
  assert.equal(fields(two).账号档位, "B 档")
  assert.match(modelLines(one)[1], / · 近 1h 降智率 0\.0% · 正常率 100\.0% · 样本 23$/)
  assert.equal(modelLines(two).length, 1)
  assert.match(modelLines(two)[0], / · 近 1h 降智率 12\.5% · 正常率 87\.5% · 样本 8$/)
  assert.doesNotMatch(modelLines(two)[0], /官网分组匹配/)
  firstTier = "new"
  const refreshed = await web.usage(() => first, null, { asked: true })
  assert.equal(fields(refreshed).账号档位, "待定档")
  assert.equal(modelLines(refreshed)[1], "gpt-6.2-sol · 波动 · 首字 — · 速度 — · 近 1h 降智率 50.0% · 正常率 50.0% · 样本 2")
  firstTier = undefined
  const missing = await web.usage(() => first, null, { asked: true })
  assert.equal(fields(missing).账号档位, undefined)
  assert.match(modelLines(missing)[1], /档位未知/)
  assert.doesNotMatch(modelLines(missing)[1], /%/)
  assert.deepEqual(await web.usage(() => second), two)
  for (const card of [one, two, refreshed, missing]) {
    assert.deepEqual(card.windows.filter(item => !["可用模型", "账号档位"].includes(item.name)), usageCard({ quality, stats }).windows)
  }
})

test("目录拒绝或模型名含有线路密钥时，账号行隐藏相关模型", () => {
  const { routes } = fixture()
  const metrics = publicModels([{ name: "gpt-6.2-sol", status: "healthy" }])
  const denied = { ...routes[0], name: "OpenAI", modelSource: "denied", models: [{ id: "gpt-6.2-sol" }] }
  assert.deepEqual(modelRows([denied], metrics), [])
  assert.deepEqual(modelRows([{ ...denied, modelSource: "status" }], metrics), [])
  routes[0].models = [{ id: "gpt-" + routes[1].key }, { id: "gpt-6.2-sol" }]
  const rows = modelRows(routes, metrics)
  assert.equal(rows.length, 1)
  assert.match(rows[0].display, /^gpt-6.2-sol /)
  assert.ok(!JSON.stringify(rows).includes(routes[1].key))
})

test("官网模型分档数据缺失或越界时不显示虚假的零下降率", () => {
  assert.deepEqual(publicModels([
    null, { name: "unknown" }, { name: "gpt-6.2-sol", status: "unknown", speed: -1,
      tiers: { C: { degraded_1h: -0.1, normal_1h: 101, samples: -2 }, fake: { samples: 1 }, S: null } },
  ]), [{ id: "gpt-6.2-sol" }])
})

test("只显示官网确认的档位，忽略预览和未知字段，暂停续额与待定档分开显示", () => {
  const label = quality_tier => fields(usageCard({ quality: { ...quality, quality_tier }, stats })).账号档位
  assert.equal(label({ tier: "C", active: true }), "C 档")
  assert.equal(label({ tier: "new", active: true }), "待定档")
  assert.equal(label({ tier: "paused", active: true }), "暂停续额")
  assert.equal(label({ tier: "S", active: false }), undefined)
  for (const tier of ["all", "unknown", "constructor", ["B"], null]) {
    assert.equal(label({ tier, active: true }), undefined)
  }
})

test("独立密钥共享公开模型缓存，按各自用量返回的档位展示数据", async () => {
  const id = "gpt-6.3-astra"
  const at = "2026-12-01T00:57:00Z"
  let current = "A"
  let reads = 0
  const web = webAccount({ fetchImpl: async url => {
    if (url.endsWith("/v1/usage")) {
      return Response.json({ usage: { quality_tier: { tier: current }, today: { requests: 1 } } })
    }
    reads++
    return Response.json({ updated_at: "2026-12-01T01:00:45Z", models: [{ name: id, tiers: {
      A: { degraded_1h: 0.05, normal_1h: 0.95, samples: 20, trend: [{ at, value: 0.1, samples: 10 }] },
      B: { degraded_1h: 0.2, normal_1h: 0.8, samples: 5, trend: [{ at, value: 0, samples: 0 }] },
    } }] })
  } })
  const read = () => web.usage(() => ({ key: randomUUID(), pirten: { models: [{ id }] } }))
  const one = await read()
  assert.equal(fields(one).账号档位, "A 档")
  assert.equal(fields(one)["最新 3 分钟"], "A 档 · 10.0%")
  assert.match(modelLines(one)[0], / · 近 1h 降智率 5\.0% .*样本 20$/)
  current = "B"
  const two = await read()
  assert.equal(fields(two).账号档位, "B 档")
  assert.equal(fields(two)["近 1h 降智率趋势"], "暂无样本")
  assert.equal(fields(two)["最新 3 分钟"], "B 档 · 暂无样本")
  assert.match(modelLines(two)[0], / · 近 1h 降智率 20\.0% .*样本 5$/)
  assert.equal(reads, 1)
})

test("多个模型分开绘制趋势，缺测处留空，最新一格既不补零也不沿用上一个点", () => {
  const ids = ["gpt-6.3-astra", "gpt-6.2-sol"]
  const routes = [{ id: "single", models: ids.map(id => ({ id })) }]
  const at = minute => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()
  const trend = [{ at: at(54), value: 1, samples: 6 }, { at: at(0), value: 0, samples: 2 }]
  const metrics = publicModels([
    { name: ids[0], tiers: { A: { trend } } },
    { name: ids[1], tiers: { A: { trend: [{ at: at(57), value: 0.0002, samples: 5000 }] } } },
  ], at(62))
  const rows = modelRows(routes, metrics, "A").filter(w => w.name !== "可用模型")
  assert.deepEqual(rows.map(w => w.name), [
    "近 1h 降智率趋势 · gpt-6.3-astra", "最新 3 分钟", "近 1h 降智率趋势 · gpt-6.2-sol", "最新 3 分钟",
  ])
  assert.equal(rows[0].display, "⡀" + "\u2800".repeat(8) + "⡇")
  assert.equal(rows[1].display, "A 档 · —")
  assert.equal(rows[3].display, "A 档 · 0.020%")
  assert.ok(modelRows(routes, metrics, "S").every(w => w.name === "可用模型"))
})

test("公开统计缺少一个模型时后续模型仍对齐，极小非零比率和零值可区分", () => {
  const data = fixture()
  data.routes[0].models = [{ id: "gpt-6.3-astra" }, { id: "gpt-6.2-sol" }]
  data.modelMetrics = publicModels([{ name: "gpt-6.2-sol", status: "healthy", tiers: {
    C: { degraded_1h: 0.0002, samples: 5_000 },
    B: { degraded_1h: 0.000001, samples: 1_000_000 },
    S: { degraded_1h: 0, normal_1h: 1, samples: -1 },
  } }])
  const rows = modelRows(data.routes, data.modelMetrics, "C")
  assert.equal(rows.length, 2)
  assert.match(rows[0].display, /gpt-6.3-astra · Responses .* · 近 1h 降智率 —（暂无分档数据）$/)
  assert.match(rows[1].display, /gpt-6.2-sol · 正常 .* · 近 1h 降智率 0\.020% .*样本 5,000$/)
  assert.match(modelRows(data.routes, data.modelMetrics, "B")[1].display, / · 近 1h 降智率 <0\.001%/)
  assert.match(modelRows(data.routes, data.modelMetrics, "S")[1].display, / · 近 1h 降智率 — · 正常率 — · 样本 —$/)
  assert.doesNotMatch(modelRows(data.routes, data.modelMetrics, "A")[1].display, /%|5,000/)
})

test("未判卷、零值、缺字段和部分加载失败可以区分", () => {
  const card = usageCard({ quality: { passed: 0, judged: 0 }, stats: { today_requests: 0, total_actual_cost: 0 } })
  const missing = fields(card)
  assert.equal(missing.通过率, "统计中")
  assert.equal(missing["合格 / 已判会话"], "0 / 0")
  assert.equal(missing.今日请求, "0")
  assert.equal(missing.累计请求, "—")
  assert.equal(missing.今日消费, "—")
  assert.equal(missing.累计消费, "$0.0000")
  assert.equal(missing.平均响应, "—")
  assert.equal(fields(usageCard({ quality: { pass_rate_pct: 0, judged: 2 } })).通过率, "0.0%")
  assert.equal(fields(usageCard({ stats: { average_duration_ms: 0 } })).平均响应, "0 ms")
  assert.match(fields(usageCard({ stats })).会话质量, /刷新/)
  assert.match(fields(usageCard({ quality })).用量, /刷新/)
})

test("普通浏览器绑定的 API Key 可查询密钥用量并打开官网质量页", async () => {
  const urls = []
  const { auth } = await plugin({}, { fetch: async url => {
    urls.push(url)
    return Response.json({ usage: { total: { requests: 8 } } })
  } })
  assert.deepEqual(auth.methods.map(m => m.type), ["api", "oauth"])
  assert.match(auth.methods[1].label, /Chrome 临时身份/)
  assert.match(auth.methods[0].prompts[0].message, /https:\/\/free\.pirten\.com\/keys/)
  assert.ok((await auth.usage(() => null)).error)
  const saved = await auth.methods[0].authorize({ apiKey: randomUUID() })
  const result = await auth.usage(() => saved)
  assert.deepEqual(urls, ["https://free.pirten.com/v1/usage"])
  assert.equal(fields(result).平均响应, "—")
  assert.equal(fields(result).累计请求, "8")
  assert.deepEqual(await auth.action(() => saved, null, { id: "quality" }), { url: "https://free.pirten.com/quality" })
})

test("自定义网关的密钥不会用于官网用量查询", async () => {
  let calls = 0
  const { auth } = await plugin({}, { baseUrl: "https://example.org/v1", fetch: async () => { calls++ } })
  for (const metadata of [undefined, { pirtenLogin: "system-browser" }]) {
    const card = await auth.usage(() => ({ access: randomUUID(), metadata }))
    assert.match(fields(card).用量, /自定义网关/)
  }
  assert.equal(calls, 0)
})

function fixture() {
  const routes = availableRoutes([
    { status: "active", group_id: 100, group_name: "线路 A", rate_multiplier: 1.5, name: "开发", key: randomUUID() },
    { status: "active", group_id: 101, group_name: "线路 B", rate_multiplier: 0, name: "编程", key: randomUUID() },
  ])
  return { owner: randomUUID(), profile: randomUUID(), quality, stats, routes }
}

function loginWith(result, route, keep) {
  return async ({ connect }) => ({ method: "auto", callback: () => connect(result, route, keep) })
}

test("旧版单线路身份保留分组和零倍率，卡片只展示账号统计", async t => {
  const data = fixture()
  const [other, selected] = data.routes
  const previous = { key: selected.key }
  let calls = 0
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const web = webAccount({
    chromeOpen(options) {
      assert.equal(options.signal, t.signal)
      assert.equal(options.account, previous)
      return loginWith(data, selected, true)(options)
    },
    dashboard: async ({ owner }) => {
      calls++
      return { owner, quality, stats: { ...stats, today_requests: 53 } }
    },
  })
  const start = await web.chromeMethod.authorize({}, { signal: t.signal, account: previous })
  assert.equal(start.method, "auto")
  const saved = start.callback()
  assert.equal(saved.type, "success")
  assert.equal(saved.access, selected.key)
  assert.equal(saved.refresh, "")
  assert.doesNotMatch(saved.accountId, /线路 B/)
  assert.deepEqual(saved.metadata, {
    pirtenLogin: "chrome-temporary", pirtenProfile: data.profile, pirtenOwner: data.owner,
    pirtenRoute: selected.id, pirtenRouteName: selected.name, pirtenRate: "0",
  })
  assert.ok(!JSON.stringify(saved).includes(other.key))
  assert.equal(web.same(saved, previous), false)
  now += 59_999
  const card = await web.usage(() => saved)
  assert.equal(calls, 0)
  assert.equal(card.plan, "Pirten · 账号统计")
  assert.deepEqual(card.windows, usageCard(data).windows)
  assert.deepEqual(await web.action(() => saved, null, { id: "quality" }), { url: "https://free.pirten.com/quality" })
  now++
  assert.equal(fields(await web.usage(() => saved)).今日请求, "53")
  assert.equal(calls, 1)
})

test("账号与线路共同确定身份，换密钥、配置或保存方式可保留原账号 ID", async () => {
  const data = fixture()
  const [route, other] = data.routes
  async function login(result, selected, account) {
    const web = webAccount({ chromeOpen: loginWith(result, selected, !account) })
    const start = await web.chromeMethod.authorize({}, { account })
    return start.callback()
  }
  const first = await login(data, route)
  const rotated = { ...route, key: randomUUID() }
  const repeat = await login({ ...data, profile: randomUUID() }, rotated)
  assert.equal(repeat.accountId, first.accountId)
  const old = { ...first, accountId: "Pirten · 旧分组 · 12345678-abcd1234" }
  const renewed = await login(data, { ...rotated, name: "新分组" }, old)
  assert.equal(renewed.accountId, old.accountId)
  const { same } = webAccount()
  assert.equal(same(old, renewed), true)
  assert.equal(same(renewed, { key: rotated.key }), false)
  const second = await login(data, { ...other, key: route.key })
  const third = await login({ ...data, owner: randomUUID() }, route)
  for (const different of [second, third]) {
    assert.notEqual(different.accountId, first.accountId)
    assert.equal(same(first, different), false)
  }
})

test("手动密钥与官网账号分别保存，主密钥和其他线路均不会覆盖账号", async () => {
  const data = fixture()
  const web = webAccount({ chromeImport: loginWith(data, data.routes, true) })
  const website = await (await web.chromeMethod.authorize()).callback()
  const { auth } = await plugin()
  assert.match(website.accountId, /^Pirten · 网页账号 /)
  const overwritten = { type: "api", key: website.access, accountId: "Pirten · 账号 " + data.owner.slice(0, 12) }
  assert.notEqual(overwritten.accountId, website.accountId)
  assert.equal(auth.same(overwritten, website), false)
  const keys = []
  for (const route of data.routes) {
    const login = await auth.methods[0].authorize({ apiKey: route.key })
    const stored = { type: "api", key: login.key }
    for (const manual of [login, stored, { access: login.key, metadata: { pirtenLogin: "system-browser" } }]) {
      assert.equal(auth.same(website, manual), false)
      assert.equal(auth.same(manual, website), false)
      assert.equal(auth.same(manual, stored), true)
    }
    keys.push(stored)
  }
  assert.ok(!auth.same(keys[0], keys[1]))
  assert.equal(auth.same(website, { ...website, access: keys[1].key }), true)
})

test("旧记录缺少线路 ID 时按密钥匹配，同账号不同密钥各自保留", () => {
  const { same } = webAccount()
  const legacy = account()
  const other = { ...legacy, access: randomUUID() }
  const routed = { ...legacy, metadata: { ...legacy.metadata, pirtenRoute: randomUUID() } }
  assert.equal(same(legacy, { key: legacy.access, metadata: legacy.metadata }), true)
  assert.equal(same(legacy, routed), true)
  assert.equal(same(legacy, other), false)
  assert.equal(same(other, routed), false)
  assert.equal(same(legacy, { ...account(), access: legacy.access }), false)
  assert.equal(same({ metadata: legacy.metadata }, { metadata: legacy.metadata }), false)
})

test("关闭身份后仅保留带时间的数字快照，实时密钥用量独立更新", async () => {
  const data = fixture()
  const [selected, other] = data.routes
  data.quality = { ...quality, extra: other.key, id: 81 }
  data.stats = { ...stats, extra: other.key, today_requests: 0 }
  const reads = []
  const web = webAccount({
    chromeOpen: loginWith(data, selected, false),
    fetchImpl: async (url, init) => {
      reads.push([url, init.headers.authorization])
      return Response.json({ usage: { today: { requests: reads.length } } })
    },
  })
  const before = Date.now()
  const saved = (await web.chromeMethod.authorize()).callback()
  assert.equal(saved.access, selected.key)
  assert.equal(saved.metadata.pirtenRate, "1.5")
  assert.ok(!Object.hasOwn(saved.metadata, "pirtenProfile"))
  for (const value of [data.profile, selected.key, other.key]) assert.ok(!JSON.stringify(saved.metadata).includes(value))
  const snapshot = JSON.parse(saved.metadata.pirtenSnapshot)
  assert.ok(snapshot.at >= before && snapshot.at <= Date.now())
  assert.deepEqual(snapshot, {
    at: snapshot.at, quality,
    stats: {
      today_requests: 0, total_requests: 1276, today_actual_cost: 0.003456, total_actual_cost: 4.2,
      today_tokens: 205001, total_tokens: 2200191, average_duration_ms: 642.5,
    },
  })
  for (const n of [1, 2]) {
    const card = await web.usage(() => saved, null, { asked: n === 2 })
    assert.equal(card.plan, "Pirten · 账号快照与当前密钥")
    const display = fields(card)
    assert.equal(display.账号快照, new Date(snapshot.at).toLocaleString("zh-CN", { hour12: false }))
    for (const item of usageCard(data).windows) assert.equal(display["账号 · " + item.name], item.display)
    assert.equal(display["当前密钥 · 今日请求"], String(n))
    assert.deepEqual(reads[n - 1], ["https://free.pirten.com/v1/usage", "Bearer " + selected.key])
  }
})

test("快照整组缺失时提示重新登录，保留另一组的零值和实时密钥用量", async () => {
  const data = fixture()
  for (const [quality, stats, missing, present, value] of [
    [undefined, { today_requests: 0, average_duration_ms: 0 }, "会话质量", "平均响应", "0 ms"],
    [{ pass_rate_pct: 0 }, {}, "用量", "通过率", "0.0%"],
  ]) {
    const web = webAccount({
      chromeOpen: loginWith({ ...data, quality, stats }, data.routes[0], false),
      fetchImpl: async () => Response.json({ usage: { total: { requests: 8 } } }),
    })
    const saved = (await web.chromeMethod.authorize()).callback()
    const card = await web.usage(() => saved, null, { asked: true })
    const display = fields(card)
    assert.match(display["账号 · " + missing], /未获取.*重新登录/)
    assert.equal(display["账号 · " + present], value)
    assert.equal(display["当前密钥 · 累计请求"], "8")
  }
})

test("快照丢弃非数值字段，损坏的快照仍可读取当前密钥用量", async () => {
  const data = fixture()
  const selected = data.routes[1]
  data.quality = { passed: selected.key, judged: 0, pass_rate_pct: NaN }
  data.stats = { total_actual_cost: Infinity, today_tokens: -2, average_duration_ms: 0 }
  const web = webAccount({
    chromeOpen: loginWith(data, selected, false),
    fetchImpl: async () => Response.json({ usage: { total: { requests: 8 } } }),
  })
  const saved = (await web.chromeMethod.authorize()).callback()
  const snapshot = JSON.parse(saved.metadata.pirtenSnapshot)
  assert.deepEqual(snapshot.quality, { judged: 0 })
  assert.deepEqual(snapshot.stats, { average_duration_ms: 0 })
  for (const corrupt of ["{", JSON.stringify({ at: snapshot.at, fields: { 请求: selected.key } })]) {
    saved.metadata.pirtenSnapshot = corrupt
    const card = await web.usage(() => saved)
    assert.equal(card.plan, "Pirten · 当前 API Key")
    assert.equal(fields(card).累计请求, "8")
    assert.ok(!JSON.stringify(card).includes(selected.key))
  }
})

test("v0.7 已绑定密钥继续查询网关用量，旧卡片的链接仍限于官网固定页面", async () => {
  const keys = [randomUUID(), randomUUID()]
  const reads = []
  const { auth } = await plugin({}, { fetch: async (url, init) => {
    const headers = new Headers(init.headers)
    reads.push([url, init.method, init.redirect, init.credentials, headers.get("authorization"), headers.has("cookie")])
    return Response.json({ usage: {
      today: { requests: reads.length, actual_cost: 0, cost: 80, total_tokens: 1532 },
      total: { requests: 7, actual_cost: 0.12345, total_tokens: 5027 },
      average_duration_ms: 415,
    } })
  } })
  for (const [i, key] of keys.entries()) {
    const get = () => ({ type: "api", key, metadata: { pirtenLogin: "system-browser" } })
    const result = await auth.usage(get)
    assert.deepEqual(fields(result), {
      "今日请求": String(i + 1), "累计请求": "7", "今日消费": "$0.0000", "累计消费": "$0.1235",
      "今日 Token": "1,532", "累计 Token": "5,027", "平均响应": "415 ms",
    })
    assert.deepEqual(reads[i], ["https://free.pirten.com/v1/usage", "GET", "manual", "omit", "Bearer " + key, false])
    assert.deepEqual(result.actions, [])
    for (const id of ["quality", "dashboard", "usage-today", "usage-total", "model-status"]) {
      const path = id.startsWith("usage-") ? "usage" : id
      assert.deepEqual(await auth.action(get, null, { id }), { url: "https://free.pirten.com/" + path })
    }
    await assert.rejects(auth.action(get, null, { id: "../login" }), /不支持/)
    await assert.rejects(auth.action(() => null, null, { id: "quality" }), /不支持/)
  }
  assert.equal(reads.length, 2)
})

test("网关用量缺失、重定向或离线时提示前往官网，避免误报零用量", async () => {
  const key = randomUUID()
  const get = () => ({ key, metadata: { pirtenLogin: "system-browser" } })
  for (const fetchImpl of [
    async () => Response.redirect("https://example.org"),
    async () => new Response("<html></html>"),
    async () => Response.json({ usage: {} }),
    async () => new Response(key, { status: 403 }),
    async () => { throw new Error(key) },
  ]) {
    const web = webAccount({ fetchImpl })
    const card = await web.usage(get)
    assert.equal(card.error, undefined)
    assert.equal(card.windows.length, 1)
    assert.match(card.windows[0].display, /Pirten 官网/)
    assert.deepEqual(card.actions, [])
    assert.ok(!JSON.stringify(card).includes(key))
  }
  const partial = webAccount({ fetchImpl: async () => Response.json({ data: { usage: { total: { requests: 0 } } } }) })
  assert.equal(fields(await partial.usage(get)).累计请求, "0")
  await assert.rejects(partial.usage(get, null, { signal: AbortSignal.abort() }), { name: "AbortError" })
})

test("v0.8 身份读取时校验账号，过期或账号不符仍保留线路、操作与模型登录", async t => {
  const saved = account()
  Object.assign(saved.metadata, {
    pirtenLogin: "system-account", pirtenBrowser: "chrome", pirtenRoute: randomUUID(), pirtenRouteName: "原分组",
  })
  const { pirtenOwner: owner, pirtenProfile: profile } = saved.metadata
  const reads = []
  const web = webAccount({ dashboard: async options => {
    reads.push(options)
    if (reads.length === 2) return { owner: randomUUID(), quality, stats }
    if (reads.length === 3) throw new WebError("网页登录已失效")
    return { owner, quality, stats }
  } })
  const original = await web.usage(() => saved, null, { signal: t.signal })
  assert.deepEqual(reads[0], { profile, owner, signal: t.signal })
  assert.equal(original.plan, "Pirten · 账号统计")
  assert.deepEqual(original.windows, usageCard({ quality, stats }).windows)
  for (const [asked, expected] of [[true, /账号不一致/], [false, /失效/]]) {
    const card = await web.usage(() => saved, null, { asked })
    assert.equal(card.signIn, "kept")
    assert.equal(card.plan, original.plan)
    assert.deepEqual(card.actions, original.actions)
    assert.equal(card.windows.length, 1)
    assert.match(fields(card).质量与用量, expected)
  }
  assert.deepEqual(await web.usage(() => saved), original)
  assert.equal(reads.length, 4)
})

test("旧版其他浏览器的身份由原浏览器保管，原线路仍能查询密钥用量", async () => {
  const saved = account()
  Object.assign(saved.metadata, { pirtenLogin: "system-account", pirtenRouteName: "原线路", pirtenBrowser: "edge" })
  let reads = 0
  const web = webAccount({
    dashboard: async () => { reads++; return {} },
    fetchImpl: async () => Response.json({ usage: { today: { requests: 6 } } }),
  })
  const card = await web.usage(() => saved)
  assert.equal(reads, 0)
  assert.equal(card.signIn, "kept")
  assert.equal(card.plan, "Pirten · 当前 API Key")
  assert.match(fields(card).账号统计, /Chrome/)
  assert.equal(fields(card).今日请求, "6")
})

test("只缓存完整统计，手动刷新得到部分数据后下次重读，全零结果可缓存", async () => {
  const data = fixture()
  const zeros = source => Object.fromEntries(Object.keys(source).map(key => [key, 0]))
  const results = [
    { quality: {}, stats },
    { quality, stats: { ...stats, total_tokens: undefined } },
    { quality: { ...quality, pass_rate_pct: 101 }, stats },
    { quality: zeros(quality), stats: zeros(stats) },
  ]
  let reads = 0
  const web = webAccount({
    chromeOpen: loginWith(data, data.routes[0], true),
    dashboard: async ({ owner }) => ({ owner, ...results[reads++] }),
  })
  const saved = (await web.chromeMethod.authorize()).callback()
  const read = async asked => fields(await web.usage(() => saved, null, { asked }))
  assert.match((await read(true)).会话质量, /刷新/)
  assert.equal((await read())["今日 Token"], "205,001")
  assert.equal((await read()).通过率, "统计中")
  const full = await read()
  assert.equal(full.通过率, "0.0%")
  assert.equal(full.平均响应, "0 ms")
  assert.deepEqual(await read(), full)
  assert.equal(reads, 4)
})

test("并行读取按配置和账号合并，卡片隐藏线路标签，手动刷新绕过缓存", async () => {
  const one = account()
  const two = account()
  const shared = { ...one, metadata: { ...one.metadata, pirtenOwner: two.metadata.pirtenOwner } }
  const otherRoute = { ...one, metadata: { ...one.metadata, pirtenRouteName: "同账号其他线路", pirtenRate: "2" } }
  let calls = 0
  const web = webAccount({ dashboard: async ({ profile, owner }) => {
    calls++
    const count = profile === two.metadata.pirtenProfile ? 22 : owner === one.metadata.pirtenOwner ? 12 : 32
    return { owner, quality, stats: { ...stats, today_requests: count } }
  } })
  const read = saved => web.usage(() => saved)
  const [first, duplicate, another, reused] = await Promise.all([read(one), read(otherRoute), read(two), read(shared)])
  assert.deepEqual(first.windows, duplicate.windows)
  assert.equal(duplicate.plan, first.plan)
  assert.doesNotMatch(JSON.stringify(duplicate), /线路|倍率|×/)
  assert.equal(fields(first).今日请求, "12")
  assert.equal(fields(another).今日请求, "22")
  assert.equal(fields(reused).今日请求, "32")
  for (const saved of [one, shared, two]) await read(saved)
  assert.equal(calls, 3)
  await web.usage(() => one, null, { asked: true })
  assert.equal(calls, 4)
})

test("中止登录时跳过 Chrome，浏览器异常隐藏底层正文并保留模型凭据", async () => {
  const value = randomUUID()
  let calls = 0
  const failure = async () => { calls++; throw new Error(value) }
  const web = webAccount({ chromeOpen: failure, dashboard: failure })
  const cancelled = await web.chromeMethod.authorize({}, { signal: AbortSignal.abort() })
  assert.equal(cancelled.type, "failed")
  assert.match(cancelled.error, /取消/)
  assert.equal(calls, 0)
  const login = await web.chromeMethod.authorize()
  assert.equal(login.type, "failed")
  const saved = account()
  const usage = await web.usage(() => saved)
  assert.equal(usage.signIn, "kept")
  assert.ok(!JSON.stringify([login, usage]).includes(value))
  const { auth } = await plugin({}, { fetch: async (_url, init) => {
    assert.equal(init.headers.get("authorization"), "Bearer " + saved.access)
    assert.equal(init.headers.has("cookie"), false)
    return new Response("ok")
  } })
  const loader = await auth.loader(() => saved)
  assert.ok((await loader.fetch("https://free.pirten.com/v1/responses")).ok)
})

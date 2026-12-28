import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { usageCard, webAccount } from "../account.mjs"
import { availableRoutes, collectDashboard, loginKeys, selectKey, WebError } from "../browser.mjs"
import { startSystemLogin } from "../system-login.mjs"
import plugin from "../index.mjs"

const quality = { pass_rate_pct: 66.6667, passed: 4, judged: 6, concurrency: 2, concurrency_max: 32 }
const stats = {
  today_requests: 80, total_requests: 1276, today_actual_cost: 0.003456, total_actual_cost: 4.2,
  today_cost: 20, total_cost: 30, today_tokens: 205001, total_tokens: 2200191, average_duration_ms: 642.5,
}
const fields = card => Object.fromEntries(card.windows.map(w => [w.name, w.display]))
const account = () => ({ access: randomUUID(), metadata: { pirtenProfile: randomUUID(), pirtenOwner: randomUUID() } })

test("七项账号统计使用实际消费和官网通过率，均为信息项，不触发配额耗尽", () => {
  const card = usageCard({ quality, stats })
  assert.deepEqual(fields(card), {
    "通过率": "66.7%", "合格 / 已判会话": "4 / 6", "并发上限": "2 / 32",
    "请求": "今日 80 · 累计 1,276", "消费": "今日 $0.0035 · 累计 $4.2000",
    "Token": "今日 205,001 · 累计 2,200,191", "平均响应": "643 ms",
  })
  assert.ok(card.windows.every(w => w.aside && !Object.hasOwn(w, "used")))
})

test("未判卷、零值、缺字段和部分加载失败可以区分", () => {
  const missing = fields(usageCard({ quality: { passed: 0, judged: 0 }, stats: { today_requests: 0, total_actual_cost: 0 } }))
  assert.equal(missing.通过率, "统计中")
  assert.equal(missing["合格 / 已判会话"], "0 / 0")
  assert.equal(missing.请求, "今日 0 · 累计 —")
  assert.equal(missing.消费, "今日 — · 累计 $0.0000")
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
  assert.deepEqual(auth.methods.map(m => m.type), ["api", "oauth", "oauth"])
  assert.match(auth.methods[0].prompts[0].message, /https:\/\/free\.pirten\.com\/keys/)
  assert.match(auth.methods[1].label, /浏览器/)
  assert.ok((await auth.usage(() => null)).error)
  const saved = await auth.methods[0].authorize({ apiKey: randomUUID() })
  const result = await auth.usage(() => saved)
  assert.deepEqual(urls, ["https://free.pirten.com/v1/usage"])
  assert.equal(result.windows.length, 4)
  assert.equal(fields(result).请求, "今日 — · 累计 8")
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

function fixture(overrides = {}) {
  const routes = availableRoutes([
    { status: "active", group_id: 100, group_name: "线路 A", name: "开发", key: randomUUID() },
    { status: "active", group_id: 101, group_name: "线路 B", name: "编程", key: randomUUID() },
  ])
  return { owner: randomUUID(), family: "chrome", profile: randomUUID(), quality, stats, routes, discard() {}, ...overrides }
}

async function startAutomatic(start) {
  const first = await fetch(start.url)
  assert.equal(first.headers.get("refresh"), null)
  assert.match(await first.text(), /打开专用窗口自动读取线路/)
  const opened = await fetch(start.url, {
    method: "POST", headers: { origin: new URL(start.url).origin },
    body: new URLSearchParams({ mode: "auto" }), redirect: "manual",
  })
  assert.equal(opened.status, 303)
  assert.equal(opened.headers.get("location"), new URL(start.url).pathname)
}

async function picker(start) {
  await startAutomatic(start)
  const next = await fetch(start.url)
  assert.equal(next.headers.get("cache-control"), "no-store")
  assert.match(next.headers.get("content-security-policy"), /form-action 'self'/)
  const html = await next.text()
  assert.doesNotMatch(html, /<input|<script/i)
  const values = [...html.matchAll(/name="route" value="([a-f0-9-]{36})"/g)].map(match => match[1])
  return { html, values }
}

function submit(start, route, origin = new URL(start.url).origin) {
  const body = new URLSearchParams(typeof route === "string" ? { route } : route)
  return fetch(start.url, { method: "POST", headers: { origin }, body })
}

test("第 3 项在官网登录后选择线路，表单只提交一次性标识，账号仅保存所选模型密钥", async t => {
  const data = fixture()
  const [a, b] = data.routes
  let calls = 0
  const web = webAccount({ systemReader: async () => { calls++; return data } })
  const { auth } = await plugin({}, { fetch: async (url, init) => {
    assert.equal(String(url), "https://free.pirten.com/v1/responses")
    assert.equal(init.headers.get("authorization"), "Bearer " + b.key)
    assert.equal(init.headers.has("cookie"), false)
    return new Response("ok")
  } })
  assert.match(auth.methods[2].label, /系统默认浏览器.*选择线路/)
  const start = await web.systemMethod.authorize(undefined, { signal: t.signal })
  assert.equal(new URL(start.url).hostname, "127.0.0.1")
  assert.equal(new URL(start.url).search, "")
  assert.equal(start.method, "auto")
  assert.notEqual(start.opened, true)
  assert.equal(calls, 0)
  const waiting = start.callback()
  const { html, values } = await picker(start)
  assert.equal(calls, 1)
  assert.equal(values.length, 2)
  assert.match(html, /线路 A · 开发/)
  assert.match(html, /线路 B · 编程/)
  const reply = await submit(start, values[1])
  assert.equal(reply.status, 200)
  const visible = html + await reply.text()
  for (const secret of [a.key, b.key, data.profile, data.owner]) assert.ok(!visible.includes(secret))
  const saved = await waiting
  assert.equal(saved.type, "success")
  assert.equal(saved.access, b.key)
  assert.equal(saved.metadata.pirtenLogin, "system-account")
  assert.equal(saved.metadata.pirtenRoute, b.id)
  assert.ok(!JSON.stringify(saved).includes(a.key))
  assert.ok(!JSON.stringify(saved.metadata).includes(b.key))
  await assert.rejects(fetch(start.url))
  const card = await web.usage(() => saved)
  assert.match(card.plan, /线路 B.*账号统计/)
  assert.equal(card.windows.length, 7)
  assert.equal(fields(card).通过率, "66.7%")
  assert.deepEqual(await web.action(() => saved, null, { id: "quality" }), { url: "https://free.pirten.com/quality" })
  const loader = await auth.loader(() => saved)
  assert.ok((await loader.fetch("https://free.pirten.com/v1/responses", { method: "POST", body: "{}" })).ok)
})

test("选择页编码线路名称，拒绝其他来源、错误路径、跨登录选择和旧表单", async t => {
  const data = fixture()
  data.routes[0].label = data.routes[1].label = "<测试>&"
  const web = webAccount({ systemReader: async () => data })
  const start = await web.systemMethod.authorize({}, { signal: t.signal })
  const other = await web.systemMethod.authorize({}, { signal: t.signal })
  assert.equal((await fetch(start.url + "-other")).status, 404)
  const { html, values } = await picker(start)
  assert.match(html, /&lt;测试&gt;&amp; · 第 2 项/)
  const second = await picker(other)
  for (const origin of ["https://example.org", "null"]) {
    assert.equal((await submit(start, values[0], origin)).status, 403)
  }
  for (const input of [second.values[0], "", "x".repeat(129), { apiKey: randomUUID() }, [["route", values[0]], ["route", values[1]]]]) {
    assert.equal((await submit(start, input)).status, 400)
  }
  await submit(start, values[0])
  await submit(other, second.values[1])
  assert.equal((await start.callback()).access, data.routes[0].key)
  assert.equal((await other.callback()).access, data.routes[1].key)
})

test("重新登录限原账号原线路，刷新失败保留线路、按钮和模型登录", async t => {
  const data = fixture()
  const original = data.routes[1]
  const account = { access: randomUUID(), metadata: { pirtenOwner: data.owner, pirtenRoute: original.id } }
  const web = webAccount({ systemReader: async () => data })
  const start = await web.systemMethod.authorize({}, { account, signal: t.signal })
  const { html, values } = await picker(start)
  assert.doesNotMatch(html, /线路 A/)
  assert.equal(values.length, 1)
  await submit(start, values[0])
  const saved = await start.callback()
  assert.equal(saved.access, original.key)
  assert.equal(web.same(saved, account), true)
  assert.equal(web.same(saved, { key: saved.access }), true)
  const read = async ({ profile, owner, family }) => {
    assert.deepEqual([profile, owner, family], [data.profile, data.owner, data.family])
    return { quality, stats: { ...stats, today_requests: 53 } }
  }
  const refreshed = await webAccount({ dashboard: read }).usage(() => saved)
  assert.match(fields(refreshed).请求, /今日 53 /)
  const offline = webAccount({ dashboard: async () => { throw new WebError("网页登录已失效") } })
  const card = await offline.usage(() => saved)
  assert.equal(card.signIn, "kept")
  assert.equal(card.plan, refreshed.plan)
  assert.deepEqual(card.actions, refreshed.actions)
  assert.match(fields(card).质量与用量, /失效/)
})

test("账号不符或原线路失效时主动结束回调并清理专用配置", { timeout: 3000 }, async t => {
  let discarded = 0
  const data = fixture({ discard() { discarded++ } })
  const web = webAccount({ systemReader: async () => data })
  for (const [owner, expected] of [[randomUUID(), /账号不一致/], [data.owner, /原线路/]]) {
    const account = { metadata: { pirtenOwner: owner, pirtenRoute: randomUUID() } }
    const start = await web.systemMethod.authorize({}, { signal: t.signal, account })
    await startAutomatic(start)
    const failure = await start.callback()
    assert.equal(failure.type, "failed")
    assert.match(failure.error, expected)
    assert.match(await (await fetch(start.url)).text(), expected)
  }
  assert.equal(discarded, 2)
})

test("取消登录后到达的账号结果被释放，底层异常正文不会返回连接页", async t => {
  const pending = Promise.withResolvers()
  const released = Promise.withResolvers()
  const controller = new AbortController()
  const web = webAccount({ systemReader: () => pending.promise })
  const start = await web.systemMethod.authorize({}, { signal: controller.signal })
  await startAutomatic(start)
  const waiting = await fetch(start.url)
  assert.equal(waiting.headers.get("refresh"), "2")
  assert.match(await waiting.text(), /请保持专用窗口打开.*自动读取线路.*自动关闭/)
  controller.abort()
  assert.match((await start.callback()).error, /取消/)
  pending.resolve(fixture({ discard: released.resolve }))
  await released.promise
  const privateText = randomUUID()
  const fail = webAccount({ systemReader: async () => { throw new Error(privateText) } })
  const next = await fail.systemMethod.authorize({}, { signal: t.signal })
  await startAutomatic(next)
  const result = await next.callback()
  assert.equal(result.type, "failed")
  assert.ok(!result.error.includes(privateText))
  assert.ok(!(await (await fetch(next.url)).text()).includes(privateText))
})

test("连接页允许在原登录中重试，同一按钮只能使用一次", async t => {
  const next = Promise.withResolvers()
  const data = fixture()
  const web = webAccount({ systemReader: async (_signal, { progress, recover }) => {
    progress("reading")
    await next.promise
    await recover("打开API 密钥页超时", false)
    await recover("需要网站验证", true)
    return data
  } })
  const start = await web.systemMethod.authorize({}, { signal: t.signal })
  const current = async () => (await fetch(start.url)).text()
  await startAutomatic(start)
  assert.match(await current(), /正在读取 Pirten 线路/)
  next.resolve()
  const retryPage = await current()
  assert.match(retryPage, /重试读取线路/)
  const token = html => html.match(/name="retry" value="([a-f0-9-]{36})"/)[1]
  const retry = { retry: token(retryPage) }
  assert.equal((await submit(start, retry, "https://example.org")).status, 403)
  assert.equal((await submit(start, retry)).status, 200)
  const verifyPage = await current()
  assert.match(verifyPage, /重新打开专用窗口/)
  assert.equal((await submit(start, retry)).status, 400)
  const result = await submit(start, { retry: token(verifyPage) })
  const choices = await result.text()
  assert.match(choices, /选择 Pirten 线路/)
  const choice = choices.match(/name="route" value="([a-f0-9-]{36})"/)[1]
  await submit(start, choice)
  assert.equal((await start.callback()).access, data.routes[0].key)
})

test("取消等待中的重试会释放后台任务和本机监听", { timeout: 2000 }, async () => {
  const stopped = Promise.withResolvers()
  const controller = new AbortController()
  const web = webAccount({ systemReader: async (signal, { recover }) => {
    await recover("API 密钥页需要验证", true)
    stopped.resolve(signal.aborted)
    signal.throwIfAborted()
  } })
  const start = await web.systemMethod.authorize({}, { signal: controller.signal })
  await startAutomatic(start)
  assert.match(await (await fetch(start.url)).text(), /重新打开专用窗口/)
  controller.abort()
  assert.match((await start.callback()).error, /取消/)
  assert.equal(await stopped.promise, true)
  await assert.rejects(fetch(start.url))
})

test("登录取消和等待超时清理监听，两个并行登录互不影响", async t => {
  const { systemMethod } = webAccount()
  const cancelled = { signal: AbortSignal.abort() }
  assert.equal((await systemMethod.authorize({}, cancelled)).type, "failed")
  const controller = new AbortController()
  const first = await startSystemLogin(controller.signal)
  const second = await startSystemLogin(t.signal)
  assert.notEqual(first.url, second.url)
  controller.abort()
  assert.equal((await first.callback()).type, "failed")
  await assert.rejects(fetch(first.url))
  const secondResult = await second.callback(undefined, cancelled)
  assert.equal(secondResult.type, "failed")
  await assert.rejects(fetch(second.url))
  const third = await startSystemLogin(t.signal, 30)
  assert.match((await third.callback()).error, /过期/)
  await assert.rejects(fetch(third.url))
})

test("v0.7 已绑定密钥继续查询网关用量，卡片按钮仅打开官网固定页面", async () => {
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
      "请求": "今日 " + (i + 1) + " · 累计 7", "消费": "今日 $0.0000 · 累计 $0.1235",
      "Token": "今日 1,532 · 累计 5,027", "平均响应": "415 ms",
    })
    assert.deepEqual(reads[i], ["https://free.pirten.com/v1/usage", "GET", "manual", "omit", "Bearer " + key, false])
    assert.deepEqual(result.actions.map(item => item.id), ["quality", "dashboard"])
    for (const { id } of result.actions) {
      assert.deepEqual(await auth.action(get, null, { id }), { url: "https://free.pirten.com/" + id })
    }
    await assert.rejects(auth.action(get, null, { id: "../login" }), /不支持/)
    await assert.rejects(auth.action(() => null, null, { id: "quality" }), /不支持/)
  }
  assert.equal(reads.length, 2)
})

test("默认浏览器的网关用量缺失、重定向或离线时保留官网入口，避免误报零用量", async () => {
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
    assert.match(card.windows[0].display, /控制台/)
    assert.equal(card.actions.length, 2)
    assert.ok(!JSON.stringify(card).includes(key))
  }
  const partial = webAccount({ fetchImpl: async () => Response.json({ data: { usage: { total: { requests: 0 } } } }) })
  assert.equal(fields(await partial.usage(get)).请求, "今日 — · 累计 0")
  await assert.rejects(partial.usage(get, null, { signal: AbortSignal.abort() }), { name: "AbortError" })
})

test("网页登录只保留所选模型凭据和账号引用，支持 API Key 账号重新登录", async () => {
  const saved = account()
  const { pirtenProfile: profile, pirtenOwner: owner } = saved.metadata
  const web = webAccount({
    login: async () => ({
      async complete({ previousKey, keyName }) {
        assert.equal(previousKey, saved.access)
        assert.equal(keyName, "开发")
        return { quality, stats, key: saved.access, profile, owner }
      },
    }),
    dashboard: async () => assert.fail("直接使用本次登录取得的统计"),
  })
  const start = await web.method.authorize({ keyName: " 开发 " }, { account: { key: saved.access } })
  assert.equal(start.opened, true)
  assert.equal(start.method, "auto")
  const result = await start.callback()
  assert.equal(result.type, "success")
  assert.equal(result.access, saved.access)
  assert.deepEqual(result.metadata, saved.metadata)
  assert.equal(web.same(result, { key: saved.access }), true)
  assert.equal(web.same(result, account()), false)
  assert.equal(web.same(result, { key: randomUUID() }), undefined)
  assert.equal((await web.usage(() => result)).windows.length, 7)
})

test("并行读操作合并，缓存按账号隔离，显式刷新绕过缓存", async () => {
  const one = account()
  const two = account()
  let calls = 0
  const web = webAccount({ dashboard: async ({ profile }) => {
    calls++
    return { quality, stats: { ...stats, today_requests: profile === one.metadata.pirtenProfile ? 12 : 22 } }
  } })
  const card = () => web.usage(() => one)
  const [first, duplicate] = await Promise.all([card(), card()])
  assert.deepEqual(first, duplicate)
  assert.match(fields(first).请求, /今日 12 /)
  await card()
  assert.equal(calls, 1)
  assert.match(fields(await web.usage(() => two)).请求, /今日 22 /)
  await web.usage(() => one, null, { asked: true })
  assert.equal(calls, 3)
})

test("浏览器异常不会暴露底层异常正文或令模型凭据失效", async () => {
  const value = randomUUID()
  const failure = async () => { throw new Error(value) }
  const web = webAccount({ login: failure, dashboard: failure })
  const login = await web.method.authorize()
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

test("网页登录过期可重新授权，取消操作不会打开浏览器", async () => {
  const web = webAccount({
    login: () => assert.fail("不能启动浏览器"),
    dashboard: async () => { throw new WebError("网页登录已失效") },
  })
  const result = await web.method.authorize({}, { signal: AbortSignal.abort() })
  assert.equal(result.type, "failed")
  assert.match(result.error, /取消/)
  assert.match((await web.usage(account)).windows[0].display, /失效/)
})

test("网页登录选择已存在的可用密钥，过滤过期、被遮蔽、禁用、额度用尽及重名项", () => {
  const main = { name: "开发", key: randomUUID(), status: "active" }
  const items = [main, { ...main, expires_at: "2000-01-01" }, { ...main, key: "***" },
    { ...main, status: "disabled" }, { ...main, quota: 50, quota_used: 50 }]
  assert.equal(selectKey(items), main.key)
  items.push({ ...main, key: randomUUID(), name: "其他" })
  assert.throws(() => selectKey(items), /多个/)
  assert.equal(selectKey(items, { keyName: main.name }), main.key)
  assert.equal(selectKey(items, { previousKey: main.key }), main.key)
  assert.throws(() => selectKey([main, main], { keyName: main.name }), /同名/)
  assert.throws(() => selectKey([]), /未返回/)
})

test("控制台仅读取同源成功的统计响应，登录期间才进入 API 密钥页选择密钥", async () => {
  const visited = []
  const key = randomUUID()
  const responses = [
    ["/api/v1/auth/me", { data: { id: 42 } }],
    ["/contribute/quality", { summary: quality }],
    ["/api/v1/usage/dashboard/stats", { data: stats }],
    ["/api/v1/keys", { data: { items: [{ key, status: "active" }] } }],
  ]
  const page = {
    async goto(url) { visited.push(new URL(url).pathname) },
    waitForURL: () => new Promise(() => {}),
    async waitForResponse(matches) {
      for (const [path, data] of responses) {
        const response = {
          url: () => "https://free.pirten.com" + path + "?timezone=Asia%2FShanghai",
          request: () => ({ method: () => "GET" }), ok: () => true, json: () => data,
        }
        assert.equal(matches({ ...response, url: () => "https://example.org" + path }), false)
        assert.equal(matches({ ...response, ok: () => false }), false)
        if (matches(response)) return response
      }
      throw new Error("no matching response")
    },
  }
  const browser = { newPage: async () => page }
  const reading = await collectDashboard(browser)
  assert.deepEqual(visited, ["/dashboard"])
  assert.equal(reading.key, undefined)
  assert.deepEqual(reading.quality, quality)
  assert.deepEqual(reading.stats, stats)
  const result = await collectDashboard(browser, {})
  assert.equal(result.key, key)
  assert.equal(result.owner, reading.owner)
  assert.deepEqual(visited, ["/dashboard", "/dashboard", "/keys"])
  responses[0][1].data.id = 43
  page.goto = async url => {
    if (new URL(url).pathname === "/keys") responses[0][1].data.id = 44
  }
  await assert.rejects(collectDashboard(browser, {}), /账号不一致/)
})

test("API 密钥页可独立读取线路，仪表盘超时不影响选线", async () => {
  const key = randomUUID()
  const owner = { data: { id: 42 } }
  const items = { data: { items: [{ key, status: "active", group_id: 12 }] } }
  const page = {
    async goto(url, options) {
      assert.equal(url, "https://free.pirten.com/keys")
      assert.equal(options.waitUntil, "commit")
      assert.equal(options.timeout, 30_000)
    },
    waitForURL: () => new Promise(() => {}),
    async waitForResponse(matches, options) {
      assert.equal(options.timeout, 30_000)
      const groups = { data: [{ id: 12, name: "开发线路" }] }
      for (const [path, body] of [["/api/v1/auth/me", owner], ["/api/v1/keys?page=1&page_size=200", items], ["/api/v1/groups/available", groups]]) {
        const response = {
          url: () => "https://free.pirten.com" + path, request: () => ({ method: () => "GET" }),
          ok: () => true, json: async () => body,
        }
        assert.equal(matches({ ...response, ok: () => false, status: () => 401 }), false)
        if (matches(response)) return response
      }
      assert.fail("登录只用账号、线路和分组接口")
    },
  }
  const data = await loginKeys(page, { routes: true })
  assert.equal(data.routes[0].key, key)
  assert.equal(data.routes[0].name, "开发线路")
  assert.ok(data.owner)
  await assert.rejects(loginKeys(page, { routes: true }, randomUUID()), /账号不一致/)
  const web = webAccount({ dashboard: async () => { throw new WebError("仪表盘超时") } })
  const card = await web.usage(() => ({ access: key, metadata: { pirtenProfile: randomUUID(), pirtenOwner: data.owner } }))
  assert.equal(card.signIn, "kept")
  assert.match(card.windows[0].display, /仪表盘超时/)
})

test("API 密钥页及线路接口要求验证时，提示具体阶段并隐藏底层错误正文", async () => {
  const challenge = {
    headerValue: async name => name === "cf-mitigated" ? "challenge" : null,
    status: () => 403, ok: () => false, request: () => ({ method: () => "GET" }),
    url: () => "https://free.pirten.com/api/v1/keys",
  }
  const page = {
    goto: async () => challenge,
    waitForURL: () => new Promise(() => {}),
    async waitForResponse(matches) {
      if (matches(challenge)) return challenge
      return { ok: () => true, json: async () => ({ data: { id: 5 } }) }
    },
  }
  await assert.rejects(loginKeys(page, { routes: true }), /API 密钥页.*Cloudflare/)
  page.goto = async () => undefined
  await assert.rejects(loginKeys(page, { routes: true }), /线路接口.*Cloudflare/)
  const privateText = randomUUID()
  page.goto = async () => { throw Object.assign(new Error(privateText), { name: "TimeoutError" }) }
  await assert.rejects(loginKeys(page, { routes: true }), error => error.message.includes("API 密钥页超时") && !error.message.includes(privateText))
})

test("控制台跳转登录页时及时提示重新登录", async () => {
  const page = {
    goto: async () => {},
    waitForResponse: () => new Promise(() => {}),
    waitForURL: async match => assert.ok(match(new URL("https://free.pirten.com/login"))),
  }
  await assert.rejects(collectDashboard({ newPage: async () => page }), /仪表盘跳回了登录页/)
  await assert.rejects(loginKeys(page, { routes: true }), /API 密钥页跳回了登录页/)
})

test("登录后核对账号及分组，优先使用密钥自带的分组名称", async () => {
  let navigationCount = 0
  const makeResponse = (path, status, data) => ({
    url: () => "https://free.pirten.com" + path,
    request: () => ({ method: () => "GET" }),
    status: () => status,
    ok: () => status === 200,
    json: async () => ({ data }),
  })
  const page = {
    async goto(url) {
      assert.equal(url, "https://free.pirten.com/keys")
      navigationCount++
    },
    waitForURL: () => new Promise(() => {}),
    async waitForResponse(matches) {
      assert.equal(matches(makeResponse("/api/v1/auth/me", 401)), false)
      assert.equal(matches(makeResponse("/api/v1/keys", 401)), false)
      const pages = [
        makeResponse("/api/v1/auth/me", 200, { id: 83 }),
        makeResponse("/api/v1/groups/available", 200, { items: [{ id: 1, name: "线路一" }, { id: 2, name: "线路二" }] }),
        makeResponse("/api/v1/keys?page=1&page_size=200", 200, { items: [
          { status: "active", group_id: "2", key: randomUUID() },
          { status: "active", group: { id: 1, name: "已有分组名" }, key: randomUUID() },
        ] }),
      ]
      return pages.find(matches)
    },
  }
  const account = await loginKeys(page, { routes: true })
  assert.equal(navigationCount, 1)
  assert.deepEqual(account.routes.map(r => r.name), ["线路二", "已有分组名"])
})

test("线路接口持续返回 401 时提供具体原因，分组不可用时按原有记录选线", async () => {
  let denied = true
  const page = {
    goto: async () => {},
    waitForURL: () => new Promise(() => {}),
    async waitForResponse(matches) {
      for (const [path, data] of [["/api/v1/auth/me", { id: 44 }], ["/api/v1/keys", { items: [{ status: "active", name: "开发", key: randomUUID() }] }]]) {
        const unauthorized = denied && path.endsWith("/keys")
        const response = {
          url: () => "https://free.pirten.com" + path, request: () => ({ method: () => "GET" }),
          ok: () => !unauthorized, status: () => unauthorized ? 401 : 200, json: async () => ({ data }),
        }
        if (matches(response)) return response
      }
      throw new Error("timeout")
    },
  }
  await assert.rejects(loginKeys(page, { routes: true }), /线路接口返回 HTTP 401/)
  denied = false
  const data = await loginKeys(page, { routes: true })
  assert.equal(data.routes[0].name, "开发")
})

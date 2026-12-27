import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { usageCard, webAccount } from "../account.mjs"
import { collectDashboard, selectKey, WebError } from "../browser.mjs"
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

test("仅 API Key 可直接使用模型，统计入口说明如何授权", async () => {
  const { auth } = await plugin()
  assert.deepEqual(auth.methods.map(m => m.type), ["api", "oauth", "oauth"])
  assert.match(auth.methods[1].label, /浏览器/)
  assert.ok((await auth.usage(() => null)).error)
  const result = await auth.usage(() => ({ key: randomUUID() }))
  assert.match(result.windows[0].display, /浏览器网页登录/)
  assert.equal(result.error, undefined)
})

function submit(start, apiKey, origin = new URL(start.url).origin) {
  return fetch(start.url, {
    method: "POST", headers: { origin }, body: new URLSearchParams({ apiKey }),
  })
}

test("Magpie 打开系统浏览器本机页，密钥通过表单交回插件并结束监听", async t => {
  const key = randomUUID()
  const calls = []
  const { auth } = await plugin({}, { fetch: async (url, init) => {
    calls.push(String(url))
    assert.equal(init.headers.get("authorization"), "Bearer " + key)
    assert.equal(init.headers.has("cookie"), false)
    return new Response("ok")
  } })
  const method = auth.methods[2]
  assert.match(method.label, /系统默认浏览器/)
  const start = await method.authorize(undefined, { signal: t.signal })
  const loginPage = new URL(start.url)
  assert.equal(loginPage.hostname, "127.0.0.1")
  assert.equal(loginPage.search, "")
  assert.equal(start.method, "auto")
  assert.notEqual(start.opened, true)
  assert.match(start.instructions, /本机连接页/)
  const response = await fetch(start.url)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.match(response.headers.get("content-security-policy"), /form-action 'self'/)
  const form = await response.text()
  assert.ok(form.includes('href="https://free.pirten.com/keys"'))
  assert.ok(form.includes('type="password"'))
  assert.ok(form.includes('rel="noopener noreferrer"'))
  assert.doesNotMatch(form, /<script/i)
  const waiting = start.callback()
  const reply = await submit(start, "  " + key + "\n")
  assert.equal(reply.status, 200)
  assert.ok(!(await reply.text()).includes(key))
  const saved = await waiting
  await assert.rejects(fetch(start.url))
  assert.equal(saved.type, "success")
  assert.equal(saved.key, key)
  assert.deepEqual(saved.metadata, { pirtenLogin: "system-browser" })
  const loader = await auth.loader(() => saved)
  assert.equal(calls.length, 0)
  const url = "https://free.pirten.com/v1/responses"
  assert.ok((await loader.fetch(url, { method: "POST", body: "{}" })).ok)
  assert.deepEqual(calls, [url])
})

test("系统浏览器登录拒绝其他来源、错误路径和非密钥内容，允许重新提交", async t => {
  const start = await startSystemLogin(t.signal)
  const key = randomUUID()
  assert.equal((await fetch(start.url + "-other")).status, 404)
  assert.equal((await submit(start, key, "https://example.org")).status, 403)
  assert.equal((await submit(start, key, "null")).status, 403)
  assert.equal((await submit(start, "x".repeat(4097))).status, 400)
  for (const input of ["", "123456", "https://free.pirten.com/keys", "hidden***" + key, "Bearer " + key, key + "=" + key]) {
    const reply = await submit(start, input)
    assert.equal(reply.status, 400)
    assert.ok(!(await reply.text()).includes(key))
  }
  await submit(start, key)
  assert.equal((await start.callback()).key, key)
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

test("默认浏览器登录按密钥读取网关用量，质量和控制台按钮仅打开官网固定页面", async t => {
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
    const login = await auth.methods[2].authorize(undefined, { signal: t.signal })
    await submit(login, key)
    const saved = await login.callback()
    const get = () => ({ type: "api", key: saved.key, metadata: saved.metadata })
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
    await assert.rejects(auth.action(() => ({ key }), null, { id: "quality" }), /不支持/)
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

test("控制台仅读取同源成功的统计响应，登录期间才进入用量页选择密钥", async () => {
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
  assert.deepEqual(visited, ["/dashboard", "/dashboard", "/usage"])
  responses[0][1].data.id = 43
  page.goto = async url => {
    if (new URL(url).pathname === "/usage") responses[0][1].data.id = 44
  }
  await assert.rejects(collectDashboard(browser, {}), /账号不一致/)
})

test("控制台跳转登录页时及时提示重新登录", async () => {
  const page = {
    goto: async () => {},
    waitForResponse: () => new Promise(() => {}),
    waitForURL: async match => assert.ok(match(new URL("https://free.pirten.com/login"))),
  }
  await assert.rejects(collectDashboard({ newPage: async () => page }), /网页登录已失效/)
})

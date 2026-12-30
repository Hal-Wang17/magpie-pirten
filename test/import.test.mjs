import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { webAccount } from "../account.mjs"
import { RetryableReadError, SignInPendingError, selectedKeyItems } from "../browser.mjs"
import { startChromeImport } from "../chrome-login.mjs"

const routes = [
  { id: "route-a", name: "线路 A", label: "线路 A · 1×", key: "key-aaaa", rate: 1 },
  { id: "route-b", name: "线路 B", label: "线路 B · 0.5×", key: "fixture-key-route-b", rate: 0.5 },
]
const data = {
  owner: "owner-hash", profile: randomUUID(),
  quality: { passed: 1, judged: 2, pass_rate_pct: 50, concurrency: 2, concurrency_max: 32 },
  stats: { today_requests: 3 },
  groups: [
    { id: 1, name: "线路 A", status: "active", rate_multiplier: 1 },
    { id: 2, name: "线路 B", status: "active", rate_multiplier: 0.5 },
  ],
  keys: [
    { id: "route-a", key: "key-aaaa", status: "active", group: { id: 1, name: "线路 A", status: "active", rate_multiplier: 1 } },
    { id: "route-b", key: "fixture-key-route-b", status: "active", group: { id: 2, name: "线路 B", status: "active", rate_multiplier: 0.5 } },
  ],
}

async function launchImport({ read, connect, signal, timeoutMs = 5_000, wait } = {}) {
  const discarded = []
  const sessions = []
  const calls = []
  const connected = []
  const opened = Promise.withResolvers()
  const firstRead = Promise.withResolvers()
  let signedIn = false
  const flow = await startChromeImport({
    signal, timeoutMs, wait, pollMs: 5,
    async create() {
      const profile = randomUUID()
      return { profile, directory: profile, async discard() { discarded.push(profile) } }
    },
    async open(url, options) {
      const closed = Promise.withResolvers()
      let exited = false
      const exit = () => {
        if (exited) return
        exited = true
        closed.resolve()
      }
      options.signal.addEventListener("abort", exit, { once: true })
      const session = {
        url, directory: options.directory, close: exit, closed: closed.promise,
        reader: { live: true, stopped: new AbortController().signal },
        isClosed: () => exited,
        async shutdown() { exit(); await closed.promise },
      }
      sessions.push(session)
      opened.resolve(session)
      return session
    },
    read: async options => {
      calls.push(options)
      firstRead.resolve()
      assert.equal(options.keys, true)
      assert.equal(options.reader, sessions[0].reader)
      assert.equal(sessions[0].isClosed(), false)
      if (!signedIn) throw new SignInPendingError("等待官网确认登录")
      return read ? read(options) : data
    },
    connect: connect ?? ((result, items, keep) => {
      assert.equal(keep, true)
      connected.push(result)
      return items.map(route => ({ type: "success", access: route.key, refresh: "", metadata: { route: route.id } }))
    }),
  })
  await firstRead.promise
  return { flow, opened: opened.promise, discarded, sessions, calls, connected, signIn: () => { signedIn = true } }
}

test("直接打开官网，自动导入全部线路后关闭唯一的临时窗口并保留身份", async () => {
  const context = await launchImport()
  const session = await context.opened
  assert.equal(session.url, "https://free.pirten.com/dashboard")
  assert.equal(context.flow.url, "")
  assert.equal(context.flow.method, "auto")
  assert.equal(context.flow.opened, true)
  assert.doesNotMatch(context.flow.instructions, /连接页|按钮|复制|手动读取/)
  context.signIn()
  const result = await context.flow.callback()
  assert.equal(result.type, "success")
  assert.deepEqual(result.results.map(item => item.access), data.keys.map(item => item.key))
  assert.equal(context.sessions.length, 1)
  assert.equal(session.isClosed(), true)
  assert.equal(context.connected.length, 1)
  assert.deepEqual(context.discarded, [])
})

test("等待官网确认和页面跳转不消耗重试次数，临时故障恢复后只导入一次", async () => {
  const waits = []
  let attempts = 0
  const context = await launchImport({
    read() {
      attempts++
      if (attempts <= 4) throw new SignInPendingError("页面切换中")
      if (attempts < 8) throw new RetryableReadError("读取超时")
      return data
    },
    wait(ms, value, options) {
      waits.push(ms)
      return delay(1, value, options)
    },
  })
  context.signIn()
  assert.equal((await context.flow.callback()).type, "success")
  assert.deepEqual(waits.slice(-3), [2_000, 5_000, 10_000])
  assert.equal(attempts, 8)
  assert.equal(context.sessions.length, 1)
  assert.equal(context.connected.length, 1)
  assert.deepEqual(context.discarded, [])
})

test("遵守官网限流等待时间，三次重试仍失败则交给 Magpie 并清理身份", async () => {
  const waits = []
  let attempts = 0
  const context = await launchImport({
    read() {
      attempts++
      throw new RetryableReadError("HTTP 429，访问频率过高", attempts === 1 ? 12_000 : 0)
    },
    wait(ms, value, options) {
      waits.push(ms)
      return delay(1, value, options)
    },
  })
  context.signIn()
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /429/)
  assert.deepEqual(waits.slice(-3), [12_000, 5_000, 10_000])
  assert.equal(attempts, 4)
  assert.equal(context.connected.length, 0)
  assert.equal(context.sessions.length, 1)
  assert.ok(context.sessions[0].isClosed())
  assert.deepEqual(context.discarded, [context.sessions[0].directory])
})

test("无可用线路立即结束，底层异常正文不会传给 Magpie", async () => {
  for (const failure of [false, true]) {
    let attempts = 0
    const context = await launchImport({ read() {
      attempts++
      if (failure) throw new Error("private response must stay local")
      return { ...data, keys: [] }
    } })
    context.signIn()
    const result = await context.flow.callback()
    assert.equal(result.type, "failed")
    assert.match(result.error, failure ? /无法完成 Chrome 登录/ : /完整 API Key/)
    assert.doesNotMatch(result.error, /private response/)
    assert.equal(attempts, 1)
    assert.equal(context.connected.length, 0)
    assert.equal(context.discarded.length, 1)
  }
})

test("未取得登录态时持续等待，控制台标题不能提前关窗或导入", async () => {
  const context = await launchImport()
  const session = await context.opened
  session.title = "仪表盘 - Pirten 开发者计划 - Google Chrome"
  while (context.calls.length < 3) await delay(5)
  assert.equal(session.isClosed(), false)
  assert.equal(context.connected.length, 0)
  assert.equal(context.sessions.length, 1)
  context.signIn()
  const result = await context.flow.callback()
  assert.equal(result.type, "success")
  assert.equal(result.results.length, 2)
  assert.equal(context.connected.length, 1)
})

test("重试等待期间关窗立即取消，清理当前临时身份", async () => {
  const waiting = Promise.withResolvers()
  let attempts = 0
  const context = await launchImport({
    read() {
      attempts++
      throw new RetryableReadError("稍后重试", 60_000)
    },
    wait(ms, value, options) {
      if (ms === 60_000) waiting.resolve()
      return delay(ms, value, options)
    },
  })
  const session = await context.opened
  context.signIn()
  await waiting.promise
  session.close()
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /关闭|取消/)
  assert.equal(attempts, 1)
  assert.deepEqual(context.discarded, [session.directory])
})

test("Magpie 从授权入口或回调取消时都会关闭窗口并清理身份", async () => {
  for (const atCallback of [false, true]) {
    const controller = new AbortController()
    const context = await launchImport({ signal: atCallback ? undefined : controller.signal })
    const pending = context.flow.callback(undefined, atCallback ? { signal: controller.signal } : {})
    controller.abort()
    const result = await pending
    assert.equal(result.type, "failed")
    assert.match(result.error, /取消/)
    assert.equal(context.sessions[0].isClosed(), true)
    assert.equal(context.discarded.length, 1)
  }
})

test("线路正在读取时也能关窗取消，迟到结果不会保存账号", async () => {
  const started = Promise.withResolvers()
  const context = await launchImport({ read: async ({ signal }) => {
    started.resolve()
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
    return data
  } })
  const session = await context.opened
  context.signIn()
  await started.promise
  session.close()
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.equal(context.connected.length, 0)
  assert.equal(session.isClosed(), true)
  assert.equal(context.discarded.length, 1)
})

test("读取模型目录期间关窗会中止 Magpie 导入并丢弃临时身份", async () => {
  const discovery = Promise.withResolvers()
  let context
  const web = webAccount({
    async chromeImport({ connect }) {
      context = await launchImport({ connect })
      context.signIn()
      return context.flow
    },
    async discover(routes, signal) {
      discovery.resolve(signal)
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
      return routes
    },
  })
  const flow = await web.chromeMethod.authorize()
  const signal = await discovery.promise
  const session = await context.opened
  session.close()
  const result = await flow.callback()
  assert.equal(signal.aborted, true)
  assert.equal(result.type, "failed")
  assert.match(result.error, /关闭|取消/)
  assert.deepEqual(context.discarded, [session.directory])
})

test("等待官网确认登录超时后清理身份", async () => {
  const context = await launchImport({ timeoutMs: 40 })
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /超时/)
  assert.equal(context.discarded.length, 1)
})

test("Chrome 登录回调把全部线路保存在同一个官网账号中", async () => {
  const extras = []
  const web = webAccount({
    chromeImport: async ({ connect }) => ({
      method: "auto", url: "", opened: true,
      callback: async () => connect(data, routes, true),
    }),
    client: { auth: { set: async options => extras.push(options) } },
  })
  const flow = await web.chromeMethod.authorize({}, {})
  assert.equal(flow.method, "auto")
  const first = await flow.callback()
  assert.equal(first.type, "success")
  assert.equal(first.access, "key-aaaa")
  assert.equal(extras.length, 0)
  assert.equal(first.pirten.routes.length, 2)
  assert.deepEqual(first.pirten.routes.map(route => route.key), routes.map(route => route.key))
  assert.equal(first.metadata.pirtenLogin, "chrome-account")
  assert.equal(first.metadata.pirtenRouteCount, "2")
  assert.ok(!JSON.stringify(first.metadata).includes("key-aaaa"))
  assert.ok(!JSON.stringify(first.metadata).includes(routes[1].key))
  assert.equal(web.same(first, { metadata: { pirtenOwner: data.owner, pirtenRoute: routes[1].id } }), true)
  first.pirten.gatewayLimit = 3
  const login = await web.chromeMethod.authorize({}, { account: first })
  const renewed = await login.callback()
  assert.equal(renewed.pirten.gatewayLimit, 3)
})

test("从旧版额外线路重登后合并账号，保留全部线路并按 owner 去重", async () => {
  const extras = []
  let order = routes
  const web = webAccount({
    chromeImport: async ({ connect }) => ({
      method: "auto", callback: async () => connect(data, order, true),
    }),
    client: { auth: { set: async options => extras.push(options) } },
  })
  const account = {
    accountId: "Pirten · 线路 B · existing",
    metadata: { pirtenOwner: data.owner, pirtenRoute: "route-b", pirtenRouteName: "线路 B" },
  }
  const first = await (await web.chromeMethod.authorize({}, { account })).callback()
  assert.equal(first.access, "fixture-key-route-b")
  assert.equal(first.pirten.routes.length, 2)
  assert.deepEqual(extras, [])

  order = routes.slice().reverse()
  const second = await (await web.chromeMethod.authorize({}, {
    account: {
      accountId: "Pirten · 线路 B · existing",
      metadata: {
        pirtenOwner: data.owner, pirtenRoute: "route-b", pirtenRouteName: "线路 B",
        pirtenPrimaryRoute: "route-a",
      },
    },
  })).callback()
  assert.equal(second.access, "fixture-key-route-b")
  assert.equal(second.accountId, first.accountId)
  assert.equal(web.same(first, second), true)
  assert.equal(web.same(first, { ...second, metadata: { ...second.metadata, pirtenOwner: randomUUID() } }), false)
  assert.deepEqual(extras, [])
})

test("密钥选择只保留完整密钥和有限的安全字段", () => {
  const selected = selectedKeyItems([
    { id: 1, key: "key-full", name: "主线路", status: "active", group: { id: 2, name: "线路", rate_multiplier: 0 }, token: "drop", cookie: "drop" },
    { id: 2, key: "sk-****", status: "active" },
    { id: 3, key: "key...", status: "active" },
    { id: 1, key: "key-other", status: "active" },
  ])
  assert.equal(selected.length, 1)
  assert.equal(selected[0].key, "key-full")
  assert.equal(selected[0].group.rate_multiplier, 0)
  assert.ok(!JSON.stringify(selected).includes("drop"))
})

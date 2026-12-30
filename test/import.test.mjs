import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { webAccount } from "../account.mjs"
import { SignInPendingError, selectedKeyItems } from "../browser.mjs"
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

async function launchImport({ read, signal, timeoutMs = 5_000, pollMs = 5_000 } = {}) {
  const discarded = []
  const sessions = []
  const calls = []
  const connected = []
  const opened = Promise.withResolvers()
  const firstRead = Promise.withResolvers()
  let signedIn = false
  const flow = await startChromeImport({
    signal, timeoutMs, pollMs,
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
    connect: (result, items, keep) => {
      assert.equal(keep, true)
      connected.push(result)
      return items.map(route => ({ type: "success", access: route.key, refresh: "", metadata: { route: route.id } }))
    },
  })
  await firstRead.promise
  return { flow, opened: opened.promise, discarded, sessions, calls, connected, signIn: () => { signedIn = true } }
}

async function post(url, action = "read") {
  return fetch(url, { method: "POST", headers: { origin: new URL(url).origin }, body: new URLSearchParams({ action }) })
}

async function errorPage(url) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const html = await fetch(url).then(response => response.text())
    if (html.includes("线路读取未完成")) return html
    await delay(5)
  }
  assert.fail("读取错误页没有显示")
}

test("在同一 Chrome 会话读取全部线路，成功后关闭窗口并保留身份", async () => {
  const context = await launchImport()
  const session = await context.opened
  const instructions = await fetch(session.url).then(response => response.text())
  assert.match(instructions, /本次 Chrome 临时身份/)
  assert.match(instructions, /CDP/)
  assert.match(instructions, /target="_blank"/)
  context.signIn()
  assert.equal((await post(session.url)).status, 200)
  const result = await context.flow.callback()
  assert.equal(result.type, "success")
  assert.deepEqual(result.results.map(item => item.access), data.keys.map(item => item.key))
  assert.equal(context.sessions.length, 1)
  assert.equal(session.isClosed(), true)
  assert.equal(context.connected.length, 1)
  assert.deepEqual(context.discarded, [])
})

test("读取失败时保留已登录窗口，在同一会话中手动重试", async () => {
  let attempts = 0
  const context = await launchImport({ read: async () => {
    if (++attempts === 1) throw new Error("private response must stay local")
    return data
  } })
  const session = await context.opened
  context.signIn()
  await post(session.url)
  const html = await errorPage(session.url)
  assert.match(html, /本次登录窗口保持打开/)
  assert.doesNotMatch(html, /private response/)
  assert.equal(session.isClosed(), false)
  assert.equal(context.sessions.length, 1)
  await post(session.url)
  assert.equal((await context.flow.callback()).type, "success")
  assert.equal(attempts, 2)
  assert.deepEqual(context.discarded, [])
})

test("未取得登录态时持续等待，控制台标题不能提前关窗或导入", async () => {
  const context = await launchImport({ pollMs: 5 })
  const session = await context.opened
  session.title = "仪表盘 - Pirten 开发者计划 - Google Chrome"
  while (context.calls.length < 3) await delay(5)
  assert.equal(session.isClosed(), false)
  assert.equal(context.connected.length, 0)
  assert.equal(context.sessions.length, 1)
  const html = await fetch(session.url).then(response => response.text())
  assert.doesNotMatch(html, /线路读取未完成|没有 Pirten 登录状态/)
  context.signIn()
  const result = await context.flow.callback()
  assert.equal(result.type, "success")
  assert.equal(result.results.length, 2)
  assert.equal(context.connected.length, 1)
})

test("手动核验仍在等待登录时提示实际状态，保留窗口直到取消", async () => {
  const context = await launchImport()
  const session = await context.opened
  await post(session.url)
  const html = await errorPage(session.url)
  assert.match(html, /等待官网确认登录/)
  assert.equal(session.isClosed(), false)
  await post(session.url, "cancel")
  assert.equal((await context.flow.callback()).type, "failed")
  assert.deepEqual(context.discarded, [session.directory])
})

test("手动关闭 Chrome 会取消登录并清理当前临时身份", async () => {
  const context = await launchImport()
  const session = await context.opened
  session.close()
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /关闭|取消/)
  assert.deepEqual(context.discarded, [session.directory])
})

test("取消按钮和外部中止都会关闭窗口并清理身份", async () => {
  const context = await launchImport()
  const session = await context.opened
  assert.equal((await post(session.url, "cancel")).status, 200)
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /取消/)
  assert.equal(context.discarded.length, 1)

  const controller = new AbortController()
  const aborted = await launchImport({ signal: controller.signal })
  controller.abort()
  assert.equal((await aborted.flow.callback()).type, "failed")
  assert.equal(aborted.discarded.length, 1)
})

test("线路正在读取时也能取消，迟到结果不会保存账号", async () => {
  const started = Promise.withResolvers()
  const context = await launchImport({ read: async ({ signal }) => {
    started.resolve()
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
    return data
  } })
  const session = await context.opened
  context.signIn()
  await post(session.url)
  await started.promise
  assert.equal((await post(session.url, "cancel")).status, 200)
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.equal(context.connected.length, 0)
  assert.equal(session.isClosed(), true)
  assert.equal(context.discarded.length, 1)
})

test("等待官网确认登录超时后清理身份", async () => {
  const context = await launchImport({ timeoutMs: 40, pollMs: 5 })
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

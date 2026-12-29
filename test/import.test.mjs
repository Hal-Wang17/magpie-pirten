import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { webAccount } from "../account.mjs"
import { RetryableReadError, selectedKeyItems } from "../browser.mjs"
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

async function launchImport({ read, signal, timeoutMs = 5_000 } = {}) {
  const discarded = []
  const sessions = []
  const watchers = []
  const opened = Promise.withResolvers()
  const flow = await startChromeImport({
    signal, timeoutMs,
    async create() {
      const profile = randomUUID()
      return { profile, directory: profile, async discard() { discarded.push(profile) } }
    },
    async open(url, options) {
      assert.equal("pipe" in options, false)
      const closed = Promise.withResolvers()
      let exited = false
      const exit = () => {
        if (exited) return
        exited = true
        closed.resolve()
      }
      options.signal.addEventListener("abort", exit, { once: true })
      const session = {
        url, directory: options.directory, pid: sessions.length + 1, close: exit, closed: closed.promise,
        async shutdown() {
          exit()
          await closed.promise
        },
      }
      sessions.push(session)
      if (sessions.length === 1) opened.resolve(session)
      return session
    },
    watch(session, onSignedIn) {
      watchers.push({ session, onSignedIn })
      return () => {}
    },
    read: read ?? (async options => {
      assert.equal(options.keys, true)
      assert.equal(options.reader, undefined)
      return data
    }),
    connect: (result, items, keep) => {
      assert.equal(keep, true)
      return items.map(route => ({ type: "success", access: route.key, refresh: "", metadata: { route: route.id } }))
    },
  })
  const waitFor = async count => {
    for (let attempt = 0; attempt < 100 && sessions.length < count; attempt++) await delay(10)
    assert.ok(sessions.length >= count, `expected ${count} browser sessions`)
    return sessions[count - 1]
  }
  return { flow, opened: opened.promise, discarded, sessions, watchers, waitFor }
}

async function post(url, action = "read") {
  return fetch(url, { method: "POST", headers: { origin: new URL(url).origin }, body: new URLSearchParams({ action }) })
}

test("普通 Chrome 登录窗口确认后正常退出，再读取全部线路并保留临时身份", async () => {
  const { flow, opened, discarded, sessions } = await launchImport()
  assert.equal(flow.method, "auto")
  const session = await opened
  const form = await fetch(session.url)
  const instructions = await form.text()
  assert.match(instructions, /不启用调试接口或自动化标记/)
  assert.match(instructions, /日常 Chrome/)
  assert.match(instructions, /在本次临时窗口登录 Pirten/)
  assert.match(instructions, /target="_blank"/)
  const answer = await post(session.url)
  assert.equal(answer.status, 200)
  assert.match(await answer.text(), /正在读取/)
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.deepEqual(result.results.map(item => item.access), ["key-aaaa", "fixture-key-route-b"])
  assert.equal(sessions.length, 1)
  assert.deepEqual(discarded, [])
})

test("读取失败后重新打开普通 Chrome，并允许在同一身份重试", async () => {
  let attempts = 0
  const { flow, opened, discarded, waitFor } = await launchImport({
    read: async () => {
      attempts++
      if (attempts === 1) throw new Error("temporary")
      return data
    },
  })
  const session = await opened
  assert.equal((await post(session.url)).status, 200)
  const retrySession = await waitFor(2)
  assert.equal(retrySession.url, session.url)
  const retry = await fetch(retrySession.url)
  assert.match(await retry.text(), /线路读取未完成/)
  assert.equal((await post(retrySession.url)).status, 200)
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.equal(attempts, 2)
  assert.deepEqual(discarded, [])
})

test("临时身份未登录时明确要求在当前窗口登录，不把它显示成普通 401", async () => {
  const { flow, opened, waitFor } = await launchImport({
    read: async () => {
      throw new RetryableReadError("本次 Chrome 临时身份没有 Pirten 登录状态。请在插件打开的临时窗口中完成登录；日常 Chrome 的登录状态不会被读取")
    },
  })
  const session = await opened
  assert.equal((await post(session.url)).status, 200)
  const retrySession = await waitFor(2)
  const retry = await fetch(retrySession.url)
  const html = await retry.text()
  assert.match(html, /临时身份没有 Pirten 登录状态/)
  assert.match(html, /日常 Chrome 中已经登录的账号不会被导入/)
  assert.match(html, /在本次临时窗口登录 Pirten/)
  assert.match(html, /target="_blank"/)
  assert.doesNotMatch(html, /HTTP 401/)
  const cancelled = await post(retrySession.url, "cancel")
  assert.equal(cancelled.status, 200)
  assert.equal((await flow.callback()).type, "failed")
})

test("仪表盘窗口标题稳定后自动关闭普通 Chrome 并读取，不需要点击按钮", async () => {
  const { flow, opened, discarded, watchers } = await launchImport()
  const session = await opened
  for (let attempt = 0; attempt < 100 && !watchers.length; attempt++) await delay(10)
  assert.equal(watchers.length, 1)
  assert.equal(watchers[0].session, session)
  watchers[0].onSignedIn()
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.equal(result.results.length, 2)
  assert.deepEqual(discarded, [])
})

test("手动关闭普通 Chrome 会取消登录并清理临时身份", async () => {
  const context = await launchImport()
  const session = await context.opened
  session.close()
  const result = await context.flow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /关闭|取消/)
  assert.deepEqual(context.discarded, [session.directory])
})

test("取消按钮和外部中止都会结束登录并清理本次临时身份", async () => {
  const cancelled = await launchImport()
  const session = await cancelled.opened
  const answer = await post(session.url, "cancel")
  assert.equal(answer.status, 200)
  const failure = await cancelled.flow.callback()
  assert.equal(failure.type, "failed")
  assert.match(failure.error, /取消/)
  assert.equal(cancelled.discarded.length, 1)

  const controller = new AbortController()
  const aborted = await launchImport({ signal: controller.signal })
  controller.abort()
  const stopped = await aborted.flow.callback()
  assert.equal(stopped.type, "failed")
  assert.match(stopped.error, /取消/)
  assert.equal(aborted.discarded.length, 1)
})

test("Chrome 登录回调把第一条线路留在当前账号，其余线路写入稳定独立槽位", async () => {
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
  assert.equal(extras.length, 1)
  assert.equal(extras[0].path.id.startsWith("pirten#route-"), true)
  assert.equal(extras[0].body.access, "fixture-key-route-b")
  assert.ok(!JSON.stringify(first.metadata).includes("key-aaaa"))
  assert.ok(!JSON.stringify(extras[0].body.metadata).includes("fixture-key-route-b"))
  assert.ok(!extras[0].path.id.includes("fixture-key-route-b"))
})

test("从额外线路账号重登时不会把主线路重复写入新槽位", async () => {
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

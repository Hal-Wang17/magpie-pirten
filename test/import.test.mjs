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
  const opened = Promise.withResolvers()
  const flow = await startChromeImport({
    signal, timeoutMs,
    async create() {
      const profile = randomUUID()
      return { profile, directory: profile, async discard() { discarded.push(profile) } }
    },
    async open(url, options) {
      assert.equal(options.pipe, true)
      const closed = Promise.withResolvers()
      options.signal.addEventListener("abort", () => closed.resolve(), { once: true })
      const session = { url, pipe: { test: true }, close: closed.resolve, closed: closed.promise }
      opened.resolve(session)
      return session
    },
    read: read ?? (async options => {
      assert.equal(options.keys, true)
      assert.ok(options.reader?.test)
      return data
    }),
    connect: (result, items, keep) => {
      assert.equal(keep, true)
      return items.map(route => ({ type: "success", access: route.key, refresh: "", metadata: { route: route.id } }))
    },
  })
  return { flow, opened: opened.promise, discarded }
}

async function post(url, action = "read") {
  return fetch(url, { method: "POST", headers: { origin: new URL(url).origin }, body: new URLSearchParams({ action }) })
}

test("Chrome 导入页等待用户确认，成功后一次返回全部线路并保留临时身份", async () => {
  const { flow, opened, discarded } = await launchImport()
  assert.equal(flow.method, "auto")
  const session = await opened
  const answer = await post(session.url)
  assert.equal(answer.status, 200)
  assert.match(await answer.text(), /正在等待|正在读取/)
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.deepEqual(result.results.map(item => item.access), ["key-aaaa", "fixture-key-route-b"])
  assert.deepEqual(discarded, [])
})

test("读取失败保留窗口并允许在同一身份重试，关闭窗口会清理身份", async () => {
  let attempts = 0
  const { flow, opened, discarded } = await launchImport({
    read: async () => {
      attempts++
      if (attempts === 1) throw new Error("temporary")
      return data
    },
  })
  const session = await opened
  assert.equal((await post(session.url)).status, 200)
  await delay(30)
  const retry = await fetch(session.url)
  assert.match(await retry.text(), /线路读取未完成/)
  assert.equal((await post(session.url)).status, 200)
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.equal(attempts, 2)
  assert.deepEqual(discarded, [])
})

test("官网登录完成后自动轮询读取全部线路，不需要点击确认按钮", { timeout: 10_000 }, async () => {
  let attempts = 0
  const { flow, opened, discarded } = await launchImport({
    timeoutMs: 8_000,
    read: async () => {
      attempts++
      if (attempts === 1) throw new RetryableReadError("HTTP 401，等待官网登录")
      return data
    },
  })
  await opened
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.equal(result.results.length, 2)
  assert.ok(attempts >= 2)
  assert.deepEqual(discarded, [])
})

test("关闭导入窗口或取消登录会返回失败并清理本次临时身份", async () => {
  const closed = await launchImport()
  const session = await closed.opened
  session.close()
  const failure = await closed.flow.callback()
  assert.equal(failure.type, "failed")
  assert.match(failure.error, /关闭|取消/)
  assert.equal(closed.discarded.length, 1)

  const controller = new AbortController()
  const cancelled = await launchImport({ signal: controller.signal })
  controller.abort()
  const stopped = await cancelled.flow.callback()
  assert.equal(stopped.type, "failed")
  assert.match(stopped.error, /取消/)
  assert.equal(cancelled.discarded.length, 1)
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

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { runInNewContext } from "node:vm"
import { bundleExpression, readAccountBundle, readDashboard, RetryableReadError, SignInPendingError } from "../browser.mjs"
import { createIdentity, existingIdentity } from "../chrome-identity.mjs"

const site = "https://free.pirten.com"
const me = "/api/v1/auth/me"
const quality = "/contribute/quality"
const stats = "/api/v1/usage/dashboard/stats"
const groups = "/api/v1/groups/available"
const ownerHash = value => createHash("sha256").update("pirten:" + value).digest("hex")
const previous = process.env.XDG_CONFIG_HOME
let root, identity
before(async () => {
  root = await mkdtemp(join(tmpdir(), "pirten-reader-"))
  process.env.XDG_CONFIG_HOME = root
  identity = await createIdentity()
})
after(async () => {
  try {
    await identity.discard()
    assert.deepEqual(await readdir(join(root, "magpie", "pirten-browser")), [])
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    await rm(root, { recursive: true, force: true })
  }
})

// Supply responses as if the website had made the requests itself. An attempted
// read of anything else is visible in reads, even if the client ignores errors.
function reader(pages) {
  let target = 0, observer, closed = false
  const bodies = new Map()
  const reads = [], visits = [], continued = [], allowed = []
  const stopped = new AbortController()
  const options = {
    timeoutMs: 60,
    start(directory, signal) {
      assert.equal(directory, identity.directory)
      signal.addEventListener("abort", () => stopped.abort(), { once: true })
      return {
        stopped: stopped.signal,
        close() { closed = true },
        listen(handler) { observer = handler },
        async send(method, params) {
          if (method === "Target.createTarget") return { targetId: ++target }
          if (method === "Target.attachToTarget") return { sessionId: target }
          if (method === "Target.closeTarget") return {}
          if (method === "Fetch.enable") {
            allowed.push(...params.patterns)
            return {}
          }
          if (method === "Page.navigate") {
            visits.push(params.url)
            const events = pages[new URL(params.url).pathname] ?? []
            for (const [path, body, status = 200, method = "GET", session = target] of events) {
              const requestId = bodies.size + 1
              bodies.set(requestId, { path, body })
              await observer(session, { requestId, request: { url: new URL(path, site).href, method }, responseStatusCode: status })
            }
            return {}
          }
          if (method === "Fetch.continueRequest") {
            continued.push(params.requestId)
            return {}
          }
          if (method === "Fetch.getResponseBody") {
            const { path, body } = bodies.get(params.requestId)
            reads.push(path)
            if (typeof body === "string") return { body }
            return { base64Encoded: true, body: Buffer.from(JSON.stringify(body)).toString("base64") }
          }
          throw new Error("Unexpected command")
        },
      }
    },
  }
  return {
    reads, visits, continued, allowed,
    closed: () => closed,
    run: (params = {}) => readDashboard({ profile: identity.profile, ...params }, options),
  }
}

const dashboard = [
  [me, { data: { id: 8, other: 17 } }],
  [quality, { summary: { quality_tier: { tier: "B", active: true }, passed: 1, judged: 4, in_progress: 3, pass_rate_pct: 25, concurrency: 2, concurrency_max: 32, extra: 99 } }],
  [stats + "?tz=8", { data: { today_requests: 8, total_tokens: 0, average_duration_ms: 256, extra: 5 } }],
]

test("官网自行刷新后返回统计，只读取允许的 GET 响应并丢弃无关字段", async () => {
  const fixture = reader({ "/dashboard": [
    [me, {}, 401], ["/api/v1/auth/login", {}, 200, "POST"], ["/api/v1/auth/refresh", {}], ["/api/v1/keys", {}],
    [me + "/extra", {}], ["https://example.org" + quality, {}], [quality, {}, 200, "POST"], [stats, {}, 200, "GET", 200],
    ...dashboard,
  ] })
  const result = await fixture.run({ owner: ownerHash(8) })
  assert.deepEqual(result, {
    owner: ownerHash(8), quality: { tier: "B", passed: 1, judged: 4, in_progress: 3, pass_rate_pct: 25, concurrency: 2, concurrency_max: 32 },
    stats: { today_requests: 8, total_tokens: 0, average_duration_ms: 256 },
  })
  assert.equal(fixture.continued.length, 11)
  assert.deepEqual(fixture.reads, dashboard.map(([p]) => p))
  assert.deepEqual(fixture.visits, [site + "/dashboard"])
  assert.equal(fixture.allowed.length, 3)
  assert.ok(fixture.allowed.every(p => p.requestStage === "Response"))
  assert.equal(fixture.closed(), true)
})

test("确认绑定时额外读取分组，保留零倍率并复核账号", async () => {
  const plans = [{ id: 1, name: "示例", status: "active", rate_multiplier: 0 }]
  for (const data of [plans, { items: plans }]) {
    const fixture = reader({ "/dashboard": dashboard, "/keys": [[me, { data: { id: "8" } }], [groups, { data }]] })
    const result = await fixture.run({ groups: true })
    assert.deepEqual(result.groups, plans)
    assert.deepEqual(fixture.visits, [site + "/dashboard", site + "/keys"])
  }
  const wrong = reader({ "/dashboard": dashboard, "/keys": [[me, { data: { id: 9 } }], [groups, { data: plans }]] })
  await assert.rejects(wrong.run({ groups: true }), /账号不一致/)
  assert.equal(wrong.closed(), true)
  const other = reader({ "/dashboard": dashboard })
  await assert.rejects(other.run({ groups: true, owner: ownerHash(2) }), /原账号/)
  assert.equal(other.visits.length, 1)
})

test("分组页若未验证账号则丢弃目录，保留已核实的仪表盘数据", async () => {
  const fixture = reader({ "/dashboard": dashboard, "/keys": [[groups, { data: [{ id: 1, name: "未核实" }] }]] })
  const result = await fixture.run({ groups: true })
  assert.equal(result.groups, undefined)
  assert.equal(result.owner, ownerHash(8))
  assert.equal(result.stats.today_requests, 8)
})

test("网页登录失效、访问拒绝和统计缺失各自提示，保留可用的部分数据", async () => {
  for (const [events, expected] of [
    [[[me, {}, 401]], /登录/],
    [[[me, {}, 403]], /验证/],
    [[[me, "not JSON"]], /核对/],
    [[dashboard[0]], /未返回统计/],
  ]) {
    const fixture = reader({ "/dashboard": events })
    await assert.rejects(fixture.run(), expected)
    assert.equal(fixture.closed(), true)
  }
  const partial = reader({ "/dashboard": [dashboard[0], [quality, "not JSON"], dashboard[2]] })
  const result = await partial.run()
  assert.equal(result.quality, undefined)
  assert.equal(result.stats.today_requests, 8)
})

test("取消操作后关闭读取进程，非法或缺失的身份目录无法启动 Chrome", async () => {
  const fixture = reader({})
  const controller = new AbortController()
  const task = fixture.run({ signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(task, { name: "AbortError" })
  if (fixture.visits.length) assert.equal(fixture.closed(), true)
  for (const invalid of ["", null, "../outside", "01234567-0000-0000-0000-000000000000"]) {
    await assert.rejects(existingIdentity(invalid), /身份/)
  }
  const one = await createIdentity(), two = await createIdentity()
  assert.notEqual(one.directory, two.directory)
  await one.discard()
  assert.equal(await existingIdentity(two.profile), two.directory)
  await two.discard()
})

test("后台统计只复用无界面进程的空白页，核实来源后沿用账号 API 的 HTTP 客户端标识", async () => {
  const commands = []
  const navigations = []
  const stopped = new AbortController().signal
  const reader = {
    stopped, accountAgent: "Chrome fixture",
    async send(method, params) {
      commands.push(method)
      if (method === "Target.getTargets") return { targetInfos: [
        { type: "page", targetId: "other-tab", url: site + "/dashboard" },
        { type: "page", targetId: "reader-tab", url: "about:blank" },
      ] }
      if (method === "Target.attachToTarget") {
        assert.equal(params.targetId, "reader-tab")
        return { sessionId: "reader-session" }
      }
      if (method === "Target.detachFromTarget" || method === "Network.enable") return {}
      if (method === "Network.setExtraHTTPHeaders") {
        assert.deepEqual(params, { headers: { "User-Agent": "Chrome fixture" } })
        return {}
      }
      if (method === "Page.navigate") {
        navigations.push(params.url)
        return {}
      }
      if (method === "Runtime.evaluate") {
        if (params.expression.startsWith("({ origin:")) {
          return { result: { value: { origin: site, ready: "complete" } } }
        }
        return { result: { value: {
          owner: { data: { id: 17 } },
          quality: { summary: { quality_tier: { tier: "A", active: true }, passed: 1, judged: 2, in_progress: 0, pass_rate_pct: 50, concurrency: 2, concurrency_max: 32 } },
          modelMetrics: [{ name: "gpt-6.3-astra", samples: 12, tiers: { A: { samples: 8, degraded_1h: 0.25 } } }],
          stats: { data: { today_requests: 1, total_requests: 2, average_duration_ms: 100 } },
          groups: { data: [{ id: 1, name: "线路", status: "active", rate_multiplier: 1 }] },
          keysStatus: 200, keys: [],
        } } }
      }
      throw new Error("unexpected " + method)
    },
    close() {},
  }
  const result = await readAccountBundle({ reader, timeoutMs: 2_000 })
  assert.equal(result.owner, ownerHash(17))
  assert.equal(result.quality.passed, 1)
  assert.equal(result.quality.in_progress, 0)
  assert.equal(result.quality.tier, "A")
  assert.deepEqual(result.modelMetrics, [{ id: "gpt-6.3-astra", tiers: { A: { samples: 8, degraded_1h: 0.25 } } }])
  assert.deepEqual(navigations, [site + "/favicon.ico"])
  assert.deepEqual(commands, [
    "Target.getTargets", "Target.attachToTarget", "Page.navigate", "Runtime.evaluate",
    "Network.enable", "Network.setExtraHTTPHeaders", "Runtime.evaluate", "Target.detachFromTarget",
  ])
})

test("后台空白页未就绪时等待或取消，始终不创建标签页", async () => {
  const commands = []
  const controller = new AbortController()
  const reader = {
    stopped: new AbortController().signal,
    async send(method) {
      commands.push(method)
      if (commands.length === 2) controller.abort()
      return { targetInfos: [{ type: "page", targetId: "unrelated", url: site + "/dashboard" }] }
    },
  }
  await assert.rejects(readAccountBundle({ reader, signal: controller.signal }), { name: "AbortError" })
  assert.deepEqual(commands, ["Target.getTargets", "Target.getTargets"])
})

test("临时身份没有登录令牌时不请求官网，并给出明确的未登录提示", async () => {
  const expression = bundleExpression(site)
  const missing = await runInNewContext(expression, {
    window: { localStorage: { getItem: () => null } },
    fetch: () => { throw new Error("官网请求不应发生") },
  })
  assert.equal(missing.loginState, "missing")
  assert.deepEqual(Object.keys(missing), ["loginState"])

  const commands = []
  const stopped = new AbortController().signal
  const reader = {
    stopped,
    async send(method, params) {
      commands.push(method)
      if (method === "Target.getTargets") return { targetInfos: [{ type: "page", targetId: "reader-tab", url: "about:blank" }] }
      if (method === "Target.attachToTarget") return { sessionId: "reader-session" }
      if (method === "Target.detachFromTarget") return {}
      if (method === "Page.navigate") return {}
      if (method === "Runtime.evaluate") {
        if (params.expression.startsWith("({ origin:")) {
          return { result: { value: { origin: site, ready: "complete" } } }
        }
        return { result: { value: missing } }
      }
      throw new Error("unexpected " + method)
    },
    close() {},
  }
  await assert.rejects(readAccountBundle({ reader, timeoutMs: 2_000 }), /暂未取得 Pirten 登录状态/)
  assert.ok(commands.includes("Target.detachFromTarget"))
})

function liveReader(value, failure) {
  const commands = []
  const reader = {
    live: true, stopped: new AbortController().signal,
    async send(method, params, sessionId) {
      commands.push({ method, params, sessionId })
      if (method === "Target.getTargets") return { targetInfos: [
        { type: "page", targetId: "unrelated", url: "https://example.org/dashboard" },
        { type: "service_worker", targetId: "worker", url: site + "/worker.js" },
        { type: "page", targetId: "signed-in", url: site + "/dashboard" },
      ] }
      if (method === "Target.attachToTarget") return { sessionId: "existing-session" }
      if (method === "Target.detachFromTarget") return {}
      if (method === "Runtime.evaluate") {
        assert.equal(sessionId, "existing-session")
        if (params.expression.startsWith("({ origin:")) return { result: { value: { origin: site, ready: "complete" } } }
        if (failure) throw failure
        assert.match(params.expression, /"refresh":false/)
        return { result: { value } }
      }
      throw new Error("登录读取不应导航或关闭现有页面")
    },
  }
  return { reader, commands }
}

test("原生登录直接读取现有官网标签页，结束后仅解除附着", async () => {
  const mock = liveReader({
    owner: { data: { id: 17 } },
    quality: { summary: { passed: 1, judged: 2 } },
    stats: { data: { total_requests: 5 } },
    keysStatus: 200, keys: [],
  })
  const result = await readAccountBundle({ reader: mock.reader })
  assert.equal(result.owner, ownerHash(17))
  assert.equal(result.stats.total_requests, 5)
  assert.deepEqual(mock.commands.map(command => command.method), [
    "Target.getTargets", "Target.attachToTarget", "Runtime.evaluate", "Runtime.evaluate", "Target.detachFromTarget",
  ])
  assert.equal(mock.commands[1].params.targetId, "signed-in")
  assert.equal(mock.commands.at(-1).params.sessionId, "existing-session")
})

test("现有官网页面缺少令牌、核验 401 或导航切换时继续等待登录", async () => {
  for (const value of [{ loginState: "missing" }, { ownerStatus: 401 }]) {
    const mock = liveReader(value)
    await assert.rejects(readAccountBundle({ reader: mock.reader }), SignInPendingError)
    assert.equal(mock.commands.at(-1).method, "Target.detachFromTarget")
  }
  const navigation = Object.assign(new Error("private navigation diagnostic"), { pageChanged: true })
  const mock = liveReader(undefined, navigation)
  await assert.rejects(readAccountBundle({ reader: mock.reader }), error => {
    assert.ok(error instanceof SignInPendingError)
    assert.doesNotMatch(error.message, /private navigation/)
    return true
  })
  assert.equal(mock.commands.at(-1).method, "Target.detachFromTarget")
})

test("官网限流只传递等待时长，支持秒数和 HTTP 日期", async () => {
  const now = Date.UTC(2026, 0, 1)
  const cases = [
    [me, 429, "12", 12_000],
    ["/api/v1/keys", 503, new Date(now + 25_000).toUTCString(), 25_000],
    ["/api/v1/keys", 429, "invalid", 0],
  ]
  for (const [path, status, hint, expected] of cases) {
    const value = await runInNewContext(bundleExpression(site, { refresh: false }), {
      URL, AbortSignal,
      Date: class extends Date { static now() { return now } },
      window: { localStorage: { getItem: () => "fixture" } },
      async fetch(url) {
        const route = new URL(url).pathname
        if (route === path) return new Response("private failure", { status, headers: { "Retry-After": hint } })
        if (route === me) return Response.json({ data: { id: 17 } })
        if (route === stats) return Response.json({ data: { total_requests: 5 } })
        return Response.json({})
      },
    })
    const { reader } = liveReader(value)
    await assert.rejects(readAccountBundle({ reader }), error => {
      assert.ok(error instanceof RetryableReadError)
      assert.equal(error.retryAfterMs, expected)
      assert.doesNotMatch(error.message, /private failure|invalid/)
      return true
    })
  }
})

test("临时故障可重试，官网拒绝访问时直接提示重新验证", async () => {
  const account = { owner: { id: 17 }, stats: { data: { today_requests: 0 } } }
  for (const value of [{ ownerStatus: 502 }, { ...account, keysStatus: 503 }, { owner: account.owner }]) {
    await assert.rejects(readAccountBundle({ reader: liveReader(value).reader }), RetryableReadError)
  }
  for (const value of [{ ownerStatus: 403 }, { ...account, keysStatus: 403 }]) {
    await assert.rejects(readAccountBundle({ reader: liveReader(value).reader }), error => {
      assert.ok(!(error instanceof RetryableReadError))
      assert.match(error.message, /403.*验证/)
      return true
    })
  }
})

test("官网标签页尚未打开时不会附着其他来源或创建新页面", async () => {
  const commands = []
  const reader = {
    live: true, stopped: new AbortController().signal,
    async send(method) {
      commands.push(method)
      return { targetInfos: [{ type: "page", targetId: "connection", url: "http://127.0.0.1:3000/connection" }] }
    },
  }
  await assert.rejects(readAccountBundle({ reader }), SignInPendingError)
  assert.deepEqual(commands, ["Target.getTargets"])
})

test("官网标签页还在初始 about:blank 或加载中时先等来源和文档就绪", async () => {
  const mock = liveReader({
    owner: { data: { id: 17 } }, quality: { summary: { passed: 1 } }, keysStatus: 200, keys: [],
  })
  const original = mock.reader.send
  let readiness = 0, captured = false
  mock.reader.send = async (method, params, sessionId) => {
    if (method === "Runtime.evaluate") {
      if (params.expression.startsWith("({ origin:")) {
        readiness++
        if (readiness === 1) return { result: { value: { origin: "null", ready: "complete" } } }
        if (readiness === 2) return { result: { value: { origin: site, ready: "loading" } } }
      } else {
        assert.equal(readiness, 3)
        captured = true
      }
    }
    return original(method, params, sessionId)
  }
  const result = await readAccountBundle({ reader: mock.reader, timeoutMs: 2_000 })
  assert.equal(result.owner, ownerHash(17))
  assert.equal(captured, true)
  assert.equal(readiness, 3)
})

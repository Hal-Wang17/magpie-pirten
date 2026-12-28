import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { webAccount } from "../account.mjs"
import { RetryableReadError } from "../browser.mjs"
import { openChromeIdentity, signedInTitle, watchSignedInWindow } from "../chrome-identity.mjs"
import { listenLocal, startChromeLogin } from "../chrome-login.mjs"
import { groupChoices, WebError } from "../routes.mjs"

const groups = [
  { id: 1, name: "共享线路", rate_multiplier: "0" },
  { id: 2, name: "共享线路", rate_multiplier: 0 },
  { id: 3, name: "停用", status: "disabled" },
]
const fixture = () => ({
  owner: randomUUID(), groups,
  quality: { passed: 3, judged: 4, pass_rate_pct: 75, concurrency: 2, concurrency_max: 32 },
  stats: { today_requests: 9 },
})

// Exercise the real callback server and form parser with disposable browser windows.
async function launch({ data = fixture(), account, signal, timeoutMs = 5_000, dashboard, open } = {}) {
  const sessions = [], discarded = [], reads = []
  const step = Array.from({ length: 4 }, () => Promise.withResolvers())
  const web = webAccount({
    chromeOpen: options => startChromeLogin({
      ...options, timeoutMs,
      async create() {
        const profile = randomUUID()
        return { profile, directory: profile, async discard() { discarded.push(profile) } }
      },
      open: open ?? (async (url, { directory, signal }) => {
        const { promise: closed, resolve: close } = Promise.withResolvers()
        signal.addEventListener("abort", close, { once: true })
        const session = { url, directory, close, closed }
        step[sessions.length].resolve(session)
        sessions.push(session)
        return session
      }),
      dashboard: dashboard ?? (async options => { reads.push(options); return data }),
    }),
  })
  const login = await web.chromeMethod.authorize({}, { signal, account })
  assert.equal(login.method, "auto")
  assert.equal(login.opened, true)
  assert.equal(login.url, "")
  return { login, discarded, sessions, reads, first: step[0].promise, second: step[1].promise, steps: step }
}

async function post(url, values, origin = new URL(url).origin) {
  return fetch(url, { method: "POST", headers: { origin }, body: new URLSearchParams(values) })
}

async function begin(context) {
  const { url } = await context.first
  const answer = await post(url, { action: "read" })
  assert.equal(answer.status, 200)
  return context.second
}

async function bind(context, apiKey, group = "1", keep = false) {
  const { url } = await begin(context)
  const answer = await post(url, { action: "bind", apiKey, group, ...(keep ? { keep: "yes" } : {}) })
  assert.equal(answer.status, 200)
  assert.ok(!apiKey || !(await answer.text()).includes(apiKey))
  return context.login.callback()
}

test("系统分配浏览器禁用的动态端口时先释放再重新监听", async () => {
  const ports = [6000, 6667, 10080, 52416]
  const server = new EventEmitter()
  let closes = 0
  server.listen = (port, host) => {
    assert.equal(port, 0)
    assert.equal(host, "127.0.0.1")
    queueMicrotask(() => server.emit("listening"))
  }
  server.close = callback => { closes++; callback() }
  server.address = () => ({ port: ports.shift() })
  const address = await listenLocal(server, new AbortController().signal)
  assert.equal(address.origin, "http://127.0.0.1:52416")
  assert.equal(closes, 3)
})

test("交互阶段使用指定 Chrome 和临时目录，不启用自动化、调试端口或无痕共享", async () => {
  const controller = new EventEmitter()
  const url = "http://127.0.0.1:12345/temporary"
  const opened = await openChromeIdentity(url, {
    program: process.execPath, directory: process.cwd(),
    start(executable, args, options) {
      assert.equal(executable, process.execPath)
      assert.ok(args.includes("--user-data-dir=" + process.cwd()))
      assert.equal(args.at(-1), url)
      assert.ok(!args.some(arg => /debugging|automation|headless|incognito|extension/.test(arg)))
      assert.equal(options.shell, false)
      queueMicrotask(() => controller.emit("spawn"))
      return controller
    },
  })
  controller.emit("exit", 0)
  await opened.closed
})

test("窗口标题只接受已登录控制台页面，连续稳定后才触发读取", async () => {
  for (const title of [
    "连接 Pirten 到 Magpie - Google Chrome",
    "登录 - Pirten 开发者计划 - Google Chrome",
    "验证失败 - Cloudflare - Google Chrome",
    "Just a moment... - Cloudflare",
  ]) assert.equal(signedInTitle(title), false, title)
  for (const title of [
    "仪表盘 - Pirten 开发者计划 - Google Chrome",
    "API 密钥 - Pirten 开发者计划 - Google Chrome",
    "使用记录 - Pirten 开发者计划 - Google Chrome",
    "Dashboard - Pirten Developer Program - Google Chrome",
  ]) assert.equal(signedInTitle(title), true, title)

  const titles = [
    "登录 - Pirten 开发者计划 - Google Chrome",
    "验证失败 - Cloudflare - Google Chrome",
    "仪表盘 - Pirten 开发者计划 - Google Chrome",
    "仪表盘 - Pirten 开发者计划 - Google Chrome",
    "仪表盘 - Pirten 开发者计划 - Google Chrome",
  ]
  const triggered = Promise.withResolvers()
  const controller = new AbortController()
  const stop = watchSignedInWindow({ pid: 1234 }, triggered.resolve, controller.signal, {
    intervalMs: 1, stable: 3, title: async () => titles.shift() ?? "",
  })
  await triggered.promise
  stop()
  assert.deepEqual(titles, [])
})

test("只有用户确认后才读取仪表盘，绑定页和原登录身份隔离，默认清理二者", async () => {
  const data = fixture()
  const key = randomUUID()
  const context = await launch({ data })
  const { url, directory } = await context.first
  const response = await fetch(url)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(response.headers.get("referrer-policy"), "same-origin")
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/)
  const html = await response.text()
  assert.match(html, /free\.pirten\.com\/dashboard/)
  assert.match(html, /free\.pirten\.com\/keys/)
  assert.doesNotMatch(html, /name="apiKey"/)
  assert.equal(context.reads.length, 0)
  const second = await begin(context)
  assert.notEqual(second.directory, directory)
  assert.equal(context.reads[0].profile, directory)
  assert.equal(context.reads[0].groups, true)
  const binding = await (await fetch(second.url)).text()
  assert.match(binding, /共享线路 · 0× · #1/)
  assert.match(binding, /共享线路 · 0× · #2/)
  assert.match(binding, /75\.0%/)
  assert.match(binding, /type="password" name="apiKey"/)
  assert.doesNotMatch(binding, /停用|checked/)
  assert.ok(!binding.includes(data.owner))
  const result = await post(second.url, { action: "bind", group: "1", apiKey: key })
  assert.equal(result.status, 200)
  const saved = await context.login.callback()
  assert.equal(saved.type, "success")
  assert.equal(saved.access, key)
  assert.equal(saved.metadata.pirtenOwner, data.owner)
  assert.equal(saved.metadata.pirtenRoute, groupChoices(groups)[1].route)
  assert.equal(saved.metadata.pirtenRate, "0")
  assert.equal(saved.metadata.pirtenProfile, undefined)
  assert.equal(JSON.parse(saved.metadata.pirtenSnapshot).stats.today_requests, 9)
  assert.ok(!JSON.stringify(saved.metadata).includes(key))
  assert.deepEqual(context.discarded.sort(), [directory, second.directory].sort())
})

test("只有主动保留身份时才留下官网资料，重登沿用所属线路和原密钥", async () => {
  const data = fixture()
  const key = randomUUID()
  const context = await launch({ data })
  const saved = await bind(context, key, "1", true)
  assert.equal(saved.metadata.pirtenProfile, context.sessions[0].directory)
  assert.deepEqual(context.discarded, [context.sessions[1].directory])
  const relogin = await launch({ data, account: saved })
  const again = await bind(relogin, "", "0")
  assert.equal(again.access, key)
  assert.equal(again.metadata.pirtenRoute, saved.metadata.pirtenRoute)
  assert.equal(again.accountId, saved.accountId)
  assert.equal(again.metadata.pirtenProfile, undefined)
})

test("同名线路的两个并发账号相互隔离，旧账号重登拒绝换人或换组", async () => {
  const first = fixture(), second = fixture()
  const [a, b] = await Promise.all([launch({ data: first }), launch({ data: second })])
  const [left, right] = await Promise.all([bind(a, randomUUID()), bind(b, randomUUID())])
  assert.notEqual(left.accountId, right.accountId)
  assert.notEqual(left.metadata.pirtenOwner, right.metadata.pirtenOwner)
  assert.equal(left.metadata.pirtenRoute, right.metadata.pirtenRoute)
  for (const data of [second, { ...first, groups: [groups[0]] }]) {
    const context = await launch({ data, account: left })
    await begin(context)
    const result = await context.login.callback()
    assert.equal(result.type, "failed")
    assert.match(result.error, /原账号|原线路/)
    assert.equal(context.discarded.length, 2)
  }
})

test("跨站、过期路径和伪造分组选项无效，掩码密钥与重复字段拒绝提交", async () => {
  const context = await launch()
  const { url } = await context.first
  assert.equal((await fetch(url + "x")).status, 404)
  assert.equal((await post(url, { action: "read" }, "https://example.org")).status, 403)
  assert.equal((await post(url, { action: "read" }, "null")).status, 403)
  const { url: bindUrl } = await begin(context)
  const key = randomUUID()
  for (const bad of [
    { action: "bind", apiKey: key, group: "2" },
    { action: "bind", apiKey: "***", group: "1" },
    [["action", "bind"], ["apiKey", key], ["apiKey", key], ["group", "1"]],
  ]) {
    const response = await post(bindUrl, bad)
    assert.equal(response.status, 400)
    assert.ok(!(await response.text()).includes(key))
  }
  const good = { action: "bind", apiKey: key, group: "1" }
  const attempts = await Promise.allSettled([post(bindUrl, good), post(bindUrl, good)])
  assert.equal(attempts.filter(r => r.value?.ok).length, 1)
  assert.equal((await context.login.callback()).access, key)
})

test("无分组时按本次所选密钥区分，旧密钥账号重登需匹配原密钥", async () => {
  const data = { ...fixture(), groups: [] }
  const account = { key: randomUUID() }
  const context = await launch({ data, account })
  const { url } = await begin(context)
  const invalid = await post(url, { action: "bind", apiKey: randomUUID(), group: "key" })
  assert.equal(invalid.status, 400)
  assert.match(await invalid.text(), /原密钥/)
  assert.equal((await post(url, { action: "bind", apiKey: account.key, group: "key" })).status, 200)
  const saved = await context.login.callback()
  assert.equal(saved.access, account.key)
  assert.equal(saved.metadata.pirtenRate, undefined)
  assert.equal(saved.metadata.pirtenRoute, undefined)
  const upgrade = await launch({ data: { ...data, groups }, account: saved })
  const upgraded = await bind(upgrade, account.key)
  assert.equal(upgraded.metadata.pirtenRoute, groupChoices(groups)[1].route)
  assert.equal(upgraded.accountId, saved.accountId)
  assert.equal(webAccount().same(saved, upgraded), true)
})

test("提前关闭、取消与超时会清理本次身份，未确认时不读官网", async () => {
  for (const mode of ["close", "cancel", "timeout"]) {
    const controller = new AbortController()
    const context = await launch({ timeoutMs: mode === "timeout" ? 100 : 5000 })
    const first = await context.first
    const pending = context.login.callback(null, { signal: controller.signal })
    if (mode === "close") first.close()
    if (mode === "cancel") controller.abort()
    const result = await pending
    assert.equal(result.type, "failed")
    assert.match(result.error, mode === "timeout" ? /超时/ : /取消/)
    assert.deepEqual(context.discarded, [first.directory])
    assert.equal(context.reads.length, 0)
  }
})

test("正在读取统计时关闭确认窗口，取消后台读取并等待退出后再清理", async () => {
  let stopped = false
  const context = await launch({ async dashboard({ signal }) {
    try { await delay(5000, null, { signal }) } finally { stopped = signal.aborted }
    return fixture()
  } })
  const { url, close } = await begin(context)
  const pending = await fetch(url)
  assert.equal(pending.headers.get("refresh"), "1")
  assert.match(await pending.text(), /正在读取/)
  close()
  const result = await context.login.callback()
  assert.equal(result.type, "failed")
  assert.ok(stopped)
  assert.equal(context.discarded.length, 2)
})

test("验证失败可以在原身份重试，账号与确认页隔离，成功后只保存最后一次确认", async () => {
  const profiles = []
  const context = await launch({ async dashboard({ profile }) {
    profiles.push(profile)
    if (profiles.length === 1) throw new RetryableReadError("HTTP 401，请重新登录")
    return fixture()
  } })
  const { url } = await begin(context)
  const retry = await (await fetch(url)).text()
  assert.match(retry, /HTTP 401/)
  assert.doesNotMatch(retry, /name="apiKey"/)
  assert.equal((await post(url, { action: "bind" })).status, 400)
  assert.equal((await post(url, { action: "retry" })).status, 200)
  const login = await context.steps[2].promise
  assert.equal(login.directory, context.sessions[0].directory)
  assert.equal((await post(login.url, { action: "read" })).status, 200)
  const confirmation = await context.steps[3].promise
  assert.equal(confirmation.directory, context.sessions[1].directory)
  assert.notEqual(confirmation.url, url)
  const key = randomUUID()
  const result = await post(confirmation.url, { action: "bind", apiKey: key, group: "0" })
  assert.equal(result.status, 200)
  assert.equal((await context.login.callback()).access, key)
  assert.deepEqual(profiles, [login.directory, login.directory])
  assert.equal(context.discarded.length, 2)
})

test("Chrome 启动错误和底层响应正文不出现在 Magpie，已知错误提供可操作信息", async () => {
  const secret = randomUUID()
  const context = await launch({ async open() { throw new Error(secret) } })
  const failed = await context.login.callback()
  assert.equal(failed.type, "failed")
  assert.ok(!JSON.stringify(failed).includes(secret))
  assert.equal(context.discarded.length, 1)
  const expired = await launch({ dashboard: async () => { throw new WebError("请重新登录") } })
  await begin(expired)
  assert.equal((await expired.login.callback()).error, "请重新登录")
  assert.equal(expired.discarded.length, 2)
})

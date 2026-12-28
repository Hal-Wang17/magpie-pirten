import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { after, before } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { readSystemAccount } from "../browser.mjs"

const site = "https://free.pirten.com"
const owner = "/api/v1/auth/me"
const keys = "/api/v1/keys?page=1&page_size=200"
const previousRoot = process.env.XDG_CONFIG_HOME
let root
before(async () => {
  root = await mkdtemp(join(tmpdir(), "pirten-signin-"))
  process.env.XDG_CONFIG_HOME = root
})
after(async () => {
  if (previousRoot === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = previousRoot
  await rm(root, { recursive: true, force: true })
})

function windowFixture(visit) {
  const page = new EventEmitter()
  const visits = []
  const phases = []
  let address = "about:blank"
  let closed = false
  let opens = 0
  let closes = 0
  const frame = {}
  function move(path) {
    address = new URL(path, site).href
    page.emit("framenavigated", frame)
  }
  function emit(path, data, status = 200, source = frame) {
    const url = () => new URL(path, site).href
    const request = {
      method: () => "GET", url, frame: () => source,
      response: async () => {
        const code = await status
        return {
          url, request: () => request, status: () => code, ok: () => code === 200,
          headerValue: async () => null, json: async () => ({ data: await data }),
        }
      },
    }
    page.emit("request", request)
  }
  function routes(id = 7) {
    emit(owner, { id })
    emit(keys, { items: [{ status: "active", key: randomUUID(), group_id: 1 }] })
    emit("/api/v1/groups/available", [{ id: 1, name: "测试线路" }])
  }
  const controls = { move, emit, routes, close: () => { closed = true } }
  page.url = () => address
  page.isClosed = () => closed
  page.mainFrame = () => frame
  page.goto = async url => {
    assert.equal(new URL(url).origin, site)
    const path = new URL(url).pathname
    visits.push(path)
    move(path)
    return visit(path, controls, visits.length)
  }
  const options = {
    detect: async () => "chrome",
    progress: phase => phases.push(phase),
    async open(directory, headless, signal, family) {
      assert.ok(directory.startsWith(root))
      assert.equal(family, "chrome")
      assert.equal(headless, false)
      signal.throwIfAborted()
      closed = false
      opens++
      return { pages: () => [page], async close() { closes++; closed = true } }
    },
  }
  return {
    visits, phases, controls,
    start: (signal, recover) => readSystemAccount(signal, { ...options, recover }),
    counts: () => [opens, closes],
    checkCleanup() {
      assert.equal(page.listenerCount("request"), 0)
      assert.equal(page.listenerCount("framenavigated"), 0)
    },
  }
}

const bounded = { timeout: 7000 }

test("首次登录仅观察当前窗口，在登录、验证和账号确认前不跳转，线路就绪后自动关窗", bounded, async t => {
  const waiting = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const browser = windowFixture((path, { move, emit }) => {
    if (path === "/dashboard") {
      move("/login")
      emit(owner, {}, 401)
      emit("https://example.org/api/v1/auth/me", { id: 8 })
      emit(owner, { id: 9 }, 200, {})
      move("/dashboard")
      waiting.resolve()
    } else {
      emit(owner, { id: 7 })
      ready.resolve()
    }
  })
  const result = browser.start(t.signal)
  await waiting.promise
  await delay(480)
  assert.deepEqual(browser.visits, ["/dashboard"])
  browser.controls.emit(owner, { id: 7 })
  await ready.promise
  assert.deepEqual(browser.counts(), [1, 0])
  assert.deepEqual(browser.visits, ["/dashboard", "/keys"])
  browser.controls.routes()
  const account = await result
  assert.deepEqual(account.routes.map(route => route.name), ["测试线路"])
  assert.deepEqual(browser.counts(), [1, 1])
  assert.ok(browser.phases.includes("reading"))
  browser.checkCleanup()
  await account.discard()
})

test("直接回到线路页时保留早到响应，允许官网在 401 后自行完成验证", bounded, async t => {
  const browser = windowFixture((_path, { move, emit, routes }) => {
    move("/login")
    emit(owner, {}, 401)
    emit(keys, {}, 403)
    routes()
    move("/keys")
  })
  const account = await browser.start(t.signal)
  assert.equal(account.routes.length, 1)
  assert.deepEqual(browser.visits, ["/dashboard"])
  assert.deepEqual(browser.counts(), [1, 1])
  browser.checkCleanup()
  await account.discard()
})

test("账号恢复后给缺失的线路重新计时，超时在同一窗口重试", bounded, async t => {
  const clock = Date.now
  let offset = 0
  t.mock.method(Date, "now", () => clock() + offset)
  const waiting = Promise.withResolvers()
  const browser = windowFixture((path, { emit, routes }, n) => {
    if (path === "/dashboard") return emit(owner, { id: 7 })
    if (n > 2) return routes()
    emit(owner, {}, 401)
    waiting.resolve()
  })
  const result = browser.start(t.signal)
  await waiting.promise
  await delay(50)
  offset += 35_000
  await delay(450)
  assert.equal(browser.phases.at(-1), "interactive")
  browser.controls.emit(owner, { id: 7 })
  await delay(450)
  assert.equal(browser.phases.at(-1), "reading")
  assert.equal(browser.visits.length, 2)
  offset += 31_000
  const account = await result
  assert.deepEqual(browser.visits, ["/dashboard", "/keys", "/keys"])
  assert.deepEqual(browser.counts(), [1, 1])
  await account.discard()
})

test("账号和线路分开确认，迟到的旧 401 和 503 不覆盖恢复结果", bounded, async t => {
  const oldOwner = Promise.withResolvers()
  const oldKeys = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  const browser = windowFixture((path, { emit }) => {
    if (path === "/dashboard") return emit(owner, { id: 7 })
    emit(owner, {}, oldOwner.promise)
    emit(keys, {}, oldKeys.promise)
    emit(owner, {}, 401)
    emit(keys, {}, 403)
    waiting.resolve()
  })
  const result = browser.start(t.signal)
  await waiting.promise
  await delay(40)
  browser.controls.emit(owner, { id: 7 })
  await delay(400)
  assert.equal(browser.phases.at(-1), "interactive")
  assert.deepEqual(browser.counts(), [1, 0])
  browser.controls.emit(keys, { items: [{ status: "active", key: randomUUID() }] })
  await delay(20)
  oldOwner.resolve(401)
  oldKeys.resolve(503)
  const account = await result
  assert.equal(browser.phases.at(-1), "reading")
  assert.deepEqual(browser.visits, ["/dashboard", "/keys"])
  assert.deepEqual(browser.counts(), [1, 1])
  await account.discard()
})

test("线路页验证持续超过读取时限也不主动刷新", bounded, async t => {
  const clock = Date.now
  let offset = 0
  t.mock.method(Date, "now", () => clock() + offset)
  const waiting = Promise.withResolvers()
  const browser = windowFixture((path, { emit }) => {
    if (path === "/dashboard") return emit(owner, { id: 7 })
    waiting.resolve()
    return { status: () => 403 }
  })
  const result = browser.start(t.signal)
  await waiting.promise
  offset += 40_000
  await delay(500)
  assert.equal(browser.phases.at(-1), "interactive")
  assert.deepEqual(browser.counts(), [1, 0])
  browser.controls.move("/keys")
  browser.controls.routes()
  const account = await result
  assert.deepEqual(browser.visits, ["/dashboard", "/keys"])
  await account.discard()
})

test("同一标签页再次要求登录，忽略上一次登录迟到的账号及线路", bounded, async t => {
  const old = Promise.withResolvers()
  const browser = windowFixture(async (path, { move, emit, routes }, n) => {
    if (path === "/dashboard") return emit(owner, { id: 1 })
    if (n === 2) {
      emit(owner, old.promise)
      emit(keys, { items: [] })
      await delay(20)
      move("/login")
      emit(owner, { id: 7 })
      move("/dashboard")
      old.resolve({ id: 1 })
    } else routes()
  })
  const account = await browser.start(t.signal)
  assert.equal(account.routes.length, 1)
  assert.deepEqual(browser.visits, ["/dashboard", "/keys", "/keys"])
  assert.deepEqual(browser.counts(), [1, 1])
  await account.discard()
})

test("登录表单上的未授权请求不阻止登录后仪表盘仅凭统计进入线路页", bounded, async t => {
  const browser = windowFixture((path, { move, emit, routes }) => {
    if (path === "/keys") return routes()
    move("/login")
    emit(owner, {}, 401)
    move("/dashboard")
    emit("/api/v1/usage/dashboard/stats", { total_requests: 0 })
  })
  const account = await browser.start(AbortSignal.any([t.signal, AbortSignal.timeout(3000)]))
  assert.deepEqual(browser.visits, ["/dashboard", "/keys"])
  assert.deepEqual(browser.counts(), [1, 1])
  await account.discard()
})

test("官网以 503 要求网站验证时继续等待原窗口", bounded, async t => {
  const waiting = Promise.withResolvers()
  const browser = windowFixture((path, { emit }) => {
    if (path === "/dashboard") return emit(owner, { id: 7 })
    waiting.resolve()
    return { status: () => 503, headerValue: async () => "challenge" }
  })
  const result = browser.start(t.signal)
  const checked = waiting.promise.then(async () => {
    await delay(500)
    assert.equal(browser.phases.at(-1), "interactive")
    assert.deepEqual(browser.counts(), [1, 0])
    browser.controls.move("/keys")
    browser.controls.routes()
  })
  const [account] = await Promise.all([result, checked])
  assert.deepEqual(browser.visits, ["/dashboard", "/keys"])
  await account.discard()
})

test("仪表盘只返回统计时也可继续，线路页仍需单独确认账号", bounded, async t => {
  const browser = windowFixture((path, { emit, routes }) => {
    if (path === "/dashboard") emit("/api/v1/usage/dashboard/stats", { total_requests: 0 })
    else routes()
  })
  const result = await browser.start(t.signal)
  assert.equal(result.routes.length, 1)
  await result.discard()
})

test("账号不一致时拒绝将新线路绑定到旧账号", bounded, async t => {
  const browser = windowFixture((path, { emit, routes }) => {
    if (path === "/dashboard") emit(owner, { id: 13 })
    else routes()
  })
  await assert.rejects(browser.start(t.signal), /账号不一致/)
  browser.checkCleanup()
})

test("没有可选线路时保留窗口，在本机连接页重试后完成", bounded, async t => {
  const browser = windowFixture((path, { emit, routes }, n) => {
    if (path === "/dashboard") return emit(owner, { id: 7 })
    if (n === 2) {
      emit(owner, { id: 7 })
      emit(keys, { items: [{ status: "disabled", key: randomUUID() }] })
    } else routes()
  })
  let retries = 0
  const account = await browser.start(t.signal, async (message, reopen) => {
    assert.match(message, /暂无可用线路/)
    assert.equal(reopen, false)
    assert.deepEqual(browser.counts(), [1, 0])
    retries++
  })
  assert.equal(retries, 1)
  assert.deepEqual(browser.counts(), [1, 1])
  await account.discard()
})

test("临时错误只自动重试一次，仍在同一窗口选线", bounded, async t => {
  const browser = windowFixture((path, { emit, routes }, n) => {
    if (path === "/dashboard") return emit(owner, { id: 7 })
    if (n < 4) throw new Error("network")
    routes()
  })
  let retries = 0
  const account = await browser.start(t.signal, async (message, reopen) => {
    assert.match(message, /网络连接/)
    assert.equal(reopen, false)
    retries++
  })
  assert.equal(retries, 1)
  assert.equal(browser.phases.filter(item => item === "retrying").length, 1)
  assert.deepEqual(browser.counts(), [1, 1])
  await account.discard()
})

for (const stage of ["/dashboard", "/keys"]) {
  test("在 " + stage + " 提前关窗后可在本次连接内重新打开", bounded, async t => {
    let interrupted = false
    const browser = windowFixture((path, { close, emit, routes }) => {
      if (path === stage && !interrupted) {
        interrupted = true
        return close()
      }
      if (path === "/dashboard") emit(owner, { id: 7 })
      else routes()
    })
    const account = await browser.start(t.signal, async (message, reopen) => {
      assert.match(message, /提前关闭/)
      assert.equal(reopen, true)
      browser.checkCleanup()
    })
    assert.deepEqual(browser.counts(), [2, 2])
    await account.discard()
  })
}

test("等待官网验证时取消，清理监听并忽略迟到的成功事件", bounded, async () => {
  const controller = new AbortController()
  const waiting = Promise.withResolvers()
  const browser = windowFixture((_path, { move }) => { move("/login"); waiting.resolve() })
  const result = browser.start(controller.signal)
  await waiting.promise
  controller.abort()
  await assert.rejects(result, { name: "AbortError" })
  browser.controls.routes()
  browser.checkCleanup()
  assert.deepEqual(browser.counts(), [1, 1])
  assert.deepEqual(browser.visits, ["/dashboard"])
})

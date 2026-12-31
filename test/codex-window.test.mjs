import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin from "../index.mjs"

const url = "https://free.pirten.com/v1/responses"
const ok = () => Response.json({ status: "completed", output: [] })

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "pirten-window-"))
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = root
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    await rm(root, { recursive: true, force: true })
  })
  const calls = []
  async function client(account, handler = ok, enabled = true) {
    const hooks = await plugin({
      magpie: { account: () => account, options: () => ({ codex_window_strict: enabled }) },
      async fetch(_, init) {
        calls.push({ account, init })
        return handler()
      },
    })
    const auth = { key: "fixture-key-" + account, accountId: "Pirten · 账号 " + account }
    const loader = await hooks.auth.loader(() => auth)
    return ({ session = "thread-one", window = "window-one", model = "gpt-6.3-astra", agent = "codex", signal, input = [], subagent } = {}) => {
      const headers = { "content-type": "application/json", "session-id": session, "x-magpie-caller-agent": agent }
      if (window) headers["x-codex-window-id"] = window
      if (subagent) headers["x-magpie-subagent"] = subagent
      return loader.fetch(url, { method: "POST", headers, signal, body: JSON.stringify({ model, input }) })
    }
  }
  return { calls, client, root }
}

const input = [{ type: "reasoning", encrypted_content: "pirten_ref:fixture" }]
const model = "gpt-6.3-astra"
const session = "thread-one"

async function history(root, rows, owner) {
  const dir = join(root, "magpie")
  await mkdir(dir, { recursive: true })
  if (owner) {
    const who = "pirten@pirten · 账号 " + owner.toLowerCase()
    const key = "pirten/" + model + "|" + session
    await writeFile(join(dir, "affinity.json"), JSON.stringify({ [key]: { who, model, at: new Date() } }))
  }
  if (rows) {
    const usage = rows.map(row => JSON.stringify({
      agent: "codex", provider: "pirten", model, req: "pirten/" + model, session, native_session: session,
      ep: "/v1/responses", status: 200, stop: "completed", providerAccount: "Pirten · 账号 A", ...row,
    }))
    await writeFile(join(dir, "usage.jsonl"), [...usage, '{"unfinished":'].join("\n"))
  }
}

test("中途开启绑定，已有引用按 Magpie 的会话记录找回账号，成功响应后落盘", async t => {
  const { client, root, calls } = await setup(t)
  await history(root, null, "A")
  const b = await client("B")
  const blocked = await b({ input })
  assert.equal(blocked.status, 422)
  assert.equal(blocked.headers.get("x-magpie-shape-refused"), "1")
  assert.equal(calls.length, 0)
  const a = await client("A")
  assert.equal((await a({ input })).status, 200)
  assert.deepEqual(JSON.parse(calls[0].init.body).input, input)
  await history(root, null, "B")
  assert.equal((await b({ input })).status, 422)
  assert.equal((await a({ input })).status, 200)
  assert.deepEqual(calls.map(call => call.account), ["A", "A"])
})

test("按最近一次同会话同模型成功回复恢复，忽略后续 400、流错误以及其他会话和模型", async t => {
  const { client, root, calls } = await setup(t)
  const other = { providerAccount: "Pirten · 账号 B" }
  await history(root, [
    other, {}, { ...other, status: 400 }, { ...other, err_type: "invalid_request_error" },
    { ...other, stop: "failed" }, { ...other, provider: "another" }, { ...other, req: "pirten/" + model + "@other" },
    { ...other, session: "another", native_session: "another" }, { ...other, agent: "claude" },
    { ...other, subagent: "child" }, { ...other, kind: "thread_title" },
  ])
  const b = await client("B")
  assert.equal((await b({ input, window: "" })).status, 422)
  const failure = await client("A", () => new Response(null, { status: 400 }))
  assert.equal((await failure({ input, window: "" })).status, 400)
  assert.equal((await b({ input, window: "" })).status, 422)
  const a = await client("A")
  assert.equal((await a({ input, window: "" })).status, 200)
  assert.deepEqual(calls.map(call => call.account), ["A", "A"])
})

test("新窗、文本里引用的示例、子代理、其他模型和开关关闭时不会继承主会话的旧账号", async t => {
  const { client, root } = await setup(t)
  await history(root, [{}], "A")
  const b = await client("B")
  const off = await client("B", ok, false)
  assert.equal((await off({ input })).status, 200)
  assert.equal((await b({ input, subagent: "child" })).status, 200)
  assert.equal((await b({ input, model: "gpt-6.2-sol" })).status, 200)
  assert.equal((await b({ input: [{ role: "user", content: JSON.stringify(input) }] })).status, 200)
  assert.equal((await b({ window: "window-two" })).status, 200)
})

test("跨块读取用量记录，最近成功账号优先于过时的会话保持记录", async t => {
  const { client, root, calls } = await setup(t)
  const b = await client("B")
  await history(root, [
    { providerAccount: "Pirten · 账号 B" },
    { padding: "字".repeat(50000) },
    { providerAccount: "Pirten · 账号 B", status: 400, padding: "x".repeat(65500) },
  ], "B")
  assert.equal((await b({ input })).status, 422)
  assert.equal(calls.length, 0)
  const a = await client("A")
  assert.equal((await a({ input })).status, 200)
})

test("缺少或损坏的本地历史允许原路由工作，只有成功应答才会绑定", async t => {
  const { client, root } = await setup(t)
  await history(root, [], "A")
  await writeFile(join(root, "magpie", "affinity.json"), "{")
  const a = await client("A", () => new Response(null, { status: 400 }))
  const b = await client("B")
  assert.equal((await a({ input })).status, 400)
  assert.equal((await b({ input })).status, 200)
  assert.equal((await a({ input })).status, 422)
})

test("只绑定同一会话、窗口和请求模型，重载后仍生效，关闭后放行", async t => {
  const { calls, client, root } = await setup(t)
  const a = await client("A")
  assert.equal((await a()).status, 200)
  const b = await client("B")
  const blocked = await b()
  assert.equal(blocked.status, 422)
  assert.equal(blocked.headers.get("x-magpie-shape-refused"), "1")
  assert.equal((await blocked.json()).error.code, "pirten_window_bound")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers.get("session-id"), "thread-one")
  assert.equal(calls[0].init.headers.get("x-codex-window-id"), "window-one")
  const directory = join(root, "magpie", "pirten-windows")
  const files = await readdir(directory)
  assert.equal(files.length, 1)
  assert.match(files[0], /^[a-f0-9]{64}\.json$/)
  assert.match(await readFile(join(directory, files[0]), "utf8"), /^\{"account":"[a-f0-9]{64}","owner":"[a-f0-9]{64}"\}$/)
  assert.equal((await b({ window: "window-two" })).status, 200)
  assert.equal((await b({ session: "thread-two" })).status, 200)
  assert.equal((await b({ model: "gpt-6.2-sol" })).status, 200)
  assert.equal((await a()).status, 200)
  const off = await client("B", ok, false)
  assert.equal((await off()).status, 200)
  assert.equal((await b()).status, 422)
})

test("缺窗口时按会话绑定，其他客户端正常请求", async t => {
  const { calls, client } = await setup(t)
  const a = await client("A")
  const b = await client("B")
  assert.equal((await a({ window: "" })).status, 200)
  assert.equal((await b({ window: "" })).status, 422)
  assert.equal((await b({ window: "", agent: "other" })).status, 200)
  assert.equal((await b({ window: "", session: "thread-two" })).status, 200)
  assert.deepEqual(calls.map(call => call.account), ["A", "B", "B"])
})

test("并发首发等待同一窗口的首次应答，取消等待不会解除绑定", async t => {
  const { calls, client } = await setup(t)
  const open = Promise.withResolvers()
  const started = Promise.withResolvers()
  const a = await client("A", () => {
    started.resolve()
    return open.promise
  })
  const b = await client("B")
  const first = a()
  await started.promise
  const sibling = b()
  const controller = new AbortController()
  const cancelled = b({ signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled, { name: "AbortError" })
  assert.equal((await b({ window: "other" })).status, 200)
  open.resolve(ok())
  assert.equal((await first).status, 200)
  assert.equal((await sibling).status, 422)
  assert.deepEqual(calls.map(call => call.account), ["A", "B"])
})

test("失败的首发不绑定，已绑定的账号失败后仍拒绝其他账号", async t => {
  const { calls, client } = await setup(t)
  const fail = await client("A", () => new Response(null, { status: 429 }))
  const b = await client("B")
  assert.equal((await fail()).status, 429)
  assert.equal((await b()).status, 200)
  const lost = await client("B", () => new Response(null, { status: 401 }))
  assert.equal((await lost()).status, 401)
  assert.equal((await fail()).status, 422)
  assert.deepEqual(calls.map(call => call.account), ["A", "B", "B"])
})

test("HTTP 200 中的流错误不绑定，工具应答可流式透传", async t => {
  const { client } = await setup(t)
  const stream = type => 'data: {"type":"response.created"}\r\n\r\ndata: ' + JSON.stringify({ type }) + '\n\n'
  const sse = type => new Response(stream(type), { headers: { "content-type": "text/event-stream" } })
  const a = await client("A", () => sse("response.failed"))
  const b = await client("B", () => sse("response.output_item.added"))
  assert.equal(await (await a()).text(), stream("response.failed"))
  assert.equal(await (await b()).text(), stream("response.output_item.added"))
  assert.equal((await a()).status, 422)
})

test("两种 100 次拒绝均保留 HTTP 400 和独立新聊天提示，不向账户路由报告额度错误", async t => {
  const { client, calls } = await setup(t)
  for (const [message, unit] of [
    ["当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算。", "100 轮"],
    ["本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。", "100 次"],
  ]) {
    const a = await client("A", () => Response.json({ error: { code: "session_turn_limit_exceeded", message } }, { status: 400 }))
    const r = await a()
    assert.equal(r.status, 400)
    const { error } = await r.json()
    assert.equal(error.code, "pirten_session_full")
    assert.ok(error.message.includes(unit))
    assert.match(error.message, /新建独立聊天/)
    assert.doesNotMatch(JSON.stringify(error), /上限|额度|exceeded|quota|换窗或/)
  }
  assert.equal((await (await client("B"))()).status, 200)
  assert.deepEqual(calls.map(row => row.account), ["A", "A", "B"])
})

test("严格绑定和恢复历史账号时，日报错使用北京时间，冷却只影响原账号，兼容旧绑定", async t => {
  const { root, client, calls } = await setup(t)
  const now = Date.now()
  const tomorrow = new Date(now + 32 * 3600000).toISOString().slice(0, 10)
  const midnight = Date.parse(tomorrow + "T00:00:00+08:00")
  t.mock.method(Date, "now", () => now)
  const a = await client("A")
  const b = await client("B")
  await a()
  const spent = await client("A", () => Response.json({ error: { message: "你今日的免费额度已用完，北京时间零点恢复" } }, { status: 429 }))
  const response = await spent()
  const { error } = await response.json()
  assert.equal(response.status, 429)
  assert.equal(error.code, "pirten_daily_spent")
  assert.equal(error.resets_at, midnight / 1000)
  assert.ok(error.message.includes(tomorrow + " 00:00（北京时间）"))
  const dir = join(root, "magpie")
  const notices = join(dir, "limit-notices.json")
  const notice = { status: 429, why: "quota", error: error.message, until: new Date(midnight) }
  const rest = async (entry, label = "a") => writeFile(notices, JSON.stringify({ ["pirten@pirten · 账号 " + label]: entry }))
  await rest(notice, "c")
  assert.equal((await (await b()).json()).error.code, "pirten_window_bound")
  await rest(notice)
  const denied = await b()
  assert.equal(denied.status, 422)
  assert.equal(denied.headers.get("x-magpie-shape-refused"), "1")
  assert.equal((await denied.json()).error.message, error.message)
  const windows = join(dir, "pirten-windows")
  const file = join(windows, (await readdir(windows))[0])
  const { account } = JSON.parse(await readFile(file, "utf8"))
  await writeFile(file, JSON.stringify({ account }))
  await history(root, [{}])
  await rest({ ...notice, error: "你今日的免费额度已用完" })
  assert.equal((await (await b()).json()).error.message, error.message)
  assert.equal((await (await b({ input, window: "restored" })).json()).error.message, error.message)
  assert.equal((await (await spent({ input, window: "restored" })).json()).error.message, error.message)
  await rest({ ...notice, until: new Date(now - 1) })
  assert.equal((await (await b()).json()).error.code, "pirten_window_bound")
  assert.equal((await b({ session: "new" })).status, 200)
  assert.deepEqual(calls.map(c => c.account), ["A", "A", "A", "B"])
})

test("找回历史账号时短时 429 在同一账号重试一次，上游指定时间优先", async t => {
  const { root, client, calls } = await setup(t)
  await history(root, [{}])
  const a = await client("A", () => calls.length === 1
    ? new Response("临时限流", { status: 429, headers: { "retry-after": "0.01" } })
    : ok())
  assert.equal((await a({ input })).status, 200)
  assert.equal(calls.length, 2)
  const until = Date.parse("2099-03-01T12:30:00+08:00")
  const spent = await client("A", () => Response.json({ error: { message: "今日免费额度耗尽", resets_at: until / 1000 } }, { status: 429 }))
  assert.match((await (await spent()).json()).error.message, /2099-03-01 12:30/)
})

test("已绑定账号的每日耗尽优先采用可用的恢复时间，即使只有一秒也不自动重发", async t => {
  const { client, calls } = await setup(t)
  const now = Date.now()
  t.mock.method(Date, "now", () => now)
  await (await client("A"))()
  for (const [fields, headers, until] of [
    [{ resets_at: "invalid" }, { "retry-after": "1" }, now + 1000],
    [{ resets_at: "2099-04-01T12:30:00+08:00" }, {}, Date.parse("2099-04-01T12:30:00+08:00")],
    [{ resets_at: now + 7200000 }, {}, now + 7200000],
    [{}, { "x-ratelimit-reset-requests": "5400s" }, now + 5400000],
  ]) {
    const spent = await client("A", () => Response.json({ error: { message: "今日免费额度用尽", ...fields } }, { status: 429, headers }))
    const { error } = await (await spent()).json()
    assert.equal(error.resets_at, until / 1000)
    assert.equal(error.code, "pirten_daily_spent")
  }
  assert.equal(calls.length, 5)
})

test("后续候选只转达绑定账号刚收到的错误状态，同一账号恢复后清除", async t => {
  const { client, calls } = await setup(t)
  const a = await client("A")
  const b = await client("B")
  await a()
  await a({ window: "sibling" })
  for (const status of [401, 403, 429, 503]) {
    const fail = await client("A", () => Response.json({ error: { message: "private data" } }, { status }))
    assert.equal((await fail()).status, status)
    const rejected = await b()
    assert.equal(rejected.status, 422)
    const { error } = await rejected.json()
    assert.equal(error.code, "pirten_bound_error")
    assert.ok(error.message.includes("HTTP " + status))
    assert.doesNotMatch(error.message, /private data/)
    assert.equal((await (await b({ window: "sibling" })).json()).error.code, "pirten_window_bound")
  }
  await a()
  assert.equal((await (await b()).json()).error.code, "pirten_window_bound")
  assert.ok(calls.every(item => item.account === "A"))
})

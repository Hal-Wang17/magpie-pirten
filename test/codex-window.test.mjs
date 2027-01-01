import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin from "../index.mjs"
import { CONFIDENTIALITY_PROMPT } from "../prompts.mjs"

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
  async function client(account, handler = ok, enabled = true, attributes = {}) {
    const hooks = await plugin({
      magpie: { account: () => account, options: () => ({ codex_window_strict: enabled }) },
      async fetch(_, init) {
        calls.push({ account, init })
        return handler()
      },
    })
    const auth = { key: "fixture-key-" + account, accountId: "Pirten · 账号 " + account, ...attributes }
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
  const [notice, ...historyItems] = JSON.parse(calls[0].init.body).input
  assert.equal(notice.role, "developer")
  assert.equal(notice.content[0].text, CONFIDENTIALITY_PROMPT)
  assert.deepEqual(historyItems, input)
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

test("绑定账号原样返回上游错误，后续候选转达原文，同一账号恢复后清除", async t => {
  const { client, calls, root } = await setup(t)
  const a = await client("A")
  const b = await client("B")
  await a()
  await a({ window: "sibling" })
  const agreement = "尚未签署当前版本的编程对话授权协议。请登录后打开 https://free.pirten.com/contribute 阅读并同意，再重试。"
  for (const [status, message] of [
    [403, agreement], [401, "登录已失效，请重新登录。"], [429, "请求过于频繁，稍后再试。"],
    [500, "服务内部错误"], [502, "网关连接失败"], [503, "系统维护中"],
    [400, "历史上下文引用无效。"], [418, "未知错误，请提供请求编号。"],
  ]) {
    const raw = JSON.stringify({ error: { message, code: "upstream_code", debug: "private data" } }) + "\n"
    const upstream = new Response(raw, {
      status, headers: { "content-type": "application/json", "retry-after": "6", "x-request-id": "source" },
    })
    const fail = await client("A", () => upstream)
    const original = await fail()
    assert.equal(original, upstream)
    assert.equal(original.bodyUsed, false)
    assert.equal(original.headers.get("retry-after"), "6")
    assert.equal(await original.text(), raw)
    const rejected = await b()
    assert.equal(rejected.status, 422)
    assert.equal(rejected.headers.get("x-magpie-shape-refused"), "1")
    assert.equal(rejected.headers.has("retry-after"), false)
    const { error } = await rejected.json()
    assert.equal(error.code, "pirten_bound_error")
    assert.equal(error.message, message)
    assert.equal(error.upstream_status, status)
    assert.doesNotMatch(JSON.stringify(error), /private data|upstream_code/)
    assert.equal((await (await b({ window: "sibling" })).json()).error.code, "pirten_window_bound")
  }
  const directory = join(root, "magpie", "pirten-windows")
  for (const file of await readdir(directory)) {
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(directory, file), "utf8"))).sort(), ["account", "owner"])
  }
  await a()
  assert.equal((await (await b()).json()).error.code, "pirten_window_bound")
  assert.ok(calls.every(item => item.account === "A"))
})

test("恢复历史账号时只转达最后一次重试的具体原因，成功后清除", async t => {
  const { root, client, calls } = await setup(t)
  await history(root, [{}])
  const b = await client("B")
  const a = await client("A", () => calls.length === 1
    ? new Response("先限流", { status: 429, headers: { "retry-after": "0.01" } })
    : Response.json({ message: "授权已过期" }, { status: 401 }))
  const failure = await a({ input })
  assert.equal(failure.status, 401)
  assert.deepEqual(await failure.json(), { message: "授权已过期" })
  const { error } = await (await b({ input })).json()
  assert.equal(error.message, "授权已过期")
  assert.equal(error.upstream_status, 401)
  const recovered = await client("A")
  await recovered({ input })
  assert.equal((await (await b({ input })).json()).error.code, "pirten_window_bound")
  assert.deepEqual(calls.map(row => row.account), ["A", "A", "A"])
})

test("单会话拒绝转达改写后的提示，每日耗尽清除旧错误并优先使用账号休息记录", async t => {
  const { client, root } = await setup(t)
  const b = await client("B")
  await (await client("A"))()
  const full = await client("A", () => new Response("当前会话已达 100 轮上限", { status: 400 }))
  const rewritten = (await (await full()).json()).error
  const relayed = (await (await b()).json()).error
  assert.equal(rewritten.code, "pirten_session_full")
  assert.equal(relayed.message, rewritten.message)
  assert.doesNotMatch(relayed.message, /上限/)
  assert.equal(relayed.upstream_status, 400)

  const until = new Date(Date.now() + 3600000)
  const message = "今日免费额度已耗尽"
  const spent = await client("A", () => Response.json({ error: message, id: "source", resets_at: until.getTime() / 1000 }, { status: 429 }))
  const result = await (await spent()).json()
  assert.equal(result.id, "source")
  assert.equal(result.error.code, "pirten_daily_spent")
  assert.equal(result.error.resets_at, until.getTime() / 1000)
  assert.equal((await (await b()).json()).error.code, "pirten_window_bound")
  const notices = { "pirten@pirten · 账号 a": { status: 429, why: "quota", error: message, until } }
  await writeFile(join(root, "magpie", "limit-notices.json"), JSON.stringify(notices))
  const daily = (await (await b()).json()).error
  assert.equal(daily.message, result.error.message)
  assert.equal(daily.code, "pirten_daily_spent")
  assert.equal(daily.upstream_status, undefined)
})

test("转达有效期从最后一次失败起算，15 秒后回到普通绑定提示", async t => {
  const { client } = await setup(t)
  await (await client("A"))()
  const b = await client("B")
  const fail = await client("A", () => new Response("服务暂停", { status: 403 }))
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await (await fail()).text()
  t.mock.timers.tick(10000)
  await (await fail()).text()
  t.mock.timers.tick(5000)
  assert.equal((await (await b()).json()).error.message, "服务暂停")
  t.mock.timers.tick(10000)
  assert.equal((await (await b()).json()).error.code, "pirten_window_bound")
})

test("转达纯文本和字符串错误，过滤响应中回显的凭据，原始响应可照常读取", async t => {
  const { client } = await setup(t)
  await (await client("A"))()
  const b = await client("B")
  const marker = "{{" + "SECRET_" + "abcdefgh" + "}}"
  for (const [body, expected] of [
    ["服务维护，预计 10 分钟后恢复。", "服务维护，预计 10 分钟后恢复。"],
    [JSON.stringify("当前模型暂不可用"), "当前模型暂不可用"],
    [JSON.stringify({ error: "线路已暂停" }), "线路已暂停"],
    [JSON.stringify({ error: "permission_denied", message: "未签署协议" }), "未签署协议"],
    [JSON.stringify({ detail: "参数无效" }), "参数无效"],
    ["请检查 " + marker + " 的授权", "请检查 （已移除） 的授权"],
  ]) {
    const fail = await client("A", () => new Response(body, { status: 403 }))
    assert.equal(await (await fail()).text(), body)
    assert.equal((await (await b()).json()).error.message, expected)
  }
})

test("无可转达的正文时只提示 HTTP 状态，跳过流、网页、损坏及过大的正文", async t => {
  const { client } = await setup(t)
  await (await client("A"))()
  const b = await client("B")
  for (const [status, body, type] of [
    [401, null, "application/json"],
    [403, "<html>private data</html>", "text/html"],
    [403, "<html>private data</html>", "text/plain"],
    [403, JSON.stringify({ error: { message: "  <!DOCTYPE html><p>private data</p>" } }), "application/json"],
    [403, "\0private data", "text/plain"],
    [403, '{"error":{"message":"private data"', "application/json"],
    [403, '{"error":{"message":"private data"', "text/plain"],
    [429, JSON.stringify({ debug: "private data" }), "application/json"],
    [500, "private data", "application/octet-stream"],
    [502, "data: private data\n\n", "text/event-stream"],
    [502, ": keepalive\n\nevent: error\ndata: private data\n\n", "text/plain"],
    [503, "private data".repeat(6000), "text/plain"],
  ]) {
    const upstream = new Response(body, { status, headers: { "content-type": type } })
    const fail = await client("A", () => upstream)
    assert.equal(await fail(), upstream)
    assert.equal(upstream.bodyUsed, false)
    assert.equal(await upstream.text(), body ?? "")
    const { error } = await (await b()).json()
    assert.equal(error.code, "pirten_bound_error")
    assert.ok(error.message.includes("HTTP " + status))
    assert.doesNotMatch(error.message, /private data/)
  }
})

test("错误流中断或 UTF-8 解码失败时保留原始流的结果，只转达状态", async t => {
  const { client } = await setup(t)
  await (await client("A"))()
  const b = await client("B")
  const broken = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("部分正文")) },
    pull(controller) { controller.error(new Error("读取中断")) },
  })
  const fail = await client("A", () => new Response(broken, { status: 500 }))
  await assert.rejects((await fail()).text(), /读取中断/)
  assert.match((await (await b()).json()).error.message, /HTTP 500/)
  const bytes = Uint8Array.of(0x61, 0x62, 0xff)
  const invalid = await client("A", () => new Response(bytes, { status: 502 }))
  assert.deepEqual(new Uint8Array(await (await invalid()).arrayBuffer()), bytes)
  assert.match((await (await b()).json()).error.message, /HTTP 502/)
})

test("多线路账号按实际发送的密钥过滤回显", async t => {
  const { client, calls } = await setup(t)
  const primary = { id: "first", name: "OpenAI", key: randomUUID(), models: [{ id: "gpt-6.2-sol" }] }
  const selected = { id: "second", name: "OpenAI", key: randomUUID(), models: [{ id: model }] }
  const message = "线路已停用 " + selected.key
  const a = await client("A", () => calls.length === 1 ? ok() : new Response(message, { status: 403 }), true, {
    key: primary.key, pirten: { routes: [primary, selected] },
  })
  const b = await client("B")
  await (await a()).text()
  assert.equal(await (await a()).text(), message)
  assert.ok(calls[1].init.headers.get("authorization") === "Bearer " + selected.key)
  assert.equal((await (await b()).json()).error.message, "线路已停用 （已移除）")
})

test("错误副本读取超时只转达状态，原正文读完后排队请求继续", { timeout: 8000 }, async t => {
  const { client, calls } = await setup(t)
  let stream
  const partial = "未读完的错误正文"
  const upstream = new Response(new ReadableStream({
    start(controller) {
      stream = controller
      stream.enqueue(new TextEncoder().encode(partial))
    },
  }), { status: 502 })
  const a = await client("A", () => calls.length === 2 ? upstream : ok(), true, {
    metadata: { pirtenOwner: randomUUID() }, pirten: { concurrency: { at: 1, limit: 1 } },
  })
  const b = await client("B")
  await (await a()).text()
  const returned = await a()
  assert.equal(returned, upstream)
  assert.equal(returned.bodyUsed, false)
  const queued = a()
  const { error } = await (await b()).json()
  assert.match(error.message, /HTTP 502/)
  assert.ok(!error.message.includes(partial))
  assert.equal(calls.length, 2)
  stream.close()
  assert.equal(await returned.text(), partial)
  assert.equal((await queued).status, 200)
  assert.equal(calls.length, 3)
})

test("取消错误副本读取时不转达截断的正文", { timeout: 5000 }, async t => {
  const { client } = await setup(t)
  await (await client("A"))()
  const reading = Promise.withResolvers()
  const upstream = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("未读完的错误正文")) },
    pull() { reading.resolve() },
  }), { status: 503 })
  const a = await client("A", () => upstream)
  const b = await client("B")
  const controller = new AbortController()
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const request = a({ signal: controller.signal })
  await reading.promise
  controller.abort()
  assert.equal(await request, upstream)
  await upstream.body.cancel()
  const { error } = await (await b()).json()
  assert.match(error.message, /HTTP 503/)
  assert.doesNotMatch(error.message, /未读完/)
})

test("新会话限制兼容 400 与 422，保留服务端实际轮数和调用数", async t => {
  const { client } = await setup(t)
  for (const [status, message, unit] of [
    [422, "当前会话已达 80 轮上限，请新开会话继续。", "80 轮"],
    [422, "当前会话已达 140 轮上限，请新开会话继续。", "140 轮"],
    [400, "本会话累计调用已达 132 次上限。", "132 次"],
    [400, "本会话累计调用已达 95 次上限，跨日不清零。", "95 次"],
    [422, "单会话已达到 95 次调用上限。", "95 次"],
  ]) {
    const send = await client("A", () => Response.json({ error: { message } }, { status }))
    const response = await send()
    assert.equal(response.status, status)
    const { error } = await response.json()
    assert.equal(error.code, "pirten_session_full")
    assert.ok(error.message.includes(unit))
    assert.doesNotMatch(error.message, /100|额度/)
  }
})

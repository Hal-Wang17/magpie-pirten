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
  assert.match(await readFile(join(directory, files[0]), "utf8"), /^\{"account":"[a-f0-9]{64}"\}$/)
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

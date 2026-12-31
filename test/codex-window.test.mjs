import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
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
    const auth = { key: "fixture-key-" + account }
    const loader = await hooks.auth.loader(() => auth)
    return ({ session = "thread-one", window = "window-one", model = "gpt-6.3-astra", agent = "codex", signal } = {}) => {
      const headers = { "content-type": "application/json", "session-id": session, "x-magpie-caller-agent": agent }
      if (window) headers["x-codex-window-id"] = window
      return loader.fetch(url, { method: "POST", headers, signal, body: JSON.stringify({ model, input: [] }) })
    }
  }
  return { calls, client, root }
}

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

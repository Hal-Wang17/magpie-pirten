import test from "node:test"
import assert from "node:assert/strict"
import plugin, { PirtenPlugin } from "../index.mjs"
import { modelRecordCount, readArchive } from "../history.mjs"

const model = "gpt-6.3-astra"
const base = "https://free.pirten.com/v1"
const api = base + "/responses"
const input = Array.from({ length: 40 }, (_, i) => [
  { role: "user", content: "question " + i },
  { role: "assistant", content: "answer " + i },
]).flat().concat({ role: "user", content: "continue" })
const body = JSON.stringify({ model, input, instructions: "keep", store: false, previous_response_id: "resp_123" })
const failure = fields => ({ error: { code: "session_turn_limit_exceeded", ...fields } })
const reject = fields => Response.json(failure(fields), { status: 400 })
const ok = () => Response.json({ output: [{ type: "message" }] })
const sse = events => new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
  headers: { "content-type": "text/event-stream; charset=utf-8" },
})

async function fixture(handler, options = {}, context = {}) {
  const calls = []
  const auth = { key: "test-key" }
  const hooks = await plugin({
    ...context,
    fetch: async (target, settings) => {
      const source = settings.body ?? await target.clone().text()
      const raw = typeof source === "string" ? source : new TextDecoder().decode(source)
      calls.push({ target, ...settings, raw, data: JSON.parse(raw) })
      return handler(calls.length)
    },
  }, options)
  const client = await hooks.auth.loader(() => auth)
  return { calls, auth, fetch: client.fetch, send: () => client.fetch(api, { method: "POST", body }) }
}

test("Magpie 注册单模型、默认并发与登录选项", async () => {
  assert.equal(plugin, PirtenPlugin)
  const hooks = await plugin()
  const config = { provider: { pirten: { custom: 1 }, other: {} } }
  await hooks.config(config)
  const provider = config.provider.pirten
  assert.equal(provider.custom, 1)
  assert.equal(provider.api, base)
  assert.equal(provider.website, "https://free.pirten.com/")
  assert.equal(provider.keysUrl, "https://free.pirten.com/contribute")
  assert.equal(provider.name, "Pirten开发者计划")
  assert.deepEqual(Object.keys(provider.models), [model])
  assert.deepEqual(provider.models, await hooks.provider.models())
  assert.deepEqual(provider.models[model].api, { id: model, url: base, npm: "@ai-sdk/openai" })
  assert.equal(provider.models[model].limit.context, 250000)
  assert.equal(hooks.provider.id, "pirten")
  assert.equal(hooks.provider.localModels, true)
  assert.equal(hooks.auth.provider, "pirten")
  assert.equal(hooks.auth.maxConcurrency, 2)
  assert.equal(hooks.auth.options[0].key, "history_packing")
  assert.equal(hooks.auth.options[0].default, true)
  assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
  const [method] = hooks.auth.methods
  assert.equal(method.type, "api")
  assert.ok(method.prompts[0].message.includes(provider.keysUrl))
  assert.equal(method.prompts[0].type, "password")
  assert.equal((await method.authorize({ apiKey: " " })).type, "failed")
  assert.equal((await method.authorize({ apiKey: "bad\nkey" })).type, "failed")
  assert.equal((await method.authorize({ apiKey: "abc" }, { signal: AbortSignal.abort() })).type, "failed")
  assert.deepEqual(await method.authorize({ apiKey: " abc " }), { type: "success", key: "abc", access: "abc" })
  assert.equal((await hooks.auth.loader(() => ({ access: "abc" }))).apiKey, "abc")
})

for (const [fields, users, models] of [
  [{ max_model_turns: 40 }, 37, 35],
  [{ message: "This conversation has reached 40 model turns." }, 17, 15],
  [{ message: "当前会话模型已回复 90 轮，达到上限。" }, 17, 15],
  [{ max_turns: 40 }, 36, 35],
  [{ max_model_turns: 4 }, 2, 0],
]) {
  test("首次学习、单次重试、下次命中缓存 " + JSON.stringify(fields), async () => {
    const { calls, send } = await fixture(n => n === 1 ? reject(fields) : ok())
    assert.ok((await send()).ok)
    assert.ok((await send()).ok)
    assert.equal(calls.length, 3)
    assert.equal(calls[0].raw, body)
    assert.equal(calls[1].raw, calls[2].raw)
    const packed = calls[1].data.input
    assert.equal(packed.filter(record => record.role === "user").length, users)
    assert.equal(modelRecordCount(packed), models)
    const restored = [...readArchive(packed[0]).records, ...packed.slice(1)]
    assert.deepEqual({ ...calls[1].data, input: restored }, JSON.parse(body))
  })
}

test("重试再失败时返回第二个错误，并记住更小的预算", async () => {
  const { calls, send } = await fixture(n => n <= 2 ? reject({ max_model_turns: n === 1 ? 40 : 20 }) : ok())
  assert.equal((await (await send()).json()).error.max_model_turns, 20)
  assert.equal(calls.length, 2)
  await send()
  assert.equal(modelRecordCount(calls[2].data.input), 15)
})

test("仅在反馈类别的条数能实际减少时重试，包括总数组长度相同的情形", async () => {
  const { fetch, calls } = await fixture(n => n === 1 ? reject({ model_turn_limit: 5 }) : ok())
  const short = [input[1], input[2]]
  await fetch(api, { body: JSON.stringify({ model, input: short }) })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].data.input.length, short.length)
  assert.equal(modelRecordCount(calls[1].data.input), 0)
  const other = await fixture(() => reject({ max_turns: 41 }))
  assert.equal((await other.send()).status, 400)
  assert.equal(other.calls.length, 1)
})

test("流式请求收到 Pirten 的压缩拒绝时，保留 HTTP 400、响应头和正文，后续请求保持原文", async () => {
  const message = "Pirten开发者计划: 本站不支持上下文压缩，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）"
  const raw = JSON.stringify({ error: { code: null, message, param: null, type: "invalid_request_error" } }) + "\n"
  const rejection = new Response(raw, {
    status: 400, statusText: "Bad Request", headers: { "content-type": "application/json", "x-request-id": "example" },
  })
  const { fetch, calls, send } = await fixture(n => n === 1 ? rejection : ok())
  const streamed = JSON.stringify({ model, input, stream: true })
  const result = await fetch(api, { method: "POST", body: streamed })
  assert.equal(result.status, 400)
  assert.equal(result.statusText, "Bad Request")
  assert.equal(result.headers.get("x-request-id"), "example")
  assert.equal(await result.text(), raw)
  assert.ok((await send()).ok)
  assert.deepEqual(calls.map(call => call.raw), [streamed, body])
})

test("累计调用、普通限流与客户端错误直接透传，后续请求保持原文", async () => {
  for (const fields of [
    { max_turns: 10, message: "单会话累计上限 100 次调用，请新开会话继续。" },
    { max_model_turns: 10, unit: "requests" },
    { max_turns: 10, metric: "calls" },
    { max_turns: 10, message: "本站不支持上下文压缩（/compact），请直接新开一个会话继续。" },
    { limit: 20, message: "Please start a new session" },
    { limit: 10, code: "rate_limit_exceeded" },
    { limit: 10, code: "client_not_allowed" },
  ]) {
    const { calls, send } = await fixture(() => reject(fields))
    assert.deepEqual(await (await send()).json(), failure(fields))
    await send()
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => call.raw === body))
  }
})

test("SSE 输出前的无类型错误触发一次重试，原流取消", async () => {
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      const events = sse([{ type: "response.created" }, failure({ max_model_turns: 20 })])
      return events.bytes().then(bytes => controller.enqueue(bytes))
    },
    cancel() { cancelled = true },
  })
  const { calls, send } = await fixture(n => n === 1
    ? new Response(stream, { headers: { "content-type": "text/event-stream" } }) : ok())
  assert.ok((await send()).ok)
  assert.equal(cancelled, true)
  assert.equal(calls.length, 2)
  assert.equal(modelRecordCount(calls[1].data.input), 15)
})

test("已输出 JSON、SSE 文本或工具调用时仅记录预算，保留完整上游输出", async () => {
  const failed = { type: "response.failed", response: failure({ max_model_turns: 20 }) }
  for (const response of [
    Response.json({ ...failed, output: [{ type: "message" }] }),
    sse([{ type: "response.output_text.delta", delta: "内容" }, failed]),
    sse([{ type: "response.output_item.added", item: { type: "function_call" } }, failed]),
    sse([{ ...failed, response: { ...failed.response, output: [{ type: "message" }] } }]),
  ]) {
    const before = await response.clone().text()
    const { calls, send } = await fixture(n => n === 1 ? response : ok())
    assert.equal(await (await send()).text(), before)
    assert.equal(calls.length, 1)
    await send()
    assert.equal(modelRecordCount(calls[1].data.input), 15)
  }
})

test("Request、URL 和字节请求复用实际密钥，按密钥和模型隔离", async () => {
  const { calls, auth, fetch } = await fixture(n => n === 1 ? reject({ limit: 10 }) : ok())
  const headers = { authorization: "stale", cookie: "remove", "x-api-key": "remove", "user-agent": "Magpie", "content-length": "9" }
  const request = new Request(api, { body, headers, method: "POST" })
  await fetch(request)
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(call.headers.get("authorization"), "Bearer test-key")
    assert.equal(call.headers.get("user-agent"), "Magpie")
    assert.equal(call.signal, request.signal)
    assert.equal(call.redirect, "manual")
    for (const name of ["cookie", "x-api-key", "content-length"]) assert.equal(call.headers.has(name), false)
  }
  auth.key = "other-key"
  await fetch(new URL(api), { body: new TextEncoder().encode(body) })
  assert.equal(calls[2].raw, body)
  assert.equal(calls[2].headers.get("authorization"), "Bearer other-key")
  auth.key = "test-key"
  await fetch(api, { body: JSON.stringify({ input, model: "other" }) })
  assert.deepEqual(calls[3].data.input, input)
  await fetch("responses?x=1", { body })
  assert.equal(calls[4].raw, calls[1].raw)
  await assert.rejects(fetch("https://example.org/v1/responses", { body }), /API/)
  await assert.rejects(fetch(api, { body, signal: AbortSignal.abort() }), { name: "AbortError" })
  auth.key = ""
  await assert.rejects(fetch(api, { body }), /登录/)
  assert.equal(calls.length, 5)
})

test("关闭历史封装、非 Responses 接口或字符串 input 直接传递", async () => {
  const rejectAll = () => reject({ limit: 10 })
  for (const [options, context] of [
    [{ history_packing: false }], [{ historyPacking: false }],
    [{}, { magpie: { options: () => ({ history_packing: false }) } }],
    [{}, { magpie: { option: () => false } }],
  ]) {
    const { calls, send } = await fixture(rejectAll, options, context)
    await send()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].raw, body)
  }
  const { calls, fetch } = await fixture(rejectAll)
  await fetch(base + "/chat/completions", { body })
  await fetch(api, { body: JSON.stringify({ model, input: "hello" }) })
  await fetch(api, { body })
  assert.equal(calls.length, 4)
  assert.equal(calls[2].raw, body)
})

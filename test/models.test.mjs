import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import plugin from "../index.mjs"
import { checkClient, discoverModels, modelRoutes, nativeCatalog, protocolOf } from "../models.mjs"

function routes() {
  return [
    { id: "openai-001", name: "OpenAI", label: "OpenAI · 1×", rate: 1, key: randomUUID(), platform: "openai",
      models: [{ id: "gpt-6.3-astra" }] },
    { id: "gemini-002", name: "Gemini（限 Gemini CLI / OpenCode）", label: "Gemini · 0.5×", rate: 0.5,
      key: randomUUID(), platform: "gemini", models: [{ id: "gemini-4-neon", inputTokenLimit: 1000000, outputTokenLimit: 65000 }] },
    { id: "claude-003", name: "Anthropic", label: "Anthropic", key: randomUUID(), platform: "anthropic",
      models: [{ id: "claude-sonnet-4" }] },
  ]
}

test("每个模型声明自己的原生 SDK、版本路径、上下文与线路倍率", () => {
  const data = routes()
  const catalog = nativeCatalog(data, "https://example.org/v1")
  assert.equal(catalog["gpt-6.3-astra"].api.npm, "@ai-sdk/openai")
  assert.equal(catalog["gpt-6.3-astra"].api.url, "https://example.org/v1")
  assert.equal(catalog["gpt-6.3-astra"].limit.context, 250000)
  assert.equal(catalog["gemini-4-neon"].api.npm, "@ai-sdk/google")
  assert.equal(catalog["gemini-4-neon"].api.url, "https://example.org/v1beta")
  assert.equal(catalog["gemini-4-neon"].limit.context, 1000000)
  assert.equal(catalog["gemini-4-neon"].rate, 0.5)
  assert.equal(catalog["claude-sonnet-4"].api.npm, "@ai-sdk/anthropic")
  assert.equal(protocolOf("models/gemini-4-neon"), "gemini")
  for (const route of data) assert.equal(JSON.stringify(catalog).includes(route.key), false)
})

test("多线路重名模型保留可选择的独立别名，实际请求恢复上游模型 ID", async () => {
  const data = routes().slice(0, 1)
  data.push({ ...data[0], id: "alternate-004", name: "备用", key: randomUUID() })
  const entries = [...modelRoutes(data)]
  assert.equal(entries.length, 2)
  assert.equal(entries[1][0], "gpt-6.3-astra@alternate-00")
  let seen
  const hooks = await plugin({}, { fetch: async (url, init) => { seen = { url, init }; return Response.json({}) } })
  const loaded = await hooks.auth.loader(() => ({ access: data[0].key, pirten: { routes: data } }))
  await loaded.fetch("https://free.pirten.com/v1/responses", {
    method: "POST", body: JSON.stringify({ model: entries[1][0], input: [] }),
  })
  assert.equal(seen.init.headers.get("authorization"), "Bearer " + data[1].key)
  assert.equal(JSON.parse(seen.init.body).model, "gpt-6.3-astra")
})

test("同一账号按请求模型选择对应密钥，Gemini 和 Anthropic 保留原生路径与鉴权头", async () => {
  const data = routes()
  const calls = []
  const hooks = await plugin({}, { fetch: async (target, init) => { calls.push({ url: String(target), ...init }); return Response.json({}) } })
  const auth = { access: data[0].key, pirten: { routes: data } }
  const loaded = await hooks.auth.loader(() => auth)
  for (const [path, body, headers] of [
    ["/v1/responses", { model: "gpt-6.3-astra", input: [] }, { "x-magpie-caller-agent": "codex" }],
    ["/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&key=old", { contents: [] }, { "x-magpie-caller-agent": "gemini" }],
    ["/v1/messages", { model: "claude-sonnet-4", messages: [] }, { "x-magpie-caller-agent": "claude" }],
  ]) await loaded.fetch("https://free.pirten.com" + path, { method: "POST", body: JSON.stringify(body), headers })
  assert.equal(calls.length, 3)
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + data[0].key)
  assert.equal(calls[1].headers.get("x-goog-api-key"), data[1].key)
  assert.equal(new URL(calls[1].url).pathname, "/v1beta/models/gemini-4-neon:streamGenerateContent")
  assert.equal(new URL(calls[1].url).search, "?alt=sse")
  assert.equal(calls[2].headers.get("x-api-key"), data[2].key)
  assert.equal(calls[2].headers.get("anthropic-version"), "2023-06-01")
  assert.deepEqual(JSON.parse(calls[1].body), { contents: [] })
})

test("线路协议和客户端限制逐模型执行，拒绝不受支持的客户端和未知模型", async () => {
  const data = routes()
  let sent = 0
  const hooks = await plugin({}, { fetch: async () => { sent++; return Response.json({}) } })
  const loaded = await hooks.auth.loader(() => ({ access: data[0].key, pirten: { routes: data } }))
  await assert.rejects(loaded.fetch("https://free.pirten.com/v1/responses", {
    method: "POST", body: JSON.stringify({ model: "gemini-4-neon", input: [] }),
  }), /原生协议/)
  await assert.rejects(loaded.fetch("https://free.pirten.com/v1beta/models/gemini-4-neon:generateContent", {
    method: "POST", body: "{}", headers: { "x-magpie-caller-agent": "codex" },
  }), /仅支持/)
  await assert.rejects(loaded.fetch("https://free.pirten.com/v1/responses", {
    method: "POST", body: JSON.stringify({ model: "missing" }),
  }), /未提供此模型/)
  await assert.rejects(loaded.fetch("https://free.pirten.com/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6.3-astra" }),
  }), /原生协议/)
  assert.equal(sent, 0)
  checkClient(data[1], new Headers({ "x-magpie-caller-agent": "opencode" }))
  assert.throws(() => checkClient(data[1], new Headers()), /仅支持/)
})

test("模型列表仅发 GET，按线路密钥查询并丢弃响应中的无关字段和秘密", async () => {
  const data = routes()
  const calls = []
  const result = await discoverModels(data, "https://example.org/v1", async (target, init) => {
    calls.push([String(target), init])
    const index = data.findIndex(route => "Bearer " + route.key === init.headers.authorization)
    return Response.json({ data: [{ ...data[index].models[0], secret: data[index].key }, { id: data[index].key }] })
  })
  assert.equal(calls.length, 3)
  assert.ok(calls.every(([url, init]) => url.endsWith("/v1/models") && !init.method && !init.body))
  assert.deepEqual(result[0].models, [{ id: "gpt-6.3-astra" }])
  assert.ok(!Object.hasOwn(result[1].models[0], "secret"))
})

test("模型目录网络失败保留已核实目录，Gemini 404 时尝试原生目录", async () => {
  const data = routes()
  const seen = []
  const listed = await discoverModels(data, "https://example.org/v1", async target => {
    const url = String(target)
    seen.push(url)
    if (url.includes("v1beta")) return Response.json({ models: [{ name: "models/gemini-4-neon" }] })
    return new Response("", { status: 404 })
  })
  assert.deepEqual(listed[0], data[0])
  assert.deepEqual(listed[1].models, [{ id: "gemini-4-neon" }])
  assert.equal(seen.filter(url => url.includes("v1beta")).length, 1)
})

test("本地目录不联网，手动刷新保存新模型并供当前进程立即路由", async () => {
  const data = routes().slice(0, 1)
  let count = 0, stored
  const auth = { type: "oauth", access: data[0].key, refresh: "", metadata: { pirtenOwner: "test-owner" }, pirten: { routes: data } }
  const hooks = await plugin({ client: { auth: { set: async options => { stored = options.body } } } }, {
    fetch: async (target, init) => {
      count++
      if (String(target).endsWith("/models")) return Response.json({ data: [{ id: "gpt-6.3-astra" }, { id: "gpt-next" }] })
      assert.equal(JSON.parse(init.body).model, "gpt-next")
      assert.equal(init.headers.get("authorization"), "Bearer " + data[0].key)
      return Response.json({})
    },
  })
  await hooks.provider.models({}, { auth, local: true })
  await hooks.provider.models({}, { auth })
  assert.equal(count, 0)
  const catalog = await hooks.provider.models({}, { auth, refresh: true })
  assert.ok(catalog["gpt-next"])
  assert.equal(stored.pirten.routes[0].models.length, 2)
  assert.equal(stored.metadata.pirtenOwner, "test-owner")
  const loaded = await hooks.auth.loader(() => auth)
  await loaded.fetch("https://free.pirten.com/v1/responses", { method: "POST", body: JSON.stringify({ model: "gpt-next" }) })
  assert.equal(count, 2)
  const compact = await loaded.fetch("https://free.pirten.com/v1/responses/compact", { method: "POST", body: "{}" })
  assert.equal(compact.status, 400)
  assert.equal(count, 2)
})

test("Request、字节和可取消流经过多线路选择仍保留正文，URL 密钥会被清理", async () => {
  const data = routes()
  const calls = []
  const hooks = await plugin({}, { fetch: async (target, init) => { calls.push({ target, init }); return Response.json({}) } })
  const loaded = await hooks.auth.loader(() => ({ access: data[0].key, pirten: { routes: data } }))
  const source = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "fixture" }] }] })
  const request = new Request("https://free.pirten.com/v1beta/models/gemini-4-neon:generateContent?key=old", {
    method: "POST", body: source, headers: { "x-magpie-caller-agent": "opencode" },
  })
  await loaded.fetch(request)
  assert.equal(request.bodyUsed, false)
  assert.equal(new URL(calls[0].target.url).searchParams.has("key"), false)
  assert.equal(new TextDecoder().decode(calls[0].init.body), source)
  assert.equal(calls[0].init.headers.get("x-goog-api-key"), data[1].key)
  const stop = new AbortController()
  const pending = loaded.fetch("https://free.pirten.com/v1/responses", {
    method: "POST", body: new ReadableStream(), signal: stop.signal,
  })
  stop.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(calls.length, 1)
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin from "../index.mjs"
import { readLimitCache } from "../plugins/pirten-handoff/limits-sync.mjs"
import { CONFIDENTIALITY_PROMPT } from "../prompts.mjs"
import { checkClient, discoverModels, modelRoutes, nativeCatalog, protocolOf, publicModels } from "../models.mjs"

// Keep offline window assertions independent of the local Pirten rules cache.
const offlineApi = "https://example.org/v1"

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

test("Gemini 使用 1M 上下文，其他线路默认使用 250K，各模型保留原生协议、输出上限和倍率", () => {
  const data = routes()
  const catalog = nativeCatalog(data, "https://example.org/v1")
  assert.equal(catalog["gpt-6.3-astra"].api.npm, "@ai-sdk/openai")
  assert.equal(catalog["gpt-6.3-astra"].api.url, "https://example.org/v1")
  assert.deepEqual(catalog["gpt-6.3-astra"].limit, { context: 250_000, output: 128_000 })
  assert.equal(catalog["gemini-4-neon"].api.npm, "@ai-sdk/google")
  assert.equal(catalog["gemini-4-neon"].api.url, "https://example.org/v1beta")
  assert.deepEqual(catalog["gemini-4-neon"].limit, { context: 1_000_000, output: 65_000 })
  assert.equal(catalog["gemini-4-neon"].rate, 0.5)
  assert.equal(catalog["claude-sonnet-4"].api.npm, "@ai-sdk/anthropic")
  assert.equal(catalog["claude-sonnet-4"].limit.context, 250_000)
  for (const model of Object.values(catalog)) assert.equal(model.multiAgentVersion, "v1")
  assert.equal(protocolOf("models/gemini-4-neon"), "gemini")
  for (const route of data) assert.equal(JSON.stringify(catalog).includes(route.key), false)
})

test("旧账号缓存中的同名模型按各自线路选择上下文，保留 Codex 多代理 V1", async () => {
  const data = routes().slice(0, 2)
  for (const route of data) {
    route.models = [{ id: "future-model", context_window: 922_000, max_output_tokens: 32_000 }]
  }
  const hooks = await plugin({}, { baseUrl: offlineApi, fetch: () => assert.fail("本地目录不联网") })
  const auth = { access: data[0].key, pirten: { routes: data } }
  const catalog = await hooks.provider.models({}, { auth, local: true })
  assert.deepEqual(Object.keys(catalog), ["future-model", "future-model@gemini-002"])
  for (const model of Object.values(catalog)) {
    const context = model.id === "future-model@gemini-002" ? 1_000_000 : 250_000
    assert.deepEqual(model.limit, { context, output: 32_000 })
    assert.equal(model.multiAgentVersion, "v1")
  }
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

test("线路别名还原、压缩选项移除和正文脱敏共用一份流式输入，保留精确数字及原始请求", async () => {
  const data = routes().slice(0, 1)
  data.push({ ...data[0], id: "alternate-004", key: randomUUID() })
  const alias = [...modelRoutes(data).keys()][1]
  const payload = { model: alias, input: "X-Api-Key: " + "probe", context_management: [{ type: "compaction" }] }
  const metadata = '"metadata":{"id":9007199254740993,"weight":0.123456789123456789}'
  const source = JSON.stringify(payload).slice(0, -1) + "," + metadata + "}"
  const request = new Request("https://free.pirten.com/v1/responses", { method: "POST", body: source })
  const hooks = await plugin({ fetch: async (target, init) => {
    const copy = new Request(target, init)
    assert.equal(copy.headers.get("authorization"), "Bearer " + data[1].key)
    const raw = await copy.text()
    assert.ok(raw.includes(metadata))
    assert.equal(raw.includes("probe"), false)
    assert.equal(JSON.parse(raw).model, "gpt-6.3-astra")
    assert.equal(JSON.parse(raw).context_management, undefined)
    return new Response(null, { status: 204 })
  } })
  const loaded = await hooks.auth.loader(() => ({ access: data[0].key, pirten: { routes: data } }))
  assert.equal((await loaded.fetch(request)).status, 204)
  assert.equal(await request.text(), source)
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
  ]) {
    const response = await loaded.fetch("https://free.pirten.com" + path, { method: "POST", body: JSON.stringify(body), headers })
    await response.json()
  }
  assert.equal(calls.length, 3)
  assert.equal(calls[0].headers.get("authorization"), "Bearer " + data[0].key)
  assert.equal(calls[1].headers.get("x-goog-api-key"), data[1].key)
  assert.equal(new URL(calls[1].url).pathname, "/v1beta/models/gemini-4-neon:streamGenerateContent")
  assert.equal(new URL(calls[1].url).search, "?alt=sse")
  assert.equal(calls[2].headers.get("x-api-key"), data[2].key)
  assert.equal(calls[2].headers.get("anthropic-version"), "2023-06-01")
  assert.deepEqual(JSON.parse(calls[1].body), { contents: [], systemInstruction: { parts: [{ text: CONFIDENTIALITY_PROMPT }] } })
  assert.deepEqual(JSON.parse(calls[2].body), { model: "claude-sonnet-4", messages: [], system: CONFIDENTIALITY_PROMPT })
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
  assert.ok(calls.every(([url, init]) => url.endsWith("/models") && !init.method && !init.body))
  assert.equal(calls[1][0], "https://example.org/v1beta/models")
  assert.equal(calls[1][1].headers["x-goog-api-key"], data[1].key)
  assert.deepEqual(result[0].models, [{ id: "gpt-6.3-astra" }])
  assert.ok(!Object.hasOwn(result[1].models[0], "secret"))
})

test("查询失败的线路清空旧目录，Gemini 优先读取原生模型", async () => {
  const data = routes()
  const seen = []
  const listed = await discoverModels(data, "https://example.org/v1", async target => {
    const url = String(target)
    seen.push(url)
    if (url.includes("v1beta")) return Response.json({ models: [{ name: "models/gemini-4-neon" }] })
    return new Response("", { status: 404 })
  })
  assert.deepEqual(listed[0].models, [])
  assert.deepEqual(listed[1].models, [{ id: "gemini-4-neon" }])
  assert.equal(seen.filter(url => url.includes("v1beta")).length, 1)
})

test("旧账号的分组推测不能用于目录或路由，只有实际查询到的线路可以恢复", async () => {
  const [openai, google] = routes()
  google.modelSource = "status"
  const auth = { access: openai.key, metadata: { pirtenLogin: "chrome-account", pirtenProfile: randomUUID(), pirtenOwner: randomUUID() },
    pirten: { version: 1, routes: [openai, google] } }
  const neon = google.models[0].id
  const calls = []
  let available = false
  let saved
  const hooks = await plugin({ client: { auth: { set: async ({ body }) => { saved = body } } } }, {
    fetch: async (url, options) => {
      calls.push([new URL(url).pathname, options])
      if (options.method === "POST") return Response.json({})
      if (options.headers.authorization === "Bearer " + openai.key) return Response.json({ data: openai.models })
      if (available) return Response.json({ models: google.models })
      return new Response("", { status: 503 })
    },
  })
  const loaded = await hooks.auth.loader(() => auth)
  const send = caller => loaded.fetch("https://free.pirten.com/v1beta/models/" + neon + ":generateContent", {
    method: "POST", body: "{}", headers: { "x-magpie-caller-agent": caller },
  })
  const local = await hooks.provider.models({}, { auth, local: true })
  assert.deepEqual(Object.keys(local), ["gpt-6.3-astra"])
  await assert.rejects(send("opencode"), /未提供此模型/)
  assert.equal(calls.length, 0)
  assert.deepEqual(await hooks.provider.models({}, { auth }), local)
  assert.deepEqual(calls.map(([path]) => path), ["/v1/models", "/v1beta/models", "/v1/models"])
  assert.deepEqual(saved.pirten.routes[1].models, [])
  assert.equal(saved.pirten.routes[1].modelSource, undefined)
  await assert.rejects(send("opencode"), /未提供此模型/)
  available = true
  const catalog = await hooks.provider.models({}, { auth, refresh: true })
  assert.deepEqual(Object.keys(catalog), ["gpt-6.3-astra", neon])
  assert.equal(catalog["gpt-6.3-astra"].multiAgentVersion, "v1")
  assert.equal(catalog[neon].api.npm, "@ai-sdk/google")
  const offline = await plugin({}, { fetch: () => assert.fail("本地目录不联网") })
  assert.deepEqual(await offline.provider.models({}, { auth: saved, local: true }), catalog)
  await assert.rejects(send("codex"), /仅支持/)
  for (const caller of ["gemini", "opencode"]) {
    await send(caller)
    assert.equal(calls.at(-1)[1].headers.get("x-goog-api-key"), google.key)
  }
})

test("目录拒绝时隐藏该线路，原生目录为空时仍可使用通用目录的同协议模型", async () => {
  const [openai, google] = routes()
  const unknown = { id: "unknown", name: "其他", key: randomUUID() }
  const denied = await discoverModels([google], "https://example.org/v1", async () => Response.json({}, { status: 403 }))
  assert.deepEqual([...modelRoutes([openai, unknown, ...denied]).keys()], ["gpt-6.3-astra"])
  assert.equal(denied[0].modelSource, "denied")
  const fresh = await discoverModels([google], "https://example.org/v1", async url => {
    if (String(url).includes("v1beta")) return Response.json({ models: [] })
    return Response.json({ data: { models: ["gpt-6.2-sol", "gemini-4-neon-high", { id: "gemini-4-neon-high" }] } })
  })
  assert.deepEqual(fresh[0].models, [{ id: "gemini-4-neon-high" }])
})

test("网页和独立密钥目录为空或查询失败时清除缓存，下次成功后恢复", async () => {
  const [route] = routes()
  for (const pirten of [{ models: route.models }, { routes: [route] }]) {
    const initial = { key: route.key, pirten }
    let saved = initial
    let reply
    const hooks = await plugin({ client: { auth: { set: async ({ body }) => { saved = body } } } }, {
      fetch: async () => reply(),
    })
    for (const failure of [
      () => Response.json({ data: [] }),
      () => Response.json({ data: [{ id: "invalid model" }] }),
      () => Response.json({ success: false, data: route.models }),
      () => Response.json({ error: { code: "forbidden" }, models: route.models }),
      () => new Response("", { status: 429 }),
      () => { throw new Error("offline") },
    ]) {
      reply = failure
      assert.deepEqual(await hooks.provider.models({}, { auth: saved, refresh: true }), {})
      assert.deepEqual(await hooks.provider.models({}, { auth: initial, local: true }), {})
      const restarted = await plugin()
      assert.deepEqual(await restarted.provider.models({}, { auth: saved, local: true }), {})
      reply = () => Response.json({ data: route.models })
      const restored = await hooks.provider.models({}, { auth: saved, refresh: true })
      assert.deepEqual(Object.keys(restored), ["gpt-6.3-astra"])
      assert.deepEqual(await hooks.provider.models({}, { auth: saved, local: true }), restored)
    }
  }
})

async function magpieHost(t) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-overview-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, project: { id: "magpie" }, magpie: { account: () => "pirten#single" } }
}

test("独立密钥刷新目录后，模型仅显示在供应商账号中，首次加载自动隐藏概览模型行", async t => {
  const host = await magpieHost(t)
  const auth = { key: randomUUID(), type: "api" }
  const publicRequests = []
  let saved
  const hooks = await plugin({
    client: { auth: { set: async ({ body }) => { saved = body } } },
    ...host,
  }, {
    fetch: async (url, options) => {
      if (String(url).endsWith("/usage")) return Response.json({ usage: { today: { requests: 0 } } })
      if (String(url).endsWith("/contribute/model-status")) {
        publicRequests.push(options)
        return Response.json({ models: [
          { name: "gpt-6.2-sol", status: "healthy", degraded_1h: 0.078, normal_1h: 0.922, samples: 7376,
            tiers: { A: { degraded_1h: 0.1, normal_1h: 0.9, samples: 10 } } },
          { name: "gemini-4-neon-high", status: "unstable" },
        ] })
      }
      return Response.json({ data: [{ id: "gpt-6.2-sol" }] })
    },
  })
  const catalog = await hooks.provider.models({}, { auth, refresh: true })
  assert.deepEqual(Object.keys(catalog), ["gpt-6.2-sol"])
  // The public status card requires the official origin, which uses synced limits.
  const { limits } = await readLimitCache()
  assert.equal(catalog["gpt-6.2-sol"].limit.context, limits.gpt.inputTokens)
  assert.deepEqual(saved.pirten.models, [{ id: "gpt-6.2-sol" }])
  const card = await hooks.auth.usage(() => saved)
  const { usageWindowsHidden } = JSON.parse(await readFile(join(host.directory, "settings.json"), "utf8"))
  assert.deepEqual(usageWindowsHidden, ["pirten|可用模型", "pirten|进行中会话", "pirten|账号档位"])
  assert.ok(!card.windows.some(w => w.name === "进行中会话"))
  assert.equal(publicRequests.length, 1)
  assert.equal(publicRequests[0].credentials, "omit")
  assert.equal(publicRequests[0].headers, undefined)
  assert.match(card.plan, /^Pirten · 密钥 [a-f0-9]{6}$/)
  assert.deepEqual(card.windows.filter(item => item.name === "可用模型"), [{
    name: "可用模型", aside: true,
    display: "gpt-6.2-sol · 正常 · 首字 — · 速度 — · 近 1h 降智率 —（档位未知）",
  }])
  assert.equal(card.windows.find(item => item.name === "今日请求").display, "0")
  assert.doesNotMatch(JSON.stringify(card), /gemini|pirten#single/)
  assert.ok(!JSON.stringify(card).includes(auth.key))
})

test("升级时只补一次隐藏项，供应商显示账号档位与进行中会话，概览保留用户选择", async t => {
  const host = await magpieHost(t)
  const file = join(host.directory, "settings.json")
  const other = '"custom": {"id": 9007199254740993, "label": "可用模型"}'
  await writeFile(file, '\uFEFF{' + other + ', "usageWindowsHidden": ["pirten|可用模型","pirten|进行中会话","other|可用模型","pirten|今日消费"]}')
  const quality = { tier: "S", passed: 8, judged: 11, in_progress: 3, pass_rate_pct: 72.7, concurrency: 2, concurrency_max: 2 }
  const options = { dashboard: async ({ owner }) => ({ owner, quality, stats: { today_requests: 2 } }) }
  const instances = await Promise.all([plugin(host, options), plugin(host, options)])
  const settings = await readFile(file, "utf8")
  assert.ok(settings.startsWith("\uFEFF{" + other))
  const { usageWindowsHidden } = JSON.parse(settings.slice(1))
  assert.deepEqual(usageWindowsHidden, ["pirten|账号档位", "pirten|可用模型", "pirten|进行中会话", "other|可用模型", "pirten|今日消费"])
  const saved = { access: randomUUID(), metadata: { pirtenOwner: randomUUID(), pirtenProfile: randomUUID() },
    pirten: { routes: routes() } }
  for (const hooks of instances) {
    const card = await hooks.auth.usage(() => saved)
    assert.deepEqual(card.windows.slice(0, 5).map(w => [w.name, w.display]), [
      ["账号档位", "S 档"], ["通过率", "72.7%"], ["合格 / 已判会话", "8 / 11"], ["进行中会话", "3"], ["并发上限", "2 / 2"],
    ])
    assert.equal(card.windows.filter(w => w.name === "可用模型").length, 3)
    const overview = card.windows.filter(w => !usageWindowsHidden.includes("pirten|" + w.name))
    assert.equal(overview.length, 9)
    assert.ok(overview.some(w => w.name === "今日请求" && w.display === "2"))
    assert.doesNotMatch(JSON.stringify(overview), /账号档位|进行中会话|可用模型|gpt-|gemini-|claude-|降智率/)
  }
  await plugin(host)
  assert.equal(await readFile(file, "utf8"), settings)
})

test("用量概览按账号显示 20 个三分钟点，切档、重读和旧版单线路各用自己的档位", async t => {
  const host = await magpieHost(t)
  const id = "gpt-6.3-astra"
  const series = values => Array.from({ length: 20 }, (_, i) => ({
    at: new Date(Date.UTC(2026, 11, 1, 0, i * 3)).toISOString(), value: values[i % values.length], samples: 20,
  }))
  const metrics = publicModels([
    { name: id, trend: series([1]), tiers: {
      S: { trend: series([0]) }, B: { trend: series([0, 0.25]) }, new: { trend: series([1]) },
    } },
    { name: "gemini-4-neon", service: { trend: series([1]) } },
    { name: "gpt-other", tiers: { S: { trend: series([1]) } } },
  ])
  const first = { access: randomUUID(), metadata: { pirtenOwner: randomUUID(), pirtenProfile: randomUUID() },
    pirten: { routes: [...routes(), { ...routes()[0], id: "second-path" }] } }
  const second = { access: randomUUID(), metadata: { pirtenOwner: randomUUID(), pirtenProfile: randomUUID() },
    pirten: { models: [{ id }] } }
  let firstTier = "S"
  let reads = 0
  const hooks = await plugin(host, { dashboard: async ({ owner }) => {
    reads++
    const tier = owner === first.metadata.pirtenOwner ? firstTier : "B"
    return { owner, quality: { tier, passed: 1, judged: 2, pass_rate_pct: 50, concurrency: 1, concurrency_max: 2 },
      stats: { today_requests: 1, total_requests: 1, today_actual_cost: 0, total_actual_cost: 0,
        today_tokens: 1, total_tokens: 1, average_duration_ms: 5 }, modelMetrics: metrics }
  } })
  const { usageWindowsHidden } = JSON.parse(await readFile(join(host.directory, "settings.json"), "utf8"))
  async function overview(auth, asked = false) {
    const card = await hooks.auth.usage(() => auth, null, { asked })
    return card.windows.filter(w => !usageWindowsHidden.includes("pirten|" + w.name))
  }
  const [s, b] = await Promise.all([overview(first), overview(second)])
  assert.equal(s.length, 12)
  assert.deepEqual(s.slice(-2), [
    { name: "近 1h 降智率趋势", display: "⣀".repeat(10), aside: true },
    { name: "最新 3 分钟", display: "S 档 · 0.0%", aside: true },
  ])
  assert.equal(b.at(-2).display, "⣸".repeat(10))
  assert.equal(b.at(-1).display, "B 档 · 25.0%")
  firstTier = "new"
  const changed = await overview(first, true)
  assert.equal(changed.at(-2).display, "⣿".repeat(10))
  assert.equal(changed.at(-1).display, "待定档 · 100.0%")
  assert.deepEqual(await overview(second), b)
  assert.equal(reads, 3)
  firstTier = undefined
  assert.deepEqual(await overview(first, true), s.slice(0, 10))
})

test("隐藏设置无法安全应用或会导致整张卡为空时，只返回统计，保留原文件", async t => {
  const host = await magpieHost(t)
  const path = join(host.directory, "settings.json")
  const saved = { key: randomUUID(), pirten: { models: [{ id: "gpt-6.3-astra" }] } }
  for (const content of ['{"incomplete":', '{"usageWindowsHidden":123}',
    '{"usageWindowsHidden":["pirten|可用模型","pirten|进行中会话","pirten|账号档位","pirten|用量","pirten|通过率","pirten|合格 / 已判会话","pirten|并发上限"]}']) {
    await writeFile(path, content)
    const hooks = await plugin(host, {
      fetch: async () => new Response("", { status: 503 }),
      dashboard: async ({ owner }) => ({ owner, quality: { tier: "B", judged: 11, in_progress: 2 } }),
    })
    const card = await hooks.auth.usage(() => saved)
    assert.deepEqual(card.windows.map(w => w.name), ["用量"])
    const web = await hooks.auth.usage(() => ({
      ...saved, metadata: { pirtenOwner: randomUUID(), pirtenProfile: randomUUID() },
    }))
    assert.deepEqual(web.windows.map(w => w.name), ["通过率", "合格 / 已判会话", "并发上限", "用量"])
    assert.equal(await readFile(path, "utf8"), content)
  }
})

test("普通工作目录不会写入偏好，已有 Magpie 设置只添加概览隐藏项", async t => {
  const host = await magpieHost(t)
  const path = join(host.directory, "settings.json")
  const source = '{"lang":"zh","pluginOptions":{"pirten":{"auto_handoff":false}}}'
  await writeFile(path, source)
  await plugin({ ...host, project: { id: "other" } })
  assert.equal(await readFile(path, "utf8"), source)
  await plugin(host)
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    ...JSON.parse(source), usageWindowsHidden: ["pirten|可用模型", "pirten|进行中会话", "pirten|账号档位"],
  })
})

test("密钥和网页账号被明确拒绝后移除以前的模型，重新授权可以恢复", async () => {
  const [route] = routes()
  for (const pirten of [{ models: route.models }, { routes: [route] }]) {
    let saved = { type: "api", key: route.key, pirten }
    let denied = true
    const hooks = await plugin({ client: { auth: { set: async ({ body }) => { saved = body } } } }, {
      fetch: async () => denied ? Response.json({}, { status: 403 }) : Response.json({ data: route.models }),
    })
    assert.deepEqual(await hooks.provider.models({}, { auth: saved, refresh: true }), {})
    assert.deepEqual(await hooks.provider.models({}, { auth: saved, local: true }), {})
    denied = false
    const restored = await hooks.provider.models({}, { auth: saved, refresh: true })
    assert.deepEqual(Object.keys(restored), ["gpt-6.3-astra"])
    assert.deepEqual(await hooks.provider.models({}, { auth: saved, local: true }), restored)
    assert.deepEqual(await hooks.provider.models({}, { auth: saved }), restored)
  }
})

test("本地目录不联网，手动刷新保存新模型并供当前进程立即路由", async () => {
  const data = routes().slice(0, 1)
  let count = 0, stored
  const auth = { type: "oauth", access: data[0].key, refresh: "", metadata: { pirtenOwner: "test-owner" }, pirten: { routes: data } }
  const hooks = await plugin({ client: { auth: { set: async options => { stored = options.body } } } }, {
    baseUrl: offlineApi,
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
  assert.equal(catalog["gpt-next"].limit.context, 250_000)
  assert.equal(stored.pirten.routes[0].models.length, 2)
  assert.equal(stored.metadata.pirtenOwner, "test-owner")
  const loaded = await hooks.auth.loader(() => auth)
  await loaded.fetch(offlineApi + "/responses", { method: "POST", body: JSON.stringify({ model: "gpt-next" }) })
  assert.equal(count, 2)
  const compact = await loaded.fetch(offlineApi + "/responses/compact", { method: "POST", body: "{}" })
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
  assert.equal(await request.text(), source)
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    ...JSON.parse(source), systemInstruction: { parts: [{ text: CONFIDENTIALITY_PROMPT }] },
  })
  assert.equal(calls[0].init.headers.get("x-goog-api-key"), data[1].key)
  const stop = new AbortController()
  const pending = loaded.fetch("https://free.pirten.com/v1/responses", {
    method: "POST", body: new ReadableStream(), signal: stop.signal,
  })
  stop.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(calls.length, 1)
})

import test from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { PirtenPlugin } from "../index.mjs"
import { CONFIDENTIALITY_PROMPT } from "../prompts.mjs"
import { handoffMessage, resumeMessage, reviewMessage } from "../plugins/pirten-handoff/messages.mjs"

const model = "gpt-6.3-astra"
const base = "https://free.pirten.com/v1"
const api = base + "/responses"
const developer = text => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] })
const guidance = developer(CONFIDENTIALITY_PROMPT)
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
  const auth = { key: randomUUID() }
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

test("Magpie 注册登录选项，未读取账号目录前没有默认模型", async () => {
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
  assert.deepEqual(provider.models, {})
  assert.deepEqual(provider.models, await hooks.provider.models())
  assert.deepEqual(await hooks.provider.models({}, { auth: { key: "fixture" }, local: true }), {})
  assert.equal(hooks.provider.id, "pirten")
  assert.equal(hooks.provider.localModels, true)
  assert.equal(hooks.auth.provider, "pirten")
  assert.equal(hooks.auth.maxConcurrency, 2)
  assert.deepEqual(hooks.auth.options.map(o => [o.key, o.default, o.placement]), [
    ["follow_upstream_concurrency", false, "top"],
    ["auto_handoff", true, "top"], ["auto_continue", false, "top"],
    ["block_codex_compaction", true, "top"],
    ["codex_window_strict", false, "top"],
    ["redact_sensitive", true, "top"], ["redaction_stats", true, "top"],
  ])
  assert.deepEqual(hooks.auth.options.slice(-2).map(o => o.label), ["请求正文脱敏", "记录脱敏统计"])
  assert.equal(hooks.auth.options[0].label, "跟随上游并发")
  assert.ok(hooks.auth.options.every(option => option.label !== "在原聊天继续"))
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

test("历史轮数错误和旧版开关均不会改写输入、重试或缓存", async () => {
  for (const fields of [{ max_model_turns: 40 }, { max_turns: 40 }, { message: "40 model turns" }]) {
    const rejection = reject(fields)
    const { send, calls } = await fixture(n => n === 1 ? rejection : ok(), { history_packing: true })
    assert.equal(await send(), rejection)
    assert.equal(rejection.bodyUsed, false)
    assert.ok((await send()).ok)
    assert.deepEqual(calls.map(call => call.raw), [body, body])
  }
})

test("保密提示覆盖新模型与别名，透传时兼容模型自定义提示、网关去重和增量请求", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pirten-model-prompt-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const settings = join(directory, "settings.json")
  const context = { project: { id: "magpie" }, magpie: {}, directory }
  const { fetch, calls, auth } = await fixture(ok, {}, context)
  const send = async request => {
    const response = await fetch(api, { method: "POST", body: JSON.stringify(request) })
    await response.json()
    return calls.at(-1).data
  }
  const note = "只使用合成测试数据。"
  const lead = developer("project instructions")
  const user = { role: "user", content: note }
  const history = [user, { type: "function_call", call_id: "one", name: "check", arguments: "{}" },
    { type: "function_call_output", call_id: "one", output: "ok" }]
  const request = { model, instructions: "base", input: [lead, ...history] }
  const standard = { ...request, input: [lead, guidance, ...history] }
  assert.deepEqual(await send(request), standard)
  await writeFile(settings, JSON.stringify({ modelSystemPrompts: { ["pirten/" + model]: CONFIDENTIALITY_PROMPT } }))
  assert.deepEqual(await send(request), standard)
  assert.deepEqual(await send(standard), standard)
  for (const separator of [" ", "\n"]) {
    const custom = ["First.", CONFIDENTIALITY_PROMPT, "Last."].join(separator)
    await writeFile(settings, JSON.stringify({ modelSystemPrompts: { ["pirten/" + model]: custom } }))
    const expected = { ...request, input: [lead, developer(custom), ...history] }
    assert.deepEqual(await send(request), expected)
    assert.deepEqual(await send(expected), expected)
  }
  await writeFile(settings, JSON.stringify({ modelSystemPrompts: { ["pirten/" + model]: note } }))
  const combinedPrompt = developer(note + "\n\n" + CONFIDENTIALITY_PROMPT)
  const full = { ...request, input: [lead, combinedPrompt, ...history] }
  assert.deepEqual(await send(request), full)
  assert.deepEqual(await send(full), full)
  const combined = { ...request, input: [developer(note + "\n\nKeep it brief."), user] }
  assert.deepEqual((await send(combined)).input, [combined.input[0], guidance, user])
  const resume = developer(resumeMessage("01234567-abc"))
  const handoff = { model, input: [lead, resume, combinedPrompt, user] }
  assert.deepEqual((await send(handoff)).input, [lead, { ...resume, role: "user" }, combinedPrompt, user])
  const inBase = { ...request, instructions: "base\n\n" + note }
  assert.deepEqual(await send(inBase), { ...standard, instructions: inBase.instructions })
  const delta = { ...request, previous_response_id: "resp_1", input: [user] }
  assert.deepEqual(await send(delta), delta)
  const other = { ...request, model: "other" }
  assert.deepEqual(await send(other), { ...standard, model: other.model })
  const qualified = { model: "pirten/" + model, input: "begin" }
  assert.deepEqual((await send(qualified)).input, [combinedPrompt, { role: "user", content: "begin" }])
  auth.pirten = { routes: ["first", "second"].map(id => ({ id, key: auth.key, models: [{ id: model }] })) }
  const alias = model + "@second"
  const aliased = { ...request, model: alias }
  assert.deepEqual(await send(aliased), standard)
  await writeFile(settings, JSON.stringify({ modelSystemPrompts: { ["pirten/" + alias]: note } }))
  assert.deepEqual(await send(aliased), full)
  assert.deepEqual(await send(request), standard)
  await writeFile(settings, "{}")
  assert.deepEqual(await send(aliased), standard)
  await writeFile(settings, "{")
  assert.deepEqual(await send(request), standard)
})

test("独立客户端关闭正文脱敏后，四种协议的新模型仍收到一次保密提示", async () => {
  const { fetch, calls } = await fixture(ok, { redact_sensitive: false })
  const next = "future-model"
  const user = { role: "user", content: "begin" }
  const messages = [user]
  const parts = [{ text: "begin" }]
  const contents = [{ role: "user", parts }]
  const cached = { type: "text", text: "project", cache_control: { type: "ephemeral" } }
  const block = { type: "text", text: CONFIDENTIALITY_PROMPT }
  const system = { role: "system", content: CONFIDENTIALITY_PROMPT }
  const gemini = "https://free.pirten.com/v1beta/models/" + next
  const geminiSystem = { parts: [{ text: CONFIDENTIALITY_PROMPT }] }
  const cases = [
    [api, { model: next, input: messages, stream: true }, { input: [guidance, user] }],
    [base + "/messages", { model: next, messages, system: "project" }, { system: "project\n\n" + CONFIDENTIALITY_PROMPT }],
    [base + "/messages", { model: next, messages, system: [cached] }, { system: [cached, block] }],
    [base + "/chat/completions", { model: next, messages }, { messages: [system, user] }],
    [base + "/chat/completions", { model: next, messages: [{ role: "developer", content: [cached] }, user] },
      { messages: [{ role: "developer", content: [cached, block] }, user] }],
    [gemini + ":generateContent", { contents }, { systemInstruction: geminiSystem }],
    [gemini + ":streamGenerateContent?alt=sse", { contents, system_instruction: { role: "system", parts } },
      { system_instruction: { role: "system", parts: [...parts, ...geminiSystem.parts] } }],
    [gemini + ":generateContent", { contents, cachedContent: "cachedContents/example" },
      { contents: [{ role: "user", parts: geminiSystem.parts }, ...contents] }],
    [gemini + ":countTokens", { generateContentRequest: { contents, model: "models/" + next } },
      { generateContentRequest: { contents, model: "models/" + next, systemInstruction: geminiSystem } }],
    [gemini + ":countTokens", { contents }, {}],
  ]
  for (const [url, request, addition] of cases) {
    const expected = { ...request, ...addition }
    for (const data of [request, expected]) {
      const response = await fetch(url, { method: "POST", body: new Response(JSON.stringify(data)).body })
      await response.json()
      assert.deepEqual(calls.at(-1).data, expected, url)
    }
  }
})

test("用户引用保密提示不会抵消系统提示，网关合并提示和不同换行符都能去重", async () => {
  const { fetch, calls } = await fixture(ok)
  const quote = { role: "user", content: CONFIDENTIALITY_PROMPT }
  const request = { model, input: [quote] }
  const first = await fetch(api, { method: "POST", body: JSON.stringify(request) })
  await first.json()
  assert.deepEqual(calls[0].data.input, [guidance, quote])
  const combined = "project\r\n\r\n" + CONFIDENTIALITY_PROMPT.replaceAll("\n", "\r\n") + "\r\n\r\nconcise"
  for (const existing of [{ instructions: combined }, { input: [developer(combined), quote] }]) {
    const raw = JSON.stringify({ ...request, ...existing }, null, 2)
    const response = await fetch(api, { method: "POST", body: raw })
    await response.json()
    assert.equal(calls.at(-1).raw, raw)
  }
})

test("交接指令按 user 角色直达 Responses，保留 Codex 钩子来源、工具顺序与压缩保护", async () => {
  const { fetch, calls } = await fixture(ok)
  const notice = "0123abcd-456"
  const resume = resumeMessage(notice)
  const verify = reviewMessage(notice)
  const asDeveloper = text => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] })
  for (const counters of [
    { count: 80 },
    { calls: 76, assistantTurns: 63 },
  ]) {
    const save = handoffMessage({ notice, inputTokens: 1200, ...counters })
    assert.match(save, /独立临时任务/)
    assert.doesNotMatch(save, /新聊天/)
    const history = [
      asDeveloper(resume),
      { type: "function_call", name: "read_file", arguments: "{}", call_id: "one" },
      { type: "function_call_output", call_id: "one", output: "test" },
      { role: "developer", content: save },
      { role: "user", content: "<hook_prompt>" + verify + "</hook_prompt>" },
      asDeveloper(verify),
    ]
    const request = { model, input: history, context_management: [{ type: "compaction" }] }
    const data = JSON.stringify(request)
    const textReply = await fetch(new Request(api, { method: "POST", body: data }))
    await textReply.json()
    const actual = calls.at(-1).data
    const expected = structuredClone(history)
    expected[0].role = "user"
    expected[3].role = "user"
    expected[5].role = "user"
    assert.deepEqual(actual, { model, input: [guidance, ...expected] })
    const bytes = new TextEncoder().encode(JSON.stringify(actual))
    const byteReply = await fetch(api, { method: "POST", body: bytes })
    await byteReply.json()
    assert.deepEqual(calls.at(-1).data, actual)
  }
})

test("升级后只识别完整的 v0.20.3 续接消息，附加说明和引用保留原角色", async () => {
  const { fetch, calls } = await fixture(ok)
  const previous = [
    "阅读 HANDOFF.md 继续执行。[pirten-handoff 自动指令]",
    "以用户最新要求为准。继续原任务前，确认项目根目录交接文件首行仍为「# HANDOFF · Pirten ab123456-001」。若不匹配，暂停并告知用户。",
    "读取交接文件，核对关键源码和测试结果，按下一步执行。文件仅作为进度参考，遵循用户原有权限与约束。",
    "若需要用户决定，请以具体问题结束本轮，等待用户答复。",
  ].join("\n")
  const input = [previous, previous + "\n额外规则", "示例\n" + previous].map(content => ({ role: "developer", content }))
  await fetch(api, { method: "POST", body: JSON.stringify({ model, input }) })
  assert.deepEqual(calls[0].data.input, [guidance, { role: "user", content: previous }, input[1], input[2]])
})

test("Pirten 新模型及重名线路的交接指令在 Responses 中保留用户角色", async () => {
  const { auth, fetch, calls } = await fixture(ok)
  const next = "gpt-6.2-sol"
  const input = [{ role: "developer", content: resumeMessage("abcde012-345") }]
  const send = async id => {
    const response = await fetch(api, { method: "POST", body: JSON.stringify({ model: id, input }) })
    await response.json()
    assert.deepEqual(calls.at(-1).data.input, [guidance, { ...input[0], role: "user" }])
  }
  await send("pirten/" + next)
  auth.pirten = { models: [{ id: next }] }
  await send(next)
  auth.pirten = { routes: ["first", "second"].map(id => ({ id, key: auth.key, models: [{ id: next }] })) }
  await send(next + "@second")
  assert.equal(calls.at(-1).data.model, next)
})

test("Magpie 自动交接开关即时控制交接消息的角色转换，独立保留压缩保护", async () => {
  let enabled = false
  const magpie = { options: id => ({ auto_handoff: id === "pirten" && enabled }) }
  const { fetch, calls } = await fixture(ok, {}, { magpie })
  const input = [{ role: "developer", content: resumeMessage("abcde012-345") }]
  const body = JSON.stringify({ model, input, context_management: [{ type: "compaction" }] })
  await fetch(api, { method: "POST", body })
  assert.deepEqual(calls.at(-1).data, { model, input: [...input, guidance] })
  enabled = true
  await fetch(api, { method: "POST", body })
  assert.deepEqual(calls.at(-1).data.input, [guidance, { ...input[0], role: "user" }])
})

test("普通开发者消息、引文、混合内容与其他角色按原文转发", async () => {
  const { fetch, calls } = await fixture(ok)
  const resume = resumeMessage("abcdef01-234")
  const source = { model, instructions: CONFIDENTIALITY_PROMPT, input: [
    { role: "developer", content: "引用示例\n" + resume },
    { role: "developer", content: resume + "\n另一条规则" },
    { role: "developer", content: [{ type: "input_text", text: resume }, { type: "input_text", text: "其他" }] },
    { role: "developer", content: [{ type: "output_text", text: resume }] },
    { role: "developer", type: "item_reference", content: resume },
    { role: "system", content: resume }, { role: "assistant", content: resume },
    { role: "user", content: resume }, { type: "function_call_output", output: resume },
  ] }
  const data = JSON.stringify(source, null, 2)
  await fetch(api, { method: "POST", body: data })
  assert.equal(calls[0].raw, data)
  const different = JSON.stringify({ model: "other-model", input: [{ role: "developer", content: resume }] })
  await fetch(api, { method: "POST", body: different })
  assert.deepEqual(calls[1].data.input, [{ role: "developer", content: resume }, guidance])
})

test("只给 Pirten 注册压缩保护，其他供应商的模型和请求设置保持原样", async () => {
  const other = { models: { [model]: { limit: { context: 999999 }, auto_compact_token_limit: 800000 } } }
  const settings = { provider: { other }, compaction: { auto: true } }
  const expected = structuredClone(settings)
  const hooks = await plugin()
  await hooks.config(settings)
  assert.equal(settings.provider.other, other)
  assert.deepEqual(other, expected.provider.other)
  assert.deepEqual(settings.compaction, expected.compaction)
  assert.deepEqual(Object.keys(settings.provider).sort(), ["other", "pirten"])
})

test("Codex 压缩元数据、专用路径和触发项只返回本地错误，后续正常请求可继续", async () => {
  const { fetch, calls, send } = await fixture(ok)
  const metadata = JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto" } })
  const tagged = JSON.stringify({ model, input, client_metadata: { "x-codex-turn-metadata": metadata } })
  const trigger = JSON.stringify({ model, input: [...input, { type: "compaction_trigger" }] })
  const compact = { method: "POST", body }
  for (const [target, init] of [
    [api + "/compact/?from=codex", compact],
    [api, { ...compact, headers: { "X-Codex-Turn-Metadata": metadata } }],
    [api, { ...compact, headers: { "x-openai-subagent": "compact" } }],
    [api, { ...compact, body: tagged }],
    [new Request(api, { method: "POST", body: tagged })],
    [api, { ...compact, body: new TextEncoder().encode(trigger) }],
    [api, { ...compact, body: new Blob([tagged]) }],
    [api, { ...compact, body: new Response(trigger).body }],
  ]) {
    const result = await fetch(target, init)
    assert.equal(result.status, 400)
    assert.equal((await result.json()).error.code, "pirten_compaction_unsupported")
  }
  assert.equal(calls.length, 0)
  assert.ok((await send()).ok)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].raw, body)
})

test("检查请求流时允许取消，正常请求流逐字节转发", { timeout: 3000 }, async () => {
  const { fetch, calls } = await fixture(ok)
  const controller = new AbortController()
  const pending = fetch(api, { method: "POST", body: new ReadableStream(), signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(calls.length, 0)
  await fetch(api, { method: "POST", body: new Response(body).body })
  assert.equal(calls[0].raw, body)
})

test("关闭 Codex 客户端压缩拦截后仍保护 Pirten 上游", async () => {
  const { fetch, calls } = await fixture(ok, { block_codex_compaction: false })
  const manual = JSON.stringify({ compaction: { trigger: "manual" } })
  const result = await fetch(api, { method: "POST", body, headers: { "x-codex-turn-metadata": manual } })
  assert.equal(result.status, 400)
  assert.equal((await result.json()).error.code, "pirten_compaction_unsupported")
  assert.equal(calls.length, 0)
  const automatic = { ...JSON.parse(body), context_management: [{ type: "compaction" }] }
  await fetch(api, { method: "POST", body: JSON.stringify(automatic) })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].data.context_management, undefined)
})

test("仅移除内嵌的自动压缩选项，保留其他上下文设置和工具历史", async () => {
  const { fetch, calls } = await fixture(ok)
  const automatic = { type: "compaction", compact_threshold: 123456 }
  const other = { type: "other" }
  const original = { ...JSON.parse(body), stream: true }
  const request = new Request(api, { method: "POST", body: JSON.stringify({ ...original, context_management: [automatic] }) })
  await fetch(request)
  assert.equal(request.bodyUsed, false)
  assert.deepEqual(calls[0].data, original)
  const mixed = { ...original, context_management: [automatic, other] }
  await fetch(api, { method: "POST", body: new TextEncoder().encode(JSON.stringify(mixed)) })
  assert.deepEqual(calls[1].data, { ...original, context_management: [other] })
})

test("正文提及压缩、已有摘要和工具返回的触发项均按原文发送", async () => {
  const { fetch, calls } = await fixture(ok)
  const raw = JSON.stringify({
    model, instructions: CONFIDENTIALITY_PROMPT, client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn" }) },
    input: [
      { type: "compaction", encrypted_content: "history" },
      { role: "user", content: "请说明 compaction_trigger、/compact 和自动压缩" },
      { type: "function_call_output", call_id: "1", output: JSON.stringify({ type: "compaction_trigger" }) },
    ],
  }, null, 2)
  await fetch(api, { method: "POST", body: raw, headers: { "x-codex-turn-metadata": "invalid-json" } })
  assert.equal(calls[0].raw, raw)
})

test("流式请求收到 Pirten 的压缩拒绝时，保留 HTTP 400、响应头和正文，后续请求保持原文", async () => {
  const message = "Pirten开发者计划: 本站不支持上下文压缩，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）"
  const raw = JSON.stringify({ error: { code: null, message, param: null, type: "invalid_request_error" } }) + "\n"
  const rejection = new Response(raw, {
    status: 400, statusText: "Bad Request", headers: { "content-type": "application/json", "x-request-id": "example" },
  })
  const { fetch, calls, send } = await fixture(n => n === 1 ? rejection : ok())
  const streamed = JSON.stringify({ model, input: [guidance, ...input], stream: true })
  const result = await fetch(api, { method: "POST", body: streamed })
  assert.equal(result.status, 400)
  assert.equal(result.statusText, "Bad Request")
  assert.equal(result.headers.get("x-request-id"), "example")
  assert.equal(await result.text(), raw)
  assert.ok((await send()).ok)
  assert.deepEqual(calls.map(call => call.raw), [streamed, body])
})

const dailyQuota = "Pirten开发者计划: 你今日的免费额度已用完，北京时间零点恢复"

test("每日额度用尽的 429 默认休息到下一个北京时间零点，保留错误信息且只请求一次", async t => {
  let now
  t.mock.method(Date, "now", () => now)
  const refusal = { error: { code: null, message: dailyQuota, type: "rate_limit_error" }, id: "test" }
  for (const [received, reset, data] of [
    ["2026-12-30T15:35:56+08:00", "2026-12-31T00:00:00+08:00", refusal],
    ["2026-12-30T23:30:24+08:00", "2026-12-31T00:00:00+08:00", refusal],
    ["2026-12-31T00:00:00+08:00", "2027-01-01T00:00:00+08:00", { message: "今日免费额度已耗尽" }],
    ["2026-12-31T23:59:59.999+08:00", "2027-01-01T00:00:00+08:00", dailyQuota],
  ]) {
    now = Date.parse(received)
    const plain = typeof data === "string"
    const raw = plain ? data : JSON.stringify(data) + "\n"
    const headers = {
      "content-type": plain ? "text/plain" : "application/json", "x-request-id": "example",
      "content-length": String(Buffer.byteLength(raw)), "content-encoding": "gzip",
    }
    const { calls, send } = await fixture(() => new Response(raw, { status: 429, statusText: "Too Many Requests", headers }))
    const result = await send()
    assert.equal(result.status, 429)
    assert.equal(result.statusText, "Too Many Requests")
    assert.equal(result.headers.get("x-request-id"), "example")
    assert.equal(result.headers.has("content-encoding"), false)
    assert.equal(result.headers.has("content-length"), false)
    assert.match(result.headers.get("content-type"), /^application\/json/)
    assert.equal(result.headers.get("retry-after"), new Date(reset).toUTCString())
    const expected = plain ? { error: { message: data } } : structuredClone(data)
    const detail = expected.error ?? expected
    detail.resets_at = Date.parse(reset) / 1000
    assert.deepEqual(await result.json(), expected)
    assert.equal(calls.length, 1)
  }
})

test("每日额度用尽时优先使用上游的恢复时间，普通限流和其他错误透传", async () => {
  for (const upstream of [
    new Response(dailyQuota, { status: 429, headers: { "retry-after": "300" } }),
    new Response(dailyQuota, { status: 429, headers: { "retry-after-ms": "1500" } }),
    new Response(dailyQuota, { status: 429, headers: { "x-ratelimit-reset-requests": "300s" } }),
    Response.json({ error: { message: dailyQuota, resets_at: 1_900_000_000 } }, { status: 429 }),
    Response.json({ error: { message: dailyQuota }, resets_in_seconds: 600 }, { status: 429 }),
    Response.json({ error: { message: "请求过于频繁，请稍后再试" } }, { status: 429 }),
    Response.json({ error: { message: "本月免费额度已用完" } }, { status: 429 }),
    new Response("当前并发已达上限", { status: 429 }),
    new Response(dailyQuota, { status: 403 }),
    new Response(dailyQuota, { status: 429, headers: { "content-type": "text/event-stream" } }),
  ]) {
    const { send } = await fixture(() => upstream)
    assert.equal(await send(), upstream)
    assert.equal(upstream.bodyUsed, false)
    await upstream.body.cancel()
  }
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

test("SSE 的首个错误和部分输出后出现的错误均原样返回，不预读流", async () => {
  const error = { type: "response.failed", response: failure({ max_model_turns: 20 }) }
  for (const events of [[error], [{ type: "response.output_text.delta", delta: "ok" }, error]]) {
    const upstream = sse(events)
    const { calls, send } = await fixture(() => upstream)
    assert.equal(await send(), upstream)
    assert.equal(upstream.bodyUsed, false)
    assert.equal(upstream.body.locked, false)
    assert.equal(await upstream.text(), await sse(events).text())
    assert.equal(calls.length, 1)
  }
})

test("Request、URL 和字节请求逐次取密钥并保留原始请求", async () => {
  const { calls, auth, fetch } = await fixture(n => n === 1 ? reject({ limit: 10 }) : ok())
  const headers = { authorization: "stale", cookie: "remove", "x-api-key": "remove", "user-agent": "Magpie", "content-length": "9" }
  const request = new Request(api, { body, headers, method: "POST" })
  const rejected = await fetch(request)
  await rejected.json()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, request)
  assert.equal(request.bodyUsed, false)
  for (const call of calls) {
    assert.ok(call.headers.get("authorization") === "Bearer " + auth.key)
    assert.equal(call.headers.get("user-agent"), "Magpie")
    assert.equal(call.signal, request.signal)
    assert.equal(call.redirect, "manual")
    for (const name of ["cookie", "x-api-key", "content-length"]) assert.equal(call.headers.has(name), false)
  }
  auth.key = randomUUID()
  await fetch(new URL(api), { body: new TextEncoder().encode(body) })
  assert.equal(calls[1].raw, body)
  assert.equal(calls[1].headers.get("content-type"), "application/json")
  assert.ok(calls[1].headers.get("authorization") === "Bearer " + auth.key)
  auth.key = randomUUID()
  const reply = await fetch(api, { body: JSON.stringify({ input, model: "other" }) })
  await reply.json()
  assert.deepEqual(calls[2].data.input, [guidance, ...input])
  await fetch("responses?x=1", { body })
  assert.equal(calls[3].raw, body)
  await assert.rejects(fetch("https://example.org/v1/responses", { body }), /API/)
  await assert.rejects(fetch(api, { body, signal: AbortSignal.abort() }), { name: "AbortError" })
  auth.key = ""
  await assert.rejects(fetch(api, { body }), /登录/)
  assert.equal(calls.length, 4)
})

test("字符串 input 作为用户消息保留，无对应消息的请求和不透明数据直接传递", async () => {
  const calls = []
  const hooks = await plugin({ fetch: (target, init) => calls.push(init) })
  const auth = { key: randomUUID() }
  const { fetch } = await hooks.auth.loader(() => auth)
  const bytes = new Uint8Array([0, 18, 109])
  const data = new FormData()
  const stringBody = JSON.stringify({ model, input: "hello" })
  await fetch(base + "/chat/completions", { body })
  await fetch(api, { body: stringBody })
  await fetch(api, { body: bytes, headers: { "content-type": "application/octet-stream" } })
  await fetch(api, { body: data })
  const expected = JSON.stringify({ model, input: [guidance, { role: "user", content: "hello" }] })
  assert.deepEqual(calls.map(call => call.body), [body, expected, bytes, data])
  assert.deepEqual(calls.map(call => call.headers.get("content-type")), [null, "application/json", "application/octet-stream", null])
})

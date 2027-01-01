import assert from "node:assert/strict"
import test from "node:test"
import plugin from "../index.mjs"
import { CONFIDENTIALITY_PROMPT } from "../prompts.mjs"
import { parsePayload, redactRequest } from "../redaction.mjs"

const probe = "probe"
const mark = "{{" + "API_KEY_" + "abcde234" + "}}"
const headers = ["Authorization", "Proxy-Authorization", "API-Key", "X-API-Key", "X-Auth-Token",
  "X-Access-Token", "Cookie", "Set-Cookie", "X-Goog-API-Key"]
const sample = name => JSON.stringify(name) + ": " + JSON.stringify(probe)
const result = output => ({ type: "function_call_output", call_id: "one", output })

function clean(data) {
  const copy = parsePayload(JSON.stringify(data))
  const summary = redactRequest(copy)
  assert.equal(redactRequest(copy), undefined, "重复脱敏应为空操作")
  return { copy, summary }
}

test("认证头的结构化值、内层 JSON、源码和 HTTP 文本逐项清理，保留同一行的其他配置", () => {
  for (const name of headers) {
    const fields = { [name]: probe, status: 403, retry: true }
    const empty = { ...fields, [name]: "" }
    const code = "const h = { " + sample(name) + ", retry: true }"
    const plain = name + ": " + probe + "\r\nstatus: 403"
    const input = [fields, JSON.stringify(fields), code, plain].map(result)
    const { copy, summary } = clean({ input })
    assert.deepEqual(copy.input.map(item => item.output), [empty, JSON.stringify(empty),
      code.replace(probe, ""), plain.replace(probe, "（已移除）")], name)
    assert.equal(summary, "工具输出/认证头 × 4")
  }
})

test("认证结果保留状态和错误原因，清除 Cookie 列表、命名头、环境配置、日志与命令中的赋值", () => {
  const log = [
    'headers.set("Authorization", "' + probe + '")',
    "Cookie: a=" + probe + "; b=" + probe,
    "Set-Cookie: session=" + probe + "; Path=/; HttpOnly",
    "export SERVICE_API_KEY=" + probe,
    "curl -H 'Proxy-Authorization: Basic " + probe + "' https://example.test/?key=" + probe + "&keep=1",
    "client --token " + probe + " --dry-run",
    "log {" + sample("X-Auth-Token") + ', "status":429}',
    "API Key: \x60" + probe + "\x60",
  ].join("\n")
  const obj = { headers: [{ name: "api-key", value: probe }, { name: "Content-Type", value: "application/json" }],
    access_token: probe, refreshToken: probe, client_secret: probe, ["pass" + "word"]: probe,
    cookies: { "set-cookie": [probe, probe] }, status: 401, error: "token expired", token_type: "Bearer" }
  const { copy } = clean({ input: [result(log), result(JSON.stringify(JSON.stringify(obj)))] })
  assert.equal(JSON.stringify(copy).includes(probe), false)
  for (const kept of ["keep=1", "--dry-run", "429", "SERVICE_API_KEY", "headers.set"]) assert.ok(copy.input[0].output.includes(kept))
  const nested = JSON.parse(JSON.parse(copy.input[1].output))
  assert.equal(nested.headers[1].value, "application/json")
  assert.equal(nested.status, 401)
  assert.equal(nested.error, "token expired")
  assert.equal(nested.token_type, "Bearer")
})

test("清理游离的平台密钥、JWT、私钥、连接串及 Magpie 标记，保留主机、普通模板和附近的文字", () => {
  const fake = probe.repeat(5)
  const boundary = side => "-----" + side + " RSA PRIVATE KEY-----"
  const pem = [boundary("BEGIN"), fake, boundary("END")].join("\n")
  const tokens = ["sk-" + fake, "github_pat_" + fake, "AKIA" + "X".repeat(16), "xoxb-" + fake,
    ["eyJ" + fake, fake, fake].join("."), "Bearer " + fake, pem, mark]
  const input = tokens.join("\n") + "\npostgres://worker:" + fake + "@db.example/dev {{API_KEY}} end"
  const { copy, summary } = clean({ input })
  for (const token of [...tokens, fake]) assert.equal(copy.input.includes(token), false)
  assert.ok(copy.input.endsWith("postgres://worker:@db.example/dev {{API_KEY}} end"))
  assert.ok(summary.includes("用户消息/Magpie 标记 × 1"))
})

test("日志内的转义 JSON、名称和值、数组头以及 Cookie 对象逐项脱敏", () => {
  const pairs = [["X-API-Key", probe], ["User-Agent", "local"]]
  const log = [
    "message=" + JSON.stringify(JSON.stringify({ headers: pairs, ok: true })),
    "trace " + JSON.stringify({ Value: probe, Name: "Proxy-Authorization" }),
    "const h = new Headers(" + JSON.stringify(pairs) + ")",
    "log " + JSON.stringify({ message: JSON.stringify({ apiKey: probe }), status: 401 }),
    "const apiKey: string = '" + probe + "'",
    "Authorization: Bearer " + mark,
    "GET /ping?access_token=" + probe + "&keep=1 HTTP/1.1",
    "curl --api-key " + probe + ' "https://example.test/?key=' + probe + '" --silent',
  ].join("\n")
  const objects = [
    { headers: pairs, cookies: [{ name: "sid", value: probe, path: "/" }] },
    { headers: [{ key: "X-Auth-Token", value: probe }], cookie: { sid: probe } },
    { [mark]: "name", body: { clientSecret: probe } },
  ]
  const { copy } = clean({ input: [result(log), result(objects)] })
  assert.equal(JSON.stringify(copy).includes(probe), false)
  assert.equal(JSON.stringify(copy).includes(mark), false)
  const lines = copy.input[0].output.split("\n")
  const first = JSON.parse(JSON.parse(lines[0].slice("message=".length)))
  assert.deepEqual(first.headers, [["X-API-Key", ""], pairs[1]])
  assert.equal(lines[6], "GET /ping?access_token=&keep=1 HTTP/1.1")
  assert.ok(lines[7].endsWith('?key=" --silent'))
  assert.deepEqual(copy.input[1].output[0].cookies, [{ name: "sid", value: "", path: "/" }])
})

test("工具调用和 Shell 的嵌套结果清除字面量，保留命令的环境引用及退出状态", () => {
  const command = "escort inject service.api_key -- node check.mjs"
  const action = { commands: [command, "cli --api-key " + probe] }
  const output = [{ stdout: "TOKEN=" + probe, stderr: "401 Unauthorized", outcome: { exit_code: 1 } }]
  const input = [
    { type: "shell_call", call_id: "shell_1", action }, { type: "shell_call_output", call_id: "shell_1", output },
    { type: "function_call", arguments: JSON.stringify({ token: probe, env: "$API_KEY" }), call_id: "one" },
    result(JSON.stringify({ token_count: 42, token: 12, session_id: "t1" })),
  ]
  const { copy } = clean({ input })
  assert.equal(JSON.stringify(copy).includes(probe), false)
  assert.equal(copy.input[0].action.commands[0], command)
  assert.equal(copy.input[1].output[0].stderr, output[0].stderr)
  assert.equal(copy.input[1].output[0].outcome.exit_code, 1)
  assert.equal(JSON.parse(copy.input[2].arguments).env, "$API_KEY")
  assert.deepEqual(copy.input[3], input[3])
})

test("用户消息清理明确的凭据赋值，保留字段说明、表格及诊断状态", () => {
  const input = ["API Key 是 API_KEY 字段的显示名称。", "访问令牌：" + probe + "，已过期",
    "| X-Api-Key | HeaderValue | 429 |", "**API Key**: " + probe, "Token: expired", "API Key：已失效"]
  const { copy } = clean({ input: input.join("\n") })
  assert.equal(copy.input, input.join("\n").replaceAll(probe, "（已移除）"))
})

test("保留本地凭据引用、类型、比较、调用和常见的诊断描述", () => {
  const envRef = "$" + "{SERVICE_API_KEY}"
  const source = [
    'if (name === "Authorization" && token !== "") return headers.get("X-Api-Key")',
    'if (headers.Authorization === "allowed" || token == null) return',
    'type Auth = { Authorization: string; "X-API-Key"?: string; token: string | null }',
    'const headers = { Authorization: authHeader, "X-API-Key": key, cookie: jar.cookie }',
    'headers["Authorization"] = "Bearer " + token',
    'headers.set("Authorization", \x60Bearer ' + envRef + '\x60)',
    "Authorization: Bearer " + envRef,
    "apiKey: process.env.SERVICE_API_KEY", "secret = os.getenv('DB_SECRET')",
    "API_KEY=$env:SERVICE_API_KEY", "X-Api-Key: $SERVICE_API_KEY", "TOKEN=%SERVICE_TOKEN%",
    "escort inject service.api_key -- node check.mjs", "postgres://worker:" + envRef + "@db.example/dev",
    "Basic authentication failed. Bearer credentials expired. HTTP 401, 403, 429.",
    "{{API_KEY}} {{ user.name }} {{ normal_template }}",
    "function validate(token: string) {}", "type Keys = { token: AccessToken; apiKey: KeyType }",
    "const authorization = /Bearer (.*)/", "token = options.token", "sessionId = attached.sessionId",
    "cookie = jar.cookie", "token = currentToken", "token = self.__token", "apiKey = userConfig?.apiKey",
    'headers["Authorization"] = headerValue', 'headers.set("Authorization", currentHeader)',
    'if (ok) return { Authorization: enabled ? auth : fallback }',
    "Cookie: id=" + envRef, "Basic authentication required", "API Key：已过期", "Token: 过期",
  ]
  for (const entry of source) {
    const { copy, summary } = clean({ input: entry })
    assert.equal(copy.input, entry)
    assert.equal(summary, undefined)
  }
  const references = { apiKey: envRef, api_key: "process.env.SERVICE_API_KEY", token: "{{ API_KEY }}" }
  assert.deepEqual(clean({ input: [result(references)] }).copy.input[0].output, references)
})

const base = "https://example.test"
async function capture(options = {}, context = {}) {
  const calls = []
  const hooks = await plugin(context, { ...options, baseUrl: base + "/v1",
    async fetch(target, init) {
      const request = new Request(target, init)
      calls.push({ url: request.url, headers: request.headers, body: await request.text() })
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })
  const client = await hooks.auth.loader(() => ({ key: "fixture" }))
  async function fetch(...args) {
    const response = await client.fetch(...args)
    assert.equal(response.bodyUsed, false)
    assert.equal(await response.text(), "data: [DONE]\n\n")
  }
  return { calls, fetch }
}

test("各来源统一执行基础脱敏，旧版加强开关不会清空分页、模型和目录字段", async () => {
  const previous = {
    redact_tool_outputs: true, redact_user_messages: true,
    redact_assistant_messages: true, redact_tool_arguments: true,
  }
  function request(accessToken, note) {
    const text = JSON.stringify({
      page_token: "page2", nextPageToken: "page3", "continuation-token": "page4", sync_token: "rev2",
      eos_token: "[END]", pad_token: "[PAD]", pwd: "/workspace/demo", accessToken, note,
    })
    return { instructions: text, input: [
      { role: "user", content: text }, { role: "assistant", content: text },
      { type: "custom_tool_call", input: text }, result(text),
    ] }
  }
  for (const settings of [{}, previous]) {
    const { calls, fetch } = await capture({}, { magpie: { options: () => settings } })
    await fetch("responses", { body: JSON.stringify(request(probe, mark)) })
    const expected = request("", "（已移除）")
    expected.input.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: CONFIDENTIALITY_PROMPT }] })
    assert.deepEqual(JSON.parse(calls[0].body), expected)
  }
})

test("Codex 嵌套工具源码在首次提交和继续时脱敏一致，日志只含固定类别、来源和计数", async () => {
  const logs = []
  const { fetch, calls } = await capture({}, { client: { app: { log: ({ body }) => logs.push(body) } } })
  const sensitive = ["authorization", "cookie", "x-api-key"].map(sample).join(", ")
  const source = 'first\nconst h = { ' + sensitive + ', "user-agent": "Magpie" }\nlast'
  const text = JSON.stringify([0, source])
  const history = [
    { type: "custom_tool_call", name: "exec", call_id: "exec_1", input: "read test" },
    { type: "custom_tool_call_output", call_id: "exec_1", output: [{ type: "input_text", text }] },
  ]
  const raw = JSON.stringify({ input: history, stream: true, previous_response_id: "resp_1" })
  const request = new Request(base + "/v1/responses", { method: "POST", body: raw })
  await fetch(request)
  assert.equal(await request.text(), raw)
  await fetch("responses", { body: JSON.stringify({ input: [...history, { role: "user", content: "继续" }] }) })
  assert.equal(calls.length, 2)
  const first = JSON.parse(calls[0].body)
  const [guidance, ...continued] = JSON.parse(calls[1].body).input
  assert.equal(guidance.content[0].text, CONFIDENTIALITY_PROMPT)
  assert.deepEqual(first.input, continued.slice(0, 2))
  assert.equal(first.previous_response_id, "resp_1")
  assert.equal(first.stream, true)
  assert.equal(first.input[1].call_id, "exec_1")
  assert.deepEqual(JSON.parse(first.input[1].output[0].text), [0, source.replaceAll(probe, "")])
  assert.deepEqual(logs, Array(2).fill({ service: "pirten", level: "info", message: "请求脱敏 · 工具输出/认证头 × 3" }))
})

test("Responses 改写保留长整数、工具配对、签名、加密上下文、媒体和工具定义", async () => {
  const { fetch, calls } = await capture()
  const large = "9007199254740993"
  const nested = '{"id":' + large + "," + sample("apiKey") + "}"
  const opaque = [
    { type: "reasoning", id: mark, encrypted_content: mark, summary: [{ text: mark }] },
    { type: "compaction", encrypted_content: mark },
    { role: "user", content: [{ type: "input_image", image_url: mark }, { type: "input_file", file_data: mark }] },
  ]
  const tools = [{ name: "describe", parameters: { properties: { token: { type: "string", description: mark } } } }]
  const body = JSON.stringify({ model: "gpt-6.3-astra", instructions: mark, tools, input: [
    ...opaque, { type: "function_call", call_id: mark, arguments: nested }, { ...result(nested), call_id: mark },
  ], outer: "large", context_management: [{ type: "compaction" }] }).replace('"large"', large)
  await fetch("responses", { body: new Response(body).body })
  const data = JSON.parse(calls[0].body)
  assert.ok(calls[0].body.includes('"outer":' + large))
  const [guidance, ...history] = data.input
  assert.equal(guidance.content[0].text, CONFIDENTIALITY_PROMPT)
  assert.deepEqual(history.slice(0, 3), opaque)
  assert.deepEqual(data.tools, tools)
  assert.notEqual(data.instructions, mark)
  assert.equal(data.context_management, undefined)
  assert.equal(history[3].call_id, mark)
  assert.equal(history[4].call_id, mark)
  for (const text of [history[3].arguments, history[4].output]) {
    assert.ok(text.includes(large))
    assert.equal(JSON.parse(text).apiKey, "")
  }
})

test("Anthropic、Gemini 和 Chat 保留真实请求头、工具结构和媒体，清理各自的文本、入参及返回值", async () => {
  const { fetch, calls } = await capture()
  const fields = { accessToken: probe, status: 403 }
  const encoded = JSON.stringify(fields)
  const thinking = { type: "thinking", thinking: mark, signature: mark }
  const image = { type: "image", source: { data: mark } }
  const messages = [
    { role: "assistant", content: [thinking, { type: "tool_use", id: "one", input: fields }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "one", content: [{ type: "text", text: encoded }, image] }] },
  ]
  await fetch("messages", { body: new Blob([JSON.stringify({ system: mark, messages })], { type: "application/sdk+json" }) })
  const parts = [
    { thought: true, text: mark, thoughtSignature: mark }, { inlineData: { data: mark } },
    { functionCall: { name: "fetch", args: fields }, thoughtSignature: mark },
    { functionResponse: { name: "fetch", response: fields } }, { text: encoded },
  ]
  const gemini = { systemInstruction: { parts: [{ text: mark }] }, contents: [{ parts }] }
  for (const action of ["streamGenerateContent", "generateContent", "countTokens"]) {
    const body = action === "countTokens" ? { generateContentRequest: gemini } : gemini
    await fetch(base + "/v1beta/models/demo:" + action + "?alt=sse&key=old", { body: new TextEncoder().encode(JSON.stringify(body)) })
  }
  const chat = [
    { role: "assistant", tool_calls: [{ id: "call", function: { arguments: encoded } }] },
    { role: "tool", tool_call_id: "call", content: encoded },
  ]
  await fetch("chat/completions", { body: JSON.stringify({ messages: chat }) })
  for (const call of calls) {
    assert.equal(call.body.includes(probe), false)
    assert.ok(call.body.includes("403"))
    assert.equal(call.headers.get("authorization"), "Bearer " + "fixture")
  }
  const anthropic = JSON.parse(calls[0].body)
  assert.equal(calls[0].headers.get("content-type"), "application/sdk+json")
  assert.equal(calls[0].headers.get("x-api-key"), "fixture")
  assert.notEqual(anthropic.system, mark)
  assert.deepEqual(anthropic.messages[0].content[0], thinking)
  assert.deepEqual(anthropic.messages[1].content[0].content[1], image)
  assert.equal(anthropic.messages[1].content[0].tool_use_id, "one")
  for (const call of calls.slice(1, 4)) {
    assert.equal(call.headers.get("content-type"), "application/json")
    assert.equal(call.headers.get("x-goog-api-key"), "fixture")
    assert.equal(new URL(call.url).search, "?alt=sse")
    const data = JSON.parse(call.body)
    const actual = data.generateContentRequest ?? data
    assert.notEqual(actual.systemInstruction.parts[0].text, mark)
    assert.deepEqual(actual.contents[0].parts.slice(0, 2), parts.slice(0, 2))
    assert.equal(actual.contents[0].parts[2].thoughtSignature, mark)
  }
  const [system, assistant, tool] = JSON.parse(calls[4].body).messages
  assert.deepEqual(system, { role: "system", content: CONFIDENTIALITY_PROMPT })
  assert.equal(assistant.tool_calls[0].id, "call")
  assert.equal(tool.tool_call_id, "call")
})

test("截断的模型 JSON 在本地报错，响应和日志都排除正文内容", async () => {
  const logs = []
  const hooks = await plugin({ client: { app: { log: entry => logs.push(entry) } } }, {
    baseUrl: base + "/v1", fetch: () => assert.fail("不应转发无法检查的 JSON"),
  })
  const { fetch } = await hooks.auth.loader(() => ({ key: "fixture" }))
  const body = JSON.stringify({ input: mark + probe }).slice(0, -1)
  const response = await fetch("responses", { body: new TextEncoder().encode(body) })
  assert.equal(response.status, 400)
  const detail = await response.json()
  assert.equal(detail.error.code, "pirten_invalid_json")
  assert.equal(logs.length, 0)
  assert.equal(JSON.stringify(detail).includes(probe), false)
  assert.equal(JSON.stringify(detail).includes(mark), false)
})

test("未命中和范围外的请求保留原始字节，可热切换总开关和统计，日志错误不影响请求", async () => {
  const settings = { redact_sensitive: false }
  let logged = 0
  const { fetch, calls } = await capture({}, { magpie: { options: () => settings },
    client: { app: { log() { logged++; throw new Error("log unavailable") } } },
  })
  const body = JSON.stringify({ instructions: CONFIDENTIALITY_PROMPT, input: mark }, null, 2)
  await fetch("responses", { body })
  settings.redact_sensitive = true
  const plain = '\n { "input" : "只提到了 API Key", "id":9007199254740993 } \n'
  await fetch("responses", { body: new Response(plain).body })
  await fetch("other", { body })
  await fetch("messages", { body, headers: { "Content-Type": "application/octet-stream" } })
  assert.equal(calls[0].body, body)
  const forwarded = JSON.parse(calls[1].body)
  assert.equal(forwarded.input[0].content[0].text, CONFIDENTIALITY_PROMPT)
  assert.equal(forwarded.input[1].content, JSON.parse(plain).input)
  assert.deepEqual(calls.slice(2).map(call => call.body), [body, body])
  assert.equal(logged, 0)
  settings.redaction_stats = false
  await fetch("responses", { body })
  assert.equal(logged, 0)
  settings.redaction_stats = true
  await fetch("responses", { body, headers: { "content-type": "application/vnd.sdk+json" } })
  assert.equal(logged, 1)
  assert.equal(calls[4].body, calls[5].body)
  assert.equal(calls[4].body.includes(mark), false)
})

import test from "node:test"
import assert from "node:assert/strict"
import { inspectStream } from "../stream-limits.mjs"

const headers = { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "req_123" }
const encode = text => new TextEncoder().encode(text)
const frame = payload => "data: " + JSON.stringify(payload) + "\n\n"
const error = { code: "session_turn_limit_exceeded", message: "模型已回复 40 轮。" }
const failure = frame({ type: "response.failed", response: { error } })
const expected = { metric: "model", rejectedAt: 40 }

function inspect(body, observed, options) {
  const upstream = new Response(body, { status: 400, statusText: "Bad Request", headers })
  return inspectStream(upstream, feedback => observed.push(feedback), options)
}

function chunks(...parts) {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encode(part))
      controller.close()
    },
  })
}

test("逐字节解析 UTF-8、CRLF、多行 data，完整传回状态、头与原始字节", async () => {
  const raw = ': ping\r\n\r\nevent: response.failed\r\ndata: {"response":\r\ndata: ' + JSON.stringify({ error }) + '}\r\n\r\n'
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of encode(raw)) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })
  const observed = []
  const { response, feedback } = await inspect(stream, observed)
  assert.deepEqual(feedback, expected)
  assert.equal(response.status, 400)
  assert.equal(response.statusText, "Bad Request")
  assert.equal(response.headers.get("x-request-id"), "req_123")
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), encode(raw))
  assert.equal(stream.locked, false)
  assert.deepEqual(observed, [expected])
})

test("跨块 CRLF 只换行一次，混合换行之间的空行才结束事件", async () => {
  const line = failure.trimEnd()
  for (const [first, second, complete] of [
    ["\r", "\n", false], ["\r", "\n\n", true], ["\n", "\r", true], ["\r", "\r\n", true],
  ]) {
    const parts = ["event: response.failed\r", line + first, second, "data: {}\n\n"]
    const observed = []
    const { response, feedback } = await inspect(chunks(...parts), observed)
    assert.deepEqual(feedback, complete ? expected : undefined)
    assert.equal(await response.text(), parts.join(""))
    assert.deepEqual(observed, complete ? [expected] : [])
  }
})

test("纯 CR 空行立即结束事件，无需等待后续数据或断流", async () => {
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(encode(failure.replaceAll("\n", "\r"))) },
  })
  const observed = []
  const { response, feedback } = await inspect(stream, observed, { timeoutMs: 100 })
  await response.body.cancel()
  assert.deepEqual(feedback, expected)
  assert.deepEqual(observed, [expected])
  assert.equal(stream.locked, false)
})

test("失败帧本身已有嵌套输出文本时禁止重放", async () => {
  const raw = frame({ type: "response.failed", response: { error, output_text: "已生成的回答" } })
  const observed = []
  const { response, feedback } = await inspect(raw, observed)
  assert.equal(await response.text(), raw)
  assert.deepEqual(observed, [expected])
  assert.equal(feedback, undefined)
})

test("已开始输出、帧数据损坏和禁用预读时，迟到反馈仅记录一次", async () => {
  for (const prefix of [frame({ type: "response.output_item.added" }), "data: {bad\n\n", ""]) {
    const raw = prefix + failure + failure
    const observed = []
    const { response, feedback } = await inspect(raw, observed, { peek: Boolean(prefix) })
    assert.equal(feedback, undefined)
    assert.equal(await response.text(), raw)
    assert.deepEqual(observed, [expected])
  }
})

test("终止帧之后的错误和普通文本里的错误示例都不计入缓存", async () => {
  for (const terminal of [
    "data: [DONE]\n\n", frame({ type: "response.completed" }), frame({ type: "response.incomplete" }),
    frame({ type: "error", code: "rate_limit_exceeded" }),
  ]) {
    const parts = [frame({ type: "response.output_text.delta", delta: failure }), terminal.trimEnd() + "\r", "\n\r" + failure]
    const observed = []
    const { response, feedback } = await inspect(chunks(...parts), observed)
    assert.equal(await response.text(), parts.join(""))
    assert.equal(feedback, undefined)
    assert.deepEqual(observed, [])
  }
})

test("超长事件跨块时丢弃整个事件，空行后的独立反馈仍可记录一次", async () => {
  const maxBytes = encode(failure).byteLength + 32
  const head = "data: " + "x".repeat(maxBytes + 8)
  const late = frame({ error: { code: error.code, max_turns: 12 } })
  for (const suffix of ["", late + failure]) {
    const parts = [head, "\r", "\n", failure.trimEnd(), "\r", "\n\r", "\n" + suffix]
    const observed = []
    const { response, feedback } = await inspect(chunks(...parts), observed, { maxBytes })
    assert.equal(feedback, undefined)
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), encode(parts.join("")))
    assert.deepEqual(observed, suffix ? [{ metric: "user", limit: 12 }] : [])
  }
})

test("单个事件按 UTF-8 字节数限长，超出 64 KiB 的中文事件不触发反馈", async () => {
  const line = failure.trimEnd()
  for (const length of [65535, 65536, 65537]) {
    const raw = line + " ".repeat(length - encode(line).byteLength) + "\r\n\r\n"
    const observed = []
    const { response, feedback } = await inspect(encode(raw), observed)
    assert.equal(feedback, undefined)
    assert.equal(await response.text(), raw)
    assert.deepEqual(observed, length <= 65536 ? [expected] : [])
  }
})

test("只有在预读范围内收到完整事件才允许重试，边界包含空行", async () => {
  for (const length of [65535, 65536, 65537]) {
    const raw = ":" + "x".repeat(length - encode(failure).byteLength - 3) + "\n\n" + failure
    const observed = []
    const { response, feedback } = await inspect(encode(raw), observed)
    assert.deepEqual(feedback, length <= 65536 ? expected : undefined)
    assert.equal(await response.text(), raw)
    assert.deepEqual(observed, [expected])
  }
})

test("同一块内超过预读的 64 KiB 或跨越边界时，只观察完整的迟到错误", async () => {
  for (const extra of [-16, 0, 8]) {
    const raw = ":" + "x".repeat(65536 + extra - 3) + "\n\n" + failure
    const observed = []
    const { response, feedback } = await inspect(encode(raw), observed)
    assert.equal(feedback, undefined)
    assert.equal(await response.text(), raw)
    assert.deepEqual(observed, [expected])
  }
})

test("预读期间断流且缺少事件结尾空行时，完整的 JSON 只能用于后续请求", async () => {
  for (const ending of ["", "\n", "\r", "\r\n"]) {
    const raw = failure.trimEnd() + ending
    const observed = []
    const { response, feedback } = await inspect(raw, observed)
    assert.equal(feedback, undefined)
    assert.equal(await response.text(), raw)
    assert.deepEqual(observed, [expected])
  }
})

test("预读超时后，继续转发挂起的读取并识别没有结尾空行的错误", { timeout: 2000 }, async () => {
  let source
  const stream = new ReadableStream({ start(controller) { source = controller } })
  const observed = []
  const { response, feedback } = await inspect(stream, observed, { timeoutMs: 10 })
  assert.equal(feedback, undefined)
  source.enqueue(encode(failure.trimEnd()))
  source.close()
  assert.equal(await response.text(), failure.trimEnd())
  assert.deepEqual(observed, [expected])
  assert.equal(stream.locked, false)
})

test("取消挂起的读取会把原因传给上游并释放锁", { timeout: 2000 }, async () => {
  let reason
  const stream = new ReadableStream({ cancel(value) { reason = value } })
  const { response } = await inspect(stream, [], { timeoutMs: 10 })
  await response.body.cancel("user cancelled")
  assert.equal(reason, "user cancelled")
  assert.equal(stream.locked, false)
})

test("预读和后续读取均能传递上游异常并释放锁", async () => {
  for (const peek of [true, false]) {
    const stream = new ReadableStream({ pull(controller) { controller.error(new Error("connection lost")) } })
    await assert.rejects(async () => {
      const { response } = await inspect(stream, [], { peek })
      await response.text()
    }, /connection lost/)
    assert.equal(stream.locked, false)
  }
})

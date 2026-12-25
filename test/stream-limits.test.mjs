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
  for (const terminal of ["data: [DONE]\n\n", frame({ type: "response.completed" }), frame({ type: "error", code: "rate_limit_exceeded" })]) {
    const raw = frame({ type: "response.output_text.delta", delta: failure }) + terminal + failure
    const observed = []
    const { response, feedback } = await inspect(raw, observed)
    assert.equal(await response.text(), raw)
    assert.equal(feedback, undefined)
    assert.deepEqual(observed, [])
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

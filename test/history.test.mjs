import test from "node:test"
import assert from "node:assert/strict"
import { modelRecordCount, packHistory, readArchive } from "../history.mjs"

const user = content => ({ role: "user", content })
const reply = content => ({ role: "assistant", content })
const call = call_id => ({ type: "function_call", call_id, name: "query", arguments: "{}" })
const result = call_id => ({ type: "function_call_output", call_id, output: "ok" })
const reasoning = { type: "reasoning", encrypted_content: "original", summary: [] }

test("用户刚好满额时模型归档也要留出用户槽位，系统指令保持原生", () => {
  const system = { role: "system", content: "rules" }
  const developer = { role: "developer", content: "developer instructions" }
  const input = [system, reply("old"), developer, user("first"), reply("new"), user("latest")]
  const packed = packHistory(input, { user: 2, model: 1 })
  assert.deepEqual(packed.slice(0, 2), [system, developer])
  assert.deepEqual(readArchive(packed[2]).records, [input[1], input[3]])
  assert.deepEqual(packed.slice(3), input.slice(4))
  assert.equal(packed.filter(item => item.role === "user").length, 2)
  assert.equal(packHistory(packed, { user: 2, model: 1 }), packed)
})

test("用户预算很小时仍满足总数并保留最新任务的原文", () => {
  const input = [user("one"), reply("two"), user([{ type: "input_text", text: "keep going" }]), user("<system-reminder>ok")]
  const packed = packHistory(input, { user: 1 })
  assert.equal(packed.length, 1)
  assert.deepEqual(readArchive(packed[0]).records, input)
  assert.match(packed[0].content.at(-1).text, /keep going$/)
  assert.equal(packHistory(input, { user: 2 }).length, 2)
  assert.equal(packHistory(input, { user: 3 }), input)
})

test("推理、并行工具调用和对应结果一起归档，工具输出不另计轮", () => {
  const input = [user("task"), reasoning, call("a"), call("b"), result("b"), result("a"), reply("done"), user("continue")]
  assert.equal(modelRecordCount(input), 4)
  const packed = packHistory(input, { model: 3 })
  assert.deepEqual(readArchive(packed[0]).records, input.slice(0, 6))
  assert.deepEqual(packed.slice(1), input.slice(6))
  assert.equal(packHistory(input, { user: 2 }), input)
})

test("未完成调用留在原生记录中，没有可行边界时返回原数组", () => {
  const input = [user("old"), reply("done"), user("task"), reasoning, call("a"), call("b"), result("a")]
  assert.deepEqual(packHistory(input, { model: 3 }).slice(1), input.slice(2))
  assert.equal(packHistory(input, { model: 2 }), input)
  assert.equal(packHistory(input, { model: 0 }), input)
})

test("跨界引用与被引用的原记录同时处理", () => {
  const input = [{ ...reply("old"), id: "msg_1" }, user("question"), { type: "item_reference", id: "msg_1" }, user("new")]
  assert.equal(modelRecordCount(input), 2)
  const [archive, last] = packHistory(input, { model: 1 })
  assert.deepEqual(readArchive(archive).records, input.slice(0, 3))
  assert.equal(last, input[3])
})

test("再次封装展开已有归档，图像、文件、音频和截图保留原生附件与编号", () => {
  const image = { type: "input_image", image_url: "data:image/png;base64,AA==", detail: "auto" }
  const file = { type: "input_file", file_id: "file_123" }
  const audio = { type: "input_audio", input_audio: { data: "AA==", format: "wav" } }
  const screenshot = { type: "computer_screenshot", image_url: "data:image/png;base64,AQ==" }
  const first = [user([image, file]), reply("seen"), user([audio])]
  const packed = packHistory(first, { model: 0 })
  const next = [...packed, { type: "computer_call", call_id: "c" }, { type: "computer_call_output", call_id: "c", output: screenshot }, user("again")]
  const again = packHistory(next, { model: 0 })
  assert.equal(again.length, 2)
  const { records, attachments } = readArchive(again[0])
  assert.deepEqual(attachments, [image, file, audio, { type: "input_image", image_url: screenshot.image_url }])
  assert.equal(records.length, 5)
  assert.deepEqual(records[0].content.map(item => item.pirten_attachment), [1, 2])
  assert.equal(records[2].content[0].pirten_attachment, 3)
  assert.equal(records[4].output.image_url.pirten_attachment, 4)
  assert.equal(records[1].content, "seen")
  assert.equal(again[1], next.at(-1))
  assert.equal(first[0].content[0], image)
})

test("空记录、异常内容及无需封装的请求不会引发异常", () => {
  for (const value of [null, "short", [null, reply("one")], [{ type: 2 }, reply("one")]]) {
    assert.equal(packHistory(value, { model: 0 }), value)
  }
  const input = [user({ text: "old" }), user([null]), reply("one")]
  assert.equal(packHistory(input), input)
  assert.deepEqual(readArchive(packHistory(input, { model: 0 })[0]).records, input)
})

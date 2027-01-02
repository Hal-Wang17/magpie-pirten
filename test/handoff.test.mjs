import assert from "node:assert/strict"
import { link, mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import test from "node:test"
import { SessionUsage, parseReport, saveReport, withProjectLock } from "../handoff.mjs"

async function project(t) {
  const cwd = await mkdtemp(join(import.meta.dirname, ".handoff-"))
  assert.equal(dirname(cwd), import.meta.dirname)
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

test("第 64 个不同的响应触发交接，重复响应不更新用量", () => {
  const usage = new SessionUsage()
  const record = (responseId, inputTokens) =>
    usage.record("rawResponse/completed", { responseId, usage: { inputTokens } })
  for (let i = 1; i <= 63; i++) record(String(i), 5000)
  record("1", 200000)
  assert.equal(usage.responses.size, 63)
  assert.equal(usage.inputTokens, 5000)
  assert.equal(usage.reached, false)
  record("64", 10)
  assert.equal(usage.responses.size, 64)
  assert.equal(usage.reached, true)
  assert.throws(() => record(undefined, 10), /响应 ID/)
})

test("最近输入先到 200000 即触发交接，随后用量回落仍保持触发", () => {
  const usage = new SessionUsage()
  const update = inputTokens => usage.record("thread/tokenUsage/updated", {
    tokenUsage: { last: { inputTokens }, total: { inputTokens: 900000 } },
  })
  update(180000)
  assert.equal(usage.reached, false)
  update(25)
  assert.equal(usage.inputTokens, 25)
  assert.equal(usage.reached, false)
  update(199999)
  assert.equal(usage.reached, false)
  update(200000)
  assert.equal(usage.inputTokens, 200000)
  assert.equal(usage.responses.size, 0)
  assert.equal(usage.reached, true)
  update(0)
  assert.equal(usage.inputTokens, 0)
  assert.equal(usage.reached, true)
})

const report = {
  status: "continue", goal: "通过测试", changes: "修改模块", checks: "已运行测试",
  nextSteps: [" 检查结果 ", "更新文档"], constraints: "离线验证",
}

test("交接报告按固定顺序输出五节，保留状态和首条指令", () => {
  const result = parseReport(JSON.stringify(report))
  assert.equal(result.status, "continue")
  assert.equal(result.next, "检查结果")
  assert.equal(result.markdown, [
    "# HANDOFF",
    "## 当前总目标与验收标准\n\n通过测试",
    "## 已完成改动清单\n\n修改模块",
    "## 已运行验证与真实结果\n\n已运行测试",
    "## 未完成事项与下一步第一条指令\n\n1. 检查结果\n2. 更新文档",
    "## 关键约束与已排雷结论\n\n离线验证",
  ].join("\n\n") + "\n")
})

test("交接区分空的等待事项和仍需用户决定的阻塞项", () => {
  const steps = ["运行完整测试并核对退出码", "需要用户决定的问题：无"]
  const valid = { ...report, nextSteps: steps, constraints: "等待用户确认：暂无。" }
  assert.equal(parseReport(JSON.stringify(valid)).status, "continue")
  assert.throws(() => parseReport(JSON.stringify({ ...valid, constraints: "**阻塞项**：等待用户确认发布范围" })), /用户决定/)
  assert.throws(() => parseReport(JSON.stringify({ ...valid, constraints: "Awaiting user approval" })), /用户决定/)
})

test("拒绝格式错误、缺项、越界和夹带额外标题的报告", () => {
  assert.throws(() => parseReport("{"), /交接记录格式错误/)
  for (const patch of [
    { nextSteps: ["继续。"] }, { nextSteps: ["等待用户确认发布"] },
    { status: "unknown" }, { goal: undefined }, { extra: true }, { checks: " " },
    { changes: "说明\n## 额外标题" }, { constraints: "\0" }, { goal: "字".repeat(22000) },
    { checks: "npm test\n  ## 失败详情\n一项失败" },
    { nextSteps: [] }, { nextSteps: ["一", "二", "三", "四"] }, { nextSteps: [1] },
  ]) {
    assert.throws(() => parseReport(JSON.stringify({ ...report, ...patch })), /交接记录格式错误/)
  }
})

test("保存交接文件时原子替换，写入中断保留旧内容并清理临时文件", async t => {
  const cwd = await project(t)
  const file = join(cwd, "HANDOFF.md")
  const original = join(cwd, "original.md")
  await saveReport(cwd, "第一版")
  await link(file, original)
  await saveReport(cwd, "第二版")
  assert.equal(await readFile(original, "utf8"), "第一版")
  async function* interrupted() {
    yield Buffer.from("第三版的一部分")
    throw new Error("模拟写入中断")
  }
  await assert.rejects(saveReport(cwd, interrupted()), /模拟写入中断/)
  assert.equal(await readFile(file, "utf8"), "第二版")
  assert.deepEqual((await readdir(cwd)).sort(), ["HANDOFF.md", "original.md"])
})

test("项目锁拒绝重入，成功和异常后均释放", async t => {
  const cwd = await project(t)
  const lock = join(cwd, ".pirten-codex.lock")
  const value = await withProjectLock(cwd, async () => {
    await assert.rejects(withProjectLock(cwd, () => assert.fail("重复进入")), /项目已锁定/)
    assert.equal(await readFile(lock, "utf8"), process.pid + "\n")
    return 42
  })
  assert.equal(value, 42)
  await assert.rejects(withProjectLock(cwd, async () => { throw new Error("任务中断") }), /任务中断/)
  assert.deepEqual(await readdir(cwd), [])
})

test("独立会话在第 76 次可见调用或第 64 轮助手回复交接", () => {
  const usage = new SessionUsage("pirten/gpt-test")
  for (let i = 1; i <= 13; i++) usage.record("error", { willRetry: true })
  usage.record("error", { willRetry: false })
  for (let i = 1; i <= 62; i++) usage.record("rawResponse/completed", { responseId: String(i) })
  assert.equal(usage.calls, 75)
  assert.equal(usage.assistantTurns, 62)
  assert.equal(usage.reached, false)
  usage.record("rawResponse/completed", { responseId: "63" })
  assert.equal(usage.calls, 76)
  assert.equal(usage.assistantTurns, 63)
  assert.equal(usage.reached, true)
})

test("会话使用当前模型的 80% 输入限额，累计用量不触发", () => {
  const usage = new SessionUsage("pirten/gemini-4-neon-high@route")
  usage.record("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 799999 }, total: { inputTokens: 900000 } } })
  assert.equal(usage.reached, false)
  usage.record("rawResponse/completed", { responseId: "boundary", usage: { inputTokens: 800000 } })
  assert.equal(usage.reached, true)
})

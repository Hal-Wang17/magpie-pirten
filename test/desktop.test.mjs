import assert from "node:assert/strict"
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { handleHook } from "../plugins/pirten-handoff/desktop.mjs"
import { desktopRelay } from "../plugins/pirten-handoff/relay.mjs"
import { requirementIds } from "../plugins/pirten-handoff/report-quality.mjs"
import { hash, prepareWorker, readReport, relayFile, stateFile } from "../plugins/pirten-handoff/handoff-state.mjs"
import { completedMarker, handoffMessage, isDesktopMessage, transferMarker } from "../plugins/pirten-handoff/messages.mjs"
import { fields } from "../plugins/pirten-handoff/rules.mjs"

async function fixture(t, options = { auto_continue: true }) {
  const cwd = await mkdtemp(join(import.meta.dirname, ".pirten-desktop-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const store = join(cwd, "state")
  const report = join(cwd, "HANDOFF.md")
  const base = { model: "pirten/gpt-6.3-astra", session_id: "fixture-thread", turn_id: "fixture-turn", cwd }
  const settings = join(cwd, "settings.json")
  const saveOptions = pirten => writeFile(settings, JSON.stringify({ pluginOptions: { pirten } }))
  if (options) await saveOptions(options)
  const receipt = relayFile(store, hash(base.session_id))
  const hook = (hook_event_name, extra) => handleHook({ ...base, hook_event_name, ...extra }, store, settings)
  const generate = (response_id, input_tokens, extra) => hook("PostModelRequest", {
    thread_id: base.session_id, kind: "sampling", status: "completed", response_id,
    token_usage: { input_tokens }, ...extra,
  })
  const state = async (id = base.session_id) => JSON.parse(await readFile(stateFile(store, hash(id), cwd), "utf8"))
  const enterWorker = async id => {
    const current = await state()
    assert.equal(current.transferred, true)
    const verified = await readReport(cwd, current.notice)
    await prepareWorker(store, id, cwd, current.notice, current.digest, requirementIds(verified.sections.goal))
    base.session_id = id
  }
  return { cwd, report, store, hook, generate, state, settings, saveOptions, receipt, enterWorker }
}

function document(prompt) {
  const title = prompt.split("\n").find(line => line.startsWith("# HANDOFF"))
  assert.ok(title)
  return [title, ...Object.values(fields).map(name => "## " + name + "\n\n已核对 " + name)].join("\n\n")
}

test("PreCompact 默认仅拦截 Pirten 自动及手动压缩，独立于自动交接开关和计数状态", async t => {
  const { hook, saveOptions, generate, state } = await fixture(t, null)
  for (const trigger of ["auto", "manual"]) {
    const blocked = await hook("PreCompact", { trigger })
    assert.equal(blocked.continue, false)
    assert.match(blocked.stopReason, trigger === "manual" ? /手动压缩/ : /自动压缩/)
    assert.equal(await hook("PreCompact", { trigger, model: "other/gpt-6.3-astra" }), undefined)
  }
  assert.equal(await hook("PreCompact", { trigger: "other" }), undefined)
  await generate("original", 300)
  const before = await state()
  await saveOptions({ auto_handoff: false })
  assert.equal((await hook("PreCompact", { trigger: "manual" })).continue, false)
  await saveOptions({ block_codex_compaction: false })
  for (const trigger of ["auto", "manual"]) assert.equal(await hook("PreCompact", { trigger }), undefined)
  assert.deepEqual(await state(), before)
})

test("桌面钩子忽略其他模型、子线程和无关事件，不持久化工具内容或原始标识符", async t => {
  const { cwd, generate, hook, state } = await fixture(t, null)
  await generate("first", 200000, { model: "other/gpt-6.3-astra" })
  await generate("child", 200000, { thread_id: "child" })
  await hook("SessionStart", { source: "startup" })
  assert.deepEqual(await readdir(cwd), [])
  await generate("first-response", 500, { request_id: "first-request" })
  assert.equal(await hook("PostToolUse", { tool_response: "private-result" }), undefined)
  const stats = await state()
  assert.equal(stats.count, 1)
  assert.doesNotMatch(JSON.stringify(stats), /fixture-thread|first-response|first-request|private-result/)
})

test("并发生成去重，200K 触发后工具与结束回调竞争，只有一个拿到提示", async t => {
  const { generate, hook, state } = await fixture(t)
  await Promise.all([generate("a", 200000), generate("a", 200000), generate("b", 150)])
  assert.equal((await state()).count, 2)
  const output = await Promise.all([hook("PostToolUse"), hook("Stop"), hook("Stop")])
  const notices = output.filter(Boolean)
  assert.equal(notices.length, 1)
  const prompt = notices[0].reason ?? notices[0].hookSpecificOutput.additionalContext
  assert.match(prompt, /HANDOFF.md/)
  await generate("c", 100)
  assert.equal(await hook("PostToolUse"), undefined)
})

test("官网窗口大于目录中的可用窗口时，提前留出交接空间，保持官网计数", async t => {
  const { cwd, generate, store, hook, state } = await fixture(t)
  const path = join(cwd, "magpie-models.json")
  const model = { slug: "pirten/gpt-6.3-astra", context_window: 250000, auto_compact_token_limit: 250000 }
  await writeFile(path, JSON.stringify({ models: [{ ...model, slug: "other/gpt", context_window: 10000 }, model] }))
  await mkdir(store)
  const limits = {
    handoffPercent: 85, gpt: { calls: 140, assistantTurns: 130, inputTokens: 400000 },
    gemini: { calls: 140, assistantTurns: 140, inputTokens: 1000000 },
  }
  const now = Date.now()
  await writeFile(join(store, "session-limits.json"), JSON.stringify({ limits, updatedAt: now, attemptedAt: now }))
  await generate("early", 216807)
  assert.equal(await hook("PostToolUse"), undefined)
  await generate("due", 216808)
  const prompt = await hook("PostToolUse")
  assert.match(prompt.hookSpecificOutput.additionalContext, /准备交接/)
  assert.equal((await state()).calls, 2)
})

test("原聊天在工具执行期间同步新比例，下一次回调按已有用量交接", async t => {
  const { generate, hook, state, store } = await fixture(t, { single_chat: false, auto_continue: true })
  await mkdir(store, { recursive: true })
  const sync = async handoffPercent => {
    const now = Date.now()
    const limits = {
      handoffPercent,
      gpt: { calls: 140, assistantTurns: 130, inputTokens: 400_000 },
      gemini: { calls: 140, assistantTurns: 140, inputTokens: 1_000_000 },
    }
    await writeFile(join(store, "session-limits.json"), JSON.stringify({ limits, updatedAt: now, attemptedAt: now }))
  }
  await sync(85)
  await generate("first", 328_000)
  assert.equal(await hook("PostToolUse"), undefined)
  await sync(82)
  const notice = await hook("Stop")
  assert.equal(notice.decision, "block")
  assert.match(notice.reason, /HANDOFF.md/)
  assert.match(notice.reason, /独立临时任务/)
  assert.equal((await state()).notified, true)
  assert.equal(await hook("PostToolUse"), undefined)
})

test("第 64 次生成后仅在原聊天移交一次，迟到响应不影响临时任务", async t => {
  const { generate, report, hook, state, receipt, enterWorker } = await fixture(t)
  for (let n = 1; n <= 63; n++) await generate(String(n), 8500)
  assert.equal(await hook("Stop"), undefined)
  await generate("64", 12000)
  const request = await hook("PostToolUse")
  assert.equal(request.hookSpecificOutput.hookEventName, "PostToolUse")
  assert.match(request.hookSpecificOutput.additionalContext, /独立临时任务/)
  assert.doesNotMatch(request.hookSpecificOutput.additionalContext, /新聊天/)
  const markdown = document(request.hookSpecificOutput.additionalContext)
  await writeFile(report, markdown.replaceAll("\n", "\r\n") + "\r\n" + transferMarker)
  await generate("65", 12500)
  const completed = { last_assistant_message: "交接文件已保存。" }
  const responses = await Promise.all([hook("Stop", completed), hook("Stop", completed)])
  assert.equal(responses.filter(Boolean).length, 1)
  const original = await state()
  assert.match(responses.find(Boolean).reason, /原聊天续接/)
  assert.equal(JSON.parse(await readFile(receipt, "utf8")).notice, original.notice)
  await enterWorker("first-worker")
  assert.equal((await state()).resume.id, original.notice)
  assert.equal((await state()).count, 0)
  await generate("66", 200000, { session_id: "fixture-thread", thread_id: "fixture-thread" })
  assert.equal((await state("fixture-thread")).count, 65)
  await generate("67", 750)
  assert.equal((await state()).count, 1)
  assert.equal(await hook("Stop"), undefined)
  await generate("68", 200000)
  const second = await hook("Stop")
  assert.equal(second.decision, "block")
  assert.notEqual(document(second.reason), markdown)
})

test("Magpie 自动交接关闭时清除原状态，开启后重新计数，损坏设置不会开启交接", async t => {
  const { saveOptions, settings, hook, generate, store, state } = await fixture(t)
  await generate("initial", 200000)
  await saveOptions({ auto_handoff: false, auto_continue: true })
  assert.equal(await hook("Stop"), undefined)
  await generate("disabled", 200000)
  assert.deepEqual(await readdir(store), [])
  await writeFile(settings, "{")
  await generate("invalid", 200000)
  assert.equal(await hook("PostToolUse"), undefined)
  await saveOptions({ auto_handoff: true })
  await generate("first", 100)
  assert.equal((await state()).count, 1)
})

test("Magpie 开关优先于项目配置，交接前后均开启才在原聊天接续", async t => {
  for (const [before, after] of [[true, true], [true, false], [false, true], [false, false]]) {
    const { cwd, generate, report, hook, saveOptions, receipt } = await fixture(t, { auto_continue: before })
    await mkdir(join(cwd, ".codex"))
    await writeFile(join(cwd, ".codex", "pirten-handoff.json"), JSON.stringify({ auto_continue: !before }))
    await generate("first", 200000)
    const request = await hook("Stop")
    if (before) await writeFile(report, document(request.reason) + "\n" + transferMarker)
    await saveOptions({ auto_continue: after })
    const resume = await hook("Stop", { last_assistant_message: "已交接。" })
    if (before && after) {
      assert.match(resume.reason, /原聊天续接/)
    } else {
      assert.equal((before ? resume : request).continue, false)
      await assert.rejects(readFile(receipt), { code: "ENOENT" })
    }
  }
})

test("Magpie 关闭已准备的交接时停止自动续接", async t => {
  const { generate, report, hook, saveOptions } = await fixture(t)
  await saveOptions({ auto_continue: true })
  await generate("first", 200000)
  await writeFile(report, document((await hook("Stop")).reason))
  await hook("PreToolUse", { tool_name: "new_context" })
  await saveOptions({ auto_handoff: false })
  await generate("late", 250)
  const resume = await hook("SessionStart", { source: "compact" })
  assert.equal(resume.continue, false)
  assert.equal(resume.hookSpecificOutput, undefined)
})

test("收到交接指令后关闭总开关，拦截已安排的自动换窗并结束交接", async t => {
  const { generate, hook, saveOptions, store } = await fixture(t)
  await generate("first", 200000)
  assert.ok(await hook("Stop"))
  await saveOptions({ auto_handoff: false })
  await generate("last", 500)
  const denied = await hook("PreToolUse", { tool_name: "new_context" })
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny")
  assert.equal(await hook("Stop"), undefined)
  assert.deepEqual(await readdir(store), [])
})

test("未配置 Magpie 续接开关时沿用旧项目配置", async t => {
  const on = '\uFEFF{"auto_continue":true}'
  const off = '{"auto_continue":false}'
  for (const [start, finish, automatic] of [
    [on, on, true], [off, on, false], [on, off, false],
    ['{"auto_continue":"true"}', on, false], [on, "{", false], [on, on + " ".repeat(4096), false],
  ]) {
    const { cwd, generate, report, hook, receipt } = await fixture(t, null)
    const directory = join(cwd, ".codex")
    await mkdir(directory)
    const config = join(directory, "pirten-handoff.json")
    await writeFile(config, start)
    await generate("first", 200000)
    const request = await hook("Stop")
    if (request.reason) await writeFile(report, document(request.reason) + "\n" + transferMarker)
    await writeFile(config, finish)
    const result = await hook("Stop", { last_assistant_message: "已保存。" })
    if (automatic) {
      assert.match(result.reason, /原聊天续接/)
    } else {
      assert.equal((result ?? request).continue, false)
      await assert.rejects(readFile(receipt), { code: "ENOENT" })
    }
  }
})

test("同一任务连续两次临时任务交接后只在终点验收一次，重入和并发 Stop 不能重复触发", async t => {
  const { generate, hook, report, state, receipt, enterWorker } = await fixture(t)
  const turn = { turn_id: "one-long-task" }
  const answer = { ...turn, last_assistant_message: "实际测试结果", stop_hook_active: true }
  let latest
  for (const id of ["start", "middle"]) {
    await generate(id, 200000, turn)
    const request = await hook("Stop", answer)
    assert.equal(request.decision, "block")
    assert.match(request.reason, /自动指令.*写入 HANDOFF/)
    latest = document(request.reason)
    await writeFile(report, latest + "\n" + transferMarker)
    const start = await hook("Stop", answer)
    if (id === "start") assert.match(start.reason, /原聊天续接/)
    else assert.equal(start, undefined)
    const { notice } = await state()
    assert.equal(await hook("Stop", answer), undefined)
    await enterWorker("worker-" + id)
    assert.equal((await state()).resume.id, notice)
  }
  assert.equal(JSON.parse(await readFile(receipt, "utf8")).notice, (await state("fixture-thread")).notice)
  await generate("end", 2800, turn)
  const checks = await Promise.all([hook("Stop", answer), hook("Stop", answer)])
  const triggered = checks.filter(Boolean)
  assert.equal(triggered.length, 1)
  assert.equal(triggered[0].decision, "block")
  assert.match(triggered[0].reason, /自动指令.*执行一次最终验收/)
  assert.ok(triggered[0].reason.includes(latest.split("\n")[0]))
  await generate("review", 2400, turn)
  assert.equal(await hook("PostToolUse", turn), undefined)
  assert.equal(await hook("Stop", answer), undefined)
  assert.doesNotMatch(JSON.stringify(await state()), /one-long-task|实际测试结果/)
})

test("验收期间达到输入上限仍然交接，完成标记不会在同轮重复验收", async t => {
  const { generate, hook, report, enterWorker } = await fixture(t)
  const feedback = { turn_id: "work", last_assistant_message: "复核实现和检查结果。" }
  await generate("start", 200000, feedback)
  const first = await hook("Stop", feedback)
  await writeFile(report, document(first.reason) + "\n" + transferMarker)
  await hook("Stop", feedback)
  await enterWorker("review-worker")
  await generate("end", 199999, feedback)
  assert.match((await hook("Stop", feedback)).reason, /执行一次最终验收/)
  await generate("review", 200000, feedback)
  const save = await hook("Stop", feedback)
  assert.match(save.reason, /请写入 HANDOFF.md/)
  await writeFile(report, document(save.reason) + "\n" + completedMarker)
  await generate("saved", 201000, feedback)
  assert.equal(await hook("Stop", feedback), undefined)
})

test("交接点恰好完成时，校验五节文件后验收并结束", async t => {
  const { generate, hook, report } = await fixture(t)
  const turn = { turn_id: "completion", last_assistant_message: "改动已完成。" }
  await generate("reached", 200000, turn)
  const request = await hook("PostToolUse", turn)
  const text = document(request.hookSpecificOutput.additionalContext)
  assert.equal(await hook("Stop", turn), undefined)
  await generate("report", 200010, turn)
  await writeFile(report, text.replace(/已核对 .+$/, completedMarker))
  assert.match((await hook("Stop", turn)).reason, /格式有误/)
  assert.equal(await hook("Stop", turn), undefined)
  await writeFile(report, text)
  assert.equal(await hook("Stop", turn), undefined)
  await writeFile(report, text + "\n\n" + completedMarker + "\n")
  const denied = await hook("PreToolUse", { ...turn, tool_name: "new_context" })
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny")
  assert.match((await hook("Stop", turn)).reason, /最终验收/)
  assert.equal(await hook("Stop", turn), undefined)
})

test("空泛交接和等待决定时的继续标记只提示补写一次，修正后才能接手", async t => {
  for (const [invalid, reason] of [
    [record => record.replaceAll(/已核对 .+/g, "稍后处理"), /占位/],
    [record => record.replace("已核对 " + fields.changes, "### 累计成果"), /标题/],
    [record => record.replace("已核对 " + fields.nextSteps, "### 第一步\n1. 继续。"), /第一步/],
    [record => record.replace("已核对 " + fields.nextSteps, "等待用户决定发布方式。"), /用户决定/],
  ]) {
    const { generate, hook, report, receipt } = await fixture(t)
    const answer = { last_assistant_message: "已写入记录。" }
    await generate("start", 210000)
    const record = document((await hook("Stop", answer)).reason) + "\n" + transferMarker
    await writeFile(report, invalid(record))
    await generate("saved", 211000)
    const retry = await hook("Stop", answer)
    assert.equal(retry.decision, "block")
    assert.match(retry.reason, reason)
    assert.equal(await hook("Stop", answer), undefined)
    await generate("retry", 212000)
    assert.equal((await hook("Stop", answer)).continue, false)
    await assert.rejects(readFile(receipt), { code: "ENOENT" })
    await writeFile(report, record)
    assert.match((await hook("Stop", answer)).reason, /原聊天续接/)
  }
})

test("五次交接继承十项编号，漏项要求补写，更正与取消也保留编号", async t => {
  const { generate, hook, report, enterWorker, state } = await fixture(t)
  const ids = Array.from({ length: 10 }, (_, i) => i + 1)
  const requirements = ids.map(i => "[R" + i + "] 需求 " + i)
  const answer = { last_assistant_message: "阶段进展已保存。" }
  for (let i = 0; i < 5; i++) {
    await generate("request-" + i, 210000)
    const save = await hook("Stop", answer)
    assert.match(save.reason, /固定编号.*取消/)
    assert.match(save.reason, /累计成果.*本轮新增.*分支/)
    assert.match(save.reason, /真实验证.*模拟验证.*尚未验证/)
    if (i === 1) {
      requirements[1] = "[R2] 改为动态比例"
      requirements[3] = "[R4] 改由用户安装"
      requirements[5] = "[R6] 已取消，本轮起停止发布"
    }
    const markdown = document(save.reason).replace("已核对 " + fields.goal, requirements.join("\n")) +
      "\n阶段 " + i + "\n" + transferMarker
    if (i > 0) {
      await generate("lost-" + i, 211000)
      await writeFile(report, markdown.replace(requirements[5], ""))
      const fix = await hook("Stop", answer)
      assert.match(fix.reason, /缺少 \[R6\]/)
      assert.notEqual((await state()).transferred, true)
    }
    await generate("saved-" + i, 212000)
    await writeFile(report, markdown)
    await hook("Stop", answer)
    await enterWorker("worker-" + i)
    assert.deepEqual((await state()).resume.requirements, ids)
    assert.doesNotMatch(JSON.stringify(await state()), /动态比例|用户安装|停止发布/)
  }
})

test("排查交接保留完整清单，最终验收要求逐项交付并先给出决策依据", async t => {
  const { generate, hook, report, receipt, state } = await fixture(t)
  const turn = { turn_id: "investigation" }
  const findings = ["默认开启封装", "阈值跨会话共享", "任务重复归档", "增量上下文丢失", "流式响应延迟"]
  await generate("investigated", 200000, turn)
  const save = await hook("Stop", { ...turn, last_assistant_message: findings.join("、") })
  assert.match(save.reason, /原始请求.*补充要求/)
  assert.match(save.reason, /逐项.*发现.*依据/)
  assert.match(save.reason, /仅.*下一步.*1 至 3 项/)
  assert.match(save.reason, /先交付已有成果.*具体问题/)

  const list = findings.map(item => "- " + item).join("\n")
  const markdown = document(save.reason).replace("已核对 " + fields.checks, list)
  await writeFile(report, markdown + "\n" + completedMarker)
  await generate("saved", 201000, turn)
  const review = await hook("Stop", { ...turn, last_assistant_message: "排查完成，发现五项问题。" })
  assert.equal(review.decision, "block")
  assert.match(review.reason, /只读最后一条回复/)
  assert.match(review.reason, /排查.*逐项.*影响.*依据.*修复建议/)
  assert.match(review.reason, /清单.*数量一致/)
  assert.match(review.reason, /先交付已有成果.*具体问题/)
  assert.match(review.reason, /自动验证.*用户验收/)
  assert.doesNotMatch(review.reason, /需要用户决定，直接说明状态/)
  assert.equal(await hook("Stop", { ...turn, last_assistant_message: list }), undefined)
  await assert.rejects(readFile(receipt), { code: "ENOENT" })
  assert.doesNotMatch(JSON.stringify(await state()), /任务重复归档/)
})

test("第 64 次生成时完成验收，新任务沿用窗口计数，只能领取一次新交接", async t => {
  const { generate, hook, report, state, enterWorker } = await fixture(t)
  const first = { turn_id: "first", last_assistant_message: "第一项已完成。" }
  const second = { turn_id: "second", last_assistant_message: "继续第二项。" }
  for (let i = 1; i <= 64; i++) await generate(String(i), 9000, first)
  const previous = document((await hook("Stop", first)).reason)
  await writeFile(report, previous + "\n" + completedMarker)
  assert.match((await hook("Stop", first)).reason, /最终验收/)
  await generate("review", 10000, first)
  assert.equal(await hook("Stop", first), undefined)

  // Neither a retry with a new request ID nor a failed sample starts a new task.
  await generate("review", 200000, { ...second, request_id: "retry" })
  await generate("next", 200000, { ...second, status: "failed" })
  assert.equal(await hook("PostToolUse", second), undefined)
  assert.equal((await state()).count, 65)

  await generate("next", 12000, second)
  assert.equal(await hook("Stop", first), undefined)
  const results = await Promise.all([hook("PostToolUse", second), hook("Stop", second)])
  const notices = results.filter(Boolean)
  assert.equal(notices.length, 1)
  const prompt = notices[0].reason ?? notices[0].hookSpecificOutput.additionalContext
  assert.match(prompt, /本窗口已观测 66 次调用，估计 66 轮助手回复，最近输入 12000 tokens/)
  const current = document(prompt)
  assert.notEqual(current, previous)
  await writeFile(report, current + "\n" + transferMarker)
  assert.match((await hook("Stop", second)).reason, /原聊天续接/)
  await enterWorker("next-worker")
  assert.equal((await state()).count, 0)
  await generate("resumed", 4000, second)
  assert.match((await hook("Stop", second)).reason, /最终验收/)
  assert.equal(await hook("Stop", second), undefined)
})

test("仅因输入量触发的交接验收后，新任务按最新输入重新判断阈值", async t => {
  const { generate, hook, report, state } = await fixture(t)
  const first = { turn_id: "large", last_assistant_message: "已完成。" }
  const second = { turn_id: "small", last_assistant_message: "下一项已完成。" }
  await generate("large", 200000, first)
  const previous = document((await hook("Stop", first)).reason)
  await writeFile(report, previous + "\n" + completedMarker)
  assert.match((await hook("Stop", first)).reason, /最终验收/)
  await generate("small", 199999, second)
  assert.equal(await hook("Stop", second), undefined)
  const current = await state()
  assert.equal(current.reached, false)
  assert.equal(current.notice, undefined)
  assert.equal(current.reviewTurn, undefined)
  await generate("large", 200000, first)
  assert.equal((await state()).count, 2)
  await generate("full", 200000, second)
  const next = await hook("Stop", second)
  assert.notEqual(document(next.reason), previous)
  assert.equal(await hook("PostToolUse", second), undefined)
})

test("交接前的普通回复、临时任务的空回复、待确认问题和过期交接均不触发验收", async t => {
  const { generate, hook, report, enterWorker } = await fixture(t)
  const initial = { turn_id: "initial", last_assistant_message: "当前修改已完成。" }
  await generate("normal", 100, initial)
  assert.equal(await hook("Stop", initial), undefined)
  await generate("full", 200000, initial)
  const request = await hook("Stop", initial)
  const content = document(request.reason) + "\n" + transferMarker
  await writeFile(report, content)
  await hook("Stop", initial)
  await enterWorker("question-worker")
  const next = { turn_id: "next", last_assistant_message: "实现已完成。" }
  await generate("resumed", 720, next)
  assert.equal(await hook("Stop", initial), undefined)
  assert.equal(await hook("Stop", { ...next, last_assistant_message: null }), undefined)
  assert.equal(await hook("Stop", { ...next, last_assistant_message: "请确认要采用哪个版本？" }), undefined)
  await writeFile(report, content + "\n另一项任务")
  assert.equal(await hook("Stop", next), undefined)
  await writeFile(report, content)
  const reply = { turn_id: "answer", last_assistant_message: "按确认的版本完成修复，测试通过。" }
  await generate("follow-up", 960, reply)
  assert.equal(await hook("Stop", next), undefined)
  assert.match((await hook("Stop", reply)).reason, /执行一次最终验收/)
  assert.equal(await hook("Stop", reply), undefined)
})

test("意外换窗缺少已核对的报告时暂停，保留原计数", async t => {
  const { generate, hook, state } = await fixture(t)
  await generate("pending", 2000)
  const result = await hook("SessionStart", { source: "compact" })
  assert.equal(result.continue, false)
  assert.equal(result.hookSpecificOutput, undefined)
  assert.equal((await state()).count, 1)
})

test("等待用户决定时保留原聊天，回复确认后才能接手", async t => {
  const { hook, generate, report, receipt } = await fixture(t)
  await generate("sample", 200000)
  const { reason } = await hook("Stop")
  await writeFile(report, document(reason) + "\n" + transferMarker)
  assert.equal(await hook("Stop", { last_assistant_message: "是否继续？" }), undefined)
  await assert.rejects(readFile(receipt), { code: "ENOENT" })
  assert.match((await hook("Stop", { last_assistant_message: "已保存。" })).reason, /原聊天续接/)
})

test("默认暂停后开启自动继续，下一轮可在原聊天重新交接", async t => {
  const { hook, generate, report, saveOptions, receipt, state } = await fixture(t, null)
  await generate("sample", 200000)
  const paused = await hook("Stop")
  assert.equal(paused.continue, false)
  assert.match(paused.stopReason, /交接后自动继续/)
  await assert.rejects(readFile(receipt), { code: "ENOENT" })
  await saveOptions({ auto_continue: true, single_chat: false })
  const next = { turn_id: "retry", last_assistant_message: "已保存。" }
  await generate("retry", 200000, next)
  const request = await hook("Stop", next)
  await writeFile(report, document(request.reason) + "\n" + transferMarker)
  assert.match((await hook("Stop", next)).reason, /原聊天续接/)
  assert.equal((await state()).count, 2)
})

test("缺失、跨项目、过期、缺节或过大的交接文件均不能续接，换窗始终被拦截", async t => {
  const { cwd, generate, report, hook, receipt } = await fixture(t)
  await generate("first", 200000)
  const elsewhere = join(cwd, "second")
  await mkdir(elsewhere)
  assert.equal(await hook("Stop", { cwd: elsewhere }), undefined)
  const { reason, decision } = await hook("Stop")
  assert.equal(decision, "block")
  const markdown = document(reason)
  const stop = () => hook("Stop", { last_assistant_message: "交接文件已保存。" })
  assert.equal(await stop(), undefined)
  for (const invalid of [markdown.replace(/^.+/, "# Earlier"), markdown.split("## ").slice(0, 4).join("## "),
    markdown.replace(/已核对 .+$/, ""), markdown + "x".repeat(65536)]) {
    await writeFile(report, invalid + "\n" + transferMarker)
    assert.equal(await stop(), undefined)
    await assert.rejects(readFile(receipt), { code: "ENOENT" })
  }
  await writeFile(report, markdown + "\n" + transferMarker)
  const denied = await hook("PreToolUse", { tool_name: "new_context" })
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny")
  assert.equal((await hook("SessionStart", { source: "compact" })).continue, false)
  await assert.rejects(readFile(receipt), { code: "ENOENT" })
})

test("旧版新聊天提示只用于识别完整历史消息，当前指令始终使用临时任务", () => {
  const message = handoffMessage({ notice: "0123abcd-456", calls: 76, assistantTurns: 60, inputTokens: 500 })
  assert.doesNotMatch(message, /新聊天/)
  for (const ending of ["自动读取交接记录继续。", "在新聊天等候下一条反馈。"]) {
    const previous = [
      ...message.split("\n").slice(0, -2),
      "交接钩子将在本轮结束时创建独立新聊天，" + ending,
      "请勿调用 new_context 或请求上游压缩。无法写文件时请说明进度，提示用户新建聊天后发送「阅读 HANDOFF.md 继续执行」。",
    ].join("\n")
    assert.ok(isDesktopMessage(previous))
    assert.ok(!isDesktopMessage(previous + " extra"))
  }
})

test("第 76 个请求触发，重试没有多计回复，交接文案可被网关精确识别", async t => {
  const { generate, hook, state } = await fixture(t)
  for (let i = 1; i <= 13; i++) {
    await generate(null, 0, { status: "failed", request_id: "failed-" + i })
  }
  for (let i = 1; i <= 62; i++) await generate(String(i), 400)
  assert.equal(await hook("Stop"), undefined)
  await generate("63", 450)
  const result = await hook("Stop")
  assert.equal(result.decision, "block")
  assert.match(result.reason, /76 次调用，估计 63 轮助手回复/)
  assert.ok(isDesktopMessage(result.reason))
  assert.ok(!isDesktopMessage(result.reason + " extra"))
  assert.equal(await hook("PostToolUse"), undefined)
  assert.doesNotMatch(JSON.stringify(await state()), /failed-13/)
})

test("一次有输出的中断加上 63 次生成，工具结束时只交接一次", async t => {
  const { generate, hook, state } = await fixture(t)
  await generate("partial", 0, { status: "cancelled", request_id: "interrupted", token_usage: { output_tokens: 1 } })
  for (let i = 1; i <= 62; i++) await generate(String(i), 500)
  assert.equal(await hook("PostToolUse"), undefined)
  await generate("63", 500)
  const responses = await Promise.all([hook("PostToolUse"), hook("Stop")])
  assert.equal(responses.filter(Boolean).length, 1)
  assert.equal((await state()).assistantTurns, 64)
})

test("桌面钩子 Gemini 在 799999 不交接，达到 800000 输入时交接", async t => {
  const { generate, hook } = await fixture(t)
  const options = { model: "pirten/gemini-4-neon-high@secondary" }
  await generate("a", 799999, options)
  assert.equal(await hook("Stop", options), undefined)
  await generate("b", 800000, options)
  assert.equal((await hook("Stop", options)).decision, "block")
})

test("自动继续关闭时网关只暂停到达阈值的本轮，本地答复不计入请求次数", async t => {
  const { generate, hook, store, state, saveOptions } = await fixture(t, { auto_continue: false })
  const respond = desktopRelay(() => false, { directory: store, create: () => assert.fail() })
  const model = "pirten/gpt-6.3-astra"
  const meta = { model, thread_id: "fixture-thread", session_id: "fixture-thread", turn_id: "fixture-turn", request_kind: "turn" }
  const data = { model, stream: true, input: [] }
  assert.equal(await respond(data, meta), undefined)
  await generate("threshold", 200000)
  // A tool callback may race the next gateway request.
  const response = await respond(data, meta)
  const events = (await response.text()).split("\n").filter(line => line.startsWith("data: "))
  const { id, output } = JSON.parse(events.at(-1).slice(6)).response
  assert.match(output.at(-1).content[0].text, /已暂停/)
  assert.equal((await hook("PostToolUse")).continue, false)
  await generate(id, 0)
  assert.equal((await state()).count, 1)
  await saveOptions({ auto_continue: true })
  assert.match(await (await respond(data, meta)).text(), /已暂停/)
  assert.equal(await respond(data, { ...meta, turn_id: "next" }), undefined)
  assert.equal(await respond(data, { ...meta, thread_id: "other", session_id: "other" }), undefined)
  await generate("next", 200000, { turn_id: "next" })
  assert.equal((await state()).count, 2)
  assert.match((await hook("Stop", { turn_id: "next" })).reason, /准备交接/)
})

test("旧版独立聊天的原会话仅在新一轮首次成功生成时恢复计数", async t => {
  const { cwd, store, generate, state, hook } = await fixture(t, { auto_continue: false, single_chat: false })
  await generate("old", 200000, { request_id: "request" })
  await hook("Stop")
  const file = stateFile(store, hash("fixture-thread"), cwd)
  const old = { ...await state(), count: 113, calls: 113, assistantTurns: 113, transferred: true }
  delete old.failed
  delete old.inputFamily
  await writeFile(file, JSON.stringify(old))
  await generate("late", 100)
  await generate("failed", 100, { turn_id: "new", request_id: "retry", status: "failed" })
  await generate("old", 100, { turn_id: "new", request_id: "request" })
  assert.deepEqual(await state(), old)
  await generate("first", 100, { turn_id: "new" })
  const first = await state()
  assert.equal(first.count, 114)
  assert.equal(first.transferred, undefined)
  assert.equal(first.notified, undefined)
  assert.equal(first.workTurn, hash("new"))
  assert.equal(first.reached, true)
  assert.deepEqual(first.recent[0], old.recent[0])
  assert.equal((await hook("Stop", { turn_id: "new" })).continue, false)
  await generate("second", 200, { turn_id: "second" })
  assert.equal((await state()).count, 115)
  assert.equal((await state()).calls, 115)
})

test("临时任务、原聊天续接收据和已校验交接均不能被旧版迁移重新打开", async t => {
  const { cwd, store, generate, state, receipt } = await fixture(t)
  await generate("old", 500)
  const file = stateFile(store, hash("fixture-thread"), cwd)
  const old = { ...await state(), transferred: true, notified: true }
  for (const extra of [{ worker: true }, { singleChat: true }, { digest: "verified" }, {}]) {
    const original = { ...old, ...extra }
    if (!Object.keys(extra).length) await writeFile(receipt, "{}")
    await writeFile(file, JSON.stringify(original))
    await generate("next", 700, { turn_id: "later" })
    assert.deepEqual(await state(), original)
  }
})

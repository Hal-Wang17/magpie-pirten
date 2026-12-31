import assert from "node:assert/strict"
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { handleHook } from "../plugins/pirten-handoff/desktop.mjs"
import { completedMarker } from "../plugins/pirten-handoff/messages.mjs"
import { fields, RESUME } from "../plugins/pirten-handoff/rules.mjs"

async function fixture(t) {
  const cwd = await mkdtemp(join(import.meta.dirname, ".pirten-desktop-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const store = join(cwd, "state")
  const report = join(cwd, "HANDOFF.md")
  const base = { model: "pirten/gpt-6.3-astra", session_id: "fixture-thread", cwd }
  const settings = join(cwd, "settings.json")
  const saveOptions = pirten => writeFile(settings, JSON.stringify({ pluginOptions: { pirten } }))
  const hook = (hook_event_name, extra) => handleHook({ ...base, hook_event_name, ...extra }, store, settings)
  const generate = (response_id, input_tokens, extra) => hook("PostModelRequest", {
    thread_id: base.session_id, kind: "sampling", status: "completed", response_id,
    token_usage: { input_tokens }, ...extra,
  })
  const state = async () => {
    const files = await readdir(store)
    assert.equal(files.length, 1)
    return JSON.parse(await readFile(join(store, files[0]), "utf8"))
  }
  return { cwd, report, store, hook, generate, state, settings, saveOptions }
}

function document(prompt) {
  const title = prompt.split("\n").find(line => line.startsWith("# HANDOFF"))
  assert.ok(title)
  return [title, ...Object.values(fields).map(name => "## " + name + "\n\n已核对 " + name)].join("\n\n")
}

test("桌面钩子忽略其他模型、子线程和无关事件，不持久化工具内容或原始标识符", async t => {
  const { cwd, generate, hook, state } = await fixture(t)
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

test("桌面第 80 次生成换窗后默认等下一条用户消息并保留续接提示，晚到的响应不能重复累加", async t => {
  const { generate, report, hook, state } = await fixture(t)
  for (let n = 1; n <= 79; n++) await generate(String(n), 8500)
  assert.equal(await hook("Stop"), undefined)
  await generate("80", 12000)
  const request = await hook("PostToolUse")
  assert.equal(request.hookSpecificOutput.hookEventName, "PostToolUse")
  assert.match(request.hookSpecificOutput.additionalContext, /等候下一条反馈/)
  const markdown = document(request.hookSpecificOutput.additionalContext)
  await writeFile(report, markdown.replaceAll("\n", "\r\n"))
  await generate("81", 12500)
  assert.equal(await hook("PreToolUse", { tool_name: "new_context" }), undefined)
  await generate("82", 13000)
  const resume = await hook("SessionStart", { source: "compact" })
  assert.equal(resume.continue, false)
  assert.match(resume.stopReason, /原聊天/)
  assert.equal((await state()).count, 0)
  assert.equal(resume.hookSpecificOutput.hookEventName, "SessionStart")
  assert.ok(resume.hookSpecificOutput.additionalContext.startsWith(RESUME))
  assert.ok(resume.hookSpecificOutput.additionalContext.includes(markdown.split("\n")[0]))
  assert.equal(await hook("SessionStart", { source: "compact" }), undefined)
  await generate("82", 200000)
  await generate("83", 750)
  assert.equal((await state()).count, 1)
  assert.equal(await hook("Stop"), undefined)
  await generate("84", 200000)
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

test("Magpie 续接开关优先于项目配置，切换前后均开启才自动继续", async t => {
  const { cwd, generate, report, hook, saveOptions } = await fixture(t)
  await mkdir(join(cwd, ".codex"))
  let index = 0
  for (const [before, after] of [[true, true], [true, false], [false, true], [false, false]]) {
    await writeFile(join(cwd, ".codex", "pirten-handoff.json"), JSON.stringify({ auto_continue: !before }))
    await saveOptions({ auto_continue: before })
    await generate(String(++index), 200000)
    const { reason } = await hook("Stop")
    await writeFile(report, document(reason))
    await hook("PreToolUse", { tool_name: "new_context" })
    await saveOptions({ auto_continue: after })
    const resume = await hook("SessionStart", { source: "compact" })
    assert.equal(resume.continue, before && after ? undefined : false)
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
  const { cwd, generate, report, hook } = await fixture(t)
  const directory = join(cwd, ".codex")
  await mkdir(directory)
  const config = join(directory, "pirten-handoff.json")
  const on = '\uFEFF{"auto_continue":true}'
  const off = '{"auto_continue":false}'
  let index = 0
  for (const [start, finish, automatic] of [
    [on, on, true], [off, on, false], [on, off, false],
    ['{"auto_continue":"true"}', on, false], [on, "{", false], [on, on + " ".repeat(4096), false],
  ]) {
    await writeFile(config, start)
    await generate(String(++index), 200000)
    const { reason } = await hook("Stop")
    await writeFile(report, document(reason))
    await hook("PreToolUse", { tool_name: "new_context" })
    await writeFile(config, finish)
    const result = await hook("SessionStart", { source: "compact" })
    assert.ok(result.hookSpecificOutput.additionalContext.startsWith(RESUME))
    assert.equal(result.continue, automatic ? undefined : false)
  }
})

test("同一任务连续两次换窗后只在终点验收一次，重入和并发 Stop 不能重复触发", async t => {
  const { cwd, generate, hook, report, state } = await fixture(t)
  await mkdir(join(cwd, ".codex"))
  await writeFile(join(cwd, ".codex", "pirten-handoff.json"), JSON.stringify({ auto_continue: true }))
  const turn = { turn_id: "one-long-task" }
  const answer = { ...turn, last_assistant_message: "实际测试结果", stop_hook_active: true }
  let latest
  for (const id of ["start", "middle"]) {
    await generate(id, 200000, turn)
    const request = await hook("Stop", answer)
    assert.equal(request.decision, "block")
    assert.match(request.reason, /自动指令.*写入 HANDOFF/)
    latest = document(request.reason)
    await writeFile(report, latest)
    assert.equal(await hook("PreToolUse", { ...turn, tool_name: "new_context" }), undefined)
    const start = await hook("SessionStart", { source: "compact" })
    assert.equal(start.continue, undefined)
    assert.match(start.hookSpecificOutput.additionalContext, /阅读 HANDOFF.md 继续执行。.*自动指令/)
    assert.equal(await hook("Stop", answer), undefined)
  }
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
  const { generate, hook, report } = await fixture(t)
  const feedback = { turn_id: "work", last_assistant_message: "复核实现和检查结果。" }
  await generate("start", 200000, feedback)
  const first = await hook("Stop", feedback)
  await writeFile(report, document(first.reason))
  await hook("PreToolUse", { tool_name: "new_context" })
  await hook("SessionStart", { source: "compact" })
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
  await writeFile(report, text.replace(/已核对 .+$/, completedMarker))
  assert.equal(await hook("Stop", turn), undefined)
  await writeFile(report, text)
  assert.equal(await hook("Stop", turn), undefined)
  await writeFile(report, text + "\n\n" + completedMarker + "\n")
  const denied = await hook("PreToolUse", { ...turn, tool_name: "new_context" })
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny")
  assert.match((await hook("Stop", turn)).reason, /最终验收/)
  assert.equal(await hook("Stop", turn), undefined)
})

test("第 80 次生成时完成验收，新任务沿用窗口计数，只能领取一次新交接", async t => {
  const { generate, hook, report, state } = await fixture(t)
  const first = { turn_id: "first", last_assistant_message: "第一项已完成。" }
  const second = { turn_id: "second", last_assistant_message: "继续第二项。" }
  for (let i = 1; i <= 80; i++) await generate(String(i), 9000, first)
  const previous = document((await hook("Stop", first)).reason)
  await writeFile(report, previous + "\n" + completedMarker)
  assert.match((await hook("Stop", first)).reason, /最终验收/)
  await generate("review", 10000, first)
  assert.equal(await hook("Stop", first), undefined)

  // Neither a retry with a new request ID nor a failed sample starts a new task.
  await generate("review", 200000, { ...second, request_id: "retry" })
  await generate("next", 200000, { ...second, status: "failed" })
  assert.equal(await hook("PostToolUse", second), undefined)
  assert.equal((await state()).count, 81)

  await generate("next", 12000, second)
  assert.equal(await hook("Stop", first), undefined)
  const results = await Promise.all([hook("PostToolUse", second), hook("Stop", second)])
  const notices = results.filter(Boolean)
  assert.equal(notices.length, 1)
  const prompt = notices[0].reason ?? notices[0].hookSpecificOutput.additionalContext
  assert.match(prompt, /本窗口已成功生成 82 次，最近输入 12000 tokens/)
  const current = document(prompt)
  assert.notEqual(current, previous)
  const check = () => hook("PreToolUse", { ...second, tool_name: "new_context" })
  assert.equal((await check()).hookSpecificOutput.permissionDecision, "deny")
  await writeFile(report, current)
  assert.equal(await check(), undefined)
  const start = await hook("SessionStart", { source: "compact" })
  assert.ok(start.hookSpecificOutput.additionalContext.includes(current.split("\n")[0]))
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

test("换窗前的普通回复、换窗后的空回复、待确认问题和过期交接均不触发验收", async t => {
  const { generate, hook, report } = await fixture(t)
  const initial = { turn_id: "initial", last_assistant_message: "当前修改已完成。" }
  await generate("normal", 100, initial)
  assert.equal(await hook("Stop", initial), undefined)
  await generate("full", 200000, initial)
  const request = await hook("Stop", initial)
  const content = document(request.reason)
  await writeFile(report, content)
  await hook("PreToolUse", { tool_name: "new_context" })
  assert.equal((await hook("SessionStart", { source: "compact" })).continue, false)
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

test("缺失、跨项目、过期、缺节、过大和换窗时被篡改的交接文件均不能续接", async t => {
  const { cwd, generate, report, hook } = await fixture(t)
  await generate("first", 200000)
  const elsewhere = join(cwd, "second")
  await mkdir(elsewhere)
  assert.equal(await hook("Stop", { cwd: elsewhere }), undefined)
  const { reason, decision } = await hook("Stop")
  assert.equal(decision, "block")
  const markdown = document(reason)
  const check = () => hook("PreToolUse", { tool_name: "new_context" })
  assert.equal((await check()).hookSpecificOutput.permissionDecision, "deny")
  for (const invalid of [markdown.replace(/^.+/, "# Earlier"), markdown.split("## ").slice(0, 4).join("## "),
    markdown.replace(/已核对 .+$/, ""), markdown + "x".repeat(65536)]) {
    await writeFile(report, invalid)
    assert.equal((await check()).hookSpecificOutput.permissionDecision, "deny")
  }
  await writeFile(report, markdown)
  assert.equal(await check(), undefined)
  await writeFile(report, markdown + "\nChanged")
  const start = await hook("SessionStart", { source: "compact" })
  assert.equal(start.continue, false)
  assert.equal(start.hookSpecificOutput, undefined)
})

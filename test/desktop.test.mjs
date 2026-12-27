import assert from "node:assert/strict"
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { handleHook } from "../plugins/pirten-handoff/desktop.mjs"
import { fields, RESUME } from "../plugins/pirten-handoff/rules.mjs"

async function fixture(t) {
  const cwd = await mkdtemp(join(import.meta.dirname, ".pirten-desktop-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const store = join(cwd, "state")
  const report = join(cwd, "HANDOFF.md")
  const base = { model: "pirten/gpt-6.3-astra", session_id: "fixture-thread", cwd }
  const hook = (hook_event_name, extra) => handleHook({ ...base, hook_event_name, ...extra }, store)
  const generate = (response_id, input_tokens, extra) => hook("PostModelRequest", {
    thread_id: base.session_id, kind: "sampling", status: "completed", response_id,
    token_usage: { input_tokens }, ...extra,
  })
  const state = async () => {
    const files = await readdir(store)
    assert.equal(files.length, 1)
    return JSON.parse(await readFile(join(store, files[0]), "utf8"))
  }
  return { cwd, report, store, hook, generate, state }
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

test("只有当前项目在交接前后均明确启用时才自动发起新窗口请求", async t => {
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

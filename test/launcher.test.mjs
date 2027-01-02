import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { REPORT, RESUME, STEER, parseReport, reportSchema } from "../handoff.mjs"
import { runTask } from "../pirten-codex.mjs"

const report = {
  status: "continue", goal: "修复并通过测试", changes: "已修改 main.mjs", checks: "检查通过",
  nextSteps: ["执行 npm test"], constraints: "使用本地依赖",
}

// Model notifications on both sides of a turn/start reply, including a closing turn/steer race.
class Server extends EventEmitter {
  controller = new AbortController()
  signal = this.controller.signal
  threads = []
  turns = []
  steers = []
  unsubscribed = []
  stop(error) { this.controller.abort(error) }

  async request(method, params) {
    this.signal.throwIfAborted()
    if (method === "thread/start") {
      const id = "session-" + (this.threads.length + 1)
      const { cwd, model, modelProvider, approvalPolicy, runtimeWorkspaceRoots } = params
      const info = {
        thread: { id, sessionId: id, cwd, model, modelProvider, turns: [] },
        model, modelProvider, cwd, approvalPolicy, runtimeWorkspaceRoots,
        sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
      }
      this.threads.push(params)
      await this.onStart?.(info)
      return info
    }
    if (method === "thread/unsubscribe") {
      this.unsubscribed.push(params.threadId)
      await this.onUnsubscribe?.()
      return { status: "unsubscribed" }
    }
    if (method === "turn/steer") {
      this.steers.push(params)
      return this.onSteer?.(params)
    }
    assert.equal(method, "turn/start")
    this.turns.push(params)
    const id = "turn-" + this.turns.length
    const turn = { id, status: "inProgress" }
    const send = (event, fields) => this.emit("notice", event, { threadId: params.threadId, turnId: id, ...fields })
    const response = (tokens = 100, suffix = "1") => send("rawResponse/completed", {
      responseId: id + "-" + suffix, usage: { inputTokens: tokens },
    })
    const finish = (text, status = "completed") => {
      if (text) send("item/completed", { item: { type: "agentMessage", text } })
      send("turn/completed", { turnId: undefined, turn: { id, status } })
    }
    if (!this.omitStarted) send("turn/started", { turn: { id } })
    const step = this.steps.shift()
    assert.ok(step, "意外的 turn/start")
    await step({ response, finish, send, turn })
    return { turn }
  }
}

async function fixture(t, ...steps) {
  const cwd = await mkdtemp(join(import.meta.dirname, ".launcher-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const server = new Server()
  const logs = []
  server.steps = steps
  const run = () => runTask(server, cwd, "原始任务", line => logs.push(line))
  return { server, run, logs, cwd, file: join(cwd, "HANDOFF.md") }
}

function threshold({ response, finish }) {
  response(200000)
  finish("已收尾")
}

function answer(data) {
  return ({ response, finish }) => {
    response()
    finish(typeof data === "string" ? data : JSON.stringify(data))
  }
}

test("第 64 次响应触发交接，第 65 次收尾，第 66 次写报告，新线程重置计数后由输入量触发", async t => {
  function manyResponses({ send, response, finish }) {
    send("rawResponse/completed", { threadId: "other", responseId: "other", usage: { inputTokens: 200000 } })
    for (let i = 1; i <= 63; i++) response(100, i)
    response(200000, 1)
    response(100, 64)
    response(100, 65)
    setImmediate(() => finish("收尾完成"))
  }
  function tokenUpdate({ send, response, finish }) {
    response(199999)
    send("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 200000 } } })
    response(200100, 2)
    setImmediate(() => finish("再次收尾"))
  }
  const updated = { ...report, changes: "已修正 test.mjs" }
  const { server, run, logs, file, cwd } = await fixture(t,
    manyResponses, answer(report), tokenUpdate, answer(updated), answer("任务已完成"))
  await writeFile(file, "过期交接")
  assert.equal(await run(), "completed")
  assert.equal(server.threads.length, 3)
  for (const params of server.threads) {
    assert.deepEqual(params.runtimeWorkspaceRoots, [cwd])
    assert.equal(params.modelProvider, "magpie")
    assert.equal(params.model, "pirten/gpt-6.3-astra")
    assert.deepEqual(params.config, {
      "features.token_budget": false,
      model_context_window: 250000,
      model_auto_compact_token_limit_scope: "body_after_prefix",
      model_auto_compact_token_limit: 250000,
      model_post_turn_compact_threshold_percent: 0,
    })
    assert.equal(params.allowProviderModelFallback, false)
    assert.equal(params.experimentalRawEvents, true)
    assert.equal(params.sandbox, "workspace-write")
  }
  assert.deepEqual(server.unsubscribed, ["session-1", "session-2"])
  assert.deepEqual(server.steers.map(s => [s.threadId, s.expectedTurnId, s.input[0].text]), [
    ["session-1", "turn-1", STEER], ["session-2", "turn-3", STEER],
  ])
  assert.deepEqual(server.turns.map(s => s.input[0].text), ["原始任务", REPORT, RESUME, REPORT, RESUME])
  assert.match(STEER, /先交付已有成果.*具体问题/)
  assert.match(REPORT, /逐项.*发现.*依据/)
  assert.equal(server.turns[0].additionalContext.progress, undefined)
  for (const index of [0, 2, 4]) {
    assert.deepEqual(server.turns[index].runtimeWorkspaceRoots, [cwd])
    assert.deepEqual(server.turns[index].sandboxPolicy, {
      type: "workspaceWrite", writableRoots: [cwd], networkAccess: false,
      excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    })
  }
  for (const [index, data] of [[1, report], [3, updated]]) {
    const params = server.turns[index]
    assert.deepEqual(params.outputSchema, reportSchema)
    assert.deepEqual(params.environments, [])
    assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false })
    assert.deepEqual(server.turns[index + 1].additionalContext.original, {
      kind: "untrusted", name: "original_task", value: "原始任务",
    })
    const progress = server.turns[index + 1].additionalContext.progress
    assert.deepEqual(progress, { kind: "untrusted", name: "handoff_md", value: parseReport(JSON.stringify(data)).markdown })
    assert.match(server.turns[index + 1].additionalContext.instructions.value, /只读最后一条回复/)
  }
  assert.equal(await readFile(file, "utf8"), server.turns[4].additionalContext.progress.value)
  assert.ok(logs.some(line => line.includes("估计 64 轮助手回复")))
  assert.ok(logs.some(line => line.includes("最近输入 200000")))
  assert.ok(!logs.join("").includes(report.goal))
  assert.equal(logs.at(-1), "任务已完成")
  assert.equal(server.listenerCount("notice"), 0)
})

test("63 次响应且最近输入 199999 时正常结束，即使累计输入很大也不创建交接文件", async t => {
  const { run, server, cwd } = await fixture(t, ({ send, response, finish }) => {
    setImmediate(() => {
      send("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 999999 }, last: { inputTokens: 4500 } } })
      for (let i = 1; i < 63; i++) response(180000, i)
      response(199999, 63)
      finish("本次任务完成")
    })
  })
  assert.equal(await run(), "completed")
  assert.deepEqual(server.steers, [])
  assert.deepEqual(await readdir(cwd), [])
})

test("启动器在活动线程中使用最新推荐比例，输入上限放宽时仍以线程窗口为准", async t => {
  const rules = {
    limits: { gpt: { calls: 140, assistantTurns: 130, inputTokens: 400_000 }, handoffPercent: 85 },
    async refresh() {},
  }
  const { server, cwd, logs } = await fixture(t, ({ response, finish }) => {
    setImmediate(() => {
      response(328_000)
      rules.limits = { gpt: { ...rules.limits.gpt, inputTokens: 500_000 }, handoffPercent: 82 }
      response(328_000, "2")
      finish("完成当前检查")
    })
  }, answer({ ...report, status: "completed" }))
  assert.equal(await runTask(server, cwd, "原始任务", line => logs.push(line), rules), "completed")
  assert.deepEqual(logs.filter(line => line.includes("达到交接点")), [
    "达到交接点，已观测 2 次调用，估计 2 轮助手回复，最近输入 328000 tokens。",
  ])
  assert.equal(server.turns.length, 2)
})

test("完成通知先于第 64 次响应或最后输入用量，仍然交接且跳过已结束轮次的收尾指令", async t => {
  const completed = answer({ ...report, status: "completed" })
  for (const step of [
    ({ response, finish }) => {
      for (let i = 1; i <= 63; i++) response(500, i)
      finish("完成最后一次生成")
      setImmediate(() => response(500, 64))
    },
    ({ send, response, finish }) => {
      response(199999)
      finish("等待用量")
      setImmediate(() => send("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 200000 } } }))
    },
    threshold,
  ]) {
    const { run, server } = await fixture(t, step, completed)
    server.omitStarted = true
    assert.equal(await run(), "completed")
    assert.equal(server.turns.length, 2)
    assert.deepEqual(server.steers, [])
    assert.equal(server.listenerCount("notice"), 0)
  }
})

test("turn/start 直接返回终态，从 items 补取最终回答与交接记录，避免重复打印", async t => {
  const final = { ...report, status: "completed" }
  const { run, server, file, logs } = await fixture(t, ({ turn, response, send }) => {
    response(200000)
    const item = { type: "agentMessage", text: "最后的回复" }
    send("item/completed", { item })
    turn.status = "completed"
    turn.items = [item]
  }, ({ turn, response }) => {
    turn.status = "completed"
    turn.items = [{ type: "agentMessage", text: JSON.stringify(final) }]
    setImmediate(response)
  })
  assert.equal(await run(), "completed")
  assert.equal(logs.filter(line => line === "最后的回复").length, 1)
  assert.equal(await readFile(file, "utf8"), parseReport(JSON.stringify(final)).markdown)
  assert.deepEqual(server.steers, [])
  for (const status of ["failed", "interrupted"]) {
    const failed = await fixture(t, ({ turn }) => { turn.status = status })
    await assert.rejects(failed.run(), /失败或被中断/)
    assert.equal(failed.server.listenerCount("notice"), 0)
  }
})

test("只有中间消息的结束快照不能覆盖迟到的最终回复或交接 JSON", async t => {
  const final = { ...report, status: "completed" }
  function lateMessage(text, phase) {
    return ({ response, send, turn }) => {
      response(200000)
      const partial = { type: "agentMessage", text: "旧进度", phase: "commentary" }
      send("turn/completed", { turn: { id: turn.id, status: "completed", items: [partial] } })
      setImmediate(() => send("item/completed", { item: { type: "agentMessage", text, phase } }))
    }
  }
  const { run, logs, file } = await fixture(t,
    lateMessage("最终答复", "final_answer"), lateMessage(JSON.stringify(final), null))
  assert.equal(await run(), "completed")
  assert.deepEqual(logs.filter(text => text === "旧进度" || text === "最终答复"), ["最终答复"])
  assert.equal(await readFile(file, "utf8"), parseReport(JSON.stringify(final)).markdown)
})

test("从结束快照补取明确的最终答复，忽略后续的中间消息", async t => {
  const { run, logs } = await fixture(t, ({ send, response, turn }) => {
    response()
    send("item/completed", { item: { type: "agentMessage", text: "较早的消息", phase: null } })
    turn.status = "completed"
    turn.items = [
      { type: "agentMessage", text: "任务完成", phase: "final_answer" },
      { type: "agentMessage", text: "进度", phase: "partial_answer" },
    ]
  })
  assert.equal(await run(), "completed")
  assert.equal(logs.at(-1), "任务完成")
})

test("当前轮次的命令流刷新空闲计时，其他轮次的进度不影响 15 分钟超时", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let send
  const { run, server } = await fixture(t, events => { send = events.send })
  const result = assert.rejects(run(), /15 分钟/)
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(14 * 60000)
  send("item/commandExecution/outputDelta", { delta: "progress" })
  t.mock.timers.tick(14 * 60000)
  assert.equal(server.signal.aborted, false)
  send("item/commandExecution/outputDelta", { turnId: "earlier", delta: "other" })
  t.mock.timers.tick(60000)
  await result
  assert.equal(server.listenerCount("notice"), 0)
})

test("最终响应与交接指令相撞，完成或需要用户输入时保存报告后结束", async t => {
  for (const status of ["completed", "needs_input"]) {
    const data = { ...report, status, nextSteps: [status === "completed" ? "无需继续" : "请选择目标版本"] }
    const { server, run, file, logs } = await fixture(t, ({ response, finish }) => {
      response(200000)
      setImmediate(() => finish("已结束本轮"))
    }, answer(data))
    server.onSteer = () => { throw Object.assign(new Error("turn completed"), { turnEnded: true }) }
    assert.equal(await run(), status)
    assert.equal(server.steers.length, 1)
    assert.equal(server.threads.length, 1)
    assert.equal(await readFile(file, "utf8"), parseReport(JSON.stringify(data)).markdown)
    if (status === "needs_input") assert.equal(logs.at(-1), "请选择目标版本")
  }
})

test("收尾最多追加 3 次响应且须在第 65 次内结束，报告只能响应一次且禁止调用工具", async t => {
  function cleanup({ response, finish }) {
    response(200000)
    for (let i = 2; i <= 4; i++) response(200000, i)
    setImmediate(() => finish("已确认工具结果"))
  }
  const valid = await fixture(t, cleanup, answer({ ...report, status: "completed" }))
  assert.equal(await valid.run(), "completed")
  assert.equal(valid.server.steers.length, 1)
  for (const [reason, ...steps] of [
    [/持续生成/, ({ response, finish }) => {
      for (let i = 1; i <= 66; i++) response(100, i)
      finish("超过收尾次数上限")
    }],
    [/持续生成/, ({ response, finish }) => {
      for (let i = 1; i <= 5; i++) response(200000, i)
      finish("提前触发后又生成了 4 次")
    }],
    [/超过一次响应/, threshold, ({ response }) => { response(); response(100, 2) }],
    [/调用工具/, threshold, ({ send }) => send("rawResponseItem/completed", { item: { type: "custom_tool_call" } })],
  ]) {
    const { server, run, cwd } = await fixture(t, ...steps)
    await assert.rejects(run(), reason)
    assert.equal(server.threads.length, 1)
    assert.deepEqual(await readdir(cwd), [])
  }
})

test("无效报告保留原文件，重复报告或文件被替换时停止续接", async t => {
  const malformed = await fixture(t, threshold, answer("{}"))
  await writeFile(malformed.file, "原文件")
  await assert.rejects(malformed.run(), /交接记录格式错误/)
  assert.equal(await readFile(malformed.file, "utf8"), "原文件")
  const duplicate = await fixture(t, threshold, answer(report), threshold, answer(report))
  await assert.rejects(duplicate.run(), /完全相同/)
  assert.equal(duplicate.server.threads.length, 2)
  const changed = await fixture(t, threshold, answer(report))
  changed.server.onStart = async info => {
    if (info.thread.id === "session-2") await writeFile(changed.file, "外部更新")
  }
  await assert.rejects(changed.run(), /发生变化/)
  assert.equal(changed.server.turns.length, 2)
})

test("隔一轮重复的交接内容也会停止，保留最近一次有效记录", async t => {
  const newer = { ...report, changes: "第二次改动" }
  const { run, server, file } = await fixture(t,
    threshold, answer(report), threshold, answer(newer), threshold, answer(report))
  await assert.rejects(run(), /完全相同/)
  assert.equal(server.threads.length, 3)
  assert.equal(await readFile(file, "utf8"), parseReport(JSON.stringify(newer)).markdown)
})

test("创建新线程前和覆盖前发现外部改动时停止并保留外部文件", async t => {
  const early = await fixture(t, threshold, answer(report))
  early.server.onUnsubscribe = () => writeFile(early.file, "外部更新")
  await assert.rejects(early.run(), /发生变化/)
  assert.equal(early.server.threads.length, 1)
  const late = await fixture(t, threshold, answer(report), threshold, async events => {
    await writeFile(late.file, "另一次更新")
    answer({ ...report, status: "completed" })(events)
  })
  await assert.rejects(late.run(), /发生变化/)
  assert.equal(await readFile(late.file, "utf8"), "另一次更新")
})

test("拒绝非独立会话、错误模型、项目外路径及宽松沙箱", async t => {
  for (const [reason, change] of [
    [/独立/, info => { info.thread.sessionId = "shared" }],
    [/独立/, info => { info.thread.forkedFromId = "another-thread" }],
    [/独立/, info => { info.thread.turns.push({ id: "old" }) }],
    [/接入/, info => { info.model = "fallback" }],
    [/接入/, info => { info.thread.modelProvider = "other" }],
    [/沙箱/, info => { info.thread.cwd = join(info.cwd, "..") }],
    [/沙箱/, info => { info.runtimeWorkspaceRoots.push(join(info.cwd, "..")) }],
    [/沙箱/, info => { info.sandbox.writableRoots.push(join(info.cwd, "..")) }],
    [/沙箱/, info => { info.sandbox.networkAccess = true }],
    [/沙箱/, info => { info.sandbox.type = "dangerFullAccess" }],
  ]) {
    const { server, run } = await fixture(t)
    server.onStart = change
    await assert.rejects(run(), reason)
    assert.equal(server.turns.length, 0)
  }
  const reuse = await fixture(t, threshold, answer(report))
  reuse.server.onStart = info => { info.thread.id = info.thread.sessionId = "session-1" }
  await assert.rejects(reuse.run(), /独立/)
})

test("缺少计数、压缩、模型切换、失败和用户中断均停止，不重放原请求", async t => {
  for (const [reason, step] of [
    [/缺少 rawResponse/, ({ finish }) => finish("没有事件")],
    [/响应 ID/, ({ send }) => send("rawResponse/completed", {})],
    [/上下文压缩/, ({ send }) => send("thread/compacted")],
    [/上下文压缩/, ({ send }) => send("item/started", { item: { type: "contextCompaction" } })],
    [/切换了模型/, ({ send }) => send("model/rerouted")],
    [/失败/, ({ finish }) => finish("", "failed")],
    [/中断/, ({ finish }) => finish("", "interrupted")],
  ]) {
    const { server, run } = await fixture(t, step)
    await assert.rejects(run(), reason)
    assert.equal(server.turns.length, 1)
    assert.equal(server.listenerCount("notice"), 0)
  }
  const cancelled = await fixture(t, () => setImmediate(() => cancelled.server.stop(new Error("用户取消"))))
  await assert.rejects(cancelled.run(), /用户取消/)
  assert.equal(cancelled.server.listenerCount("notice"), 0)
  const denied = await fixture(t, ({ response }) => response(200000))
  denied.server.onSteer = () => { throw new Error("指令被拒绝") }
  await assert.rejects(denied.run(), /指令被拒绝/)
})

test("启动器只计算本线程本轮的重试，第 76 次调用开始收尾", async t => {
  const { server, run, logs } = await fixture(t, ({ send, response, finish }) => {
    send("error", { threadId: "unrelated", willRetry: true })
    send("error", { turnId: "unrelated", willRetry: true })
    for (let i = 0; i < 13; i++) send("error", { willRetry: true })
    for (let i = 1; i <= 63; i++) response(100, i)
    setImmediate(() => finish("已收尾"))
  }, answer({ ...report, status: "completed" }))
  assert.equal(await run(), "completed")
  assert.equal(server.steers.length, 1)
  assert.ok(logs.some(line => line.includes("76 次调用，估计 63 轮助手回复")))
})

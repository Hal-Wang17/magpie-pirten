import assert from "node:assert/strict"
import test from "node:test"
import { claimDesktopHandoff, recordDesktopUsage } from "../plugins/pirten-handoff/usage.mjs"

const desktopEvent = (responseId, inputTokens, overrides = {}) => ({
  hook_event_name: "PostModelRequest",
  model: "pirten/gpt-6.3-astra",
  kind: "sampling",
  status: "completed",
  session_id: "s1",
  thread_id: "s1",
  response_id: responseId,
  token_usage: { input_tokens: inputTokens },
  ...overrides,
})

test("按当前供应商匹配 Pirten 主模型与别名，切换供应商时停止计数和交接", () => {
  const sample = desktopEvent("r1", 200_000, { model: "pirten/gpt-6.2-sol@alternative" })
  const state = recordDesktopUsage(null, sample)
  assert.equal(state.count, 1)
  for (const model of ["other/gpt-6.2-sol", "pirten-copy/gpt-6.2-sol", "pirten/", "gpt-6.3-astra", null]) {
    assert.equal(recordDesktopUsage(state, desktopEvent("r2", 5, { model })), state)
    assert.equal(claimDesktopHandoff(state, { ...sample, model, hook_event_name: "Stop" }).notify, false)
  }
  assert.equal(claimDesktopHandoff(state, { ...sample, hook_event_name: "Stop" }).notify, true)
})

test("桌面端忽略非目标请求、子智能体和缺少有效标识的事件", () => {
  const state = recordDesktopUsage(null, desktopEvent("r1", 10))
  assert.equal(recordDesktopUsage(state, null), state)
  for (const override of [
    { hook_event_name: "PreModelRequest" },
    { model: "other" },
    { kind: "compaction" },
    { status: "failed" },
    { thread_id: "child" },
    { agent_id: "child" },
    { agent_type: "worker" },
    { session_id: undefined, thread_id: undefined },
    { session_id: " ", thread_id: " " },
    { response_id: undefined },
    { response_id: "", request_id: " " },
    { response_id: 123 },
  ]) {
    assert.equal(recordDesktopUsage(state, desktopEvent("r2", 200000, override)), state)
  }
})

test("桌面端优先按响应去重，缺失时按请求去重，支持 JSON 往返且不修改参数", () => {
  const event = desktopEvent("r1", 10, { request_id: "q1" })
  Object.freeze(event.token_usage)
  const first = recordDesktopUsage(null, Object.freeze(event))
  assert.deepEqual(first, {
    sessionId: "s1", count: 1, calls: 1, assistantTurns: 1, pending: [], inputTokens: 10, inputFamily: "gpt", reached: false,
    recent: [{ responseId: "r1", requestIds: ["q1"] }],
  })
  const state = JSON.parse(JSON.stringify(first))
  Object.freeze(state.recent)
  Object.freeze(state)
  const duplicate = desktopEvent("r1", 200000, { request_id: "q2" })
  const retry = recordDesktopUsage(state, duplicate)
  assert.deepEqual(state, first)
  assert.deepEqual(retry, { ...state, calls: 2, recent: [{ responseId: "r1", requestIds: ["q1", "q2"] }] })
  assert.equal(recordDesktopUsage(retry, duplicate), retry)
  const next = recordDesktopUsage(retry, desktopEvent("r2", 20, { request_id: "q1" }))
  const fallback = recordDesktopUsage(next, desktopEvent(undefined, 30, { request_id: "q3" }))
  assert.deepEqual(fallback.recent.map(entry => entry.responseId ?? entry.requestIds[0]), ["r1", "r2", "q3"])
  assert.equal(fallback.count, 3)
  assert.equal(fallback.inputTokens, 30)
  assert.equal(recordDesktopUsage(fallback, desktopEvent(null, 200000, { request_id: "q3" })), fallback)
})

test("桌面端估计达到 64 轮助手回复触发交接，独立会话各自计数", () => {
  let state
  for (let i = 1; i <= 63; i++) state = recordDesktopUsage(state, desktopEvent(String(i), 5))
  assert.equal(state.count, 63)
  assert.equal(state.reached, false)
  state = recordDesktopUsage(state, desktopEvent("64", 5))
  assert.equal(state.count, 64)
  assert.equal(state.reached, true)
  const other = desktopEvent("64", 0, { session_id: "s2", thread_id: "s2" })
  assert.equal(recordDesktopUsage(state, other), state)
  assert.equal(recordDesktopUsage(undefined, other).count, 1)
})

test("桌面端只更新有效的最后输入，达到 200000 后回落不撤销交接", () => {
  let state = recordDesktopUsage(null, desktopEvent("r1", 199999))
  for (const input of [undefined, -1, 1.5, "200000", Number.MAX_SAFE_INTEGER + 1]) {
    state = recordDesktopUsage(state, desktopEvent(String(input), input))
    assert.equal(state.inputTokens, 199999)
    assert.equal(state.reached, false)
  }
  assert.equal(state.count, 6)
  state = recordDesktopUsage(state, desktopEvent("r2", 200000))
  assert.equal(state.inputTokens, 200000)
  assert.equal(state.reached, true)
  state = recordDesktopUsage(state, desktopEvent("r3", 0))
  assert.equal(state.inputTokens, 0)
  assert.equal(state.reached, true)
})

const persist = (state, event) => JSON.parse(JSON.stringify(recordDesktopUsage(state, event)))

test("桌面端交错收到其他线程的通知时不替换当前会话", () => {
  const first = persist(null, desktopEvent("r1", 42))
  const child = desktopEvent("r2", 200000, { thread_id: "child" })
  const other = desktopEvent("r2", 200000, { session_id: "s2", thread_id: "s2" })
  assert.equal(recordDesktopUsage(first, child), first)
  assert.equal(recordDesktopUsage(first, other), first)
  const next = persist(first, desktopEvent("r2", 50))
  assert.equal(next.count, 2)
  assert.equal(next.inputTokens, 50)
  assert.equal(next.reached, false)
})

test("桌面端重试使用新请求 ID，此后任一请求缺少响应 ID 也不重复计数", () => {
  let state = persist(null, desktopEvent("r1", 42, { request_id: "q1" }))
  state = persist(state, desktopEvent("r1", 200000, { request_id: "q2" }))
  for (const request_id of ["q2", "q1"]) {
    state = persist(state, desktopEvent(undefined, 200000, { request_id }))
    assert.equal(state.count, 1)
    assert.equal(state.inputTokens, 42)
    assert.equal(state.reached, false)
  }
})

test("桌面端先按请求计数，再补齐响应 ID，之后只凭响应也能去重", () => {
  let state = persist(null, desktopEvent(null, 42, { request_id: "q1" }))
  state = persist(state, desktopEvent("r1", 200000, { request_id: "q1" }))
  assert.equal(state.count, 1)
  assert.equal(state.inputTokens, 42)
  assert.equal(state.reached, false)
  assert.equal(recordDesktopUsage(state, desktopEvent("r1", 100)), state)
})

test("桌面端失败不消耗标识，成功但用量缺失时保留上一笔有效输入", () => {
  let state = persist(null, desktopEvent("r1", 42))
  for (const error of [{ status: "failed" }, { error: { message: "failed" } }]) {
    assert.equal(recordDesktopUsage(state, desktopEvent("r2", 200000, error)), state)
  }
  for (const token_usage of [undefined, null, {}, { input_tokens: null, total_tokens: 200000 }]) {
    state = persist(state, desktopEvent(`r${state.count + 1}`, 0, { token_usage }))
    assert.equal(state.inputTokens, 42)
    assert.equal(state.reached, false)
  }
  assert.equal(state.count, 5)
})

test("桌面端交接后继续生成与重试，保留最近去重记录且持久化大小有界", () => {
  let state = persist(null, desktopEvent("r0", 200000))
  let size
  for (let i = 100; i < 400; i++) {
    const event = desktopEvent(`r${i}`, i, { request_id: `q${i}` })
    state = persist(state, event)
    state = persist(state, { ...event, request_id: `retry${i}` })
    assert.equal(recordDesktopUsage(state, event), state)
    if (i === 249) size = JSON.stringify(state).length
  }
  assert.ok(JSON.stringify(state).length <= size)
  assert.equal(state.count, 301)
  assert.equal(state.inputTokens, 399)
  assert.equal(state.reached, true)
  assert.equal(recordDesktopUsage(state, desktopEvent(null, 0, { request_id: "retry399" })), state)
})

test("桌面端工具和结束回调都可能先到且不带 thread_id，交接提示只领取一次", () => {
  const before = persist(null, desktopEvent("first", 199999))
  const pending = persist(before, desktopEvent("target", 200000))
  for (const hook_event_name of ["Stop", "PostToolUse"]) {
    const event = { hook_event_name, session_id: "s1", model: "pirten/gpt-6.3-astra" }
    assert.equal(claimDesktopHandoff(before, event).notify, false)
    for (const mismatch of [{ agent_id: "a" }, { model: "other" }, { session_id: "s2" }, { thread_id: "child" }]) {
      assert.equal(claimDesktopHandoff(pending, { ...event, ...mismatch }).notify, false)
    }
    const claim = claimDesktopHandoff(Object.freeze(pending), event)
    assert.equal(claim.notify, true)
    const saved = persist(claim.state, desktopEvent("finish", 25))
    assert.equal(claimDesktopHandoff(saved, { ...event, hook_event_name: "Stop" }).notify, false)
    assert.equal(claimDesktopHandoff(saved, { ...event, hook_event_name: "PostToolUse" }).notify, false)
  }
})

test("请求和回复分别去重，重试计入 76 次调用，失败不会替换成功输入", () => {
  let state
  for (let i = 1; i <= 63; i++) {
    state = persist(state, desktopEvent("r" + i, 12, { request_id: "q" + i }))
  }
  for (let i = 1; i <= 12; i++) {
    const failed = desktopEvent(null, 800000, { request_id: "retry" + i, status: "failed" })
    state = persist(state, failed)
    assert.equal(recordDesktopUsage(state, failed), state)
  }
  assert.equal(state.calls, 75)
  assert.equal(state.assistantTurns, 63)
  assert.equal(state.reached, false)
  const retry = desktopEvent("r1", 0, { request_id: "last" })
  state = persist(state, retry)
  assert.equal(state.calls, 76)
  assert.equal(state.assistantTurns, 63)
  assert.equal(state.inputTokens, 12)
  assert.equal(state.reached, true)
  assert.equal(recordDesktopUsage(state, retry), state)
})

test("中断时已有输出按一轮估计，迟到的完成事件合并同一调用", () => {
  const cancelled = desktopEvent("partial", 500, {
    request_id: "attempt", status: "cancelled", token_usage: { output_tokens: 8 },
  })
  let state = persist(null, cancelled)
  assert.equal(state.calls, 1)
  assert.equal(state.assistantTurns, 1)
  assert.equal(state.count, 0)
  assert.equal(recordDesktopUsage(state, cancelled), state)
  state = persist(state, desktopEvent("partial", 10, { request_id: "attempt" }))
  assert.equal(state.calls, 1)
  assert.equal(state.assistantTurns, 1)
  assert.equal(state.count, 1)
  state = persist(state, desktopEvent(null, 0, { request_id: "empty", status: "cancelled" }))
  assert.equal(state.calls, 2)
  assert.equal(state.assistantTurns, 1)
})

test("旧状态从历史成功数续计，补齐请求 ID 不重算调用", () => {
  const legacy = {
    sessionId: "s1", count: 63, inputTokens: 20, reached: false,
    recent: [{ responseId: "old", requestIds: [] }],
  }
  const filled = persist(legacy, desktopEvent("old", 10, { request_id: "q" }))
  assert.equal(filled.calls, 63)
  assert.equal(filled.reached, false)
  const state = persist(filled, desktopEvent("new", 10))
  assert.equal(state.calls, 64)
  assert.equal(state.assistantTurns, 64)
  assert.equal(state.reached, true)
})

test("Gemini 识别线路别名，800K 才触发，切回 GPT 后按当前输入重算", () => {
  for (const model of ["pirten/gemini-4-neon-high", "pirten/google/Gemini-future@group", "pirten/models/gemini-next", "pirten/future-model@gemini-002"]) {
    const below = persist(null, desktopEvent("a", 799999, { model }))
    assert.equal(below.reached, false)
    assert.equal(persist(below, desktopEvent("b", 800000, { model })).reached, true)
    assert.equal(persist(below, desktopEvent("c", 199999)).reached, false)
    assert.equal(persist(below, desktopEvent("c", 200000)).reached, true)
  }
})

test("旧版已累计 79 次且输入低于 200K，下一次工具回调直接交接", () => {
  const legacy = { sessionId: "s1", count: 79, inputTokens: 186891, reached: false, recent: [] }
  const tool = { session_id: "s1", model: "pirten/gpt-test", hook_event_name: "PostToolUse" }
  const claim = claimDesktopHandoff(legacy, tool)
  assert.equal(claim.notify, true)
  assert.equal(claim.state.assistantTurns, 79)
  assert.equal(claim.state.calls, 79)
  assert.equal(claimDesktopHandoff(claim.state, tool).notify, false)
})

test("迟到响应缺少请求 ID 或重试更换 ID，仍能合并中断并对重放去重", () => {
  const partial = desktopEvent("partial", 1, { request_id: "first", status: "cancelled" })
  const initial = persist(null, partial)
  for (const request_id of [undefined, "retry"]) {
    const completed = persist(initial, desktopEvent("partial", 20, { request_id }))
    assert.equal(completed.calls, request_id ? 2 : 1)
    assert.equal(completed.assistantTurns, 1)
    assert.equal(recordDesktopUsage(completed, partial), completed)
    assert.equal(recordDesktopUsage(completed, desktopEvent(null, 19, { request_id: "first" })), completed)
  }
})

test("切换到 GPT 时，缺失用量的事件和工具回调不能误用 Gemini 的旧输入", () => {
  const gemini = persist(null, desktopEvent("gem", 600000, { model: "pirten/gemini-test" }))
  const failed = persist(gemini, desktopEvent(null, 1, { request_id: "try", status: "failed" }))
  const next = persist(failed, desktopEvent("gpt", undefined))
  assert.equal(next.reached, false)
  assert.equal(claimDesktopHandoff(next, { hook_event_name: "Stop", session_id: "s1", model: "pirten/gpt-test" }).notify, false)
  assert.equal(persist(next, desktopEvent("gpt-2", 200000)).reached, true)
})

test("动态规则按模型使用各自的 80% 交接点", () => {
  const limits = {
    gpt: { calls: 100, assistantTurns: 100, inputTokens: 200_500 },
    gemini: { calls: 140, assistantTurns: 140, inputTokens: 800_000 },
  }
  let gemini
  for (let i = 1; i <= 111; i++) {
    gemini = recordDesktopUsage(gemini, desktopEvent("gemini-" + i, 0, { model: "pirten/gemini-test" }), limits)
  }
  assert.equal(gemini.reached, false)
  gemini = recordDesktopUsage(gemini, desktopEvent("gemini-112", 0, { model: "pirten/gemini-test" }), limits)
  assert.equal(gemini.reached, true)

  let gpt
  for (let i = 1; i <= 79; i++) gpt = recordDesktopUsage(gpt, desktopEvent("gpt-" + i, 0), limits)
  assert.equal(gpt.reached, false)
  gpt = recordDesktopUsage(gpt, desktopEvent("gpt-80", 0), limits)
  assert.equal(gpt.reached, true)
})

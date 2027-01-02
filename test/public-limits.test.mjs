import assert from "node:assert/strict"
import test from "node:test"
import { limitsReport, parsePublicLimits, validLimits } from "../plugins/pirten-handoff/public-limits.mjs"
import { handoffThresholds } from "../plugins/pirten-handoff/rules.mjs"

test("解析中英文共享规则，忽略行尾的 70% 示例", () => {
  const limits = parsePublicLimits({
    handoffPrompt: "当前单会话上限：100 次调用 / 100 轮助手回复 / GPT 250K 输入令牌 / Gemini 1M 输入令牌。70% 示例：70 次调用。",
    limit: "每个会话最多 100 次调用和 100 轮助手回复。",
  })
  assert.deepEqual(limits, {
    gpt: { calls: 100, assistantTurns: 100, inputTokens: 250_000 },
    gemini: { calls: 100, assistantTurns: 100, inputTokens: 1_000_000 },
  })

  const english = parsePublicLimits({
    handoffPrompt: "Current session limits: 100 calls / 100 assistant turns / GPT 250K input tokens / Gemini 1M input tokens",
    limit: "Each session allows 100 calls and 100 assistant turns.",
  })
  assert.deepEqual(english, limits)
})

test("解析分模型规则和 K/M 小数单位", () => {
  const limits = parsePublicLimits({
    handoffPrompt: "Current session limits: GPT 100 calls / GPT 100 assistant turns / GPT 200.5K input tokens / Gemini 140 calls / Gemini 140 assistant turns / Gemini 800K input tokens",
    limit: "GPT 100 calls and 100 assistant turns. Gemini 140 calls and 140 assistant turns.",
  })
  assert.deepEqual(limits, {
    gpt: { calls: 100, assistantTurns: 100, inputTokens: 200_500 },
    gemini: { calls: 140, assistantTurns: 140, inputTokens: 800_000 },
  })
  assert.equal(validLimits(limits), true)
  assert.deepEqual(handoffThresholds("gpt-6.3-astra", limits), {
    calls: 80, assistantTurns: 80, inputTokens: 160_400,
  })
  assert.deepEqual(handoffThresholds("gemini-4-neon", limits), {
    calls: 112, assistantTurns: 112, inputTokens: 640_000,
  })
})

test("按官网推荐比例计算两类模型的三项交接点，忽略示例百分比和近似值", () => {
  const limits = parsePublicLimits({
    handoffPrompt: "1. 示例 70%\n2. 当前单会话上限：GPT 140 次调用 / GPT 130 轮助手回复 / Gemini 140 次调用 / Gemini 140 轮助手回复 / GPT 400K 输入令牌 / Gemini 1000K 输入令牌（以本站网关上限为准）。" +
      "调用、助手轮数或上下文达到各自上限的 ８５％（约 GPT 110 轮助手回复）时，先跑完当前验证。",
    limit: "历史助手达到 15 轮时。单会话上限为 GPT 130 轮、140 次调用 / Gemini 140 轮、140 次调用。",
  })
  assert.equal(limits.handoffPercent, 85)
  assert.deepEqual(handoffThresholds("pirten/gpt-6.3-astra", limits), {
    calls: 119, assistantTurns: 111, inputTokens: 340_000,
  })
  assert.deepEqual(handoffThresholds("pirten/gemini-4-neon", limits), {
    calls: 119, assistantTurns: 119, inputTokens: 850_000,
  })
  const text = limitsReport({ limits, updatedAt: Date.now() })
  assert.match(text, /85%（官网推荐）/)
  assert.match(text, /GPT 140 \/ 130 \/ 400000 → 119 \/ 111 \/ 340000/)
})

const header = "Current session limits: 100 calls / 100 assistant turns / GPT 400K input tokens / Gemini 800K input tokens. "
const warning = "When calls, assistant turns or input context reach "
const limit = "Each session allows 100 calls and 100 assistant turns."

test("共享上限也跟随英文推荐比例，精确保留小数并向上取整", () => {
  const handoffPrompt = header + warning + "82.15% (about 83 calls) of their respective limits, finish the checks."
  const limits = parsePublicLimits({ handoffPrompt, limit })
  assert.equal(limits.handoffPercent, 82.15)
  assert.deepEqual(handoffThresholds("gpt", limits), { calls: 83, assistantTurns: 83, inputTokens: 328_600 })
})

test("忽略无效、范围或相互冲突的推荐比例，旧规则使用内置比例", () => {
  for (const value of ["-1%", "0%", "100%", "1.234%", "85%–90%", "85% or 90%", "85%. " + warning + "90%."]) {
    const limits = parsePublicLimits({ handoffPrompt: header + warning + value, limit })
    assert.equal(limits.handoffPercent, undefined, value)
    assert.match(limitsReport({ limits }), /80%（内置比例）/)
  }
  const limits = parsePublicLimits({ handoffPrompt: header, limit })
  for (const handoffPercent of [null, "85", -2, 0, 100, 200, 82.123]) {
    assert.equal(validLimits({ ...limits, handoffPercent }), false)
  }
})

test("拒绝摘要不一致、重复模型和缺少硬限制的规则", () => {
  const base = {
    handoffPrompt: "Current session limits: 100 calls / 100 assistant turns / GPT 250K input tokens / Gemini 1M input tokens",
    limit: "Each session allows 99 calls and 100 assistant turns.",
  }
  assert.equal(parsePublicLimits(base), undefined)
  assert.equal(parsePublicLimits({
    ...base,
    handoffPrompt: "Current session limits: GPT 100 calls / GPT 100 assistant turns / GPT 250K input tokens / GPT 100 calls / GPT 100 assistant turns / GPT 250K input tokens",
  }), undefined)
  assert.equal(validLimits({ gpt: base, gemini: base }), false)
})

test("显示动态规则来源、上限和向上取整后的交接点", () => {
  const text = limitsReport({
    limits: {
      gpt: { calls: 101, assistantTurns: 101, inputTokens: 200_001 },
      gemini: { calls: 113, assistantTurns: 113, inputTokens: 800_001 },
    },
    updatedAt: 1_700_000_000_000,
  })
  assert.match(text, /Pirten 官网/)
  assert.match(text, /GPT 101 \/ 101 \/ 200001 → 81 \/ 81 \/ 160001/)
  assert.match(text, /Gemini 113 \/ 113 \/ 800001 → 91 \/ 91 \/ 640001/)
})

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

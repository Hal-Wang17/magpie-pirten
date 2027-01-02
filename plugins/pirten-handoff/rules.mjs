import { contextWindowFor, protocolOf } from "../../models.mjs"

// Only used before the first verified sync. Keep the legacy exports for callers
// that import the original offline thresholds directly.
export const SESSION_CALLS = 95
export const SESSION_ASSISTANT_TURNS = 80
function offlineLimits(protocol) {
  return Object.freeze({
    calls: SESSION_CALLS, assistantTurns: SESSION_ASSISTANT_TURNS, inputTokens: contextWindowFor(protocol),
  })
}
export const DEFAULT_LIMITS = Object.freeze({ gpt: offlineLimits("openai"), gemini: offlineLimits("gemini") })

export function familyOf(model) {
  const [id, route] = String(model ?? "").replace(/^pirten\//, "").split("@", 2)
  return protocolOf(id, { name: route }) === "gemini" ? "gemini" : "gpt"
}

export const OFFLINE_HANDOFF_PERCENT = 80

function threshold(limit, percent = OFFLINE_HANDOFF_PERCENT) {
  // Compute with integer hundredths of a percent so exact boundaries stay exact.
  const basisPoints = Math.round(percent * 100)
  return Math.ceil(limit * basisPoints / 10_000)
}

export function handoffThresholds(model, limits = DEFAULT_LIMITS) {
  const { calls, assistantTurns, inputTokens } = limits[familyOf(model)]
  const { handoffPercent } = limits
  return {
    calls: threshold(calls, handoffPercent),
    assistantTurns: threshold(assistantTurns, handoffPercent),
    inputTokens: threshold(inputTokens, handoffPercent),
  }
}

export const HANDOFF_CALLS = threshold(SESSION_CALLS)
export const HANDOFF_ASSISTANT_TURNS = threshold(SESSION_ASSISTANT_TURNS)
export const HANDOFF_RESPONSES = HANDOFF_ASSISTANT_TURNS
export const HANDOFF_INPUT_TOKENS = threshold(DEFAULT_LIMITS.gpt.inputTokens)

export function handoffInputTokens(model, limits) {
  return handoffThresholds(model, limits).inputTokens
}

export function handoffDue(calls, assistantTurns, inputTokens, model, limits) {
  const point = handoffThresholds(model, limits)
  return calls >= point.calls || assistantTurns >= point.assistantTurns || inputTokens >= point.inputTokens
}

export const RESUME = "阅读 HANDOFF.md 继续执行"

export const fields = {
  goal: "当前总目标与验收标准",
  changes: "已完成改动清单",
  checks: "已运行验证与真实结果",
  nextSteps: "未完成事项与下一步第一条指令",
  constraints: "关键约束与已排雷结论",
}

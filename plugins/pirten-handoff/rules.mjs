import { contextWindowFor, protocolOf } from "../../models.mjs"

export const SESSION_CALLS = 95
export const SESSION_ASSISTANT_TURNS = 80
const threshold = limit => Math.ceil(limit * 80 / 100)
export const HANDOFF_CALLS = threshold(SESSION_CALLS)
export const HANDOFF_ASSISTANT_TURNS = threshold(SESSION_ASSISTANT_TURNS)
// Compatibility for users of the launcher module's original GPT exports.
export const HANDOFF_RESPONSES = HANDOFF_ASSISTANT_TURNS
export const HANDOFF_INPUT_TOKENS = threshold(contextWindowFor("openai"))

export function handoffInputTokens(model) {
  const [id, route] = String(model ?? "").replace(/^pirten\//, "").split("@", 2)
  return threshold(contextWindowFor(protocolOf(id, { name: route })))
}

export function handoffDue(calls, assistantTurns, inputTokens, model) {
  return calls >= HANDOFF_CALLS || assistantTurns >= HANDOFF_ASSISTANT_TURNS ||
    inputTokens >= handoffInputTokens(model)
}

export const RESUME = "阅读 HANDOFF.md 继续执行"

export const fields = {
  goal: "当前总目标与验收标准",
  changes: "已完成改动清单",
  checks: "已运行验证与真实结果",
  nextSteps: "未完成事项与下一步第一条指令",
  constraints: "关键约束与已排雷结论",
}

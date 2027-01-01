import { DEFAULT_LIMITS, handoffThresholds } from "./rules.mjs"

function validCounts(row) {
  return [row?.calls, row?.assistantTurns].every(n => Number.isSafeInteger(n) && n > 0 && n < 100_000) &&
    Number.isSafeInteger(row.inputTokens) && row.inputTokens >= 1000 && row.inputTokens <= 100_000_000
}

export function validLimits(limits) {
  return validCounts(limits?.gpt) && validCounts(limits?.gemini)
}

// The dashboard publishes prose. Only read the four shared or six model-specific
// hard limits. Its suggested handoff percentage and examples are separate.
function parseLine(text) {
  const headings = [...text.normalize("NFKC").matchAll(/^(?:\s*\d+[.)、]\s*)?(?:当前单会话上限|Current session limits)\s*:\s*(.+)$/gim)]
  if (headings.length !== 1) return
  const line = headings[0][1].split(/[(。;；\n]|\.(?=\s|$)/, 1)[0].trim()
  const parts = line.split(/\s*\/\s*/)
  if (parts.length !== 4 && parts.length !== 6) return
  const models = { gpt: {}, gemini: {} }
  for (const part of parts) {
    const count = /^(?:(GPT|Gemini)\s+)?(\d{1,5})\s*(次调用|calls|轮助手回复|assistant turns)$/i.exec(part)
    if (count) {
      const family = count[1]?.toLowerCase()
      if (Boolean(family) !== (parts.length === 6)) return
      const key = /^(?:次调用|calls)$/i.test(count[3]) ? "calls" : "assistantTurns"
      for (const row of family ? [models[family]] : Object.values(models)) {
        if (Object.hasOwn(row, key)) return
        row[key] = Number(count[2])
      }
      continue
    }
    const token = /^(GPT|Gemini)\s+(\d{1,9}(?:\.\d{1,3})?)\s*([KM]?)\s*(?:输入令牌|input tokens)$/i.exec(part)
    if (!token) return
    const row = models[token[1].toLowerCase()]
    if (Object.hasOwn(row, "inputTokens")) return
    const factor = { K: 1000, M: 1_000_000, "": 1 }[token[3].toUpperCase()]
    row.inputTokens = Math.round(Number(token[2]) * 1000) * factor / 1000
  }
  if (validLimits(models)) return { models, shared: parts.length === 4 }
}

function matchesSummary(text, row) {
  const calls = [...text.matchAll(/(\d+)\s*(?:次调用|calls\b)/gi)]
  const turns = [...text.matchAll(/(\d+)\s*(?:轮|assistant turns\b)/gi)]
  return calls.length === 1 && turns.length === 1 &&
    Number(calls[0][1]) === row.calls && Number(turns[0][1]) === row.assistantTurns
}

export function parsePublicLimits(rules) {
  if (typeof rules?.handoffPrompt !== "string" || typeof rules.limit !== "string" ||
      rules.handoffPrompt.length > 8192 || rules.limit.length > 2048) return
  const parsed = parseLine(rules.handoffPrompt)
  if (!parsed) return
  const { models, shared } = parsed
  const summary = rules.limit.normalize("NFKC")
  if (shared) {
    if (matchesSummary(summary, models.gpt)) return models
    return
  }
  const sections = [...summary.matchAll(/(GPT|Gemini)\s+(?=\d)/gi)]
  if (sections.length !== 2 || sections[0][1].toLowerCase() === sections[1][1].toLowerCase()) return
  for (const [index, section] of sections.entries()) {
    const content = summary.slice(section.index, sections[index + 1]?.index)
    if (!matchesSummary(content, models[section[1].toLowerCase()])) return
  }
  return models
}

export function limitsReport({ limits = DEFAULT_LIMITS, updatedAt, attemptedAt } = {}) {
  const source = !updatedAt ? "内置保守值，尚未成功同步"
    : "Pirten 官网 · " + new Date(updatedAt).toLocaleString("zh-CN", { hour12: false }) +
      (attemptedAt > updatedAt ? "（最近同步失败，沿用上次结果）" : "")
  const rows = ["GPT", "Gemini"].map(model => {
    const cap = limits[model.toLowerCase()]
    const point = handoffThresholds(model, limits)
    const numbers = row => [row.calls, row.assistantTurns, row.inputTokens].join(" / ")
    return model + " " + numbers(cap) + " → " + numbers(point)
  })
  return ["会话规则来源：" + source, "上限 → 80% 交接点（调用次数 / 助手轮数 / 输入 tokens）", ...rows].join("\n")
}

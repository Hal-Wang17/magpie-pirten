import { DEFAULT_LIMITS, OFFLINE_HANDOFF_PERCENT, handoffThresholds } from "./rules.mjs"

function validCounts(row) {
  return [row?.calls, row?.assistantTurns].every(n => Number.isSafeInteger(n) && n > 0 && n < 100_000) &&
    Number.isSafeInteger(row.inputTokens) && row.inputTokens >= 1000 && row.inputTokens <= 100_000_000
}

function validPercent(value) {
  return Number.isFinite(value) && value > 0 && value < 100 && Math.round(value * 100) / 100 === value
}

export function validLimits(limits) {
  return validCounts(limits?.gpt) && validCounts(limits?.gemini) &&
    (limits.handoffPercent === undefined || validPercent(limits.handoffPercent))
}

// Match the gateway's warning for all three metrics. Other percentages and
// rounded examples in the prompt must never become the handoff ratio.
function recommendedPercent(prompt) {
  const chinese = /调用(?:次数)?\s*[、,]\s*(?:历史)?助手(?:回复)?轮数\s*或\s*(?:输入)?上下文\s*达到各自上限的/g
  const english = /\bwhen\s+calls,\s*assistant turns,?\s+or\s+(?:input )?context\s+reach\b/gi
  const matches = [...prompt.matchAll(chinese), ...prompt.matchAll(english)]
  if (matches.length !== 1) return
  const [marker] = matches
  const rest = prompt.slice(marker.index + marker[0].length)
  // Accept a single value followed by the example or the rest of the clause.
  const value = /^\s*(\d{1,2}(?:\.\d{1,2})?)\s*%(?=\s*(?:$|[(,。.;]|时|of\b))/i.exec(rest)
  const percent = Number(value?.[1])
  if (validPercent(percent)) return percent
}

// Read only the four shared or six model-specific hard limits in the heading.
function parseLine(text) {
  const headings = [...text.matchAll(/^(?:\s*\d+[.)、]\s*)?(?:当前单会话上限|Current session limits)\s*:\s*(.+)$/gim)]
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
  const prompt = rules.handoffPrompt.normalize("NFKC")
  const parsed = parseLine(prompt)
  if (!parsed) return
  const { models, shared } = parsed
  const percent = recommendedPercent(prompt)
  if (percent !== undefined) models.handoffPercent = percent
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

export function limitsReport({ limits = DEFAULT_LIMITS, updatedAt, attemptedAt, percentPending } = {}) {
  const source = !updatedAt ? "内置保守值，尚未成功同步"
    : "Pirten 官网 · " + new Date(updatedAt).toLocaleString("zh-CN", { hour12: false }) +
      (attemptedAt > updatedAt ? "（最近同步失败，沿用上次结果）" : "")
  const rows = ["GPT", "Gemini"].map(model => {
    const cap = limits[model.toLowerCase()]
    const point = handoffThresholds(model, limits)
    const numbers = row => [row.calls, row.assistantTurns, row.inputTokens].join(" / ")
    return model + " " + numbers(cap) + " → " + numbers(point)
  })
  const percent = limits.handoffPercent ?? OFFLINE_HANDOFF_PERCENT
  const origin = limits.handoffPercent === undefined ? "内置比例" : percentPending ? "沿用上次推荐" : "官网推荐"
  return ["会话规则来源：" + source, "交接比例：" + percent + "%（" + origin + "）",
    "上限 → 交接点（调用次数 / 助手轮数 / 输入 tokens）", ...rows].join("\n")
}

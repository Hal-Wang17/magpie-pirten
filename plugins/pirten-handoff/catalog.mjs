import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { readConfigObject } from "../../config-file.mjs"
import { WebError } from "../../routes.mjs"
import { isPirtenModel } from "./usage.mjs"
import { readRegularFile } from "./state-file.mjs"

// Both files belong to Magpie. Never create a missing catalog or follow a path
// supplied by a project, and never set a feature flag in a shared config.toml.
export const catalogNames = ["magpie-models.json", "magpie-desktop-models.json"]

// ModelTokenBudgetConfig requires the reminder and fallback fields as well as
// enabled. Codex reads these defaults at session startup. The hooks own timing.
const legacyGuidance = new Set([
  "收到 Pirten 交接指令时，请按该指令保存进度并换窗。",
  "收到 Pirten 交接指令时，请按指令保存进度并结束本轮，由钩子创建独立新聊天。",
])
const defaults = {
  enabled: true,
  reminder_threshold_tokens: 8192,
  reminder_message_template: "当前上下文还剩 {n_remaining} tokens，请留出保存进度所需的空间。",
  guidance_message: "收到 Pirten 交接指令时，请按指令保存进度并结束本轮，由临时任务在原聊天接续。请勿调用 new_context。",
  auto_compact_fallback_prompt: "上下文即将用尽，请保存当前进度并按已有交接指令继续。",
  auto_compact_fallback_buffer_tokens: 4096,
}

// Keep the original JSON shape with the field it describes. Magpie may
// regenerate either catalog independently, so a record by slug can go stale.
function originalShape(model) {
  if (!Object.hasOwn(model, "model_messages")) return "absent"
  if (model.model_messages === null) return "null"
  return Object.hasOwn(model.model_messages, "token_budget") ? "null-budget" : "present"
}

function owned(budget) {
  const shape = budget?.magpie_pirten_handoff
  const guidance = budget?.guidance_message
  if (guidance !== defaults.guidance_message && !legacyGuidance.has(guidance)) return false
  return ["absent", "null", "null-budget", "present"].includes(shape) &&
    isDeepStrictEqual(budget, { ...defaults, guidance_message: guidance, magpie_pirten_handoff: shape })
}

function restore(model, shape) {
  const messages = model.model_messages
  delete messages.token_budget
  if (shape === "null-budget") messages.token_budget = null
  if (Object.keys(messages).length) return
  if (shape === "absent") delete model.model_messages
  if (shape === "null") model.model_messages = null
}

function planModel(model, operation, plan) {
  const messages = model.model_messages
  if (messages != null && (typeof messages !== "object" || Array.isArray(messages))) {
    throw new Error("Invalid model_messages")
  }
  plan.total++
  const budget = messages?.token_budget
  if (budget == null) {
    plan.missing++
    if (operation !== "install") return false
    const shape = originalShape(model)
    model.model_messages ??= {}
    model.model_messages.token_budget = { ...defaults, magpie_pirten_handoff: shape }
    return true
  }
  if (budget.enabled === true) plan.enabled++
  if (!owned(budget)) return false
  plan.owned++
  if (legacyGuidance.has(budget.guidance_message)) {
    plan.legacy = true
    if (operation === "install") {
      budget.guidance_message = defaults.guidance_message
      return true
    }
  }
  if (operation !== "remove") return false
  restore(model, budget.magpie_pirten_handoff)
  return true
}

// Codex still caps total-mode compaction at 90% of the real model window.
// A rules refresh can increase the upstream window before Magpie regenerates
// the catalog. Keep room for the handoff in the smaller client window.
export async function desktopInputCeiling(home, slug) {
  let ceiling = Infinity
  for (const name of catalogNames) {
    try {
      const raw = await readRegularFile(join(home, name), 16 * 1024 * 1024)
      if (!raw) continue
      const catalog = JSON.parse(raw.replace(/^\uFEFF/, ""))
      const model = catalog.models.find(item => item?.slug === slug)
      if (!model) continue
      const window = model.context_window
      const percent = model.effective_context_window_percent
      if (Number.isSafeInteger(window) && window > 0) {
        const usable = Number.isFinite(percent) && percent > 0 ? Math.min(90, percent) : 90
        ceiling = Math.min(ceiling, Math.floor(window * usable / 100))
      }
      const limit = model.auto_compact_token_limit
      if (Number.isSafeInteger(limit) && limit > 0) ceiling = Math.min(ceiling, limit)
    } catch { /* Magpie may be rewriting a catalog. Keep the other known limits. */ }
  }
  return ceiling - Math.min(defaults.reminder_threshold_tokens, Math.floor(ceiling * 0.05))
}

// PreCompact alone stops the turn if Codex reaches an early catalog limit.
// Defer that trigger to the model window. Codex still enforces its own
// ceiling. Keep the original value with this entry across catalog rebuilds.
function planCompaction(model, operation, block, plan) {
  const saved = model.magpie_pirten_compaction
  const current = model.auto_compact_token_limit
  const window = model.context_window
  if (saved !== undefined) {
    if (!Number.isSafeInteger(saved?.applied)) return false
    if (saved.original !== "absent" && saved.original !== null && !Number.isSafeInteger(saved.original)) return false
    plan.hasCompactionSetting = true
    if (!block || operation === "remove") {
      plan.compactionPending = true
      if (operation === "check") return false
      if (current === saved.applied) {
        if (saved.original === "absent") delete model.auto_compact_token_limit
        else model.auto_compact_token_limit = saved.original
      }
      delete model.magpie_pirten_compaction
      return true
    }
    // A user edit wins over both background refresh and removal.
    if (current !== saved.applied) return false
  }
  if (!block || operation === "remove" || !Number.isSafeInteger(window) || window <= 0) return false
  if (current != null && (!Number.isSafeInteger(current) || current >= window)) return false
  plan.compactionPending = true
  if (operation === "check") return false
  // Some Magpie catalog revisions omit the field, others use null.
  const original = saved ? saved.original : current === undefined ? "absent" : current
  model.magpie_pirten_compaction = { original, applied: window }
  model.auto_compact_token_limit = window
  return true
}

export async function catalogPlan(home, operation = "check", blockCompaction = true) {
  const plan = { total: 0, enabled: 0, owned: 0, missing: 0, changes: [], blockCompaction }
  for (const name of catalogNames) {
    try {
      const current = await readConfigObject(join(home, name))
      if (!current.info) continue
      if (!Array.isArray(current.config.models)) throw new Error("Invalid catalog")
      let changed = false
      for (const model of current.config.models) {
        if (!isPirtenModel(model?.slug)) continue
        if (planModel(model, operation, plan)) changed = true
        if (planCompaction(model, operation, blockCompaction, plan)) changed = true
      }
      if (!changed) continue
      if (!(current.info.mode & 0o200)) throw new Error("Read-only catalog")
      const { source } = current
      const newline = source.includes("\r\n") ? "\r\n" : "\n"
      const indent = source.match(/\n([ \t]+)"/)?.[1] ?? ""
      const json = JSON.stringify(current.config, null, indent).replaceAll("\n", newline)
      const output = (source.startsWith("\uFEFF") ? "\uFEFF" : "") + json + (source.endsWith("\n") ? newline : "")
      plan.changes.push({ ...current, output })
    } catch {
      throw new WebError("无法安全处理 " + name + "，请检查模型目录格式、链接和文件权限。")
    }
  }
  return plan
}

export function catalogReport(plan, tokenBudget, enabled) {
  if (!plan.total) return "未找到 Pirten 模型条目，请在 Magpie 接入 Codex、刷新 Pirten 模型目录后再检查 token_budget。"
  let text = "Pirten 模型目录交接提示已开启 " + plan.enabled + "/" + plan.total + " 项。"
  if (plan.missing && enabled) text += "缺失的交接提示会自动补齐。刷新用量后若仍有「修复 Codex 交接」，请点击修复。"
  if (plan.enabled + plan.missing < plan.total) text += "部分条目保留了已有的停用或自定义设置。"
  if (plan.compactionPending) text += "请刷新用量后重启 Codex，应用压缩设置。"
  if (tokenBudget === true) text += "Codex 默认配置已开启 token_budget，其他供应商也可能启用换窗。"
  return text
}

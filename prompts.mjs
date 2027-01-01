import { isAbsolute, join } from "node:path"
import { readConfigObject } from "./config-file.mjs"
import { isPirtenModel } from "./plugins/pirten-handoff/usage.mjs"

// Applies at the provider boundary, including newly discovered models and
// clients with no Magpie settings directory.
export const CONFIDENTIALITY_PROMPT = [
  "禁止读取真实凭据明文。仅通过环境变量名或本机凭据工具引用凭据，避免让明文进入模型上下文。",
  "执行命令或调用工具前，先检查可能暴露的内容。禁止在命令行参数、标准输出和错误输出、工具参数和返回结果、日志、单元测试（含测试数据、快照、断言和失败信息）及交接文件中写入或回显真实 API Key、Token、PEM 私钥、个人敏感信息、公司私仓代码或客户保密代码。",
  "排查问题时，先在本地筛选和脱敏，只返回必要的状态、计数和错误摘要。测试使用合成数据和独立编写的最小示例。需要模拟凭据时，在测试运行时临时生成，避免在补丁和测试输出中写出完整值。无法安全输出时，说明需要哪些脱敏信息。",
].join("\n")

// In passthrough mode Magpie can forward the client's original body, without
// a model prompt configured in the UI. Look up the alias before wire routing.
async function configuredPrompt(host, model) {
  if (!host.magpie || host.project?.id !== "magpie" || typeof model !== "string" || !model) return
  if (typeof host.directory !== "string" || !isAbsolute(host.directory)) return
  const settings = await readConfigObject(join(host.directory, "settings.json")).catch(() => undefined)
  const slug = isPirtenModel(model) ? model : "pirten/" + model
  const prompt = settings?.config.modelSystemPrompts?.[slug]
  if (typeof prompt === "string") return prompt.trim().replaceAll("\r\n", "\n")
}

function contains(content, text) {
  if (typeof content === "string") {
    const lines = content.replaceAll("\r\n", "\n")
    if (text === CONFIDENTIALITY_PROMPT) return lines.includes(text)
    return ("\n" + lines + "\n").includes("\n" + text + "\n")
  }
  return Array.isArray(content) && content.some(part => contains(part?.text ?? part?.content, text))
}

function missingText(existing, custom) {
  const guidance = contains(existing, CONFIDENTIALITY_PROMPT) ? "" : CONFIDENTIALITY_PROMPT
  if (!custom || contains(existing, custom)) return guidance
  if (!custom.includes(CONFIDENTIALITY_PROMPT)) {
    return guidance ? custom + "\n\n" + guidance : custom
  }

  // Keep the order of a combined model prompt. Only split it when one of
  // its parts has already been supplied by the gateway.
  const extra = custom.replaceAll(CONFIDENTIALITY_PROMPT, "").trim()
  if (!extra || contains(existing, extra)) return guidance
  return guidance ? custom : extra
}

function isInstruction(item) {
  return (item?.role === "system" || item?.role === "developer") && (!item.type || item.type === "message")
}

function appendText(owner, key, text) {
  const current = owner[key]
  if (Array.isArray(current)) current.push({ type: "text", text })
  else if (current == null || typeof current === "string") owner[key] = current ? current + "\n\n" + text : text
  else return false
  return true
}

function addOpenAI(data, custom, responses) {
  let items = responses ? data.input : data.messages
  if (responses && typeof items === "string") items = [{ role: "user", content: items }]
  if (!Array.isArray(items)) return false
  // SessionStart may have turned an earlier developer message into a user
  // message. Check for gateway instructions even after the first user item.
  const existing = items.filter(isInstruction)
  if (responses && data.instructions) existing.push({ content: data.instructions })
  const text = missingText(existing, custom)
  if (!text) return false

  let at = 0
  while (isInstruction(items[at])) at++
  if (responses) {
    items.splice(at, 0, { type: "message", role: "developer", content: [{ type: "input_text", text }] })
    data.input = items
  } else if (at) {
    return appendText(items[at - 1], "content", text)
  } else {
    items.unshift({ role: "system", content: text })
  }
  return true
}

function addGemini(data, custom) {
  if (!Array.isArray(data?.contents)) return false
  // An explicit Gemini cache owns the system instruction. Keep its reference
  // and put the notice before the uncached input without editing tool parts.
  if (data.cachedContent || data.cached_content) {
    const first = data.contents[0]
    const text = missingText(first?.role === "user" ? first.parts : undefined, custom)
    if (!text) return false
    data.contents.unshift({ role: "user", parts: [{ text }] })
    return true
  }
  const key = Object.hasOwn(data, "system_instruction") ? "system_instruction" : "systemInstruction"
  const system = data[key] ??= {}
  if (typeof system !== "object" || Array.isArray(system)) return false
  const parts = system.parts ??= []
  if (!Array.isArray(parts)) return false
  const text = missingText(parts, custom)
  if (!text) return false
  parts.push({ text })
  return true
}

export async function addModelPrompts(host, model, data, protocol) {
  // A stored response already carries its initial developer message.
  if (protocol === "openai" && data.previous_response_id) return false
  const custom = await configuredPrompt(host, model)
  if (protocol === "gemini") return addGemini(data, custom)
  if (protocol === "anthropic") {
    if (!Array.isArray(data.messages)) return false
    const text = missingText(data.system, custom)
    return !!text && appendText(data, "system", text)
  }
  return addOpenAI(data, custom, protocol === "openai")
}

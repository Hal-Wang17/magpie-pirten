import { createHash } from "node:crypto"
import { WebError } from "./routes.mjs"

const sdk = { openai: "@ai-sdk/openai", anthropic: "@ai-sdk/anthropic", gemini: "@ai-sdk/google" }
const allowedModel = /^[a-zA-Z0-9][a-zA-Z0-9_./:+-]{0,159}$/

export function savedRoutes(auth) {
  const routes = auth?.pirten?.routes
  if (!Array.isArray(routes)) return []
  return routes.filter(route => route && typeof route.id === "string" && typeof route.key === "string" && route.key)
}

export function protocolOf(model, route = {}) {
  const id = String(model?.id ?? model ?? "").replace(/^models\//, "").toLowerCase()
  const platform = String(route.platform ?? "").toLowerCase()
  if (/^(?:google\/)?gemini/.test(id) || /gemini|google/.test(platform)) return "gemini"
  if (/^(?:anthropic\/)?claude/.test(id) || /anthropic|claude/.test(platform)) return "anthropic"
  return "openai"
}

export function clientRestrictions(route) {
  const explicit = route.clients
  if (Array.isArray(explicit) && explicit.length) return explicit
  const name = route.name ?? ""
  if (!/限|only/i.test(name)) return []
  const clients = []
  if (/gemini\s*cli/i.test(name)) clients.push("gemini")
  if (/open\s*code/i.test(name)) clients.push("opencode")
  if (/claude\s*code/i.test(name)) clients.push("claude")
  if (/codex/i.test(name)) clients.push("codex")
  return clients
}

function selectedModels(body, key) {
  const items = body?.data ?? body?.models
  if (!Array.isArray(items)) return []
  return items.flatMap(item => {
    const id = String(item?.id ?? item?.name ?? "").replace(/^models\//, "")
    if (!allowedModel.test(id) || id.includes(key)) return []
    const result = { id }
    for (const field of ["context_window", "max_output_tokens", "inputTokenLimit", "outputTokenLimit"]) {
      if (Number.isSafeInteger(item[field]) && item[field] > 0) result[field] = item[field]
    }
    return [result]
  })
}

export async function discoverModels(routes, baseUrl, fetchImpl, signal) {
  const result = []
  for (const route of routes) {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(8_000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const headers = { authorization: "Bearer " + route.key, accept: "application/json" }
      let response = await fetchImpl(baseUrl.replace(/\/$/, "") + "/models", { headers, signal: stop, redirect: "manual" })
      if ([404, 405].includes(response.status) && protocolOf("", route) === "gemini") {
        await response.body?.cancel()
        response = await fetchImpl(new URL("/v1beta/models", baseUrl), {
          headers: { ...headers, "x-goog-api-key": route.key }, signal: stop, redirect: "manual",
        })
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new WebError("模型目录暂时不可用")
      }
      const models = selectedModels(await response.json(), route.key)
      if (!models.length) throw new WebError("线路没有返回可用模型")
      result.push({ ...route, models })
    } catch {
      signal?.throwIfAborted()
      // Keep a previously verified directory across a temporary listing error.
      result.push(route)
    }
  }
  return result
}

export function modelRoutes(routes) {
  const entries = new Map()
  for (const route of routes) {
    for (const model of route.models ?? []) {
      if (!allowedModel.test(model?.id)) continue
      const alias = entries.has(model.id) ? model.id + "@" + route.id.slice(0, 12) : model.id
      entries.set(alias, { model, route, id: alias, protocol: protocolOf(model, route) })
    }
  }
  return entries
}

export function nativeCatalog(routes, baseUrl) {
  const result = {}
  for (const [id, entry] of modelRoutes(routes)) {
    const { model, route, protocol } = entry
    const npm = sdk[protocol]
    const url = protocol === "gemini" ? new URL("/v1beta", baseUrl).href : baseUrl
    const gpt = model.id === "gpt-6.3-astra"
    const context = gpt ? 250_000 : model.context_window ?? model.inputTokenLimit ?? 0
    const output = model.max_output_tokens ?? model.outputTokenLimit ?? (gpt ? 128_000 : 0)
    const rate = Number.isFinite(route.rate) ? " · " + route.rate + "×" : ""
    result[id] = {
      id, name: model.id + " · " + route.name + rate,
      api: { id, url, npm }, provider: { api: url, npm },
      limit: { context, output }, reasoning: true, tool_call: true,
      modalities: { input: ["text"], output: ["text"] },
      capabilities: { reasoning: true, toolcall: true, input: { text: true }, output: { text: true } },
      ...(Number.isFinite(route.rate) ? { rate: route.rate } : {}),
    }
  }
  return result
}

export function routingStamp(routes) {
  return createHash("sha256").update(JSON.stringify(routes)).digest("hex")
}

export function selectedRoute(auth, model, path, listedRoutes = savedRoutes(auth)) {
  const routes = listedRoutes
  if (!routes.length) return
  const selected = modelRoutes(routes).get(model)
  if (!selected) throw new WebError("当前账号未提供此模型的线路，请刷新模型列表或重新登录")
  const protocol = /\/models\/[^?]+:(?:streamGenerateContent|generateContent|countTokens)$/.test(path)
    ? "gemini" : /\/messages\/?$/.test(path) ? "anthropic" : /\/chat\/completions\/?$/.test(path) ? "chat" : "openai"
  if (selected.protocol !== protocol) throw new WebError("此模型需要使用其原生协议，请刷新模型列表并选择对应模型")
  return selected
}

export function checkClient(route, headers) {
  const permitted = clientRestrictions(route)
  if (!permitted.length) return
  let agent = headers.get("x-magpie-caller-agent") || headers.get("user-agent") || ""
  try { agent = decodeURIComponent(agent) } catch {}
  const name = agent.toLowerCase()
  const matched = permitted.some(client => client === "gemini" ? /gemini/.test(name)
    : client === "opencode" ? /open.?code/.test(name)
    : client === "claude" ? /claude/.test(name) : /codex/.test(name))
  if (!matched) throw new WebError("此线路仅支持 " + permitted.join(" / ") + "，请使用官网支持的客户端")
}

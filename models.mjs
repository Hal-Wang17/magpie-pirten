import { createHash } from "node:crypto"
import { WebError } from "./routes.mjs"

const sdk = { openai: "@ai-sdk/openai", anthropic: "@ai-sdk/anthropic", gemini: "@ai-sdk/google" }
const allowedModel = /^[a-zA-Z0-9][a-zA-Z0-9_./:+-]{0,159}$/

export function savedRoutes(auth) {
  const routes = auth?.pirten?.routes
  if (!Array.isArray(routes)) return []
  return routes.filter(route => route && typeof route.id === "string" && typeof route.key === "string" && route.key)
}

// A group's marketing name can be the only protocol hint on older logins.
function groupProtocol(route) {
  const label = String(route.name ?? "")
  if (/gemini|\bneon\b/i.test(label)) return "gemini"
  if (/anthropic|claude/i.test(label)) return "anthropic"
  if (/openai|\bgpt\b/i.test(label)) return "openai"
  const platform = String(route.platform ?? "").toLowerCase()
  if (platform === "google") return "gemini"
  return Object.hasOwn(sdk, platform) ? platform : undefined
}

function modelProtocol(id) {
  if (/^(?:google\/)?gemini/i.test(id)) return "gemini"
  if (/^(?:anthropic\/)?claude/i.test(id)) return "anthropic"
  if (/^(?:openai\/)?(?:gpt-|o\d)/i.test(id)) return "openai"
}

export function protocolOf(model, route = {}) {
  const id = String(model?.id ?? model ?? "").replace(/^models\//, "")
  return modelProtocol(id) ?? groupProtocol(route) ?? "openai"
}

export function publicModels(items) {
  if (!Array.isArray(items)) return []
  const models = new Map()
  for (const item of items) {
    const id = item?.name
    if (typeof id !== "string" || !allowedModel.test(id) || !modelProtocol(id)) continue
    const model = { id }
    if (["healthy", "unstable", "degraded", "unhealthy", "offline", "down"].includes(item.status)) model.status = item.status
    for (const field of ["ttft_ms", "speed"]) {
      if (Number.isFinite(item[field]) && item[field] >= 0) model[field] = item[field]
    }
    for (const field of ["degraded_1h", "normal_1h"]) {
      const ratio = item[field]
      if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) model[field] = ratio
    }
    if (Number.isSafeInteger(item.samples) && item.samples >= 0) model.samples = item.samples
    models.set(id, model)
  }
  return [...models.values()]
}

// A public health reading is a candidate only for an imported matching group.
// Never expand a key's explicit allowlist or infer access for an unknown group.
export function matchStatusModels(routes, metrics = []) {
  if (!metrics.length) return routes
  return routes.map(route => {
    if (route.modelSource === "denied" || (route.models?.length && route.modelSource !== "status")) return route
    const protocol = groupProtocol(route)
    if (!protocol) return route
    const neon = protocol === "gemini" && /\bneon\b/i.test(route.name)
    const models = metrics.filter(({ id }) => modelProtocol(id) === protocol &&
      (!neon || /(?:^|-)neon(?:-|$)/i.test(id)) && !id.includes(route.key)).map(({ id }) => ({ id }))
    if (!models.length) return route
    return { ...route, models, modelSource: "status" }
  })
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

function selectedModels(body, route) {
  const data = body?.data ?? body
  const items = Array.isArray(data) ? data : data?.models ?? data?.items
  if (!Array.isArray(items)) return []
  const protocol = groupProtocol(route)
  const models = new Map()
  for (const item of items) {
    const id = String(typeof item === "string" ? item : item?.id ?? item?.name ?? "").replace(/^models\//, "")
    if (!allowedModel.test(id) || id.includes(route.key)) continue
    const family = modelProtocol(id)
    if (protocol && family && family !== protocol) continue
    const model = { id }
    for (const field of ["context_window", "max_output_tokens", "inputTokenLimit", "outputTokenLimit"]) {
      if (Number.isSafeInteger(item[field]) && item[field] > 0) model[field] = item[field]
    }
    models.set(id, model)
  }
  return [...models.values()]
}

async function discoverRoute(route, baseUrl, fetchImpl, signal) {
  const common = baseUrl.replace(/\/$/, "") + "/models"
  const google = new URL("/v1beta/models", baseUrl).href
  const protocol = groupProtocol(route)
  const endpoints = protocol === "gemini" ? [google, common] : route.id === "single" ? [common, google] : [common]
  const headers = { authorization: "Bearer " + route.key, accept: "application/json" }
  for (const url of endpoints) {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(4_000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const response = await fetchImpl(url, {
        headers: url === google ? { ...headers, "x-goog-api-key": route.key } : headers,
        signal: stop, redirect: "manual", credentials: "omit",
      })
      if (!response.ok) {
        await response.body?.cancel()
        if (response.status === 401 || (response.status === 403 && response.headers.get("content-type")?.includes("json"))) {
          return { ...route, models: [], modelSource: "denied" }
        }
        if (response.status === 429) break
        continue
      }
      const models = selectedModels(await response.json(), route)
      if (models.length) {
        const { modelSource, ...rest } = route
        return { ...rest, models }
      }
    } catch {
      signal?.throwIfAborted()
    }
  }
  // A short outage must not erase a previously verified directory.
  return route
}

export async function discoverModels(routes, baseUrl, fetchImpl, signal) {
  const listed = []
  // Keep listing requests within the default account concurrency of two.
  for (let i = 0; i < routes.length; i += 2) {
    const pair = routes.slice(i, i + 2).map(route => discoverRoute(route, baseUrl, fetchImpl, signal))
    listed.push(...await Promise.all(pair))
  }
  signal?.throwIfAborted()
  return listed
}

export function modelRoutes(routes) {
  const entries = new Map()
  for (const route of routes) {
    if (route.modelSource === "denied" || !Array.isArray(route.models)) continue
    for (const model of route.models) {
      if (typeof model?.id !== "string" || !allowedModel.test(model.id)) continue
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

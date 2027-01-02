import { createHash } from "node:crypto"
import { WebError } from "./routes.mjs"

export const CONTEXT_WINDOW = 250_000
export const GEMINI_CONTEXT_WINDOW = 1_000_000

export function contextWindowFor(protocol, limits) {
  if (protocol === "gemini") return limits?.gemini.inputTokens ?? GEMINI_CONTEXT_WINDOW
  return limits?.gpt.inputTokens ?? CONTEXT_WINDOW
}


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

export const tierLabels = Object.freeze({
  S: "S 档", A: "A 档", B: "B 档", C: "C 档", new: "待定档", paused: "暂停续额",
})

export function qualityTier(summary) {
  const info = summary?.quality_tier
  if (info?.active === false) return
  const tier = typeof info === "string" ? info : info?.tier ?? summary?.tier
  if (typeof tier === "string" && Object.hasOwn(tierLabels, tier)) return tier
}

// This function is also serialized into Chrome. Keep its helpers local and
// pass only per-tier figures and the last hour of three-minute samples.
export function tierMetrics(model, updatedAt) {
  if (model?.service || !model?.tiers) return
  const isRatio = n => Number.isFinite(n) && n >= 0 && n <= 1
  const isCount = n => Number.isSafeInteger(n) && n >= 0
  const stepMs = 3 * 60_000
  const slots = 20
  // Pirten timestamps a bucket at its start and publishes completed buckets.
  const end = typeof updatedAt === "string" ? Math.floor(Date.parse(updatedAt) / stepMs) : NaN

  function trendPoints(series) {
    if (!Array.isArray(series)) return
    const points = new Map()
    let newest = -Infinity
    for (const point of series) {
      if (typeof point?.at !== "string") continue
      const slot = Date.parse(point.at) / stepMs
      if (!Number.isInteger(slot)) continue
      if (Number.isFinite(end) && (slot < end - slots || slot >= end)) continue
      const samples = isCount(point.samples) ? point.samples : null
      const value = samples > 0 && isRatio(point.value) ? point.value : null
      if (value !== null || !points.has(slot)) points.set(slot, { samples, value })
      newest = Math.max(newest, slot)
    }
    if (!points.size) return
    // Keep gaps in place. The second pass in the plugin receives the same
    // time grid from Chrome, without the original response's updated_at.
    const first = (Number.isFinite(end) ? end : newest + 1) - slots
    return Array.from({ length: slots }, (_, i) => {
      const slot = first + i
      const point = points.get(slot)
      return { at: new Date(slot * stepMs).toISOString(), samples: point?.samples ?? null, value: point?.value ?? null }
    })
  }

  const result = {}
  for (const name of ["S", "A", "B", "C", "new"]) {
    const source = model.tiers[name]
    if (!source || typeof source !== "object") continue
    const metrics = {}
    for (const field of ["degraded_1h", "normal_1h"]) {
      const ratio = source[field]
      if (isRatio(ratio)) metrics[field] = ratio
    }
    if (isCount(source.samples)) metrics.samples = source.samples
    const trend = trendPoints(source.trend)
    if (trend) metrics.trend = trend
    if (Object.keys(metrics).length) result[name] = metrics
  }
  if (Object.keys(result).length) return result
}

export function publicModels(items, updatedAt) {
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
    const tiers = tierMetrics(item, updatedAt)
    if (tiers) model.tiers = tiers
    models.set(id, model)
  }
  return [...models.values()]
}

// Older logins may contain guesses from the public status page. Only a
// successful directory lookup stores models without a source marker.
export function listedModels(route) {
  return !route.modelSource && Array.isArray(route.models) ? route.models : []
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
  if (body?.error || body?.success === false) return []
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
  const { modelSource, ...base } = route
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
      if (models.length) return { ...base, models }
    } catch {
      signal?.throwIfAborted()
    }
  }
  return { ...base, models: [] }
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
    for (const model of listedModels(route)) {
      if (typeof model?.id !== "string" || !allowedModel.test(model.id)) continue
      const alias = entries.has(model.id) ? model.id + "@" + route.id.slice(0, 12) : model.id
      entries.set(alias, { model, route, id: alias, protocol: protocolOf(model, route) })
    }
  }
  return entries
}

export function nativeCatalog(routes, baseUrl, limits) {
  const result = {}
  for (const [id, entry] of modelRoutes(routes)) {
    const { model, route, protocol } = entry
    const npm = sdk[protocol]
    const url = protocol === "gemini" ? new URL("/v1beta", baseUrl).href : baseUrl
    const output = model.max_output_tokens ?? model.outputTokenLimit ?? (model.id === "gpt-6.3-astra" ? 128_000 : 0)
    const rate = Number.isFinite(route.rate) ? " · " + route.rate + "×" : ""
    result[id] = {
      id, name: model.id + " · " + route.name + rate,
      api: { id, url, npm }, provider: { api: url, npm },
      limit: { context: contextWindowFor(protocol, limits), output }, reasoning: true, tool_call: true,
      // Codex V1 sends subagent tasks as text across Pirten routes.
      multiAgentVersion: "v1",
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

export function modelEndpoint(path) {
  if (/\/responses\/?$/.test(path)) return { protocol: "openai" }
  if (/\/messages\/?$/.test(path)) return { protocol: "anthropic" }
  if (/\/chat\/completions\/?$/.test(path)) return { protocol: "chat" }
  const gemini = path.match(/\/models\/(.+):(streamGenerateContent|generateContent|countTokens)\/?$/)
  if (gemini) return { protocol: "gemini", pathModel: gemini[1], countTokens: gemini[2] === "countTokens" }
  return {}
}

export function selectedRoute(auth, model, path, listedRoutes = savedRoutes(auth)) {
  const routes = listedRoutes
  if (!routes.length) return
  const selected = modelRoutes(routes).get(model)
  if (!selected) throw new WebError("当前账号未提供此模型的线路，请刷新模型列表或重新登录")
  const { protocol = "openai" } = modelEndpoint(path)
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

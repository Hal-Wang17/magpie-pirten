import { modelRecordCount, packHistory, TURN_MARGIN } from "./history.mjs"
import { createLimitStore, limitScope, turnFeedback } from "./turn-limits.mjs"
import { hasOutput, inspectStream } from "./stream-limits.mjs"

export const PROVIDER = "pirten"
export const DISPLAY_NAME = "Pirten 开发者计划"
const MODEL = "gpt-6.3-astra"
const SDK = "@ai-sdk/openai"
const WEBSITE = "https://free.pirten.com/"
const KEYS_URL = WEBSITE + "contribute"
const API = WEBSITE + "v1"

function modelCatalog(baseUrl) {
  return {
    [MODEL]: {
      id: MODEL,
      name: "GPT-6.3 Astra",
      api: { id: MODEL, url: baseUrl, npm: SDK },
      provider: { npm: SDK, api: baseUrl },
      limit: { context: 1050000, output: 128000 },
      reasoning: true,
      tool_call: true,
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        reasoning: true, temperature: false, attachment: false, toolcall: true,
        input: { text: true }, output: { text: true },
      },
    },
  }
}

function keyOf(auth) {
  const key = auth?.key ?? auth?.access
  return typeof key === "string" ? key.trim() : ""
}

function parseBody(source) {
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) source = new TextDecoder().decode(source)
  if (typeof source !== "string") return
  try { return JSON.parse(source) } catch { return undefined }
}

function count(input, metric) {
  return metric === "model" ? modelRecordCount(input) : input.filter(item => item?.role === "user").length
}

async function inspectResponse(upstream, remember, peek) {
  const contentType = upstream.headers.get("content-type") ?? ""
  if (/^text\/event-stream\b/i.test(contentType)) return inspectStream(upstream, remember, { peek })
  if (upstream.ok && !/json/i.test(contentType)) return { response: upstream }
  const data = await upstream.clone().json().catch(() => undefined)
  const feedback = turnFeedback(data)
  if (feedback) await remember(feedback)
  return { response: upstream, feedback: hasOutput(data) ? undefined : feedback }
}

async function sendResponses(original, source, send, cache, url, key, signal) {
  const scopes = {
    user: limitScope(url, key, original.model ?? MODEL, "user"),
    model: limitScope(url, key, original.model ?? MODEL, "model"),
  }
  const packed = async () => {
    const [user, model] = await Promise.all([cache.get(scopes.user), cache.get(scopes.model)])
    return packHistory(original.input, { user, model })
  }
  let input = await packed()
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    const sent = input
    const remember = async feedback => {
      if (feedback.metric === "user") return cache.remember(scopes.user, "user", feedback.limit)
      let ceiling = feedback.limit
      if (ceiling === undefined) {
        const sentModels = modelRecordCount(sent)
        if (!sentModels) return
        ceiling = Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2)
      }
      await cache.remember(scopes.model, "model", Math.max(0, ceiling - TURN_MARGIN))
    }
    const body = sent === original.input ? source : JSON.stringify({ ...original, input: sent })
    const upstream = await send(body)
    const { response, feedback } = await inspectResponse(upstream, remember, attempt === 0)
    if (attempt || !feedback || signal?.aborted) return response
    input = await packed()
    if (count(input, feedback.metric) >= count(sent, feedback.metric)) return response
    await response.body?.cancel().catch(() => {})
  }
}

export const PirtenPlugin = async (input = {}, options = {}) => {
  const fetchImpl = options.fetch ?? input.fetch ?? globalThis.fetch
  const baseUrl = new URL(options.baseUrl ?? API).href.replace(/\/+$/, "")
  const origin = new URL(baseUrl).origin
  const cache = createLimitStore(input.directory)
  const models = async () => modelCatalog(baseUrl)
  const packingEnabled = () => {
    const flag = options.history_packing ?? options.historyPacking ??
      input.magpie?.options?.(PROVIDER)?.history_packing ?? input.magpie?.option?.(PROVIDER, "history_packing")
    return flag !== false
  }

  async function loader(getAuth) {
    const apiKey = keyOf(await getAuth())
    if (!apiKey) return {}
    return {
      apiKey,
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), baseUrl + "/")
        if (url.origin !== origin) throw new Error("Pirten API Key 只能用于指定的 API 站点")
        const key = keyOf(await getAuth())
        if (!key) throw new Error("请重新登录 Pirten 开发者计划")
        const headers = new Headers(init.headers ?? request?.headers)
        for (const name of ["x-api-key", "x-goog-api-key", "cookie", "new-api-user", "content-length"]) headers.delete(name)
        headers.set("authorization", "Bearer " + key)
        const signal = init.signal ?? request?.signal
        const method = init.method ?? request?.method ?? (init.body == null ? "GET" : "POST")
        const settings = { ...init, method, signal, headers, redirect: "manual" }
        if (method.toUpperCase() !== "POST" || !/\/responses\/?$/.test(url.pathname) ||
            !packingEnabled() || /multipart/i.test(headers.get("content-type"))) {
          return fetchImpl(request ?? url, settings)
        }
        signal?.throwIfAborted()
        const source = init.body ?? (request?.body ? await request.clone().arrayBuffer() : undefined)
        const original = parseBody(source)
        if (!Array.isArray(original?.input)) return fetchImpl(request ?? url, settings)
        if (!headers.has("content-type")) headers.set("content-type", "application/json")
        const send = body => fetchImpl(url, { ...settings, body })
        return sendResponses(original, source, send, cache, url, key, signal)
      },
    }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: DISPLAY_NAME,
        website: WEBSITE,
        keysUrl: KEYS_URL,
        npm: SDK,
        api: baseUrl,
        models: await models(),
      }
    },
    auth: {
      provider: PROVIDER,
      maxConcurrency: 2,
      options: [{
        key: "history_packing",
        label: "长会话历史封装",
        description: "遇到输入轮数限制时，合并早期记录并在输出前重试一次。累计调用达上限时请新开会话。",
        default: true,
        placement: "top",
      }],
      loader,
      methods: [{
        type: "api",
        label: "Pirten API Key 登录",
        prompts: [{
          type: "password",
          key: "apiKey",
          message: `请输入在 ${KEYS_URL} 签约后生成的 API Key。仅用于个人非敏感编程，脱敏对话按授权用于训练、评测和商业许可。`,
        }],
        async authorize(values = {}, { signal } = {}) {
          if (signal?.aborted) return { type: "failed", error: "已取消登录" }
          const key = keyOf({ key: values.apiKey })
          if (!/^[!-~]+$/.test(key)) return { type: "failed", error: "请填写有效的 Pirten API Key" }
          return { type: "success", key, access: key }
        },
      }],
    },
    provider: { id: PROVIDER, localModels: true, models },
  }
}

export default PirtenPlugin

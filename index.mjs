import { isDesktopMessage } from "./plugins/pirten-handoff/messages.mjs"
import { handoffManager } from "./plugins/pirten-handoff/registration.mjs"
import { isPirtenModel } from "./plugins/pirten-handoff/usage.mjs"
import { webAccount } from "./account.mjs"
import { accountRowVisibility } from "./overview.mjs"
import { accountQueues, DEFAULT_CONCURRENCY, storedLimit } from "./concurrency.mjs"
import { syncGatewayLimit } from "./gateway-limits.mjs"
import { codexWindow, sendInWindow } from "./codex-window.mjs"
import { parsePayload, redactRequest, redactionOptions } from "./redaction.mjs"
import { CONTEXT_WINDOW, checkClient, discoverModels, listedModels, nativeCatalog, routingStamp, savedRoutes, selectedRoute } from "./models.mjs"

export { CONTEXT_WINDOW }
export const PROVIDER = "pirten"
export const DISPLAY_NAME = "Pirten开发者计划"
const MODEL = "gpt-6.3-astra"
const SDK = "@ai-sdk/openai"
const WEBSITE = "https://free.pirten.com/"
const KEYS_URL = WEBSITE + "contribute"
const API = WEBSITE + "v1"
const DAILY_QUOTA_EXHAUSTED = /(?:今日|今天|每日|当日)的?(?:免费)?额度(?:已经?)?(?:用完|用尽|耗尽)/

function keyOf(auth) {
  const key = auth?.key ?? auth?.access
  return typeof key === "string" ? key.trim() : ""
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function readQuotaError(response) {
  // Limit the copy even when the upstream omits Content-Length or compresses the body.
  const limit = 64 * 1024
  if (Number(response.headers.get("content-length")) > limit) return
  const reader = response.clone().body.getReader()
  const chunks = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) return new Blob(chunks).text()
    size += value.byteLength
    if (size > limit) {
      // Cancellation of a tee can wait for the original body to be consumed.
      reader.cancel().catch(() => {})
      return
    }
    chunks.push(value)
  }
}

async function withQuotaReset(response) {
  if (response?.status !== 429 || !response.body) return response
  const { headers, status, statusText } = response
  if (/^text\/event-stream/i.test(headers.get("content-type"))) return response
  for (const [name, value] of headers) {
    const rateLimitReset = name.includes("ratelimit") && name.includes("reset")
    if (value && (name === "retry-after" || name === "retry-after-ms" || rateLimitReset)) return response
  }

  const received = Date.now()
  const text = await readQuotaError(response).catch(() => undefined)
  if (!text) return response
  const data = parseJson(text) ?? { error: { message: text } }
  const detail = data.error ?? data
  if (typeof detail.message !== "string" || !DAILY_QUOTA_EXHAUSTED.test(detail.message)) return response
  if ([detail, data].some(item => item.resets_at || item.resets_in_seconds)) return response

  const dayMs = 86_400_000
  const offsetMs = 8 * 3_600_000 // Beijing is UTC+8 year-round.
  const midnight = (Math.floor((received + offsetMs) / dayMs) + 1) * dayMs - offsetMs
  // Magpie caps Retry-After at one hour, but honors a quota's absolute resets_at.
  detail.resets_at = midnight / 1000
  const updated = new Headers(headers)
  updated.set("retry-after", new Date(midnight).toUTCString())
  updated.set("content-type", "application/json; charset=utf-8")
  updated.delete("content-length")
  updated.delete("content-encoding")
  return Response.json(data, { status, statusText, headers: updated })
}

function isCompaction(metadata) {
  const value = typeof metadata === "string" ? parseJson(metadata) : metadata
  return value?.request_kind === "compaction" || ["auto", "manual"].includes(value?.compaction?.trigger)
}

function unsupportedCompaction() {
  return Response.json({
    error: {
      type: "invalid_request_error", code: "pirten_compaction_unsupported",
      message: "Pirten 不支持上下文压缩，插件已在本地拦截此请求。请新开会话继续。",
    },
  }, { status: 400 })
}

function setHandoffRoles(input) {
  if (!Array.isArray(input)) return false
  let changed = false
  for (const item of input) {
    if (item?.role !== "developer" || (item.type && item.type !== "message")) continue
    const content = item.content
    const part = Array.isArray(content) && content.length === 1 ? content[0] : undefined
    const text = part?.type === "input_text" ? part.text : content
    if (!isDesktopMessage(text)) continue
    item.role = "user"
    changed = true
  }
  return changed
}

function jsonBody(headers) {
  const mediaType = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  return !mediaType || mediaType === "text/plain" || mediaType.endsWith("/json") || mediaType.endsWith("+json")
}

// Routing, Codex handoff and redaction share a single read. A stream supplied
// in init can only be consumed once, so retain its bytes even on a no-op.
async function readModelBody(request, init, signal, redact) {
  let body = init.body ?? request?.clone().body
  if (body instanceof ReadableStream) {
    const stream = signal ? body.pipeThrough(new TransformStream(), { signal }) : body
    body = new Uint8Array(await new Response(stream).arrayBuffer())
    init = { ...init, body }
  }
  if (body instanceof Blob) body = await body.text()
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) body = new TextDecoder().decode(body)
  signal?.throwIfAborted()
  const data = parsePayload(body)
  if (redact && data === undefined && typeof body === "string" && /^\s*[[{]/.test(body)) {
    // Don't forward a truncated JSON request that we couldn't inspect.
    return Response.json({ error: {
      type: "invalid_request_error", code: "pirten_invalid_json",
      message: "Pirten 请求正文脱敏失败，请检查客户端发送的 JSON 是否完整。",
    } }, { status: 400 })
  }
  return { init, data }
}

function prepareResponses(data, handoffEnabled, auth) {
  // Normal messages and tool results can themselves quote compaction requests.
  if (isCompaction(data?.client_metadata?.["x-codex-turn-metadata"]) ||
      (Array.isArray(data?.input) && data.input.some(item => item?.type === "compaction_trigger"))) {
    return unsupportedCompaction()
  }
  // Codex supplies SessionStart and PostToolUse context as developer messages.
  // Stop feedback already has the user role and carries a native hook envelope.
  // Magpie strips the provider prefix on the wire. A multi-route request
  // has already been checked by selectedRoute, including any route alias.
  const target = isPirtenModel(data?.model) || data?.model === MODEL || savedRoutes(auth).length > 0 ||
    listedModels(auth?.pirten ?? {}).some(model => model?.id === data?.model)
  const changed = handoffEnabled && target && setHandoffRoles(data?.input)
  const management = data?.context_management
  if (Array.isArray(management) && management.some(item => item?.type === "compaction")) {
    const other = management.filter(item => item?.type !== "compaction")
    if (other.length) data.context_management = other
    else delete data.context_management
    return true
  }
  return changed
}

export const PirtenPlugin = async (input = {}, options = {}) => {
  const fetchImpl = options.fetch ?? input.fetch ?? globalThis.fetch
  const baseUrl = new URL(options.baseUrl ?? API).href.replace(/\/+$/, "")
  const origin = new URL(baseUrl).origin
  const directories = new Map()
  const discovered = new Map()
  const queues = accountQueues()

  function option(key) {
    return options[key] ?? input.magpie?.options?.(PROVIDER)?.[key] ?? input.magpie?.option?.(PROVIDER, key)
  }

  async function logRedaction(summary) {
    if (option("redaction_stats") === false) return
    await input.client?.app?.log?.({ body: { service: PROVIDER, level: "info", message: "请求脱敏 · " + summary } })
  }

  // Magpie can refresh the catalog and account statistics in different hosts.
  // Merge our own fields into the current record under its account lock.
  async function saveAccount(auth, fields) {
    const client = input.client?.auth
    if (typeof client?.set !== "function") return
    const path = { id: PROVIDER }
    let locked = false
    async function write(current) {
      locked = true
      if (!current || keyOf(current) !== keyOf(auth) ||
          current.metadata?.pirtenOwner !== auth.metadata?.pirtenOwner ||
          current.metadata?.pirtenProfile !== auth.metadata?.pirtenProfile) return
      if (fields.concurrency) {
        const previous = storedLimit(current)
        if (previous?.at > fields.concurrency.at) return
        const limit = fields.concurrency.limit
        const followUpstream = option("follow_upstream_concurrency") === true
        const native = await syncGatewayLimit(current, limit, options.accountLimit, followUpstream).catch(() => undefined)
        if (native !== undefined && native !== (current.pirten?.gatewayLimit ?? null)) {
          fields.gatewayLimit = native
        } else if (previous?.limit === limit) return
      }
      const pirten = { ...current.pirten, version: 1, ...fields }
      if (pirten.gatewayLimit === null) delete pirten.gatewayLimit
      await client.set({ path, body: { ...current, pirten } })
    }
    if (typeof client.lock === "function") await client.lock({ path }, write)
    // Older hosts only implement auth.set. Keep their catalog save behavior.
    if (!locked && !fields.concurrency) await write(auth)
  }

  async function saveLimit(auth, concurrency) {
    if (!concurrency) return
    try {
      await saveAccount(auth, { concurrency })
    } catch {
      // Keep the live limit and statistics even if Magpie can't persist them.
    }
  }

  async function onQuality(auth, quality) {
    await saveLimit(auth, queues.observe(auth, quality))
  }

  async function models(_provider, { auth, signal, local, refresh } = {}) {
    if (auth?.metadata?.pirtenOwner && keyOf(auth)) {
      queues.queueFor(auth)
      if (!local && (refresh || !auth.pirten?.gatewayLimit)) await saveLimit(auth, storedLimit(auth))
    }
    const routes = savedRoutes(auth)
    const single = !routes.length
    if (single) {
      const key = keyOf(auth)
      if (!key) return {}
      routes.push({ id: "single", name: "API Key", key, models: auth.pirten?.models, modelSource: auth.pirten?.modelSource })
    }
    const stamp = routingStamp(routes)
    const cached = directories.get(stamp)
    if (local) return nativeCatalog(discovered.get(stamp) ?? routes, baseUrl)
    if (!refresh && cached && Date.now() - cached.at < 300_000) return cached.models
    if (!refresh && routes.every(route => listedModels(route).length)) return nativeCatalog(routes, baseUrl)
    const listed = await discoverModels(routes, baseUrl, fetchImpl, signal)
    signal?.throwIfAborted()
    const catalog = nativeCatalog(listed, baseUrl)
    const nextStamp = routingStamp(listed)
    if (nextStamp !== stamp) {
      const fields = single ? { models: listed[0].models, modelSource: listed[0].modelSource } : { routes: listed }
      await saveAccount(auth, fields)
      // Restoring an earlier catalog can reuse a stamp that cached a denial.
      discovered.delete(nextStamp)
      directories.delete(nextStamp)
    }
    discovered.set(stamp, listed)
    directories.set(stamp, { models: catalog, at: Date.now() })
    return catalog
  }
  const web = webAccount({
    fetchImpl, apiOrigin: origin, dashboard: options.dashboard, onQuality,
    showAccountRow: await accountRowVisibility(input),
    accountSlot: () => input.magpie?.account?.(PROVIDER),
    discover: (routes, signal) => discoverModels(routes, baseUrl, fetchImpl, signal),
  })

  function handoffEnabled() {
    return option("auto_handoff") !== false
  }

  // Magpie routes all account cards to the same user-level Codex hooks.
  const handoff = input.project?.id === "magpie" && input.magpie?.cardActions && input.directory
    ? handoffManager(input.directory, handoffEnabled)
    : undefined
  handoff?.watchCatalogs()

  async function usage(getAuth, provider, context) {
    const card = await web.usage(getAuth, provider, context)
    // Only signed-in Pirten cards expose an actions slot. Hooks can change between cached reads.
    if (!handoff || !card.actions) return card
    return { ...card, actions: await handoff.actions() }
  }

  async function action(getAuth, provider, context) {
    const result = await handoff?.action(context.id, context.signal)
    return result ?? web.action(getAuth, provider, context)
  }

  async function loader(getAuth) {
    const initial = await getAuth()
    const apiKey = keyOf(initial)
    if (!apiKey) return {}
    queues.queueFor(initial)
    return {
      apiKey,
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), baseUrl + "/")
        if (url.origin !== origin) throw new Error("Pirten API Key 只能用于指定的 API 站点")
        const auth = await getAuth()
        let key = keyOf(auth)
        if (!key) throw new Error("请重新登录 Pirten开发者计划")
        const headers = new Headers(init.headers ?? request?.headers)
        for (const name of ["x-api-key", "x-goog-api-key", "cookie", "new-api-user", "content-length"]) headers.delete(name)
        const signal = init.signal ?? request?.signal
        const method = init.method ?? request?.method ?? (init.body == null ? "GET" : "POST")
        signal?.throwIfAborted()
        const post = method.toUpperCase() === "POST"
        if (post && /\/responses\/compact\/?$/.test(url.pathname)) return unsupportedCompaction()
        const responses = post && /\/responses\/?$/.test(url.pathname)
        const messages = /\/messages\/?$/.test(url.pathname)
        const pathModel = url.pathname.match(/\/models\/(.+):(?:streamGenerateContent|generateContent|countTokens)$/)?.[1]
        const modelRequest = responses || messages || pathModel || /\/chat\/completions\/?$/.test(url.pathname)
        // Fetch normally takes the media type from a Blob. Keep it when the
        // redacted copy becomes a string, including vendor-specific JSON.
        if (post && modelRequest && !headers.has("content-type") && init.body instanceof Blob && init.body.type) {
          headers.set("content-type", init.body.type)
        }
        if (responses) {
          if (isCompaction(headers.get("x-codex-turn-metadata")) ||
              ["compact", "compaction"].includes(headers.get("x-openai-subagent"))) return unsupportedCompaction()
          if (!headers.has("content-type") && (init.body != null || request?.body) &&
              !(init.body instanceof FormData) && !(init.body instanceof URLSearchParams)) {
            headers.set("content-type", "application/json")
          }
        }
        const routes = post ? savedRoutes(auth) : []
        const json = post && jsonBody(headers)
        const redact = json && modelRequest && option("redact_sensitive") !== false
        let window
        if (routes.length || (json && responses) || redact) {
          const prepared = await readModelBody(request, init, signal, redact)
          if (prepared instanceof Response) return prepared
          init = prepared.init
          const data = prepared.data
          if (responses && data && option("codex_window_strict") === true) {
            // Preserve the requested model alias before selecting its wire model.
            window = codexWindow(headers, data, input.magpie?.account?.(PROVIDER), auth)
          }
          let changed = false
          if (routes.length) {
            const model = data?.model ?? (pathModel ? decodeURIComponent(pathModel) : undefined)
            const route = selectedRoute(auth, model, url.pathname, discovered.get(routingStamp(routes)) ?? routes)
            checkClient(route.route, headers)
            key = route.route.key
            if (model !== route.model.id) {
              if (pathModel) url.pathname = url.pathname.replace(pathModel, encodeURIComponent(route.model.id))
              if (data?.model) {
                data.model = route.model.id
                changed = true
              }
            }
          }
          if (responses && json && data) {
            const result = prepareResponses(data, handoffEnabled(), auth)
            if (result instanceof Response) return result
            changed ||= result
          }
          if (redact && data) {
            const summary = redactRequest(data)
            if (summary) {
              changed = true
              logRedaction(summary).catch(() => {})
            }
          }
          if (changed) {
            if (!headers.has("content-type")) headers.set("content-type", "application/json")
            init = { ...init, body: JSON.stringify(data) }
          }
        }
        url.searchParams.delete("key")
        headers.set("authorization", "Bearer " + key)
        if (messages) {
          headers.set("x-api-key", key)
          if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
        } else if (pathModel) {
          headers.set("x-goog-api-key", key)
        }
        const changedUrl = request && request.url !== url.href
        const outgoing = changedUrl ? new Request(url, request.clone()) : request ?? url
        const send = () => fetchImpl(outgoing, { ...init, method, signal, headers, redirect: "manual" })
        if (!post) return send()
        const enqueue = () => queues.queueFor(auth).send(signal, async () => withQuotaReset(await send()), async () => {
          const current = await getAuth()
          if (keyOf(current) !== keyOf(auth) || current.metadata?.pirtenOwner !== auth.metadata?.pirtenOwner ||
              (savedRoutes(auth).length && !savedRoutes(current).some(route => route.key === key))) {
            throw new Error("排队期间 Pirten 账号或线路已变更，请重新发起请求")
          }
          return storedLimit(current)
        })
        return window ? sendInWindow(window, signal, enqueue) : enqueue()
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
        passthrough: true,
        models: {},
      }
    },
    auth: {
      provider: PROVIDER,
      maxConcurrency: DEFAULT_CONCURRENCY,
      same: web.same,
      usage,
      action,
      options: [
        {
          key: "follow_upstream_concurrency", label: "跟随上游并发", default: false, placement: "top",
          description: "开启后，刷新账号统计会按各网页账号的官网额度设置并发，覆盖手动限额和「不设上限」，也可高于提供商默认值。关闭后按原规则保护手动设置。",
        },
        {
          key: "auto_handoff", label: "Codex 自动交接", default: true, placement: "top",
          description: "在「用量 → 概览」安装交接，在 /hooks 信任后重启 Codex。开启后会自动补齐 Pirten 模型缺失的换窗设置。仅主线程满 80 次成功生成或最近输入 200K tokens 时交接。",
        },
        {
          key: "auto_continue", label: "换窗后自动继续", default: false, placement: "top",
          description: "自动交接开启时生效。关闭后等待你在原聊天输入下一条消息。自动继续可能产生单独判卷的短会话。",
        },
        {
          key: "codex_window_strict", label: "Codex 窗内严格绑定", default: false, placement: "top",
          description: "同一模型在每个 Codex 窗口内只使用首次应答的 Pirten 账号，缺少窗口标识时按会话绑定。要让换窗首轮按路由重新选择，请将 Pirten 的会话保持设为关闭。顺序路由可能再次选中原账号。",
        },
        ...redactionOptions,
      ],
      loader,
      methods: [{
        type: "api",
        label: "Pirten API Key 登录（密钥用量）",
        prompts: [{
          type: "password",
          key: "apiKey",
          message: `请在普通浏览器打开 ${WEBSITE}keys，复制所选线路的 API Key 到此处。新用户请先在 ${KEYS_URL} 签约。仅用于个人非敏感编程，脱敏对话按授权用于训练、评测和商业许可。`,
        }],
        async authorize(values = {}, { signal } = {}) {
          if (signal?.aborted) return { type: "failed", error: "已取消登录" }
          const key = keyOf({ key: values.apiKey })
          if (!/^[!-~]+$/.test(key)) return { type: "failed", error: "请填写有效的 Pirten API Key" }
          return { type: "success", key, access: key }
        },
      }, web.chromeMethod],
    },
    provider: { id: PROVIDER, localModels: true, models },
  }
}

export default PirtenPlugin

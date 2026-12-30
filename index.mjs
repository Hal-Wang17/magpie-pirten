import { isDesktopMessage } from "./plugins/pirten-handoff/messages.mjs"
import { webAccount } from "./account.mjs"
import { accountQueues, DEFAULT_CONCURRENCY, storedLimit } from "./concurrency.mjs"
import { syncGatewayLimit } from "./gateway-limits.mjs"
import { CONTEXT_WINDOW, checkClient, discoverModels, matchStatusModels, nativeCatalog, routingStamp, savedRoutes, selectedRoute } from "./models.mjs"

export { CONTEXT_WINDOW }
export const PROVIDER = "pirten"
export const DISPLAY_NAME = "Pirten开发者计划"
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
      limit: { context: CONTEXT_WINDOW, output: 128000 },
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

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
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

async function prepareResponses(request, init, headers, signal, handoffEnabled) {
  if (isCompaction(headers.get("x-codex-turn-metadata")) ||
      ["compact", "compaction"].includes(headers.get("x-openai-subagent"))) return unsupportedCompaction()
  const mediaType = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  if (mediaType && mediaType !== "text/plain" && !mediaType.endsWith("/json") && !mediaType.endsWith("+json")) return init

  // Codex also carries the turn metadata in the body. Inspect protocol fields
  // only, since normal messages and tool results can quote compaction requests.
  let body = init.body ?? request?.clone().body
  if (body instanceof ReadableStream) {
    const stream = signal ? body.pipeThrough(new TransformStream(), { signal }) : body
    body = new Uint8Array(await new Response(stream).arrayBuffer())
    if (init.body != null) init = { ...init, body }
  }
  if (body instanceof Blob) body = await body.text()
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) body = new TextDecoder().decode(body)
  if (typeof body !== "string" || (!body.includes("compaction") && !body.includes("pirten-handoff"))) return init
  const data = parseJson(body)
  if (isCompaction(data?.client_metadata?.["x-codex-turn-metadata"]) ||
      (Array.isArray(data?.input) && data.input.some(item => item?.type === "compaction_trigger"))) {
    return unsupportedCompaction()
  }
  // Codex supplies SessionStart and PostToolUse context as developer messages.
  // Stop feedback already has the user role and carries a native hook envelope.
  const target = data?.model === MODEL || data?.model === PROVIDER + "/" + MODEL
  const changed = target && handoffEnabled && setHandoffRoles(data.input)
  const management = data?.context_management
  if (Array.isArray(management) && management.some(item => item?.type === "compaction")) {
    const other = management.filter(item => item?.type !== "compaction")
    if (other.length) data.context_management = other
    else delete data.context_management
  } else if (!changed) return init
  return { ...init, body: JSON.stringify(data) }
}

export const PirtenPlugin = async (input = {}, options = {}) => {
  const fetchImpl = options.fetch ?? input.fetch ?? globalThis.fetch
  const baseUrl = new URL(options.baseUrl ?? API).href.replace(/\/+$/, "")
  const origin = new URL(baseUrl).origin
  const directories = new Map()
  const discovered = new Map()
  const queues = accountQueues()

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
        const native = await syncGatewayLimit(current, limit, options.accountLimit).catch(() => undefined)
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

  async function singleKeyModels(auth, signal, refresh) {
    const key = keyOf(auth)
    if (!key) return modelCatalog(baseUrl)
    let route = { id: "single", name: "API Key", key, models: auth.pirten?.models, modelSource: auth.pirten?.modelSource }
    if (refresh) {
      const [listed] = await discoverModels([route], baseUrl, fetchImpl, signal)
      if (listed !== route) await saveAccount(auth, { models: listed.models, modelSource: listed.modelSource })
      route = listed
    }
    if (route.modelSource === "denied") return {}
    return route.models?.length ? nativeCatalog([route], baseUrl) : modelCatalog(baseUrl)
  }

  async function models(_provider, { auth, signal, local, refresh } = {}) {
    if (auth?.metadata?.pirtenOwner && keyOf(auth)) {
      queues.queueFor(auth)
      if (!local && (refresh || !auth.pirten?.gatewayLimit)) await saveLimit(auth, storedLimit(auth))
    }
    const routes = savedRoutes(auth)
    if (!routes.length) return singleKeyModels(auth, signal, refresh && !local)
    const stamp = routingStamp(routes)
    const cached = directories.get(stamp)
    if (local) return nativeCatalog(discovered.get(stamp) ?? routes, baseUrl)
    if (!refresh && cached && Date.now() - cached.at < 300_000) return cached.models
    if (!refresh && routes.every(route => route.models?.length)) return nativeCatalog(routes, baseUrl)
    let listed = await discoverModels(routes, baseUrl, fetchImpl, signal)
    if (listed.some(route => route.modelSource === "status" || (!route.models?.length && route.modelSource !== "denied"))) {
      listed = matchStatusModels(listed, await web.modelStatus(auth, signal))
    }
    signal?.throwIfAborted()
    const catalog = nativeCatalog(listed, baseUrl)
    if (!Object.keys(catalog).length && !listed.some(route => route.modelSource === "denied")) {
      throw new Error("未能获取当前账号的模型目录，请在 Magpie 刷新模型或重新登录")
    }
    const nextStamp = routingStamp(listed)
    if (nextStamp !== stamp) {
      await saveAccount(auth, { routes: listed })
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
    accountSlot: () => input.magpie?.account?.(PROVIDER),
    discover: (routes, signal) => discoverModels(routes, baseUrl, fetchImpl, signal),
  })

  function handoffEnabled() {
    const setting = options.auto_handoff ?? input.magpie?.options?.(PROVIDER)?.auto_handoff
      ?? input.magpie?.option?.(PROVIDER, "auto_handoff")
    return setting !== false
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
        if (post && savedRoutes(auth).length) {
          let source = init.body ?? request?.clone().body
          if (source instanceof ReadableStream) {
            const stream = signal ? source.pipeThrough(new TransformStream(), { signal }) : source
            source = new Uint8Array(await new Response(stream).arrayBuffer())
            init = { ...init, body: source }
          }
          if (source instanceof Blob) source = await source.text()
          if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) source = new TextDecoder().decode(source)
          const data = typeof source === "string" ? parseJson(source) : undefined
          const pathModel = url.pathname.match(/\/models\/(.+):(?:streamGenerateContent|generateContent|countTokens)$/)?.[1]
          const model = data?.model ?? (pathModel ? decodeURIComponent(pathModel) : undefined)
          const route = selectedRoute(auth, model, url.pathname, discovered.get(routingStamp(savedRoutes(auth))) ?? savedRoutes(auth))
          checkClient(route.route, headers)
          key = route.route.key
          if (model !== route.model.id) {
            if (pathModel) url.pathname = url.pathname.replace(pathModel, encodeURIComponent(route.model.id))
            if (data?.model) init = { ...init, body: JSON.stringify({ ...data, model: route.model.id }) }
          }
        }
        url.searchParams.delete("key")
        headers.set("authorization", "Bearer " + key)
        if (/\/messages\/?$/.test(url.pathname)) {
          headers.set("x-api-key", key)
          if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
        } else if (/\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/.test(url.pathname)) {
          headers.set("x-goog-api-key", key)
        }
        if (post && /\/responses\/?$/.test(url.pathname)) {
          if (!headers.has("content-type") && (init.body != null || request?.body) &&
              !(init.body instanceof FormData) && !(init.body instanceof URLSearchParams)) {
            headers.set("content-type", "application/json")
          }
          const prepared = await prepareResponses(request, init, headers, signal, handoffEnabled())
          signal?.throwIfAborted()
          if (prepared instanceof Response) return prepared
          init = prepared
        }
        const changedUrl = request && request.url !== url.href
        const outgoing = changedUrl ? new Request(url, request.clone()) : request ?? url
        const send = () => fetchImpl(outgoing, { ...init, method, signal, headers, redirect: "manual" })
        if (!post) return send()
        return queues.queueFor(auth).send(signal, send, async () => {
          const current = await getAuth()
          if (keyOf(current) !== keyOf(auth) || current.metadata?.pirtenOwner !== auth.metadata?.pirtenOwner ||
              (savedRoutes(auth).length && !savedRoutes(current).some(route => route.key === key))) {
            throw new Error("排队期间 Pirten 账号或线路已变更，请重新发起请求")
          }
          return storedLimit(current)
        })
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
        models: await models(),
      }
    },
    auth: {
      provider: PROVIDER,
      maxConcurrency: DEFAULT_CONCURRENCY,
      same: web.same,
      usage: web.usage,
      action: web.action,
      options: [
        {
          key: "auto_handoff", label: "Codex 自动交接", default: true, placement: "top",
          description: "需启用 Pirten 会话交接插件。达到 80 次成功生成或最近输入 200K tokens 时准备交接，支持换窗和最终验收。",
        },
        {
          key: "auto_continue", label: "换窗后自动继续", default: false, placement: "top",
          description: "自动交接开启时生效。关闭后等待你在原聊天输入下一条消息。自动继续可能产生单独判卷的短会话。",
        },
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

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
      limit: { context: 250000, output: 128000 },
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

export const PirtenPlugin = async (input = {}, options = {}) => {
  const fetchImpl = options.fetch ?? input.fetch ?? globalThis.fetch
  const baseUrl = new URL(options.baseUrl ?? API).href.replace(/\/+$/, "")
  const origin = new URL(baseUrl).origin
  const models = async () => modelCatalog(baseUrl)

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
        if (!key) throw new Error("请重新登录 Pirten开发者计划")
        const headers = new Headers(init.headers ?? request?.headers)
        for (const name of ["x-api-key", "x-goog-api-key", "cookie", "new-api-user", "content-length"]) headers.delete(name)
        headers.set("authorization", "Bearer " + key)
        const signal = init.signal ?? request?.signal
        const method = init.method ?? request?.method ?? (init.body == null ? "GET" : "POST")
        signal?.throwIfAborted()
        if (method.toUpperCase() === "POST" && /\/responses\/?$/.test(url.pathname) &&
            !headers.has("content-type") && (init.body != null || request?.body) &&
            !(init.body instanceof FormData) && !(init.body instanceof URLSearchParams)) {
          headers.set("content-type", "application/json")
        }
        return fetchImpl(request ?? url, { ...init, method, signal, headers, redirect: "manual" })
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

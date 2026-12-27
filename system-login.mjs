import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { once } from "node:events"

export const systemLogin = "system-browser"
const cancel = { type: "failed", error: "已取消登录" }
const timeout = { type: "failed", error: "登录页已过期，请在 Magpie 中重新登录" }
const template = readFileSync(new URL("./login.html", import.meta.url), "utf8")
const form = [
  '<h1>连接 Pirten 到 Magpie</h1>',
  '<p>在官网完成登录验证，复制一把可用的密钥，然后回到此页。</p>',
  '<a href="https://free.pirten.com/keys" target="_blank" rel="noopener noreferrer">打开 Pirten 官网的 API 密钥页 ↗</a>',
  '<form method="post" autocomplete="off">',
  '<label for="apiKey">Pirten API Key</label>',
  '<input id="apiKey" name="apiKey" type="password" autocomplete="off" spellcheck="false" required>',
  '<button type="submit">连接到 Magpie</button>',
  '</form>',
  '<small>密钥直接提交给本机的 Magpie 插件。此页在 5 分钟内有效。</small>',
].join("\n")

function reply(response, status, content) {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    Connection: "close",
  })
  response.end(template.replace("<!-- content -->", content))
}

// Keep the API key in a form body, outside the URL and the terminal's echoed
// authorization code prompt. Only accept the page issued for this sign-in.
async function receive(request, response, address) {
  if (request.headers.host !== address.host || request.url !== address.pathname) {
    return reply(response, 404, "找不到此页面")
  }
  if (request.method === "GET") return reply(response, 200, form)
  if (request.method !== "POST" || request.headers.origin !== address.origin) {
    return reply(response, 403, "此页面仅接受来自本机登录页的提交。")
  }
  const type = request.headers["content-type"]?.split(";", 1)[0]
  const size = Number(request.headers["content-length"])
  if (type !== "application/x-www-form-urlencoded" || !Number.isSafeInteger(size) || size > 4096) {
    return reply(response, 400, "请返回登录页重新提交。")
  }
  let body = ""
  for await (const chunk of request) body += chunk
  const values = new URLSearchParams(body).getAll("apiKey")
  const key = values.length === 1 ? values[0].trim() : ""
  if (!/^[A-Za-z0-9_-]{16,}$/.test(key)) {
    return reply(response, 400, form + '<p role="alert">请从官网复制完整的 API Key。</p>')
  }
  return key
}

export async function startSystemLogin(signal, timeoutMs = 300_000) {
  if (signal?.aborted) return cancel
  let address
  let done = false
  let complete
  const result = new Promise(resolve => { complete = resolve })
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      const key = await receive(request, response, address)
      if (!key) return
      if (done) return reply(response, 410, "此登录页已失效。")
      reply(response, 200, "<h1>密钥已提交</h1><p>请返回 Magpie 查看登录结果。现在可以关闭此页。</p>")
      settle({ type: "success", key, access: key, metadata: { pirtenLogin: systemLogin } })
    } catch {
      if (!response.headersSent) reply(response, 400, "提交失败，请重试。")
    }
  })
  let timer
  const abort = () => settle(cancel)
  function settle(value) {
    if (done) return
    done = true
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
    server.close()
    complete(value)
  }
  const failed = { type: "failed", error: "无法打开本机登录页，请重试或使用 API Key 登录" }
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    server.on("error", () => settle(failed))
    address = new URL("http://127.0.0.1:" + server.address().port + "/" + randomUUID())
  } catch {
    settle(failed)
    return failed
  }
  timer = setTimeout(() => settle(timeout), timeoutMs)
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) {
    abort()
    return cancel
  }
  return {
    method: "auto", url: address.href,
    instructions: "请在系统默认浏览器中打开 Pirten 官网登录，复制 API Key，回到本机连接页粘贴并确认。",
    async callback(_code, { signal: callbackSignal } = {}) {
      if (callbackSignal?.aborted) abort()
      callbackSignal?.addEventListener("abort", abort, { once: true })
      try {
        return await result
      } finally {
        callbackSignal?.removeEventListener("abort", abort)
      }
    },
  }
}

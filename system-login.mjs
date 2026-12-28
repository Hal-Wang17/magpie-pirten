import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { once } from "node:events"
import { readSystemAccount, WebError } from "./browser.mjs"

// v0.7 accounts only have a model key and use the gateway's key-level usage.
export const systemLogin = "system-browser"
export const systemAccount = "system-account"
const cancel = { type: "failed", error: "已取消登录" }
const timeout = { type: "failed", error: "登录页已过期，请在 Magpie 中重新登录" }
const template = readFileSync(new URL("./login.html", import.meta.url), "utf8")
const switchToBrowser = '<form method="post"><button name="mode" value="manual" class="secondary">改用普通浏览器登录</button></form>'
const chooseLogin = [
  "<h1>连接 Pirten 到 Magpie</h1>",
  "<p>遇到 Cloudflare 验证失败时，建议用日常浏览器登录官网，再回 Magpie 第 1 项绑定所选线路的 API Key。</p>",
  '<form method="post"><button name="mode" value="manual">使用普通浏览器登录</button></form>',
  "<hr>",
  "<p>专用窗口支持自动读取线路和账号统计。Cloudflare 可能拒绝自动化浏览器。</p>",
  '<form method="post"><button name="mode" value="auto" class="secondary">打开专用窗口自动读取线路</button></form>',
  "<small>本机连接页有效期为 5 分钟。</small>",
].join("\n")
const manualGuide = [
  "<h1>使用普通浏览器登录</h1>",
  "<p>在 Pirten 官网完成登录和验证，复制所选线路的 API Key。</p>",
  '<a class="primary" href="https://free.pirten.com/keys" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">打开 Pirten 密钥页 ↗</a>',
  "<p>回到 Magpie 的 Pirten 登录菜单，选择<strong>第 1 项 API Key 登录</strong>，在密钥框粘贴并确认。</p>",
  "<small>专用窗口登录已结束。卡片显示密钥用量，通过率和并发上限可在官网查看。</small>",
].join("\n")
const pending = [
  "<h1>在 Pirten 官网登录</h1>",
  "<p>请在专用窗口完成登录和网站验证。<strong>请保持专用窗口打开</strong>，插件会自动读取线路，成功后自动关闭该窗口。</p>",
  '<p role="status">正在等待官网登录，请保留此页以便选择线路…</p>',
  "<small>本次连接在 5 分钟内有效。系统浏览器会为此账号保存独立的登录状态。</small>",
].join("\n")
const reading = '<h1>正在读取 Pirten 线路</h1><p role="status">正在专用窗口核对账号和可用线路。读取成功后窗口会自动关闭，请保留此页。</p>'
const interactive = [
  "<h1>在专用窗口完成验证</h1>",
  "<p>如官网提示登录或验证，请在专用窗口完成操作。</p>",
  '<p role="status">请保持窗口打开。读取成功后窗口会自动关闭，请在此页选择线路。</p>',
].join("\n")
const retrying = '<h1>正在重试读取线路</h1><p role="status">上一次读取未完成，正在使用同一浏览器配置重试。</p>'

function recoveryPage(retry) {
  const action = retry.showWindow ? "重新打开专用窗口" : "重试读取线路"
  const tip = retry.showWindow ? "请在重新打开的专用窗口完成登录，读取成功后窗口会自动关闭。" : "请保持专用窗口打开，检查官网提示后在此重试。"
  return [
    '<h1>线路读取未完成</h1>',
    '<p role="alert">' + escapeText(retry.message) + '</p>',
    '<p>' + tip + '</p>',
    '<form method="post"><button type="submit" name="retry" value="' + retry.value + '">' + action + '</button></form>',
    switchToBrowser,
  ].join("\n")
}

function escapeText(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function picker(choices) {
  const labels = choices.map(choice => choice.label)
  const buttons = choices.map(({ value, label }, index) => {
    const duplicate = labels.indexOf(label) !== labels.lastIndexOf(label)
    const title = escapeText(label) + (duplicate ? " · 第 " + (index + 1) + " 项" : "")
    return '<button type="submit" name="route" value="' + value + '">' + title + '</button>'
  })
  return [
    "<h1>选择 Pirten 线路</h1>",
    "<p>选择一条线路连接到 Magpie。插件会保存该线路的 API Key，并在账号卡片中显示官网质量和用量。</p>",
    '<form method="post">', ...buttons, "</form>",
    "<small>要添加其他线路，请在 Magpie 中再次登录。</small>",
  ].join("\n")
}

function reply(response, status, content) {
  const waiting = [pending, reading, retrying, interactive].includes(content)
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    ...(waiting ? { Refresh: "2" } : {}),
    Connection: "close",
  })
  response.end(template.replace("<!-- content -->", () => waiting ? content + switchToBrowser : content))
}

function redirect(response, address) {
  response.writeHead(303, { Location: address.pathname, "Cache-Control": "no-store", Connection: "close" })
  response.end()
}

async function selection(request) {
  const type = request.headers["content-type"]?.split(";", 1)[0]
  const size = Number(request.headers["content-length"])
  if (type !== "application/x-www-form-urlencoded" || !Number.isSafeInteger(size) || size > 128) return
  let body = ""
  for await (const chunk of request) body += chunk
  const params = new URLSearchParams(body)
  if (params.size !== 1) return
  return params
}

export async function startSystemLogin(signal, timeoutMs = 300_000, {
  read = readSystemAccount, owner, routeId, connect,
} = {}) {
  if (signal?.aborted) return cancel
  const controller = new AbortController()
  const { promise: result, resolve } = Promise.withResolvers()
  let address
  let timer
  let done = false
  let started = false
  let account
  let failure
  let choices = []
  let status = pending
  let retry

  function progress(phase) {
    status = { window: pending, reading, retrying, interactive }[phase] ?? pending
  }

  function recover(message, showWindow) {
    controller.signal.throwIfAborted()
    const { promise, resolve } = Promise.withResolvers()
    retry = { message, showWindow, resolve, value: randomUUID() }
    return promise
  }

  async function load() {
    try {
      const current = await read(controller.signal, { progress, recover })
      if (done) return await current.discard()
      account = current
      if (owner && owner !== account.owner) throw new WebError("与原 Pirten 账号不一致，请使用原账号重新登录")
      const routes = routeId ? current.routes.filter(route => route.id === routeId) : current.routes
      if (!routes.length) throw new WebError("原线路暂无可用密钥，请检查官网设置，或在 Magpie 中添加其他线路")
      choices = routes.map(route => ({ label: route.label, value: randomUUID(), route }))
    } catch (error) {
      if (done) return
      failure = error instanceof WebError ? error.message : "连接 Pirten 时出错，请在 Magpie 中重新发起登录"
      settle({ type: "failed", error: failure })
    }
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      if (request.headers.host !== address.host || request.url !== address.pathname) return reply(response, 404, "找不到此页面")
      if (failure && request.method === "GET") {
        return reply(response, 200, '<h1>登录未完成</h1><p role="alert">' + escapeText(failure) + '</p>')
      }
      if (done) return reply(response, 410, "此登录页已失效。")
      if (request.method === "GET") {
        if (!started) return reply(response, 200, chooseLogin)
        if (retry) return reply(response, 200, recoveryPage(retry))
        return reply(response, 200, choices.length ? picker(choices) : status)
      }
      if (request.method !== "POST" || request.headers.origin !== address.origin) {
        return reply(response, 403, "请从本机连接页选择线路。")
      }
      const params = await selection(request)
      if (done) return reply(response, 410, "此登录页已失效。")
      if (params?.get("mode") === "manual") {
        reply(response, 200, manualGuide)
        settle({ type: "failed", error: "已切换到普通浏览器，请选择第 1 项 API Key 登录完成绑定。" })
        return
      }
      if (params?.get("mode") === "auto") {
        redirect(response, address)
        if (!started) {
          started = true
          void load()
        }
        return
      }
      if (retry && params?.get("retry") === retry.value) {
        const resume = retry.resolve
        retry = undefined
        redirect(response, address)
        resume()
        return
      }
      const choice = choices.find(choice => choice.value === params?.get("route"))
      if (!choice) return reply(response, 400, "请返回连接页重新选择线路。")
      const saved = connect(account, choice.route)
      reply(response, 200, "<h1>已选择线路</h1><p>请返回 Magpie 查看登录结果。现在可以关闭此页。</p>")
      settle(saved)
    } catch {
      if (!response.headersSent) reply(response, 400, "提交失败，请重试。")
    }
  })
  const abort = () => settle(cancel)
  function settle(value) {
    if (done) return
    done = true
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
    if (failure) {
      // Let the next page refresh show the error without delaying Magpie.
      server.unref()
      setTimeout(() => server.close(), 6_000).unref()
    } else {
      server.close()
    }
    controller.abort()
    retry?.resolve()
    retry = undefined
    if (value.type !== "success") void account?.discard()
    account = undefined
    choices = []
    resolve(value)
  }
  const failed = { type: "failed", error: "无法打开本机连接页，请重试" }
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
    instructions: "在连接页选择普通浏览器或专用窗口。若 Cloudflare 验证失败，请用普通浏览器登录官网，再回到第 1 项绑定 API Key。",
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

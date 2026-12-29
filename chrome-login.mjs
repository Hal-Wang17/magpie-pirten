import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { readAccountBundle, readDashboard, RetryableReadError } from "./browser.mjs"
import { createIdentity, openChromeIdentity, watchSignedInWindow } from "./chrome-identity.mjs"
import { availableRoutes, groupChoices, WebError } from "./routes.mjs"

const page = readFileSync(new URL("./login.html", import.meta.url), "utf8")
const escapeText = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const instructions = [
  '<h1>在 Chrome 登录 Pirten</h1>',
  '<p>在此临时身份中打开官网，完成验证并等待仪表盘加载。进入「API 密钥」，记下分组，复制要绑定的那一把密钥。</p>',
  '<div class="links"><a href="https://free.pirten.com/dashboard" target="_blank" rel="noreferrer">登录 Pirten ↗</a>',
  '<a href="https://free.pirten.com/keys" target="_blank" rel="noreferrer">打开 API 密钥 ↗</a></div>',
  '<p>点击下方按钮会关闭本次临时窗口。Chrome 将在后台读取账号标识、质量、用量及分组，随后在本机确认页选择线路。</p>',
  '<form method="post"><button name="action" value="read">已登录，读取账号和分组</button></form>',
  '<small>请在 5 分钟内完成绑定。官网密码和二次验证码只在 free.pirten.com 输入。</small>',
].join("\n")

function retryForm(error) {
  return {
    action: "retry",
    content: [
      '<h1>账号统计暂时不可用</h1>',
      '<p role="alert">' + escapeText(error.message) + '</p>',
      '<p>可返回本次 Chrome 身份，确认官网仪表盘能显示统计后再试。关闭此窗口会取消本次绑定。</p>',
      '<form method="post"><button name="action" value="retry">返回 Chrome 重新验证</button></form>',
    ].join("\n"),
    submit: () => ({ retry: true }),
  }
}

function bindForm(data, account, connect) {
  const metadata = account?.metadata ?? {}
  if (metadata.pirtenOwner && metadata.pirtenOwner !== data.owner) {
    throw new WebError("登录账号与原账号不同，请在 Magpie 中单独添加账号")
  }
  const previous = account?.key || account?.access
  const original = metadata.pirtenRoute
  const all = groupChoices(data.groups)
  const groups = original ? all.filter(item => item.route === original) : all
  if (original && all.length && !groups.length) throw new WebError("原线路已不可用，请核对账号和分组后重新登录")
  if (data.groups?.length && !all.length) throw new WebError("官网未提供可用分组，请检查线路状态")
  const reuse = Boolean(previous && original && metadata.pirtenOwner === data.owner)
  const options = groups.map((group, i) => '<option value="' + i + '">' + escapeText(group.label) + '</option>')
  if (options.length > 1) options.unshift('<option value="">请选择官网密钥对应的分组</option>')
  const summary = []
  const quality = data.quality
  if (Number.isFinite(quality?.pass_rate_pct)) summary.push("通过率 " + quality.pass_rate_pct.toFixed(1) + "%")
  if (Number.isSafeInteger(quality?.passed) && Number.isSafeInteger(quality?.judged)) {
    summary.push("合格 / 已判 " + quality.passed + " / " + quality.judged)
  }
  if (Number.isSafeInteger(data.stats?.today_requests)) summary.push("今日请求 " + data.stats.today_requests)
  const content = [
    '<h1>确认 Pirten 线路</h1>',
    summary.length ? '<p id="summary">' + summary.join(" · ") + '</p>' : '',
    '<p>请核对刚才登录的账号和所选密钥的分组。官网提供可用分组列表，密钥归属由你确认。</p>',
    '<form method="post" autocomplete="off">',
    groups.length ? '<label>分组和倍率<select name="group" required>' + options.join("") + '</select></label>' :
      '<p role="status">官网未返回分组信息，本次按密钥绑定。</p><input type="hidden" name="group" value="key">',
    '<label>所选线路的 API Key' + (reuse ? '（留空沿用原密钥）' : '') +
      '<input type="password" name="apiKey" maxlength="512" autocomplete="off" spellcheck="false"' + (reuse ? '' : ' required') + '></label>',
    '<label class="check"><input name="keep" type="checkbox" value="yes">保留该 Chrome 身份，以便刷新账号统计</label>',
    '<button type="submit" name="action" value="bind">确认绑定到 Magpie</button></form>',
    '<small>默认在绑定后清理临时身份，卡片展示账号快照和当前密钥用量。勾选后，Chrome 会保留该账号的网页登录状态。</small>',
  ].join("\n")
  return {
    action: "bind",
    content,
    submit(values) {
      const selection = values.get("group")
      const group = groups.find((_, i) => String(i) === selection)
      if (!group && (groups.length || selection !== "key")) throw new WebError("请重新选择分组")
      const key = values.get("apiKey")?.trim() || (reuse ? previous : "")
      if (!/^[!-~]{1,512}$/.test(key) || /\*|\.\.\./.test(key)) throw new WebError("请填写完整的 API Key")
      if (previous && key !== previous && (!reuse || !group)) {
        throw new WebError("密钥与原账号不同，请使用原密钥或单独添加账号")
      }
      const [route] = availableRoutes([{ status: "active", key, group }])
      if (!group && !original) {
        route.keyOnly = true
        route.name = "按密钥绑定"
      }
      if (reuse && !group) {
        route.id = original
        route.name = metadata.pirtenRouteName || route.name
        if (metadata.pirtenRate) route.rate = Number(metadata.pirtenRate)
      }
      if (original && route.id !== original) throw new WebError("请选择原账号的线路")
      const keep = values.get("keep") === "yes"
      return { saved: connect(data, route, keep), keep }
    },
  }
}

function respond(response, status, content, refresh = false) {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close",
    // Chrome sends Origin: null on native form POSTs with no-referrer.
    "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    ...(refresh ? { Refresh: "1" } : {}),
  })
  response.end(page.replace("<!-- content -->", () => content))
}

async function readForm(request) {
  const length = Number(request.headers["content-length"])
  if (request.headers["content-type"]?.split(";", 1)[0] !== "application/x-www-form-urlencoded" ||
      !Number.isInteger(length) || length < 1 || length > 4096) return
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const values = new URLSearchParams(Buffer.concat(chunks).toString())
  if (new Set(values.keys()).size !== values.size) return
  return values
}

// On Windows a custom dynamic port range can overlap the Fetch standard's
// blocked ports. Ask the OS for another port before opening the browser.
const blockedPorts = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])

export async function listenLocal(server, signal) {
  for (let attempt = 0; attempt < 10; attempt++) {
    signal.throwIfAborted()
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const { port } = server.address()
    if (port >= 1024 && !blockedPorts.has(port)) return new URL("http://127.0.0.1:" + port + "/" + randomUUID())
    await new Promise(resolve => server.close(resolve))
  }
  throw new WebError("系统未分配可用的浏览器端口，请重新登录")
}

// Each step gets a separate one-time loopback origin and an unguessable path.
// Close the interactive process before a background reader opens that identity.
async function showWindow({ open, directory, prepare, signal }) {
  signal.throwIfAborted()
  const controller = new AbortController()
  const stop = AbortSignal.any([signal, controller.signal])
  const outcome = Promise.withResolvers()
  let address, form, window, preparation
  let submitted = false
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, async (request, response) => {
    if (!address || request.headers.host !== address.host || request.url !== address.pathname || submitted || stop.aborted) {
      return respond(response, 404, "本次连接已结束")
    }
    if (request.method === "GET") {
      if (form) return respond(response, 200, form.content)
      return respond(response, 200, '<h1>正在读取账号和分组</h1><p role="status">请保留此页，稍后会自动显示确认表单。</p>', true)
    }
    if (request.method !== "POST" || request.headers.origin !== address.origin || !form) {
      return respond(response, 403, "请从本次连接页提交")
    }
    try {
      const values = await readForm(request)
      if (submitted || stop.aborted) return respond(response, 410, "本次连接已结束")
      if (values?.get("action") !== form.action) return respond(response, 400, "提交无效")
      const result = form.submit(values)
      submitted = true
      respond(response, 200, "<h1>已确认</h1><p>如果窗口未自动关闭，请手动关闭本次临时窗口以继续。</p>")
      outcome.resolve(result)
    } catch (error) {
      const message = error instanceof WebError ? error.message : "提交失败，请重试"
      respond(response, 400, '<p role="alert">' + escapeText(message) + '</p>' + form.content)
    }
  })
  const abort = () => outcome.reject(signal.reason)
  try {
    address = await listenLocal(server, stop)
    window = await open(address.href, { directory, signal: stop })
    signal.throwIfAborted()
    signal.addEventListener("abort", abort, { once: true })
    window.closed.then(() => outcome.reject(new WebError("Chrome 临时窗口已关闭，本次绑定已取消")))
    preparation = Promise.resolve().then(() => prepare(stop)).then(value => { form = value }, outcome.reject)
    const result = await outcome.promise
    window.close()
    await window.closed
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener("abort", abort)
    controller.abort()
    server.close()
    server.closeAllConnections?.()
    await Promise.allSettled([preparation, window?.closed])
  }
}

export async function startChromeLogin({
  signal, account, connect, open = openChromeIdentity, create = createIdentity,
  dashboard = readDashboard, timeoutMs = 300_000,
}) {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort(new WebError("已取消 Chrome 登录"))
  signal?.addEventListener("abort", cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new WebError("Chrome 登录已超时，请在 Magpie 中重新登录")), timeoutMs)
  const stop = controller.signal

  async function login() {
    let identity, confirmation
    let keep = false
    async function prepare(signal) {
      const profile = identity.profile
      try {
        const data = await dashboard({ profile, owner: account?.metadata?.pirtenOwner, groups: true, signal })
        if (!data?.owner) throw new WebError("未能确认官网账号，请重新登录")
        return bindForm({ ...data, profile }, account, connect)
      } catch (error) {
        if (error instanceof RetryableReadError && !signal.aborted) return retryForm(error)
        throw error
      }
    }
    try {
      identity = await create()
      let result
      do {
        await showWindow({
          open, directory: identity.directory, signal: stop,
          prepare: () => ({ action: "read", content: instructions, submit: () => true }),
        })
        confirmation ??= await create()
        result = await showWindow({ open, directory: confirmation.directory, prepare, signal: stop })
      } while (result.retry)
      keep = result.keep && result.saved?.type === "success"
      return result.saved
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      const cleanup = await Promise.allSettled([confirmation?.discard(), !keep && identity?.discard()])
      if (cleanup.some(item => item.status === "rejected")) {
        throw new WebError("未能清理 Chrome 临时身份，请关闭该窗口并检查 pirten-browser 目录")
      }
    }
  }
  const result = login().catch(error => {
    const reason = stop.aborted ? stop.reason : error
    return { type: "failed", error: reason instanceof WebError ? reason.message : "无法完成 Chrome 登录，请检查浏览器及网络" }
  })
  return {
    method: "auto", url: "", opened: true,
    instructions: "请在 Chrome 临时身份中登录 Pirten，复制所选密钥后返回连接页，点击读取账号和分组并确认绑定。",
    async callback(_code, { signal } = {}) {
      if (signal?.aborted) cancel()
      signal?.addEventListener("abort", cancel, { once: true })
      try { return await result } finally { signal?.removeEventListener("abort", cancel) }
    },
  }
}

const importInstructions = [
  '<h1>在 Chrome 登录 Pirten</h1>',
  '<p>请在当前这个普通 Chrome 临时窗口的新标签页中完成登录和 Cloudflare 验证，并等待仪表盘加载完成。不要改用日常 Chrome；那里的登录状态属于另一个身份，不会被本次读取。</p>',
  '<div class="links"><a href="https://free.pirten.com/dashboard" target="_blank" rel="noreferrer">在本次临时窗口登录 Pirten</a>',
  '<a href="https://free.pirten.com/keys" target="_blank" rel="noreferrer">在本次临时窗口查看 API 密钥</a></div>',
  '<p>登录阶段不启用调试接口或自动化标记。插件只观察公开窗口标题；确认仪表盘已加载后，会正常关闭 Chrome，再在同一临时身份中读取质量、用量、分组和全部线路 API Key。也可以点击下方按钮立即读取。手动关闭 Chrome 会取消本次登录。</p>',
  '<form method="post"><button name="action" value="read">已登录，读取全部线路</button><button name="action" value="cancel">取消本次登录</button></form>',
  '<small>请在 5 分钟内完成。账号密码和二次验证码只在 free.pirten.com 输入；插件不会记录 API Key 明文。</small>',
].join("\n")

function importWaiting() {
  return '<h1>正在读取 Pirten 线路</h1><p role="status">登录窗口已正常关闭，正在同一临时身份中读取账号与全部线路，请稍候。</p>'
}

function importRetry(error) {
  return [
    '<h1>线路读取未完成</h1>',
    '<p role="alert">' + escapeText(error instanceof WebError ? error.message : "读取失败，请重试") + '</p>',
    '<p>请在插件重新打开的临时窗口中确认官网仪表盘已加载、能够打开 API 密钥页，再返回此页点击读取。日常 Chrome 中已经登录的账号不会被导入。</p>',
    '<div class="links"><a href="https://free.pirten.com/dashboard" target="_blank" rel="noreferrer">在本次临时窗口登录 Pirten</a>',
    '<a href="https://free.pirten.com/keys" target="_blank" rel="noreferrer">在本次临时窗口查看 API 密钥</a></div>',
    '<form method="post"><button name="action" value="read">重新读取全部线路</button><button name="action" value="cancel">取消本次登录</button></form>',
  ].join("\n")
}

async function showImportWindow({ open, directory, capture, signal, watch }) {
  signal.throwIfAborted()
  const controller = new AbortController()
  const stop = AbortSignal.any([signal, controller.signal])
  const outcome = Promise.withResolvers()
  let address, current, phase = "form", lastError, reading = false, settled = false, closing = false
  let stopWatching, attempts = 0

  function install(session, automatic) {
    const state = { session, exited: false }
    current = state
    session.closed.then(() => {
      state.exited = true
      if (current === state && !closing && !settled && !stop.aborted) {
        controller.abort(new WebError("Chrome 临时窗口已关闭，本次登录已取消"))
      }
    })
    if (automatic) {
      stopWatching = watch(session, () => void begin("title"), stop)
    }
  }

  async function shutdown(state) {
    if (!state || state.exited) return
    closing = true
    try {
      if (typeof state.session.shutdown === "function") await state.session.shutdown()
      else {
        state.session.close()
        await state.session.closed
      }
    } finally {
      closing = false
      if (current === state) current = undefined
    }
  }

  async function begin(_source) {
    if (reading || settled || stop.aborted) return
    reading = true
    phase = "reading"
    stopWatching?.()
    stopWatching = undefined
    const state = current
    try {
      await shutdown(state)
      stop.throwIfAborted()
      attempts++
      const result = await capture(stop)
      if (stop.aborted) return
      settled = true
      phase = "done"
      outcome.resolve(result)
    } catch (error) {
      if (stop.aborted) return
      lastError = error
      phase = "error"
      try {
        install(await open(address.href, { directory, signal: stop }), attempts < 2)
      } catch (openError) {
        settled = true
        outcome.reject(openError)
      }
    } finally {
      reading = false
    }
  }
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, async (request, response) => {
    if (!address || request.headers.host !== address.host || request.url !== address.pathname || stop.aborted) {
      return respond(response, 404, "本次连接已结束")
    }
    if (request.method === "GET") {
      if (phase === "reading") return respond(response, 200, importWaiting(), true)
      if (phase === "error") return respond(response, 200, importRetry(lastError))
      if (phase === "done") return respond(response, 200, "<h1>已读取</h1><p>正在关闭本次 Chrome 临时窗口。</p>")
      return respond(response, 200, importInstructions)
    }
    if (request.method !== "POST" || request.headers.origin !== address.origin) {
      return respond(response, 403, "请从本次连接页提交")
    }
    try {
      const values = await readForm(request)
      if (stop.aborted) return respond(response, 410, "本次连接已结束")
      const action = values?.get("action")
      if (action !== "read" && action !== "cancel") return respond(response, 400, "提交无效")
      if (reading) return respond(response, 200, importWaiting(), true)
      if (action === "cancel") {
        respond(response, 200, "<h1>已取消</h1><p>正在关闭本次 Chrome 临时窗口。</p>")
        controller.abort(new WebError("已取消 Chrome 登录"))
        return
      }
      respond(response, 200, importWaiting(), true)
      void begin("manual")
    } catch (error) {
      respond(response, 400, '<p role="alert">' + escapeText(error instanceof WebError ? error.message : "提交失败，请重试") + '</p>' + importInstructions)
    }
  })
  const abort = () => outcome.reject(stop.reason ?? signal.reason)
  try {
    address = await listenLocal(server, stop)
    install(await open(address.href, { directory, signal: stop }), true)
    signal.throwIfAborted()
    stop.addEventListener("abort", abort, { once: true })
    const result = await outcome.promise
    signal.throwIfAborted()
    return result
  } finally {
    stop.removeEventListener("abort", abort)
    stopWatching?.()
    controller.abort()
    server.close()
    server.closeAllConnections?.()
    if (current && !current.exited) {
      current.session.close()
      await Promise.allSettled([current.session.closed])
    }
  }
}

export async function startChromeImport({
  signal, account, connect, open = openChromeIdentity, create = createIdentity,
  read = readAccountBundle, watch = watchSignedInWindow, timeoutMs = 300_000,
}) {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort(new WebError("已取消 Chrome 登录"))
  signal?.addEventListener("abort", cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new WebError("Chrome 登录已超时，请在 Magpie 中重新登录")), timeoutMs)
  const stop = controller.signal
  async function login() {
    let identity, keep = false
    try {
      identity = await create()
      stop.throwIfAborted()
      const result = await showImportWindow({
        open, directory: identity.directory, signal: stop, watch,
        capture: async readSignal => {
          const data = await read({
            profile: identity.profile, owner: account?.metadata?.pirtenOwner,
            signal: readSignal, keys: true,
          })
          if (!data?.owner) throw new WebError("未能确认官网账号，请重新登录")
          const routes = availableRoutes(data.keys ?? [], data.groups)
          const saved = await connect({ ...data, profile: identity.profile }, routes, true)
          if (!Array.isArray(saved) || !saved.length) throw new WebError("未能生成可用线路")
          return saved
        },
      })
      keep = true
      return { type: "success", results: result }
    } catch (error) {
      const reason = stop.aborted ? stop.reason : error
      return { type: "failed", error: reason instanceof WebError ? reason.message : "无法完成 Chrome 登录，请检查浏览器及网络" }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      const cleanup = await Promise.allSettled([!keep && identity?.discard()])
      if (cleanup.some(item => item.status === "rejected") && !keep) {
        throw new WebError("未能清理 Chrome 临时身份，请关闭该窗口并检查 pirten-browser 目录")
      }
    }
  }
  const result = login().catch(error => {
    const reason = stop.aborted ? stop.reason : error
    return { type: "failed", error: reason instanceof WebError ? reason.message : "无法完成 Chrome 登录，请检查浏览器及网络" }
  })
  return {
    method: "auto", url: "", opened: true,
    instructions: "请在普通 Chrome 临时身份中登录 Pirten 并等待仪表盘加载；插件会自动正常关闭窗口，再在同一临时身份中读取并导入全部线路。",
    async callback(_code, { signal } = {}) {
      if (signal?.aborted) cancel()
      signal?.addEventListener("abort", cancel, { once: true })
      try { return await result } finally { signal?.removeEventListener("abort", cancel) }
    },
  }
}

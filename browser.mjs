import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { lstat, mkdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { detectDefaultBrowser } from "./native-window.mjs"

const site = "https://free.pirten.com"
const dashboard = site + "/dashboard"
const keysPage = site + "/keys"
const expired = "网页登录已失效，请在 Magpie 中重新登录 Pirten 账号"
const loginTimeout = 5 * 60_000
const paths = {
  owner: "/api/v1/auth/me",
  quality: "/contribute/quality",
  stats: "/api/v1/usage/dashboard/stats",
  keys: "/api/v1/keys",
  groups: "/api/v1/groups/available",
}

export class WebError extends Error {}
class ProfileBusy extends WebError {}
class TemporaryReadError extends WebError {}
class SessionRequired extends WebError {}

function executable(family) {
  const env = process.env
  const choices = family ? [] : [env.PIRTEN_BROWSER, env.MAGPIE_BROWSER_PATH]
  function add(browser, ...locations) {
    if (!family || family === browser) choices.push(...locations)
  }
  if (process.platform === "win32") {
    for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]) {
      if (!root) continue
      add("chrome", join(root, "Google/Chrome/Application/chrome.exe"))
      add("edge", join(root, "Microsoft/Edge/Application/msedge.exe"))
      add("chromium", join(root, "Chromium/Application/chrome.exe"))
    }
  } else if (process.platform === "darwin") {
    add("chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    add("edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")
    add("chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium")
  } else {
    add("chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable")
    add("chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser")
    add("edge", "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable")
  }
  const path = choices.find(candidate => candidate && isAbsolute(candidate) && existsSync(candidate))
  if (!path && family) throw new WebError("找不到系统默认浏览器的安装位置，请使用标准安装的 Chrome、Edge 或 Chromium")
  if (!path) throw new WebError("需要 Chrome 或 Edge，亦可设置 PIRTEN_BROWSER 指向浏览器程序")
  return path
}

function profilePath(id) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new WebError(expired)
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  if (!isAbsolute(root)) throw new WebError("请将 XDG_CONFIG_HOME 设置为绝对路径后重新登录")
  return join(root, "magpie", "pirten-browser", id)
}

// Chromium may still hold its profile lock just after the login window exits.
// Only retry opening the profile, before any page has been requested.
export async function reopenProfile(open, signal) {
  const waits = [150, 350, 750]
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await open()
    } catch (error) {
      const message = error?.message ?? ""
      if (!message.includes("Failed to create a ProcessSingleton for your profile directory.") &&
          !message.includes("Opening in existing browser session.")) throw error
      if (attempt === waits.length) {
        throw new ProfileBusy("专用浏览器配置仍在使用，请关闭所有 Pirten 专用窗口后重试")
      }
      await delay(waits[attempt], undefined, { signal })
    }
  }
}

async function launch(directory, headless, signal, family) {
  signal?.throwIfAborted()
  const { chromium } = await import("playwright-core")
  const context = await chromium.launchPersistentContext(directory, {
    executablePath: executable(family), headless, chromiumSandbox: true, timeout: 20_000,
    acceptDownloads: false, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
  })
  const abort = () => context.close().catch(() => {})
  signal?.addEventListener("abort", abort, { once: true })
  context.once("close", () => signal?.removeEventListener("abort", abort))
  if (signal?.aborted) {
    await abort()
    signal.throwIfAborted()
  }
  return context
}

function matches(response, path) {
  const url = new URL(response.url())
  return url.origin === site && url.pathname === path && response.request().method() === "GET"
}

// Interactive sign-in can wait for the user to complete a challenge in place.
async function checkAccess(response, label, interactive = false) {
  const status = response.status()
  if (interactive && (status === 401 || status === 403)) return false
  if (await response.headerValue("cf-mitigated") === "challenge") {
    if (interactive) return false
    throw new SessionRequired("Pirten " + label + "需要再次完成 Cloudflare 验证")
  }
  if (status === 401) throw new SessionRequired("Pirten " + label + "返回 HTTP 401，请重新验证账号")
  if (status === 403) throw new SessionRequired("Pirten " + label + "拒绝访问（HTTP 403），请在专用窗口确认访问权限")
  if (status >= 400) {
    const reason = "Pirten " + label + "返回 HTTP " + status
    if (status === 408 || status >= 500) throw new TemporaryReadError(reason)
    throw new WebError(reason + "，请稍后再试")
  }
  return true
}

// Allow the site to renew a session after 401.
async function field(page, name, timeout) {
  const label = name === "keys" ? "线路接口" : "账号接口"
  let unauthorized = false
  const response = await page.waitForResponse(r => {
    if (!matches(r, paths[name])) return false
    if (r.ok()) return true
    const status = r.status?.()
    if (status === 401) unauthorized = true
    return status === 403 || status === 429
  }, { timeout }).catch(error => {
    if (unauthorized) throw new SessionRequired("Pirten " + label + "返回 HTTP 401，未能恢复登录状态")
    throw error
  })
  if (!response.ok()) await checkAccess(response, label)
  return readField(response, name)
}

async function readField(response, name) {
  const body = await response.json()
  if (name === "owner") {
    const id = body?.data?.id
    if (!(typeof id === "string" && id.trim()) && !Number.isSafeInteger(id)) return
    return createHash("sha256").update("pirten:" + id).digest("hex")
  }
  if (name === "keys") return body?.data?.items
  if (name === "groups") {
    const groups = Array.isArray(body?.data) ? body.data : body?.data?.items
    if (!Array.isArray(groups)) return
    return new Map(groups.filter(g => stableId(g?.id)).map(g => [stableId(g.id), g.name]))
  }
  const value = name === "quality" ? body?.summary : body?.data
  if (value && typeof value === "object" && !Array.isArray(value)) return value
}

function usableKeys(items) {
  return (Array.isArray(items) ? items : []).filter(item => {
    if (item?.status !== "active" || typeof item.key !== "string" || !/^[!-~]+$/.test(item.key)) return false
    if (item.key.includes("*") || item.key.includes("...")) return false
    if (item.group?.status && item.group.status !== "active") return false
    if (item.quota > 0 && item.quota_used >= item.quota) return false
    return !item.expires_at || Date.parse(item.expires_at) > Date.now()
  })
}

export function selectKey(items, { keyName, previousKey } = {}) {
  const usable = usableKeys(items)
  if (keyName) {
    const matches = usable.filter(item => item.name === keyName)
    if (matches.length === 1) return matches[0].key
    throw new WebError("控制台中未找到唯一可用的同名 API Key，请检查名称与密钥状态")
  }
  if (previousKey && usable.some(item => item.key === previousKey)) return previousKey
  if (usable.length === 1) return usable[0].key
  if (usable.length > 1) throw new WebError("此账号有多个 API Key，请重新登录并填写官网的密钥名称")
  throw new WebError("控制台未返回可用的完整 API Key，请先在 Pirten 官网签约并准备密钥，或使用 API Key 登录")
}

function displayName(value, keys) {
  if (typeof value !== "string" || keys.some(key => value.includes(key))) return ""
  if (/[A-Za-z0-9_-]{24,}|@|[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/u.test(value)) return ""
  return value.trim().slice(0, 60)
}

function stableId(value) {
  if (Number.isSafeInteger(value)) return String(value)
  if (typeof value === "string") return value.trim()
  return ""
}

// Group names can change or repeat. Without a group ID, identify the entry
// by its key record rather than guessing a group from its display name.
export function availableRoutes(items, groups) {
  const usable = usableKeys(items)
  if (!usable.length) throw new WebError("请在 Pirten 官网签约并确认账号有可用的完整 API Key，再重新登录")
  const keys = items.map(item => item?.key).filter(key => typeof key === "string" && key)
  return usable.map((item, index) => {
    const group = stableId(item.group?.id) || stableId(item.group_id)
    const groupName = displayName(item.group?.name ?? item.group_name ?? groups?.get(group), keys)
    const keyName = displayName(item.name, keys)
    const groupNumber = /^\d{1,12}$/.test(group) && !keys.includes(group) ? group : ""
    const line = groupName || (groupNumber && "分组 " + groupNumber)
    const identity = group ? ["group", group] : ["key", stableId(item.id) || item.key]
    const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex")
    const name = line || keyName || "线路 " + (index + 1)
    const label = line && keyName && line !== keyName ? line + " · " + keyName : name
    return { id, name, label, key: item.key }
  })
}

async function navigate(page, url, timeout, interactive = false) {
  const label = url === dashboard ? "仪表盘" : "API 密钥页"
  let response
  try {
    response = await page.goto(url, { waitUntil: "commit", timeout: Math.min(timeout, 30_000) })
  } catch (error) {
    if (error.name === "TimeoutError") throw new TemporaryReadError("打开 Pirten " + label + "超时")
    if (/net::ERR_(?:PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED)\b/.test(error.message)) {
      throw new TemporaryReadError("无法通过系统代理连接 Pirten " + label + "，请检查代理连接")
    }
    if (/net::ERR_CERT_/.test(error.message)) throw new WebError("Pirten " + label + "证书验证失败，请检查网络和系统时间")
    throw new TemporaryReadError("浏览器未能加载 Pirten " + label + "，请检查网络连接")
  }
  return response ? checkAccess(response, label, interactive) : true
}

// Attach listeners before navigation so even cached, early responses count.
async function pageData(page, url, names, timeout) {
  const label = url === dashboard ? "仪表盘" : "API 密钥页"
  const data = Promise.allSettled(names.map(name => field(page, name, timeout)))
  await navigate(page, url, timeout)
  const results = await Promise.race([
    data,
    page.waitForURL(url => url.origin === site && url.pathname === "/login", {
      waitUntil: "commit", timeout: 0,
    }).then(() => { throw new SessionRequired("Pirten " + label + "跳回了登录页，请重新验证账号") }),
  ])
  return results.map((result, index) => {
    if (result.status === "fulfilled") return result.value
    // The two statistics are optional. Only identity and route failures
    // should stop sign-in when both pages share this reader.
    if (["owner", "keys"].includes(names[index]) && result.reason instanceof WebError) throw result.reason
    return undefined
  })
}

function needsGroups(items) {
  return items.some(item => (item?.group_id ?? item?.group?.id) != null && !item.group?.name && !item.group_name)
}

export async function loginKeys(page, login, expectedOwner) {
  const timeout = 30_000
  const groups = login.routes && field(page, "groups", timeout).catch(() => undefined)
  const [owner, items] = await pageData(page, keysPage, ["owner", "keys"], timeout)
  if (!owner) throw new TemporaryReadError("API 密钥页未返回有效的账号信息")
  if (expectedOwner && owner !== expectedOwner) throw new WebError("API 密钥页与控制台的账号不一致，请重新网页登录")
  if (!Array.isArray(items)) throw new TemporaryReadError("API 密钥页未返回线路列表")
  if (!login.routes) return { owner, key: selectKey(items, login) }
  const names = needsGroups(items) ? await Promise.race([groups, delay(750)]) : undefined
  return { owner, routes: availableRoutes(items, names) }
}

export async function collectDashboard(context, login) {
  const page = await context.newPage()
  const [owner, quality, stats] = await pageData(page, dashboard, ["owner", "quality", "stats"], 12_000)
  if (!owner) throw new WebError("未能核对 Pirten 账号，请刷新或重新网页登录")
  if (!stats && !quality) throw new WebError("Pirten 控制台暂时未返回统计，请稍后刷新")
  const keys = login && await loginKeys(page, login, owner)
  return { owner, quality, stats, ...keys }
}

async function createProfile() {
  const profile = randomUUID()
  const directory = profilePath(profile)
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 })
  await mkdir(directory, { mode: 0o700 })
  const discard = () => rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  return { profile, directory, discard }
}

export async function openLogin(signal) {
  const { profile, directory, discard } = await createProfile()
  let context
  let timer
  let accepted = false
  async function close() {
    clearTimeout(timer)
    await context?.close().catch(() => {})
    if (!accepted) await discard()
  }
  try {
    context = await launch(directory, false, signal)
    timer = setTimeout(close, loginTimeout)
    timer.unref()
    const ready = context.waitForEvent("response", {
      predicate: response => response.ok() && matches(response, paths.stats), timeout: loginTimeout,
    }).then(() => true, () => false)
    await context.pages()[0].goto(dashboard, { waitUntil: "domcontentloaded", timeout: 20_000 })
    return {
      async complete({ keyName, previousKey, signal: completionSignal }) {
        completionSignal?.addEventListener("abort", close, { once: true })
        try {
          completionSignal?.throwIfAborted()
          if (!await ready) throw new WebError("未完成 Pirten 网页登录，请在五分钟内登录并打开控制台")
          const result = await collectDashboard(context, { keyName, previousKey })
          completionSignal?.throwIfAborted()
          accepted = true
          return { ...result, profile }
        } finally {
          completionSignal?.removeEventListener("abort", close)
          await close()
        }
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

// Observe the site's own requests in this tab. The polling loop only checks
// local state, so a login form or a challenge can stay open without reloads.
async function waitForRoutes(page, signal, progress, recover) {
  let state = {}
  let retried = false
  const verifying = () => state.challenge || state.owner?.verifying || state.keys?.verifying
  const currentPath = () => {
    const url = new URL(page.url())
    return url.origin === site ? url.pathname : undefined
  }
  function navigated(frame) {
    if (frame !== page.mainFrame()) return
    const path = currentPath()
    if (!path || path === "/login") {
      state = {}
      progress?.("window")
    } else if (state.challenge) {
      state.challenge = false
      if (state.reading) state.reading = Date.now()
      progress?.(state.reading ? "reading" : "window")
    }
  }

  // Bind each request to the login attempt in which it started. Responses
  // from a previous account can finish after a redirect to the login form.
  async function observe(request) {
    const attempt = state
    let name
    let field
    try {
      if (request.method() !== "GET" || request.frame() !== page.mainFrame()) return
      const url = new URL(request.url())
      if (url.origin !== site) return
      name = Object.keys(paths).find(key => paths[key] === url.pathname)
      if (!name) return
      const fromLogin = currentPath() === "/login"
      // Only the newest request for each field belongs to the current read.
      // A retry must finish before an earlier challenge can be cleared.
      field = { verifying: attempt[name]?.verifying }
      attempt[name] = field
      const response = await request.response()
      if (attempt !== state || attempt[name] !== field) return
      // An anonymous check on the login form can finish after sign-in. The
      // dashboard may only load stats. Identity is still required on /keys.
      if (fromLogin && !response?.ok()) {
        delete attempt[name]
        return
      }
      if (!response || !matches(response, paths[name])) return
      if (!response.ok()) {
        if (name !== "keys" && name !== "owner") return
        const label = name === "keys" ? "线路接口" : "账号接口"
        const allowed = await checkAccess(response, label, true)
        if (attempt !== state || attempt[name] !== field) return
        field.verifying = !allowed
        if (field.verifying) progress?.("interactive")
        return
      }
      const value = await readField(response, name)
      if (attempt !== state || attempt[name] !== field) return
      if (name === "owner" || name === "keys") {
        const wasVerifying = verifying()
        field.verifying = false
        attempt.challenge = false
        if (wasVerifying && !verifying()) {
          if (attempt.reading) attempt.reading = Date.now()
          progress?.(attempt.reading ? "reading" : "window")
        }
      }
      if (value === undefined) return
      if (name === "owner") {
        if (attempt.expected && attempt.expected !== value) throw new SessionRequired("API 密钥页与控制台的账号不一致，请重新网页登录")
        attempt.expected = value
      }
      if (name === "keys") field.receivedAt = Date.now()
      field.value = name === "quality" || name === "stats" ? true : value
    } catch (error) {
      if (field && error instanceof WebError) {
        field.verifying = false
        field.error = error
      }
    }
  }

  page.on("request", observe)
  page.on("framenavigated", navigated)
  let destination = dashboard
  try {
    while (true) {
      signal?.throwIfAborted()
      if (page.isClosed()) throw new SessionRequired("专用窗口已提前关闭，请重新打开并保持窗口打开")
      try {
        if (destination) {
          const loaded = await navigate(page, destination, 30_000, true)
          destination = undefined
          if (!loaded) {
            state.challenge = true
            progress?.("interactive")
          }
        }
        const path = currentPath()
        const owner = state.owner?.value
        const dashboardReady = owner || (!state.owner && (state.quality?.value || state.stats?.value))
        if (path === "/dashboard" && !state.reading && !verifying() && dashboardReady) {
          // A full navigation to /keys must confirm the account again.
          state = { expected: owner, reading: Date.now() }
          progress?.("reading")
          destination = keysPage
          continue
        }
        if (path === "/keys" && !verifying()) {
          if (!state.reading) {
            state.reading = Date.now()
            progress?.("reading")
          }
          const error = state.owner?.error ?? state.keys?.error
          if (error) throw error
          const items = state.keys?.value
          const groups = state.groups?.value
          if (owner && Array.isArray(items)) {
            if (groups || !needsGroups(items) || Date.now() - state.keys.receivedAt >= 750) {
              if (!usableKeys(items).length) throw new WebError("暂无可用线路，请在 Pirten 官网检查签约、密钥状态和额度后重试")
              return { owner, routes: availableRoutes(items, groups) }
            }
          } else if (Date.now() - state.reading >= 30_000) {
            throw new TemporaryReadError("读取 Pirten 账号和线路超时")
          }
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (page.isClosed() || error instanceof SessionRequired || !(error instanceof WebError)) throw error
        if (error instanceof TemporaryReadError && !retried) {
          const failed = state
          retried = true
          progress?.("retrying")
          await delay(600, undefined, { signal })
          if (state !== failed || verifying() || (state.owner?.value && Array.isArray(state.keys?.value))) continue
        } else {
          if (!recover) throw error
          await recover(error.message, false)
          retried = false
        }
        destination = state.reading ? keysPage : dashboard
        state = state.reading ? { expected: state.expected, reading: Date.now() } : {}
        progress?.(state.reading ? "reading" : "window")
        continue
      }
      await delay(350, undefined, { signal })
    }
  } finally {
    page.off("request", observe)
    page.off("framenavigated", navigated)
  }
}

async function readRoutes(directory, family, signal, open, progress, recover) {
  let context
  let page
  try {
    context = await reopenProfile(() => open(directory, false, signal, family), signal)
    page = context.pages()[0] ?? await context.newPage()
    return await waitForRoutes(page, signal, progress, recover)
  } catch (error) {
    signal?.throwIfAborted()
    if (page?.isClosed()) throw new SessionRequired("专用窗口已提前关闭，请重新打开并保持窗口打开")
    if (error instanceof WebError) throw error
    if (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND") {
      throw new WebError("缺少浏览器组件 playwright-core，请重新安装 Magpie 的 Pirten 插件")
    }
    if (context) throw new SessionRequired("专用窗口读取中断，请重新打开并完成验证")
    throw new TemporaryReadError("无法启动 Pirten 专用窗口，请检查系统浏览器后重试")
  } finally {
    await context?.close().catch(() => {})
  }
}

export async function readSystemAccount(signal, {
  detect = detectDefaultBrowser, open = launch, progress, recover,
} = {}) {
  signal?.throwIfAborted()
  const family = await detect()
  if (!family) throw new WebError("系统默认浏览器登录支持 Chrome、Edge 或 Chromium，请检查系统 HTTPS 默认应用")
  const { profile, directory, discard } = await createProfile()
  try {
    while (true) {
      signal?.throwIfAborted()
      progress?.("window")
      try {
        const account = await readRoutes(directory, family, signal, open, progress, recover)
        signal?.throwIfAborted()
        return { ...account, profile, family, discard }
      } catch (error) {
        signal?.throwIfAborted()
        if (!recover || !(error instanceof SessionRequired || error instanceof TemporaryReadError || error instanceof ProfileBusy)) throw error
        await recover(error.message, true)
      }
    }
  } catch (error) {
    // A browser still using this directory owns its files until it exits.
    if (!(error instanceof ProfileBusy)) await discard()
    throw error
  }
}

export async function readDashboard({ profile, owner, signal, family }) {
  const directory = profilePath(profile)
  if (!(await lstat(directory).catch(() => null))?.isDirectory()) throw new WebError(expired)
  const context = await reopenProfile(() => launch(directory, true, signal, family), signal)
  try {
    const result = await collectDashboard(context)
    if (result.owner !== owner) throw new WebError("浏览器账号与当前账号不一致，请重新网页登录")
    return result
  } finally {
    await context.close().catch(() => {})
  }
}

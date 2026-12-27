import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { lstat, mkdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

const site = "https://free.pirten.com"
const dashboard = site + "/dashboard"
const expired = "网页登录已失效，请在 Magpie 中重新选择浏览器网页登录"
const loginTimeout = 5 * 60_000
const paths = {
  owner: "/api/v1/auth/me",
  quality: "/contribute/quality",
  stats: "/api/v1/usage/dashboard/stats",
  keys: "/api/v1/keys",
}

export class WebError extends Error {}

function executable() {
  const env = process.env
  const choices = [env.PIRTEN_BROWSER, env.MAGPIE_BROWSER_PATH]
  if (process.platform === "win32") {
    for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]) {
      if (root) choices.push(join(root, "Google/Chrome/Application/chrome.exe"), join(root, "Microsoft/Edge/Application/msedge.exe"))
    }
  } else if (process.platform === "darwin") {
    choices.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")
  } else {
    choices.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge")
  }
  const path = choices.find(candidate => candidate && isAbsolute(candidate) && existsSync(candidate))
  if (!path) throw new WebError("需要 Chrome 或 Edge，亦可设置 PIRTEN_BROWSER 指向浏览器程序")
  return path
}

function profilePath(id) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new WebError(expired)
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "pirten-browser", id)
}

async function launch(directory, headless, signal) {
  signal?.throwIfAborted()
  const { chromium } = await import("playwright-core")
  const context = await chromium.launchPersistentContext(directory, {
    executablePath: executable(), headless, chromiumSandbox: true, timeout: 12_000,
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

// Read only successful first-party responses. The website handles its own
// sign-in and renewal, including a retry after an expired access token.
async function field(page, name) {
  const response = await page.waitForResponse(r => matches(r, paths[name]) && r.ok(), { timeout: 12_000 })
  const body = await response.json()
  if (name === "owner") {
    const id = body?.data?.id
    if (!(typeof id === "string" && id.trim()) && !Number.isSafeInteger(id)) return
    return createHash("sha256").update("pirten:" + id).digest("hex")
  }
  if (name === "keys") return body?.data?.items
  const value = name === "quality" ? body?.summary : body?.data
  if (value && typeof value === "object" && !Array.isArray(value)) return value
}

export function selectKey(items, { keyName, previousKey } = {}) {
  const usable = (Array.isArray(items) ? items : []).filter(item => {
    if (item?.status !== "active" || typeof item.key !== "string" || !/^[!-~]+$/.test(item.key)) return false
    if (item.key.includes("*") || item.key.includes("...")) return false
    if (item.quota > 0 && item.quota_used >= item.quota) return false
    return !item.expires_at || Date.parse(item.expires_at) > Date.now()
  })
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

async function loginKey(page, login, owner) {
  // The API key selector is on the usage page. Card refreshes never open it.
  const account = field(page, "owner").catch(() => null)
  const items = field(page, "keys").catch(() => null)
  await page.goto(site + "/usage", { waitUntil: "domcontentloaded", timeout: 12_000 })
  if (await account !== owner) throw new WebError("用量页与控制台的账号不一致，请重新网页登录")
  return selectKey(await items, login)
}

export async function collectDashboard(context, login) {
  const page = await context.newPage()
  const data = Promise.allSettled(["owner", "quality", "stats"].map(name => field(page, name)))
  await page.goto(dashboard, { waitUntil: "domcontentloaded", timeout: 12_000 })
  const redirected = page.waitForURL(url => url.origin === site && url.pathname === "/login", {
    waitUntil: "commit", timeout: 15_000,
  }).then(() => { throw new WebError(expired) })
  const results = await Promise.race([data, redirected])
  const [owner, quality, stats] = results.map(r => r.status === "fulfilled" ? r.value : undefined)
  if (!owner) {
    throw new WebError("未能核对 Pirten 账号，请刷新或重新网页登录")
  }
  if (!stats && !quality) throw new WebError("Pirten 控制台暂时未返回统计，请稍后刷新")
  const key = login && await loginKey(page, login, owner)
  return { owner, quality, stats, key }
}

export async function openLogin(signal) {
  const profile = randomUUID()
  const directory = profilePath(profile)
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 })
  await mkdir(directory, { mode: 0o700 })
  let context
  let timer
  let accepted = false
  async function close() {
    clearTimeout(timer)
    await context?.close().catch(() => {})
    if (!accepted) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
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

export async function readDashboard({ profile, owner, signal }) {
  const directory = profilePath(profile)
  if (!(await lstat(directory).catch(() => null))?.isDirectory()) throw new WebError(expired)
  const context = await launch(directory, true, signal)
  try {
    const result = await collectDashboard(context)
    if (result.owner !== owner) throw new WebError("浏览器账号与当前账号不一致，请重新网页登录")
    return result
  } finally {
    await context.close().catch(() => {})
  }
}

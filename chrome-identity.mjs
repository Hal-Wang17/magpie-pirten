import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { lstat, mkdir, open, readFile, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { WebError } from "./routes.mjs"

const runFile = promisify(execFile)

export function executable() {
  const env = process.env
  const locations = process.platform === "win32"
    ? [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean)
      .map(root => join(root, "Google/Chrome/Application/chrome.exe"))
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome"]
  const program = env.PIRTEN_CHROME || locations.find(existsSync)
  if (!program || !isAbsolute(program) || !existsSync(program)) {
    throw new WebError("未找到 Google Chrome，请安装 Chrome 或将 PIRTEN_CHROME 设置为程序的绝对路径")
  }
  return program
}

function profilePath(id) {
  if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
    throw new WebError("Chrome 身份标识无效，请重新登录")
  }
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  if (!isAbsolute(root)) throw new WebError("请为 XDG_CONFIG_HOME 指定绝对路径")
  return join(root, "magpie", "pirten-browser", id)
}

async function checkDirectory(directory) {
  const info = await lstat(directory).catch(() => null)
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new WebError("Chrome 身份目录不可用，请重新登录")
}

export async function existingIdentity(profile) {
  const directory = profilePath(profile)
  await checkDirectory(dirname(directory))
  await checkDirectory(directory)
  return directory
}

export async function createIdentity() {
  const profile = randomUUID()
  const directory = profilePath(profile)
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 })
  await checkDirectory(dirname(directory))
  await mkdir(directory, { mode: 0o700 })
  return {
    profile, directory,
    async discard() {
      await checkDirectory(dirname(directory))
      await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
    },
  }
}

// Every statistics reader of one profile must finish saving rotated tokens
// before the next process opens it. Browser processes keep the profile locked
// themselves; this lease also covers the interval before Chrome has started.
export async function withIdentityRead(directory, signal, task) {
  const file = join(directory, ".pirten-statistics.lock")
  const claim = file + ".take"
  const nonce = randomUUID()
  const started = Date.now()
  let handle
  while (!handle) {
    signal?.throwIfAborted()
    if (Date.now() - started > 30_000) throw new WebError("账号统计正在刷新，请稍后重试")
    try {
      handle = await open(file, "wx", 0o600)
      await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }))
      await handle.sync()
    } catch (error) {
      if (handle) { await handle.close(); await rm(file, { force: true }); throw error }
      if (error.code !== "EEXIST") throw new WebError("无法锁定 Chrome 账号身份，请检查目录权限")
      let takeover
      try {
        takeover = await open(claim, "wx", 0o600)
        const info = await lstat(file).catch(() => null)
        let previous
        try { previous = JSON.parse(await readFile(file, "utf8")) } catch {}
        let alive = true
        if (Number.isSafeInteger(previous?.pid) && previous.pid > 0) {
          try { process.kill(previous.pid, 0) } catch (error) { alive = error.code !== "ESRCH" }
        } else alive = info && Date.now() - info.mtimeMs < 10_000
        if (!alive) await rm(file, { force: true })
      } catch (error) {
        if (error.code !== "EEXIST" && error.code !== "ENOENT") throw new WebError("无法核对 Chrome 账号读取锁")
      } finally {
        if (takeover) { await takeover.close(); await rm(claim, { force: true }) }
      }
      await delay(100, undefined, { signal })
    }
  }
  try {
    signal?.throwIfAborted()
    return await task()
  } finally {
    await handle.close()
    let current
    try { current = JSON.parse(await readFile(file, "utf8")) } catch {}
    if (current?.nonce === nonce) await rm(file, { force: true })
  }
}

export function profileArgs(directory) {
  return ["--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check", "--disable-background-mode"]
}

// Ask only the Chrome process started for this login to flush its changes and exit.
function requestClose(child) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0 || child.exitCode != null) return
  if (process.platform !== "win32") {
    child.kill("SIGTERM")
    return
  }
  const shell = join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe")
  execFile(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "(Get-Process -Id " + child.pid + " -ErrorAction Stop).CloseMainWindow()"],
  { timeout: 4_000, windowsHide: true }, () => {})
}

export function signedInTitle(value) {
  const title = String(value ?? "")
  if (!/pirten/i.test(title)) return false
  if (/连接|登录|login|sign\s*in|cloudflare|验证|challenge|just a moment/i.test(title)) return false
  return /仪表盘|dashboard|api\s*密钥|api\s*keys?|使用记录|usage/i.test(title)
}

async function windowTitle(pid) {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0) return ""
  const shell = join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe")
  try {
    const { stdout } = await runFile(shell, ["-NoProfile", "-NonInteractive", "-Command",
      "$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
      "(Get-Process -Id " + pid + " -ErrorAction SilentlyContinue).MainWindowTitle"],
    { encoding: "utf8", timeout: 4_000, windowsHide: true })
    return String(stdout).trim()
  } catch {
    return ""
  }
}

// The sign-in window stays an ordinary Chrome process. Watching only its public
// window title notices a loaded console without attaching a debugger, reading
// page content or changing navigator.webdriver.
export function watchSignedInWindow(window, onSignedIn, signal, { intervalMs = 2_000, stable = 3, title = windowTitle } = {}) {
  const pid = window?.pid
  if (!Number.isSafeInteger(pid) || pid <= 0) return () => {}
  let stopped = false
  let matches = 0
  const stop = () => { stopped = true }
  signal?.addEventListener("abort", stop, { once: true })
  const poll = async () => {
    while (!stopped && !signal?.aborted) {
      let value = ""
      try {
        value = await title(pid)
      } catch {
        // A transient process query failure must not end the sign-in watch.
      }
      matches = signedInTitle(value) ? matches + 1 : 0
      if (matches >= stable) {
        stop()
        onSignedIn()
        return
      }
      await delay(intervalMs)
    }
  }
  void poll()
  return () => {
    stop()
    signal?.removeEventListener("abort", stop)
  }
}

// Ordinary Chrome with an isolated profile. The interactive sign-in never
// exposes a debugging interface, automation flag or the user's everyday
// profile. Account data is read only after this process has exited.
export async function openChromeIdentity(url, { directory, signal, program = executable(), start = spawn }) {
  signal?.throwIfAborted()
  if (!isAbsolute(program) || !isAbsolute(directory)) throw new WebError("Chrome 路径无效")
  const child = start(program, [...profileArgs(directory), "--new-window", url], {
    shell: false, windowsHide: false, stdio: "ignore",
  })
  const closed = new Promise(resolve => child.once("exit", resolve))
  try {
    await once(child, "spawn")
  } catch {
    throw new WebError("无法启动 Google Chrome，请检查 PIRTEN_CHROME 设置")
  }
  let forced
  const close = () => requestClose(child)
  const stop = () => {
    close()
    forced ??= setTimeout(() => child.kill("SIGKILL"), 5_000)
  }
  const shutdown = async () => {
    if (child.exitCode != null) return closed
    requestClose(child)
    const exited = await Promise.race([closed.then(() => true), delay(5_000).then(() => false)])
    if (!exited && child.exitCode == null) child.kill("SIGKILL")
    return closed
  }
  signal?.addEventListener("abort", stop, { once: true })
  if (signal?.aborted) stop()
  closed.then(() => {
    clearTimeout(forced)
    signal?.removeEventListener("abort", stop)
  })
  return { closed, close, stop, shutdown, pid: child.pid }
}

import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { lstat, mkdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { attachChromePipe } from "./chrome-pipe.mjs"
import { WebError } from "./routes.mjs"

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

// Ordinary Chrome with an isolated profile. The optional private pipe is used
// only by the account-capture flow so the same signed-in process can read its
// own console before it is closed.
export async function openChromeIdentity(url, { directory, signal, program = executable(), start = spawn, pipe = false }) {
  signal?.throwIfAborted()
  if (!isAbsolute(program) || !isAbsolute(directory)) throw new WebError("Chrome 路径无效")
  const args = [...profileArgs(directory)]
  if (pipe) args.push("--remote-debugging-pipe")
  args.push("--new-window", url)
  const child = start(program, args, {
    shell: false, windowsHide: false,
    stdio: pipe ? ["ignore", "ignore", "ignore", "pipe", "pipe"] : "ignore",
  })
  const closed = new Promise(resolve => child.once("exit", resolve))
  try {
    await once(child, "spawn")
  } catch {
    throw new WebError("无法启动 Google Chrome，请检查 PIRTEN_CHROME 设置")
  }
  const channel = pipe
    ? attachChromePipe(child, signal, { failureMessage: "Chrome 临时窗口已退出，请重新登录" })
    : undefined
  let forced
  const close = () => channel ? channel.close().catch(() => {}) : requestClose(child)
  const stop = () => {
    close()
    forced ??= setTimeout(() => child.kill("SIGKILL"), 5_000)
  }
  signal?.addEventListener("abort", stop, { once: true })
  if (signal?.aborted) stop()
  closed.then(() => {
    clearTimeout(forced)
    signal?.removeEventListener("abort", stop)
  })
  return { closed, close, stop, pipe: channel }
}

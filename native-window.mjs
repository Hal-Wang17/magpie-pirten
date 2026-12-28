import childProcess from "node:child_process"
import os from "node:os"
import { isAbsolute, win32 } from "node:path"

const dashboard = "https://free.pirten.com/dashboard"
const httpsChoice = "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice"
const macHandler = [
  'ObjC.import("AppKit")',
  'const url = $.NSURL.URLWithString("https://example.com/")',
  'const app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url)',
  'ObjC.unwrap($.NSBundle.bundleWithURL(app).bundleIdentifier)',
].join("\n")

function readSetting(program, args) {
  const options = { shell: false, windowsHide: true, timeout: 2000, maxBuffer: 8192 }
  return new Promise((resolve, reject) => {
    childProcess.execFile(program, args, options, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout.trim().toLowerCase())
    })
  })
}

export async function detectDefaultBrowser() {
  try {
    const platform = os.platform()
    if (platform === "win32") {
      const reg = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe")
      const result = await readSetting(reg, ["query", httpsChoice, "/v", "ProgId"])
      const id = result.match(/^[ \t]*progid[ \t]+reg_sz[ \t]+(\S+)[ \t]*$/m)?.[1]
      if (id === "msedgehtm") return "edge"
      if (/^chromehtml(?:\.[a-p]{32})?$/.test(id)) return "chrome"
      if (/^chromiumhtml?(?:\.[a-p]{32})?$/.test(id)) return "chromium"
    } else if (platform === "linux") {
      const id = await readSetting("/usr/bin/xdg-settings", ["get", "default-web-browser"])
      if (["google-chrome.desktop", "google-chrome-stable.desktop", "com.google.chrome.desktop"].includes(id)) return "chrome"
      if (["microsoft-edge.desktop", "microsoft-edge-stable.desktop", "com.microsoft.edge.desktop"].includes(id)) return "edge"
      if (["chromium.desktop", "chromium-browser.desktop", "org.chromium.chromium.desktop", "chromium_chromium.desktop"].includes(id)) return "chromium"
    } else if (platform === "darwin") {
      const id = await readSetting("/usr/bin/osascript", ["-l", "JavaScript", "-e", macHandler])
      if (id === "com.google.chrome") return "chrome"
      if (id === "com.microsoft.edgemac") return "edge"
      if (id === "org.chromium.chromium") return "chromium"
    }
  } catch {
    return undefined
  }
}

export async function launchNativeWindow(executablePath, directory, signal) {
  signal?.throwIfAborted()
  if (![executablePath, directory].every(path => typeof path === "string" && isAbsolute(path))) {
    throw new Error("浏览器程序和专用目录需要使用绝对路径")
  }

  let child
  try {
    child = childProcess.spawn(executablePath, [
      "--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check",
      "--disable-background-mode", dashboard,
    ], { shell: false, stdio: "ignore" })
  } catch {
    throw new Error("无法启动浏览器登录窗口")
  }

  return new Promise((resolve, reject) => {
    function finish(error) {
      signal?.removeEventListener("abort", cancel)
      child.off("error", failed)
      child.off("exit", exited)
      if (signal?.aborted) reject(signal.reason)
      else if (error) reject(error)
      else resolve()
    }
    function failed() {
      finish(new Error("无法启动浏览器登录窗口"))
    }
    function exited(code) {
      finish(code === 0 ? undefined : new Error("浏览器登录窗口异常退出"))
    }
    function cancel() {
      // A failed spawn has no PID and will emit an error on the next tick.
      if (!child.pid) return
      try {
        if (!child.kill("SIGTERM")) finish()
      } catch {
        finish()
      }
    }
    child.once("error", failed)
    child.once("exit", exited)
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
  })
}

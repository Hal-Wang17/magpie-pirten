import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { handleHook } from "./desktop.mjs"
import { needsRefresh, readLimitCache, rulesDirectory } from "./limits-sync.mjs"

// The gateway may run without an open Magpie card host. Start a one-shot
// refresh outside the 10s hook budget and keep using the last verified limits.
async function loadRules(directory, name) {
  const snapshot = await readLimitCache(directory)
  if (name === "PostModelRequest" && needsRefresh(snapshot)) {
    try {
      const worker = fileURLToPath(new URL("./limits-worker.mjs", import.meta.url))
      const child = spawn(process.execPath, [worker], {
        cwd: import.meta.dirname, detached: true, windowsHide: true, stdio: "ignore",
      })
      child.on("error", () => {})
      child.unref()
    } catch { /* Refresh is best-effort. */ }
  }
  return snapshot
}

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  if (process.env.PIRTEN_CODEX_LAUNCHER === "1") return
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  // A desktop launch may have a different XDG_CONFIG_HOME than Magpie.
  const config = process.argv[2] === "--magpie-pirten-handoff"
    ? process.argv[3]
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
  if (!isAbsolute(config)) throw new Error()
  const result = await handleHook(event, rulesDirectory(), join(config, "settings.json"), undefined, loadRules)
  if (result) console.log(JSON.stringify(result))
}

main().catch(() => {
  console.error("Pirten 会话交接处理失败，请检查本地状态目录和项目交接文件。")
  process.exitCode = 1
})

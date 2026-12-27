import { homedir } from "node:os"
import { join } from "node:path"
import { handleHook } from "./desktop.mjs"

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  if (process.env.PIRTEN_CODEX_LAUNCHER === "1") return
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  const homeDir = process.env.CODEX_HOME || join(homedir(), ".codex")
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  const result = await handleHook(event, join(homeDir, "pirten-handoff"), join(config, "magpie", "settings.json"))
  if (result) console.log(JSON.stringify(result))
}

main().catch(() => {
  console.error("Pirten 会话交接处理失败，请检查本地状态目录和项目交接文件。")
  process.exitCode = 1
})

import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { handleHook } from "./desktop.mjs"

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  if (process.env.PIRTEN_CODEX_LAUNCHER === "1") return
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  const homeDir = process.env.CODEX_HOME || join(homedir(), ".codex")
  // A desktop launch may have a different XDG_CONFIG_HOME than Magpie.
  const config = process.argv[2] === "--magpie-pirten-handoff"
    ? process.argv[3]
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
  if (!isAbsolute(config)) throw new Error()
  const result = await handleHook(event, join(homeDir, "pirten-handoff"), join(config, "settings.json"))
  if (result) console.log(JSON.stringify(result))
}

main().catch(() => {
  console.error("Pirten 会话交接处理失败，请检查本地状态目录和项目交接文件。")
  process.exitCode = 1
})

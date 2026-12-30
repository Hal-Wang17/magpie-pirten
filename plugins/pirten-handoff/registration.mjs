import { isUtf8 } from "node:buffer"
import { execFile } from "node:child_process"
import { access, lstat, mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual, promisify } from "node:util"
import { withAccountLock } from "../../account-lock.mjs"
import { AppServer } from "../../app-server.mjs"
import { saveConfig } from "../../config-file.mjs"
import { WebError } from "../../routes.mjs"

const run = promisify(execFile)
const events = {
  PostModelRequest: null, PostToolUse: null, Stop: null,
  PreToolUse: "^new_context$", SessionStart: "^compact$",
}
const script = fileURLToPath(new URL("./hook.mjs", import.meta.url))
const marker = " --magpie-pirten-handoff "
const review = "请在 Codex CLI 的 /hooks 中审核并信任这五项，然后重启桌面端。"
const invalid = "无法安全更新 Codex 的 hooks.json，请检查文件格式、链接和读写权限。"

function quote(path) {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) throw new WebError("交接脚本需要有效的绝对路径。")
  if (process.platform !== "win32") return "'" + path.replaceAll("'", "'\\''") + "'"
  // A Windows hook may run under either PowerShell or cmd.
  if (/["$\x60%!]/.test(path)) throw new WebError("Magpie 路径含有 Windows 命令行会展开的字符，请更换目录。")
  return '"' + path + '"'
}

function owned(handler) {
  const command = handler?.command
  if (handler?.type !== "command" || typeof command !== "string" || !command.startsWith("node ")) return false
  // Only remove the standalone command we generate. A user's wrapper can
  // mention our script and marker while doing other work in the same line.
  const closing = process.platform === "win32" ? '"' : "'"
  const separator = command.indexOf(closing + marker + closing)
  if (separator < 0) return false
  const entry = command.slice(5, separator + 1)
  const config = command.slice(separator + 1 + marker.length)
  const quoted = process.platform === "win32" ? /^"[^"\r\n]+"$/ : /^'(?:[^'\r\n]|'\\'')+'$/
  return quoted.test(entry) && quoted.test(config) && /[/\\]plugins[/\\]pirten-handoff[/\\]hook\.mjs["']$/.test(entry)
}

function groupFor(command, matcher) {
  const group = { hooks: [{ type: "command", command, timeout: 10 }] }
  if (matcher) group.matcher = matcher
  return group
}

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value)
}

async function readConfig(file) {
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return { config: {}, source: "" }
  if (!info.isFile() || info.nlink !== 1) throw new WebError(invalid)
  const bytes = await readFile(file)
  if (!isUtf8(bytes)) throw new WebError(invalid)
  const source = bytes.toString("utf8")
  const config = JSON.parse(source.replace(/^\uFEFF/, ""), (_, value, context) => {
    if (typeof value !== "number" || Number.isSafeInteger(value)) return value
    if (!context?.source || !JSON.rawJSON) throw new WebError(invalid)
    return JSON.rawJSON(context.source)
  })
  if (!object(config) || (config.hooks !== undefined && !object(config.hooks))) throw new WebError(invalid)
  return { info, config, source }
}

// Match the dedicated argv marker and entry point, never a display label or
// a whole event. A user can add another handler to the same matcher group.
function plan(config, command, installing) {
  const hooks = { ...config.hooks }
  let count = 0
  let complete = true
  for (const [name, matcher] of Object.entries(events)) {
    const groups = hooks[name] ?? []
    if (hooks[name] === null || !Array.isArray(groups)) throw new WebError(invalid)
    const expected = groupFor(command, matcher)
    const kept = []
    let matches = 0
    let exact = false
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) throw new WebError(invalid)
      const others = group.hooks.filter(hook => !owned(hook))
      if (others.length === group.hooks.length) {
        kept.push(group)
        continue
      }
      if (installing && !matches) kept.push(expected)
      matches += group.hooks.length - others.length
      if (isDeepStrictEqual(group, expected)) exact = true
      if (others.length) kept.push({ ...group, hooks: others })
    }
    count += matches
    complete &&= matches === 1 && exact
    if (installing && !matches) kept.push(expected)
    if (kept.length) hooks[name] = kept
    else if (matches) delete hooks[name]
  }
  return { count, complete, next: { ...config, hooks } }
}

async function checkNode(directory) {
  try {
    await access(script)
    const { stdout } = await run("node", ["--version"], {
      cwd: directory, windowsHide: true, timeout: 3000, maxBuffer: 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    })
    if (Number(/^v(\d+)\./.exec(stdout)?.[1]) >= 22) return
  } catch {}
  throw new WebError("请检查 Magpie 插件文件以及 PATH 中的 Node.js 22 或更高版本。")
}

function report(result, command, enabled) {
  const { listing, hooksEnabled, tokenBudget } = result
  if (hooksEnabled === false) return "Codex 的 Hooks 功能已关闭。请启用后重新检查。"
  const registered = listing.hooks.filter(hook => hook.source === "user" && hook.command === command)
  const found = Object.entries(events).filter(([name, matcher]) => registered.some(hook =>
    hook.eventName === name[0].toLowerCase() + name.slice(1) && (hook.matcher ?? null) === matcher))
  if (found.length !== 5) return "Codex 只识别到 " + found.length + "/5 项交接钩子，请检查 /hooks 和配置目录。"
  if (registered.length > 5) return "Codex 检测到重复的交接命令，请在 /hooks 中检查配置来源。"
  if (registered.some(hook => !hook.enabled)) return "Codex 已禁用部分交接钩子，请在 /hooks 中启用。"
  const trusted = registered.filter(hook => hook.trustStatus === "trusted").length
  const trust = trusted === 5 ? "5 项交接钩子均已信任。" : "已信任 " + trusted + "/5 项，交接尚未就绪。" + review
  const option = enabled ? "Magpie 自动交接已开启。" : "请在 Pirten 插件选项中开启自动交接。"
  const window = tokenBudget === false ? "当前默认配置未开 token_budget，原聊天换窗需在项目中启用。" : ""
  return trust + option + window
}

const check = { id: "handoff-check", label: "检查 Codex 交接" }
const install = {
  id: "handoff-install", label: "安装 Codex 交接",
  confirm: "为本机所有 Pirten 账号在 Codex 用户 hooks.json 中注册五项交接钩子。安装后需要在 Codex 的 /hooks 中审核并信任。",
}
const remove = {
  id: "handoff-remove", label: "移除 Codex 交接",
  confirm: "移除由 Magpie 注册的 Pirten 交接钩子。所有 Pirten 账号都会停止自动交接。",
}

export function handoffManager(directory, enabled, {
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
  inspect = AppServer.inspectHooks,
} = {}) {
  const file = join(home, "hooks.json")
  const command = () => "node " + quote(script) + marker + quote(directory)

  async function inspectCodex(signal) {
    const status = await inspect(directory, signal).catch(() => undefined)
    signal?.throwIfAborted()
    if (!Array.isArray(status?.listing?.hooks) || !status.codexHome || relative(home, status.codexHome)) {
      throw new WebError("无法确认 Codex 的交接配置，请检查 Codex CLI 版本、PATH 和 CODEX_HOME。")
    }
    if (status.listing.hooks.some(hook => hook.pluginId?.startsWith("pirten-handoff@"))) {
      throw new WebError("已检测到旧版 Codex 交接插件，请先在 Codex 卸载该插件再从 Magpie 安装，避免重复计数。")
    }
    return status
  }

  async function actions() {
    try {
      if (!isAbsolute(home)) return [check]
      const { config } = await readConfig(file)
      const { count, complete } = plan(config, command(), false)
      if (!count) return [check, install]
      if (!complete) return [{ ...install, label: "修复 Codex 交接" }, remove]
      return [check, remove]
    } catch {
      return [check]
    }
  }

  async function change(installing, signal) {
    if (installing) await mkdir(home, { recursive: true, mode: 0o700 })
    const lock = join(home, ".magpie-pirten-hooks.lock")
    const timeout = AbortSignal.timeout(5000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    return withAccountLock(lock, stop, async () => {
      const { info, source, config } = await readConfig(file)
      const { count, complete, next } = plan(config, command(), installing)
      if (installing ? complete : !count) return false
      if (info && !(info.mode & 0o200)) throw new WebError(invalid)
      const newline = source.includes("\r\n") ? "\r\n" : "\n"
      const output = JSON.stringify(next, null, 2).replaceAll("\n", newline) + newline
      stop.throwIfAborted()
      if (!await saveConfig(file, info, source, output)) throw new WebError("hooks.json 刚刚发生变化，请刷新后重试。")
      return true
    })
  }

  async function action(id, signal) {
    if (![check.id, install.id, remove.id].includes(id)) return
    try {
      signal?.throwIfAborted()
      if (!isAbsolute(home)) throw new WebError("CODEX_HOME 需要是绝对路径。")
      if (id === remove.id) {
        const changed = await change(false, signal)
        return { message: changed ? "已移除 Pirten 交接钩子，请重启 Codex 桌面端。" : "交接钩子已移除。" }
      }
      await checkNode(directory)
      const { config } = await readConfig(file)
      const state = plan(config, command(), false)
      const status = await inspectCodex(signal)
      if (id === check.id && !state.complete) {
        return { message: state.count ? "交接钩子需要修复，请刷新卡片后点「修复 Codex 交接」。" : "尚未安装，请点「安装 Codex 交接」。" }
      }
      if (id === check.id || state.complete) return { message: report(status, command(), enabled()) }

      // Re-read Codex after writing, including when another card installed
      // the same hooks while we were waiting for the lock.
      const changed = await change(true, signal)
      const prefix = changed ? "已注册五项交接钩子。" : ""
      try {
        const current = await inspectCodex(signal)
        return { message: prefix + report(current, command(), enabled()) }
      } catch (error) {
        if (!changed || signal?.aborted) throw error
        return { message: prefix + "暂时无法确认加载状态，请点「检查 Codex 交接」重试。" }
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof WebError) throw error
      throw new WebError(invalid)
    }
  }
  return { actions, action }
}

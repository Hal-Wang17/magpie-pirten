import { execFile } from "node:child_process"
import { access, lstat, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual, promisify } from "node:util"
import { retryBusyFile, withAccountLock } from "../../account-lock.mjs"
import { AppServer } from "../../app-server.mjs"
import { readConfigObject, saveConfig } from "../../config-file.mjs"
import { WebError } from "../../routes.mjs"
import { catalogNames, catalogPlan, catalogReport } from "./catalog.mjs"
import { readLimitCache, rulesDirectory } from "./limits-sync.mjs"
import { limitsReport } from "./public-limits.mjs"

const run = promisify(execFile)
const events = {
  PostModelRequest: null, PostToolUse: null, Stop: null,
  PreToolUse: "^new_context$", SessionStart: "^compact$", PreCompact: "^(auto|manual)$",
}
const hookCount = Object.keys(events).length
const script = fileURLToPath(new URL("./hook.mjs", import.meta.url))
const marker = " --magpie-pirten-handoff "
const review = "请在 Codex CLI 的 /hooks 中审核并信任这六项，然后重启桌面端。"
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
  const current = await readConfigObject(file)
  if (current.config.hooks !== undefined && !object(current.config.hooks)) throw new WebError(invalid)
  return current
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

function report(result, command, enabled, catalogs) {
  const { listing, hooksEnabled, tokenBudget } = result
  if (hooksEnabled === false) return "Codex 的 Hooks 功能已关闭。请启用后重新检查。"
  const registered = listing.hooks.filter(hook => hook.source === "user" && hook.command === command)
  const found = Object.entries(events).filter(([name, matcher]) => registered.some(hook =>
    hook.eventName === name[0].toLowerCase() + name.slice(1) && (hook.matcher ?? null) === matcher))
  if (found.length !== hookCount) return "Codex 只识别到 " + found.length + "/" + hookCount + " 项交接钩子，请检查 /hooks 和配置目录。"
  if (registered.length > hookCount) return "Codex 检测到重复的交接命令，请在 /hooks 中检查配置来源。"
  if (registered.some(hook => !hook.enabled)) return "Codex 已禁用部分交接钩子，请在 /hooks 中启用。"
  const trusted = registered.filter(hook => hook.trustStatus === "trusted").length
  const trust = trusted === hookCount ? hookCount + " 项交接钩子均已信任。"
    : "已信任 " + trusted + "/" + hookCount + " 项，交接尚未就绪。" + review
  const option = enabled ? "Magpie 自动交接已开启。" : "请在 Pirten 插件选项中开启自动交接。"
  const guard = catalogs.blockCompaction ? "禁止 Codex 压缩已开启。" : "禁止 Codex 压缩已关闭。"
  return trust + option + guard + catalogReport(catalogs, tokenBudget, enabled)
}

const check = { id: "handoff-check", label: "检查 Codex 交接" }
const install = {
  id: "handoff-install", label: "安装 Codex 交接",
  confirm: "为所有 Pirten 账号注册六项 Codex 钩子，并为 Magpie 目录中的 Pirten 模型应用原聊天交接提示和压缩设置。请在 /hooks 审核信任后重启 Codex。",
}
const repair = { ...install, label: "修复 Codex 交接" }
const remove = {
  id: "handoff-remove", label: "移除 Codex 交接",
  confirm: "移除插件注册的交接钩子和交接提示，恢复插件管理的 Pirten 模型压缩阈值。所有 Pirten 账号都会停止自动交接。",
}

// Catalogs can be regenerated by Magpie while the card action is running.
// Write hooks last and roll back only files that still match our own write.
async function applyChanges(changes, signal) {
  const written = []
  try {
    for (const change of changes) {
      signal.throwIfAborted()
      const { file, info, source, output } = change
      if (!await saveConfig(file, info, source, output, signal)) throw new Error("Concurrent update")
      written.push(change)
    }
  } catch (error) {
    for (const { file, source, output } of written.reverse()) {
      try {
        const current = await readConfigObject(file)
        if (current.source === output) await saveConfig(file, current.info, output, source)
      } catch { /* Preserve concurrent changes. The next repair rechecks each file. */ }
    }
    if (signal.aborted) throw error
    throw new WebError("模型目录或 hooks.json 更新失败，请刷新卡片、检查文件权限后重试。")
  }
}

export function handoffManager(directory, enabled, {
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
  inspect = AppServer.inspectHooks,
  blockCompaction = () => true,
} = {}) {
  const file = join(home, "hooks.json")
  const checkCatalogs = () => catalogPlan(home, "check", blockCompaction())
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

  async function registration(signal) {
    const { config } = await retryBusyFile(() => readConfig(file), signal)
    return plan(config, command(), false)
  }

  // The host can replace either catalog after a card has already refreshed.
  // Poll metadata only, including the file ID for same-size atomic replacements.
  // Read live options so switching handoff back on also triggers a scan.
  function watchCatalogs() {
    if (!isAbsolute(home)) return
    const files = [file, ...catalogNames.map(name => join(home, name))]
    let previous
    let retryAt = Infinity
    let busy = false
    async function scan() {
      if (busy) return
      busy = true
      try {
        const stamp = await Promise.all(files.map(async path => {
          const info = await lstat(path).catch(error => {
            if (error.code !== "ENOENT") throw error
          })
          return info && [info.ino, info.mtimeMs, info.size]
        }))
        stamp.push(enabled(), blockCompaction())
        if (isDeepStrictEqual(previous, stamp) && Date.now() < retryAt) return
        previous = stamp
        if ((await registration()).complete) await refill()
        retryAt = Infinity
      } catch {
        // A changed file is retried immediately. Back off for persistent errors.
        retryAt = Date.now() + 30_000
      } finally {
        busy = false
      }
    }
    return setInterval(scan, 2000).unref()
  }

  async function refill() {
    const { missing, legacy, compactionPending } = await checkCatalogs()
    if (compactionPending || (enabled() && (missing || legacy))) await change("refill")
  }

  async function actions() {
    try {
      if (!isAbsolute(home)) return [check]
      const { count, complete } = await registration()
      if (!count) {
        const catalogs = await checkCatalogs()
        return catalogs.owned || catalogs.hasCompactionSetting ? [check, install, remove] : [check, install]
      }
      if (!complete) return [repair, remove]
    } catch {
      return [check]
    }
    try {
      await refill()
      return [check, remove]
    } catch {
      return [check, repair, remove]
    }
  }

  async function change(operation, signal) {
    if (operation === "install") await mkdir(home, { recursive: true, mode: 0o700 })
    const lock = join(home, ".magpie-pirten-hooks.lock")
    const timeout = AbortSignal.timeout(5000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    return withAccountLock(lock, stop, async () => {
      const { info, source, config } = await readConfig(file)
      const installing = operation !== "remove"
      const { count, complete, next } = plan(config, command(), installing)
      // A removal or option change can win the lock while a scan is pending.
      // Never register hooks, create catalogs or repair paths in the background.
      if (operation === "refill" && !complete) return
      const handoff = enabled()
      const block = blockCompaction()
      let mode = operation
      if (operation === "refill") mode = handoff ? "install" : "compaction"
      const catalogs = await catalogPlan(home, mode, block)
      const hooksChanged = installing ? !complete : count > 0
      const changes = [...catalogs.changes]
      if (hooksChanged) {
        if (info && !(info.mode & 0o200)) throw new WebError(invalid)
        const newline = source.includes("\r\n") ? "\r\n" : "\n"
        const output = JSON.stringify(next, null, 2).replaceAll("\n", newline) + newline
        changes.push({ file, info, source, output })
      }
      if (operation === "refill" && (enabled() !== handoff || blockCompaction() !== block)) return
      await applyChanges(changes, stop)
      return { hooksChanged, catalogChanged: catalogs.changes.length > 0 }
    })
  }

  async function action(id, signal) {
    if (![check.id, install.id, remove.id].includes(id)) return
    try {
      signal?.throwIfAborted()
      if (!isAbsolute(home)) throw new WebError("CODEX_HOME 需要是绝对路径。")
      if (id === remove.id) {
        const { hooksChanged, catalogChanged } = await change("remove", signal)
        return { message: hooksChanged || catalogChanged ? "已移除 Pirten 交接钩子和插件管理的交接提示及压缩设置，请重启 Codex。" : "交接钩子已移除。" }
      }
      await checkNode(directory)
      const state = await registration(signal)
      const status = await inspectCodex(signal)
      if (id === check.id) {
        const rules = limitsReport(await readLimitCache(rulesDirectory(home)))
        const missing = state.count ? "交接钩子需要修复，请刷新卡片后点「修复 Codex 交接」。" : "尚未安装，请点「安装 Codex 交接」。"
        const message = state.complete ? report(status, command(), enabled(), await checkCatalogs()) : missing
        return { message: message + "\n" + rules }
      }

      const { hooksChanged, catalogChanged } = await change("install", signal)
      let prefix = hooksChanged ? "已注册六项交接钩子。" : ""
      if (catalogChanged) prefix += "已更新 Pirten 原聊天交接提示和压缩设置，请重启 Codex。"
      try {
        const current = await inspectCodex(signal)
        return { message: prefix + report(current, command(), enabled(), await checkCatalogs()) }
      } catch (error) {
        if ((!hooksChanged && !catalogChanged) || signal?.aborted) throw error
        return { message: prefix + "暂时无法确认加载状态，请点「检查 Codex 交接」重试。" }
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof WebError) throw error
      throw new WebError(invalid)
    }
  }
  return { actions, action, watchCatalogs }
}

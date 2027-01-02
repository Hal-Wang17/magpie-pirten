import { isUtf8 } from "node:buffer"
import { lstat, readFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { withAccountLock } from "./account-lock.mjs"
import { saveConfig } from "./config-file.mjs"

export const MODEL_ROW = "可用模型"
export const IN_PROGRESS_ROW = "进行中会话"
export const TIER_ROW = "账号档位"
const hiddenKeys = [MODEL_ROW, IN_PROGRESS_ROW, TIER_ROW].map(name => "pirten|" + name)

// Account rows and Overview share a quota. Only Overview applies Magpie's
// provider|window visibility list, which its settings CLI cannot set.
function hiddenRows(source) {
  const settings = JSON.parse(source.replace(/^\uFEFF/, ""))
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return
  const rows = settings.usageWindowsHidden ?? []
  if (Array.isArray(rows) && rows.every(row => typeof row === "string")) return rows
}

// Insert only missing rows. Re-encoding all settings would rewrite unrelated
// values (including integers outside JavaScript's safe range).
function addHiddenRows(source, rows, missing) {
  const keys = missing.map(name => JSON.stringify(name)).join(", ")
  const field = /"usageWindowsHidden"\s*:\s*(\[|null)/g
  const matches = [...source.matchAll(field)]
  if (matches.length > 1) return
  let next
  if (matches.length) {
    const [match] = matches
    const start = match.index + match[0].length
    next = match[1] === "["
      ? source.slice(0, start) + keys + (rows.length ? ", " : "") + source.slice(start)
      : source.slice(0, start - 4) + "[" + keys + "]" + source.slice(start)
  } else {
    const start = source.indexOf("{") + 1
    const comma = source.slice(start).trimStart().startsWith("}") ? "" : ","
    next = source.slice(0, start) + '\n  "usageWindowsHidden": [' + keys + "]" + comma + source.slice(start)
  }
  const updated = hiddenRows(next)
  if (updated?.length === rows.length + missing.length && missing.every((key, i) => updated[i] === key)) return next
}

async function readSettings(file) {
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  // A missing file is a new install. Magpie uses dockSettled to distinguish
  // its current defaults from an older installation's Dock choices.
  if (!info) return { source: '{\n  "dockSettled": true\n}\n', rows: [] }
  if (!info.isFile()) return {}
  const bytes = await readFile(file)
  if (!isUtf8(bytes)) return {}
  const source = bytes.toString("utf8")
  return { info, source, rows: hiddenRows(source) }
}

async function configure(directory) {
  const file = join(directory, "settings.json")
  const current = await readSettings(file)
  if (!current.rows || hiddenKeys.every(key => current.rows.includes(key))) return current.rows
  const lock = join(directory, ".pirten-overview.lock")
  return withAccountLock(lock, AbortSignal.timeout(2000), async () => {
    const { info, source, rows } = await readSettings(file)
    if (!rows) return
    const missing = hiddenKeys.filter(key => !rows.includes(key))
    if (!missing.length || (info && (info.nlink !== 1 || !(info.mode & 0o200)))) return rows
    const next = addHiddenRows(source, rows, missing)
    if (next && await saveConfig(file, info, source, next)) return [...missing, ...rows]
  })
}

export async function accountRowVisibility({ magpie, project, directory }) {
  if (!magpie || project?.id !== "magpie" || !isAbsolute(directory ?? "")) return () => false
  const rows = await configure(directory).catch(() => undefined)
  if (!rows) return () => false
  const hidden = new Set(rows)
  // Magpie shows every row again when hiding them would leave a blank card.
  return (name, windows) => hidden.has("pirten|" + name) && windows.some(row => !hidden.has("pirten|" + row.name))
}

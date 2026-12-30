import { isUtf8 } from "node:buffer"
import { randomUUID } from "node:crypto"
import { link, lstat, open, readFile, rename, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { withAccountLock } from "./account-lock.mjs"

export const MODEL_ROW = "可用模型"
const hiddenKey = "pirten|" + MODEL_ROW

// Account rows and Overview share a quota. Only Overview applies Magpie's
// provider|window visibility list, which its settings CLI cannot set.
function hiddenRows(source) {
  const settings = JSON.parse(source.replace(/^\uFEFF/, ""))
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return
  const rows = settings.usageWindowsHidden ?? []
  if (Array.isArray(rows) && rows.every(row => typeof row === "string")) return rows
}

// Insert only our row. Re-encoding all settings would rewrite unrelated
// values (including integers outside JavaScript's safe range).
function addModelRow(source, rows) {
  const key = JSON.stringify(hiddenKey)
  const field = /"usageWindowsHidden"\s*:\s*(\[|null)/g
  const matches = [...source.matchAll(field)]
  if (matches.length > 1) return
  let next
  if (matches.length) {
    const [match] = matches
    const start = match.index + match[0].length
    next = match[1] === "["
      ? source.slice(0, start) + key + (rows.length ? ", " : "") + source.slice(start)
      : source.slice(0, start - 4) + "[" + key + "]" + source.slice(start)
  } else {
    const start = source.indexOf("{") + 1
    const comma = source.slice(start).trimStart().startsWith("}") ? "" : ","
    next = source.slice(0, start) + '\n  "usageWindowsHidden": [' + key + "]" + comma + source.slice(start)
  }
  const updated = hiddenRows(next)
  if (updated?.[0] === hiddenKey && updated.length === rows.length + 1) return next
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

async function saveSettings(directory, file, info, source, next) {
  const temp = join(directory, ".pirten-overview-" + randomUUID())
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(next)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (info) {
      // A concurrent save by Magpie takes precedence over this migration.
      if (await readFile(file, "utf8") !== source) return false
      await rename(temp, file)
    } else {
      await link(temp, file)
    }
    return true
  } finally {
    await rm(temp, { force: true })
  }
}

async function configure(directory) {
  const file = join(directory, "settings.json")
  const current = await readSettings(file)
  if (!current.rows || current.rows.includes(hiddenKey)) return current.rows
  const lock = join(directory, ".pirten-overview.lock")
  return withAccountLock(lock, AbortSignal.timeout(2000), async () => {
    const { info, source, rows } = await readSettings(file)
    if (!rows || rows.includes(hiddenKey)) return rows
    if (info && (info.nlink !== 1 || !(info.mode & 0o200))) return
    const next = addModelRow(source, rows)
    if (next && await saveSettings(directory, file, info, source, next)) return [hiddenKey, ...rows]
  })
}

export async function accountModelVisibility({ magpie, project, directory }) {
  if (!magpie || project?.id !== "magpie" || !isAbsolute(directory ?? "")) return () => false
  const rows = await configure(directory).catch(() => undefined)
  if (!rows) return () => false
  const hidden = new Set(rows)
  // Magpie shows every row again when hiding them would leave a blank card.
  return windows => windows.some(row => !hidden.has("pirten|" + row.name))
}

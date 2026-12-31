import { isUtf8 } from "node:buffer"
import { randomUUID } from "node:crypto"
import { constants, copyFile, link, lstat, open, readFile, rename, rm } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

// Config files and model requests can both contain 64-bit IDs. Keep the
// original JSON literal when a JavaScript number would lose information.
export function parseExactJson(source) {
  return JSON.parse(source, (_, value, context) => {
    if (typeof value !== "number" || Number.isSafeInteger(value) && !Object.is(value, -0)) return value
    if (!context?.source || !JSON.rawJSON) throw new Error("Cannot preserve number")
    return JSON.rawJSON(context.source)
  })
}

// Only edit a standalone UTF-8 JSON object.
export async function readConfigObject(file) {
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return { file, config: {}, source: "" }
  if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid configuration file")
  const handle = await open(file, "r")
  let bytes
  try {
    const current = await handle.stat()
    if (current.dev !== info.dev || current.ino !== info.ino) throw new Error("Configuration file changed")
    bytes = await handle.readFile()
  } finally {
    await handle.close()
  }
  if (!isUtf8(bytes)) throw new Error("Invalid encoding")
  const source = bytes.toString("utf8")
  const config = parseExactJson(source.replace(/^\uFEFF/, ""))
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid JSON object")
  return { file, info, config, source }
}

// The caller holds the plugin's lock. Magpie, Codex or an external editor
// may still have saved their own changes while we prepared the new file.
export async function saveConfig(file, info, source, next, signal) {
  const temp = file + ".pirten-" + randomUUID() + ".tmp"
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(next)
      await handle.sync()
    } finally {
      await handle.close()
    }
    signal?.throwIfAborted()
    if (!info) {
      // A new hard link can block later replacement under Bun on Windows.
      // Both paths fail if a concurrent writer has already created the file.
      if (process.platform === "win32") await copyFile(temp, file, constants.COPYFILE_EXCL)
      else await link(temp, file)
      return true
    }
    // On Windows a reader can briefly block replacement. Revalidate the
    // original file after each delay in case another writer saved it first.
    for (let attempt = 0; ; attempt++) {
      const current = await lstat(file)
      if (!current.isFile() || current.nlink !== 1 || current.dev !== info.dev || current.ino !== info.ino ||
          await readFile(file, "utf8") !== source) return false
      signal?.throwIfAborted()
      try {
        await rename(temp, file)
        return true
      } catch (error) {
        if (process.platform !== "win32" || attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error
        await delay(20 * 2 ** attempt, undefined, { signal })
      }
    }
  } finally {
    await rm(temp, { force: true })
  }
}

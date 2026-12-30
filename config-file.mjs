import { randomUUID } from "node:crypto"
import { link, lstat, open, readFile, rename, rm } from "node:fs/promises"

// The caller holds the plugin's lock. Magpie, Codex or an external editor
// may still have saved their own changes while we prepared the new file.
export async function saveConfig(file, info, source, next) {
  const temp = file + ".pirten-" + randomUUID() + ".tmp"
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(next)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (info) {
      const current = await lstat(file)
      if (!current.isFile() || current.nlink !== 1 || current.dev !== info.dev || current.ino !== info.ino ||
          await readFile(file, "utf8") !== source) return false
      await rename(temp, file)
    } else {
      await link(temp, file)
    }
    return true
  } finally {
    await rm(temp, { force: true })
  }
}

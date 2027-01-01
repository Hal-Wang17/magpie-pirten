import { randomUUID } from "node:crypto"
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises"

export async function readRegularFile(path, maxBytes) {
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile() || info.nlink !== 1 || info.size > maxBytes) return
  const file = await open(path, "r").catch(() => null)
  if (!file) return
  try {
    const stat = await file.stat()
    if (stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) return
    return await file.readFile("utf8")
  } finally {
    await file.close()
  }
}

export async function saveState(file, state) {
  const temp = file + "." + randomUUID() + ".tmp"
  try {
    await writeFile(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 })
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

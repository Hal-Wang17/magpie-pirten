import { createHash, randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { withIdentityRead } from "./chrome-identity.mjs"

const panel = fileURLToPath(new URL("./panel/", import.meta.url))
const prefix = ":root{--pirten-models:"
const suffix = ";}"
const lifetime = 10 * 60_000

async function previousReadings(path) {
  try {
    const text = await readFile(path, "utf8")
    if (text.startsWith(prefix) && text.endsWith(suffix)) {
      const entries = JSON.parse(text.slice(prefix.length, -suffix.length))
      if (Array.isArray(entries)) return entries
    }
  } catch {}
  return []
}

export function accountLabel(slot, owner) {
  if (typeof owner === "string" && /^[a-f0-9]{64}$/i.test(owner)) return "账号 " + owner.slice(0, 12)
  const digest = createHash("sha256").update(slot).digest("hex").slice(0, 6)
  return (owner ? "账号 " : "密钥 ") + digest
}

export async function publishModels(slot, owner, directory, folder = panel) {
  const id = createHash("sha256").update(slot).digest("hex").slice(0, 16)
  const account = accountLabel(slot, owner)
  const path = join(folder, "readings.css")
  const signal = AbortSignal.timeout(2_000)
  await withIdentityRead(folder, signal, async () => {
    const now = Date.now()
    const previous = await previousReadings(path)
    const entries = previous.filter(item => item?.id !== id && item?.expires > now)
    entries.push({ id, account, expires: now + lifetime, ...directory })
    entries.sort((first, second) => first.account.localeCompare(second.account))
    const temp = join(folder, ".readings-" + randomUUID() + ".tmp")
    try {
      await writeFile(temp, prefix + JSON.stringify(entries) + suffix, { flag: "wx", mode: 0o600 })
      await rename(temp, path)
    } finally {
      await rm(temp, { force: true })
    }
  })
}

import { randomUUID } from "node:crypto"
import { lstat, open, readFile, rm } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { WebError } from "./routes.mjs"

// Windows can briefly deny an open while another process finishes creating
// or deleting a file. Retry only the open/read, never the protected operation.
export async function retryBusyFile(operation, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 4 || !["EBUSY", "EPERM"].includes(error.code)) throw error
      await delay(25, undefined, { signal })
    }
  }
}

// Magpie can run account refreshes in separate plugin hosts. A dead host
// must not block the next refresh, or remove a newer host's lock on exit.
export async function withAccountLock(file, signal, task) {
  const claim = file + ".take"
  const nonce = randomUUID()
  const started = Date.now()
  let handle
  while (!handle) {
    signal?.throwIfAborted()
    if (Date.now() - started > 30_000) throw new WebError("账号信息正在更新，请稍后重试")
    try {
      handle = await retryBusyFile(() => open(file, "wx", 0o600), signal)
      await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }))
      await handle.sync()
    } catch (error) {
      if (handle) { await handle.close(); await rm(file, { force: true }); throw error }
      signal?.throwIfAborted()
      if (error.code !== "EEXIST") throw new WebError("无法锁定 Pirten 账号信息，请检查目录权限")
      let takeover
      try {
        takeover = await retryBusyFile(() => open(claim, "wx", 0o600), signal)
        const info = await lstat(file).catch(() => null)
        let previous
        try { previous = JSON.parse(await readFile(file, "utf8")) } catch {}
        let alive = true
        if (Number.isSafeInteger(previous?.pid) && previous.pid > 0) {
          try { process.kill(previous.pid, 0) } catch (error) { alive = error.code !== "ESRCH" }
        } else alive = !info || Date.now() - info.mtimeMs < 10_000
        if (!alive) await rm(file, { force: true })
      } catch (error) {
        signal?.throwIfAborted()
        if (error.code !== "EEXIST" && error.code !== "ENOENT") throw new WebError("无法核对 Pirten 账号锁")
      } finally {
        if (takeover) { await takeover.close(); await rm(claim, { force: true }) }
      }
      await delay(100, undefined, { signal })
    }
  }
  try {
    signal?.throwIfAborted()
    return await task()
  } finally {
    await handle.close()
    let current
    try { current = JSON.parse(await readFile(file, "utf8")) } catch {}
    if (current?.nonce === nonce) await rm(file, { force: true })
  }
}

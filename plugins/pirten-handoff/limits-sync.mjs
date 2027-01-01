import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { withAccountLock } from "../../account-lock.mjs"
import { readRegularFile, saveState } from "./state-file.mjs"
import { DEFAULT_LIMITS } from "./rules.mjs"
import { parsePublicLimits, validLimits } from "./public-limits.mjs"
import { requestPublicRules } from "./rules-request.mjs"

const minute = 60_000
const fallback = { limits: DEFAULT_LIMITS, updatedAt: 0, attemptedAt: 0 }
const cacheName = "session-limits.json"

export function rulesDirectory(home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  return join(home, "pirten-handoff")
}

export function needsRefresh({ updatedAt, attemptedAt }, now = Date.now()) {
  const delay = attemptedAt > updatedAt ? minute : 15 * minute
  return !attemptedAt || attemptedAt > now || now - attemptedAt >= delay
}

export async function readLimitCache(directory = rulesDirectory()) {
  if (!isAbsolute(directory)) return fallback
  try {
    const raw = await readRegularFile(join(directory, cacheName), 2048)
    if (!raw) return fallback
    const { limits, updatedAt, attemptedAt } = JSON.parse(raw)
    if (!Number.isSafeInteger(updatedAt) || !Number.isSafeInteger(attemptedAt) ||
        updatedAt < 0 || attemptedAt < updatedAt) return fallback
    if (updatedAt === 0) return { ...fallback, attemptedAt }
    if (validLimits(limits)) return { limits, updatedAt, attemptedAt }
  } catch { /* An incomplete cache must not interrupt a handoff. */ }
  return fallback
}

// Serialize only writers. Hooks read the last complete snapshot without
// waiting for another account, a slow network or a Windows proxy.
export async function refreshLimits(directory = rulesDirectory(), request = requestPublicRules) {
  if (!isAbsolute(directory)) return fallback
  let previous = await readLimitCache(directory)
  if (!needsRefresh(previous)) return previous
  const file = join(directory, cacheName)
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    return await withAccountLock(file + ".lock", AbortSignal.timeout(750), async () => {
      previous = await readLimitCache(directory)
      if (!needsRefresh(previous)) return previous
      let limits
      try {
        limits = parsePublicLimits(await request())
      } catch { /* Keep the last good rules and retry after the backoff. */ }
      const attemptedAt = Date.now()
      const next = limits
        ? { limits, updatedAt: attemptedAt, attemptedAt }
        : { ...previous, attemptedAt }
      await saveState(file, next)
      return next
    })
  } catch {
    return previous
  }
}

export function watchLimits(enabled, directory = rulesDirectory(), request = requestPublicRules) {
  let current = fallback
  let pending
  function refresh() {
    if (!enabled()) return
    if (!pending) {
      pending = refreshLimits(directory, request)
        .then(snapshot => { current = snapshot })
        .finally(() => { pending = undefined })
    }
    return pending
  }
  const timer = setInterval(refresh, minute).unref()
  return {
    refresh,
    get limits() { return current.limits },
    close() { clearInterval(timer) },
  }
}

import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { promisify, stripVTControlCharacters } from "node:util"
import { withAccountLock } from "./account-lock.mjs"
import { DEFAULT_CONCURRENCY } from "./concurrency.mjs"

const run = promisify(execFile)

// The command prints the account's effective limit after both reads and writes.
// An unrecognised response must never be interpreted as an inherited setting.
export function parseAccountLimit(output) {
  const line = stripVTControlCharacters(output).trim()
  const match = line.match(/ · (?:at most ([0-9]+)|no limit) at once(?: \((its own|.+’s|.+'s)\))?$/)
  if (!match || (match[1] && !match[2])) throw new Error("无法核实 Magpie 账号并发设置")
  return { limit: Number(match[1] ?? 0), own: match[2] === "its own" }
}

async function accountLimit(account, value) {
  const args = ["provider", "account-concurrency", "pirten", account]
  if (value !== undefined) args.push(String(value))
  const { stdout } = await run(process.env.MAGPIE_EXE, args, {
    windowsHide: true, timeout: 5000, maxBuffer: 32_768,
    env: { ...process.env, MAGPIE_PIRTEN_SYNC: "1" },
  })
  return parseAccountLimit(stdout)
}

// By default only manage an override that matches our last write.
// Following upstream can replace other limits, but a matching manual
// value is still the user's when they turn the option off.
// null drops that ownership marker, undefined leaves it untouched.
async function reconcile(command, account, previous, limit, followUpstream) {
  let state = await command(account)
  if (state.own) {
    const managed = state.limit === previous
    if (!managed && !followUpstream) return null
    if (state.limit === limit) return managed ? previous : null
    if (limit === DEFAULT_CONCURRENCY) {
      state = await command(account, "default")
      if (state.own) return
    }
  }
  if (!state.own && state.limit > 0) {
    if (state.limit === limit) return null
    if (!followUpstream && state.limit !== DEFAULT_CONCURRENCY && state.limit < limit) return null
  }
  const saved = await command(account, limit)
  if (saved.own && saved.limit === limit) return limit
}

// The gateway chooses an account before it invokes fetch. Register positive
// limits at refresh time. Magpie interprets a native zero as unlimited.
export async function syncGatewayLimit(auth, limit, command = accountLimit, followUpstream = false) {
  const { accountId, pirten, metadata } = auth
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return
  const owner = metadata?.pirtenOwner
  if (typeof owner !== "string" || !/^[a-f0-9]{12,64}$/.test(owner)) return
  const id = owner.slice(0, 12)
  if (accountId !== "Pirten · 网页账号 " + id && accountId !== "Pirten · 账号 " + id) return
  const update = () => reconcile(command, accountId, pirten?.gatewayLimit, limit, followUpstream)
  if (command !== accountLimit) return update()
  if (!isAbsolute(process.env.MAGPIE_EXE ?? "") || process.env.MAGPIE_PIRTEN_SYNC) return
  // Magpie saves all account limits in a single provider record. Serialize
  // read-modify-write across the GUI, gateway and CLI hosts, not just one JS VM.
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  if (!isAbsolute(root)) return
  const file = join(root, "magpie", ".pirten-concurrency.lock")
  return withAccountLock(file, AbortSignal.timeout(10_000), update)
}

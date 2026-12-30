import { createHash } from "node:crypto"
import { finished } from "node:stream/promises"
import { savedRoutes } from "./models.mjs"

export const DEFAULT_CONCURRENCY = 2

const validCount = n => Number.isSafeInteger(n) && n >= 0

function allowed(quality) {
  const limit = quality?.concurrency
  const max = quality?.concurrency_max
  if (!validCount(limit)) return
  return validCount(max) ? Math.min(limit, max) : limit
}

export function storedLimit(auth) {
  const current = auth?.pirten?.concurrency
  const saved = validCount(current?.limit) && validCount(current.at) ? current : undefined
  try {
    const snapshot = JSON.parse(auth?.metadata?.pirtenSnapshot ?? "null")
    if (validCount(snapshot?.at) && snapshot.at > (saved?.at ?? -1)) {
      const limit = allowed(snapshot.quality)
      if (limit !== undefined) return { limit, at: snapshot.at }
    }
  } catch {
    // An older account can have no usable quality snapshot.
  }
  return saved
}

class AccountQueue {
  limit = DEFAULT_CONCURRENCY
  updated = -1
  active = 0
  waiting = new Set()

  constructor(owner) {
    this.owner = owner
  }

  // A key may already be busy when its website account is loaded. Only
  // standalone queues join an owner, so a release has at most one hop.
  join(account) {
    this.account = account
    account.active += this.active
    for (const waiter of this.waiting) account.waiting.add(waiter)
    this.waiting.clear()
    this.active = 0
  }

  update(reading) {
    if (reading && reading.at > this.updated) {
      this.updated = reading.at
      this.limit = reading.limit
    }
    this.wakeNext()
  }

  wakeNext() {
    if (this.limit && this.active >= this.limit) return
    this.waiting.values().next().value?.ready.resolve()
  }

  async acquire(signal, recheck) {
    signal?.throwIfAborted()
    if (!this.limit) return false
    if (!this.waiting.size && this.active < this.limit) {
      this.active++
      return true
    }
    // Keep the head of the queue in place while checking the latest sign-in.
    // A different Magpie process may have reduced the limit during the wait.
    const waiter = { ready: Promise.withResolvers() }
    const cancel = () => waiter.ready.reject(signal.reason)
    this.waiting.add(waiter)
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      for (;;) {
        await waiter.ready.promise
        signal?.throwIfAborted()
        if (!(this.account ?? this).limit) return false
        const reading = await recheck()
        signal?.throwIfAborted()
        const queue = this.account ?? this
        queue.update(reading)
        if (!queue.limit) return false
        if (queue.active < queue.limit && queue.waiting.values().next().value === waiter) {
          queue.active++
          return true
        }
        waiter.ready = Promise.withResolvers()
      }
    } finally {
      signal?.removeEventListener("abort", cancel)
      const queue = this.account ?? this
      queue.waiting.delete(waiter)
      queue.wakeNext()
    }
  }

  async send(signal, request, recheck) {
    if (!(await this.acquire(signal, recheck))) {
      return Response.json({ error: {
        code: "pirten_concurrency_unavailable",
        message: "Pirten 账号当前并发上限为 0，请检查官网额度并刷新账号统计。",
      } }, { status: 429 })
    }
    const release = () => {
      const queue = this.account ?? this
      queue.active--
      queue.wakeNext()
    }
    try {
      signal?.throwIfAborted()
      const response = await request()
      // A fetch resolves at the headers. Observe the original body until EOF,
      // cancellation or error without locking it or consuming any SSE bytes.
      if (response?.body) finished(response.body, { signal, cleanup: true }).then(release, release)
      else release()
      return response
    } catch (error) {
      release()
      throw error
    }
  }
}

const fingerprint = key => createHash("sha256").update(key).digest("hex")

export function accountQueues() {
  const owners = new Map()
  const keys = new Map()

  function link(key, queue) {
    const previous = keys.get(key)
    if (previous && !previous.owner) previous.join(queue)
    keys.set(key, queue)
  }

  function queueFor(auth) {
    const owner = auth.metadata?.pirtenOwner
    const primary = auth.key ?? auth.access
    const key = primary && fingerprint(primary)
    if (!owner) {
      if (!keys.has(key)) keys.set(key, new AccountQueue())
      return keys.get(key)
    }
    if (!owners.has(owner)) owners.set(owner, new AccountQueue(owner))
    const queue = owners.get(owner)
    if (key) link(key, queue)
    for (const route of savedRoutes(auth)) link(fingerprint(route.key), queue)
    queue.update(storedLimit(auth))
    return queue
  }

  function observe(auth, quality) {
    const limit = allowed(quality)
    if (limit === undefined) return
    const queue = queueFor(auth)
    const reading = { limit, at: Math.max(Date.now(), queue.updated + 1) }
    queue.update(reading)
    return reading
  }

  return { queueFor, observe }
}

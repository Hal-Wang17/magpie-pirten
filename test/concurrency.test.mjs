import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import plugin from "../index.mjs"
import { storedLimit } from "../concurrency.mjs"

const site = "https://free.pirten.com"
const responsePath = site + "/v1/responses"
const generate = client => signal => client.fetch(responsePath, {
  method: "POST", body: JSON.stringify({ model: "gpt-6.3-astra" }), signal,
})

function account(limit) {
  const first = { id: "one", name: "OpenAI", key: randomUUID(), models: [{ id: "gpt-6.3-astra" }] }
  const second = { id: "two", name: "Gemini", key: randomUUID(), models: [{ id: "gemini-4-neon-high" }] }
  return {
    type: "oauth", access: first.key, pirten: { version: 1, routes: [first, second] },
    metadata: {
      pirtenLogin: "chrome-account", pirtenOwner: randomUUID(), pirtenProfile: randomUUID(),
      pirtenSnapshot: JSON.stringify({ at: 1, quality: { concurrency: limit, concurrency_max: 32 } }),
    },
  }
}

function streams() {
  const calls = []
  function fetch(url) {
    const call = { path: new URL(url).pathname }
    const body = new ReadableStream({ start(controller) { call.controller = controller } })
    call.response = new Response(body, { headers: { "content-type": "text/event-stream" } })
    calls.push(call)
    return call.response
  }
  return { calls, fetch }
}

test("同账号各条线路与已识别的同一密钥共享上游并发，其他账号独立，流结束才放行", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  const { auth } = await plugin({}, { fetch })
  const one = account(1)
  const two = account(1)
  const a = await auth.loader(() => one)
  const b = await auth.loader(() => two)
  const single = await auth.loader(() => ({ key: one.pirten.routes[1].key }))
  const first = await generate(a)()
  assert.equal(first, calls[0].response)
  assert.equal(first.body.locked, false)
  assert.equal(first.bodyUsed, false)
  const gemini = a.fetch(site + "/v1beta/models/gemini-4-neon-high:streamGenerateContent", { method: "POST", body: "{}" })
  const duplicate = generate(single)()
  const independent = await generate(b)()
  assert.equal(independent, calls[1].response)
  await independent.body.cancel()
  calls[0].controller.enqueue(new TextEncoder().encode("data: first\n\n"))
  const reader = first.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n")
  await tick()
  assert.equal(calls.length, 2)
  calls[0].controller.close()
  assert.equal((await reader.read()).done, true)
  const second = await gemini
  assert.match(calls[2].path, /streamGenerateContent$/)
  assert.equal(calls.length, 3)
  await second.body.cancel()
  await (await duplicate).body.cancel()
  assert.equal(calls.length, 4)
})

test("先使用独立密钥，再载入所属网页账号，合并各条线路已经开始和等待中的请求", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  const { auth } = await plugin({}, { fetch })
  const saved = account(1)
  const key = saved.pirten.routes[1].key
  const solo = generate(await auth.loader(() => ({ key })))
  const running = await Promise.all([solo(), solo()])
  const pending = solo()
  const abort = new AbortController()
  const cancelled = solo(abort.signal)
  await tick()
  const web = generate(await auth.loader(() => saved))
  const next = web()
  abort.abort()
  await assert.rejects(cancelled, { name: "AbortError" })
  await running[0].body.cancel()
  await tick()
  assert.equal(calls.length, 2)
  await running[1].body.cancel()
  const third = await pending
  assert.equal(calls.length, 3)
  await third.body.cancel()
  await (await next).body.cancel()
  assert.equal(calls.length, 4)
})

test("另一个进程下调并发时，已排队的请求在放行前重新核对额度并保持顺序", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  const { auth } = await plugin({}, { fetch })
  const saved = account(2)
  const client = await auth.loader(() => structuredClone(saved))
  const send = generate(client)
  const first = await send()
  const second = await send()
  const waiting = send()
  // The Responses body is prepared asynchronously before it reaches the queue.
  await tick()
  const last = client.fetch(site + "/v1beta/models/gemini-4-neon-high:generateContent", { method: "POST", body: "{}" })
  await tick()
  saved.pirten.concurrency = { limit: 1, at: 2 }
  await first.body.cancel()
  await tick()
  assert.equal(calls.length, 2)
  await second.body.cancel()
  await tick()
  assert.equal(calls[2]?.path, "/v1/responses")
  const third = await waiting
  assert.equal(calls.length, 3)
  saved.pirten.concurrency = { limit: 0, at: 3 }
  await third.body.cancel()
  assert.equal((await last).status, 429)
  assert.equal(calls.length, 3)
})

test("刷新并发 1 → 3 → 1 自动唤醒排队者，降额等待在途请求完成", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  const saved = account(1)
  let limit = 3
  const { auth } = await plugin({}, { fetch, dashboard: async ({ owner }) => ({
    owner, quality: { concurrency: limit, concurrency_max: 32 },
  }) })
  const get = () => saved
  const refresh = () => auth.usage(get, null, { asked: true })
  const send = generate(await auth.loader(get))
  const first = await send()
  const more = [send(), send(), send()]
  await tick()
  assert.equal(calls.length, 1)
  await refresh()
  const [second, third] = await Promise.all(more.slice(0, 2))
  assert.equal(calls.length, 3)
  limit = 1
  await refresh()
  await first.body.cancel()
  await second.body.cancel()
  await tick()
  assert.equal(calls.length, 3)
  await third.body.cancel()
  await (await more[2]).body.cancel()
  assert.equal(calls.length, 4)
})

test("独立密钥及无有效快照的旧账号默认两路，取消等待后不会补发", { timeout: 4000 }, async () => {
  for (const saved of [{ key: randomUUID() }, account(undefined), account(-1), account(1.5)]) {
    const { calls, fetch } = streams()
    const { auth } = await plugin({}, { fetch })
    const send = generate(await auth.loader(() => saved))
    const replies = await Promise.all([send(), send()])
    const controller = new AbortController()
    const waiting = send(controller.signal)
    const next = send()
    await tick()
    assert.equal(calls.length, 2)
    controller.abort()
    await assert.rejects(waiting, { name: "AbortError" })
    await replies[0].body.cancel()
    await (await next).body.cancel()
    await replies[1].body.cancel()
    assert.equal(calls.length, 3)
  }
})

test("上游并发为 0 时结束等待且阻止新调用，恢复后继续，错误和缺字段不放大额度", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  const saved = account(1)
  const get = () => saved
  let quality = { concurrency: 0, concurrency_max: 32 }
  let different = false
  const { auth } = await plugin({}, { fetch, dashboard: async ({ owner }) => ({ owner: different ? randomUUID() : owner, quality }) })
  const refresh = () => auth.usage(get, null, { asked: true })
  const send = generate(await auth.loader(get))
  const first = await send()
  const waiting = send()
  await tick()
  await refresh()
  assert.equal((await waiting).status, 429)
  await first.body.cancel()
  for (const bad of [undefined, { concurrency_max: 32 }, { concurrency: 0.5 }, { concurrency: "8" }]) {
    quality = bad
    await refresh()
    assert.equal((await send()).status, 429)
  }
  quality = { concurrency: 1, concurrency_max: 32 }
  different = true
  await refresh()
  assert.equal((await send()).status, 429)
  assert.equal(calls.length, 1)
  different = false
  await refresh()
  await (await send()).body.cancel()
  assert.equal(calls.length, 2)
})

test("网络失败、空正文、响应中止或读流异常都归还名额", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  const saved = account(1)
  let i = 0
  const { auth } = await plugin({}, { fetch: async url => {
    if (++i === 1) throw new Error("offline")
    if (i === 2) return new Response(null, { status: 204 })
    return fetch(url)
  } })
  const send = generate(await auth.loader(() => saved))
  await assert.rejects(send(), /offline/)
  assert.equal((await send()).status, 204)
  const controller = new AbortController()
  const reply = await send(controller.signal)
  const waiting = send()
  controller.abort()
  const next = await waiting
  await reply.body.cancel()
  const final = send()
  await tick()
  assert.equal(calls.length, 2)
  calls[1].controller.error(new Error("stream failed"))
  await assert.rejects(next.text(), /stream failed/)
  await (await final).body.cancel()
  assert.equal(calls.length, 3)
})

test("排队期间被移除的账号不能继续使用旧线路", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  let saved = account(1)
  const { auth } = await plugin({}, { fetch })
  const send = generate(await auth.loader(() => saved))
  const first = await send()
  const waiting = send()
  await tick()
  saved = undefined
  await first.body.cancel()
  await assert.rejects(waiting, /账号或线路已变更/)
  assert.equal(calls.length, 1)
})

test("重新登录后优先采用较新的额度快照，旧快照或损坏的记录不会覆盖有效值", () => {
  const saved = account(2)
  saved.pirten.concurrency = { limit: 4, at: 2 }
  assert.equal(storedLimit(saved).limit, 4)
  saved.metadata.pirtenSnapshot = JSON.stringify({ at: 3, quality: { concurrency: 1 } })
  assert.equal(storedLimit(saved).limit, 1)
  saved.metadata.pirtenSnapshot = "{"
  assert.equal(storedLimit(saved).limit, 4)
  saved.pirten.concurrency = { limit: -1, at: 4 }
  assert.equal(storedLimit(saved), undefined)
})

test("使用 Magpie 账号锁合并最新目录和并发，跨插件重启生效且相同限额只保存一次", { timeout: 4000 }, async () => {
  const { calls, fetch } = streams()
  let current = account(2)
  const old = structuredClone(current)
  current.pirten.routes[0].models.push({ id: "gpt-6.2-sol" })
  const newer = structuredClone(current)
  let writes = 0
  const client = { auth: {
    lock: async ({ path }, fn) => { assert.equal(path.id, "pirten"); return fn(structuredClone(current)) },
    set: async ({ body }) => { writes++; current = body },
  } }
  const { auth } = await plugin({ client }, { fetch, dashboard: async ({ owner }) => ({
    owner, quality: { concurrency: 4, concurrency_max: 3 },
  }) })
  await auth.usage(() => old, null, { asked: true })
  await auth.usage(() => current, null, { asked: true })
  assert.equal(writes, 1)
  assert.equal(storedLimit(current).limit, 3)
  assert.deepEqual(current.pirten.routes, newer.pirten.routes)
  assert.deepEqual(current.metadata, newer.metadata)
  const restarted = await plugin({}, { fetch })
  const send = generate(await restarted.auth.loader(() => current))
  const active = await Promise.all([send(), send(), send()])
  const waiting = send()
  await tick()
  assert.equal(calls.length, 3)
  await Promise.all(active.map(reply => reply.body.cancel()))
  await (await waiting).body.cancel()
  assert.equal(calls.length, 4)
  current = account(1)
  await auth.usage(() => old, null, { asked: true })
  assert.equal(writes, 1)
  assert.equal(storedLimit(current).limit, 1)
})

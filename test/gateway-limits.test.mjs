import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import test from "node:test"
import plugin from "../index.mjs"
import { parseAccountLimit, syncGatewayLimit } from "../gateway-limits.mjs"

function website(limit = 2) {
  const owner = randomBytes(32).toString("hex")
  const key = randomUUID()
  return {
    accountId: "Pirten · 网页账号 " + owner.slice(0, 12), type: "oauth", access: key,
    metadata: {
      pirtenOwner: owner, pirtenProfile: randomUUID(), pirtenLogin: "chrome-account",
      pirtenSnapshot: JSON.stringify({ at: 1, quality: { concurrency: limit } }),
    },
    pirten: { routes: [{ id: "test", name: "OpenAI", key, models: [{ id: "gpt-6.3-astra" }] }] },
  }
}

function gateway(inherited = 2) {
  const limits = new Map()
  const writes = []
  async function command(account, value) {
    if (value !== undefined) {
      writes.push([account, value])
      if (value === "default") limits.delete(account)
      else limits.set(account, value)
    }
    return { own: limits.has(account), limit: limits.get(account) ?? inherited }
  }
  return { command, writes, limits }
}

test("识别 Magpie 的账号独立值、继承值、关闭限制及带终端样式的结果", () => {
  for (const [text, limit, own] of [
    ["at most 3 at once (its own)", 3, true],
    ["no limit at once (its own)", 0, true],
    ["no limit at once", 0, false],
    ["at most 2 at once (Pirten开发者计划's)", 2, false],
  ]) {
    const output = "账号 1 abcdef \x1b[2m· " + text + "\x1b[0m\r\n"
    assert.deepEqual(parseAccountLimit(output), { limit, own })
  }
  for (const output of ["", "unknown", "账号 · at most 2 at once (unknown)", "账号 · at most 4 at once"]) {
    assert.throws(() => parseAccountLimit(output), /无法核实/)
  }
})

test("网页账号分别同步，额度回到默认值时释放插件写入的独立限制", async () => {
  const a = website()
  const b = website()
  b.accountId = "Pirten · 账号 " + b.metadata.pirtenOwner.slice(0, 12)
  const { command, writes, limits } = gateway()
  a.pirten.gatewayLimit = await syncGatewayLimit(a, 1, command)
  b.pirten.gatewayLimit = await syncGatewayLimit(b, 3, command)
  assert.deepEqual([...limits], [[a.accountId, 1], [b.accountId, 3]])
  assert.equal(await syncGatewayLimit(b, 3, command), 3)
  assert.equal(await syncGatewayLimit(a, 2, command), null)
  assert.deepEqual(writes, [[a.accountId, 1], [b.accountId, 3], [a.accountId, "default"]])
  assert.deepEqual([...limits], [[b.accountId, 3]])
})

test("继承值为无限时也要把官网的 2 注册到网关，供应商已有更低值时继承", async () => {
  const a = website()
  const off = gateway(0)
  assert.equal(await syncGatewayLimit(a, 2, off.command), 2)
  assert.equal(off.limits.get(a.accountId), 2)
  const lower = gateway(1)
  assert.equal(await syncGatewayLimit(a, 2, lower.command), null)
  assert.deepEqual(lower.writes, [])
})

test("保留用户手动设置的独立值和用户在同步后修改的限制", async () => {
  const a = website()
  const { command, limits, writes } = gateway()
  limits.set(a.accountId, 1)
  assert.equal(await syncGatewayLimit(a, 3, command), null)
  a.pirten.gatewayLimit = 3
  assert.equal(await syncGatewayLimit(a, 4, command), null)
  limits.set(a.accountId, 0)
  assert.equal(await syncGatewayLimit(a, 2, command), null)
  assert.deepEqual(writes, [])
})

test("切换跟随上游并发后重新核对相同读数，修复独立 2，降额后再保护手动设置", async () => {
  let current = website(8)
  const { command, limits, writes } = gateway()
  const id = current.accountId
  limits.set(id, 2)
  let enabled = false
  let limit = 8
  const magpie = { options: provider => ({ follow_upstream_concurrency: provider === "pirten" && enabled }) }
  const client = { auth: {
    lock: async (_, write) => write(structuredClone(current)),
    set: async ({ body }) => { current = body },
  } }
  const hooks = await plugin({ magpie, client }, {
    accountLimit: command,
    dashboard: async ({ owner }) => ({ owner, quality: { concurrency: limit, concurrency_max: 32 } }),
  })
  const refresh = () => hooks.auth.usage(() => current, null, { asked: true })
  await refresh()
  assert.equal(limits.get(id), 2)
  enabled = true
  await refresh()
  assert.equal(limits.get(id), 8)
  assert.equal(current.pirten.gatewayLimit, 8)
  await refresh()
  limits.set(id, 0)
  limit = 3
  await refresh()
  assert.equal(limits.get(id), 3)
  limit = 2
  await refresh()
  assert.equal(limits.has(id), false)
  enabled = false
  limits.set(id, 1)
  limit = 8
  await refresh()
  assert.equal(limits.get(id), 1)
  assert.equal(current.pirten.concurrency.limit, 8)
  assert.deepEqual(writes, [[id, 8], [id, 3], [id, "default"]])
})

test("跟随上游按账号同步已有额度，可超过提供商默认值，保留同值手动设置的归属", async () => {
  const a = website(8)
  const b = website(4)
  const { command, limits, writes } = gateway(1)
  limits.set(b.accountId, 4)
  b.pirten.gatewayLimit = 3
  const magpie = { option: (provider, key) => provider === "pirten" && key === "follow_upstream_concurrency" }
  for (const auth of [a, b]) {
    const client = { auth: {
      lock: async (_, write) => write(auth),
      set: async ({ body }) => { auth.pirten = body.pirten },
    } }
    const hooks = await plugin({ client, magpie }, { accountLimit: command, fetch: () => Response.json({ data: [] }) })
    await hooks.provider.models(null, { auth, local: true })
    assert.equal(limits.has(auth.accountId), auth === b)
    await hooks.provider.models(null, { auth, refresh: true })
  }
  assert.equal(a.pirten.gatewayLimit, 8)
  assert.equal(b.pirten.gatewayLimit, undefined)
  assert.equal(await syncGatewayLimit(b, 8, command), null)
  assert.equal(limits.get(b.accountId), 4)
  assert.deepEqual(writes, [[a.accountId, 8]])
})

test("官网 0、非法额度、单密钥和账号标识不匹配时跳过命令", async () => {
  const a = website()
  let calls = 0
  const command = async () => { calls++; return { limit: 2, own: false } }
  for (const follow of [false, true]) {
    for (const limit of [undefined, null, 0, -1, 1.2, 1001, "3"]) {
      await syncGatewayLimit(a, limit, command, follow)
    }
    await syncGatewayLimit({ key: randomUUID() }, 3, command, follow)
    await syncGatewayLimit({ ...a, accountId: website().accountId }, 1, command, follow)
    await syncGatewayLimit({ ...a, accountId: a.access }, 1, command, follow)
  }
  assert.equal(calls, 0)
})

test("升级后从既有额度同步，刷新时核对当前账号并在重启后跟随额度变化", async () => {
  const initial = website(3)
  let current = structuredClone(initial)
  let saved = 0
  const client = { auth: {
    lock: async (_, write) => write(structuredClone(current)),
    set: async ({ body }) => { current = body; saved++ },
  } }
  const { command, writes } = gateway()
  let limit = 3
  const dashboard = async ({ owner }) => ({ owner, quality: { concurrency: limit, concurrency_max: 32 } })
  const first = await plugin({ client }, { accountLimit: command, dashboard })
  await first.provider.models(null, { auth: current, local: true })
  assert.deepEqual(writes, [])
  await first.provider.models(null, { auth: current })
  assert.equal(current.pirten.gatewayLimit, 3)
  await first.auth.usage(() => current, null, { asked: true })
  assert.equal(saved, 1)
  limit = 1
  const restarted = await plugin({ client }, { accountLimit: command, dashboard })
  await restarted.auth.usage(() => current, null, { asked: true })
  assert.equal(current.pirten.gatewayLimit, 1)
  assert.equal(current.pirten.concurrency.limit, 1)
  limit = 2
  await restarted.auth.usage(() => current, null, { asked: true })
  assert.equal(Object.hasOwn(current.pirten, "gatewayLimit"), false)
  assert.equal(current.pirten.concurrency.limit, 2)
  await restarted.provider.models(null, { auth: initial })
  current = website()
  await restarted.auth.usage(() => initial, null, { asked: true })
  assert.deepEqual(writes.map(([, value]) => value), [3, 1, "default"])
  assert.equal(saved, 3)
})

test("网关暂时不可用时仍保存官网额度，下一次相同读数会重试", async () => {
  let current = website()
  const client = { auth: {
    lock: async (_, write) => write(current),
    set: async ({ body }) => { current = body },
  } }
  const { command, writes } = gateway()
  let offline = true
  const hooks = await plugin({ client }, {
    dashboard: async ({ owner }) => ({ owner, quality: { concurrency: 1, concurrency_max: 32 } }),
    accountLimit: async (...args) => {
      if (offline) throw new Error("CLI unavailable")
      return command(...args)
    },
  })
  const refresh = () => hooks.auth.usage(() => current, null, { asked: true })
  const first = await refresh()
  assert.equal(first.windows.find(w => w.name === "并发上限").display, "1 / 32")
  assert.equal(current.pirten.concurrency.limit, 1)
  assert.equal(current.pirten.gatewayLimit, undefined)
  offline = false
  await refresh()
  assert.deepEqual(writes, [[current.accountId, 1]])
  assert.equal(current.pirten.gatewayLimit, 1)
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { webAccount } from "../account.mjs"
import { availableRoutes } from "../browser.mjs"

function entry(fields = {}) {
  return { id: randomUUID(), key: randomUUID(), status: "active", name: "备用", ...fields }
}

function account(owner, route) {
  return { access: route.key, metadata: { pirtenOwner: owner, pirtenRoute: route.id } }
}

const { same } = webAccount()

test("同一账号下同名分组按 UUID 区分线路", () => {
  const owner = randomUUID()
  const [first, second] = availableRoutes([
    entry({ group: { id: randomUUID(), name: "标准" } }),
    entry({ group: { id: randomUUID(), name: "标准" } }),
  ])
  assert.notEqual(first.id, second.id)
  assert.equal(same(account(owner, first), account(owner, second)), false)
})

test("分组改名并轮换密钥后仅合并同一账号的线路", () => {
  const owner = randomUUID()
  const id = randomUUID()
  const [before] = availableRoutes([entry({ group: { id, name: "标准" } })])
  const [after] = availableRoutes([entry({ group_id: id, group_name: "高速" })])
  assert.equal(before.id, after.id)
  assert.equal(same(account(owner, before), account(owner, after)), true)
  assert.equal(same(account(owner, before), account(randomUUID(), after)), false)
})

test("不同账号即使线路和密钥一致也分别保留", () => {
  const [route] = availableRoutes([entry({ group_id: randomUUID() })])
  assert.equal(same(account(randomUUID(), route), account(randomUUID(), route)), false)
})

test("未分组的同名密钥按密钥 ID 区分", () => {
  const original = entry()
  const [first, second] = availableRoutes([original, entry()])
  const [rotated] = availableRoutes([entry({ id: original.id })])
  assert.notEqual(first.id, second.id)
  assert.equal(first.id, rotated.id)
})

test("过滤不可用密钥并隐藏分组名和密钥名中的密钥", () => {
  const key = randomUUID().slice(0, 12)
  const routes = availableRoutes([
    entry({ status: "disabled" }),
    entry({ group: { status: "disabled" } }),
    entry({ expires_at: new Date(0).toISOString() }),
    entry({ quota: 1, quota_used: 1 }),
    entry({ key: randomUUID() + "***" }),
    entry({ key: randomUUID() + "..." }),
    entry({ key, name: "备用 " + key, group: { id: randomUUID(), name: "分组 " + key } }),
  ])
  assert.deepEqual(routes.map(route => route.key), [key])
  assert.equal(routes[0].name.includes(key), false)
  assert.equal(routes[0].label.includes(key), false)
})

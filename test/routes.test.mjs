import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { webAccount } from "../account.mjs"
import { availableRoutes, WebError } from "../routes.mjs"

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

test("数组分组中数字 ID 与字符串 ID 相同，倍率只加入显示标签", () => {
  const item = entry({ group_id: " 42 " })
  const [route] = availableRoutes([item], [{ id: 42, name: " 标准 ", rate_multiplier: "0.50", status: "active" }])
  assert.deepEqual(route, {
    id: "7df5d9bcfcfc0931ea803363031b7eb9fc7f2131a3df21b6ca235eb76e7b8a3e",
    name: "标准",
    label: "标准 · 0.5× · 备用",
    key: item.key,
    rate: 0.5,
  })
})

test("兼容旧版名称 Map 和分组记录 Map，记录内的零倍率优先", () => {
  const groups = new Map([
    [0, "标准"],
    ["1", { name: "高速", rate_multiplier: 2 }],
  ])
  const [legacy, free, nested, fallback] = availableRoutes([
    entry({ group_id: "0", name: "标准" }),
    entry({ group: { id: 1, rate_multiplier: 1 }, rate_multiplier: 0 }),
    entry({ group: { id: 1, rate_multiplier: "0" } }),
    entry({ group_id: 1, rate_multiplier: -1 }),
  ], groups)
  assert.equal(legacy.label, "标准")
  assert.equal(legacy.rate, undefined)
  assert.equal(free.label, "高速 · 0× · 备用")
  assert.equal(free.rate, 0)
  assert.equal(nested.rate, 0)
  assert.equal(fallback.rate, 2)
  assert.notEqual(free.id, fallback.id)
})

test("忽略无效倍率，沿用未分组线路的 ID 和名称", () => {
  for (const rate_multiplier of [null, false, "", " ", [], {}, -1, Infinity, NaN, "2倍", "0x20"]) {
    const [route] = availableRoutes([entry({ id: "a-1", rate_multiplier })], null)
    assert.equal(route.id, "73879aa7419fb03910ad2f48fd17b7246d79a112b46911d4e5f170b89124fdf3")
    assert.equal(route.rate, undefined)
    assert.equal(route.label, "备用")
  }
})

test("过滤停用或未知状态的分组，无可用线路时抛出 WebError", () => {
  const groups = [{ id: 1, status: "disabled" }, { id: 2, status: "unknown" }]
  const items = [entry({ group: { id: 1, status: "active" } }), entry({ group_id: 2 })]
  assert.throws(() => availableRoutes(items, groups), WebError)
  assert.throws(() => availableRoutes([], null), WebError)
  const valid = entry({ group_id: 3 })
  const routes = availableRoutes([...items, valid], groups)
  assert.deepEqual(routes.map(route => route.key), [valid.key])
})

test("不可信名称回退到安全的分组名、编号或线路序号", () => {
  const hidden = randomUUID().slice(0, 10)
  const groups = [
    { id: 1, name: "标准" },
    { id: 2, name: "分组 " + hidden },
    { name: "无 ID 的分组", rate_multiplier: 9 },
  ]
  const routes = availableRoutes([
    entry({ status: "disabled", key: hidden }),
    entry({ group: { id: 1, name: "\u202e伪装" }, name: "邮件@example.com" }),
    entry({ group_id: 2, name: "\n备用" }),
    entry({ name: null }),
  ], groups)
  assert.deepEqual(routes.map(route => route.label), ["标准", "分组 2", "线路 3"])
})

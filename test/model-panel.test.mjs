import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { modelRows, usageCard, webAccount } from "../account.mjs"
import { publishModels } from "../model-panel.mjs"

async function temporaryPanel(context) {
  const folder = await mkdtemp(join(tmpdir(), "pirten-model-panel-"))
  context.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

async function readPanel(folder) {
  const css = await readFile(join(folder, "readings.css"), "utf8")
  return JSON.parse(css.match(/^:root\{--pirten-models:(.*);\}$/)[1])
}

test("多账号同时发布模型时各占一组，重复刷新替换原组、清理过期记录", async context => {
  const folder = await temporaryPanel(context)
  const owner = "a".repeat(64)
  const key = randomUUID()
  const models = [{ id: "gpt-6.3-astra" }, { id: "gpt-" + key }]
  const first = modelRows([{ id: "example", name: "分组名", key, models }])
  const second = modelRows([{ id: "single", key, models: [{ id: "gemini-4-neon-high" }] }])
  await Promise.all([
    publishModels("pirten", owner, first, folder),
    publishModels("pirten#other", undefined, second, folder),
  ])
  const initial = await readPanel(folder)
  assert.equal(initial.length, 2)
  assert.deepEqual(initial.find(entry => entry.account === "账号 " + owner.slice(0, 12)).rows, first.rows)
  assert.deepEqual(initial.find(entry => entry.account.startsWith("密钥 ")).rows, second.rows)
  for (const secret of [key, owner, "pirten#other", "分组名"]) assert.ok(!JSON.stringify(initial).includes(secret))
  await publishModels("pirten", owner, second, folder)
  assert.ok((await readPanel(folder)).every(entry => entry.rows[0].id === "gemini-4-neon-high"))
  const later = Date.now() + 11 * 60_000
  context.mock.method(Date, "now", () => later)
  await publishModels("pirten", owner, first, folder)
  assert.equal((await readPanel(folder)).length, 1)
  assert.deepEqual(await readdir(folder), ["readings.css"])
})

test("独立密钥只上报自己的模型，卡片只展示平均响应和可点击的用量摘要", async () => {
  const auth = { key: randomUUID(), pirten: { models: [{ id: "gpt-6.2-sol" }] } }
  let panel
  const calls = []
  const web = webAccount({
    fetchImpl: async (url, options) => {
      if (url.endsWith("/usage")) return Response.json({ usage: { average_duration_ms: 25, total: { requests: 7 } } })
      calls.push(options)
      return Response.json({ models: [
        { name: "gpt-6.2-sol", status: "healthy", degraded_1h: 0.078, normal_1h: 0.922, samples: 7376 },
        { name: "gemini-4-neon-high", samples: 5 },
      ] })
    },
    reportModels: async (_owner, directory) => { panel = directory },
  })
  const card = await web.usage(() => auth)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].credentials, "omit")
  assert.equal(calls[0].headers, undefined)
  assert.deepEqual(panel.rows.map(model => model.id), ["gpt-6.2-sol"])
  assert.equal(panel.rows[0].degraded, "7.8%")
  assert.equal(panel.rows[0].normal, "92.2%")
  assert.equal(panel.rows[0].samples, "7,376")
  assert.deepEqual(card.windows.map(item => item.name), ["平均响应"])
  assert.match(card.actions[1].label, /^累计 7 次/)
  assert.doesNotMatch(JSON.stringify(card), /gemini|gpt-|模型|降智/)
  assert.ok(!JSON.stringify(panel).includes(auth.key))
})

test("大额统计的用量链接保持在 Magpie 的 40 字符限制之内", () => {
  for (const amount of [9999.9999, 100000000, 2e14]) {
    const stats = { today_requests: Number.MAX_SAFE_INTEGER, today_tokens: Number.MAX_SAFE_INTEGER, today_actual_cost: amount }
    const { actions } = usageCard({ stats })
    assert.ok(actions[0].label.length <= 40)
    assert.match(actions[0].label, /Token$/)
  }
})

test("面板暂时无法写入时仍能读取用量，目录授权拒绝时不给出模型", async () => {
  const web = webAccount({
    fetchImpl: async () => Response.json({ usage: { today: { requests: 1 } } }),
    reportModels: async () => { throw new Error("read-only") },
  })
  const key = randomUUID()
  const card = await web.usage(() => ({ key }))
  assert.match(card.actions[0].label, /^今日 1 次/)
  const result = modelRows([{ id: "single", key, modelSource: "denied" }])
  assert.equal(result.message, "目录授权被拒绝")
  assert.deepEqual(result.rows, [])
})

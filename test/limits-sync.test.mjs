import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_LIMITS } from "../plugins/pirten-handoff/rules.mjs"
import { readLimitCache, refreshLimits } from "../plugins/pirten-handoff/limits-sync.mjs"

const publicRules = {
  handoffPrompt: "Current session limits: GPT 100 calls / GPT 100 assistant turns / GPT 200.5K input tokens / Gemini 140 calls / Gemini 140 assistant turns / Gemini 800K input tokens",
  limit: "GPT 100 calls and 100 assistant turns. Gemini 140 calls and 140 assistant turns.",
}

async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-limits-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test("首次刷新原子写入完整缓存，后续新鲜读取不请求网络", async t => {
  const directory = await tempDirectory(t)
  let requests = 0
  const request = async () => {
    requests++
    return publicRules
  }

  const first = await refreshLimits(directory, request)
  assert.equal(requests, 1)
  assert.equal(first.limits.gpt.inputTokens, 200_500)
  assert.equal(first.limits.gemini.calls, 140)
  assert.equal(first.updatedAt, first.attemptedAt)

  const raw = JSON.parse(await readFile(join(directory, "session-limits.json"), "utf8"))
  assert.deepEqual(Object.keys(raw).sort(), ["attemptedAt", "limits", "updatedAt"])
  const second = await refreshLimits(directory, request)
  assert.equal(requests, 1)
  assert.deepEqual(second, first)
})

test("失败沿用最近成功值并进入一分钟退避", async t => {
  const directory = await tempDirectory(t)
  const old = Date.now() - 16 * 60_000
  const limits = {
    gpt: { calls: 100, assistantTurns: 100, inputTokens: 200_000 },
    gemini: { calls: 140, assistantTurns: 140, inputTokens: 800_000 },
  }
  await writeFile(join(directory, "session-limits.json"), JSON.stringify({ limits, updatedAt: old, attemptedAt: old }))

  let requests = 0
  const failed = await refreshLimits(directory, async () => {
    requests++
    throw new Error("synthetic network failure")
  })
  assert.equal(requests, 1)
  assert.deepEqual(failed.limits, limits)
  assert.ok(failed.attemptedAt > failed.updatedAt)

  const retry = await refreshLimits(directory, async () => {
    requests++
    return publicRules
  })
  assert.equal(requests, 1)
  assert.deepEqual(retry.limits, limits)
})

test("损坏缓存回到内置保守值", async t => {
  const directory = await tempDirectory(t)
  await writeFile(join(directory, "session-limits.json"), "{broken")
  const snapshot = await readLimitCache(directory)
  assert.deepEqual(snapshot.limits, DEFAULT_LIMITS)
  assert.equal(snapshot.updatedAt, 0)
})

test("并发首次刷新只允许一个请求写入规则", async t => {
  const directory = await tempDirectory(t)
  let requests = 0
  const request = async () => {
    requests++
    await new Promise(resolve => setTimeout(resolve, 20))
    return publicRules
  }
  const snapshots = await Promise.all(Array.from({ length: 4 }, () => refreshLimits(directory, request)))
  assert.equal(requests, 1)
  assert.ok(snapshots.every(snapshot => snapshot.limits.gpt.calls === 100))
})

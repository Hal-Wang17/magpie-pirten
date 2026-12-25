import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CACHE_NAME, CACHE_TTL, createLimitStore, limitScope, readLimits, turnFeedback } from "../turn-limits.mjs"

const code = "session_turn_limit_exceeded"
const gateway = "https://free.pirten.com/v1"
const key = "pirten-fixture-only"
const model = "gpt-6.3-astra"
const userScope = limitScope(gateway, key, model, "user")
const modelScope = limitScope(gateway, key, model, "model")

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-cache-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, file: join(directory, CACHE_NAME) }
}

test("顶层、嵌套和流式错误都支持结构化轮数与中英文反馈", () => {
  for (const [fields, expected] of [
    [{ turn_limit: "20" }, { metric: "user", limit: 20 }],
    [{ message: "当前会话已满 20 轮对话。This conversation has reached 20 turns." }, { metric: "user", limit: 20 }],
    [{ message: "30 rounds" }, { metric: "user", limit: 30 }],
    [{ message: "You sent 101 turns. The limit is 100 turns." }, { metric: "user", limit: 100 }],
    [{ message: "模型已回复 105 轮，达到上限。This conversation has reached 105 model turns. Run /compact or /new." }, { metric: "model", rejectedAt: 105 }],
    [{ message: "模型已回复 105 轮，上限为 100 轮。" }, { metric: "model", limit: 100 }],
    [{ message: "The maximum is 20 model turns." }, { metric: "model", limit: 20 }],
    [{ model_turn_limit: "15", max_model_turns: 15 }, { metric: "model", limit: 15 }],
  ]) {
    const error = { code, ...fields }
    for (const value of [error, { error }, { type: "response.failed", response: { error } }, { type: code, ...fields }]) {
      assert.deepEqual(turnFeedback(value), expected, JSON.stringify(value))
    }
  }
})

test("拒绝矛盾反馈、非正整数、缺少明确依据的错误", () => {
  for (const bad of [0, -1, "1.5", 1.5, "1e2", "-1", " 12 ", true, {}, [], Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(turnFeedback({ code, limit: bad }), undefined)
  }
  for (const fields of [
    { max_turns: 20, turn_limit: 40 }, { max_model_turns: 10, model_turn_limit: 20 },
    { message: "已满 40 轮。 This conversation has reached 30 turns." },
    { message: "模型已回复 45 轮。 This conversation has reached 30 model turns." },
    { message: "模型已回复 45 轮，上限 30 轮。 The limit is 50 model turns." },
    { message: "limit is 1.5 turns" }, { message: "limit is 1e2 turns" },
    { message: "limit is 9007199254740993 turns" }, { message: "limit is -1 turns" },
    { message: "Please try again." }, { code: "rate_limit_exceeded", limit: 5 },
  ]) assert.equal(turnFeedback({ error: { code, ...fields } }), undefined, JSON.stringify(fields))
})

test("单会话累计次数上限优先于通用轮数提示", () => {
  for (const fields of [
    { calls: 100 }, { requests: 100 }, { total_requests: 100 }, { cumulative_requests: 100 },
    { max_session_calls: 100 }, { session_request_limit: 100 }, { metric: "requests" },
    { limit_type: "session_calls" }, { unit: "cumulative_requests" }, { metric: "model", unit: "calls" },
    { message: "当前会话已累计 100 次调用。" }, { message: "已达到会话请求次数上限。" },
    { message: "100 API calls per session" }, { message: "Maximum of 100 requests reached" },
    { message: "请新建会话" }, { message: "Start a new conversation." },
    { message: "本站不启用上下文压缩（/compact），请直接新开一个会话继续。" },
  ]) assert.equal(turnFeedback({ code, max_turns: 100, ...fields }), undefined, JSON.stringify(fields))
})

test("按站点、路径、实际密钥、模型和计数类别隔离，忽略查询参数和尾斜线", () => {
  assert.match(userScope, /^[a-f0-9]{64}$/)
  for (const url of [gateway + "/", gateway + "/responses/?x=1", gateway + "/responses"]) {
    assert.equal(limitScope(url, key, model, "user"), userScope)
  }
  const scopes = [userScope, modelScope, limitScope(gateway, key + "2", model, "user"),
    limitScope(gateway, key, "other", "user"), limitScope(gateway + "/beta", key, model, "user"),
    limitScope("https://example.org/v1", key, model, "user")]
  assert.equal(new Set(scopes).size, scopes.length)
})

test("限额缓存支持跨实例读取和零模型预算，一小时整失效", async t => {
  const { directory, file } = await fixture(t)
  let time = 10000000
  const now = () => time
  const store = createLimitStore(directory, now)
  assert.equal(CACHE_TTL, 3600000)
  await store.remember(userScope, "user", 20)
  await store.remember(modelScope, "model", 0)
  const saved = await readFile(file, "utf8")
  for (const value of [key, model, gateway]) assert.equal(saved.includes(value), false)
  time += CACHE_TTL - 1
  const loaded = createLimitStore(directory, now)
  assert.equal(await loaded.get(modelScope), 0)
  assert.equal(await loaded.get(userScope), 20)
  time++
  assert.equal(await loaded.get(modelScope), undefined)
  assert.equal(await store.get(userScope), undefined)
  assert.deepEqual(await readLimits(file, time), {})
})

test("并发写入不同作用域可合并，同一作用域选较小预算，无临时文件残留", async t => {
  const { directory } = await fixture(t)
  const first = createLimitStore(directory)
  const second = createLimitStore(directory)
  await Promise.all([
    first.remember(modelScope, "model", 30), second.remember(userScope, "user", 20),
    first.remember(userScope, "user", 40), second.remember(modelScope, "model", 10),
  ])
  for (const store of [first, second, createLimitStore(directory)]) {
    assert.equal(await store.get(userScope), 20)
    assert.equal(await store.get(modelScope), 10)
  }
  assert.deepEqual(await readdir(directory), [CACHE_NAME])
})

test("损坏、越界、未来记录可恢复，无法写入时使用内存", async t => {
  const { directory, file } = await fixture(t)
  const now = Date.now()
  const entries = {
    [userScope]: { metric: "user", limit: 0, at: now },
    [modelScope]: { metric: "model", limit: 2, at: now + 1 },
    typo: { metric: "model", limit: 2, at: now },
  }
  for (const invalid of ["null", "{}", JSON.stringify({ version: 1, entries }), "{bad"]) {
    await writeFile(file, invalid)
    assert.deepEqual(await readLimits(file, now), {})
  }
  await createLimitStore(directory).remember(userScope, "user", 50)
  assert.equal(await createLimitStore(directory).get(userScope), 50)
  const store = createLimitStore(file)
  await store.remember(userScope, "user", 10)
  assert.equal(await store.get(userScope), 10)
  assert.equal(await createLimitStore(directory).get(userScope), 50)
})

import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { createSession } from "../plugins/pirten-handoff/session.mjs"

const job = { cwd: process.cwd(), sourceId: "old", model: "pirten/alias", notice: "ab123456-001" }
const common = { model: job.model, modelProvider: "magpie", cwd: job.cwd, projectId: "project" }

function fixture() {
  const rpc = new EventEmitter()
  const requests = []
  const source = { ...common, id: "old", sessionId: "old" }
  const thread = { ...common, id: "fresh", sessionId: "fresh", turns: [] }
  const info = { ...common, thread, runtimeWorkspaceRoots: [job.cwd] }
  rpc.signal = new AbortController().signal
  rpc.request = async (method, params) => {
    requests.push({ method, params })
    if (method === "thread/read") return { thread: source }
    if (method === "thread/start") return info
    if (method === "turn/start") {
      rpc.emit("notice", "turn/completed", { threadId: "fresh", turn: { id: "task", status: "completed" } })
      return { turn: { id: "task", status: "inProgress" } }
    }
  }
  return { rpc, requests, info, thread, source }
}

test("以原项目和模型创建持久独立聊天，自动执行或静默保留交接指令", async () => {
  for (const run of [false, true]) {
    const { rpc, requests } = fixture()
    let receipt
    await createSession(rpc, job, id => { assert.equal(id, "fresh"); return run }, result => { receipt = result })
    assert.deepEqual(receipt, { id: "fresh", started: run })
    assert.deepEqual(requests.map(r => r.method), ["thread/read", "thread/start", "thread/name/set", run ? "turn/start" : "thread/inject_items"])
    const { params } = requests[1]
    assert.equal(params.ephemeral, false)
    assert.equal(params.projectId, "project")
    assert.equal(params.model, job.model)
    assert.equal(params.allowProviderModelFallback, false)
    assert.equal(params.approvalPolicy, undefined)
    assert.deepEqual(params.runtimeWorkspaceRoots, [job.cwd])
    const last = requests.at(-1).params
    assert.equal(last.threadId, "fresh")
    assert.match(JSON.stringify(last), /阅读 HANDOFF.md 继续执行.*ab123456-001/)
    const prompt = run ? last.input[0].text : last.items[0].content[0].text
    assert.match(prompt, /先交付已有成果.*具体问题/)
    assert.equal(rpc.listenerCount("notice"), 0)
  }
})

test("拒绝复用根会话、派生线程、错项目、回退模型以及临时线程", async () => {
  for (const patch of [
    { id: "old", sessionId: "old" }, { sessionId: "old" }, { parentThreadId: "old" },
    { forkedFromId: "old" }, { attachedToThreadId: "old" }, { projectId: "other" },
    { model: "other" }, { ephemeral: true }, { turns: [{}] }, { cwd: job.cwd + "/child" },
  ]) {
    const { rpc, thread, requests } = fixture()
    Object.assign(thread, patch)
    await assert.rejects(createSession(rpc, job, () => true, assert.fail))
    assert.deepEqual(requests.map(r => r.method), ["thread/read", "thread/start"])
  }
})

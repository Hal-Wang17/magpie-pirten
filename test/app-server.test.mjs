import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"
import { AppServer } from "../app-server.mjs"

function fixture() {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  const sent = []
  child.stdin.on("data", chunk => sent.push(JSON.parse(chunk)))
  child.stdin.once("finish", () => child.emit("exit", 0))
  const server = new AppServer(".", child)
  const receive = message => child.stdout.write(JSON.stringify(message) + "\n")
  return { server, receive, sent }
}

test("streaming progress reaches notice listeners with the original method and params", async () => {
  const { server, receive, sent } = fixture()
  const notices = []
  server.on("notice", (method, params) => notices.push({ method, params }))
  const progress = [
    "item/commandExecution/outputDelta", "item/agentMessage/delta", "item/plan/delta",
    "item/fileChange/outputDelta", "item/mcpToolCall/progress", "item/reasoning/textDelta",
  ].map(method => ({ method, params: { threadId: "t", turnId: "r", itemId: "i", delta: "text" } }))
  for (const message of progress) receive(message)
  assert.deepEqual(notices, progress)
  await server.close()
  assert.deepEqual(sent, [])
})

test("close interrupts an in-progress start reply even without turn/started", async () => {
  const { server, receive, sent } = fixture()
  const start = server.request("turn/start", { threadId: "t" })
  receive({ id: sent[0].id, result: { turn: { id: "r", status: "inProgress" } } })
  await start
  receive({ method: "turn/completed", params: { threadId: "other", turn: { id: "r" } } })
  await server.close()
  assert.equal(sent[1].method, "turn/interrupt")
  assert.deepEqual(sent[1].params, { threadId: "t", turnId: "r" })
})

test("close forces a child still running after the shutdown grace period to exit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  const signals = []
  child.kill = signal => {
    signals.push(signal)
    child.emit("exit", null, signal)
  }
  const server = new AppServer(".", child)
  const closing = server.close()
  t.mock.timers.tick(2999)
  assert.deepEqual(signals, [])
  t.mock.timers.tick(1)
  await closing
  assert.deepEqual(signals, ["SIGKILL"])
})

test("a late start reply cannot reactivate a finished turn", async () => {
  const { server, receive, sent } = fixture()
  const start = server.request("turn/start", { threadId: "t" })
  receive({ method: "turn/started", params: { threadId: "t", turn: { id: "r" } } })
  receive({ method: "turn/completed", params: { threadId: "t", turn: { id: "r" } } })
  receive({ id: sent[0].id, result: { turn: { id: "r", status: "inProgress" } } })
  await start
  await server.close()
  assert.deepEqual(sent.map(message => message.method), ["turn/start"])
})

test("completion retires only the matching steer and ignores a late reply", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { server, receive, sent } = fixture()
  const steer = (threadId, expectedTurnId) => server.request("turn/steer", { threadId, expectedTurnId })
  const ended = assert.rejects(steer("t", "r"), { turnEnded: true })
  const otherThread = steer("other", "r")
  const otherTurn = steer("t", "next")
  receive({ method: "turn/completed", params: { threadId: "t", turn: { id: "r" } } })
  await ended
  receive({ id: sent[1].id, result: { turnId: "r" } })
  receive({ id: sent[2].id, result: { turnId: "next" } })
  assert.deepEqual(await otherThread, { turnId: "r" })
  assert.deepEqual(await otherTurn, { turnId: "next" })
  t.mock.timers.tick(60001)
  assert.equal(server.signal.aborted, false)
  const next = server.request("thread/unsubscribe", { threadId: "t" })
  receive({ id: sent[0].id, error: { message: "late" } })
  receive({ id: sent[3].id, result: { status: "unsubscribed" } })
  assert.deepEqual(await next, { status: "unsubscribed" })
  await server.close()
})

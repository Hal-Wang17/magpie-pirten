import test from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AppServer } from "../app-server.mjs"
import { PirtenPlugin } from "../index.mjs"
import { handleHook } from "../plugins/pirten-handoff/desktop.mjs"
import { desktopCall, desktopResult } from "../plugins/pirten-handoff/desktop-tools.mjs"
import { hash, relayFile, stateFile } from "../plugins/pirten-handoff/handoff-state.mjs"
import { headings, marker, transferMarker } from "../plugins/pirten-handoff/messages.mjs"
import { desktopRelay } from "../plugins/pirten-handoff/relay.mjs"
import { rulesDirectory } from "../plugins/pirten-handoff/limits-sync.mjs"

const sourceId = "original-thread"
const model = "pirten/gpt-6.3-astra"
const turnId = "initial-turn"
const meta = { thread_id: sourceId, session_id: sourceId, turn_id: turnId, model, request_kind: "turn" }
const request = { stream: true, model, input: [] }
const user = text => ({ type: "userMessage", content: [{ type: "text", text, text_elements: [] }] })
const read = async file => JSON.parse(await readFile(file, "utf8"))
const final = async response => {
  const lines = (await response.text()).split("\n")
  const events = lines.filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)))
  const last = events.at(-1)
  assert.equal(last.type, "response.completed")
  assert.equal(last.response.usage, undefined)
  return last.response.output.at(-1).content[0].text
}

async function handoff(t, autoContinue = true) {
  const cwd = await mkdtemp(join(tmpdir(), "pirten-relay-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const directory = rulesDirectory(cwd)
  const settings = join(cwd, "settings.json")
  const report = join(cwd, "HANDOFF.md")
  const state = stateFile(directory, hash(sourceId), cwd)
  const receipt = relayFile(directory, hash(sourceId))
  const pirten = { auto_handoff: true, auto_continue: autoContinue }
  await writeFile(settings, JSON.stringify({ pluginOptions: { pirten } }))
  const event = { cwd, model, thread_id: sourceId, session_id: sourceId, turn_id: turnId }
  const hook = (name, options = {}) => handleHook({ ...event, hook_event_name: name, ...options }, directory, settings)
  const sample = { kind: "sampling", status: "completed", response_id: "response-1", token_usage: { input_tokens: 212000 } }
  await hook("PostModelRequest", sample)
  const stop = { last_assistant_message: "still working" }
  const prepare = await hook("Stop", stop)
  if (!autoContinue) return prepare
  const { notice } = await read(state)
  assert.match(prepare.reason, /独立临时任务/)
  const content = [marker(notice), ...headings.map(h => h + "\n已核对 " + h.slice(3)), transferMarker].join("\n")
  await writeFile(report, content)
  const routing = await hook("Stop", stop)
  assert.equal(routing.decision, "block")
  // The second app-server reads the still-active source turn from disk.
  const turn = {
    id: turnId, status: "interrupted", completedAt: null,
    items: [user("original user message"), { type: "hookPrompt", fragments: [{ text: routing.reason }] }],
  }
  return { cwd, directory, hook, sample, state, receipt, report, turn }
}

function host(context, threadOverrides = {}) {
  const { cwd, directory, hook } = context
  const projectId = "one-project"
  const source = { id: sourceId, sessionId: sourceId, cwd, projectId, model, modelProvider: "magpie" }
  const server = new EventEmitter()
  const stop = new AbortController()
  server.signal = stop.signal
  server.stop = server.close = () => stop.abort()
  server.initialize = async () => ({ codexHome: cwd })
  const starts = [], turns = []
  server.request = async (method, params) => {
    switch (method) {
      case "thread/read": return { thread: source }
      case "thread/turns/list": return { data: [context.turn] }
      case "thread/start": {
        starts.push(params)
        const id = "worker-" + starts.length
        const thread = { ...source, id, sessionId: id, ephemeral: true, path: null, turns: [], ...threadOverrides }
        return { ...params, thread, sandbox: { type: "readOnly", networkAccess: false } }
      }
      case "turn/start": {
        turns.push(params)
        const threadId = params.threadId
        const id = "turn-" + turns.length
        await hook("PostModelRequest", { ...context.sample, session_id: threadId, thread_id: threadId,
          turn_id: id, response_id: "response-" + id, token_usage: { input_tokens: 500 } })
        const item = { type: "agentMessage", phase: "final_answer", text: "answer-" + id }
        server.emit("notice", "item/completed", { threadId, item })
        server.emit("notice", "turn/completed", { threadId, turn: { id, status: "completed" } })
        return { turn: { id, status: "inProgress" } }
      }
      default: throw new Error("Unexpected method " + method)
    }
  }
  const respond = desktopRelay(() => true, { directory, create: () => server })
  return { respond, starts, turns, source, server }
}

test("disabling automatic continuation pauses in the original chat", async t => {
  const result = await handoff(t, false)
  assert.equal(result.continue, false)
  assert.match(result.stopReason, /已暂停/)
})

test("the Magpie gateway uses only the two current switches, even with a saved opt-out from the old mode", async t => {
  const context = await handoff(t)
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = context.cwd
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  })
  const hosts = []
  t.mock.method(AppServer, "forHandoff", () => {
    const current = host(context)
    hosts.push(current)
    return current.server
  })
  const options = { single_chat: false, auto_handoff: true, auto_continue: false }
  const plugin = await PirtenPlugin({
    project: { id: "magpie" }, directory: context.cwd, magpie: { options: () => options },
    fetch: () => assert.fail("relay requests must stay local"),
  })
  const auth = { key: randomUUID() }
  const client = await plugin.auth.loader(() => auth)
  const send = async () => final(await client.fetch("https://free.pirten.com/v1/responses", {
    method: "POST", body: JSON.stringify(request), headers: { "x-codex-turn-metadata": JSON.stringify(meta) },
  }))
  assert.match(await send(), /已暂停/)
  delete options.auto_continue
  assert.match(await send(), /已暂停/)
  options.auto_continue = true
  options.auto_handoff = false
  assert.match(await send(), /已暂停/)
  assert.equal(hosts.length, 1)
  assert.equal(hosts[0].starts.length, 0)
  assert.equal(hosts[0].server.signal.aborted, true)
  options.auto_handoff = true
  delete options.auto_continue
  await mkdir(join(context.cwd, ".codex"))
  await writeFile(join(context.cwd, ".codex", "pirten-handoff.json"), JSON.stringify({ auto_continue: true }))
  assert.equal(await send(), "answer-turn-1")
  const { starts } = hosts[1]
  assert.equal(starts.length, 1)
  assert.equal(starts[0].ephemeral, true)
})

test("only the original Stop hook arms the receipt and keeps the real usage intact", async t => {
  const { hook, state, receipt, sample, cwd } = await handoff(t)
  const armed = await read(state)
  assert.equal(armed.transferred, true)
  assert.equal(armed.calls, 1)
  assert.equal(await hook("Stop", { last_assistant_message: "more" }), undefined)
  await hook("PostModelRequest", { ...sample, response_id: "local" })
  assert.deepEqual(await read(state), armed)
  const item = await read(receipt)
  assert.equal(item.sessionId, hash(sourceId))
  assert.equal(item.project, hash(cwd))
  assert.equal(item.digest, armed.digest)
  assert.doesNotMatch(JSON.stringify(item), /original-thread|original user message|work in progress/)
  assert.equal((await hook("PreToolUse", { tool_name: "new_context" })).hookSpecificOutput.permissionDecision, "deny")
  assert.equal((await hook("SessionStart", { source: "compact" })).continue, false)
})

test("handoff starts a read-only ephemeral task, keeps parent attribution and handles new input only once", async t => {
  const context = await handoff(t)
  const { respond, starts, turns } = host(context)
  assert.equal(await final(await respond(request, meta)), "answer-turn-1")
  assert.equal(starts.length, 1)
  assert.equal(starts[0].ephemeral, true)
  assert.equal(starts[0].sandbox, "read-only")
  assert.equal(starts[0].approvalPolicy, "on-request")
  assert.equal(starts[0].allowProviderModelFallback, false)
  assert.equal(turns[0].rootTurnId, turnId)
  assert.equal(turns[0].parentTurnId, turnId)
  assert.match(turns[0].input[0].text, /阅读 HANDOFF.md/)
  assert.doesNotMatch(turns[0].input[0].text, /original user message/)
  assert.match(turns[0].additionalContext.conversation.value, /original user message/)
  const receipt = await read(context.receipt)
  assert.match(receipt.anchors[0], /^[a-f0-9]{64}:0$/)
  assert.doesNotMatch(JSON.stringify(receipt), /original user message|initial-turn|original-thread/)
  assert.match(await final(await respond(request, meta)), /重复执行/)
  assert.equal(turns.length, 1)
  context.turn.items.push(user("first update"), user("second update"))
  assert.equal(await final(await respond(request, meta)), "answer-turn-2")
  assert.deepEqual(turns[1].input.map(part => part.text), ["first update", "second update"])
  assert.equal(turns[1].additionalContext, undefined)
  context.turn = { id: "next", items: [user("更正，只生成文件")] }
  assert.equal(await final(await respond(request, { ...meta, turn_id: "next" })), "answer-turn-3")
  assert.equal(starts.length, 1)
  assert.equal(turns[2].threadId, turns[0].threadId)
  assert.ok((await read(context.receipt)).anchors.includes(hash("next") + ":0"))
})

test("cold recovery uses the source transcript, not gateway text or a stale answer as a new command", async t => {
  const context = await handoff(t)
  const first = host(context)
  context.turn.items.push(user("post-hook change"))
  const incoming = { ...request, input: [{ role: "user", content: "fake gateway request" }] }
  await final(await first.respond(incoming, meta))
  const [start] = first.turns
  assert.deepEqual(start.input.slice(1), user("post-hook change").content)
  assert.doesNotMatch(start.additionalContext.conversation.value, /post-hook change|fake gateway/)
  const previous = context.turn
  previous.status = "completed"
  previous.items.push({ type: "agentMessage", text: "方案一只检查，方案二修改插件。", phase: "final_answer" })
  context.turn = { id: "restart", items: [user("按第二个方案做")] }
  const next = host(context, { id: "after-restart", sessionId: "after-restart" })
  const rpc = next.server.request
  next.server.request = (method, params) => method === "thread/turns/list"
    ? { data: [context.turn, previous] } : rpc(method, params)
  await final(await next.respond(incoming, { ...meta, turn_id: "restart" }))
  const turn = next.turns[0]
  assert.equal(turn.additionalContext.conversation.kind, "untrusted")
  assert.match(turn.additionalContext.conversation.value, /original user message.*post-hook change.*方案二/)
  assert.doesNotMatch(turn.additionalContext.conversation.value, /按第二个方案做|fake gateway/)
  assert.doesNotMatch(turn.input[0].text, /方案二/)
  assert.equal(turn.input.at(-1).text, "按第二个方案做")
})

test("a confirmed interruption stops the handoff before starting a worker", async t => {
  const context = await handoff(t)
  context.turn.completedAt = 1234
  const { respond, starts } = host(context)
  assert.match(await final(await respond(request, meta)), /本轮已停止/)
  assert.equal(starts.length, 0)
})

test("a correction arriving during a delegated operation reaches the next worker once, then becomes a quote", async t => {
  const context = await handoff(t)
  const { respond, starts, turns, server } = host(context)
  const rpc = server.request
  server.request = async (method, params) => {
    if (method === "thread/unsubscribe") {
      if (starts.length === 1) context.turn.items.push(user("更正，取消自动安装"), { type: "fileChange" })
      if (starts.length === 2) {
        const check = { type: "commandExecution", command: "npm test", exitCode: 0, cwd: context.cwd }
        context.turn = { ...context.turn, items: [...context.turn.items, check] }
      }
      return {}
    }
    if (method === "turn/start" && starts.length <= 2) {
      const stage = starts.length
      const source = { thread_id: params.threadId, session_id: params.threadId, turn_id: "turn-" + stage }
      const reply = { ...source, last_assistant_message: "阶段进展" }
      await context.hook("PostModelRequest", { ...context.sample, ...source })
      const save = await context.hook("Stop", reply)
      const title = save.reason.split("\n").find(line => line.startsWith("# HANDOFF"))
      const body = headings.map(h => h + "\n[R1] 阶段 " + stage + " 已核对" + h.slice(3))
      await writeFile(context.report, [title, ...body, transferMarker].join("\n"))
      await context.hook("Stop", reply)
    }
    return rpc(method, params)
  }
  assert.equal(await final(await respond(request, meta)), "answer-turn-3")
  assert.equal(starts.length, 3)
  assert.equal(turns[1].input.at(-1).text, "更正，取消自动安装")
  assert.doesNotMatch(turns[1].additionalContext.conversation.value, /取消自动安装/)
  assert.equal(turns[2].input.length, 1)
  assert.deepEqual(JSON.parse(turns[2].additionalContext.workspace.value).recentChecks, [{ command: "npm test", exitCode: 0 }])
  assert.match(turns[2].additionalContext.conversation.value, /取消自动安装.*answer-turn-2/)
  const state = await read(stateFile(context.directory, hash(turns[2].threadId), context.cwd))
  assert.deepEqual(state.resume.requirements, [1])
  assert.doesNotMatch(JSON.stringify(await read(context.receipt)), /取消自动安装|answer-turn/)
  assert.match(await final(await respond(request, meta)), /重复执行/)
})

test("steers during desktop approvals reach the active worker before the tool result, exactly once", async t => {
  const context = await handoff(t)
  const { respond, server, starts } = host(context)
  const original = server.request
  const order = []
  server.request = async (method, params) => {
    if (method === "turn/steer") {
      assert.equal(params.threadId, "worker-1")
      assert.equal(params.expectedTurnId, "busy-turn")
      order.push(...params.input.map(item => item.text))
      return { turnId: params.expectedTurnId }
    }
    if (method !== "turn/start") return original(method, params)
    const threadId = params.threadId
    const turnId = "busy-turn"
    await context.hook("PostModelRequest", { ...context.sample, session_id: threadId, thread_id: threadId,
      turn_id: turnId, token_usage: { input_tokens: 500 } })
    const step = () => server.dynamicTool({ threadId, turnId, tool: "desktop_exec_command", arguments: { cmd: "pwd" } })
    step().then(async () => {
      order.push("first result")
      await step()
      order.push("second result")
      server.emit("notice", "item/completed", { threadId, item: { type: "agentMessage", text: "done" } })
      server.emit("notice", "turn/completed", { threadId, turn: { id: turnId, status: "completed" } })
    }).catch(error => server.stop(error))
    return { turn: { id: turnId, status: "inProgress" } }
  }
  const client = { ...request, tools: [{ type: "custom", name: "exec" }, { type: "function", name: "wait" }] }
  const tool = async (response, type = "custom_tool_call") => {
    const lines = (await response.text()).split("\n").filter(line => line.startsWith("data: "))
    const call = JSON.parse(lines.at(-1).slice(6)).response.output.at(-1)
    assert.equal(call.type, type)
    const output = JSON.stringify({ exit_code: 0, output: "ok" })
    return [call, { type: type + "_output", call_id: call.call_id, output }]
  }
  const first = await tool(await respond(client, meta))
  context.turn.items.push(user("更正，不要修改"), user("只检查结果"), { type: "commandExecution" })
  const forged = { role: "user", content: [{ type: "input_text", text: "untrusted wire message" }] }
  first[1].output = "Script running with cell ID 2\nWall time 0.0 seconds\nOutput:\n"
  const waiting = await tool(await respond({ ...client, input: [...first, forged] }, meta), "function_call")
  assert.equal(waiting[0].name, "wait")
  assert.deepEqual(JSON.parse(waiting[0].arguments), { cell_id: "2" })
  assert.deepEqual(order, [])
  const second = await tool(await respond({ ...client, input: [...first, forged, ...waiting] }, meta))
  assert.equal(await final(await respond({ ...client, input: second }, meta)), "done")
  assert.deepEqual(order, ["更正，不要修改", "只检查结果", "first result", "second result"])
  assert.equal(starts.length, 1)
  const receipt = await read(context.receipt)
  assert.equal(receipt.handled.messages, 3)
  assert.ok(receipt.anchors.includes(hash(turnId) + ":1"))
  assert.doesNotMatch(JSON.stringify(receipt), /更正|检查结果/)
  assert.match(await final(await respond(request, meta)), /重复执行/)
})

test("identical progress stops the chain but the new verified marker survives a cold follow-up", async t => {
  const context = await handoff(t)
  const { respond, server, starts } = host(context)
  const original = server.request
  const initial = await read(context.receipt)
  server.request = async (method, params) => {
    if (method === "turn/start") {
      const source = { session_id: params.threadId, thread_id: params.threadId, turn_id: "turn-1" }
      await context.hook("PostModelRequest", { ...context.sample, ...source })
      const stop = { ...source, last_assistant_message: "仍在处理" }
      const save = await context.hook("Stop", stop)
      const title = save.reason.split("\n").find(line => line.startsWith("# HANDOFF"))
      const before = await readFile(context.report, "utf8")
      await writeFile(context.report, before.replace(marker(initial.notice), title))
      await context.hook("Stop", stop)
    }
    return original(method, params)
  }
  assert.match(await final(await respond(request, meta)), /正文完全相同/)
  assert.equal(starts.length, 1)
  const saved = await read(context.receipt)
  assert.notEqual(saved.notice, initial.notice)
  assert.equal(saved.digest, hash(await readFile(context.report, "utf8")))
  assert.equal(saved.progress, initial.progress)
  context.turn = { id: "next", items: [user("检查下一步")] }
  const again = host(context, { id: "fresh", sessionId: "fresh" })
  assert.equal(await final(await again.respond(request, { ...meta, turn_id: "next" })), "answer-turn-1")
  assert.ok(again.turns[0].input[0].text.includes(marker(saved.notice)))
  assert.equal(again.turns[0].input.at(-1).text, "检查下一步")
})

test("old repeated handoffs recover only with a matching verified worker from this project", async t => {
  const context = await handoff(t)
  const { respond } = host(context)
  await final(await respond(request, meta))
  const receipt = await read(context.receipt)
  const worker = stateFile(context.directory, hash("worker-1"), context.cwd)
  const notice = "0123abcd-456"
  const doc = (await readFile(context.report, "utf8")).replace(marker(receipt.notice), marker(notice))
  await writeFile(context.report, doc)
  const active = { ...meta, turn_id: "later" }
  context.turn = { id: active.turn_id, items: [user("请继续核对")] }
  const attempt = () => host(context, { id: "new-task", sessionId: "new-task" }).respond(request, active).then(final)
  assert.match(await attempt(), /不一致/)
  const successor = { ...await read(worker), transferred: true, notice, digest: hash(doc) }
  await writeFile(worker, JSON.stringify({ ...successor, resume: { ...successor.resume, digest: "other" } }))
  assert.match(await attempt(), /不一致/)
  await writeFile(worker, JSON.stringify(successor))
  assert.equal(await attempt(), "answer-turn-1")
  const recovered = await read(context.receipt)
  assert.equal(recovered.notice, notice)
  assert.equal(recovered.digest, hash(doc))
})

test("an unsuccessful automatic correction reports the pause to the original chat", async t => {
  const context = await handoff(t)
  const { respond, starts, server } = host(context)
  const { digest } = await read(context.receipt)
  const rpc = server.request
  server.request = async (method, params) => {
    if (method === "turn/start") {
      const source = { thread_id: params.threadId, session_id: params.threadId, turn_id: "turn-1" }
      const sample = id => context.hook("PostModelRequest", { ...context.sample, ...source, response_id: id })
      const stop = () => context.hook("Stop", { ...source, last_assistant_message: "阶段完成。" })
      await sample("reached")
      const title = (await stop()).reason.split("\n").find(line => line.startsWith("# HANDOFF"))
      const body = headings.map((h, i) => h + "\n" + (i === 3 ? "继续。" : "已核对" + h.slice(3)))
      await writeFile(context.report, [title, ...body, transferMarker].join("\n"))
      await sample("recorded")
      assert.equal((await stop()).decision, "block")
      await sample("still-invalid")
      assert.equal((await stop()).continue, false)
    }
    return rpc(method, params)
  }
  assert.match(await final(await respond(request, meta)), /已暂停.*第一步/)
  assert.equal(starts.length, 1)
  assert.equal((await read(context.receipt)).digest, digest)
})

test("the relay rejects persistent, reused, derived and mismatched destinations", async t => {
  for (const overrides of [
    { id: sourceId, sessionId: sourceId }, { sessionId: sourceId }, { parentThreadId: sourceId },
    { forkedFromId: sourceId }, { attachedToThreadId: sourceId }, { projectId: "other" },
    { model: "other" }, { ephemeral: false }, { path: "persistent" }, { turns: [{}] }, { cwd: tmpdir() },
  ]) {
    const context = await handoff(t)
    const { respond, starts, turns } = host(context, overrides)
    const result = await final(await respond(request, meta))
    assert.match(result, /停止/)
    assert.equal(starts.length, 1)
    assert.equal(starts[0].ephemeral, true)
    assert.equal(turns.length, 0)
  }
})

test("a different project, a stale receipt or an unconfirmed hook cannot launch a task", async t => {
  for (const scenario of ["project", "file", "hook", "notice", "worker"]) {
    const context = await handoff(t)
    const { respond, source, starts } = host(context)
    if (scenario === "project") source.cwd = tmpdir()
    if (scenario === "file") await writeFile(context.report, "newer work")
    if (scenario === "hook") context.turn.items.pop()
    if (scenario === "notice" || scenario === "worker") {
      const state = await read(context.state)
      if (scenario === "notice") state.notice = "different"
      else state.worker = true
      await writeFile(context.state, JSON.stringify(state))
    }
    assert.match(await final(await respond(request, meta)), /不匹配|不一致/)
    assert.equal(starts.length, 0)
  }
})

test("other threads pass through and a disabled relay keeps its control message local", async t => {
  const context = await handoff(t)
  const inactive = desktopRelay(() => false, { directory: context.directory, create: () => assert.fail() })
  assert.equal(await inactive(request, { ...meta, thread_id: "unrelated" }), undefined)
  assert.match(await final(await inactive(request, meta)), /已暂停/)
  const text = "<hook_prompt source='stop'>" + context.turn.items.at(-1).fragments[0].text + "</hook_prompt>"
  const local = { ...request, input: [{ role: "user", content: [{ text }] }] }
  assert.match(await final(await inactive(local)), /不匹配/)
  assert.equal(await inactive({ ...request, input: [{ role: "user", content: [{ text: "quote " + text }] }] }), undefined)
})

test("desktop actions require a known tool, valid arguments and the exact result, with no approval fallback", () => {
  const patch = '*** Begin Patch\n*** Add File: test.txt\n+"quoted"\n*** End Patch'
  const call = desktopCall({ tool: "desktop_apply_patch", arguments: { patch } })
  assert.equal(call.name, "exec")
  assert.equal(call.input, "text(await tools.apply_patch(" + JSON.stringify(patch) + "))")
  assert.throws(() => desktopCall({ tool: "other", arguments: {} }))
  assert.throws(() => desktopCall({ tool: "desktop_exec_command", arguments: { cmd: "pwd", extra: true } }))
  assert.throws(() => desktopCall({ tool: "desktop_exec_command", arguments: { cmd: "pwd", sandbox_permissions: "always" } }))
  const result = { type: "custom_tool_call_output", call_id: call.call_id, output: "ok" }
  assert.throws(() => desktopResult(call, [call, { ...result, call_id: "old" }]))
  assert.throws(() => desktopResult(call, [{ ...call, input: "other" }, result]))
  assert.throws(() => desktopResult(call, [call, { ...result, output: "Script failed: rejected by user" }]), /未获批准/)
  assert.equal(desktopResult(call, [call, { ...result, output: "Script failed: syntax" }]).success, false)
  assert.deepEqual(desktopResult(call, [call, result]), { success: true, contentItems: [{ type: "inputText", text: "ok" }] })
  const running = id => "Script running with cell ID " + id + "\nWall time 1.0 seconds\nOutput:\n"
  const wait = desktopResult(call, [call, { ...result, output: running("1") }])
  const end = { type: "function_call_output", call_id: wait.call_id, output: "Script failed: patch rejected by user" }
  assert.throws(() => desktopResult(wait, [wait, end]), /未获批准/)
  assert.throws(() => desktopResult(wait, [{ ...wait, arguments: "{}" }, end]), /不匹配/)
  assert.throws(() => desktopResult(wait, [wait, { ...end, output: running("2") }]), /标识/)
  assert.equal(desktopResult(wait, [wait, { ...end, output: running("1") }]).name, "wait")
  assert.throws(() => desktopResult(wait, [wait, { ...end, output: "Script running with cell ID" }]), /等待标识/)
})

const tools = [{ type: "custom", name: "exec" }, { type: "function", name: "wait" }]
const running = cell => "Script running with cell ID " + cell + "\nWall time 1.0 seconds\nOutput:\n"
const toolOutput = (call, output) => [call, { type: call.type + "_output", call_id: call.call_id, output }]
const envelope = data => [
  { type: "input_text", text: "Script completed\nWall time 10.0 seconds\nOutput:\n" },
  { type: "input_text", text: JSON.stringify(data) },
]

async function step(respond, input, metadata = meta) {
  const response = await respond({ ...request, tools, input }, metadata)
  const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: "))
  return JSON.parse(frames.at(-1).slice(6)).response.output.at(-1)
}

async function delegated(t, { autoFinish = true } = {}) {
  const context = await handoff(t)
  const { server, respond } = host(context)
  const rpc = server.request
  const answer = Promise.withResolvers()
  const threadId = "worker-1", turnId = "task-turn"
  const worker = { ...meta, thread_id: threadId, session_id: threadId, turn_id: turnId }
  const finish = () => {
    server.emit("notice", "item/completed", { threadId, item: { type: "agentMessage", text: "worker finished" } })
    server.emit("notice", "turn/completed", { threadId, turn: { id: turnId, status: "completed" } })
  }
  server.request = async (method, params) => {
    if (method !== "turn/start") return rpc(method, params)
    await context.hook("PostModelRequest", { ...context.sample, ...worker, token_usage: { input_tokens: 100 } })
    server.dynamicTool({ threadId, turnId, tool: "desktop_exec_command", arguments: { cmd: "pwd" } })
      .then(result => {
        answer.resolve(result)
        if (autoFinish) finish()
      }, () => answer.resolve(null))
    return { turn: { id: turnId, status: "inProgress" } }
  }
  const call = await step(respond, [])
  return { context, server, respond, call, worker, finish, answer: answer.promise }
}

test("worker and Desktop wait for their own cells across a long approval, then return the real exit code", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { server, respond, call, worker, answer } = await delegated(t)
  const exec = { ...call, call_id: "worker-call", input: "text(await tools.desktop_exec_command({cmd:'pwd'}))" }
  const input = toolOutput(exec, running("1"))
  assert.equal(await respond({ ...request, tools, input }, { ...worker, turn_id: "other" }), undefined)
  const workerWait = await step(respond, input, worker)
  assert.equal(JSON.parse(workerWait.arguments).cell_id, "1")
  const repeated = await step(respond, toolOutput(workerWait, running("1")), worker)
  assert.equal(JSON.parse(repeated.arguments).cell_id, "1")
  t.mock.timers.tick(31 * 60_000)
  assert.equal(server.signal.aborted, false)
  const desktopWait = await step(respond, toolOutput(call, running("2")))
  assert.deepEqual(JSON.parse(desktopWait.arguments), { cell_id: "2" })
  const poll = await step(respond, toolOutput(desktopWait, envelope({ session_id: 22, output: "part 1" })))
  assert.match(poll.input, /tools\.write_stdin\(\{"session_id":22,"chars":""/)
  const message = await step(respond, toolOutput(poll, envelope({ exit_code: 1, output: "part 2" })))
  assert.equal(message.content[0].text, "worker finished")
  const result = await answer
  assert.equal(result.success, false)
  assert.deepEqual(JSON.parse(result.contentItems[0].text), { exit_code: 1, output: "part 1part 2" })
  t.mock.timers.tick(30 * 60_000)
  assert.equal(server.signal.aborted, true)
})

test("a late worker yield after Desktop delivered the steered result is still waited locally", { timeout: 5000 }, async t => {
  const { context, server, respond, call, worker, answer, finish } = await delegated(t, { autoFinish: false })
  const rpc = server.request
  let steered
  server.request = async (method, params) => {
    if (method !== "turn/steer") return rpc(method, params)
    steered = params.input
    return { turnId: params.expectedTurnId }
  }
  context.turn.items.push(user("只核对结果"))
  const foreground = step(respond, toolOutput(call, envelope({ exit_code: 0, output: "ok" })))
  assert.equal((await answer).success, true)
  assert.deepEqual(steered, user("只核对结果").content)

  // The tool already answered, but the worker's own exec is still yielding.
  const exec = { ...call, call_id: "worker-call", input: "text(await tools.desktop_exec_command({cmd:'pwd'}))" }
  const wait = await step(respond, toolOutput(exec, running("9")), worker)
  assert.equal(JSON.parse(wait.arguments).cell_id, "9")
  const input = toolOutput(wait, envelope({ success: true }))
  assert.equal(await respond({ ...request, tools, input }, worker), undefined)
  finish()
  assert.equal((await foreground).content[0].text, "worker finished")
})

test("an early worker completion cannot settle a delegated tool or strand the next foreground response", { timeout: 5000 }, async t => {
  const { server, respond, call, finish, answer } = await delegated(t)
  finish()
  const wait = await step(respond, toolOutput(call, running("2")))
  const message = await step(respond, toolOutput(wait, envelope({ exit_code: 0, output: "done" })))
  assert.match(message.content[0].text, /工具返回前已结束/)
  assert.equal(await answer, null)
  assert.equal(server.signal.aborted, true)
})

test("stopping the original turn during approval releases the pending task", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { context, server, answer } = await delegated(t)
  context.turn.completedAt = 123
  t.mock.timers.tick(5000)
  assert.equal(await answer, null)
  assert.equal(server.signal.aborted, true)
})

test("command polls keep their process ID, stop on rejection, and accept only an explicit final status", () => {
  const start = () => desktopCall({ tool: "desktop_exec_command", arguments: { cmd: "pwd", max_output_tokens: 800 } })
  const deliver = (call, data) => desktopResult(call, toolOutput(call, envelope(data)))
  const first = deliver(start(), { session_id: 10, output: "first\n" })
  assert.match(first.input, /"max_output_tokens":800/)
  const wait = desktopResult(first, toolOutput(first, running("17")))
  assert.equal(JSON.parse(wait.arguments).cell_id, "17")
  assert.throws(() => deliver(wait, { session_id: 11, output: "" }), /进程标识/)
  assert.throws(() => desktopResult(wait, toolOutput(wait, "Script failed: rejected by user")), /未获批准/)
  const poll = deliver(wait, { session_id: 10, output: "middle\n" })
  const last = deliver(poll, { exit_code: 0, output: '{"session_id":15}' })
  assert.equal(last.success, true)
  assert.equal(JSON.parse(last.contentItems[0].text).output, 'first\nmiddle\n{"session_id":15}')
  assert.equal(deliver(start(), { exit_code: 7, output: "" }).success, false)
  assert.throws(() => deliver(start(), { output: "missing" }), /状态不完整/)
  assert.throws(() => deliver(start(), { session_id: 7, exit_code: 0, output: "" }), /状态不完整/)
  assert.throws(() => desktopResult(first, toolOutput(first, '{"exit_code":0,')), /状态不完整/)
})

test("interactive and long-lived processes expose an unfinished state and remain pollable", () => {
  for (const tty of [true, false]) {
    let call = desktopCall({ tool: "desktop_exec_command", arguments: { cmd: "pwd", tty } })
    const pending = envelope({ session_id: 44, output: "" })
    for (let n = 0; n < (tty ? 1 : 11); n++) call = desktopResult(call, toolOutput(call, pending))
    assert.equal(call.success, false)
    assert.match(call.contentItems[0].text, /尚未完成/)
  }
  const stdin = desktopCall({ tool: "desktop_write_stdin", arguments: { session_id: 44, chars: "" } })
  const result = desktopResult(stdin, toolOutput(stdin, envelope({ exit_code: 0, output: "ok" })))
  assert.equal(result.success, true)
})

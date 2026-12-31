import { fork } from "node:child_process"
import { relative } from "node:path"
import { independentThread } from "../../app-server.mjs"
import { resumeMessage } from "./messages.mjs"

// The command hook has a short lifetime. Its child owns the app-server until
// the new turn finishes. An interrupted hook must never start unattended work.
export async function transferSession(job, prepare) {
  const child = fork(new URL("./session-worker.mjs", import.meta.url), [], {
    cwd: job.cwd, detached: true, windowsHide: true, execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  })
  const result = Promise.withResolvers()
  const fail = () => result.reject(new Error("Codex 独立会话交接未完成。"))
  const timeout = setTimeout(fail, 7500)
  let preparing
  child.once("error", fail)
  child.once("disconnect", fail)
  child.on("message", async message => {
    try {
      if (message.ready) {
        preparing = prepare(message.ready)
        const run = await preparing
        if (child.connected) child.send({ run })
      } else if (message.id) result.resolve(message)
      else fail()
    } catch {
      fail()
    }
  })
  try {
    child.send(job)
    return await result.promise
  } finally {
    clearTimeout(timeout)
    if (child.connected) child.disconnect()
    child.unref()
    // Finish any state write before the caller releases the source lock.
    await preparing?.catch(() => {})
  }
}

export async function createSession(server, { cwd, model, sourceId, notice }, prepare, onReady) {
  const { thread: source } = await server.request("thread/read", { threadId: sourceId, includeTurns: false })
  if (source.id !== sourceId || source.sessionId !== sourceId || source.modelProvider !== "magpie" ||
      relative(cwd, source.cwd) !== "") throw new Error("交接来源与当前项目不匹配。")
  const info = await server.request("thread/start", {
    cwd, runtimeWorkspaceRoots: [cwd], model, modelProvider: "magpie", allowProviderModelFallback: false,
    ephemeral: false, projectId: source.projectId,
  })
  const id = independentThread(info, cwd, model, "magpie", new Set([sourceId]))
  if (source.projectId && info.thread.projectId !== source.projectId) throw new Error("新聊天的项目发生变化。")
  await server.request("thread/name/set", { threadId: id, name: "Pirten 交接 · " + notice })
  const run = await prepare(id)
  const text = resumeMessage(notice)
  if (!run) {
    // Persist the resume instructions without making any model request.
    await server.request("thread/inject_items", {
      threadId: id, items: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    })
    onReady({ id, started: false })
    return
  }
  const done = Promise.withResolvers()
  const finish = (method, params) => {
    if (method === "turn/completed" && params.threadId === id) done.resolve(params.turn)
  }
  const abort = () => done.resolve()
  server.on("notice", finish)
  server.signal.addEventListener("abort", abort, { once: true })
  try {
    const { turn } = await server.request("turn/start", {
      threadId: id, cwd, runtimeWorkspaceRoots: [cwd], input: [{ type: "text", text, text_elements: [] }],
    })
    if (!turn?.id || !["inProgress", "completed"].includes(turn.status)) throw new Error("新聊天未能开始执行。")
    onReady({ id, started: true })
    if (turn.status === "inProgress") await done.promise
  } finally {
    server.off("notice", finish)
    server.signal.removeEventListener("abort", abort)
  }
}

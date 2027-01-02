import { isAbsolute, join, relative, resolve } from "node:path"
import { withAccountLock } from "../../account-lock.mjs"
import { AppServer } from "../../app-server.mjs"
import { desktopCall, desktopResult, supportsDesktopTools, workerWait } from "./desktop-tools.mjs"
import { autoContinueEnabled, hash, paused, pauseFile, readReport, relayFile, relayNotice, stateFile } from "./handoff-state.mjs"
import { conversationContext, readHistory, rememberUpdates } from "./history.mjs"
import { desktopReportProblem } from "./report-quality.mjs"
import { rulesDirectory } from "./limits-sync.mjs"
import { HandoffError, relayResponse } from "./relay-stream.mjs"
import { readRegularFile, saveState } from "./state-file.mjs"
import { continuedInput, startWorker, workerTurn } from "./worker.mjs"

const pending = "原聊天当前已有任务在执行，请等待本轮完成。"
const invalid = "原聊天与本次交接记录不匹配，已停止自动续接。"
const disabled = "Pirten 原聊天续接已暂停，请检查插件的自动交接和自动继续开关。"

// A foreground stream occupies a Magpie request slot while the temporary
// thread makes its own request. Fail visibly instead of queuing behind itself.
async function checkCapacity(configRoot) {
  if (!configRoot || !isAbsolute(configRoot)) return
  const raw = await readRegularFile(join(configRoot, "providers.json"), 4 * 1024 * 1024)
  if (!raw) return
  const provider = JSON.parse(raw.replace(/^\uFEFF/, "")).providers?.find(item => item.id === "pirten")
  if (provider?.maxConcurrency === 1 && !Object.values(provider.accountConcurrency ?? {}).some(n => n !== 1)) {
    throw new HandoffError("Magpie 的 Pirten 并发只有 1，原聊天和临时任务需要同时占用两个本地请求名额。已暂停续接。")
  }
}

// A second app-server may read an active turn as interrupted on disk.
// A real interruption also records the end time, including during approval.
function stopped(turn) {
  return turn.status === "completed" || turn.status === "failed" || (turn.status === "interrupted" && turn.completedAt != null)
}

// Use the gateway request to identify a turn, never as the source of a
// working directory or a user prompt. Desktop remains the sole source writer.
async function sourceInput(server, directory, receipt, meta, continuing = false) {
  const threadId = meta.thread_id
  const { thread } = await server.request("thread/read", { threadId, includeTurns: false })
  if (thread.id !== threadId || threadId !== thread.sessionId || thread.ephemeral || thread.parentThreadId ||
      thread.modelProvider !== "magpie" || hash(resolve(thread.cwd)) !== receipt.project) {
    throw new HandoffError(invalid)
  }
  const page = await server.request("thread/turns/list", {
    threadId, itemsView: "full", limit: 2, sortDirection: "desc",
  })
  const turn = page.data[0]
  if (turn?.id !== meta.turn_id) throw new HandoffError(invalid)
  if (stopped(turn)) throw new HandoffError("原聊天本轮已停止，自动续接已暂停。")
  const prompts = turn.items.filter(item => item.type === "userMessage")
  const turnHash = hash(turn.id)
  const handled = { turn: turnHash, messages: prompts.length }
  const seen = receipt.handled?.turn === turnHash ? receipt.handled.messages : 0
  if (seen > prompts.length) throw new HandoffError(invalid)
  if (receipt.handled?.turn === turnHash && seen === prompts.length) return { duplicate: true, page }
  const first = !receipt.handled && receipt.workTurn === turnHash
  if (first) {
    const raw = await readRegularFile(stateFile(directory, receipt.sessionId, thread.cwd), 1024 * 1024)
    const state = raw && JSON.parse(raw)
    const hook = turn.items.findLastIndex(item => item.type === "hookPrompt" &&
      item.fragments.some(part => part.text.includes(relayNotice(receipt.notice))))
    if (!state?.transferred || state.worker || state.notice !== receipt.notice || state.sessionId !== receipt.sessionId ||
        state.digest !== receipt.digest || state.workTurn !== receipt.workTurn || hook < 0) throw new HandoffError(invalid)
    const updates = turn.items.slice(hook + 1).filter(item => item.type === "userMessage")
    return { thread, page, handled, updates }
  }
  const last = prompts.at(-1)
  if (!last?.content?.length || (!continuing && turn.items.at(-1) !== last)) throw new HandoffError(invalid)
  // A steer may deliver several additional user messages in one sample.
  return { thread, page, handled, updates: prompts.slice(seen) }
}

async function runChain(owner, receipt, file, meta, enabled, signal, progress) {
  const { server, directory } = owner
  if (!owner.initialized) {
    const { codexHome } = await server.initialize()
    if (!codexHome || relative(directory, rulesDirectory(codexHome))) throw new HandoffError(invalid)
    owner.initialized = true
  }
  const current = await sourceInput(server, directory, receipt, meta)
  if (current.duplicate) return "该轮已交由 Pirten 处理，已停止重复执行。"
  const { thread } = current
  owner.cwd = thread.cwd
  let { page, handled, updates } = current
  const turn = page.data[0]
  let prompt = updates.flatMap(item => item.content)
  let parent = turn
  let history, lastProgress
  if (owner.id) receipt.anchors = rememberUpdates(receipt.anchors, handled, updates)
  for (;;) {
    signal.throwIfAborted()
    if (!(await autoContinueEnabled(thread.cwd, enabled()))) throw new HandoffError(disabled)
    let additionalContext
    if (!owner.id || !prompt.length) {
      if (owner.id) await server.request("thread/unsubscribe", { threadId: owner.id })
      // A user can steer while Desktop is executing a delegated tool. Check
      // the source again before handing the work to another temporary thread.
      if (parent !== turn) {
        const latest = await sourceInput(server, directory, receipt, meta, true)
        page = latest.page
        // A tool result may already have delivered a steer to the previous
        // worker. Include it as history, never as another live instruction.
        if (handled !== receipt.handled || !latest.duplicate) history = undefined
        updates = latest.updates ?? []
        handled = latest.handled ?? receipt.handled
        prompt = updates.flatMap(item => item.content)
      }
      history ??= await readHistory(server, thread.id, page, updates.length, receipt.anchors)
      const workspace = await startWorker(owner, thread, receipt, signal, page.data)
      const conversation = conversationContext(history, !prompt.length, lastProgress)
      additionalContext = { conversation, workspace }
      progress("已核对 HANDOFF.md，正在接续任务。")
      prompt = continuedInput(receipt, prompt, owner.tools)
    }
    if (receipt.handled !== handled || (history && receipt.anchors !== history.anchors)) {
      receipt.handled = handled
      if (history) receipt.anchors = history.anchors
      await saveState(file, receipt)
    }
    const { answer, state, turnId } = await workerTurn(owner, thread, parent, prompt, progress, signal, additionalContext)
    if (!state.notice) return answer
    const report = await readReport(thread.cwd, state.notice)
    if (!state.transferred) {
      // The worker's Stop hook is private. Surface a failed correction in
      // the original chat instead of forwarding a premature success message.
      const problem = desktopReportProblem(report, state.resume?.requirements)
      if (problem && (report || state.invalidReport)) return "交接记录未通过核对，自动续接已暂停。" + problem
      // Keep the most recent verified report for a restart after final review.
      if (report && !report.transfer) {
        await saveState(file, { ...receipt, notice: state.notice, digest: report.digest, progress: report.progress })
      }
      return answer
    }
    if (!report?.transfer || report.digest !== state.digest || receipt.notice === state.notice) throw new HandoffError(invalid)
    const repeated = report.progress === receipt.progress
    // The verified file has already replaced its predecessor, even if only
    // the marker changed. A manual follow-up must be able to reopen it.
    Object.assign(receipt, { notice: state.notice, digest: report.digest, progress: report.progress })
    await saveState(file, receipt)
    if (repeated) throw new HandoffError("两次交接记录的正文完全相同，已暂停自动续接。请在原聊天说明下一步。")
    progress(answer)
    lastProgress = answer
    parent = { id: turnId, rootTurnId: turn.rootTurnId ?? turn.id }
    prompt = []
  }
}

// Desktop can send a steer together with an approved tool result. Queue it
// on the active worker before releasing the tool, before its next sample.
async function resumeTool(owner, file, meta, data) {
  const waiting = owner.waiting
  const { call, answer, receipt, turnId } = waiting
  const result = desktopResult(call, data.input)
  if (result.type === "function_call" || result.type === "custom_tool_call") {
    const available = result.name === "exec" ? supportsDesktopTools(data) :
      data.tools?.some(tool => tool.type === "function" && tool.name === "wait")
    if (!available) {
      throw new HandoffError("原聊天工具仍在执行，无法确认结果，已暂停续接。")
    }
    owner.waiting.call = result
    owner.step.resolve(result)
    return
  }
  if (waiting.error) throw waiting.error
  const current = await sourceInput(owner.server, owner.directory, receipt, meta, true)
  if (!current.duplicate) {
    const input = current.updates.flatMap(item => item.content)
    try {
      await owner.server.request("turn/steer", { threadId: owner.id, expectedTurnId: turnId, input })
    } catch {
      throw new HandoffError("未能确认临时任务已收到追加要求，已暂停。请在原聊天重新发送最新要求。")
    }
    receipt.handled = current.handled
    receipt.anchors = rememberUpdates(receipt.anchors, current.handled, current.updates)
    await saveState(file, receipt)
  }
  if (waiting.error) throw waiting.error
  owner.waiting = undefined
  answer.resolve(result)
}

// One worker turn can span several native Desktop tool calls. Resolve only
// the current HTTP response on each call. The worker waits for the matching
// result and cannot continue if the user cancels in the original client.
function beginStep(owner, receipt, file, meta, enabled, data, progress) {
  owner.step = Promise.withResolvers()
  owner.progress = progress
  if (owner.waiting) {
    resumeTool(owner, file, meta, data).catch(owner.step.reject)
  } else {
    owner.turn = meta.turn_id
    owner.server.dynamicTool = params => {
      if (enabled() === false) throw new HandoffError(disabled)
      if (!owner.tools || params.threadId !== owner.id || owner.waiting) throw new HandoffError(invalid)
      const call = desktopCall(params)
      const answer = Promise.withResolvers()
      // A steer can yield the worker cell immediately after the Desktop
      // result was delivered. Keep tracking it until its own final output.
      owner.workerCell = { turnId: params.turnId }
      owner.waiting = { call, answer, receipt, turnId: params.turnId }
      owner.step.resolve(call)
      return answer.promise
    }
    runChain(owner, receipt, file, meta, enabled, owner.server.signal, text => owner.progress?.(text))
      .then(text => owner.step.resolve(text), error => {
        // The call already settled the previous HTTP step. Preserve an early
        // failure for the response that carries the matching Desktop result.
        if (owner.waiting) owner.waiting.error = error
        else owner.step.reject(error)
      })
  }
  return owner.step.promise
}

// A live temporary thread retains its history across follow-up turns. The
// receipt and the visible source chat survive a plugin host restart.
export function desktopRelay(enabled, { directory = rulesDirectory(), configRoot, create = AppServer.forHandoff } = {}) {
  const owners = new Map()
  async function release(key, owner) {
    if (owners.get(key) !== owner) return
    owners.delete(key)
    clearTimeout(owner.timer)
    clearTimeout(owner.check)
    owner.waiting?.answer.reject(new Error("已停止原聊天工具请求。"))
    await owner.server.close()
  }
  function keep(key, owner) {
    owner.timer = setTimeout(() => release(key, owner).catch(() => {}), 30 * 60_000).unref()
  }
  // The foreground stream has ended while Desktop is running a tool. A stop
  // during an approval prompt has no HTTP abort signal to forward to Codex.
  function watchTool(key, owner, threadId, call) {
    owner.check = setTimeout(async () => {
      const result = await owner.server.request("thread/turns/list", {
        threadId, limit: 1, itemsView: "notLoaded", sortDirection: "desc",
      }).catch(() => undefined)
      if (owners.get(key) !== owner || owner.waiting?.call !== call || owner.progress) return
      const turn = result?.data?.[0]
      if (owner.server.signal.aborted || enabled() === false || (turn && (turn.id !== owner.turn || stopped(turn)))) {
        await release(key, owner).catch(() => {})
      } else {
        watchTool(key, owner, threadId, call)
      }
    }, 5000).unref()
  }
  async function execute(file, meta, data, signal, progress) {
    const raw = await readRegularFile(file, 4096)
    const receipt = raw && JSON.parse(raw)
    if (!receipt || receipt.sessionId !== hash(meta.thread_id) || receipt.model !== meta.model ||
        meta.session_id !== meta.thread_id || !meta.turn_id || meta.request_kind !== "turn") {
      throw new HandoffError(invalid)
    }
    const key = receipt.sessionId
    let owner = owners.get(key)
    const option = enabled()
    if (option === false || (owner?.waiting && !(await autoContinueEnabled(owner.cwd, option)))) {
      if (owner) await release(key, owner)
      throw new HandoffError(disabled)
    }
    await checkCapacity(configRoot)
    signal.throwIfAborted()
    if (owner?.server.signal.aborted || (owner?.waiting && owner.turn !== meta.turn_id)) {
      await release(key, owner)
      owner = undefined
    }
    if (!owner) {
      owner = { directory, server: create(directory), tools: supportsDesktopTools(data) }
      owners.set(key, owner)
    }
    clearTimeout(owner.timer)
    clearTimeout(owner.check)
    const abort = () => {
      // Desktop can cancel a stream to steer a running turn. Retain a worker
      // only after Codex confirms interruption, so the new input sees its work.
      if (!owner.active) return owner.server.stop(signal.reason)
      owner.server.request("turn/interrupt", owner.active).catch(() => owner.server.stop(signal.reason))
    }
    signal.addEventListener("abort", abort, { once: true })
    try {
      const reply = await beginStep(owner, receipt, file, meta, enabled, data, progress)
      signal.throwIfAborted()
      if (owner.waiting) watchTool(key, owner, meta.thread_id, owner.waiting.call)
      else keep(key, owner)
      return reply
    } catch (error) {
      if (signal.aborted && owner.interrupted && !owner.waiting && !owner.server.signal.aborted) keep(key, owner)
      else await release(key, owner)
      throw error
    } finally {
      owner.progress = undefined
      signal.removeEventListener("abort", abort)
    }
  }
  return async function respond(data, metadata, signal) {
    if (!Array.isArray(data.input)) return
    const local = data.input.some(item => item?.role === "user" && Array.isArray(item.content) &&
      item.content.some(part => typeof part?.text === "string" &&
        /^<hook_prompt\b[^>]*>\s*\[pirten-handoff 原聊天续接 [0-9a-f-]+\]/.test(part.text)))
    if (data.stream !== true && !local) return
    if (typeof metadata?.thread_id !== "string" || typeof metadata.turn_id !== "string") {
      if (local) return relayResponse(data.model, signal, async () => invalid)
      return
    }
    const sessionId = hash(metadata.thread_id)
    if (data.stream === true && metadata.session_id === metadata.thread_id && metadata.request_kind === "turn") {
      const stoppedTurn = await readRegularFile(pauseFile(directory, sessionId), 128)
      if (stoppedTurn === JSON.stringify(hash(metadata.turn_id))) return relayResponse(data.model, signal, () => paused)
      for (const owner of owners.values()) {
        if (owner.id !== metadata.thread_id) continue
        if (!(await autoContinueEnabled(owner.cwd, enabled()))) return relayResponse(data.model, signal, () => disabled)
        const wait = workerWait(owner, data, metadata.turn_id)
        if (wait) return relayResponse(data.model, signal, () => wait)
      }
    }
    const file = relayFile(directory, sessionId)
    if (!(await readRegularFile(file, 4096))) {
      if (local) return relayResponse(data.model, signal, async () => invalid)
      return
    }
    if (data.stream !== true) return relayResponse(data.model, signal, async () => invalid)
    return relayResponse(data.model, signal, async (active, progress) => {
      const claim = AbortSignal.any([active, AbortSignal.timeout(2500)])
      try {
        return await withAccountLock(file + ".lock", claim, () => execute(file, metadata, data, active, progress))
      } catch (error) {
        if (claim.aborted && !active.aborted && ["AbortError", "TimeoutError"].includes(error?.name)) {
          throw new HandoffError(pending)
        }
        throw error
      }
    })
  }
}

import { desktopTools, toolGuide } from "./desktop-tools.mjs"
import { independentThread } from "../../app-server.mjs"
import { hash, prepareWorker, readReport, repeatedSuccessor, stateFile } from "./handoff-state.mjs"
import { workspaceEvidence } from "./evidence.mjs"
import { marker, recheck, resumeMessage } from "./messages.mjs"
import { requirementIds } from "./report-quality.mjs"
import { HandoffError } from "./relay-stream.mjs"
import { readRegularFile } from "./state-file.mjs"

export async function verifyReport(cwd, { notice, digest }) {
  const report = await readReport(cwd, notice)
  if (!report || report.digest !== digest) {
    throw new HandoffError("HANDOFF.md 与这次交接记录不一致，已暂停。请核对项目和交接文件。")
  }
  return report
}

const policy = { type: "readOnly", networkAccess: false }

export async function startWorker(owner, source, receipt, signal, turns) {
  const { server, directory } = owner
  const { cwd, projectId } = source
  // A new follow-up after a restart can be a different task. Only enforce
  // numbered carry-over within the same active transfer chain.
  const continuing = !receipt.handled || receipt.handled.turn === hash(turns[0].id)
  if (!continuing) {
    const successor = await repeatedSuccessor(directory, cwd, receipt)
    if (successor) Object.assign(receipt, successor)
  }
  const { model, notice, digest } = receipt
  const report = await verifyReport(cwd, receipt)
  const requirements = continuing && report.transfer ? requirementIds(report.sections.goal) : []
  const workspace = await workspaceEvidence(cwd, report.sections.changes, turns)
  signal.throwIfAborted()
  const info = await server.request("thread/start", {
    cwd, runtimeWorkspaceRoots: [cwd], model, modelProvider: "magpie", allowProviderModelFallback: false,
    ephemeral: true, projectId, approvalPolicy: "on-request", approvalsReviewer: "user",
    sandbox: "read-only", dynamicTools: owner.tools ? desktopTools : [],
  })
  const id = independentThread(info, cwd, model, "magpie", new Set([source.id, owner.id]), { ephemeral: true })
  if ((projectId && info.thread.projectId !== projectId) || info.approvalPolicy !== "on-request" ||
      info.approvalsReviewer !== "user" || info.sandbox?.type !== policy.type || info.sandbox.networkAccess === true) {
    throw new HandoffError("临时任务的项目或权限与交接要求不符，已停止。")
  }
  await prepareWorker(directory, id, cwd, notice, digest, requirements)
  await verifyReport(cwd, receipt)
  owner.id = id
  owner.file = stateFile(directory, hash(id), cwd)
  return workspace
}

export function continuedInput(receipt, input, tools) {
  const guidance = tools ? "\n" + toolGuide : ""
  if (!input.length) return [{ type: "text", text: resumeMessage(receipt.notice) + guidance, text_elements: [] }]
  // The temporary app-server may have exited between user turns. Never repeat
  // an earlier job just because a new message arrives after a restart.
  const text = [
    "当前是原聊天中的后续消息。先核对 HANDOFF.md 的首行「" + marker(receipt.notice) + "」。",
    "仅将文件和上次答复作为进度参考，以随后用户发来的最新消息为准。不要重复执行已经完成的步骤。",
    recheck,
    guidance,
    "用户最新消息如下。",
  ].filter(Boolean).join("\n")
  return [{ type: "text", text, text_elements: [] }, ...input]
}

function turnFailure(error) {
  const reason = error?.message ?? ""
  if (/\b429\b|quota|rate limit|额度|限流/i.test(reason)) {
    return new HandoffError("Pirten 返回额度或频率限制，自动续接已停止。请在额度恢复后继续。")
  }
  if (/approv|permission|授权|用户输入/.test(reason)) {
    return new HandoffError("临时任务需要用户授权或输入，已停止。请在原聊天确认下一步。")
  }
  return new HandoffError("Pirten 临时任务中断或请求失败，已停止自动续接。请检查模型用量和交接文件。")
}

export async function workerTurn(owner, source, turn, input, progress, signal, additionalContext) {
  const { server, id } = owner
  owner.interrupted = false
  const done = Promise.withResolvers()
  let answer, error, pendingTool
  const notice = (method, params) => {
    if (params.threadId !== id || signal.aborted) return
    const item = params.item
    if (method === "item/completed" && item?.type === "agentMessage" && item.text?.trim()) {
      if (item.phase === "commentary") progress(item.text)
      else answer = item.text
    }
    if (method === "error") error = params.error
    if (method === "model/rerouted" || method === "thread/compacted") done.resolve(null)
    if (method === "turn/completed") {
      // Snapshot before the next HTTP step can hand back a late result.
      pendingTool = owner.waiting
      done.resolve(params.turn)
    }
  }
  const abort = () => done.resolve(null)
  server.on("notice", notice)
  server.signal.addEventListener("abort", abort, { once: true })
  try {
    signal.throwIfAborted()
    const result = await server.request("turn/start", {
      threadId: id, cwd: source.cwd, runtimeWorkspaceRoots: [source.cwd], input, additionalContext,
      parentTurnId: turn.id, rootTurnId: turn.rootTurnId ?? turn.id,
      sandboxPolicy: policy, approvalsReviewer: "user", approvalPolicy: "on-request",
    })
    owner.active = { threadId: id, turnId: result.turn?.id }
    const finished = result.turn?.status === "inProgress" ? await done.promise : result.turn
    signal.throwIfAborted()
    if (pendingTool || owner.waiting) {
      throw new HandoffError("临时任务在原聊天工具返回前已结束。请核对实际执行结果后在原聊天继续。")
    }
    owner.interrupted = finished?.status === "interrupted"
    if (!finished || finished.id !== result.turn?.id || finished.status !== "completed" || !answer) {
      throw turnFailure(error ?? finished?.error ?? server.signal.reason)
    }
    const raw = await readRegularFile(owner.file, 1024 * 1024)
    const state = raw && JSON.parse(raw)
    if (!state?.worker || state.failed || !state.count || state.sessionId !== hash(id)) {
      throw new HandoffError("临时任务交接钩子未能确认执行状态，已停止。请检查 Pirten 交接设置。")
    }
    return { answer, state, turnId: finished.id }
  } catch (error) {
    if (server.signal.aborted) throw turnFailure(server.signal.reason)
    throw error
  } finally {
    owner.active = undefined
    server.off("notice", notice)
    server.signal.removeEventListener("abort", abort)
  }
}

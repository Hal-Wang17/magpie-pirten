import { randomUUID } from "node:crypto"
import { HandoffError } from "./relay-stream.mjs"

const string = { type: "string" }
const integer = { type: "integer" }
function tool(name, description, properties, required) {
  return {
    type: "function", name, description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  }
}

// The temporary app-server stays read-only. The original Codex turn runs
// these actions through its own project sandbox, hooks and approval UI.
export const desktopTools = [
  tool("desktop_apply_patch", "通过原聊天的 apply_patch 编辑项目文件，使用完整的标准补丁。", { patch: string }, ["patch"]),
  tool("desktop_exec_command", "通过原聊天的 exec_command 执行项目命令，遵循原聊天的沙箱和审批。", {
    cmd: string, workdir: string, yield_time_ms: integer, max_output_tokens: integer,
    tty: { type: "boolean" }, sandbox_permissions: { type: "string", enum: ["use_default", "require_escalated"] },
    justification: string,
  }, ["cmd"]),
  tool("desktop_write_stdin", "仅用于原聊天中由 desktop_exec_command 返回的运行中进程。", {
    session_id: integer, chars: string, yield_time_ms: integer, max_output_tokens: integer,
  }, ["session_id", "chars"]),
]

export const toolGuide = [
  "临时任务的本地环境只读。项目操作请逐个交给原聊天执行，沿用用户权限与审批。",
  "使用 desktop_apply_patch({patch}) 编辑文件，desktop_exec_command({cmd}) 执行命令，desktop_write_stdin 读取运行结果。",
  "在 Code Mode 中用 text(await tools.desktop_exec_command({cmd: ...})) 这一形式调用。用户拒绝或取消时立即停止。",
  "原聊天的进程编号只用于 desktop_write_stdin。运行中须继续等待，按最终 exit_code 判断结果。",
].join("\n")

export function supportsDesktopTools(data) {
  return Array.isArray(data.tools) && data.tools.some(item => item.type === "custom" && item.name === "exec")
}

// Keep process state on the exact outstanding call, outside the Responses
// payload. Both exec and wait may yield before returning a command result.
const commands = new WeakMap()

// Only permit the declared operations. Serialize the argument as data and
// keep the tool dispatch static. No generated code runs in the plugin host.
export function desktopCall(params, pending) {
  const spec = desktopTools.find(item => item.name === params.tool)
  const args = params.arguments
  if (!spec || params.namespace || !args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(spec.inputSchema.properties, key)) ||
      spec.inputSchema.required.some(key => !Object.hasOwn(args, key))) {
    throw new HandoffError("原聊天收到不支持的工具请求，已停止。")
  }
  for (const [key, value] of Object.entries(args)) {
    const field = spec.inputSchema.properties[key]
    const typeOk = field.type === "integer" ? Number.isSafeInteger(value) : typeof value === field.type
    if (!typeOk || (field.enum && !field.enum.includes(value))) throw new HandoffError("原聊天工具参数无效，已停止。")
  }
  let input
  switch (params.tool) {
    case "desktop_apply_patch":
      input = "text(await tools.apply_patch(" + JSON.stringify(args.patch) + "))"
      break
    case "desktop_exec_command":
      input = "text(await tools.exec_command(" + JSON.stringify(args) + "))"
      break
    case "desktop_write_stdin":
      input = "text(await tools.write_stdin(" + JSON.stringify(args) + "))"
      break
  }
  const call = {
    type: "custom_tool_call", id: "ctc_" + randomUUID(), call_id: "call_" + randomUUID(), name: "exec", input, status: "completed",
  }
  if (params.tool !== "desktop_apply_patch") {
    commands.set(call, pending ?? {
      sessionId: args.session_id, maxTokens: args.max_output_tokens, polls: 0,
      interactive: args.tty || params.tool === "desktop_write_stdin",
    })
  }
  return call
}

function runningCell(header) {
  return /^Script running with cell ID ([\w:.-]{1,128})\r?\nWall time /.exec(header)?.[1]
}

function waitCall(cellId, yieldMs) {
  return {
    type: "function_call", id: "fc_" + randomUUID(), call_id: "call_" + randomUUID(),
    name: "wait", arguments: JSON.stringify({ cell_id: cellId, yield_time_ms: yieldMs }), status: "completed",
  }
}

// Code Mode has a separate cell namespace in each app-server. A worker may
// yield many times before Desktop has even received an approval decision.
export function workerWait(owner, data, turnId) {
  const pending = owner.workerCell
  if (pending?.turnId !== turnId) return
  const result = data.input.findLast(item => item?.type === "custom_tool_call_output" || item?.type === "function_call_output")
  const header = Array.isArray(result?.output) ? result.output[0]?.text : result?.output
  const cellId = runningCell(header)
  if (!cellId) {
    owner.workerCell = undefined
    return
  }
  if (pending.id && pending.id !== cellId) return
  const request = data.input.findLast(item => item?.call_id === result.call_id && item.type + "_output" === result.type)
  if (!request || !["exec", "wait"].includes(request.name) || !data.tools?.some(t => t.type === "function" && t.name === "wait")) return
  if (request.name === "wait") {
    try {
      if (JSON.parse(request.arguments)?.cell_id !== cellId) return
    } catch {
      return
    }
  }
  pending.id = cellId
  return waitCall(cellId, 60_000)
}

// Code Mode can finish while exec_command is still running. Interpret only
// the tool's own JSON envelope, never text printed by the child process.
function commandResult(command, contentItems) {
  const raw = contentItems.map(item => item.text).join("\n")
    .replace(/^Script completed\r?\nWall time [^\n]*\nOutput:\s*/, "")
  let result
  try { result = JSON.parse(raw) } catch { /* Missing or truncated envelope. */ }
  const exit = result?.exit_code
  const session = result?.session_id
  if (typeof result?.output !== "string" || (exit == null && !Number.isSafeInteger(session)) ||
      (exit != null && !Number.isSafeInteger(exit)) || (exit != null && session != null)) {
    throw new HandoffError("原聊天命令的执行状态不完整，已暂停。请核对实际结果。")
  }
  if (session != null && command.sessionId != null && session !== command.sessionId) {
    throw new HandoffError("原聊天等待的进程标识已变化，已停止。")
  }
  // Bound buffered output across polls. Keep interactive processes accessible
  // and return control for long-lived services without claiming completion.
  const output = (command.output ?? "") + result.output
  result.output = output.length > 65_536 ? "[较早的输出已截断]\n" + output.slice(-65_536) : output
  if (session != null) {
    if (!command.interactive && command.polls < 10) {
      command.sessionId = session
      command.output = result.output
      command.polls++
      const args = { session_id: session, chars: "", yield_time_ms: 30_000 }
      if (command.maxTokens !== undefined) args.max_output_tokens = command.maxTokens
      return desktopCall({ tool: "desktop_write_stdin", arguments: args }, command)
    }
    result.status = "进程仍在运行，尚未完成。请用 desktop_write_stdin 继续读取原聊天中的结果。"
  }
  return { success: exit === 0, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] }
}

export function desktopResult(call, items) {
  const command = commands.get(call)
  const request = items.find(item => item.type === call.type && item.call_id === call.call_id)
  const result = items.find(item => item.type === call.type + "_output" && item.call_id === call.call_id)
  const field = call.type === "function_call" ? "arguments" : "input"
  if (!result || request?.name !== call.name || request[field] !== call[field]) {
    throw new HandoffError("原聊天工具结果缺失或与本次请求不匹配，已停止。")
  }
  const parts = Array.isArray(result.output) ? result.output : [{ type: "input_text", text: result.output }]
  const contentItems = parts.map(part => {
    if (part.type === "input_text" && typeof part.text === "string") return { type: "inputText", text: part.text }
    if (part.type === "input_image" && typeof part.image_url === "string") return { type: "inputImage", imageUrl: part.image_url }
    throw new HandoffError("原聊天工具结果格式不受支持，已停止。")
  })
  // A steer can make Code Mode yield while the original approval is open.
  // Only the native wait result can confirm completion or a user rejection.
  const header = contentItems[0]?.text
  const cellId = runningCell(header)
  if (cellId) {
    if (call.name === "wait" && JSON.parse(call.arguments).cell_id !== cellId) {
      throw new HandoffError("原聊天等待的工具标识已变化，已停止。")
    }
    const wait = waitCall(cellId)
    if (command) commands.set(wait, command)
    return wait
  }
  if (header?.startsWith("Script running")) throw new HandoffError("原聊天工具仍在执行，无法确认等待标识，已暂停续接。")
  const failed = header?.startsWith("Script failed")
  const denied = /approval request failed|rejected by user|user rejected|aborted by user|approval review rejected|用户拒绝|用户已取消/i
  if (failed && contentItems.some(item => denied.test(item.text))) {
    throw new HandoffError("原聊天中的操作未获批准或已取消，自动续接已停止。")
  }
  if (command && !failed) return commandResult(command, contentItems)
  return { contentItems, success: !failed }
}

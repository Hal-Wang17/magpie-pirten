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
].join("\n")

export function supportsDesktopTools(data) {
  return Array.isArray(data.tools) && data.tools.some(item => item.type === "custom" && item.name === "exec")
}

// Only permit the declared operations. Serialize the argument as data and
// keep the tool dispatch static. No generated code runs in the plugin host.
export function desktopCall(params) {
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
  return { type: "custom_tool_call", id: "ctc_" + randomUUID(), call_id: "call_" + randomUUID(), name: "exec", input, status: "completed" }
}

export function desktopResult(call, items) {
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
  const running = /^Script running with cell ID ([\w:.-]{1,128})\r?\nWall time /.exec(header)
  if (running) {
    const args = JSON.stringify({ cell_id: running[1] })
    if (call.name === "wait" && args !== call.arguments) throw new HandoffError("原聊天等待的工具标识已变化，已停止。")
    return {
      type: "function_call", id: "fc_" + randomUUID(), call_id: "call_" + randomUUID(),
      name: "wait", arguments: args, status: "completed",
    }
  }
  const failed = header?.startsWith("Script failed")
  const denied = /approval request failed|rejected by user|user rejected|aborted by user|approval review rejected|用户拒绝|用户已取消/i
  if (failed && contentItems.some(item => denied.test(item.text))) {
    throw new HandoffError("原聊天中的操作未获批准或已取消，自动续接已停止。")
  }
  return { contentItems, success: !failed }
}

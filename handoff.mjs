import { randomUUID } from "node:crypto"
import { lstat, open, readFile, rename, unlink } from "node:fs/promises"
import { join } from "node:path"

export const HANDOFF_RESPONSES = 80
export const HANDOFF_INPUT_TOKENS = 200_000
export const RESUME = "阅读 HANDOFF.md 继续执行"
export const STEER = [
  "已到自动交接点。停止新增工作。等待已发出的命令和异步工具结束并核对结果，确保正在修改的文件已经落盘。",
  "只收尾当前最小改动。若工具均已结束，请在这次回复中简述进度并直接结束本轮。下一轮由启动器收集交接内容并写文件。",
].join("\n")
export const REPORT = [
  "为刚才的编程任务生成交接记录。只输出指定 JSON，不调用工具、不修改文件。",
  "status 取 continue（还有能自主完成的工作）、completed（原任务已验收完成）或 needs_input（必须等用户决定）。",
  "goal 用一句话说明原始总目标和验收标准。changes 列出已改文件的相对路径、关键函数和改动。",
  "checks 记录实际运行的命令、结果及尚存失败的报错摘要。nextSteps 按顺序列出下一会话先做的 1～3 步，完成时填一项‘无需继续’，待确认时写明问题。",
  "constraints 记录关键约束和已排查结论。没有相应内容时如实说明。禁止包含密钥、凭据、私人信息、原始会话或整段日志。",
].join("\n")

const fields = {
  goal: "当前总目标与验收标准",
  changes: "已完成改动清单",
  checks: "已运行验证与真实结果",
  nextSteps: "未完成事项与下一步第一条指令",
  constraints: "关键约束与已排雷结论",
}
const statuses = ["continue", "completed", "needs_input"]
const string = { type: "string" }
export const reportSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: statuses },
    goal: string, changes: string, checks: string,
    nextSteps: { type: "array", items: string, minItems: 1, maxItems: 3 },
    constraints: string,
  },
  required: ["status", ...Object.keys(fields)],
  additionalProperties: false,
}

export class SessionUsage {
  responses = new Set()
  inputTokens = 0
  reached = false

  record(method, params) {
    let input
    if (method === "rawResponse/completed") {
      if (!params.responseId) throw new Error("Codex 未提供响应 ID，无法准确计数。")
      if (this.responses.has(params.responseId)) return
      this.responses.add(params.responseId)
      input = params.usage?.inputTokens
    } else if (method === "thread/tokenUsage/updated") {
      input = params.tokenUsage?.last?.inputTokens
    }
    if (Number.isSafeInteger(input) && input >= 0) this.inputTokens = input
    this.reached ||= this.responses.size >= HANDOFF_RESPONSES || this.inputTokens >= HANDOFF_INPUT_TOKENS
  }
}

export function parseReport(text) {
  const invalid = new Error("交接记录格式错误或缺少必填内容，已停止交接。")
  if (typeof text !== "string" || Buffer.byteLength(text) > 65536) throw invalid
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw invalid
  }
  if (!statuses.includes(data?.status) || Object.keys(data).length !== reportSchema.required.length ||
      !Array.isArray(data.nextSteps) || data.nextSteps.length < 1 || data.nextSteps.length > 3) throw invalid
  const parts = ["# HANDOFF"]
  for (const [key, title] of Object.entries(fields)) {
    const lines = key === "nextSteps" ? data[key] : [data[key]]
    if (lines.some(line => typeof line !== "string" || !line.trim() || /^ {0,3}#{1,2}(?:[ \t]|$)/m.test(line.trim()) || line.includes("\0"))) throw invalid
    const body = lines.map((line, i) => (key === "nextSteps" ? (i + 1) + ". " : "") + line.trim()).join("\n")
    parts.push("## " + title + "\n\n" + body)
  }
  return { status: data.status, markdown: parts.join("\n\n") + "\n", next: data.nextSteps[0].trim() }
}

export async function verifyReport(cwd, markdown) {
  const file = join(cwd, "HANDOFF.md")
  const target = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  if (!target?.isFile() || target.size !== Buffer.byteLength(markdown) || await readFile(file, "utf8") !== markdown) {
    throw new Error("HANDOFF.md 在交接过程中发生变化，已停止。")
  }
}

export async function saveReport(cwd, markdown) {
  const file = join(cwd, "HANDOFF.md")
  const temp = join(cwd, ".HANDOFF-" + randomUUID() + ".tmp")
  try {
    const target = await lstat(file)
    if (!target.isFile()) throw new Error("HANDOFF.md 不是普通文件，无法写入。")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(markdown)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
  await verifyReport(cwd, markdown)
}

export async function withProjectLock(cwd, run) {
  const path = join(cwd, ".pirten-codex.lock")
  let lock
  try {
    lock = await open(path, "wx", 0o600)
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("项目已锁定。请检查 .pirten-codex.lock 中的进程是否仍在运行。")
    throw error
  }
  try {
    await lock.writeFile(String(process.pid) + "\n")
    return await run()
  } finally {
    await lock.close()
    await unlink(path)
  }
}

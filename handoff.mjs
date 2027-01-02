import { randomUUID } from "node:crypto"
import { lstat, open, readFile, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { deliverResults, recordResults } from "./plugins/pirten-handoff/messages.mjs"
import { reportProblem, requirementIds } from "./plugins/pirten-handoff/report-quality.mjs"
import { fields, handoffDue, handoffThresholds } from "./plugins/pirten-handoff/rules.mjs"

export {
  HANDOFF_ASSISTANT_TURNS, HANDOFF_CALLS, HANDOFF_INPUT_TOKENS, HANDOFF_RESPONSES, RESUME,
} from "./plugins/pirten-handoff/rules.mjs"
export const STEER = [
  "已到自动交接点。停止新增工作。等待已发出的命令和异步工具结束并核对结果，确保正在修改的文件已经落盘。",
  "只收尾当前最小改动。还有可自主完成的工作时，简述进度并结束本轮。下一轮由启动器收集交接内容并写文件。",
  "已完成或需要用户决定时，按以下要求答复。",
  deliverResults,
].join("\n")
export const REPORT = [
  "为刚才的任务生成交接记录。只输出指定 JSON，限 64 KiB，不调用工具、不修改文件。",
  "status 取 continue（还有能自主完成的工作）、completed（当前请求已完成）或 needs_input（必须等用户决定）。",
  recordResults,
  "goal 记录需求清单和验收标准。changes 列出全部成果和发现，涉及代码时用反引号标明文件相对路径，写明关键函数和改动。",
  "checks 记录验证情况。nextSteps 按顺序列出下一会话先做的 1～3 步和完成判据，完成时填一项‘无需继续’，待确认时写明问题。",
  "constraints 记录全部剩余工作、阻塞、关键约束和已排查结论。没有相应内容时如实说明。禁止包含密钥、凭据、私人信息、原始会话或整段日志。",
].join("\n")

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
  retries = 0

  constructor(model, getLimits = () => undefined) {
    this.model = model
    this.getLimits = getLimits
  }

  get thresholds() {
    return handoffThresholds(this.model, this.getLimits())
  }

  get calls() {
    return this.responses.size + this.retries
  }

  get assistantTurns() {
    // Count a sampled reply once even when it dispatches several tools.
    return this.responses.size
  }

  record(method, params) {
    let input
    if (method === "rawResponse/completed") {
      if (!params.responseId) throw new Error("Codex 未提供响应 ID，无法准确计数。")
      if (this.responses.has(params.responseId)) return
      this.responses.add(params.responseId)
      input = params.usage?.inputTokens
    } else if (method === "thread/tokenUsage/updated") {
      input = params.tokenUsage?.last?.inputTokens
    } else if (method === "error" && params.willRetry === true) {
      // Each retry notice accounts for an attempt without a completed sample.
      this.retries++
    }
    if (Number.isSafeInteger(input) && input >= 0) this.inputTokens = input
    this.reached ||= handoffDue(this.calls, this.assistantTurns, this.inputTokens, this.model, this.getLimits())
  }
}

export function parseReport(text, previous = []) {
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
  const sections = {}
  for (const [key, title] of Object.entries(fields)) {
    const lines = key === "nextSteps" ? data[key] : [data[key]]
    if (lines.some(line => typeof line !== "string" || !line.trim() || /^ {0,3}#{1,2}(?:[ \t]|$)/m.test(line.trim()) || line.includes("\0"))) throw invalid
    const body = lines.map((line, i) => (key === "nextSteps" ? (i + 1) + ". " : "") + line.trim()).join("\n")
    sections[key] = body
    parts.push("## " + title + "\n\n" + body)
  }
  const problem = reportProblem(sections, data.status === "continue", previous)
  if (problem) throw new Error("交接记录格式错误。" + problem)
  const markdown = parts.join("\n\n") + "\n"
  if (Buffer.byteLength(markdown) > 65536) throw invalid
  return { status: data.status, markdown, next: data.nextSteps[0].trim(), requirements: requirementIds(data.goal), changes: data.changes }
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

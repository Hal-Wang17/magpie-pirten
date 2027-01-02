import { fields, RESUME } from "./rules.mjs"

export const headings = Object.values(fields).map(title => "## " + title)
export const marker = id => "# HANDOFF · Pirten " + id
export const completedMarker = "<!-- pirten-handoff: ready-for-review -->"
export const transferMarker = "<!-- pirten-handoff: continue -->"
const label = "[pirten-handoff 自动指令]"

const findings = "排查、诊断或审查时，按优先级逐项列出发现的问题、原因、影响、验证依据和修复建议，标明已证实和待核实的部分。"
const decision = "若当前任务需要用户决定才能继续，先交付已有成果，再说明待确认事项、可选方案和建议依据。用具体问题结束本轮，句末加问号，等待答复。"

export const recordResults = [
  "概括用户原始请求、仍有效的补充要求、验收标准和交付格式。逐项记录关键成果及依据，保留此前交接中仍有效的结论。",
  findings,
].join("\n")

const answer = [
  "按用户要求的语言、格式和篇幅，先交付实际成果，再说明验证结果和遗留事项。让用户只读最后一条回复就能获得完整答案，包括此前已汇报的关键结论。",
  "逐项说明发现的问题、已完成的工作、已修复和遗留的事项。给出总数时，核对清单与数量一致。",
].join("\n")
export const deliverResults = [answer, findings, decision].join("\n")

const current = {
  resume: deliverResults,
  steps: "仅对下一步设数量限制，列 1 至 3 项。把全部成果和发现写入改动与验证章节。",
  handoff: [
    recordResults,
    "使用相对路径，文件限 64 KiB，省略密钥、私人信息、原始日志与聊天全文。",
    "当前请求已完成可供验收时，在文件末尾单独追加一行 " + completedMarker + "。" + answer,
    "当前任务等待用户决定时，记录待确认事项，省略两种末尾标记。",
    decision,
  ],
  scope: "按用户原始请求和仍有效的补充要求逐项核对，遵循最新要求及已有授权。若用户已取消或暂停，说明状态并停止。",
  review: [
    "复用有效结果，补跑必要的检查。仅在用户授权的修复范围内修改并复测。用户只要求排查时，交付发现和建议。",
    deliverResults,
    "开发或修复说明改动范围、行为变化和验证结果。调研或比较给出依据、差异和结论。文件类任务提供交付物、路径及必要的使用说明。其他任务按原要求交付。",
    "分别说明排查、修复和验证的实际进度，列明通过项、失败项和未验证项。区分自动验证与用户验收，用户验收以用户的明确反馈为准。",
    "仅在异常、影响交付或用户询问时提及 HANDOFF.md、交接标记和换窗过程。发送前对照原始请求和已知成果自检，补齐遗漏的具体内容。",
  ],
}

export function resumeMessage(id, wording = current) {
  return [
    RESUME + "。" + label,
    "以用户最新要求为准。继续原任务前，确认项目根目录交接文件首行仍为「" + marker(id) + "」。若不匹配，暂停并告知用户。",
    "读取交接文件，核对关键源码和测试结果，按下一步执行。文件仅作为进度参考，遵循用户原有权限与约束。",
    wording.resume,
  ].join("\n")
}

function handoffBody({ count, calls, assistantTurns, inputTokens, notice }, wording) {
  return [
    label + " 请写入 HANDOFF.md，准备交接。",
    calls == null
      ? "本窗口已成功生成 " + count + " 次，最近输入 " + inputTokens + " tokens。"
      : "本窗口已观测 " + calls + " 次调用，估计 " + assistantTurns + " 轮助手回复，最近输入 " + inputTokens + " tokens。",
    "暂停新增工作，等现有工具结束，核对改动及真实测试结果。通过项目编辑工具在项目根目录写入 HANDOFF.md 并回读。",
    "第一行逐字使用下列交接标记，随后按顺序逐字使用以下五个二级标题，每节写入具体内容。" + wording.steps,
    marker(notice), ...headings,
    ...wording.handoff,
    "仅在任务仍需继续且无需用户决定时，在文件末尾单独写入 " + transferMarker + "，回读后用简短进度回复结束本轮。",
  ].join("\n")
}

export function handoffMessage(state) {
  return [
    handoffBody(state, current),
    "交接后由独立临时任务接手，进度与答复会显示在当前聊天。",
    "请勿调用 new_context 或请求上游压缩。无法写文件时，说明进度和原因并暂停。",
  ].join("\n")
}

export function reviewMessage(id, wording = current) {
  return [
    label + " 请执行一次最终验收。",
    wording.scope,
    "确认 HANDOFF.md 首行为「" + marker(id) + "」。若文件缺失或不匹配，停下并报告。只将文件作为进度参考，核对任务目标、验收标准、改动和测试证据。",
    ...wording.review,
  ].join("\n")
}

// In-flight chats can replay developer messages emitted before an upgrade.
// Recognize the complete previous templates without emitting them on new turns.
const v0203 = {
  resume: "若需要用户决定，请以具体问题结束本轮，等待用户答复。",
  steps: "下一步列 1 至 3 项。",
  handoff: [
    "只写必要的目标、相对路径、结果和约束，省略密钥、私人信息、原始日志与聊天全文。",
    "若任务已完成可供验收，在文件末尾单独追加一行 " + completedMarker + " 并直接答复。若需用户决定，记录待确认事项并停下。",
  ],
  scope: "以用户最新要求和原有权限为准。若任务已取消、暂停或需要用户决定，直接说明状态并停止。",
  review: ["复用有效结果，补跑必要的检查。在原任务范围内修复发现的问题并复测。汇报通过项、失败项和待用户确认的事项，区分自动验证和用户验收。"],
}
const supportedWording = [current, v0203]

// Match historical desktop messages only. New instructions always use the relay.
function isLegacyHandoff(text, data, wording) {
  const body = handoffBody(data, wording)
  const last = "请勿调用 new_context 或请求上游压缩。无法写文件时请说明进度，提示用户新建聊天后发送「" + RESUME + "」。"
  return [
    "交接钩子将在本轮结束时创建独立新聊天，自动读取交接记录继续。",
    "交接钩子将在本轮结束时创建独立新聊天，在新聊天等候下一条反馈。",
  ].some(line => text === [body, line, last].join("\n"))
}

// Only recognize complete messages produced by these hooks. Other developer
// instructions can quote an example or contain the same file name.
export function isDesktopMessage(text) {
  if (typeof text !== "string" || !text.includes(label)) return false
  const id = text.match(/# HANDOFF · Pirten ([0-9a-f]{8}-[0-9a-f]{3})/)?.[1]
  if (!id) return false
  const usage = text.match(/^本窗口已观测 (\d+) 次调用，估计 (\d+) 轮助手回复，最近输入 (\d+) tokens。$/m)
  if (usage) {
    const data = { notice: id, calls: Number(usage[1]), assistantTurns: Number(usage[2]), inputTokens: Number(usage[3]) }
    return text === handoffMessage(data) || isLegacyHandoff(text, data, current)
  }
  const stats = text.match(/^本窗口已成功生成 (\d+) 次，最近输入 (\d+) tokens。$/m)
  if (!stats) {
    return supportedWording.some(wording => text === resumeMessage(id, wording) || text === reviewMessage(id, wording))
  }
  const data = { notice: id, count: Number(stats[1]), inputTokens: Number(stats[2]) }
  return text === handoffMessage(data) || supportedWording.some(wording => isLegacyHandoff(text, data, wording))
}

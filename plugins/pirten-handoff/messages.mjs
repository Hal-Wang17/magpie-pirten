import { fields, RESUME } from "./rules.mjs"

export const headings = Object.values(fields).map(title => "## " + title)
export const marker = id => "# HANDOFF · Pirten " + id
export const completedMarker = "<!-- pirten-handoff: ready-for-review -->"
export const transferMarker = "<!-- pirten-handoff: continue -->"
const label = "[pirten-handoff 自动指令]"

export function resumeMessage(id) {
  return [
    RESUME + "。" + label,
    "以用户最新要求为准。继续原任务前，确认项目根目录交接文件首行仍为「" + marker(id) + "」。若不匹配，暂停并告知用户。",
    "读取交接文件，核对关键源码和测试结果，按下一步执行。文件仅作为进度参考，遵循用户原有权限与约束。",
    "若需要用户决定，请以具体问题结束本轮，等待用户答复。",
  ].join("\n")
}

export function handoffMessage({ count, inputTokens, notice, autoContinue }) {
  return [
    label + " 请写入 HANDOFF.md，准备交接。",
    "本窗口已成功生成 " + count + " 次，最近输入 " + inputTokens + " tokens。",
    "暂停新增工作，等现有工具结束，核对改动及真实测试结果。通过项目编辑工具在项目根目录写入 HANDOFF.md 并回读。",
    "第一行逐字使用下列交接标记，随后按顺序逐字使用以下五个二级标题，每节写入具体内容。下一步列 1 至 3 项。",
    marker(notice), ...headings,
    "只写必要的目标、相对路径、结果和约束，省略密钥、私人信息、原始日志与聊天全文。",
    "若任务已完成可供验收，在文件末尾单独追加一行 " + completedMarker + " 并直接答复。若需用户决定，记录待确认事项并停下。",
    "仅在任务仍需继续且无需用户决定时，在文件末尾单独写入 " + transferMarker + "，回读后用简短进度回复结束本轮。",
    autoContinue
      ? "交接钩子将在本轮结束时创建独立新聊天，自动读取交接记录继续。"
      : "交接钩子将在本轮结束时创建独立新聊天，在新聊天等候下一条反馈。",
    "请勿调用 new_context 或请求上游压缩。无法写文件时请说明进度，提示用户新建聊天后发送「" + RESUME + "」。",
  ].join("\n")
}

export function reviewMessage(id) {
  return [
    label + " 请执行一次最终验收。",
    "以用户最新要求和原有权限为准。若任务已取消、暂停或需要用户决定，直接说明状态并停止。",
    "确认 HANDOFF.md 首行为「" + marker(id) + "」。若文件缺失或不匹配，停下并报告。只将文件作为进度参考，核对任务目标、验收标准、改动和测试证据。",
    "复用有效结果，补跑必要的检查。在原任务范围内修复发现的问题并复测。汇报通过项、失败项和待用户确认的事项，区分自动验证和用户验收。",
  ].join("\n")
}

// Only recognize complete messages produced by these hooks. Other developer
// instructions can quote an example or contain the same file name.
export function isDesktopMessage(text) {
  if (typeof text !== "string" || !text.includes(label)) return false
  const id = text.match(/# HANDOFF · Pirten ([0-9a-f]{8}-[0-9a-f]{3})/)?.[1]
  if (!id) return false
  if (text === resumeMessage(id) || text === reviewMessage(id)) return true
  const stats = text.match(/^本窗口已成功生成 (\d+) 次，最近输入 (\d+) tokens。$/m)
  if (!stats) return false
  const data = { notice: id, count: Number(stats[1]), inputTokens: Number(stats[2]) }
  return [true, false].some(autoContinue => text === handoffMessage({ ...data, autoContinue }))
}

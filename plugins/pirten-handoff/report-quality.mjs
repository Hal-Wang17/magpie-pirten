// Keep stable numbers across rewrites, never a second copy of the requirements.
export function requirementIds(goal) {
  return [...new Set(Array.from(goal.matchAll(/\[R([1-9]\d{0,3})\]/g), match => Number(match[1])))]
}

function content(section) {
  return section.split("\n")
    .map(line => line.trim().replace(/^(?:[-*+] |\d+[.)、] ?)(?:\[[ xX]\] )?/, "").trim())
    .filter(line => line && !/^#{3,6}\s|^<!--.*-->$/.test(line))
    .join("\n")
}

function waitingForUser(line) {
  const text = line.replaceAll("**", "")
  const waiting = /^(?:(?:当前|阻塞项?|状态|下一步)[：:]?\s*)?(?:(?:正在|必须|需要|需|请)?等待用户|待用户|需要用户|需用户)(?:先|进一步)?(?:决定|确认|答复|回复|选择|授权|批准)/
  const needsInput = /^(?:waiting for|awaiting|needs?) (?:a |the )?user (?:input|approval|confirmation|decision)\b/i
  const request = text.match(waiting) ?? text.match(needsInput)
  if (!request) return false
  // Templates often include an empty field such as “需要用户决定的问题：无”.
  const value = text.slice(request[0].length).trim()
  return !/^(?:的?(?:问题|事项|内容))?[：:]\s*(?:无|暂无|没有|已解决|已确认|已答复|none|n\/a)[。.!！]?$/i.test(value)
}

export function desktopReportProblem(report, previous) {
  if (!report) return "交接文件缺失或格式有误，请核对本次标记和五节正文。"
  // Neither marker is present when the assistant pauses for a user reply.
  if (report.transfer || report.completed) return reportProblem(report.sections, report.transfer, previous)
}

// Apply to new reports at write time. An older, already verified receipt can
// still be resumed, including reports written before numbered requirements.
export function reportProblem(sections, continuing, previous = []) {
  const bodies = Object.values(sections).map(content)
  if (bodies.some(body => !body || /^(?:占位(?:符|内容)?|待填写|TODO|TBD|placeholder|\.{3}|…)[。.!！]?$/i.test(body)) ||
      new Set(bodies).size === 1) return "五节应分别写入具体内容，不能只写标题或占位文字。"
  const ids = new Set(requirementIds(sections.goal))
  const missing = previous.filter(id => !ids.has(id))
  if (missing.length) {
    return "目标清单缺少 " + missing.slice(0, 12).map(id => "[R" + id + "]").join("、") + "。请核对上次全部需求，保留编号并标明更正、取消或完成状态。"
  }
  if (!continuing) return
  const next = content(sections.nextSteps)
  if (/^(?:(?:下一步[：:]?\s*)?(?:继续(?:执行|工作|原任务)?|无|无需继续|已完成|continue|done|none)[\s。.!！]*)+$/i.test(next)) {
    return "请写明可执行的第一步及其完成判据。"
  }
  if (bodies.some(body => body.split("\n").some(waitingForUser))) {
    return "下一步需要用户决定时，请移除继续标记，提出具体问题并等待答复。"
  }
}

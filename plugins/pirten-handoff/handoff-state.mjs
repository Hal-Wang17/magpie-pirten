import { createHash } from "node:crypto"
import { lstat, readdir, unlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { completedMarker, headings, marker, transferMarker } from "./messages.mjs"
import { fields } from "./rules.mjs"
import { readRegularFile, saveState } from "./state-file.mjs"

export const hash = value => createHash("sha256").update(value).digest("hex")

export function stateFile(directory, sessionId, cwd) {
  return join(directory, hash(sessionId + "\n" + resolve(cwd)) + ".json")
}

export async function prepareWorker(directory, id, cwd, notice, digest, requirements = []) {
  const sessionId = hash(id)
  const initial = {
    sessionId, count: 0, calls: 0, assistantTurns: 0, inputTokens: 0, reached: false, recent: [],
    resume: { id: notice, digest, requirements }, worker: true,
  }
  // An existing destination cannot be claimed a second time.
  await writeFile(stateFile(directory, sessionId, cwd), JSON.stringify(initial), { flag: "wx", mode: 0o600 })
}

export async function autoContinueEnabled(cwd, selected) {
  if (selected !== undefined) return selected === true
  try {
    const directory = join(cwd, ".codex")
    if (!(await lstat(directory)).isDirectory()) return false
    const raw = await readRegularFile(join(directory, "pirten-handoff.json"), 4096)
    return Boolean(raw) && JSON.parse(raw.replace(/^\uFEFF/, ""))?.auto_continue === true
  } catch {
    return false
  }
}

export const paused = "已到交接点，原聊天续接已暂停。请开启「交接后自动继续」后在当前聊天发送消息。"

// The gateway has the session and turn IDs but no trusted workspace path.
// Store only the hashed turn here, separately from any handoff receipt.
export function pauseFile(directory, sessionId) {
  return join(directory, "pause-" + sessionId + ".json")
}

export function relayFile(directory, sessionId) {
  return join(directory, "chat-" + sessionId + ".json")
}

export const relayNotice = id => "[pirten-handoff 原聊天续接 " + id + "] 已保存交接。若插件未能接手，请停止执行并告知用户。"

// Only the trusted Stop hook can arm a desktop handoff. No prompts, raw thread
// identifiers, paths or model replies are saved in this receipt.
export async function armRelay(directory, state, report, cwd, model) {
  const { sessionId, notice, workTurn } = state
  const { digest, progress } = report
  const receipt = { sessionId, project: hash(resolve(cwd)), model, workTurn, notice, digest, progress }
  const path = relayFile(directory, sessionId)
  await writeFile(path, JSON.stringify(receipt), { flag: "wx", mode: 0o600 })
  try {
    await saveState(stateFile(directory, sessionId, cwd), { ...state, transferred: true, digest })
  } catch (error) {
    await unlink(path).catch(() => {})
    throw error
  }
}

// Older relays stopped on repeated progress before saving the new marker.
// Only recover a verified successor from this project on a new user turn.
// Matching text or a changed file on its own is never sufficient.
export async function repeatedSuccessor(directory, cwd, receipt) {
  const raw = await readRegularFile(join(cwd, "HANDOFF.md"), 65536)
  const notice = raw?.match(/^\uFEFF?# HANDOFF · Pirten ([0-9a-f]{8}-[0-9a-f]{3})\r?\n/)?.[1]
  if (!notice || notice === receipt.notice) return
  const report = await readReport(cwd, notice)
  if (!report?.transfer || report.progress !== receipt.progress) return
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const file = join(directory, name)
    const state = await readRegularFile(file, 1024 * 1024).catch(() => undefined)
    if (!state?.includes(notice)) continue
    let worker
    try { worker = JSON.parse(state) } catch { continue }
    if (worker?.worker !== true || worker.transferred !== true || worker.failed || !worker.resume) continue
    if (worker.notice === notice && worker.digest === report.digest &&
        worker.resume.id === receipt.notice && worker.resume.digest === receipt.digest &&
        stateFile(directory, worker.sessionId, cwd) === file) {
      return { notice, digest: report.digest }
    }
  }
}

export async function readReport(cwd, id) {
  if (!id) return
  const raw = await readRegularFile(join(cwd, "HANDOFF.md"), 65536)
  if (!raw || raw.includes("\0")) return
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (lines.shift() !== marker(id)) return
  while (lines.length && !lines.at(-1).trim()) lines.pop()
  const completed = lines.at(-1)?.trim() === completedMarker
  const transfer = lines.at(-1)?.trim() === transferMarker
  if (completed || transfer) lines.pop()
  if (lines.some(line => [completedMarker, transferMarker].includes(line.trim()))) return
  const bodies = []
  for (const line of lines) {
    if (/^ {0,3}#{1,2}(?:\s|$)/.test(line)) {
      if (line !== headings[bodies.length]) return
      bodies.push([])
    } else if (bodies.length) {
      bodies.at(-1).push(line)
    }
  }
  if (bodies.length !== headings.length) return
  const sections = Object.fromEntries(Object.keys(fields).map((key, index) => [key, bodies[index].join("\n").trim()]))
  if (Object.values(sections).some(body => !body)) return
  return { digest: hash(raw), progress: hash(lines.join("\n").trim()), completed, transfer, sections }
}

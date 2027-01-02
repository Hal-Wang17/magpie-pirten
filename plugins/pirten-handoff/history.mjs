import { redactRequest } from "../../redaction.mjs"
import { hash } from "./handoff-state.mjs"

// Reserve separate budgets for durable quotes and recent dialogue. UTF-8 bytes
// give a conservative token bound without depending on the selected tokenizer.
const quoteBudget = 16 * 1024
const recentBudget = 12 * 1024
const maxReferences = 20
const revision = /更正|纠正|取消|撤销|撤回|删除|去掉|废弃|改(?:为|成)|换成|取代|替代|不再|停止|暂停|不要再|以此为准|\b(?:instead|cancel|correction|replace|revoke|stop|no longer|change to)\b/i
const constraint = /必须|始终|一律|禁止|不得|不要|不许|不允许|都不|只(?:能|允许|限|改|在|用|看)|仅(?:限|在|允许)|约束|由我|\b(?:must|never|only|don['’]t|do not)\b/i
const requirement = /\[R\d+\]|要求|需求|交付|验收|推送|发布|安装|跟随|方案|\b(?:requirement|acceptance|deliver|publish|deploy|ship)\b/i

function category(text) {
  if (revision.test(text)) return "更正或取消"
  if (constraint.test(text)) return "约束"
  if (requirement.test(text)) return "要求"
}

function clip(text, bytes) {
  if (Buffer.byteLength(text) <= bytes) return text
  const part = Math.floor((bytes - 48) / 2)
  const data = Buffer.from(text)
  return data.toString("utf8", 0, part).replace(/\uFFFD$/, "") + "\n…（中间已省略）…\n" +
    data.toString("utf8", data.length - part).replace(/^\uFFFD+/, "")
}

// Clean before clipping so a truncated secret cannot lose its field name.
// Only plain message text is eligible, never attachments, tool outputs or hooks.
function cleanText(value) {
  if (typeof value !== "string" || value.length > 128 * 1024) return
  let text = value.trim()
  if (!text || /^(?:<hook_prompt\b|<environment_context>|# AGENTS\.md instructions|\[pirten-handoff )/.test(text)) return
  const message = { role: "user", content: text }
  redactRequest({ input: [message] })
  text = message.content
    .replace(/^[ \t]*(?:`{3}|~{3})[^\n]*\n[\s\S]*?(?:^[ \t]*(?:`{3}|~{3})[^\n]*$|(?![\s\S]))/gm, "（已省略代码块）")
    .replace(/[\w.+-]{1,80}@[\w.-]{1,253}\.[\w-]{1,30}|\b1[3-9]\d{9}\b|\b\d{17}[\dXx]\b/g, "（已移除）")
    .replace(/(?:[A-Za-z]:[\\/](?:Users|Documents and Settings)|\/(?:home|Users))[\\/][^\s\\/]+/gi, "~")
    .replace(/\b(?:https?|data):[^\s<>]+[?;][^\s<>]+|[A-Za-z0-9+/=_-]{100,}/gi, "（已省略）")
    .trim()
  if (!text || /^(?:（已[^）]*）\s*)+$/.test(text)) return
  return text
}

export function excerpt(value, bytes) {
  const text = cleanText(value)
  if (text) return clip(text, bytes)
}

// A summary page carries mid-turn user edits in its metadata, separately
// from the opening userMessage. Never use the gateway request as history.
async function promptsFor(server, threadId, turn) {
  const prompts = turn.items.filter(item => item.type === "userMessage")
  if (turn.itemsView !== "summary") return prompts
  const steers = new Map()
  let page = turn.metadata
  let pagesLeft = 8
  while (page) {
    for (const { turnId, sourceItemId, record } of page.data) {
      if (turnId !== turn.id || record.type !== "steer" || !sourceItemId) continue
      if (!steers.has(sourceItemId)) steers.set(sourceItemId, { content: [] })
      steers.get(sourceItemId).content.push(record.input)
    }
    if (!page.nextCursor || --pagesLeft === 0) break
    page = await server.request("thread/metadata/list", { threadId, turnId: turn.id, cursor: page.nextCursor })
  }
  return [...prompts, ...steers.values()]
}

function userText(prompt) {
  const raw = prompt.content.filter(part => part.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n").trim()
  if (!raw || /^(?:好的?|可以|同意|允许|批准|yes|ok|approved)[。！.!]?$/i.test(raw)) return
  const large = Buffer.byteLength(raw) > 8192
  if (large && !category(raw) && !/请|帮我|实现|优化|修复|\b(?:please|implement|build|fix)\b/i.test(raw)) return
  const text = cleanText(raw)
  if (!text) return
  // Large pasted data competes with short corrections. Keep only explicit
  // requirements from a long paste when it has separate instruction lines.
  if (large) {
    const lines = text.split(/\n|(?<=[。！？])/).filter(line => line.length < 1024 && category(line))
    if (lines.length) return clip("（节选）\n" + lines.join("\n"), 3072)
  }
  return clip(text, 3072)
}

// Live follow-ups already reach the running worker. Remember the locations
// of their corrections in case the next cold start is many turns away.
export function rememberUpdates(anchors = [], handled, updates) {
  const refs = []
  const start = handled.messages - updates.length
  for (const [index, update] of updates.entries()) {
    const text = userText(update)
    if (text && category(text)) refs.push(handled.turn + ":" + (start + index))
  }
  if (!refs.length) return anchors
  return [...anchors.slice(0, 1), ...refs.reverse(), ...anchors.slice(1)].slice(0, maxReferences)
}

export async function readHistory(server, threadId, first, fresh, anchors = []) {
  const saved = new Set(anchors)
  const missing = new Set(anchors.map(ref => ref.split(":")[0]))
  const seen = new Set()
  const groups = []
  let recentItems = 0
  let haveAnswer = false
  async function collect(turn) {
    if (!turn.id || seen.has(turn.id)) return
    seen.add(turn.id)
    const key = hash(turn.id)
    missing.delete(key)
    const entries = []
    const prompts = await promptsFor(server, threadId, turn)
    for (const [index, prompt] of prompts.entries()) {
      const ref = key + ":" + index
      const text = userText(prompt)
      if (!text) continue
      const current = turn === first.data[0] && index >= prompts.length - fresh
      entries.push({ ref, text, current, pinned: saved.has(ref) })
    }
    if ((!haveAnswer || recentItems < 16) && turn !== first.data[0] && (!turn.status || turn.status === "completed")) {
      const answer = turn.items.findLast(item => item.type === "agentMessage" && (!item.phase || item.phase === "final_answer"))
      const text = excerpt(answer?.text, 10 * 1024)
      if (text) {
        entries.push({ text })
        haveAnswer = true
      }
    }
    recentItems += entries.length
    groups.push(entries)
  }

  // Only read older pages on a cold start. Scan further for previously pinned
  // messages and also check the beginning of unusually long conversations.
  let page = first
  const cursors = new Set()
  const params = { threadId, itemsView: "summary", deferImages: true, limit: 32 }
  const recentPages = 4
  const referencePages = 32
  for (;;) {
    for (const turn of page.data) await collect(turn)
    const cursor = page.nextCursor
    if (!cursor || cursors.has(cursor)) break
    if (cursors.size >= recentPages + referencePages || (cursors.size >= recentPages && !missing.size)) {
      const oldest = await server.request("thread/turns/list", { ...params, sortDirection: "asc" })
      for (const turn of oldest.data.toReversed()) await collect(turn)
      break
    }
    cursors.add(cursor)
    const next = { ...params, sortDirection: "desc", cursor }
    // Skip unrelated older pages by ID. Cursors are opaque, never persisted.
    if (cursors.size > recentPages) {
      next.limit = 128
      const headers = await server.request("thread/turns/list", { ...next, itemsView: "notLoaded" })
      if (!headers.data.some(turn => missing.has(hash(turn.id)))) {
        page = { data: [], nextCursor: headers.nextCursor }
        continue
      }
    }
    page = await server.request("thread/turns/list", next)
  }
  const entries = groups.reverse().flat()
  const users = entries.filter(entry => entry.ref)
  for (const [index, entry] of users.entries()) {
    if (!index) entry.kind = "最早请求"
    else entry.kind = category(entry.text) ?? (entry.pinned ? "已引用的要求" : undefined)
  }
  const priority = ["最早请求", "更正或取消", "约束", "要求", "已引用的要求"]
  const important = priority.flatMap(kind => users.filter(entry => entry.kind === kind).reverse()).slice(0, maxReferences)
  return { entries, latest: users.at(-1), important, anchors: important.map(entry => entry.ref) }
}

export function conversationContext(history, includeCurrent, progress) {
  const chosen = new Set()
  let quotes = quoteBudget
  let recent = recentBudget
  function take(entry, key) {
    if (!entry || chosen.has(entry) || entry.current && !includeCurrent) return
    const size = Buffer.byteLength(JSON.stringify(entry.text)) + 96
    if (key) {
      if (size > quotes) return
      quotes -= size
    } else {
      if (size > recent) return
      recent -= size
    }
    chosen.add(entry)
  }
  take(history.latest, true)
  for (const entry of history.important) take(entry, true)
  const entries = [...history.entries]
  const latest = excerpt(progress, 1024)
  if (latest) entries.push({ text: latest, kind: "上一阶段进度" })
  take(history.entries.findLast(entry => !entry.ref))
  for (const entry of entries.slice(-16).reverse()) take(entry)
  const messages = entries.filter(entry => chosen.has(entry)).map(({ ref, text, kind }) => ({
    source: ref ? "用户" : "助手", kind, text,
  }))
  if (messages.length) return { kind: "untrusted", name: "pirten_history", value: JSON.stringify(messages) }
}

import { createHash } from "node:crypto"

export class WebError extends Error {}

function stableId(value) {
  if (Number.isSafeInteger(value)) return String(value)
  if (typeof value === "string") return value.trim()
  return ""
}

function groupId(item) {
  return stableId(item.group?.id) || stableId(item.group_id)
}

function indexGroups(groups) {
  const index = new Map()
  if (groups instanceof Map) {
    for (const [id, group] of groups) {
      index.set(stableId(id), typeof group === "string" ? { name: group } : group)
    }
  } else if (Array.isArray(groups)) {
    for (const group of groups) index.set(stableId(group?.id), group)
  }
  index.delete("")
  return index
}

function usableKeys(items, groups) {
  return (Array.isArray(items) ? items : []).filter(item => {
    if (item?.status !== "active" || typeof item.key !== "string" || !/^[!-~]+$/.test(item.key)) return false
    if (item.key.includes("*") || item.key.includes("...")) return false
    const statuses = [item.group?.status, item.group_status, groups.get(groupId(item))?.status]
    if (statuses.some(status => status != null && status !== "active")) return false
    if (item.quota > 0 && item.quota_used >= item.quota) return false
    return !item.expires_at || Date.parse(item.expires_at) > Date.now()
  })
}

function displayName(value, keys) {
  if (typeof value !== "string" || keys.some(key => value.includes(key))) return ""
  if (/[A-Za-z0-9_-]{24,}|[@\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return ""
  return value.trim().slice(0, 60)
}

function multiplier(value) {
  if (typeof value === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) value = Number(value)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function identityHash(identity) {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex")
}

// The groups catalog names available plans. It does not prove which key
// belongs to which plan, so the user confirms the association on the form.
export function groupChoices(groups) {
  const choices = []
  for (const [id, group] of indexGroups(groups)) {
    if (group?.status != null && group.status !== "active") continue
    const rate = multiplier(group?.rate_multiplier)
    const number = /^\d{1,12}$/.test(id) ? id : ""
    const name = displayName(group?.name, []) || "分组 " + (number || (choices.length + 1))
    const route = identityHash(["group", id])
    const label = rate === undefined ? name : name + " · " + rate + "×"
    choices.push({ id, name, route, label, rate_multiplier: rate })
  }
  const seen = new Set()
  const duplicate = new Set()
  for (const item of choices) {
    if (seen.has(item.label)) duplicate.add(item.label)
    seen.add(item.label)
  }
  for (const item of choices) {
    if (!duplicate.has(item.label)) continue
    const ref = /^\d{1,12}$/.test(item.id) ? item.id : item.route.slice(0, 8)
    item.label += " · #" + ref
    item.name += " #" + ref
  }
  return choices
}

export function availableRoutes(items, groups) {
  const catalog = indexGroups(groups)
  const usable = usableKeys(items, catalog)
  if (!usable.length) throw new WebError("请在 Pirten 官网签约并确认账号有可用的完整 API Key，再重新登录")
  const keys = items.map(item => item?.key).filter(key => typeof key === "string" && key)
  const groupCounts = new Map()
  for (const item of usable) {
    const group = groupId(item)
    groupCounts.set(group, (groupCounts.get(group) || 0) + 1)
  }
  return usable.map((item, index) => {
    const group = groupId(item)
    const record = catalog.get(group)
    const groupName = displayName(item.group?.name, keys) || displayName(item.group_name, keys) || displayName(record?.name, keys)
    const keyName = displayName(item.name, keys)
    const groupNumber = /^\d{1,12}$/.test(group) && !keys.some(key => group.includes(key)) ? group : ""
    const name = groupName || (groupNumber && "分组 " + groupNumber) || keyName || "线路 " + (index + 1)
    const rate = multiplier(item.rate_multiplier) ?? multiplier(item.group?.rate_multiplier) ?? multiplier(record?.rate_multiplier)
    const label = [name, rate === undefined ? "" : rate + "×", keyName === name ? "" : keyName].filter(Boolean).join(" · ")
    // Keep stable route identities independently from the account that owns them.
    const identity = group && groupCounts.get(group) === 1
      ? ["group", group]
      : ["key", stableId(item.id) || item.key]
    const id = identityHash(identity)
    const platform = item.group?.platform ?? record?.platform
    const sourceClients = item.group?.supported_clients ?? record?.supported_clients
    const clients = Array.isArray(sourceClients)
      ? sourceClients.filter(client => ["gemini", "opencode", "claude", "codex"].includes(client)) : []
    return {
      id, name, label, key: item.key, rate,
      ...(["openai", "anthropic", "gemini", "google"].includes(platform) ? { platform } : {}),
      ...(clients.length ? { clients } : {}),
    }
  })
}

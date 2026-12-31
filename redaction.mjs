import { parseExactJson } from "./config-file.mjs"

export const redactionOptions = [
  {
    key: "redact_sensitive", label: "请求正文脱敏", default: true, placement: "top",
    description: "发送给 Pirten 前清除对话及工具历史中的凭据、认证头值和 Magpie 脱敏标记。凭据由本地工具通过环境变量等方式使用。",
  },
  {
    key: "redact_tool_outputs", label: "加强工具输出脱敏", default: true,
    description: "在基础规则之外，检查工具结果中的自定义令牌字段、Markdown 表格和自然语言凭据说明。",
  },
  {
    key: "redact_user_messages", label: "加强用户消息脱敏", default: true,
    description: "对用户消息及指令应用与工具输出相同的加强规则。",
  },
  {
    key: "redact_assistant_messages", label: "加强历史模型回复脱敏", default: false,
    description: "对随请求发送的模型回复也应用加强规则，可能影响回复里的代码示例。",
  },
  {
    key: "redact_tool_arguments", label: "加强历史工具参数脱敏", default: false,
    description: "对历史工具调用参数也应用加强规则，可能影响命令和代码的上下文。",
  },
  {
    key: "redaction_stats", label: "记录脱敏统计", default: true,
    description: "有命中时在 Magpie 日志中记录来源、类别和次数。",
  },
]

export function parsePayload(text) {
  if (typeof text !== "string") return
  try {
    return parseExactJson(text.replace(/^\uFEFF/, ""))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

const removed = "（已移除）"
const magpieMark = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g
const privateKey = /-----BEGIN ([A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g
const platformKey = /\b(?:sk-[\w-]{16,}|(?:[sr]k_(?:test|live)_|gh[pousr]_|github_pat_|glpat-|hf_|npm_|pypi-|xox[baprs]-|AIza|ya29\.)[\w-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b)/g
const jwt = /\beyJ[\w-]{6,}\.[\w-]{4,}\.[\w-]{4,}/g
const authorization = /\b(?:Bearer|Basic)[ \t]+([\w+./~-]{12,}=*)/gi
const connection = /\b([a-z][a-z\d+.-]{1,30}:\/\/[^\s/:@]+:)([^\s/]+)@/gi
const status = /^(?:expired|invalid|missing|valid|revoked|unauthorized|forbidden|error|failed|已?(?:过期|失效|撤销|配置|设置|脱敏|移除)|未设置|无效|有效|为空|缺失|错误|失败)[.!。！]?$/i

function fieldKind(name, extra) {
  if (/^(?:访问令牌|刷新令牌|密钥|密码|API ?密钥)$/i.test(name)) return "凭据字段"
  if (!/(?:key|word|secret|passwd|pwd|passphrase|token|authorization|cookie)$/i.test(name)) return
  const key = name.replace(/[-_ ]/g, "").toLowerCase()
  if (/^(?:authorization|proxyauthorization|(?:x(?:goog)?)?apikey|xauthtoken|xaccesstoken|cookie|setcookie)$/.test(key)) return "认证头"
  if (/^(?:(?:access|refresh|id|auth|api|session|csrf|xsrf|bearer)token|clientsecret|apisecret|privatekey|secretaccesskey|pass(?:word|wd))$/.test(key)) return "凭据字段"
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1_$2")
  if (/[-_](?:api[-_]?key|(?:access|auth|refresh)[-_]?token|secret[-_]access[-_]key|client[-_]secret|pass(?:word|wd))$/i.test(words)) return "凭据字段"
  if (/^(?:token|secret)$/i.test(name)) return "通用字段"
  if (extra && /(?:^|[-_])(?:token|secret|pwd|passphrase)$/i.test(words)) return "通用字段"
}

// A reference can be passed to a local program. Never resolve it here.
function reference(value) {
  const bare = value.trim().replace(/^(?:Bearer|Basic|Token|JWT)(?:\s+|$)/i, "")
  return !bare || bare === removed || /^(?:\$(?:env:)?[\w.]+|\$\{[\w.$:]+\}|%\w+%|<[\w.-]+>)$/i.test(bare) ||
    /^(?:(?:process|import\.meta)\.env|os\.environ)(?:\.\w+|\[['"]\w+['"]\])$/.test(bare) ||
    /^(?:os\.getenv|os\.environ\.get|System\.getenv|Deno\.env\.get|getenv|env)\(['"]\w+['"]\)$/.test(bare) ||
    /^\{\{[\w. -]+\}\}$/.test(bare) && bare.search(magpieMark) === -1
}

// Read the assignment first, then its literal. A match never owns the rest
// of the line: a single line of source can contain several unrelated fields.
const assignment = new RegExp([
  /(?<![\w-])(?<q>\*\*|\\["']|["'\x60]?)(?<name>[a-z_][\w-]{1,79}|api key|access token|访问令牌|刷新令牌|(?:api ?)?密钥|密码)\k<q>/.source +
    /(?:[ \t]*\])?[ \t]*(?::[ \t]*(?:string|token|apikey)[ \t]*=(?![=>])|[:：](?![:=])|=(?![=>])|\|(?=[ \t]))/.source,
  /\.(?:set|append|setHeader|addHeader)\(\s*(?<quote>["'\x60])(?<header>[\w-]+)\k<quote>\s*,/.source,
  /\[[ \t]*["'](?<pair>[\w-]+)["'][ \t]*,(?=[ \t]*["'][^"'\r\n]*["'][ \t]*\])/.source,
  /--(?<flag>[\w-]+)(?:=|[ \t]+)/.source,
  /(?<label>(?:api ?key|access token|访问令牌|刷新令牌|(?:api ?)?密钥|密码)[ \t]*(?:是|为)|\bmy (?:api key|access token|pass(?:word|wd)) (?:is )?)/.source,
].join("|"), "gi")
const quoted = /^(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60(?:\\.|[^\x60\\])*\x60)/
const escaped = /^\\["'][^"'\r\n]*?\\["']/
const unquoted = /^(?:(?:Bearer|Basic|Token|JWT)[ \t]+)?(?:\$\{[^{}\r\n]+\}|\{\{[^{}\r\n]+\}\}|[^\s"'\x60,;，。；！？\]}|]+)/i
const queryValue = /^[^\s"'\x60&#,;)\]|]+/
const cookieValue = /^[\w.-]+=(?:"[^"\r\n]*"|[^\s,;"'\x60]+)(?:;[ \t]*[\w.-]+=(?:"[^"\r\n]*"|[^\s,;"'\x60]+))*/

function expression(value, before, operator) {
  if (/^(?:[<{[(]|(?:process|os|env|config|this|import|options|settings|credentials)\.|[\w.]+[([])/.test(value)) return true
  if (/^(?:string|boolean|number|object|any|unknown|true|false|null|undefined|void|typeof|await|new)\)*$/i.test(value)) return true
  if (status.test(value) || /^(?:401|403|429)$/.test(value)) return true
  if (value.startsWith("/") && /\b(?:const|let|var)\s*$/.test(before)) return true
  if (/^(?:authHeader|authorization|apiKey|cookie|token|accessToken|refreshToken|bearerToken)$/.test(value)) return true
  if (/^(?:[\w$]+\??\.)+\w*(?:token|cookie|key|secret|authorization)$/i.test(value)) return true
  if (/^[a-z_$][\w$]*(?:Token|Cookie|Key|Secret|Header)$/.test(value)) return true
  if (!/^[a-z_$][\w$.]*\)*$/i.test(value)) return false
  if (operator.endsWith(":") && /\?\s*$/.test(before)) return true
  if (operator.endsWith(":") && /;\s*$/.test(before) && /^[A-Z]/.test(value)) return true
  return operator.includes("]") || operator.endsWith(",") || /(?:[.{,]|\b(?:const|let|var|return|private|public|readonly))\s*$/.test(before)
}

function readValue(rest, name, query) {
  if (query) {
    const raw = queryValue.exec(rest)?.[0]
    if (raw) return { raw, value: raw }
    return
  }
  if (/^(?:[\w.-]+=)?["'][ \t]*\+[ \t]*[a-z_$]/i.test(rest)) return
  const literal = quoted.exec(rest)?.[0] ?? escaped.exec(rest)?.[0]
  if (literal) {
    const quote = literal.startsWith("\\") ? 2 : 1
    return { raw: literal, value: literal.slice(quote, -quote), quote: literal.slice(0, quote) }
  }
  // A truncated command or diff may end before the closing quote.
  const partial = /^["'\x60][^\r\n]*/.exec(rest)?.[0]
  if (partial) return { raw: partial, value: partial.slice(1), quote: partial[0] }
  if (/cookie$/i.test(name)) {
    const cookie = cookieValue.exec(rest)?.[0]
    if (cookie) {
      const local = cookie.split(";").every(part => reference(part.slice(part.indexOf("=") + 1)))
      if (local) return
      return { raw: cookie, value: cookie }
    }
  }
  const raw = unquoted.exec(rest)?.[0]
  if (raw) return { raw, value: raw }
}

function redactAssignments(text, extra, hit) {
  let result = "", end = 0
  for (const match of text.matchAll(assignment)) {
    if (match.index < end) continue
    const { header, flag, label, pair } = match.groups
    if (label && !extra) continue
    const name = match.groups.name ?? header ?? flag ?? pair ?? "secret"
    const query = match[0].endsWith("=") && /[?&]/.test(text[match.index - 1])
    const kind = query && /^key$/i.test(name) ? "凭据字段" : fieldKind(name, extra)
    if (!kind) continue
    const before = text.slice(Math.max(0, match.index - 60), match.index)
    if (match[0].endsWith("|") && !(extra && /\|[ \t]*$/.test(before))) continue
    const after = match.index + match[0].length
    const space = query ? "" : /^\s*/.exec(text.slice(after))[0]
    let start = after + space.length
    let rest = text.slice(start)
    const prefix = /^(?:"(?:Bearer|Basic|Token) "|'(?:Bearer|Basic|Token) ')[ \t]*\+[ \t]*/i.exec(rest)
    if (prefix) {
      start += prefix[0].length
      rest = text.slice(start)
      if (!quoted.test(rest)) continue
    }
    const token = readValue(rest, name, query)
    if (!token || reference(token.value)) continue
    if (pair && fieldKind(token.value, extra)) continue
    if (label && !token.quote && /^(?:is|has|for|from|with|to|was|in|please|should|can|[\u4e00-\u9fff]+)$/i.test(token.value)) continue
    if (!token.quote && /[\r\n]/.test(space)) continue
    if (!token.quote && !query && !flag && expression(token.value, before, match[0])) continue
    const replacement = token.quote ? token.quote.repeat(2) : query ? "" : removed
    result += text.slice(end, start) + replacement
    end = start + token.raw.length
    hit(kind)
  }
  return end ? result + text.slice(end) : text
}

function redactText(text, extra, hit) {
  function omit(kind) {
    hit(kind)
    return removed
  }
  const withoutPem = text.replace(privateKey, () => omit("私钥"))
  return redactAssignments(withoutPem, extra, hit)
    .replace(connection, (match, prefix, value) => {
      if (reference(value)) return match
      hit("连接串")
      return prefix + "@"
    })
    .replace(authorization, (match, value) => {
      if (reference(value) || /^(?:authentication|authorization|credentials|configuration|implementation|instructions|requirements)\.?$/i.test(value)) return match
      return omit("认证头")
    })
    .replace(jwt, () => omit("JWT"))
    .replace(platformKey, () => omit("平台密钥"))
    .replace(magpieMark, () => omit("Magpie 标记"))
}

// Only visit model-visible content. IDs, signatures, encrypted reasoning,
// schemas, media and route metadata belong to the surrounding protocol.
function visitContent(data, edit) {
  function content(owner, key, scope) {
    const items = owner?.[key]
    if (!Array.isArray(items)) return edit(owner, key, scope)
    for (const [index, item] of items.entries()) {
      if (typeof item === "string" || (scope === "工具输出" && !item?.type)) edit(items, index, scope)
      else if (item && typeof item === "object") block(item, scope)
    }
  }

  function block(item, scope) {
    if (item.thought || ["reasoning", "thinking", "redacted_thinking", "compaction"].includes(item.type)) return
    if (["assistant", "model"].includes(item.role) || (item.type === "output_text" && scope !== "工具输出")) scope = "模型回复"
    if (["tool", "function"].includes(item.role)) scope = "工具输出"
    if (item.type === "tool_result" || item.type === "mcp_tool_result") return content(item, "content", "工具输出")
    if (["tool_use", "server_tool_use", "mcp_tool_use", "custom_tool_call"].includes(item.type)) return edit(item, "input", "工具参数")
    if (item.type === "shell_call" || item.type === "local_shell_call") return edit(item, "action", "工具参数")
    if (item.type === "apply_patch_call") return edit(item.operation, "diff", "工具参数")
    if (item.type === "function_call" || item.type === "mcp_call") {
      edit(item, "arguments", "工具参数")
      edit(item, "output", "工具输出")
      return
    }
    if (typeof item.type === "string" && item.type.endsWith("_call_output")) return content(item, "output", "工具输出")
    if (item.type && !["message", "text", "input_text", "output_text"].includes(item.type)) return
    edit(item, "text", scope)
    content(item, "content", scope)
    content(item, "parts", scope)
    edit(item.function_call, "arguments", "工具参数")
    if (Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) edit(call?.function, "arguments", "工具参数")
    }
    edit(item.functionCall ?? item.function_call, "args", "工具参数")
    edit(item.functionResponse ?? item.function_response, "response", "工具输出")
    edit(item.executableCode ?? item.executable_code, "code", "工具参数")
    edit(item.codeExecutionResult ?? item.code_execution_result, "output", "工具输出")
  }

  content(data, "instructions", "指令")
  content(data, "system", "指令")
  content(data, "input", "用户消息")
  content(data, "messages", "用户消息")
  content(data, "contents", "用户消息")
  content(data.systemInstruction ?? data.system_instruction, "parts", "指令")
  const nested = data.generateContentRequest ?? data.generate_content_request
  if (nested) visitContent(nested, edit)
}

function childName(parent, object, field) {
  if (/^(?:cookies?|set-cookie)$/i.test(parent) && (field === "value" || !("value" in object))) return "cookie"
  if (/^value$/i.test(field)) {
    const name = object.name ?? object.Name ?? object.key ?? object.Key
    if (typeof name === "string") return name
  }
  if (field === "value" || field === "default") return parent
  return field
}

// The caller owns a freshly parsed copy. Keep no value map between requests.
export function redactRequest(data, option) {
  const user = option("redact_user_messages") !== false
  const enhanced = {
    工具输出: option("redact_tool_outputs") !== false,
    用户消息: user,
    指令: user,
    模型回复: option("redact_assistant_messages") === true,
    工具参数: option("redact_tool_arguments") === true,
  }
  const counts = new Map()
  let total = 0

  function edit(owner, key, scope) {
    if (owner?.[key] == null) return
    const extra = enhanced[scope]
    function hit(kind) {
      const label = scope + "/" + kind
      counts.set(label, (counts.get(label) ?? 0) + 1)
      total++
    }

    function clean(value, name, depth) {
      if (value == null || typeof value === "boolean") return value
      if (Array.isArray(value)) {
        const pair = /headers$/i.test(name) && value.length === 2 && typeof value[0] === "string"
        for (let i = 0; i < value.length; i++) value[i] = clean(value[i], pair && i === 1 ? value[0] : name, depth)
        return value
      }
      if (typeof value === "object" && !JSON.isRawJSON(value)) {
        for (const field of Object.keys(value)) {
          const next = clean(value[field], childName(name, value, field), depth)
          let key = field.replace(magpieMark, removed)
          if (key !== field) {
            hit("Magpie 标记")
            delete value[field]
            while (Object.hasOwn(value, key)) key += "_"
          }
          value[key] = next
        }
        return value
      }
      const kind = fieldKind(name, extra)
      if (kind === "通用字段" && typeof value !== "string") return value
      if (kind && (typeof value !== "string" || !reference(value))) {
        hit(kind)
        return ""
      }
      if (typeof value !== "string") return value
      // Tool output is often a JSON string inside another JSON string. Only
      // re-encode a layer if one of its children actually changed.
      if (depth < 8 && /^\s*[[{"]/.test(value)) {
        const nested = parsePayload(value)
        if (nested !== undefined) {
          const before = total
          const next = clean(nested, "", depth + 1)
          return total === before ? value : JSON.stringify(next)
        }
      }
      // Logs can prefix JSON with timestamps. Inspect header records as a unit
      // so even a value preceding its name gets the right field policy.
      if (depth < 8 && /"value"\s*:/i.test(value)) {
        value = value.replace(/\{(?:[^{}"\\]|"(?:\\.|[^"\\])*")*\}/g, raw => {
          const record = parsePayload(raw)
          if (!record) return raw
          const before = total
          clean(record, "", depth + 1)
          return before === total ? raw : JSON.stringify(record)
        })
      }
      // Some loggers additionally quote the whole JSON document.
      if (depth < 8 && value.includes('\\"')) {
        value = value.replace(/(?<!\\)"[[{](?:\\.|[^"\\\r\n])*"/g, raw => {
          const inner = parsePayload(raw)
          if (typeof inner !== "string") return raw
          const next = clean(inner, "", depth + 1)
          return next === inner ? raw : JSON.stringify(next)
        })
      }
      return redactText(value, extra, hit)
    }
    owner[key] = clean(owner[key], "", 0)
  }

  visitContent(data, edit)
  if (total) return Array.from(counts, ([label, count]) => label + " × " + count).join("，")
}

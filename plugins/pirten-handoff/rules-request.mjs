import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"

const url = "https://free.pirten.com/site.js?tg=1&lang=zh"
const maxBytes = 128 * 1024

async function fetchRules() {
  const response = await fetch(url, {
    credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(6000),
  })
  if (!response.ok || !/^application\/json\b/i.test(response.headers.get("content-type")) ||
      Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel()
    throw new Error("Pirten 规则请求失败")
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error("Pirten 规则响应过大")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")).public_rules
}

// Node may not use the Windows system proxy. Keep the URL and command fixed,
// and return only the two public fields needed for local parsing.
async function windowsRules() {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$r = Invoke-WebRequest -UseBasicParsing -Uri '" + url + "' -TimeoutSec 8 -MaximumRedirection 0",
    "if ($r.StatusCode -ne 200 -or $r.RawContentLength -gt " + maxBytes + " -or " +
      "[string]$r.Headers['Content-Type'] -notmatch '^application/json\\b') { exit 1 }",
    "$rules = ([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json).public_rules",
    "[pscustomobject]@{ limit = $rules.limit; handoffPrompt = $rules.handoffPrompt } | ConvertTo-Json -Compress",
  ].join("\n")
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const { stdout } = await promisify(execFile)(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: 12_000, windowsHide: true, maxBuffer: 32 * 1024, encoding: "utf8",
  })
  return JSON.parse(stdout.replace(/^\uFEFF/, ""))
}

export async function requestPublicRules() {
  if (process.platform !== "win32") return fetchRules()
  return windowsRules().catch(fetchRules)
}

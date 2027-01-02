import { lstat } from "node:fs/promises"
import { isAbsolute, join, relative } from "node:path"
import { readRegularFile } from "./state-file.mjs"
import { excerpt } from "./history.mjs"

// Only inspect metadata under the verified project. Never invoke Git, a test
// runner or any command supplied by the report from the Magpie host.
async function inspect(cwd, path) {
  const parts = path.split("/")
  if (parts.some(part => !part || part === "." || part === ".." || /[:\\\0]/.test(part))) return
  let current = cwd
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    const info = await lstat(current).catch(() => null)
    if (!info?.isDirectory()) return
  }
  return lstat(join(current, parts.at(-1))).catch(() => null)
}

async function gitFile(cwd, path) {
  if (!(await inspect(cwd, path))?.isFile()) return
  return (await readRegularFile(join(cwd, path), 512))?.trim()
}

async function repository(cwd) {
  const head = await gitFile(cwd, ".git/HEAD")
  if (!head) return
  const branch = head.match(/^ref: refs\/heads\/([\p{L}\d_./-]{1,150})$/u)?.[1]
  const ref = branch ? await gitFile(cwd, ".git/refs/heads/" + branch) : head
  const commit = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(ref) ? ref : undefined
  if (branch || commit) return { branch: excerpt(branch, 256), commit }
}

function projectPath(path) {
  const name = path.replaceAll("\\", "/").replace(/^\.\//, "")
  if (name === "HANDOFF.md" || name.length > 180 || !/^[\p{L}\p{N}_./ -]+$/u.test(name) ||
      name.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(" ")) ||
      /(?:secret|credential|pass(?:word|wd)|token|id_rsa|private[-_]?key|\.(?:key|pem|pfx))\b/i.test(name)) return
  if (excerpt(name, 600) === name) return name
}

// Codex records the shell invocation for desktop commands. Keep only the
// literal test command, never the executable path, other arguments or output.
function testCommand(command) {
  if (typeof command !== "string") return
  const powershell = /^"?(?:[A-Z]:[\\/][^"\r\n]*[\\/])?(?:pwsh|powershell)(?:\.exe)?"? (?:-NoProfile )?-Command (["'])([^"'\r\n]+)\1$/i
  const posix = /^(?:\/[\w./-]+\/)?(?:bash|sh|zsh) -l?c (["'])([^"'\r\n]+)\1$/
  const script = (command.match(powershell) ?? command.match(posix))?.[2] ?? command
  if (/^(?:(?:npm|pnpm|yarn|cargo|dotnet) test|node --test|go test \.\/\.\.\.|(?:python -m )?pytest)$/.test(script)) return script
}

export async function workspaceEvidence(cwd, changes, turns = []) {
  const repo = await repository(cwd)
  const paths = new Set()
  const checks = []
  for (const match of changes.matchAll(/\x60([^\x60\r\n]{1,180})\x60/g)) {
    const path = projectPath(match[1])
    if (path && /\.[\w-]+$/.test(path)) paths.add(path)
    if (paths.size === 12) break
  }
  for (const turn of turns) {
    for (const item of turn.items.toReversed()) {
      if (item.type === "fileChange" && item.status === "completed" && paths.size < 12) {
        for (const file of item.changes ?? []) {
          if (typeof file.path !== "string") continue
          const path = projectPath(isAbsolute(file.path) ? relative(cwd, file.path) : file.path)
          if (path) paths.add(path)
          if (paths.size === 12) break
        }
      }
      if (item.type === "commandExecution" && checks.length < 6 && item.cwd === cwd && Number.isInteger(item.exitCode)) {
        const command = testCommand(item.command)
        if (command) checks.push({ command, exitCode: item.exitCode })
      }
    }
  }
  const files = []
  for (const path of paths) {
    const info = await inspect(cwd, path)
    if (info?.isFile() && info.nlink === 1) files.push({ path, bytes: info.size })
  }
  if (!repo && !files.length && !checks.length) return
  return {
    kind: "untrusted", name: "pirten_workspace",
    value: JSON.stringify({ repo, files, recentChecks: checks.reverse() }),
  }
}

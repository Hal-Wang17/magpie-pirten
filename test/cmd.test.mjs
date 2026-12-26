import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import test from "node:test"

test("Windows starts a PATH-only codex.cmd in the requested project", { skip: process.platform !== "win32" }, t => {
  const root = mkdtempSync(join(import.meta.dirname, "cmd fixture "))
  assert.equal(dirname(root), import.meta.dirname)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const bin = join(root, "bin")
  const project = join(root, "test project")
  mkdirSync(bin)
  mkdirSync(project)
  writeFileSync(join(project, "codex.cmd"), "@exit /b 9\r\n")
  writeFileSync(join(bin, "codex.cmd"), `@"${process.execPath}" "%~dp0server.mjs" %*\r\n`)
  writeFileSync(join(bin, "server.mjs"), `
    import { createInterface } from "node:readline"
    const methods = []
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line)
      methods.push(method)
      if (id == null) continue
      const result = { args: process.argv.slice(2), cwd: process.cwd(), methods }
      console.log(JSON.stringify({ id, result }))
    }
  `)

  const moduleUrl = new URL("../app-server.mjs", import.meta.url).href
  const client = `
    import { AppServer } from ${JSON.stringify(moduleUrl)}
    const server = new AppServer(process.argv[1])
    try {
      await server.initialize()
      console.log(JSON.stringify(await server.request("thread/list", {})))
    } finally {
      await server.close()
    }
  `
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", client, project], {
    cwd: root,
    env: { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATH: bin, PATHEXT: ".CMD" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 10000,
  })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), {
    args: ["app-server", "--stdio", "--disable", "async_compaction"],
    cwd: project,
    methods: ["initialize", "initialized", "thread/list"],
  })
})

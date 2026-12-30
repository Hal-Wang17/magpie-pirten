import assert from "node:assert/strict"
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { handoffManager } from "../plugins/pirten-handoff/registration.mjs"

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pirten 管理 (test) "))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, "codex")
  const directory = join(root, "magpie")
  await mkdir(home)
  await mkdir(directory)
  const file = join(home, "hooks.json")
  const read = async () => JSON.parse(await readFile(file, "utf8"))
  const write = data => writeFile(file, JSON.stringify(data))
  const status = { codexHome: home, hooksEnabled: true, tokenBudget: true }
  const inspect = async () => {
    const { hooks } = await read().catch(() => ({}))
    const items = []
    for (const [event, groups] of Object.entries(hooks ?? {})) {
      for (const group of groups) {
        for (const handler of group.hooks) {
          items.push({
            source: "user", enabled: true, trustStatus: "untrusted",
            eventName: event[0].toLowerCase() + event.slice(1),
            matcher: group.matcher, command: handler.command,
          })
        }
      }
    }
    return { listing: { hooks: items }, ...status }
  }
  const create = (enabled = () => true) => handoffManager(directory, enabled, { home, inspect })
  return { home, directory, file, read, write, status, inspect, create, ...create() }
}

const ids = async manager => (await manager.actions()).map(item => item.id)

test("Magpie 仅在确认安装后注册五个钩子，检查真实加载与信任状态，重复安装不改文件", async t => {
  const manager = await fixture(t)
  const { home, directory, file, action, read, status, inspect } = manager
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-install"])
  assert.ok((await manager.actions())[1].confirm)
  assert.equal(await action("quality"), undefined)
  assert.match((await action("handoff-check")).message, /尚未安装/)
  assert.deepEqual(await readdir(home), [])

  const first = await action("handoff-install")
  assert.match(first.message, /已注册.*已信任 0\/5.*\/hooks/)
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-remove"])
  assert.ok((await manager.actions())[1].confirm)
  const { hooks } = await read()
  assert.deepEqual(Object.keys(hooks).sort(), ["PostModelRequest", "PostToolUse", "PreToolUse", "SessionStart", "Stop"])
  assert.equal(hooks.PreToolUse[0].matcher, "^new_context$")
  assert.equal(hooks.SessionStart[0].matcher, "^compact$")
  const command = hooks.Stop[0].hooks[0].command
  assert.ok(command.includes("--magpie-pirten-handoff") && command.includes(directory))
  for (const groups of Object.values(hooks)) {
    assert.equal(groups.length, 1)
    assert.deepEqual(groups[0].hooks, [{ type: "command", command, timeout: 10 }])
  }
  const installed = await readFile(file, "utf8")
  assert.match((await action("handoff-install")).message, /已信任 0\/5/)
  assert.equal(await readFile(file, "utf8"), installed)
  assert.deepEqual(await readdir(home), ["hooks.json"])

  const { listing } = await inspect()
  status.listing = listing
  status.tokenBudget = false
  listing.hooks.forEach(hook => { hook.trustStatus = "trusted" })
  const disabled = manager.create(() => false)
  assert.match((await disabled.action("handoff-check")).message, /均已信任.*插件选项中开启.*token_budget/)
  listing.hooks[0].trustStatus = "modified"
  assert.match((await action("handoff-check")).message, /已信任 4\/5/)
  listing.hooks[0].enabled = false
  assert.match((await action("handoff-check")).message, /已禁用/)
  listing.hooks.shift()
  assert.match((await action("handoff-check")).message, /识别到 4\/5/)
  status.hooksEnabled = false
  assert.match((await action("handoff-check")).message, /Hooks 功能已关闭/)
})

test("修复旧路径、重复和缺失的注册，保留同组用户命令和其他事件，移除无需启动 Codex", async t => {
  const manager = await fixture(t)
  const { action, read, write, status } = manager
  const custom = { type: "command", command: "node other.mjs" }
  const other = { matcher: "Bash", hooks: [custom] }
  await write({ description: "Existing", hooks: { PreToolUse: [other], SessionEnd: [other] } })
  await action("handoff-install")
  const config = await read()
  const { hooks } = config
  const original = hooks.Stop[0].hooks[0].command
  const wrapper = { type: "command", command: original + " && echo custom" }
  hooks.Stop[0].hooks.push(custom, wrapper)
  hooks.PostModelRequest[0].hooks[0].command = original.replace("magpie", "old-magpie")
  hooks.PostToolUse.push(hooks.PostToolUse[0])
  delete hooks.SessionStart
  await write(config)
  const [repair, remove] = await manager.actions()
  assert.match(repair.label, /修复/)
  assert.ok(repair.confirm && remove.confirm)
  assert.match((await action("handoff-check")).message, /需要修复/)
  await action(repair.id)
  const repaired = (await read()).hooks
  assert.equal(repaired.PostModelRequest[0].hooks[0].command, original)
  assert.equal(repaired.PostToolUse.length, 1)
  assert.equal(repaired.SessionStart.length, 1)
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-remove"])
  status.codexHome = "unavailable"
  await action(remove.id)
  await action(remove.id)
  assert.deepEqual(await read(), {
    description: "Existing",
    hooks: { PreToolUse: [other], SessionEnd: [other], Stop: [{ hooks: [custom, wrapper] }] },
  })
})

test("多账号同时安装或移除只处理一套钩子；取消的操作不写文件", async t => {
  const manager = await fixture(t)
  const { create, read, home } = manager
  const cards = [manager, create(), create()]
  await assert.rejects(manager.action("handoff-install", AbortSignal.abort()), { name: "AbortError" })
  assert.deepEqual(await readdir(home), [])
  const result = await Promise.all(cards.map(card => card.action("handoff-install")))
  assert.equal(result.filter(item => item.message.includes("已注册")).length, 1)
  assert.ok(result.every(item => item.message.includes("已信任 0/5")))
  for (const groups of Object.values((await read()).hooks)) assert.equal(groups.length, 1)
  await Promise.all(cards.map(card => card.action("handoff-remove")))
  assert.deepEqual(await read(), { hooks: {} })
  assert.deepEqual(await readdir(home), ["hooks.json"])
})

test("旧版 Codex 插件仍在加载或者配置目录不一致时，拒绝重复注册", async t => {
  const { status, action, home, directory } = await fixture(t)
  status.listing = { hooks: [{ pluginId: "pirten-handoff@legacy" }] }
  await assert.rejects(action("handoff-check"), /旧版/)
  await assert.rejects(action("handoff-install"), /旧版/)
  status.codexHome = directory
  await assert.rejects(action("handoff-install"), /CODEX_HOME/)
  assert.deepEqual(await readdir(home), [])
})

test("无效的 JSON、非标准结构、硬链接均保持原样，不在错误信息中显示文件内容", async t => {
  const manager = await fixture(t)
  const { file, home, action } = manager
  for (const source of ['{"private example":', "null", '{"hooks":[]}', '{"hooks":{"Stop":[{}]}}']) {
    await writeFile(file, source)
    assert.deepEqual(await ids(manager), ["handoff-check"])
    for (const id of ["handoff-check", "handoff-install", "handoff-remove"]) {
      await assert.rejects(action(id), error => /hooks\.json/.test(error.message) && !/private example/.test(error.message))
    }
    assert.equal(await readFile(file, "utf8"), source)
  }
  await writeFile(file, "{}")
  await link(file, join(home, "copy"))
  await assert.rejects(action("handoff-install"), /hooks\.json/)
  assert.equal(await readFile(file, "utf8"), "{}")
})

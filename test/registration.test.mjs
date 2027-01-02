import assert from "node:assert/strict"
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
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
  const create = (enabled = () => true, blockCompaction) => handoffManager(directory, enabled, { home, inspect, blockCompaction })
  return { home, directory, file, read, write, status, inspect, create, ...create() }
}

const ids = async manager => (await manager.actions()).map(item => item.id)

test("检查只读，刷新卡片自动补齐两个目录的 Pirten 条目，移除后还原原始结构", async t => {
  const manager = await fixture(t)
  const { action, home, file, status } = manager
  status.tokenBudget = false
  const main = join(home, "magpie-models.json")
  const desktop = join(home, "magpie-desktop-models.json")
  const read = async path => JSON.parse(await readFile(path, "utf8"))
  const original = { models: [
    { slug: "pirten/gpt-6.3-astra", multi_agent_version: "v1", model_messages: { tools: { clock: {} } } },
    { slug: "pirten/new@route" },
    { slug: "other/gpt-6.3-astra", model_messages: { guidance: "preserve" } },
    { slug: "group/pirten/gpt-6.3-astra" },
    { slug: "pirten/" },
  ] }
  const other = { models: [
    { slug: "pirten/claude", model_messages: null },
    { slug: "pirten/gemini", model_messages: { token_budget: null } },
    { slug: "pirten/custom", model_messages: { token_budget: { enabled: false } } },
    { slug: "pirten/managed", model_messages: { token_budget: { enabled: true, guidance_message: "custom" } } },
  ] }
  const source = JSON.stringify(original, null, 2) + "\n"
  await writeFile(main, source)
  await writeFile(desktop, JSON.stringify(other))
  assert.match((await action("handoff-install")).message, /已更新 Pirten 原聊天交接提示.*5\/6/)
  const installed = await read(main)
  const desk = await read(desktop)
  assert.deepEqual(installed.models.slice(2), original.models.slice(2))
  assert.equal(installed.models[0].multi_agent_version, "v1")
  assert.deepEqual(installed.models[0].model_messages.tools, { clock: {} })
  assert.deepEqual(desk.models.slice(2), other.models.slice(2))
  for (const catalog of [installed, desk]) {
    for (const model of catalog.models.slice(0, 2)) {
      const budget = model.model_messages.token_budget
      assert.equal(budget.enabled, true)
      assert.ok(budget.reminder_threshold_tokens > 0)
      assert.ok(budget.auto_compact_fallback_buffer_tokens > 0)
      assert.ok(budget.reminder_message_template.includes("{n_remaining}"))
    }
  }
  const hooks = await readFile(file, "utf8")
  await writeFile(main, source)
  assert.match((await action("handoff-check")).message, /3\/6.*自动补齐/)
  assert.equal(await readFile(main, "utf8"), source)
  await writeFile(desktop, JSON.stringify(other))
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-remove"])
  assert.deepEqual(await read(main), installed)
  assert.deepEqual(await read(desktop), desk)
  assert.equal(await readFile(file, "utf8"), hooks)
  const before = await stat(main)
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-remove"])
  assert.equal((await stat(main)).mtimeMs, before.mtimeMs)
  await action("handoff-remove")
  assert.deepEqual(await read(main), original)
  assert.deepEqual(await read(desktop), other)
  assert.equal(await readFile(main, "utf8"), source)
  assert.deepEqual((await readdir(home)).sort(), ["hooks.json", "magpie-desktop-models.json", "magpie-models.json"])
})

test("未安装、注册不完整、关闭开关和移除后均不自动补齐，恢复开关后多张卡片可同时刷新", async t => {
  const manager = await fixture(t)
  const { action, create, home, read, write } = manager
  const path = join(home, "magpie-models.json")
  const original = JSON.stringify({ models: [{ slug: "pirten/a" }] })
  await writeFile(path, original)
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-install"])
  assert.equal(await readFile(path, "utf8"), original)
  await action("handoff-install")
  const config = await read()
  await writeFile(path, original)
  await write({ hooks: { Stop: config.hooks.Stop } })
  assert.equal((await manager.actions())[0].label, "修复 Codex 交接")
  assert.equal(await readFile(path, "utf8"), original)
  await write(config)
  const disabled = create(() => false)
  assert.deepEqual(await ids(disabled), ["handoff-check", "handoff-remove"])
  assert.doesNotMatch((await disabled.action("handoff-check")).message, /修复 Codex 交接/)
  assert.equal(await readFile(path, "utf8"), original)
  const cards = await Promise.all([manager, create(), create()].map(ids))
  for (const card of cards) assert.deepEqual(card, ["handoff-check", "handoff-remove"])
  assert.match((await action("handoff-check")).message, /1\/1/)
  await action("handoff-remove")
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-install"])
  assert.equal(await readFile(path, "utf8"), original)
})

test("目录不可安全修改时保留手动修复，修正文件后自动恢复", async t => {
  const manager = await fixture(t)
  await manager.action("handoff-install")
  const main = join(manager.home, "magpie-models.json")
  const extra = join(manager.home, "magpie-desktop-models.json")
  const original = JSON.stringify({ models: [{ slug: "pirten/a" }] })
  await writeFile(main, original)
  await writeFile(extra, "{")
  const repair = (await manager.actions()).find(item => item.label === "修复 Codex 交接")
  assert.ok(repair.confirm)
  assert.equal(await readFile(main, "utf8"), original)
  assert.equal(await readFile(extra, "utf8"), "{")
  await rm(extra)
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-remove"])
  assert.match((await manager.action("handoff-check")).message, /1\/1/)
})

test("等待交接锁期间关闭自动交接或移除钩子，待执行的补齐不会把它们装回来", async t => {
  const { action, home, create, write } = await fixture(t)
  await action("handoff-install")
  const main = join(home, "magpie-models.json")
  const lock = join(home, ".magpie-pirten-hooks.lock")
  const source = JSON.stringify({ models: [{ slug: "pirten/a" }] })
  await writeFile(main, source)
  let enabled = true
  for (const cancel of [() => { enabled = false }, () => write({ hooks: {} })]) {
    enabled = true
    await writeFile(lock, JSON.stringify({ pid: process.pid, nonce: "busy" }))
    const started = Promise.withResolvers()
    const card = create(() => {
      started.resolve()
      return enabled
    })
    const pending = card.actions()
    await started.promise
    await cancel()
    await rm(lock)
    await pending
    assert.equal(await readFile(main, "utf8"), source)
  }
  assert.deepEqual(await ids(create()), ["handoff-check", "handoff-install"])
})

test("后台在未打开卡片时补齐新建和原子替换的目录，并读取实时开关", async t => {
  const { action, home, create } = await fixture(t)
  const main = join(home, "magpie-models.json")
  const staging = join(home, "next.json")
  const reset = async slug => {
    await writeFile(staging, JSON.stringify({ models: [{ slug, model_messages: { persistent_turn_budget: { keep: true } } }] }))
    await rename(staging, main)
  }
  const current = async () => JSON.parse(await readFile(main, "utf8")).models[0].model_messages
  async function waitForBudget() {
    const until = Date.now() + 8000
    while (!(await current()).token_budget && Date.now() < until) await delay(100)
    const messages = await current()
    assert.equal(messages.token_budget?.enabled, true)
    assert.deepEqual(messages.persistent_turn_budget, { keep: true })
  }
  await action("handoff-install")
  let enabled = false
  const timer = create(() => enabled).watchCatalogs()
  t.after(() => clearInterval(timer))
  await reset("pirten/a")
  await delay(2300)
  assert.equal((await current()).token_budget, undefined)
  enabled = true
  await waitForBudget()
  await reset("pirten/b")
  await waitForBudget()
  await action("handoff-remove")
  await delay(2300)
  assert.equal((await current()).token_budget, undefined)
})

test("升级既有钩子时保留其他设置，移除时保留安装后用户手动修改的预算", async t => {
  const manager = await fixture(t)
  const { home, action, file } = manager
  await action("handoff-install")
  const catalog = join(home, "magpie-models.json")
  await writeFile(catalog, JSON.stringify({ models: [{ slug: "pirten/a" }, { slug: "pirten/b" }] }))
  const hooks = await readFile(file, "utf8")
  await action("handoff-install")
  assert.equal(await readFile(file, "utf8"), hooks)
  const read = async () => JSON.parse(await readFile(catalog, "utf8"))
  const data = await read()
  data.models[0].model_messages.token_budget.guidance_message = "user-edited"
  data.models[1].model_messages.tools = { note: "keep" }
  await writeFile(catalog, JSON.stringify(data))
  await rm(file)
  assert.ok((await ids(manager)).includes("handoff-remove"))
  await action("handoff-remove")
  const { models } = await read()
  assert.deepEqual(models[0], data.models[0])
  assert.deepEqual(models[1].model_messages, { tools: { note: "keep" } })
})

test("只替换插件原样管理的旧换窗与新聊天提示，升级前后移除均可还原", async t => {
  const manager = await fixture(t)
  const file = join(manager.home, "magpie-models.json")
  const original = { slug: "pirten/a", model_messages: null }
  await writeFile(file, JSON.stringify({ models: [original] }))
  await manager.action("handoff-install")
  const read = async () => JSON.parse(await readFile(file, "utf8")).models
  const [legacy] = await read()
  legacy.model_messages.token_budget.guidance_message = "收到 Pirten 交接指令时，请按该指令保存进度并换窗。"
  const previous = structuredClone(legacy)
  previous.slug = "pirten/previous"
  previous.model_messages.token_budget.guidance_message = "收到 Pirten 交接指令时，请按指令保存进度并结束本轮，由钩子创建独立新聊天。"
  const edited = structuredClone(previous)
  edited.slug = "pirten/edited"
  edited.model_messages.token_budget.reminder_threshold_tokens = 3200
  await writeFile(file, JSON.stringify({ models: [legacy, previous, edited] }))
  await manager.actions()
  const [upgraded, migrated, preserved] = await read()
  const guidance = upgraded.model_messages.token_budget.guidance_message
  assert.match(guidance, /临时任务在原聊天接续/)
  assert.equal(migrated.model_messages.token_budget.guidance_message, guidance)
  assert.deepEqual(preserved, edited)
  await writeFile(file, JSON.stringify({ models: [upgraded, { ...legacy, slug: "pirten/b" }, previous, edited] }))
  await manager.action("handoff-remove")
  assert.deepEqual(await read(), [original, { ...original, slug: "pirten/b" }, { ...original, slug: previous.slug }, edited])
})

test("目录损坏或多重链接时中止安装，保留其他目录和钩子", async t => {
  const { home, action } = await fixture(t)
  const catalog = join(home, "magpie-models.json")
  const extra = join(home, "magpie-desktop-models.json")
  const data = JSON.stringify({ models: [{ slug: "pirten/available" }] })
  await writeFile(catalog, data)
  await writeFile(extra, '{"private example":')
  await assert.rejects(action("handoff-install"), error => /magpie-desktop-models/.test(error.message) && !/private/.test(error.message))
  await rm(extra)
  await link(catalog, extra)
  await assert.rejects(action("handoff-install"), /magpie-models/)
  assert.equal(await readFile(catalog, "utf8"), data)
  assert.equal((await readdir(home)).includes("hooks.json"), false)
})

test("Magpie 仅在确认安装后注册六个钩子，检查真实加载与信任状态，重复安装不改文件", async t => {
  const manager = await fixture(t)
  const { home, directory, file, action, read, status, inspect } = manager
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-install"])
  assert.ok((await manager.actions())[1].confirm)
  assert.equal(await action("quality"), undefined)
  assert.match((await action("handoff-check")).message, /尚未安装/)
  assert.deepEqual(await readdir(home), [])

  const first = await action("handoff-install")
  assert.match(first.message, /已注册.*已信任 0\/6.*\/hooks/)
  assert.deepEqual(await ids(manager), ["handoff-check", "handoff-remove"])
  assert.ok((await manager.actions())[1].confirm)
  const { hooks } = await read()
  assert.deepEqual(Object.keys(hooks).sort(), ["PostModelRequest", "PostToolUse", "PreCompact", "PreToolUse", "SessionStart", "Stop"])
  assert.equal(hooks.PreToolUse[0].matcher, "^new_context$")
  assert.equal(hooks.SessionStart[0].matcher, "^compact$")
  assert.equal(hooks.PreCompact[0].matcher, "^(auto|manual)$")
  const command = hooks.Stop[0].hooks[0].command
  assert.ok(command.includes("--magpie-pirten-handoff") && command.includes(directory))
  for (const groups of Object.values(hooks)) {
    assert.equal(groups.length, 1)
    assert.deepEqual(groups[0].hooks, [{ type: "command", command, timeout: 10 }])
  }
  const installed = await readFile(file, "utf8")
  assert.match((await action("handoff-install")).message, /已信任 0\/6/)
  assert.equal(await readFile(file, "utf8"), installed)
  assert.deepEqual(await readdir(home), ["hooks.json"])

  const { listing } = await inspect()
  status.listing = listing
  status.tokenBudget = false
  listing.hooks.forEach(hook => { hook.trustStatus = "trusted" })
  const disabled = manager.create(() => false)
  assert.match((await disabled.action("handoff-check")).message, /均已信任.*插件选项中开启.*token_budget/)
  listing.hooks[0].trustStatus = "modified"
  assert.match((await action("handoff-check")).message, /已信任 5\/6/)
  listing.hooks[0].enabled = false
  assert.match((await action("handoff-check")).message, /已禁用/)
  listing.hooks.shift()
  assert.match((await action("handoff-check")).message, /识别到 5\/6/)
  status.hooksEnabled = false
  assert.match((await action("handoff-check")).message, /Hooks 功能已关闭/)
})

test("旧版五项注册明确提示修复，新钩子保留原命令和用户已有的压缩处理", async t => {
  const { action, actions, read, write } = await fixture(t)
  await action("handoff-install")
  const config = await read()
  const previous = config.hooks.Stop[0]
  const user = { matcher: "manual", hooks: [{ type: "command", command: "my-hook" }] }
  config.hooks.PreCompact = [user]
  await write(config)
  assert.match((await actions())[0].label, /修复/)
  await action("handoff-install")
  const { hooks } = await read()
  assert.deepEqual(hooks.Stop, [previous])
  assert.deepEqual(hooks.PreCompact, [user, { ...previous, matcher: "^(auto|manual)$" }])
  await action("handoff-remove")
  assert.deepEqual(await read(), { hooks: { PreCompact: [user] } })
})

test("压缩开关单独管理 Pirten 目录阈值，关闭及移除可恢复，保留手动修改", async t => {
  const { action, home, create } = await fixture(t)
  const path = join(home, "magpie-models.json")
  const load = async () => JSON.parse(await readFile(path, "utf8")).models
  const model = { slug: "pirten/gpt", context_window: 400000, auto_compact_token_limit: 272000 }
  const original = [
    model, { ...model, slug: "other/gpt" }, { ...model, slug: "pirten/large", auto_compact_token_limit: 450000 },
    { slug: "pirten/fresh", context_window: 250000 }, { ...model, slug: "pirten/null", auto_compact_token_limit: null },
  ]
  await writeFile(path, JSON.stringify({ models: original }))
  await action("handoff-install")
  const installed = await load()
  assert.deepEqual(installed.map(m => m.auto_compact_token_limit), [400000, 272000, 450000, 250000, 400000])
  assert.deepEqual(installed[1], original[1])
  let block = false
  const cards = create(() => false, () => block)
  await cards.actions()
  const off = await load()
  assert.equal(off[0].auto_compact_token_limit, 272000)
  assert.equal(off[0].magpie_pirten_compaction, undefined)
  assert.equal(Object.hasOwn(off[3], "auto_compact_token_limit"), false)
  assert.equal(off[4].auto_compact_token_limit, null)
  block = true
  await cards.actions()
  assert.deepEqual(await load(), installed)
  const changed = await load()
  changed[0].auto_compact_token_limit = 350000
  await writeFile(path, JSON.stringify({ models: changed }))
  await cards.actions()
  assert.deepEqual(await load(), changed)
  await action("handoff-remove")
  assert.deepEqual(await load(), [{ ...model, auto_compact_token_limit: 350000 }, ...original.slice(1)])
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
  assert.ok(result.every(item => item.message.includes("已信任 0/6")))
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

import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { workspaceEvidence } from "../plugins/pirten-handoff/evidence.mjs"
import { hash } from "../plugins/pirten-handoff/handoff-state.mjs"
import { conversationContext, excerpt, readHistory } from "../plugins/pirten-handoff/history.mjs"

const message = text => ({ type: "userMessage", content: [{ type: "text", text }] })
const turn = (id, text) => ({ id, status: "completed", items: [message(text)] })
const answer = text => ({ type: "agentMessage", phase: "final_answer", text })

test("分页恢复早期要求和同轮更正，近期答复按顺序回读，最新输入只在下次交接时成为历史", async () => {
  const old = turn("original", "仅在插件中实现单聊天续接，使用固定比例")
  old.itemsView = "summary"
  const addition = (sourceItemId, text) => ({
    turnId: old.id, sourceItemId, record: { type: "steer", input: { type: "text", text } },
  })
  old.metadata = { data: [addition("one", "更正为官方推荐的动态比例")], nextCursor: "more" }
  const recent = turn("prior", "告诉我有哪些方案")
  recent.items.push(answer("方案一使用文件。方案二保留原话。"), { type: "agentMessage", phase: "commentary", text: "ignore" })
  const latest = turn("now", "按第二个方案做")
  const page = { data: [latest, recent], nextCursor: "older" }
  const server = {
    request(method, params) {
      assert.equal(params.threadId, "source")
      if (method === "thread/metadata/list") {
        assert.equal(params.turnId, "original")
        assert.equal(params.cursor, "more")
        return { data: [addition("two", "取消之前的自动安装，由我安装")] }
      }
      assert.equal(method, "thread/turns/list")
      assert.equal(params.itemsView, "summary")
      assert.equal(params.deferImages, true)
      assert.equal(params.cursor, "older")
      return { data: [
        ...Array.from({ length: 9 }, (_, i) => turn("long-" + i, "filler" + " red".repeat(10000))),
        ...Array.from({ length: 9 }, (_, i) => turn("short-" + i, "备注 " + i)), old,
      ] }
    },
  }
  const history = await readHistory(server, "source", page, 1)
  assert.deepEqual(history.anchors.slice(0, 3), [0, 2, 1].map(i => hash(old.id) + ":" + i))
  const prior = conversationContext(history, false)
  assert.equal(prior.kind, "untrusted")
  assert.match(prior.value, /单聊天.*更正为.*动态比例.*取消.*由我安装.*有哪些方案.*方案二保留原话/)
  assert.doesNotMatch(prior.value, /按第二个方案做|filler|ignore/)
  const next = conversationContext(history, true, "刚完成第一项复核")
  assert.match(next.value, /方案二保留原话.*按第二个方案做.*刚完成第一项复核/)
})

test("通过已保存的轮次摘要定位早期要求，仅回读命中页", async () => {
  const pinned = turn("old", "更正，只发布标签")
  const anchor = hash(pinned.id) + ":0"
  const server = {
    request(method, { cursor, sortDirection, itemsView }) {
      assert.equal(method, "thread/turns/list")
      if (sortDirection === "asc") return { data: [turn("first", "最初目标")] }
      if (cursor === "hit") return { data: [itemsView === "notLoaded" ? { id: pinned.id } : pinned], nextCursor: "tail" }
      if (cursor === "skip") {
        assert.equal(itemsView, "notLoaded")
        return { data: [{ id: "unrelated" }], nextCursor: "hit" }
      }
      return { data: [turn(cursor, "普通记录")], nextCursor: cursor === "4" ? "skip" : String(Number(cursor) + 1) }
    },
  }
  const history = await readHistory(server, "source", { data: [turn("new", "继续")], nextCursor: "1" }, 1, [anchor])
  assert.match(conversationContext(history, false).value, /最初目标.*更正，只发布标签/)
  assert.ok(history.anchors.includes(anchor))
})

test("历史摘录限制大小，过滤秘密、附件、工具输出、钩子和中断回复", async () => {
  const current = turn("current", "更新要求，取消自动安装")
  const prior = turn("prior", "保留项目清单")
  const synthetic = "private-" + "sample"
  const apiField = "api" + "_key"
  prior.items.push(message("不得对外发送 " + apiField + "=" + synthetic + " user@example.invalid"),
    { type: "userMessage", content: [{ type: "localImage", path: "hidden.png" }] },
    { type: "commandExecution", aggregatedOutput: "do not copy" },
    { type: "hookPrompt", fragments: [{ text: "stale" }] },
    answer("方案二 " + "长答复。".repeat(5000) + " 最终结论"))
  const failed = turn("failed", "为什么终止")
  failed.status = "interrupted"
  failed.items.push(answer("unfinished"))
  const data = [current, failed, prior, ...Array.from({ length: 45 }, (_, i) => turn("id-" + i, "要求" + i + " 检查".repeat(650)))]
  const history = await readHistory({}, "source", { data }, 0)
  const { value } = conversationContext(history, true)
  assert.match(value, /不得对外发送.*方案二.*已省略.*最终结论.*取消自动安装/)
  assert.doesNotMatch(value, /private-sample|example.invalid|hidden.png|do not copy|stale|unfinished|\uFFFD/)
  assert.ok(Buffer.byteLength(value) <= 28 * 1024)
  assert.equal(history.anchors.length, 20)
  assert.ok(Buffer.byteLength(JSON.stringify(history.anchors)) < 2048)
})

test("不同截断位置的多字节原话保持首尾完整字符", () => {
  const long = "开头" + "📌".repeat(1024) + "结尾"
  for (const limit of [101, 103, 105, 107]) {
    const text = excerpt(long, limit)
    assert.match(text, /^开头.*已省略.*结尾$/s)
    assert.doesNotMatch(text, /\uFFFD/)
    assert.ok(Buffer.byteLength(text) <= limit)
  }
})

test("工程证据只读取本项目的 Git 引用、普通文件元数据和已结束的测试状态", async t => {
  const root = await mkdtemp(join(tmpdir(), "pirten-evidence-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "source")
  const refs = join(cwd, ".git", "refs", "heads")
  await mkdir(refs, { recursive: true })
  await writeFile(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n")
  const commit = "abc1".repeat(10)
  await writeFile(join(refs, "main"), commit)
  await writeFile(join(cwd, "result.txt"), "hello")
  await writeFile(join(cwd, "edited.mjs"), "done")
  await writeFile(join(root, "outside.txt"), "hidden")
  await symlink(root, join(cwd, "link"), "junction")
  const command = { type: "commandExecution", command: "node --test", cwd, exitCode: 1, aggregatedOutput: "private" }
  const evidence = await workspaceEvidence(cwd, "\x60result.txt\x60 \x60../outside.txt\x60 \x60link/outside.txt\x60", [{ items: [
    command, { ...command, command: "npm test && echo private" }, { ...command, exitCode: null },
    { ...command, command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command \'node --test\'', exitCode: 0 },
    { ...command, command: "pwsh -Command 'npm test && echo private'" },
    { ...command, command: "/bin/bash -lc 'pytest'", exitCode: 2 },
    { ...command, command: "npm test", cwd: root },
    { type: "fileChange", status: "completed", changes: [{ path: join(cwd, "edited.mjs") }] },
  ] }])
  assert.equal(evidence.kind, "untrusted")
  assert.deepEqual(JSON.parse(evidence.value), {
    repo: { branch: "main", commit }, files: [{ path: "result.txt", bytes: 5 }, { path: "edited.mjs", bytes: 4 }],
    recentChecks: [
      { command: "node --test", exitCode: 1 }, { command: "node --test", exitCode: 0 }, { command: "pytest", exitCode: 2 },
    ],
  })
})

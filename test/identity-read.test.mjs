import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { withIdentityRead } from "../chrome-identity.mjs"

test("同一 Chrome 身份的后台读取串行，结束后释放读取锁", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pirten-read-lock-"))
  let active = 0, peak = 0
  try {
    const run = () => withIdentityRead(directory, undefined, async () => {
      active++
      peak = Math.max(peak, active)
      await delay(20)
      active--
      return 1
    })
    assert.deepEqual(await Promise.all([run(), run(), run()]), [1, 1, 1])
    assert.equal(peak, 1)
    assert.deepEqual(await readdir(directory), [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("等待读取锁时可以取消，持锁任务和新令牌写入继续完成", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pirten-read-lock-"))
  const entered = Promise.withResolvers(), finish = Promise.withResolvers()
  try {
    const first = withIdentityRead(directory, undefined, async () => { entered.resolve(); await finish.promise })
    await entered.promise
    const before = await readFile(join(directory, ".pirten-statistics.lock"), "utf8")
    const stop = new AbortController()
    const second = withIdentityRead(directory, stop.signal, () => assert.fail("不应进入被取消的读取"))
    stop.abort()
    await assert.rejects(second, { name: "AbortError" })
    assert.equal(await readFile(join(directory, ".pirten-statistics.lock"), "utf8"), before)
    finish.resolve()
    await first
    assert.deepEqual(await readdir(directory), [])
  } finally { finish.resolve(); await rm(directory, { recursive: true, force: true }) }
})

test("重启留下的已退出进程锁可回收，读取失败也释放锁", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pirten-read-lock-"))
  try {
    await writeFile(join(directory, ".pirten-statistics.lock"), JSON.stringify({ pid: 2147483647, nonce: "stale" }))
    await assert.rejects(withIdentityRead(directory, undefined, async () => { throw new Error("fixture failure") }), /fixture failure/)
    assert.deepEqual(await readdir(directory), [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

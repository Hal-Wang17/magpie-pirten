import assert from "node:assert/strict"
import test from "node:test"
import { startSystemLogin } from "../system-login.mjs"

async function session(t, read) {
  const login = await startSystemLogin(t.signal, 10_000, { read })
  const url = new URL(login.url)
  assert.equal(url.hostname, "127.0.0.1")
  const page = () => fetch(url, { redirect: "manual" })
  const choose = (mode, origin = url.origin) => fetch(url, {
    method: "POST", headers: { origin }, body: new URLSearchParams({ mode }), redirect: "manual",
  })
  async function manual() {
    const result = login.callback()
    const response = await choose("manual")
    assert.equal(response.status, 200)
    assert.match(await response.text(), /href=["']https:\/\/free\.pirten\.com\/keys["']/)
    assert.equal((await result).type, "failed")
    await assert.rejects(page())
  }
  return { url, page, choose, manual }
}

test("连接页等待用户选择，跨源提交被拒绝，普通登录无需读取账号", { timeout: 3000 }, async t => {
  const read = t.mock.fn(() => new Promise(() => {}))
  const login = await session(t, read)
  const response = await login.page()
  assert.equal(response.status, 200)
  assert.equal(response.headers.has("refresh"), false)
  const html = await response.text()
  assert.match(html, /value="manual"/)
  assert.match(html, /value="auto"/)
  for (const mode of ["auto", "manual"]) {
    assert.equal((await login.choose(mode, "http://127.0.0.1:1")).status, 403)
  }
  await login.manual()
  assert.equal(read.mock.callCount(), 0)
})

test("重复提交自动登录只读取一次，切换普通登录后释放迟到的账号", { timeout: 3000 }, async t => {
  const pending = Promise.withResolvers()
  const released = Promise.withResolvers()
  const read = t.mock.fn(() => pending.promise)
  const login = await session(t, read)
  const responses = await Promise.all([login.choose("auto"), login.choose("auto")])
  for (const response of responses) {
    assert.equal(response.status, 303)
    assert.equal(response.headers.get("location"), login.url.pathname)
  }
  assert.match(await (await login.page()).text(), /value="manual"/)
  assert.equal(read.mock.callCount(), 1)
  const [signal] = read.mock.calls[0].arguments
  assert.equal(signal.aborted, false)
  await login.manual()
  assert.equal(signal.aborted, true)
  pending.resolve({ discard: released.resolve })
  await released.promise
})

test("从重试页切换普通登录会中止等待，并保留另一次登录的线路直到该登录结束", { timeout: 3000 }, async t => {
  const stopped = Promise.withResolvers()
  const retry = await session(t, async (signal, { recover }) => {
    await recover("等待验证", true)
    stopped.resolve(signal.aborted)
    signal.throwIfAborted()
  })
  const discard = t.mock.fn()
  const other = await session(t, async () => ({ routes: [{ label: "测试线路" }], discard }))
  await Promise.all([retry.choose("auto"), other.choose("auto")])
  const html = await (await retry.page()).text()
  assert.match(html, /name="retry"/)
  assert.match(html, /value="manual"/)
  await retry.manual()
  assert.equal(await stopped.promise, true)
  assert.match(await (await other.page()).text(), /测试线路/)
  assert.equal(discard.mock.callCount(), 0)
  await other.manual()
  assert.equal(discard.mock.callCount(), 1)
})

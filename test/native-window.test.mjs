import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { EventEmitter, getEventListeners } from "node:events"
import os from "node:os"
import { resolve } from "node:path"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { reopenProfile, WebError } from "../browser.mjs"
import { detectDefaultBrowser, launchNativeWindow } from "../native-window.mjs"

test("浏览器退出时短暂占用配置目录，仅重试打开配置", async () => {
  let attempts = 0
  const context = {}
  const opened = await reopenProfile(async () => {
    attempts++
    if (attempts === 1) throw new Error("Failed to create a ProcessSingleton for your profile directory.")
    return context
  })
  assert.equal(opened, context)
  assert.equal(attempts, 2)
})

test("持续占用最多重试三次，其他启动错误立即返回", async () => {
  let attempts = 0
  await assert.rejects(reopenProfile(async () => {
    attempts++
    throw new Error("Opening in existing browser session.")
  }), error => error instanceof WebError && error.message.includes("仍在使用"))
  assert.equal(attempts, 4)
  const failure = new Error("browser failed to start")
  await assert.rejects(reopenProfile(async () => {
    attempts++
    throw failure
  }), error => error === failure)
  assert.equal(attempts, 5)
})

test("等待浏览器释放配置时取消登录会停止后续尝试", async () => {
  const controller = new AbortController()
  let attempts = 0
  const pending = reopenProfile(async () => {
    attempts++
    throw new Error("Opening in existing browser session.")
  }, controller.signal)
  await setImmediate()
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(attempts, 1)
})

function mockSettings(t, platform, output) {
  t.mock.method(os, "platform", () => platform)
  return t.mock.method(childProcess, "execFile", (file, args, options, done) => {
    const value = output.shift()
    if (value instanceof Error) done(value)
    else done(null, value)
  })
}

test("Windows reads only the HTTPS ProgId and accepts exact browser IDs", async t => {
  const values = ["ChromeHTML", "MSEdgeHTM", "ChromiumHTM", "FirefoxURL", "ChromeHTML other.exe"]
  const probe = mockSettings(t, "win32", values.map(id => "\r\nHKEY_CURRENT_USER\\...\r\n    ProgId    REG_SZ    " + id + "\r\n"))
  for (const expected of ["chrome", "edge", "chromium", undefined, undefined]) {
    assert.equal(await detectDefaultBrowser(), expected)
  }
  assert.equal(probe.mock.callCount(), values.length)
  const [file, args, options] = probe.mock.calls[0].arguments
  assert.match(file, /\\System32\\reg\.exe$/i)
  assert.deepEqual(args, ["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"])
  assert.equal(options.shell, false)
  assert.ok(options.timeout > 0)
})

test("Linux recognizes desktop IDs and ignores other browsers or query failures", async t => {
  const probe = mockSettings(t, "linux", [
    "google-chrome.desktop\n", "microsoft-edge.desktop", "org.chromium.Chromium.desktop",
    "not-google-chrome.desktop", new Error("command failed"),
  ])
  for (const expected of ["chrome", "edge", "chromium", undefined, undefined]) {
    assert.equal(await detectDefaultBrowser(), expected)
  }
  assert.deepEqual(probe.mock.calls[0].arguments.slice(0, 2), ["/usr/bin/xdg-settings", ["get", "default-web-browser"]])
})

test("macOS recognizes only supported bundle IDs for HTTPS", async t => {
  const probe = mockSettings(t, "darwin", ["com.google.Chrome", "com.microsoft.edgemac", "org.chromium.Chromium", "com.apple.Safari"])
  for (const expected of ["chrome", "edge", "chromium", undefined]) {
    assert.equal(await detectDefaultBrowser(), expected)
  }
  const [file, args] = probe.mock.calls[0].arguments
  assert.equal(file, "/usr/bin/osascript")
  assert.match(args.at(-1), /URLForApplicationToOpenURL/)
})

test("unsupported platforms skip the query", async t => {
  const probe = mockSettings(t, "freebsd", [])
  assert.equal(await detectDefaultBrowser(), undefined)
  assert.equal(probe.mock.callCount(), 0)
})

const executable = resolve("Test Browser", "chrome.exe")
const directory = resolve("Test Profiles", "a & b")

function fakeChild(t) {
  return Object.assign(new EventEmitter(), { pid: 123, kill: t.mock.fn(() => true) })
}

function assertClean(child, signal) {
  assert.deepEqual(child.eventNames(), [])
  assert.deepEqual(getEventListeners(signal, "abort"), [])
}

test("native login uses separate arguments and waits for a clean exit", async t => {
  const child = fakeChild(t)
  const spawn = t.mock.method(childProcess, "spawn", () => child)
  const controller = new AbortController()
  let finished = false
  const done = launchNativeWindow(executable, directory, controller.signal).finally(() => { finished = true })
  await setImmediate()
  assert.equal(finished, false)
  assert.deepEqual(spawn.mock.calls[0].arguments, [executable, [
    "--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check",
    "--disable-background-mode", "https://free.pirten.com/dashboard",
  ], { shell: false, stdio: "ignore" }])
  child.emit("exit", 0, null)
  await done
  assertClean(child, controller.signal)
  controller.abort()
  assert.equal(child.kill.mock.callCount(), 0)
})

test("relative paths and prior cancellation prevent launch", async t => {
  const spawn = t.mock.method(childProcess, "spawn", () => {})
  await assert.rejects(launchNativeWindow("chrome", directory), /绝对路径/)
  await assert.rejects(launchNativeWindow(executable, "directory"), /绝对路径/)
  await assert.rejects(launchNativeWindow(executable, directory, AbortSignal.abort()), { name: "AbortError" })
  assert.equal(spawn.mock.callCount(), 0)
})

test("cancellation targets only its own process and waits for exit", async t => {
  const first = fakeChild(t)
  const second = fakeChild(t)
  const windows = [first, second]
  t.mock.method(childProcess, "spawn", () => windows.shift())
  const controller = new AbortController()
  const canceled = launchNativeWindow(executable, directory, controller.signal)
  const other = launchNativeWindow(executable, resolve("Other"))
  controller.abort()
  assert.deepEqual(first.kill.mock.calls[0].arguments, ["SIGTERM"])
  assert.equal(second.kill.mock.callCount(), 0)
  assert.equal(first.listenerCount("exit"), 1)
  first.emit("exit", null, "SIGTERM")
  await assert.rejects(canceled, error => error === controller.signal.reason)
  assertClean(first, controller.signal)
  second.emit("exit", 0, null)
  await other
})

test("spawn errors and abnormal exits reject without disclosing raw errors", async t => {
  const child = fakeChild(t)
  const controller = new AbortController()
  const spawn = t.mock.method(childProcess, "spawn", () => child)
  for (const event of [["exit", 1], ["exit", null, "SIGTERM"], ["error", new Error(directory)]]) {
    const done = launchNativeWindow(executable, directory, controller.signal)
    child.emit(...event)
    await assert.rejects(done, error => error.message.includes("浏览器") && !error.message.includes(directory))
    assertClean(child, controller.signal)
  }
  spawn.mock.mockImplementation(() => { throw new Error(directory) })
  await assert.rejects(launchNativeWindow(executable, directory), /无法启动浏览器登录窗口/)
})

test("cancellation before a failed spawn still handles its pending error", async t => {
  const child = fakeChild(t)
  child.pid = undefined
  t.mock.method(childProcess, "spawn", () => child)
  const controller = new AbortController()
  const done = launchNativeWindow(executable, directory, controller.signal)
  controller.abort()
  child.emit("error", new Error("spawn failed"))
  await assert.rejects(done, { name: "AbortError" })
  assert.equal(child.kill.mock.callCount(), 0)
  assertClean(child, controller.signal)
})

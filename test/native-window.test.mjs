import assert from "node:assert/strict"
import childProcess from "node:child_process"
import os from "node:os"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { reopenProfile, WebError } from "../browser.mjs"
import { detectDefaultBrowser } from "../native-window.mjs"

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

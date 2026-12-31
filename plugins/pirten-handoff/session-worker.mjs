import { AppServer } from "../../app-server.mjs"
import { createSession } from "./session.mjs"

process.once("message", async job => {
  const server = new AppServer(job.cwd)
  let released = false
  const cancel = () => {
    if (!released) server.stop(new Error("交接已中断。"))
  }
  process.once("disconnect", cancel)
  try {
    await server.initialize()
    await createSession(server, job, ready => {
      const action = Promise.withResolvers()
      server.signal.addEventListener("abort", () => action.reject(server.signal.reason), { once: true })
      process.once("message", decision => action.resolve(decision.run === true))
      process.send({ ready })
      return action.promise
    }, result => {
      released = true
      process.send(result)
    })
  } catch {
    if (process.connected) process.send({ failed: true })
  } finally {
    await server.close()
    if (process.connected) process.disconnect()
  }
})

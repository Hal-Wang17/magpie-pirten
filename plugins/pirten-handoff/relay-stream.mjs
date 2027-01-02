import { randomUUID } from "node:crypto"

export class HandoffError extends Error {}

// Only local coordination goes through this stream. Model calls, usage and
// histories belong to the independent Codex threads that actually do the work.
export function relayResponse(model, signal, run) {
  const cancel = new AbortController()
  const active = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal
  const body = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      const response = {
        id: "pirten_local_" + randomUUID(), object: "response", model,
        created_at: Math.floor(Date.now() / 1000), status: "in_progress", output: [],
      }
      let sequence = 0
      function send(type, data) {
        active.throwIfAborted()
        const event = JSON.stringify({ type, sequence_number: sequence++, ...data })
        controller.enqueue(encoder.encode("event: " + type + "\ndata: " + event + "\n\n"))
      }
      function message(text, phase = "commentary") {
        const output_index = response.output.length
        const item = { type: "message", id: "msg_" + randomUUID(), role: "assistant", phase, status: "in_progress", content: [] }
        send("response.output_item.added", { output_index, item })
        const position = { output_index, item_id: item.id, content_index: 0 }
        const part = { type: "output_text", text, annotations: [] }
        send("response.content_part.added", { ...position, part: { ...part, text: "" } })
        send("response.output_text.delta", { ...position, delta: text })
        send("response.output_text.done", { ...position, text })
        send("response.content_part.done", { ...position, part })
        item.content.push(part)
        item.status = "completed"
        response.output.push(item)
        send("response.output_item.done", { output_index, item })
      }
      send("response.created", { response })
      // Magpie buffers events before the first response item. A slow step
      // needs one visible status, then ordinary SSE events suffice for Codex.
      const heartbeat = setInterval(() => {
        if (active.aborted) return
        if (!response.output.length) message("正在等待临时任务返回进度。")
        else send("response.in_progress", { response: { ...response, output: [] } })
      }, 5000)
      const abort = () => {
        clearInterval(heartbeat)
        controller.error(active.reason)
      }
      if (active.aborted) return abort()
      active.addEventListener("abort", abort, { once: true })
      Promise.resolve().then(() => run(active, message)).catch(error => {
        if (error instanceof HandoffError) return error.message
        return "Pirten 原聊天续接已停止。请检查 Codex 版本、插件交接开关和 HANDOFF.md。"
      }).then(result => {
        if (active.aborted) return
        if (result?.type === "custom_tool_call" || result?.type === "function_call") {
          const output_index = response.output.length
          const field = result.type === "function_call" ? "arguments" : "input"
          send("response.output_item.added", { output_index, item: { ...result, [field]: "", status: "in_progress" } })
          send("response.output_item.done", { output_index, item: result })
          response.output.push(result)
        } else {
          message(result, "final_answer")
        }
        send("response.completed", { response: { ...response, status: "completed" } })
        controller.close()
      }).catch(error => controller.error(error)).finally(() => {
        active.removeEventListener("abort", abort)
        clearInterval(heartbeat)
      })
    },
    cancel(reason) { cancel.abort(reason) },
  })
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } })
}

import { DEFAULT_LIMITS, familyOf, handoffDue } from "./rules.mjs"

const validId = value => typeof value === "string" && value.trim() !== ""

// Hook events and Magpie's Codex catalogs both carry the provider-qualified slug.
export function isPirtenModel(slug) {
  return typeof slug === "string" && /^pirten\/\S+$/.test(slug)
}

export function isPirtenRoot(event) {
  return isPirtenModel(event?.model) && validId(event.session_id) &&
    !event.agent_id && !event.agent_type && (!event.thread_id || event.session_id === event.thread_id)
}

// A sampling attempt and an assistant reply are distinct. Retries can bill a
// new request even when the eventual response ID has already been seen.
function matchResponse(recent, responseId, requestId) {
  return recent.find(entry => responseId && entry.responseId === responseId) ??
    recent.find(entry => (!responseId || !entry.responseId) && entry.requestIds.includes(requestId))
}

function recordAttempt(previous, event, requestId, responseId, limits) {
  // A single session can switch models. Keep enough history for either family.
  const history = Math.max(limits.gpt.calls, limits.gemini.calls)
  const remember = (items, item) => [...items, item].slice(-history)
  const recent = previous?.recent ?? []
  const pending = previous?.pending ?? []
  const match = matchResponse(recent, responseId, requestId)
  const attempted = pending.find(entry => requestId
    ? entry.requestId === requestId
    : entry.responseId === responseId)
  const knownRequest = attempted || recent.some(entry => entry.requestIds.includes(requestId))
  const completed = event.status === "completed" && !event.error
  const count = previous?.count ?? 0
  const calls = previous?.calls ?? count

  if (!completed) {
    // A rejected request has no successful response to consume. A cancelled
    // stream may already have put an assistant message or tool in the history.
    if (!requestId || knownRequest) return previous
    const partial = !match && (event.status === "cancelled" || event.status === "interrupted") &&
      (Boolean(responseId) || event.token_usage?.output_tokens > 0)
    return {
      ...previous, sessionId: event.session_id, count, calls: calls + 1,
      inputTokens: previous?.inputTokens ?? 0, recent,
      pending: remember(pending, { requestId, responseId, partial }),
    }
  }

  // A completion can arrive with just one ID, followed by the fully populated
  // event. Filling in that missing ID must not consume a second call.
  const isRetry = requestId && match?.requestIds.length > 0
  const nextCalls = !knownRequest && (!match || isRetry) ? calls + 1 : calls
  const resolvedId = responseId ?? match?.responseId ?? null
  const requestIds = new Set(match?.requestIds)
  if (requestId) requestIds.add(requestId)
  const unresolved = pending.filter(entry => {
    if (entry !== attempted && !(entry.partial && resolvedId && entry.responseId === resolvedId)) return true
    requestIds.add(entry.requestId)
    return false
  })
  const response = { responseId: resolvedId, requestIds: [...requestIds].slice(-history) }
  if (match) {
    if (resolvedId === match.responseId && requestIds.size === match.requestIds.length &&
        unresolved.length === pending.length) return previous
    return {
      ...previous, calls: nextCalls, pending: unresolved,
      recent: recent.map(entry => entry === match ? response : entry),
    }
  }

  const input = event.token_usage?.input_tokens
  const inputTokens = Number.isSafeInteger(input) && input >= 0 ? input : previous?.inputTokens ?? 0
  // Only a new success can retire an old notice or review. Keep the session
  // counters across tasks in the same chat, including after an upgrade.
  const priorTurn = previous?.reviewTurn ?? (previous?.notified && previous.workTurn)
  const newTurn = (priorTurn || previous?.transferred) && validId(event.turnId) && event.turnId !== priorTurn
  const next = {
    ...(newTurn ? undefined : previous),
    ...(previous?.worker && { worker: true }),
    sessionId: event.session_id,
    recent: remember(recent, response),
    pending: unresolved,
    count: count + 1,
    calls: Math.max(nextCalls, count + 1),
    inputTokens,
  }
  if (!next.notified && validId(event.turnId)) next.workTurn = event.turnId
  return next
}

export function recordDesktopUsage(previous, event, limits = DEFAULT_LIMITS) {
  if (!isPirtenRoot(event) || event.hook_event_name !== "PostModelRequest" ||
      event.thread_id !== event.session_id || event.kind !== "sampling" ||
      !["completed", "failed", "cancelled", "interrupted"].includes(event.status)) return previous
  if (previous && previous.sessionId !== event.session_id) return previous

  const responseId = validId(event.response_id) ? event.response_id : null
  const requestId = validId(event.request_id) ? event.request_id : null
  if (!responseId && !requestId) return previous

  const next = recordAttempt(previous, event, requestId, responseId, limits)
  if (next === previous) return previous
  const interrupted = new Set(next.pending.filter(entry => entry.partial)
    .map(entry => entry.responseId ?? entry.requestId))
  next.assistantTurns = next.count + interrupted.size
  // A failed attempt, a duplicate, or a missing usage report must not apply
  // a different model's input limit to the previous sample.
  const input = event.token_usage?.input_tokens
  const freshInput = next.count > (previous?.count ?? 0) && Number.isSafeInteger(input) && input >= 0
  if (freshInput) next.inputFamily = familyOf(event.model)
  next.reached ||= handoffDue(next.calls, next.assistantTurns, freshInput ? input : 0, event.model, limits)
  return next
}

export function claimDesktopHandoff(state, event, limits, inputCeiling = Infinity) {
  if (!state || state.notified || !isPirtenRoot(event) || state.sessionId !== event.session_id ||
      (state.workTurn && event.turnId && state.workTurn !== event.turnId) ||
      !["PostToolUse", "Stop"].includes(event.hook_event_name)) {
    return { state, notify: false }
  }
  // A rules refresh can lower a threshold during a tool call. Old snapshots
  // lack the input family, so only their call and turn counts are portable.
  const calls = state.calls ?? state.count
  const assistantTurns = state.assistantTurns ?? state.count
  const input = state.inputFamily === familyOf(event.model) ? state.inputTokens ?? 0 : 0
  if (!state.reached && input < inputCeiling && !handoffDue(calls, assistantTurns, input, event.model, limits)) {
    return { state, notify: false }
  }
  return { state: { ...state, calls, assistantTurns, reached: true, notified: true }, notify: true }
}

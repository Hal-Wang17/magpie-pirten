import { HANDOFF_INPUT_TOKENS, HANDOFF_RESPONSES } from "./rules.mjs"

const validId = value => typeof value === "string" && value.trim() !== ""
const remember = (items, item) => [...items, item].slice(-HANDOFF_RESPONSES)

// Hook events and Magpie's Codex catalogs both carry the provider-qualified slug.
export function isPirtenModel(slug) {
  return typeof slug === "string" && /^pirten\/\S+$/.test(slug)
}

export function isPirtenRoot(event) {
  return isPirtenModel(event?.model) && validId(event.session_id) &&
    !event.agent_id && !event.agent_type && (!event.thread_id || event.session_id === event.thread_id)
}

export function recordDesktopUsage(previous, event) {
  if (!isPirtenRoot(event) || event.hook_event_name !== "PostModelRequest" ||
      event.thread_id !== event.session_id || event.kind !== "sampling" ||
      event.status !== "completed" || event.error) return previous
  if (previous && previous.sessionId !== event.session_id) return previous

  const responseId = validId(event.response_id) ? event.response_id : null
  const requestId = validId(event.request_id) ? event.request_id : null
  if (!responseId && !requestId) return previous

  const recent = previous?.recent ?? []
  // The response ID wins. Pair request-only completions with later notifications
  // that supply the response ID, including when a retry has a new request ID.
  const match = recent.find(entry => responseId && entry.responseId === responseId) ??
    recent.find(entry => (!responseId || !entry.responseId) && entry.requestIds.includes(requestId))
  if (match) {
    const addRequest = requestId && !match.requestIds.includes(requestId)
    if (!addRequest && (!responseId || match.responseId)) return previous
    const updated = {
      responseId: responseId ?? match.responseId,
      requestIds: addRequest ? remember(match.requestIds, requestId) : match.requestIds,
    }
    return { ...previous, recent: recent.map(entry => entry === match ? updated : entry) }
  }

  const input = event.token_usage?.input_tokens
  const inputTokens = Number.isSafeInteger(input) && input >= 0 ? input : previous?.inputTokens ?? 0
  const count = (previous?.count ?? 0) + 1
  // A user may resume after a review, a question or a failed handoff. Only
  // a counted response in a new turn retires the previous notification.
  const priorTurn = previous?.reviewTurn ?? (previous?.notified && previous.workTurn)
  const newTurn = priorTurn && validId(event.turnId) && event.turnId !== priorTurn
  const active = newTurn ? undefined : previous
  const next = {
    ...active,
    sessionId: event.session_id,
    recent: remember(recent, { responseId, requestIds: requestId ? [requestId] : [] }),
    count,
    inputTokens,
    reached: active?.reached === true || count >= HANDOFF_RESPONSES || inputTokens >= HANDOFF_INPUT_TOKENS,
  }
  if (!next.notified && validId(event.turnId)) next.workTurn = event.turnId
  return next
}

export function claimDesktopHandoff(state, event) {
  if (!state?.reached || state.notified || !isPirtenRoot(event) || state.sessionId !== event.session_id ||
      (state.workTurn && event.turnId && state.workTurn !== event.turnId) ||
      !["PostToolUse", "Stop"].includes(event.hook_event_name)) {
    return { state, notify: false }
  }
  return { state: { ...state, notified: true }, notify: true }
}

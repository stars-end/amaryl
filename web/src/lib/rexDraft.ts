// Rex terminal composer helpers: the durable draft key and the inline error
// copy shown when a send fails or conflicts with the live pane state.
// Drafts live in sessions/sessionStore under the pane's target, matching the
// Agy composer so a slot move or remount never loses what the founder typed.

/** Session-store key for a Rex terminal pane's unsent draft. */
export function rexDraftKey(target: string): string {
  return String(target || '').trim()
}

interface PaneErrorBody {
  detail?: unknown
  message?: unknown
  conflict?: unknown
  stale?: unknown
  current_state?: unknown
  block_id?: unknown
}

/**
 * Turn a failed pane-input response into a clear inline message.
 * A 409 means the pane state moved (conflict/stale): say so explicitly and
 * tell the founder the draft was kept, never silently drop their text.
 */
export function formatPaneSendError(status: number, body: unknown, fallback?: string): string {
  const b = (body && typeof body === 'object' ? body : {}) as PaneErrorBody
  const detail = String(b.detail || b.message || '').trim()
  if (status === 409 || b.conflict === true || b.stale === true) {
    return detail
      ? `Pane state changed before this send landed (conflict: ${detail}). Your draft was kept — review it and send again.`
      : 'Pane state changed before this send landed (conflict). Your draft was kept — review it and send again.'
  }
  if (detail) return `${detail} Your draft was kept.`
  if (fallback) return fallback
  return `Send failed (${status}). Your draft was kept.`
}

export const PANE_NETWORK_ERROR = 'Could not deliver input to the Rex pane. Your draft was kept — check the connection and send again.'

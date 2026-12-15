import type { AgyBackgroundTask, AgySessionSnapshot } from '../types'
import type { AgyWaitingStatus } from '../types'

export type AgySessionStatusKind = 'idle' | 'working' | 'waiting' | 'stalled' | 'error'

export interface AgySessionStatus {
  kind: AgySessionStatusKind
  /** Short, human label for banners and the sidebar dot. */
  label: string
  /** Composer placeholder hint. */
  hint: string
  /** The session will not accept a new prompt without either holding it or interrupting. */
  busy: boolean
  backgroundTasks: AgyBackgroundTask[]
  heldPrompt: string
  /** Show "Send now" (it interrupts the running background task). */
  canSendNow: boolean
  /** Show "Retry" (held prompt has had no agent output for the stall window). */
  canRetry: boolean
}

const IDLE: AgySessionStatus = {
  kind: 'idle',
  label: 'ready',
  hint: 'Send (Enter)',
  busy: false,
  backgroundTasks: [],
  heldPrompt: '',
  canSendNow: false,
  canRetry: false,
}

export const SEND_NOW_WARNING =
  'Send now may interrupt the running background task and cancel it.'

export const RETRY_HINT =
  'No reply from the agent for a while. Retry re-sends a short status check and may interrupt the running background task.'

function statusFromWaiting(waiting: AgyWaitingStatus | undefined): AgySessionStatus | null {
  if (!waiting || !waiting.background_pending) return null
  const tasks = waiting.background_tasks
  const held = waiting.held_prompt?.text ?? ''
  const stalled = Boolean(waiting.stalled)
  const title = tasks.length === 1 ? tasks[0].title : `${tasks.length} background tasks`
  return {
    kind: stalled ? 'stalled' : 'waiting',
    label: stalled ? 'stalled' : 'waiting on background',
    hint: stalled
      ? `Held while the agent is stalled on ${title}. Retry sends a status check and may interrupt the running background task.`
      : `Held until ${title} finishes. Send now may interrupt the running background task.`,
    busy: true,
    backgroundTasks: tasks,
    heldPrompt: held,
    canSendNow: true,
    canRetry: true,
  }
}

/**
 * Resolve what the pane should show for a session. A session whose turn ended while agy
 * still runs a background task is *waiting*, not idle and not working: the composer must
 * offer Send now instead of Steer/Stop, and a prompt goes into the held slot.
 */
export function resolveAgySessionStatus(snap: Pick<AgySessionSnapshot, 'state' | 'error'> & { waiting?: AgyWaitingStatus }): AgySessionStatus {
  const waiting = statusFromWaiting(snap.waiting)
  if (snap.state === 'error') {
    return { ...(waiting ?? IDLE), kind: 'error', label: 'error', busy: false, canSendNow: false, canRetry: false }
  }
  if (waiting) return waiting
  if (snap.state === 'working') {
    return {
      kind: 'working',
      label: 'working',
      hint: 'Queue follow-up (Enter) · steer (⌘↵)',
      busy: true,
      backgroundTasks: [],
      heldPrompt: '',
      canSendNow: false,
      canRetry: false,
    }
  }
  return IDLE
}

/** One-line banner text for the waiting/stalled strip above the composer. */
export function formatAgyWaitingBanner(status: AgySessionStatus): string {
  if (status.kind === 'waiting') {
    const title = status.backgroundTasks.length === 1 ? status.backgroundTasks[0].title : 'background tasks'
    return `Waiting on ${title} · Enter holds your message until it finishes`
  }
  if (status.kind === 'stalled') {
    return 'Stalled · no agent output while waiting · Retry may interrupt the running background task'
  }
  return ''
}

/** Human label used by the sidebar/fleet row for an agy target. */
export function formatAgyTargetState(state: string, backgroundPending: boolean | undefined): string {
  if (backgroundPending) return 'waiting'
  if (state === 'working') return 'working'
  if (state === 'error') return 'error'
  return 'ready'
}

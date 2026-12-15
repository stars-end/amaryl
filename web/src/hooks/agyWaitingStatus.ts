import type { AgyBackgroundTask, AgyHeldPrompt, AgyWaitingStatus } from '../types'

/** Snapshot / meta_update / state_update fields describing background-task wait state. */
export interface AgyWaitingFields {
  active_turns?: number
  background_pending?: boolean
  background_tasks?: AgyBackgroundTask[]
  background_since?: string
  held_prompt?: AgyHeldPrompt | null
  stalled?: boolean
}

export const EMPTY_WAITING_STATUS: AgyWaitingStatus = {
  background_pending: false,
  background_tasks: [],
  background_since: '',
  held_prompt: null,
  stalled: false,
  active_turns: 0,
}

function normalizeTasks(raw: unknown): AgyBackgroundTask[] {
  if (!Array.isArray(raw)) return []
  const out: AgyBackgroundTask[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    out.push({
      id: String(rec.id ?? ''),
      title: String(rec.title ?? 'Background task'),
      kind: String(rec.kind ?? 'other'),
      status: String(rec.status ?? 'in_progress'),
    })
  }
  return out
}

function normalizeHeld(raw: unknown): AgyHeldPrompt | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const text = typeof rec.text === 'string' ? rec.text : ''
  if (!text.trim()) return null
  const held: AgyHeldPrompt = { text }
  if (typeof rec.source === 'string') held.source = rec.source
  if (typeof rec.held_at === 'string') held.held_at = rec.held_at
  if (Array.isArray(rec.images)) {
    held.images = rec.images
      .filter((img): img is { mimeType: string; data: string } => Boolean(img && typeof img === 'object'))
      .map((img) => ({ mimeType: String(img.mimeType ?? ''), data: String(img.data ?? '') }))
  }
  return held
}

/** True when a payload carries any waiting-status field (so `...prev.waiting` spreads stay intact otherwise). */
export function hasWaitingFields(payload: Record<string, unknown>): boolean {
  return (
    'background_pending' in payload ||
    'background_tasks' in payload ||
    'background_since' in payload ||
    'held_prompt' in payload ||
    'stalled' in payload ||
    'active_turns' in payload
  )
}

export function readWaitingStatus(
  payload: Record<string, unknown>,
  prev: AgyWaitingStatus = EMPTY_WAITING_STATUS,
): AgyWaitingStatus {
  const p = payload as AgyWaitingFields
  const tasks = 'background_tasks' in payload ? normalizeTasks(p.background_tasks) : prev.background_tasks
  const pending =
    'background_pending' in payload
      ? Boolean(p.background_pending)
      : 'background_tasks' in payload
        ? tasks.length > 0
        : prev.background_pending
  return {
    background_pending: pending,
    background_tasks: pending ? tasks : [],
    background_since: pending
      ? 'background_since' in payload
        ? String(p.background_since ?? '')
        : prev.background_since
      : '',
    held_prompt: 'held_prompt' in payload ? normalizeHeld(p.held_prompt) : prev.held_prompt,
    stalled: 'stalled' in payload ? Boolean(p.stalled) : pending ? prev.stalled : false,
    active_turns: 'active_turns' in payload ? Number(p.active_turns ?? 0) : prev.active_turns,
  }
}

function tasksEqual(a: AgyBackgroundTask[], b: AgyBackgroundTask[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (x.id !== y.id || x.title !== y.title || x.kind !== y.kind || x.status !== y.status) return false
  }
  return true
}

function heldEqual(a: AgyHeldPrompt | null, b: AgyHeldPrompt | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.text === b.text && a.held_at === b.held_at && a.source === b.source
}

export function waitingEqual(a: AgyWaitingStatus | undefined, b: AgyWaitingStatus | undefined): boolean {
  const x = a ?? EMPTY_WAITING_STATUS
  const y = b ?? EMPTY_WAITING_STATUS
  return (
    x.background_pending === y.background_pending &&
    x.background_since === y.background_since &&
    x.stalled === y.stalled &&
    x.active_turns === y.active_turns &&
    tasksEqual(x.background_tasks, y.background_tasks) &&
    heldEqual(x.held_prompt, y.held_prompt)
  )
}

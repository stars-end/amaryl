/**
 * The 5s undo window for Needs Decision triage actions. Only Defer and Not
 * needed are undoable; answers, approvals and Red Zone commitments never ride
 * this timer. Leaving the page or route cancels the pending action: nothing is
 * written (never half-sent and never duplicated).
 */
export const TRIAGE_UNDO_MS = 5000

export type UndoableTriageKind = 'defer' | 'not_needed'

export function isUndoableTriageKind(kind: string): kind is UndoableTriageKind {
  return kind === 'defer' || kind === 'not_needed'
}

/**
 * Toast copy while the 5s undo window is still open. Pending tense only: the
 * past tense belongs to the toast shown after the write actually runs.
 */
export function describePendingTriage(kind: UndoableTriageKind, key: string): string {
  return kind === 'defer' ? `Deferring ${key} in 5s` : 'Marking Not needed in 5s'
}

export interface UndoTimerHandles {
  setTimeout: (fn: () => void, ms: number) => number
  clearTimeout: (handle: number) => void
}

export interface TriageUndoOptions {
  run: () => void | Promise<void>
  /** Called exactly once when the pending action is undone, replaced or cancelled by leaving. */
  onCancel?: () => void
}

export interface TriageUndoQueue {
  /**
   * Schedule one action to run after the undo window. Any previously pending
   * action is cancelled (never run). Returns an undo function that cancels this
   * action only if it is still the pending one.
   */
  schedule: (kind: UndoableTriageKind, key: string, options: TriageUndoOptions) => () => boolean
  cancel: () => boolean
  cancelAll: () => boolean
  pendingKind: () => UndoableTriageKind | null
  pendingKey: () => string | null
  isPending: () => boolean
}

export function createTriageUndoQueue(
  handles: UndoTimerHandles,
  delayMs: number = TRIAGE_UNDO_MS,
): TriageUndoQueue {
  let pending: {
    kind: UndoableTriageKind
    key: string
    timer: number
    onCancel?: () => void
  } | null = null

  const cancel = (): boolean => {
    if (!pending) return false
    const current = pending
    pending = null
    handles.clearTimeout(current.timer)
    current.onCancel?.()
    return true
  }

  return {
    schedule(kind, key, options) {
      if (!isUndoableTriageKind(kind)) {
        throw new Error(`triage undo only applies to defer and not_needed, got ${String(kind)}`)
      }
      // One toast, one pending action: replacing it cancels the previous write.
      cancel()
      let timer = 0
      timer = handles.setTimeout(() => {
        if (!pending || pending.timer !== timer) return
        pending = null
        // Run synchronously; never leave an unhandled rejection from a timer callback.
        try {
          const result = options.run()
          if (result && typeof (result as Promise<void>).catch === 'function') {
            void (result as Promise<void>).catch(() => {})
          }
        } catch {
          // The caller's run handler surfaces its own error toast.
        }
      }, delayMs)
      pending = { kind, key, timer, onCancel: options.onCancel }
      return () => (pending && pending.timer === timer ? cancel() : false)
    },
    cancel,
    cancelAll: cancel,
    pendingKind: () => pending?.kind ?? null,
    pendingKey: () => pending?.key ?? null,
    isPending: () => pending !== null,
  }
}

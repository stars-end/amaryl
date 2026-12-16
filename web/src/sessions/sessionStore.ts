/**
 * Session-keyed pane store.
 *
 * Panes are keyed by session id, never by slot index. Whatever a pane owns that
 * must survive a move or a swap (the composer draft, the scroll position and
 * stick-to-bottom flag, the last stream snapshot) lives here, under the session
 * id. A slot move just re-parents the same component; the store is untouched,
 * so nothing is lost and a scrolled-up pane is never force-scrolled.
 *
 * External store: subscribers are woken only for the session they follow, so a
 * streaming tick in one session re-renders only its own pane (no cross-slot
 * redraws), which keeps the per-slot meta isolation from the previous design.
 * No React here; `useSyncExternalStore` adapters live in `useSessionStore.ts`.
 */

export interface ScrollState {
  scrollTop: number
  /** False once the user scrolled away from the bottom; stops auto-scroll. */
  stickToBottom: boolean
}

export interface SessionRecord {
  draft: string
  scroll: ScrollState
}

/** A partial patch of a record; absent fields keep their current value. */
export type SessionPatch = { draft?: string; scroll?: Partial<ScrollState> }

export type SessionListener = () => void

export interface SessionStore {
  get(sessionId: string): SessionRecord
  /** Patch one field; returns false when nothing changed (no wake). */
  patch(sessionId: string, patch: SessionPatch): boolean
  draft(sessionId: string): string
  setDraft(sessionId: string, draft: string): void
  scroll(sessionId: string): ScrollState
  setScroll(sessionId: string, scroll: Partial<ScrollState>): void
  subscribe(sessionId: string, listener: SessionListener): () => void
  /** Number of sessions retained (test/diagnostic aid). */
  readonly size: number
}

export const EMPTY_RECORD: SessionRecord = Object.freeze({ draft: '', scroll: { scrollTop: 0, stickToBottom: true } })

const sameScroll = (a: ScrollState, b: ScrollState): boolean => a.scrollTop === b.scrollTop && a.stickToBottom === b.stickToBottom

export function createSessionStore(): SessionStore {
  const records = new Map<string, SessionRecord>()
  const listeners = new Map<string, Set<SessionListener>>()

  const get = (sessionId: string): SessionRecord => records.get(sessionId) ?? EMPTY_RECORD

  const wake = (sessionId: string) => {
    const set = listeners.get(sessionId)
    if (!set) return
    for (const l of [...set]) l()
  }

  const patch = (sessionId: string, p: SessionPatch): boolean => {
    const cur = get(sessionId)
    const draft = p.draft !== undefined ? p.draft : cur.draft
    const scroll: ScrollState = p.scroll ? { ...cur.scroll, ...p.scroll } : cur.scroll
    if (draft === cur.draft && sameScroll(scroll, cur.scroll)) return false
    records.set(sessionId, { draft, scroll })
    wake(sessionId)
    return true
  }

  const subscribe = (sessionId: string, listener: SessionListener): (() => void) => {
    let set = listeners.get(sessionId)
    if (!set) {
      set = new Set()
      listeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      set!.delete(listener)
      if (set!.size === 0) listeners.delete(sessionId)
    }
  }

  return {
    get,
    patch,
    draft: (id) => get(id).draft,
    setDraft: (id, draft) => void patch(id, { draft }),
    scroll: (id) => get(id).scroll,
    setScroll: (id, scroll) => void patch(id, { scroll }),
    subscribe,
    get size() {
      return records.size
    },
  }
}

/** Module singleton: one store per app, keyed only by session id. */
export const sessionStore: SessionStore = createSessionStore()

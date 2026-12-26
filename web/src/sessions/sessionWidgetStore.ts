// What each open chat pane is showing, for the Right Rail's Stage tab.
//
// The Stage shows the focused session's newest published artifact, or the
// widgets of its assistant turns that carry any. A pane's messages live inside
// its own stream (a hook local to AgySessionPane / OpenCodeSessionPane), so the
// pane reports the one thing the rail needs: its widget turns, oldest first.
//
// External store, in the shape of sessions/sessionStore.ts: a streaming tick
// re-renders only the surfaces that follow a session, never the chat panes. A
// report outlives the pane that made it (a layout change remounts the focused
// pane when the manual Artifact pane opens beside it), and App drops it when the
// session leaves the open slots.
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { AgyMessage, OpenCodeMessage } from '../types.ts'
import { sessionWidgetTurns, type SessionWidgetTurn } from '../lib/sessionWidgets.ts'

/** The latest assistant message of one session that carries server-validated widgets. */
export type SessionWidgetMessage = SessionWidgetTurn

type Listener = () => void

const EMPTY_TURNS: readonly SessionWidgetTurn[] = Object.freeze([])

interface SessionWidgetStore {
  /** Report a session's widget turns, oldest first (null/empty: it has none). No wake when unchanged. */
  report(sessionKey: string, turns: readonly SessionWidgetTurn[] | null): void
  /** Drop every session not in `sessionKeys` (its slot closed or switched away). */
  retain(sessionKeys: readonly string[]): void
  /** All widget turns reported for a session, oldest first. */
  getTurns(sessionKey: string): readonly SessionWidgetTurn[]
  /** The latest widget turn for a session, or null. */
  get(sessionKey: string): SessionWidgetMessage | null
  subscribe(sessionKeys: readonly string[], listener: Listener): () => void
  /** Number of sessions retained (test/diagnostic aid). */
  readonly size: number
}

const sameTurn = (a: SessionWidgetTurn, b: SessionWidgetTurn): boolean => {
  if (a === b) return true
  if (a.messageId !== b.messageId || a.text !== b.text || a.widgets.length !== b.widgets.length) return false
  for (let i = 0; i < a.widgets.length; i += 1) {
    if (a.widgets[i] !== b.widgets[i]) return false
  }
  return true
}

const sameTurns = (a: readonly SessionWidgetTurn[], b: readonly SessionWidgetTurn[]): boolean => {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!sameTurn(a[i], b[i])) return false
  }
  return true
}

export function createSessionWidgetStore(): SessionWidgetStore {
  const turnsBySession = new Map<string, readonly SessionWidgetTurn[]>()
  const listeners = new Map<string, Set<Listener>>()

  const wake = (sessionKey: string) => {
    const set = listeners.get(sessionKey)
    if (!set) return
    for (const l of [...set]) l()
  }

  return {
    report(sessionKey, turns) {
      const next = turns && turns.length > 0 ? [...turns] : EMPTY_TURNS
      const current = turnsBySession.get(sessionKey) ?? EMPTY_TURNS
      if (sameTurns(current, next)) return
      if (next.length === 0 && !turnsBySession.has(sessionKey)) return
      turnsBySession.set(sessionKey, next)
      wake(sessionKey)
    },
    retain(sessionKeys) {
      const keep = new Set(sessionKeys)
      for (const key of [...turnsBySession.keys()]) {
        if (keep.has(key)) continue
        const had = (turnsBySession.get(key) ?? EMPTY_TURNS).length > 0
        turnsBySession.delete(key)
        if (had) wake(key)
      }
    },
    getTurns: (sessionKey) => turnsBySession.get(sessionKey) ?? EMPTY_TURNS,
    get: (sessionKey) => {
      const turns = turnsBySession.get(sessionKey) ?? EMPTY_TURNS
      return turns.length > 0 ? turns[turns.length - 1] : null
    },
    subscribe(sessionKeys, listener) {
      const sets = sessionKeys.map((key) => {
        let set = listeners.get(key)
        if (!set) listeners.set(key, (set = new Set()))
        set!.add(listener)
        return set!
      })
      return () => {
        for (const set of sets) set.delete(listener)
      }
    },
    get size() {
      return turnsBySession.size
    },
  }
}

export const sessionWidgetStore: SessionWidgetStore = createSessionWidgetStore()

/** Read all widget turns of one session, oldest first, re-rendering when they change. */
export function useSessionWidgetTurns(sessionKey: string | null): readonly SessionWidgetTurn[] {
  const key = sessionKey || ''
  return useSyncExternalStore(
    (cb) => (key ? sessionWidgetStore.subscribe([key], cb) : () => {}),
    () => (key ? sessionWidgetStore.getTurns(key) : EMPTY_TURNS),
    () => EMPTY_TURNS,
  )
}

/** Read the latest widget turn of one session, re-rendering when it changes. */
export function useSessionWidgetMessage(sessionKey: string | null): SessionWidgetMessage | null {
  const turns = useSessionWidgetTurns(sessionKey)
  return turns.length > 0 ? turns[turns.length - 1] : null
}

/**
 * Which of `sessionKeys` currently have at least one widget turn, in the
 * order given. Returns a joined-string snapshot from the external store so the
 * hook re-renders only when presence changes, not on every streaming tick.
 */
export function useSessionsWithWidgets(sessionKeys: readonly string[]): string[] {
  const joinedKeys = sessionKeys.filter(Boolean).join('\n')
  const keys = useMemo(() => (joinedKeys ? joinedKeys.split('\n') : []), [joinedKeys])
  const joinedPresent = useSyncExternalStore(
    (cb) => (keys.length > 0 ? sessionWidgetStore.subscribe(keys, cb) : () => {}),
    () => keys.filter((key) => sessionWidgetStore.getTurns(key).length > 0).join('\n'),
    () => '',
  )
  return useMemo(() => (joinedPresent ? joinedPresent.split('\n') : []), [joinedPresent])
}

/**
 * A chat pane calls this with its transcript: it reports the session's widget
 * turns to the store while the pane is on screen, and withdraws them when the
 * pane goes off screen (its stream is paused, so what it last saw is no longer
 * current).
 *
 * `messages` is null until the pane has loaded a transcript, and the report is
 * not withdrawn on unmount: opening the manual Artifact pane beside a laptop
 * session remounts the focused pane, and if that remount cleared the report the
 * Stage would empty, un-solo the canvas and remount the pane again — a loop.
 * The entry outlives the pane; App drops it when the session leaves the slots.
 */
export function useReportSessionWidgets(
  sessionKey: string,
  messages: ReadonlyArray<AgyMessage | OpenCodeMessage> | null,
  active: boolean,
): void {
  const turns = useMemo(
    () => (active && messages ? sessionWidgetTurns(messages) : undefined),
    [active, messages],
  )
  useEffect(() => {
    if (!sessionKey) return
    if (!active) {
      sessionWidgetStore.report(sessionKey, null)
      return
    }
    if (turns === undefined) return
    sessionWidgetStore.report(sessionKey, turns)
    // `turns` is the derived value; the report is the side effect.
  }, [sessionKey, active, turns])
}

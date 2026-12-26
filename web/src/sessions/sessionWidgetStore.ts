// What each open chat pane is showing, for the Artifact pane's auto-follow.
//
// The Artifact pane beside the Sessions route shows the focused session's
// newest published artifact, or the widgets of its latest assistant message
// that carries any. A pane's messages live inside its own stream (a hook
// local to AgySessionPane / OpenCodeSessionPane), so the pane reports the one
// thing the side pane needs: the latest widget message, or null.
//
// External store, in the shape of sessions/sessionStore.ts: a streaming tick
// re-renders only the pane that follows a session, never the chat panes, and
// a pane reports nothing while it is off screen (its stream is paused).
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { AgyMessage, OpenCodeMessage } from '../types.ts'
import { latestSessionWidgets } from '../lib/sessionWidgets.ts'

/** The latest assistant message of one session that carries server-validated widgets. */
export type SessionWidgetMessage = NonNullable<ReturnType<typeof latestSessionWidgets>>

type Listener = () => void

interface SessionWidgetStore {
  /** Report a session's latest widget message (null: it has none). No wake when unchanged. */
  report(sessionKey: string, message: SessionWidgetMessage | null): void
  get(sessionKey: string): SessionWidgetMessage | null
  subscribe(sessionKeys: readonly string[], listener: Listener): () => void
  /** Number of sessions retained (test/diagnostic aid). */
  readonly size: number
}

const sameMessage = (a: SessionWidgetMessage | null, b: SessionWidgetMessage | null): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  if (a.messageId !== b.messageId || a.text !== b.text || a.widgets.length !== b.widgets.length) return false
  for (let i = 0; i < a.widgets.length; i += 1) {
    if (a.widgets[i] !== b.widgets[i]) return false
  }
  return true
}

export function createSessionWidgetStore(): SessionWidgetStore {
  const latest = new Map<string, SessionWidgetMessage | null>()
  const listeners = new Map<string, Set<Listener>>()

  const wake = (sessionKey: string) => {
    const set = listeners.get(sessionKey)
    if (!set) return
    for (const l of [...set]) l()
  }

  return {
    report(sessionKey, message) {
      if (sameMessage(latest.get(sessionKey) ?? null, message)) return
      latest.set(sessionKey, message)
      wake(sessionKey)
    },
    get: (sessionKey) => latest.get(sessionKey) ?? null,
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
      return latest.size
    },
  }
}

export const sessionWidgetStore: SessionWidgetStore = createSessionWidgetStore()

/** Read the latest widget message of one session, re-rendering when it changes. */
export function useSessionWidgetMessage(sessionKey: string | null): SessionWidgetMessage | null {
  const keys = sessionKey ? [sessionKey] : []
  return useSyncExternalStore(
    (cb) => sessionWidgetStore.subscribe(keys, cb),
    () => (sessionKey ? sessionWidgetStore.get(sessionKey) : null),
    () => null,
  )
}

/**
 * A chat pane calls this with its transcript: it reports the session's latest
 * widget message to the store while the pane is on screen, and withdraws it
 * when the pane goes off screen or unmounts (an off-screen pane's stream is
 * paused, so what it last saw is no longer the latest).
 */
export function useReportSessionWidgets(
  sessionKey: string,
  messages: ReadonlyArray<AgyMessage | OpenCodeMessage> | null,
  active: boolean,
): void {
  const latest = useMemo(
    () => (active && messages ? latestSessionWidgets(messages) : null),
    [active, messages],
  )
  useEffect(() => {
    sessionWidgetStore.report(sessionKey, latest)
    return () => sessionWidgetStore.report(sessionKey, null)
    // `latest` is the derived value; the report is the side effect.
  }, [sessionKey, latest])
}
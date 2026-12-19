/**
 * Session tails for the inbox's Discussions & Artifacts rows: the pure part
 * (which sessions, when to re-read, how a payload becomes a bundle). The React
 * hook that performs the reads is useInboxTails.ts.
 *
 * A session's latest widget is only known from its messages, which otherwise
 * live inside an open pane's stream. The inbox reads a short tail for each
 * repo's lead sessions (agy + OpenCode) so it can list the newest widget of
 * each one. Requests are bounded: at most `MAX_SESSIONS` sessions, one small
 * page each. A session is re-read when something about it changed (its
 * `updated_at`, session id or last turn) and otherwise once per `POLL_MS`
 * while the tab is visible, the same rhythm as the scopes poll.
 */
import type { AgyMessage, OpenCodeMessage, ReviewTarget } from '../types'
import type { InboxSessionBundle } from '../inbox/inboxUnifiedModel'

/** How many sessions the inbox reads a tail for; the rest simply have no artifact row. */
export const MAX_SESSIONS = 12
/** Messages requested per session: a widget is "latest" within the recent tail only. */
export const TAIL_LIMIT = 30
/** How often an unchanged session's tail is re-read, matching the 30s scopes poll. */
export const POLL_MS = 30_000

export interface TailSource {
  targetName: string
  sessionId: string
  harness: 'agy' | 'opencode'
  repo: string
  label: string
  sessionUrl?: string | null
  /** Changes whenever the session got new output; drives the refetch. */
  stamp: string
}

/**
 * The endpoint a target's messages are readable through, if any. This is
 * narrower than `isAgy`, which names any agy peer: a peer can be an agy
 * session by app yet have no ACP session to read (a `rex-send-idle` target,
 * as in the demo roster), and asking for its snapshot is a 404. Only a
 * target whose messages the agy or OpenCode endpoints serve has a tail.
 */
export function tailHarness(target: ReviewTarget): 'agy' | 'opencode' | null {
  const app = String(target.app || '').toLowerCase()
  const mode = String(target.delivery_mode || '').toLowerCase()
  // A harness with its own delivery mode is never an OpenCode session, whatever its app
  // (the server's lead-target rule puts these first for the same reason).
  if (mode === 'agy-acp') return 'agy'
  if (mode === 'cf-harness' || app === 'cf-harness') return null
  const isOc = app === 'opencode' || mode === 'opencode-http' || mode === 'opencode-pool' || Boolean(target.session_url)
  return isOc && target.session_id ? 'opencode' : null
}

/**
 * Which sessions to read, and what identifies them. Lead sessions only (never
 * workers), in target order, deduplicated by target, capped at MAX_SESSIONS.
 * A target with no readable session (a cf-harness target, an agy peer with no
 * ACP session, an OpenCode target without a session id) is skipped.
 */
export function tailSources(targets: ReviewTarget[]): TailSource[] {
  const out: TailSource[] = []
  const seen = new Set<string>()
  for (const target of targets) {
    if (seen.has(target.target_name)) continue
    seen.add(target.target_name)
    const harness = tailHarness(target)
    if (!harness) continue
    // agy sessions are addressed by target name; OpenCode ones by session id.
    const sessionId = harness === 'agy' ? target.target_name : (target.session_id as string)
    const base = target.window_label || target.target_name.replace(/:(oc|agy)$/, '')
    out.push({
      targetName: target.target_name,
      sessionId,
      harness,
      repo: base,
      label: target.session_title || base,
      sessionUrl: target.session_url || null,
      stamp: `${target.session_id || ''}|${target.updated_at || ''}|${target.last_turn_id || ''}`,
    })
    if (out.length >= MAX_SESSIONS) break
  }
  return out
}

/** The sessions to (re)read: every one on a poll, otherwise only the new and changed ones. */
export function sourcesToRead(prev: ReadonlyMap<string, string>, next: TailSource[], force: boolean): TailSource[] {
  if (force) return next
  return next.filter((src) => prev.get(src.targetName) !== src.stamp)
}

/**
 * Forget the stamps of sessions that are no longer on screen. Their bundles are gone
 * with them, so if one comes back it is read again rather than left without a bundle
 * until the next poll. Mutates and returns `prev`.
 */
export function forgetDeparted(prev: Map<string, string>, next: readonly TailSource[]): Map<string, string> {
  const onScreen = new Set(next.map((s) => s.targetName))
  for (const name of prev.keys()) if (!onScreen.has(name)) prev.delete(name)
  return prev
}

/**
 * The bundles worth keeping for the sessions now on screen, in their order. A session
 * that is gone takes its bundle with it, and a bundle that is already in place is kept
 * by reference so React has nothing new to render.
 */
export function reconcileBundles(prev: InboxSessionBundle[], sources: readonly TailSource[]): InboxSessionBundle[] {
  const byTarget = new Map(prev.map((b) => [b.targetName, b] as const))
  const next = sources.map((s) => byTarget.get(s.targetName)).filter((b): b is InboxSessionBundle => Boolean(b))
  return next.length === prev.length && next.every((b, i) => b === prev[i]) ? prev : next
}

/**
 * One session's bundle from its tail payload: the messages plus what identifies
 * the session. agy returns a snapshot, OpenCode a message page; both carry
 * `widgets[]` on assistant messages.
 */
export function bundleFromTail(
  source: TailSource,
  payload: { messages?: Array<AgyMessage | OpenCodeMessage>; updated_at?: string },
): InboxSessionBundle {
  return {
    targetName: source.targetName,
    sessionId: source.sessionId,
    harness: source.harness,
    repo: source.repo,
    label: source.label,
    sessionUrl: source.sessionUrl,
    updatedAt: payload.updated_at,
    messages: Array.isArray(payload.messages) ? payload.messages : [],
  }
}

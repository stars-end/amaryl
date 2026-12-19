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
import { isAgy, isCfHarness } from '../sessions/labels.ts'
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
 * Which sessions to read, and what identifies them. Lead sessions only (never
 * workers), in target order, deduplicated by target, capped at MAX_SESSIONS.
 * A harness whose messages are not read through the agy or OpenCode endpoints
 * (a cf-harness target) has no tail to read and is skipped.
 */
export function tailSources(targets: ReviewTarget[]): TailSource[] {
  const out: TailSource[] = []
  const seen = new Set<string>()
  for (const target of targets) {
    if (seen.has(target.target_name)) continue
    seen.add(target.target_name)
    if (isCfHarness(target)) continue
    const agy = isAgy(target)
    // agy sessions are addressed by target name; OpenCode ones by session id.
    const sessionId = agy ? target.target_name : target.session_id || ''
    if (!sessionId) continue
    const base = target.window_label || target.target_name.replace(/:(oc|agy)$/, '')
    out.push({
      targetName: target.target_name,
      sessionId,
      harness: agy ? 'agy' : 'opencode',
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

// Zero-LLM "While you were away" digest.
//
// The browser keeps a tiny snapshot of what it was showing before the tab went
// away (open asks, finished work keys, working sessions, active alerts). When
// the founder returns after at least five minutes, this pure helper compares
// that snapshot with the live one and returns a short deterministic delta.
// Nothing here calls a model or touches the network.
import type { SoftAlert } from '../types'

/** Minimum absence before a catch-up banner is shown. */
export const AWAY_MIN_MS = 5 * 60 * 1000
/** How long the banner stays before expiring on its own. */
export const AWAY_BANNER_TTL_MS = 60 * 1000

export interface AwaySnapshot {
  /** Open asks that need the founder (Needs Decision ids). */
  needsYou?: readonly string[]
  /** Stable keys for finished work/session turns observed so far. */
  finished?: readonly string[]
  /** Session target names currently working at snapshot time. */
  working?: readonly string[]
  /** Active soft alerts; a degraded-source warning is surfaced when present. */
  alerts?: readonly SoftAlert[] | null
}

export interface NormalizedAwaySnapshot {
  needsYou: string[]
  finished: string[]
  working: string[]
  alerts: SoftAlert[]
}

/** The live app data both the sidebar and the shell hold when they build a snapshot. */
export interface AwaySnapshotSources {
  gates?: readonly { id: string }[] | null
  targets?: readonly { target_name: string; updated_at?: string | null; state?: string | null }[] | null
  closed?: readonly { id: string; closed_at?: string | null }[] | null
  alerts?: readonly SoftAlert[] | null
}

/**
 * Build the live away snapshot from the app's in-memory data. The expanded desktop sidebar
 * and the app shell (phone and collapsed desktop) share this so both compare the same asks,
 * finished work keys, working sessions and alerts.
 */
export function buildAwaySnapshot({ gates, targets, closed, alerts }: AwaySnapshotSources): AwaySnapshot {
  const all = targets ?? []
  return {
    needsYou: (gates ?? []).map((gate) => gate.id),
    finished: [
      ...all
        .filter((target) => target.updated_at && target.state !== 'working')
        .map((target) => `${target.target_name}:${target.updated_at}`),
      ...(closed ?? []).map((item) => `closed:${item.id}:${item.closed_at ?? ''}`),
    ],
    working: all.filter((target) => target.state === 'working').map((target) => target.target_name),
    alerts: alerts ?? null,
  }
}

export interface AwayDigest {
  awayMs: number
  /** False when the absence was shorter than AWAY_MIN_MS. */
  eligible: boolean
  /** True when at least one finished item or new ask appeared. */
  changed: boolean
  /** True only when the banner should be shown (eligible and changed). */
  show: boolean
  finished: number
  needsYou: number
  finishedIds: string[]
  newNeedsYouIds: string[]
  /** Labels for active alerts that warn about a degraded source. */
  degradedSources: string[]
  /** Banner copy; empty when show is false. */
  text: string
}

function uniqueStrings(values: readonly string[] | undefined | null): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values || []) {
    const value = String(raw ?? '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

export function captureAwaySnapshot(snapshot: AwaySnapshot | null | undefined): NormalizedAwaySnapshot {
  const alerts = Array.isArray(snapshot?.alerts)
    ? snapshot!.alerts!.filter((a): a is SoftAlert => Boolean(a && typeof a === 'object'))
    : []
  return {
    needsYou: uniqueStrings(snapshot?.needsYou),
    finished: uniqueStrings(snapshot?.finished),
    working: uniqueStrings(snapshot?.working),
    alerts,
  }
}

function activeAlert(alert: SoftAlert): boolean {
  return Boolean(alert) && (alert.status === 'active' || alert.status === undefined || alert.status === null)
}

/** True when an active alert describes a degraded/unavailable/partial data source. */
export function isDegradedSourceAlert(alert: SoftAlert | null | undefined): boolean {
  if (!alert || !activeAlert(alert)) return false
  const haystack = `${alert.key || ''} ${alert.source || ''} ${alert.summary || ''}`.toLowerCase()
  return /degraded|unavailable|partial|source[-_ ]?(?:down|stale|missing|degraded)|stale[-_ ]?source/.test(haystack)
}

export function degradedSourceAlerts(alerts: readonly SoftAlert[] | null | undefined): SoftAlert[] {
  if (!Array.isArray(alerts)) return []
  return alerts.filter((alert) => isDegradedSourceAlert(alert))
}

export function degradedSourceWarnings(alerts: readonly SoftAlert[] | null | undefined): string[] {
  return degradedSourceAlerts(alerts).map((alert) => {
    const source = String(alert.source || alert.repo || 'Alert').trim() || 'Alert'
    const summary = String(alert.summary || '').trim()
    return summary ? `${source}: ${summary}` : source
  })
}

function finishedMessage(finished: number, needsYou: number): string {
  const parts: string[] = []
  if (finished > 0) parts.push(`${finished} finished`)
  if (needsYou > 0) parts.push(`${needsYou} need you`)
  return parts.length > 0 ? `While you were away: ${parts.join(', ')}` : ''
}

/**
 * Compare the snapshot taken when the tab went away with the live one.
 * Short absences and unchanged states never produce banner text.
 */
export function computeAwayDigest(
  before: AwaySnapshot | null | undefined,
  after: AwaySnapshot | null | undefined,
  awayMs: number,
): AwayDigest {
  const a = captureAwaySnapshot(before)
  const b = captureAwaySnapshot(after)
  const beforeNeeds = new Set(a.needsYou)
  const beforeFinished = new Set(a.finished)
  const afterWorking = new Set(b.working)

  const newNeedsYouIds = b.needsYou.filter((id) => !beforeNeeds.has(id))
  const finishedIds = b.finished.filter((key) => !beforeFinished.has(key))
  const stoppedWorking = a.working.filter((target) => {
    if (afterWorking.has(target)) return false
    return !finishedIds.some((key) => key === target || key.startsWith(`${target}:`))
  })

  const finished = finishedIds.length + stoppedWorking.length
  const needsYou = newNeedsYouIds.length
  const eligible = Number.isFinite(awayMs) && awayMs >= AWAY_MIN_MS
  const changed = finished > 0 || needsYou > 0
  const show = eligible && changed
  const degradedSources = degradedSourceWarnings(b.alerts)

  return {
    awayMs,
    eligible,
    changed,
    show,
    finished,
    needsYou,
    finishedIds,
    newNeedsYouIds,
    degradedSources,
    text: show ? finishedMessage(finished, needsYou) : '',
  }
}

/** Convenience wrapper used by the banner component. */
export function awayDigestForReturn(
  before: AwaySnapshot | null | undefined,
  after: AwaySnapshot | null | undefined,
  hiddenAtMs: number,
  visibleAtMs: number,
): AwayDigest {
  return computeAwayDigest(before, after, Math.max(0, visibleAtMs - hiddenAtMs))
}

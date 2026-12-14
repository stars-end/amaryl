import type { QueueItem, SoftAlert } from '../types'

export function formatAlertSource(alert: Pick<SoftAlert, 'repo' | 'source'>): string {
  const parts = [alert.repo?.trim(), alert.source?.trim()].filter(Boolean)
  return parts.join(' · ') || 'Alert'
}

export function formatAlertRelativeAge(iso?: string | null, nowMs: number = Date.now()): string {
  if (!iso) return ''
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return ''
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (sec < 60) return 'now'
  const mins = Math.floor(sec / 60)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 48) return `${hrs}h`
  return `${Math.floor(hrs / 24)}d`
}

export function visibleSoftAlerts(
  alerts: SoftAlert[] | undefined | null,
  optimisticResolved: Set<string>,
): SoftAlert[] {
  if (!Array.isArray(alerts) || alerts.length === 0) return []
  return alerts.filter((a) => a && a.status === 'active' && !optimisticResolved.has(a.key))
}

export function applyOptimisticResolve(prev: Set<string>, key: string): Set<string> {
  const next = new Set(prev)
  next.add(key)
  return next
}

export function rollbackOptimisticResolve(prev: Set<string>, key: string): Set<string> {
  if (!prev.has(key)) return prev
  const next = new Set(prev)
  next.delete(key)
  return next
}

export function reconcileOptimisticResolved(
  prev: Set<string>,
  serverAlerts: SoftAlert[] | undefined | null,
  inFlightKeys: Set<string>,
): Set<string> {
  if (prev.size === 0) return prev
  const activeKeys = new Set((serverAlerts ?? []).map((a) => a.key))
  let changed = false
  const next = new Set<string>()
  for (const key of prev) {
    if (inFlightKeys.has(key) || activeKeys.has(key)) {
      next.add(key)
    } else {
      changed = true
    }
  }
  return changed ? next : prev
}

export function classifyAttentionTiers(
  needs: Pick<QueueItem, 'id' | 'red_zone'>[],
  alerts: SoftAlert[],
): {
  needsCount: number
  redZoneCount: number
  alertsCount: number
  hasNeeds: boolean
  hasAlerts: boolean
} {
  const needsCount = needs.length
  const redZoneCount = needs.filter((n) => Boolean(n.red_zone)).length
  const alertsCount = alerts.length
  return {
    needsCount,
    redZoneCount,
    alertsCount,
    hasNeeds: needsCount > 0,
    hasAlerts: alertsCount > 0,
  }
}

export function buildAlertInspectTarget(
  alert: Pick<SoftAlert, 'bead' | 'key'>,
): { kind: 'bead'; issueId: string } | { kind: 'feed'; key: string } {
  const bead = (alert.bead || '').trim()
  if (bead) return { kind: 'bead', issueId: bead }
  return { kind: 'feed', key: alert.key }
}

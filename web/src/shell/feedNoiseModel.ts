import type { SoftAlert, UsageProvider, UsageResponse } from '../types'

/**
 * Ops/telemetry notices (severity `info`, or ops-prefixed warn notices such as
 * `ops/unused-quota:*`) never halt work. They stay out of BLOCKERS & ALERTS and
 * out of the top Feed unread badge; only warn/error items that need the founder do.
 */
export function isOpsNotice(alert: Pick<SoftAlert, 'key' | 'source' | 'severity'>): boolean {
  const severity = (alert.severity || '').trim().toLowerCase()
  if (severity === 'error' || severity === 'critical') return false
  if (severity === 'info') return true
  return /^ops(?![a-z])/i.test(`${alert.key || ''}`) || /^ops(?![a-z])/i.test(`${alert.source || ''}`)
}

export function splitFeedAlerts(
  alerts: SoftAlert[],
): { blockers: SoftAlert[]; opsNotices: SoftAlert[] } {
  const blockers: SoftAlert[] = []
  const opsNotices: SoftAlert[] = []
  for (const al of alerts) {
    if (isOpsNotice(al)) opsNotices.push(al)
    else blockers.push(al)
  }
  return { blockers, opsNotices }
}

export interface QuotaAlert {
  label: string
  leftPct: number
}

export const FEED_QUOTA_LOW_PCT = 10

/**
 * Low-quota banners for the Feed. Only an ACTIVE routing lane (a primary provider,
 * or an overflow provider once the primary lanes themselves are degraded) earns a
 * banner. Idle/unused providers with healthy primary routing stay in Fleet → Usage.
 */
export function buildFeedQuotaAlerts(
  usage: Pick<UsageResponse, 'gateway' | 'agy'> | null | undefined,
  lowPct: number = FEED_QUOTA_LOW_PCT,
  limit: number = 3,
): QuotaAlert[] {
  if (!usage) return []
  const lanes: UsageProvider[] = [
    ...(usage.gateway?.providers ?? []),
    ...(usage.agy?.groups ?? []),
  ]
  const lowWindows = (p: UsageProvider) => p.windows.filter((w) => w.left_pct <= lowPct)
  const hasPrimary = lanes.some((p) => p.primary)
  const primaryDegraded = !lanes.some((p) => p.primary && lowWindows(p).length === 0)

  const out: QuotaAlert[] = []
  for (const p of lanes) {
    const lows = lowWindows(p)
    if (lows.length === 0) continue
    const isActiveLane = p.primary || !hasPrimary || primaryDegraded
    if (!isActiveLane) continue
    for (const w of lows) out.push({ label: `${p.label} ${w.label}`, leftPct: w.left_pct })
  }
  return out.slice(0, limit)
}

import type {
  FleetActivityResponse,
  FleetPoolHost,
  FleetTimelineCategory,
  FleetTimelineItem,
} from '../types'
import { formatPT, formatPTTooltip } from '../utils/time.ts'

export type FleetScope = 'all' | FleetTimelineCategory

export type FleetTone = 'live' | 'attn' | 'risk' | 'muted'

export function poolHostTone(host: Pick<FleetPoolHost, 'state' | 'healthy'>): FleetTone {
  const st = (host.state || '').toUpperCase()
  if (st === 'ACTIVE') return host.healthy ? 'live' : 'attn'
  if (st === 'DRAINING') return 'attn'
  if (st === 'ERROR' || st === 'FAILED') return 'risk'
  return 'muted'
}

export function formatCuBalance(balance: number | null | undefined, floor?: number | null): string {
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return ''
  const balText = `${balance.toFixed(1)} CU`
  if (typeof floor === 'number' && Number.isFinite(floor) && floor > 0) {
    return `${balText} (floor ${Math.round(floor)})`
  }
  return balText
}

export function summarizePool(pool: FleetActivityResponse['worker_pool'] | null | undefined): string {
  if (!pool) return 'Pool offline'
  if (!pool.configured && !pool.available) return 'No remote pool'
  const parts: string[] = []
  const activeTotal = (pool.active_count || 0) + (pool.draining_count || 0)
  const cap = pool.max_vms > 0 ? `${activeTotal}/${pool.max_vms}` : String(pool.active_count || 0)
  parts.push(`${cap} active VMs`)
  if (pool.draining_count > 0) parts.push(`${pool.draining_count} draining`)
  if (pool.total_active_workers > 0) parts.push(`${pool.total_active_workers} workers`)
  const cu = formatCuBalance(pool.cu_balance)
  if (cu) parts.push(cu)
  return parts.join(' · ')
}

export interface HostTimestampRow {
  label: string
  text: string
  tooltip: string
}

export function hostTimestamps(host: FleetPoolHost, now?: Date): HostTimestampRow[] {
  const rows: HostTimestampRow[] = []
  if (host.born_at) {
    const t = formatPT(host.born_at, { now })
    if (t) rows.push({ label: 'Born', text: t, tooltip: formatPTTooltip(host.born_at) })
  }
  if (host.drain_at) {
    const t = formatPT(host.drain_at, { now })
    if (t) rows.push({ label: 'Drain', text: t, tooltip: formatPTTooltip(host.drain_at) })
  }
  if (host.stopped_at && host.state === 'STOPPED') {
    const t = formatPT(host.stopped_at, { now })
    if (t) rows.push({ label: 'Stopped', text: t, tooltip: formatPTTooltip(host.stopped_at) })
  }
  return rows
}

export function filterFleetTimeline(
  items: FleetTimelineItem[],
  scope: FleetScope,
  query: string,
): FleetTimelineItem[] {
  const q = query.trim().toLowerCase()
  return items.filter((item) => {
    if (scope !== 'all' && item.category !== scope) return false
    if (!q) return true
    const haystack = `${item.title} ${item.detail} ${item.actor} ${item.bead_id} ${item.target} ${item.kind}`
    return haystack.toLowerCase().includes(q)
  })
}

export function countTimelineByCategory(items: FleetTimelineItem[]): Record<FleetScope, number> {
  const counts: Record<FleetScope, number> = {
    all: items.length,
    worker_pool: 0,
    acp: 0,
    delivery: 0,
    automation: 0,
  }
  for (const item of items) {
    if (item.category === 'worker_pool') counts.worker_pool += 1
    else if (item.category === 'acp') counts.acp += 1
    else if (item.category === 'delivery') counts.delivery += 1
    else if (item.category === 'automation') counts.automation += 1
  }
  return counts
}

export function timelineCategoryLabel(cat: string): string {
  switch (cat) {
    case 'worker_pool':
      return 'Pool'
    case 'acp':
      return 'ACP'
    case 'delivery':
      return 'Delivery'
    case 'automation':
      return 'Auto'
    default:
      return cat
  }
}

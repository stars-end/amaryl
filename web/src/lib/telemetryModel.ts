/** Pure telemetry types, enums, and helpers shared by the client and tests. No DOM, no network. */

export const TELEMETRY_ROUTES = ['home', 'needs', 'issues', 'fleet', 'session'] as const
export const TELEMETRY_SUBTABS = [
  'overview',
  'activity',
  'usage',
  'evals',
  'speed',
  'active',
  'focus',
  'triage',
  'all',
  'ask',
  'single',
  'split',
] as const
export const TELEMETRY_SOURCES = ['initial', 'hash', 'nav', 'keyboard', 'palette', 'button', 'back'] as const
export const TELEMETRY_SLOTS = ['left', 'right', 'single', 'slot3', 'slot4'] as const
export const TELEMETRY_TARGET_KINDS = ['agy', 'opencode_lead', 'worker'] as const
export const TELEMETRY_ACTION_NAMES = [
  'answer',
  'deliver',
  'intent',
  'park',
  'defer',
  'dismiss',
  'bead_action',
  'resolve_alert',
  'review',
  'nudge',
  'pair_launch',
  'restart_opencode',
  'open_session',
  'toggle_feed',
  'toggle_pin',
  'sync',
  'refresh',
  'search',
  'help',
  'palette',
  'discuss_agy',
  'settle_agy',
  'snooze_agy',
  'mute_lead',
  'dismiss_feed',
] as const
export const TELEMETRY_PHASES = ['start', 'ok', 'error'] as const
export const TELEMETRY_LAYOUT_MODES = ['phone', 'compact', 'wide', 'ultra'] as const

export type TelemetryRoute = (typeof TELEMETRY_ROUTES)[number]
export type TelemetrySubtab = (typeof TELEMETRY_SUBTABS)[number]
export type TelemetrySource = (typeof TELEMETRY_SOURCES)[number]
export type TelemetryPaneSlot = (typeof TELEMETRY_SLOTS)[number]
export type TelemetryTargetKind = (typeof TELEMETRY_TARGET_KINDS)[number]
export type TelemetryActionName = (typeof TELEMETRY_ACTION_NAMES)[number]
export type TelemetryPhase = (typeof TELEMETRY_PHASES)[number]
export type TelemetryLayoutMode = (typeof TELEMETRY_LAYOUT_MODES)[number]

export type TelemetryEvent =
  | { type: 'view_enter'; route: TelemetryRoute; subtab: TelemetrySubtab; active_ms: number; source: TelemetrySource }
  | { type: 'view_exit'; route: TelemetryRoute; subtab: TelemetrySubtab; active_ms: number; source: TelemetrySource }
  | { type: 'pane_focus'; slot: TelemetryPaneSlot; target_kind: TelemetryTargetKind; active_ms: number }
  | { type: 'badge_seen'; route: TelemetryRoute; subtab: TelemetrySubtab; count: number; ms_visible: number }
  | { type: 'action'; name: TelemetryActionName; phase: TelemetryPhase; latency_ms: number }
  | { type: 'layout'; mode: TelemetryLayoutMode; feed_docked: boolean; tiles: number }

export interface TelemetryOverdueRoute {
  id: string
  route: TelemetryRoute
  subtab: TelemetrySubtab
  label: string
  reason: 'overdue' | 'stale_unread'
  last_visit: string | null
  days_since_visit: number | null
  signal_count: number
  threshold_days: number
}

export interface TelemetryStatus {
  enabled: boolean
  retention_days: number
  route_policy: { id: string; route: TelemetryRoute; subtab: TelemetrySubtab; label: string; threshold_days: number }[]
  overdue: TelemetryOverdueRoute[]
  demo?: boolean
}

/** At most this many overdue nudges are shown in the Sidebar and on Home. */
export const MAX_OVERDUE_NUDGES = 3

/** Ordered, de-duplicated list of overdue nudges, capped at `MAX_OVERDUE_NUDGES`. */
export function pickOverdueNudges(overdue: TelemetryOverdueRoute[] | null | undefined): TelemetryOverdueRoute[] {
  const seen = new Set<string>()
  const out: TelemetryOverdueRoute[] = []
  for (const item of overdue ?? []) {
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
    if (out.length >= MAX_OVERDUE_NUDGES) break
  }
  return out
}

/** Hash the current browser location into the fixed (route, subtab) enum pair. */
export function telemetryRouteFromHash(hash: string): { route: TelemetryRoute; subtab: TelemetrySubtab } {
  const [rawPath, rawQuery = ''] = hash.replace(/^#\/?/, '').split('?', 2)
  const parts = rawPath.split('/').filter(Boolean)
  const tab = new URLSearchParams(rawQuery).get('tab')
  switch (parts[0]) {
    case 'needs':
    case 'needs-you':
      return { route: 'needs', subtab: parts[1] ? 'ask' : 'overview' }
    case 'issues':
    case 'work':
    case 'triage':
    case 'all':
      return { route: 'issues', subtab: 'triage' }
    case 'fleet':
      return { route: 'fleet', subtab: tab === 'usage' ? 'usage' : tab === 'evals' ? 'evals' : tab === 'speed' ? 'speed' : 'activity' }
    case 's':
      return { route: 'session', subtab: parts.length > 2 ? 'split' : 'single' }
    default:
      return { route: 'home', subtab: 'overview' }
  }
}

/**
 * Layout bucket. `wide` / `ultra` are the App shell's own media flags (WIDE_QUERY /
 * ULTRA_QUERY from feedDock.ts, the breakpoints that dock the Feed), passed in rather
 * than re-derived so the event reports the layout the shell actually rendered.
 */
export function telemetryLayoutMode(width: number, wide: boolean, ultra: boolean): TelemetryLayoutMode {
  if (ultra) return 'ultra'
  if (wide) return 'wide'
  if (width <= 767) return 'phone'
  return 'compact'
}

export function describeOverdue(item: TelemetryOverdueRoute): string {
  if (item.reason === 'overdue') return `${item.signal_count} waiting`
  const days = item.days_since_visit ?? 0
  return days === 0 ? 'Not checked today' : `${days}d since last check`
}

export function overdueHash(item: TelemetryOverdueRoute): string {
  switch (item.route) {
    case 'needs':
      return '#/needs'
    case 'issues':
      return '#/issues?filter=triage'
    case 'fleet':
      return item.subtab === 'evals' ? '#/fleet?tab=evals' : item.subtab === 'speed' ? '#/fleet?tab=speed' : item.subtab === 'usage' ? '#/fleet?tab=usage' : '#/fleet'
    case 'session':
      return '#/s'
    default:
      return '#/'
  }
}

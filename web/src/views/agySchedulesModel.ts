/**
 * Display model for durable ACP session schedules in the agy session pane.
 *
 * Only active schedules are listed. Cadence is rendered in plain words for
 * `every` schedules (or the raw expression for `cron`), next run is relative
 * to now, runs left appears only when `max_runs` is set, and the last firing
 * status is shown (or "never run").
 */
import type { AgySchedule } from '../types.ts'

export interface AgyScheduleRow {
  id: number
  name: string
  cadence: string
  nextRun: string
  runsLeft: string
  lastStatus: string
}

const DURATION_TOKEN_RE =
  /(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)/gi

function parseDurationSeconds(raw: string): number | null {
  const text = raw.trim().toLowerCase()
  if (!text) return null
  let pos = 0
  let total = 0
  let matched = false
  DURATION_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(DURATION_TOKEN_RE)) {
    const start = match.index ?? 0
    if (text.slice(pos, start).trim()) return null
    const value = Number(match[1])
    const unit = match[2].toLowerCase()
    const multiplier = unit.startsWith('s')
      ? 1
      : unit.startsWith('m')
        ? 60
        : unit.startsWith('h')
          ? 3600
          : unit.startsWith('d')
            ? 86400
            : unit.startsWith('w')
              ? 604800
              : 0
    if (!multiplier || !Number.isFinite(value)) return null
    total += value * multiplier
    pos = start + match[0].length
    matched = true
  }
  if (!matched || text.slice(pos).trim()) return null
  return total > 0 ? total : null
}

function formatDurationWords(totalSeconds: number): string {
  const units: Array<[number, string, string]> = [
    [604800, 'week', 'weeks'],
    [86400, 'day', 'days'],
    [3600, 'hour', 'hours'],
    [60, 'min', 'min'],
    [1, 'sec', 'sec'],
  ]
  let remaining = Math.max(0, Math.round(totalSeconds))
  const parts: string[] = []
  for (const [seconds, singular, plural] of units) {
    if (remaining < seconds) continue
    const count = Math.floor(remaining / seconds)
    remaining -= count * seconds
    parts.push(`${count} ${count === 1 ? singular : plural}`)
  }
  return parts.join(' ') || `${totalSeconds} sec`
}

export function formatScheduleCadence(schedule: AgySchedule, now: Date = new Date()): string {
  const kind = String(schedule.kind || '').trim().toLowerCase()
  const spec = String(schedule.spec || '').trim()
  if (kind === 'cron') return spec
  if (kind === 'every') {
    const seconds = parseDurationSeconds(spec)
    return seconds === null ? `every ${spec}` : `every ${formatDurationWords(seconds)}`
  }
  if (kind === 'once') {
    const low = spec.toLowerCase()
    if (low.startsWith('in ')) {
      const seconds = parseDurationSeconds(spec.slice(3).trim())
      return seconds === null ? `once ${spec}` : `once in ${formatDurationWords(seconds)}`
    }
    if (low.startsWith('at ')) return `once at ${formatOnceAt(spec.slice(3).trim(), now)}`
    return spec ? `once ${spec}` : 'once'
  }
  return spec || kind
}

/**
 * When a `once` schedule fires, for a spec of `at <ISO time>` (how a rescued native
 * one-shot is stored). Shown in the viewer's local time: just the time on the current day,
 * the weekday and date otherwise. A time that cannot be read is shown as written.
 */
function formatOnceAt(raw: string, now: Date): string {
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return raw
  const at = new Date(ms)
  const sameDay =
    at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate()
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (sameDay) return time
  const day = at.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
  return `${day} ${time}`
}

export function formatScheduleNextRun(
  nextRunAt: number | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (nextRunAt === null || nextRunAt === undefined) return '—'
  const ts = Number(nextRunAt)
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const diffSeconds = Math.round((ts * 1000 - nowMs) / 1000)
  if (diffSeconds <= 0) return 'due now'
  if (diffSeconds < 60) return `in ${diffSeconds} sec`
  if (diffSeconds < 3600) return `in ${Math.max(1, Math.round(diffSeconds / 60))} min`
  if (diffSeconds < 86400) {
    const hours = Math.max(1, Math.round(diffSeconds / 3600))
    return `in ${hours} ${hours === 1 ? 'hour' : 'hours'}`
  }
  const days = Math.max(1, Math.round(diffSeconds / 86400))
  return `in ${days} ${days === 1 ? 'day' : 'days'}`
}

export function formatScheduleRunsLeft(schedule: AgySchedule): string {
  if (schedule.max_runs === null || schedule.max_runs === undefined) return ''
  const remaining = Math.max(0, Number(schedule.max_runs) - Number(schedule.runs_completed || 0))
  return `${remaining} ${remaining === 1 ? 'run' : 'runs'} left`
}

export function formatScheduleLastStatus(schedule: AgySchedule): string {
  return String(schedule.last_status || '').trim() || 'never run'
}

export function activeSchedules(schedules: AgySchedule[] | null | undefined): AgySchedule[] {
  if (!Array.isArray(schedules)) return []
  return schedules.filter((schedule) => schedule && schedule.status === 'active')
}

export function scheduleDisplayName(schedule: AgySchedule): string {
  return (
    String(schedule.name || '').trim() ||
    String(schedule.prompt || '').trim() ||
    `Schedule ${schedule.id}`
  )
}

export function scheduleRows(
  schedules: AgySchedule[] | null | undefined,
  nowMs: number = Date.now(),
): AgyScheduleRow[] {
  return activeSchedules(schedules).map((schedule) => {
    const name = scheduleDisplayName(schedule)
    return {
      id: schedule.id,
      name,
      cadence: formatScheduleCadence(schedule, new Date(nowMs)),
      nextRun: formatScheduleNextRun(schedule.next_run_at, nowMs),
      runsLeft: formatScheduleRunsLeft(schedule),
      lastStatus: formatScheduleLastStatus(schedule),
    }
  })
}

/**
 * Shared Pacific Time (America/Los_Angeles) formatting helpers.
 *
 * Keeps all Amaryl timestamps consistent and explicit across Agy bubbles,
 * OpenCode chrome, sidebar tooltips, feed items, and modals regardless of
 * browser or remote host timezone.
 */

export const DEFAULT_TIMEZONE = 'America/Los_Angeles'

let configuredTimeZone = DEFAULT_TIMEZONE

export function setDisplayTimeZone(tz?: string | null): void {
  const clean = (tz || '').trim()
  if (!clean) {
    configuredTimeZone = DEFAULT_TIMEZONE
    return
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean }).format(new Date())
    configuredTimeZone = clean
  } catch {
    configuredTimeZone = DEFAULT_TIMEZONE
  }
}

export function getDisplayTimeZone(): string {
  return configuredTimeZone
}

/** The "Today" label for the configured founder zone (e.g. "Wed, Dec 16"). */
export function formatTodayLabel(date: Date = new Date(), timeZone: string = configuredTimeZone): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(date)
}

export function parseTimestamp(input?: string | number | Date | null): Date | null {
  if (input === null || input === undefined || input === '') return null
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return null
    // Treat 10-digit epoch seconds as ms
    const ms = input < 1e11 ? input * 1000 : input
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const trimmed = String(input).trim()
  if (!trimmed) return null
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed)
    const ms = num < 1e11 ? num * 1000 : num
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(trimmed)
  return Number.isNaN(d.getTime()) ? null : d
}

interface DayParts {
  year: number
  month: number
  day: number
}

function getDatePartsInZone(date: Date, timeZone: string): DayParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date)
  let year = 0
  let month = 0
  let day = 0
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'day') day = Number(p.value)
  }
  return { year, month, day }
}

/**
 * Returns the short timezone abbreviation for a timestamp (e.g. "PST" or "PDT"
 * for America/Los_Angeles).
 */
export function getPacificZoneAbbr(
  input?: string | number | Date | null,
  timeZone: string = configuredTimeZone,
): string {
  const d = parseTimestamp(input)
  if (!d) return timeZone === DEFAULT_TIMEZONE ? 'PT' : ''
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    timeZoneName: 'short',
  }).formatToParts(d)
  const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value?.trim() || ''
  if (tzPart === 'PST' || tzPart === 'PDT') return tzPart
  if (timeZone === DEFAULT_TIMEZONE) return 'PT'
  return tzPart
}

export interface FormatPTOptions {
  now?: Date | number
  includeSeconds?: boolean
  timeZone?: string
  /** When true, use exact PST/PDT instead of generic PT. */
  exactZoneLabel?: boolean
  /** When true, always include the calendar date (e.g. "Dec 7 · 12:48 PM PT"). */
  alwaysIncludeDate?: boolean
}

/**
 * Format a timestamp in Pacific Time (America/Los_Angeles by default):
 * - Today: "12:48 PM PT"
 * - Older date (same year): "Dec 7 · 12:48 PM PT"
 * - Different year: "Dec 7, 2025 · 12:48 PM PT"
 */
export function formatPT(
  input?: string | number | Date | null,
  opts: FormatPTOptions = {},
): string {
  const d = parseTimestamp(input)
  if (!d) return ''
  const timeZone = opts.timeZone || configuredTimeZone
  const nowDate =
    opts.now instanceof Date
      ? opts.now
      : typeof opts.now === 'number'
        ? new Date(opts.now)
        : new Date()

  const dp = getDatePartsInZone(d, timeZone)
  const np = getDatePartsInZone(nowDate, timeZone)
  const sameDay = dp.year === np.year && dp.month === np.month && dp.day === np.day
  const sameYear = dp.year === np.year

  const timeStr = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    ...(opts.includeSeconds ? { second: '2-digit' } : {}),
    hour12: true,
  }).format(d)

  const zoneLabel = opts.exactZoneLabel
    ? getPacificZoneAbbr(d, timeZone)
    : timeZone === DEFAULT_TIMEZONE
      ? 'PT'
      : getPacificZoneAbbr(d, timeZone)

  const clocked = zoneLabel ? `${timeStr} ${zoneLabel}` : timeStr

  if (sameDay && !opts.alwaysIncludeDate) {
    return clocked
  }

  const dateStr = new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(d)

  return `${dateStr} · ${clocked}`
}

/**
 * Full Pacific Time tooltip string with exact PST/PDT label, e.g.:
 * "Mon, Dec 7, 2026, 12:48:15 PM PST"
 */
export function formatPTTooltip(
  input?: string | number | Date | null,
  opts: { timeZone?: string } = {},
): string {
  const d = parseTimestamp(input)
  if (!d) return ''
  const timeZone = opts.timeZone || configuredTimeZone
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  }).format(d)
}

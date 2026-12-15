/**
 * Local-first UI usage telemetry client (bd-l0134.4).
 *
 * - Fixed-enum events only; never free text, titles, URLs, or query strings.
 * - Buffered in memory; flushed every 30 s and on `pagehide` via `sendBeacon`
 *   to the same-origin `/api/ui-events` endpoint. No other network calls.
 * - Off entirely in demo mode, when the server reports telemetry disabled, or
 *   when the `AMARYL_UI_TELEMETRY=0` kill switch is set server-side.
 */

import type {
  TelemetryActionName,
  TelemetryEvent,
  TelemetryLayoutMode,
  TelemetryPaneSlot,
  TelemetryRoute,
  TelemetrySource,
  TelemetryStatus,
  TelemetrySubtab,
  TelemetryTargetKind,
} from './telemetryModel'

export const TELEMETRY_ENDPOINT = '/api/ui-events'
export const FLUSH_INTERVAL_MS = 30_000
export const BADGE_MIN_VISIBLE_MS = 1_000
const MAX_BUFFER = 500

type Send = (events: TelemetryEvent[]) => void

export interface TelemetryClientOptions {
  send?: Send
  flushIntervalMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface TelemetryClient {
  /**
   * True once the server confirmed capture is on. Events recorded before that
   * are buffered (bounded) and only ever sent if confirmation arrives enabled;
   * a confirmed-disabled or demo server discards them.
   */
  readonly enabled: boolean
  /** Apply server status; disables capture in demo or when the kill switch is on. */
  configure(status: TelemetryStatus | null): void
  record(event: TelemetryEvent): void
  flush(): number
  size(): number
  start(): void
  stop(): void
}

/**
 * Default transport: `sendBeacon` so the final flush survives `pagehide`.
 * Falls back to `fetch(..., keepalive: true)` when beacons are unavailable.
 * Both target the same-origin endpoint only.
 */
export const defaultSend: Send = (events) => {
  if (typeof window === 'undefined') return
  const body = JSON.stringify({ events })
  const url = TELEMETRY_ENDPOINT
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' })
      if (navigator.sendBeacon(url, blob)) return
    }
    void fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body,
    }).catch(() => {})
  } catch {
    // Telemetry must never break the UI.
  }
}

export function createTelemetryClient(opts: TelemetryClientOptions = {}): TelemetryClient {
  const send = opts.send ?? defaultSend
  const flushIntervalMs = opts.flushIntervalMs ?? FLUSH_INTERVAL_MS
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))

  let buffer: TelemetryEvent[] = []
  // `enabled` = server confirmed capture is on. Until then events are only buffered.
  let enabled = false
  // `blocked` = server confirmed off (demo / kill switch) or status unknown: discard.
  let blocked = false
  let timer: unknown = null

  function clear(): void {
    if (timer !== null) clearTimer(timer)
    timer = null
  }

  function flush(): number {
    if (!enabled || buffer.length === 0) return 0
    const batch = buffer
    buffer = []
    send(batch)
    return batch.length
  }

  function schedule(): void {
    if (timer !== null || !enabled) return
    timer = setTimer(() => {
      timer = null
      flush()
      schedule()
    }, flushIntervalMs)
  }

  return {
    get enabled() {
      return enabled
    },
    configure(status) {
      const on = status?.enabled === true && status.demo !== true
      if (on) {
        blocked = false
        if (!enabled) {
          enabled = true
          schedule()
        }
      } else {
        // Confirmed off, or unknown: never send what was buffered.
        enabled = false
        blocked = true
        buffer = []
        clear()
      }
    },
    record(event) {
      if (blocked) return
      if (buffer.length >= MAX_BUFFER) buffer.shift()
      buffer.push(event)
      if (enabled) schedule()
    },
    flush,
    size() {
      return buffer.length
    },
    start() {
      if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', flush)
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'hidden') flush()
        })
      }
      schedule()
    },
    stop() {
      clear()
      flush()
    },
  }
}

// --- Active-time tracking (view focus, iframe focus counts as active) ---

export interface ActiveTimer {
  /** Begin (or resume) counting active time for the current target. */
  start(): void
  /** Pause counting (window blurred to something other than an Amaryl iframe). */
  pause(): void
  /** Drain accumulated active milliseconds and reset. */
  take(): number
}

export function createActiveTimer(now: () => number = () => Date.now()): ActiveTimer {
  let total = 0
  let startedAt: number | null = null
  return {
    start() {
      if (startedAt === null) startedAt = now()
    },
    pause() {
      if (startedAt !== null) {
        total += Math.max(0, now() - startedAt)
        startedAt = null
      }
    },
    take() {
      const drained = total + (startedAt !== null ? Math.max(0, now() - startedAt) : 0)
      total = 0
      startedAt = startedAt !== null ? now() : null
      return drained
    },
  }
}

/**
 * Whether a `blur` event means focus moved into an Amaryl-hosted session iframe
 * (OpenCode/agy), which still counts as active time on the current view.
 */
export function blurTargetsSessionIframe(event: FocusEvent): boolean {
  const target = event.target as { tagName?: string } | null
  return !!target && target.tagName === 'IFRAME'
}

export type { TelemetryActionName, TelemetryLayoutMode, TelemetryPaneSlot, TelemetryRoute, TelemetrySubtab, TelemetryTargetKind }
export type { TelemetryEvent, TelemetrySource, TelemetryStatus }

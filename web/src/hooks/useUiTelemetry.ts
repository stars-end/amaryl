import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createActiveTimer, createTelemetryClient, type TelemetryClient } from '../lib/telemetry'
import {
  telemetryLayoutMode,
  telemetryRouteFromHash,
  type TelemetryActionName,
  type TelemetryPaneSlot,
  type TelemetryStatus,
  type TelemetryTargetKind,
} from '../lib/telemetryModel'
import { getTelemetryStatus } from '../api'

type PaneLike = {
  activePane: TelemetryPaneSlot
  activeSlot: number
  maximized: TelemetryPaneSlot | null
  maximizedSlot: number | null
  /** Ordered v3 slots; slots 2+ only render in the ultrawide four-slot layout. */
  slots: ReadonlyArray<{ targetName: string }>
}

export type TelemetrySourceKind = 'initial' | 'hash' | 'nav' | 'keyboard' | 'palette' | 'button' | 'back'

/** Fixed-enum target kind from a session target name (`lead:repo`, `worker:...`, `...:agy`). */
export function telemetryTargetKind(targetName: string): TelemetryTargetKind | null {
  const name = (targetName || '').trim()
  if (!name) return null
  if (name.startsWith('worker:')) return 'worker'
  if (name.endsWith(':agy') || name.startsWith('agy:')) return 'agy'
  return 'opencode_lead'
}

export interface UiTelemetry {
  readonly client: TelemetryClient
  readonly enabled: boolean
  readonly status: TelemetryStatus | null
  /** Record a named action; returns a `done(error?)` that measures latency and emits ok/error. */
  track: (name: TelemetryActionName) => { done: (error?: boolean) => void }
  /** Record a named action with no latency (e.g. toggles). */
  action: (name: TelemetryActionName) => void
}

const noop = { done: () => {} }

/**
 * Wires the telemetry client to the running app: view enter/exit with active
 * time (iframe focus counts as active), pane focus, badge seen (>=1 s), layout,
 * and the 30 s / pagehide flush. Does nothing in demo or when disabled.
 */
export function useUiTelemetry(args: {
  hash: string
  demo: boolean
  panes: PaneLike
  badges: Partial<Record<'home' | 'issues', number>>
  /** True when the pinned Feed is docked into the shell (isFeedDocked from feedDock.ts). */
  feedDocked: boolean
  /** Shell breakpoint flags: WIDE_QUERY / ULTRA_QUERY matched. */
  wide: boolean
  ultra: boolean
  tiles: number
}): UiTelemetry {
  const { hash, demo, panes, badges, feedDocked, wide, ultra, tiles } = args
  const [status, setStatus] = useState<TelemetryStatus | null>(null)
  const clientRef = useRef<TelemetryClient | null>(null)
  if (!clientRef.current) clientRef.current = createTelemetryClient()
  const client = clientRef.current

  // Server is the source of truth for demo / kill switch. Never send blind.
  useEffect(() => {
    if (demo) {
      client.configure({ enabled: false, demo: true, retention_days: 90, route_policy: [], overdue: [] })
      setStatus(null)
      return
    }
    let cancelled = false
    // Until the server answers, events are buffered but never sent.
    getTelemetryStatus()
      .then((s) => {
        if (cancelled) return
        setStatus(s)
        client.configure({ ...s, demo: false })
      })
      .catch(() => {
        if (cancelled) return
        // Unknown server state: discard buffered events, never send blind.
        client.configure(null)
      })
    return () => {
      cancelled = true
    }
  }, [client, demo])

  // 30 s timer + pagehide/visibilitychange flush.
  useEffect(() => {
    client.start()
    return () => client.stop()
  }, [client])

  // --- View enter/exit with active time ---
  const where = useMemo(() => telemetryRouteFromHash(hash), [hash])
  const timerRef = useRef(createActiveTimer())
  const lastHashRef = useRef(hash)

  // Navigation source: `initial` on load, `hash` for browser back/forward (the
  // only path that fires `popstate`; in-app navigation uses pushState), else `nav`.
  const sourceRef = useRef<TelemetrySourceKind>('initial')
  const popstatePendingRef = useRef(false)
  useEffect(() => {
    const onPop = () => {
      popstatePendingRef.current = true
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    if (hash === lastHashRef.current) return
    lastHashRef.current = hash
    sourceRef.current = popstatePendingRef.current ? 'hash' : 'nav'
    popstatePendingRef.current = false
  }, [hash])

  useEffect(() => {
    // Focus stays "active" when the window blurs into an Amaryl-hosted session iframe.
    const doc = document
    const timer = timerRef.current
    const mark = (hidden: boolean) => (hidden ? timer.pause() : timer.start())
    const onVis = () => mark(doc.visibilityState === 'hidden')
    const onWinBlur = (e: FocusEvent) => {
      const t = e.target as { tagName?: string } | null
      if (t && t.tagName === 'IFRAME') return
      timer.pause()
    }
    const onWinFocus = () => timer.start()
    doc.addEventListener('visibilitychange', onVis)
    window.addEventListener('blur', onWinBlur)
    window.addEventListener('focus', onWinFocus)
    return () => {
      doc.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('blur', onWinBlur)
      window.removeEventListener('focus', onWinFocus)
    }
  }, [])

  useEffect(() => {
    const timer = timerRef.current
    timer.start()
    client.record({
      type: 'view_enter',
      route: where.route,
      subtab: where.subtab,
      active_ms: 0,
      source: sourceRef.current,
    })
    return () => {
      timer.pause()
      client.record({
        type: 'view_exit',
        route: where.route,
        subtab: where.subtab,
        active_ms: timer.take(),
        source: sourceRef.current,
      })
    }
  }, [client, where.route, where.subtab])

  // --- Pane focus (session view) ---
  const activeSlotName = panes.slots[panes.activeSlot]?.targetName ?? ''
  const focusKey = `${panes.activeSlot}|${panes.maximizedSlot ?? ''}|${panes.slots.map((s) => s.targetName).join('|')}`
  const paneTimerRef = useRef(createActiveTimer())
  const paneTimer = paneTimerRef.current
  useEffect(() => {
    const index = panes.maximizedSlot ?? panes.activeSlot
    // Slots 0/1 keep their long-standing names; the four-slot layout adds slot3 / slot4.
    const slot: TelemetryPaneSlot = index === 0 ? 'left' : index === 1 ? 'right' : index === 2 ? 'slot3' : index === 3 ? 'slot4' : panes.activePane
    const targetName = panes.slots[index]?.targetName || activeSlotName
    const kind = targetName ? telemetryTargetKind(targetName) : null
    paneTimer.start()
    return () => {
      paneTimer.pause()
      if (!kind) return
      client.record({
        type: 'pane_focus',
        slot,
        target_kind: kind,
        active_ms: paneTimer.take(),
      })
    }
  }, [client, focusKey, panes.maximizedSlot, panes.activeSlot, panes.activePane, panes.slots, activeSlotName, paneTimer])

  // --- Badge seen: a non-zero badge visible for >= 1 s on the current view ---
  useEffect(() => {
    if (where.route !== 'home' && where.route !== 'issues') return
    const route: 'home' | 'issues' = where.route
    const count = badges[route] ?? 0
    if (count <= 0) return
    const t = window.setTimeout(() => {
      client.record({
        type: 'badge_seen',
        route,
        subtab: where.subtab,
        count,
        ms_visible: 1000,
      })
    }, 1000)
    return () => window.clearTimeout(t)
  }, [client, where.route, where.subtab, badges.home, badges.issues])

  // --- Layout ---
  // Phone/compact split follows the same 767px line as the App's isPhone.
  const mode = telemetryLayoutMode(window.innerWidth, wide, ultra)
  const layoutKey = `${mode}|${feedDocked}|${tiles}`
  useEffect(() => {
    client.record({ type: 'layout', mode, feed_docked: feedDocked, tiles })
  }, [client, layoutKey])

  // --- Named actions ---
  const track = useCallback(
    (name: TelemetryActionName) => {
      if (!client.enabled) return noop
      const startedAt = performance.now()
      client.record({ type: 'action', name, phase: 'start', latency_ms: 0 })
      let closed = false
      return {
        done: (error = false) => {
          if (closed) return
          closed = true
          client.record({
            type: 'action',
            name,
            phase: error ? 'error' : 'ok',
            latency_ms: Math.round(performance.now() - startedAt),
          })
        },
      }
    },
    [client],
  )
  const action = useCallback(
    (name: TelemetryActionName) => {
      client.record({ type: 'action', name, phase: 'ok', latency_ms: 0 })
    },
    [client],
  )

  return useMemo(
    () => ({ client, enabled: client.enabled, status, track, action }),
    [client, status, track, action],
  )
}

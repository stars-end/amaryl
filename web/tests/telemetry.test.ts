import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  TELEMETRY_ROUTES,
  describeOverdue,
  overdueHash,
  pickOverdueNudges,
  telemetryLayoutMode,
  telemetryRouteFromHash,
  type TelemetryEvent,
  type TelemetryOverdueRoute,
  type TelemetryStatus,
} from '../src/lib/telemetryModel.ts'
import { isFeedDocked } from '../src/lib/feedDock.ts'
import { createActiveTimer, createTelemetryClient } from '../src/lib/telemetry.ts'

function status(overrides: Partial<TelemetryStatus> = {}): TelemetryStatus {
  return {
    enabled: true,
    retention_days: 90,
    route_policy: [],
    overdue: [],
    ...overrides,
  }
}

function overdue(id: string, reason: 'overdue' | 'stale_unread' = 'overdue'): TelemetryOverdueRoute {
  return {
    id,
    route: id === 'evals' ? 'fleet' : (id as 'needs' | 'issues'),
    subtab: id === 'evals' ? 'evals' : id === 'issues' ? 'triage' : 'overview',
    label: id,
    reason,
    last_visit: null,
    days_since_visit: null,
    signal_count: reason === 'overdue' ? 2 : 0,
    threshold_days: reason === 'overdue' ? 0 : 3,
  }
}

/** Fake clock + manual timer queue so flush cadence is deterministic. */
function harness(enabledStatus: TelemetryStatus | null = status()) {
  let now = 1_000
  const timers: { at: number; fn: () => void }[] = []
  const sent: TelemetryEvent[][] = []
  const client = createTelemetryClient({
    send: (events) => sent.push(events),
    flushIntervalMs: 30_000,
    now: () => now,
    setTimer: (fn, ms) => {
      timers.push({ at: now + ms, fn })
      return timers.length
    },
    clearTimer: (h) => {
      const i = (h as number) - 1
      if (i >= 0) timers[i] = { at: Number.POSITIVE_INFINITY, fn: () => {} }
    },
  })
  client.configure(enabledStatus)
  return {
    client,
    sent,
    advance(ms: number) {
      now += ms
      for (const t of timers) if (t.at <= now && Number.isFinite(t.at)) t.fn()
    },
  }
}

describe('telemetry model', () => {
  it('hashes every real route into a fixed enum pair', () => {
    assert.deepEqual(telemetryRouteFromHash('#/'), { route: 'home', subtab: 'overview' })
    assert.deepEqual(telemetryRouteFromHash('#/?track=a'), { route: 'home', subtab: 'overview' })
    assert.deepEqual(telemetryRouteFromHash('#/needs'), { route: 'needs', subtab: 'overview' })
    assert.deepEqual(telemetryRouteFromHash('#/needs/bd-x.1'), { route: 'needs', subtab: 'ask' })
    assert.deepEqual(telemetryRouteFromHash('#/issues?filter=triage'), { route: 'issues', subtab: 'triage' })
    assert.deepEqual(telemetryRouteFromHash('#/fleet?tab=evals'), { route: 'fleet', subtab: 'evals' })
    assert.deepEqual(telemetryRouteFromHash('#/fleet?tab=usage'), { route: 'fleet', subtab: 'usage' })
    assert.deepEqual(telemetryRouteFromHash('#/fleet'), { route: 'fleet', subtab: 'activity' })
    assert.deepEqual(telemetryRouteFromHash('#/s/alpha'), { route: 'session', subtab: 'single' })
    assert.deepEqual(telemetryRouteFromHash('#/s/alpha/agy'), { route: 'session', subtab: 'split' })
    // No path or query ever leaks into the enum pair.
    for (const hash of ['#/s/alpha', '#/needs/bd-x.1?secret=1', '#/s/' + encodeURIComponent('https://host')]) {
      const pair = telemetryRouteFromHash(hash)
      assert.ok(TELEMETRY_ROUTES.includes(pair.route))
      assert.ok(!/[?=&/]/.test(pair.subtab), 'no query or path leaks into subtab')
    }
  })

  it('reports feed_docked from the shell docked state and mode from the same breakpoints', () => {
    // The App shell passes isFeedDocked(feedPinned, isWide) plus its WIDE/ULTRA media flags.
    const event = (pinned: boolean, wide: boolean, ultra: boolean, width: number) => ({
      type: 'layout' as const,
      mode: telemetryLayoutMode(width, wide, ultra),
      feed_docked: isFeedDocked(pinned, wide),
      tiles: 2,
    })
    // 1440: pinned but below wide -> overlay rail, not docked; mode stays compact.
    assert.deepEqual(event(true, false, false, 1440), { type: 'layout', mode: 'compact', feed_docked: false, tiles: 2 })
    // 1800+: pinned Feed docks into the shell.
    assert.deepEqual(event(true, true, false, 1800), { type: 'layout', mode: 'wide', feed_docked: true, tiles: 2 })
    assert.equal(event(false, true, false, 1800).feed_docked, false)
    assert.deepEqual(event(true, true, true, 2200), { type: 'layout', mode: 'ultra', feed_docked: true, tiles: 2 })
  })

  it('buckets layout mode from width', () => {
    // wide/ultra come from the shell's WIDE_QUERY (>=1800) / ULTRA_QUERY (>=2200) flags, not width alone.
    assert.equal(telemetryLayoutMode(390, false, false), 'phone')
    assert.equal(telemetryLayoutMode(1023, false, false), 'compact')
    assert.equal(telemetryLayoutMode(1440, false, false), 'compact')
    assert.equal(telemetryLayoutMode(1440, true, false), 'wide')
    assert.equal(telemetryLayoutMode(1800, true, false), 'wide')
    assert.equal(telemetryLayoutMode(2200, true, true), 'ultra')
    assert.equal(telemetryLayoutMode(2200, true, false), 'wide')
  })

  it('shows at most 3 overdue nudges, de-duplicated, preserving order', () => {
    const all = [overdue('needs'), overdue('issues', 'stale_unread'), overdue('evals', 'stale_unread'), overdue('needs')]
    const picked = pickOverdueNudges(all)
    assert.equal(picked.length, 3)
    assert.deepEqual(picked.map((n) => n.id), ['needs', 'issues', 'evals'])
    assert.deepEqual(pickOverdueNudges(null), [])
    assert.deepEqual(pickOverdueNudges([]), [])
    assert.equal(pickOverdueNudges(Array.from({ length: 10 }, (_, i) => overdue(`${i}`))).length, 3)
  })

  it('describes and links nudges with enum-only text', () => {
    assert.equal(describeOverdue(overdue('needs')), '2 waiting')
    assert.equal(describeOverdue({ ...overdue('issues', 'stale_unread'), days_since_visit: 4 }), '4d since last check')
    assert.equal(overdueHash(overdue('needs')), '#/needs')
    assert.equal(overdueHash(overdue('issues', 'stale_unread')), '#/issues?filter=triage')
    assert.equal(overdueHash(overdue('evals', 'stale_unread')), '#/fleet?tab=evals')
  })
})

describe('telemetry client', () => {
  it('buffers events and flushes every 30s', () => {
    const h = harness()
    h.client.record({ type: 'view_enter', route: 'home', subtab: 'overview', active_ms: 0, source: 'initial' })
    h.client.record({ type: 'layout', mode: 'wide', feed_docked: true, tiles: 2 })
    assert.equal(h.client.size(), 2)
    h.advance(29_999)
    assert.equal(h.sent.length, 0)
    h.advance(1)
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].length, 2)
    assert.equal(h.client.size(), 0)
    h.advance(30_000)
    assert.equal(h.sent.length, 1, 'empty buffer does not send')
  })

  it('sends nothing when the server reports demo or disabled (kill switch)', () => {
    for (const off of [status({ enabled: false }), status({ demo: true })]) {
      const h = harness(off)
      assert.equal(h.client.enabled, false)
      h.client.record({ type: 'action', name: 'refresh', phase: 'ok', latency_ms: 5 })
      h.advance(90_000)
      assert.equal(h.sent.length, 0)
      assert.equal(h.client.size(), 0)
    }
  })

  it('stays disabled until the server confirms capture is on', () => {
    const h = harness(null)
    assert.equal(h.client.enabled, false)
    h.client.record({ type: 'action', name: 'refresh', phase: 'ok', latency_ms: 5 })
    h.advance(120_000)
    assert.equal(h.sent.length, 0, 'never sent blind')
    assert.equal(h.client.size(), 0)
    // Server confirms capture is on -> events flow.
    h.client.configure(status())
    assert.equal(h.client.enabled, true)
    h.client.record({ type: 'action', name: 'refresh', phase: 'ok', latency_ms: 5 })
    h.advance(30_000)
    assert.equal(h.sent.length, 1)
  })

  it('drops the buffer when capture is turned off after buffering', () => {
    const h = harness()
    h.client.record({ type: 'action', name: 'help', phase: 'start', latency_ms: 0 })
    h.client.configure(status({ enabled: false }))
    h.advance(60_000)
    h.client.flush()
    assert.equal(h.sent.length, 0)
  })

  it('flush sends via sendBeacon to the same-origin endpoint', async () => {
    const beacons: { url: string; text: string }[] = []
    const nav = {
      sendBeacon: (url: string, blob: Blob) => {
        void blob.text().then((text) => beacons.push({ url, text }))
        return true
      },
    }
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true })
    const h = createTelemetryClient({ flushIntervalMs: 1e9, setTimer: () => 1, clearTimer: () => {} })
    h.configure(status())
    h.record({ type: 'badge_seen', route: 'needs', subtab: 'overview', count: 3, ms_visible: 1500 })
    h.flush()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(beacons.length, 1)
    assert.equal(beacons[0].url, '/api/ui-events')
    assert.match(beacons[0].text, /"type":"badge_seen"/)
    delete (globalThis as Record<string, unknown>).navigator
    delete (globalThis as Record<string, unknown>).window
  })
})

describe('active timer', () => {
  it('counts active time and keeps counting across iframe focus', () => {
    let now = 0
    const t = createActiveTimer(() => now)
    t.start()
    now = 1_500
    t.pause() // window blurred to something that is not a session iframe
    now = 3_000
    t.start()
    now = 3_400
    assert.equal(t.take(), 1_900)
    assert.equal(t.take(), 0)
  })

  it('reports zero when never started', () => {
    const t = createActiveTimer(() => 42)
    assert.equal(t.take(), 0)
  })
})

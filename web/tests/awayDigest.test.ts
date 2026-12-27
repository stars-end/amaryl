// Zero-LLM "While you were away" digest and banner: only absences of at least
// five minutes with real finished / needs-you deltas show a banner; short or
// unchanged absences stay silent; degraded-source alerts surface separately.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  AWAY_MIN_MS,
  awayDigestForReturn,
  buildAwaySnapshot,
  captureAwaySnapshot,
  computeAwayDigest,
  degradedSourceAlerts,
  degradedSourceWarnings,
  isDegradedSourceAlert,
} from '../src/lib/awayDigest.ts'
import type { SoftAlert } from '../src/types.ts'

const alert = (over: Partial<SoftAlert> = {}): SoftAlert => ({
  version: 1,
  key: 'alert-key',
  severity: 'warn',
  status: 'active',
  source: 'queue',
  repo: '',
  bead: '',
  summary: 'Queue source degraded',
  action: '',
  created_at: '2026-01-10T00:00:00Z',
  updated_at: '2026-01-10T00:00:00Z',
  resolved_at: null,
  ttl_seconds: 600,
  ...over,
})

describe('away digest computation', () => {
  const before = {
    needsYou: ['ask-1'],
    finished: ['target-a:2026-01-10T09:00:00Z'],
    working: ['target-b'],
    alerts: [] as SoftAlert[],
  }

  it('reports finished and needs-you deltas after an absence of at least five minutes', () => {
    const after = {
      needsYou: ['ask-1', 'ask-2'],
      finished: ['target-a:2026-01-10T09:00:00Z', 'target-c:2026-01-10T09:10:00Z'],
      working: [],
      alerts: [],
    }
    const digest = computeAwayDigest(before, after, AWAY_MIN_MS)
    assert.equal(digest.eligible, true)
    assert.equal(digest.changed, true)
    assert.equal(digest.show, true)
    assert.equal(digest.finished, 2, 'one new finished key plus target-b that stopped working')
    assert.equal(digest.needsYou, 1)
    assert.deepEqual(digest.newNeedsYouIds, ['ask-2'])
    assert.deepEqual(digest.finishedIds, ['target-c:2026-01-10T09:10:00Z'])
    assert.equal(digest.text, 'While you were away: 2 finished, 1 need you')
  })

  it('suppresses absences shorter than five minutes even when work changed', () => {
    const after = { ...before, needsYou: ['ask-1', 'ask-2'], finished: ['x:1'], working: [] }
    const digest = computeAwayDigest(before, after, AWAY_MIN_MS - 1)
    assert.equal(digest.eligible, false)
    assert.equal(digest.changed, true)
    assert.equal(digest.show, false)
    assert.equal(digest.text, '')
    assert.equal(awayDigestForReturn(before, after, 1000, 1000 + AWAY_MIN_MS - 1).show, false)
  })

  it('suppresses an unchanged state even after a long absence', () => {
    const digest = computeAwayDigest(before, { ...before }, 30 * 60 * 1000)
    assert.equal(digest.eligible, true)
    assert.equal(digest.changed, false)
    assert.equal(digest.show, false)
    assert.equal(digest.text, '')
  })

  it('does not double-count a working session that finished under its own key', () => {
    const digest = computeAwayDigest(
      { working: ['target-b'], finished: [] },
      { working: [], finished: ['target-b:2026-01-10T09:10:00Z'] },
      AWAY_MIN_MS,
    )
    assert.equal(digest.finished, 1)
    assert.equal(digest.text, 'While you were away: 1 finished')
  })

  it('normalizes snapshot input and reports only needs-you when nothing finished', () => {
    const snap = captureAwaySnapshot({ needsYou: ['a', 'a', '  '], finished: null as unknown as string[], working: undefined })
    assert.deepEqual(snap.needsYou, ['a'])
    assert.deepEqual(snap.finished, [])
    assert.deepEqual(snap.working, [])
    const digest = computeAwayDigest({ needsYou: [] }, { needsYou: ['a'] }, AWAY_MIN_MS)
    assert.equal(digest.finished, 0)
    assert.equal(digest.needsYou, 1)
    assert.equal(digest.text, 'While you were away: 1 need you')
  })
})

describe('live away snapshot builder', () => {
  it('collects open gates, finished and working targets, closed work and alerts', () => {
    const alerts = [alert({ key: 'q', summary: 'Queue source unavailable' })]
    const snap = buildAwaySnapshot({
      gates: [{ id: 'ask-1' }, { id: 'ask-2' }],
      targets: [
        { target_name: 'a:oc', updated_at: '2026-01-10T09:00:00Z', state: 'idle' },
        { target_name: 'b:oc', updated_at: '2026-01-10T09:05:00Z', state: 'working' },
        { target_name: 'c:oc', updated_at: '', state: 'idle' },
      ],
      closed: [{ id: 'bd-1', closed_at: '2026-01-10T08:00:00Z' }],
      alerts,
    })
    assert.deepEqual(snap.needsYou, ['ask-1', 'ask-2'])
    assert.deepEqual(snap.finished, ['a:oc:2026-01-10T09:00:00Z', 'closed:bd-1:2026-01-10T08:00:00Z'])
    assert.deepEqual(snap.working, ['b:oc'])
    assert.deepEqual(snap.alerts, alerts)
    assert.deepEqual(buildAwaySnapshot({}), { needsYou: [], finished: [], working: [], alerts: null })
  })
})

describe('degraded-source warning extraction', () => {
  it('recognizes active alerts about unavailable, partial or stale sources', () => {
    assert.equal(isDegradedSourceAlert(alert({ key: 'queue-unavailable', summary: 'Queue source unavailable' })), true)
    assert.equal(isDegradedSourceAlert(alert({ summary: 'Board data partial' })), true)
    assert.equal(isDegradedSourceAlert(alert({ key: 'stale-source', summary: 'Data is stale' })), true)
    assert.equal(isDegradedSourceAlert(alert({ summary: 'Disk almost full' })), false)
    assert.equal(isDegradedSourceAlert(alert({ status: 'resolved', summary: 'Queue unavailable' })), false)
    assert.equal(isDegradedSourceAlert(null), false)
  })

  it('formats active degraded-source alerts into warning lines', () => {
    const alerts = [
      alert({ key: 'q', source: 'queue', summary: 'Queue source unavailable' }),
      alert({ key: 'ok', source: 'disk', summary: 'Disk almost full' }),
      alert({ key: 'old', status: 'resolved', source: 'board', summary: 'Board partial' }),
    ]
    assert.equal(degradedSourceAlerts(alerts).length, 1)
    assert.deepEqual(degradedSourceWarnings(alerts), ['queue: Queue source unavailable'])
    assert.deepEqual(degradedSourceWarnings(null), [])
  })

  it('carries degraded-source warnings into the digest even when no delta shows', () => {
    const after = { needsYou: [], finished: [], working: [], alerts: [alert({ source: 'queue', summary: 'Queue source unavailable' })] }
    const digest = computeAwayDigest({ needsYou: [] }, after, AWAY_MIN_MS)
    assert.equal(digest.show, false)
    assert.deepEqual(digest.degradedSources, ['queue: Queue source unavailable'])
  })
})

describe('live wiring of active soft alerts into the sidebar banner', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

  it('App passes the visible soft-alerts list into sidebarProps', () => {
    const app = read('../src/App.tsx')
    const start = app.indexOf('const sidebarProps = {')
    assert.ok(start >= 0, 'App defines sidebarProps')
    const block = app.slice(start, app.indexOf('\n  }', start))
    assert.match(block, /\balerts\s*,/, 'sidebarProps includes the visible alerts list')
    assert.match(app, /const alerts = useMemo\(\s*\(\) => visibleSoftAlerts\(queue\?\.alerts, optimisticResolvedAlerts\)/)
  })

  it('Sidebar forwards alerts into AwayBanner through the shared snapshot builder', () => {
    const sidebar = read('../src/shell/Sidebar.tsx')
    assert.match(sidebar, /<AwayBanner snapshot=\{awaySnapshot\} alerts=\{props\.alerts\}/)
    assert.match(sidebar, /buildAwaySnapshot\(\{\s*gates: props\.gates,[\s\S]*?alerts: props\.alerts,/)
    assert.match(sidebar, /\{variant === 'side' && \(\s*<AwayBanner/, 'the sheet variant leaves the banner to the app shell')
  })

  it('App shell renders AwayBanner on phone and collapsed desktop without duplicating the expanded sidebar', () => {
    const app = read('../src/App.tsx')
    assert.match(app, /buildAwaySnapshot\(\{ gates: needs, targets: model\.all, closed: board\?\.closed, alerts \}\)/)
    assert.match(
      app,
      /\{\(isPhone \|\| collapsed\) && <AwayBanner snapshot=\{awaySnapshot\} alerts=\{alerts\} className="shrink-0" \/>\}/,
    )
  })

  it('adds top padding to the away banner host', () => {
    const banner = read('../src/shell/AwayBanner.tsx')
    assert.match(banner, /cn\('flex flex-col gap-1\.5 pt-2', className\)/)
  })
})

const dom = await import('./helpers/interactiveDom.ts')
const interactive = dom.installInteractiveDom()
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React
const { AwayBanner } = (await loadAwayBanner()) as { AwayBanner: (p: any) => any }

async function loadAwayBanner(): Promise<Record<string, unknown>> {
  const { loadTsx } = await import('./helpers/loadTsx.ts')
  return loadTsx('src/shell/AwayBanner.tsx')
}

async function mount(element: any) {
  const host = interactive.document.createElement('div')
  interactive.document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(element)
  })
  return {
    host,
    async rerender(next: any) {
      await act(async () => root.render(next))
    },
    async close() {
      await act(async () => root.unmount())
      host.remove()
    },
  }
}

describe('AwayBanner visibility tracking', () => {
  it('shows the delta after returning from a long absence, and dismisses it', async () => {
    let clock = 1_000_000
    const now = () => clock
    const before = { needsYou: ['ask-1'], finished: [] as string[], working: [] as string[] }
    const view = await mount(React.createElement(AwayBanner, { snapshot: before, now, ttlMs: 60_000 }))
    try {
      await act(async () => {
        interactive.setHidden(true)
      })
      clock += AWAY_MIN_MS + 1000
      await view.rerender(
        React.createElement(AwayBanner, {
          snapshot: { needsYou: ['ask-1', 'ask-2'], finished: ['t:1'], working: [] },
          now,
          ttlMs: 60_000,
        }),
      )
      await act(async () => {
        interactive.setHidden(false)
      })
      const banner = view.host.querySelector('[data-testid="away-banner"]')
      assert.ok(banner, 'banner shows after a >=5m absence with deltas')
      assert.match(banner.textContent ?? '', /While you were away: 1 finished, 1 need you/)
      const dismiss = view.host.querySelector('[data-testid="away-banner-dismiss"]')
      assert.ok(dismiss)
      await act(async () => {
        dismiss.dispatchEvent(new interactive.window.Event('click', { bubbles: true }))
      })
      assert.equal(view.host.querySelector('[data-testid="away-banner"]'), null)
    } finally {
      await view.close()
    }
  })

  it('stays hidden for a short absence and renders degraded-source warnings', async () => {
    let clock = 5_000_000
    const now = () => clock
    const snapshot = { needsYou: [], finished: [] as string[], working: [] as string[] }
    const view = await mount(React.createElement(AwayBanner, { snapshot, now, ttlMs: 60_000 }))
    try {
      await act(async () => {
        interactive.setHidden(true)
      })
      clock += 30_000
      await view.rerender(
        React.createElement(AwayBanner, {
          snapshot: { needsYou: ['new-ask'], finished: [], working: [] },
          now,
          ttlMs: 60_000,
        }),
      )
      await act(async () => {
        interactive.setHidden(false)
      })
      assert.equal(view.host.querySelector('[data-testid="away-banner"]'), null, 'short absence stays silent')
      assert.equal(view.host.querySelector('[data-testid="degraded-source-warning"]'), null)
    } finally {
      await view.close()
    }

    const warned = await mount(
      React.createElement(AwayBanner, {
        snapshot,
        alerts: [alert({ key: 'queue-unavailable', source: 'queue', summary: 'Queue source unavailable' })],
        now,
      }),
    )
    try {
      const strip = warned.host.querySelector('[data-testid="degraded-source-warning"]')
      assert.ok(strip, 'degraded-source warning renders without any away delta')
      assert.match(strip.textContent ?? '', /Source degraded/)
      assert.match(strip.textContent ?? '', /queue: Queue source unavailable/)
    } finally {
      await warned.close()
    }
  })
})

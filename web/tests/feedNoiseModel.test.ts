import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { buildFeedQuotaAlerts, isOpsNotice, splitFeedAlerts } from '../src/shell/feedNoiseModel.ts'
import { webPushStatusText } from '../src/hooks/webPushModel.ts'
import type { SoftAlert, UsageProvider, UsageResponse } from '../src/types.ts'

function sampleAlert(overrides: Partial<SoftAlert> = {}): SoftAlert {
  return {
    version: 1,
    key: 'stall:bd-example.1',
    severity: 'warn',
    status: 'active',
    source: 'worker-stall',
    repo: 'example-repo',
    bead: 'bd-example.1',
    summary: 'Worker stalled 18m',
    action: 'Inspect pane',
    created_at: '2026-12-08T22:00:00Z',
    updated_at: '2026-12-08T22:00:00Z',
    resolved_at: null,
    ttl_seconds: 86400,
    ...overrides,
  }
}

function provider(id: string, primary: boolean, leftPcts: number[]): UsageProvider {
  return {
    id,
    label: id,
    primary,
    windows: leftPcts.map((left_pct, i) => ({ id: `w${i}`, label: `w${i}`, left_pct, used_pct: 100 - left_pct })),
  }
}

function usage(gateway: UsageProvider[], agy: UsageProvider[] = []): UsageResponse {
  return {
    as_of: '2026-12-14T00:00:00Z',
    unit: 'left',
    gateway: { available: true, gateway_alive: true, version: '', providers: gateway },
    agy: { available: true, updated_at: '2026-12-14T00:00:00Z', stale: false, error: '', groups: agy },
  } as UsageResponse
}

describe('Feed calm-when-nothing-actionable (bd-gs334)', () => {
  it('treats info severity and ops/* sources as non-halting ops notices, never error', () => {
    assert.equal(isOpsNotice(sampleAlert({ severity: 'info' })), true)
    assert.equal(isOpsNotice(sampleAlert({ key: 'ops/unused-quota:openai', source: 'ops' })), true)
    assert.equal(isOpsNotice(sampleAlert({ key: 'x', source: 'ops-notices' })), true)
    assert.equal(isOpsNotice(sampleAlert({ severity: 'info', key: 'ops/x', source: 'ops' })), true)
    assert.equal(isOpsNotice(sampleAlert()), false, 'plain warn stays a blocker')
    assert.equal(isOpsNotice(sampleAlert({ severity: 'error', key: 'ops/x', source: 'ops' })), false, 'error always blocks')
    assert.equal(isOpsNotice(sampleAlert({ severity: 'critical', key: 'ops/x', source: 'ops' })), false, 'critical is an error escalation')
  })

  it('splits ops notices out of BLOCKERS & ALERTS so they do not feed the badge count', () => {
    const { blockers, opsNotices } = splitFeedAlerts([
      sampleAlert({ key: 'stall:1' }),
      sampleAlert({ key: 'ops/unused-quota:codex', severity: 'info', source: 'ops' }),
      sampleAlert({ key: 'pool:down', severity: 'error' }),
      sampleAlert({ key: 'ops/unused-quota:gpt', severity: 'warn', source: 'ops' }),
    ])
    assert.deepEqual(blockers.map((a) => a.key), ['stall:1', 'pool:down'])
    assert.deepEqual(opsNotices.map((a) => a.key), ['ops/unused-quota:codex', 'ops/unused-quota:gpt'])
    assert.deepEqual(splitFeedAlerts([]), { blockers: [], opsNotices: [] })
  })

  it('banners low quota only for active primary lanes or when primary lanes are degraded', () => {
    // Idle/unused overflow provider low, primary healthy -> no banner
    const idleLow = usage([provider('claude', true, [60, 80]), provider('codex', false, [4, 90])])
    assert.deepEqual(buildFeedQuotaAlerts(idleLow), [])

    // Primary lane exhausted -> banner
    const primaryLow = usage([provider('claude', true, [8, 80]), provider('codex', false, [95])])
    assert.deepEqual(buildFeedQuotaAlerts(primaryLow), [{ label: 'claude w0', leftPct: 8 }])

    // Primary healthy but an overflow lane actively carries traffic (primary degraded) -> banner both
    const degraded = usage([provider('claude', true, [5, 80]), provider('codex', false, [9, 90])])
    assert.deepEqual(buildFeedQuotaAlerts(degraded).map((q) => q.label), ['claude w0', 'codex w0'])

    // No primary flag at all: fall back to surfacing low lanes (unknown routing)
    const unknown = usage([provider('x', false, [3])])
    assert.equal(buildFeedQuotaAlerts(unknown).length, 1)

    // Agy groups follow the same rule: healthy Gemini + idle 3p low -> nothing
    const agy = usage([], [provider('gemini', true, [70]), provider('3p', false, [2])])
    assert.deepEqual(buildFeedQuotaAlerts(agy), [])

    assert.deepEqual(buildFeedQuotaAlerts(null), [])
    assert.equal(buildFeedQuotaAlerts(usage([provider('a', true, [1]), provider('b', true, [2]), provider('c', true, [3]), provider('d', true, [4])]), 3).length, 3)
  })

  it('shows a muted Off on this device for unsubscribed push, with no amber badge or dot', () => {
    assert.equal(webPushStatusText('unsubscribed'), 'Off on this device')
    const ctrl = readFileSync(fileURLToPath(new URL('../src/shell/PushNotificationControl.tsx', import.meta.url)), 'utf-8')
    const bell = ctrl.slice(ctrl.indexOf('export function PushNotificationBell'))
    // amber dot only for ios_install_required, not unsubscribed
    assert.match(bell, /status === 'ios_install_required'\s*\?\s*'bg-\[var\(--color-attn\)\]'/)
    assert.ok(!/status === 'unsubscribed' \|\| status === 'ios_install_required'\s*\n\s*\? 'bg-/.test(bell))
    const card = ctrl.slice(0, ctrl.indexOf('export interface PushNotificationBellProps'))
    assert.match(card, /isQuietOff = status === 'unsubscribed'/)
    assert.match(card, /data-testid="push-status-quiet"/)
    assert.match(card, /<span\s+className="w-fit text-\[11px\] text-muted-foreground"/)
    assert.ok(card.indexOf('isQuietOff ? (') < card.indexOf('<Badge variant={badgeVariant}'))
  })

  it('renders Ops Notices collapsed below Blockers & Alerts and counts only blockers in headers', () => {
    const feedDrawer = readFileSync(fileURLToPath(new URL('../src/shell/FeedDrawer.tsx', import.meta.url)), 'utf-8')
    const needsIdx = feedDrawer.indexOf('aria-label="Needs you"')
    const blockersIdx = feedDrawer.indexOf('aria-label="Blockers and alerts"')
    const opsIdx = feedDrawer.indexOf('aria-label="Ops notices"')
    const holdsIdx = feedDrawer.indexOf('aria-label="Stuck deliveries and review holds"')
    assert.ok(needsIdx > 0 && blockersIdx > needsIdx && opsIdx > blockersIdx && holdsIdx > opsIdx)

    // Collapsed by default
    assert.match(feedDrawer, /useState\(false\)/)
    assert.match(feedDrawer, /aria-expanded=\{opsOpen\}/)
    assert.match(feedDrawer, /\{opsOpen && \(/)

    // Blockers section and header badges use the split blockers list only
    assert.match(feedDrawer, /\{blockAlerts\.length > 0 && \(\s*<section[^>]*aria-label="Blockers and alerts"/)
    assert.match(feedDrawer, /blockAlerts\.map\(\(al\) =>/)
    assert.equal((feedDrawer.match(/title="Blockers & Alerts">\s*\{blockAlerts\.length\}/g) || []).length, 2)
    assert.ok(!/\{alerts\.length\}/.test(feedDrawer), 'raw alerts.length must not drive badges')
    assert.ok(!/alerts\.map\(/.test(feedDrawer), 'raw alerts must not render directly')

    // Low quota strip only renders from the already-filtered quotaAlerts prop
    assert.match(feedDrawer, /quotaAlerts\.length > 0 && \(/)

    const app = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf-8')
    // The unified right rail's Feed tab is the one place the FeedDrawer is mounted, and it
    // is embedded there: never a second, standalone drawer beside the rail.
    assert.equal((app.match(/<FeedDrawer\b/g) || []).length, 1, 'the FeedDrawer is mounted exactly once')
    assert.match(app.slice(app.indexOf('<FeedDrawer')), /^<FeedDrawer[\s\S]{0,400}?\bembedded\b/, 'and embedded in the rail')
    assert.ok(!/left_pct <= 10\) alerts\.push/.test(app), 'raw per-provider low quota must not be bannered')
    assert.ok(!/alertsCount=\{alerts\.length\}/.test(app), 'FeedButton alertsCount in App must exclude ops notices')

    const homeView = readFileSync(fileURLToPath(new URL('../src/views/HomeView.tsx', import.meta.url)), 'utf-8')
    assert.ok(!/alertsCount=\{alerts\.length\}/.test(homeView), 'FeedButton alertsCount in HomeView must exclude ops notices')
    assert.match(homeView, /splitFeedAlerts\(alerts\)\.blockers\.length/)
  })
})

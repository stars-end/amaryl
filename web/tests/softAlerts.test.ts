import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  applyOptimisticResolve,
  buildAlertInspectTarget,
  classifyAttentionTiers,
  formatAlertRelativeAge,
  formatAlertSource,
  reconcileOptimisticResolved,
  rollbackOptimisticResolve,
  visibleSoftAlerts,
} from '../src/hooks/softAlertModel.ts'
import type { QueueItem, SoftAlert } from '../src/types.ts'

function sampleAlert(overrides: Partial<SoftAlert> = {}): SoftAlert {
  return {
    version: 1,
    key: 'stall:bd-example.1',
    severity: 'warn',
    status: 'active',
    source: 'worker-stall',
    repo: 'example-repo',
    bead: 'bd-example.1',
    summary: 'Worker stalled 18m on checkpoint replay',
    action: 'Inspect pane or nudge lead',
    created_at: '2026-12-08T22:00:00Z',
    updated_at: '2026-12-08T22:00:00Z',
    resolved_at: null,
    ttl_seconds: 86400,
    ...overrides,
  }
}

describe('Soft amber blocker alerts model & UI separation (bd-s4df6.816)', () => {
  it('separates red Needs You counts from soft amber blocker alert counts', () => {
    const needs: Array<Pick<QueueItem, 'id' | 'red_zone'>> = [
      { id: 'demo-g1', red_zone: 'PROD deploy gate' },
      { id: 'demo-111' },
    ]
    const alerts = [sampleAlert(), sampleAlert({ key: 'pool:slot-2', bead: '' })]
    const summary = classifyAttentionTiers(needs, alerts)
    assert.deepEqual(summary, {
      needsCount: 2,
      redZoneCount: 1,
      alertsCount: 2,
      hasNeeds: true,
      hasAlerts: true,
    })

    const onlyAlerts = classifyAttentionTiers([], alerts)
    assert.equal(onlyAlerts.needsCount, 0)
    assert.equal(onlyAlerts.hasNeeds, false)
    assert.equal(onlyAlerts.alertsCount, 2)
    assert.equal(onlyAlerts.hasAlerts, true)
  })

  it('supports optimistic resolve removal, error rollback, and SSE reconciliation', () => {
    const a1 = sampleAlert({ key: 'stall:bd-1' })
    const a2 = sampleAlert({ key: 'pool:vm-2', bead: '' })

    let resolved = new Set<string>()
    assert.deepEqual(
      visibleSoftAlerts([a1, a2], resolved).map((a) => a.key),
      ['stall:bd-1', 'pool:vm-2'],
    )

    // Optimistic removal hides resolved key immediately
    resolved = applyOptimisticResolve(resolved, 'stall:bd-1')
    assert.deepEqual(
      visibleSoftAlerts([a1, a2], resolved).map((a) => a.key),
      ['pool:vm-2'],
    )

    // Rollback on API failure restores visibility
    const rolledBack = rollbackOptimisticResolve(resolved, 'stall:bd-1')
    assert.deepEqual(
      visibleSoftAlerts([a1, a2], rolledBack).map((a) => a.key),
      ['stall:bd-1', 'pool:vm-2'],
    )

    // Reconcile preserves in-flight or still-present server keys and drops settled keys
    const inFlight = new Set(['pool:vm-2'])
    const merged = new Set(['stall:bd-1', 'pool:vm-2'])
    const afterStaleSnap = reconcileOptimisticResolved(merged, [a1, a2], inFlight)
    assert.deepEqual(Array.from(afterStaleSnap).sort(), ['pool:vm-2', 'stall:bd-1'])

    const afterSettledSnap = reconcileOptimisticResolved(merged, [a2], new Set())
    assert.deepEqual(Array.from(afterSettledSnap), ['pool:vm-2'])
  })

  it('routes Bead chips to IssueDetailModal and formats source pills & relative ages', () => {
    assert.deepEqual(buildAlertInspectTarget(sampleAlert({ bead: 'demo-105' })), {
      kind: 'bead',
      issueId: 'demo-105',
    })
    assert.deepEqual(buildAlertInspectTarget(sampleAlert({ bead: '  ' })), {
      kind: 'feed',
      key: 'stall:bd-example.1',
    })

    assert.equal(formatAlertSource(sampleAlert({ repo: 'atlas-core', source: 'worker-stall' })), 'atlas-core · worker-stall')
    assert.equal(formatAlertSource(sampleAlert({ repo: '', source: 'lead-agy' })), 'lead-agy')
    assert.equal(formatAlertSource(sampleAlert({ repo: '', source: '' })), 'Alert')

    const nowMs = Date.parse('2026-12-08T22:18:00Z')
    assert.equal(formatAlertRelativeAge('2026-12-08T22:17:45Z', nowMs), 'now')
    assert.equal(formatAlertRelativeAge('2026-12-08T22:00:00Z', nowMs), '18m')
    assert.equal(formatAlertRelativeAge('2026-12-08T20:00:00Z', nowMs), '2h')
    assert.equal(formatAlertRelativeAge('2026-12-06T22:00:00Z', nowMs), '2d')
  })

  it('enforces Red-vs-Amber separation and FeedDrawer section ordering in UI source contracts', () => {
    const feedDrawer = readFileSync(fileURLToPath(new URL('../src/shell/FeedDrawer.tsx', import.meta.url)), 'utf-8')
    const homeView = readFileSync(fileURLToPath(new URL('../src/views/HomeView.tsx', import.meta.url)), 'utf-8')
    const sessionCanvas = readFileSync(fileURLToPath(new URL('../src/sessions/SessionCanvas.tsx', import.meta.url)), 'utf-8')
    const feedButton = readFileSync(fileURLToPath(new URL('../src/shell/FeedButton.tsx', import.meta.url)), 'utf-8')
    const apiTs = readFileSync(fileURLToPath(new URL('../src/api.ts', import.meta.url)), 'utf-8')
    const badgeTsx = readFileSync(fileURLToPath(new URL('../src/components/ui/badge.tsx', import.meta.url)), 'utf-8')

    // FeedDrawer orders Blockers & Alerts directly below Needs you and above Holds & Stuck / Recently done
    const needsIdx = feedDrawer.indexOf('aria-label="Needs you"')
    const blockersIdx = feedDrawer.indexOf('aria-label="Blockers and alerts"')
    const holdsIdx = feedDrawer.indexOf('aria-label="Stuck deliveries and review holds"')
    const recentIdx = feedDrawer.indexOf('aria-label="Recently done"')
    assert.ok(needsIdx > 0 && blockersIdx > needsIdx && holdsIdx > blockersIdx && recentIdx > holdsIdx)

    assert.match(feedDrawer, /sb-badge--amber/)
    assert.match(feedDrawer, /onOpenDetail\(al\.bead\)/)
    assert.match(feedDrawer, /onResolveAlert/)
    assert.match(feedDrawer, /Suggested:/)

    assert.match(homeView, /home-alerts-strip/)
    assert.match(homeView, /home-ops-strip/)
    assert.match(homeView, /pulse-ops-btn/)
    assert.match(homeView, /onResolveAlert/)
    assert.match(homeView, /Inspect/)

    assert.match(sessionCanvas, /sb-dot--risk/)
    assert.match(sessionCanvas, /feed-alerts-badge/)
    assert.match(feedButton, /feed-alerts-badge/)
    assert.match(feedButton, /sb-dot--attn/)

    assert.match(badgeTsx, /risk:\s*[\r\n\s]*'[^']*var\(--risk-border\)[^']*text-destructive/)
    assert.match(badgeTsx, /attn:\s*[\r\n\s]*'[^']*var\(--attn-border\)[^']*var\(--color-attn\)/)
    assert.match(sessionCanvas, /oc-decisions[^"]*var\(--risk-border\)[^"]*text-destructive/)

    assert.match(apiTs, /export async function fetchAlerts/)
    assert.match(apiTs, /export async function resolveAlert/)
    assert.match(apiTs, /\/api\/alerts\/\$\{encodeURIComponent\(cleanKey\)\}\/resolve/)
  })
})

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildSignalFeed } from '../src/shell/feedModel.ts'
import type { BoardResponse, FleetPoolHost, FleetTimelineItem, ReviewTarget } from '../src/types.ts'
import {
  countTimelineByCategory,
  filterFleetTimeline,
  formatCuBalance,
  hostTimestamps,
  poolHostTone,
  summarizePool,
  timelineCategoryLabel,
} from '../src/views/fleetModel.ts'

describe('buildSignalFeed real timestamp ordering (bd-5khg4.5)', () => {
  it('uses parsed created_at timestamps and assigns ts=0 to undated items so they never outrank real events', () => {
    const nowMs = Date.now()
    const thirtyMinAgo = new Date(nowMs - 30 * 60_000).toISOString()
    const twoHoursAgo = new Date(nowMs - 120 * 60_000).toISOString()
    const board = {
      focus_title: 'IN PROGRESS',
      focus_mode: 'in_progress_fallback',
      leads_mode: 'roster',
      focus_now: [],
      leads: [],
      specs: [],
      triage: [],
      triage_old: [],
      triage_cap: 5,
      closed: [
        {
          id: 'bd-closed-1',
          title: 'Shipped recent item',
          closed_at: thirtyMinAgo,
          age: '30m',
        },
      ],
      activity: [
        {
          id: 'act-undated-1',
          time: '',
          created_at: null,
          author_display: 'lead-a',
          author_lead: 'lead-a',
          issue_lead: 'lead-a',
          issue_id: 'bd-old-undated',
          kind: 'Result',
          detail: 'OUTCOME: first undated legacy note',
        },
        {
          id: 'act-real-2h',
          time: '2h',
          created_at: twoHoursAgo,
          author_display: 'lead-b',
          author_lead: 'lead-b',
          issue_lead: 'lead-b',
          issue_id: 'bd-real-2h',
          kind: 'Result',
          detail: 'OUTCOME: verified 2h ago',
        },
        {
          id: 'act-undated-2',
          time: '',
          created_at: 'not-a-timestamp',
          author_display: 'lead-c',
          author_lead: 'lead-c',
          issue_lead: 'lead-c',
          issue_id: 'bd-bad-date',
          kind: 'Result',
          detail: 'OUTCOME: second undated legacy note',
        },
      ],
      all_issues: [],
      lanes: [],
      internals: { version: '0.1', demo: false },
      as_of: thirtyMinAgo,
    } as unknown as BoardResponse

    const targets: ReviewTarget[] = [
      {
        target_name: 'lead-a:agy',
        window_label: 'lead-a',
        block_id: 'acp:lead-a:agy',
        app: 'antigravity',
        state: 'idle',
        delivery_mode: 'agy-acp',
        updated_at: '',
        last_preview: 'Undated agy reply should not jump above dated events',
      },
    ]

    const feed = buildSignalFeed(board, targets, new Set())
    assert.deepEqual(
      feed.map((item) => item.issueId || item.targetName),
      ['bd-closed-1', 'bd-real-2h', 'lead-a:agy', 'bd-old-undated', 'bd-bad-date'],
    )
    assert.equal(feed[2].ts, 0)
    assert.equal(feed[3].ts, 0)
    assert.equal(feed[4].ts, 0)
  })
})

describe('FleetView model helpers (bd-5khg4.10)', () => {
  it('computes host tones, CU balances, pool summaries, and Pacific Time host stamps', () => {
    assert.equal(poolHostTone({ state: 'ACTIVE', healthy: true }), 'live')
    assert.equal(poolHostTone({ state: 'ACTIVE', healthy: false }), 'attn')
    assert.equal(poolHostTone({ state: 'DRAINING', healthy: true }), 'attn')
    assert.equal(poolHostTone({ state: 'STOPPED', healthy: false }), 'muted')

    assert.equal(formatCuBalance(1599.58, 100), '1599.6 CU (floor 100)')
    assert.equal(formatCuBalance(null), '')

    assert.equal(
      summarizePool({
        configured: true,
        available: true,
        backend: 'colab',
        auto_boot: true,
        cu_balance: 1599.58,
        cu_floor: 100,
        max_vms: 3,
        max_workers_per_host: 4,
        failover_order: ['colab'],
        updated_at: '',
        active_count: 1,
        draining_count: 1,
        stopped_count: 1,
        total_active_workers: 3,
        hosts: [],
        events: [],
      }),
      '2/3 active VMs · 1 draining · 3 workers · 1599.6 CU',
    )

    const host: FleetPoolHost = {
      name: 'worker-1',
      slot: 1,
      backend: 'colab',
      state: 'STOPPED',
      healthy: false,
      active_workers: 0,
      max_workers: 4,
      born_at: '2026-12-07T23:20:20Z',
      drain_at: '',
      stopped_at: '2026-12-08T01:24:09Z',
      idle_since: '',
      last_checked_at: '',
      stop_reason: 'idle_timeout',
      last_error: '',
    }
    const stamps = hostTimestamps(host, new Date('2026-12-08T02:00:00Z'))
    assert.equal(stamps.length, 2)
    assert.equal(stamps[0].label, 'Born')
    assert.ok(stamps[0].text.includes('PT'))
    assert.ok(stamps[0].tooltip.includes('PST'))
    assert.equal(stamps[1].label, 'Stopped')
    assert.ok(stamps[1].text.includes('5:24 PM PT'))
  })

  it('filters unified timeline by category and search text and summarizes counts', () => {
    const items: FleetTimelineItem[] = [
      {
        id: '1',
        category: 'worker_pool',
        kind: 'vm_stop',
        title: 'worker-1 stopped (idle_timeout)',
        detail: 'colab · slot 1',
        actor: 'worker-1',
        target: '',
        bead_id: '',
        tone: 'warn',
        at: '2026-12-08T01:24:09Z',
      },
      {
        id: '2',
        category: 'acp',
        kind: 'turn_complete',
        title: 'amaryl · agy: turn complete',
        detail: 'PR merged',
        actor: 'agy',
        target: 'amaryl:agy',
        bead_id: 'bd-5khg4.5',
        tone: 'accent',
        at: '2026-12-08T01:20:00Z',
      },
      {
        id: '3',
        category: 'delivery',
        kind: 'delivery_delivered',
        title: 'Answer delivery delivered: bd-99',
        detail: 'prompted',
        actor: 'amaryl',
        target: '',
        bead_id: 'bd-99',
        tone: 'live',
        at: '2026-12-08T01:15:00Z',
      },
    ]

    assert.deepEqual(countTimelineByCategory(items), {
      all: 3,
      worker_pool: 1,
      acp: 1,
      delivery: 1,
      automation: 0,
    })
    assert.equal(filterFleetTimeline(items, 'worker_pool', '').length, 1)
    assert.equal(filterFleetTimeline(items, 'all', 'bd-5khg4.5')[0].id, '2')
    assert.equal(timelineCategoryLabel('worker_pool'), 'Pool')
  })
})

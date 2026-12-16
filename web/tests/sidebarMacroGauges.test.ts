import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildModelQualityRows,
  buildQuotaPoolMetrics,
  buildQuotaProviderRows,
  extractQuotaLockouts,
  modelQualityVisible,
  workerAttentionReason,
  workerNeedsSurface,
} from '../src/shell/sidebarRailModel.ts'
import type { EvalsResponse, UsageResponse, WorkerSession } from '../src/types.ts'

function evalsFixture(overrides: Partial<EvalsResponse> = {}): EvalsResponse {
  return {
    window: '24h',
    generated_at: '2026-12-16T00:00:00Z',
    cached: false,
    sources: {
      ledger: { configured: true, path: 'ledger.jsonl', row_count: 4 },
      routing: { configured: true, path: 'routing', files_scanned: 1 },
    },
    summary: {
      active_models: 3,
      worker_models: 2,
      lead_models: 1,
      total_calls: 400,
      total_errors: 12,
      error_rate: 0.03,
      total_beads: 4,
      merged_beads: 3,
      worker_first_pass_pct: 82,
      substantial_first_pass_pct: 80,
      median_ttft_ms: 1000,
      median_decode_tps: 100,
      canary_status: 'PASS',
      total_cost_usd: 0,
    },
    workers: [
      {
        model: 'prov-a/coder-a',
        beads: 10,
        clean_100_beads: 8,
        dominant_85_beads: 2,
        merged: 9,
        merge_rate: 0.9,
        first_pass_pct: 88,
        substantial_beads: 4,
        substantial_first_pass_pct: 80,
        rework_tax_avg: 0.2,
        ci_fail_rate: 0.1,
        regressions_7d: 0,
        med_merge_s: 100,
        ttft_p50_ms: 1000,
        decode_tps: 120,
        cache_hit_pct: 90,
        premature_stop_pct: 0,
        canary_verdict: 'PASS',
        graduation_ready: true,
      },
      {
        model: 'prov-b/coder-b',
        beads: 8,
        clean_100_beads: 5,
        dominant_85_beads: 2,
        merged: 6,
        merge_rate: 0.8,
        first_pass_pct: 72,
        substantial_beads: 3,
        substantial_first_pass_pct: 70,
        rework_tax_avg: 0.5,
        ci_fail_rate: 0.2,
        regressions_7d: 1,
        med_merge_s: 200,
        ttft_p50_ms: 2000,
        decode_tps: 90,
        cache_hit_pct: 80,
        premature_stop_pct: 5,
        canary_verdict: 'PASS',
        graduation_ready: false,
      },
    ],
    leads: [],
    telemetry: {
      overall: [
        {
          provider: 'prov-a',
          model: 'coder-a',
          role: 'all',
          roles: ['worker'],
          calls: 200,
          errors: 1,
          error_rate: 0.005,
          sessions: 12,
          ttft_p50_ms: 1000,
          ttft_p90_ms: 2000,
          decode_tps_p50: 120,
          decode_tps_mean: 110,
          cache_hit_pct: 90,
          input_tokens: 1000,
          output_tokens: 500,
          cached_tokens: 200,
          cost_usd: 0,
          series: [],
        },
        {
          provider: 'prov-b',
          model: 'coder-b',
          role: 'all',
          roles: ['worker'],
          calls: 150,
          errors: 6,
          error_rate: 0.04,
          sessions: 8,
          ttft_p50_ms: 2000,
          ttft_p90_ms: 3000,
          decode_tps_p50: 90,
          decode_tps_mean: 85,
          cache_hit_pct: 80,
          input_tokens: 800,
          output_tokens: 300,
          cached_tokens: 100,
          cost_usd: 0,
          series: [],
        },
        {
          provider: 'prov-c',
          model: 'lead-a',
          role: 'all',
          roles: ['lead'],
          calls: 50,
          errors: 0,
          error_rate: 0,
          sessions: 4,
          ttft_p50_ms: 500,
          ttft_p90_ms: 800,
          decode_tps_p50: 150,
          decode_tps_mean: 140,
          cache_hit_pct: 95,
          input_tokens: 400,
          output_tokens: 200,
          cached_tokens: 100,
          cost_usd: 0,
          series: [],
        },
      ],
      by_role: [],
    },
    ...overrides,
  } as EvalsResponse
}

function usageFixture(): UsageResponse {
  return {
    as_of: '2026-12-16T00:00:00Z',
    unit: 'left',
    gateway: {
      available: true,
      label: 'Gateway',
      gateway_alive: true,
      version: '1',
      providers: [
        {
          id: 'provider-one',
          label: 'Provider One',
          primary: true,
          windows: [
            { id: '5h', label: '5h', left_pct: 73, used_pct: 27 },
            { id: 'wk', label: 'Wk', left_pct: 22, used_pct: 78 },
          ],
        },
        {
          id: 'provider-two',
          label: 'Provider Two',
          primary: true,
          windows: [{ id: '5h', label: '5h', left_pct: 96, used_pct: 4 }],
        },
      ],
    },
    agy: {
      available: true,
      updated_at: '2026-12-16T00:00:00Z',
      stale: false,
      error: '',
      groups: [
        {
          id: 'gemini',
          label: 'Gemini',
          primary: true,
          windows: [{ id: '5h', label: '5h', left_pct: 8, used_pct: 92 }],
        },
      ],
    },
    compute: {
      host: {
        available: true,
        label: 'demo-host',
        memory: { available: true, used_gb: 10, free_gb: 22, total_gb: 32, used_pct: 33 },
        cpu: { available: true, load_1m: 1, load_5m: 1, load_15m: 1, cores: 12, used_pct: 15 },
        disk: { available: true, path: '/', used_gb: 1, free_gb: 1, total_gb: 2, used_pct: 50 },
        updated_at: '2026-12-16T00:00:00Z',
      },
      colab: {
        available: true,
        configured: true,
        cu_balance: 1599.5,
        cu_floor: 100,
        burn_24h: 18,
        active_vms: 1,
        draining_vms: 0,
        stopped_vms: 0,
        max_vms: 3,
        remote_active_workers: 2,
        remote_capacity: 4,
        max_capacity: 12,
      },
      cloudflare: {
        available: false,
        configured: false,
        workers_requests: 0,
        workers_errors: 0,
        workers_quota: 0,
        pct_used: 0,
        do_requests: 0,
        workflows_runs: 0,
      },
      sailbox: {
        available: false,
        configured: false,
        active_count: 0,
        total_count: 0,
        max_sandboxes: 0,
      },
    },
  } as UsageResponse
}

describe('worker collapse + attention surfacing', () => {
  it('surfaces only errored, stalled or needs-attention workers', () => {
    const workers = [
      { session_id: 'healthy', title: 'Healthy', active: true, session_url: '' },
      { session_id: 'perm', title: 'Perm', active: true, needs_attention: 'permission', session_url: '' },
      { session_id: 'stalled', title: 'Stalled', worker_state: 'stalled', session_url: '' },
      { session_id: 'failed', title: 'Failed', worker_state: 'failed', session_url: '' },
      { session_id: 'done', title: 'Done', active: false, session_url: '' },
    ] as WorkerSession[]
    assert.deepEqual(workers.filter(workerNeedsSurface).map((w) => w.session_id), ['perm', 'stalled', 'failed'])
    assert.equal(workerAttentionReason(workers[1]), 'perm')
    assert.equal(workerAttentionReason(workers[2]), 'stalled')
    assert.equal(workerNeedsSurface(workers[0]), false)
    assert.equal(workerNeedsSurface(workers[4]), false)
  })
})

describe('Model quality (24h) micro-card model', () => {
  it('builds up to four glanceable rows, with first-pass/error metrics and amber regression/error flags', () => {
    const rows = buildModelQualityRows(evalsFixture())
    assert.equal(rows.length, 3)
    assert.equal(rows[0].label, 'coder-a')
    assert.equal(rows[0].metricKind, 'first-pass')
    assert.equal(rows[0].metricText, '88% pass')
    assert.equal(rows[0].tone, 'live')

    const risky = rows.find((r) => r.label === 'coder-b')
    assert.ok(risky)
    assert.equal(risky?.tone, 'attn')
    assert.equal(risky?.regressions, 1)

    const lead = rows.find((r) => r.label === 'lead-a')
    assert.ok(lead)
    assert.equal(lead?.role, 'lead')
    assert.equal(lead?.metricKind, 'error-rate')
    assert.equal(lead?.metricText, '0.0% err')
    assert.ok(rows.length <= 4)
    assert.equal(buildModelQualityRows(evalsFixture(), 2).length, 2)
  })

  it('hides when unconfigured, empty, or missing; supports worker scorecards without telemetry', () => {
    assert.equal(modelQualityVisible(null), false)
    const unconfigured = evalsFixture({
      sources: {
        ledger: { configured: false, path: '', row_count: 0 },
        routing: { configured: false, path: '', files_scanned: 0 },
      },
    })
    assert.equal(modelQualityVisible(unconfigured), false)
    assert.equal(
      modelQualityVisible(
        evalsFixture({
          telemetry: { overall: [], by_role: [] },
          workers: [],
        }),
      ),
      false,
    )
    const scorecardOnly = buildModelQualityRows(
      evalsFixture({ telemetry: { overall: [], by_role: [] } }),
    )
    assert.equal(scorecardOnly.length, 2)
    assert.equal(scorecardOnly[0].metricText, '88% pass')
    assert.equal(modelQualityVisible(evalsFixture({ telemetry: { overall: [], by_role: [] }, workers: [] })), false)
  })

  it('does not hardcode provider names: arbitrary payload providers render generically', () => {
    const data = evalsFixture()
    data.telemetry.overall = [
      {
        ...data.telemetry.overall[0],
        provider: 'acme',
        model: 'generic-model',
      },
    ]
    const rows = buildModelQualityRows(data)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].label, 'generic-model')
    assert.equal(rows[0].provider, 'acme')
  })
})

describe('Quota & pool model', () => {
  it('renders every active provider from the usage payload generically', () => {
    const usage = usageFixture()
    const rows = buildQuotaProviderRows(usage)
    assert.deepEqual(
      rows.map((r) => [r.key, r.label]),
      [
        ['gateway:provider-one', 'Provider One'],
        ['gateway:provider-two', 'Provider Two'],
        ['agy:gemini', 'Gemini'],
      ],
    )
    assert.equal(rows[0].windowsText, '5h 73% · Wk 22%')
    assert.equal(rows[0].tightestPct, 22)
    assert.equal(rows[0].tone, 'attn')
    assert.equal(rows[2].tone, 'risk')

    // Payload with a different provider set renders only that set.
    usage.gateway.providers = [
      { id: 'x', label: 'X Provider', primary: true, windows: [{ id: '5h', label: '5h', left_pct: 100, used_pct: 0 }] },
    ]
    usage.agy.groups = []
    assert.deepEqual(buildQuotaProviderRows(usage).map((r) => r.label), ['X Provider'])
    assert.deepEqual(buildQuotaProviderRows(null), [])
  })

  it('summarises Colab CU, active/max slots and host RAM/CPU, degrading gracefully', () => {
    const m = buildQuotaPoolMetrics(usageFixture())
    assert.equal(m.host.label, 'demo-host')
    assert.equal(m.host.memoryPct, 33)
    assert.equal(m.host.cpuPct, 15)
    assert.equal(m.host.memoryText, '33% · 22G free')
    assert.equal(m.colab.cuText, '1600 CU')
    assert.equal(m.colab.slotsText, '2 / 4 slots')
    assert.equal(m.colab.slotsActive, 2)
    assert.equal(m.colab.slotsMax, 4)
    assert.equal(m.colab.slotsTone, 'live')

    const empty = buildQuotaPoolMetrics(null)
    assert.equal(empty.host.label, 'Host')
    assert.equal(empty.host.memoryPct, null)
    assert.equal(empty.host.memoryText, 'n/a')
    assert.equal(empty.colab.cuText, 'Not set')
    assert.equal(empty.colab.slotsText, 'n/a')
  })

  it('reads active quota lockouts from gateway.limit_notices and skips gracefully when absent', () => {
    const usage = usageFixture()
    assert.deepEqual(extractQuotaLockouts(usage), { count: 0, labels: [] })

    const notice = {
      provider: 'prov-a',
      model: 'model-a',
      why: 'quota lockout: 429 rate limit',
      status: 'active',
      until: '2026-12-16T05:00:00Z',
    }
    const withNotices = {
      ...usage,
      gateway: { ...usage.gateway, limit_notices: [notice] },
    }
    const parsed = extractQuotaLockouts(withNotices, Date.parse('2026-12-16T00:00:00Z'))
    assert.equal(parsed.count, 1)
    assert.deepEqual(parsed.labels, ['prov-a/model-a'])

    // Demo-shaped payload also mirrors the same notice in capacity.lockouts; deduped, never doubled.
    const demo = {
      ...withNotices,
      capacity: {
        window: '24h',
        available: true,
        configured: true,
        files_scanned: 1,
        providers: [],
        lockouts: [notice],
        burn_pace: null,
      },
    }
    assert.equal(extractQuotaLockouts(demo, Date.parse('2026-12-16T00:00:00Z')).count, 1)

    // Falls back to capacity.lockouts when the gateway field is absent.
    const capacityOnly = {
      ...usage,
      capacity: { ...demo.capacity, lockouts: [notice] },
    }
    assert.equal(extractQuotaLockouts(capacityOnly, Date.parse('2026-12-16T00:00:00Z')).count, 1)

    // Expired, inactive or email-leaking notices are dropped.
    const stale = {
      ...usage,
      gateway: {
        ...usage.gateway,
        limit_notices: [
          { ...notice, until: '2020-01-01T00:00:00Z' },
          { ...notice, provider: 'prov-b', status: 'resolved' },
          { ...notice, provider: 'someone@example.com' },
        ],
      },
    }
    assert.equal(extractQuotaLockouts(stale, Date.parse('2026-12-16T00:00:00Z')).count, 0)
    assert.equal(extractQuotaLockouts(null).count, 0)
  })
})

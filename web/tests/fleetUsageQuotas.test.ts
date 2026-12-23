import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { parseHash, routeHash } from '../src/app/route.ts'
import type { UsageResponse } from '../src/types.ts'
import {
  buildPopoverMicroBars,
  cloudflareTone,
  colabTone,
  formatCacheAge,
  formatCompactCount,
  hostResourceTone,
  llmQuotaTone,
  sailboxTone,
  summarizeLogins,
} from '../src/views/fleetUsageModel.ts'

describe('Fleet sub-tab hash routing (#/fleet?tab=usage) (bd-5khg4.19)', () => {
  it('parses and serializes #/fleet and #/fleet?tab=usage cleanly', () => {
    assert.deepEqual(parseHash('#/fleet'), { name: 'fleet', tab: 'activity' })
    assert.deepEqual(parseHash('#/fleet?tab=activity'), { name: 'fleet', tab: 'activity' })
    assert.deepEqual(parseHash('#/fleet?tab=usage'), { name: 'fleet', tab: 'usage' })
    assert.deepEqual(parseHash('#/fleet?tab=unknown'), { name: 'fleet', tab: 'activity' })

    assert.equal(routeHash({ name: 'fleet' }), '#/fleet')
    assert.equal(routeHash({ name: 'fleet', tab: 'activity' }), '#/fleet')
    assert.equal(routeHash({ name: 'fleet', tab: 'usage' }), '#/fleet?tab=usage')
  })
})

describe('Tier 1 4-bar exception color thresholds & fallback formatting (bd-5khg4.19)', () => {
  it('classifies host, colab, cloudflare, sailbox, and LLM thresholds accurately', () => {
    assert.equal(hostResourceTone(45, true), 'live')
    assert.equal(hostResourceTone(70, true), 'attn')
    assert.equal(hostResourceTone(85, true), 'risk')
    assert.equal(hostResourceTone(20, false), 'muted')

    assert.equal(colabTone(1200, 150, true), 'live')
    assert.equal(colabTone(280, 150, true), 'attn')
    assert.equal(colabTone(150, 150, true), 'risk')
    assert.equal(colabTone(90, 150, true), 'risk')
    assert.equal(colabTone(null, 150, true), 'muted')

    assert.equal(cloudflareTone(25, true, false), 'live')
    assert.equal(cloudflareTone(72, true, false), 'attn')
    assert.equal(cloudflareTone(92, true, false), 'risk')
    assert.equal(cloudflareTone(10, false, false), 'muted')

    assert.equal(sailboxTone(2, 10, true, false, false), 'live')
    assert.equal(sailboxTone(8, 10, true, false, false), 'attn')
    assert.equal(sailboxTone(10, 10, true, false, false), 'risk')
    assert.equal(sailboxTone(1, 10, false, false, false), 'muted')

    assert.equal(llmQuotaTone(70), 'live')
    assert.equal(llmQuotaTone(25), 'attn')
    assert.equal(llmQuotaTone(10), 'risk')
  })

  it('builds 4 tight micro-bars with healthy colors and clean unconfigured fallbacks', () => {
    const healthyUsage: UsageResponse = {
      as_of: '2026-12-08T12:00:00Z',
      unit: 'left',
      gateway: { available: true, gateway_alive: true, version: '1.0', providers: [] },
      agy: { available: true, updated_at: '2026-12-08T12:00:00Z', stale: false, error: '', groups: [] },
      compute: {
        host: {
          available: true,
          label: 'build-box',
          memory: { available: true, used_gb: 10.6, free_gb: 21.4, total_gb: 32.0, used_pct: 33 },
          cpu: { available: true, load_1m: 1.5, load_5m: 1.2, load_15m: 1.0, cores: 12, used_pct: 13 },
          disk: { available: true, path: '/', used_gb: 180, free_gb: 320, total_gb: 500, used_pct: 36 },
          updated_at: '2026-12-08T12:00:00Z',
        },
        colab: {
          available: true,
          configured: true,
          cu_balance: 1599.6,
          cu_floor: 150,
          burn_24h: 24.4,
          active_vms: 1,
          draining_vms: 0,
          stopped_vms: 1,
          max_vms: 3,
          remote_active_workers: 2,
          remote_capacity: 4,
          max_capacity: 12,
        },
        cloudflare: {
          available: true,
          configured: true,
          workers_requests: 1_420_000,
          workers_errors: 12,
          workers_quota: 10_000_000,
          pct_used: 14.2,
          do_requests: 84_500,
          workflows_runs: 120,
        },
        sailbox: {
          available: true,
          configured: true,
          active_count: 2,
          total_count: 4,
          max_sandboxes: 10,
          runs_24h: 7,
        },
      },
    }

    const bars = buildPopoverMicroBars(healthyUsage)
    assert.equal(bars.length, 4)
    assert.deepEqual(
      bars.map((b) => [b.id, b.label, b.tone]),
      [
        ['host', 'build-box RAM', 'live'],
        ['colab', 'Colab CU', 'live'],
        ['cloudflare', 'CF Workers', 'live'],
        ['sailbox', 'Sailbox', 'live'],
      ],
    )
    assert.equal(bars[0].valueText, '33% · 21.4G free')
    assert.equal(bars[1].valueText, '1600 CU · -24/d')
    assert.equal(bars[2].valueText, '1.4M (14%)')
    assert.equal(bars[3].valueText, '2 active · 7 runs')

    const fallbackUsage: UsageResponse = {
      as_of: '2026-12-08T12:00:00Z',
      unit: 'left',
      gateway: { available: false, gateway_alive: false, version: '', providers: [] },
      agy: { available: false, updated_at: '', stale: false, error: '', groups: [] },
      compute: {
        host: {
          available: false,
          label: 'Host',
          memory: { available: false, free_gb: 0, total_gb: 0, used_pct: 0 },
          cpu: { available: false, load_1m: 0, load_5m: 0, load_15m: 0, cores: 1, used_pct: 0 },
          disk: { available: false, path: '/', used_gb: 0, free_gb: 0, total_gb: 0, used_pct: 0 },
          updated_at: '',
        },
        colab: {
          available: false,
          configured: false,
          reason: 'state_not_found',
          cu_balance: null,
          cu_floor: 150,
          burn_24h: null,
          active_vms: 0,
          draining_vms: 0,
          stopped_vms: 0,
          max_vms: 0,
          remote_active_workers: 0,
          remote_capacity: 0,
          max_capacity: 0,
        },
        cloudflare: {
          available: false,
          configured: false,
          reason: 'credentials_not_configured',
          workers_requests: 0,
          workers_errors: 0,
          workers_quota: 10_000_000,
          pct_used: 0,
          do_requests: 0,
          workflows_runs: 0,
        },
        sailbox: {
          available: false,
          configured: false,
          reason: 'key_not_configured',
          active_count: 0,
          total_count: 0,
          max_sandboxes: 10,
        },
      },
    }

    const mutedBars = buildPopoverMicroBars(fallbackUsage)
    assert.deepEqual(
      mutedBars.map((b) => [b.label, b.valueText, b.tone]),
      [
        ['Host RAM', 'Unavailable', 'muted'],
        ['Colab CU', 'Not set', 'muted'],
        ['CF Workers', 'Not set', 'muted'],
        ['Sailbox', 'No key', 'muted'],
      ],
    )
  })

  it('formats compact counts and cache ages cleanly', () => {
    assert.equal(formatCompactCount(950), '950')
    assert.equal(formatCompactCount(84_500), '84.5K')
    assert.equal(formatCompactCount(1_420_000), '1.4M')
    assert.equal(formatCompactCount(12_000_000), '12M')

    const nowMs = Date.parse('2026-12-08T12:10:00Z')
    assert.equal(formatCacheAge('2026-12-08T12:09:40Z', nowMs), 'just now')
    assert.equal(formatCacheAge('2026-12-08T12:05:00Z', nowMs), '5m ago')
    assert.equal(formatCacheAge('2026-12-08T10:10:00Z', nowMs), '2h ago')
    assert.equal(formatCacheAge('', nowMs), '')
  })
})

describe('Compact Logins summary & degraded-only expansion (bd-5khg4.19)', () => {
  it('collapses when all logins are healthy and auto-expands only when degraded', () => {
    const allOk = summarizeLogins({
      healthy_count: 4,
      total_count: 4,
      degraded: [],
      items: [
        { id: 'agy', label: 'agy', account: 'founder@example.com', healthy: true, status: 'healthy' },
        { id: 'opencode', label: 'OpenCode', account: 'v2.4.0', healthy: true, status: 'healthy' },
        { id: 'gw:claude', label: 'Claude', account: 'founder@example.com', healthy: true, status: 'healthy' },
        { id: 'gw:openai', label: 'OpenAI', account: 'active', healthy: true, status: 'healthy' },
      ],
    })
    assert.equal(allOk.text, 'Logins · 4/4 healthy')
    assert.equal(allOk.tone, 'live')
    assert.equal(allOk.hasDegraded, false)
    assert.equal(allOk.autoExpand, false)

    const oneDegraded = summarizeLogins({
      healthy_count: 3,
      total_count: 4,
      degraded: [
        {
          id: 'agy',
          label: 'agy',
          account: 'alpha@example.com',
          healthy: false,
          status: 'drift',
          detail: 'Multiple agy accounts',
        },
      ],
      items: [
        {
          id: 'agy',
          label: 'agy',
          account: 'alpha@example.com',
          healthy: false,
          status: 'drift',
          detail: 'Multiple agy accounts',
        },
        { id: 'opencode', label: 'OpenCode', account: 'v2.4.0', healthy: true, status: 'healthy' },
        { id: 'gw:claude', label: 'Claude', account: 'founder@example.com', healthy: true, status: 'healthy' },
        { id: 'gw:openai', label: 'OpenAI', account: 'active', healthy: true, status: 'healthy' },
      ],
    })
    assert.equal(oneDegraded.text, 'Logins · 3/4 (1 degraded)')
    assert.equal(oneDegraded.tone, 'attn')
    assert.equal(oneDegraded.hasDegraded, true)
    assert.equal(oneDegraded.autoExpand, true)

    const empty = summarizeLogins(null)
    assert.equal(empty.text, 'Logins · none detected')
    assert.equal(empty.tone, 'muted')
    assert.equal(empty.autoExpand, false)
  })

  it('never renders an email address from a login row account or detail', () => {
    const summary = summarizeLogins({
      healthy_count: 2,
      total_count: 3,
      degraded: [
        {
          id: 'gw:openai',
          label: 'OpenAI',
          account: 'openai.login@example.com',
          healthy: false,
          status: 'expired',
          detail: 'token for openai.login@example.com expired',
        },
      ],
      items: [
        {
          id: 'agy',
          label: 'agy',
          account: 'alpha@example.com',
          healthy: true,
          status: 'healthy',
          detail: 'signed in as alpha@example.com',
        },
        { id: 'gw:claude', label: 'Claude', account: 'claude.login@example.com', healthy: true, status: 'healthy' },
        {
          id: 'gw:openai',
          label: 'OpenAI',
          account: 'openai.login@example.com',
          healthy: false,
          status: 'expired',
          detail: 'token for openai.login@example.com expired',
        },
      ],
    })
    const dump = JSON.stringify(summary)
    assert.equal(dump.includes('@'), false)
    assert.equal(/example\.com/i.test(dump), false)
    assert.equal(summary.items[0].account, 'signed in')
    assert.equal(summary.items[1].account, 'active')
    assert.equal(summary.items[2].account, 'active')
    assert.equal(/example\.com/i.test(summary.items[2].detail), false)
    assert.equal(summary.tone, 'attn')
    assert.equal(summary.autoExpand, true)
  })

  it('replaces an email label with a safe non-email fallback consistent with the row', () => {
    const summary = summarizeLogins({
      healthy_count: 2,
      total_count: 4,
      degraded: [],
      items: [
        { id: 'agy', label: 'agy', account: 'signed in', healthy: true, status: 'healthy' },
        { id: 'gw:claude', label: 'Claude', account: 'active', healthy: true, status: 'healthy' },
        {
          id: 'gw:openai',
          label: 'provider.login@example.com',
          account: 'active',
          healthy: true,
          status: 'healthy',
        },
        {
          id: '',
          label: 'another.login@example.com',
          account: 'signed in',
          healthy: true,
          status: 'healthy',
        },
      ],
    })
    const dump = JSON.stringify(summary)
    assert.equal(dump.includes('@'), false)
    assert.equal(/example\.com/i.test(dump), false)
    assert.equal(summary.items[0].label, 'agy')
    assert.equal(summary.items[1].label, 'Claude')
    assert.equal(summary.items[2].label, 'openai')
    assert.equal(summary.items[3].label, 'Login')
    assert.equal(summary.items[2].account, 'active')
  })
})

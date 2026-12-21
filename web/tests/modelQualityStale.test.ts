/**
 * Model quality (24h) local-fetch path: when `/api/evals` fails after a prior
 * snapshot, the card keeps the last snapshot and shows a subtle stale indicator
 * whose title carries the snapshot age. A later successful refresh clears it.
 *
 * Rendered for real under linkedom with mocked fetch and a captured polling
 * interval, so no browser is needed.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { installDomGlobals } from './helpers/installDom.ts'
import { loadTsx } from './helpers/loadTsx.ts'
import type { EvalsResponse } from '../src/types.ts'

installDomGlobals()
const doc = globalThis.document as Document & { visibilityState?: string }
Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true })
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React
const { ModelQualityCard } = (await loadTsx('src/shell/ModelQualityCard.tsx')) as {
  ModelQualityCard: (p: never) => unknown
}

const originalFetch = globalThis.fetch
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
let intervalFn: (() => unknown) | null = null

function installIntervalCapture(): void {
  intervalFn = null
  globalThis.setInterval = ((fn: () => unknown) => {
    intervalFn = fn
    return 1 as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval
  globalThis.clearInterval = (() => {}) as typeof clearInterval
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    statusText: status === 200 ? 'OK' : 'Internal Server Error',
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function evalsPayload(generatedAt: string, calls: number): EvalsResponse {
  return {
    window: '24h',
    generated_at: generatedAt,
    cached: false,
    sources: {
      ledger: { configured: true, path: 'ledger.jsonl', row_count: 1, total_rows: 1 },
      summary: { configured: false, used: false, path: '', schema_version: 2, generated_at: generatedAt, fallback_reason: null },
      routing: { configured: false, path: '', files_scanned: 0 },
    },
    summary: {
      active_models: 1,
      worker_models: 1,
      lead_models: 0,
      total_calls: calls,
      total_errors: 0,
      error_rate: 0,
      total_beads: 5,
      merged_beads: 5,
      worker_first_pass_pct: 88,
      substantial_first_pass_pct: 88,
      median_ttft_ms: 900,
      median_decode_tps: 120,
      canary_status: 'PASS',
      total_cost_usd: 0,
      first_pass_pending: 0,
    },
    workers: [
      {
        model: 'acme/coder',
        repo: null,
        beads: 5,
        clean_100_beads: 4,
        dominant_85_beads: 1,
        merged: 5,
        merge_rate: 1,
        first_pass_pct: 88,
        substantial_beads: 4,
        substantial_merged: 4,
        substantial_first_pass_pct: 88,
        rework_tax_avg: 0,
        first_pass_pending: 0,
        ci_fail_rate: 0,
        ci_red_runs_total: 0,
        ci_pending: 0,
        regressions_7d: 0,
        regressions_pending: 0,
        med_merge_s: 600,
        ttft_p50_ms: 900,
        decode_tps: 120,
        cache_hit_pct: 80,
        premature_stop_pct: 0,
        canary_verdict: 'PASS',
        graduation_ready: false,
      },
    ],
    workers_by_repo: [],
    leads: [],
    telemetry: {
      overall: [
        {
          provider: 'acme',
          model: 'coder',
          role: 'all',
          roles: ['worker'],
          calls,
          errors: 0,
          error_rate: 0,
          sessions: 1,
          ttft_p50_ms: 900,
          ttft_p90_ms: 1500,
          decode_tps_p50: 120,
          decode_tps_mean: 110,
          cache_hit_pct: 80,
          input_tokens: 1000,
          output_tokens: 500,
          cached_tokens: 800,
          cost_usd: 0,
          avg_tokens_per_turn: 900,
          series: [],
        },
      ],
      by_role: [],
    },
    coverage_banners: [],
    weekly_report: null,
    founder_questions: [],
    founder_questions_cap: 5,
    founder_questions_deferred_count: 0,
    behavioral_findings: null,
    pairing: null,
    coverage: null,
    projection_warnings: [],
  } as unknown as EvalsResponse
}

const mounted: Array<{ root: { unmount: () => void }; container: HTMLElement }> = []

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function waitFor<T>(read: () => T | null, label: string, attempts = 40): Promise<T> {
  for (let i = 0; i < attempts; i += 1) {
    const value = read()
    if (value) return value
    await flush(5)
  }
  assert.fail(`timed out waiting for ${label}`)
}

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, container } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  globalThis.fetch = originalFetch
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
  intervalFn = null
})

describe('Model quality card: stale snapshot indicator', () => {
  it('keeps the last snapshot and shows stale with snapshot age in the title after a failed refresh', async () => {
    installIntervalCapture()
    let fail = false
    let calls = 0
    const generatedAt = new Date(Date.now() - 5 * 60_000).toISOString()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (!url.includes('/api/evals')) throw new Error(`unexpected fetch ${url}`)
      calls += 1
      if (fail) return jsonResponse(500, { detail: 'evals unavailable' })
      return jsonResponse(200, evalsPayload(generatedAt, calls))
    }) as typeof fetch

    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container)
    mounted.push({ root, container })
    await act(async () => {
      root.render(React.createElement(ModelQualityCard as never, { onOpenModelEvals: () => {} } as never))
    })
    await waitFor(() => container.querySelector('[data-testid="model-quality-row"]'), 'initial rows')
    assert.equal(container.querySelectorAll('[data-testid="model-quality-row"]').length, 1)
    assert.equal(container.querySelector('[data-testid="model-quality-stale"]'), null)
    assert.match(container.textContent || '', /88% 1st-pass/)

    fail = true
    assert.ok(intervalFn, 'the card polls on an interval')
    await act(async () => {
      intervalFn!()
    })
    const stale = await waitFor(() => container.querySelector('[data-testid="model-quality-stale"]'), 'stale indicator')
    assert.equal((stale.textContent || '').trim(), 'stale')
    assert.match(stale.getAttribute('title') || '', /Snapshot age 5m/)
    assert.match(stale.getAttribute('title') || '', /refresh failed/i)
    // The last snapshot stays visible (frozen, not blanked) while stale.
    assert.equal(container.querySelectorAll('[data-testid="model-quality-row"]').length, 1)
    assert.match(container.textContent || '', /88% 1st-pass/)

    // A later successful refresh clears the stale state.
    fail = false
    await act(async () => {
      intervalFn!()
    })
    await waitFor(() => (container.querySelector('[data-testid="model-quality-stale"]') ? null : container), 'stale to clear')
    assert.equal(container.querySelector('[data-testid="model-quality-stale"]'), null)
  })

  it('stays hidden when the first fetch fails before any snapshot exists', async () => {
    installIntervalCapture()
    globalThis.fetch = (async () => jsonResponse(500, { detail: 'evals unavailable' })) as typeof fetch
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    const root = createRoot(container)
    mounted.push({ root, container })
    await act(async () => {
      root.render(React.createElement(ModelQualityCard as never, { onOpenModelEvals: () => {} } as never))
    })
    await flush(20)
    assert.equal(container.querySelector('[data-testid="sidebar-model-quality"]'), null)
    assert.equal(container.querySelector('[data-testid="model-quality-stale"]'), null)
  })
})

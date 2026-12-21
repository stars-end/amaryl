/**
 * Model quality (24h) micro-card: each row shows a concise model name over the
 * exact vendor name, with the metric pill to the right; the verbatim reference
 * stays in the hover title.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { buildModelQualityRows, evalsSnapshotAge, modelQualityStaleTitle, splitVendorModel } from '../src/shell/sidebarRailModel.ts'
import type { EvalsResponse } from '../src/types.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { ModelQualityCard } = (await loadTsx('src/shell/ModelQualityCard.tsx')) as { ModelQualityCard: (p: never) => unknown }

const IDS: Array<[string, string, string, string]> = [
  ['commandcode', 'deepseek/deepseek-v4.1-flash', 'commandcode', 'deepseek-v4.1-flash'],
  ['sail', 'deepseek-ai/DeepSeek-V4.1-Flash-1214', 'sail', 'DeepSeek-V4.1-Flash'],
  ['opencode-go', 'deepseek-v4.1-flash', 'opencode-go', 'deepseek-v4.1-flash'],
  ['zcode', 'GLM-5.4', 'zcode', 'GLM-5.4'],
  ['anthropic', 'claude-opus-5-5', 'anthropic', 'claude-opus-5-5'],
]

function evals(telemetry: boolean): EvalsResponse {
  const row = (provider: string, model: string, calls: number) => ({
    provider,
    model,
    role: 'all',
    roles: ['worker'],
    calls,
    errors: 0,
    error_rate: 0,
    sessions: 3,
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
  })
  const scorecard = (model: string, firstPass: number) => ({
    model,
    beads: 12,
    clean_100_beads: 10,
    dominant_85_beads: 2,
    merged: 11,
    merge_rate: 11 / 12,
    first_pass_pct: firstPass,
    substantial_beads: 4,
    substantial_merged: 3,
    substantial_first_pass_pct: 75,
    rework_tax_avg: 0.2,
    first_pass_pending: 0,
    ci_fail_rate: 0.05,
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
  })
  return {
    window: '24h',
    generated_at: '2030-06-15T16:00:00Z',
    cached: false,
    sources: {
      ledger: { configured: true, path: 'ledger.jsonl', row_count: 5, total_rows: 5 },
      summary: { configured: true, used: true, path: 'summary.json', schema_version: 2, generated_at: '2030-06-15T15:00:00Z', fallback_reason: null },
      routing: { configured: false, path: '', files_scanned: 0 },
    },
    summary: {
      active_models: IDS.length,
      worker_models: IDS.length,
      lead_models: 0,
      total_calls: 250,
      total_errors: 0,
      error_rate: 0,
      total_beads: 60,
      merged_beads: 55,
      worker_first_pass_pct: 84,
      substantial_first_pass_pct: 80,
      median_ttft_ms: 900,
      median_decode_tps: 120,
      canary_status: 'PASS',
      total_cost_usd: 0,
      first_pass_pending: 0,
    },
    workers: IDS.map(([provider, model], i) => ({ ...scorecard(`${provider}/${model}`, 100 - i * 12), repo: null })),
    workers_by_repo: [],
    leads: [],
    telemetry: {
      overall: telemetry ? IDS.map(([provider, model], i) => row(provider, model, 500 - i * 50)) : [],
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
  } as EvalsResponse
}

const render = (data: EvalsResponse | null) =>
  renderToStaticMarkup(createElement(ModelQualityCard as never, { evals: data, onOpenModelEvals: () => {} } as never))

/** The children of one row, as [text, ...classes] pairs in document order. */
const rowBits = (html: string) => {
  const row = html.slice(html.indexOf('data-testid="model-quality-row"'))
  const name = /data-testid="model-quality-name"[^>]*>([^<]*)</.exec(row)?.[1] ?? ''
  const vendor = /data-testid="model-quality-vendor"[^>]*>([^<]*)</.exec(row)?.[1] ?? ''
  const pill = /tabular-nums[^>]*>([^<]*)</.exec(row)?.[1] ?? ''
  const title = /title="([^"]*)"/.exec(row)?.[1] ?? ''
  return { name, vendor, pill, title }
}

describe('Model quality card: vendor + concise model rows', () => {
  it('splits slashed upstream ids into an exact vendor and a concise model name', () => {
    for (const [provider, model, vendor, label] of IDS) {
      assert.deepEqual(splitVendorModel(provider, model), { vendor, label }, `${provider}/${model}`)
    }
  })

  for (const telemetry of [true, false]) {
    it(`renders name, exact vendor and metric per row (${telemetry ? 'telemetry' : 'worker scorecard fallback'})`, () => {
      const html = render(evals(telemetry))
      assert.equal((html.match(/data-testid="model-quality-row"/g) ?? []).length, 4, 'the card lists at most four rows')
      for (const [provider, model, vendor, label] of IDS.slice(0, 4)) {
        const at = html.indexOf(`data-vendor="${vendor}"`)
        assert.ok(at > 0, `${vendor} row missing`)
        const bits = rowBits(html.slice(at - 200))
        assert.equal(bits.name, label)
        assert.equal(bits.vendor, vendor)
        assert.match(bits.pill, telemetry ? /^\d+% 1st-pass$/ : /^—$|^\d+% 1st-pass$/)
        assert.ok(bits.title.startsWith(`${provider}/${model} · `), `hover title keeps ${provider}/${model}: ${bits.title}`)
        assert.equal(html.slice(at - 200).indexOf(`data-model="${label}"`) > 0, true)
      }
      // The vendors are whole, never abbreviated.
      for (const vendor of ['commandcode', 'opencode-go']) assert.ok(html.includes(`>${vendor}<`), vendor)
    })
  }

  it('keeps calls, errors and first-pass in the hover title; amber rows stay amber', () => {
    const data = evals(true)
    data.telemetry.overall[0] = { ...data.telemetry.overall[0], errors: 30, error_rate: 0.06 }
    ;(data.workers[0] as { regressions_7d: number }).regressions_7d = 2
    const html = render(data)
    const title = /title="([^"]*)"/.exec(html)?.[1] ?? ''
    assert.match(title, /^commandcode\/deepseek\/deepseek-v4\.1-flash · worker · 500 calls · 6\.0% error · 100% first-pass · regression flag$/)
    const amberAt = html.indexOf('data-model-tone="attn"')
    assert.ok(amberAt > 0)
    assert.match(html.slice(amberAt, amberAt + 900), /text-\[var\(--color-attn\)\]/)
    // Names are crisp foreground when not flagged.
    const calmAt = html.indexOf('data-model-tone="live"')
    assert.ok(calmAt > 0)
    assert.match(html.slice(calmAt, calmAt + 900), /text-foreground"/)
  })

  it('hides when there is nothing to show', () => {
    assert.equal(render(null), '')
    assert.equal(render(evals(false)).length > 0, true)
    const empty = evals(false)
    empty.workers = []
    assert.equal(render(empty), '')
  })

  it('labels the snapshot age for the stale indicator and never shows stale for a provided snapshot', () => {
    const now = Date.parse('2030-06-15T16:05:00Z')
    assert.equal(evalsSnapshotAge('2030-06-15T16:00:00Z', now), '5m')
    assert.equal(evalsSnapshotAge('2030-06-15T15:00:00Z', now), '1h')
    assert.equal(evalsSnapshotAge('2030-06-15T16:04:30Z', now), '<1m')
    assert.equal(evalsSnapshotAge('2030-06-14T16:05:00Z', now), '1d')
    assert.equal(evalsSnapshotAge('', now), 'unknown')
    assert.match(modelQualityStaleTitle('2030-06-15T16:00:00Z', now), /Snapshot age 5m/)
    // A caller-provided snapshot has no local fetch to go stale.
    assert.doesNotMatch(render(evals(true)), /data-testid="model-quality-stale"/)
  })

  it('every row puts the vendor stack before the pill, inside one row, in the narrow card', () => {
    const html = render(evals(true))
    const rows = html.split('data-testid="model-quality-row"').slice(1)
    for (const row of rows) {
      const stack = row.indexOf('flex-col')
      const name = row.indexOf('data-testid="model-quality-name"')
      const vendor = row.indexOf('data-testid="model-quality-vendor"')
      const pill = row.indexOf('tabular-nums')
      assert.ok(stack > 0 && stack < name && name < vendor && vendor < pill, 'order: stack, name, vendor, pill')
      assert.match(row.slice(stack - 120, stack), /flex-1/, 'the stack takes the space left of the pill')
      assert.match(row.slice(pill - 160, pill), /shrink-0/, 'the pill never shrinks under the names')
    }
  })
})

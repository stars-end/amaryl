import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'

const { DecisionArtifactView } = (await loadTsx('src/components/decision-blocks/DecisionArtifactView.tsx')) as Record<
  string,
  (p: never) => unknown
>

function render(props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(DecisionArtifactView as never, props as never))
}

function fixtureView(overrides: Record<string, unknown> = {}) {
  const artifacts = [
    {
      id: 'cmp',
      kind: 'compare',
      title: 'Before and after',
      columns: [{ label: 'Before' }, { label: 'After' }],
      rows: [
        { label: 'Latency', left: '210 ms', right: '160 ms' },
        { label: 'Same', left: 'yes', right: 'yes' },
      ],
      highlight_diff: true,
    },
    {
      id: 'evals',
      kind: 'live_evals',
      title: 'Model quality · 24h',
      window: '24h',
    },
    {
      id: 'quota',
      kind: 'live_quota',
      title: 'Quotas',
      providers: ['openai'],
    },
    {
      id: 'tbl',
      kind: 'table',
      title: 'Runs',
      columns: [{ label: 'Suite' }, { label: 'Time', align: 'right' }],
      rows: [['unit', 12], ['e2e', 140.5]],
      sortable: true,
    },
    {
      id: 'diag',
      kind: 'diagram',
      title: 'Flow',
      source: 'flowchart LR\n  Ask --> Answer',
    },
    {
      id: 'gal',
      kind: 'gallery',
      title: 'Shots',
      items: [
        { src: 'https://example.com/before.png', caption: 'Before', role: 'before' },
        { src: 'https://example.com/after.png', caption: 'After', role: 'after' },
      ],
      compare_slider: true,
    },
    {
      id: 'pick',
      kind: 'param_picker',
      title: 'Region',
      params: [{ name: 'region', label: 'Region', options: ['us-west', 'eu-west'] }],
    },
  ]
  const layout = {
    catalog_version: 'decision-card-layout.v1',
    root: 'root',
    elements: {
      root: { type: 'Canvas', children: ['row', 'tbl', 'diag', 'gal', 'pick'] },
      row: { type: 'GridRow', columns: 2, ratio: '2:1', children: ['cmp', 'evals'] },
      cmp: { type: 'Artifact', artifact_ref: 'cmp', span: 1, children: [] },
      evals: { type: 'Artifact', artifact_ref: 'evals', span: 1, children: [] },
      tbl: { type: 'Artifact', artifact_ref: 'tbl', span: 2, children: [] },
      diag: { type: 'Artifact', artifact_ref: 'diag', span: 2, children: [] },
      gal: { type: 'Artifact', artifact_ref: 'gal', span: 2, children: [] },
      pick: { type: 'Artifact', artifact_ref: 'pick', span: 2, children: [] },
    },
  }
  return {
    layout,
    artifacts,
    resolved_live: {
      evals: {
        status: 'ok',
        as_of: '2026-12-19T12:00:00Z',
        window: '24h',
        summary: { total_calls: 910, total_errors: 7, error_rate: 0.0077, total_beads: 25, merged_beads: 23, total_cost_usd: 1.84 },
        arms: [{ model: 'provider-a/coder-flash-4', beads: 16, merged: 15, first_pass_pct: 86.7, canary_verdict: 'PASS' }],
      },
      quota: {
        status: 'unavailable',
        reason: 'quota reader is offline',
      },
    },
    warnings: ['artifact[4]: dropped'],
    ...overrides,
  }
}

describe('DecisionArtifactView', () => {
  it('renders nothing without a view', () => {
    assert.equal(render({ view: null }), '')
    assert.equal(render({ view: undefined }), '')
  })

  it('renders the responsive canvas/grid and reuses WidgetView for inline artifacts', () => {
    const html = render({ view: fixtureView(), provenance: 'per helios · 5m' })
    assert.match(html, /data-testid="decision-artifacts"/)
    assert.match(html, /data-testid="decision-canvas"/)
    assert.match(html, /data-testid="decision-grid-row"/)
    assert.match(html, /data-columns="2"/)
    assert.match(html, /@\[560px\]:grid-cols-2/)
    assert.match(html, /data-testid="widget-compare"/)
    assert.match(html, /data-diff="true"/)
    assert.match(html, /data-testid="widget-table"/)
    assert.match(html, /data-testid="widget-table-sort"/)
    assert.match(html, /data-testid="widget-diagram"/)
    assert.match(html, /data-testid="widget-gallery"/)
    assert.match(html, /data-testid="decision-gallery-scrub"/)
    assert.match(html, /per helios · 5m/)
    assert.match(html, /data-testid="decision-artifact-provenance"/)
    assert.equal((html.match(/data-testid="decision-artifact"/g) || []).length, 7)
  })

  it('shows explicit Live and Unavailable chrome for live refs', () => {
    const html = render({ view: fixtureView(), provenance: 'per helios · 5m' })
    assert.match(html, /data-testid="decision-live-live"/)
    assert.match(html, /Live · 2026-12-19T12:00:00Z/)
    assert.match(html, /910/)
    assert.match(html, /provider-a\/coder-flash-4/)
    assert.match(html, /data-testid="decision-live-unavailable"/)
    assert.match(html, /Unavailable/)
    assert.match(html, /quota reader is offline/)
  })

  it('renders warnings and keeps group C pass-through strictly display-only', () => {
    const html = render({ view: fixtureView(), provenance: 'per helios · 5m' })
    assert.match(html, /data-testid="decision-artifact-warnings"/)
    assert.match(html, /artifact\[4\]: dropped/)
    const start = html.indexOf('data-testid="decision-artifact-passthrough"')
    assert.ok(start >= 0)
    const end = html.indexOf('decision-artifact-provenance', start)
    const slice = html.slice(start, end > start ? end : undefined)
    assert.doesNotMatch(slice, /<button|<input|<a\s|<select|<textarea/)
  })

  it('falls back client-side when the layout is invalid', () => {
    const view = fixtureView({
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: { root: { type: 'Canvas', children: ['missing'] } },
      },
    })
    const html = render({ view, provenance: 'per helios · 5m' })
    assert.match(html, /decision-grid-row/)
    assert.match(html, /1-column fallback/i)
    assert.equal((html.match(/data-testid="decision-artifact"/g) || []).length, 7)
  })
})

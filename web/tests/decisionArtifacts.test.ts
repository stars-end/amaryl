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
      title: 'Budget',
      bind_options: ['Run once', 'Defer'],
      params: [
        {
          key: 'amount',
          label: 'Amount',
          type: 'int',
          min: 0,
          max: 500,
          step: 10,
          default: 180,
          unit: 'USD',
        },
        { key: 'mode', label: 'Mode', type: 'enum', choices: ['safe', 'fast'], default: 'safe' },
      ],
      derived: [
        {
          key: 'new_cap',
          label: 'New cap',
          format: 'usd',
          warn_above: 400,
          expr: { op: 'add', args: [{ ref: 'amount' }, 10] },
        },
      ],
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
    const cards = html.match(/data-testid="decision-artifact"[^>]*class="[^"]*@container/g) ?? []
    assert.equal(cards.length, 7, 'each artifact card body is a size container for its children')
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
    assert.match(slice, /Budget/)
    assert.match(slice, /amount/)
    assert.match(slice, /USD/)
    assert.match(slice, /new_cap/)
    assert.match(slice, /New cap/)
    assert.match(slice, /Run once/)
    assert.doesNotMatch(slice, /<button|<input|<a\s|<select|<textarea/)
  })

  it('renders boolean cells in table and compare artifacts', () => {
    const artifacts = [
      {
        id: 'tbl',
        kind: 'table',
        title: 'Flags',
        columns: [{ label: 'Name' }, { label: 'On' }],
        rows: [['alpha', true], ['beta', false]],
      },
      {
        id: 'cmp',
        kind: 'compare',
        title: 'Before and after',
        columns: [{ label: 'Before' }, { label: 'After' }],
        rows: [{ label: 'Enabled', left: false, right: true }],
      },
    ]
    const view = fixtureView({
      artifacts,
      warnings: [],
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a', 'b'] },
          a: { type: 'Artifact', artifact_ref: 'tbl', children: [] },
          b: { type: 'Artifact', artifact_ref: 'cmp', children: [] },
        },
      },
    })
    const html = render({ view })
    const tableStart = html.indexOf('data-testid="widget-table"')
    const compareStart = html.indexOf('data-testid="widget-compare"')
    assert.ok(tableStart >= 0 && compareStart > tableStart)
    const tableHtml = html.slice(tableStart, compareStart)
    assert.match(tableHtml, /true/)
    assert.match(tableHtml, /false/)
    assert.match(html.slice(compareStart), /true/)
    assert.match(html.slice(compareStart), /false/)
  })

  it('drops gallery images with userinfo, control characters, or invalid ports', () => {
    const artifacts = [
      {
        id: 'gal',
        kind: 'gallery',
        title: 'Shots',
        items: [
          { src: 'https://user@example.com/a.png' },
          { src: 'https://example.com:99999/a.png' },
          { src: 'https://example.com:0/a.png' },
          { src: 'https://example.com/bad\u0000.png' },
          { src: 'https://example.com/ok.png' },
        ],
      },
    ]
    const view = fixtureView({
      artifacts,
      warnings: [],
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a'] },
          a: { type: 'Artifact', artifact_ref: 'gal', children: [] },
        },
      },
    })
    const html = render({ view })
    assert.match(html, /https:\/\/example\.com\/ok\.png/)
    assert.doesNotMatch(html, /user@example\.com/)
    assert.doesNotMatch(html, /99999/)
    assert.doesNotMatch(html, /:0\/a\.png/)
    assert.doesNotMatch(html, /bad.*\.png/)
  })

  it('shows CU balance and used/total slots for live_pool', () => {
    const artifacts = [{ id: 'pool', kind: 'live_pool', title: 'Worker pool', scope: 'all' }]
    const view = fixtureView({
      artifacts,
      warnings: [],
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a'] },
          a: { type: 'Artifact', artifact_ref: 'pool', children: [] },
        },
      },
      resolved_live: {
        pool: {
          status: 'ok',
          as_of: '2026-12-19T12:00:00Z',
          scope: 'all',
          cu_balance: 1599.58,
          cu_floor: 100,
          max_vms: 3,
          max_workers_per_host: 4,
          active_count: 1,
          total_active_workers: 2,
          hosts: [
            { name: 'worker-1', slot: 1, backend: 'colab', state: 'ACTIVE', healthy: true, active_workers: 2, max_workers: 4 },
            { name: 'worker-2', slot: 2, backend: 'colab', state: 'STOPPED', healthy: false, active_workers: 0, max_workers: 4 },
          ],
          host: { as_of: '2026-12-19T12:00:00Z', hostname: 'demo-host', memory: { total_gb: 32, used_gb: 10.6, used_pct: 33 } },
        },
      },
    })
    const html = render({ view })
    assert.match(html, /CU balance/)
    assert.match(html, /1599\.6 CU \(floor 100\)/)
    assert.match(html, /used \/ total slots/)
    assert.match(html, /2\/12/)
    assert.match(html, /1\/3/)
    assert.match(html, /worker-1/)
    assert.match(html, /workers 2\/4/)
    assert.match(html, /data-testid="decision-live-pool-host"/)
  })

  it('renders object-shaped live_quota limit_notices as readable lines, not raw JSON', () => {
    const artifacts = [{ id: 'quota', kind: 'live_quota', title: 'Gateway quota', providers: ['openai'] }]
    const view = fixtureView({
      artifacts,
      warnings: [],
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a'] },
          a: { type: 'Artifact', artifact_ref: 'quota', children: [] },
        },
      },
      resolved_live: {
        quota: {
          status: 'ok',
          as_of: '2026-12-19T12:00:00Z',
          providers: [
            {
              id: 'openai',
              label: 'OpenAI',
              primary: true,
              windows: [{ id: '5h', label: '5h', left_pct: 12, resets_at: '2026-12-19T15:00:00Z' }],
            },
          ],
          limit_notices: [
            {
              provider: 'openai',
              model: 'gpt-demo',
              why: 'quota lockout: 429 rate limit',
              status: 'active',
              until: '2026-12-19T15:00:00Z',
            },
            { provider: 'claude', message: 'slow pool', until: '2026-12-19T16:00:00Z' },
          ],
        },
      },
    })
    const html = render({ view })
    const start = html.indexOf('data-testid="decision-live-quota-notices"')
    assert.ok(start >= 0, 'quota notices list should render')
    const listStart = html.lastIndexOf('<ul', start)
    const end = html.indexOf('</ul>', start)
    const noticeText = html.slice(listStart, end > listStart ? end : undefined).replace(/<[^>]*>/g, ' ')
    assert.match(noticeText, /openai/)
    assert.match(noticeText, /quota lockout: 429 rate limit/)
    assert.match(noticeText, /until 2026-12-19T15:00:00Z/)
    assert.match(noticeText, /claude/)
    assert.match(noticeText, /slow pool/)
    assert.match(noticeText, /until 2026-12-19T16:00:00Z/)
    assert.doesNotMatch(noticeText, /[{}"]/)
    assert.doesNotMatch(html, /&quot;/)
  })

  it('keeps scalar live_quota limit_notices unchanged', () => {
    const artifacts = [{ id: 'quota', kind: 'live_quota', title: 'Gateway quota', providers: ['openai'] }]
    const view = fixtureView({
      artifacts,
      warnings: [],
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a'] },
          a: { type: 'Artifact', artifact_ref: 'quota', children: [] },
        },
      },
      resolved_live: {
        quota: {
          status: 'ok',
          as_of: '2026-12-19T12:00:00Z',
          providers: [{ id: 'openai', label: 'OpenAI', windows: [] }],
          limit_notices: 'quota reader warming up',
        },
      },
    })
    const html = render({ view })
    assert.match(html, /Notices · quota reader warming up/)
  })

  it('renders approval_matrix items (key/label/detail/default) display-only', () => {
    const artifacts = [
      {
        id: 'appr',
        kind: 'approval_matrix',
        title: 'Approvals',
        bind_options: ['Approve', 'Hold'],
        items: [
          { key: 'security', label: 'Security', detail: 'Reviewed the diff', default: 'approve' },
          { key: 'ops', label: 'Ops', default: 'hold' },
        ],
      },
    ]
    const view = fixtureView({
      artifacts,
      warnings: [],
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a'] },
          a: { type: 'Artifact', artifact_ref: 'appr', children: [] },
        },
      },
    })
    const html = render({ view })
    const start = html.indexOf('data-testid="decision-artifact-passthrough"')
    assert.ok(start >= 0)
    const slice = html.slice(start)
    assert.match(slice, /Approvals/)
    assert.match(slice, /Security/)
    assert.match(slice, /security/)
    assert.match(slice, /Reviewed the diff/)
    assert.match(slice, /approve/)
    assert.match(slice, /Ops/)
    assert.match(slice, /hold/)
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

  it('renders a kpi_strip artifact via WidgetView without gate controls', () => {
    const artifacts = [
      {
        id: 'kpi',
        kind: 'kpi_strip',
        title: 'Release pulse',
        items: [
          { label: 'Deploy cost', value: 1234.5, unit: 'usd', delta: '-8.1%', tone: 'live' },
          { label: 'Error rate', value: 0.7, unit: 'percent', delta: '+0.2 pt', tone: 'attn' },
          { label: 'Runs', value: 128, unit: 'count', delta: 'steady', tone: 'neutral', detail: 'last 24h' },
          { label: 'p95', value: 1500, unit: 'duration_ms', delta: '+300 ms', tone: 'risk' },
          { label: 'Status', value: 'green' },
          { label: 'Coverage', value: 87.4, unit: 'percent', delta: '+1.2 pt', tone: 'live' },
        ],
      },
    ]
    const view = fixtureView({
      artifacts,
      warnings: [],
      resolved_live: {},
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a'] },
          a: { type: 'Artifact', artifact_ref: 'kpi', children: [] },
        },
      },
    })
    const html = render({ view, provenance: 'per helios · 5m' })
    assert.match(html, /data-artifact-kind="kpi_strip"/)
    assert.match(html, /data-testid="widget-kpi-strip"/)
    assert.equal((html.match(/data-testid="kpi-strip-item"/g) || []).length, 6)
    assert.match(html, /\$1,234\.50/)
    assert.match(html, /0\.7%/)
    assert.match(html, /1\.5 s/)
    assert.match(html, /data-tone="live"/)
    assert.match(html, /data-tone="attn"/)
    assert.match(html, /data-tone="risk"/)
    assert.match(html, /tabular-nums/)
    assert.match(html, /per helios · 5m/)
    const start = html.indexOf('data-testid="decision-artifact" data-artifact-id="kpi"')
    assert.ok(start >= 0)
    const slice = html.slice(start)
    assert.doesNotMatch(slice, /<button|<input|<a\s|<select|<textarea/)
    assert.doesNotMatch(slice, /Approve|Send|Defer/)
  })

  it('escapes HTML-looking kpi_strip text as text and falls back on malformed strips', () => {
    const artifact = (items: unknown[]) => ({
      id: 'kpi',
      kind: 'kpi_strip',
      title: '<b>Pulse</b>',
      items,
    })
    const layoutFor = {
      catalog_version: 'decision-card-layout.v1',
      root: 'root',
      elements: {
        root: { type: 'Canvas', children: ['row'] },
        row: { type: 'GridRow', columns: 1, children: ['a'] },
        a: { type: 'Artifact', artifact_ref: 'kpi', children: [] },
      },
    }
    const html = render({
      view: fixtureView({
        artifacts: [
          artifact([
            {
              label: '<img src=x onerror=alert(1)>',
              value: '<script>alert(1)</script>',
              delta: '<b>up</b>',
            },
          ]),
        ],
        warnings: [],
        resolved_live: {},
        layout: layoutFor,
      }),
    })
    assert.match(html, /data-testid="widget-kpi-strip"/)
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.doesNotMatch(html, /<script|<b>|<img/i)

    const bad = render({
      view: fixtureView({
        artifacts: [
          artifact(Array.from({ length: 7 }, (_, i) => ({ label: `m${i}`, value: i }))),
        ],
        warnings: [],
        resolved_live: {},
        layout: layoutFor,
      }),
    })
    assert.match(bad, /data-testid="widget-fallback"/)
    assert.doesNotMatch(bad, /data-testid="widget-kpi-strip"/)
  })

  it('renders a chart artifact via WidgetView without gate controls', () => {
    const artifacts = [
      {
        id: 'chart',
        kind: 'chart',
        title: 'Weekly deploy cost',
        chart_type: 'bar',
        unit: 'usd',
        labels: ['Week 1', 'Week 2', 'Week 3', 'Week 4'],
        series: [
          { name: 'Plan', values: [420, 380, 410, 390], tone: 'muted' },
          { name: 'Actual', values: [450, 365, null, 470], tone: 'live' },
        ],
        reference_line: { value: 400, label: 'Budget' },
      },
    ]
    const view = fixtureView({
      artifacts,
      warnings: [],
      resolved_live: {},
      layout: {
        catalog_version: 'decision-card-layout.v1',
        root: 'root',
        elements: {
          root: { type: 'Canvas', children: ['row'] },
          row: { type: 'GridRow', columns: 1, children: ['a'] },
          a: { type: 'Artifact', artifact_ref: 'chart', children: [] },
        },
      },
    })
    const html = render({ view, provenance: 'per helios · 5m' })
    assert.match(html, /data-artifact-kind="chart"/)
    assert.match(html, /data-testid="widget-chart"/)
    assert.match(html, /data-chart-type="bar"/)
    assert.match(html, /role="img"/)
    assert.match(html, /\$420\.00/)
    assert.match(html, /\$470\.00/)
    assert.match(html, /data-testid="chart-reference-line"/)
    assert.match(html, /stroke-dasharray/)
    assert.match(html, /Budget/)
    assert.equal((html.match(/data-testid="chart-legend-item"/g) || []).length, 2)
    assert.match(html, /per helios · 5m/)
    const start = html.indexOf('data-testid="decision-artifact" data-artifact-id="chart"')
    assert.ok(start >= 0)
    const slice = html.slice(start)
    assert.doesNotMatch(slice, /<button|<input|<a\s|<select|<textarea/)
    assert.doesNotMatch(slice, /Approve|Send|Defer/)
  })

  it('escapes HTML-looking chart text as text and falls back on malformed charts', () => {
    const artifact = (overrides: Record<string, unknown> = {}) => ({
      id: 'chart',
      kind: 'chart',
      title: '<b>Cost</b>',
      chart_type: 'line',
      labels: ['Mon', 'Tue'],
      series: [{ name: '<img src=x onerror=alert(1)>', values: [1, 2] }],
      ...overrides,
    })
    const layoutFor = {
      catalog_version: 'decision-card-layout.v1',
      root: 'root',
      elements: {
        root: { type: 'Canvas', children: ['row'] },
        row: { type: 'GridRow', columns: 1, children: ['a'] },
        a: { type: 'Artifact', artifact_ref: 'chart', children: [] },
      },
    }
    const html = render({
      view: fixtureView({
        artifacts: [artifact({ labels: ['<script>alert(1)</script>', 'Tue'] })],
        warnings: [],
        resolved_live: {},
        layout: layoutFor,
      }),
    })
    assert.match(html, /data-testid="widget-chart"/)
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.doesNotMatch(html, /<script|<b>|<img/i)

    const bad = render({
      view: fixtureView({
        artifacts: [artifact({ series: [{ name: 'Only', values: [1] }] })],
        warnings: [],
        resolved_live: {},
        layout: layoutFor,
      }),
    })
    assert.match(bad, /data-testid="widget-fallback"/)
    assert.doesNotMatch(bad, /data-testid="widget-chart"/)
  })

  it('renders a diff artifact via WidgetView without gate controls and escapes literal line text', () => {
    const artifact = {
      id: 'diff',
      kind: 'diff',
      title: 'Retry policy',
      path: 'src/retry.py',
      language: 'python',
      mode: 'unified',
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@',
          lines: [
            { op: 'ctx', text: 'def retry(attempt):' },
            { op: 'del', text: '    return attempt' },
            { op: 'add', text: '<script>alert(1)</script>' },
          ],
        },
      ],
    }
    const layout = {
      catalog_version: 'decision-card-layout.v1',
      root: 'root',
      elements: {
        root: { type: 'Canvas', children: ['row'] },
        row: { type: 'GridRow', columns: 1, children: ['a'] },
        a: { type: 'Artifact', artifact_ref: 'diff', children: [] },
      },
    }
    const html = render({
      view: fixtureView({ artifacts: [artifact], warnings: [], resolved_live: {}, layout }),
      provenance: 'per helios · 5m',
    })
    assert.match(html, /data-artifact-kind="diff"/)
    assert.match(html, /data-testid="widget-diff"/)
    assert.match(html, /data-testid="diff-summary"[^>]*>1 added · 1 removed/)
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.doesNotMatch(html, /<script/i)
    assert.match(html, /per helios · 5m/)
    const start = html.indexOf('data-testid="decision-artifact" data-artifact-id="diff"')
    assert.ok(start >= 0)
    const slice = html.slice(start)
    assert.doesNotMatch(slice, /<button|<input|<a\s|<select|<textarea/)
    assert.doesNotMatch(slice, /Approve|Send|Defer/)

    const malformed = render({
      view: fixtureView({
        artifacts: [{ ...artifact, before: 'old' }],
        warnings: [],
        resolved_live: {},
        layout,
      }),
    })
    assert.match(malformed, /data-testid="widget-fallback"/)
    assert.doesNotMatch(malformed, /data-testid="widget-diff"/)
  })

  it('renders a before/after diff artifact as two labelled panes', () => {
    const artifact = {
      id: 'diff',
      kind: 'diff',
      title: 'Config change',
      path: 'config/retry.json',
      language: 'json',
      mode: 'before_after',
      before: '{"attempts": 1}',
      after: '{"attempts": 3}',
    }
    const html = render({
      view: fixtureView({
        artifacts: [artifact],
        warnings: [],
        resolved_live: {},
        layout: {
          catalog_version: 'decision-card-layout.v1',
          root: 'root',
          elements: {
            root: { type: 'Canvas', children: ['row'] },
            row: { type: 'GridRow', columns: 1, children: ['a'] },
            a: { type: 'Artifact', artifact_ref: 'diff', children: [] },
          },
        },
      }),
    })
    assert.match(html, /data-diff-mode="before_after"/)
    assert.match(html, /data-testid="diff-before"/)
    assert.match(html, /data-testid="diff-after"/)
    assert.match(html, /@\[560px\]:grid-cols-2/)
  })
  it('renders a checklist artifact via WidgetView without gate controls and falls back on malformed items', () => {
    const artifact = {
      id: 'check',
      kind: 'checklist',
      title: 'Release checks',
      items: [
        { label: 'Unit tests pass', status: 'done', note: '412 passed in 3.1s' },
        { label: 'Integration suite queued', status: 'pending' },
        { label: 'Waiting on security sign-off', status: 'blocked', note: 'Owner review pending' },
        { label: 'Canary rollout', status: 'failed', note: 'Replica lag peaked at 4.2s' },
        { label: 'Docs refresh', status: 'skipped' },
      ],
    }
    const layout = {
      catalog_version: 'decision-card-layout.v1',
      root: 'root',
      elements: {
        root: { type: 'Canvas', children: ['row'] },
        row: { type: 'GridRow', columns: 1, children: ['a'] },
        a: { type: 'Artifact', artifact_ref: 'check', children: [] },
      },
    }
    const html = render({
      view: fixtureView({ artifacts: [artifact], warnings: [], resolved_live: {}, layout }),
      provenance: 'per helios · 5m',
    })
    assert.match(html, /data-artifact-kind="checklist"/)
    assert.match(html, /data-testid="widget-checklist"/)
    assert.match(html, /data-testid="checklist-summary"[^>]*>5 items · 1 done · 1 pending · 1 blocked · 1 failed · 1 skipped/)
    assert.match(html, /data-testid="checklist-label"[^>]*>Unit tests pass/)
    assert.match(html, /data-testid="checklist-note"[^>]*>Owner review pending/)
    assert.match(html, /per helios · 5m/)
    const start = html.indexOf('data-testid="decision-artifact" data-artifact-id="check"')
    assert.ok(start >= 0)
    const slice = html.slice(start)
    assert.doesNotMatch(slice, /<button|<input|<a\s|<select|<textarea/)
    assert.doesNotMatch(slice, /Approve|Send|Defer/)

    for (const bad of [
      { ...artifact, items: [] },
      { ...artifact, items: [{ label: 'Step', status: 'complete' }] },
      { ...artifact, items: [{ label: '<b>bad</b>', status: 'done' }] },
      { ...artifact, onclick: 'alert(1)' },
    ]) {
      const malformed = render({
        view: fixtureView({ artifacts: [bad], warnings: [], resolved_live: {}, layout }),
      })
      assert.match(malformed, /data-testid="widget-fallback"/)
      assert.doesNotMatch(malformed, /data-testid="widget-checklist"/)
      assert.doesNotMatch(malformed, /<script|<b>/i)
    }
  })

})

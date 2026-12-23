/**
 * Session widget rendering (protocol v1) in the inbox reading pane.
 *
 * The four non-choice kinds render from the published schema examples, and
 * hostile payloads (script markup, javascript:/data: URLs, oversized widgets)
 * stay inert: nothing executes, unsafe images are dropped, and oversized
 * payloads fall back to inert text instead of rendering.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseHTML } from 'linkedom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'

const { WidgetView, formatUnitCell } = (await loadTsx('src/inbox/WidgetView.tsx')) as {
  WidgetView: (p: { widget: unknown }) => unknown
  formatUnitCell: (cell: unknown, unit?: string) => { text: string; numeric: boolean }
}
const { UnifiedInboxPane } = (await loadTsx('src/inbox/UnifiedInboxPane.tsx')) as {
  UnifiedInboxPane: (p: never) => unknown
}

const examples = JSON.parse(
  readFileSync(new URL('../../amaryl/schemas/amaryl-widget-v1.examples.json', import.meta.url), 'utf8'),
) as Record<string, Record<string, unknown>>

function renderWidget(widget: unknown): string {
  return renderToStaticMarkup(createElement(WidgetView as never, { widget } as never))
}

function renderReadingPane(widgets: unknown[]): string {
  const item = {
    kind: 'artifact',
    key: 'artifact:repo-one:oc:m1',
    targetName: 'repo-one:oc',
    sessionId: 'ses-1',
    harness: 'opencode',
    repo: 'repo-one',
    label: 'repo-one lead',
    messageId: 'm1',
    messageAt: '2026-06-01T12:00:00Z',
    text: 'Here are the widgets.',
    widgets: widgets.map((widget, index) => ({ index, widget })),
    rejections: [],
  }
  const selected = { kind: 'artifact', key: item.key, item }
  return renderToStaticMarkup(
    createElement(UnifiedInboxPane as never, {
      selected,
      isNarrow: false,
      ask: null,
      onBack: () => {},
      onOpenSession: () => {},
      onDetail: () => {},
    } as never),
  )
}

describe('inbox widget rendering from the published schema examples', () => {
  it('renders the table, compare, diagram, gallery, kpi_strip, chart, diff and checklist examples in the reading pane', () => {
    const html = renderReadingPane([
      examples.table,
      examples.compare,
      examples.diagram,
      examples.gallery,
      examples.kpi_strip,
      examples.chart,
      examples.diff,
      examples.checklist,
    ])
    assert.match(html, /data-testid="inbox-reading-pane"/)
    assert.match(html, /data-testid="artifact-pane"/)
    assert.match(html, /data-testid="widget-table"/)
    assert.match(html, /data-testid="widget-compare"/)
    assert.match(html, /data-testid="widget-diagram"/)
    assert.match(html, /data-testid="widget-gallery"/)
    assert.match(html, /data-testid="widget-kpi-strip"/)
    assert.match(html, /data-testid="widget-chart"/)

    assert.match(html, /Test runs/)
    assert.match(html, /unit/)
    assert.match(html, /140\.5/)
    assert.match(html, /Before and after the index/)
    assert.match(html, /1\.2s/)
    assert.match(html, /410000/)
    assert.match(html, /Answer flow/)
    assert.match(html, /Screenshots/)
    assert.match(html, /https:\/\/example\.com\/screens\/before\.png/)
    assert.match(html, /data-testid="widget-diff"/)
    assert.match(html, /src\/retry\.py/)
    assert.match(html, /data-testid="widget-checklist"/)
    assert.match(html, /Release steps/)
    assert.match(html, /data-testid="checklist-label"[^>]*>Unit tests pass/)
    assert.doesNotMatch(html, /ask-approve/)
  })

  it('table renders sortable columns inside a vertical scroll container', () => {
    const html = renderWidget(examples.table)
    assert.match(html, /data-testid="widget-table"/)
    assert.match(html, /data-testid="widget-table-scroll"/)
    assert.match(html, /overflow-auto/)
    assert.match(html, /max-h-/)
    assert.match(html, /aria-label="Sort by Suite"/)
    assert.match(html, /aria-label="Sort by Seconds"/)
    assert.match(html, /aria-label="Sort by Result"/)
    assert.equal((html.match(/data-testid="widget-table-sort"/g) || []).length, 3)
    assert.match(html, /pass/)
    assert.match(html, /skipped/)
    assert.match(html, /—/)
  })

  it('honours an explicit sortable: false opt-out while keeping the source row order', () => {
    const html = renderWidget({ ...examples.table, sortable: false })
    assert.match(html, /data-testid="widget-table"/)
    assert.doesNotMatch(html, /widget-table-sort/)
    const unitAt = html.indexOf('unit')
    const e2eAt = html.indexOf('e2e')
    const smokeAt = html.indexOf('smoke')
    assert.ok(unitAt >= 0 && unitAt < e2eAt && e2eAt < smokeAt)
  })

  it('compare renders both columns and rows without interactive controls', () => {
    const html = renderWidget(examples.compare)
    assert.match(html, /data-testid="widget-compare"/)
    assert.match(html, /Before and after the index/)
    assert.match(html, /p95 query/)
    assert.match(html, /1\.2s/)
    assert.match(html, /0\.4s/)
    assert.match(html, /410000/)
    assert.match(html, /unchanged/)
    assert.doesNotMatch(html, /<(?:button|a|input|select|textarea)\b/)
  })

  it('diagram renders its title and source was not injected as markup before rendering', () => {
    const html = renderWidget(examples.diagram)
    assert.match(html, /data-testid="widget-diagram"/)
    assert.match(html, /Answer flow/)
    assert.match(html, /Rendering diagram/)
    assert.doesNotMatch(html, /graph LR/)
    assert.doesNotMatch(html, /<script/i)
  })

  it('gallery renders lazy no-referrer images with lightbox controls', () => {
    const html = renderWidget(examples.gallery)
    assert.match(html, /data-testid="widget-gallery"/)
    assert.match(html, /Screenshots/)
    assert.equal((html.match(/data-testid="widget-gallery-item"/g) || []).length, 2)
    assert.match(html, /https:\/\/example\.com\/screens\/before\.png/)
    assert.match(html, /https:\/\/example\.com\/screens\/after\.png/)
    assert.match(html, /loading="lazy"/)
    assert.match(html, /referrerpolicy="no-referrer"/i)
    assert.match(html, /data-testid="widget-gallery-open"/)
    assert.match(html, /aria-label="Open image: Before"/)
    assert.match(html, /aria-label="Open image: After"/)
  })

  it('kpi_strip renders headline metrics with typed units, tones and responsive columns', () => {
    const html = renderWidget(examples.kpi_strip)
    assert.match(html, /data-testid="widget-kpi-strip"/)
    assert.match(html, /data-widget-kind="kpi_strip"/)
    assert.match(html, /Release pulse/)
    assert.equal((html.match(/data-testid="kpi-strip-item"/g) || []).length, 6)
    assert.match(html, /\$1,234\.50/)
    assert.match(html, /0\.7%/)
    assert.match(html, /87\.4%/)
    assert.match(html, /data-unit="duration_ms"/)
    assert.match(html, /1\.5 s/)
    assert.match(html, /green/)
    assert.match(html, /data-tone="live"/)
    assert.match(html, /data-tone="attn"/)
    assert.match(html, /data-tone="neutral"/)
    assert.match(html, /data-tone="risk"/)
    assert.equal(
      (html.match(/data-testid="kpi-strip-value"[^>]*class="[^"]*tabular-nums[^"]*"/g) || []).length,
      5,
      'every numeric value carries tabular-nums',
    )
    assert.match(html, /@container/)
    assert.match(html, /class="[^"]*grid-cols-2[^"]*@\[380px\]:grid-cols-3[^"]*@\[760px\]:grid-cols-4/)
    assert.doesNotMatch(html, /<(?:button|a|input|select|textarea)\b/)
  })

  it('chart renders responsive SVG bars, legend, hidden table, reference line and null gaps', () => {
    const html = renderWidget(examples.chart)
    assert.match(html, /data-testid="widget-chart"/)
    assert.match(html, /data-widget-kind="chart"/)
    assert.match(html, /data-chart-type="bar"/)
    assert.match(html, /data-unit="usd"/)
    assert.match(html, /Weekly deploy cost/)
    // Legend appears only for more than one series; live tone border matches badge.tsx.
    assert.equal((html.match(/data-testid="chart-legend-item"/g) || []).length, 2)
    assert.match(html, /data-testid="chart-legend-item"[^>]*data-tone="live"/)
    assert.match(html, /border-\[var\(--color-live\)\]\/30/)
    assert.match(html, /Plan/)
    assert.match(html, /Actual/)
    // Accessible image summary names the series and range.
    const img = /<svg[^>]*role="img"[^>]*aria-label="([^"]*)"/.exec(html)
    assert.ok(img, 'chart svg carries role=img and aria-label')
    assert.match(img[1], /Plan/)
    assert.match(img[1], /Actual/)
    assert.match(img[1], /\$365\.00/)
    assert.match(img[1], /\$470\.00/)
    // A visually hidden data table carries every label and value.
    assert.match(html, /data-testid="chart-data-table"/)
    assert.match(html, /class="[^"]*sr-only[^"]*"/)
    assert.match(html, /<table/)
    assert.match(html, /Week 3/)
    // Typed values format via formatUnitCell with tabular-nums.
    assert.match(html, /\$420\.00/)
    assert.match(html, /\$450\.00/)
    assert.match(html, /tabular-nums/)
    // Bars skip null values: 4 Plan bars + 3 Actual bars.
    assert.equal((html.match(/data-testid="chart-bar"/g) || []).length, 7)
    // Reference line is dashed and labelled.
    assert.match(html, /data-testid="chart-reference-line"[^>]*stroke-dasharray/)
    assert.match(html, /Budget/)
    assert.doesNotMatch(html, /<(?:button|a|input|select|textarea)\b/)
  })

  it('chart renders line series with null gaps, no legend for one series and no controls', () => {
    const html = renderWidget({
      kind: 'chart',
      title: 'Queue depth',
      chart_type: 'line',
      unit: 'count',
      labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      series: [{ name: 'Depth', values: [12, 18, null, 9, 14], tone: 'risk' }],
    })
    assert.match(html, /data-testid="widget-chart"/)
    assert.match(html, /data-chart-type="line"/)
    assert.doesNotMatch(html, /data-testid="chart-legend"/)
    assert.doesNotMatch(html, /data-testid="chart-legend-item"/)
    const { document } = parseHTML(`<html><body>${html}</body></html>`)
    const line = document.querySelector('[data-testid="chart-line"]')
    assert.ok(line, 'line series renders a path')
    const d = line.getAttribute('d') ?? ''
    assert.equal((d.match(/M/g) || []).length, 2, 'null value breaks the line into two segments')
    assert.equal(document.querySelectorAll('[data-testid="chart-line-point"]').length, 4)
    const img = /<svg[^>]*role="img"[^>]*aria-label="([^"]*)"/.exec(html)
    assert.ok(img)
    assert.match(img[1], /Depth/)
    assert.match(img[1], /\b9\b/)
    assert.match(img[1], /\b18\b/)
    assert.match(html, /data-testid="chart-data-table"/)
    assert.doesNotMatch(html, /<(?:button|a|input|select|textarea)\b/)
  })

  it('caps the chart SVG wrapper width and gives the reference label a card halo', () => {
    const html = renderWidget(examples.chart)
    const { document } = parseHTML(`<html><body>${html}</body></html>`)
    const svg = document.querySelector('[data-testid="chart-svg"]')
    assert.ok(svg, 'chart svg renders')
    const wrapper = svg.parentElement
    assert.ok(wrapper, 'chart svg has a wrapper')
    assert.ok(wrapper.classList.contains('min-w-0'), 'chart wrapper constrains flex overflow')
    assert.ok(wrapper.classList.contains('w-full'), 'chart wrapper fills its column')
    assert.ok(wrapper.classList.contains('max-w-[560px]'), 'chart wrapper caps desktop width at 560px')
    const label = document.querySelector('[data-testid="chart-reference-label"]')
    assert.ok(label, 'reference line label renders')
    assert.equal(label.getAttribute('paint-order'), 'stroke')
    assert.equal(label.getAttribute('stroke'), 'var(--card)')
    assert.equal(label.getAttribute('stroke-width'), '3')
    assert.equal(label.getAttribute('stroke-linejoin'), 'round')
  })
})

describe('inbox widgets keep hostile payloads inert', () => {
  it('renders script tags and event handlers as escaped text, never as markup', () => {
    const cases = [
      {
        kind: 'table',
        title: '<script>alert(1)</script>',
        columns: [{ label: 'Name' }, { label: 'Value' }],
        rows: [['<img src=x onerror=alert(1)>', '<script>alert(2)</script>']],
      },
      {
        kind: 'compare',
        title: '<script>alert(3)</script>',
        columns: [{ label: 'Before' }, { label: 'After' }],
        rows: [{ label: 'row', left: '<img src=x onerror=alert(4)>', right: '<b>bold</b>' }],
      },
      {
        kind: 'gallery',
        title: '<script>alert(5)</script>',
        items: [{ src: 'https://example.com/ok.png', caption: '<img src=x onerror=alert(6)>' }],
      },
    ]
    for (const widget of cases) {
      const html = renderWidget(widget)
      const { document } = parseHTML(`<html><body>${html}</body></html>`)
      assert.equal(document.querySelectorAll('script').length, 0)
      assert.equal(document.querySelectorAll('b').length, 0)
      for (const el of Array.from(document.querySelectorAll('*'))) {
        for (const attr of Array.from(el.attributes)) {
          assert.ok(!/^on/i.test(attr.name), `${el.tagName} must not carry ${attr.name}`)
        }
      }
      assert.match(html, /&lt;script&gt;/)
    }
  })

  it('never emits links for javascript: payloads in cells', () => {
    const html = renderWidget({
      kind: 'table',
      columns: [{ label: 'Link' }],
      rows: [['javascript:alert(1)'], ['<a href="javascript:alert(2)">click</a>']],
    })
    assert.doesNotMatch(html, /<[a-z][^>]*\shref\s*=/i)
    assert.doesNotMatch(html, /<a\b/i)
    assert.match(html, /&lt;a href=&quot;javascript:alert\(2\)&quot;&gt;click&lt;\/a&gt;/)
  })

  it('drops javascript: and data: gallery images and keeps only https sources', () => {
    const html = renderWidget({
      kind: 'gallery',
      title: 'Mixed',
      items: [
        { src: 'javascript:alert(1)', caption: 'script' },
        { src: 'data:image/svg+xml,<svg onload=alert(1)>', caption: 'inline' },
        { src: 'data:image/png;base64,AAAA', caption: 'raster' },
        { src: 'https://example.com/ok.png', caption: 'ok' },
      ],
    })
    assert.match(html, /https:\/\/example\.com\/ok\.png/)
    assert.doesNotMatch(html, /javascript:/i)
    assert.doesNotMatch(html, /data:image/i)
    assert.doesNotMatch(html, /Open image: script/)
    assert.doesNotMatch(html, /Open image: inline/)
    assert.doesNotMatch(html, /Open image: raster/)
    assert.match(html, /Open image: ok/)
  })

  it('hostile diagram source falls back to inert source text instead of rendering', () => {
    for (const source of [
      'graph LR\n  A --> B\n  click A "javascript:alert(1)"',
      'graph LR\n  A["<script>alert(1)</script>"]',
      'graph LR\n  A["data:text/html,<script>alert(1)</script>"]',
      'graph LR\n  A["script()"]',
    ]) {
      const html = renderWidget({ kind: 'diagram', title: 'Hostile', source })
      assert.match(html, /data-testid="widget-diagram-fallback"/)
      assert.doesNotMatch(html, /widget-diagram-svg/)
      assert.doesNotMatch(html, /<script/i)
    }
    const clickHtml = renderWidget({
      kind: 'diagram',
      title: 'Hostile',
      source: 'graph LR\n  A --> B\n  click A "javascript:alert(1)"',
    })
    assert.match(clickHtml, /click A &quot;javascript:alert\(1\)&quot;/)
  })

  it('oversized table, compare, gallery and diagram payloads show a safe fallback', () => {
    const oversizedTable = renderWidget({
      kind: 'table',
      columns: [{ label: 'n' }],
      rows: Array.from({ length: 51 }, (_, i) => [i]),
    })
    assert.match(oversizedTable, /data-testid="widget-fallback"/)
    assert.doesNotMatch(oversizedTable, /widget-table/)

    const oversizedCompare = renderWidget({
      kind: 'compare',
      columns: [{ label: 'Before' }, { label: 'After' }],
      rows: Array.from({ length: 51 }, (_, i) => ({ label: `row ${i}`, left: i, right: i + 1 })),
    })
    assert.match(oversizedCompare, /data-testid="widget-fallback"/)
    assert.doesNotMatch(oversizedCompare, /widget-compare/)

    const oversizedGallery = renderWidget({
      kind: 'gallery',
      items: Array.from({ length: 13 }, (_, i) => ({ src: `https://example.com/${i}.png` })),
    })
    assert.match(oversizedGallery, /data-testid="widget-fallback"/)
    assert.doesNotMatch(oversizedGallery, /widget-gallery/)

    const oversizedDiagram = renderWidget({
      kind: 'diagram',
      source: 'graph LR\n' + Array.from({ length: 1200 }, (_, i) => `  N${i} --> N${i + 1}`).join('\n'),
    })
    assert.match(oversizedDiagram, /data-testid="widget-(?:diagram-)?fallback"/)
    assert.doesNotMatch(oversizedDiagram, /widget-diagram-svg/)
    assert.doesNotMatch(oversizedDiagram, /<script/i)

    const oversizedCell = renderWidget({
      kind: 'table',
      columns: [{ label: 'n' }],
      rows: [['x'.repeat(501)]],
    })
    assert.match(oversizedCell, /data-testid="widget-fallback"/)
    assert.doesNotMatch(oversizedCell, /widget-table/)

    const oversizedBody = renderWidget({
      kind: 'compare',
      columns: [{ label: 'Before' }, { label: 'After' }],
      rows: Array.from({ length: 40 }, (_, i) => ({
        label: `row ${i}`,
        left: 'x'.repeat(490),
        right: 'y'.repeat(490),
      })),
    })
    assert.match(oversizedBody, /data-testid="widget-fallback"/)
    assert.doesNotMatch(oversizedBody, /widget-compare/)
  })
})

describe('inbox widget column units are display-only formatting', () => {
  it('formats finite numbers for each typed unit and leaves everything else raw', () => {
    assert.deepEqual(formatUnitCell(1234.5, 'usd'), { text: '$1,234.50', numeric: true })
    assert.deepEqual(formatUnitCell(42, 'percent'), { text: '42%', numeric: true })
    assert.deepEqual(formatUnitCell(1200, 'count'), { text: '1,200', numeric: true })
    assert.deepEqual(formatUnitCell(450, 'duration_ms'), { text: '450 ms', numeric: true })
    assert.deepEqual(formatUnitCell(1500, 'duration_ms'), { text: '1.5 s', numeric: true })
    assert.deepEqual(formatUnitCell(90000, 'duration_ms'), { text: '1m 30s', numeric: true })
    assert.deepEqual(formatUnitCell(3600000, 'duration_ms'), { text: '1h', numeric: true })
    // Non-numeric values fall back to the raw text the widget showed before units existed.
    assert.deepEqual(formatUnitCell('1234', 'usd'), { text: '1234', numeric: false })
    assert.deepEqual(formatUnitCell('n/a', 'percent'), { text: 'n/a', numeric: false })
    assert.deepEqual(formatUnitCell(true, 'count'), { text: 'true', numeric: false })
    assert.deepEqual(formatUnitCell(null, 'duration_ms'), { text: '—', numeric: false })
    assert.deepEqual(formatUnitCell(undefined, 'usd'), { text: '—', numeric: false })
    assert.deepEqual(formatUnitCell(Number.NaN, 'usd'), { text: 'NaN', numeric: false })
    // Without a unit every cell keeps its raw text.
    assert.deepEqual(formatUnitCell(1234.5, undefined), { text: '1234.5', numeric: false })
  })

  it('formats table cells by column unit with tabular-nums on numeric cells only', () => {
    const html = renderWidget({
      kind: 'table',
      title: 'Units',
      columns: [
        { label: 'Cost', align: 'right', unit: 'usd' },
        { label: 'Share', unit: 'percent' },
        { label: 'Runs', unit: 'count' },
        { label: 'Latency', unit: 'duration_ms' },
      ],
      rows: [
        [1234.5, 42, 1200, 1500],
        ['raw', 'not-a-number', true, null],
      ],
    })
    assert.match(html, /data-testid="widget-table"/)
    assert.match(html, /\$1,234\.50/)
    assert.match(html, /42%/)
    assert.match(html, /1,200/)
    assert.match(html, /1\.5 s/)
    assert.match(html, /data-unit="usd"/)
    assert.match(html, /data-unit="duration_ms"/)
    // The formatted numeric cells carry tabular-nums; the raw fallbacks do not gain a unit.
    assert.match(html, /\$1,234\.50/)
    assert.match(html, /data-unit="usd"/)
    assert.match(html, />raw</)
    assert.match(html, />not-a-number</)
    assert.match(html, />—</)
    assert.equal((html.match(/<td[^>]*class="[^"]*tabular-nums[^"]*"/g) || []).length, 4, 'only the four numeric cells tabulate')
  })

  it('maps compare object rows to columns 0/1 and array rows by index', () => {
    const html = renderWidget({
      kind: 'compare',
      title: 'Before and after',
      columns: [
        { label: 'Before', unit: 'duration_ms' },
        { label: 'After', unit: 'duration_ms' },
      ],
      rows: [
        { label: 'p95', left: 1200, right: 450 },
        [90000, 'unknown'],
      ],
    })
    assert.match(html, /data-testid="widget-compare"/)
    assert.match(html, /1\.2 s/)
    assert.match(html, /450 ms/)
    assert.match(html, /1m 30s/)
    assert.match(html, /unknown/)
    assert.equal((html.match(/<td[^>]*class="[^"]*tabular-nums[^"]*"/g) || []).length, 3, 'three numeric cells tabulate')
  })

  it('falls back to the inert widget fallback when a column carries an unknown unit', () => {
    const html = renderWidget({
      kind: 'table',
      columns: [{ label: 'Cost', unit: 'bytes' }],
      rows: [[10]],
    })
    assert.match(html, /data-testid="widget-fallback"/)
    assert.doesNotMatch(html, /widget-table/)
  })
})

describe('kpi_strip defensive validation and safe rendering', () => {
  const validKpi = () => ({
    kind: 'kpi_strip',
    title: 'Pulse',
    items: [
      { label: 'Cost', value: 1234.5, unit: 'usd', delta: '-2%', tone: 'live' },
      { label: 'Runs', value: 'ready', delta: 'steady', tone: 'neutral', detail: 'ok' },
    ],
  })

  it('defaults tone to neutral and carries no gate controls', () => {
    const html = renderWidget({
      kind: 'kpi_strip',
      items: [{ label: 'Status', value: 'green' }],
    })
    assert.match(html, /data-testid="widget-kpi-strip"/)
    assert.match(html, /data-tone="neutral"/)
    assert.doesNotMatch(html, /<button|<input|<a\s|<select|<textarea/)
    assert.doesNotMatch(html, /Approve|Send|Defer/)
  })

  it('falls back for extra keys at every depth, >6 items, empty items and non-finite numbers', () => {
    const cases = [
      { ...validKpi(), onclick: 'alert(1)' },
      { ...validKpi(), items: [{ ...validKpi().items[0], html: '<b>x</b>' }] },
      { kind: 'kpi_strip', items: Array.from({ length: 7 }, (_, i) => ({ label: `m${i}`, value: i })) },
      { kind: 'kpi_strip', items: [] },
      { kind: 'kpi_strip', items: [{ label: 'Bad', value: Number.NaN }] },
      { kind: 'kpi_strip', items: [{ label: 'Bad', value: Number.POSITIVE_INFINITY }] },
      { kind: 'kpi_strip', items: [{ label: 'Bad', value: 1, unit: 'bytes' }] },
      { kind: 'kpi_strip', items: [{ label: 'Bad', value: 1, tone: 'good' }] },
      { kind: 'kpi_strip', items: [{ label: '', value: 1 }] },
      { kind: 'kpi_strip', items: [{ label: 'x', value: true }] },
    ]
    for (const widget of cases) {
      const html = renderWidget(widget)
      assert.match(html, /data-testid="widget-fallback"/)
      assert.match(html, /data-widget-kind="kpi_strip"/)
      assert.doesNotMatch(html, /data-testid="widget-kpi-strip"/)
    }
  })

  it('renders HTML-looking text as escaped text, never markup', () => {
    const html = renderWidget({
      kind: 'kpi_strip',
      title: '<b>Pulse</b>',
      items: [
        {
          label: '<img src=x onerror=alert(1)>',
          value: '<script>alert(1)</script>',
          delta: '<b>up</b>',
          detail: '&amp; notes',
          tone: 'risk',
        },
      ],
    })
    assert.match(html, /data-testid="widget-kpi-strip"/)
    const { document } = parseHTML(`<html><body>${html}</body></html>`)
    assert.equal(document.querySelectorAll('script').length, 0)
    assert.equal(document.querySelectorAll('b').length, 0)
    assert.equal(document.querySelectorAll('img').length, 0)
    for (const el of Array.from(document.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        assert.ok(!/^on/i.test(attr.name), `${el.tagName} must not carry ${attr.name}`)
      }
    }
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.match(html, /&lt;b&gt;up&lt;\/b&gt;/)
  })
})

describe('chart defensive validation and safe rendering', () => {
  const validChart = () => ({
    kind: 'chart',
    title: 'Trend',
    chart_type: 'line',
    unit: 'usd',
    labels: ['A', 'B', 'C'],
    series: [
      { name: 'Actual', values: [1, null, 3], tone: 'accent' },
      { name: 'Plan', values: [2, 2, 4], tone: 'muted' },
    ],
    reference_line: { value: 2.5, label: 'Target' },
  })

  it('falls back for extra keys at every depth, bad shapes, non-finite numbers and booleans', () => {
    const cases = [
      { ...validChart(), onclick: 'alert(1)' },
      { ...validChart(), series: [{ ...validChart().series[0], html: '<b>x</b>' }] },
      { ...validChart(), reference_line: { ...validChart().reference_line, dashed: true } },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [{ name: 'Bad', values: [1, 2] }], extra: 1 },
      { kind: 'chart', chart_type: 'pie', labels: ['A', 'B'], series: [{ name: 'Bad', values: [1, 2] }] },
      { kind: 'chart', chart_type: 'line', labels: ['A'], series: [{ name: 'Bad', values: [1] }] },
      {
        kind: 'chart',
        chart_type: 'line',
        labels: Array.from({ length: 25 }, (_, i) => `d${i}`),
        series: [{ name: 'Bad', values: Array.from({ length: 25 }, (_, i) => i) }],
      },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [] },
      {
        kind: 'chart',
        chart_type: 'line',
        labels: ['A', 'B'],
        series: Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, values: [1, 2] })),
      },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [{ name: 'Bad', values: [1] }] },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [{ name: 'Bad', values: [1, 2, 3] }] },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [{ name: 'Bad', values: [1, Number.NaN] }] },
      {
        kind: 'chart',
        chart_type: 'line',
        labels: ['A', 'B'],
        series: [{ name: 'Bad', values: [1, Number.POSITIVE_INFINITY] }],
      },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [{ name: 'Bad', values: [1, true] }] },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [{ name: 'Bad', values: [1, '2'] }] },
      {
        kind: 'chart',
        chart_type: 'line',
        labels: ['A', 'B'],
        series: [{ name: 'Bad', values: [1, 2], tone: 'good' }],
      },
      { kind: 'chart', chart_type: 'line', labels: ['A', 'B'], series: [{ name: '', values: [1, 2] }] },
      {
        kind: 'chart',
        chart_type: 'line',
        unit: 'bytes',
        labels: ['A', 'B'],
        series: [{ name: 'Bad', values: [1, 2] }],
      },
      {
        kind: 'chart',
        chart_type: 'line',
        labels: ['A', 'B'],
        series: [{ name: 'Bad', values: [1, 2] }],
        reference_line: { value: 1 },
      },
      {
        kind: 'chart',
        chart_type: 'line',
        labels: ['A', 'B'],
        series: [{ name: 'Bad', values: [1, 2] }],
        reference_line: { value: true, label: 'T' },
      },
      {
        kind: 'chart',
        chart_type: 'line',
        labels: ['A', 'B'],
        series: [{ name: 'Bad', values: [1, 2] }],
        reference_line: { value: Number.NaN, label: 'T' },
      },
    ]
    for (const widget of cases) {
      const html = renderWidget(widget)
      assert.match(html, /data-testid="widget-fallback"/)
      assert.match(html, /data-widget-kind="chart"/)
      assert.doesNotMatch(html, /data-testid="widget-chart"/)
    }
  })

  it('renders HTML-looking chart text as escaped text, never markup', () => {
    const html = renderWidget({
      kind: 'chart',
      title: '<b>Trend</b>',
      chart_type: 'bar',
      labels: ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>'],
      series: [{ name: '<b>Actual</b>', values: [1, 2], tone: 'attn' }],
      reference_line: { value: 1, label: '&amp; <i>target</i>' },
    })
    assert.match(html, /data-testid="widget-chart"/)
    const { document } = parseHTML(`<html><body>${html}</body></html>`)
    assert.equal(document.querySelectorAll('script').length, 0)
    assert.equal(document.querySelectorAll('b').length, 0)
    assert.equal(document.querySelectorAll('i').length, 0)
    assert.equal(document.querySelectorAll('img').length, 0)
    for (const el of Array.from(document.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        assert.ok(!/^on/i.test(attr.name), `${el.tagName} must not carry ${attr.name}`)
      }
    }
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.match(html, /&lt;b&gt;Actual&lt;\/b&gt;/)
  })
})

describe('diff defensive validation and safe rendering', () => {
  const validDiff = () => ({
    kind: 'diff',
    title: 'Retry policy',
    path: 'src/retry.py',
    language: 'python',
    mode: 'unified',
    hunks: [
      {
        header: '@@ -1,3 +1,4 @@',
        lines: [
          { op: 'ctx', text: 'def retry(attempt):' },
          { op: 'del', text: '    return attempt' },
          { op: 'add', text: '    return min(attempt, 3)' },
        ],
      },
    ],
  })

  it('renders a unified diff with markers, line numbers, tones, summary and literal line text', () => {
    const widget = validDiff()
    widget.hunks[0].lines[2].text = '<script>alert(1)</script>'
    const html = renderWidget(widget)
    assert.match(html, /data-testid="widget-diff"/)
    assert.match(html, /data-diff-mode="unified"/)
    assert.match(html, /data-testid="diff-path"[^>]*>src\/retry\.py/)
    assert.match(html, /data-testid="diff-summary"[^>]*>1 added · 1 removed/)
    assert.match(html, /data-testid="diff-line"[^>]*data-op="add"/)
    assert.match(html, /data-testid="diff-line"[^>]*data-op="del"/)
    assert.match(html, /data-testid="diff-line"[^>]*data-op="ctx"/)
    assert.match(html, /data-testid="diff-marker"[^>]*>\+/)
    assert.match(html, /data-testid="diff-marker"[^>]*>-/)
    assert.match(html, /live-bg/)
    assert.match(html, /risk-bg/)
    assert.match(html, /diff-old-line/)
    assert.match(html, /diff-new-line/)
    assert.match(html, /overflow-x-auto/)
    assert.match(html, /whitespace-pre/)
    const { document } = parseHTML(`<html><body>${html}</body></html>`)
    assert.equal(document.querySelectorAll('script').length, 0)
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.doesNotMatch(html, /<button|<input|<a\s|<select|<textarea/)
    assert.doesNotMatch(html, /Approve|Send|Defer/)
  })

  it('renders before/after as two labelled panes with an accessible summary', () => {
    const html = renderWidget({
      kind: 'diff',
      title: 'Config change',
      path: 'config/retry.json',
      language: 'json',
      mode: 'before_after',
      before: '{"attempts": 1, "note": "<b>old</b>"}',
      after: '{"attempts": 3, "note": "<script>alert(1)</script>"}',
    })
    assert.match(html, /data-testid="widget-diff"/)
    assert.match(html, /data-diff-mode="before_after"/)
    assert.match(html, /data-testid="diff-before"/)
    assert.match(html, /data-testid="diff-after"/)
    assert.match(html, /@\[560px\]:grid-cols-2/)
    assert.match(html, /data-testid="diff-summary"[^>]*>1 added · 1 removed/)
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.doesNotMatch(html, /<script|<b>/i)
    assert.doesNotMatch(html, /<button|<input|<a\s|<select|<textarea/)
  })

  it('collapses long unified diffs behind a Show all disclosure', () => {
    const lines = Array.from({ length: 30 }, (_, i) => ({ op: 'ctx' as const, text: `line ${i + 1}` }))
    const html = renderWidget({
      kind: 'diff',
      mode: 'unified',
      hunks: [{ lines }],
    })
    assert.match(html, /data-testid="widget-diff"/)
    assert.match(html, /data-testid="diff-show-all"/)
    assert.match(html, />Show all</)
    assert.match(html, /aria-expanded="false"/)
    assert.match(html, /line 20/)
    assert.doesNotMatch(html, /line 21/)
    assert.doesNotMatch(html, /Approve|Send|Defer/)
  })

  it('falls back for extra keys at every depth, bad shapes, oversize input and booleans', () => {
    const cases = [
      { ...validDiff(), onclick: 'alert(1)' },
      { ...validDiff(), hunks: [{ ...validDiff().hunks[0], extra: true }] },
      { ...validDiff(), hunks: [{ ...validDiff().hunks[0], lines: [{ ...validDiff().hunks[0].lines[0], html: '<b>x</b>' }] }] },
      { ...validDiff(), mode: 'side_by_side' },
      { kind: 'diff', mode: 'unified', hunks: [{ lines: [{ op: 'modify', text: 'x' }] }] },
      { kind: 'diff', mode: 'unified', language: 'rust', hunks: [{ lines: [{ op: 'ctx', text: 'x' }] }] },
      { kind: 'diff', mode: 'unified' },
      { kind: 'diff', mode: 'unified', hunks: [] },
      { kind: 'diff', mode: 'unified', hunks: [{ lines: [] }] },
      { kind: 'diff', mode: 'unified', hunks: Array.from({ length: 21 }, () => ({ lines: [{ op: 'ctx', text: 'x' }] })) },
      { kind: 'diff', mode: 'unified', hunks: [{ lines: [{ op: 'ctx', text: 'x' }] }, { lines: [{ op: 'ctx', text: 'y' }] }].map((h, i) => i === 0 ? { lines: Array.from({ length: 100 }, () => ({ op: 'ctx', text: 'x' })) } : { lines: Array.from({ length: 101 }, () => ({ op: 'ctx', text: 'y' })) }) },
      { kind: 'diff', mode: 'unified', hunks: [{ lines: [{ op: 'ctx', text: 'x'.repeat(401) }] }] },
      { kind: 'diff', mode: 'unified', hunks: [{ lines: [{ op: 'ctx', text: true }] }] },
      { kind: 'diff', mode: 'unified', hunks: [{ lines: [{ op: 'ctx', text: 7 }] }] },
      { kind: 'diff', mode: 'before_after', before: 'old' },
      { kind: 'diff', mode: 'before_after', after: 'new' },
      { kind: 'diff', mode: 'before_after', before: true, after: 'new' },
      { kind: 'diff', mode: 'before_after', before: '', after: 'new' },
      { kind: 'diff', mode: 'before_after', before: '   ', after: 'new' },
      { kind: 'diff', mode: 'before_after', before: 'x'.repeat(4001), after: 'new' },
      { kind: 'diff', mode: 'before_after', before: 'old', after: 'new', hunks: [] },
      { ...validDiff(), before: 'old' },
      { ...validDiff(), title: '<script>alert(1)</script>' },
      { ...validDiff(), path: '<img src=x onerror=alert(1)>' },
      { ...validDiff(), hunks: [{ ...validDiff().hunks[0], header: '<b>@@ -1 +1 @@</b>' }] },
      { ...validDiff(), title: true },
    ]
    for (const widget of cases) {
      const html = renderWidget(widget)
      assert.match(html, /data-testid="widget-fallback"/)
      assert.match(html, /data-widget-kind="diff"/)
      assert.doesNotMatch(html, /data-testid="widget-diff"/)
    }
  })
})


describe('checklist defensive validation and safe rendering', () => {
  const validChecklist = () => ({
    kind: 'checklist',
    title: 'Release checks',
    items: [
      { label: 'Unit tests pass', status: 'done', note: '412 passed in 3.1s' },
      { label: 'Integration suite queued', status: 'pending' },
      { label: 'Waiting on security sign-off', status: 'blocked', note: 'Owner review pending' },
      { label: 'Canary rollout', status: 'failed', note: 'Replica lag peaked at 4.2s' },
      { label: 'Docs refresh', status: 'skipped' },
    ],
  })

  it('renders every status with an icon plus a text label, counts summary, wrap and width cap', () => {
    const widget = validChecklist()
    widget.items[0].label = `Long label ${'that keeps going '.repeat(8)}end`
    const html = renderWidget(widget)
    assert.match(html, /data-testid="widget-checklist"/)
    assert.match(html, /data-widget-kind="checklist"/)
    assert.match(html, /role="group"/)
    assert.match(
      html,
      /aria-label="Checklist: Release checks\. 5 items: 1 done, 1 pending, 1 blocked, 1 failed, 1 skipped\."/,
    )
    assert.match(
      html,
      /data-testid="checklist-summary"[^>]*>5 items · 1 done · 1 pending · 1 blocked · 1 failed · 1 skipped/,
    )
    assert.equal((html.match(/data-testid="checklist-item"/g) || []).length, 5)
    assert.equal((html.match(/data-testid="checklist-status-icon"/g) || []).length, 5)
    assert.match(html, /aria-hidden="true"/)
    for (const status of ['done', 'pending', 'blocked', 'failed', 'skipped']) {
      assert.match(html, new RegExp(`data-testid="checklist-item"[^>]*data-status="${status}"`))
      assert.match(html, new RegExp(`data-testid="checklist-status"[^>]*data-status="${status}"`))
    }
    for (const label of ['Done', 'Pending', 'Blocked', 'Failed', 'Skipped']) {
      assert.match(html, new RegExp(`>${label}</span>`))
    }
    assert.match(html, /max-w-\[760px\]/)
    assert.match(html, /break-words/)
    assert.match(html, /whitespace-pre-wrap/)
    assert.match(html, /min-w-0/)
    assert.match(html, /live-bg/)
    assert.match(html, /attn-bg/)
    assert.match(html, /risk-bg/)
    assert.match(html, /data-testid="checklist-label"[^>]*>Long label/)
    assert.match(html, /data-testid="checklist-note"[^>]*>412 passed in 3\.1s/)
    assert.doesNotMatch(html, /<button|<input|<a\s|<select|<textarea|type="checkbox"/)
    assert.doesNotMatch(html, /Approve|Send|Defer/)
  })

  it('accepts the 30-item, 200-char label and 300-char note limits', () => {
    const html = renderWidget({
      kind: 'checklist',
      items: Array.from({ length: 30 }, (_, i) => ({
        label: `${i} ${'x'.repeat(200 - String(i).length - 1)}`,
        status: 'done',
        note: 'y'.repeat(300),
      })),
    })
    assert.match(html, /data-testid="widget-checklist"/)
    assert.equal((html.match(/data-testid="checklist-item"/g) || []).length, 30)
    assert.match(html, /data-testid="checklist-summary"[^>]*>30 items · 30 done · 0 pending/)
  })

  it('renders safe literal characters as text, never markup', () => {
    const html = renderWidget({
      kind: 'checklist',
      title: 'a & b and 3 > 2',
      items: [{ label: 'check a + b', status: 'pending', note: '1 + 2 and 3 > 2' }],
    })
    assert.match(html, /data-testid="widget-checklist"/)
    const { document } = parseHTML(`<html><body>${html}</body></html>`)
    assert.equal(document.querySelector('h3')?.textContent, 'a & b and 3 > 2')
    assert.equal(document.querySelector('[data-testid="checklist-label"]')?.textContent, 'check a + b')
    assert.equal(document.querySelector('[data-testid="checklist-note"]')?.textContent, '1 + 2 and 3 > 2')
  })

  it('falls back for extra keys at every depth, bad shapes, oversize input, booleans and HTML-looking text', () => {
    const cases = [
      { ...validChecklist(), onclick: 'alert(1)' },
      { ...validChecklist(), id: 'widget-id-not-allowed' },
      { ...validChecklist(), items: [{ ...validChecklist().items[0], extra: 1 }] },
      { ...validChecklist(), items: [{ ...validChecklist().items[0], detail: 'old', meta: 'old' }] },
      { kind: 'checklist', items: [] },
      { kind: 'checklist', items: Array.from({ length: 31 }, () => ({ label: 'Step', status: 'done' })) },
      { kind: 'checklist' },
      { kind: 'checklist', items: 'not a list' },
      { kind: 'checklist', items: ['not an object'] },
      { kind: 'checklist', items: [{ label: 'Step' }] },
      { kind: 'checklist', items: [{ status: 'done' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'complete' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'pass' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: true }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 7 }] },
      { kind: 'checklist', items: [{ label: 'Step', status: null }] },
      { kind: 'checklist', items: [{ label: true, status: 'done' }] },
      { kind: 'checklist', items: [{ label: 7, status: 'done' }] },
      { kind: 'checklist', items: [{ label: '', status: 'done' }] },
      { kind: 'checklist', items: [{ label: '   ', status: 'done' }] },
      { kind: 'checklist', items: [{ label: 'x'.repeat(201), status: 'done' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'done', note: '' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'done', note: '   ' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'done', note: true }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'done', note: 7 }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'done', note: 'x'.repeat(301) }] },
      { ...validChecklist(), title: '<script>alert(1)</script>' },
      { ...validChecklist(), title: '&amp;' },
      { ...validChecklist(), title: true },
      { kind: 'checklist', items: [{ label: '<img src=x onerror=alert(1)>', status: 'done' }] },
      { kind: 'checklist', items: [{ label: '<b>bold</b>', status: 'done' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'done', note: 'see javascript:alert(1)' }] },
      { kind: 'checklist', items: [{ label: 'Step', status: 'done', note: '<i>note</i>' }] },
    ]
    for (const widget of cases) {
      const html = renderWidget(widget)
      assert.match(html, /data-testid="widget-fallback"/)
      assert.match(html, /data-widget-kind="checklist"/)
      assert.doesNotMatch(html, /data-testid="widget-checklist"/)
      assert.doesNotMatch(html, /<script|<img|<b>|<i>/i)
    }
  })
})

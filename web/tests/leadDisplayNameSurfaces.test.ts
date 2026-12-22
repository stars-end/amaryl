/**
 * The remaining display-only surfaces for `[web.leads.<slug>] display_name`:
 *   - the phone sessions sheet group heading (display label, canonical repo key),
 *   - the empty-pane quick-pick target label (display label, canonical target),
 *   - the Issues lane heading (display label, canonical lane/aria-label),
 *   - Home's briefs product name (configured display_name wins over product_name),
 *   - the Feed drawer's owner_label (leading canonical repo/slug rewritten, suffix kept).
 *
 * Keys, routes, filters, links and hues stay canonical everywhere; the display name is
 * only ever the text a surface paints.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import { ownerDisplayLabel, resolveProductDisplayName } from '../src/views/homeScopesModel.ts'
import { briefKey, buildHomeInboxData } from '../src/inbox/inboxUnifiedModel.ts'
import type { LeadRow, ProductScope, QueueItem, SoftAlert, WorkLane } from '../src/types.ts'

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8')

const lead = (repo: string, display_name?: string): LeadRow => ({
  lead: `${repo}:oc`,
  slug: repo,
  repo,
  state: 'idle',
  receipt_age: '',
  active_workers_estimate: false,
  stale_workers: 0,
  is_stale: false,
  current: null,
  ...(display_name !== undefined ? { display_name } : {}),
})

const product = (repo: string, product_name: string): ProductScope =>
  ({
    repo,
    product_name,
    is_platform: false,
    headline: `Brief for ${product_name}`,
    updated_at: '2026-01-01T00:00:00Z',
    updated_by: 'fixture',
    summary_age_seconds: 60,
    summary_stale: false,
    deltas_since_summary: 0,
    dev_sha: '0000000',
    lead_target: `${repo}:oc`,
    agy_target: `${repo}:agy`,
    active_workers_count: 0,
    active_workers: [],
    merged_24h: 0,
    closed_24h: 0,
    shipped_24h_items: [],
    last_ship_at: new Date(0).toISOString(),
    quiet_hours: 0.5,
    is_quiet: false,
    unmapped_active: [],
    tracks: [],
    recently_completed_tracks: [],
  }) as ProductScope

const { WorkView } = (await loadTsx('src/components/WorkView.tsx')) as {
  WorkView: (p: never) => unknown
}
const { FeedDrawer } = (await loadTsx('src/shell/FeedDrawer.tsx')) as {
  FeedDrawer: (p: never) => unknown
}
const { UnifiedInboxView } = (await loadTsx('src/inbox/UnifiedInboxView.tsx')) as {
  UnifiedInboxView: (p: never) => unknown
}

describe('display_name: Feed owner_label helper (display only)', () => {
  const leads: LeadRow[] = [
    lead('lumen-park', 'Lumen Park Studio'),
    lead('quill-ferry'),
    { ...lead('atlas-core', 'Atlas Core Pro'), repo: undefined },
    lead('blank-lead', '   '),
  ]

  it('rewrites a leading canonical repo or slug and keeps the trailing role suffix', () => {
    assert.equal(ownerDisplayLabel('lumen-park', leads), 'Lumen Park Studio')
    assert.equal(ownerDisplayLabel('lumen-park owner', leads), 'Lumen Park Studio owner')
    assert.equal(ownerDisplayLabel('lumen-park worker', leads), 'Lumen Park Studio worker')
    assert.equal(ownerDisplayLabel('lumen-park opencode', leads), 'Lumen Park Studio opencode')
    assert.equal(ownerDisplayLabel('lumen-park · agy', leads), 'Lumen Park Studio · agy')
    assert.equal(ownerDisplayLabel('atlas-core owner', leads), 'Atlas Core Pro owner', 'a slug-only lead matches too')
  })

  it('leaves unrenamed, unknown and non-lead labels untouched', () => {
    assert.equal(ownerDisplayLabel('quill-ferry', leads), 'quill-ferry')
    assert.equal(ownerDisplayLabel('quill-ferry owner', leads), 'quill-ferry owner')
    assert.equal(ownerDisplayLabel('blank-lead owner', leads), 'blank-lead owner', 'blank display_name is unset')
    assert.equal(ownerDisplayLabel('orchid-bay', leads), 'orchid-bay')
    assert.equal(ownerDisplayLabel('orchid-bay worker', leads), 'orchid-bay worker')
    assert.equal(ownerDisplayLabel('lumen-park-2 owner', leads), 'lumen-park-2 owner', 'never a prefix rewrite')
    for (const label of ['Codex agent', 'Worker', 'Unattributed', 'You', 'No owner', '']) {
      assert.equal(ownerDisplayLabel(label, leads), label, `${label || 'empty'} stays untouched`)
    }
    assert.equal(ownerDisplayLabel('lumen-park owner'), 'lumen-park owner', 'no leads: untouched')
  })
})

describe('display_name: Home brief product name precedence', () => {
  const leads = [lead('lumen-park', 'Lumen Park Studio'), lead('orchid-bay')]
  const products = [product('lumen-park', 'Lumen Park'), product('orchid-bay/ledger', 'Orchid Ledger')]

  it('a configured lead display_name wins over a product scope name', () => {
    assert.equal(resolveProductDisplayName('lumen-park', products, leads), 'Lumen Park Studio')
  })

  it('keeps product_name as the fallback for an unrenamed or blank lead, then the repo', () => {
    assert.equal(resolveProductDisplayName('orchid-bay/ledger', products, leads), 'Orchid Ledger')
    assert.equal(resolveProductDisplayName('lumen-park', products, [lead('lumen-park', '   ')]), 'Lumen Park')
    assert.equal(resolveProductDisplayName('lumen-park', products), 'Lumen Park')
    assert.equal(resolveProductDisplayName('unknown-repo', products, leads), 'unknown-repo')
    assert.equal(resolveProductDisplayName('', products, leads), 'Workspace')
  })
})

describe('display_name: Issues lane heading', () => {
  const lane = (name: string): WorkLane => ({
    lane: name,
    in_flight: [{ issue: { id: `fx-${name}`, title: 'Fixture task', status: 'in_progress', priority: 2 } }],
    stuck: [],
    shipped: [],
  })
  const render = (leads: LeadRow[]): string =>
    renderToStaticMarkup(
      createElement(WorkView as never, {
        lanes: [lane('lumen-park'), lane('quill-ferry'), lane('orchid-bay')],
        leads,
        asOf: null,
        onOpenDetail: () => {},
      } as never),
    )

  it('shows the owning lead display_name while the section aria-label keeps the canonical lane', () => {
    const html = render([lead('lumen-park', 'Lumen Park Studio'), lead('quill-ferry'), lead('orchid-bay')])
    const headings = [...html.matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].map((m) => m[1].trim())
    assert.deepEqual(headings, ['Lumen Park Studio', 'quill-ferry', 'orchid-bay'])
    assert.match(html, /<section[^>]*aria-label="lumen-park"/)
    assert.match(html, /<section[^>]*aria-label="quill-ferry"/)
    assert.match(html, /<section[^>]*aria-label="orchid-bay"/)
    assert.doesNotMatch(html, /aria-label="Lumen Park Studio"/)
  })

  it('renders the canonical lane when no lead display_name is configured', () => {
    const html = render([])
    const headings = [...html.matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].map((m) => m[1].trim())
    assert.deepEqual(headings, ['lumen-park', 'quill-ferry', 'orchid-bay'])
  })
})

describe('display_name: FeedDrawer owner labels', () => {
  const needs: QueueItem[] = [
    {
      id: 'fx-gate-red',
      section: 'NEEDS YOU',
      needs_you: true,
      title: 'Ship the retry patch?',
      subtitle: '',
      detail: '',
      ask_headline: 'Ship the retry patch?',
      owner_label: 'lumen-park',
      age: '6h',
      repo: 'lumen-park',
      lead: 'lumen-park:oc',
    },
    {
      id: 'fx-gate-p0',
      section: 'NEEDS YOU',
      needs_you: true,
      title: 'Cut over the read replica?',
      subtitle: '',
      detail: '',
      ask_headline: 'Cut over the read replica?',
      owner_label: 'quill-ferry owner',
      age: '1h',
      repo: 'quill-ferry',
      lead: 'quill-ferry:oc',
    },
    {
      id: 'fx-gate-tool',
      section: 'NEEDS YOU',
      needs_you: true,
      title: 'Close out the fixture audit?',
      subtitle: '',
      detail: '',
      ask_headline: 'Close out the fixture audit?',
      owner_label: 'Codex agent',
      age: '2h',
    },
  ]
  const waiting: QueueItem[] = [
    {
      id: 'fx-wait-stuck',
      section: 'WAITING',
      needs_you: false,
      title: 'Stuck delivery',
      subtitle: '',
      detail: '',
      ask_headline: 'Stuck delivery',
      owner_label: 'lumen-park worker',
      age: '3h',
    },
  ]
  const render = (leads: LeadRow[]): string =>
    renderToStaticMarkup(
      createElement(FeedDrawer as never, {
        open: true,
        pinned: true,
        embedded: true,
        passkey: true,
        needs,
        alerts: [],
        waiting,
        holds: [],
        recent: [],
        quotaAlerts: [],
        products: [],
        leads,
        onClose: () => {},
        onTogglePin: () => {},
        onSubmitAnswer: async () => true,
        onOpenAsk: () => {},
        onOpenSession: () => {},
        onOpenDetail: () => {},
      } as never),
    )

  it('renders a renamed lead owner_label in Needs you and in Stuck deliveries, suffix preserved', () => {
    const html = render([lead('lumen-park', 'Lumen Park Studio'), lead('quill-ferry', 'Quill Ferry'), lead('orchid-bay')])
    assert.match(html, />Lumen Park Studio</)
    assert.match(html, />Lumen Park Studio worker</)
    assert.match(html, />Quill Ferry owner</)
    assert.match(html, />Codex agent</, 'a non-lead label is untouched')
    assert.doesNotMatch(html, />lumen-park</)
    assert.doesNotMatch(html, />quill-ferry owner</)
    assert.doesNotMatch(html, /Lumen Park Studio Studio/)
  })

  it('leaves owner labels canonical when no lead display_name is configured', () => {
    const html = render([])
    assert.match(html, />lumen-park</)
    assert.match(html, />quill-ferry owner</)
    assert.doesNotMatch(html, /Lumen Park Studio/)
  })
})

describe('display_name: Home briefs product name', () => {
  const products = [product('lumen-park', 'Lumen Park'), product('orchid-bay/ledger', 'Orchid Ledger')]
  const data = buildHomeInboxData({ needs: [], products })
  const selected = { kind: 'brief', key: briefKey('lumen-park'), item: data.briefs[0] }
  const render = (leads: LeadRow[]): string =>
    renderToStaticMarkup(
      createElement(UnifiedInboxView as never, {
        data,
        selected,
        isNarrow: false,
        ask: null,
        leads,
        onSelect: () => {},
        onBack: () => {},
        onOpenSession: () => {},
        onDetail: () => {},
        onRefreshBrief: () => {},
      } as never),
    )

  it('names a brief row, pane, and refresh labels by the configured lead display_name', () => {
    const html = render([lead('lumen-park', 'Lumen Park Studio'), lead('orchid-bay')])
    assert.match(html, /data-testid="brief-pane" data-repo="lumen-park"/, 'the pane key stays canonical')
    assert.match(html, /<span data-testid="brief-name">Lumen Park Studio<\/span>/)
    assert.match(html, /aria-label="Refresh Lumen Park Studio brief"/)
    // The list row's title uses the same display name, and the unrenamed product keeps product_name.
    const lumenRow = /data-testid="inbox-brief-row"[^>]*data-repo="lumen-park"[\s\S]*?line-clamp-1[^>]*>([^<]*)</.exec(html)
    assert.equal(lumenRow?.[1], 'Lumen Park Studio')
    const ledgerRow = /data-testid="inbox-brief-row"[^>]*data-repo="orchid-bay\/ledger"[\s\S]*?line-clamp-1[^>]*>([^<]*)</.exec(html)
    assert.equal(ledgerRow?.[1], 'Orchid Ledger', 'unrenamed lead falls back to product_name')
  })

  it('keeps product_name as the fallback when no lead display_name is configured', () => {
    const html = render([])
    assert.match(html, /<span data-testid="brief-name">Lumen Park<\/span>/)
    assert.doesNotMatch(html, /Lumen Park Studio/)
  })

  it('threads leads from App through InboxRail and UnifiedInboxView to both list and pane', () => {
    const app = read('App.tsx')
    const inboxStart = app.indexOf('<UnifiedInboxView')
    assert.ok(inboxStart >= 0)
    const inboxBlock = app.slice(inboxStart, app.indexOf('/>', inboxStart))
    assert.match(inboxBlock, /leads=\{board\?\.leads\}/)
    const railStart = app.indexOf('<InboxRail')
    assert.ok(railStart >= 0)
    const railBlock = app.slice(railStart, app.indexOf('data={homeInboxData}', railStart) + 20)
    assert.match(railBlock, /leads=\{board\?\.leads\}/)

    const rail = read('shell/InboxRail.tsx')
    assert.match(rail, /leads\?: LeadRow\[\]/)
    assert.match(rail, /import type \{[^}]*\bLeadRow\b[^}]*\} from '\.\.\/types'/)
    assert.match(rail, /<UnifiedInboxView[\s\S]*?leads=\{leads\}/)

    const view = read('inbox/UnifiedInboxView.tsx')
    assert.match(view, /leads\?: LeadRow\[\]/)
    assert.match(view, /<UnifiedInboxList[\s\S]*?leads=\{leads\}/)
    assert.match(view, /<UnifiedInboxPane[\s\S]*?leads=\{leads\}/)
  })
})

describe('display_name: Inbox alert Discuss button', () => {
  const alert = (key: string, repo: string): SoftAlert => ({
    version: 1,
    key,
    severity: 'error',
    status: 'active',
    source: 'fixture',
    repo,
    bead: 'fx-alert',
    summary: `Alert for ${repo}`,
    action: 'Inspect fixture alert',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    resolved_at: null,
    ttl_seconds: 600,
    needs_founder: false,
  })
  const data = buildHomeInboxData({
    needs: [],
    alerts: [alert('renamed', 'lumen-park'), alert('plain', 'orchid-bay')],
  })
  const render = (alertKey: string, leads: LeadRow[]): string => {
    const item = data.alerts.find((i) => i.id === `alert:${alertKey}`)
    assert.ok(item, `expected an alert item for ${alertKey}`)
    return renderToStaticMarkup(
      createElement(UnifiedInboxView as never, {
        data,
        selected: { kind: 'update', key: item.key, item },
        isNarrow: false,
        ask: null,
        leads,
        onSelect: () => {},
        onBack: () => {},
        onOpenSession: () => {},
        onDetail: () => {},
        onDiscussAlertAgy: () => {},
      } as never),
    )
  }

  it('labels the alert Discuss button with the owning lead display_name while the key stays canonical', () => {
    const html = render('renamed', [lead('lumen-park', 'Lumen Park Studio'), lead('orchid-bay')])
    const button = /<button[^>]*data-testid="update-discuss-agy-alert"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? ''
    assert.match(button, /title="Discuss with Lumen Park Studio · agy"/)
    assert.match(button, />Discuss with Lumen Park Studio · agy</)
    assert.doesNotMatch(button, /lumen-park/)
    assert.match(html, /data-key="update:alert:renamed"/)
    assert.doesNotMatch(html, /data-key="[^"]*Lumen Park Studio/)
  })

  it('keeps the canonical repo on the alert Discuss button for an unrenamed lead', () => {
    const html = render('plain', [lead('lumen-park', 'Lumen Park Studio'), lead('orchid-bay')])
    const button = /<button[^>]*data-testid="update-discuss-agy-alert"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? ''
    assert.match(button, /title="Discuss with orchid-bay · agy"/)
    assert.match(button, />Discuss with orchid-bay · agy</)
    assert.doesNotMatch(button, /Lumen Park Studio/)
  })

  it('keeps the canonical alert as the discuss target', () => {
    const pane = read('inbox/UnifiedInboxPane.tsx')
    assert.match(pane, /onClick=\{\(\) => onDiscussAlertAgy\(alert\)\}/)
    assert.match(pane, /repoDisplayName\(alert\.repo \|\| 'workspace', leads\)/)
  })
})

describe('display_name: SessionCanvas phone sheet and empty-pane quick-pick', () => {
  const canvas = read('sessions/SessionCanvas.tsx')
  const model = read('sessions/model.ts')

  it('exports targetDisplayLabel from the session model and uses it in the empty-pane quick-pick', () => {
    const labelsImport = /import\s*\{([\s\S]*?)\}\s*from '\.\/labels\.ts'/.exec(model)?.[1] ?? ''
    assert.match(labelsImport, /\btargetDisplayLabel\b/, 'model imports targetDisplayLabel from labels')
    assert.match(model, /export\s*\{[^}]*\btargetDisplayLabel\b[^}]*\}/, 'model re-exports targetDisplayLabel')
    const modelImport = /import\s*\{([\s\S]*?)\}\s*from '\.\/model'/.exec(canvas)?.[1] ?? ''
    assert.match(modelImport, /\btargetDisplayLabel\b/, 'SessionCanvas imports targetDisplayLabel from ./model')
    const empty = canvas.slice(canvas.indexOf('function EmptyCanvas('), canvas.indexOf('function ProblemPane('))
    assert.match(empty, /targetDisplayLabel\(t\.target_name,\s*model\.leadRow\(t\.target_name\)\)/)
    assert.doesNotMatch(empty, /\{targetLabel\(t\.target_name\)\}/, 'the quick-pick no longer paints the raw target label')
  })

  it('renders the phone sessions sheet group heading from the display label while data-repo stays canonical', () => {
    const sheet = canvas.slice(canvas.indexOf('const SHEET_HEIGHT'), canvas.indexOf('const ActiveSlotContext'))
    assert.match(sheet, /data-testid="phone-repo-sheet-group-name">\{g\.label\}<\/span>/)
    assert.doesNotMatch(sheet, /data-testid="phone-repo-sheet-group-name">\{g\.repo\}</)
    assert.match(sheet, /data-testid="phone-repo-sheet-group"[\s\S]{0,200}?data-repo=\{g\.repo\}/)
    assert.match(sheet, /data-key=\{r\.key\}/)
    assert.match(sheet, /data-repo=\{r\.repo\}/)
  })
})

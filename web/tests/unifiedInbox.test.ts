import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseHash } from '../src/app/route.ts'
import { trackScopeFor } from '../src/views/homeScopesModel.ts'
import {
  HOME_INBOX_SECTION_ORDER,
  askKey,
  buildHomeInboxData,
  buildInboxData,
  buildUpdateItems,
  buildAlertItems,
  compareAlertsByPriority,
  defaultHomeInboxSelection,
  findHomeInboxSelection,
  findInboxSelection,
  gatePillLabel,
  parseSelectionKey,
  briefKey,
  artifactKey,
  briefTracks,
  briefStale,
  emptySectionCopy,
  artifactMeta,
  type HomeInboxData,
} from '../src/inbox/inboxUnifiedModel.ts'
import type { FeedItem } from '../src/shell/feedModel.ts'
import type { InboxSessionBundle } from '../src/inbox/inboxUnifiedModel.ts'
import type { ProductScope, QueueItem, ScopeTrack, SoftAlert, WidgetEntry } from '../src/types.ts'

const gate = (over: Partial<QueueItem> & { id: string }): QueueItem => ({
  title: over.id,
  subtitle: '',
  detail: '',
  section: 'NEEDS YOU',
  needs_you: true,
  ask: over.id,
  ask_headline: over.id,
  ...over,
})

const feedItem = (over: Partial<FeedItem> & { id: string }): FeedItem => ({
  kind: 'shipped',
  title: over.id,
  meta: 'Shipped',
  age: '1m',
  ts: 1,
  ...over,
})

const alert = (over: Partial<SoftAlert> & { key: string }): SoftAlert => ({
  version: 1,
  severity: 'warn',
  status: 'active',
  source: 'fixture',
  repo: 'repo-one',
  bead: 'fx-1',
  summary: over.key,
  action: 'Inspect',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  resolved_at: null,
  ttl_seconds: 600,
  ...over,
})

const track = (over: Partial<ScopeTrack> & { id: string }): ScopeTrack => ({
  id: over.id,
  name: over.id,
  repo: 'repo-one',
  summary: '',
  epic_ids: [],
  epics: [],
  children: [],
  done: 1,
  total: 2,
  in_progress: 1,
  blocked: 0,
  open: 1,
  closed_24h: 0,
  verifying_dev: false,
  status: 'active',
  shipped_at: '',
  latest_proof: '',
  next_milestone: '',
  active_workers: [],
  recent_prs: [],
  ...over,
})

const product = (over: Partial<ProductScope> & { repo: string }): ProductScope => ({
  repo: over.repo,
  product_name: over.repo,
  is_platform: false,
  headline: `Brief for ${over.repo}`,
  updated_at: '2026-01-01T00:00:00Z',
  updated_by: 'fixture',
  summary_age_seconds: 60,
  summary_stale: false,
  deltas_since_summary: 0,
  dev_sha: '0000000',
  lead_target: `${over.repo}:oc`,
  agy_target: `${over.repo}:agy`,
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
  ...over,
})

const choices: WidgetEntry[] = [
  {
    index: 0,
    widget: {
      kind: 'choices',
      title: 'Ship the retry patch?',
      prompt: 'Pick one; your reply goes to the session as a normal message.',
      options: [{ label: 'Ship behind a flag', detail: 'Reversible, ships today' }, { label: 'Hold' }],
    },
  },
]

const session = (over: Partial<InboxSessionBundle> & { targetName: string }): InboxSessionBundle => ({
  targetName: over.targetName,
  sessionId: `${over.targetName}-ses`,
  harness: 'agy',
  repo: 'repo-one',
  label: over.targetName,
  messages: [
    { id: 'u1', role: 'user', text: 'question' },
    { id: 'a1', role: 'assistant', text: 'Pick one.', at: '2026-01-01T00:10:00Z', widgets: choices },
  ],
  ...over,
})

describe('unified Home inbox slice: sections, pill and selection', () => {
  it('lists the sections in the fixed spec order with Alerts above Updates', () => {
    assert.deepEqual([...HOME_INBOX_SECTION_ORDER], ['decisions', 'discussions', 'briefings', 'alerts', 'updates'])
    const data = buildHomeInboxData({
      needs: [gate({ id: 'a' })],
      products: [product({ repo: 'repo-one' })],
      sessions: [session({ targetName: 'repo-one:agy' })],
      feed: [feedItem({ id: 'f1', ts: 10 })],
    })
    assert.deepEqual(data.sections, ['decisions', 'discussions', 'briefings', 'alerts', 'updates'])
  })

  it('lists gates in the server flat order (priority, repo rank, oldest wait) and updates newest first', () => {
    const data = buildHomeInboxData({
      needs: [
        gate({ id: 'p2-late', effective_priority: 2, repo_rank: 0, wait_since: '2026-01-05T00:00:00Z' }),
        gate({ id: 'p1-new', effective_priority: 1, repo_rank: 2, wait_since: '2026-01-03T00:00:00Z' }),
        gate({ id: 'p2-old', effective_priority: 2, repo_rank: 0, wait_since: '2026-01-01T00:00:00Z' }),
        gate({ id: 'p0', effective_priority: 0, repo_rank: 9, wait_since: '2026-01-02T00:00:00Z' }),
      ],
      feed: [
        feedItem({ id: 'f-old', ts: Date.parse('2026-01-01T00:00:00Z') }),
        feedItem({ id: 'f-new', ts: Date.parse('2026-01-03T00:00:00Z') }),
      ],
      alerts: [alert({ key: 'a1', updated_at: '2026-01-02T00:00:00Z' })],
    })
    assert.deepEqual(data.priority.map((i) => i.id), ['p0', 'p1-new', 'p2-old', 'p2-late'])
    assert.deepEqual(data.other, [], 'one list, not two buckets')
    assert.deepEqual(data.gates.map((i) => i.id), ['p0', 'p1-new', 'p2-old', 'p2-late'])
    assert.deepEqual(
      data.updates.map((i) => i.title),
      ['f-new', 'a1', 'f-old'],
    )
  })

  it('collapses empty gates to the one-line 0 gates pill and omits it when gates exist', () => {
    assert.equal(gatePillLabel(0), '0 gates')
    assert.equal(gatePillLabel(1), '1 gate')
    assert.equal(gatePillLabel(3), '3 gates')
    const empty = buildHomeInboxData({
      needs: [],
      feed: [feedItem({ id: 'f1' })],
    })
    assert.equal(empty.gateCount, 0)
    assert.equal(empty.gatesPill, '0 gates')
    const nonEmpty = buildHomeInboxData({ needs: [gate({ id: 'a' })] })
    assert.equal(nonEmpty.gateCount, 1)
    assert.equal(nonEmpty.gatesPill, null)
  })

  it('selects the first gate by default, then the first artifact, brief, and only then an update', () => {
    const withGate = buildHomeInboxData({
      needs: [
        gate({ id: 'second', effective_priority: 2, wait_since: '2026-01-01T00:00:00Z' }),
        gate({ id: 'first', effective_priority: 1, wait_since: '2026-01-02T00:00:00Z' }),
      ],
      products: [product({ repo: 'repo-one' })],
      sessions: [session({ targetName: 'repo-one:agy' })],
      feed: [feedItem({ id: 'f1' })],
    })
    assert.equal(defaultHomeInboxSelection(withGate), askKey('first'))
    assert.equal(defaultHomeInboxSelection(withGate, { routeAskId: 'second' }), askKey('second'))

    // No gates: a session artifact is the next thing worth a look, then a brief, then the feed.
    const noGates = buildHomeInboxData({
      needs: [],
      products: [product({ repo: 'repo-one' })],
      sessions: [session({ targetName: 'repo-one:agy' })],
      feed: [feedItem({ id: 'f1', ts: 1 }), feedItem({ id: 'f2', ts: 2 })],
    })
    assert.equal(defaultHomeInboxSelection(noGates), artifactKey('repo-one:agy', 'a1'))

    const briefOnly = buildHomeInboxData({
      needs: [],
      products: [product({ repo: 'repo-one' })],
      feed: [feedItem({ id: 'f1', ts: 1 })],
    })
    assert.equal(defaultHomeInboxSelection(briefOnly), briefKey('repo-one'))

    const noGatesNoBrief = buildHomeInboxData({
      needs: [],
      feed: [feedItem({ id: 'f1', ts: 1 }), feedItem({ id: 'f2', ts: 2 })],
    })
    assert.equal(defaultHomeInboxSelection(noGatesNoBrief), 'update:f2')

    const empty = buildHomeInboxData({ needs: [], feed: [] })
    assert.equal(defaultHomeInboxSelection(empty), null)
  })

  it('resolves a selected key to a gate, an artifact, a brief or an update', () => {
    assert.deepEqual(parseSelectionKey('ask:g1'), { kind: 'ask', key: 'ask:g1' })
    assert.deepEqual(parseSelectionKey('update:u1'), { kind: 'update', key: 'update:u1' })
    assert.deepEqual(parseSelectionKey('brief:repo-one'), { kind: 'brief', key: 'brief:repo-one' })
    assert.deepEqual(parseSelectionKey(artifactKey('repo-one:agy', 'a1')), {
      kind: 'artifact',
      key: artifactKey('repo-one:agy', 'a1'),
    })
    const data = buildHomeInboxData({
      needs: [gate({ id: 'g1', bucket: 'priority' })],
      products: [product({ repo: 'repo-one' })],
      sessions: [session({ targetName: 'repo-one:agy' })],
      feed: [feedItem({ id: 'u1', title: 'Merged PR #9' })],
    })
    const gateSel = findHomeInboxSelection(data, askKey('g1'))
    assert.equal(gateSel.kind, 'gate')
    assert.equal(gateSel.kind === 'gate' ? gateSel.item.id : '', 'g1')
    const updateSel = findHomeInboxSelection(data, 'update:u1')
    assert.equal(updateSel.kind, 'update')
    assert.equal(updateSel.kind === 'update' ? updateSel.item.title : '', 'Merged PR #9')
    const artifactSel = findHomeInboxSelection(data, artifactKey('repo-one:agy', 'a1'))
    assert.equal(artifactSel.kind, 'artifact')
    assert.equal(artifactSel.kind === 'artifact' ? artifactSel.item.widgets[0]?.widget.title : '', 'Ship the retry patch?')
    const briefSel = findHomeInboxSelection(data, briefKey('repo-one'))
    assert.equal(briefSel.kind, 'brief')
    assert.equal(briefSel.kind === 'brief' ? briefSel.item.product.repo : '', 'repo-one')
    assert.equal(findHomeInboxSelection(data, 'update:missing').kind, 'none')
    assert.equal(findHomeInboxSelection(data, null).kind, 'none')
  })
})

describe('unified Home inbox slice: briefings', () => {
  it('builds one brief per repo, in product order, keyed by repo', () => {
    const data = buildHomeInboxData({
      needs: [],
      products: [product({ repo: 'alpha' }), product({ repo: 'beta' })],
    })
    assert.deepEqual(data.briefs.map((b) => b.key), [briefKey('alpha'), briefKey('beta')])
    assert.equal(data.briefs[0]?.product.headline, 'Brief for alpha')
    assert.deepEqual(buildHomeInboxData({ needs: [] }).briefs, [])
  })

  it('derives the drill-in tracks from the brief and keeps its stale state', () => {
    const withTracks = product({
      repo: 'repo-one',
      tracks: [track({ id: 't1', name: 'Search ranking' }), track({ id: 't2', name: 'Sync' })],
    })
    const rows = briefTracks(withTracks)
    assert.deepEqual(
      rows.map((r) => [r.id, r.name, r.href]),
      [
        ['t1', 'Search ranking', '#/issues?track=repo-one%3At1'],
        ['t2', 'Sync', '#/issues?track=repo-one%3At2'],
      ],
    )
    assert.deepEqual(briefTracks(product({ repo: 'repo-one' })), [])

    // A drill-in link is only as good as where it lands: every href parses back to the Issues
    // route scoped to its own track, and that scope resolves against the very product it came from.
    for (const row of rows) {
      const route = parseHash(row.href)
      assert.equal(route.name, 'issues', `${row.id}: the link leaves the inbox for Issues`)
      if (route.name !== 'issues') continue
      assert.equal(route.filter, 'all')
      const scope = trackScopeFor(route.track, [withTracks])
      assert.equal(scope?.key, `repo-one:${row.id}`, `${row.id}: the scope names this track`)
      assert.equal(scope?.label, row.name)
    }

    assert.equal(briefStale(product({ repo: 'repo-one' })), false)
    assert.equal(briefStale(product({ repo: 'repo-one', summary_stale: true })), true)
    assert.equal(briefStale(product({ repo: 'repo-one', summary_age_seconds: 30 * 3600 })), true)
  })

  it('names each empty section', () => {
    assert.equal(emptySectionCopy('discussions'), 'No discussion artifacts yet.')
    assert.equal(emptySectionCopy('briefings'), 'No briefs published yet.')
    assert.equal(emptySectionCopy('updates'), 'No recent updates.')
    assert.equal(emptySectionCopy('decisions'), '0 gates')
  })
})

describe('unified Home inbox slice: discussions & artifacts', () => {
  it('builds one artifact row per session from its latest widget-bearing assistant message', () => {
    const [item] = buildHomeInboxData({
      needs: [],
      sessions: [session({ targetName: 'repo-one:agy' })],
    }).artifacts
    assert.ok(item)
    assert.equal(item.key, artifactKey('repo-one:agy', 'a1'))
    assert.equal(item.harness, 'agy')
    assert.equal(item.repo, 'repo-one')
    assert.equal(item.messageId, 'a1')
    assert.equal(item.widgets.length, 1)
    // A row is built only when a message carries at least one valid widget.
    assert.deepEqual(
      buildHomeInboxData({
        needs: [],
        sessions: [session({ targetName: 'plain:agy', messages: [{ id: 'p', role: 'assistant', text: 'no widgets' }] })],
      }).artifacts,
      [],
    )
  })

  it('prefers the latest widget message over an older one', () => {
    const [item] = buildHomeInboxData({
      needs: [],
      sessions: [
        session({
          targetName: 'repo-one:agy',
          messages: [
            { id: 'old', role: 'assistant', text: 'old', widgets: choices },
            { id: 'new', role: 'assistant', text: 'new', widgets: [{ index: 0, widget: { kind: 'table', title: 'Test runs', columns: [{ label: 'Suite' }], rows: [['unit']] } }] },
          ],
        }),
      ],
    }).artifacts
    assert.ok(item)
    assert.equal(item.messageId, 'new')
    assert.equal(item.widgets[0]?.widget.kind, 'table')
  })

  it('describes an artifact row as repo, harness and relative time', () => {
    const [item] = buildHomeInboxData({
      needs: [],
      sessions: [session({ targetName: 'repo-one:agy' })],
    }).artifacts
    assert.ok(item)
    const now = Date.parse('2026-01-01T01:10:00Z')
    assert.deepEqual(artifactMeta(item, now), { repo: 'repo-one', harness: 'agy', age: '1h' })
    const [oc] = buildHomeInboxData({
      needs: [],
      sessions: [session({ targetName: 'repo-two:oc', harness: 'opencode', repo: 'repo-two', messages: [{ id: 'm', role: 'assistant', text: 'x', created_at: '2026-01-01T01:09:30Z', widgets: choices }] })],
    }).artifacts
    assert.ok(oc)
    assert.deepEqual(artifactMeta(oc, now), { repo: 'repo-two', harness: 'opencode', age: 'now' })
  })

  it('exposes the selection helpers the reading pane needs', () => {
    const data: HomeInboxData = buildHomeInboxData({
      needs: [],
      products: [product({ repo: 'repo-one' })],
      sessions: [session({ targetName: 'repo-one:agy' })],
    })
    // The home slice resolves its own brief and artifact keys.
    assert.equal(findHomeInboxSelection(data, briefKey('repo-one')).kind, 'brief')
    assert.equal(findHomeInboxSelection(data, artifactKey('repo-one:agy', 'a1')).kind, 'artifact')
    assert.equal(findHomeInboxSelection(data, briefKey('nope')).kind, 'none')
    assert.equal(findHomeInboxSelection(data, artifactKey('nope:agy', 'a1')).kind, 'none')
  })
})

describe('unified Home inbox slice: Alerts section', () => {
  const alerts: SoftAlert[] = [
    alert({ key: 'crit', severity: 'critical', summary: 'Critical outage', updated_at: '2026-01-05T00:00:00Z' }),
    alert({ key: 'err', severity: 'error', summary: 'Error blocker', updated_at: '2026-01-04T00:00:00Z' }),
    alert({ key: 'warn', severity: 'warn', summary: 'Warn notice', updated_at: '2026-01-03T00:00:00Z' }),
    alert({ key: 'info', severity: 'info', summary: 'Info notice', updated_at: '2026-01-02T00:00:00Z' }),
    alert({ key: 'ops/unused-quota:codex', severity: 'warn', source: 'ops', summary: 'Ops notice', updated_at: '2026-01-01T00:00:00Z' }),
    alert({ key: 'resolved-err', severity: 'error', status: 'resolved', summary: 'Resolved error', updated_at: '2026-01-06T00:00:00Z' }),
  ]

  it('puts only active error and critical alerts in Alerts; warn/info/ops stay in Updates', () => {
    const data = buildHomeInboxData({
      needs: [],
      feed: [feedItem({ id: 'shipped-1', ts: Date.parse('2026-01-01T12:00:00Z') })],
      alerts,
    })
    assert.deepEqual(data.alerts.map((i) => i.id), ['alert:crit', 'alert:err'])
    assert.deepEqual(data.alerts.map((i) => i.alert?.severity), ['critical', 'error'])
    // Elevated rows are moved out of Updates, never duplicated there.
    const updateIds = data.updates.map((i) => i.id)
    assert.ok(updateIds.includes('shipped-1'))
    assert.ok(updateIds.includes('alert:warn'))
    assert.ok(updateIds.includes('alert:info'))
    assert.ok(updateIds.includes('alert:ops/unused-quota:codex'))
    for (const excluded of ['alert:crit', 'alert:err', 'alert:resolved-err']) {
      assert.ok(!updateIds.includes(excluded), `${excluded} is not in Updates`)
    }
    assert.ok(!data.updates.some((i) => i.alert?.status === 'resolved'))
    assert.deepEqual(data.alerts[1].key, 'update:alert:err')
    assert.equal(data.alerts[1].title, 'Error blocker')
    assert.equal(data.alerts[1].meta, 'Alert · fixture')
  })

  it('buildUpdateItems keeps non-error alerts and feed rows only, falling back to severity then recency', () => {
    const updates = buildUpdateItems([feedItem({ id: 'f1', ts: 1 })], alerts)
    assert.deepEqual(
      updates.map((i) => i.id),
      ['alert:warn', 'alert:ops/unused-quota:codex', 'alert:info', 'f1'],
    )
  })

  it('ranks Alerts by priority_score desc, tie-breaks severity then recency, and keeps Layer 1 membership', () => {
    const scored: SoftAlert[] = [
      alert({
        key: 'low-score-error',
        severity: 'error',
        summary: 'Low score error',
        updated_at: '2026-01-09T00:00:00Z',
        priority_score: 0.35,
        priority_tier: 'normal',
      }),
      alert({
        key: 'top-critical',
        severity: 'critical',
        summary: 'Top critical',
        updated_at: '2026-01-01T00:00:00Z',
        priority_score: 0.92,
        priority_tier: 'top',
      }),
      alert({
        key: 'tie-error-new',
        severity: 'error',
        summary: 'Tie error newer',
        updated_at: '2026-01-07T00:00:00Z',
        priority_score: 0.7,
        priority_tier: 'top',
      }),
      alert({
        key: 'tie-error-old',
        severity: 'error',
        summary: 'Tie error older',
        updated_at: '2026-01-03T00:00:00Z',
        priority_score: 0.7,
        priority_tier: 'top',
      }),
      alert({
        key: 'tie-critical',
        severity: 'critical',
        summary: 'Tie critical',
        updated_at: '2026-01-02T00:00:00Z',
        priority_score: 0.7,
        priority_tier: 'top',
      }),
    ]
    const data = buildHomeInboxData({ needs: [], alerts: scored })
    // Layer 1: every active error/critical alert stays in Alerts regardless of its score/tier.
    assert.deepEqual(
      data.alerts.map((i) => i.id),
      ['alert:top-critical', 'alert:tie-critical', 'alert:tie-error-new', 'alert:tie-error-old', 'alert:low-score-error'],
    )
    assert.equal(data.alerts[0].alert?.priority_score, 0.92)
    assert.equal(data.alerts[0].alert?.priority_tier, 'top')
    assert.deepEqual(data.updates, [])
    assert.deepEqual(buildAlertItems(scored).map((i) => i.id), data.alerts.map((i) => i.id))
  })

  it('ranks alert rows in Updates by priority_score while keeping feed rows newest-first', () => {
    const scored: SoftAlert[] = [
      alert({
        key: 'routine-warn',
        severity: 'warn',
        summary: 'Routine warn',
        updated_at: '2026-01-08T00:00:00Z',
        priority_score: 0.05,
        priority_tier: 'low',
      }),
      alert({
        key: 'urgent-warn',
        severity: 'warn',
        summary: 'Urgent warn',
        updated_at: '2026-01-01T00:00:00Z',
        priority_score: 0.88,
        priority_tier: 'top',
      }),
      alert({
        key: 'info-tie',
        severity: 'info',
        summary: 'Info tie',
        updated_at: '2026-01-05T00:00:00Z',
        priority_score: 0.4,
        priority_tier: 'normal',
      }),
      alert({
        key: 'warn-tie',
        severity: 'warn',
        summary: 'Warn tie',
        updated_at: '2026-01-02T00:00:00Z',
        priority_score: 0.4,
        priority_tier: 'normal',
      }),
    ]
    const updates = buildUpdateItems(
      [
        feedItem({ id: 'f-new', ts: Date.parse('2026-01-09T00:00:00Z') }),
        feedItem({ id: 'f-mid', ts: Date.parse('2026-01-03T00:00:00Z') }),
        feedItem({ id: 'f-old', ts: Date.parse('2026-01-01T12:00:00Z') }),
      ],
      scored,
    )
    // Alert rows keep priority order (filtered from the recency merge); feed rows keep newest-first.
    assert.deepEqual(
      updates.filter((i) => i.alert).map((i) => i.id),
      ['alert:urgent-warn', 'alert:warn-tie', 'alert:info-tie', 'alert:routine-warn'],
    )
    assert.deepEqual(
      updates.filter((i) => i.feed).map((i) => i.id),
      ['f-new', 'f-mid', 'f-old'],
    )
  })

  it('falls back to severity then recency when priority scores are absent or unavailable', () => {
    const unscored: SoftAlert[] = [
      alert({
        key: 'info-new',
        severity: 'info',
        summary: 'Info newest',
        updated_at: '2026-01-09T00:00:00Z',
        priority_unavailable: true,
      }),
      alert({
        key: 'warn-old',
        severity: 'warn',
        summary: 'Warn older',
        updated_at: '2026-01-01T00:00:00Z',
        priority_unavailable: true,
      }),
      alert({
        key: 'warn-new',
        severity: 'warn',
        summary: 'Warn newer',
        updated_at: '2026-01-05T00:00:00Z',
        priority_unavailable: true,
      }),
      alert({
        key: 'error-old',
        severity: 'error',
        summary: 'Error old',
        updated_at: '2026-01-02T00:00:00Z',
        priority_unavailable: true,
      }),
    ]
    const data = buildHomeInboxData({ needs: [], alerts: unscored })
    assert.deepEqual(data.alerts.map((i) => i.id), ['alert:error-old'])
    const updates = buildUpdateItems([], unscored)
    assert.deepEqual(
      updates.map((i) => i.id),
      ['alert:warn-new', 'alert:warn-old', 'alert:info-new'],
    )
    assert.equal(compareAlertsByPriority(unscored[1], unscored[2]) > 0, true)
  })

  it('resolves an alert row selection and prefers Alerts before Updates by default', () => {
    const data = buildHomeInboxData({ needs: [], alerts, feed: [feedItem({ id: 'f1', ts: 99 })] })
    const sel = findHomeInboxSelection(data, 'update:alert:err')
    assert.equal(sel.kind, 'update')
    assert.equal(sel.kind === 'update' ? sel.item.alert?.key : '', 'err')
    assert.equal(findHomeInboxSelection(data, 'update:alert:missing').kind, 'none')
    assert.equal(defaultHomeInboxSelection(data), 'update:alert:crit')

    const inbox = buildInboxData({ needs: [], alerts })
    assert.deepEqual(inbox.alerts.map((i) => i.id), ['alert:crit', 'alert:err'])
    assert.equal(inbox.updates.some((i) => i.id === 'alert:crit'), false)
    const inboxSel = findInboxSelection(inbox, 'update:alert:err')
    assert.equal(inboxSel?.kind, 'update')
    assert.equal(inboxSel?.alert?.key, 'err')
  })
})

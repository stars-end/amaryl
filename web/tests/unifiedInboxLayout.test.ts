/**
 * The Home inbox's two halves as standalone components.
 *
 * `UnifiedInboxView` composes `UnifiedInboxList` and `UnifiedInboxPane`. Home
 * uses the default `split` layout (list beside pane); `stacked` puts the list
 * above the pane for a narrow rail. These pins hold the layout to DOM order and
 * the grid, which is all a layout prop should change.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import type { HomeInboxData, HomeInboxSelection } from '../src/inbox/inboxUnifiedModel.ts'
import type { QueueItem, SoftAlert } from '../src/types.ts'

const { UnifiedInboxView } = (await loadTsx('src/inbox/UnifiedInboxView.tsx')) as {
  UnifiedInboxView: (p: never) => unknown
}

const now = '2026-06-01T12:00:00Z'

const gate = (id: string): QueueItem => ({
  id,
  title: `Gate ${id}`,
  subtitle: '',
  detail: '',
  section: 'NEEDS YOU',
  needs_you: true,
  ask: `Question ${id}`,
  ask_headline: `Gate ${id}`,
})

const artifact = {
  kind: 'artifact',
  key: 'artifact:repo-one:oc:m1',
  targetName: 'repo-one:oc',
  sessionId: 's1',
  harness: 'oc',
  repo: 'repo-one',
  label: 'A session',
  messageId: 'm1',
  text: 'hello',
  widgets: [],
  rejections: [],
} as const

const alert = (key: string): SoftAlert => ({
  version: 1,
  severity: 'warn',
  status: 'active',
  source: 'fixture',
  repo: 'repo-one',
  bead: 'fx-1',
  summary: `Alert ${key}`,
  action: 'Inspect',
  created_at: now,
  updated_at: now,
  resolved_at: null,
  ttl_seconds: 600,
})

const brief = {
  kind: 'brief',
  key: 'brief:repo-one',
  repo: 'repo-one',
  product: { repo: 'repo-one', headline: 'A headline', tracks: [], merged_24h: 2, closed_24h: 1 },
}

const data: HomeInboxData = {
  priority: [gate('g1')],
  other: [],
  waiting: [],
  withdrawn: [],
  gates: [gate('g1')],
  artifacts: [artifact as HomeInboxData['artifacts'][number]],
  briefs: [brief],
  alerts: [],
  updates: [
    { kind: 'update', key: 'update:alert:a1', id: 'alert:a1', alert: alert('a1'), title: 'Alert a1', preview: 'Inspect · repo-one · warn', meta: 'Alert · fixture', age: '1m', ts: 2 },
  ],
  sections: ['decisions', 'discussions', 'briefings', 'alerts', 'updates'],
  gateCount: 1,
  gatesPill: null,
}

const selectedBrief: HomeInboxSelection = { kind: 'brief', key: brief.key, item: brief }

const render = (props: Record<string, unknown>): string =>
  renderToStaticMarkup(
    createElement(UnifiedInboxView as never, {
      data,
      selected: selectedBrief,
      isNarrow: false,
      ask: createElement('p', null, 'the gate card') as ReactNode,
      onSelect: () => {},
      onBack: () => {},
      onOpenSession: () => {},
      onDetail: () => {},
      ...props,
    } as never),
  )

/** Where each testid's element starts, to read DOM order off the markup. */
const position = (html: string, testid: string): number => {
  const at = html.indexOf(`data-testid="${testid}"`)
  assert.notEqual(at, -1, `expected a ${testid} element`)
  return at
}

/** The element's opening tag, so a check reads its own attributes whatever their order. */
const openingTag = (html: string, testid: string): string => {
  const at = position(html, testid)
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1)
}

test('the default layout is split: the list beside the reading pane', () => {
  const html = render({})
  assert.match(openingTag(html, 'unified-inbox'), /grid-cols-\[340px_minmax\(0,1fr\)\]/)
  assert.ok(position(html, 'inbox-list') < position(html, 'inbox-reading-pane'), 'list comes first in the split layout')
  assert.match(openingTag(html, 'inbox-list'), /\bborder-r\b/, 'the list carries the dividing rule')
  assert.match(html, /data-testid="brief-pane"/, 'the selected brief reads in the pane')
})

test('the stacked layout puts the reading pane after the list in DOM order', () => {
  const html = render({ layout: 'stacked' })
  const listAt = position(html, 'inbox-list')
  const paneAt = position(html, 'inbox-reading-pane')
  assert.ok(listAt < paneAt, 'stacked: the list comes first and the pane after it')
  // One column, two rows: nothing sits beside anything.
  const root = openingTag(html, 'unified-inbox')
  assert.match(root, /\bgrid-cols-1\b/)
  assert.doesNotMatch(root, /grid-cols-\[340px/)
  assert.doesNotMatch(openingTag(html, 'inbox-list'), /\bborder-r\b/, 'no side-by-side rule to carry')
  assert.match(html, /data-testid="brief-pane"/, 'the pane still reads the selection')
  assert.match(html, /data-testid="inbox-section-decisions"/, 'the list still has every section')
})

test('both halves render on their own: the list and the pane', async () => {
  const listMod = (await loadTsx('src/inbox/UnifiedInboxList.tsx')) as Record<string, (p: never) => unknown>
  const paneMod = (await loadTsx('src/inbox/UnifiedInboxPane.tsx')) as Record<string, (p: never) => unknown>
  assert.equal(typeof listMod.UnifiedInboxList, 'function', 'UnifiedInboxList is exported')
  assert.equal(typeof paneMod.UnifiedInboxPane, 'function', 'UnifiedInboxPane is exported')
  const list = renderToStaticMarkup(
    createElement(listMod.UnifiedInboxList as never, {
      data,
      selected: selectedBrief,
      todayLabel: 'Monday, June 1',
      answeredOpen: false,
      onToggleAnswered: () => {},
      onSelect: () => {},
    } as never),
  )
  assert.match(list, /^<nav[^>]*data-testid="inbox-list"/, 'the list is a nav on its own')
  for (const section of ['decisions', 'discussions', 'briefings', 'updates']) {
    assert.match(list, new RegExp(`data-testid="inbox-section-${section}"`), `section ${section}`)
  }
  assert.doesNotMatch(list, /inbox-reading-pane/)
  const pane = renderToStaticMarkup(
    createElement(paneMod.UnifiedInboxPane as never, {
      selected: selectedBrief,
      isNarrow: false,
      ask: null,
      onBack: () => {},
      onOpenSession: () => {},
      onDetail: () => {},
    } as never),
  )
  assert.match(pane, /^<section[^>]*data-testid="inbox-reading-pane"/, 'the pane is a section on its own')
  assert.match(pane, /data-testid="brief-pane"/)
  assert.doesNotMatch(pane, /inbox-list/)
})

test('UnifiedInboxRow renders each reading kind by its own testid and keeps its mark offset', async () => {
  const { UnifiedInboxRow } = (await loadTsx('src/inbox/UnifiedInboxList.tsx')) as { UnifiedInboxRow: (p: never) => unknown }
  const none: HomeInboxSelection = { kind: 'none', key: null, item: null }
  const row = (item: unknown, selected: HomeInboxSelection = none): string =>
    renderToStaticMarkup(
      createElement(UnifiedInboxRow as never, { item, selected, onSelect: () => {}, onRefreshBrief: () => {} } as never),
    )
  // The mark's wrapper is the first span inside the row's button.
  const markClass = (html: string): string => /<button[^>]*><span class="([^"]*)"/.exec(html)?.[1] ?? ''
  const cases: Array<[unknown, string]> = [
    [data.artifacts[0], 'inbox-artifact-row'],
    [data.briefs[0], 'inbox-brief-row'],
    [data.updates[0], 'inbox-update-row'],
  ]
  for (const [item, testid] of cases) {
    const html = row(item)
    assert.match(html, new RegExp(`data-testid="${testid}"`), `${testid} renders from its kind`)
    assert.doesNotMatch(html, /data-selected=/, `${testid} is unselected by default`)
  }
  // Each kind sits its mark against its own first line; these offsets are the shipped pixels.
  assert.match(markClass(row(data.artifacts[0])), /^mt-1 /, 'the artifact dot sits lower')
  assert.match(markClass(row(data.briefs[0])), /^mt-0\.5 /, 'the brief dot sits higher')
  assert.match(markClass(row(data.updates[0])), /^mt-0\.5 /, 'the update icon sits higher')
  // Selecting a row of another kind leaves this one unselected.
  const updateSelected: HomeInboxSelection = { kind: 'update', key: data.updates[0].key, item: data.updates[0] }
  assert.match(row(data.updates[0], updateSelected), /data-selected="true"/)
  assert.doesNotMatch(row(data.artifacts[0], updateSelected), /data-selected=/, 'the artifact row is not selected')
  assert.doesNotMatch(row(data.briefs[0], updateSelected), /data-selected=/, 'the brief row is not selected')
})

test('the narrow layout still shows one of the two, as before', () => {
  const narrow = render({ isNarrow: true })
  assert.doesNotMatch(narrow, /data-testid="inbox-list"/, 'phone with a selection: no list')
  assert.match(narrow, /data-testid="inbox-reading-pane"/)
  const narrowNone = render({ isNarrow: true, selected: { kind: 'none', key: null, item: null } })
  assert.match(narrowNone, /data-testid="inbox-list"/, 'phone with no selection: the list')
  assert.doesNotMatch(narrowNone, /data-testid="inbox-reading-pane"/)
})

test('the list renders an Alerts section above Updates for active error alerts only', async () => {
  const listMod = (await loadTsx('src/inbox/UnifiedInboxList.tsx')) as Record<string, (p: never) => unknown>
  const renderList = (over: Record<string, unknown>): string =>
    renderToStaticMarkup(
      createElement(listMod.UnifiedInboxList as never, {
        data,
        selected: selectedBrief,
        todayLabel: 'Monday, June 1',
        answeredOpen: false,
        onToggleAnswered: () => {},
        withdrawnOpen: false,
        onToggleWithdrawn: () => {},
        onDismissWithdrawn: () => {},
        onSelect: () => {},
        ...over,
      } as never),
    )

  // Default data carries only a warn alert in Updates: no Alerts section is rendered.
  const withWarnOnly = renderList({})
  assert.doesNotMatch(withWarnOnly, /inbox-section-alerts/)

  const critical: SoftAlert = { ...alert('crit'), severity: 'critical', summary: 'Critical outage' }
  const errorAlert: SoftAlert = { ...alert('err'), severity: 'error', summary: 'Error blocker' }
  const alertRows = [
    { kind: 'update', key: 'update:alert:crit', id: 'alert:crit', alert: critical, title: critical.summary, preview: 'Inspect · repo-one · error', meta: 'Alert · fixture', age: '1m', ts: 2 },
    { kind: 'update', key: 'update:alert:err', id: 'alert:err', alert: errorAlert, title: errorAlert.summary, preview: 'Inspect · repo-one · error', meta: 'Alert · fixture', age: '2m', ts: 1 },
  ]
  const html = renderList({ data: { ...data, alerts: alertRows } })
  assert.match(html, /data-testid="inbox-section-alerts"/, 'Alerts section renders')
  assert.match(html, /data-section="alerts"/)
  assert.match(html, /aria-label="Alerts"/)
  assert.ok(position(html, 'inbox-section-alerts') < position(html, 'inbox-section-updates'), 'Alerts sits above Updates')
  assert.ok(position(html, 'inbox-section-briefings') < position(html, 'inbox-section-alerts'), 'Alerts sits after Briefings')
  assert.match(html, /<h2[^>]*>Alerts<\/h2>/)
  const alertSection = html.slice(position(html, 'inbox-section-alerts'), position(html, 'inbox-section-updates'))
  assert.match(alertSection, /data-testid="inbox-update-row"/)
  assert.match(alertSection, /data-id="alert:crit"/)
  assert.match(alertSection, /data-alert="error"/)
  assert.match(alertSection, /Critical outage/)
  assert.match(alertSection, /Error blocker/)
  // Error alerts use the risk surface and destructive mark.
  assert.match(openingTag(alertSection, 'inbox-update-row'), /border-\[var\(--risk-border\)\]/)
  assert.match(alertSection, /text-destructive/)
  // A warn alert still lives in Updates, not Alerts.
  assert.doesNotMatch(alertSection, /Alert a1/)
  assert.match(html.slice(position(html, 'inbox-section-updates')), /data-id="alert:a1"/)
})

test('the "Withdrawn by owner" strip is collapsed by default, expands on tap and carries a dismiss', async () => {
  const listMod = (await loadTsx('src/inbox/UnifiedInboxList.tsx')) as Record<string, (p: never) => unknown>
  const withdrawnData: HomeInboxData = {
    ...data,
    withdrawn: [gate('wd-1'), gate('wd-2')],
  }
  const renderList = (over: Record<string, unknown>): string =>
    renderToStaticMarkup(
      createElement(listMod.UnifiedInboxList as never, {
        data: withdrawnData,
        selected: selectedBrief,
        todayLabel: 'Monday, June 1',
        answeredOpen: false,
        onToggleAnswered: () => {},
        withdrawnOpen: false,
        onToggleWithdrawn: () => {},
        onDismissWithdrawn: () => {},
        onSelect: () => {},
        ...over,
      } as never),
    )
  const collapsed = renderList({})
  assert.match(collapsed, /data-testid="inbox-withdrawn"/, 'the strip renders')
  assert.match(collapsed, /Withdrawn by owner/)
  assert.match(openingTag(collapsed, 'inbox-withdrawn-toggle'), /aria-expanded="false"/, 'collapsed by default')
  assert.match(collapsed, /data-testid="inbox-withdrawn-dismiss"/, 'a 1-tap dismiss')
  // Collapsed: the rows are not in the DOM (one strip, not a list of withdrawn gates).
  const gateIds = renderToStaticMarkup(
    createElement(listMod.UnifiedInboxList as never, {
      data: withdrawnData,
      selected: selectedBrief,
      todayLabel: 'x',
      answeredOpen: false,
      onToggleAnswered: () => {},
      withdrawnOpen: true,
      onToggleWithdrawn: () => {},
      onDismissWithdrawn: () => {},
      onSelect: () => {},
    } as never),
  )
  assert.match(openingTag(gateIds, 'inbox-withdrawn-toggle'), /aria-expanded="true"/, 'expanded on tap')
  // Expanded, each withdrawn gate is a row that selects like any gate, and is labelled withdrawn:
  // the muted styling is shared with Answered, the bucket is not.
  const rowTag = (id: string): string => {
    const at = gateIds.indexOf(`data-id="${id}"`)
    assert.ok(at >= 0, `expanded strip renders the ${id} row`)
    return gateIds.slice(gateIds.lastIndexOf('<', at), gateIds.indexOf('>', at) + 1)
  }
  for (const id of ['wd-1', 'wd-2']) {
    const tag = rowTag(id)
    assert.match(tag, /data-testid="inbox-row"/, `${id} renders as an inbox row`)
    assert.match(tag, /data-bucket="withdrawn"/, `${id} is a withdrawn row, not an answered one`)
  }
  assert.doesNotMatch(gateIds, /data-bucket="answered"/, 'no withdrawn row is relabelled answered')
  // The strip sits after the live gates and before Answered; the live list is not disturbed.
  assert.ok(position(collapsed, 'inbox-section-decisions') < position(collapsed, 'inbox-withdrawn'))
  // No withdrawn rows: no strip at all.
  const clean = renderList({ data })
  assert.doesNotMatch(clean, /inbox-withdrawn/, 'nothing to withdraw, nothing to show')
  // A hand-built data object without the field never crashes the list.
  const bare = renderList({ data: { ...data, withdrawn: undefined } })
  assert.doesNotMatch(bare, /inbox-withdrawn/)
})

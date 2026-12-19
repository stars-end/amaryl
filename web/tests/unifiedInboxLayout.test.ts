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
  gates: [gate('g1')],
  artifacts: [],
  briefs: [brief],
  updates: [
    { kind: 'update', key: 'update:alert:a1', id: 'alert:a1', alert: alert('a1'), title: 'Alert a1', preview: 'Inspect · repo-one · warn', meta: 'Alert · fixture', age: '1m', ts: 2 },
  ],
  sections: ['decisions', 'discussions', 'briefings', 'updates'],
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

test('the narrow layout still shows one of the two, as before', () => {
  const narrow = render({ isNarrow: true })
  assert.doesNotMatch(narrow, /data-testid="inbox-list"/, 'phone with a selection: no list')
  assert.match(narrow, /data-testid="inbox-reading-pane"/)
  const narrowNone = render({ isNarrow: true, selected: { kind: 'none', key: null, item: null } })
  assert.match(narrowNone, /data-testid="inbox-list"/, 'phone with no selection: the list')
  assert.doesNotMatch(narrowNone, /data-testid="inbox-reading-pane"/)
})

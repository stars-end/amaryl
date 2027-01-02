/**
 * Accepted outcomes in the Unified Priority Inbox and Strategy companion rail.
 * Urgent (Red Zone / invalidated premise) rows sit above High rows; routine PR
 * and worker completions never appear; each non-founder reader keeps an
 * independent badge; independent assessment is an explicit opt-in action.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import {
  applyOutcomeReadState,
  applyOutcomeReadStatesResponse,
  buildHomeInboxData,
  buildOutcomeItems,
  defaultHomeInboxSelection,
  findHomeInboxSelection,
  founderOutcomeState,
  isRoutineOutcomeMode,
  mergeOutcomeItemsWithOverrides,
  mergeOutcomeReadOverrides,
  outcomeEvidenceLink,
  outcomeMutationReadStates,
  outcomePriority,
  outcomeReadOverridesEqual,
  outcomeReaderStates,
  outcomeSpecLink,
  outcomeStrategyHref,
  outcomeUnreadReaders,
  pruneOutcomeReadOverrides,
} from '../src/inbox/inboxUnifiedModel.ts'
import { parseAcceptedOutcomeRows } from '../src/api.ts'
import type { AcceptedOutcomeRow } from '../src/types.ts'

const now = '2026-06-01T12:00:00Z'

const rawOutcome = (overrides: Partial<AcceptedOutcomeRow> = {}): AcceptedOutcomeRow => ({
  outcome_key: 'out-1',
  key: 'out-1',
  bead: 'fx-out-1',
  title: 'Accepted outcome: atdd (fx-out-1)',
  mode: 'atdd',
  acceptor: 'role-alpha',
  build: 'build-1',
  requested: 'Keep the rollout test green.',
  delivered: 'Rollback test is written and passing.',
  evidence: ['Evidence note https://example.com/evidence/1'],
  implications: ['Keeps the rollout reversible.'],
  notify_roles: ['role-beta'],
  notify_consent: false,
  auto_assess: false,
  actor: 'role-alpha',
  model: 'fixture-model',
  at: now,
  revision: 2,
  outcome_spec_ref: 'spec-1',
  project: 'home-alpha',
  topic: 'topic-alpha',
  lifecycle_state: 'accepted',
  bead_status: 'done',
  bead_missing: false,
  read_states: { 'role-alpha': 'reviewed', 'role-beta': 'unread' },
  reviewed_by: ['role-alpha'],
  review_later_by: [],
  unread_by: ['role-beta'],
  priority: 'high',
  tier: 'high',
  red_zone: false,
  ...overrides,
})

const { UnifiedInboxList } = (await loadTsx('src/inbox/UnifiedInboxList.tsx')) as {
  UnifiedInboxList: (props: Record<string, unknown>) => unknown
}
const { UnifiedInboxPane } = (await loadTsx('src/inbox/UnifiedInboxPane.tsx')) as {
  UnifiedInboxPane: (props: Record<string, unknown>) => unknown
}
const { StrategyCompanionRailView } = (await loadTsx('src/components/strategy/StrategyCompanionRail.tsx')) as {
  StrategyCompanionRailView: (props: Record<string, unknown>) => unknown
}

const baseInbox = (outcomes: readonly AcceptedOutcomeRow[]) =>
  buildHomeInboxData({
    needs: [],
    waiting: [],
    sessions: [],
    artifacts: [],
    products: [],
    feed: [],
    alerts: [],
    outcomes,
  })

const renderList = (outcomes: readonly AcceptedOutcomeRow[], selectedKey: string | null = null) => {
  const data = baseInbox(outcomes)
  const selected = selectedKey
    ? findHomeInboxSelection(data, selectedKey)
    : findHomeInboxSelection(data, defaultHomeInboxSelection(data))
  return renderToStaticMarkup(
    createElement(UnifiedInboxList as never, {
      data,
      selected,
      todayLabel: 'Today',
      answeredOpen: false,
      onToggleAnswered: () => {},
      withdrawnOpen: false,
      onToggleWithdrawn: () => {},
      onDismissWithdrawn: () => {},
      onSelect: () => {},
    } as never),
  )
}

const renderPane = (outcome: AcceptedOutcomeRow, isNarrow = false) => {
  const data = baseInbox([outcome])
  const selected = findHomeInboxSelection(data, `outcome:${outcome.outcome_key}`)
  return renderToStaticMarkup(
    createElement(UnifiedInboxPane as never, {
      selected,
      isNarrow,
      ask: null,
      onBack: () => {},
      onOpenSession: () => {},
      onDetail: () => {},
    } as never),
  )
}

const railBaseProps = (outcomes?: Record<string, unknown>) => ({
  activeTab: 'decisions',
  discussions: { entries: [] },
  artifacts: { items: [] },
  decisions: { entries: [] },
  ...(outcomes ? { outcomes } : {}),
})

test('routine PR and worker-completion modes never become inbox rows', () => {
  for (const mode of ['routine_pr', 'worker_completion', 'worker_review', 'recoverable_failure', 'pr_merge', 'merge_now']) {
    assert.equal(isRoutineOutcomeMode(mode), true, `${mode} is routine`)
  }
  assert.equal(isRoutineOutcomeMode('atdd'), false)
  const rows = buildOutcomeItems([
    rawOutcome({ outcome_key: 'out-pr', mode: 'routine_pr', priority: null as unknown as string, title: undefined }),
    rawOutcome({ outcome_key: 'out-worker', mode: 'worker_completion', priority: null as unknown as string, title: undefined }),
    rawOutcome({ outcome_key: 'out-worker-2', mode: 'worker_review', priority: null as unknown as string, title: undefined }),
    rawOutcome({ outcome_key: 'out-high', mode: 'atdd' }),
  ])
  assert.deepEqual(rows.map((row) => row.outcomeKey), ['out-high'])
})

test('urgent Red Zone and invalidated-premise outcomes sort above high accepted outcomes', () => {
  assert.equal(outcomePriority(rawOutcome({ mode: 'red_zone_gate' })), 'urgent')
  assert.equal(outcomePriority(rawOutcome({ mode: 'premise_invalidated' })), 'urgent')
  assert.equal(outcomePriority(rawOutcome({ mode: 'atdd', red_zone: true })), 'urgent')
  assert.equal(outcomePriority(rawOutcome({ mode: 'atdd', priority: '' })), 'high')
  assert.equal(outcomePriority(rawOutcome({ mode: 'routine_pr', priority: '' })), null)
  const rows = buildOutcomeItems([
    rawOutcome({ outcome_key: 'out-high', mode: 'atdd', priority: 'high', at: '2026-06-02T00:00:00Z' }),
    rawOutcome({ outcome_key: 'out-urgent', mode: 'premise_invalidated', priority: 'urgent', red_zone: true, at: '2026-06-01T00:00:00Z' }),
  ])
  assert.deepEqual(rows.map((row) => row.outcomeKey), ['out-urgent', 'out-high'])
  assert.deepEqual(rows.map((row) => row.priority), ['urgent', 'high'])
  assert.equal(rows[0].redZone, true)
})

test('home inbox data exposes outcomes and default selection follows urgency', () => {
  const urgent = rawOutcome({ outcome_key: 'out-urgent', mode: 'red_zone_gate', priority: 'urgent', red_zone: true })
  const high = rawOutcome({ outcome_key: 'out-high', mode: 'atdd', priority: 'high' })
  const data = baseInbox([high, urgent])
  assert.equal(data.outcomes?.length, 2)
  assert.equal(data.sections[0], 'decisions')
  assert.equal(defaultHomeInboxSelection(data), 'outcome:out-urgent')
  const selected = findHomeInboxSelection(data, 'outcome:out-high')
  assert.equal(selected.kind, 'outcome')
  assert.equal(selected.kind === 'outcome' && selected.item.outcomeKey, 'out-high')
})

test('one reader read state never clears another reader badge', () => {
  const item = buildOutcomeItems([rawOutcome()])[0]
  assert.deepEqual(outcomeUnreadReaders(item), ['role-beta'])
  assert.deepEqual(outcomeReaderStates(item), [
    { reader: 'role-alpha', state: 'reviewed' },
    { reader: 'role-beta', state: 'unread' },
  ])
  const founderActed = applyOutcomeReadState(item, 'founder', 'review_later')
  assert.equal(founderActed.readStates['role-beta'], 'unread')
  assert.equal(founderActed.readStates['role-alpha'], 'reviewed')
  assert.equal(founderActed.readStates['founder'], 'review_later')
  assert.deepEqual(outcomeUnreadReaders(founderActed), ['role-beta'])
  const betaActed = applyOutcomeReadState(item, 'role-beta', 'reviewed')
  assert.deepEqual(outcomeUnreadReaders(betaActed), [])
  assert.equal(betaActed.readStates['role-alpha'], 'reviewed')
  const fromResponse = applyOutcomeReadStatesResponse(item, { founder: 'review_later' }, { reader: 'founder', state: 'reviewed' })
  assert.equal(fromResponse.readStates['founder'], 'review_later')
  assert.equal(fromResponse.readStates['role-beta'], 'unread')
  const fallback = applyOutcomeReadStatesResponse(item, null, { reader: 'founder', state: 'reviewed' })
  assert.equal(fallback.readStates['founder'], 'reviewed')
  assert.equal(fallback.readStates['role-beta'], 'unread')
})

test('strategy deep link restores project, topic and outcome context', () => {
  const item = buildOutcomeItems([rawOutcome()])[0]
  const href = outcomeStrategyHref(item)
  assert.equal(href, '#/w/strategy?project=home-alpha&topic=topic-alpha&outcome=fx-out-1')
  const parsed = new URLSearchParams(href.slice(href.indexOf('?') + 1))
  assert.equal(parsed.get('project'), 'home-alpha')
  assert.equal(parsed.get('topic'), 'topic-alpha')
  assert.equal(parsed.get('outcome'), 'fx-out-1')
  assert.deepEqual(outcomeEvidenceLink('Evidence note https://example.com/evidence/1'), {
    href: 'https://example.com/evidence/1',
    label: 'Evidence note',
  })
  assert.equal(outcomeEvidenceLink('No link here'), null)
})

test('wire parser preserves independent read states and routine priority absence', () => {
  const rows = parseAcceptedOutcomeRows([
    {
      outcome_key: 'out-1',
      key: 'out-1',
      bead: 'fx-out-1',
      mode: 'atdd',
      priority: null,
      red_zone: false,
      read_states: { 'role-alpha': 'reviewed', 'role-beta': 'unread' },
      project: 'home-alpha',
      topic: 'topic-alpha',
    },
    {
      outcome_key: 'out-2',
      key: 'out-2',
      bead: 'fx-out-2',
      mode: 'worker_completion',
      priority: null,
      red_zone: false,
    },
  ])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].read_states['role-beta'], 'unread')
  assert.equal(rows[0].priority, '')
  const items = buildOutcomeItems(rows)
  assert.deepEqual(items.map((row) => row.outcomeKey), ['out-1'])
  assert.equal(items[0].priority, 'high')
})

test('UnifiedInboxList renders urgent outcomes above high outcomes with no routine rows', () => {
  const html = renderList([
    rawOutcome({ outcome_key: 'out-high', title: 'High rollout outcome', mode: 'atdd', priority: 'high' }),
    rawOutcome({ outcome_key: 'out-urgent', title: 'Urgent red zone outcome', mode: 'red_zone_gate', priority: 'urgent', red_zone: true }),
    rawOutcome({ outcome_key: 'out-pr', title: 'Routine PR merged', mode: 'routine_pr', priority: null as unknown as string }),
  ])
  const urgentAt = html.indexOf('data-testid="inbox-outcomes-urgent"')
  const highAt = html.indexOf('data-testid="inbox-outcomes-high"')
  assert.ok(urgentAt >= 0, 'urgent outcomes section renders')
  assert.ok(highAt >= 0, 'high outcomes section renders')
  assert.ok(urgentAt < highAt, 'urgent outcomes render above high outcomes')
  assert.match(html, /Urgent red zone outcome/)
  assert.match(html, /High rollout outcome/)
  assert.ok(!/Routine PR merged/.test(html), 'routine PR outcome never renders')
  assert.ok(!/out-pr/.test(html), 'routine PR key never renders')
  assert.match(html, /data-testid="inbox-outcome-reader-badge"/)
  assert.match(html, /data-reader="role-beta"/)
  assert.ok(!/data-reader="role-alpha"/.test(html), 'reviewed reader has no unread badge')
  assert.ok(!/data-reader="founder"/.test(html), 'founder is never a reader badge')
})

test('UnifiedInboxPane renders the accepted-outcome reading pane with explicit assessment', () => {
  const outcome = rawOutcome()
  const html = renderPane(outcome)
  assert.match(html, /data-testid="outcome-pane"/)
  assert.match(html, /data-testid="outcome-tier-badge"/)
  assert.match(html, /Requested/)
  assert.match(html, /Keep the rollout test green\./)
  assert.match(html, /Delivered/)
  assert.match(html, /Rollback test is written and passing\./)
  assert.match(html, /Independent acceptance/)
  assert.match(html, /data-testid="outcome-acceptor"[^>]*>role-alpha/)
  assert.match(html, /data-testid="outcome-build"[^>]*>build-1/)
  assert.match(html, /data-testid="outcome-evidence-link"[^>]*href="https:\/\/example\.com\/evidence\/1"/)
  assert.match(html, /Keeps the rollout reversible\./)
  assert.match(html, /data-testid="outcome-open-strategy"[^>]*href="#\/w\/strategy\?project=home-alpha&amp;topic=topic-alpha&amp;outcome=fx-out-1"/)
  assert.match(html, /data-testid="outcome-review-later"/)
  assert.match(html, /data-testid="outcome-ask-assessment"/)
  assert.match(html, /Ask for independent assessment/)
  assert.match(html, /data-testid="outcome-reader-badge"[^>]*data-reader="role-beta"[^>]*data-state="unread"/)
  assert.match(html, /data-testid="outcome-reader-badge"[^>]*data-reader="role-alpha"[^>]*data-state="reviewed"/)
})

test('Strategy companion rail focuses the deep-linked accepted outcome in decisions', () => {
  const urgent = rawOutcome({
    outcome_key: 'out-urgent',
    bead: 'fx-out-urgent',
    title: 'Urgent red zone outcome',
    mode: 'red_zone_gate',
    priority: 'urgent',
    red_zone: true,
    read_states: { 'role-alpha': 'reviewed', 'role-beta': 'unread' },
  })
  const high = rawOutcome({ outcome_key: 'out-high', bead: 'fx-out-high', title: 'High rollout outcome' })
  const items = buildOutcomeItems([high, urgent])
  const html = renderToStaticMarkup(
    createElement(StrategyCompanionRailView as never, railBaseProps({
      items,
      focusedId: 'fx-out-urgent',
      readerLabels: { 'role-beta': 'Beta Lead' },
    }) as never),
  )
  assert.match(html, /data-testid="strategy-companion-outcomes"/)
  const urgentAt = html.indexOf('data-outcome-key="out-urgent"')
  const highAt = html.indexOf('data-outcome-key="out-high"')
  assert.ok(urgentAt >= 0 && highAt >= 0 && urgentAt < highAt, 'urgent outcome renders above high in the rail')
  assert.match(html, /data-focused="true"[^>]*data-outcome-key="out-urgent"|data-outcome-key="out-urgent"[^>]*data-focused="true"/)
  assert.match(html, /Beta Lead unread/)
  assert.match(html, /data-testid="strategy-companion-outcome-evidence-link"[^>]*href="https:\/\/example\.com\/evidence\/1"/)
  assert.match(html, /Ask for independent assessment/)
  assert.match(html, /Independent assessment has not been requested\./)
  const plain = renderToStaticMarkup(
    createElement(StrategyCompanionRailView as never, railBaseProps() as never),
  )
  assert.ok(!/data-testid="strategy-companion-outcomes"/.test(plain), 'rail without outcomes keeps the existing decisions view')
})

const specSha = '0123456789abcdef0123456789abcdef01234567'

test('outcome spec refs map safely to external, github, topic links or plain text', () => {
  assert.deepEqual(outcomeSpecLink('https://example.com/specs/outcome-1'), {
    kind: 'external',
    href: 'https://example.com/specs/outcome-1',
    label: 'https://example.com/specs/outcome-1',
  })
  assert.equal(outcomeSpecLink('http://example.com/specs/outcome-1')?.kind, 'external')
  assert.deepEqual(outcomeSpecLink(`owner/repo@${specSha}:docs/spec.md`), {
    kind: 'external',
    href: `https://github.com/owner/repo/blob/${specSha}/docs/spec.md`,
    label: `owner/repo@${specSha}:docs/spec.md`,
  })
  assert.deepEqual(outcomeSpecLink('topic-alpha#c-1'), {
    kind: 'topic',
    href: '#/w/strategy?topic=topic-alpha',
    label: 'topic-alpha#c-1',
  })
  for (const unsafe of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    '/var/local/spec.md',
    '../secrets.md',
    `owner/repo@${specSha.slice(0, 12)}:docs/spec.md`,
    `owner/repo@${specSha}:../secret.md`,
    'topic-alpha#',
    '#c-1',
  ]) {
    assert.deepEqual(outcomeSpecLink(unsafe), { kind: 'text', text: unsafe }, unsafe)
  }
  assert.equal(outcomeSpecLink(''), null)
  assert.equal(outcomeSpecLink('   '), null)
})

test('outcome evidence links strip trailing sentence punctuation', () => {
  assert.deepEqual(outcomeEvidenceLink('See https://example.com/evidence/1.'), {
    href: 'https://example.com/evidence/1',
    label: 'See',
  })
  assert.deepEqual(outcomeEvidenceLink('See https://example.com/evidence/2;'), {
    href: 'https://example.com/evidence/2',
    label: 'See',
  })
  assert.deepEqual(outcomeEvidenceLink('https://example.com/evidence/3,'), {
    href: 'https://example.com/evidence/3',
    label: 'https://example.com/evidence/3',
  })
})

test('OutcomePane renders safe outcome spec links and plain fallback', () => {
  const httpsHtml = renderPane(rawOutcome({ outcome_spec_ref: 'https://example.com/specs/1' }))
  assert.match(httpsHtml, /data-testid="outcome-spec"/)
  assert.match(httpsHtml, /Outcome spec/)
  assert.match(httpsHtml, /data-testid="outcome-spec-link"[^>]*href="https:\/\/example\.com\/specs\/1"/)
  assert.match(httpsHtml, /data-testid="outcome-spec-link"[^>]*target="_blank"/)

  const pinnedHtml = renderPane(rawOutcome({ outcome_spec_ref: `owner/repo@${specSha}:docs/spec.md` }))
  assert.match(
    pinnedHtml,
    new RegExp(`data-testid="outcome-spec-link"[^>]*href="https://github\\.com/owner/repo/blob/${specSha}/docs/spec\\.md"`),
  )

  const topicHtml = renderPane(rawOutcome({ outcome_spec_ref: 'topic-alpha#c-1' }))
  assert.match(topicHtml, /data-testid="outcome-spec-link"[^>]*href="#\/w\/strategy\?topic=topic-alpha"/)
  assert.ok(!/data-testid="outcome-spec-link"[^>]*target="_blank"/.test(topicHtml), 'topic links stay in-app')

  const unsafeHtml = renderPane(rawOutcome({ outcome_spec_ref: 'javascript:alert(1)' }))
  assert.match(unsafeHtml, /data-testid="outcome-spec-text"/)
  assert.ok(!/href="javascript:/.test(unsafeHtml), 'unsafe refs never become links')

  const emptyHtml = renderPane(rawOutcome({ outcome_spec_ref: '' }))
  assert.match(emptyHtml, /No outcome spec recorded\./)
})

test('OutcomePane surfaces founder review state and Mark reviewed action', () => {
  const reviewLater = renderPane(
    rawOutcome({ read_states: { founder: 'review_later', 'role-beta': 'unread' } }),
  )
  assert.match(reviewLater, /data-testid="outcome-founder-state"[^>]*data-state="review_later"/)
  assert.match(reviewLater, /data-testid="outcome-review-later"[^>]*aria-pressed="true"/)
  assert.match(reviewLater, /data-testid="outcome-mark-reviewed"[^>]*aria-pressed="false"/)
  assert.match(reviewLater, /Mark reviewed/)
  assert.match(
    reviewLater,
    /data-testid="outcome-reader-badge"[^>]*data-reader="role-beta"[^>]*data-state="unread"/,
  )

  const reviewed = renderPane(
    rawOutcome({ read_states: { founder: 'reviewed', 'role-beta': 'unread' } }),
  )
  assert.match(reviewed, /data-testid="outcome-founder-state"[^>]*data-state="reviewed"/)
  assert.match(reviewed, /data-testid="outcome-mark-reviewed"[^>]*aria-pressed="true"/)
  assert.match(reviewed, /data-testid="outcome-review-later"[^>]*aria-pressed="false"/)

  const unread = renderPane(
    rawOutcome({ read_states: { founder: 'unread', 'role-beta': 'unread' } }),
  )
  assert.ok(!/data-testid="outcome-founder-state"/.test(unread))
})

test('Strategy companion rail renders outcome spec link and founder review state', () => {
  const items = buildOutcomeItems([
    rawOutcome({
      outcome_spec_ref: `owner/repo@${specSha}:docs/spec.md`,
      read_states: { founder: 'review_later', 'role-beta': 'unread' },
    }),
  ])
  const html = renderToStaticMarkup(
    createElement(StrategyCompanionRailView as never, railBaseProps({
      items,
      focusedId: 'fx-out-1',
    }) as never),
  )
  assert.match(html, /data-testid="strategy-companion-outcome-spec"/)
  assert.match(
    html,
    new RegExp(
      `data-testid="strategy-companion-outcome-spec-link"[^>]*href="https://github\\.com/owner/repo/blob/${specSha}/docs/spec\\.md"`,
    ),
  )
  assert.match(html, /data-testid="strategy-companion-outcome-founder-state"[^>]*data-state="review_later"/)
  assert.match(html, /data-testid="strategy-companion-outcome-review-later"[^>]*aria-pressed="true"/)
  assert.match(html, /data-testid="strategy-companion-outcome-mark-reviewed"[^>]*aria-pressed="false"/)
  assert.match(html, /Mark reviewed/)
  assert.match(
    html,
    /data-testid="strategy-companion-outcome-reader"[^>]*data-reader="role-beta"[^>]*data-state="unread"/,
  )
})

test('local founder read-state overrides survive stale props until server matches', () => {
  const stale = buildOutcomeItems([rawOutcome({ read_states: { 'role-beta': 'unread' } })])[0]
  const overrides = { [stale.outcomeKey]: { founder: 'review_later' as const } }
  const merged = mergeOutcomeReadOverrides(stale, overrides[stale.outcomeKey])
  assert.equal(merged.readStates.founder, 'review_later')
  assert.equal(merged.readStates['role-beta'], 'unread')
  assert.equal(founderOutcomeState(merged), 'review_later')

  const staleWithFounderReviewed = buildOutcomeItems([
    rawOutcome({ read_states: { founder: 'reviewed', 'role-beta': 'unread' } }),
  ])[0]
  const survived = mergeOutcomeItemsWithOverrides([staleWithFounderReviewed], overrides)[0]
  assert.equal(survived.readStates.founder, 'review_later')
  assert.equal(survived.readStates['role-beta'], 'unread')

  const serverMatch = buildOutcomeItems([
    rawOutcome({ read_states: { founder: 'review_later', 'role-beta': 'unread' } }),
  ])
  assert.deepEqual(pruneOutcomeReadOverrides(overrides, serverMatch), {})
  assert.deepEqual(pruneOutcomeReadOverrides(overrides, [stale]), overrides)
  assert.equal(outcomeReadOverridesEqual(overrides, pruneOutcomeReadOverrides(overrides, [stale])), true)
})

test('outcome mutation read states prefer response map then accepted outcomes fallback', () => {
  const item = buildOutcomeItems([rawOutcome()])[0]
  assert.deepEqual(
    outcomeMutationReadStates(
      { read_states: { founder: 'review_later' } },
      item,
      { reader: 'founder', state: 'reviewed' },
    ),
    { founder: 'review_later' },
  )
  assert.deepEqual(
    outcomeMutationReadStates(
      {
        accepted_outcomes: [
          rawOutcome({ read_states: { founder: 'reviewed', 'role-beta': 'unread' } }),
        ],
      },
      item,
      { reader: 'founder', state: 'review_later' },
    ),
    { founder: 'reviewed', 'role-beta': 'unread' },
  )
  assert.deepEqual(
    outcomeMutationReadStates({}, item, { reader: 'founder', state: 'reviewed' }),
    { founder: 'reviewed' },
  )
})

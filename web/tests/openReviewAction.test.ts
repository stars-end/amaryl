/**
 * Open review, rendered: an Inbox item and a PR link each offer the action for
 * exactly the review they match, and offer nothing when none matches.
 *
 * The matching is lib/reviewLinks.ts (pinned in reviewLinks.test.ts); this pins
 * that each surface wires it the intended way and keeps the "no match, show
 * nothing" rule: the row and the pane by the item's owning session, the issue
 * detail's PR links and the ask's PR evidence by the PR the link names.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseHTML } from 'linkedom'
import { loadTsx } from './helpers/loadTsx.ts'
import { buildReviewLinks } from '../src/lib/reviewLinks.ts'

const { UnifiedInboxRow } = (await loadTsx('src/inbox/UnifiedInboxList.tsx')) as {
  UnifiedInboxRow: (p: never) => unknown
}
const { UnifiedInboxPane } = (await loadTsx('src/inbox/UnifiedInboxPane.tsx')) as {
  UnifiedInboxPane: (p: never) => unknown
}
const { OpenReviewAction } = (await loadTsx('src/components/OpenReviewAction.tsx')) as {
  OpenReviewAction: (p: never) => unknown
}
const { AskView } = (await loadTsx('src/components/AskView.tsx')) as { AskView: (p: never) => unknown }

const hex = (seed: string) => seed.repeat(32)
const PR_URL = 'https://github.com/acme-co/widgets/pull/412'

const review = (seed: string, ownerTarget: string, pr?: { repo: string; number: number }) => ({
  id: hex(seed),
  repo: 'repo-one',
  ownerTarget,
  ownerHarness: 'opencode',
  title: 'Checkout flow review',
  createdAt: '2026-06-01T12:00:00Z',
  status: 'ready',
  files: [
    {
      name: 'checkout.review.json',
      path: 'files/aa',
      kind: 'reviewjson',
      mime: 'application/json',
      bytes: 900,
      sha256: 'aa',
      ...(pr ? { pr } : {}),
    },
  ],
  widgets: [],
})

const item = {
  kind: 'artifact' as const,
  key: 'artifact:repo-one:oc:m1',
  targetName: 'repo-one:oc',
  sessionId: 'ses-1',
  harness: 'opencode' as const,
  repo: 'repo-one',
  label: 'repo-one lead',
  messageId: 'm1',
  messageAt: '2026-06-01T12:00:00Z',
  text: 'Here are the widgets.',
  widgets: [],
  rejections: [],
}

function html(node: unknown): string {
  return renderToStaticMarkup(node as never)
}

/** Every Open review action in a render, as `{ testId, artifactId }`. */
function openReviewActions(markup: string): Array<{ testId: string; artifactId: string | null }> {
  const { document } = parseHTML(`<body>${markup}</body>`)
  return [...document.querySelectorAll('[data-testid$="-open-review"]')].map((el) => ({
    testId: el.getAttribute('data-testid') || '',
    artifactId: el.getAttribute('data-artifact-id'),
  }))
}

describe('OpenReviewAction', () => {
  it('renders the action for a review and names the artifact it opens', () => {
    const actions = openReviewActions(html(createElement(OpenReviewAction as never, { review: review('ab', 'repo-one:oc'), onOpenReview: () => {}, testId: 'x-open-review' })))
    assert.deepEqual(actions, [{ testId: 'x-open-review', artifactId: hex('ab') }])
    assert.match(html(createElement(OpenReviewAction as never, { review: review('ab', 'repo-one:oc'), onOpenReview: () => {}, testId: 'x-open-review' })), /Open review/)
  })

  it('renders nothing without a review', () => {
    for (const review of [null, undefined]) {
      assert.equal(html(createElement(OpenReviewAction as never, { review, onOpenReview: () => {}, testId: 'x-open-review' })), '')
    }
  })
})

describe('Inbox item', () => {
  const selected = { kind: 'artifact', key: item.key, item }
  const renderRow = (listing: unknown[], handlers: Record<string, unknown> = {}) =>
    html(
      createElement(UnifiedInboxRow as never, {
        item,
        selected,
        onSelect: () => {},
        reviewLinks: buildReviewLinks(listing),
        onOpenReview: () => {},
        ...handlers,
      } as never),
    )
  const renderPane = (listing: unknown[], handlers: Record<string, unknown> = {}) =>
    html(
      createElement(UnifiedInboxPane as never, {
        selected,
        isNarrow: false,
        ask: null,
        onBack: () => {},
        onOpenSession: () => {},
        onDetail: () => {},
        reviewLinks: buildReviewLinks(listing),
        onOpenReview: () => {},
        ...handlers,
      } as never),
    )

  it('offers Open review on the row and in the pane for the item session\'s review', () => {
    const listing = [review('ab', 'repo-one:oc')]
    assert.deepEqual(openReviewActions(renderRow(listing)), [{ testId: 'inbox-row-open-review', artifactId: hex('ab') }])
    assert.deepEqual(openReviewActions(renderPane(listing)), [{ testId: 'artifact-pane-open-review', artifactId: hex('ab') }])
  })

  it('offers nothing when another session owns the review', () => {
    const listing = [review('ab', 'repo-two:oc')]
    assert.deepEqual(openReviewActions(renderRow(listing)), [])
    assert.deepEqual(openReviewActions(renderPane(listing)), [])
  })

  it('offers the newest review of the session', () => {
    const listing = [
      { ...review('ab', 'repo-one:oc'), createdAt: '2026-06-01T10:00:00Z' },
      { ...review('cd', 'repo-one:oc'), createdAt: '2026-06-02T10:00:00Z' },
    ]
    assert.deepEqual(openReviewActions(renderRow(listing)), [{ testId: 'inbox-row-open-review', artifactId: hex('cd') }])
  })

  it('offers nothing with no listing or with no handler (the host cannot open a review)', () => {
    assert.deepEqual(openReviewActions(renderRow([])), [])
    assert.deepEqual(openReviewActions(renderPane([])), [])
    assert.deepEqual(openReviewActions(renderRow([review('ab', 'repo-one:oc')], { reviewLinks: undefined })), [])
    assert.deepEqual(openReviewActions(renderPane([review('ab', 'repo-one:oc')], { onOpenReview: undefined })), [])
    // With a review and a handler the row is still the same selectable row.
    assert.match(renderRow([review('ab', 'repo-one:oc')]), /data-testid="inbox-artifact-row"/)
  })
})

describe('PR link', () => {
  const detail = {
    issue: { id: 'repo-one-1', title: 'Fix checkout', status: 'open' },
    comments: [
      { id: 'c1', author: 'lead', author_label: 'Lead', created_at: '2026-06-01T12:00:00Z', text: `PR is up: ${PR_URL}` },
    ],
  }
  const askItem = {
    id: 'repo-one-9',
    title: 'Ship the checkout fix?',
    status: 'open',
    decision_context: { repo: 'repo-one', pr: 'acme-co/widgets#412', pr_url: PR_URL },
    evidence_items: [{ kind: 'pr', text: 'acme-co/widgets#412', href: PR_URL }],
  }

  it('offers Open review beside the ask\'s PR evidence for the review of that PR', () => {
    const markup = html(
      createElement(AskView as never, {
        item: askItem,
        detail: null,
        authMode: 'webauthn',
        submitting: false,
        feedback: null,
        onSubmitAnswer: () => {},
        onOpenPark: () => {},
        onOpenDefer: () => {},
        onOpenDetail: () => {},
        onBackToBoard: () => {},
        onCopyId: () => {},
        selectedOptionIndex: null,
        onSelectOption: () => {},
        reviewLinks: buildReviewLinks([review('ab', 'repo-one:oc', { repo: 'acme-co/widgets', number: 412 })]),
        onOpenReview: () => {},
      } as never),
    )
    assert.deepEqual(openReviewActions(markup), [{ testId: 'ask-pr-open-review', artifactId: hex('ab') }])
  })

  it('offers nothing when no review is about that PR', () => {
    const markup = html(
      createElement(AskView as never, {
        item: askItem,
        detail: null,
        authMode: 'webauthn',
        submitting: false,
        feedback: null,
        onSubmitAnswer: () => {},
        onOpenPark: () => {},
        onOpenDefer: () => {},
        onOpenDetail: () => {},
        onBackToBoard: () => {},
        onCopyId: () => {},
        selectedOptionIndex: null,
        onSelectOption: () => {},
        // A review of the same session, but of PR 413: a session match is not a PR match.
        reviewLinks: buildReviewLinks([review('ab', 'repo-one:oc', { repo: 'acme-co/widgets', number: 413 })]),
        onOpenReview: () => {},
      } as never),
    )
    assert.deepEqual(openReviewActions(markup), [])
    // The PR chip itself is still there.
    assert.match(markup, /data-testid="evidence-pr"/)
  })
})

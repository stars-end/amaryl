/**
 * Guided review comments: the pure batch model and the App draft path.
 *
 * Review comments are `amaryl-annotations` annotations (`code_line` and
 * `review_global`), so the existing validator and Markdown serializer own the
 * draft shape. The batch panel groups them by file, skips excluded comments,
 * and only drafts the non-skipped ones into the owning session's composer.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  buildReviewCommentsPayload,
  groupReviewComments,
  includedReviewComments,
  nextReviewCommentId,
  reviewArtifactId,
  reviewRevision,
  type ReviewComment,
} from '../src/lib/reviewComments.ts'
import { parseAnnotationsDraft, serializeAnnotationsDraft } from '../src/lib/annotations.ts'

const at = '2026-12-21T09:00:00.000Z'

const lineComment = (over: Partial<Extract<ReviewComment, { kind: 'code_line' }>> = {}): ReviewComment => ({
  id: 'review-1',
  kind: 'code_line',
  target: {
    file: 'src/server/checkout.ts',
    line: 14,
    side: 'new',
    quote: '  const total = applyTax(subtotal)',
  },
  comment: 'Call the shared tax helper here.',
  createdAt: at,
  ...over,
})

const globalComment = (over: Partial<Extract<ReviewComment, { kind: 'review_global' }>> = {}): ReviewComment => ({
  id: 'review-2',
  kind: 'review_global',
  target: {},
  comment: 'Overall the split reads cleanly.',
  createdAt: at,
  ...over,
})

describe('review comment identity', () => {
  it('derives a deterministic 64-hex artifact id and a readable revision from the review content', () => {
    const id = reviewArtifactId('Checkout flow review', 'diff --git a/x b/x\n')
    assert.match(id, /^[0-9a-f]{64}$/)
    assert.equal(reviewArtifactId('Checkout flow review', 'diff --git a/x b/x\n'), id)
    assert.notEqual(reviewArtifactId('Checkout flow review', 'diff --git a/y b/y\n'), id)
    assert.notEqual(reviewArtifactId('Other title', 'diff --git a/x b/x\n'), id)
    const revision = reviewRevision('Checkout flow review', 'diff --git a/x b/x\n')
    assert.ok(revision.length > 0)
    assert.match(revision, /^review-[0-9a-f]{16}$/)
    assert.equal(reviewRevision('Checkout flow review', 'diff --git a/x b/x\n'), revision)
    assert.notEqual(revision, reviewRevision('Other title', 'diff --git a/x b/x\n'))
  })

  it('numbers review comments without reusing an existing id', () => {
    assert.equal(nextReviewCommentId([]), 'review-1')
    assert.equal(nextReviewCommentId([{ id: 'review-1' }, { id: 'review-7' }]), 'review-8')
    assert.equal(nextReviewCommentId([{ id: 'other' }]), 'review-1')
  })
})

describe('groupReviewComments', () => {
  it('puts the global comment first, then files in patch order, preserving comment order inside a group', () => {
    const checkoutLater = lineComment({ id: 'review-4', comment: 'Second checkout note' })
    const pricing = lineComment({
      id: 'review-3',
      target: { file: 'src/server/pricing.ts', line: 1, side: 'new', quote: 'export function applyTax' },
      comment: 'Explain the rate.',
    })
    const global = globalComment()
    const checkoutFirst = lineComment()
    const groups = groupReviewComments(
      [pricing, global, checkoutFirst, checkoutLater],
      ['src/server/checkout.ts', 'src/server/pricing.ts', 'src/legacy/cart.ts'],
    )
    assert.deepEqual(
      groups.map((group) => ({ key: group.key, label: group.label, file: group.file })),
      [
        { key: 'global', label: 'Global review', file: null },
        { key: 'file:src/server/checkout.ts', label: 'src/server/checkout.ts', file: 'src/server/checkout.ts' },
        { key: 'file:src/server/pricing.ts', label: 'src/server/pricing.ts', file: 'src/server/pricing.ts' },
      ],
    )
    assert.deepEqual(groups[0].comments.map((comment) => comment.id), ['review-2'])
    assert.deepEqual(groups[1].comments.map((comment) => comment.id), ['review-1', 'review-4'])
    assert.deepEqual(groups[2].comments.map((comment) => comment.id), ['review-3'])
  })

  it('appends a file the patch order did not name, and omits the global group when there is no global comment', () => {
    const extra = lineComment({
      id: 'review-2',
      target: { file: 'src/unknown.ts', line: 3, side: 'old', quote: 'gone' },
    })
    const groups = groupReviewComments([lineComment(), extra], ['src/server/checkout.ts'])
    assert.deepEqual(
      groups.map((group) => group.file),
      ['src/server/checkout.ts', 'src/unknown.ts'],
    )
  })

  it('returns no groups for no comments', () => {
    assert.deepEqual(groupReviewComments([], ['src/a.ts']), [])
  })
})

describe('buildReviewCommentsPayload', () => {
  it('drafts only non-skipped comments in insertion order and round-trips through the annotations serializer', () => {
    const checkout = lineComment()
    const pricing = lineComment({
      id: 'review-2',
      target: { file: 'src/server/pricing.ts', line: 1, side: 'new', quote: 'export function applyTax' },
      comment: 'Explain the flat demo rate.',
    })
    const global = globalComment({ id: 'review-3' })
    assert.deepEqual(
      includedReviewComments([checkout, pricing, global], { 'review-2': true }).map((comment) => comment.id),
      ['review-1', 'review-3'],
    )
    const payload = buildReviewCommentsPayload(
      'Checkout flow review',
      'diff --git a/src/server/checkout.ts b/src/server/checkout.ts\n',
      [checkout, pricing, global],
      { 'review-2': true },
    )
    assert.ok(payload)
    assert.equal(payload.artifact_id, reviewArtifactId('Checkout flow review', 'diff --git a/src/server/checkout.ts b/src/server/checkout.ts\n'))
    assert.equal(payload.revision, reviewRevision('Checkout flow review', 'diff --git a/src/server/checkout.ts b/src/server/checkout.ts\n'))
    assert.deepEqual(payload.annotations.map((annotation) => annotation.id), ['review-1', 'review-3'])
    const draft = serializeAnnotationsDraft(payload, 'Checkout flow review')
    const lines = draft.split('\n')
    assert.equal(lines[0], '## Annotation feedback · Checkout flow review')
    assert.equal(
      lines[1],
      '- **code_line** src/server/checkout.ts:14 (new) "const total = applyTax(subtotal)": Call the shared tax helper here.',
    )
    assert.equal(lines[2], '- **review_global**: Overall the split reads cleanly.')
    assert.deepEqual(parseAnnotationsDraft(draft), payload)
  })

  it('returns null when every comment is skipped or there are no comments', () => {
    const checkout = lineComment()
    assert.equal(buildReviewCommentsPayload('Title', 'patch', [], {}), null)
    assert.equal(buildReviewCommentsPayload('Title', 'patch', [checkout], { 'review-1': true }), null)
  })
})

describe('App review draft path', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const sliceCallback = (name: string): string => {
    const start = app.indexOf(`const ${name} = useCallback(`)
    assert.ok(start >= 0, `${name} is defined in App.tsx`)
    const end = app.indexOf('\n  )', start)
    assert.ok(end > start, `${name} has a closing useCallback`)
    return app.slice(start, end + 4)
  }

  it('queues review comments into the named session composer and never sends', () => {
    const queue = sliceCallback('queueSessionDraft')
    assert.match(queue, /setPendingDraftByTarget/)
    assert.match(queue, /openSession\(/)
    assert.match(queue, /targets\.some/)
    assert.doesNotMatch(queue, /sendAgyPrompt|sendOpenCodePrompt|pendingAutoSubmitByTarget/)

    const sender = sliceCallback('onSendReviewDraft')
    assert.match(sender, /serializeAnnotationsDraft/)
    assert.match(sender, /queueSessionDraft/)
    assert.doesNotMatch(sender, /sendAgyPrompt|sendOpenCodePrompt|pendingAutoSubmitByTarget/)
    assert.match(app, /<ReviewView\b[^>]*onSendDraft=\{onSendReviewDraft\}/)
  })

  it('passes the review payload session and draft callback from ReviewView to the viewer', () => {
    const view = readFileSync(new URL('../src/views/ReviewView.tsx', import.meta.url), 'utf8')
    assert.match(view, /payload\.session/)
    assert.match(view, /session=\{session\}/)
    assert.match(view, /onSendDraft=\{onSendDraft\}/)
    assert.match(view, /onSendDraft\?:/)
    const viewer = readFileSync(
      new URL('../src/components/review/GuidedReviewViewer.tsx', import.meta.url),
      'utf8',
    )
    assert.match(viewer, /session\?: string \| null/)
  })
})

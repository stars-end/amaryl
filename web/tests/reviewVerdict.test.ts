/**
 * Guided review verdict: the pure model behind Approve and Send feedback.
 *
 * Approve is gated on live PR facts and fails closed: a stale head, failing or
 * pending CI, and an unknown status each block with their own reason, and a
 * review with no `pr` to check is never approved. Send feedback is never gated
 * on PR facts: it drafts a comment, it does not approve anything.
 *
 * The verdict draft text is exact, so the unit test pins it byte for byte and
 * the e2e gate reads the same bytes back out of the owning session's composer.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  APPROVE_LABEL,
  FEEDBACK_LABEL,
  approvalBlock,
  buildReviewVerdictDraft,
  parsePrStatus,
  parseReviewGate,
  parseReviewPr,
  type PrLiveStatus,
  type ReviewPrRef,
  reviewVerdict,
} from '../src/lib/reviewVerdict.ts'

const PR: ReviewPrRef = { repo: 'acme/widgets', number: 42, head_sha: 'abc1234def56' }

const live = (over: Partial<PrLiveStatus> = {}): PrLiveStatus => ({
  state: 'loaded',
  head_sha: 'abc1234def56',
  ci: 'passing',
  failing_count: 0,
  pending_count: 0,
  ...over,
})

describe('reviewVerdict: Approve gate', () => {
  it('approves when the live head matches and CI passes', () => {
    const v = reviewVerdict({ pr: PR, live: live() })
    assert.equal(v.approveBlocked, false)
    assert.equal(v.approveReason, null)
  })

  it('blocks with the exact reason when the live head moved', () => {
    const v = reviewVerdict({ pr: PR, live: live({ head_sha: 'def5678abc123' }) })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'PR moved since this review: abc1234 -> def5678')
  })

  it('blocks when CI is failing and names the failing count', () => {
    const v = reviewVerdict({ pr: PR, live: live({ ci: 'failing', failing_count: 2, pending_count: 1 }) })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'CI failing: 2 checks')
  })

  it('blocks when CI is pending and names the pending count', () => {
    const v = reviewVerdict({ pr: PR, live: live({ ci: 'pending', pending_count: 3 }) })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'CI pending: 3 checks')
  })

  it('blocks while the status is still loading', () => {
    const v = reviewVerdict({ pr: PR, live: { state: 'loading' } })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'Could not check the PR right now')
  })

  it('blocks when the status could not be read', () => {
    const v = reviewVerdict({ pr: PR, live: { state: 'error', detail: 'gh: no login' } })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'Could not check the PR right now')
  })

  it('blocks when the server answers unknown', () => {
    const v = reviewVerdict({ pr: PR, live: live({ ci: 'unknown' }) })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'Could not check the PR right now')
  })

  it('blocks when the server answers no head SHA, whatever the ci field says', () => {
    const v = reviewVerdict({ pr: PR, live: live({ head_sha: '' }) })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'Could not check the PR right now')
  })

  it('never approves a review that carries no pr to check', () => {
    const v = reviewVerdict({ pr: null, live: { state: 'idle' } })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'This review is not linked to a pull request.')
  })

  it('never approves when there is no live read at all', () => {
    const v = reviewVerdict({ pr: PR, live: { state: 'idle' } })
    assert.equal(v.approveBlocked, true)
    assert.equal(v.approveReason, 'Could not check the PR right now')
  })

  it('reports a moved head even when CI is also failing: re-review comes first', () => {
    // Stale head is reported even when CI is also failing: the founder must re-review first.
    const v = reviewVerdict({ pr: PR, live: live({ head_sha: '0000000aaaa', ci: 'failing', failing_count: 5 }) })
    assert.equal(v.approveReason, 'PR moved since this review: abc1234 -> 0000000')
  })

  it('shortens both heads to 7 characters', () => {
    const v = reviewVerdict({
      pr: { repo: 'acme/widgets', number: 42, head_sha: '0123456789abcdef0123' },
      live: live({ head_sha: 'fedcba9876543210fedc' }),
    })
    assert.equal(v.approveReason, 'PR moved since this review: 0123456 -> fedcba9')
  })

  it('Send feedback is never blocked by PR facts', () => {
    for (const status of [
      { state: 'loading' } as const,
      { state: 'error', detail: 'x' } as const,
      live({ ci: 'failing', failing_count: 9 }),
      { state: 'idle' } as const,
    ]) {
      const v = reviewVerdict({ pr: PR, live: status })
      assert.equal(v.feedbackBlocked, false)
      assert.equal(v.feedbackReason, null)
    }
  })

  it('exposes a single human reason for a disabled control', () => {
    assert.equal(approvalBlock({ pr: null, live: { state: 'idle' } }), 'This review is not linked to a pull request.')
    assert.equal(approvalBlock({ pr: PR, live: live() }), null)
  })
})

describe('reviewVerdict: untrusted payload parsing', () => {
  it('parseReviewPr accepts an exact owner/name, positive int, and SHA', () => {
    assert.deepEqual(parseReviewPr({ repo: 'acme/widgets', number: 42, head_sha: 'ABC1234DEF' }), {
      repo: 'acme/widgets',
      number: 42,
      head_sha: 'abc1234',
    })
  })

  it('parseReviewPr returns null for anything that is not that', () => {
    const bad: unknown[] = [
      null,
      undefined,
      'acme/widgets#42',
      [],
      {},
      { repo: 'acme', number: 42, head_sha: 'abc1234' },
      { repo: 'acme/widgets/x', number: 42, head_sha: 'abc1234' },
      { repo: 'acme/widgets;rm -rf /', number: 42, head_sha: 'abc1234' },
      { repo: '--export', number: 42, head_sha: 'abc1234' },
      { repo: 'acme/widgets', number: 0, head_sha: 'abc1234' },
      { repo: 'acme/widgets', number: -1, head_sha: 'abc1234' },
      { repo: 'acme/widgets', number: 1.5, head_sha: 'abc1234' },
      { repo: 'acme/widgets', number: '42', head_sha: 'abc1234' },
      { repo: 'acme/widgets', number: 42, head_sha: 'not-a-sha' },
      { repo: 'acme/widgets', number: 42, head_sha: 'abc12' },
      { repo: 'acme/widgets', number: 42 },
      JSON.parse('{"repo":"acme/widgets","number":42,"head_sha":"abc1234","__proto__":{"x":1}}'),
    ]
    for (const value of bad) assert.equal(parseReviewPr(value), null, JSON.stringify(value))
  })

  it('parseReviewGate accepts a plain id and refuses the rest', () => {
    assert.equal(parseReviewGate(' bd-1234.5 '), 'bd-1234.5')
    for (const value of [null, 42, '', '  ', '-lead', 'a..b', 'a/b', 'a\nb', 'x'.repeat(65)]) {
      assert.equal(parseReviewGate(value), null, JSON.stringify(value))
    }
  })

  it('parsePrStatus turns a well-formed body into loaded data', () => {
    assert.deepEqual(
      parsePrStatus({ head_sha: 'ABC1234', ci: 'failing', failing_count: 2, pending_count: 1 }),
      { state: 'loaded', head_sha: 'abc1234', ci: 'failing', failing_count: 2, pending_count: 1 },
    )
  })

  it("parsePrStatus keeps the server's `unknown` as unknown, with no head", () => {
    assert.deepEqual(parsePrStatus({ head_sha: '', ci: 'unknown', failing_count: 0, pending_count: 0 }), {
      state: 'loaded',
      head_sha: '',
      ci: 'unknown',
      failing_count: 0,
      pending_count: 0,
    })
  })

  it('parsePrStatus treats a malformed body as an error, never a pass', () => {
    const bad: unknown[] = [
      null,
      'ok',
      [],
      {},
      { head_sha: 'abc1234' },
      { head_sha: 'abc1234', ci: 'passing', failing_count: 0 },
      { head_sha: 'abc1234', ci: 'passing', failing_count: -1, pending_count: 0 },
      { head_sha: 'abc1234', ci: 'passing', failing_count: 0.5, pending_count: 0 },
      { head_sha: 'abc1234', ci: 'PASSING', failing_count: 0, pending_count: 0 },
      { head_sha: 'abc1234', ci: 'green', failing_count: 0, pending_count: 0 },
      { head_sha: 'zzzz', ci: 'passing', failing_count: 0, pending_count: 0 },
      { head_sha: 1234, ci: 'passing', failing_count: 0, pending_count: 0 },
      // `unknown` is the server's own fail-closed answer and is the only one allowed an empty head.
      { head_sha: 1234, ci: 'unknown', failing_count: 0, pending_count: 0 },
      { head_sha: 'abc1234', ci: 'unknown', failing_count: 0, pending_count: 0 },
      { head_sha: '', ci: 'passing', failing_count: 0, pending_count: 0 },
    ]
    for (const value of bad) {
      assert.equal((parsePrStatus(value) as { state: string }).state, 'error', JSON.stringify(value))
    }
  })
})

describe('reviewVerdict: verdict draft text', () => {
  it('drafts an approval with the reviewed head, the PR, and the gate', () => {
    const draft = buildReviewVerdictDraft({
      kind: 'approve',
      title: 'Checkout flow review',
      pr: PR,
      gate: 'bd-1234.5',
    })
    assert.deepEqual(draft, {
      kind: 'approve',
      label: 'Review verdict: Checkout flow review',
      body: [
        'REVIEW_VERDICT approve',
        'title: Checkout flow review',
        'pr: acme/widgets#42',
        'head_sha: abc1234',
        'gate: bd-1234.5',
      ].join('\n'),
    })
  })

  it('drafts feedback with the founder note, whitespace collapsed to one line', () => {
    const draft = buildReviewVerdictDraft({
      kind: 'feedback',
      title: 'Checkout flow review',
      pr: PR,
      gate: null,
      note: '  Please rework\nthe tax\t helper.  ',
    })
    assert.equal(draft.body, [
      'REVIEW_VERDICT feedback',
      'title: Checkout flow review',
      'pr: acme/widgets#42',
      'head_sha: abc1234',
      'note: Please rework the tax helper.',
    ].join('\n'))
  })

  it('omits the pr and head lines when the review has no pr, and the gate line when there is none', () => {
    const draft = buildReviewVerdictDraft({ kind: 'feedback', title: 'T', pr: null, gate: null, note: 'n' })
    assert.equal(draft.body, ['REVIEW_VERDICT feedback', 'title: T', 'note: n'].join('\n'))
  })

  it('collapses a note that tries to add its own key lines', () => {
    const draft = buildReviewVerdictDraft({ kind: 'feedback', title: 'T', pr: null, gate: null, note: 'ok\nhead_sha: deadbee' })
    assert.equal(draft.body, ['REVIEW_VERDICT feedback', 'title: T', 'note: ok head_sha: deadbee'].join('\n'))
  })

  it('feedback with an empty note drafts nothing', () => {
    assert.equal(buildReviewVerdictDraft({ kind: 'feedback', title: 'T', pr: PR, gate: null, note: '   ' }), null)
    assert.equal(buildReviewVerdictDraft({ kind: 'feedback', title: 'T', pr: PR, gate: null }), null)
  })

  it('never drafts an approval whose gate is blocked', () => {
    const v = reviewVerdict({ pr: PR, live: live({ ci: 'failing', failing_count: 1 }) })
    assert.equal(
      buildReviewVerdictDraft({ kind: 'approve', title: 'T', pr: PR, gate: null, blockedReason: v.approveReason }),
      null,
    )
    assert.equal(buildReviewVerdictDraft({ kind: 'approve', title: 'T', pr: null, gate: null }), null)
  })

  it('labels are fixed', () => {
    assert.equal(APPROVE_LABEL, 'Approve')
    assert.equal(FEEDBACK_LABEL, 'Send feedback')
  })
})

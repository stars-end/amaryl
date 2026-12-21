/**
 * Guided review verdict bar (static render): Approve and Send feedback, the
 * fail-closed Approve gate, the batch header, and the passkey path for a gate.
 *
 * The live PR status is read by `ReviewView` and handed in as `prLive`, so the
 * viewer is a pure function of its props and can be rendered statically:
 * each blocking state is one prop, and the disabled control must carry its
 * visible reason. No control here ever sends: the callbacks are invoked with
 * the verdict and what happens next is the caller's.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'

const { GuidedReviewViewer } = (await loadTsx('src/components/review/GuidedReviewViewer.tsx')) as Record<
  string,
  (props: never) => unknown
>

const render = (props: Record<string, unknown>) =>
  String(renderToStaticMarkup(createElement(GuidedReviewViewer as never, props as never)))

// A well-formed two-file patch that the guide below covers exactly once, so the
// viewer reaches the verdict bar instead of the invalid-guide alert.
const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -10,2 +10,2 @@',
  '-const unsafe = "old"',
  '+const unsafe = "new"',
  ' return before',
  'diff --git a/src/util.ts b/src/util.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/util.ts',
  '@@ -0,0 +1,1 @@',
  '+export const util = 1',
].join('\n')

const GUIDE = {
  title: 'Checkout review',
  intent: 'Read the server change.',
  sections: [
    {
      title: 'Server',
      overview: 'One file.',
      diffs: [
        { file: 'src/app.ts', summary: 'Guards.' },
        { file: 'src/util.ts', summary: 'Adds a helper.' },
      ],
    },
  ],
  unplacedFiles: [],
}

const PR = { repo: 'acme/widgets', number: 42, head_sha: 'abc1234def56' }
const SESSION = 'lumen-park:oc'

const PASSING = { state: 'loaded', head_sha: 'abc1234def56', ci: 'passing', failing_count: 0, pending_count: 0 }

// The screen always supplies these two; a static render without them would (correctly)
// keep Approve disabled, so the fixtures pass stand-ins that record their calls.
const sent: { session: string; draft: { kind: string; body: string }; title: string }[] = []
const resolved: { gate: string; draft: { kind: string; body: string }; title: string }[] = []

const base = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  guide: GUIDE,
  patch: PATCH,
  session: SESSION,
  pr: PR,
  gate: null,
  prLive: PASSING,
  onSendVerdict: (session: string, draft: { kind: string; body: string }, title: string) => {
    sent.push({ session, draft, title })
    return true
  },
  onResolveGate: async (gate: string, draft: { kind: string; body: string }, title: string) => {
    resolved.push({ gate, draft, title })
    return true
  },
  ...over,
})

const bar = (html: string) => {
  const start = html.indexOf('data-testid="review-verdict-bar"')
  assert.notEqual(start, -1, 'no verdict bar rendered')
  const end = html.indexOf('data-testid="review-comments-panel"')
  return html.slice(start, end === -1 ? undefined : end)
}

/** A disabled control carries `disabled=""`; an enabled one does not. */
const disabled = (html: string, testid: string): boolean => {
  const at = html.indexOf(`data-testid="${testid}"`)
  assert.notEqual(at, -1, `no ${testid}`)
  const tag = html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1)
  return /\sdisabled=""/.test(tag)
}

// The five entities React's static markup emits, decoded in one pass, so text that
// was `&amp;lt;` reads as `&lt;` and never collapses a second time into `<`.
const ENTITIES: Record<string, string> = { gt: '>', lt: '<', amp: '&', quot: '"', '#x27': "'" }

/** `markup` with each escaped character restored. */
const decode = (markup: string): string =>
  markup.replace(/&(gt|lt|amp|quot|#x27);/g, (_match, name: string) => ENTITIES[name])

/**
 * Visible text of the element carrying `testid`: the characters between its
 * tags, with any nested tag skipped.
 */
const text = (html: string, testid: string): string => {
  const at = html.indexOf(`data-testid="${testid}"`)
  assert.notEqual(at, -1, `no ${testid}`)
  const open = html.lastIndexOf('<', at)
  const tag = html.slice(open, html.indexOf('>', at) + 1)
  const name = tag.slice(1).split(/\s|>/)[0]
  const close = html.indexOf(`</${name}>`, at)
  assert.notEqual(close, -1, `no closing ${name} for ${testid}`)
  const inner = html.slice(open + tag.length, close)
  let visible = ''
  for (let i = 0; i < inner.length; ) {
    const lt = inner.indexOf('<', i)
    if (lt === -1) {
      visible += inner.slice(i)
      break
    }
    visible += inner.slice(i, lt)
    const gt = inner.indexOf('>', lt)
    assert.notEqual(gt, -1, `unclosed tag inside ${testid}`)
    i = gt + 1
  }
  return decode(visible)
}

describe('GuidedReviewViewer: verdict bar', () => {
  it('renders Approve and Send feedback; Approve is enabled on a confirmed green PR', () => {
    const html = render(base())
    const b = bar(html)
    assert.ok(b.includes('>Approve<'), 'no Approve button')
    assert.ok(b.includes('>Send feedback<'), 'no Send feedback button')
    assert.equal(disabled(b, 'review-approve'), false)
    assert.equal(html.includes('data-testid="review-approve-reason"'), false)
  })

  it('Send feedback needs a note, and says so until there is one', () => {
    const b = bar(render(base()))
    assert.equal(disabled(b, 'review-send-feedback'), true)
    assert.equal(text(b, 'review-feedback-reason'), 'Write a note to enable Send feedback.')
  })

  it('names the PR and both heads when they match', () => {
    const b = bar(render(base()))
    assert.match(b, /acme\/widgets#42/)
    assert.match(b, /abc1234/)
    assert.ok(b.includes('data-ci="passing"'))
  })

  it('blocks Approve with the exact reason when the live head moved', () => {
    const b = bar(render(base({ prLive: { ...PASSING, head_sha: 'def5678abc123' } })))
    assert.equal(disabled(b, 'review-approve'), true)
    assert.equal(text(b, 'review-approve-reason'), 'PR moved since this review: abc1234 -> def5678')
    // Feedback is not gated on PR facts: it is disabled only for its own reason (no note),
    // never for the moved head. Its reason element stays the note reason.
    assert.doesNotMatch(text(b, 'review-approve-reason'), /Send feedback/)
  })

  it('blocks Approve when CI is failing', () => {
    const b = bar(render(base({ prLive: { ...PASSING, ci: 'failing', failing_count: 2 } })))
    assert.equal(disabled(b, 'review-approve'), true)
    assert.equal(text(b, 'review-approve-reason'), 'CI failing: 2 checks')
    assert.ok(b.includes('data-ci="failing"'))
  })

  it('blocks Approve when CI is pending', () => {
    const b = bar(render(base({ prLive: { ...PASSING, ci: 'pending', pending_count: 1 } })))
    assert.equal(disabled(b, 'review-approve'), true)
    assert.equal(text(b, 'review-approve-reason'), 'CI pending: 1 check')
  })

  it('blocks Approve when the status is unknown', () => {
    const b = bar(render(base({ prLive: { state: 'loaded', head_sha: '', ci: 'unknown', failing_count: 0, pending_count: 0 } })))
    assert.equal(disabled(b, 'review-approve'), true)
    assert.equal(text(b, 'review-approve-reason'), 'Could not check the PR right now')
  })

  it('offers Try again and keeps Approve disabled when the server answers ci unknown', () => {
    const b = bar(
      render(
        base({
          prLive: { state: 'loaded', head_sha: '', ci: 'unknown', failing_count: 0, pending_count: 0 },
          onRetryPrStatus: () => {},
        }),
      ),
    )
    assert.equal(disabled(b, 'review-approve'), true)
    assert.ok(text(b, 'review-approve-reason').startsWith('Could not check the PR right now'))
    assert.ok(b.includes('data-testid="review-pr-status-retry"'), 'no Try again control on ci=unknown')
    assert.match(b, />Try again</)
  })

  it('blocks Approve while the status loads and when the read fails', () => {
    for (const prLive of [{ state: 'loading' }, { state: 'error', detail: 'gh: no login' }, { state: 'idle' }]) {
      const b = bar(render(base({ prLive })))
      assert.equal(disabled(b, 'review-approve'), true, JSON.stringify(prLive))
      assert.equal(text(b, 'review-approve-reason'), 'Could not check the PR right now', JSON.stringify(prLive))
    }
  })

  it('blocks Approve when the review carries no pr', () => {
    const b = bar(render(base({ pr: null, prLive: { state: 'idle' } })))
    assert.equal(disabled(b, 'review-approve'), true)
    assert.equal(text(b, 'review-approve-reason'), 'This review is not linked to a pull request.')
    assert.equal(text(b, 'review-feedback-reason'), 'Write a note to enable Send feedback.')
  })

  it('blocks Approve when a malformed pr is passed in', () => {
    for (const pr of [{ repo: 'acme', number: 42, head_sha: 'abc1234' }, { repo: 'acme/widgets', number: 0, head_sha: 'abc1234' }, 'x']) {
      const b = bar(render(base({ pr, prLive: PASSING })))
      assert.equal(disabled(b, 'review-approve'), true, JSON.stringify(pr))
    }
  })

  it('never sends: the bar has no form and no submit control', () => {
    const b = bar(render(base()))
    assert.equal(/<form[\s>]/.test(b), false)
    assert.equal(/type="submit"/.test(b), false)
  })
})

describe('GuidedReviewViewer: batch header', () => {
  const count = (html: string): string => {
    const at = html.indexOf('data-testid="review-comments-count"')
    assert.notEqual(at, -1)
    return html.slice(html.indexOf('>', at) + 1, html.indexOf('</span>', at))
  }

  it('with no comments the header invites one and says nothing about inclusion', () => {
    assert.match(count(render(base())), /No comments yet/)
  })
})

describe('GuidedReviewViewer: linked Red Zone gate', () => {
  it('names the gate and says Approve resolves it with the passkey', () => {
    const html = render(base({ gate: 'bd-1234.5' }))
    const b = bar(html)
    assert.ok(b.includes('data-testid="review-gate"'))
    assert.match(b, /bd-1234\.5/)
    assert.match(b, /Red Zone/)
    assert.match(b, /passkey/)
  })

  it('an ungated review renders no gate notice', () => {
    assert.equal(bar(render(base())).includes('data-testid="review-gate"'), false)
  })

  it('a gate does not loosen the Approve gate: a failing CI still blocks it', () => {
    const b = bar(render(base({ gate: 'bd-1234.5', prLive: { ...PASSING, ci: 'failing', failing_count: 1 } })))
    assert.equal(disabled(b, 'review-approve'), true)
    assert.equal(text(b, 'review-approve-reason'), 'CI failing: 1 check')
  })

  it('a malformed gate id is not shown as a gate', () => {
    for (const gate of ['-lead', 'a..b', 42, 'a/b']) {
      assert.equal(bar(render(base({ gate }))).includes('data-testid="review-gate"'), false, JSON.stringify(gate))
    }
  })
})

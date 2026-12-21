/**
 * `#/review` route view: a 404 from `/api/review` is the normal "nothing sent
 * yet" state and renders the clear empty state, while any other fetch failure
 * stays an error alert with Retry.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadTsx } from './helpers/loadTsx.ts'
import { REVIEW_GUIDE, REVIEW_PATCH, REVIEW_VERDICT_FIXTURES } from '../e2e/reviewFixture.mjs'

const { installDomGlobals } = await import('./helpers/installDom.ts')
installDomGlobals()
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

const { ReviewView } = (await loadTsx('src/views/ReviewView.tsx')) as Record<string, (p: never) => unknown>

async function mountWithFetch(status: number, body: unknown) {
  const original = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch
  const host = (globalThis as { document: Document }).document.createElement('div')
  const root = createRoot(host)
  await act(async () => {
    root.render(React.createElement(ReviewView as never, {} as never))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return {
    host,
    cleanup: async () => {
      await act(async () => root.unmount())
      globalThis.fetch = original
    },
  }
}

describe('ReviewView: fetch outcomes', () => {
  it('renders the no-review empty state, not an error alert, when /api/review answers 404', async () => {
    const { host, cleanup } = await mountWithFetch(404, { detail: 'No review loaded' })
    try {
      assert.equal(host.querySelector('[data-testid="review-error"]'), null)
      assert.equal(host.querySelector('[role="alert"]'), null)
      assert.ok(host.querySelector('[data-testid="review-empty-state"]'))
      assert.match(
        host.textContent ?? '',
        /No review loaded\. Reviews open here when a session sends one\./,
      )
    } finally {
      await cleanup()
    }
  })

  it('passes the payload session to the viewer so comments draft into the owning session', async () => {
    const { host, cleanup } = await mountWithFetch(200, {
      guide: REVIEW_GUIDE,
      patch: REVIEW_PATCH,
      session: 'lumen-park:oc',
    })
    try {
      const root = host.querySelector('[data-testid="guided-review"]')
      assert.ok(root)
      assert.equal(root.getAttribute('data-session'), 'lumen-park:oc')
      assert.ok(host.querySelector('[data-testid="review-comments-panel"]'))
    } finally {
      await cleanup()
    }
  })

  it('omits the session when the payload does not carry one', async () => {
    const { host, cleanup } = await mountWithFetch(200, { guide: REVIEW_GUIDE, patch: REVIEW_PATCH })
    try {
      const root = host.querySelector('[data-testid="guided-review"]')
      assert.ok(root)
      assert.equal(root.getAttribute('data-session'), '')
      const send = host.querySelector('[data-testid="review-comments-send-draft"]')
      assert.ok(send)
      assert.equal(send.hasAttribute('disabled'), true)
      assert.match(host.textContent ?? '', /owning session/i)
    } finally {
      await cleanup()
    }
  })

  it('keeps the error alert for non-404 failures', async () => {
    const { host, cleanup } = await mountWithFetch(500, { detail: 'Review store offline' })
    try {
      const alert = host.querySelector('[data-testid="review-error"]')
      assert.ok(alert)
      assert.equal(alert?.getAttribute('role'), 'alert')
      assert.match(host.textContent ?? '', /Review store offline/)
      assert.doesNotMatch(host.textContent ?? '', /No review loaded\./)
    } finally {
      await cleanup()
    }
  })
})

describe('ReviewView: artifact source', () => {
  const id = 'ab12'.repeat(16)

  it('reads /api/review?artifact=<id> when an artifact id is given', async () => {
    const { calls, cleanup } = await mountRouting(
      { guide: REVIEW_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' },
      { status: 200, body: {} },
      { artifactId: id },
    )
    try {
      const reviewCalls = calls.filter((call) => call.url.includes('/api/review') && !call.url.includes('/api/review/pr-status'))
      assert.deepEqual(reviewCalls.map((call) => call.url), [`/api/review?artifact=${id}`])
    } finally {
      await cleanup()
    }
  })

  it('keeps the bare /api/review URL when no artifact id is given', async () => {
    const { calls, cleanup } = await mountRouting({ guide: REVIEW_GUIDE, patch: REVIEW_PATCH }, { status: 200, body: {} })
    try {
      const reviewCalls = calls.filter((call) => call.url.includes('/api/review') && !call.url.includes('/api/review/pr-status'))
      assert.deepEqual(reviewCalls.map((call) => call.url), ['/api/review'])
    } finally {
      await cleanup()
    }
  })

  it('URL-encodes an artifact id rather than letting it shape the query', async () => {
    const odd = 'abc/../def?x=1&y=2'
    const { calls, cleanup } = await mountRouting({ guide: REVIEW_GUIDE, patch: REVIEW_PATCH }, { status: 200, body: {} }, { artifactId: odd })
    try {
      const reviewCall = calls.find((call) => call.url.includes('/api/review') && !call.url.includes('/api/review/pr-status'))
      assert.ok(reviewCall)
      const parsed = new URL(reviewCall.url, 'http://localhost')
      assert.equal(parsed.pathname, '/api/review')
      assert.equal(parsed.searchParams.get('artifact'), odd)
    } finally {
      await cleanup()
    }
  })
})

/** A fetch that answers `/api/review` and `/api/review/pr-status` from canned bodies. */
function routingFetch(review: unknown, prStatus: { status: number; body: unknown } | 'throw' | 'hang') {
  const calls: { url: string; method: string }[] = []
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? 'GET' })
    if (url.includes('/api/review/pr-status')) {
      if (prStatus === 'throw') throw new TypeError('network down')
      if (prStatus === 'hang') return new Promise<Response>(() => {})
      return new Response(JSON.stringify(prStatus.body), {
        status: prStatus.status,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify(review), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return { fetch: fetch as typeof globalThis.fetch, calls }
}

async function mountRouting(
  review: unknown,
  prStatus: { status: number; body: unknown } | 'throw' | 'hang',
  props: Record<string, unknown> = {},
) {
  const routed = routingFetch(review, prStatus)
  const original = globalThis.fetch
  globalThis.fetch = routed.fetch
  const host = (globalThis as { document: Document }).document.createElement('div')
  const root = createRoot(host)
  await act(async () => {
    root.render(React.createElement(ReviewView as never, { ...VERDICT_PROPS, ...props } as never))
  })
  // Let the review load and then the pr-status read settle (or stay in flight).
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  return {
    host,
    calls: routed.calls,
    cleanup: async () => {
      await act(async () => root.unmount())
      globalThis.fetch = original
    },
  }
}

// The shared scenario the e2e gate also runs: the same review, PR, and gate, so the
// reviewed head the unit test expects cannot drift from the one the fixture server serves.
const PR_PASSING = REVIEW_VERDICT_FIXTURES.prPassing
const REVIEW_WITH_PR = PR_PASSING.payload
const PR_HEAD = PR_PASSING.payload.pr.head_sha
const PR_HEAD_SHORT = PR_HEAD.slice(0, 7)
const PR_PASSING_STATUS = PR_PASSING.status

/** The verdict callbacks the live screen supplies; these record instead of drafting or posting. */
const VERDICT_CALLS: { sent: { session: string; body: string; label: string }[]; resolved: { gate: string; body: string }[] } = {
  sent: [],
  resolved: [],
}
const VERDICT_PROPS = {
  onSendVerdict: (session: string, draft: { body: string; label: string }) => {
    VERDICT_CALLS.sent.push({ session, body: draft.body, label: draft.label })
    return true
  },
  onResolveGate: async (gate: string, draft: { body: string }) => {
    VERDICT_CALLS.resolved.push({ gate, body: draft.body })
    return true
  },
}

/** The visible reason text without the "Try again" retry control the live screen renders. */
const approveReason = (host: HTMLElement): string | undefined =>
  host
    .querySelector('[data-testid="review-approve-reason"]')
    ?.childNodes?.[0]?.textContent

describe('ReviewView: live PR status', () => {
  it('reads /api/review/pr-status for the payload pr and enables Approve on a green match', async () => {
    const { host, calls, cleanup } = await mountRouting(REVIEW_WITH_PR, {
      status: 200,
      body: PR_PASSING_STATUS,
    })
    try {
      const read = calls.find((call) => call.url.includes('/api/review/pr-status'))
      assert.ok(read, 'no pr-status read was made')
      const query = new URL(read.url, 'http://fixture').searchParams
      assert.equal(query.get('repo'), REVIEW_WITH_PR.pr.repo)
      assert.equal(query.get('number'), String(REVIEW_WITH_PR.pr.number))
      const approve = host.querySelector('[data-testid="review-approve"]')
      assert.ok(approve)
      assert.equal(approve.hasAttribute('disabled'), false)
      assert.equal(host.querySelector('[data-testid="review-approve-reason"]'), null)
    } finally {
      await cleanup()
    }
  })

  it('keeps Approve disabled with the reason when the live head moved', async () => {
    const { host, cleanup } = await mountRouting(REVIEW_WITH_PR, {
      status: 200,
      body: { head_sha: 'def5678abc123def5678abc123def5678abc123', ci: 'passing', failing_count: 0, pending_count: 0 },
    })
    try {
      const approve = host.querySelector('[data-testid="review-approve"]')
      assert.ok(approve)
      assert.equal(approve.hasAttribute('disabled'), true)
      assert.equal(
        approveReason(host),
        `PR moved since this review: ${PR_HEAD_SHORT} -> def5678`,
      )
    } finally {
      await cleanup()
    }
  })

  it('fails closed with "Could not check" when the read is still in flight', async () => {
    const { host, cleanup } = await mountRouting(REVIEW_WITH_PR, 'hang')
    try {
      const approve = host.querySelector('[data-testid="review-approve"]')
      assert.ok(approve)
      assert.equal(approve.hasAttribute('disabled'), true)
      assert.equal(
        approveReason(host),
        'Could not check the PR right now',
      )
    } finally {
      await cleanup()
    }
  })

  it('fails closed with "Could not check" when the read throws', async () => {
    const { host, cleanup } = await mountRouting(REVIEW_WITH_PR, 'throw')
    try {
      const approve = host.querySelector('[data-testid="review-approve"]')
      assert.ok(approve)
      assert.equal(approve.hasAttribute('disabled'), true)
      assert.equal(
        approveReason(host),
        'Could not check the PR right now',
      )
    } finally {
      await cleanup()
    }
  })

  it('fails closed when the server answers ci unknown', async () => {
    const { host, cleanup } = await mountRouting(REVIEW_WITH_PR, {
      status: 200,
      body: { head_sha: '', ci: 'unknown', failing_count: 0, pending_count: 0 },
    })
    try {
      assert.equal(host.querySelector('[data-testid="review-approve"]')?.hasAttribute('disabled'), true)
      assert.equal(
        approveReason(host),
        'Could not check the PR right now',
      )
    } finally {
      await cleanup()
    }
  })

  it('fails closed when the server answers an error status', async () => {
    const { host, cleanup } = await mountRouting(REVIEW_WITH_PR, { status: 500, body: { detail: 'boom' } })
    try {
      assert.equal(host.querySelector('[data-testid="review-approve"]')?.hasAttribute('disabled'), true)
      assert.equal(
        approveReason(host),
        'Could not check the PR right now',
      )
    } finally {
      await cleanup()
    }
  })

  // The same scenarios the e2e gate runs, from the shared fixture: each blocks Approve
  // with its exact reason, and PR facts never reach Send feedback's own reason.
  for (const [name, reason] of [
    ['prStale', `PR moved since this review: ${PR_HEAD_SHORT} -> def5678`],
    ['prFailing', 'CI failing: 2 checks'],
    ['prPending', 'CI pending: 3 checks'],
    ['prUnknown', 'Could not check the PR right now'],
  ] as const) {
    it(`fails closed on the shared ${name} scenario`, async () => {
      const scenario = REVIEW_VERDICT_FIXTURES[name]
      const { host, calls, cleanup } = await mountRouting(scenario.payload, { status: 200, body: scenario.status })
      try {
        const read = calls.find((call) => call.url.includes('/api/review/pr-status'))
        assert.ok(read, 'no pr-status read was made')
        assert.equal(new URL(read.url, 'http://fixture').searchParams.get('number'), '42')
        assert.equal(host.querySelector('[data-testid="review-approve"]')?.hasAttribute('disabled'), true)
        assert.equal(approveReason(host), reason)
        // PR facts never touch Send feedback: its reason is only ever the empty-note one.
        assert.equal(
          host.querySelector('[data-testid="review-feedback-reason"]')?.textContent,
          'Write a note to enable Send feedback.',
        )
      } finally {
        await cleanup()
      }
    })
  }

  it('makes no pr-status read and never approves when the payload has no pr', async () => {
    const { host, calls, cleanup } = await mountRouting(
      { guide: REVIEW_GUIDE, patch: REVIEW_PATCH, session: 'lumen-park:oc' },
      { status: 200, body: { head_sha: 'abc', ci: 'passing', failing_count: 0, pending_count: 0 } },
    )
    try {
      assert.equal(calls.some((call) => call.url.includes('/api/review/pr-status')), false)
      assert.equal(host.querySelector('[data-testid="review-approve"]')?.hasAttribute('disabled'), true)
      assert.equal(
        approveReason(host),
        'This review is not linked to a pull request.',
      )
    } finally {
      await cleanup()
    }
  })

  it('makes only GET requests to read the review and its PR status', async () => {
    const { calls, cleanup } = await mountRouting(REVIEW_WITH_PR, {
      status: 200,
      body: PR_PASSING_STATUS,
    })
    try {
      assert.ok(calls.length >= 2, `expected a review read and a pr-status read, got ${JSON.stringify(calls)}`)
      assert.deepEqual([...new Set(calls.map((call) => call.method))], ['GET'])
    } finally {
      await cleanup()
    }
  })
})

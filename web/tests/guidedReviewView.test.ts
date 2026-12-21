/**
 * `#/review` route view: a 404 from `/api/review` is the normal "nothing sent
 * yet" state and renders the clear empty state, while any other fetch failure
 * stays an error alert with Retry.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadTsx } from './helpers/loadTsx.ts'
import { REVIEW_GUIDE, REVIEW_PATCH } from '../e2e/reviewFixture.mjs'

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

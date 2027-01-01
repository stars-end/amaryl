// Rex terminal pane drafts: the unsent prompt lives in the session store under
// the pane target, survives a remount / slot move, stays isolated per target,
// and is restored (with a clear inline error) when a send fails or conflicts.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatPaneSendError,
  PANE_NETWORK_ERROR,
  rexDraftKey,
} from '../src/lib/rexDraft.ts'
import { flushMicrotasks } from './helpers/interactiveDom.ts'

describe('rex draft helpers', () => {
  it('keys drafts by the trimmed pane target', () => {
    assert.equal(rexDraftKey(' target-a '), 'target-a')
    assert.equal(rexDraftKey(''), '')
  })

  it('formats conflict errors so the founder knows the draft was kept', () => {
    const conflict = formatPaneSendError(409, { detail: 'stale revision' })
    assert.match(conflict, /conflict/i)
    assert.match(conflict, /stale revision/)
    assert.match(conflict, /draft was kept/i)
    const flag = formatPaneSendError(200, { conflict: true })
    assert.match(flag, /conflict/i)
    assert.match(flag, /draft was kept/i)
  })

  it('formats server and network errors without dropping the draft note', () => {
    const server = formatPaneSendError(500, { detail: 'pane is busy' })
    assert.match(server, /pane is busy/)
    assert.match(server, /draft was kept/i)
    const bare = formatPaneSendError(502, {})
    assert.match(bare, /Send failed \(502\)/)
    assert.match(bare, /draft was kept/i)
    assert.equal(formatPaneSendError(500, {}, 'custom fallback'), 'custom fallback')
    assert.match(PANE_NETWORK_ERROR, /draft was kept/i)
  })
})

const dom = await import('./helpers/interactiveDom.ts')
const interactive = dom.installInteractiveDom()
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React
const { loadTsx } = await import('./helpers/loadTsx.ts')
const { RexTerminalPane } = (await loadTsx('src/components/RexTerminalPane.tsx')) as {
  RexTerminalPane: (p: any) => any
}

const doc = interactive.document
const win = interactive.window

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

interface FetchCall {
  url: string
  method: string
  body?: unknown
}

let fetchCalls: FetchCall[] = []
let inputStatus = 409
let inputBody: unknown = { detail: 'stale revision' }
const realFetch = globalThis.fetch

function installFetch() {
  fetchCalls = []
  inputStatus = 409
  inputBody = { detail: 'stale revision' }
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: any, init?: any) => {
      const url = String(input)
      const method = String(init?.method || 'GET').toUpperCase()
      let body: unknown
      try {
        body = init?.body ? JSON.parse(String(init.body)) : undefined
      } catch {
        body = init?.body
      }
      fetchCalls.push({ url, method, body })
      if (url.startsWith('/api/pane-screen/')) {
        const target = decodeURIComponent(url.split('/').pop() || '')
        return jsonResponse(200, {
          target,
          block_id: 'block-1',
          app: 'rex',
          state: 'idle',
          pid: 4242,
          identity: 'block-1:4242',
          html: '<div>ready</div>',
        })
      }
      if (url.startsWith('/api/pane-input/')) {
        return jsonResponse(inputStatus, inputBody)
      }
      return jsonResponse(404, { detail: 'not found' })
    },
  })
}

afterEach(() => {
  Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: realFetch })
})

async function mountPane(target: string) {
  const host = doc.createElement('div')
  doc.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(React.createElement(RexTerminalPane, { target, active: true }))
  })
  await act(async () => {
    await flushMicrotasks(8)
  })
  return {
    host,
    async rerender(next: any) {
      await act(async () => root.render(next))
      await act(async () => {
        await flushMicrotasks(4)
      })
    },
    async close() {
      await act(async () => root.unmount())
      host.remove()
    },
  }
}

async function typeDraft(host: any, value: string) {
  const textarea = host.querySelector('textarea[data-composer="agy"]')
  assert.ok(textarea, 'expected the Rex composer textarea')
  const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')?.set
  if (setter) setter.call(textarea, value)
  else textarea.setAttribute('value', value)
  await act(async () => {
    textarea.dispatchEvent(new win.Event('input', { bubbles: true }))
  })
  return textarea
}

async function submitForm(host: any) {
  const form = host.querySelector('form')
  assert.ok(form, 'expected the composer form')
  await act(async () => {
    form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
    await flushMicrotasks(8)
  })
}

describe('RexTerminalPane durable drafts', () => {
  it('restores an unsent draft after remount for the same target and keeps targets separate', async () => {
    installFetch()
    const first = await mountPane('target-a')
    try {
      await typeDraft(first.host, 'hold this thought for rex')
    } finally {
      await first.close()
    }

    const reloaded = await mountPane('target-a')
    try {
      assert.equal(
        reloaded.host.querySelector('textarea[data-composer="agy"]')?.value,
        'hold this thought for rex',
        'draft survives unmount/remount under the same target',
      )
    } finally {
      await reloaded.close()
    }

    const other = await mountPane('target-b')
    try {
      assert.equal(
        other.host.querySelector('textarea[data-composer="agy"]')?.value,
        '',
        'a different target never inherits another pane draft',
      )
    } finally {
      await other.close()
    }
  })

  it('restores the draft and shows a conflict error when a send is rejected with 409', async () => {
    installFetch()
    const view = await mountPane('target-conflict')
    try {
      assert.ok(view.host.querySelector('[data-state]'), 'screen loaded')
      await typeDraft(view.host, 'please keep this prompt')
      await submitForm(view.host)

      const posts = fetchCalls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/pane-input/'))
      assert.equal(posts.length, 1, 'one submit request was sent')
      assert.equal((posts[0].body as any).text, 'please keep this prompt')
      assert.equal((posts[0].body as any).press_enter, true)
      // The pre-paste guard carries the state, pid and identity of the screen the send was
      // composed against, so the server can refuse a paste into a pane that moved on.
      assert.equal((posts[0].body as any).expected_state, 'idle')
      assert.equal((posts[0].body as any).expected_pid, 4242)
      assert.equal((posts[0].body as any).expected_identity, 'block-1:4242')

      const textarea = view.host.querySelector('textarea[data-composer="agy"]')
      assert.equal(textarea?.value, 'please keep this prompt', 'conflict restores the draft in the composer')
      const error = view.host.querySelector('[data-testid="rex-send-error"]')
      assert.ok(error, 'conflict shows the inline error bar')
      assert.equal(error.getAttribute('role'), 'alert')
      assert.match(error.textContent ?? '', /conflict/i)
      assert.match(error.textContent ?? '', /draft was kept/i)
      assert.match(error.textContent ?? '', /stale revision/)
    } finally {
      await view.close()
    }

    // A remount still sees the restored draft in the session store.
    const after = await mountPane('target-conflict')
    try {
      assert.equal(after.host.querySelector('textarea[data-composer="agy"]')?.value, 'please keep this prompt')
    } finally {
      await after.close()
    }
  })

  it('keeps a send conflict alert across a successful screen poll', async () => {
    installFetch()
    const view = await mountPane('target-conflict-poll')
    try {
      await typeDraft(view.host, 'keep this prompt through a refresh')
      await submitForm(view.host)
      const first = view.host.querySelector('[data-testid="rex-send-error"]')
      assert.ok(first, 'conflict shows the inline error bar')
      // The pane polls its screen; a successful poll clears fetch errors, never a send
      // conflict that explains why the draft was kept.
      await view.rerender(
        React.createElement(RexTerminalPane, { target: 'target-conflict-poll', active: true, reloadKey: 1 }),
      )
      const after = view.host.querySelector('[data-testid="rex-send-error"]')
      assert.ok(after, 'conflict alert stays after a successful screen refresh')
      assert.match(after.textContent ?? '', /conflict/i)
      assert.match(after.textContent ?? '', /draft was kept/i)
    } finally {
      await view.close()
    }
  })

  it('omits unknown guard fields and sends the refreshed screen identity after a poll', async () => {
    const calls: FetchCall[] = []
    let screenPayload: Record<string, unknown> = { state: '', html: '<div>ready</div>' }
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: any, init?: any) => {
        const url = String(input)
        const method = String(init?.method || 'GET').toUpperCase()
        let body: unknown
        try {
          body = init?.body ? JSON.parse(String(init.body)) : undefined
        } catch {
          body = init?.body
        }
        calls.push({ url, method, body })
        if (url.startsWith('/api/pane-screen/')) {
          const target = decodeURIComponent(url.split('/').pop() || '')
          return jsonResponse(200, { target, block_id: 'block-1', app: 'rex', html: '<div>ready</div>', ...screenPayload })
        }
        if (url.startsWith('/api/pane-input/')) return jsonResponse(200, { ok: true, method: 'submit' })
        return jsonResponse(404, { detail: 'not found' })
      },
    })
    const view = await mountPane('target-guard-unknown')
    try {
      await typeDraft(view.host, 'no screen identity yet')
      await submitForm(view.host)
      let posts = calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/pane-input/'))
      assert.equal(posts.length, 1, 'one submit request was sent')
      const firstBody = posts[0].body as Record<string, unknown>
      assert.equal(firstBody.text, 'no screen identity yet')
      assert.ok(!('expected_state' in firstBody), 'an empty state is not sent')
      assert.ok(!('expected_pid' in firstBody), 'a missing pid is not sent')
      assert.ok(!('expected_identity' in firstBody), 'a missing identity is not sent')

      // A refreshed screen that reports state/pid/identity becomes the next send's guard.
      screenPayload = { state: 'idle', pid: 5252, identity: 'block-1:5252' }
      await view.rerender(React.createElement(RexTerminalPane, { target: 'target-guard-unknown', active: true, reloadKey: 1 }))
      await typeDraft(view.host, 'guarded now')
      await submitForm(view.host)
      posts = calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/pane-input/'))
      assert.equal(posts.length, 2, 'a second submit request was sent')
      const secondBody = posts[1].body as Record<string, unknown>
      assert.equal(secondBody.expected_state, 'idle')
      assert.equal(secondBody.expected_pid, 5252)
      assert.equal(secondBody.expected_identity, 'block-1:5252')
    } finally {
      await view.close()
    }
  })

  it('restores the draft when the send request fails at the network layer', async () => {
    installFetch()
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (input: any, init?: any) => {
        const url = String(input)
        const method = String(init?.method || 'GET').toUpperCase()
        if (url.startsWith('/api/pane-screen/')) {
          const target = decodeURIComponent(url.split('/').pop() || '')
          return jsonResponse(200, {
            target,
            block_id: 'block-1',
            app: 'rex',
            state: 'idle',
            pid: 4242,
            identity: 'block-1:4242',
            html: '<div>ready</div>',
          })
        }
        if (method === 'POST') throw new Error('network down')
        return jsonResponse(404, {})
      },
    })
    const view = await mountPane('target-network')
    try {
      await typeDraft(view.host, 'survive the network blip')
      await submitForm(view.host)
      assert.equal(
        view.host.querySelector('textarea[data-composer="agy"]')?.value,
        'survive the network blip',
        'network failure restores the draft',
      )
      const error = view.host.querySelector('[data-testid="rex-send-error"]')
      assert.ok(error)
      assert.match(error.textContent ?? '', /draft was kept/i)
    } finally {
      await view.close()
    }
  })
})

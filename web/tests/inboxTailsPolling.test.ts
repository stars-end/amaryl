/**
 * useInboxTails read cost, on the real hook.
 *
 * The inbox re-reads a lead session's tail when the session is new or its
 * output changed, and otherwise once per 30s poll. A board refresh hands back
 * the targets as a fresh array every time; that alone must never re-read a
 * tail, or every board poll would turn into a burst of tail requests.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { loadTsx } from './helpers/loadTsx.ts'

const { useInboxTails } = (await loadTsx('src/hooks/useInboxTails.ts')) as {
  useInboxTails: typeof import('../src/hooks/useInboxTails.ts').useInboxTails
}
type TailReaders = import('../src/hooks/useInboxTails.ts').TailReaders
type ReviewTarget = import('../src/types.ts').ReviewTarget

const { installDomGlobals } = await import('./helpers/installDom.ts')
installDomGlobals()
// The poll wakes only while the tab is in the foreground; linkedom has no visibilityState.
Object.defineProperty(globalThis.document, 'visibilityState', { value: 'visible', configurable: true })

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act, createElement } = React

const target = (name: string, sessionId: string, updated_at = 't1'): ReviewTarget =>
  ({
    target_name: name,
    window_label: name.split(':')[0],
    block_id: name,
    app: 'opencode',
    state: 'idle',
    delivery_mode: 'opencode-http',
    session_id: sessionId,
    updated_at,
  }) as ReviewTarget

/** Readers that count their calls and answer at once, one message per read. */
function countingReaders() {
  const calls: string[] = []
  const readers: TailReaders = {
    agy: async (name) => {
      calls.push(`agy:${name}`)
      return { updated_at: 'now', messages: [{ id: `m${calls.length}`, role: 'assistant', text: 'x' }] }
    },
    opencode: async (sessionId) => {
      calls.push(`oc:${sessionId}`)
      return { updated_at: 'now', messages: [{ id: `m${calls.length}`, role: 'assistant', text: 'x' }] }
    },
  }
  return { calls, readers }
}

/** Capture the hook's own wake handlers (focus / visibility), the way it registers them. */
function captureWake() {
  const handlers: Array<() => void> = []
  for (const obj of [globalThis.window, globalThis.document] as Array<EventTarget>) {
    const orig = obj.addEventListener.bind(obj)
    obj.addEventListener = ((type: string, fn: () => void) => {
      if (type === 'focus' || type === 'visibilitychange') handlers.push(fn)
      return orig(type, fn)
    }) as typeof obj.addEventListener
  }
  return () => handlers.forEach((fn) => fn())
}

const flush = async (root: ReturnType<typeof createRoot>, element: React.ReactElement) => {
  await act(async () => {
    root.render(element)
  })
}

describe('useInboxTails read cost', () => {
  it('a board refresh with unchanged stamps re-reads no tail; a new poll tick re-reads them all', async () => {
    const { calls, readers } = countingReaders()
    const wake = captureWake()
    // The host is bound to the counting readers once; it re-renders with whatever targets it is handed.
    function Host({ targets, enabled }: { targets: ReviewTarget[]; enabled: boolean }) {
      const bundles = useInboxTails(targets, enabled, readers)
      return createElement('ul', null, bundles.map((b) => createElement('li', { key: b.targetName }, b.targetName)))
    }
    const host = (globalThis as { document: Document }).document.createElement('div')
    const root = createRoot(host)
    const listed = () => Array.from(host.querySelectorAll('li')).map((li) => li.textContent)

    try {
      // 1. Mount on the inbox: every tail is read once, and both sessions are listed.
      await flush(root, createElement(Host, { targets: [target('lumen-park:oc', 'ses_lp'), target('orchid-bay:oc', 'ses_ob')], enabled: true }))
      assert.deepEqual(calls.splice(0), ['oc:ses_lp', 'oc:ses_ob'], 'the first read fetches every tail once')
      assert.deepEqual(listed(), ['lumen-park:oc', 'orchid-bay:oc'])

      // 2. A board refresh: the same sessions with the same stamps, as a brand-new array, several times over.
      for (let i = 0; i < 3; i += 1) {
        await flush(
          root,
          createElement(Host, {
            targets: [target('lumen-park:oc', 'ses_lp'), target('orchid-bay:oc', 'ses_ob')],
            enabled: true,
          }),
        )
      }
      assert.deepEqual(calls.splice(0), [], 'a board refresh with unchanged stamps reads no tail')

      // 3. A poll tick: every tail is read again, and a session is on screen meanwhile.
      await act(async () => wake())
      assert.deepEqual(calls.splice(0), ['oc:ses_lp', 'oc:ses_ob'], 'a poll re-reads every tail')
      assert.deepEqual(listed(), ['lumen-park:oc', 'orchid-bay:oc'])

      // 4. After a poll, a board refresh is still quiet: the tick does not stick as a permanent "force".
      await flush(root, createElement(Host, { targets: [target('lumen-park:oc', 'ses_lp'), target('orchid-bay:oc', 'ses_ob')], enabled: true }))
      assert.deepEqual(calls.splice(0), [], 'a board refresh after a poll reads no tail either')

      // 5. Only a session whose output changed is re-read in between polls.
      await flush(
        root,
        createElement(Host, {
          targets: [target('lumen-park:oc', 'ses_lp', 't2'), target('orchid-bay:oc', 'ses_ob')],
          enabled: true,
        }),
      )
      assert.deepEqual(calls.splice(0), ['oc:ses_lp'], 'one changed session, one read')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('a session that leaves the targets takes its bundle off screen without a read', async () => {
    const { calls, readers } = countingReaders()
    captureWake()
    function Host({ targets, enabled }: { targets: ReviewTarget[]; enabled: boolean }) {
      const bundles = useInboxTails(targets, enabled, readers)
      return createElement('ul', null, bundles.map((b) => createElement('li', { key: b.targetName }, b.targetName)))
    }
    const host = (globalThis as { document: Document }).document.createElement('div')
    const root = createRoot(host)
    const listed = () => Array.from(host.querySelectorAll('li')).map((li) => li.textContent)
    try {
      await flush(root, createElement(Host, { targets: [target('lumen-park:oc', 'ses_lp'), target('orchid-bay:oc', 'ses_ob')], enabled: true }))
      calls.splice(0)
      assert.deepEqual(listed(), ['lumen-park:oc', 'orchid-bay:oc'])
      // One session goes away, with no stamp change on the one that stays: nothing to read, one row fewer.
      await flush(root, createElement(Host, { targets: [target('orchid-bay:oc', 'ses_ob')], enabled: true }))
      assert.deepEqual(calls.splice(0), [], 'nothing was read')
      assert.deepEqual(listed(), ['orchid-bay:oc'], 'the gone session took its bundle with it')
      // It comes back with the same stamp. Its bundle is gone, so it is read once more rather than
      // left as a known session with nothing to show until the next poll.
      await flush(
        root,
        createElement(Host, { targets: [target('lumen-park:oc', 'ses_lp'), target('orchid-bay:oc', 'ses_ob')], enabled: true }),
      )
      assert.deepEqual(calls.splice(0), ['oc:ses_lp'], 'only the returning session is read')
      assert.deepEqual(listed(), ['lumen-park:oc', 'orchid-bay:oc'], 'and the order follows the targets')
    } finally {
      await act(async () => root.unmount())
    }
  })
})

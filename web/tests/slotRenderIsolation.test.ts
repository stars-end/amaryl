/**
 * Render-count isolation with session-keyed panes.
 *
 * Panes are keyed by session id, not slot index. A streaming tick in one
 * session re-renders only that pane; siblings are untouched. And because the
 * key is the session, moving a session to another slot (a different position in
 * the tree) keeps the same component instance mounted: its draft and scroll
 * survive without any "restore" step.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { loadTsx } from './helpers/loadTsx.ts'

const mod = (await loadTsx('tests/helpers/slotEntry.ts')) as {
  initialSlotState: typeof import('../src/sessions/slotReducer.ts').initialSlotState
  slots: typeof import('../src/sessions/slotReducer.ts').slots
  createSessionStore: typeof import('../src/sessions/sessionStore.ts').createSessionStore
  makeSlot: typeof import('../src/sessions/paneSlots.ts').makeSlot
  applyLayoutChoice: typeof import('../src/sessions/paneSlots.ts').applyLayoutChoice
  defaultLayout: typeof import('../src/sessions/paneSlots.ts').defaultLayout
}
const { initialSlotState, slots, createSessionStore, makeSlot, defaultLayout } = mod

const { installDomGlobals } = await import('./helpers/installDom.ts')
installDomGlobals()
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act, useSyncExternalStore } = React

/**
 * A stand-in for the real pane tree: the canvas renders one <Pane key={sessionId}>
 * per visible slot, in slot order. Each Pane subscribes to its own session
 * record in the session-keyed store (draft/scroll) and counts its renders.
 */
function build(store: ReturnType<typeof createSessionStore>) {
  const renders: Record<string, number> = {}
  const mounts: Record<string, number> = {}
  // Memoised, as the real panes are (AgySessionPane/OpenCodeSessionPane are memo(...)
  // and the canvas memoises each slot's chrome): a parent re-render is not a pane redraw.
  const Pane = React.memo(function Pane({ sessionId }: { sessionId: string }) {
    const rec = useSyncExternalStore(
      (cb) => store.subscribe(sessionId, cb),
      () => store.get(sessionId),
      () => store.get(sessionId),
    )
    React.useEffect(() => {
      mounts[sessionId] = (mounts[sessionId] ?? 0) + 1
      return () => {
        mounts[sessionId] = (mounts[sessionId] ?? 0) - 1
      }
    }, [sessionId])
    renders[sessionId] = (renders[sessionId] ?? 0) + 1
    return React.createElement('div', { 'data-session': sessionId, 'data-draft': rec.draft, 'data-scroll': rec.scroll.scrollTop })
  })
  function Canvas({ state }: { state: ReturnType<typeof initialSlotState> }) {
    const visible = state.layout.slots
      .map((s, index) => ({ s, index }))
      .filter(({ index }) => index < state.layout.visible)
    return React.createElement(
      'div',
      { children: visible.map(({ s, index }) =>
        s.targetName
          ? React.createElement(Pane, { key: s.targetName, sessionId: s.targetName })
          : React.createElement('div', { key: `empty-${index}` }),
      ) },
    )
  }
  return { Canvas, renders, mounts }
}

const flush = async (root: ReturnType<typeof createRoot>, element: React.ReactElement) => {
  await act(async () => {
    root.render(element)
  })
}

describe('session-keyed panes: render-count isolation', () => {
  it('one slot streaming does not re-render its siblings', async () => {
    const store = createSessionStore()
    const { Canvas, renders } = build(store)
    const state = slots(
      slots(initialSlotState(defaultLayout()), {
        type: 'layout',
        choice: '4x1',
        fill: ['a', 'b', 'c', 'd'].map((sessionId) => ({ sessionId, url: `u:${sessionId}` })),
      }),
      { type: 'focus', slot: 1 },
    )
    const host = (globalThis as { document: Document }).document.createElement('div')
    const root = createRoot(host)
    await flush(root, React.createElement(Canvas, { state }))
    assert.deepEqual(renders, { a: 1, b: 1, c: 1, d: 1 }, 'initial mount renders each pane once')

    // Slot 2 (session "c") streams: a token tick is a draft/scroll patch on its own record.
    await act(async () => {
      store.setScroll('c', { scrollTop: 10 })
    })
    assert.deepEqual(renders, { a: 1, b: 1, c: 2, d: 1 }, 'only the streaming pane re-rendered')
    await act(async () => {
      store.setScroll('c', { scrollTop: 20 })
      store.setDraft('c', 'tick')
    })
    assert.deepEqual(renders, { a: 1, b: 1, c: 3, d: 1 }, 'batched ticks still never touch siblings')
    assert.equal(host.querySelector('[data-session="c"]')?.getAttribute('data-scroll'), '20')
    await act(async () => root.unmount())
  })

  it('a slot move keeps the pane mounted: draft and scroll survive, siblings do not re-render', async () => {
    const store = createSessionStore()
    const { Canvas, renders, mounts } = build(store)
    const four = slots(initialSlotState(defaultLayout()), {
      type: 'layout',
      choice: '4x1',
      fill: ['a', 'b', 'c', 'd'].map((sessionId) => ({ sessionId, url: `u:${sessionId}` })),
    })
    const host = (globalThis as { document: Document }).document.createElement('div')
    const root = createRoot(host)
    await flush(root, React.createElement(Canvas, { state: four }))
    // The user typed in "a" and scrolled it up (not pinned to bottom).
    await act(async () => {
      store.setDraft('a', 'half-written')
      store.setScroll('a', { scrollTop: 640, stickToBottom: false })
    })
    const before = { ...renders }
    const mountsBefore = { ...mounts }
    assert.equal(mountsBefore.a, 1, 'sanity: pane mounted once before the move')

    // Cmd+Shift+4: move session "a" to slot 3. Same key, new position.
    const moved = slots(four, { type: 'place', slot: 3, session: { sessionId: 'a', url: 'u:a' }, now: 1 })
    assert.equal(moved.layout.slots[3].targetName, 'a')
    assert.equal(moved.layout.slots[0].targetName, '', 'no session in two slots')
    await flush(root, React.createElement(Canvas, { state: moved }))

    const paneA = host.querySelector('[data-session="a"]')
    assert.equal(paneA?.getAttribute('data-draft'), 'half-written', 'draft kept across the move')
    assert.equal(paneA?.getAttribute('data-scroll'), '640', 'scroll kept across the move (not forced to the bottom)')
    assert.equal(mounts.a, mountsBefore.a, 'the pane was not remounted by the move')
    // The other panes keep their render counts: moving one slot is not a sibling redraw.
    assert.equal(renders.b, before.b)
    assert.equal(renders.c, before.c)
    assert.equal(renders.d, before.d)
    await act(async () => root.unmount())
  })
})

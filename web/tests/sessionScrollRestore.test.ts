/**
 * A -> B -> A in one slot: the session-keyed scroll store keeps the reading
 * position and the un-pinned flag, so when session A re-mounts it restores
 * instead of snapping to the bottom, and the "jump to latest" pill is back.
 *
 * Mirrors exactly how the real panes seed their refs from the store:
 *   stickBottom      = useRef(sessionStore.scroll(key).stickToBottom)
 *   savedScrollTop   = useRef(sessionStore.scroll(key).scrollTop)
 *   showJumpLatest   = useState(() => !sessionStore.scroll(key).stickToBottom)
 * and then lets the pure scroll-action helpers decide what the first
 * `finishedLoading` transition does.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { loadTsx } from './helpers/loadTsx.ts'

const { createSessionStore } = (await loadTsx('tests/helpers/slotEntry.ts')) as {
  createSessionStore: typeof import('../src/sessions/sessionStore.ts').createSessionStore
}
import {
  resolveSessionScrollAction,
  shouldRestoreOnMount,
  type SessionResetSignals,
} from '../src/hooks/agyScrollState.ts'

/** What a pane's first scroll decision looks like when it mounts for `key`. */
function mountDecision(store: ReturnType<typeof createSessionStore>, key: string, prev: Partial<SessionResetSignals> = {}) {
  const stickBottom = store.scroll(key).stickToBottom
  const savedScrollTop = store.scroll(key).scrollTop
  const showJumpLatest = !stickBottom
  // Mount: fresh component, history just finished loading, pane is on screen.
  const action = resolveSessionScrollAction({
    prevTarget: key,
    nextTarget: key,
    prevReloadKey: 0,
    nextReloadKey: 0,
    prevSessionId: '',
    nextSessionId: key,
    prevLoading: true,
    nextLoading: false,
    prevActive: false,
    nextActive: true,
    wasPinned: stickBottom,
    ...prev,
  })
  const restore = shouldRestoreOnMount({ wasPinned: stickBottom, savedScrollTop, snapToBottom: action.snapToBottom })
  return {
    restore,
    savedScrollTop,
    // Pill survives iff the pane is un-pinned and the snap is suppressed.
    pillVisible: restore && showJumpLatest,
    forceScrolled: action.snapToBottom && !restore,
  }
}

describe('session-keyed scroll survives A -> B -> A in one slot', () => {
  it('restores the manual reading position and the un-pinned flag; never force-scrolls', () => {
    const store = createSessionStore()
    const A = 'a:agy'
    const B = 'b:agy'

    // A is open and pinned; the user scrolls up to read.
    store.setScroll(A, { scrollTop: 400, stickToBottom: false })
    assert.deepEqual(store.scroll(A), { scrollTop: 400, stickToBottom: false })

    // Slot switches A -> B. A unmounts; B is a fresh session, pinned at the top of the feed.
    assert.equal(store.get(B).draft, '')
    assert.deepEqual(store.scroll(B), { scrollTop: 0, stickToBottom: true })
    assert.equal(mountDecision(store, B).forceScrolled, true)

    // Slot switches B -> A. A re-mounts from the store, not from a zeroed ref.
    store.setScroll(B, { scrollTop: 0, stickToBottom: true })
    const again = mountDecision(store, A)
    assert.equal(again.savedScrollTop, 400, 'reading position is restored from the session store')
    assert.equal(again.restore, true, 'the mount-time snap is suppressed in favour of the restore')
    assert.equal(again.forceScrolled, false, 'a scrolled-up pane is never force-scrolled')
    assert.equal(again.pillVisible, true, 'the un-pinned flag keeps the jump-to-latest pill visible')
  })

  it('a pinned session still snaps normally on re-mount', () => {
    const store = createSessionStore()
    store.setScroll('pinned:agy', { scrollTop: 7211, stickToBottom: true })
    const d = mountDecision(store, 'pinned:agy')
    assert.equal(d.restore, false)
    assert.equal(d.forceScrolled, true)
    assert.equal(d.pillVisible, false)
  })

  it('stores are independent per session id (a slot index never leaks state between sessions)', () => {
    const store = createSessionStore()
    store.setScroll('a:agy', { scrollTop: 400, stickToBottom: false })
    assert.notDeepEqual(store.scroll('b:agy'), store.scroll('a:agy'))
    assert.equal(store.scroll('b:agy').stickToBottom, true)
  })
})

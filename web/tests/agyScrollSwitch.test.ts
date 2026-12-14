import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  evaluateScrollPosition,
  isScrollIntentKey,
  resolveSessionScrollAction,
  shouldIgnoreFeedScroll,
} from '../src/hooks/agyScrollState.ts'

describe('Agy feed hidden/zero-box scroll guard and tab-switch actions', () => {
  it('detects inactive or zero-sized boxes in shouldIgnoreFeedScroll', () => {
    assert.equal(
      shouldIgnoreFeedScroll(false, { scrollHeight: 2400, scrollTop: 400, clientHeight: 600 }),
      true,
    )
    assert.equal(
      shouldIgnoreFeedScroll(true, { scrollHeight: 0, scrollTop: 0, clientHeight: 0 }),
      true,
    )
    assert.equal(
      shouldIgnoreFeedScroll(true, { scrollHeight: 2400, scrollTop: 0, clientHeight: 0 }),
      true,
    )
    assert.equal(
      shouldIgnoreFeedScroll(true, { scrollHeight: 0, scrollTop: 0, clientHeight: 600 }),
      true,
    )
    assert.equal(
      shouldIgnoreFeedScroll(true, { scrollHeight: 2400, scrollTop: 400, clientHeight: 600 }),
      false,
    )
  })

  it('never flips pinned or showJumpLatest when hidden or zero-box onScroll fires', () => {
    // User scrolled up (wasPinned=false, showJumpLatest=true) -> tab hidden collapses box to 0/0
    const hiddenWhileUnpinned = evaluateScrollPosition({
      metrics: { scrollHeight: 0, scrollTop: 0, clientHeight: 0 },
      wasPinned: false,
      isProgrammatic: false,
      active: true,
    })
    assert.deepEqual(hiddenWhileUnpinned, {
      pinned: false,
      showJumpLatest: true,
      shouldRollOffBuffer: false,
    })

    // User pinned at bottom (wasPinned=true, showJumpLatest=false) -> inactive scroll with scrollTop=0
    const inactiveWhilePinned = evaluateScrollPosition({
      metrics: { scrollHeight: 2400, scrollTop: 0, clientHeight: 600 },
      wasPinned: true,
      isProgrammatic: false,
      active: false,
    })
    assert.deepEqual(inactiveWhilePinned, {
      pinned: true,
      showJumpLatest: false,
      shouldRollOffBuffer: false,
    })

    // Zero clientHeight while pinned never detaches
    const zeroClientWhilePinned = evaluateScrollPosition({
      metrics: { scrollHeight: 2400, scrollTop: 0, clientHeight: 0 },
      wasPinned: true,
      isProgrammatic: false,
      active: true,
    })
    assert.deepEqual(zeroClientWhilePinned, {
      pinned: true,
      showJumpLatest: false,
      shouldRollOffBuffer: false,
    })
  })

  it('resolves tab-switch snapToBottom only when wasPinned is true and preserves reading position when false', () => {
    const base = {
      prevTarget: 'session-a:agy',
      nextTarget: 'session-a:agy',
      prevReloadKey: 0,
      nextReloadKey: 0,
      prevSessionId: 'sid-a',
      nextSessionId: 'sid-a',
      prevLoading: false,
      nextLoading: false,
    }

    assert.deepEqual(
      resolveSessionScrollAction({
        ...base,
        prevActive: false,
        nextActive: true,
        wasPinned: true,
      }),
      { resetPinned: true, snapToBottom: true, resetVisibleCount: false },
    )

    assert.deepEqual(
      resolveSessionScrollAction({
        ...base,
        prevActive: false,
        nextActive: true,
        wasPinned: false,
      }),
      { resetPinned: false, snapToBottom: false, resetVisibleCount: false },
    )
  })

  it('recognizes explicit keyboard scroll-intent keys only', () => {
    for (const key of ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar']) {
      assert.equal(isScrollIntentKey(key), true, `expected ${key} to be scroll intent`)
    }
    for (const key of ['Enter', 'Escape', 'Tab', 'c', 'a']) {
      assert.equal(isScrollIntentKey(key), false, `expected ${key} not to be scroll intent`)
    }
  })
})

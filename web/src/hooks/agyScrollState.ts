/**
 * Pure state helpers for Agy session feed auto-scroll, "Jump to latest" pill
 * visibility, and tail-window buffer roll-off (bd-5khg4.14).
 */

export const DEFAULT_VISIBLE_MESSAGES = 30
export const LOAD_MORE_STEP = 30
export const STICK_BOTTOM_THRESHOLD_PX = 64
export const TAIL_UNVIRTUALIZED_TURNS = 5

export interface ScrollMetrics {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

export interface StickBottomScrollInput {
  metrics: ScrollMetrics
  wasPinned: boolean
  isProgrammatic: boolean
  active?: boolean
  thresholdPx?: number
}

export interface StickBottomScrollResult {
  pinned: boolean
  showJumpLatest: boolean
  shouldRollOffBuffer: boolean
}

const SCROLL_INTENT_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
])

/** True when a keydown inside `.agy-feed` represents explicit user scroll intent. */
export function isScrollIntentKey(key: string): boolean {
  return SCROLL_INTENT_KEYS.has(key)
}

/**
 * Ignore scroll events while the pane is inactive (`display: none`) or has a zero-sized box
 * so Blink's hidden-box `scrollTop=0, scrollHeight=0` never flips pinned/jump-latest state.
 */
export function shouldIgnoreFeedScroll(active: boolean, metrics: ScrollMetrics): boolean {
  return !active || metrics.clientHeight <= 0 || metrics.scrollHeight <= 0
}

/** Compute distance from bottom in pixels (clamped at 0). */
export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight)
}

/**
 * Determine next stick-to-bottom state when `.agy-feed` fires `onScroll`.
 * Programmatic scroll updates (or layout growth while programmatic lock is active)
 * never falsely detach `stickBottom`.
 */
export function evaluateScrollPosition(input: StickBottomScrollInput): StickBottomScrollResult {
  if (shouldIgnoreFeedScroll(input.active ?? true, input.metrics)) {
    return {
      pinned: input.wasPinned,
      showJumpLatest: !input.wasPinned,
      shouldRollOffBuffer: false,
    }
  }

  const threshold = input.thresholdPx ?? STICK_BOTTOM_THRESHOLD_PX
  const dist = distanceFromBottom(input.metrics)
  const atBottom = dist < threshold

  // Programmatic scroll updates (snaps, restores, layout growth under the lock) never change
  // the pinned state: they neither detach a pinned feed nor re-pin a feed the user scrolled up
  // in (a restore clamped to 0 by an unmeasured virtualizer would otherwise read as "at bottom").
  if (input.isProgrammatic) {
    return {
      pinned: input.wasPinned,
      showJumpLatest: !input.wasPinned,
      shouldRollOffBuffer: false,
    }
  }

  if (atBottom) {
    return {
      pinned: true,
      showJumpLatest: false,
      shouldRollOffBuffer: true,
    }
  }

  return {
    pinned: false,
    showJumpLatest: true,
    shouldRollOffBuffer: false,
  }
}

export interface SessionResetSignals {
  prevTarget: string
  nextTarget: string
  prevReloadKey: number
  nextReloadKey: number
  prevSessionId: string
  nextSessionId: string
  prevLoading: boolean
  nextLoading: boolean
  prevActive: boolean
  nextActive: boolean
  wasPinned: boolean
}

export interface SessionResetAction {
  resetPinned: boolean
  snapToBottom: boolean
  resetVisibleCount: boolean
}

/**
 * Decide whether target/reload/session/loading/active transitions should
 * re-pin to bottom, snap immediately, and/or reset `visibleCount` to tail window.
 */
export function resolveSessionScrollAction(s: SessionResetSignals): SessionResetAction {
  const targetChanged = s.prevTarget !== s.nextTarget
  const reloadChanged = s.prevReloadKey !== s.nextReloadKey
  const sessionChanged = Boolean(s.nextSessionId) && s.prevSessionId !== s.nextSessionId
  const finishedLoading = s.prevLoading && !s.nextLoading
  const becameActive = !s.prevActive && s.nextActive

  if (targetChanged || reloadChanged || sessionChanged) {
    return {
      resetPinned: true,
      snapToBottom: true,
      resetVisibleCount: true,
    }
  }

  if (finishedLoading) {
    return {
      resetPinned: true,
      snapToBottom: true,
      resetVisibleCount: false,
    }
  }

  if (becameActive && s.wasPinned) {
    return {
      resetPinned: true,
      snapToBottom: true,
      resetVisibleCount: false,
    }
  }

  return {
    resetPinned: false,
    snapToBottom: false,
    resetVisibleCount: false,
  }
}

/**
 * A pane that mounts with a stored, un-pinned scroll position for its session
 * (because it was moved or swapped to another slot) must restore that position
 * instead of snapping to the bottom on its first `finishedLoading`. Pure so the
 * "a slot move never force-scrolls a scrolled-up pane" rule is unit-testable.
 */
export function shouldRestoreOnMount(input: { wasPinned: boolean; savedScrollTop: number; snapToBottom: boolean }): boolean {
  return input.snapToBottom && !input.wasPinned && input.savedScrollTop > 0
}

/**
 * Compute the next `visibleCount` for DOM tail window roll-off.
 * - Expanding earlier messages raises `visibleCount`.
 * - Returning to bottom, clicking "Jump to latest", or receiving new messages
 *   while pinned rolls `visibleCount` back down to `DEFAULT_VISIBLE_MESSAGES` (30).
 */
export function computeRolledVisibleCount(
  currentVisible: number,
  action: 'expand_step' | 'expand_all' | 'return_to_bottom' | 'new_message_while_pinned' | 'reset',
  totalMessages: number,
  baseWindow: number = DEFAULT_VISIBLE_MESSAGES,
): number {
  switch (action) {
    case 'expand_step':
      return Math.min(Math.max(currentVisible, baseWindow) + LOAD_MORE_STEP, Math.max(totalMessages, baseWindow))
    case 'expand_all':
      return Math.max(totalMessages, baseWindow)
    case 'return_to_bottom':
    case 'new_message_while_pinned':
    case 'reset':
      return baseWindow
  }
}

/** Max frames (and ms) a restore keeps retrying while the virtualizer measures rows. */
export const RESTORE_MAX_FRAMES = 90
export const RESTORE_MAX_MS = 2000

/**
 * A restored `scrollTop` is clamped to 0 by the browser while the virtualizer has not yet
 * measured its rows (scrollHeight ~ clientHeight). True when the restore did not take and
 * should be retried on a later frame.
 */
export function restoreNeedsRetry(el: ScrollMetrics | null, savedTop: number): boolean {
  if (!el || savedTop <= 0) return false
  const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
  if (maxScrollTop < savedTop) return true
  return Math.abs(el.scrollTop - savedTop) > 1
}

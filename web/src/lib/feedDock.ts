// Shared width breakpoints and the persisted Feed pin choice.
//
// The pixel values below are the single source for JS (media queries). The
// Tailwind theme in styles.css mirrors them as `min-wide:` / `min-ultra:`
// variants; tests/feedDock.test.ts keeps both in sync.
export const WIDE_PX = 1800
export const ULTRA_PX = 2200
export const WIDE_QUERY = `(min-width: ${WIDE_PX}px)`
export const ULTRA_QUERY = `(min-width: ${ULTRA_PX}px)`

// Below WIDE_PX nothing changes: the Feed stays the overlay sheet + fixed pinned rail.
// At WIDE_PX and above a pinned Feed docks into the App shell as a column.
// At ULTRA_PX and above the Feed is docked open by default until the user
// explicitly unpins or closes it; that stored choice wins across reloads.
export const FEED_PINNED_KEY = 'amaryl.feed.pinned.v1'
export const FEED_CLOSED_KEY = 'amaryl.feed.closed.v1'

type ReadableStorage = { getItem(key: string): string | null }
type WritableStorage = { setItem(key: string, value: string): void; removeItem?(key: string): void }

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export type FeedPrefs = {
  /** Explicit pin choice, or null when the user never touched the pin. */
  pinned: boolean | null
  /** True once the user explicitly closed the docked Feed. */
  closed: boolean
}

export function loadFeedPrefs(storage: ReadableStorage | null = defaultStorage()): FeedPrefs {
  try {
    const raw = storage?.getItem(FEED_PINNED_KEY)
    return {
      pinned: raw === '1' ? true : raw === '0' ? false : null,
      closed: storage?.getItem(FEED_CLOSED_KEY) === '1',
    }
  } catch {
    return { pinned: null, closed: false }
  }
}

export function saveFeedPinned(pinned: boolean, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(FEED_PINNED_KEY, pinned ? '1' : '0')
  } catch {
    /* ignore */
  }
}

export function saveFeedClosed(closed: boolean, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(FEED_CLOSED_KEY, closed ? '1' : '0')
  } catch {
    /* ignore */
  }
}

/** True when the pinned Feed renders as a docked shell column instead of a fixed overlay. */
export function isFeedDocked(pinned: boolean, isWide: boolean): boolean {
  return pinned && isWide
}

/** Initial Feed state for a fresh page load at the given width tier. */
export function initialFeedState(prefs: FeedPrefs, isUltra: boolean): { pinned: boolean; open: boolean } {
  if (!isUltra) return { pinned: prefs.pinned === true, open: false }
  const pinned = prefs.pinned ?? true
  return { pinned, open: pinned && !prefs.closed }
}

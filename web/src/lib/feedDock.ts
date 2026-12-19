// Shared width breakpoints and the persisted Feed pin choice.
//
// The pixel values below are the single source for JS (media queries). The
// Tailwind theme in styles.css mirrors them as `min-wide:` / `min-ultra:`
// variants; tests/feedDock.test.ts keeps both in sync.
export const WIDE_PX = 1800
export const ULTRA_PX = 2200
export const WIDE_QUERY = `(min-width: ${WIDE_PX}px)`
export const ULTRA_QUERY = `(min-width: ${ULTRA_PX}px)`

// Below this width the tabbed Inbox | Feed rail is a dismissible overlay instead of
// a docked column beside the shell. At and above it the rail docks as a column
// whenever open (closed by default below ultra; open by default at ultra).
export const RAIL_DOCK_MIN_PX = 1600
export const RAIL_OVERLAY_QUERY = `(max-width: ${RAIL_DOCK_MIN_PX - 1}px)`

// Below WIDE_PX nothing changes: the Feed stays the overlay sheet + fixed pinned rail.
// At WIDE_PX and above a pinned Feed docks into the App shell as a column.
// At ULTRA_PX and above the Feed is docked open by default until the user
// explicitly unpins or closes it; that stored choice wins across reloads.
export const FEED_PINNED_KEY = 'amaryl.feed.pinned.v1'
export const FEED_CLOSED_KEY = 'amaryl.feed.closed.v1'
/** Whether a press outside the under-1600 overlay closes the rail (on by default). */
export const FEED_AUTO_HIDE_KEY = 'amaryl.feed.autoHide.v1'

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

/** The overlay auto-hide choice, on until the user turns it off; unreadable storage reads as on. */
export function loadFeedAutoHide(storage: ReadableStorage | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(FEED_AUTO_HIDE_KEY) !== '0'
  } catch {
    return true
  }
}

export function saveFeedAutoHide(autoHide: boolean, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(FEED_AUTO_HIDE_KEY, autoHide ? '1' : '0')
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


// ---- Ultrawide decision inbox rail (bd-hdmub.2) ----
// One right rail beside Sessions at ULTRA_PX, tabbed Inbox | Feed. Its tab,
// width and vertical split share this key; sessions keep amaryl.cockpit.slots.v3.
export const INBOX_RAIL_KEY = 'amaryl.inbox.rail.v1'
export const INBOX_RAIL_DEFAULT_WIDTH = 460
export const INBOX_RAIL_MIN_WIDTH = 440
export const INBOX_RAIL_MAX_WIDTH = 480
export const INBOX_RAIL_DEFAULT_SPLIT = 50

export type RailTab = 'inbox' | 'feed'

export interface RailPrefs {
  /** Remembered tab, or null when the user never chose one. */
  tab: RailTab | null
  /** Rail width in px, clamped to 440–480. */
  width: number
  /** Top-list percentage of the vertical Inbox split, clamped to 20–80. */
  split: number
}

export function clampRailWidth(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return INBOX_RAIL_DEFAULT_WIDTH
  return Math.min(INBOX_RAIL_MAX_WIDTH, Math.max(INBOX_RAIL_MIN_WIDTH, Math.round(n)))
}

export function clampRailSplit(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return INBOX_RAIL_DEFAULT_SPLIT
  return Math.min(80, Math.max(20, Math.round(n)))
}

export function loadRailPrefs(storage: ReadableStorage | null = defaultStorage()): RailPrefs {
  try {
    const raw = storage?.getItem(INBOX_RAIL_KEY)
    if (!raw) return { tab: null, width: INBOX_RAIL_DEFAULT_WIDTH, split: INBOX_RAIL_DEFAULT_SPLIT }
    let parsed: unknown = raw
    try {
      parsed = JSON.parse(raw)
    } catch {
      if (raw === 'inbox' || raw === 'feed') parsed = { tab: raw }
    }
    if (typeof parsed === 'string') return { tab: parsed === 'inbox' || parsed === 'feed' ? parsed : null, width: INBOX_RAIL_DEFAULT_WIDTH, split: INBOX_RAIL_DEFAULT_SPLIT }
    if (typeof parsed === 'number') return { tab: null, width: clampRailWidth(parsed), split: INBOX_RAIL_DEFAULT_SPLIT }
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    return {
      tab: obj.tab === 'inbox' || obj.tab === 'feed' ? obj.tab : null,
      width: clampRailWidth(obj.width ?? INBOX_RAIL_DEFAULT_WIDTH),
      split: clampRailSplit(obj.split ?? INBOX_RAIL_DEFAULT_SPLIT),
    }
  } catch {
    return { tab: null, width: INBOX_RAIL_DEFAULT_WIDTH, split: INBOX_RAIL_DEFAULT_SPLIT }
  }
}

export function saveRailPrefs(prefs: RailPrefs, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(
      INBOX_RAIL_KEY,
      JSON.stringify({
        tab: prefs.tab,
        width: clampRailWidth(prefs.width),
        split: clampRailSplit(prefs.split),
      }),
    )
  } catch {
    /* ignore */
  }
}

/** Inbox is the default tab when open asks exist; otherwise Feed. */
export function defaultRailTab(needsCount: number): RailTab {
  return needsCount > 0 ? 'inbox' : 'feed'
}

/** A remembered tab choice wins; otherwise fall back to the default for this poll. */
export function resolveRailTab(prefs: RailPrefs, needsCount: number): RailTab {
  return prefs.tab ?? defaultRailTab(needsCount)
}

/** True when the ultrawide right rail is the docked home instead of the old Feed dock. */
export function isInboxRailDocked(isUltra: boolean, railOpen: boolean): boolean {
  return isUltra && railOpen
}

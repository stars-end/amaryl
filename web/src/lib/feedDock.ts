// Shared width breakpoints and the persisted Feed pin choice.
//
// The pixel values below are the single source for JS (media queries). The
// Tailwind theme in styles.css mirrors them as `min-wide:` / `min-ultra:`
// variants; tests/feedDock.test.ts keeps both in sync.
export const WIDE_PX = 1800
export const ULTRA_PX = 2200
export const WIDE_QUERY = `(min-width: ${WIDE_PX}px)`
export const ULTRA_QUERY = `(min-width: ${ULTRA_PX}px)`

// Below this width the right rail (Inbox | Feed, with an Artifacts link) is a dismissible overlay
// instead of a docked column beside the shell. At and above it the rail docks as a column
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


// ---- Right rail width ----
// One right rail beside Sessions; its width lives under this key, separate
// from the sessions' amaryl.cockpit.slots.v3. Older stored values that carried
// a tab or split are tolerated on read and rewritten width-only on save.
export const INBOX_RAIL_KEY = 'amaryl.inbox.rail.v1'
export const INBOX_RAIL_DEFAULT_WIDTH = 460
export const INBOX_RAIL_MIN_WIDTH = 440
export const INBOX_RAIL_MAX_WIDTH = 480

// The rail header's expand toggle widens the docked rail to this for the session
// only: it is never stored (a reload starts docked), so the stored `width` above
// always stays the founder's docked width and Esc restores it.
//
// The toggle is offered in the ultrawide tier alone (RAIL_EXPAND_QUERY): at its first
// pixel the main view still keeps 2200 - 220 (sidebar) - 720 = 1260px beside the rail,
// above the conversation pane's 780px floor, where the laptop tier's docked rail would
// not have that room and so keeps its docked width.
export const INBOX_RAIL_EXPANDED_WIDTH = 720
export const RAIL_EXPAND_QUERY = ULTRA_QUERY

export interface RailPrefs {
  /** Rail width in px, clamped to 440–480. */
  width: number
}

export function clampRailWidth(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return INBOX_RAIL_DEFAULT_WIDTH
  return Math.min(INBOX_RAIL_MAX_WIDTH, Math.max(INBOX_RAIL_MIN_WIDTH, Math.round(n)))
}

/**
 * The width the rail renders at: the expanded width while expanded, else the
 * docked preference.
 */
export function railRenderWidth(prefs: RailPrefs, expanded: boolean): number {
  return expanded ? INBOX_RAIL_EXPANDED_WIDTH : clampRailWidth(prefs.width)
}

export function loadRailPrefs(storage: ReadableStorage | null = defaultStorage()): RailPrefs {
  try {
    const raw = storage?.getItem(INBOX_RAIL_KEY)
    if (!raw) return { width: INBOX_RAIL_DEFAULT_WIDTH }
    let parsed: unknown = raw
    try {
      parsed = JSON.parse(raw)
    } catch {
      if (raw === 'inbox' || raw === 'feed') parsed = {}
    }
    if (typeof parsed === 'number') return { width: clampRailWidth(parsed) }
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    return { width: clampRailWidth(obj.width ?? INBOX_RAIL_DEFAULT_WIDTH) }
  } catch {
    return { width: INBOX_RAIL_DEFAULT_WIDTH }
  }
}

export function saveRailPrefs(prefs: RailPrefs, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(INBOX_RAIL_KEY, JSON.stringify({ width: clampRailWidth(prefs.width) }))
  } catch {
    /* ignore */
  }
}

// ---- Right rail tab ----
// The rail's header is the Inbox | Feed tab strip, with an Artifacts link beside it.
// The chosen pane lives under its own key so the width pref above stays width-only. Only a
// pane can be the tab: Artifacts is a route (#/artifacts), so it is never stored here and
// never a value of this type, and the rail keeps showing its pane on that route.
export const RAIL_TAB_KEY = 'amaryl.inbox.rail.tab.v1'
export type RailTab = 'inbox' | 'feed'
const RAIL_TABS: readonly RailTab[] = ['inbox', 'feed']

export function normalizeRailTab(raw: unknown): RailTab {
  return RAIL_TABS.includes(raw as RailTab) ? (raw as RailTab) : 'inbox'
}

/**
 * The remembered pane, or Inbox. Unreadable storage reads as Inbox, and so does anything
 * that is not a pane: `artifacts` was briefly stored by an earlier build, and a link to a
 * route has no business choosing which pane the rail opens on.
 */
export function loadRailTab(storage: ReadableStorage | null = defaultStorage()): RailTab {
  try {
    return normalizeRailTab(storage?.getItem(RAIL_TAB_KEY))
  } catch {
    return 'inbox'
  }
}

export function saveRailTab(tab: RailTab, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(RAIL_TAB_KEY, tab)
  } catch {
    /* ignore */
  }
}

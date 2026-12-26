// Shared width breakpoints, the persisted Feed pin choice, the right rail's
// width/tabs, and the manual Artifact pane's side-by-side widths.
//
// The pixel values below are the single source for JS (media queries). The
// Tailwind theme in styles.css mirrors them as `min-wide:` / `min-ultra:`
// variants; tests/feedDock.test.ts keeps both in sync.
import { pickDraftTarget } from './artifactCarousel.ts'
import type { ArtifactManifest } from './artifactsGallery.ts'

export const WIDE_PX = 1800
export const ULTRA_PX = 2200
export const WIDE_QUERY = `(min-width: ${WIDE_PX}px)`
export const ULTRA_QUERY = `(min-width: ${ULTRA_PX}px)`

// Below this width the right rail (Inbox | Stage | Feed, with an Artifacts link) is a dismissible overlay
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
      if (raw === 'inbox' || raw === 'stage' || raw === 'feed') parsed = {}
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
// The rail's header is the Inbox | Stage | Feed tab strip, with an Artifacts link beside it.
// The chosen pane lives under its own key so the width pref above stays width-only. Only a
// pane can be the tab: Artifacts is a route (#/artifacts), so it is never stored here and
// never a value of this type, and the rail keeps showing its pane on that route.
export const RAIL_TAB_KEY = 'amaryl.inbox.rail.tab.v1'
export type RailTab = 'inbox' | 'stage' | 'feed'
const RAIL_TABS: readonly RailTab[] = ['inbox', 'stage', 'feed']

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

// ---- Published artifacts reviewed from the Inbox ----
// A published artifact (GET /api/artifacts, status "ready") waits in the Inbox's
// Discussions & Artifacts section until the founder has looked at it. Done, or
// a draft queued from it, marks it reviewed. The mark is the client's alone: it
// lives here, never on the server, and only hides the Inbox row. The artifact
// itself stays in the Artifacts tab (#/artifacts) for good; nothing is deleted.
export const ARTIFACT_REVIEWED_KEY = 'amaryl.inbox.artifacts.reviewed.v1'

/** The store's opaque artifact id: exactly 64 lowercase hex characters (lib/artifactsGallery.ts). */
const ARTIFACT_ID_RE = /^[0-9a-f]{64}$/

/** The reviewed set from storage: only well-shaped ids survive, and nothing here ever throws. */
export function loadReviewedArtifacts(storage: ReadableStorage | null = defaultStorage()): ReadonlySet<string> {
  try {
    const raw = storage?.getItem(ARTIFACT_REVIEWED_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((id): id is string => typeof id === 'string' && ARTIFACT_ID_RE.test(id)))
  } catch {
    return new Set()
  }
}

/** Persist the reviewed set. A storage that refuses (private mode, quota) is ignored: the Inbox still works for this session. */
export function saveReviewedArtifacts(reviewed: ReadonlySet<string>, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(ARTIFACT_REVIEWED_KEY, JSON.stringify([...reviewed]))
  } catch {
    /* ignore */
  }
}

// ---- Side-by-side Artifact pane width ----
// Opening a published artifact shows it beside the session that owns it, so a
// draft queued from it lands in a composer the founder can see. The pane is one
// column of the workspace at these tiers:
//   phone   (< 768px)       the whole screen, a sheet with a Back bar
//   laptop  (768–2199px)    about 55%, with a Full option
//   ultra   (>= ULTRA_PX)   about 45%, with a 1/3 · 1/2 · Full toggle
// The phone tier's edge is the shell's own (sessions/layoutProfiles.ts
// PHONE_SHELL_MAX_PX): below it the session canvas is already one full-screen pane.
export const PHONE_PANE_MAX_PX = 767

/** The compact width choices the pane offers, narrowest first. */
export const ARTIFACT_PANE_CHOICES = ['third', 'half', 'full'] as const
export type ArtifactPaneChoice = (typeof ARTIFACT_PANE_CHOICES)[number]

/** The default choice at each tier: what the pane opens at before the founder widens it. */
export const ARTIFACT_PANE_DEFAULT_CHOICE: ArtifactPaneChoice = 'half'

/** Share of the workspace each non-full choice takes. */
const ARTIFACT_PANE_SHARE: Record<Exclude<ArtifactPaneChoice, 'full'>, { phone: number; laptop: number; ultra: number }> = {
  third: { phone: 1, laptop: 1 / 3, ultra: 1 / 3 },
  half: { phone: 1, laptop: 0.55, ultra: 0.45 },
}

export type ArtifactPaneTier = 'phone' | 'laptop' | 'ultra'

/** The width tier of a viewport: phone below 768, ultra at and above ULTRA_PX, laptop between. */
export function artifactPaneTier(viewportWidth: number): ArtifactPaneTier {
  if (viewportWidth <= PHONE_PANE_MAX_PX) return 'phone'
  if (viewportWidth >= ULTRA_PX) return 'ultra'
  return 'laptop'
}

/**
 * The pane's width in px for a viewport and a width choice. Full is the whole
 * workspace; on a phone every choice is the whole screen. Whole pixels, and
 * never less than 1.
 */
export function artifactPaneWidth(viewportWidth: number, choice: ArtifactPaneChoice): number {
  const tier = artifactPaneTier(viewportWidth)
  if (choice === 'full' || tier === 'phone') return Math.max(1, Math.round(viewportWidth))
  return Math.max(1, Math.round(viewportWidth * ARTIFACT_PANE_SHARE[choice][tier]))
}


/**
 * Whether the full-screen phone Artifact sheet closes because the route changed
 * after it opened. `openRoute` is where opening the pane landed (the owning
 * session when one exists, else the route the founder was reading); it closes
 * only when a later navigation moves to a different route name. An artifact
 * with no live owning session opens without navigating, so it stays open.
 */
export function phoneSheetClosesOnRouteChange(
  openRoute: string,
  previousRoute: string,
  currentRoute: string,
): boolean {
  return currentRoute !== previousRoute && currentRoute !== openRoute
}


/** The session fields a manifest's owner is matched by (lib/artifactCarousel.ts reads the same ones). */
export type PickTargetLike = { target_name: string; app?: string; delivery_mode?: string }

export interface ArtifactFollowSource {
  /** The published artifacts, newest first, as the listing returns them. */
  artifacts: readonly ArtifactManifest[]
  /** Live sessions, by target name. */
  targets: readonly PickTargetLike[] | null | undefined
}

/**
 * The published artifact the pane follows a session with: the newest one the
 * session owns (`pickDraftTarget` names its owner the same way a draft would),
 * or null when the session owns none. Newest first by `createdAt`, ties by id.
 */
export function latestOwnedArtifact(
  targetName: string,
  { artifacts, targets }: ArtifactFollowSource,
): ArtifactManifest | null {
  let newest: ArtifactManifest | null = null
  for (const manifest of artifacts) {
    if (!manifest || manifest.status !== 'ready') continue
    if (pickDraftTarget(manifest, targets) !== targetName) continue
    if (!newest || (manifest.createdAt || '') > (newest.createdAt || '')) newest = manifest
  }
  return newest
}

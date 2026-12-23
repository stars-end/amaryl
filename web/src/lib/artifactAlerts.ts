/**
 * Unread published artifacts and their live arrival alerts.
 *
 * Two client-side marks, both persisted and both keyed by the store's opaque
 * artifact id:
 *   reviewed (lib/feedDock.ts)  Done, or a draft queued from the artifact. It
 *                               hides the Inbox row and is the stronger mark.
 *   seen     (here)             The founder opened it. It clears the Artifacts
 *                               badge; the Inbox row stays, as Done was not chosen.
 *
 * An artifact is UNREAD while it is `ready`, not reviewed and not seen.
 *
 * Arrival is an edge, never a level. The first listing a device reads is a
 * baseline (`known`): every id on it is remembered, so the history raises no
 * toast and no badge on a fresh device. Only an id that joins the listing on a
 * later read has arrived, so a page load or an unchanged poll never alerts. An
 * arrival is known but not seen: it stays unread until it is opened.
 *
 * Pure and storage-injected: the tests run headless (tests/artifactAlerts.test.ts).
 */
import { parseArtifactManifest, type ArtifactManifest } from './artifactsGallery.ts'

// ---- Seen (opened) artifacts ----
// Under its own key, apart from the reviewed set: opening an artifact is not
// Done, so the two marks never stand in for each other.
export const ARTIFACT_SEEN_KEY = 'amaryl.inbox.artifacts.seen.v1'
// The baseline: every artifact id this device has ever listed. It is what makes
// an arrival an edge. It lives apart from the seen set (an arrival is known
// before it is read) and is written only when a new id joins the listing.
export const ARTIFACT_KNOWN_KEY = 'amaryl.inbox.artifacts.known.v1'

/** The store's opaque artifact id: exactly 64 lowercase hex characters (lib/artifactsGallery.ts). */
const ARTIFACT_ID_RE = /^[0-9a-f]{64}$/

type ReadableStorage = { getItem(key: string): string | null }
type WritableStorage = { setItem(key: string, value: string): void }

/** A stored id list as a set: only well-shaped ids survive, and nothing here ever throws. */
function readIds(storage: ReadableStorage | null, key: string): ReadonlySet<string> {
  try {
    const raw = storage?.getItem(key)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((id): id is string => typeof id === 'string' && ARTIFACT_ID_RE.test(id)))
  } catch {
    return new Set()
  }
}

function writeIds(ids: ReadonlySet<string>, storage: WritableStorage | null, key: string): void {
  try {
    storage?.setItem(key, JSON.stringify([...ids]))
  } catch {
    /* ignore */
  }
}

/**
 * The seen set from storage, or an empty set when nothing is stored yet. An
 * empty set with nothing stored is what tells the caller this is a fresh
 * device: its first listing is the baseline (`diffArrivedArtifacts`).
 */
export function loadSeenArtifacts(storage: ReadableStorage | null): ReadonlySet<string> {
  return readIds(storage, ARTIFACT_SEEN_KEY)
}

/** Persist the seen set. A storage that refuses (private mode, quota) is ignored: the badge still works for this session. */
export function saveSeenArtifacts(seen: ReadonlySet<string>, storage: WritableStorage | null): void {
  writeIds(seen, storage, ARTIFACT_SEEN_KEY)
}

/**
 * The baseline this device has already listed, or null on a fresh device (no
 * key stored yet). Null is what makes the next read the baseline: it arrives
 * nothing. A stored empty list is a device whose listing was empty, and is not
 * null, so the first artifact it then lists really did arrive.
 */
export function loadKnownArtifacts(storage: ReadableStorage | null): ReadonlySet<string> | null {
  try {
    return storage?.getItem(ARTIFACT_KNOWN_KEY) == null ? null : readIds(storage, ARTIFACT_KNOWN_KEY)
  } catch {
    return null
  }
}

/** Persist the baseline. Written only when an id joins the listing, so a poll that changes nothing writes nothing. */
export function saveKnownArtifacts(known: ReadonlySet<string>, storage: WritableStorage | null): void {
  writeIds(known, storage, ARTIFACT_KNOWN_KEY)
}

/** The seen set plus one id. The same set when the id is already in it, so nothing re-renders for it. */
export function markArtifactSeen(seen: ReadonlySet<string>, artifactId: string): ReadonlySet<string> {
  if (seen.has(artifactId)) return seen
  return new Set([...seen, artifactId])
}

// ---- Unread ----

/** The server's own status word, case-insensitive: anything else is not waiting on the founder. */
function isReady(manifest: Pick<ArtifactManifest, 'status'>): boolean {
  return manifest.status.trim().toLowerCase() === 'ready'
}

/**
 * The ready artifacts of a listing that are neither reviewed nor seen, in
 * listing order, each id once. The listing is agent-produced and untrusted, so
 * it is read through the gallery's own `parseArtifactManifest`: an entry that
 * is not shaped like a manifest is never counted.
 */
export function unreadArtifactIds(
  listing: readonly unknown[] | null | undefined,
  marks: { reviewed: ReadonlySet<string>; seen: ReadonlySet<string> },
): string[] {
  const unread: string[] = []
  const counted = new Set<string>()
  for (const entry of Array.isArray(listing) ? listing : []) {
    const manifest = parseArtifactManifest(entry)
    if (!manifest || !isReady(manifest) || counted.has(manifest.id)) continue
    if (marks.reviewed.has(manifest.id) || marks.seen.has(manifest.id)) continue
    counted.add(manifest.id)
    unread.push(manifest.id)
  }
  return unread
}

// ---- Arrival diff ----

/** One artifact that joined the listing since the last read. */
export interface ArrivedArtifact {
  id: string
  title: string
}

export interface ArrivalDiff {
  /** The live arrivals: published while this session was open. These are announced. */
  arrived: ArrivedArtifact[]
  /**
   * New to this device, but found on the session's FIRST read, so published while the app
   * was closed. Counted by the badge, never announced: the founder just opened the app, and
   * a toast or chime for these would be an alert on page load.
   */
  unannounced: ArrivedArtifact[]
  /** The baseline to carry forward. Only ever grows. */
  known: ReadonlySet<string>
  /** True when this read was the device's baseline (its first read ever). */
  baseline: boolean
  /** The history a baseline read seeds as read, so a fresh device starts with no badge. */
  seedSeen: ReadonlySet<string>
}

/**
 * The artifacts that joined the listing since the last read, and the baseline to
 * carry forward. `previousKnown` is what the last call returned; `null` means
 * this is the first read EVER, which IS the baseline and arrives nothing.
 *
 * The baseline is the set of ids this device has ever listed. It answers one
 * question alone: has this id arrived before? A first read arrives nothing, and
 * every id on it is `seedSeen`: a fresh device's history is READ, so it raises
 * neither a toast nor a badge. (A badge of every old artifact on a new device
 * would be the same false alert as a toast for each.)
 *
 * On a later read an arrival joins the baseline, which is what announces it
 * once, but never the seen set: an arrival stays unread until the founder opens
 * it (`markArtifactSeen`). Announcing it is not reading it.
 *
 * `sessionStart` is the caller's statement that this is the first read of the
 * current session (a page load, or a reload). The ids new to the device on that
 * read were published while the app was closed: they go to `unannounced`, so
 * the badge counts them and nothing alerts on page load. They still join the
 * baseline, so a later poll does not announce them either.
 *
 * The baseline only grows, so an artifact that leaves the listing and returns
 * is not announced twice. Only a ready manifest arrives: a draft that shows up
 * is a work in progress, and publishing it later is the arrival.
 */
export function diffArrivedArtifacts(
  previousKnown: ReadonlySet<string> | null,
  listing: readonly unknown[] | null | undefined,
  opts: { sessionStart?: boolean } = {},
): ArrivalDiff {
  const ready: ArtifactManifest[] = []
  const listed = new Set<string>()
  for (const entry of Array.isArray(listing) ? listing : []) {
    const manifest = parseArtifactManifest(entry)
    if (!manifest || !isReady(manifest) || listed.has(manifest.id)) continue
    listed.add(manifest.id)
    ready.push(manifest)
  }
  // The baseline, and every later read, remembers every id it lists.
  const known = previousKnown ? new Set([...previousKnown, ...listed]) : listed
  if (!previousKnown) return { arrived: [], unannounced: [], known, baseline: true, seedSeen: listed }
  const joined = ready.filter((manifest) => !previousKnown.has(manifest.id)).map((manifest) => ({ id: manifest.id, title: manifest.title }))
  if (opts.sessionStart) return { arrived: [], unannounced: joined, known, baseline: false, seedSeen: new Set() }
  return { arrived: joined, unannounced: [], known, baseline: false, seedSeen: new Set() }
}

// ---- Channel ----

/** The two Notification settings the arrival alert respects. */
export interface ArtifactAlertPrefs {
  /** In-tab alerts, on. A browser Notification goes out only while the tab is hidden. */
  browserEnabled: boolean
  /** Chime, unmuted. */
  chimeEnabled: boolean
}

/** How one arrival reaches the founder. */
export type ArtifactAlertChannel = 'toast' | 'browser'

/**
 * Which channel an arrival takes, and whether it chimes: the session cues' own
 * rule (hooks/sessionNotificationModel.ts), so every alert in the app behaves
 * the same way.
 *
 * A browser Notification only when In-tab alerts are on AND the tab is hidden.
 * A visible tab always gets the in-app toast: it is the calm path, needs no
 * permission, and carries the Open button. The chime follows its setting alone.
 */
export function artifactArrivalDecision(
  prefs: ArtifactAlertPrefs,
  isHidden: boolean,
): { channel: ArtifactAlertChannel; chime: boolean } {
  return {
    channel: isHidden && prefs.browserEnabled ? 'browser' : 'toast',
    chime: prefs.chimeEnabled,
  }
}

// ---- Copy ----

/** Longest artifact title the toast shows; the rest is the gallery's to display. */
const MAX_TITLE_CHARS = 80

function clipTitle(raw: string): string {
  const title = (raw || '').replace(/\s+/g, ' ').trim()
  if (!title) return 'Untitled artifact'
  return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : title
}

/**
 * The arrival's copy: the same shape for the toast and for a browser
 * notification, so one decision feeds either channel.
 */
export function artifactArrivalCopy(title: string): { title: string; body: string; toastText: string; actionLabel: string } {
  const name = clipTitle(title)
  return {
    title: 'New artifact',
    body: name,
    toastText: `New artifact: ${name}`,
    actionLabel: 'Open',
  }
}

/**
 * The copy for one poll's arrivals. The toast is a single slot, so a batch is
 * said once, as a count: raising a toast per artifact would replace each with
 * the next, and only the last would ever be read. A batch carries no Open,
 * because an Open naming one of three would silently choose for the founder.
 * The gallery, and the badge's count, hold the rest.
 *
 * An empty batch says nothing (an empty `toastText`): it is the caller's cue
 * to raise no toast at all, rather than announce zero.
 */
export function artifactArrivalsCopy(arrived: readonly ArrivedArtifact[]): { title: string; body: string; toastText: string; actionLabel: string } {
  if (arrived.length === 0) return { title: '', body: '', toastText: '', actionLabel: '' }
  // One arrival is named, exactly as it always was.
  if (arrived.length === 1) return artifactArrivalCopy(arrived[0].title)
  const count = arrived.length
  return {
    title: 'New artifacts',
    body: `${count} published`,
    toastText: `New artifacts: ${count}`,
    actionLabel: '',
  }
}

// ---- The artifact a route is showing ----

/** The two routes that display one stored artifact: the gallery's viewer, and the guided review. */
export type ArtifactRoute = { name: 'artifacts' | 'review'; artifactId?: string }

/**
 * The artifact a route is showing, or undefined when it shows none. Read off the
 * route rather than from a click, so every way of arriving there counts: an
 * Inbox row's Open review, a PR link's, and a pasted deep link alike.
 *
 * Both routes carry an `artifactId`, and the two name different things. The
 * gallery's is the artifact its viewer is displaying; the review's is the
 * stored review its viewer has loaded. Either way the founder is reading that
 * artifact, so it is read and the badge clears for it. Leaving the review route
 * out is leaving the badge on after the thing it counts was opened.
 */
export function openRouteArtifactId(route: ArtifactRoute): string | undefined {
  return route.artifactId || undefined
}

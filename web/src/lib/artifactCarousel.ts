/**
 * The artifact carousel's pure model: which artifact is showing as the founder steps
 * back and forth, and the Pick, which drafts a short reference into the owning
 * session's composer.
 *
 * The carousel steps through the gallery's rows, so it is the listing the founder
 * already filtered (every repository, or one) and in the order the list shows them.
 * A Pick never sends: it produces text for the composer and names the one session
 * that owns the artifact, and the founder presses Send.
 */
import { isViewableFile, primaryArtifactFile, type ArtifactManifest, type GalleryRow } from './artifactsGallery.ts'

export interface ArtifactCarousel {
  /** The ids being stepped through, in list order (newest first). */
  ids: string[]
  /** Which one is showing; 0 when there is nothing to show. */
  index: number
  /** The row that is showing, or null when the carousel is empty. */
  current: CarouselRow | null
}

/** The only part of a gallery row the carousel reads: its manifest. */
export type CarouselRow = Pick<GalleryRow, 'manifest'>

/** Where `id` sits among `rows`, or -1 when it is not one of them. */
export function carouselIndexFor(rows: readonly CarouselRow[], id: string | null | undefined): number {
  const wanted = (id || '').trim()
  if (!wanted) return -1
  return rows.findIndex((row) => row.manifest.id === wanted)
}

/**
 * The carousel over `rows`, showing `openId` when it is one of them, else the first.
 * A listing that repeats an id is stepped through once: the same artifact twice in a
 * row would read as a stuck arrow.
 */
export function buildArtifactCarousel(rows: readonly CarouselRow[], openId: string | null | undefined): ArtifactCarousel {
  const seen = new Set<string>()
  const unique: CarouselRow[] = []
  for (const row of rows) {
    const id = row.manifest.id
    if (seen.has(id)) continue
    seen.add(id)
    unique.push(row)
  }
  const at = carouselIndexFor(unique, openId)
  const index = at >= 0 ? at : 0
  const current = unique[index] ?? null
  return { ids: unique.map((row) => row.manifest.id), index, current }
}

/**
 * The index `delta` places from `index` (negative to go back) among `count` rows.
 * Wraps at both ends, so the founder is never stuck at either end of the list. With
 * no rows, or a step that is not a whole number, the position does not change.
 */
export function stepFrom(index: number, count: number, delta: number): number {
  if (count <= 0) return 0
  const whole = Number.isInteger(delta) ? delta : 0
  return ((index + whole) % count + count) % count
}

/** The store's id is the one handle in a draft, so it is checked here, at the point it becomes text. */
const ARTIFACT_ID_RE = /^[0-9a-f]{64}$/

/**
 * The kinds a draft does not name on their own: a prototype or an image shown by default
 * IS the artifact, and its file name would say nothing the title does not.
 */
const SELF_EVIDENT_KINDS: ReadonlySet<string> = new Set(['html', 'png', 'jpeg', 'webp', 'gif'])

/**
 * The file a Pick names, or null for "the artifact". `selected` is the file the founder
 * chose from the artifact's file list; null, or a name that is not one of this artifact's
 * viewable files, means no choice was made.
 *
 * - A file the founder chose is always named, whatever its kind: with several files in
 *   the artifact, the name is what tells the session which one is meant.
 * - With no choice, the file shown by default is named only when it is a text file: a
 *   prototype or an image shown by default is the artifact itself.
 */
export function pickDraftFileName(manifest: Pick<ArtifactManifest, 'files'>, selected: string | null | undefined): string | null {
  const chosen = selected ? manifest.files.find((f) => f.name === selected) : undefined
  if (chosen && isViewableFile(chosen)) return chosen.name
  const shown = primaryArtifactFile(manifest)
  return shown && !SELF_EVIDENT_KINDS.has(shown.kind) ? shown.name : null
}

/** A draft is one line and short: a longer title is cut, never wrapped. */
const MAX_TITLE = 120

/** A title as one line: whitespace collapsed, trimmed, and empty when it was only space. */
function oneLine(raw: string, max = MAX_TITLE): string {
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

/**
 * The text a Pick drafts: a short reference the session can act on. It names the
 * artifact by title and repository and carries the store's opaque id, which addresses
 * the artifact for the owning agent while saying nothing about where the bytes live;
 * no path, host or URL is ever in it. The draft ends with a colon and a space so the
 * founder's own words follow on the same line.
 */
export function pickDraftText(manifest: Pick<ArtifactManifest, 'id' | 'repo' | 'title'>, fileName?: string | null): string {
  const title = oneLine(manifest.title)
  const file = oneLine(fileName || '')
  const head = file ? `About "${file}" in the artifact` : 'About the artifact'
  const named = title ? `${head} "${title}"` : head
  // The id reaches the draft only in the store's own shape, so nothing else can pose as it.
  const id = ARTIFACT_ID_RE.test(manifest.id) ? ` ${manifest.id}` : ''
  return `${named} (${oneLine(manifest.repo, 64)})${id}: `
}

/** What `pickDraftTarget` needs to know about a session: its name, and that it is an agy one. */
export interface PickTarget {
  target_name: string
  app?: string
  delivery_mode?: string
}

const norm = (s: string) => s.trim().toLowerCase()

/** True when a session is an `agy` one, read the same way `homeScopesModel.isAgy` reads it. */
function isAgyTarget(t: PickTarget): boolean {
  const mode = (t.delivery_mode || '').toLowerCase()
  return (t.app || '').toLowerCase() === 'antigravity' || mode.startsWith('agy')
}

/**
 * The one session a Pick drafts into: the owner named on the manifest when that
 * session is live; else the repository's own agy session; else null, and nothing is
 * drafted anywhere else. The owner is matched by name alone, as the app resolves
 * every other session reference, so a manifest can never aim a draft at a session
 * of another repository.
 */
export function pickDraftTarget(manifest: ArtifactManifest, targets: readonly PickTarget[] | null | undefined): string | null {
  const list = Array.isArray(targets) ? targets : []
  const owner = norm(manifest.ownerTarget)
  if (owner) {
    const exact = list.find((t) => norm(t.target_name) === owner)
    if (exact) return exact.target_name
  }
  const repo = norm(manifest.repo)
  if (!repo) return null
  const agy = list.find((t) => isAgyTarget(t) && norm(t.target_name).split(':')[0] === repo)
  if (agy) return agy.target_name
  // Last resort: the repository's lead session, still this repository and no other.
  const lead = list.find((t) => norm(t.target_name).split(':')[0] === repo)
  return lead ? lead.target_name : null
}

/**
 * Whether a draft queued from this artifact counts as the founder having
 * reviewed it. It does exactly when a draft was queued, which is exactly when
 * `pickDraftTarget` resolves: every way a draft leaves an artifact
 * (`window.amaryl.sendDraft`, a Pick, annotations, a diagram export, an error
 * report) queues through that one target or not at all. With no live session
 * to own the artifact nothing is drafted, so nothing is reviewed, and the
 * Inbox row stays: the artifact still waits.
 */
export function draftReviewsArtifact(manifest: ArtifactManifest, targets: readonly PickTarget[] | null | undefined): boolean {
  return pickDraftTarget(manifest, targets) !== null
}

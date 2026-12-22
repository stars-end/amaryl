/**
 * The artifact gallery's pure model: what `#/artifacts` shows for one
 * `/api/artifacts` listing, per repository.
 *
 * A manifest is agent-produced and arrives through the server's store, but the
 * client still never trusts it. Every entry that is not shaped like a manifest
 * is dropped here rather than rendered, and a file is only ever named by the
 * kind the server sniffed from its bytes (never by its extension).
 */

/** The store's opaque, content-addressed id: exactly 64 lowercase hex characters. */
export const ARTIFACT_ID_RE = /^[0-9a-f]{64}$/

/** The kinds the store sniffs, with the declared MIME of each. */
export const ARTIFACT_KINDS = [
  'png',
  'jpeg',
  'webp',
  'gif',
  'mp4',
  'webm',
  'mov',
  'md',
  'txt',
  'html',
  'mmd',
  'dot',
  'svg',
  'diagramjson',
  'reviewjson',
] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

const IMAGE_KINDS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'gif'])
const VIDEO_KINDS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov'])
/** Kinds this viewer can open on their own, and how. */
const HTML_KINDS: ReadonlySet<string> = new Set(['html'])
const TEXT_KINDS: ReadonlySet<string> = new Set(['md', 'txt', 'mmd', 'dot', 'svg', 'diagramjson', 'reviewjson'])

/** The editable `.diagram.json` kind: parsed strictly and rendered as an SVG diagram. */
export const DIAGRAM_JSON_KIND = 'diagramjson'

/** The `*.review.json` kind: opened in the guided review viewer at `#/review?artifact=<id>`. */
export const REVIEW_JSON_KIND = 'reviewjson'

/** The server's repository slug rule (scopes.validate_repo_slug), mirrored so a bad filter never leaves the client. */
const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** A GitHub `owner/name` as the server validates a review's `pr.repo` (artifacts._REVIEW_PR_REPO_RE). */
const PR_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?\/[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_])?$/

/**
 * A stored file's name: no separators, no traversal, no NUL, and not just dots.
 * The server refuses these too; refusing them here keeps a hostile listing from
 * ever building a request the store would have to reject.
 */
const FILE_NAME_FORBIDDEN_RE = /[\\/\x00]/

export interface ArtifactFile {
  name: string
  /** `files/<sha256>` inside the artifact's own directory; never sent by the client. */
  path: string
  kind: string
  mime: string
  bytes: number
  sha256: string
  /**
   * For a review file, the pull request the review is about: `owner/name` and number,
   * as the server read them from the validated bytes. Absent for every other kind and
   * for a review that names no PR. Untrusted here like the rest of the listing.
   */
  pr?: { repo: string; number: number }
}

/** One entry of `GET /api/artifacts`, the server's manifest. */
export interface ArtifactManifest {
  id: string
  repo: string
  ownerTarget: string
  ownerHarness: string
  title: string
  createdAt: string
  status: string
  files: ArtifactFile[]
  widgets: unknown[]
}

export interface GalleryRow {
  manifest: ArtifactManifest
  /** The file the viewer opens first, or null when none of the files can be shown. */
  primary: ArtifactFile | null
  selected: boolean
  /** Every version in the series, oldest (v1) first. A standalone artifact is `[manifest]`. */
  versions: ArtifactManifest[]
  /** 1-based position of `manifest` in `versions` (the newest for a gallery row). */
  version: number
  /** `versions.length`; 1 for a standalone artifact. */
  versionCount: number
  /** True when `manifest` is the newest version of its series. */
  isNewest: boolean
}

export interface ArtifactsGallery {
  /** The rows this filter shows, newest first. */
  rows: GalleryRow[]
  /** Every admitted manifest across all repositories, newest first. */
  all: ArtifactManifest[]
  /** `all.length`, so a filtered list can say "3 of 5". */
  total: number
  /** The selected row, when the selected id is among the rows this filter shows. */
  selected: GalleryRow | null
}

export interface GalleryRepoOption {
  /** Empty string for "every repository". */
  repo: string
  count: number
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function validFileName(name: unknown): name is string {
  if (typeof name !== 'string' || !name || name === '.' || name === '..') return false
  if (FILE_NAME_FORBIDDEN_RE.test(name) || name.includes('..')) return false
  return true
}

function parseFile(v: unknown): ArtifactFile | null {
  if (!isRecord(v)) return null
  if (!validFileName(v.name)) return null
  const kind = typeof v.kind === 'string' && v.kind ? v.kind : 'file'
  const pr = parseFilePr(v.pr)
  return {
    name: v.name,
    path: typeof v.path === 'string' ? v.path : '',
    kind,
    mime: typeof v.mime === 'string' ? v.mime : '',
    bytes: typeof v.bytes === 'number' && Number.isFinite(v.bytes) && v.bytes >= 0 ? v.bytes : 0,
    sha256: typeof v.sha256 === 'string' ? v.sha256 : '',
    // Only ever set on a review file, so no other kind carries a PR it could be matched by.
    ...(kind === REVIEW_JSON_KIND && pr ? { pr } : {}),
  }
}

/** A file record's `pr` as `{owner/name, number}`, or null unless it is exactly that. */
export function parseFilePr(v: unknown): { repo: string; number: number } | null {
  if (!isRecord(v)) return null
  const repo = typeof v.repo === 'string' ? v.repo.trim() : ''
  const number = v.number
  if (!PR_REPO_RE.test(repo)) return null
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null
  return { repo, number }
}

/**
 * Read one listing entry as a manifest, or null. A manifest is admitted only when
 * its id is the store's opaque shape and its required fields have the right types.
 * `files` must be an array (an empty one is a real artifact with nothing to show);
 * each file is then admitted on its own.
 */
export function parseArtifactManifest(v: unknown): ArtifactManifest | null {
  if (!isRecord(v)) return null
  if (typeof v.id !== 'string' || !ARTIFACT_ID_RE.test(v.id)) return null
  if (typeof v.repo !== 'string' || !v.repo) return null
  if (typeof v.title !== 'string') return null
  if (typeof v.createdAt !== 'string') return null
  if (!Array.isArray(v.files)) return null
  const files = v.files.map(parseFile).filter((f): f is ArtifactFile => f !== null)
  return {
    id: v.id,
    repo: v.repo,
    ownerTarget: typeof v.ownerTarget === 'string' ? v.ownerTarget : '',
    ownerHarness: typeof v.ownerHarness === 'string' ? v.ownerHarness : '',
    title: v.title,
    createdAt: v.createdAt,
    status: typeof v.status === 'string' ? v.status : '',
    files,
    widgets: Array.isArray(v.widgets) ? v.widgets : [],
  }
}

/** A repository filter as the client keeps it: a trimmed slug, or null for "every repository". */
export function normalizeRepoFilter(raw: string | null | undefined): string | null {
  const text = (raw || '').trim()
  if (!text) return null
  return REPO_SLUG_RE.test(text) ? text : null
}

/** True when this file is one the viewer can open: an image, video, HTML, or text, with a name that cannot escape the store. */
export function isViewableFile(file: ArtifactFile): boolean {
  if (!validFileName(file.name)) return false
  return IMAGE_KINDS.has(file.kind) || VIDEO_KINDS.has(file.kind) || HTML_KINDS.has(file.kind) || TEXT_KINDS.has(file.kind)
}

/** True when the manifest holds a stored `*.review.json` the guided review viewer can open. */
export function hasReviewFile(manifest: Pick<ArtifactManifest, 'files'>): boolean {
  return manifest.files.some((file) => file.kind === REVIEW_JSON_KIND && validFileName(file.name))
}

/**
 * The file the viewer opens first: the one HTML prototype if there is one, else
 * the first image, else the first video, else the first text file. Files the viewer
 * cannot open are never chosen, however early they sit. Checks the name again here,
 * at the point a file is about to become a request, so no caller order can skip it.
 */
export function primaryArtifactFile(manifest: Pick<ArtifactManifest, 'files'>): ArtifactFile | null {
  const viewable = manifest.files.filter(isViewableFile)
  return (
    viewable.find((f) => HTML_KINDS.has(f.kind)) ??
    viewable.find((f) => IMAGE_KINDS.has(f.kind)) ??
    viewable.find((f) => VIDEO_KINDS.has(f.kind)) ??
    viewable[0] ??
    null
  )
}

/**
 * The file to show: the one the user picked, when it is this artifact's and can be
 * opened, else the primary. A name from outside the manifest never resolves.
 */
export function viewerFile(manifest: Pick<ArtifactManifest, 'files'>, fileName: string | null | undefined): ArtifactFile | null {
  if (fileName) {
    const picked = manifest.files.find((f) => f.name === fileName)
    if (picked && isViewableFile(picked)) return picked
  }
  return primaryArtifactFile(manifest)
}

/**
 * Trailing version markers an iterated artifact's title may carry. Existing metadata
 * only: the store's manifest has no series or version field, so the stem is read from
 * the title (or, when the title has no stem, the primary file's name).
 */
const SERIES_VERSION_SUFFIX_RES: readonly RegExp[] = [
  // A title that is nothing but a version marker: "v2", "version 3", "#4".
  /^(?:version|ver|v)\.?\s*\d+(?:\.\d+)*$/u,
  // "Checkout flow v2", "v1.2", "version 2", "ver. 3"
  /(?:[\s._-]+)(?:version|ver|v)\.?\s*\d+(?:\.\d+)*$/u,
  // "Checkout flow (2)", "(v2)", "[3]", "(version 2)"
  /\s*[(\[]\s*(?:(?:version|ver|v)\.?\s*)?\d+(?:\.\d+)*\s*[)\]]$/u,
  // "Checkout flow #2"
  /(?:[\s._-]*)#\s*\d+$/u,
  // "Checkout flow rev 2", "revision 2", "iteration 2", "copy 2"
  /(?:[\s._-]+)(?:rev(?:ision)?|iter(?:ation)?|copy)\.?\s*\d+$/u,
  // "Checkout flow - 2", "Checkout flow 2", "Checkout flow_2" (1-3 digits; a 4-digit year stays)
  /(?:[\s._-]+)\d{1,3}$/u,
]

/**
 * The deterministic stem a title (or file name) contributes to its series: accents
 * folded, lowercased, trailing version markers stripped, and remaining punctuation
 * collapsed to single spaces. Empty when nothing is left, so such an artifact never
 * groups with another.
 */
export function normalizeSeriesStem(raw: string): string {
  let text = String(raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
  if (!text) return ''
  for (let pass = 0; pass < 3; pass += 1) {
    const before = text
    for (const suffix of SERIES_VERSION_SUFFIX_RES) text = text.replace(suffix, '').trim()
    if (text === before) break
  }
  return text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

/**
 * The deterministic series key of one manifest, from existing metadata only: the
 * repository, the owning session target, and the normalized stem of the title (or the
 * primary file name when the title has no stem). Null when there is no stem at all;
 * such an artifact stays standalone.
 */
export function artifactSeriesKey(
  manifest: Pick<ArtifactManifest, 'repo' | 'ownerTarget' | 'title' | 'files'>,
): string | null {
  const repo = String(manifest.repo || '').trim().toLowerCase()
  if (!repo) return null
  let stem = normalizeSeriesStem(typeof manifest.title === 'string' ? manifest.title : '')
  if (!stem) {
    const primary = primaryArtifactFile(manifest) ?? manifest.files[0] ?? null
    const name = primary && typeof primary.name === 'string' ? primary.name : ''
    const dot = name.lastIndexOf('.')
    stem = normalizeSeriesStem(dot > 0 ? name.slice(0, dot) : name)
  }
  if (!stem) return null
  const session = String(manifest.ownerTarget || '').trim().toLowerCase()
  return `${repo}\u0000${session}\u0000${stem}`
}

/** Oldest first for a series; ties by id ascending, the mirror of the gallery's newest-first order. */
function compareSeriesVersion(a: ArtifactManifest, b: ArtifactManifest): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
  if (a.id !== b.id) return a.id < b.id ? -1 : 1
  return 0
}

export function buildArtifactsGallery(
  listing: ArtifactManifest[] | null | undefined,
  opts: { repo: string | null; selectedId?: string | null },
): ArtifactsGallery {
  const manifests: ArtifactManifest[] = []
  if (Array.isArray(listing)) {
    for (const entry of listing) {
      // The server sends manifests it already validated; parse again all the same, so
      // nothing reaches a row on the server's word alone.
      const manifest = parseArtifactManifest(entry)
      if (manifest) manifests.push(manifest)
    }
  }
  // Newest first, ties by id: the order is the client's and never the server's.
  manifests.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1))
  const repo = normalizeRepoFilter(opts.repo)
  const shown = repo ? manifests.filter((m) => m.repo === repo) : manifests
  const selectedId = (opts.selectedId || '').trim()

  // Group by the deterministic series key derived from existing metadata only. A
  // manifest with no stem gets a key of its own, so it can never collapse with another.
  const keyOf = new Map<string, string>()
  const groups = new Map<string, ArtifactManifest[]>()
  for (const manifest of manifests) {
    const seriesKey = artifactSeriesKey(manifest)
    const key = seriesKey ?? `\u0000standalone\u0000${manifest.id}`
    keyOf.set(manifest.id, key)
    const group = groups.get(key)
    if (group) group.push(manifest)
    else groups.set(key, [manifest])
  }
  const versionsByKey = new Map<string, ArtifactManifest[]>()
  for (const [key, group] of groups) versionsByKey.set(key, [...group].sort(compareSeriesVersion))

  const rows: GalleryRow[] = []
  const emitted = new Set<string>()
  for (const manifest of shown) {
    const key = keyOf.get(manifest.id) as string
    if (emitted.has(key)) continue
    emitted.add(key)
    const versions = versionsByKey.get(key) as ArtifactManifest[]
    const newest = versions[versions.length - 1]
    rows.push({
      manifest: newest,
      primary: primaryArtifactFile(newest),
      selected: versions.some((version) => version.id === selectedId),
      versions,
      version: versions.length,
      versionCount: versions.length,
      isNewest: true,
    })
  }

  let selected: GalleryRow | null = null
  const selectedManifest = selectedId ? shown.find((m) => m.id === selectedId) ?? null : null
  if (selectedManifest) {
    const versions = versionsByKey.get(keyOf.get(selectedManifest.id) as string) as ArtifactManifest[]
    const index = versions.findIndex((version) => version.id === selectedManifest.id)
    selected = {
      manifest: selectedManifest,
      primary: primaryArtifactFile(selectedManifest),
      selected: true,
      versions,
      version: index + 1,
      versionCount: versions.length,
      isNewest: index === versions.length - 1,
    }
  }
  return {
    rows,
    all: manifests,
    total: manifests.length,
    selected,
  }
}

/**
 * The repository filter's choices, from the whole listing and not the filtered rows, so
 * the founder can move from one repository straight to another: "Every repository" with
 * the total first, then each repository that has artifacts, alphabetical, with its count.
 */
export function galleryRepoOptions(all: readonly ArtifactManifest[]): GalleryRepoOption[] {
  const counts = new Map<string, number>()
  for (const manifest of all) counts.set(manifest.repo, (counts.get(manifest.repo) || 0) + 1)
  return [
    { repo: '', count: all.length },
    ...[...counts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([repo, count]) => ({ repo, count })),
  ]
}

/** The founder's word for what a file is. */
export function artifactKindLabel(kind: string): string {
  if (HTML_KINDS.has(kind)) return 'Prototype'
  if (IMAGE_KINDS.has(kind)) return 'Screenshot'
  if (VIDEO_KINDS.has(kind)) return 'Video'
  if (kind === 'md') return 'Spec'
  if (kind === 'txt') return 'Text'
  if (kind === 'mmd' || kind === 'dot' || kind === 'svg' || kind === DIAGRAM_JSON_KIND) return 'Diagram'
  if (kind === REVIEW_JSON_KIND) return 'Review'
  return 'File'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** A file's kind and a readable size: `Screenshot · 2.0 KB`. */
export function artifactFileLabel(file: ArtifactFile): string {
  const label = artifactKindLabel(file.kind)
  return file.bytes > 0 ? `${label} · ${formatBytes(file.bytes)}` : label
}

/** A row's kinds, file count and age: `Screenshot, Prototype · 3 files · 1h`. */
export function gallerySummary(manifest: ArtifactManifest, nowMs: number = Date.now()): string {
  const order: string[] = []
  for (const file of manifest.files) {
    const label = artifactKindLabel(file.kind)
    if (!order.includes(label)) order.push(label)
  }
  const count = manifest.files.length
  const head = count > 1 ? `${order.join(', ')} · ${count} files` : order[0] || 'No files'
  const age = formatRelativeAge(manifest.createdAt, nowMs)
  return age ? `${head} · ${age}` : head
}

/** Relative age of an ISO time, '' when it cannot be read. */
export function formatRelativeAge(iso: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return ''
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (sec < 60) return 'now'
  const mins = Math.floor(sec / 60)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 48) return `${hrs}h`
  return `${Math.floor(hrs / 24)}d`
}

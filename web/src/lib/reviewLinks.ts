/**
 * Open review: which published review belongs to an Inbox item or a PR link.
 *
 * A published review is a `*.review.json` artifact (kind `reviewjson`) in the
 * `/api/artifacts` listing the app already loads. It matches
 *
 * - an Inbox item by its owning session: the manifest's `ownerTarget` is the
 *   item's `targetName`; and
 * - a PR link by the review's `pr` (`repo` and `number`, recorded on the file
 *   record by the server from the validated bytes).
 *
 * Several matches resolve to the newest; no match means no action. The listing
 * is untrusted here like everywhere else: a manifest that is not shaped like one
 * and a `pr` that is not `owner/name` plus a positive number are never matched.
 *
 * This module has no DOM or React dependency and never fetches: the caller hands
 * in the listing it already has, so the Inbox opens no request of its own.
 */

import { parseArtifactManifest, parseFilePr, type ArtifactManifest } from './artifactsGallery.ts'

/** A GitHub pull request URL: `https://github.com/<owner>/<name>/pull/<n>`. */
const PR_URL_RE = /^https?:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?\/[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_])?)\/pull\/(\d+)(?:[/?#].*)?$/i

/** `owner/name` and number of a GitHub pull request URL, or null for anything else. */
export function parsePrUrl(url: string | null | undefined): { repo: string; number: number } | null {
  if (typeof url !== 'string') return null
  const match = PR_URL_RE.exec(url.trim())
  if (!match) return null
  const number = Number(match[2])
  // `\d+` admits a run of zeros and a longer run than a safe integer.
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return { repo: match[1], number }
}

export interface ReviewLinkIndex {
  /** Newest review per owning session (lower-cased, trimmed). */
  bySession: Map<string, ArtifactManifest>
  /** Newest review per `<owner/name>#<number>` (repo lower-cased). */
  byPr: Map<string, ArtifactManifest>
}

const norm = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '')

/**
 * Index the review artifacts of one listing. Each lookup keeps the newest
 * manifest, ties by id, so the answer is the same whatever order the server sent.
 */
export function buildReviewLinks(listing: readonly unknown[] | null | undefined): ReviewLinkIndex {
  const bySession = new Map<string, ArtifactManifest>()
  const byPr = new Map<string, ArtifactManifest>()
  if (!Array.isArray(listing)) return { bySession, byPr }
  for (const entry of listing) {
    const manifest = parseArtifactManifest(entry)
    if (!manifest) continue
    let pr: { repo: string; number: number } | null = null
    let isReview = false
    for (const file of manifest.files) {
      if (file.kind !== 'reviewjson') continue
      isReview = true
      pr ??= parseFilePr(file.pr)
    }
    if (!isReview) continue
    const session = norm(manifest.ownerTarget)
    if (session) keepNewest(bySession, session, manifest)
    if (pr) keepNewest(byPr, prKey(pr.repo, pr.number), manifest)
  }
  return { bySession, byPr }
}

function prKey(repo: string, number: number): string {
  return `${norm(repo)}#${number}`
}

function keepNewest(map: Map<string, ArtifactManifest>, key: string, manifest: ArtifactManifest): void {
  const held = map.get(key)
  if (!held || isNewer(manifest, held)) map.set(key, manifest)
}

/** Newest first by `createdAt`, ties by id: the gallery's own order. */
function isNewer(a: ArtifactManifest, b: ArtifactManifest): boolean {
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt
  return a.id > b.id
}

/**
 * The newest review owned by an Inbox item's session, or null when no review matches.
 * Takes the item itself: the owning session is its `targetName`.
 */
export function reviewForInboxItem(
  index: ReviewLinkIndex,
  item: { targetName?: string | null } | string | null | undefined,
): ArtifactManifest | null {
  const session = norm(typeof item === 'string' ? item : item?.targetName)
  return session ? (index.bySession.get(session) ?? null) : null
}

/** The newest review of one pull request, or null when no review matches. */
export function reviewForPr(
  index: ReviewLinkIndex,
  repo: string | null | undefined,
  number: number,
): ArtifactManifest | null {
  if (typeof repo !== 'string' || !Number.isSafeInteger(number) || number <= 0) return null
  return index.byPr.get(prKey(repo, number)) ?? null
}

/** `reviewForPr` for a PR link: null when the link is not a GitHub pull URL or no review matches. */
export function reviewForPrUrl(index: ReviewLinkIndex, url: string | null | undefined): ArtifactManifest | null {
  const pr = parsePrUrl(url)
  return pr ? reviewForPr(index, pr.repo, pr.number) : null
}

/** The route the Open review action goes to: `#/review?artifact=<id>`. */
export function reviewRoute(artifactId: string): string {
  return `#/review?artifact=${encodeURIComponent(artifactId)}`
}

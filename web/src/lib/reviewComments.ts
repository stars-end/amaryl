/**
 * Guided review comments: the pure batch model behind the viewer's comment
 * panel and its Send-to-draft path.
 *
 * A review comment is an `amaryl-annotations` annotation: `code_line` anchors
 * to a file/line/side/quote in the diff, and `review_global` anchors to the
 * whole review with an empty target. Reusing the existing model means the
 * validator, canonical JSON, Markdown serializer, and parser stay the single
 * owner of the draft shape.
 *
 * The review payload carries no artifact id or revision, so both are derived
 * deterministically from the guide title and patch: the same review always
 * drafts the same `artifact_id` and `revision`, and changing either changes
 * them.
 */
import type { Annotation, AnnotationPayload } from './annotations.ts'
import { validateAnnotationsPayload } from './annotations.ts'

export type ReviewComment = Extract<Annotation, { kind: 'code_line' | 'review_global' }>

export interface ReviewCommentGroup {
  /** Stable group key: `global` or `file:<path>`. */
  key: string
  /** Human label: `Global review` or the file path. */
  label: string
  /** The file this group belongs to, or null for the global review comment. */
  file: string | null
  comments: ReviewComment[]
}

const FNV_PRIME = 0x01000193
const FNV_SEEDS = [
  0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5,
] as const

function fnv1a32(text: string, seed: number): number {
  let hash = seed >>> 0
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b) >>> 0
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0
  hash ^= hash >>> 16
  return hash >>> 0
}

/** A stable 64-lowercase-hex id for the review, derived from its title and patch. */
export function reviewArtifactId(title: string, patch: string): string {
  const input = `${title}\u0000${patch}`
  return FNV_SEEDS.map((seed) => fnv1a32(input, seed).toString(16).padStart(8, '0')).join('')
}

/** A readable, stable revision string for the review. */
export function reviewRevision(title: string, patch: string): string {
  return `review-${reviewArtifactId(title, patch).slice(0, 16)}`
}

/** The next unused `review-N` id, counting only ids already in the batch. */
export function nextReviewCommentId(existing: readonly { id: string }[]): string {
  let max = 0
  for (const comment of existing) {
    const match = /^review-(\d+)$/.exec(comment.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `review-${max + 1}`
}

/**
 * Group comments for the batch panel: the global comment first, then one group
 * per file in the patch's file order (any file not named there is appended in
 * first-seen order). Comment order inside a group is preserved.
 */
export function groupReviewComments(
  comments: readonly ReviewComment[],
  fileOrder: readonly string[] = [],
): ReviewCommentGroup[] {
  const groups: ReviewCommentGroup[] = []
  const global = comments.filter((comment) => comment.kind === 'review_global')
  if (global.length > 0) {
    groups.push({ key: 'global', label: 'Global review', file: null, comments: global })
  }
  const byFile = new Map<string, ReviewComment[]>()
  for (const comment of comments) {
    if (comment.kind !== 'code_line') continue
    const file = comment.target.file
    const list = byFile.get(file)
    if (list) list.push(comment)
    else byFile.set(file, [comment])
  }
  const ordered: string[] = []
  for (const file of fileOrder) {
    if (byFile.has(file) && !ordered.includes(file)) ordered.push(file)
  }
  for (const file of byFile.keys()) {
    if (!ordered.includes(file)) ordered.push(file)
  }
  for (const file of ordered) {
    groups.push({
      key: `file:${file}`,
      label: file,
      file,
      comments: byFile.get(file) ?? [],
    })
  }
  return groups
}

/** The comments Send to draft includes: every comment that is not skipped, in insertion order. */
export function includedReviewComments(
  comments: readonly ReviewComment[],
  skipped: Readonly<Record<string, boolean>> = {},
): ReviewComment[] {
  return comments.filter((comment) => skipped[comment.id] !== true)
}

/**
 * Build the validated annotation payload for the non-skipped comments, or null
 * when there is nothing to draft or the payload fails validation.
 */
export function buildReviewCommentsPayload(
  title: string,
  patch: string,
  comments: readonly ReviewComment[],
  skipped: Readonly<Record<string, boolean>> = {},
): AnnotationPayload | null {
  const annotations = includedReviewComments(comments, skipped)
  if (annotations.length === 0) return null
  const payload: AnnotationPayload = {
    artifact_id: reviewArtifactId(title, patch),
    revision: reviewRevision(title, patch),
    annotations,
  }
  try {
    return validateAnnotationsPayload(payload)
  } catch {
    return null
  }
}

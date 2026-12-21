/**
 * Guided review verdict: the pure model behind Approve and Send feedback.
 *
 * Approve is gated on live facts about the pull request and fails closed. The
 * reviewed head is the `head_sha` the session sent with the review; the live
 * head and CI rollup come from `GET /api/review/pr-status`. A head that moved,
 * failing or pending CI, and any state that is not a clean read (loading,
 * error, unknown, missing) each block Approve with their own reason, so the
 * only way the button is enabled is a confirmed match on a green PR.
 *
 * Send feedback drafts a comment and approves nothing, so PR facts never
 * block it.
 *
 * This module has no DOM or React dependency and never fetches: the caller
 * reads the live status and hands it in. The verdict draft text is built here
 * and nowhere else, so what is drafted is exactly what the tests pin.
 */

/** The pull request a review is about, as the owning session declared it. */
export interface ReviewPrRef {
  /** `owner/name`. */
  repo: string
  number: number
  /** The head the review was written against, 7-40 hex characters. */
  head_sha: string
}

/** What `GET /api/review/pr-status` answered for one PR. */
export interface PrStatusResponse {
  head_sha: string
  ci: 'passing' | 'failing' | 'pending' | 'unknown'
  failing_count: number
  pending_count: number
}

/** The live state of the PR check. Only `loaded` can ever approve. */
export type PrLiveStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'error'; detail: string }
  | ({ state: 'loaded' } & PrStatusResponse)

export const APPROVE_LABEL = 'Approve'
export const FEEDBACK_LABEL = 'Send feedback'

export const MOVED_HEAD_REASON = 'PR moved since this review'
export const CI_FAILING_REASON = 'CI failing'
export const CI_PENDING_REASON = 'CI pending'
export const COULD_NOT_CHECK_REASON = 'Could not check the PR right now'
export const NO_PR_REASON = 'This review is not linked to a pull request.'

const HEAD_SHA_RE = /^[0-9a-f]{7,40}$/
const OWNER_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?\/[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_])?$/

/** The first 7 hex characters of a SHA, lowercased; '' when it is not one. */
export function shortSha(sha: string | null | undefined): string {
  const value = (sha || '').trim().toLowerCase()
  return HEAD_SHA_RE.test(value) ? value.slice(0, 7) : ''
}

/**
 * The `pr` of a review payload, or null when it is missing or malformed. The
 * payload is untrusted: a repo that is not exactly `owner/name`, a number that
 * is not a positive integer, or a head that is not a SHA each mean "no PR",
 * which blocks Approve rather than guessing.
 */
export function parseReviewPr(value: unknown): ReviewPrRef | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(rec, '__proto__')) return null
  const repo = typeof rec.repo === 'string' ? rec.repo : ''
  const number = typeof rec.number === 'number' && Number.isInteger(rec.number) ? rec.number : NaN
  const headSha = shortSha(typeof rec.head_sha === 'string' ? rec.head_sha : '')
  if (!OWNER_NAME_RE.test(repo) || !(number > 0) || !headSha) return null
  return { repo, number, head_sha: headSha }
}

/** The gate id of a review payload, or null: a plain Bead-style id or nothing. */
export function parseReviewGate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && !id.includes('..') ? id : null
}

/**
 * The `pr` status response as typed data, or an error state. Anything that is
 * not the exact shape is an error, so a malformed body can never read as a pass.
 */
export function parsePrStatus(value: unknown): PrLiveStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { state: 'error', detail: 'Malformed PR status' }
  }
  const rec = value as Record<string, unknown>
  const rawHead = rec.head_sha
  const ci = rec.ci
  const failing = rec.failing_count
  const pending = rec.pending_count
  const countOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0
  if (!countOk(failing) || !countOk(pending)) return { state: 'error', detail: 'Malformed PR status' }
  if (ci === 'unknown') {
    // The server's fail-closed answer: no head, no verdict. Nothing is loaded.
    return typeof rawHead === 'string' && rawHead === ''
      ? { state: 'loaded', head_sha: '', ci: 'unknown', failing_count: 0, pending_count: 0 }
      : { state: 'error', detail: 'Malformed PR status' }
  }
  // Every other answer must carry a real SHA: a missing or malformed head is an
  // error, never an empty head that could read as "nothing to compare".
  if ((ci !== 'passing' && ci !== 'failing' && ci !== 'pending') || typeof rawHead !== 'string') {
    return { state: 'error', detail: 'Malformed PR status' }
  }
  const headSha = rawHead.toLowerCase()
  if (!HEAD_SHA_RE.test(headSha)) return { state: 'error', detail: 'Malformed PR status' }
  return {
    state: 'loaded',
    head_sha: headSha,
    ci,
    failing_count: failing,
    pending_count: pending,
  }
}

/** Why Approve is unavailable, or null when it may proceed. */
export function approvalBlock(input: { pr: ReviewPrRef | null; live: PrLiveStatus }): string | null {
  const { pr, live } = input
  if (!pr) return NO_PR_REASON
  if (live.state !== 'loaded') return COULD_NOT_CHECK_REASON
  const reviewed = shortSha(pr.head_sha)
  const liveHead = shortSha(live.head_sha)
  if (!reviewed || !liveHead || live.ci === 'unknown') return COULD_NOT_CHECK_REASON
  // A short reviewed head matches the start of a longer live head, and vice versa.
  const shorter = Math.min(reviewed.length, liveHead.length)
  if (reviewed.slice(0, shorter) !== liveHead.slice(0, shorter)) {
    return `${MOVED_HEAD_REASON}: ${reviewed} -> ${liveHead}`
  }
  if (live.ci === 'failing') return `${CI_FAILING_REASON}: ${live.failing_count} check${live.failing_count === 1 ? '' : 's'}`
  if (live.ci === 'pending') return `${CI_PENDING_REASON}: ${live.pending_count} check${live.pending_count === 1 ? '' : 's'}`
  return null
}

/** The gate verdict for one review: whether Approve is blocked and why. */
export function reviewVerdict(input: { pr: ReviewPrRef | null; live: PrLiveStatus }): {
  approveBlocked: boolean
  approveReason: string | null
  feedbackBlocked: false
  feedbackReason: null
} {
  const reason = approvalBlock(input)
  return { approveBlocked: reason !== null, approveReason: reason, feedbackBlocked: false, feedbackReason: null }
}

/** A verdict ready to draft into the owning session's composer. */
export interface VerdictDraft {
  kind: 'approve' | 'feedback'
  /** The composer label shown above the draft. */
  label: string
  /** The exact verdict text. */
  body: string
}

export interface VerdictDraftInput {
  kind: 'approve' | 'feedback'
  title: string
  pr: ReviewPrRef | null
  gate: string | null
  /** The founder's note. Required for feedback; ignored for approve. */
  note?: string
  /** When the Approve gate is blocked, nothing is drafted. */
  blockedReason?: string | null
}

/** Collapse untrusted text to one trimmed line so it cannot add a key line. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Build the verdict draft, or null when there is nothing valid to draft: a
 * blocked Approve, an Approve with no PR, or feedback with an empty note.
 */
export function buildReviewVerdictDraft(input: VerdictDraftInput): VerdictDraft | null {
  const title = oneLine(input.title)
  if (input.kind === 'approve') {
    if (input.blockedReason) return null
    if (!input.pr) return null
    const head = shortSha(input.pr.head_sha)
    if (!head || !title) return null
    const lines = [`REVIEW_VERDICT approve`, `title: ${title}`, `pr: ${input.pr.repo}#${input.pr.number}`, `head_sha: ${head}`]
    if (input.gate) lines.push(`gate: ${input.gate}`)
    return { kind: 'approve', label: `Review verdict: ${title}`, body: lines.join('\n') }
  }
  const note = oneLine(input.note || '')
  if (!note || !title) return null
  const lines = [`REVIEW_VERDICT feedback`, `title: ${title}`]
  if (input.pr) {
    const head = shortSha(input.pr.head_sha)
    lines.push(`pr: ${input.pr.repo}#${input.pr.number}`)
    if (head) lines.push(`head_sha: ${head}`)
  }
  if (input.gate) lines.push(`gate: ${input.gate}`)
  lines.push(`note: ${note}`)
  return { kind: 'feedback', label: `Review feedback: ${title}`, body: lines.join('\n') }
}

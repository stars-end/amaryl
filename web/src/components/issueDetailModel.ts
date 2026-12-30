import type { DependencyLink, DetailResponse, PeerReviewItem } from '../types'
import { isSensitiveMetadataKey, redactSensitiveText } from './issues/strategyHomesModel.ts'

export type ContinuationMode = 'continue' | 'unblock' | 'verify' | 'handoff'

export interface ContinuationModeMeta {
  id: ContinuationMode
  label: string
  hint: string
  instruction: string
}

export const CONTINUATION_MODES: ContinuationModeMeta[] = [
  {
    id: 'continue',
    label: 'Continue',
    hint: 'Resume remaining work and verify',
    instruction:
      'Continue this Bead from its current state: advance unfinished work, run the smallest consumer verification, and report concrete results.',
  },
  {
    id: 'unblock',
    label: 'Unblock',
    hint: 'Diagnose and clear the top blocker',
    instruction:
      'Diagnose the primary blocker on this Bead and fix or isolate it. If a Red Zone or product-semantics decision is needed, present concrete options instead of guessing.',
  },
  {
    id: 'verify',
    label: 'Verify',
    hint: 'Check acceptance & PR/CI evidence',
    instruction:
      'Verify this Bead against its acceptance criteria and linked PR/CI evidence. Report pass/fail per check with exact observed output, or exact reproduction steps if anything fails.',
  },
  {
    id: 'handoff',
    label: 'Handoff',
    hint: 'Summarize state for a clean handoff',
    instruction:
      'Summarize what is completed, what remains, active constraints, and reusable artifacts/PRs on this Bead so another owner can pick it up cleanly.',
  },
]

export type EvidenceKind = 'pr' | 'run' | 'issue' | 'commit' | 'link'

export interface EvidenceLink {
  url: string
  kind: EvidenceKind
  label: string
}

export interface DominantSignal {
  tone: 'risk' | 'warn' | 'live' | 'muted'
  badge: string
  headline: string
  detail?: string
}

export interface StepNeighbors {
  prevId: string | null
  nextId: string | null
  index: number
  total: number
}

const URL_RE = /https?:\/\/[^\s<>()[\]"'`]+/gi
const TRAILING_PUNCT_RE = /[.,;:!?)'"\]]+$/

function cleanUrl(raw: string): string {
  return raw.trim().replace(TRAILING_PUNCT_RE, '')
}

function classifyUrl(url: string): EvidenceLink {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.replace(/\/+$/, '')

    if (host === 'github.com' || host.endsWith('.github.com')) {
      const prMatch = path.match(/^\/[^/]+\/([^/]+)\/pull\/(\d+)/)
      if (prMatch) {
        return { url, kind: 'pr', label: `${prMatch[1]}#${prMatch[2]}` }
      }
      const runMatch = path.match(/^\/[^/]+\/([^/]+)\/actions\/runs\/(\d+)/)
      if (runMatch) {
        return { url, kind: 'run', label: `CI run ${runMatch[2].slice(-6)}` }
      }
      const issueMatch = path.match(/^\/[^/]+\/([^/]+)\/issues\/(\d+)/)
      if (issueMatch) {
        return { url, kind: 'issue', label: `${issueMatch[1]}#${issueMatch[2]}` }
      }
      const commitMatch = path.match(/^\/[^/]+\/([^/]+)\/commit\/([0-9a-f]{7,40})/i)
      if (commitMatch) {
        return { url, kind: 'commit', label: `${commitMatch[1]}@${commitMatch[2].slice(0, 7)}` }
      }
    }

    const tail = path.split('/').filter(Boolean).slice(-2).join('/')
    const shortLabel = tail ? `${host}/${tail}` : host
    return {
      url,
      kind: 'link',
      label: shortLabel.length > 40 ? `${shortLabel.slice(0, 39)}…` : shortLabel,
    }
  } catch {
    return { url, kind: 'link', label: url.slice(0, 40) }
  }
}

const KIND_PRIORITY: Record<EvidenceKind, number> = {
  pr: 0,
  run: 1,
  commit: 2,
  issue: 3,
  link: 4,
}

/** Extract deduped, clickable PR / CI run / commit / URL evidence links from a Bead detail payload. */
export function extractEvidenceLinks(detail: DetailResponse, maxLinks = 8): EvidenceLink[] {
  const issue = (detail.issue || {}) as Record<string, unknown>
  const texts: string[] = []
  const pushText = (value: unknown) => {
    if (typeof value !== 'string') return
    const safe = redactSensitiveText(value)
    if (safe) texts.push(safe)
  }

  pushText(issue.external_ref)
  pushText(issue.description)
  pushText(issue.notes)

  if (issue.metadata && typeof issue.metadata === 'object') {
    for (const [key, val] of Object.entries(issue.metadata as Record<string, unknown>)) {
      if (isSensitiveMetadataKey(key)) continue
      if (typeof val === 'string') pushText(val)
    }
  }

  for (const rev of detail.peer_reviews || []) {
    pushText(rev.summary)
    for (const b of rev.blockers || []) pushText(b)
    for (const n of rev.notes || []) pushText(n)
  }

  // Scan newest comments first so fresh PR/run links win when capped.
  const comments = [...(detail.comments || [])].reverse()
  for (const c of comments) {
    pushText(c.text)
  }

  const seen = new Set<string>()
  const links: EvidenceLink[] = []
  for (const chunk of texts) {
    const matches = chunk.match(URL_RE)
    if (!matches) continue
    for (const raw of matches) {
      const url = cleanUrl(raw)
      if (!url || seen.has(url)) continue
      seen.add(url)
      links.push(classifyUrl(url))
    }
  }

  links.sort((a, b) => KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind])
  return links.slice(0, maxLinks)
}

const PASS_LINE_RE =
  /^(?:\[(?:pass|passed|passing|ok|okay|verified|green|success)\]\s*|(?:pass|passed|passing|ok|okay|verified|green|success)\b)/i

function meaningfulHoldBlocker(review: PeerReviewItem): string {
  const blockers = (review.blockers || []).map((b) => (b || '').trim()).filter(Boolean)
  const failed = blockers.find((b) => !PASS_LINE_RE.test(b))
  if (failed) return failed
  const summary = (review.summary || '').trim()
  if (summary && !PASS_LINE_RE.test(summary)) return summary
  return 'Review hold active'
}

function meaningfulHoldBlockers(review: PeerReviewItem): string[] {
  return (review.blockers || [])
    .map((b) => (b || '').trim())
    .filter((b) => Boolean(b) && !PASS_LINE_RE.test(b))
}

function isOpenStatus(status?: string): boolean {
  const s = (status || '').toLowerCase()
  return s !== 'closed' && s !== 'done' && s !== 'tombstone'
}

const NON_BLOCKING_RELATIONS = new Set(['relates-to', 'related', 'related-to', 'relates'])

/** True unless the link is an explicit non-blocking related link. Missing types stay blocking for compatibility. */
export function isBlockingDependency(dep: DependencyLink | null | undefined): boolean {
  if (!dep || typeof dep !== 'object') return false
  const relation = String(dep.dependency_type ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
  if (!relation) return true
  return !NON_BLOCKING_RELATIONS.has(relation)
}

/** Pick ONE dominant attention/status signal for the top of IssueDetailModal. */
export function resolveDominantSignal(detail: DetailResponse): DominantSignal | null {
  const issue = (detail.issue || {}) as Record<string, unknown>
  const rawStatus = typeof issue.status === 'string' ? issue.status.toLowerCase() : 'open'
  const reviews = (detail.peer_reviews || []) as PeerReviewItem[]
  const blockedBy = (detail.blocked_by || []) as DependencyLink[]

  const latestReview = reviews[0]
  if (
    latestReview &&
    latestReview.verdict?.toUpperCase() === 'HOLD' &&
    !(latestReview as { expired?: boolean }).expired &&
    rawStatus !== 'closed'
  ) {
    const firstBlocker = meaningfulHoldBlocker(latestReview)
    return {
      tone: 'risk',
      badge: 'Peer review HOLD',
      headline: firstBlocker,
      detail: latestReview.reviewer ? `Reviewed by ${latestReview.reviewer}` : undefined,
    }
  }

  const openBlockers = blockedBy.filter((dep) => isBlockingDependency(dep) && isOpenStatus(dep.status))
  if (openBlockers.length > 0 && rawStatus !== 'closed') {
    const top = openBlockers[0]
    return {
      tone: 'warn',
      badge: openBlockers.length === 1 ? 'Blocked by 1 dep' : `Blocked by ${openBlockers.length} deps`,
      headline: top.title ? `${top.id} · ${top.title}` : top.id,
      detail: openBlockers.length > 1 ? `+${openBlockers.length - 1} more open blocker(s)` : undefined,
    }
  }

  if (rawStatus === 'blocked') {
    return {
      tone: 'warn',
      badge: 'Blocked',
      headline: 'Marked blocked — inspect latest comments or unblock dependencies.',
    }
  }

  if (rawStatus === 'closed') {
    const reason =
      typeof issue.close_reason === 'string' && issue.close_reason.trim()
        ? issue.close_reason.trim()
        : 'Closed'
    return {
      tone: 'live',
      badge: 'Closed',
      headline: reason,
    }
  }

  if (rawStatus === 'deferred') {
    return {
      tone: 'muted',
      badge: 'Deferred',
      headline: 'Parked outside the active queue.',
    }
  }

  if (rawStatus === 'in_progress') {
    const owner = typeof issue.assignee === 'string' ? issue.assignee.trim() : ''
    return {
      tone: 'live',
      badge: 'In progress',
      headline: owner ? `Claimed by ${owner}` : 'Active work in progress',
    }
  }

  return null
}

/** Infer the short repo hint from a Bead's metadata, labels, or configured workspace list. */
export function resolveIssueRepoHint(detail: DetailResponse, knownRepos: string[] = []): string {
  const issue = (detail.issue || {}) as Record<string, unknown>
  const meta =
    issue.metadata && typeof issue.metadata === 'object'
      ? (issue.metadata as Record<string, unknown>)
      : {}
  if (typeof meta.repo === 'string' && meta.repo.trim()) {
    return meta.repo.trim()
  }
  const labels = Array.isArray(issue.labels) ? (issue.labels as string[]) : []
  for (const label of labels) {
    if (label.startsWith('repo:')) return label.slice(5).trim()
    if (label.startsWith('owner:')) return label.slice(6).trim()
  }
  const candidates = knownRepos.map((r) => r.trim()).filter(Boolean)
  if (candidates.length > 0) {
    const haystack = `${String(issue.title || '')} ${labels.join(' ')}`.toLowerCase()
    for (const candidate of candidates) {
      if (haystack.includes(candidate.toLowerCase())) return candidate
    }
  }
  return ''
}

function clipText(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  return `${clean.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

/** Build a compact, budgeted continuation draft for injecting into a session composer (never auto-sent). */
export function buildContinuationDraft(
  detail: DetailResponse,
  mode: ContinuationMode,
  maxChars = 2800,
  knownRepos: string[] = [],
): string {
  const metaMode = CONTINUATION_MODES.find((m) => m.id === mode) || CONTINUATION_MODES[0]
  const issue = (detail.issue || {}) as Record<string, unknown>
  const id = typeof issue.id === 'string' ? issue.id : ''
  const title = typeof issue.title === 'string' ? issue.title.trim() : ''
  const status = typeof issue.status === 'string' ? issue.status : 'open'
  const priority = typeof issue.priority === 'number' ? `P${issue.priority}` : ''
  const owner = typeof issue.assignee === 'string' ? issue.assignee.trim() : ''
  const repo = resolveIssueRepoHint(detail, knownRepos)

  const lines: string[] = [metaMode.instruction, '', '## Bead']
  lines.push(`- ID: ${id}${title ? ` — ${title}` : ''}`)
  const statusBits = [status, priority, owner ? `owner: ${owner}` : '', repo ? `repo: ${repo}` : ''].filter(Boolean)
  if (statusBits.length > 0) lines.push(`- State: ${statusBits.join(' · ')}`)

  if (typeof issue.description === 'string' && issue.description.trim()) {
    lines.push('', '## Goal & context', clipText(issue.description, 650))
  }

  if (typeof issue.acceptance_criteria === 'string' && issue.acceptance_criteria.trim()) {
    lines.push('', '## Acceptance criteria', clipText(issue.acceptance_criteria, 400))
  }

  const openBlockers = ((detail.blocked_by || []) as DependencyLink[]).filter(
    (d) => isBlockingDependency(d) && isOpenStatus(d.status),
  )
  if (openBlockers.length > 0) {
    lines.push('', '## Open blockers')
    for (const dep of openBlockers.slice(0, 5)) {
      lines.push(`- ${dep.id}${dep.title ? `: ${dep.title}` : ''} (${dep.status || 'open'})`)
    }
  }

  const latestHold = (detail.peer_reviews || []).find(
    (rev) => rev.verdict?.toUpperCase() === 'HOLD' && !(rev as { expired?: boolean }).expired,
  )
  if (latestHold) {
    lines.push('', '## Active peer-review HOLD')
    const summary = (latestHold.summary || '').trim()
    if (summary && !PASS_LINE_RE.test(summary)) lines.push(`- Summary: ${clipText(summary, 220)}`)
    for (const b of meaningfulHoldBlockers(latestHold).slice(0, 3)) {
      lines.push(`- Blocker: ${clipText(b, 180)}`)
    }
  }

  const evidence = extractEvidenceLinks(detail, 5)
  if (evidence.length > 0) {
    lines.push('', '## Evidence & PRs')
    for (const link of evidence) {
      lines.push(`- ${link.label}: ${link.url}`)
    }
  }

  const recentComments = [...(detail.comments || [])].reverse().slice(0, 3)
  if (recentComments.length > 0) {
    lines.push('', '## Latest comments')
    for (const c of recentComments) {
      const who = c.author_label || c.author || 'unknown'
      const body = clipText((c.text || '').replace(/\s+/g, ' '), 220)
      if (body) lines.push(`- ${who}: ${body}`)
    }
  }

  const full = lines.join('\n')
  return full.length > maxChars ? `${full.slice(0, maxChars - 20).trimEnd()}\n… [draft truncated]` : full
}

/** Compute Prev/Next neighbors for Alt+Up/Down stepping within the active filtered list. */
export function computeStepNeighbors(issueIds: string[], activeId: string | null): StepNeighbors {
  if (!activeId || issueIds.length === 0) {
    return { prevId: null, nextId: null, index: -1, total: issueIds.length }
  }
  const index = issueIds.indexOf(activeId)
  if (index < 0) {
    return { prevId: null, nextId: null, index: -1, total: issueIds.length }
  }
  return {
    prevId: index > 0 ? issueIds[index - 1] : null,
    nextId: index < issueIds.length - 1 ? issueIds[index + 1] : null,
    index,
    total: issueIds.length,
  }
}

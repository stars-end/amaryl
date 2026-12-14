import type { BeadActionKind, BeadActionParams, IntentItem, LeadRow } from '../types.ts'

export const BEAD_PRIORITIES = [0, 1, 2, 3] as const
export const DETAIL_COMMENT_PREVIEW_LIMIT = 25

/** Build the exact JSON body hashed by server WebAuthn challenge verification. */
export function buildBeadActionCanonicalPayload(params: BeadActionParams): Record<string, unknown> {
  const action = params.action
  const expectedRev = (params.expected_updated_at || '').trim()
  const extra: Record<string, unknown> = {}
  if (expectedRev) extra.expected_updated_at = expectedRev
  if (params.force) extra.force = true

  if (action === 'comment') {
    return { action, body: (params.body || '').trim(), ...extra }
  }
  if (action === 'set_priority') {
    return { action, priority: params.priority ?? null, ...extra }
  }
  if (action === 'dispatch_to_lead') {
    return {
      action,
      lead: (params.lead || '').trim(),
      body: (params.body || params.reason || '').trim(),
      ...extra,
    }
  }
  return { action, reason: (params.reason || '').trim(), ...extra }
}

export function resolveDefaultLeadForIntent(
  intent: Pick<IntentItem, 'repo'>,
  leads: LeadRow[],
): string {
  if (leads.length === 0) return ''
  const repo = (intent.repo || '').trim().toLowerCase()
  if (repo) {
    const matched = leads.find((row) => {
      const candidates = [row.repo, row.slug, row.lead, ...(row.aliases || [])]
        .filter((v): v is string => Boolean(v && v.trim()))
        .map((v) => v.trim().toLowerCase())
      return candidates.some((c) => c === repo || c.includes(repo) || repo.includes(c))
    })
    if (matched) return (matched.lead || matched.slug || '').trim()
  }
  const preferred = leads.find((row) => Boolean(row.default)) || leads[0]
  return (preferred.lead || preferred.slug || '').trim()
}

export function sliceIssueComments<T>(
  comments: readonly T[],
  expanded: boolean,
  limit = DETAIL_COMMENT_PREVIEW_LIMIT,
): { visible: T[]; hiddenCount: number } {
  if (expanded || comments.length <= limit) {
    return { visible: [...comments], hiddenCount: 0 }
  }
  return {
    visible: comments.slice(0, limit),
    hiddenCount: Math.max(0, comments.length - limit),
  }
}

export function formatBeadActionToast(
  action: BeadActionKind,
  issueId: string,
  extra?: { priority?: number; lead?: string },
): string {
  switch (action) {
    case 'comment':
      return `Added comment to ${issueId}.`
    case 'close':
      return `Closed ${issueId}.`
    case 'reopen':
      return `Reopened ${issueId}.`
    case 'unclaim':
      return `Unclaimed ${issueId}.`
    case 'set_priority':
      return `Set ${issueId} to P${extra?.priority ?? '?'}.`
    case 'park':
      return `Parked ${issueId}.`
    case 'defer':
      return `Deferred ${issueId}.`
    case 'dispatch_to_lead':
      return `Dispatched ${issueId} to ${extra?.lead || 'lead'}.`
  }
}

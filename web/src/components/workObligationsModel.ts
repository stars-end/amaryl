import type { WorkEntry, WorkObligationOwner } from '../types'

export type WorkLaneTone = 'stuck' | 'in_flight' | 'shipped'

export interface WorkObligation {
  /** Desired outcome of the work item (the Bead title when present). */
  outcome: string
  /** Current responsible owner for the next step. */
  owner: WorkObligationOwner
  /** Last meaningful progress timestamp (ISO), null when the payload has none. */
  lastProgressAt: string | null
  /** Next required transition to move the outcome forward. */
  nextTransition: string
  /** True when the next step needs an explicit founder decision. */
  founderDecisionNeeded: boolean
  /** Short description of the decision when one is needed. */
  founderDecision: string | null
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Turn existing board/gate/alert evidence on a work row into an outcome obligation:
 * desired outcome, responsible owner, last progress, next transition and any founder
 * decision. No new storage: every field comes from the row Amaryl already serves.
 */
export function deriveWorkObligation(entry: WorkEntry, tone: WorkLaneTone): WorkObligation {
  const why = asText(entry.why)
  const whyLow = why.toLowerCase()
  const status = asText(entry.issue.status).toLowerCase()
  const labels = (entry.issue.labels || []).map((label) => String(label).toLowerCase())
  const meta =
    entry.issue.metadata && typeof entry.issue.metadata === 'object'
      ? (entry.issue.metadata as Record<string, unknown>)
      : {}
  const prPresent = Boolean(
    entry.issue.pr_url ||
      entry.issue.pr_number !== null && entry.issue.pr_number !== undefined ||
      meta.pr_url ||
      meta.pr_number !== null && meta.pr_number !== undefined,
  )
  const needsFounder =
    entry.issue.needs_founder === true ||
    meta.needs_founder === true ||
    whyLow.startsWith('waiting on you') ||
    whyLow.includes('founder') ||
    labels.includes('needs') ||
    labels.includes('human')
  const outcome = asText(entry.issue.title) || entry.issue.id
  let owner: WorkObligationOwner = 'Worker'
  let nextTransition = 'Worker to make progress'
  if (needsFounder) {
    owner = 'Founder'
    nextTransition = 'Founder decision required'
  } else if (tone === 'shipped') {
    owner = 'Release'
    nextTransition = 'Outcome shipped; verify release and close out'
  } else if (tone === 'stuck') {
    if (prPresent || whyLow.includes('ci') || whyLow.includes('merge') || status.includes('review')) {
      owner = 'GitHub'
      nextTransition = 'CI or merge queue to advance the pull request'
    } else if (whyLow.includes('blocked') || whyLow.includes('depend') || whyLow.includes('gate')) {
      owner = 'Lead'
      nextTransition = 'Lead to unblock the dependency or gate'
    } else if (whyLow.startsWith('idle') || whyLow.includes('lease')) {
      owner = 'Worker'
      nextTransition = 'Worker to resume or release the claim'
    } else {
      owner = 'Lead'
      nextTransition = 'Lead to triage the stalled item'
    }
  } else if (prPresent || status.includes('review') || status.includes('merge')) {
    owner = 'GitHub'
    nextTransition = 'Pull request checks and merge to complete'
  } else if (status.includes('blocked') || whyLow.includes('waiting')) {
    owner = 'Lead'
    nextTransition = 'Lead to clear the wait'
  } else {
    owner = 'Worker'
    nextTransition = 'Worker to open or update the pull request'
  }
  return {
    outcome,
    owner,
    lastProgressAt: entry.at ?? null,
    nextTransition,
    founderDecisionNeeded: needsFounder,
    founderDecision: needsFounder ? why || 'Founder decision required' : null,
  }
}

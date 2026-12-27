/**
 * Read-only strategy discovery for the Issues surface.
 *
 * Strategy continuity lives in native Beads records, not in a second store:
 *   - a home is labeled `strategy-home` plus exactly one domain label
 *   - a retained topic (independent ad-hoc) is labeled `strategy-topic` plus one domain label
 *
 * This module only classifies what the board payload carries. It never guesses a
 * missing domain, never picks one of two homes, and never launches a session.
 */
import type { ClosedItem, CompactIssue, DependencyLink, DetailResponse } from '../../types.ts'

export const STRATEGY_HOME_LABEL = 'strategy-home'
export const STRATEGY_TOPIC_LABEL = 'strategy-topic'
export const STRATEGY_ARCHIVED_LABEL = 'strategy-archived'
export const STRATEGY_UNAVAILABLE_LABEL = 'strategy-unavailable'
export const STRATEGY_OPTED_OUT_LABEL = 'strategy-opted-out'
export const STRATEGY_UNBOUND_LABEL = 'strategy-unbound'

/** Labels that describe strategy state rather than naming a domain. */
const RESERVED_LABELS = new Set([
  STRATEGY_HOME_LABEL,
  STRATEGY_TOPIC_LABEL,
  STRATEGY_ARCHIVED_LABEL,
  STRATEGY_UNAVAILABLE_LABEL,
  STRATEGY_OPTED_OUT_LABEL,
  STRATEGY_UNBOUND_LABEL,
])

/** Non-blocking Beads graph links that can point a retained topic at a decision. */
const RELATED_RELATIONS = new Set(['relates-to', 'related', 'related-to', 'relates'])

/** A home with no update in this many days is surfaced as stale, never as fresh. */
export const STRATEGY_STALE_DAYS = 14

/** Bound the per-topic detail reads so a large board cannot fan out unbounded requests. */
export const MAX_DETAIL_FETCHES = 24

export type StrategyRecordSource = 'strategy' | 'all_issues' | 'closed' | 'deferred'

export interface StrategyRecord {
  id: string
  title: string
  status: string
  updated_at: string | null
  closed_at: string | null
  labels: string[]
  source: StrategyRecordSource
}

export interface StrategyInput {
  issues?: readonly CompactIssue[]
  closed?: ReadonlyArray<ClosedItem & { labels?: string[] }>
  deferred?: readonly CompactIssue[]
  /** Durable all-status strategy rows; authoritative over the other arrays. */
  strategy?: readonly CompactIssue[]
}

export type HomeState = 'ready' | 'unknown' | 'ambiguous' | 'duplicate' | 'archived' | 'unavailable' | 'stale'

export interface StrategyHome {
  id: string
  title: string
  status: string
  updated_at: string | null
  closed_at: string | null
  labels: string[]
  domain: string
  domainCandidates: string[]
  state: HomeState
  stateDetail: string
  stale: boolean
}

export type TopicState =
  | 'open'
  | 'closed'
  | 'deferred'
  | 'archived'
  | 'unavailable'
  | 'opted-out'
  | 'unbound'
  | 'ambiguous'

export interface StrategyTopic {
  id: string
  title: string
  status: string
  updated_at: string | null
  closed_at: string | null
  labels: string[]
  domain: string
  domainCandidates: string[]
  state: TopicState
  stateDetail: string
}

export interface StrategyDomainGroup {
  domain: string
  homes: StrategyHome[]
  topics: StrategyTopic[]
  /** Retained topics that are still unresolved (not closed, deferred, archived, unavailable or opted out). */
  openTopicCount: number
  /** The single truthful state of this domain's home selection, or 'none' when no home exists. */
  state: HomeState | 'none'
}

export interface StrategyBoard {
  homes: StrategyHome[]
  topics: StrategyTopic[]
  domains: StrategyDomainGroup[]
  /** Homes that carry no single domain label: kept separate and never guessed into a domain group. */
  unclassifiedHomes: StrategyHome[]
  /** Topics that carry no single domain label: kept separate and never attached to a guessed home. */
  unboundTopics: StrategyTopic[]
  hasAny: boolean
}

export interface LinkedDecision {
  id: string
  title: string
  status: string
  relation: string
  sourceTopicId: string
}

/** Trim, lowercase, and dedupe labels; empty labels are dropped. */
export function normalizeLabels(labels: readonly unknown[] | null | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of labels || []) {
    const value = String(raw ?? '').trim().toLowerCase()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

export function hasStrategyLabel(labels: readonly unknown[] | null | undefined, label: string): boolean {
  return normalizeLabels(labels).includes(label)
}

/** True when a record carries any strategy label (used by the Issues strategy-only filter). */
export function isStrategyIssue(issue: Pick<CompactIssue, 'labels'> | null | undefined): boolean {
  if (!issue) return false
  const labels = normalizeLabels(issue.labels)
  return labels.includes(STRATEGY_HOME_LABEL) || labels.includes(STRATEGY_TOPIC_LABEL)
}

/** Domain candidates are every label that does not describe strategy state. */
export function domainCandidates(labels: readonly unknown[] | null | undefined): string[] {
  return normalizeLabels(labels).filter((label) => !RESERVED_LABELS.has(label))
}

function isoOrNull(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || null
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Merge the board's issue arrays into one record per id. A record that appears in
 * both `all_issues` and `closed` keeps both sets of labels and its closed_at.
 */
export function collectStrategyRecords(input: StrategyInput): StrategyRecord[] {
  const byId = new Map<string, StrategyRecord>()
  const add = (row: Partial<CompactIssue> & { id?: unknown; labels?: unknown }, source: StrategyRecordSource, statusOverride?: string) => {
    const id = String(row.id ?? '').trim()
    if (!id) return
    const labels = normalizeLabels(row.labels as readonly unknown[] | undefined)
    const status = String(statusOverride ?? row.status ?? '').trim().toLowerCase()
    const updated = isoOrNull(row.updated_at)
    const closedAt = isoOrNull(row.closed_at)
    const existing = byId.get(id)
    if (!existing) {
      byId.set(id, {
        id,
        title: String(row.title ?? '').trim(),
        status,
        updated_at: updated,
        closed_at: closedAt,
        labels,
        source,
      })
      return
    }
    for (const label of labels) {
      if (!existing.labels.includes(label)) existing.labels.push(label)
    }
    if (!existing.title && row.title) existing.title = String(row.title).trim()
    if (!existing.status && status) existing.status = status
    if (!existing.updated_at && updated) existing.updated_at = updated
    if (!existing.closed_at && closedAt) existing.closed_at = closedAt
  }
  for (const item of input.strategy || []) add(item, 'strategy')
  for (const issue of input.issues || []) add(issue, 'all_issues')
  for (const item of input.closed || []) add({ ...item, status: 'closed' }, 'closed', 'closed')
  for (const item of input.deferred || []) add(item, 'deferred')
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id))
}

function homeStateDetail(state: HomeState, domain: string, candidates: string[]): string {
  switch (state) {
    case 'unknown':
      return 'The home has no domain label, so no domain is selected.'
    case 'ambiguous':
      return `The home has more than one candidate domain label (${candidates.join(', ')}), so no domain is selected.`
    case 'duplicate':
      return `More than one strategy home is labeled for ${domain}; none is chosen automatically.`
    case 'archived':
      return `The strategy home for ${domain} is archived.`
    case 'unavailable':
      return `The strategy home for ${domain} is deferred or marked unavailable.`
    case 'stale':
      return `The strategy home for ${domain} has no recent update; confirm it is current.`
    default:
      return `The strategy home for ${domain} is available.`
  }
}

/** Classify every `strategy-home` record; duplicate or unlabeled homes stay distinct and are never picked. */
export function buildStrategyHomes(records: readonly StrategyRecord[], nowMs = Date.now()): StrategyHome[] {
  const homeRecords = records.filter((record) => record.labels.includes(STRATEGY_HOME_LABEL))
  const candidatesById = new Map<string, string[]>()
  const domainCounts = new Map<string, number>()
  for (const record of homeRecords) {
    const candidates = domainCandidates(record.labels)
    candidatesById.set(record.id, candidates)
    if (candidates.length === 1) {
      domainCounts.set(candidates[0], (domainCounts.get(candidates[0]) || 0) + 1)
    }
  }
  const homes: StrategyHome[] = []
  for (const record of homeRecords) {
    const candidates = candidatesById.get(record.id) || []
    const domain = candidates.length === 1 ? candidates[0] : ''
    const status = record.status.toLowerCase()
    let state: HomeState = 'ready'
    if (record.labels.includes(STRATEGY_UNAVAILABLE_LABEL)) state = 'unavailable'
    else if (record.labels.includes(STRATEGY_ARCHIVED_LABEL) || status === 'tombstone') state = 'archived'
    else if (candidates.length === 0) state = 'unknown'
    else if (candidates.length > 1) state = 'ambiguous'
    else if ((domainCounts.get(domain) || 0) > 1) state = 'duplicate'
    else if (['deferred', 'unavailable'].includes(status)) state = 'unavailable'
    else if (!['closed', 'done', 'archived'].includes(status)) {
      // Only a non-closed home can be stale; a closed strategy-home is the stable anchor.
      const ms = parseMs(record.updated_at)
      if (ms === null || nowMs - ms > STRATEGY_STALE_DAYS * 86_400_000) state = 'stale'
    }
    homes.push({
      id: record.id,
      title: record.title,
      status: record.status,
      updated_at: record.updated_at,
      closed_at: record.closed_at,
      labels: record.labels,
      domain,
      domainCandidates: candidates,
      state,
      stateDetail: homeStateDetail(state, domain, candidates),
      stale: state === 'stale',
    })
  }
  homes.sort((a, b) => (a.domain || '~').localeCompare(b.domain || '~') || a.id.localeCompare(b.id))
  return homes
}

function topicStateDetail(state: TopicState, domain: string): string {
  switch (state) {
    case 'closed':
      return 'Retained topic is closed.'
    case 'deferred':
      return 'Retained topic is deferred.'
    case 'archived':
      return 'Retained topic is archived.'
    case 'unavailable':
      return 'Retained topic is marked unavailable.'
    case 'opted-out':
      return 'Retained topic is opted out.'
    case 'unbound':
      return domain
        ? `Retained topic is unbound from any strategy home for ${domain}.`
        : 'Retained topic has no domain label, so it is unbound.'
    case 'ambiguous':
      return 'Retained topic has more than one candidate domain label; no domain is selected.'
    default:
      return 'Retained topic is open.'
  }
}

/** Classify every `strategy-topic` record, including closed and deferred retained topics. */
export function buildStrategyTopics(records: readonly StrategyRecord[]): StrategyTopic[] {
  const topics: StrategyTopic[] = []
  for (const record of records) {
    if (!record.labels.includes(STRATEGY_TOPIC_LABEL)) continue
    const candidates = domainCandidates(record.labels)
    const domain = candidates.length === 1 ? candidates[0] : ''
    const status = record.status.toLowerCase()
    let state: TopicState = 'open'
    if (record.labels.includes(STRATEGY_OPTED_OUT_LABEL)) state = 'opted-out'
    else if (record.labels.includes(STRATEGY_UNAVAILABLE_LABEL)) state = 'unavailable'
    else if (record.labels.includes(STRATEGY_ARCHIVED_LABEL)) state = 'archived'
    else if (record.labels.includes(STRATEGY_UNBOUND_LABEL)) state = 'unbound'
    else if (candidates.length === 0) state = 'unbound'
    else if (candidates.length > 1) state = 'ambiguous'
    else if (['closed', 'done'].includes(status)) state = 'closed'
    else if (status === 'tombstone') state = 'archived'
    else if (status === 'deferred') state = 'deferred'
    else if (status === 'archived') state = 'archived'
    else if (status === 'unavailable') state = 'unavailable'
    topics.push({
      id: record.id,
      title: record.title,
      status: record.status,
      updated_at: record.updated_at,
      closed_at: record.closed_at,
      labels: record.labels,
      domain,
      domainCandidates: candidates,
      state,
      stateDetail: topicStateDetail(state, domain),
    })
  }
  topics.sort((a, b) => a.id.localeCompare(b.id))
  return topics
}

function combineHomeState(homes: readonly StrategyHome[]): HomeState | 'none' {
  if (homes.length === 0) return 'none'
  const order: HomeState[] = ['duplicate', 'ambiguous', 'unknown', 'unavailable', 'archived', 'stale', 'ready']
  for (const state of order) {
    if (homes.some((home) => home.state === state)) return state
  }
  return 'ready'
}

/** Build the complete read-only strategy view from the board arrays. */
export function buildStrategyBoard(input: StrategyInput, nowMs = Date.now()): StrategyBoard {
  const records = collectStrategyRecords(input)
  const homes = buildStrategyHomes(records, nowMs)
  const topics = buildStrategyTopics(records)
  const domains = new Map<string, { homes: StrategyHome[]; topics: StrategyTopic[] }>()
  const ensure = (domain: string) => {
    let entry = domains.get(domain)
    if (!entry) {
      entry = { homes: [], topics: [] }
      domains.set(domain, entry)
    }
    return entry
  }
  const unclassifiedHomes: StrategyHome[] = []
  for (const home of homes) {
    if (home.domain) ensure(home.domain).homes.push(home)
    else unclassifiedHomes.push(home)
  }
  const unboundTopics: StrategyTopic[] = []
  for (const topic of topics) {
    if (topic.domain) ensure(topic.domain).topics.push(topic)
    else unboundTopics.push(topic)
  }
  const groups: StrategyDomainGroup[] = Array.from(domains.entries())
    .map(([domain, entry]) => {
      const groupHomes = entry.homes
      const groupTopics = entry.topics
      // A topic for a domain with no home is shown as unbound from any home in the UI;
      // its state stays distinct from a topic with no domain label at all.
      const openTopicCount = groupTopics.filter((topic) => topic.state === 'open').length
      return {
        domain,
        homes: groupHomes,
        topics: groupTopics,
        openTopicCount,
        state: combineHomeState(groupHomes),
      }
    })
    .sort((a, b) => a.domain.localeCompare(b.domain))
  return {
    homes,
    topics,
    domains: groups,
    unclassifiedHomes,
    unboundTopics,
    hasAny: homes.length > 0 || topics.length > 0,
  }
}

function normalizeRelation(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/_/g, '-')
}

/**
 * Non-blocking related links from an existing detail read. Blocking links and
 * links with no explicit relation type are skipped rather than inferred.
 */
export function linkedDecisionsFromDetail(
  detail: DetailResponse | null | undefined,
  sourceTopicId = '',
): LinkedDecision[] {
  if (!detail) return []
  const rows: DependencyLink[] = [...(detail.blocked_by || []), ...(detail.blocks || [])]
  const seen = new Set<string>()
  const out: LinkedDecision[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const id = String(row.id ?? '').trim()
    if (!id || id === sourceTopicId || seen.has(id)) continue
    const relation = normalizeRelation(row.dependency_type)
    if (!RELATED_RELATIONS.has(relation)) continue
    seen.add(id)
    out.push({
      id,
      title: String(row.title ?? '').trim() || id,
      status: String(row.status ?? '').trim(),
      relation,
      sourceTopicId,
    })
  }
  out.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
  return out
}

/** Human labels for truthful state display. */
export function homeStateLabel(state: HomeState | 'none'): string {
  switch (state) {
    case 'ready':
      return 'Available'
    case 'unknown':
      return 'Unknown domain'
    case 'ambiguous':
      return 'Ambiguous domain'
    case 'duplicate':
      return 'Duplicate homes'
    case 'archived':
      return 'Archived'
    case 'unavailable':
      return 'Unavailable'
    case 'stale':
      return 'Stale'
    default:
      return 'No home'
  }
}

export function topicStateLabel(state: TopicState): string {
  switch (state) {
    case 'open':
      return 'Open'
    case 'closed':
      return 'Closed'
    case 'deferred':
      return 'Deferred'
    case 'archived':
      return 'Archived'
    case 'unavailable':
      return 'Unavailable'
    case 'opted-out':
      return 'Opted out'
    case 'unbound':
      return 'Unbound'
    case 'ambiguous':
      return 'Ambiguous domain'
  }
}

/**
 * Accessible resume instruction by domain name only. It distinguishes using the
 * same native chat from recovering shared state in a fresh chat, and never claims
 * to launch a desktop app or prove a session is active.
 */
export function resumeGuidance(domain: string, state: HomeState | 'none' = 'ready'): string {
  const name = String(domain || '').trim() || 'this domain'
  const home = `Beads home for ${name}`
  let caveat = ''
  switch (state) {
    case 'duplicate':
      caveat = `Multiple strategy homes are labeled for ${name}; resolve the duplicate in Beads before resuming. `
      break
    case 'ambiguous':
      caveat = `The home for ${name} has more than one candidate domain label; no home is selected. `
      break
    case 'unknown':
      caveat = `The home for ${name} has no domain label; no home is selected. `
      break
    case 'archived':
      caveat = `The home for ${name} is archived. `
      break
    case 'unavailable':
      caveat = `The home for ${name} is deferred or marked unavailable. `
      break
    case 'stale':
      caveat = `The home for ${name} has no recent update; confirm it is current. `
      break
    case 'none':
      caveat = `No strategy home is configured for ${name}. `
      break
    default:
      break
  }
  return `${caveat}Resume ${name}: if this chat is the same native chat, continue there. Otherwise open a fresh chat and recover the shared state from the ${home}. This page does not launch a desktop app or prove that a session is active.`
}

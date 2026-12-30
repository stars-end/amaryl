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

/** Decision chips for a topic exclude strategy-home records: homes are shown as homes, not decisions. */
export function decisionLinksForTopic(
  detail: DetailResponse | null | undefined,
  sourceTopicId: string,
  board?: StrategyBoard | null,
): LinkedDecision[] {
  const homeIds = new Set((board?.homes || []).map((home) => home.id))
  return linkedDecisionsFromDetail(detail, sourceTopicId).filter((link) => !homeIds.has(link.id))
}

/** 1-based human revision label for a chronological comment index (display only; coverage stays index-based). */
export function formatStrategyRevision(commentIndex: number): string {
  const index = Number.isFinite(commentIndex) && commentIndex >= 0 ? Math.floor(commentIndex) : 0
  return `#${index + 1}`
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

// ---------------------------------------------------------------------------
// Shared strategy discussion wire format and read-only reader model
// ---------------------------------------------------------------------------

export const STRATEGY_CAPTURE_MARKER = 'STRATEGY_CAPTURE'
export const STRATEGY_SYNTHESIS_MARKER = 'STRATEGY_SYNTHESIS'
export const STRATEGY_BINDING_MARKER = 'STRATEGY_BINDING'

export const CAPTURE_POSITIONS = ['agree', 'amend', 'object', 'uncertain'] as const
export type CapturePosition = (typeof CAPTURE_POSITIONS)[number] | 'unknown'

export interface StrategyRawComment {
  id?: string
  author?: string
  author_label?: string
  created_at?: string | null
  text?: string
}

export interface StrategyCapture {
  kind: 'capture'
  commentIndex: number
  captureKey: string
  actor: string
  model: string
  position: CapturePosition
  summary: string
  evidence: string[]
  openQuestion: string
  uncertainty: string
  founderDirection: string
  malformed: boolean
  missingFields: string[]
  createdAt: string
}

export interface StrategySynthesis {
  kind: 'synthesis'
  commentIndex: number
  synthesisKey: string
  actor: string
  model: string
  through: number | null
  throughRaw: string
  summary: string
  evidence: string[]
  openQuestion: string
  malformed: boolean
  missingFields: string[]
  createdAt: string
}

export type StrategyDiscussionEntry = StrategyCapture | StrategySynthesis

export type SynthesisCoverageStatus = 'ok' | 'missing' | 'malformed' | 'out-of-range' | 'non-positive'

export interface SynthesisCoverage {
  through: number | null
  priorCommentCount: number
  status: SynthesisCoverageStatus
  coveredCaptureIndices: number[]
  uncoveredCaptureIndices: number[]
  note: string
  warning: string
}

export interface ParticipatingHome {
  id: string
  name: string
  domain: string
  title: string
  status: string
  relation: string
  matched: boolean
  state: HomeState | null
}

export interface StrategyOpenQuestion {
  text: string
  sourceKind: 'capture' | 'synthesis'
  commentIndex: number
  actor: string
}

export interface StrategyEvidenceEntry {
  text: string
  sourceKind: 'capture' | 'synthesis'
  commentIndex: number
  actor: string
}

export interface ParsedStrategyComments {
  entries: StrategyDiscussionEntry[]
  captures: StrategyCapture[]
  syntheses: StrategySynthesis[]
  ignoredCommentCount: number
  unknownMarkerCount: number
  bindingMarkerCount: number
  malformedCount: number
}

export interface StrategyDiscussionModel {
  topicId: string
  entries: StrategyDiscussionEntry[]
  captures: StrategyCapture[]
  syntheses: StrategySynthesis[]
  latestSynthesis: StrategySynthesis | null
  earlierSyntheses: StrategySynthesis[]
  latestCoverage: SynthesisCoverage | null
  coveredCaptureIndices: number[]
  incrementalCaptures: StrategyCapture[]
  dissentCaptures: StrategyCapture[]
  positionCounts: Record<CapturePosition, number>
  openQuestions: StrategyOpenQuestion[]
  evidence: StrategyEvidenceEntry[]
  ignoredCommentCount: number
  unknownMarkerCount: number
  bindingMarkerCount: number
  malformedCount: number
  hasData: boolean
  noSynthesisYet: boolean
  noCapturesYet: boolean
  participatingHomes: ParticipatingHome[]
  isShared: boolean
  topicDomain: string
  resumeDomains: string[]
}

export interface StrategyDiscussionInput {
  topicId: string
  detail?: DetailResponse | null
  comments?: readonly StrategyRawComment[] | null
  labels?: readonly unknown[] | null
  board?: StrategyBoard | null
}

function firstNonEmptyLine(text: unknown): string {
  const lines = String(text ?? '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/** True for a comment whose first non-empty line is a STRATEGY_* marker block. */
export function isStrategyMarkerComment(text: unknown): boolean {
  const first = firstNonEmptyLine(text)
  return /^STRATEGY_[A-Z0-9_]+$/.test(first)
}

function stripBindingBlocks(text: string): string {
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    if (/^\s*STRATEGY_BINDING\b/.test(line)) {
      skipping = true
      continue
    }
    if (skipping) {
      if (!line.trim()) skipping = false
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** Key names that must never have their values displayed on a strategy record. */
const SENSITIVE_KEY_SOURCE = String.raw`(?:api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|refresh[_-]?token|access[_-]?token|id[_-]?token|session_id|session|binding|locator|root_ref|owner_session|authorization|cookie|password|passwd|credential|secret|token|auth|ref)`

const SENSITIVE_METADATA_KEY_TOKENS = new Set([
  'session',
  'sessions',
  'binding',
  'bindings',
  'locator',
  'locators',
  'token',
  'tokens',
  'secret',
  'secrets',
  'password',
  'passwd',
  'credential',
  'credentials',
  'auth',
  'authorization',
  'cookie',
  'cookies',
  'ref',
  'refs',
  'apikey',
  'accesskey',
  'privatekey',
  'rootref',
])

const REDACTED_METADATA_VALUE = '[redacted]'

/** True when a metadata key names a credential, session, binding, locator or ref-like value. */
export function isSensitiveMetadataKey(key: unknown): boolean {
  const raw = String(key ?? '').trim()
  if (!raw) return false
  const tokens = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (tokens.some((token) => SENSITIVE_METADATA_KEY_TOKENS.has(token))) return true
  const compact = tokens.join('')
  return /(?:session|binding|locator|token|secret|password|passwd|credential|authorization|rootref|apikey|accesskey|privatekey)/.test(
    compact,
  )
}

const QUOTED_KEY_QUOTED_VALUE_RE = new RegExp(
  String.raw`(["'])(${SENSITIVE_KEY_SOURCE})\1(\s*[:=]\s*)((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))`,
  'gi',
)
const QUOTED_KEY_BARE_VALUE_RE = new RegExp(
  String.raw`(["'])(${SENSITIVE_KEY_SOURCE})\1(\s*[:=]\s*)(?!["'])([^\s,;"'}\]]+)`,
  'gi',
)
const BARE_KEY_QUOTED_VALUE_RE = new RegExp(
  String.raw`\b(${SENSITIVE_KEY_SOURCE})(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')`,
  'gi',
)
const BARE_KEY_BARE_VALUE_RE = new RegExp(
  String.raw`\b(${SENSITIVE_KEY_SOURCE})(\s*[:=]\s*)(?!["'])([^\s,;"'}\]]+)`,
  'gi',
)

function quotedValueQuote(value: string): string {
  return value.startsWith("'") ? "'" : '"'
}

function redactSensitiveTextOnce(text: string): string {
  let out = stripBindingBlocks(text)
  out = out.replace(/\b(?:op|vault|secret|keychain):\/\/[^\s,;)"']+/gi, '[redacted-locator]')
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[redacted]@')
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/gi, '[redacted-token]')
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gi, '[redacted-token]')
  out = out.replace(/\bAKIA[0-9A-Z]{12,}\b/g, '[redacted-token]')
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/gi, '[redacted-token]')
  // Quoted JSON/JS-style keys with quoted values, e.g. "session_id":"..." or 'root_ref': '...'.
  out = out.replace(QUOTED_KEY_QUOTED_VALUE_RE, (_match, quote, key, sep, value) => {
    const valueQuote = quotedValueQuote(value)
    return `${quote}${key}${quote}${sep}${valueQuote}[redacted]${valueQuote}`
  })
  // Quoted keys with an unquoted value, e.g. {"session_id": abc123}.
  out = out.replace(
    QUOTED_KEY_BARE_VALUE_RE,
    (_match, quote, key, sep) => `${quote}${key}${quote}${sep}[redacted]`,
  )
  // Unquoted keys with a quoted value, e.g. root_ref: "..." or token: '...'.
  out = out.replace(BARE_KEY_QUOTED_VALUE_RE, (_match, key, sep, value) => {
    const valueQuote = quotedValueQuote(value)
    return `${key}${sep}${valueQuote}[redacted]${valueQuote}`
  })
  // Bare key/value pairs, e.g. token=... or session_id: ....
  out = out.replace(BARE_KEY_BARE_VALUE_RE, (_match, key, sep) => `${key}${sep}[redacted]`)
  out = out.replace(/(^|[\s(])(?:\/(?:home|Users|content|private|var|root)\/)[^\s)]+/g, '$1[redacted-path]')
  out = out.replace(/\b[a-z]:\\users\\[^\s)]+/gi, '[redacted-path]')
  out = out.replace(/\bses_[A-Za-z0-9_-]+/gi, '[redacted-session]')
  out = out.replace(/\bSTRATEGY_BINDING\b/gi, '[redacted]')
  return out.trim()
}
/** Redact session-like tokens, binding locators, sensitive keys and credential-shaped values from display text. */
export function redactSensitiveText(value: unknown): string {
  let text = String(value ?? '')
  for (let pass = 0; pass < 3; pass += 1) {
    const next = redactSensitiveTextOnce(text)
    if (next === text) break
    text = next
  }
  return text
}

function redactMetadataNode(value: unknown, depth: number): unknown {
  if (depth > 8) return REDACTED_METADATA_VALUE
  if (typeof value === 'string') return redactSensitiveText(value)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => redactMetadataNode(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSensitiveMetadataKey(key) ? REDACTED_METADATA_VALUE : redactMetadataNode(item, depth + 1)
  }
  return out
}

/** Safe display string for strategy metadata: sensitive keys (including nested objects) never render values. */
export function sanitizeStrategyMetadataValue(key: unknown, value: unknown): string {
  if (isSensitiveMetadataKey(key)) return REDACTED_METADATA_VALUE
  if (typeof value === 'string') return sanitizeStrategyCommentText(value)
  if (value === null || value === undefined) return ''
  try {
    return redactSensitiveText(JSON.stringify(redactMetadataNode(value, 0)))
  } catch {
    return REDACTED_METADATA_VALUE
  }
}

/** Safe text for the generic comments list on strategy records: never expose binding or raw marker blocks. */
export function sanitizeStrategyCommentText(text: unknown): string {
  const raw = String(text ?? '')
  const first = firstNonEmptyLine(raw)
  if (first === STRATEGY_BINDING_MARKER) return 'Strategy binding details are not displayed.'
  if (first === STRATEGY_CAPTURE_MARKER || first === STRATEGY_SYNTHESIS_MARKER) {
    return 'Structured strategy comment — parsed in the shared discussion.'
  }
  if (/^STRATEGY_[A-Z0-9_]+$/.test(first)) return 'Unrecognized strategy metadata omitted.'
  return redactSensitiveText(raw)
}

/** True when labels or comments identify a read-only strategy record. */
export function isStrategyRecord(
  labels: readonly unknown[] | null | undefined,
  comments?: readonly StrategyRawComment[] | null,
): boolean {
  const normalized = normalizeLabels(labels)
  if (normalized.includes(STRATEGY_HOME_LABEL) || normalized.includes(STRATEGY_TOPIC_LABEL)) return true
  return (comments || []).some((comment) => isStrategyMarkerComment(comment?.text))
}

/** True when the record is a strategy-topic (including legacy topics with only marker comments). */
export function isStrategyDiscussionRecord(
  labels: readonly unknown[] | null | undefined,
  comments?: readonly StrategyRawComment[] | null,
): boolean {
  const normalized = normalizeLabels(labels)
  if (normalized.includes(STRATEGY_TOPIC_LABEL)) return true
  // Live strategy-home records carry STRATEGY_CAPTURE comments, but a home is not a discussion topic.
  if (normalized.includes(STRATEGY_HOME_LABEL)) return false
  return (comments || []).some((comment) => {
    const first = firstNonEmptyLine(comment?.text)
    return first === STRATEGY_CAPTURE_MARKER || first === STRATEGY_SYNTHESIS_MARKER
  })
}

function parseMarkerFields(text: unknown): { marker: string; fields: Map<string, string[]> } {
  const lines = String(text ?? '').split(/\r?\n/)
  const firstIndex = lines.findIndex((line) => line.trim().length > 0)
  if (firstIndex < 0) return { marker: '', fields: new Map() }
  const marker = lines[firstIndex].trim()
  const fields = new Map<string, string[]>()
  for (const line of lines.slice(firstIndex + 1)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = /^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(trimmed)
    if (!match) continue
    const key = match[1].toUpperCase()
    const value = match[2].trim()
    const list = fields.get(key) || []
    list.push(value)
    fields.set(key, list)
  }
  return { marker, fields }
}

function scalarField(fields: Map<string, string[]>, key: string): string {
  const values = fields.get(key) || []
  for (const value of values) {
    if (String(value || '').trim()) return redactSensitiveText(value)
  }
  return ''
}

function listField(fields: Map<string, string[]>, key: string): string[] {
  return (fields.get(key) || []).map((value) => redactSensitiveText(value)).filter(Boolean)
}

function rawScalar(fields: Map<string, string[]>, key: string): string {
  const values = fields.get(key) || []
  for (const value of values) {
    if (String(value || '').trim()) return String(value).trim()
  }
  return ''
}

function parseCaptureComment(
  commentIndex: number,
  fields: Map<string, string[]>,
  createdAt: string,
): StrategyCapture {
  const missingFields: string[] = []
  const captureKey = scalarField(fields, 'CAPTURE_KEY')
  const actor = scalarField(fields, 'ACTOR')
  const model = scalarField(fields, 'MODEL')
  const positionRaw = rawScalar(fields, 'POSITION').toLowerCase()
  const summary = scalarField(fields, 'SUMMARY')
  if (!captureKey) missingFields.push('CAPTURE_KEY')
  if (!actor) missingFields.push('ACTOR')
  if (!model) missingFields.push('MODEL')
  if (!positionRaw) missingFields.push('POSITION')
  else if (!(CAPTURE_POSITIONS as readonly string[]).includes(positionRaw)) missingFields.push('POSITION (invalid)')
  if (!summary) missingFields.push('SUMMARY')
  const position: CapturePosition = (CAPTURE_POSITIONS as readonly string[]).includes(positionRaw)
    ? (positionRaw as CapturePosition)
    : 'unknown'
  return {
    kind: 'capture',
    commentIndex,
    captureKey,
    actor,
    model,
    position,
    summary,
    evidence: listField(fields, 'EVIDENCE'),
    openQuestion: scalarField(fields, 'OPEN_QUESTION'),
    uncertainty: scalarField(fields, 'UNCERTAINTY'),
    founderDirection: scalarField(fields, 'FOUNDER_DIRECTION'),
    malformed: missingFields.length > 0,
    missingFields,
    createdAt,
  }
}

function parseSynthesisComment(
  commentIndex: number,
  fields: Map<string, string[]>,
  createdAt: string,
): StrategySynthesis {
  const missingFields: string[] = []
  const synthesisKey = scalarField(fields, 'SYNTHESIS_KEY')
  const actor = scalarField(fields, 'ACTOR')
  const model = scalarField(fields, 'MODEL')
  const throughRaw = rawScalar(fields, 'THROUGH')
  const summary = scalarField(fields, 'SUMMARY')
  let through: number | null = null
  if (!throughRaw) {
    missingFields.push('THROUGH')
  } else if (!/^-?\d+$/.test(throughRaw)) {
    missingFields.push('THROUGH (invalid)')
  } else {
    const parsed = Number(throughRaw)
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
      missingFields.push('THROUGH (invalid)')
    } else {
      through = parsed
    }
  }
  if (!synthesisKey) missingFields.push('SYNTHESIS_KEY')
  if (!actor) missingFields.push('ACTOR')
  if (!model) missingFields.push('MODEL')
  if (!summary) missingFields.push('SUMMARY')
  return {
    kind: 'synthesis',
    commentIndex,
    synthesisKey,
    actor,
    model,
    through,
    throughRaw: throughRaw ? redactSensitiveText(throughRaw) : '',
    summary,
    evidence: listField(fields, 'EVIDENCE'),
    openQuestion: scalarField(fields, 'OPEN_QUESTION'),
    malformed: missingFields.length > 0,
    missingFields,
    createdAt,
  }
}

/** Parse chronological detail comments. Only exact marker comments become entries. */
export function parseStrategyComments(comments: readonly StrategyRawComment[] | null | undefined): ParsedStrategyComments {
  const entries: StrategyDiscussionEntry[] = []
  const captures: StrategyCapture[] = []
  const syntheses: StrategySynthesis[] = []
  let ignoredCommentCount = 0
  let unknownMarkerCount = 0
  let bindingMarkerCount = 0
  const list = Array.isArray(comments) ? comments : []
  list.forEach((comment, commentIndex) => {
    const text = String(comment?.text ?? '')
    const { marker, fields } = parseMarkerFields(text)
    const createdAt = typeof comment?.created_at === 'string' ? comment.created_at.trim() : ''
    if (!marker) {
      if (text.trim()) ignoredCommentCount += 1
      return
    }
    if (marker === STRATEGY_CAPTURE_MARKER) {
      const capture = parseCaptureComment(commentIndex, fields, createdAt)
      entries.push(capture)
      captures.push(capture)
      return
    }
    if (marker === STRATEGY_SYNTHESIS_MARKER) {
      const synthesis = parseSynthesisComment(commentIndex, fields, createdAt)
      entries.push(synthesis)
      syntheses.push(synthesis)
      return
    }
    if (marker === STRATEGY_BINDING_MARKER) {
      bindingMarkerCount += 1
      unknownMarkerCount += 1
      return
    }
    if (/^STRATEGY_[A-Z0-9_]+$/.test(marker)) {
      unknownMarkerCount += 1
      return
    }
    ignoredCommentCount += 1
  })
  const malformedCount = entries.filter((entry) => entry.malformed).length
  return { entries, captures, syntheses, ignoredCommentCount, unknownMarkerCount, bindingMarkerCount, malformedCount }
}

/** Compute which captures a synthesis covers, and the truthful coverage note/warning. */
export function synthesisCoverage(
  synthesis: StrategySynthesis,
  captures: readonly StrategyCapture[],
): SynthesisCoverage {
  const priorCommentCount = synthesis.commentIndex
  const allIndices = captures.map((capture) => capture.commentIndex)
  if (synthesis.through === null) {
    const missing = synthesis.missingFields.some((field) => field === 'THROUGH')
    return {
      through: null,
      priorCommentCount,
      status: missing ? 'missing' : 'malformed',
      coveredCaptureIndices: [],
      uncoveredCaptureIndices: allIndices,
      note: 'Coverage unavailable — THROUGH is missing or malformed; all captures are shown as contributions.',
      warning: 'Synthesis THROUGH is missing or malformed; no captures are hidden and all are shown as contributions.',
    }
  }
  const through = synthesis.through
  if (through > priorCommentCount) {
    return {
      through,
      priorCommentCount,
      status: 'out-of-range',
      coveredCaptureIndices: [],
      uncoveredCaptureIndices: allIndices,
      note: `Covers comments through #${through} (out of range: only ${priorCommentCount} prior comments)`,
      warning: `Synthesis THROUGH ${through} exceeds the ${priorCommentCount} prior comments; coverage is unclear, so no captures are hidden and all are shown as contributions.`,
    }
  }
  if (through <= 0) {
    return {
      through,
      priorCommentCount,
      status: 'non-positive',
      coveredCaptureIndices: [],
      uncoveredCaptureIndices: allIndices,
      note: `Covers comments through #${through}`,
      warning:
        priorCommentCount > 0
          ? 'Synthesis THROUGH 0 or less covers no prior comments; all captures are shown as contributions.'
          : '',
    }
  }
  const covered = allIndices.filter((index) => index < through)
  const uncovered = allIndices.filter((index) => index >= through)
  return {
    through,
    priorCommentCount,
    status: 'ok',
    coveredCaptureIndices: covered,
    uncoveredCaptureIndices: uncovered,
    note: `Covers comments through #${through}`,
    warning: '',
  }
}

/** Non-blocking linked strategy homes for a topic, matching board rows for domain names. */
export function participatingHomesFromDetail(
  detail: DetailResponse | null | undefined,
  sourceTopicId: string,
  board?: StrategyBoard | null,
  _topicLabels?: readonly unknown[] | null,
): ParticipatingHome[] {
  const links = linkedDecisionsFromDetail(detail, sourceTopicId)
  if (links.length === 0) return []
  const homes = board?.homes || []
  if (homes.length > 0) {
    const byId = new Map(homes.map((home) => [home.id, home]))
    const matched: ParticipatingHome[] = []
    const seen = new Set<string>()
    for (const link of links) {
      const home = byId.get(link.id)
      if (!home || seen.has(home.id)) continue
      seen.add(home.id)
      matched.push({
        id: home.id,
        name: home.domain || home.title || home.id,
        domain: home.domain,
        title: home.title || link.title,
        status: link.status || home.status,
        relation: link.relation,
        matched: true,
        state: home.state,
      })
    }
    matched.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    return matched
  }
  // Board unavailable: related links cannot be confirmed as strategy homes, so none are guessed.
  return []
}

function pushUnique<T>(out: T[], seen: Set<string>, key: string, value: T): void {
  if (!key || seen.has(key)) return
  seen.add(key)
  out.push(value)
}

/** Build the read-only discussion model: latest synthesis, incremental captures, dissent, history. */
export function buildStrategyDiscussion(input: StrategyDiscussionInput): StrategyDiscussionModel {
  const rawComments = input.comments ?? input.detail?.comments ?? []
  const parsed = parseStrategyComments(rawComments)
  const labels = input.labels ?? ((input.detail?.issue?.labels as unknown[] | undefined) ?? [])
  const participatingHomes = participatingHomesFromDetail(input.detail, input.topicId, input.board, labels)
  const normalizedLabels = normalizeLabels(labels)
  const topicCandidates = domainCandidates(normalizedLabels)
  const topicDomain = topicCandidates.length === 1 ? topicCandidates[0] : ''
  const resumeDomains: string[] = []
  const seenDomains = new Set<string>()
  for (const home of participatingHomes) {
    if (home.domain) pushUnique(resumeDomains, seenDomains, home.domain, home.domain)
  }
  if (resumeDomains.length === 0 && topicDomain) resumeDomains.push(topicDomain)

  const syntheses = [...parsed.syntheses].sort((a, b) => a.commentIndex - b.commentIndex)
  const latestSynthesis = syntheses.length > 0 ? syntheses[syntheses.length - 1] : null
  const earlierSyntheses = syntheses.slice(0, -1)
  const latestCoverage = latestSynthesis ? synthesisCoverage(latestSynthesis, parsed.captures) : null
  const coveredSet = new Set(latestCoverage?.coveredCaptureIndices || [])
  const incrementalCaptures = latestSynthesis
    ? parsed.captures.filter((capture) => !coveredSet.has(capture.commentIndex))
    : [...parsed.captures]
  const dissentCaptures = parsed.captures.filter(
    (capture) => capture.position === 'object' || capture.position === 'amend' || capture.position === 'uncertain',
  )
  const positionCounts: Record<CapturePosition, number> = {
    agree: 0,
    amend: 0,
    object: 0,
    uncertain: 0,
    unknown: 0,
  }
  for (const capture of parsed.captures) positionCounts[capture.position] += 1

  const openQuestions: StrategyOpenQuestion[] = []
  const evidence: StrategyEvidenceEntry[] = []
  const seenQuestions = new Set<string>()
  const seenEvidence = new Set<string>()
  for (const entry of parsed.entries) {
    if (entry.openQuestion) {
      pushUnique(openQuestions, seenQuestions, entry.openQuestion.toLowerCase(), {
        text: entry.openQuestion,
        sourceKind: entry.kind,
        commentIndex: entry.commentIndex,
        actor: entry.actor,
      })
    }
    for (const item of entry.evidence) {
      pushUnique(evidence, seenEvidence, item.toLowerCase(), {
        text: item,
        sourceKind: entry.kind,
        commentIndex: entry.commentIndex,
        actor: entry.actor,
      })
    }
  }

  return {
    topicId: input.topicId,
    entries: parsed.entries,
    captures: parsed.captures,
    syntheses,
    latestSynthesis,
    earlierSyntheses,
    latestCoverage,
    coveredCaptureIndices: latestCoverage?.coveredCaptureIndices || [],
    incrementalCaptures,
    dissentCaptures,
    positionCounts,
    openQuestions,
    evidence,
    ignoredCommentCount: parsed.ignoredCommentCount,
    unknownMarkerCount: parsed.unknownMarkerCount,
    bindingMarkerCount: parsed.bindingMarkerCount,
    malformedCount: parsed.malformedCount,
    hasData: parsed.entries.length > 0,
    noSynthesisYet: syntheses.length === 0,
    noCapturesYet: parsed.captures.length === 0,
    participatingHomes,
    isShared: participatingHomes.length > 1,
    topicDomain,
    resumeDomains,
  }
}

/** Human label for a capture position. Unknown is never treated as agreement. */
export function capturePositionLabel(position: CapturePosition): string {
  switch (position) {
    case 'agree':
      return 'Agree'
    case 'amend':
      return 'Amend'
    case 'object':
      return 'Object'
    case 'uncertain':
      return 'Uncertain'
    default:
      return 'Unknown'
  }
}

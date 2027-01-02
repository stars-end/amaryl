// Unified Priority Inbox data model: pure helpers shared by Home, #/needs and
// the ultrawide right rail. Sections are fixed in order; ask buckets and wait
// order come from lib/inboxModel.ts.
import type {
  AcceptedOutcomeRow,
  AgyMessage,
  OpenCodeMessage,
  ProductScope,
  QueueItem,
  ReviewTarget,
  SoftAlert,
  WidgetEntry,
  WidgetKind,
  WidgetRejection,
  WidgetV1,
} from '../types'
import type { FeedItem } from '../shell/feedModel.ts'
import { partitionInbox } from '../lib/inboxModel.ts'
import { parseArtifactManifest, type ArtifactManifest } from '../lib/artifactsGallery.ts'
import { routeHash } from '../app/route.ts'
import {
  formatTrackStatusWord,
  isProductSummaryStale,
  trackDeepLinkKey,
  trackStatusTone,
} from '../views/homeScopesModel.ts'

export const INBOX_SECTION_ORDER = ['decisions', 'discussions', 'briefings', 'alerts', 'updates'] as const
export type InboxSectionId = (typeof INBOX_SECTION_ORDER)[number]

/**
 * Sections of the Home inbox, top to bottom, in the order WEB_SPEC.md §6a fixes:
 * Needs Decision, Discussions & Artifacts, Briefings, Alerts, Updates. Open gates
 * always come first because only a gate can resolve under passkey; the rest are
 * reading. Alerts (active error/critical blockers) sit above routine Updates.
 */
export const HOME_INBOX_SECTION_ORDER = ['decisions', 'discussions', 'briefings', 'alerts', 'updates'] as const
export type HomeInboxSectionId = (typeof HOME_INBOX_SECTION_ORDER)[number]

export const HOME_INBOX_SECTION_LABELS: Record<HomeInboxSectionId, string> = {
  decisions: 'Needs Decision',
  discussions: 'Discussions & Artifacts',
  briefings: 'Briefings',
  alerts: 'Alerts',
  updates: 'Updates',
}

/** One-line copy for a section with nothing in it. */
export const HOME_INBOX_EMPTY_COPY: Record<HomeInboxSectionId, string> = {
  decisions: '0 gates',
  discussions: 'No discussion artifacts yet.',
  briefings: 'No briefs published yet.',
  alerts: 'No active alerts.',
  updates: 'No recent updates.',
}

export const INBOX_SECTION_LABELS: Record<InboxSectionId, string> = {
  decisions: 'Needs Decision',
  discussions: 'Discussions & Artifacts',
  briefings: 'Briefings',
  alerts: 'Alerts',
  updates: 'Updates',
}

export interface InboxAskRow {
  kind: 'ask'
  key: string
  item: QueueItem
  bucket: 'priority' | 'other' | 'answered' | 'withdrawn'
}

export interface InboxArtifactItem {
  kind: 'artifact'
  key: string
  targetName: string
  sessionId: string
  harness: 'agy' | 'opencode'
  repo: string
  label: string
  sessionUrl?: string | null
  messageId: string
  messageAt?: string
  text: string
  widgets: WidgetEntry[]
  rejections: WidgetRejection[]
}

/**
 * A published artifact (`GET /api/artifacts`, status `ready`) the founder has
 * not reviewed yet. Unlike `InboxArtifactItem` (a session's latest inline
 * widget) this is a stored file set: it opens in the side-by-side Artifact pane
 * beside its owning session, and it carries a Done action. Done is client-side
 * only (`lib/feedDock.ts`): it hides this row and never touches the artifact.
 */
export interface InboxPublishedArtifactItem {
  kind: 'published'
  key: string
  /** The store's opaque id; the one handle the pane, the gallery and the reviewed set share. */
  artifactId: string
  /** The session that owns it, from the manifest: where a draft is queued. */
  targetName: string
  repo: string
  title: string
  createdAt: string
  manifest: ArtifactManifest
}

/** Anything in the Discussions & Artifacts section: a session widget or a published artifact. */
export type InboxArtifactRow = InboxArtifactItem | InboxPublishedArtifactItem

export interface InboxBriefItem {
  kind: 'brief'
  key: string
  repo: string
  product: ProductScope
}

export interface InboxUpdateItem {
  kind: 'update'
  key: string
  id: string
  feed?: FeedItem
  alert?: SoftAlert
  title: string
  preview: string
  meta: string
  age: string
  ts: number
}

/** Founder-local and per-reader acknowledgement states of an accepted outcome. */
export type OutcomeReadState = 'unread' | 'reviewed' | 'review_later'

/**
 * One accepted outcome projected into the Unified Priority Inbox. Urgent rows
 * (Red Zone / invalidated premise) render above High rows (accepted outcome /
 * intermediate experiment completed); routine PR and worker completions never
 * become rows here.
 */
export interface InboxOutcomeItem {
  kind: 'outcome'
  key: string
  outcomeKey: string
  bead: string
  title: string
  mode: string
  modeLabel: string
  priority: 'urgent' | 'high'
  tier: 'urgent' | 'high'
  redZone: boolean
  acceptor: string
  build: string
  requested: string
  delivered: string
  evidence: string[]
  implications: string[]
  notifyRoles: string[]
  notifyConsent: boolean
  autoAssess: boolean
  at: string
  outcomeSpecRef: string
  project: string
  topic: string
  lifecycleState: string
  beadStatus: string
  beadMissing: boolean
  readStates: Record<string, OutcomeReadState>
  reviewedBy: string[]
  reviewLaterBy: string[]
  unreadBy: string[]
}

export interface InboxData {
  priority: QueueItem[]
  other: QueueItem[]
  waiting: QueueItem[]
  /** Open gates a lead asked to withdraw; collapsed into one strip, never counted as live. */
  withdrawn: QueueItem[]
  /** Discussions & Artifacts: each session's latest widget, then published artifacts not yet reviewed. */
  artifacts: InboxArtifactRow[]
  briefs: InboxBriefItem[]
  alerts: InboxUpdateItem[]
  updates: InboxUpdateItem[]
  sections: InboxSectionId[]
}

export interface InboxSessionBundle {
  targetName: string
  sessionId: string
  harness: 'agy' | 'opencode'
  repo: string
  label: string
  sessionUrl?: string | null
  updatedAt?: string
  messages: Array<AgyMessage | OpenCodeMessage>
}

export interface InboxSelection {
  kind: 'ask' | 'artifact' | 'published' | 'brief' | 'update' | 'outcome' | 'none'
  key: string | null
}

export function askKey(id: string): string {
  return `ask:${id}`
}
export function artifactKey(targetName: string, messageId: string): string {
  return `artifact:${targetName}:${messageId}`
}
/** The Inbox key of a published artifact. `published:` keeps it apart from a session widget's `artifact:` key. */
export function publishedArtifactKey(artifactId: string): string {
  return `published:${artifactId}`
}
export function briefKey(repo: string): string {
  return `brief:${repo}`
}
export function updateKey(id: string): string {
  return `update:${id}`
}
/** The Inbox key of an accepted outcome; distinct from a gate's `ask:` key. */
export function inboxOutcomeKey(outcomeKey: string): string {
  return `outcome:${outcomeKey}`
}

export function parseSelectionKey(key: string | null | undefined): InboxSelection {
  if (!key) return { kind: 'none', key: null }
  const sep = key.indexOf(':')
  const kind = sep >= 0 ? key.slice(0, sep) : key
  switch (kind) {
    case 'ask':
      return { kind: 'ask', key }
    case 'artifact':
      return { kind: 'artifact', key }
    case 'published':
      return { kind: 'published', key }
    case 'brief':
      return { kind: 'brief', key }
    case 'update':
      return { kind: 'update', key }
    case 'outcome':
      return { kind: 'outcome', key }
    default:
      return { kind: 'none', key: null }
  }
}

/** Routine PR / worker-completion modes never enter the Unified Priority Inbox. */
const ROUTINE_OUTCOME_MODES: ReadonlySet<string> = new Set([
  'routine_pr',
  'routine_pr_merge',
  'routine',
  'pr',
  'pr_merge',
  'pr_merged',
  'merge',
  'merged',
  'worker_completion',
  'worker_completed',
  'worker_complete',
  'completion',
  'recoverable_failure',
  'recoverable',
  'transient_failure',
  'retryable_failure',
  'ci_failure',
  'heartbeat',
  'status',
])

const URGENT_OUTCOME_MODES: ReadonlySet<string> = new Set([
  'red_zone_gate',
  'premise_invalidated',
  'red_zone',
  'red_zone_escalation',
])

export function normalizeOutcomeReadState(value: unknown): OutcomeReadState | null {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  if (text === 'review_later' || text === 'later' || text === 'deferred') return 'review_later'
  if (text === 'reviewed' || text === 'read' || text === 'done') return 'reviewed'
  if (text === 'unread' || text === 'new' || text === 'open') return 'unread'
  return null
}

export function isRoutineOutcomeMode(mode: string | null | undefined): boolean {
  const code = String(mode ?? '').trim().toLowerCase().replace(/[-\s]+/g, '_')
  if (!code) return false
  if (ROUTINE_OUTCOME_MODES.has(code)) return true
  return (
    code.includes('routine') ||
    code.includes('recoverable') ||
    code.startsWith('worker_') ||
    code.startsWith('pr_') ||
    code.endsWith('_merge') ||
    code.startsWith('merge_') ||
    code.includes('_pr_')
  )
}

export function outcomePriority(
  row: Pick<AcceptedOutcomeRow, 'priority' | 'tier' | 'red_zone' | 'mode'> & { mode?: string | null },
): 'urgent' | 'high' | null {
  const mode = String(row.mode ?? '').trim().toLowerCase().replace(/[-\s]+/g, '_')
  const raw = String(row.priority || row.tier || '').trim().toLowerCase()
  if (raw === 'urgent' || row.red_zone === true || URGENT_OUTCOME_MODES.has(mode)) return 'urgent'
  if (isRoutineOutcomeMode(mode)) return null
  if (raw === 'high' || raw === '' || raw === 'none' || raw === 'null') return 'high'
  return null
}

function outcomeModeLabel(mode: string): string {
  const text = String(mode || '').replace(/[_\-]+/g, ' ').trim()
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'accepted outcome'
}

function outcomeTitle(row: Pick<AcceptedOutcomeRow, 'title' | 'mode' | 'bead' | 'outcome_key' | 'key' | 'priority' | 'tier' | 'red_zone'>): string {
  const given = String(row.title || '').trim()
  if (given) return given
  const priority = outcomePriority(row) === 'urgent' ? 'Urgent outcome' : 'Accepted outcome'
  const mode = outcomeModeLabel(String(row.mode || ''))
  const bead = String(row.bead || row.outcome_key || row.key || '').trim()
  const withMode = `${priority}: ${mode}`
  return bead ? `${withMode} (${bead})` : withMode
}

export function normalizeOutcomeReadStates(raw: unknown): Record<string, OutcomeReadState> {
  const out: Record<string, OutcomeReadState> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [reader, state] of Object.entries(raw as Record<string, unknown>)) {
    const id = String(reader || '').trim().toLowerCase()
    const normalized = normalizeOutcomeReadState(state)
    if (id && normalized) out[id] = normalized
  }
  return out
}

function partitionOutcomeReaders(readStates: Record<string, OutcomeReadState>): {
  reviewed: string[]
  reviewLater: string[]
  unread: string[]
} {
  const reviewed: string[] = []
  const reviewLater: string[] = []
  const unread: string[] = []
  for (const [reader, state] of Object.entries(readStates)) {
    if (state === 'reviewed') reviewed.push(reader)
    else if (state === 'review_later') reviewLater.push(reader)
    else if (state === 'unread') unread.push(reader)
  }
  reviewed.sort()
  reviewLater.sort()
  unread.sort()
  return { reviewed, reviewLater, unread }
}

/**
 * Apply one reader's read state to an outcome without touching any other
 * reader's badge: each strategist's unread badge clears only for the reader
 * that acted, and founder state never overwrites another reader's state.
 */
export function applyOutcomeReadState(
  item: InboxOutcomeItem,
  reader: string,
  state: OutcomeReadState | string,
): InboxOutcomeItem {
  const id = String(reader || '').trim().toLowerCase()
  const normalized = normalizeOutcomeReadState(state)
  if (!id || !normalized) return item
  const nextStates: Record<string, OutcomeReadState> = { ...item.readStates, [id]: normalized }
  const { reviewed, reviewLater, unread } = partitionOutcomeReaders(nextStates)
  return {
    ...item,
    readStates: nextStates,
    reviewedBy: reviewed,
    reviewLaterBy: reviewLater,
    unreadBy: unread,
  }
}

/** Apply a state response's full read-state map, falling back to the acting founder. */
export function applyOutcomeReadStatesResponse(
  item: InboxOutcomeItem,
  readStates: Record<string, unknown> | null | undefined,
  fallback?: { reader: string; state: OutcomeReadState | string },
): InboxOutcomeItem {
  let next = item
  let applied = false
  if (readStates && typeof readStates === 'object' && !Array.isArray(readStates)) {
    for (const [reader, value] of Object.entries(readStates)) {
      const normalized = normalizeOutcomeReadState(value)
      if (!normalized) continue
      next = applyOutcomeReadState(next, reader, normalized)
      applied = true
    }
  }
  if (applied || !fallback) return next
  return applyOutcomeReadState(item, fallback.reader, fallback.state)
}

/** Non-founder readers with an unread badge, in stable reader-id order. */
export function outcomeUnreadReaders(item: Pick<InboxOutcomeItem, 'readStates'>): string[] {
  return Object.entries(item.readStates)
    .filter(([reader, state]) => reader !== 'founder' && state === 'unread')
    .map(([reader]) => reader)
    .sort()
}

/** All non-founder reader states, for per-strategist badge rendering. */
export function outcomeReaderStates(
  item: Pick<InboxOutcomeItem, 'readStates'>,
): Array<{ reader: string; state: OutcomeReadState }> {
  return Object.entries(item.readStates)
    .filter(([reader]) => reader !== 'founder')
    .map(([reader, state]) => ({ reader, state }))
    .sort((a, b) => a.reader.localeCompare(b.reader))
}

/** Read the http(s) link inside one evidence entry, if it carries one. */
export function outcomeEvidenceLink(entry: string): { href: string; label: string } | null {
  const text = String(entry || '').trim()
  if (!text) return null
  const match = text.match(/https?:\/\/[^\s<>"')]+/i)
  if (!match) return null
  const raw = match[0]
  const href = raw.replace(/[.,;]+$/, '')
  if (!href) return null
  const label = text.replace(raw, '').replace(/^[\s:–—-]+|[\s:–—-]+$/g, '').trim() || href
  return { href, label }
}

export type OutcomeSpecLink =
  | { kind: 'external'; href: string; label: string }
  | { kind: 'topic'; href: string; label: string }
  | { kind: 'text'; text: string }

const PINNED_SPEC_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)@([0-9a-fA-F]{40}):(\S+)$/
const TOPIC_SPEC_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)#([A-Za-z0-9][A-Za-z0-9._-]*)$/

/**
 * Resolve an outcome_spec.ref into a safe link target: validated http(s) URLs
 * stay external, pinned GitHub refs map to their blob URL, and topic#comment
 * refs become Strategy topic hash links. Anything else is plain text, so
 * javascript:/data:/file: and local paths never become clickable.
 */
export function outcomeSpecLink(ref: string | null | undefined): OutcomeSpecLink | null {
  const text = String(ref || '').trim()
  if (!text) return null
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
        return { kind: 'external', href: url.toString(), label: text }
      }
    } catch {
      // Fall through to the plain-text fallback.
    }
    return { kind: 'text', text }
  }
  const pinned = text.match(PINNED_SPEC_RE)
  if (pinned) {
    const [, owner, repo, sha, path] = pinned
    const segments = path.split('/')
    const safePath =
      segments.length > 0 &&
      segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..') &&
      !/[\s<>"?#]/.test(path)
    if (safePath) {
      return {
        kind: 'external',
        href: `https://github.com/${owner}/${repo}/blob/${sha.toLowerCase()}/${path}`,
        label: text,
      }
    }
    return { kind: 'text', text }
  }
  const topic = text.match(TOPIC_SPEC_RE)
  if (topic) {
    const [, topicId] = topic
    if (!topicId.includes('..')) {
      return {
        kind: 'topic',
        href: `#/w/strategy?topic=${encodeURIComponent(topicId)}`,
        label: text,
      }
    }
  }
  return { kind: 'text', text }
}

/** Normalize a state response's read-state map, falling back to the acting reader. */
export function outcomeReadStateMap(
  readStates: Record<string, unknown> | null | undefined,
  fallback?: { reader: string; state: OutcomeReadState | string },
): Record<string, OutcomeReadState> {
  const out: Record<string, OutcomeReadState> = {}
  if (readStates && typeof readStates === 'object' && !Array.isArray(readStates)) {
    for (const [reader, value] of Object.entries(readStates)) {
      const id = String(reader || '').trim().toLowerCase()
      const normalized = normalizeOutcomeReadState(value)
      if (id && normalized) out[id] = normalized
    }
  }
  if (fallback) {
    const id = String(fallback.reader || '').trim().toLowerCase()
    const normalized = normalizeOutcomeReadState(fallback.state)
    if (id && normalized && !(id in out)) out[id] = normalized
  }
  return out
}

/** Read states from an outcome mutation response, preferring accepted_outcomes when needed. */
export function outcomeMutationReadStates(
  response: {
    read_states?: Record<string, string> | null
    accepted_outcomes?: readonly AcceptedOutcomeRow[] | null
  },
  item: Pick<InboxOutcomeItem, 'outcomeKey' | 'bead'>,
  fallback: { reader: string; state: OutcomeReadState | string },
): Record<string, OutcomeReadState> {
  let states: Record<string, unknown> | null | undefined = response.read_states
  if (!states && Array.isArray(response.accepted_outcomes)) {
    const match = response.accepted_outcomes.find((row) => {
      const key = String(row.outcome_key || row.key || row.bead || '').trim()
      return key === item.outcomeKey || String(row.bead || '').trim() === item.bead
    })
    states = match?.read_states
  }
  return outcomeReadStateMap(states, fallback)
}

export type OutcomeReadOverrideMap = Record<string, Record<string, OutcomeReadState>>

/** Merge local read-state overrides over an incoming outcome row. */
export function mergeOutcomeReadOverrides(
  item: InboxOutcomeItem,
  overrides?: Readonly<Record<string, OutcomeReadState>> | null,
): InboxOutcomeItem {
  if (!overrides) return item
  let next = item
  for (const [reader, state] of Object.entries(overrides)) {
    const id = String(reader || '').trim().toLowerCase()
    const normalized = normalizeOutcomeReadState(state)
    if (!id || !normalized) continue
    if (next.readStates[id] === normalized) continue
    next = applyOutcomeReadState(next, id, normalized)
  }
  return next
}

export function mergeOutcomeItemsWithOverrides(
  items: readonly InboxOutcomeItem[],
  overrides: Readonly<OutcomeReadOverrideMap>,
): InboxOutcomeItem[] {
  return items.map((item) => mergeOutcomeReadOverrides(item, overrides[item.outcomeKey]))
}

/** Drop local overrides once the incoming server row already carries their state. */
export function pruneOutcomeReadOverrides(
  overrides: Readonly<OutcomeReadOverrideMap>,
  items: readonly InboxOutcomeItem[],
): OutcomeReadOverrideMap {
  const byKey = new Map(items.map((item) => [item.outcomeKey, item]))
  const next: OutcomeReadOverrideMap = {}
  for (const [key, states] of Object.entries(overrides)) {
    const item = byKey.get(key)
    const remaining: Record<string, OutcomeReadState> = {}
    for (const [reader, state] of Object.entries(states || {})) {
      const id = String(reader || '').trim().toLowerCase()
      const normalized = normalizeOutcomeReadState(state)
      if (!id || !normalized) continue
      if (item && item.readStates[id] === normalized) continue
      remaining[id] = normalized
    }
    if (Object.keys(remaining).length > 0) next[key] = remaining
  }
  return next
}

export function outcomeReadOverridesEqual(
  a: Readonly<OutcomeReadOverrideMap>,
  b: Readonly<OutcomeReadOverrideMap>,
): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    const left = a[key]
    const right = b[key]
    if (!right) return false
    const leftEntries = Object.entries(left)
    if (leftEntries.length !== Object.keys(right).length) return false
    for (const [reader, state] of leftEntries) {
      if (right[reader] !== state) return false
    }
  }
  return true
}

/** Founder review state that should surface as a visible pill (null when unread/absent). */
export function founderOutcomeState(
  item: Pick<InboxOutcomeItem, 'readStates'>,
): OutcomeReadState | null {
  const state = item.readStates?.founder
  return state === 'review_later' || state === 'reviewed' ? state : null
}

/**
 * Strategy deep link for an accepted outcome: restores the original project
 * and topic context and focuses the accepted outcome in the shared third pane.
 */
export function outcomeStrategyHref(
  item: Pick<InboxOutcomeItem, 'project' | 'topic' | 'bead' | 'outcomeKey'>,
): string {
  const params = new URLSearchParams()
  const project = String(item.project || '').trim()
  const topic = String(item.topic || '').trim()
  const outcome = String(item.bead || item.outcomeKey || '').trim()
  if (project) params.set('project', project)
  if (topic) params.set('topic', topic)
  if (outcome) params.set('outcome', outcome)
  const query = params.toString()
  return query ? `#/w/strategy?${query}` : '#/w/strategy'
}

/** Build the inbox's accepted-outcome rows: routine modes out, Urgent before High. */
export function buildOutcomeItems(rows?: readonly AcceptedOutcomeRow[] | null): InboxOutcomeItem[] {
  const out: InboxOutcomeItem[] = []
  const seen = new Set<string>()
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue
    const outcomeKeyValue = String(row.outcome_key || row.key || row.bead || '').trim()
    if (!outcomeKeyValue) continue
    const mode = String(row.mode || '').trim()
    const priority = outcomePriority(row)
    if (!priority) continue
    const key = inboxOutcomeKey(outcomeKeyValue)
    if (seen.has(key)) continue
    seen.add(key)
    const bead = String(row.bead || outcomeKeyValue).trim()
    const readStates = normalizeOutcomeReadStates(row.read_states)
    const { reviewed, reviewLater, unread } = partitionOutcomeReaders(readStates)
    const modeLabel = outcomeModeLabel(mode)
    out.push({
      kind: 'outcome',
      key,
      outcomeKey: outcomeKeyValue,
      bead,
      title: outcomeTitle({ ...row, mode, bead, outcome_key: outcomeKeyValue, key: outcomeKeyValue, priority, tier: priority }),
      mode,
      modeLabel,
      priority,
      tier: priority,
      redZone: priority === 'urgent',
      acceptor: String(row.acceptor || '').trim(),
      build: String(row.build || '').trim(),
      requested: String(row.requested || '').trim(),
      delivered: String(row.delivered || '').trim(),
      evidence: Array.isArray(row.evidence) ? row.evidence.map((entry) => String(entry || '').trim()).filter(Boolean) : [],
      implications: Array.isArray(row.implications)
        ? row.implications.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [],
      notifyRoles: Array.isArray(row.notify_roles) ? row.notify_roles.map((entry) => String(entry || '').trim()).filter(Boolean) : [],
      notifyConsent: row.notify_consent === true,
      autoAssess: row.auto_assess === true,
      at: String(row.at || '').trim(),
      outcomeSpecRef: String(row.outcome_spec_ref || '').trim(),
      project: String((row as AcceptedOutcomeRow & { project?: string }).project || '').trim(),
      topic: String((row as AcceptedOutcomeRow & { topic?: string }).topic || '').trim(),
      lifecycleState: String(row.lifecycle_state || 'accepted').trim(),
      beadStatus: String(row.bead_status || '').trim(),
      beadMissing: row.bead_missing === true,
      readStates,
      reviewedBy: reviewed,
      reviewLaterBy: reviewLater,
      unreadBy: unread,
    })
  }
  const rank = (item: InboxOutcomeItem) => (item.priority === 'urgent' ? 0 : 1)
  out.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      String(b.at || '').localeCompare(String(a.at || '')) ||
      a.outcomeKey.localeCompare(b.outcomeKey),
  )
  return out
}

export function inboxRelativeTime(iso?: string | null, now = Date.now()): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, Math.floor((now - t) / 1000))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

function messageTime(m: AgyMessage | OpenCodeMessage): string | undefined {
  return (m as AgyMessage).at || (m as OpenCodeMessage).created_at || undefined
}

function messageWidgets(m: AgyMessage | OpenCodeMessage): { widgets: WidgetEntry[]; rejections: WidgetRejection[] } {
  if (m.role !== 'assistant') return { widgets: [], rejections: [] }
  const widgets = Array.isArray(m.widgets) ? m.widgets.filter((w) => w && w.widget && typeof w.widget === 'object') : []
  const rejections = Array.isArray(m.widget_rejections) ? m.widget_rejections : []
  return { widgets, rejections }
}

/** Latest assistant message carrying widgets for one session, or null. */
export function latestWidgetMessage(
  messages: Array<AgyMessage | OpenCodeMessage>,
): (AgyMessage | OpenCodeMessage) | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (messageWidgets(m).widgets.length > 0) return m
  }
  return null
}

export function buildArtifactItems(sessions: InboxSessionBundle[]): InboxArtifactItem[] {
  const items: InboxArtifactItem[] = []
  for (const session of sessions) {
    const message = latestWidgetMessage(session.messages || [])
    if (!message) continue
    const { widgets, rejections } = messageWidgets(message)
    if (widgets.length === 0) continue
    const targetName = session.targetName
    const messageId = message.id || `${session.sessionId}-latest`
    items.push({
      kind: 'artifact',
      key: artifactKey(targetName, messageId),
      targetName,
      sessionId: session.sessionId,
      harness: session.harness,
      repo: session.repo,
      label: session.label,
      sessionUrl: session.sessionUrl,
      messageId,
      messageAt: messageTime(message),
      text: message.text || '',
      widgets,
      rejections,
    })
  }
  // Grouped by session: a stable label/target order keeps consecutive groups together.
  return items.sort((a, b) => {
    const byLabel = a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })
    if (byLabel !== 0) return byLabel
    return a.targetName.localeCompare(b.targetName)
  })
}

/** True for a published artifact: the server's own status word, case-insensitive; anything else is not waiting on the founder. */
function isReadyArtifact(manifest: Pick<ArtifactManifest, 'status'>): boolean {
  return manifest.status.trim().toLowerCase() === 'ready'
}

/**
 * The published artifacts waiting in the Inbox: every `ready` manifest of the
 * listing that is not yet reviewed, newest first, ties by id.
 *
 * The listing is agent-produced and untrusted, so it is read through the
 * gallery's own `parseArtifactManifest`: a manifest that is not shaped like one
 * never becomes a row, and a listing that repeats an id is listed once.
 * `reviewed` is the client's reviewed set (lib/feedDock.ts); a reviewed
 * artifact is left out here and nowhere else, so it stays in `#/artifacts`.
 */
export function buildPublishedArtifactItems(
  listing: readonly unknown[] | null | undefined,
  reviewed: ReadonlySet<string> = new Set(),
): InboxPublishedArtifactItem[] {
  const seen = new Set<string>()
  const items: InboxPublishedArtifactItem[] = []
  for (const entry of Array.isArray(listing) ? listing : []) {
    const manifest = parseArtifactManifest(entry)
    if (!manifest || !isReadyArtifact(manifest) || reviewed.has(manifest.id) || seen.has(manifest.id)) continue
    seen.add(manifest.id)
    items.push({
      kind: 'published',
      key: publishedArtifactKey(manifest.id),
      artifactId: manifest.id,
      targetName: manifest.ownerTarget,
      repo: manifest.repo,
      title: manifest.title,
      createdAt: manifest.createdAt,
      manifest,
    })
  }
  // Newest first, ties by id: the gallery's own order, so the Inbox and #/artifacts agree.
  return items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.artifactId < b.artifactId ? 1 : -1))
}

export function buildBriefItems(products: ProductScope[] = []): InboxBriefItem[] {
  return products.map((product) => ({
    kind: 'brief',
    key: briefKey(product.repo),
    repo: product.repo,
    product,
  }))
}

/**
 * Severity bucket for inbox routing: `critical` escalates as `error` (never
 * downgraded to `warn`); unknown values fall back to `warn`.
 */
export function alertInboxSeverity(alert: Pick<SoftAlert, 'severity'>): 'error' | 'warn' | 'info' {
  const sev = String(alert.severity || '').trim().toLowerCase()
  if (sev === 'error' || sev === 'critical') return 'error'
  if (sev === 'info') return 'info'
  return 'warn'
}

function isActiveAlert(alert: SoftAlert): boolean {
  return String(alert.status || 'active').trim().toLowerCase() !== 'resolved'
}

/** Active error/critical alerts belong in the top Alerts section; everything else stays in Updates. */
export function isAlertSectionAlert(alert: SoftAlert): boolean {
  return isActiveAlert(alert) && alertInboxSeverity(alert) === 'error'
}

function alertPriorityScore(alert: SoftAlert): number | null {
  const score = alert.priority_score
  if (typeof score !== 'number' || !Number.isFinite(score)) return null
  return Math.max(0, Math.min(1, score))
}

function alertSeverityRank(alert: SoftAlert): number {
  const severity = String(alert.severity || '').trim().toLowerCase()
  if (severity === 'critical') return 4
  if (severity === 'error') return 3
  if (severity === 'warn') return 2
  if (severity === 'info') return 1
  return 2
}

function alertRecencyTs(alert: SoftAlert): number {
  const stamp = alert.updated_at || alert.created_at
  const ts = Date.parse(stamp)
  return Number.isFinite(ts) ? ts : 0
}

/**
 * Priority order for alert rows: scored alerts by priority_score desc, then
 * severity (error/critical > warn > info), then recency. Unscored alerts fall
 * back to severity then recency; scored rows stay ahead of unscored ones so the
 * comparator remains a total order.
 */
export function compareAlertsByPriority(a: SoftAlert, b: SoftAlert): number {
  const aScore = alertPriorityScore(a)
  const bScore = alertPriorityScore(b)
  if (aScore !== null && bScore !== null) {
    if (aScore !== bScore) return bScore - aScore
  } else if (aScore !== null || bScore !== null) {
    return aScore !== null ? -1 : 1
  }
  const severityDelta = alertSeverityRank(b) - alertSeverityRank(a)
  if (severityDelta !== 0) return severityDelta
  const recencyDelta = alertRecencyTs(b) - alertRecencyTs(a)
  if (recencyDelta !== 0) return recencyDelta
  return String(a.key).localeCompare(String(b.key))
}

function alertToInboxItem(alert: SoftAlert): InboxUpdateItem {
  const stamp = alert.updated_at || alert.created_at
  return {
    kind: 'update',
    key: updateKey(`alert:${alert.key}`),
    id: `alert:${alert.key}`,
    alert,
    title: alert.summary || alert.action || alert.key,
    preview: [alert.action, alert.repo, alertInboxSeverity(alert)].filter(Boolean).join(' · '),
    meta: `Alert · ${alert.source || alert.repo || 'signal'}`,
    age: inboxRelativeTime(stamp),
    ts: alertRecencyTs(alert),
  }
}

export function buildAlertItems(alerts: SoftAlert[] = []): InboxUpdateItem[] {
  const active = alerts.filter(isAlertSectionAlert)
  active.sort(compareAlertsByPriority)
  return active.map(alertToInboxItem)
}

function mergeUpdatesByRecency(feedRows: InboxUpdateItem[], alertRows: InboxUpdateItem[]): InboxUpdateItem[] {
  const out: InboxUpdateItem[] = []
  let fi = 0
  let ai = 0
  while (fi < feedRows.length || ai < alertRows.length) {
    const feed = feedRows[fi]
    const alert = alertRows[ai]
    if (!alert || (feed && feed.ts >= alert.ts)) {
      out.push(feed!)
      fi += 1
    } else {
      out.push(alert)
      ai += 1
    }
  }
  return out
}

export function buildUpdateItems(feed: FeedItem[] = [], alerts: SoftAlert[] = []): InboxUpdateItem[] {
  const feedRows = feed
    .map((item): InboxUpdateItem => ({
      kind: 'update',
      key: updateKey(item.id),
      id: item.id,
      feed: item,
      title: item.title,
      preview: item.preview || '',
      meta: item.meta,
      age: item.age,
      ts: Number.isFinite(item.ts) ? item.ts : 0,
    }))
    .sort((a, b) => b.ts - a.ts)
  const alertRows = alerts
    .filter((alert) => isActiveAlert(alert) && !isAlertSectionAlert(alert)) // elevated alerts never duplicate in Updates
    .sort(compareAlertsByPriority)
    .map(alertToInboxItem)
  return mergeUpdatesByRecency(feedRows, alertRows)
}

export function buildInboxData(input: {
  needs: QueueItem[]
  waiting?: QueueItem[]
  sessions?: InboxSessionBundle[]
  products?: ProductScope[]
  feed?: FeedItem[]
  alerts?: SoftAlert[]
}): InboxData {
  const { priority, other, waiting, withdrawn } = partitionInbox(input.needs, input.waiting || [])
  return {
    priority,
    other,
    waiting,
    withdrawn,
    artifacts: buildArtifactItems(input.sessions || []),
    briefs: buildBriefItems(input.products || []),
    alerts: buildAlertItems(input.alerts || []),
    updates: buildUpdateItems(input.feed || [], input.alerts || []),
    sections: [...INBOX_SECTION_ORDER],
  }
}

export interface HomeInboxData {
  priority: QueueItem[]
  other: QueueItem[]
  waiting: QueueItem[]
  /** Open gates a lead asked to withdraw; collapsed into one strip, never counted as live. */
  withdrawn: QueueItem[]
  /** Open gates in the server's flat order (one list). */
  gates: QueueItem[]
  /**
   * Discussions & Artifacts: each session's latest widget, then the published
   * artifacts not yet reviewed. One list, so the section badge is its length.
   */
  artifacts: InboxArtifactRow[]
  /** One brief per repo, in product order. */
  briefs: InboxBriefItem[]
  /** Active error/critical alerts, newest first; rendered above Updates. */
  alerts: InboxUpdateItem[]
  updates: InboxUpdateItem[]
  /** Accepted outcomes, Urgent (Red Zone / invalidated premise) before High; routine completions excluded. */
  outcomes?: InboxOutcomeItem[]
  sections: HomeInboxSectionId[]
  gateCount: number
  /** One-line pill copy when there are no open gates; null when gates exist. */
  gatesPill: string | null
}

export type HomeInboxSelection =
  | { kind: 'gate'; key: string; item: QueueItem; bucket: 'priority' | 'other' | 'answered' | 'withdrawn' }
  | { kind: 'artifact'; key: string; item: InboxArtifactItem }
  | { kind: 'published'; key: string; item: InboxPublishedArtifactItem }
  | { kind: 'brief'; key: string; item: InboxBriefItem }
  | { kind: 'update'; key: string; item: InboxUpdateItem }
  | { kind: 'outcome'; key: string; item: InboxOutcomeItem }
  | { kind: 'none'; key: null; item: null }

type HomeInboxLookup = Pick<HomeInboxData, 'priority' | 'other' | 'waiting' | 'withdrawn' | 'artifacts' | 'briefs' | 'updates'> & {
  alerts?: InboxUpdateItem[]
  outcomes?: InboxOutcomeItem[]
}

export function gatePillLabel(count: number): string {
  const n = Math.max(0, Math.trunc(count))
  return `${n} ${n === 1 ? 'gate' : 'gates'}`
}

export function buildHomeInboxData(input: {
  needs: QueueItem[]
  waiting?: QueueItem[]
  sessions?: InboxSessionBundle[]
  /**
   * The `/api/artifacts` listing, as the app already loaded it for the
   * Artifacts tab. Only `ready` manifests not in `reviewedArtifacts` become
   * rows (`buildPublishedArtifactItems`); no listing means no published rows.
   */
  artifacts?: readonly unknown[] | null
  /** The client's reviewed set (lib/feedDock.ts): a reviewed artifact is not waiting in the Inbox. */
  reviewedArtifacts?: ReadonlySet<string>
  products?: ProductScope[]
  feed?: FeedItem[]
  alerts?: SoftAlert[]
  /** Accepted-outcome rows from `GET /api/board` (`high_priority_outcomes`). */
  outcomes?: readonly AcceptedOutcomeRow[] | null
}): HomeInboxData {
  const { priority, other, waiting, withdrawn } = partitionInbox(input.needs, input.waiting || [])
  const gateCount = priority.length + other.length
  return {
    priority,
    other,
    waiting,
    withdrawn,
    gates: [...priority, ...other],
    // Session widgets first: they belong to a live turn. Published artifacts follow, newest first.
    artifacts: [...buildArtifactItems(input.sessions || []), ...buildPublishedArtifactItems(input.artifacts, input.reviewedArtifacts)],
    briefs: buildBriefItems(input.products || []),
    alerts: buildAlertItems(input.alerts || []),
    updates: buildUpdateItems(input.feed || [], input.alerts || []),
    outcomes: buildOutcomeItems(input.outcomes),
    sections: [...HOME_INBOX_SECTION_ORDER],
    gateCount,
    gatesPill: gateCount === 0 ? gatePillLabel(0) : null,
  }
}

/**
 * The session widget the default selection falls through to, or null. Only a
 * session widget: a published artifact (`kind: 'published'`) is never the
 * default, because selecting one opens the side-by-side Artifact pane beside
 * its owning session, and that workspace change should happen only on purpose.
 */
function defaultArtifactKey(artifacts: readonly InboxArtifactRow[]): string | null {
  return artifacts.find((i): i is InboxArtifactItem => i.kind === 'artifact')?.key ?? null
}

/**
 * Default reading selection, most urgent first. A route deep link to a gate
 * wins, then open gates (the one list, then Answered), then a session
 * artifact, a brief, and only then the newest update. Withdrawn gates are never
 * the default: a lead asked to withdraw them, so they only open on purpose.
 */
export function defaultHomeInboxSelection(
  data: HomeInboxLookup,
  opts?: { routeAskId?: string },
): string | null {
  const outcomes = data.outcomes || []
  if (opts?.routeAskId) return askKey(opts.routeAskId)
  if (data.priority[0]) return askKey(data.priority[0].id)
  // Urgent outcomes (Red Zone / invalidated premise) sit above High accepted outcomes.
  const urgentOutcome = outcomes.find((item) => item.priority === 'urgent')
  if (urgentOutcome) return urgentOutcome.key
  if (data.other[0]) return askKey(data.other[0].id)
  if (data.waiting[0]) return askKey(data.waiting[0].id)
  const highOutcome = outcomes.find((item) => item.priority === 'high')
  if (highOutcome) return highOutcome.key
  const artifact = defaultArtifactKey(data.artifacts)
  if (artifact) return artifact
  if (data.briefs[0]) return data.briefs[0].key
  if ((data.alerts || [])[0]) return data.alerts![0].key
  if (data.updates[0]) return data.updates[0].key
  return null
}

export function findHomeInboxSelection(data: HomeInboxLookup, key: string | null | undefined): HomeInboxSelection {
  const sel = parseSelectionKey(key)
  if (sel.kind === 'ask' && sel.key) {
    const id = sel.key.slice(4)
    const priority = data.priority.find((i) => i.id === id)
    if (priority) return { kind: 'gate', key: sel.key, item: priority, bucket: 'priority' }
    const other = data.other.find((i) => i.id === id)
    if (other) return { kind: 'gate', key: sel.key, item: other, bucket: 'other' }
    const waiting = data.waiting.find((i) => i.id === id)
    if (waiting) return { kind: 'gate', key: sel.key, item: waiting, bucket: 'answered' }
    // A withdrawn gate is never the default (see defaultHomeInboxSelection), but it still opens on
    // purpose: a lead cannot close it, so the strip's row and a deep link must resolve to its card.
    const withdrawn = data.withdrawn.find((i) => i.id === id)
    if (withdrawn) return { kind: 'gate', key: sel.key, item: withdrawn, bucket: 'withdrawn' }
  }
  if (sel.kind === 'artifact' && sel.key) {
    // The predicate is a type guard, so a hit is a session widget and nothing else.
    const artifact = data.artifacts.find((i): i is InboxArtifactItem => i.kind === 'artifact' && i.key === sel.key)
    if (artifact) return { kind: 'artifact', key: sel.key, item: artifact }
  }
  if (sel.kind === 'published' && sel.key) {
    const published = data.artifacts.find((i): i is InboxPublishedArtifactItem => i.kind === 'published' && i.key === sel.key)
    if (published) return { kind: 'published', key: sel.key, item: published }
  }
  if (sel.kind === 'brief' && sel.key) {
    const brief = data.briefs.find((i) => i.key === sel.key)
    if (brief) return { kind: 'brief', key: sel.key, item: brief }
  }
  if (sel.kind === 'update' && sel.key) {
    const alert = (data.alerts || []).find((i) => i.key === sel.key)
    if (alert) return { kind: 'update', key: sel.key, item: alert }
    const update = data.updates.find((i) => i.key === sel.key)
    if (update) return { kind: 'update', key: sel.key, item: update }
  }
  if (sel.kind === 'outcome' && sel.key) {
    const outcome = (data.outcomes || []).find((i) => i.key === sel.key)
    if (outcome) return { kind: 'outcome', key: sel.key, item: outcome }
  }
  return { kind: 'none', key: null, item: null }
}

export function emptySectionCopy(section: HomeInboxSectionId): string {
  return HOME_INBOX_EMPTY_COPY[section]
}

/** A daily brief is stale when the server flags it or its age passes the 26h window. */
export function briefStale(product: Pick<ProductScope, 'summary_stale' | 'summary_age_seconds'>): boolean {
  return isProductSummaryStale(product)
}

export interface BriefTrackRow {
  id: string
  name: string
  status: string
  tone: 'live' | 'attn' | 'risk' | 'muted'
  /** Where the track drills into: Issues scoped to the track's own issues (`#/issues?track=<repo>:<track_id>`). */
  href: string
}

/**
 * Compact drill-in list for a brief: the repo's open tracks in server order,
 * each linking to its issues. No grid; the brief stays a reading item.
 */
export function briefTracks(product: ProductScope): BriefTrackRow[] {
  return (product.tracks || []).map((track) => ({
    id: track.id,
    name: track.name,
    status: formatTrackStatusWord(track),
    tone: trackStatusTone(track),
    href: routeHash({ name: 'issues', filter: 'all', track: trackDeepLinkKey(product.repo, track.id) }),
  }))
}

export function artifactMeta(
  item: Pick<InboxArtifactItem, 'repo' | 'harness' | 'messageAt'>,
  now = Date.now(),
): { repo: string; harness: string; age: string } {
  return { repo: item.repo, harness: item.harness, age: inboxRelativeTime(item.messageAt, now) }
}

export function defaultInboxSelection(data: InboxData, opts?: { routeAskId?: string; focusSection?: InboxSectionId | null }): string | null {
  if (opts?.routeAskId) return askKey(opts.routeAskId)
  if (opts?.focusSection === 'decisions') {
    if (data.priority[0]) return askKey(data.priority[0].id)
    if (data.other[0]) return askKey(data.other[0].id)
    if (data.waiting[0]) return askKey(data.waiting[0].id)
  }
  if (data.priority[0]) return askKey(data.priority[0].id)
  if (data.other[0]) return askKey(data.other[0].id)
  if (data.waiting[0]) return askKey(data.waiting[0].id)
  const artifact = defaultArtifactKey(data.artifacts)
  if (artifact) return artifact
  if (data.briefs[0]) return data.briefs[0].key
  if ((data.alerts || [])[0]) return data.alerts![0].key
  if (data.updates[0]) return data.updates[0].key
  return null
}

export function findInboxSelection(
  data: InboxData,
  key: string | null,
): InboxAskRow | InboxArtifactItem | InboxPublishedArtifactItem | InboxBriefItem | InboxUpdateItem | null {
  if (!key) return null
  if (key.startsWith('ask:')) {
    const id = key.slice(4)
    const hitPriority = data.priority.find((i) => i.id === id)
    if (hitPriority) return { kind: 'ask', key, item: hitPriority, bucket: 'priority' }
    const hitOther = data.other.find((i) => i.id === id)
    if (hitOther) return { kind: 'ask', key, item: hitOther, bucket: 'other' }
    const hitWaiting = data.waiting.find((i) => i.id === id)
    if (hitWaiting) return { kind: 'ask', key, item: hitWaiting, bucket: 'answered' }
    const hitWithdrawn = data.withdrawn.find((i) => i.id === id)
    if (hitWithdrawn) return { kind: 'ask', key, item: hitWithdrawn, bucket: 'withdrawn' }
    return null
  }
  if (key.startsWith('published:')) return data.artifacts.find((i): i is InboxPublishedArtifactItem => i.kind === 'published' && i.key === key) || null
  if (key.startsWith('artifact:')) return data.artifacts.find((i): i is InboxArtifactItem => i.kind === 'artifact' && i.key === key) || null
  if (key.startsWith('brief:')) return data.briefs.find((i) => i.key === key) || null
  if (key.startsWith('update:')) {
    return data.updates.find((i) => i.key === key) || (data.alerts || []).find((i) => i.key === key) || null
  }
  return null
}

export function widgetKindLabel(kind: WidgetKind, widget?: WidgetV1): string {
  if (widget && 'title' in widget && widget.title) return widget.title
  switch (kind) {
    case 'choices':
      return 'Choices'
    case 'compare':
      return 'Comparison'
    case 'table':
      return 'Table'
    case 'diagram':
      return 'Diagram'
    case 'gallery':
      return 'Gallery'
    case 'kpi_strip':
      return 'KPI strip'
    case 'chart':
      return 'Chart'
    case 'diff':
      return 'Diff'
    case 'checklist':
      return 'Checklist'
    default:
      return 'Artifact'
  }
}

export function artifactHeadline(item: Pick<InboxArtifactItem, 'widgets'>): string {
  const first = item.widgets[0]
  if (!first) return 'Session artifact'
  return widgetKindLabel(first.widget.kind, first.widget)
}

/** Resolve repo/harness for a session list; target names use `<repo>:agy|:oc`. */
export function sessionMeta(target: ReviewTarget, _harness: 'agy' | 'opencode'): { repo: string; label: string } {
  const base = target.target_name.split(':')[0] || target.window_label || target.target_name
  const repo = target.window_label || base
  const label = target.session_title || base
  return { repo, label }
}

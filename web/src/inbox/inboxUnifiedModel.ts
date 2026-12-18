// Unified Priority Inbox data model: pure helpers shared by Home, #/needs and
// the ultrawide right rail. Sections are fixed in order; ask buckets and wait
// order come from lib/inboxModel.ts.
import type {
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

export const INBOX_SECTION_ORDER = ['decisions', 'discussions', 'briefings', 'updates'] as const
export type InboxSectionId = (typeof INBOX_SECTION_ORDER)[number]

/** Sections in this slice of Home: Needs Decision then Updates. */
export const HOME_INBOX_SECTION_ORDER = ['decisions', 'updates'] as const
export type HomeInboxSectionId = (typeof HOME_INBOX_SECTION_ORDER)[number]

export const INBOX_SECTION_LABELS: Record<InboxSectionId, string> = {
  decisions: 'Needs Decision',
  discussions: 'Discussions & Artifacts',
  briefings: 'Briefings',
  updates: 'Updates',
}

export interface InboxAskRow {
  kind: 'ask'
  key: string
  item: QueueItem
  bucket: 'priority' | 'other' | 'answered'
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

export interface InboxData {
  priority: QueueItem[]
  other: QueueItem[]
  waiting: QueueItem[]
  artifacts: InboxArtifactItem[]
  briefs: InboxBriefItem[]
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
  kind: 'ask' | 'artifact' | 'brief' | 'update' | 'none'
  key: string | null
}

export function askKey(id: string): string {
  return `ask:${id}`
}
export function artifactKey(targetName: string, messageId: string): string {
  return `artifact:${targetName}:${messageId}`
}
export function briefKey(repo: string): string {
  return `brief:${repo}`
}
export function updateKey(id: string): string {
  return `update:${id}`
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
    case 'brief':
      return { kind: 'brief', key }
    case 'update':
      return { kind: 'update', key }
    default:
      return { kind: 'none', key: null }
  }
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

export function buildBriefItems(products: ProductScope[] = []): InboxBriefItem[] {
  return products.map((product) => ({
    kind: 'brief',
    key: briefKey(product.repo),
    repo: product.repo,
    product,
  }))
}

export function buildUpdateItems(feed: FeedItem[] = [], alerts: SoftAlert[] = []): InboxUpdateItem[] {
  const out: InboxUpdateItem[] = []
  for (const item of feed) {
    out.push({
      kind: 'update',
      key: updateKey(item.id),
      id: item.id,
      feed: item,
      title: item.title,
      preview: item.preview || '',
      meta: item.meta,
      age: item.age,
      ts: Number.isFinite(item.ts) ? item.ts : 0,
    })
  }
  for (const alert of alerts) {
    if (String(alert.status || 'active').toLowerCase() === 'resolved') continue
    const stamp = alert.updated_at || alert.created_at
    const ts = Date.parse(stamp)
    out.push({
      kind: 'update',
      key: updateKey(`alert:${alert.key}`),
      id: `alert:${alert.key}`,
      alert,
      title: alert.summary || alert.action || alert.key,
      preview: [alert.action, alert.repo, alert.severity].filter(Boolean).join(' · '),
      meta: `Alert · ${alert.source || alert.repo || 'signal'}`,
      age: inboxRelativeTime(stamp),
      ts: Number.isFinite(ts) ? ts : 0,
    })
  }
  return out.sort((a, b) => b.ts - a.ts)
}

export function buildInboxData(input: {
  needs: QueueItem[]
  waiting?: QueueItem[]
  sessions?: InboxSessionBundle[]
  products?: ProductScope[]
  feed?: FeedItem[]
  alerts?: SoftAlert[]
}): InboxData {
  const { priority, other, waiting } = partitionInbox(input.needs, input.waiting || [])
  return {
    priority,
    other,
    waiting,
    artifacts: buildArtifactItems(input.sessions || []),
    briefs: buildBriefItems(input.products || []),
    updates: buildUpdateItems(input.feed || [], input.alerts || []),
    sections: [...INBOX_SECTION_ORDER],
  }
}

export interface HomeInboxData {
  priority: QueueItem[]
  other: QueueItem[]
  waiting: QueueItem[]
  /** Open gates in list order: Priority then Everything else. */
  gates: QueueItem[]
  updates: InboxUpdateItem[]
  sections: HomeInboxSectionId[]
  gateCount: number
  /** One-line pill copy when there are no open gates; null when gates exist. */
  gatesPill: string | null
}

export type HomeInboxSelection =
  | { kind: 'gate'; key: string; item: QueueItem; bucket: 'priority' | 'other' | 'answered' }
  | { kind: 'update'; key: string; item: InboxUpdateItem }
  | { kind: 'none'; key: null; item: null }

export function gatePillLabel(count: number): string {
  const n = Math.max(0, Math.trunc(count))
  return `${n} ${n === 1 ? 'gate' : 'gates'}`
}

export function buildHomeInboxData(input: {
  needs: QueueItem[]
  waiting?: QueueItem[]
  feed?: FeedItem[]
  alerts?: SoftAlert[]
}): HomeInboxData {
  const { priority, other, waiting } = partitionInbox(input.needs, input.waiting || [])
  const gateCount = priority.length + other.length
  return {
    priority,
    other,
    waiting,
    gates: [...priority, ...other],
    updates: buildUpdateItems(input.feed || [], input.alerts || []),
    sections: [...HOME_INBOX_SECTION_ORDER],
    gateCount,
    gatesPill: gateCount === 0 ? gatePillLabel(0) : null,
  }
}

export function defaultHomeInboxSelection(
  data: Pick<HomeInboxData, 'priority' | 'other' | 'waiting' | 'updates'>,
  opts?: { routeAskId?: string },
): string | null {
  if (opts?.routeAskId) return askKey(opts.routeAskId)
  if (data.priority[0]) return askKey(data.priority[0].id)
  if (data.other[0]) return askKey(data.other[0].id)
  if (data.waiting[0]) return askKey(data.waiting[0].id)
  if (data.updates[0]) return data.updates[0].key
  return null
}

export function findHomeInboxSelection(
  data: Pick<HomeInboxData, 'priority' | 'other' | 'waiting' | 'updates'>,
  key: string | null | undefined,
): HomeInboxSelection {
  const sel = parseSelectionKey(key)
  if (sel.kind === 'ask' && sel.key) {
    const id = sel.key.slice(4)
    const priority = data.priority.find((i) => i.id === id)
    if (priority) return { kind: 'gate', key: sel.key, item: priority, bucket: 'priority' }
    const other = data.other.find((i) => i.id === id)
    if (other) return { kind: 'gate', key: sel.key, item: other, bucket: 'other' }
    const waiting = data.waiting.find((i) => i.id === id)
    if (waiting) return { kind: 'gate', key: sel.key, item: waiting, bucket: 'answered' }
  }
  if (sel.kind === 'update' && sel.key) {
    const update = data.updates.find((i) => i.key === sel.key)
    if (update) return { kind: 'update', key: sel.key, item: update }
  }
  return { kind: 'none', key: null, item: null }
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
  if (data.artifacts[0]) return data.artifacts[0].key
  if (data.briefs[0]) return data.briefs[0].key
  if (data.updates[0]) return data.updates[0].key
  return null
}

export function findInboxSelection(
  data: InboxData,
  key: string | null,
): InboxAskRow | InboxArtifactItem | InboxBriefItem | InboxUpdateItem | null {
  if (!key) return null
  if (key.startsWith('ask:')) {
    const id = key.slice(4)
    const hitPriority = data.priority.find((i) => i.id === id)
    if (hitPriority) return { kind: 'ask', key, item: hitPriority, bucket: 'priority' }
    const hitOther = data.other.find((i) => i.id === id)
    if (hitOther) return { kind: 'ask', key, item: hitOther, bucket: 'other' }
    const hitWaiting = data.waiting.find((i) => i.id === id)
    if (hitWaiting) return { kind: 'ask', key, item: hitWaiting, bucket: 'answered' }
    return null
  }
  if (key.startsWith('artifact:')) return data.artifacts.find((i) => i.key === key) || null
  if (key.startsWith('brief:')) return data.briefs.find((i) => i.key === key) || null
  if (key.startsWith('update:')) return data.updates.find((i) => i.key === key) || null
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

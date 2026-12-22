import { isAgy, isCfHarness, leadBase, leadDisplayName } from '../sessions/labels.ts'
import { getDisplayTimeZone } from '../utils/time.ts'
import type {
  ComposerContextItem,
  LeadRow,
  ProductScope,
  QueueItem,
  ReviewTarget,
  ScopeChildIssue,
  ScopeEpicRef,
  ScopeTrack,
  SoftAlert,
} from '../types'

export type TrackVisualTone = 'live' | 'attn' | 'risk' | 'muted'

export const VISIBLE_TRACKS_LIMIT = 5
export const STALE_SUMMARY_SECONDS = 26 * 3600

export function isProductSummaryStale(
  product: Pick<ProductScope, 'summary_stale' | 'summary_age_seconds'>,
): boolean {
  if (product.summary_stale) return true
  return (
    typeof product.summary_age_seconds === 'number' &&
    Number.isFinite(product.summary_age_seconds) &&
    product.summary_age_seconds >= STALE_SUMMARY_SECONDS
  )
}

export type AlertAudience = 'founder' | 'ops'

const OPS_ALERT_SOURCE_PREFIXES = [
  'worker-pool',
  'worker-stall',
  'opencode:',
  'dolt',
  'fleet',
  'deploy',
  'migration',
  'watchdog',
  'patrol',
] as const

/**
 * Separate founder-attention escalations from routine agent/infra ops alerts.
 * Ops machinery stays in the quiet Ops pill & Feed; only explicit founder escalations
 * or long-running unresolved error alerts tied to a flagship track enter the Needs You rail.
 */
export function alertAudience(
  al: SoftAlert,
  products: ProductScope[] = [],
  nowMs = Date.now(),
): AlertAudience {
  if (al.needs_founder) return 'founder'
  const src = String(al.source || '').trim().toLowerCase()
  const sev = String(al.severity || '').trim().toLowerCase()
  if (sev !== 'error' && sev !== 'critical') return 'ops'
  if (OPS_ALERT_SOURCE_PREFIXES.some((prefix) => src.startsWith(prefix))) {
    return 'ops'
  }
  const bead = String(al.bead || '').trim()
  if (!bead) return 'ops'
  const mapsToFlagship = products.some(
    (p) =>
      !p.is_platform &&
      [...p.tracks, ...p.recently_completed_tracks].some(
        (t) =>
          t.epic_ids.includes(bead) ||
          t.children.some((c) => c.id === bead) ||
          t.alerts?.some((a) => a.bead === bead),
      ),
  )
  if (!mapsToFlagship) return 'ops'
  const ts = Date.parse(al.created_at || al.updated_at || '')
  if (Number.isNaN(ts)) return 'ops'
  return nowMs - ts > 30 * 60 * 1000 ? 'founder' : 'ops'
}

/** Concise human-friendly headline for a quiet ops strip (strips raw env flags & parenthetical noise). */
export function formatOpsAlertHeadline(al: SoftAlert): string {
  const raw = String(al.summary || al.action || al.key || '').trim()
  if (!raw) return 'Ops alert'
  const strippedPrefix = raw.replace(/^[a-z0-9_.-]+:\s+/i, '')
  const beforeParen = strippedPrefix.split('(')[0].trim()
  const firstClause = beforeParen.split(/;\s+|\.\s+/)[0].trim()
  const out = firstClause || strippedPrefix || raw
  return out.length > 72 ? `${out.slice(0, 71).trimEnd()}…` : out
}

/** Format an AI brief timestamp in PT ("just now", "6:15 AM", "Yesterday 6:15 AM", or "Dec 10"). */
export function formatBriefTime(isoOrNull?: string | null, nowMs = Date.now()): string {
  if (!isoOrNull) return 'not yet generated'
  const ts = Date.parse(isoOrNull)
  if (Number.isNaN(ts)) return 'not yet generated'
  const ageSec = Math.max(0, Math.round((nowMs - ts) / 1000))
  if (ageSec < 90) return 'just now'

  const tz = getDisplayTimeZone()
  const dateFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const timeFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
  const d = new Date(ts)
  const nowDate = new Date(nowMs)
  const yestDate = new Date(nowMs - 86_400_000)

  const targetDay = dateFmt.format(d)
  const clock = timeFmt.format(d)
  if (targetDay === dateFmt.format(nowDate)) return clock
  if (targetDay === dateFmt.format(yestDate)) return `Yesterday ${clock}`
  const shortDay = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
  }).format(d)
  return shortDay
}

export interface TrackAttentionCallout {
  kind: 'blocked' | 'needs_decision'
  text: string
}

function cleanCalloutText(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(/^[·•\-:\s]+/, '')
    .trim()
}

/**
 * Resolve a single crisp attention callout ONLY for `blocked` or `needs_decision` tracks.
 * Returns null for active, queued, verifying_dev, and shipped tracks so collapsed Home cards
 * stay scannable without SHA or routine milestone clutter.
 */
export function resolveTrackAttentionCallout(track: ScopeTrack): TrackAttentionCallout | null {
  if (track.status === 'needs_decision') {
    const raw =
      cleanCalloutText(track.needs?.[0]?.title) ||
      cleanCalloutText(track.next_milestone) ||
      cleanCalloutText(track.alerts?.[0]?.summary) ||
      cleanCalloutText(track.latest_proof)
    if (!raw) return null
    const text = raw.replace(/^(needs decision|decision)\s*:\s*/i, '').trim() || raw
    return { kind: 'needs_decision', text }
  }

  if (track.status === 'blocked') {
    const blockedChild =
      track.children?.find((c) => c.blocker_tier === 'red')?.title ||
      track.children?.find((c) => c.status === 'blocked')?.title
    const raw =
      cleanCalloutText(track.alerts?.[0]?.summary) ||
      cleanCalloutText(blockedChild) ||
      cleanCalloutText(track.next_milestone) ||
      cleanCalloutText(track.latest_proof)
    if (!raw) return null
    const text = raw.replace(/^blocked\s*:\s*/i, '').trim() || raw
    return { kind: 'blocked', text }
  }

  return null
}

export function formatTrackStatusWord(track: ScopeTrack, nowMs = Date.now()): string {
  const workers = track.active_workers?.length || 0
  switch (track.status) {
    case 'blocked':
      return track.blocked > 1 ? `${track.blocked} blocked` : 'Blocked'
    case 'needs_decision':
      return 'Needs you'
    case 'verifying_dev':
      return 'verifying DEV'
    case 'shipped':
      return track.shipped_at ? `shipped ${formatShortAge(track.shipped_at, nowMs)}` : 'shipped'
    case 'active':
      return workers > 0
        ? workers === 1
          ? 'working'
          : `${workers} working`
        : track.in_progress > 0
          ? 'in progress'
          : 'in progress'
    case 'waiting':
      return 'up next'
    case 'queued':
    default:
      return 'up next'
  }
}

/**
 * Calm Linear Craft single-hue restraint:
 * - Emerald (`live`) ONLY when workers are actively running
 * - Amber (`attn`) ONLY when decision needed
 * - Coral (`risk`) ONLY when hard-blocked
 * - Healthy waiting / verifying / shipped / queued / in-progress-no-worker read calm neutral grey (`muted`)
 */
export function trackStatusTone(track: ScopeTrack): TrackVisualTone {
  switch (track.status) {
    case 'blocked':
      return 'risk'
    case 'needs_decision':
      return 'attn'
    case 'active':
      return (track.active_workers?.length || 0) > 0 ? 'live' : 'muted'
    case 'waiting':
    case 'verifying_dev':
    case 'shipped':
    case 'queued':
    default:
      return 'muted'
  }
}

export function trackShouldPulse(track: ScopeTrack): boolean {
  return track.status === 'active' && (track.active_workers?.length || 0) > 0
}

/**
 * Child-row tone obeys the blocker classification contract:
 * - Only gate-linked red blockers (`blocker_tier === 'red'`) render coral (`risk`).
 * - Non-gated `status === 'blocked'` items render neutral muted grey (`muted`).
 */
export function childStatusTone(
  child: Pick<ScopeChildIssue, 'status' | 'blocker_tier'>,
): TrackVisualTone {
  if (child.blocker_tier === 'red') return 'risk'
  const st = (child.status || 'open').toLowerCase()
  if (st === 'blocked' || child.blocker_tier === 'muted') return 'muted'
  switch (st) {
    case 'shipped':
    case 'done':
    case 'closed':
    case 'active':
    case 'in_progress':
      return 'live'
    case 'needs_decision':
      return 'attn'
    default:
      return 'muted'
  }
}

export function formatChildStatusLabel(
  child: Pick<ScopeChildIssue, 'status' | 'blocker_tier'>,
): string {
  if (child.blocker_tier === 'red') return 'blocked'
  if (child.blocker_tier === 'muted') return 'waiting'
  return (child.status || 'open').replace('_', ' ')
}

export function formatShortAge(isoOrNull?: string | null, nowMs = Date.now()): string {
  if (!isoOrNull) return '—'
  const ts = Date.parse(isoOrNull)
  if (Number.isNaN(ts)) return '—'
  return formatSecondsAgo(Math.max(0, Math.round((nowMs - ts) / 1000)))
}

export function formatSecondsAgo(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '—'
  const clean = Math.max(0, Math.round(sec))
  if (clean < 60) return `${clean}s`
  if (clean < 3600) return `${Math.floor(clean / 60)}m`
  if (clean < 86400) return `${Math.floor(clean / 3600)}h`
  return `${Math.floor(clean / 86400)}d`
}

export function partitionProductTracks(
  product: ProductScope,
  expandedOverflow: boolean,
  showCompletedRecently: boolean,
): {
  visibleTracks: ScopeTrack[]
  overflowCount: number
  completedOlderTracks: ScopeTrack[]
} {
  const all = product.tracks || []
  const overflowCount = Math.max(0, all.length - VISIBLE_TRACKS_LIMIT)
  const primary = expandedOverflow ? all : all.slice(0, VISIBLE_TRACKS_LIMIT)
  const completedOlderTracks = product.recently_completed_tracks || []
  return {
    visibleTracks: showCompletedRecently ? [...primary, ...completedOlderTracks] : primary,
    overflowCount,
    completedOlderTracks,
  }
}

export function partitionProductsLayout(products: ProductScope[]): {
  primaryProducts: ProductScope[]
  secondaryProducts: ProductScope[]
} {
  const primaryProducts: ProductScope[] = []
  const secondaryProducts: ProductScope[] = []
  for (const p of products) {
    if (!p.is_platform && primaryProducts.length < 2) {
      primaryProducts.push(p)
    } else {
      secondaryProducts.push(p)
    }
  }
  return { primaryProducts, secondaryProducts }
}

export function trackDeepLinkKey(repo: string, trackId: string): string {
  return `${repo}:${trackId}`
}

export function parseTrackDeepLink(
  raw: string | undefined,
  products: ProductScope[],
): { product: ProductScope; track: ScopeTrack } | null {
  if (!raw) return null
  const idx = raw.indexOf(':')
  if (idx <= 0) return null
  const repo = raw.slice(0, idx)
  const tid = raw.slice(idx + 1)
  const product = products.find((p) => p.repo === repo)
  if (!product) return null
  const track = [...product.tracks, ...product.recently_completed_tracks].find((t) => t.id === tid)
  return track ? { product, track } : null
}

/** What the Issues view needs to scope itself to one track: its name and the ids of its own issues. */
export interface TrackScope {
  key: string
  label: string
  issueIds: ReadonlySet<string>
}

/**
 * The scope a track deep link opens on the Issues view: that track's own issues,
 * by id. The board's issues carry no repo or track, so a track's `children` are
 * the one honest link from the track to its issues. Null for a key no product has.
 */
export function trackScopeFor(raw: string | undefined, products: ProductScope[] | undefined): TrackScope | null {
  const match = parseTrackDeepLink(raw, products ?? [])
  if (!match) return null
  return {
    key: trackDeepLinkKey(match.product.repo, match.track.id),
    label: match.track.name || match.track.id,
    issueIds: new Set(match.track.children.map((c) => c.id).filter(Boolean)),
  }
}

/**
 * Resolve a repo/lead string to a live `agy` or `lead` session target.
 * Order: explicit product scope target -> exact `<repo>:agy` / `<repo>:oc` in targets
 * -> matching Board lead -> the configured fallback agy target (when set and live)
 * -> first available agy/web target.
 */
export function resolveScopeChatTarget(opts: {
  role: 'agy' | 'lead'
  repo?: string
  leadName?: string
  products?: ProductScope[]
  targets: ReviewTarget[]
  leads?: LeadRow[]
  /** Deployment-configured last-resort agy target; empty (default) falls through to the first available. */
  fallbackAgyTarget?: string
}): { targetName: string; displayLabel: string } | null {
  const { role, repo = '', leadName = '', products = [], targets, leads = [], fallbackAgyTarget = '' } = opts
  const norm = (s: string) => s.trim().toLowerCase()
  const byName = new Map(targets.map((t) => [t.target_name, t]))

  const candidates = new Set<string>()
  if (repo.trim()) candidates.add(norm(repo))
  if (leadName.trim()) candidates.add(norm(leadName))

  // Expand candidates using ProductScope targets + LeadRow aliases/repos
  for (const p of products) {
    const keys = [p.repo, p.product_name].map(norm).filter(Boolean)
    if (keys.some((k) => candidates.has(k))) {
      candidates.add(norm(p.repo))
      if (role === 'agy' && p.agy_target && byName.has(p.agy_target)) {
        return {
          targetName: p.agy_target,
          displayLabel: `${p.repo} · agy`,
        }
      }
      if (role === 'lead' && p.lead_target && byName.has(p.lead_target)) {
        return {
          targetName: p.lead_target,
          displayLabel: `${p.repo} · lead`,
        }
      }
      if (p.lead_target) candidates.add(leadBase(p.lead_target))
      if (p.agy_target) candidates.add(leadBase(p.agy_target))
    }
  }

  for (const l of leads) {
    const keys = [l.slug, l.lead, l.repo || '', l.agy_alias || '', ...(l.aliases || [])].map(norm).filter(Boolean)
    if (keys.some((k) => candidates.has(k))) {
      for (const k of keys) candidates.add(k)
      if (role === 'agy' && l.agy_alias && byName.has(l.agy_alias)) {
        return {
          targetName: l.agy_alias,
          displayLabel: `${leadDisplayName(l, l.repo || l.slug || leadBase(l.agy_alias))} · agy`,
        }
      }
    }
  }

  const desiredTargets = targets.filter((t) => (role === 'agy' ? isAgy(t) : !isAgy(t) && !isCfHarness(t)))
  for (const t of desiredTargets) {
    const dirBase = t.directory ? t.directory.split('/').filter(Boolean).pop()?.toLowerCase() || '' : ''
    const keys = [t.target_name, leadBase(t.target_name), t.window_label || '', dirBase].map(norm).filter(Boolean)
    if (keys.some((k) => candidates.has(k))) {
      const repoLabel = repo.trim() || dirBase || leadBase(t.target_name)
      return {
        targetName: t.target_name,
        displayLabel: `${repoLabel} · ${role}`,
      }
    }
  }

  if (role === 'agy') {
    const wanted = norm(fallbackAgyTarget)
    if (wanted) {
      const fallbackAgy = desiredTargets.find((t) => norm(t.target_name) === wanted)
      if (fallbackAgy) {
        return {
          targetName: fallbackAgy.target_name,
          displayLabel: `${leadBase(fallbackAgy.target_name)} · agy`,
        }
      }
    }
  }

  if (desiredTargets[0]) {
    const fallback = desiredTargets[0]
    return {
      targetName: fallback.target_name,
      displayLabel: `${leadBase(fallback.target_name)} · ${role}`,
    }
  }
  return null
}

/** Resolve the button label `<repo> · agy` cleanly from a Decision or Blocker repo/owner/product. */
export function resolveRepoShortNameForItem(opts: {
  repo?: string
  lead?: string
  beadId?: string
  products?: ProductScope[]
  leads?: LeadRow[]
}): string {
  const { repo = '', lead = '', beadId = '', products = [], leads = [] } = opts
  const cleanRepo = repo.trim()
  if (cleanRepo) {
    const matchProd = products.find((p) => p.repo.toLowerCase() === cleanRepo.toLowerCase())
    if (matchProd) return matchProd.repo
  }
  if (beadId) {
    for (const p of products) {
      const hit = [...p.tracks, ...p.recently_completed_tracks].some(
        (t) =>
          t.epic_ids.includes(beadId) ||
          t.children.some((c) => c.id === beadId) ||
          t.needs?.some((n) => n.id === beadId) ||
          t.alerts?.some((a) => a.bead === beadId),
      )
      if (hit || p.unmapped_active.some((u) => u.id === beadId)) return p.repo
    }
  }
  const cleanLead = lead.trim()
  if (cleanLead) {
    const lr = leads.find(
      (l) =>
        l.slug.toLowerCase() === cleanLead.toLowerCase() ||
        l.lead.toLowerCase() === cleanLead.toLowerCase(),
    )
    if (lr?.repo) return lr.repo
    return cleanLead
  }
  return cleanRepo
}

/**
 * The label a repo chip / button shows for a canonical repo: the owning lead's
 * `display_name` when it set one, else the repo itself. Display only. Every resolver
 * (`resolveRepoShortNameForItem`, `resolveScopeChatTarget`) and every route, filter and
 * link keeps the canonical repo; wrap the result at the point it is rendered.
 */
export function repoDisplayName(repo: string, leads: LeadRow[]): string {
  const clean = repo.trim()
  if (!clean) return clean
  const row = leads.find((l) => (l.repo || l.slug).toLowerCase() === clean.toLowerCase())
  // Only a configured display name changes the label: an unrenamed or unknown repo is returned untouched.
  return row?.display_name?.trim() || clean
}

/** Resolve human-readable product name for a repo slug, falling back to the slug itself. */
export function resolveProductDisplayName(repo: string, products: ProductScope[] = [], leads: LeadRow[] = []): string {
  const clean = repo.trim()
  if (!clean) return 'Workspace'
  const row = leads.find((l) =>
    [l.repo, l.slug].some((key) => (key || '').trim().toLowerCase() === clean.toLowerCase()),
  )
  // A configured lead display_name is the terminal display step and wins over a product
  // scope's name; else the product name, else the bare repo. The canonical `repo` itself
  // is never changed.
  const configured = row?.display_name?.trim()
  if (configured) return configured
  const hit = products.find((p) => p.repo.toLowerCase() === clean.toLowerCase())
  return hit?.product_name?.trim() || clean
}

/**
 * The owner label a Feed row shows: a leading canonical repo or slug is rewritten to the
 * owning lead's configured `display_name`, keeping any trailing role suffix (`owner`,
 * `worker`, ...). Labels that do not start with a renamed lead's repo/slug are untouched.
 * Display only: every key, filter and link stays canonical.
 */
export function ownerDisplayLabel(label: string, leads: LeadRow[] = []): string {
  const raw = (label || '').trim()
  if (!raw) return raw
  const match = /^(\S+)([\s\S]*)$/.exec(raw)
  if (!match) return raw
  const [, token, rest] = match
  const row = leads.find((l) =>
    [l.repo, l.slug].some((key) => (key || '').trim().toLowerCase() === token.toLowerCase()),
  )
  const display = row?.display_name?.trim()
  if (!display) return raw
  return display + rest
}

const CHILD_STATUS_ORDER: Record<string, number> = {
  in_progress: 0,
  blocked: 1,
  open: 2,
  closed: 3,
}

/**
 * Deterministic child-task sort for Track accordions & Slide-Over Drawer:
 * in_progress -> blocked -> open -> closed, then natural alphanumeric ID sort
 * (e.g. demo-100.2, .3, .4, .5).
 */
export function sortScopeChildren(children: ScopeChildIssue[]): ScopeChildIssue[] {
  return [...children].sort((a, b) => {
    const ra = CHILD_STATUS_ORDER[(a.status || 'open').toLowerCase()] ?? 4
    const rb = CHILD_STATUS_ORDER[(b.status || 'open').toLowerCase()] ?? 4
    if (ra !== rb) return ra - rb
    return String(a.id || '').localeCompare(String(b.id || ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    })
  })
}

export function trackToContextChip(track: ScopeTrack): ComposerContextItem {
  const progress = track.total > 0 ? `${track.done}/${track.total}` : track.status
  return {
    key: `track:${track.repo}:${track.id}`,
    kind: 'track',
    repo: track.repo,
    title: track.name,
    subtitle: progress,
    status: track.status,
    beadIds: track.epic_ids,
    latestProof: track.latest_proof || undefined,
    nextMilestone: track.next_milestone || undefined,
  }
}

export function epicToContextChip(epic: ScopeEpicRef, repo: string): ComposerContextItem {
  return {
    key: `epic:${repo}:${epic.id}`,
    kind: 'epic',
    repo,
    title: epic.title || epic.id,
    subtitle: epic.id,
    status: epic.status,
    beadIds: [epic.id],
  }
}

export function decisionToContextChip(item: QueueItem, repo: string): ComposerContextItem {
  return {
    key: `decision:${item.id}`,
    kind: 'decision',
    repo,
    title: item.ask_headline || item.ask || item.title,
    subtitle: item.id,
    beadIds: [item.id, ...(item.blocked_work?.map((b) => b.id) || [])],
    recommendation: item.rec || undefined,
    source: item.owner_label || item.lead || undefined,
  }
}

export function blockerToContextChip(alert: SoftAlert, repo: string): ComposerContextItem {
  return {
    key: `blocker:${alert.key}`,
    kind: 'blocker',
    repo,
    title: alert.summary,
    subtitle: alert.bead || alert.source || alert.key,
    beadIds: alert.bead ? [alert.bead] : undefined,
    recommendation: alert.action || undefined,
    severity: alert.severity,
    source: alert.source,
  }
}

export function dedupeContextChips(items: ComposerContextItem[]): ComposerContextItem[] {
  const map = new Map<string, ComposerContextItem>()
  for (const item of items) {
    map.set(item.key, item)
  }
  return Array.from(map.values())
}

export function formatContextChipLabel(item: ComposerContextItem): string {
  return item.subtitle ? `${item.title} · ${item.subtitle}` : item.title
}

/**
 * Silently prepend a compact 2-4 line `[Context: ...]` header when dispatching a prompt
 * from Composer Context Chips.
 */
export function formatContextPromptHeader(items: ComposerContextItem[]): string {
  if (items.length === 0) return ''
  if (items.length === 1) {
    const it = items[0]
    const headBits = [`[Context: ${it.kind} (${it.repo}) — ${it.title}`]
    if (it.subtitle) headBits.push(`(${it.subtitle})`)
    const line1 = `${headBits.join(' ')}]`
    const extra: string[] = []
    if (it.beadIds && it.beadIds.length > 0) extra.push(`Beads: ${it.beadIds.slice(0, 6).join(', ')}`)
    if (it.recommendation) extra.push(`Rec/Action: ${it.recommendation}`)
    else if (it.latestProof) extra.push(`Latest proof: ${it.latestProof}`)
    if (it.nextMilestone) extra.push(`Next: ${it.nextMilestone}`)
    return [line1, ...extra].slice(0, 4).join('\n')
  }

  const lines: string[] = [
    `[Context: ${items.length} selected items (${Array.from(new Set(items.map((i) => i.repo))).join(', ')})]`,
  ]
  for (const it of items.slice(0, 3)) {
    const ref = it.beadIds?.[0] || it.subtitle || ''
    const detail = [it.subtitle, it.recommendation || it.nextMilestone].filter(Boolean).join(' · ')
    lines.push(`- [${it.kind}] ${it.title}${ref && ref !== it.subtitle ? ` (${ref})` : ''}${detail ? `: ${detail}` : ''}`)
  }
  if (items.length > 3) {
    lines.push(`- ...and ${items.length - 3} more selected item(s)`)
  }
  return lines.slice(0, 4).join('\n')
}

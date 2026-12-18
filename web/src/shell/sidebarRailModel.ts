import { isLive, leadBase, visibleWorkers } from '../sessions/labels.ts'
import { ULTRA_PX, WIDE_PX } from '../lib/feedDock.ts'
import {
  activeLimitNotices,
  colabBarPct,
  colabTone,
  formatCompactCount,
  hostResourceTone,
  llmQuotaTone,
  type QuotaTone,
} from '../views/fleetUsageModel.ts'
import type {
  EvalsResponse,
  EvalsTelemetryRow,
  LeadRow,
  ReviewTarget,
  SidebarConfig,
  UsageLimitNotice,
  UsageProvider,
  UsageResponse,
  WorkerSession,
} from '../types'

export const DEFAULT_SIDEBAR_CONFIG: SidebarConfig = {
  primary_leads: [],
  agy_only_leads: [],
  collapse_secondary_sections: true,
  fallback_agy_target: '',
}

export function normalizeSidebarConfig(raw?: Partial<SidebarConfig> | null): SidebarConfig {
  const cleanList = (vals: unknown): string[] =>
    Array.isArray(vals)
      ? vals.map((v) => String(v || '').trim()).filter(Boolean)
      : []
  const repos = raw?.repos
  return {
    primary_leads: cleanList(raw?.primary_leads),
    agy_only_leads: cleanList(raw?.agy_only_leads),
    collapse_secondary_sections:
      typeof raw?.collapse_secondary_sections === 'boolean' ? raw.collapse_secondary_sections : true,
    ...(Array.isArray(repos) || (repos && typeof repos === 'object') ? { repos } : {}),
    fallback_agy_target: typeof raw?.fallback_agy_target === 'string' ? raw.fallback_agy_target.trim() : '',
  }
}

/** Why a worker should surface even when routine workers stay collapsed. */
export function workerAttentionReason(w: WorkerSession): string {
  if (w.needs_attention) {
    if (w.needs_attention === 'permission') return 'perm'
    if (w.needs_attention === 'question') return 'input'
    return String(w.needs_attention)
  }
  const state = String(w.worker_state || '').toLowerCase()
  if (state === 'stalled' || state === 'failed' || state === 'error') return state
  return ''
}

export function workerNeedsSurface(w: WorkerSession): boolean {
  return Boolean(workerAttentionReason(w))
}

export interface SidebarLeadChair {
  key: string
  label: string
  web?: ReviewTarget
  agy?: ReviewTarget
  /** The target a sidebar click opens: the lead itself, or its agy when the lead has no web surface. */
  defaultOpenTarget: string
  isWorking: boolean
  needsAttention: boolean
  agyUnread: boolean
  webUnread: boolean
  hasUnreadWorker: boolean
  activeWorkers: WorkerSession[]
  idleWorkers: WorkerSession[]
  /** Errored, stalled or needs-attention workers that surface even when routine workers are collapsed. */
  attentionWorkers: WorkerSession[]
  totalWorkers: number
}

export interface SidebarRailModel {
  config: SidebarConfig
  primaryLeads: SidebarLeadChair[]
  secondaryLeads: SidebarLeadChair[]
  primaryRemoteGroups: ReviewTarget[]
  secondaryRemoteGroups: ReviewTarget[]
  /** Active/selected/unread ad-hoc agy sessions kept visible above More. */
  visibleAdhocAgy: ReviewTarget[]
  /** Secondary unpaired agy sessions placed under More when collapse_secondary_sections is true. */
  secondaryAgy: ReviewTarget[]
  /** Remaining unpaired agy sessions when collapse_secondary_sections is false. */
  uncollapsedAgy: ReviewTarget[]
  /** Cloudflare Native targets when collapse_secondary_sections is false. */
  uncollapsedCfHarness: ReviewTarget[]
  /** Cloudflare Native targets tucked under More when collapse_secondary_sections is true. */
  secondaryCfHarness: ReviewTarget[]
  moreCount: number
  moreHasWorking: boolean
  moreHasUnread: boolean
}

export interface BuildSidebarRailInput {
  web: ReviewTarget[]
  loneAgy: ReviewTarget[]
  cfHarness: ReviewTarget[]
  remotePoolGroups: ReviewTarget[]
  agyPeer: (targetName: string) => ReviewTarget | undefined
  leadRow: (targetName: string) => LeadRow | undefined
  config?: Partial<SidebarConfig> | null
  unreadAgy?: Set<string>
  unreadTargets?: Set<string>
  unseenTargets?: Set<string>
  settledAgy?: Set<string>
  snoozedAgy?: Record<string, number>
  selectedTargets?: Set<string>
  nowMs?: number
}

export function collectLeadMatchKeys(
  target: ReviewTarget,
  leadRow?: LeadRow,
  agyPeer?: ReviewTarget,
): Set<string> {
  const keys = new Set<string>()
  const add = (val?: string) => {
    const clean = (val || '').trim().toLowerCase()
    if (!clean) return
    keys.add(clean)
    const base = leadBase(clean)
    if (base) keys.add(base)
  }
  add(target.target_name)
  add(target.window_label)
  if (leadRow) {
    add(leadRow.slug)
    add(leadRow.lead)
    for (const alias of leadRow.aliases ?? []) add(alias)
  }
  if (agyPeer) {
    add(agyPeer.target_name)
    add(agyPeer.window_label)
  }
  return keys
}

export function matchConfiguredLeadIndex(keys: Set<string>, configuredList: string[]): number {
  for (let i = 0; i < configuredList.length; i += 1) {
    const raw = configuredList[i].trim().toLowerCase()
    if (!raw) continue
    if (keys.has(raw) || keys.has(leadBase(raw))) {
      return i
    }
  }
  return -1
}

export function buildSidebarRailModel(input: BuildSidebarRailInput): SidebarRailModel {
  const config = normalizeSidebarConfig(input.config)
  const unreadAgy = input.unreadAgy ?? new Set<string>()
  const unreadTargets = input.unreadTargets ?? new Set<string>()
  const unseenTargets = input.unseenTargets ?? new Set<string>()
  const settledAgy = input.settledAgy ?? new Set<string>()
  const snoozedAgy = input.snoozedAgy ?? {}
  const selectedTargets = input.selectedTargets ?? new Set<string>()
  const nowMs = input.nowMs ?? Date.now()

  const buildChair = (web: ReviewTarget | undefined, agy: ReviewTarget | undefined): SidebarLeadChair => {
    const primary = web || agy!
    const key = primary.target_name
    const workers = web ? visibleWorkers(web) : []
    const attentionWorkers = workers.filter(workerNeedsSurface)
    const activeWorkers = workers.filter((w) => Boolean(w.active) || workerNeedsSurface(w))
    const idleWorkers = workers.filter((w) => !w.active && !workerNeedsSurface(w))
    const agyUnread = Boolean(agy && (unreadAgy.has(agy.target_name) || unreadTargets.has(agy.target_name)))
    const webUnread = Boolean(web && unreadTargets.has(web.target_name))
    const hasUnreadWorker = workers.some((w) => unreadTargets.has(`worker:${w.session_id}`))
    const needsAttention = Boolean(
      web?.needs_attention || agy?.needs_attention || workers.some(workerNeedsSurface),
    )
    const isWorking = Boolean(
      (web && isLive(web.state)) ||
        (agy && isLive(agy.state)) ||
        activeWorkers.some((w) => Boolean(w.active)),
    )
    // The legacy agy-only config key is parsed for compatibility and ignored: a lead with no web
    // surface still opens its agy, but that is a property of the lead, not of the config.
    const defaultOpenTarget = !web && agy ? agy.target_name : key
    return {
      key,
      label: leadBase(key),
      web,
      agy,
      defaultOpenTarget,
      isWorking,
      needsAttention,
      agyUnread,
      webUnread,
      hasUnreadWorker,
      activeWorkers,
      idleWorkers,
      attentionWorkers,
      totalWorkers: workers.length,
    }
  }

  let primaryLeads: SidebarLeadChair[] = []
  let secondaryLeads: SidebarLeadChair[] = []
  const promotedLoneAgy = new Set<string>()

  if (config.primary_leads.length === 0) {
    primaryLeads = input.web.map((w) => buildChair(w, input.agyPeer(w.target_name)))
  } else {
    const matched: Array<{ idx: number; order: number; chair: SidebarLeadChair }> = []
    let order = 0
    for (const w of input.web) {
      const peer = input.agyPeer(w.target_name)
      const keys = collectLeadMatchKeys(w, input.leadRow(w.target_name), peer)
      const idx = matchConfiguredLeadIndex(keys, config.primary_leads)
      const chair = buildChair(w, peer)
      if (idx >= 0) {
        matched.push({ idx, order: order++, chair })
      } else {
        secondaryLeads.push(chair)
      }
    }
    for (const a of input.loneAgy) {
      const keys = collectLeadMatchKeys(a, input.leadRow(a.target_name))
      const idx = matchConfiguredLeadIndex(keys, config.primary_leads)
      if (idx >= 0) {
        promotedLoneAgy.add(a.target_name)
        matched.push({ idx, order: order++, chair: buildChair(undefined, a) })
      }
    }
    matched.sort((a, b) => (a.idx !== b.idx ? a.idx - b.idx : a.order - b.order))
    primaryLeads = matched.map((m) => m.chair)
  }

  const remainingLoneAgy = input.loneAgy.filter((t) => !promotedLoneAgy.has(t.target_name))
  const primaryRemoteGroups = config.primary_leads.length === 0 ? input.remotePoolGroups : []
  const secondaryRemoteGroups = config.primary_leads.length === 0 ? [] : input.remotePoolGroups

  const visibleAdhocAgy: ReviewTarget[] = []
  const secondaryAgy: ReviewTarget[] = []
  const uncollapsedAgy: ReviewTarget[] = []

  if (config.collapse_secondary_sections) {
    for (const t of remainingLoneAgy) {
      const unread = unreadAgy.has(t.target_name) || unreadTargets.has(t.target_name)
      const hasUnseen = unread || unseenTargets.has(t.target_name)
      const isSettled = settledAgy.has(t.target_name) && !hasUnseen
      const snoozeUntil = snoozedAgy[t.target_name]
      const isSnoozed = Boolean(snoozeUntil && snoozeUntil > nowMs) && !hasUnseen
      const keepVisible =
        Boolean(t.adhoc) &&
        !isSettled &&
        !isSnoozed &&
        (isLive(t.state) || hasUnseen || selectedTargets.has(t.target_name))
      if (keepVisible) visibleAdhocAgy.push(t)
      else secondaryAgy.push(t)
    }
  } else {
    uncollapsedAgy.push(...remainingLoneAgy)
  }

  const secondaryCfHarness = config.collapse_secondary_sections ? input.cfHarness : []
  const uncollapsedCfHarness = config.collapse_secondary_sections ? [] : input.cfHarness

  const moreCount =
    secondaryLeads.length +
    secondaryRemoteGroups.length +
    secondaryCfHarness.length +
    secondaryAgy.length

  const moreHasWorking =
    secondaryLeads.some((c) => c.isWorking) ||
    secondaryRemoteGroups.some((g) => visibleWorkers(g).some((w) => Boolean(w.active))) ||
    secondaryCfHarness.some((t) => isLive(t.state)) ||
    secondaryAgy.some((t) => isLive(t.state))

  const moreHasUnread =
    secondaryLeads.some((c) => c.agyUnread || c.webUnread || c.hasUnreadWorker || c.needsAttention) ||
    secondaryRemoteGroups.some((g) => visibleWorkers(g).some((w) => unreadTargets.has(`worker:${w.session_id}`))) ||
    secondaryAgy.some(
      (t) =>
        unreadAgy.has(t.target_name) ||
        unreadTargets.has(t.target_name) ||
        t.state === 'error' ||
        Boolean(t.needs_attention),
    )

  return {
    config,
    primaryLeads,
    secondaryLeads,
    primaryRemoteGroups,
    secondaryRemoteGroups,
    visibleAdhocAgy,
    secondaryAgy,
    uncollapsedAgy,
    uncollapsedCfHarness,
    secondaryCfHarness,
    moreCount,
    moreHasWorking,
    moreHasUnread,
  }
}


// --- Tall sidebar expansion, host/worker summary, and slot map (bd-l0134.5) ---
//
// Width tiers reuse the single source of truth in lib/feedDock.ts (never redefined
// here). Tall-sidebar decisions are height-only and are evaluated when a media
// query changes (mount/resize), never on live session data updates.

export const TALL_MIN_HEIGHT_PX = 950
export const SLOT_MAP_MIN_HEIGHT_PX = 1200
export const SLOT_MAP_MIN_TILES = 3
export const TALL_QUERY = `(min-height: ${TALL_MIN_HEIGHT_PX}px)`
export const SLOT_MAP_QUERY = `(min-height: ${SLOT_MAP_MIN_HEIGHT_PX}px)`

export const WORKERS_EXPANDED_KEY = 'amaryl.sidebar.workers.expanded.v1'
export type WorkerExpandPrefs = Record<string, boolean>

export type SidebarWidthTier = 'compact' | 'wide' | 'ultra'

/** Width bucket derived from the shared wide/ultra breakpoints in feedDock.ts. */
export function sidebarWidthTier(widthPx: number): SidebarWidthTier {
  if (widthPx >= ULTRA_PX) return 'ultra'
  if (widthPx >= WIDE_PX) return 'wide'
  return 'compact'
}

export function isTallSidebarHeight(heightPx: number): boolean {
  return heightPx >= TALL_MIN_HEIGHT_PX
}

export function shouldShowSlotMap(heightPx: number, tileCount: number): boolean {
  return heightPx >= SLOT_MAP_MIN_HEIGHT_PX && tileCount >= SLOT_MAP_MIN_TILES
}

type ReadableStorage = { getItem(key: string): string | null }
type WritableStorage = { setItem(key: string, value: string): void }

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function loadWorkerExpandPrefs(storage: ReadableStorage | null = defaultStorage()): WorkerExpandPrefs {
  try {
    const raw = storage?.getItem(WORKERS_EXPANDED_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: WorkerExpandPrefs = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key && typeof value === 'boolean') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export function saveWorkerExpandPrefs(
  prefs: WorkerExpandPrefs,
  storage: WritableStorage | null = defaultStorage(),
): void {
  try {
    storage?.setItem(WORKERS_EXPANDED_KEY, JSON.stringify(prefs))
  } catch {
    /* ignore */
  }
}

/**
 * Whether a lead's worker section renders expanded.
 *
 * An explicit user toggle always wins (and is persisted across reloads). With no
 * explicit choice, routine workers stay tucked behind the compact count chip on
 * tall viewports too (bd-l0134.8); only errored/stalled/needs-attention workers
 * surface separately (see `workerNeedsSurface`).
 */
export function workersExpandedFor(
  leadKey: string,
  tall: boolean,
  runningWorkers: number,
  prefs: WorkerExpandPrefs,
): boolean {
  void tall
  void runningWorkers
  const explicit = prefs[leadKey]
  if (typeof explicit === 'boolean') return explicit
  return false
}

export interface SidebarHostWorkerSummary {
  hostLabel: string
  memoryUsedPct: number | null
  memoryFreeGb: number | null
  cpuUsedPct: number | null
  runningWorkers: number
  totalWorkers: number
  remoteWorkers: number | null
  text: string
  detail: string
}

/** One-line host + worker summary shown above the Quota card on tall sidebars. */
export function summarizeHostWorkers(
  usage: UsageResponse | null | undefined,
  rail: Pick<SidebarRailModel, 'primaryLeads' | 'secondaryLeads' | 'primaryRemoteGroups' | 'secondaryRemoteGroups'>,
): SidebarHostWorkerSummary {
  const host = usage?.compute?.host
  const hostLabel = (host?.label || 'Host').trim() || 'Host'
  const memoryUsedPct = host?.memory?.available ? Math.max(0, Math.min(100, Math.round(host.memory.used_pct))) : null
  const memoryFreeGb = host?.memory?.available ? host.memory.free_gb : null
  const cpuUsedPct = host?.cpu?.available ? Math.max(0, Math.min(100, Math.round(host.cpu.used_pct))) : null

  let runningWorkers = 0
  let totalWorkers = 0
  const countWorkers = (workers: WorkerSession[]) => {
    totalWorkers += workers.length
    runningWorkers += workers.filter((w) => Boolean(w.active) || Boolean(w.needs_attention)).length
  }
  for (const chair of [...rail.primaryLeads, ...rail.secondaryLeads]) {
    totalWorkers += chair.totalWorkers
    runningWorkers += chair.activeWorkers.length
  }
  for (const group of [...rail.primaryRemoteGroups, ...rail.secondaryRemoteGroups]) {
    countWorkers(visibleWorkers(group))
  }

  const colab = usage?.compute?.colab
  const remoteWorkers =
    colab?.available && typeof colab.remote_active_workers === 'number' ? colab.remote_active_workers : null

  const memText = memoryUsedPct === null ? 'RAM n/a' : `RAM ${memoryUsedPct}%`
  const workerText =
    totalWorkers === 0
      ? 'no workers'
      : `${runningWorkers} of ${totalWorkers} ${totalWorkers === 1 ? 'worker' : 'workers'} running`
  const text = `${hostLabel} · ${memText} · ${workerText}`

  const memDetail =
    memoryUsedPct === null
      ? 'memory telemetry unavailable'
      : `${memoryUsedPct}% used (${memoryFreeGb?.toFixed(1) ?? '?'} GB free of ${host?.memory?.total_gb?.toFixed(1) ?? '?'} GB)`
  const cpuDetail = cpuUsedPct === null ? 'CPU n/a' : `CPU ${cpuUsedPct}%`
  const remoteDetail = remoteWorkers === null ? '' : ` · ${remoteWorkers} remote active`
  const detail = `${hostLabel}: ${memDetail} · ${cpuDetail} · workers ${runningWorkers}/${totalWorkers} running${remoteDetail}`

  return {
    hostLabel,
    memoryUsedPct,
    memoryFreeGb,
    cpuUsedPct,
    runningWorkers,
    totalWorkers,
    remoteWorkers,
    text,
    detail,
  }
}

export interface SidebarSlotTile {
  key: string
  side?: string
  label: string
  glyph: string
  tone: string
  running: boolean
}

export interface SidebarSlotSource {
  key?: string
  targetName?: string
  target_name?: string
  label?: string
  side?: string
  state?: string
  active?: boolean
}

type PaneLikeShape = {
  paneCount?: 1 | 2 | number
  visible?: number
  maximized?: string | null
  maximizedSlot?: number | null
  panes?: Record<string, { targetName?: string; label?: string } | undefined>
  /** v3 slots model: ordered PaneSlot list padded to MAX_SLOTS; empty slots have targetName ''. */
  slots?: SidebarSlotSource[]
  layout?: { visible?: number }
  tiles?: SidebarSlotSource[]
}

/**
 * Open session tiles for the slot map. Understands both the current two-pane
 * Panes model and a future multi-slot `slots`/`tiles` collection without
 * coupling to usePanes.ts.
 */
export function collectSlotSources(panes: unknown): SidebarSlotSource[] {
  const p = (panes || {}) as PaneLikeShape
  const raw = Array.isArray(p.slots) ? p.slots : Array.isArray(p.tiles) ? p.tiles : null
  if (raw) {
    // v3 slots model: `layout.visible` trailing slots are on screen, or just the
    // maximized slot. Empty slots (no targetName/key) are not tiles.
    const visible =
      typeof p.layout?.visible === 'number'
        ? p.layout.visible
        : typeof p.visible === 'number'
          ? p.visible
          : p.paneCount === 2
            ? 2
            : raw.length
    const maxIndex =
      typeof p.maximizedSlot === 'number'
        ? p.maximizedSlot
        : p.maximized === 'left'
          ? 0
          : p.maximized === 'right'
            ? 1
            : p.maximized
              ? 0
              : null
    const out: SidebarSlotSource[] = []
    raw.forEach((source, index) => {
      if (!source || !(source.targetName || source.target_name || source.key)) return
      if (maxIndex !== null ? index !== maxIndex : index >= visible) return
      const side = source.side || (index === 0 ? 'left' : index === 1 ? 'right' : `slot-${index + 1}`)
      out.push({ ...source, side, key: source.key || source.targetName || source.target_name })
    })
    return out
  }
  const bySide = p.panes
  if (!bySide) return []
  if (p.maximized) {
    const pane = bySide[p.maximized]
    return pane?.targetName ? [{ side: p.maximized, targetName: pane.targetName, label: pane.label, key: pane.targetName }] : []
  }
  const limit = p.paneCount === 2 ? 2 : 1
  const out: SidebarSlotSource[] = []
  for (const side of ['left', 'right'].slice(0, limit)) {
    const pane = bySide[side]
    if (pane?.targetName) out.push({ side, targetName: pane.targetName, label: pane.label, key: pane.targetName })
  }
  return out
}

export function buildSlotTiles(
  sources: SidebarSlotSource[],
  visual: (name: string) => { glyph: string; tone: string },
  labelFor: (name: string) => string,
): SidebarSlotTile[] {
  return sources.map((source, index) => {
    const targetName = source.targetName || source.target_name || source.key || ''
    const side = source.side || (index === 0 ? 'left' : index === 1 ? 'right' : `slot-${index + 1}`)
    const key = source.key || `${side}:${targetName}`
    const vis = visual(targetName)
    return {
      key,
      side,
      label: source.label || labelFor(targetName),
      glyph: vis.glyph || '•',
      tone: vis.tone || 'slate',
      running: Boolean(source.active) || source.state === 'working',
    }
  })
}

// --- Tall-sidebar macro gauges: Model quality (24h) + Quota & pool (bd-l0134.8) ---

export type SidebarGaugeTone = QuotaTone

export interface SidebarModelQualityRow {
  id: string
  label: string
  provider: string
  role: string
  metricText: string
  metricKind: 'first-pass' | 'error-rate'
  tone: SidebarGaugeTone
  title: string
  regressions: number
  errorRate: number
  /** Exact vendor name shown on the row's second line; empty when the payload has none. */
  vendor: string
}

/** A trailing release date (`-1214`, `-20251214`, `-2026-01-15`) is noise once the vendor is shown separately. */
const RELEASE_DATE_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{4,8})$/

/**
 * Split a model reference into the vendor to show and the concise model name for
 * the narrow sidebar row.
 *
 * `provider` is the vendor. `model` may carry an upstream org prefix
 * (`deepseek/deepseek-v4.1-flash`), which is dropped because the row shows the
 * vendor on its own line and the hover title keeps the verbatim reference. A
 * reference with no vendor but a slash yields its leading segment as the vendor.
 * A trailing release date suffix is dropped as well.
 */
export function splitVendorModel(provider: string, model: string): { vendor: string; label: string } {
  const vendor = String(provider || '').trim()
  const raw = String(model || '').trim()
  const segments = raw.split('/').filter(Boolean)
  const last = segments[segments.length - 1] || raw
  const concise = RELEASE_DATE_SUFFIX.test(last) ? last.replace(RELEASE_DATE_SUFFIX, '') : last
  return { vendor: vendor || (segments.length > 1 ? segments[0] : ''), label: concise || raw }
}

function workerScorecardFor(
  evals: EvalsResponse,
  provider: string,
  model: string,
): EvalsResponse['workers'][number] | undefined {
  const full = provider ? `${provider}/${model}` : model
  return (evals.workers ?? []).find((w) => {
    const candidate = String(w.model || '')
    // With a vendor the reference must match whole: another vendor's upstream id can end
    // with the same `/model` and must not lend its first-pass to this row. Without one,
    // any scorecard ending in the model still counts.
    return candidate === full || (Boolean(model) && !provider && candidate.endsWith(`/${model}`))
  })
}

function telemetryRole(row: EvalsTelemetryRow): string {
  const roles = row.roles && row.roles.length > 0 ? row.roles : [row.role]
  if (roles.includes('worker')) return 'worker'
  if (roles.includes('lead')) return 'lead'
  if (row.role && row.role !== 'all') return String(row.role)
  return 'model'
}

function modelQualityRowFromTelemetry(
  evals: EvalsResponse,
  row: EvalsTelemetryRow,
): SidebarModelQualityRow {
  const provider = String(row.provider || '').trim()
  const model = String(row.model || '').trim() || 'model'
  const scorecard = workerScorecardFor(evals, provider, model)
  const firstPass = typeof scorecard?.first_pass_pct === 'number' && Number.isFinite(scorecard.first_pass_pct)
    ? scorecard.first_pass_pct
    : null
  const regressions = typeof scorecard?.regressions_7d === 'number' ? scorecard.regressions_7d : 0
  const canary = String(scorecard?.canary_verdict || '').toUpperCase()
  const errorRate = typeof row.error_rate === 'number' && Number.isFinite(row.error_rate) ? row.error_rate : 0
  const highError = errorRate >= 0.02
  const regression = regressions > 0 || canary === 'FAIL' || canary === 'WARN'
  const lowFirstPass = firstPass !== null && firstPass < 80
  const tone: SidebarGaugeTone = regression || highError || lowFirstPass ? 'attn' : firstPass !== null ? 'live' : 'muted'
  const metricKind: 'first-pass' | 'error-rate' = firstPass !== null ? 'first-pass' : 'error-rate'
  const metricText =
    firstPass !== null ? `${firstPass.toFixed(0)}% pass` : `${(errorRate * 100).toFixed(1)}% err`
  const title = [
    provider ? `${provider}/${model}` : model,
    telemetryRole(row),
    `${formatCompactCount(row.calls || 0)} calls`,
    `${(errorRate * 100).toFixed(1)}% error`,
    firstPass !== null ? `${firstPass.toFixed(0)}% first-pass` : '',
    regression ? 'regression flag' : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return {
    id: `${provider}/${model}`,
    label: splitVendorModel(provider, model).label,
    provider,
    role: telemetryRole(row),
    metricText,
    metricKind,
    tone,
    title,
    regressions,
    errorRate,
    vendor: splitVendorModel(provider, model).vendor,
  }
}

/**
 * Up to `limit` glanceable model-quality rows for the tall sidebar micro-card.
 * Reads the existing `/api/evals` payload (24h window is requested by the card).
 */
export function buildModelQualityRows(
  evals: EvalsResponse | null | undefined,
  limit = 4,
): SidebarModelQualityRow[] {
  if (!evals) return []
  const overall = evals.telemetry?.overall ?? []
  const rows: SidebarModelQualityRow[] = []
  const seen = new Set<string>()
  const sorted = [...overall].sort((a, b) => (b.calls || 0) - (a.calls || 0))
  for (const row of sorted) {
    const item = modelQualityRowFromTelemetry(evals, row)
    if (seen.has(item.id)) continue
    seen.add(item.id)
    rows.push(item)
    if (rows.length >= limit) break
  }
  if (rows.length === 0) {
    // Telemetry may be empty while worker scorecards exist; surface those generically.
    for (const w of [...(evals.workers ?? [])].sort((a, b) => (b.beads || 0) - (a.beads || 0))) {
      const full = String(w.model || '')
      const slash = full.indexOf('/')
      const provider = slash > 0 ? full.slice(0, slash) : ''
      const { vendor, label: model } = splitVendorModel(provider, full.slice(slash + 1))
      if (!model) continue
      const id = `${provider}/${model}`
      if (seen.has(id)) continue
      seen.add(id)
      const firstPass = typeof w.first_pass_pct === 'number' && Number.isFinite(w.first_pass_pct) ? w.first_pass_pct : null
      const regressions = typeof w.regressions_7d === 'number' ? w.regressions_7d : 0
      const canary = String(w.canary_verdict || '').toUpperCase()
      const regression = regressions > 0 || canary === 'FAIL' || canary === 'WARN'
      const tone: SidebarGaugeTone = regression || (firstPass !== null && firstPass < 80) ? 'attn' : firstPass !== null ? 'live' : 'muted'
      rows.push({
        id,
        label: model,
        provider,
        vendor,
        role: 'worker',
        metricText: firstPass !== null ? `${firstPass.toFixed(0)}% pass` : '—',
        metricKind: firstPass !== null ? 'first-pass' : 'error-rate',
        tone,
        title: [full, 'worker', firstPass !== null ? `${firstPass.toFixed(0)}% first-pass` : '', regression ? 'regression flag' : '']
          .filter(Boolean)
          .join(' · '),
        regressions,
        errorRate: 0,
      })
      if (rows.length >= limit) break
    }
  }
  return rows
}

/** The Model quality card hides when eval telemetry is unconfigured or empty. */
export function modelQualityVisible(evals: EvalsResponse | null | undefined): boolean {
  if (!evals) return false
  const ledgerConfigured = Boolean(evals.sources?.ledger?.configured)
  const routingConfigured = Boolean(evals.sources?.routing?.configured)
  if (!ledgerConfigured && !routingConfigured) return false
  return buildModelQualityRows(evals, 1).length > 0
}

export interface SidebarQuotaWindow {
  id: string
  label: string
  leftPct: number
  tone: SidebarGaugeTone
}

export interface SidebarQuotaProviderRow {
  key: string
  source: 'gateway' | 'agy'
  label: string
  windows: SidebarQuotaWindow[]
  windowsText: string
  tightestPct: number
  tone: SidebarGaugeTone
  title: string
}

export function quotaLeftPctTone(leftPct: number): SidebarGaugeTone {
  if (!Number.isFinite(leftPct)) return 'muted'
  return llmQuotaTone(leftPct)
}

function quotaProviderRow(
  source: 'gateway' | 'agy',
  index: number,
  provider: UsageProvider,
): SidebarQuotaProviderRow | null {
  const windows = (provider.windows ?? []).filter((w) => typeof w.left_pct === 'number' && Number.isFinite(w.left_pct))
  if (windows.length === 0) return null
  const label = String(provider.label || provider.id || 'Provider').trim() || 'Provider'
  const mapped: SidebarQuotaWindow[] = windows.map((w) => {
    const leftPct = Math.max(0, Math.min(100, w.left_pct))
    return {
      id: String(w.id || w.label || 'window'),
      label: String(w.label || w.id || 'window'),
      leftPct,
      tone: quotaLeftPctTone(leftPct),
    }
  })
  const tightest = mapped.reduce((low, cur) => (cur.leftPct < low.leftPct ? cur : low), mapped[0])
  const windowsText = mapped.map((w) => `${w.label} ${Math.round(w.leftPct)}%`).join(' · ')
  return {
    key: `${source}:${provider.id || index}`,
    source,
    label,
    windows: mapped,
    windowsText,
    tightestPct: tightest.leftPct,
    tone: tightest.tone,
    title: `${label} — ${windowsText}`,
  }
}

/**
 * Every active provider from `/api/usage`, rendered generically from the payload.
 * No provider ids or labels are hard-coded.
 */
export function buildQuotaProviderRows(usage: UsageResponse | null | undefined): SidebarQuotaProviderRow[] {
  if (!usage) return []
  const rows: SidebarQuotaProviderRow[] = []
  const seen = new Set<string>()
  const add = (source: 'gateway' | 'agy', providers: UsageProvider[] | undefined) => {
    ;(providers ?? []).forEach((p, index) => {
      const row = quotaProviderRow(source, index, p)
      if (!row || seen.has(row.key)) return
      seen.add(row.key)
      rows.push(row)
    })
  }
  add('gateway', usage.gateway?.providers)
  add('agy', usage.agy?.groups)
  return rows
}

export interface SidebarQuotaLockouts {
  count: number
  labels: string[]
}

function lockoutLabelFor(notice: UsageLimitNotice): string {
  const provider = notice.provider.trim()
  const model = notice.model.trim()
  if (provider && model) return `${provider}/${model}`
  return provider || model
}

/**
 * Active quota lockouts from the `/api/usage` payload's `gateway.limit_notices`
 * list (falling back to `capacity.lockouts`). Older payloads without either
 * field gracefully yield zero lockouts, so the badge stays hidden.
 */
export function extractQuotaLockouts(
  usage: UsageResponse | null | undefined,
  nowMs = Date.now(),
): SidebarQuotaLockouts {
  if (!usage) return { count: 0, labels: [] }
  const notices = usage.gateway?.limit_notices?.length
    ? usage.gateway.limit_notices
    : usage.capacity?.lockouts
  const active = activeLimitNotices(notices, nowMs)
  const labels: string[] = []
  for (const notice of active) {
    const label = lockoutLabelFor(notice)
    if (label && !labels.includes(label)) labels.push(label)
  }
  return { count: active.length, labels }
}

export interface SidebarPoolMetrics {
  host: {
    label: string
    available: boolean
    memoryPct: number | null
    memoryText: string
    memoryTone: SidebarGaugeTone
    cpuPct: number | null
    cpuText: string
    cpuTone: SidebarGaugeTone
  }
  colab: {
    available: boolean
    cuText: string
    cuPct: number
    cuTone: SidebarGaugeTone
    slotsActive: number
    slotsMax: number
    slotsText: string
    slotsPct: number
    slotsTone: SidebarGaugeTone
  }
}

/** Host RAM/CPU + Colab CU + active/max worker slots from `/api/usage`. */
export function buildQuotaPoolMetrics(usage: UsageResponse | null | undefined): SidebarPoolMetrics {
  const host = usage?.compute?.host
  const hostLabel = String(host?.label || 'Host').trim() || 'Host'
  const memAvailable = Boolean(host?.memory?.available) && typeof host?.memory?.used_pct === 'number'
  const memoryPct = memAvailable ? Math.max(0, Math.min(100, Math.round(host!.memory.used_pct))) : null
  const memoryTone: SidebarGaugeTone = memoryPct === null ? 'muted' : hostResourceTone(memoryPct, true)
  const memoryText =
    memoryPct === null
      ? 'n/a'
      : `${memoryPct}%${typeof host?.memory?.free_gb === 'number' ? ` · ${host.memory.free_gb.toFixed(0)}G free` : ''}`
  const cpuAvailable = Boolean(host?.cpu?.available) && typeof host?.cpu?.used_pct === 'number'
  const cpuPct = cpuAvailable ? Math.max(0, Math.min(100, Math.round(host!.cpu.used_pct))) : null
  const cpuTone: SidebarGaugeTone = cpuPct === null ? 'muted' : hostResourceTone(cpuPct, true)
  const cpuText =
    cpuPct === null
      ? 'n/a'
      : `${cpuPct}%${typeof host?.cpu?.cores === 'number' && host.cpu.cores > 0 ? ` · ${host.cpu.cores} cores` : ''}`

  const colab = usage?.compute?.colab
  const colabAvailable = Boolean(colab?.available)
  const cuBalance = typeof colab?.cu_balance === 'number' && Number.isFinite(colab.cu_balance) ? colab.cu_balance : null
  const cuText = !colabAvailable || cuBalance === null ? 'Not set' : `${Math.round(cuBalance)} CU`
  const cuTone: SidebarGaugeTone = !colabAvailable
    ? 'muted'
    : cuBalance === null
      ? 'muted'
      : colabTone(cuBalance, colab?.cu_floor, true)
  const cuPct = colabAvailable && cuBalance !== null ? colabBarPct(cuBalance, colab?.cu_floor) : 0
  const slotsActive = colabAvailable && typeof colab?.remote_active_workers === 'number' ? colab.remote_active_workers : 0
  const slotsMax =
    colabAvailable && typeof (colab?.remote_capacity || colab?.max_capacity) === 'number'
      ? Number(colab?.remote_capacity || colab?.max_capacity)
      : 0
  const slotsPct = slotsMax > 0 ? Math.max(4, Math.min(100, Math.round((slotsActive / slotsMax) * 100))) : 0
  const slotsTone: SidebarGaugeTone = !colabAvailable || slotsMax <= 0
    ? 'muted'
    : slotsActive >= slotsMax
      ? 'risk'
      : slotsActive / slotsMax >= 0.8
        ? 'attn'
        : 'live'
  const slotsText = colabAvailable ? `${slotsActive} / ${slotsMax} slots` : 'n/a'

  return {
    host: {
      label: hostLabel,
      available: Boolean(host?.available),
      memoryPct,
      memoryText,
      memoryTone,
      cpuPct,
      cpuText,
      cpuTone,
    },
    colab: {
      available: colabAvailable,
      cuText,
      cuPct,
      cuTone,
      slotsActive,
      slotsMax,
      slotsText,
      slotsPct,
      slotsTone,
    },
  }
}

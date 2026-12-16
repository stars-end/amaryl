import { isLive, leadBase, visibleWorkers } from '../sessions/labels.ts'
import { ULTRA_PX, WIDE_PX } from '../lib/feedDock.ts'
import type { LeadRow, ReviewTarget, SidebarConfig, UsageResponse, WorkerSession } from '../types'

export const DEFAULT_SIDEBAR_CONFIG: SidebarConfig = {
  primary_leads: [],
  agy_only_leads: [],
  collapse_secondary_sections: true,
}

export function normalizeSidebarConfig(raw?: Partial<SidebarConfig> | null): SidebarConfig {
  const cleanList = (vals: unknown): string[] =>
    Array.isArray(vals)
      ? vals.map((v) => String(v || '').trim()).filter(Boolean)
      : []
  return {
    primary_leads: cleanList(raw?.primary_leads),
    agy_only_leads: cleanList(raw?.agy_only_leads),
    collapse_secondary_sections:
      typeof raw?.collapse_secondary_sections === 'boolean' ? raw.collapse_secondary_sections : true,
  }
}

export interface SidebarLeadChair {
  key: string
  label: string
  web?: ReviewTarget
  agy?: ReviewTarget
  /** Explicitly configured in agy_only_leads. */
  configuredAgyOnly: boolean
  /** True when lead defaults to opening single-pane agy (explicit config or agy-only lead without web). */
  agyOnly: boolean
  defaultOpenTarget: string
  isWorking: boolean
  needsAttention: boolean
  agyUnread: boolean
  webUnread: boolean
  hasUnreadWorker: boolean
  activeWorkers: WorkerSession[]
  idleWorkers: WorkerSession[]
  totalWorkers: number
}

export interface SidebarRailModel {
  config: SidebarConfig
  primaryLeads: SidebarLeadChair[]
  secondaryLeads: SidebarLeadChair[]
  /** OpenCode sessions for agy-only primary leads, accessible inside More. */
  agyOnlyOpenCodeFallbacks: ReviewTarget[]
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

export function isConfiguredAgyOnlyLead(
  target: ReviewTarget,
  agyOnlyLeads: string[],
  leadRow?: LeadRow,
  agyPeer?: ReviewTarget,
): boolean {
  if (agyOnlyLeads.length === 0) return false
  return matchConfiguredLeadIndex(collectLeadMatchKeys(target, leadRow, agyPeer), agyOnlyLeads) >= 0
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
    const row = input.leadRow(key) || (agy ? input.leadRow(agy.target_name) : undefined)
    const keys = collectLeadMatchKeys(primary, row, agy)
    const configuredAgyOnly =
      config.agy_only_leads.length > 0 && matchConfiguredLeadIndex(keys, config.agy_only_leads) >= 0
    const agyOnly = configuredAgyOnly || (!web && Boolean(agy))
    const workers = web ? visibleWorkers(web) : []
    const activeWorkers = workers.filter((w) => Boolean(w.active) || Boolean(w.needs_attention))
    const idleWorkers = workers.filter((w) => !w.active && !w.needs_attention)
    const agyUnread = Boolean(agy && (unreadAgy.has(agy.target_name) || unreadTargets.has(agy.target_name)))
    const webUnread = Boolean(web && unreadTargets.has(web.target_name))
    const hasUnreadWorker = workers.some((w) => unreadTargets.has(`worker:${w.session_id}`))
    const needsAttention = Boolean(
      web?.needs_attention || agy?.needs_attention || workers.some((w) => Boolean(w.needs_attention)),
    )
    const isWorking = Boolean(
      (web && isLive(web.state)) ||
        (agy && isLive(agy.state)) ||
        activeWorkers.some((w) => Boolean(w.active)),
    )
    const defaultOpenTarget = agyOnly && agy ? agy.target_name : key
    return {
      key,
      label: leadBase(key),
      web,
      agy,
      configuredAgyOnly,
      agyOnly,
      defaultOpenTarget,
      isWorking,
      needsAttention,
      agyUnread,
      webUnread,
      hasUnreadWorker,
      activeWorkers,
      idleWorkers,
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

  const agyOnlyOpenCodeFallbacks: ReviewTarget[] = []
  for (const chair of primaryLeads) {
    if (chair.configuredAgyOnly && chair.web?.session_url) {
      agyOnlyOpenCodeFallbacks.push(chair.web)
    }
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
    agyOnlyOpenCodeFallbacks.length +
    secondaryRemoteGroups.length +
    secondaryCfHarness.length +
    secondaryAgy.length

  const moreHasWorking =
    secondaryLeads.some((c) => c.isWorking) ||
    agyOnlyOpenCodeFallbacks.some((t) => isLive(t.state)) ||
    secondaryRemoteGroups.some((g) => visibleWorkers(g).some((w) => Boolean(w.active))) ||
    secondaryCfHarness.some((t) => isLive(t.state)) ||
    secondaryAgy.some((t) => isLive(t.state))

  const moreHasUnread =
    secondaryLeads.some((c) => c.agyUnread || c.webUnread || c.hasUnreadWorker || c.needsAttention) ||
    agyOnlyOpenCodeFallbacks.some((t) => unreadTargets.has(t.target_name)) ||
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
    agyOnlyOpenCodeFallbacks,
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
 * explicit choice, tall viewports auto-expand only leads that have running workers.
 */
export function workersExpandedFor(
  leadKey: string,
  tall: boolean,
  runningWorkers: number,
  prefs: WorkerExpandPrefs,
): boolean {
  const explicit = prefs[leadKey]
  if (typeof explicit === 'boolean') return explicit
  return tall && runningWorkers > 0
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

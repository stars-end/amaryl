import { isLive, leadBase, visibleWorkers } from '../sessions/labels.ts'
import type { LeadRow, ReviewTarget, SidebarConfig, WorkerSession } from '../types'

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

import { useMemo } from 'react'
import { AGY_ACP_PREFIX, CF_HARNESS_PREFIX, REX_TERMINAL_PREFIX } from '../components/ConversationDeck'
import {
  isAgy,
  isCfHarness,
  isLive,
  leadBase,
  rawWorkerLabel,
  targetLabel,
  visibleWorkers,
  workerHostTag,
  workerKey,
} from './labels.ts'
import {
  DEFAULT_SIDEBAR_CONFIG,
  isConfiguredAgyOnlyLead,
  matchConfiguredLeadIndex,
  normalizeSidebarConfig,
} from '../shell/sidebarRailModel.ts'
import type { LeadRow, ReviewTarget, SidebarConfig, WorkerSession } from '../types'

export { isAgy, isCfHarness, isLive, leadBase, targetLabel, visibleWorkers, workerHostTag, workerKey }

export type PaneSide = 'left' | 'right'
export type PaneState = { targetName: string; url: string | null; label?: string }

export interface LeadVisualMeta {
  glyph: string
  tone: string
}

const DEFAULT_TONES = ['indigo', 'emerald', 'amber', 'sky', 'teal', 'slate'] as const

function hashTone(seed: string): string {
  let h = 0
  for (let i = 0; i < seed.length; i += 1) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0
  }
  return DEFAULT_TONES[h % DEFAULT_TONES.length]
}

export function leadVisual(name: string, lead?: Pick<LeadRow, 'glyph' | 'tone' | 'role'> | null): LeadVisualMeta {
  const base = leadBase(name)
  const glyph = (lead?.glyph || base[0] || '•').slice(0, 2).toUpperCase()
  const tone =
    lead?.tone ||
    (lead?.role === 'coordinator' ? 'slate' : name.endsWith(':agy') ? 'teal' : hashTone(base || name))
  return { glyph, tone }
}

/** One readable name per target: never a raw `:oc` suffix or session id. */
export interface PaneProblem {
  kind: 'exited' | 'unpinned'
  title: string
  body: string
  /** An optional command to run on the server, shown with a copy button when configured. */
  command?: string
}

/** Why a session can't be shown, in words the founder can act on; null when it can. */
export function paneProblem(
  target: ReviewTarget | undefined,
  name: string,
  label?: string,
  pinCommand?: string,
): PaneProblem | null {
  const who = label || targetLabel(name)
  if (target?.state === 'exited')
    return {
      kind: 'exited',
      title: `${who} has stopped`,
      body: 'The agy program in its Rex pane exited. Start it again in that pane; it shows up here within a few seconds.',
    }
  if (target?.pin_state === 'missing' || target?.delivery_mode === 'none') {
    const cmd = pinCommand ? pinCommand.replace(/\{lead\}/g, leadBase(name)) : undefined
    return {
      kind: 'unpinned',
      title: `${who} has no pinned conversation`,
      body: cmd
        ? 'Amaryl and answer delivery need one fixed conversation per lead. Start one on the server:'
        : 'Amaryl and answer delivery need one fixed conversation per lead. Pin or start one on your session server.',
      ...(cmd ? { command: cmd } : {}),
    }
  }
  return null
}

export function targetPaneUrl(target: ReviewTarget | undefined): string | null {
  if (!target) return null
  if (target.session_url) return target.session_url
  if (target.delivery_mode === 'cf-harness') return `${CF_HARNESS_PREFIX}${encodeURIComponent(target.target_name)}`
  if (target.delivery_mode === 'agy-acp') return `${AGY_ACP_PREFIX}${encodeURIComponent(target.target_name)}`
  if (isAgy(target)) return `${REX_TERMINAL_PREFIX}${encodeURIComponent(target.target_name)}`
  return null
}

export function shortAge(age?: string | null): string {
  const m = /^(\d+)m$/.exec(age || '')
  if (!m) return /\d/.test(age || '') ? age || '' : ''
  const mins = Number(m[1])
  return mins >= 1440 ? `${Math.round(mins / 1440)}d` : mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}m`
}

export interface SessionModelOptions {
  defaultLead?: string
  pinCommand?: string
  sidebar?: SidebarConfig
}

export interface SessionModel {
  all: ReviewTarget[]
  web: ReviewTarget[]
  agy: ReviewTarget[]
  /** agy panes not paired with any web lead */
  loneAgy: ReviewTarget[]
  /** Experimental Cloudflare Native read-only harness targets */
  cfHarness: ReviewTarget[]
  /** Unmatched remote worker-pool groups without a local lead session */
  remotePoolGroups: ReviewTarget[]
  /** Preferred default web session from runtime config/roster, or first ordered web session. */
  defaultWeb: ReviewTarget | undefined
  /** Preferred default initial target respecting primary_leads and agy_only_leads. */
  defaultTarget: ReviewTarget | undefined
  /** Normalized sidebar rail configuration. */
  sidebar: SidebarConfig
  /** True when target belongs to configured agy_only_leads. */
  isAgyOnly: (targetName: string) => boolean
  /** Optional configured command template for unpinned lead guidance. */
  pinCommand: string
  byName: Map<string, ReviewTarget>
  visual: (name: string) => LeadVisualMeta
  agyPeer: (targetName: string) => ReviewTarget | undefined
  webPeer: (agyName: string) => ReviewTarget | undefined
  leadRow: (targetName: string) => LeadRow | undefined
  /** Lead that owns a worker key (`worker:<session_id>`). */
  workerLead: (key: string) => ReviewTarget | undefined
  /** Find a worker (and optional owning lead) across leads and remote pool groups. */
  findWorker: (key: string) => { worker: WorkerSession; owner?: ReviewTarget } | undefined
  /** Workers are titled by Bead id; show the Bead's title when the board knows it. */
  workerLabel: (w: WorkerSession) => string
}

function leadKeys(row: LeadRow): string[] {
  const keys: string[] = []
  const push = (val?: string) => {
    const clean = (val || '').trim()
    if (clean && !keys.includes(clean)) keys.push(clean)
  }
  push(row.slug)
  push(row.lead)
  for (const alias of row.aliases ?? []) push(alias)
  return keys
}

export function useSessionModel(
  targets: ReviewTarget[],
  leads: LeadRow[],
  issueTitles: Map<string, string>,
  opts?: SessionModelOptions,
): SessionModel {
  const defaultLeadOpt = (opts?.defaultLead || '').trim()
  const pinCommand = (opts?.pinCommand || '').trim()
  const sidebar = normalizeSidebarConfig(opts?.sidebar ?? DEFAULT_SIDEBAR_CONFIG)

  return useMemo(() => {
    const byName = new Map<string, ReviewTarget>()
    for (const t of targets) {
      const name = t.target_name.trim()
      if (!name) continue
      const cur = byName.get(name)
      if (!cur || (!cur.session_url && t.session_url)) byName.set(name, t)
    }

    const order = new Map<string, number>()
    const leadByKey = new Map<string, LeadRow>()
    const leadByAgyAlias = new Map<string, LeadRow>()

    leads.forEach((l, i) => {
      const rank = typeof l.order === 'number' && Number.isFinite(l.order) ? l.order : i
      for (const key of leadKeys(l)) {
        if (!order.has(key)) order.set(key, rank)
        if (!leadByKey.has(key)) leadByKey.set(key, l)
        const base = leadBase(key)
        if (base && !order.has(base)) order.set(base, rank)
        if (base && !leadByKey.has(base)) leadByKey.set(base, l)
      }
      if (l.agy_alias) {
        const alias = l.agy_alias.trim()
        if (alias) {
          leadByAgyAlias.set(alias, l)
          if (!order.has(alias)) order.set(alias, rank)
        }
      }
    })

    const rankOf = (t: ReviewTarget): number =>
      order.get(t.target_name) ??
      order.get(t.window_label) ??
      order.get(leadBase(t.target_name)) ??
      999

    const all = [...byName.values()].sort((a, b) => {
      const ar = rankOf(a)
      const br = rankOf(b)
      if (ar !== br) return ar - br
      return a.target_name.localeCompare(b.target_name)
    })
    const web = all.filter((t) => Boolean(t.session_url))
    const remotePoolGroups = all.filter(
      (t) => !t.session_url && t.delivery_mode === 'opencode-pool' && (t.workers?.length ?? 0) > 0,
    )
    const agy = all.filter((t) => !t.session_url && isAgy(t))
    const cfHarness = all.filter((t) => !t.session_url && isCfHarness(t))

    const leadRow = (name: string): LeadRow | undefined =>
      leadByKey.get(name) ||
      leadByAgyAlias.get(name) ||
      leadByKey.get(leadBase(name)) ||
      leads.find((l) => (l.slug || l.lead) === name || l.lead === leadBase(name))

    // Unique 1-to-1 directory fallback only when neither side shares its directory with another role lens.
    const webDirCount = new Map<string, number>()
    for (const t of web) {
      if (t.directory) webDirCount.set(t.directory, (webDirCount.get(t.directory) || 0) + 1)
    }
    const agyDirCount = new Map<string, number>()
    for (const t of agy) {
      if (t.directory) agyDirCount.set(t.directory, (agyDirCount.get(t.directory) || 0) + 1)
    }

    const agyPeer = (name: string): ReviewTarget | undefined => {
      const row = leadRow(name)
      if (row?.agy_alias) {
        const exact = agy.find((t) => t.target_name === row.agy_alias)
        if (exact) return exact
      }
      const base = leadBase(name)
      const byBase = agy.find((t) => leadBase(t.target_name) === base)
      if (byBase) return byBase
      if (row) {
        const rowKeys = new Set(leadKeys(row).map(leadBase))
        const byAlias = agy.find((t) => rowKeys.has(leadBase(t.target_name)))
        if (byAlias) return byAlias
      }
      const src = byName.get(name)
      if (src?.directory && webDirCount.get(src.directory) === 1 && agyDirCount.get(src.directory) === 1) {
        return agy.find((t) => t.directory === src.directory)
      }
      return undefined
    }

    const webPeer = (agyName: string): ReviewTarget | undefined => {
      const aliasRow = leadByAgyAlias.get(agyName)
      if (aliasRow) {
        const keys = new Set(leadKeys(aliasRow))
        const exact = web.find((t) => keys.has(t.target_name) || keys.has(leadBase(t.target_name)))
        if (exact) return exact
      }
      const base = leadBase(agyName)
      const byBase = web.find((t) => leadBase(t.target_name) === base)
      if (byBase) return byBase
      const row = leadRow(agyName)
      if (row) {
        const keys = new Set(leadKeys(row).map(leadBase))
        const byAlias = web.find((t) => keys.has(leadBase(t.target_name)))
        if (byAlias) return byAlias
      }
      const src = byName.get(agyName)
      if (src?.directory && webDirCount.get(src.directory) === 1 && agyDirCount.get(src.directory) === 1) {
        return web.find((t) => t.directory === src.directory)
      }
      return undefined
    }

    const paired = new Set(web.map((t) => agyPeer(t.target_name)?.target_name).filter(Boolean))
    const loneAgy = agy.filter((t) => !paired.has(t.target_name))

    const defaultLeadRow = leads.find((l) => l.default)
    const defaultCandidates = [
      defaultLeadOpt,
      defaultLeadRow?.slug || '',
      defaultLeadRow?.lead || '',
      ...(defaultLeadRow?.aliases ?? []),
      sidebar.primary_leads[0] || '',
    ].filter(Boolean)
    const defaultWeb =
      defaultCandidates
        .map((cand) => web.find((t) => t.target_name === cand || leadBase(t.target_name) === leadBase(cand)))
        .find(Boolean) || web[0]

    const isAgyOnly = (name: string): boolean => {
      if (!name || sidebar.agy_only_leads.length === 0) return false
      const target = byName.get(name)
      if (!target) {
        return matchConfiguredLeadIndex(
          new Set([name.trim().toLowerCase(), leadBase(name).trim().toLowerCase()]),
          sidebar.agy_only_leads,
        ) >= 0
      }
      const peer = isAgy(target) ? webPeer(target.target_name) : agyPeer(target.target_name)
      const row = leadRow(target.target_name) || (peer ? leadRow(peer.target_name) : undefined)
      return isConfiguredAgyOnlyLead(target, sidebar.agy_only_leads, row, peer)
    }

    const defaultCandidateTarget =
      defaultCandidates
        .map((cand) => {
          const w = web.find((t) => t.target_name === cand || leadBase(t.target_name) === leadBase(cand))
          if (w) return w
          return loneAgy.find((t) => t.target_name === cand || leadBase(t.target_name) === leadBase(cand))
        })
        .find(Boolean) || defaultWeb

    const defaultTarget =
      defaultCandidateTarget && isAgyOnly(defaultCandidateTarget.target_name)
        ? (isAgy(defaultCandidateTarget) ? defaultCandidateTarget : agyPeer(defaultCandidateTarget.target_name)) ||
          defaultCandidateTarget
        : defaultCandidateTarget

    const visual = (name: string) => leadVisual(name, leadRow(name))

    const workerLead = (key: string) => {
      if (!key.startsWith('worker:')) return undefined
      const sid = key.slice('worker:'.length)
      return web.find((t) => (t.workers ?? []).some((w) => w.session_id === sid))
    }

    const findWorker = (key: string): { worker: WorkerSession; owner?: ReviewTarget } | undefined => {
      if (!key.startsWith('worker:')) return undefined
      const sid = key.slice('worker:'.length)
      for (const t of web) {
        const match = (t.workers ?? []).find((w) => w.session_id === sid)
        if (match) return { worker: match, owner: t }
      }
      for (const g of remotePoolGroups) {
        const match = (g.workers ?? []).find((w) => w.session_id === sid)
        if (match) return { worker: match }
      }
      return undefined
    }

    const workerLabel = (w: WorkerSession) => {
      const raw = rawWorkerLabel(w)
      return issueTitles.get(w.bead || raw) || raw
    }

    return {
      all,
      web,
      agy,
      loneAgy,
      cfHarness,
      remotePoolGroups,
      defaultWeb,
      defaultTarget,
      sidebar,
      isAgyOnly,
      pinCommand,
      byName,
      visual,
      agyPeer,
      webPeer,
      leadRow,
      workerLead,
      findWorker,
      workerLabel,
    }
  }, [targets, leads, issueTitles, defaultLeadOpt, pinCommand, sidebar])
}

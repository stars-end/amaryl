import { isTerminalPeer } from '../nativeTarget.ts'
import type { LeadRow, ReviewTarget, WorkerSession } from '../types'

export const isAgy = (t: ReviewTarget | undefined) =>
  Boolean(t && (t.delivery_mode === 'agy-acp' || isTerminalPeer(t)))

export const isCfHarness = (t: ReviewTarget | undefined) =>
  Boolean(t && t.delivery_mode === 'cf-harness')

export const isLive = (state?: string) => state === 'active' || state === 'working'

export const leadBase = (name: string) => name.replace(/(:oc|:agy)$/, '')

/**
 * The label a lead is shown under: its configured `display_name` when set, else the
 * repo, else the slug. Display only: every match, key, filter, link and route stays
 * on the canonical slug (see `collectLeadMatchKeys`, `leadKeys`, `repoOfTarget`).
 */
export const leadDisplayName = (lead: Pick<LeadRow, 'slug' | 'repo' | 'display_name'> | undefined, fallback = ''): string =>
  (lead?.display_name || '').trim() || (lead?.repo || '').trim() || (lead?.slug || '').trim() || fallback

/**
 * `targetLabel` (`X · agy`) with the lead's display name in place of its base — but only
 * for a target that belongs to that lead (its base is the lead's repo or slug). Any other
 * target is labelled untouched, so a display name can never leak onto another lead.
 */
export function targetDisplayLabel(name: string, lead: Pick<LeadRow, 'slug' | 'repo' | 'display_name'> | undefined): string {
  const base = leadBase(name)
  const display = (lead?.display_name || '').trim()
  if (!display || !lead || ![lead.repo, lead.slug].filter(Boolean).includes(base)) return targetLabel(name)
  const label = targetLabel(name)
  return label.startsWith(base) ? display + label.slice(base.length) : label
}

export const workerKey = (w: WorkerSession) => `worker:${w.session_id}`

export const rawWorkerLabel = (w: WorkerSession) =>
  (w.title.replace(/^worker\s+/i, '') || w.bead || w.session_id).trim()

/** Every running worker plus up to two distinct recent ones; synthetic smoke workers are skipped. */
export function visibleWorkers(target: ReviewTarget): WorkerSession[] {
  const out: WorkerSession[] = []
  const seen = new Set<string>()
  let recent = 0
  for (const w of target.workers ?? []) {
    if (!w.session_url) continue
    const label = (w.bead || rawWorkerLabel(w)).trim()
    if (!w.active && (label.startsWith('bd-sock-') || seen.has(label) || recent >= 2)) continue
    seen.add(label)
    if (!w.active) recent += 1
    out.push(w)
  }
  return out
}

/** One readable name per target: never a raw `:oc` suffix or session id. */
export function targetLabel(name: string): string {
  if (!name) return ''
  if (name.endsWith(':agy')) return `${leadBase(name)} · agy`
  return leadBase(name)
}

export function workerHostTag(
  w: Pick<WorkerSession, 'remote' | 'worker_host' | 'worker_backend'> | undefined | null,
): string {
  if (!w) return ''
  const host = (w.worker_host || '').trim()
  const backend = (w.worker_backend || '').trim()
  if (host && backend && backend !== 'remote') return `${host} · ${backend}`
  if (host) return host
  if (w.remote) return 'remote'
  return ''
}

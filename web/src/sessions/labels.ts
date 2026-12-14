import { isTerminalPeer } from '../nativeTarget.ts'
import type { ReviewTarget, WorkerSession } from '../types'

export const isAgy = (t: ReviewTarget | undefined) =>
  Boolean(t && (t.delivery_mode === 'agy-acp' || isTerminalPeer(t)))

export const isCfHarness = (t: ReviewTarget | undefined) =>
  Boolean(t && t.delivery_mode === 'cf-harness')

export const isLive = (state?: string) => state === 'active' || state === 'working'

export const leadBase = (name: string) => name.replace(/(:oc|:agy)$/, '')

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

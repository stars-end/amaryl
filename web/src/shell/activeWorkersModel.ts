/**
 * Active Workers + worker stats: one pure pass from the session model to the
 * rows the left sidebar shows in place of the leads tree. The rail is
 * exception-first: a worker gets its own row by default only when it waits on
 * the founder or has stalled; the rest sit behind the summary line.
 *
 * Every value comes from a payload Amaryl already serves:
 *   - worker rows  : `workers` on the lead targets (`/api/review-targets`)
 *   - repo + hue   : the same repo grouping and palette the collapsed rail uses
 *   - labels       : the bead's board title (`/api/board`) when known, else its id
 *   - slot capacity: `/api/usage` `compute.colab`
 * A stat with no source is omitted ('' / []), never hard-coded.
 */
import { workerKey } from '../sessions/labels.ts'
import { ADHOC_BUCKET, REPO_HUE_PALETTE, buildRepoGroups, repoOfTarget, resolveRepoHue, type RepoGroup } from './sidebarRepoModel.ts'
import type { LeadRow, ReviewTarget, SidebarConfig, UsageResponse, WorkerPoolHost, WorkerSession } from '../types.ts'

/** Recent (finished / failed) rows listed at most; older ones are Fleet's to show. */
export const RECENT_LIMIT = 5

/** Worker states that mean "this worker is stuck, not merely busy": it stays listed even when healthy rows are hidden. */
const STALLED_STATES: ReadonlySet<string> = new Set(['stalled', 'stuck', 'failed', 'error', 'exited'])

export type WorkerRowState = 'running' | 'needs-you' | 'failed' | 'done'

export interface ActiveWorkerRow {
  /** `worker:<session_id>`: the key a pane opens under. */
  key: string
  /** Bead id when the worker carries one. */
  bead: string
  label: string
  /** agy / OC / CF: a text pill, never a colour. */
  pill: string
  /** Owner target's model name for the tooltip; '' when the payload has none. */
  model: string
  repo: string
  /** Resolved `--repo-h` for the worker's repo. */
  repoHue: number
  host: string
  /** Elapsed runtime as `12m` / `2h 30m`; '' when the payload has no timestamp. */
  elapsed: string
  needsYou: boolean
  /** Needs the founder (permission / question) or is stalled / stuck: an exception row, listed even when the summary is collapsed. */
  needsAttention: boolean
  /** What to show after the label: permission / question / the worker state. */
  note: string
  state: WorkerRowState
  url: string
  /** The lead target the worker hangs under, for a pane title. */
  ownerTarget?: string
}

export interface ActiveWorkersInput {
  web: ReviewTarget[]
  loneAgy: ReviewTarget[]
  cfHarness: ReviewTarget[]
  remotePoolGroups: ReviewTarget[]
  agyPeer: (targetName: string) => ReviewTarget | undefined
  leadRow: (targetName: string) => LeadRow | undefined
  config?: Partial<SidebarConfig> | null
  /** The board's title for a bead id, when it knows one. */
  issueTitle: (beadId: string) => string | undefined
  nowMs: number
  /** Configured worker-pool hosts; an unreachable one turns the healthy summary into a warning. */
  workerPool?: WorkerPoolHost[] | null
}

export interface ActiveWorkersModel {
  /** Workers still on the books (running, plus stalled / stuck ones), needs-you first, then repo order. */
  running: ActiveWorkerRow[]
  /** Finished workers (done, or failed and gone), most recent first, at most RECENT_LIMIT. */
  recent: ActiveWorkerRow[]
  /** `3 / 8 slots` from `/api/usage`; '' when no payload carries a capacity. */
  slotsText: string
  /** Running count per repo in group order; repos with none are left out. */
  perRepo: Array<{ repo: string; running: number }>
  needsYouCount: number
  /** Running + stalled workers still on the books (the "N workers" of the summary line). */
  workerCount: number
  /** Rows the summary lists by default: needs-you, stalled or stuck. */
  attention: ActiveWorkerRow[]
  /** Configured pool hosts that did not answer the inventory probe. */
  unreachableHosts: string[]
  /** One-line health summary: `5 workers · all healthy` / `5 workers · 2 need attention`. */
  summaryText: string
}

/** `12m`, `2h 30m`, `1d 2h`; '' without a parseable timestamp. */
export function elapsedLabel(iso: string | undefined | null, nowMs: number): string {
  if (!iso) return ''
  const start = Date.parse(iso)
  if (!Number.isFinite(start)) return ''
  let min = Math.floor((nowMs - start) / 60_000)
  if (min < 0) min = 0
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  const m = min % 60
  if (d > 0) return `${d}d${h > 0 ? ` ${h}h` : ''}`
  if (h > 0) return `${h}h${m > 0 ? ` ${m}m` : ''}`
  return `${m}m`
}

/** Harness as a short text pill (agy / OC / CF). Text only: a harness is never a colour, and a model name lives in the row's tooltip where width is free. */
export function harnessPill(target: Pick<ReviewTarget, 'delivery_mode'> | undefined): string {
  const mode = String(target?.delivery_mode || '')
  if (mode === 'agy-acp') return 'agy'
  if (mode === 'cf-harness') return 'CF'
  return 'OC'
}

/** Model for the tooltip when the owner target carries one; '' otherwise. */
export function modelText(target: Pick<ReviewTarget, 'model'> | undefined): string {
  return String(target?.model || '').trim()
}

function rowState(w: WorkerSession): WorkerRowState {
  if (w.needs_attention) return 'needs-you'
  if (STALLED_STATES.has(String(w.worker_state || '').toLowerCase())) return 'failed'
  return w.active ? 'running' : 'done'
}

function noteFor(w: WorkerSession, state: WorkerRowState): string {
  if (w.needs_attention === 'permission') return 'permission'
  if (w.needs_attention === 'question') return 'question'
  if (w.needs_attention) return String(w.needs_attention)
  if (state === 'failed') return String(w.worker_state || 'stopped').toLowerCase()
  return ''
}

export function buildActiveWorkers(
  input: ActiveWorkersInput,
  usage?: UsageResponse | null,
): ActiveWorkersModel {
  const groups: RepoGroup[] = buildRepoGroups({
    web: input.web,
    loneAgy: input.loneAgy,
    cfHarness: input.cfHarness,
    remotePoolGroups: input.remotePoolGroups,
    agyPeer: input.agyPeer,
    leadRow: input.leadRow,
    config: input.config,
  })
  const hueOfRepo = new Map(groups.map((g) => [g.repo, g.hue]))
  const orderOfRepo = new Map(groups.map((g) => [g.repo, g.index]))
  // Ad-hoc workers belong to no repo group: take the next free palette hue so they still read as their own colour.
  const taken = new Set(groups.map((g) => g.hue))
  const adhocHue = (repo: string): number => {
    const existing = hueOfRepo.get(repo)
    if (existing != null) return existing
    const free = REPO_HUE_PALETTE.find((h) => !taken.has(h))
    const hue = free ?? resolveRepoHue(groups.length, repo)
    taken.add(hue)
    hueOfRepo.set(repo, hue)
    return hue
  }

  const row = (w: WorkerSession, owner: ReviewTarget | undefined, pool: ReviewTarget | undefined): ActiveWorkerRow => {
    // Repo: the worker's own, else its owner's lead row / directory (the same rule as the repo grouping).
    const holder = owner || pool
    const repo =
      String(w.repo || '').trim() ||
      repoOfTarget(holder, owner ? input.leadRow(owner.target_name) : undefined, holder ? holder.window_label : '') ||
      ADHOC_BUCKET
    const target = owner || pool
    const state = rowState(w)
    const bead = String(w.bead || '').trim()
    const raw = (w.title.replace(/^worker\s+/i, '') || bead || w.session_id).trim()
    const label = (bead && input.issueTitle(bead)) || raw
    return {
      key: workerKey(w),
      bead,
      label,
      pill: harnessPill(target),
      model: modelText(target),
      repo,
      repoHue: adhocHue(repo),
      host: workerHostText(w),
      elapsed: elapsedLabel(w.updated_at, input.nowMs),
      needsYou: Boolean(w.needs_attention),
      needsAttention: needsAttention(w, state),
      note: noteFor(w, state),
      state,
      url: w.session_url,
      ...(owner ? { ownerTarget: owner.target_name } : {}),
    }
  }

  const all: Array<{ row: ActiveWorkerRow; w: WorkerSession; updated: number }> = []
  const seen = new Set<string>()
  const push = (w: WorkerSession, owner?: ReviewTarget, pool?: ReviewTarget) => {
    if (!w.session_url || seen.has(w.session_id)) return
    seen.add(w.session_id)
    const updated = Date.parse(w.updated_at || '')
    all.push({ row: row(w, owner, pool), w, updated: Number.isFinite(updated) ? updated : 0 })
  }
  // Lead-owned workers keep their owner; pool workers keep their pool target.
  for (const t of input.web) for (const w of t.workers ?? []) push(w, t)
  for (const g of input.remotePoolGroups) for (const w of g.workers ?? []) push(w, undefined, g)

  const running: ActiveWorkerRow[] = []
  const recent: ActiveWorkerRow[] = []
  for (const item of all) {
    // Stalled / stuck workers are still alive: they stay with the running rows as exceptions and never fold
    // into Recent, where a founder would read them as finished.
    if (item.row.state === 'done' || (item.row.state === 'failed' && !item.row.needsAttention)) recent.push(item.row)
    else running.push(item.row)
  }
  // Recent = most recently finished first.
  recent.sort((a, b) => (all.find((x) => x.row === b)?.updated ?? 0) - (all.find((x) => x.row === a)?.updated ?? 0))
  // Needs-you first, then repo order (stable, so rows never shuffle while a worker streams).
  const rank = (r: ActiveWorkerRow) => (r.needsYou ? 0 : 1)
  running.sort((a, b) => rank(a) - rank(b) || (orderOfRepo.get(a.repo) ?? 1e9) - (orderOfRepo.get(b.repo) ?? 1e9))

  const attention = running.filter((r) => r.needsAttention)
  const unreachableHosts = unreachablePoolHosts(input.workerPool)
  return {
    running,
    recent: recent.slice(0, RECENT_LIMIT),
    slotsText: slotsText(usage),
    perRepo: perRepo(running, orderOfRepo),
    needsYouCount: running.filter((r) => r.needsYou).length,
    workerCount: running.length,
    attention,
    unreachableHosts,
    summaryText: workerSummary(running.length, attention.length, unreachableHosts),
  }
}

function unreachablePoolHosts(pool: WorkerPoolHost[] | null | undefined): string[] {
  const out: string[] = []
  for (const host of pool ?? []) {
    const name = String(host?.name || '').trim()
    if (name && host.reachable === false && !out.includes(name)) out.push(name)
  }
  return out
}

/**
 * A worker surfaces by itself only when it is waiting on the founder or is still
 * on the books and has stalled / stuck / failed. A worker that has gone inactive
 * has finished (cleanly or not): it belongs to Recent, not to the exception list.
 */
function needsAttention(w: WorkerSession, state: WorkerRowState): boolean {
  if (w.needs_attention) return true
  return w.active === true && state === 'failed'
}

/** `5 workers · all healthy` / `5 workers · 2 need attention` / `5 workers · pool-b unreachable`; `1 worker · all healthy`. */
export function workerSummary(count: number, attention: number, unreachableHosts: string[] = []): string {
  const who = `${count} ${count === 1 ? 'worker' : 'workers'}`
  const parts = [who]
  if (attention > 0) parts.push(`${attention} need${attention === 1 ? 's' : ''} attention`)
  if (unreachableHosts.length > 0) parts.push(`${unreachableHosts.join(', ')} unreachable`)
  if (parts.length === 1) return `${who} · all healthy`
  return parts.join(' · ')
}

function workerHostText(w: WorkerSession): string {
  const host = (w.worker_host || '').trim()
  if (host) return host
  return w.remote ? 'remote' : ''
}

/** `3 / 8 slots` only when a payload carries both a running count and a capacity. */
export function slotsText(usage: UsageResponse | null | undefined): string {
  const colab = usage?.compute?.colab
  if (!colab?.available) return ''
  if (typeof colab.remote_active_workers !== 'number') return ''
  const max = typeof colab.remote_capacity === 'number' ? colab.remote_capacity : typeof colab.max_capacity === 'number' ? colab.max_capacity : null
  return max == null ? '' : `${colab.remote_active_workers} / ${max} slots`
}

function perRepo(running: ActiveWorkerRow[], orderOfRepo: Map<string, number>): Array<{ repo: string; running: number }> {
  const counts = new Map<string, number>()
  for (const r of running) counts.set(r.repo, (counts.get(r.repo) ?? 0) + 1)
  return [...counts]
    .map(([repo, n]) => ({ repo, running: n }))
    .sort((a, b) => (orderOfRepo.get(a.repo) ?? 1e9) - (orderOfRepo.get(b.repo) ?? 1e9))
}

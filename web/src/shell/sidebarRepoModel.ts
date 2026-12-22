/**
 * Repo-grouped flat sidebar model.
 *
 * One pure pass from the session model + sidebar config to a list of repo
 * groups in stable config order. Each group is: a repo header (the only
 * collapsible thing in the sidebar), then flat leaf rows: the repo's agy
 * session first, then its OpenCode session, then one collapsed workers row.
 * The repo name is never repeated inside its own group.
 *
 * Nothing here knows a repo or lead name: order comes from config
 * (`sidebar.repos`), and colour is a fixed palette assigned by that order (the
 * n-th group gets the n-th palette hue, wrapped), overridable per repo by
 * `repos.<name>.color`. Two repos never collide on a near-identical hue, and a
 * repo's colour does not change because a sibling was renamed.
 */
import { isLive, leadBase, visibleWorkers, workerKey } from '../sessions/labels.ts'
import { isVisible, slotOfSession, type SlotState } from '../sessions/slotReducer.ts'
import type { LeadRow, ReviewTarget, SidebarConfig, WorkerSession } from '../types.ts'

// --- Config -------------------------------------------------------------------

export interface SidebarRepoConfig {
  /** Stable group order; groups not listed follow in first-seen order. */
  repos: string[]
  /** Optional per-repo presentation overrides keyed by exact repo name. */
  colors: Record<string, string>
}

function cleanList(vals: unknown): string[] {
  if (!Array.isArray(vals)) return []
  const out: string[] = []
  for (const v of vals) {
    const s = String(v ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * Parse `repos` from the raw sidebar config. Two shapes are accepted:
 *   repos: ["a", "b"]                         — order only
 *   repos: { a: { color: "#…"|oklch(...) }, b: {} }  — order from key order, optional colour
 *   repos: { order: ["a", "b"], a: { color: … } }    — explicit order + colour tables
 */
export function normalizeSidebarRepos(raw: unknown): SidebarRepoConfig {
  if (Array.isArray(raw)) return { repos: cleanList(raw), colors: {} }
  if (!raw || typeof raw !== 'object') return { repos: [], colors: {} }
  const colors: Record<string, string> = {}
  const repos: string[] = []
  let explicitOrder: string[] = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.trim()
    if (!name) continue
    if (name === 'order') {
      explicitOrder = cleanList(value)
      continue
    }
    if (repos.indexOf(name) < 0) repos.push(name)
    const color = value && typeof value === 'object' ? String((value as { color?: unknown }).color ?? '').trim() : ''
    if (color) colors[name] = color
  }
  return { repos: explicitOrder.length ? explicitOrder : repos, colors }
}

// --- Repo hue -----------------------------------------------------------------

/**
 * Fixed palette for repo groups, in order: five spokes 72° apart (blue, orange,
 * pink, green, teal), none in the amber band reserved for needs-you. The n-th
 * group takes the n-th hue, wrapping around, so no two neighbouring repos read
 * as one colour and a repo never changes colour because a sibling was renamed.
 */
export const REPO_HUE_PALETTE: readonly number[] = [258, 42, 330, 114, 186]

const NAMED_HUES: Record<string, number> = {
  red: 25,
  orange: 50,
  amber: 70,
  yellow: 95,
  lime: 130,
  green: 150,
  emerald: 160,
  teal: 185,
  cyan: 200,
  sky: 215,
  blue: 245,
  indigo: 265,
  violet: 285,
  purple: 305,
  magenta: 325,
  pink: 345,
  slate: 260,
  gray: 260,
  grey: 260,
}

/** Parse a CSS colour override into an OKLCH hue, or null when unusable. */
export function parseHue(color: string): number | null {
  const c = String(color || '').trim().toLowerCase()
  if (!c) return null
  if (c in NAMED_HUES) return NAMED_HUES[c]
  let m = /^oklch\(\s*[\d.]+\s+[\d.]+\s+([\d.]+)(deg|rad|grad|turn)?\s*\)$/.exec(c)
  if (m) return hueToDegrees(Number(m[1]), m[2] || 'deg')
  m = /^hsl\(\s*([\d.]+)(deg|rad|grad|turn)?/.exec(c)
  if (m) return hueToDegrees(Number(m[1]), m[2] || 'deg')
  m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c)
  if (m) return hexHue(m[1])
  return null
}

function hueToDegrees(n: number, unit: string): number | null {
  if (!Number.isFinite(n)) return null
  const d = unit === 'rad' ? (n * 180) / Math.PI : unit === 'grad' ? n * 0.9 : unit === 'turn' ? n * 360 : n
  return ((d % 360) + 360) % 360
}

function hexHue(hex: string): number | null {
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex
  const r = parseInt(full.slice(0, 2), 16) / 255
  const g = parseInt(full.slice(2, 4), 16) / 255
  const b = parseInt(full.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  if (max === min) return 260
  let h = 0
  if (max === r) h = ((g - b) / (max - min)) % 6
  else if (max === g) h = (b - r) / (max - min) + 2
  else h = (r - g) / (max - min) + 4
  return ((h * 60) + 360) % 360
}

/**
 * Resolved `--repo-h` for a repo at `index` in the configured group order: the
 * per-repo colour override when it parses, else the palette hue for that index.
 */
export function resolveRepoHue(index: number, name: string, colors: Record<string, string> = {}): number {
  const override = parseHue(colors[name] ?? '')
  if (override != null) return override
  const at = ((Math.trunc(index) % REPO_HUE_PALETTE.length) + REPO_HUE_PALETTE.length) % REPO_HUE_PALETTE.length
  return REPO_HUE_PALETTE[at]
}

// --- Attention ----------------------------------------------------------------

/**
 * The four attention states, ordered least to most urgent. Amber is reserved
 * for `needs-you` only; the others are shape/brightness variations.
 */
export type Attention = 'idle' | 'working' | 'unread' | 'needs-you'

const ATTENTION_RANK: Record<Attention, number> = { idle: 0, working: 1, unread: 2, 'needs-you': 3 }

export function maxAttention(...vals: Array<Attention | false | null | undefined>): Attention {
  let best: Attention = 'idle'
  for (const v of vals) {
    if (v && ATTENTION_RANK[v] > ATTENTION_RANK[best]) best = v
  }
  return best
}

/** True for the one state that is allowed to use amber. */
export function isNeedsYou(a: Attention): boolean {
  return a === 'needs-you'
}

function workerAttention(w: WorkerSession, unreadTargets: ReadonlySet<string>): Attention | null {
  if (w.needs_attention) return 'needs-you'
  if (w.worker_state === 'stalled' || w.worker_state === 'failed' || w.worker_state === 'error') return 'unread'
  if (w.active) return 'working'
  if (unreadTargets.has(workerKey(w))) return 'unread'
  return null
}

// --- Slot badges & hover preview ---------------------------------------------

export type SlotBadge =
  /** On screen in a visible slot: solid badge with the 1-based slot number. */
  | { kind: 'visible'; slot: number; label: string; active: boolean }
  /** In a slot the current layout hides: dotted badge so it is findable. */
  | { kind: 'hidden'; slot: number; label: string }
  | { kind: 'none' }

/**
 * Badge for a row from the reducer's own view of the layout. `slotOfSession`
 * and `isVisible` are the same functions the reducer uses, so a badge can
 * never claim a slot the reducer would not put the session in.
 */
export function slotBadge(state: SlotState, sessionId: string, active: boolean): SlotBadge {
  const at = slotOfSession(state.layout, sessionId)
  if (at < 0) return { kind: 'none' }
  const onScreen = isVisible(state, at)
  return onScreen
    ? { kind: 'visible', slot: at, label: String(at + 1), active }
    : { kind: 'hidden', slot: at, label: String(at + 1) }
}


// --- Repo grouping ------------------------------------------------------------

export type RepoLeaf =
  | { kind: 'agy'; key: string; repo: string; target: ReviewTarget; attention: Attention }
  | { kind: 'opencode'; key: string; repo: string; target: ReviewTarget; attention: Attention }
  | {
      kind: 'workers'
      key: string
      repo: string
      /** Workers this row stands for, most urgent first. */
      workers: Array<{ worker: WorkerSession; owner?: ReviewTarget; attention: Attention }>
      attention: Attention
    }
  | { kind: 'cf'; key: string; repo: string; target: ReviewTarget; attention: Attention }

export interface RepoGroup {
  /** Canonical repo slug: the grouping, order, hue and pinning key. Never a display name. */
  repo: string
  /** Display-only heading: the lead's `display_name` when set, else `repo`. */
  label: string
  hue: number
  /** Stable within the sidebar, 0-based, in config order. Also the palette index. */
  index: number
  /** agy rows, then OpenCode rows, then one workers row, then CF companions. */
  leaves: RepoLeaf[]
  attention: Attention
  /** Number of needs-you leaves; rolled into the Inbox count by the caller. */
  needsYou: number
}

export interface RepoGroupsInput {
  web: ReviewTarget[]
  loneAgy: ReviewTarget[]
  cfHarness: ReviewTarget[]
  remotePoolGroups: ReviewTarget[]
  agyPeer: (targetName: string) => ReviewTarget | undefined
  leadRow: (targetName: string) => LeadRow | undefined
  config?: Partial<SidebarConfig> | null
  unreadAgy?: ReadonlySet<string>
  unreadTargets?: ReadonlySet<string>
}

/**
 * Repo for a target: its lead row's `repo`, else the worker's `repo`, else the
 * last path segment of `directory`, else the lead base name. Never a lookup
 * table of known repos.
 */
export function repoOfTarget(t: ReviewTarget | undefined, row?: { repo?: string | null } | null, fallback = ''): string {
  const fromRow = String(row?.repo || '').trim()
  if (fromRow) return fromRow
  const dir = String(t?.directory || '').trim()
  if (dir) {
    const segs = dir.split(/[\\/]/).filter(Boolean)
    const last = segs[segs.length - 1]
    if (last) return last.replace(/\.git$/, '')
  }
  return fallback.trim()
}

/** Bucket for ad-hoc sessions that belong to no repo. A label, not a repo name. */
export const ADHOC_BUCKET = 'Ad-hoc'

const KIND_RANK: Record<RepoLeaf['kind'], number> = { agy: 0, opencode: 1, workers: 2, cf: 3 }

export function buildRepoGroups(input: RepoGroupsInput): RepoGroup[] {
  const { repos: order, colors } = normalizeSidebarRepos((input.config as { repos?: unknown } | null | undefined)?.repos)
  const unreadTargets = input.unreadTargets ?? new Set<string>()
  const unreadAgy = input.unreadAgy ?? new Set<string>()
  const groups = new Map<string, RepoGroup>()
  const leavesOf = new Map<string, RepoLeaf[]>()
  const workersOf = new Map<string, Array<{ worker: WorkerSession; owner?: ReviewTarget; attention: Attention }>>()
  const groupFor = (repo: string): RepoLeaf[] => {
    let l = leavesOf.get(repo)
    if (!l) {
      l = []
      leavesOf.set(repo, l)
      workersOf.set(repo, [])
      groups.set(repo, { repo, label: repo, hue: 0, index: 0, leaves: l, attention: 'idle', needsYou: 0 })
    }
    return l
  }
  const add = (leaf: RepoLeaf) => {
    const list = groupFor(leaf.repo)
    if (!list.some((x) => x.key === leaf.key)) list.push(leaf)
  }
  const attAgy = (t: ReviewTarget): Attention =>
    t.needs_attention ? 'needs-you' : isLive(t.state) ? 'working' : unreadAgy.has(t.target_name) || unreadTargets.has(t.target_name) ? 'unread' : 'idle'
  const attWeb = (t: ReviewTarget): Attention =>
    t.needs_attention ? 'needs-you' : isLive(t.state) ? 'working' : unreadTargets.has(t.target_name) ? 'unread' : 'idle'

  // Paired lead sessions decide the repo; workers of every lead in the repo share one row.
  const paired = new Set<string>()
  for (const w of input.web) {
    const agy = input.agyPeer(w.target_name)
    const row = input.leadRow(w.target_name) || (agy ? input.leadRow(agy.target_name) : undefined)
    const repo = repoOfTarget(w, row, leadBase(w.target_name))
    // Display heading only (`repo` above stays the key): first lead in the repo with a display name names it.
    const display = (row as { display_name?: string } | undefined)?.display_name
    if (display?.trim()) {
      groupFor(repo)
      const group = groups.get(repo)!
      if (group.label === group.repo) group.label = display.trim()
    }
    if (agy) {
      paired.add(agy.target_name)
      add({ kind: 'agy', key: agy.target_name, repo, target: agy, attention: attAgy(agy) })
    }
    add({ kind: 'opencode', key: w.target_name, repo, target: w, attention: attWeb(w) })
    for (const worker of visibleWorkers(w)) {
      workersOf.get(repo)!.push({ worker, owner: w, attention: workerAttention(worker, unreadTargets) ?? 'idle' })
    }
  }
  // Lone agy sessions: a repo from their lead row / directory, else a bucket named after the lead.
  // Ad-hoc sub-tasks are standalone: they share one bucket instead of borrowing a scratch directory.
  for (const a of input.loneAgy) {
    if (paired.has(a.target_name)) continue
    const repo = a.adhoc ? ADHOC_BUCKET : repoOfTarget(a, input.leadRow(a.target_name), leadBase(a.target_name))
    add({ kind: 'agy', key: a.target_name, repo, target: a, attention: attAgy(a) })
  }
  // Remote worker pools: each worker by its own repo.
  for (const g of input.remotePoolGroups) {
    for (const worker of visibleWorkers(g)) {
      const repo = repoOfTarget(g, undefined, String(worker.repo || '').trim())
      if (!repo) continue
      groupFor(repo)
      workersOf.get(repo)!.push({ worker, attention: workerAttention(worker, unreadTargets) ?? 'idle' })
    }
  }
  // CF harness companions ride with their lead's repo.
  for (const t of input.cfHarness) {
    // A companion is usually named after its repo (`<repo>-cf`); prefer that base's lead row.
    const base = leadBase(t.target_name).replace(/[-_]cf$/i, '')
    const repo = repoOfTarget(t, input.leadRow(t.target_name) || input.leadRow(base) || input.leadRow(`${base}:oc`), base)
    add({ kind: 'cf', key: t.target_name, repo, target: t, attention: attWeb(t) })
  }
  // One collapsed workers row per repo.
  for (const [repo, list] of workersOf) {
    if (list.length === 0) continue
    list.sort((a, b) => ATTENTION_RANK[b.attention] - ATTENTION_RANK[a.attention])
    add({ kind: 'workers', key: `workers:${repo}`, repo, workers: list, attention: maxAttention(...list.map((x) => x.attention)) })
  }

  // Stable order: configured repos first in config order, the rest in first-seen order.
  const out = [...groups.values()]
  const seenRank = new Map(out.map((g, i) => [g.repo, i]))
  const rank = (repo: string): number => {
    const i = order.indexOf(repo)
    return i < 0 ? order.length + (seenRank.get(repo) ?? 0) : i
  }
  out.sort((a, b) => rank(a.repo) - rank(b.repo))
  out.forEach((g, i) => {
    g.index = i
    g.hue = resolveRepoHue(i, g.repo, colors)
    // Stable within kind: insertion order is kept by Array.prototype.sort.
    g.leaves.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind])
    g.attention = maxAttention(...g.leaves.map((l) => l.attention))
    g.needsYou = g.leaves.filter((l) => isNeedsYou(l.attention)).length
  })
  return out
}

/** Inbox rollup: how many needs-you leaves across groups (one per leaf, not per repo). */
export function rollupNeedsYou(groups: RepoGroup[]): number {
  return groups.reduce((n, g) => n + g.needsYou, 0)
}

// ---- Cmd+J: next attention ---------------------------------------------------

/** One session Cmd+J can jump to, in the order the sidebar shows it. */
export interface AttentionStop {
  /** The session to open (target name). */
  targetName: string
  attention: Attention
  /** `worker:<id>` rows open by worker key; everything else is a lead/agy target. */
  worker?: boolean
}

/**
 * Every session the sidebar lists that wants attention (unread or needs-you), as an
 * ordered list: sidebar order within each tier, needs-you first. Idle and working rows
 * are skipped: Cmd+J is for things waiting on the user, not for browsing.
 */
export function attentionStops(groups: readonly RepoGroup[]): AttentionStop[] {
  const needsYou: AttentionStop[] = []
  const unread: AttentionStop[] = []
  for (const g of groups) {
    for (const leaf of g.leaves) {
      if (leaf.kind === 'agy' || leaf.kind === 'opencode' || leaf.kind === 'cf') {
        if (leaf.attention === 'needs-you') needsYou.push({ targetName: leaf.target.target_name, attention: leaf.attention })
        else if (leaf.attention === 'unread') unread.push({ targetName: leaf.target.target_name, attention: leaf.attention })
      } else if (leaf.kind === 'workers') {
        for (const w of leaf.workers) {
          if (w.attention === 'needs-you') needsYou.push({ targetName: workerKey(w.worker), attention: w.attention, worker: true })
          else if (w.attention === 'unread') unread.push({ targetName: workerKey(w.worker), attention: w.attention, worker: true })
        }
      }
    }
  }
  return [...needsYou, ...unread]
}

/**
 * The stop after `current` (wrapping to the first). `current` is the session on screen
 * now; when it is not itself a stop the first needs-you stop is next. Null when nothing
 * wants attention.
 */
export function nextAttentionStop(groups: readonly RepoGroup[], current: string | null | undefined): AttentionStop | null {
  const stops = attentionStops(groups)
  if (stops.length === 0) return null
  if (!current) return stops[0]
  const idx = stops.findIndex((s) => s.targetName === current)
  if (idx < 0) {
    // Not on a stop: the first stop after the current session's sidebar position, else the first.
    return stops[0]
  }
  return stops[(idx + 1) % stops.length]
}

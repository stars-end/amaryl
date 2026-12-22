/**
 * The per-column session dropdown: the one lead/session switcher on desktop and phone.
 *
 * Pure model. Rows come from the same repo groups the sidebar builds (so a repo
 * keeps its order and hue everywhere), plus what the slot layout already knows
 * (which column shows what). Nothing here reads storage, the clock or React.
 *
 *   group  -> repo name + resolved hue, in sidebar order
 *   row    -> one session: label, harness pill text, "in M" marker, badges
 *   rollup -> the quiet badge on the trigger: do any sessions NOT on screen need you,
 *             or carry an unread update?
 */
import { leadBase, workerKey } from './labels.ts'
import type { SessionModel } from './model.ts'
import { buildRepoGroups, type RepoGroup, type RepoLeaf } from '../shell/sidebarRepoModel.ts'
import { slotIndexVisible, type SlotsLayout } from './paneSlots.ts'

/** Harness named in text, never a bare shape: `agy` or `OC`. */
export type SwitcherHarness = 'agy' | 'opencode' | 'worker' | 'cf'

export const HARNESS_PILL: Record<SwitcherHarness, string> = { agy: 'agy', opencode: 'OC', worker: 'OC', cf: 'CF' }

export interface SwitcherRow {
  /** Session id: a lead name, a `worker:` key, an agy target. */
  key: string
  repo: string
  hue: number
  /** One readable name: the session title, else the lead base. Never a raw `:oc` suffix or id. */
  label: string
  harness: SwitcherHarness
  pill: string
  /** 1-based column number when the session is open on screen; null otherwise. */
  inSlot: number | null
  /** Open in a slot the current layout hides (kept, not shown). */
  hiddenSlot: boolean
  needsYou: boolean
  unread: boolean
  live: boolean
}

export interface SwitcherGroup {
  /** Canonical repo slug: the order, hue and pinning key. */
  repo: string
  /** Display-only heading (the lead's `display_name`, else `repo`). */
  label: string
  hue: number
  rows: SwitcherRow[]
}

export interface SwitcherList {
  groups: SwitcherGroup[]
  /** Every row in display order (groups flattened). */
  rows: SwitcherRow[]
}

export interface SwitcherBadgeInput {
  unreadTargets?: ReadonlySet<string>
  unreadAgy?: ReadonlySet<string>
}

/** What the trigger rolls up: only sessions that are NOT on screen count. */
export interface SwitcherRollup {
  needsYou: number
  unread: number
}

const harnessOf = (leaf: RepoLeaf): SwitcherHarness => (leaf.kind === 'opencode' ? 'opencode' : leaf.kind === 'workers' ? 'worker' : leaf.kind)

/** Label as the sidebar shows it: the session title, else a readable lead name. */
function labelOf(leaf: RepoLeaf): string {
  switch (leaf.kind) {
    case 'agy':
    case 'opencode':
    case 'cf':
      return leaf.target.session_title || leadBase(leaf.target.target_name) || leaf.target.target_name
    case 'workers':
      return ''
  }
}

/** One dropdown list for the current sessions and layout. Needs-you: needs-you workers surface as their own rows. */
export function buildSwitcherList(
  model: Pick<SessionModel, 'web' | 'loneAgy' | 'cfHarness' | 'remotePoolGroups' | 'agyPeer' | 'leadRow' | 'sidebar' | 'workerLabel'>,
  layout: SlotsLayout,
  badges: SwitcherBadgeInput = {},
): SwitcherList {
  const groupsIn = buildRepoGroups({
    web: model.web,
    loneAgy: model.loneAgy,
    cfHarness: model.cfHarness,
    remotePoolGroups: model.remotePoolGroups,
    agyPeer: model.agyPeer,
    leadRow: model.leadRow,
    config: model.sidebar,
    unreadAgy: badges.unreadAgy,
    unreadTargets: badges.unreadTargets,
  })
  const slotOf = (key: string): number => layout.slots.findIndex((s) => s.targetName === key)
  const groups: SwitcherGroup[] = groupsIn.map((g: RepoGroup) => {
    const rows: SwitcherRow[] = []
    for (const leaf of g.leaves) {
      if (leaf.kind === 'workers') {
        // Needs-you workers are reachable one by one; the rest stay collapsed under their lead.
        for (const { worker } of leaf.workers) {
          if (!worker.needs_attention) continue
          const key = workerKey(worker)
          const at = slotOf(key)
          const harness: SwitcherHarness = 'worker'
          rows.push({
            key,
            repo: g.repo,
            hue: g.hue,
            label: model.workerLabel(worker),
            harness,
            pill: HARNESS_PILL[harness],
            inSlot: at >= 0 && slotIndexVisible(layout, at) ? at + 1 : null,
            hiddenSlot: at >= 0 && !slotIndexVisible(layout, at),
            needsYou: true,
            unread: false,
            live: Boolean(worker.active),
          })
        }
        continue
      }
      const at = slotOf(leaf.target.target_name)
      const visible = at >= 0 && slotIndexVisible(layout, at)
      const harness = harnessOf(leaf)
      rows.push({
        key: leaf.target.target_name,
        repo: g.repo,
        hue: g.hue,
        label: labelOf(leaf),
        harness,
        pill: HARNESS_PILL[harness],
        inSlot: visible ? at + 1 : null,
        hiddenSlot: at >= 0 && !visible,
        needsYou: leaf.attention === 'needs-you',
        unread: leaf.attention === 'unread',
        live: leaf.attention === 'working',
      })
    }
    return { repo: g.repo, label: g.label, hue: g.hue, rows }
  })
  return { groups, rows: groups.flatMap((g) => g.rows) }
}

/** Case-insensitive filter: every whitespace-separated word must appear in repo, label or pill.
 *  The group's display name is searchable too, so a renamed lead is found by either name. */
export function filterSwitcherRows(rows: readonly SwitcherRow[], query: string, groups?: readonly { repo: string; label: string }[]): SwitcherRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return [...rows]
  const displayOf = new Map((groups ?? []).map((g) => [g.repo, g.label]))
  return rows.filter((r) => {
    const display = displayOf.get(r.repo) ?? ''
    const hay = `${r.repo} ${display} ${r.label} ${r.pill}`.toLowerCase()
    return words.every((w) => hay.includes(w))
  })
}

/**
 * The same repo groups with `repo` moved to the front: the order the phone sessions sheet reads
 * them in (the open session's repo first, every other repo right below in sidebar order). The
 * desktop dropdown keeps `groups` as they are. A repo that is not in the list (a worker, a
 * session on its way out, an empty slot) changes nothing.
 *
 * Returns a new array of the very same group objects: nothing is rebuilt, and the shared list
 * is never mutated.
 */
export function pinnedGroups<T extends { repo: string }>(groups: readonly T[], repo: string): T[] {
  if (!repo || groups.length < 2 || groups[0].repo === repo) return [...groups]
  const at = groups.findIndex((g) => g.repo === repo)
  if (at < 0) return [...groups]
  return [groups[at], ...groups.filter((_, i) => i !== at)]
}

/** The quiet trigger badge: count of sessions off screen that need you, or carry an unread update. */
export function switcherRollup(rows: readonly SwitcherRow[]): SwitcherRollup {
  let needsYou = 0
  let unread = 0
  for (const r of rows) if (r.inSlot === null) {
    if (r.needsYou) needsYou += 1
    else if (r.unread) unread += 1
  }
  return { needsYou, unread }
}

/** The shrink-0 repo prefix and the truncating title the trigger paints before its harness pill. */
export interface TriggerLabel {
  repo: string
  /** Distinct session title with a leading or trailing repo segment removed; `''` when only the repo remains. */
  title: string
  /** The part that never truncates: `<repo> /` when a title follows, else `<repo>`. */
  prefix: string
  /** Full visible text: `<repo> / <title>`, or just `<repo>` when there is no distinct title. */
  text: string
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A repo is only a removable segment at an edge of the title: separated from the rest by
// whitespace, one of the punctuation separators, or a spaced hyphen (` - `).
const SEGMENT_SEP = String.raw`(?:\s+-\s+|\s*[·•/|—–:]\s*|\s+)`

/**
 * One pure formatter for every session trigger (desktop pane header and phone title):
 * always spell out `<repo> / <title>` before the harness pill, keeping the repo visible.
 * A repo that is a whole leading or trailing segment (`<repo> / fix tests`,
 * `lead-x · <repo>`) is removed so the repo is not repeated at an edge; a repo in the
 * middle or as a substring inside another word (`amaryl-web restart`) stays intact.
 * A title equal to the repo collapses to the bare repo name (case-insensitively).
 */
export function formatTriggerLabel(repoValue: string, titleValue?: string | null): TriggerLabel {
  const repo = (repoValue ?? '').trim()
  const rawTitle = (titleValue ?? '').trim()
  if (!repo || !rawTitle) {
    const title = repo ? '' : rawTitle
    return { repo, title, prefix: repo, text: repo || title }
  }
  const repoLower = repo.toLowerCase()
  if (rawTitle.toLowerCase() === repoLower) {
    return { repo, title: '', prefix: repo, text: repo }
  }
  const escaped = escapeRegExp(repo)
  let title = rawTitle
  const leading = new RegExp(`^${escaped}${SEGMENT_SEP}`, 'i').exec(title)
  if (leading) title = title.slice(leading[0].length)
  const trailing = new RegExp(`${SEGMENT_SEP}${escaped}$`, 'i').exec(title)
  if (trailing) title = title.slice(0, trailing.index)
  title = title.trim()
  if (!title || title.toLowerCase() === repoLower) {
    return { repo, title: '', prefix: repo, text: repo }
  }
  return { repo, title, prefix: `${repo} /`, text: `${repo} / ${title}` }
}

/**
 * Which repo and harness a header trigger names: repo from the sidebar groups, harness from the row.
 * `title` is the session's own title (the dropdown row label) when it has one, else `''`; the desktop
 * trigger shows it as the column's primary identity in place of the bare repo name.
 */
export function triggerIdentity(rows: readonly SwitcherRow[], targetName: string): { repo: string; hue: number | null; pill: string; title: string } {
  const own = rows.find((r) => r.key === targetName)
  const repo = own ? own.repo : leadBase(targetName)
  const title = own?.label ?? ''
  return { repo, hue: own ? own.hue : null, pill: own?.pill ?? '', title: title && title.trim().toLowerCase() !== repo.trim().toLowerCase() ? title : '' }
}

/** The lead's display name for a repo, only when it differs from the canonical repo (else `''`). */
export function triggerDisplay(groups: readonly { repo: string; label: string }[], repo: string): string {
  const display = groups.find((g) => g.repo === repo)?.label ?? ''
  return display && display !== repo ? display : ''
}

/**
 * The trigger's `<repo> / <title>` with the lead's display name in the repo's place. Display only:
 * `formatTriggerLabel` still runs on the canonical repo (so a title that repeats the repo is still
 * de-duplicated), and this swaps the name in the already-formatted result. Only the repo at the
 * *start* of a segment is swapped (never a mid-word occurrence inside the title).
 */
export function withTriggerDisplay<T extends TriggerLabel>(label: T, display?: string | null): T {
  const name = (display ?? '').trim()
  const repo = (label.repo ?? '').trim()
  if (!name || !repo) return label
  const swap = (s: string) => (s.startsWith(repo) ? name + s.slice(repo.length) : s)
  return { ...label, repo: name, prefix: swap(label.prefix), text: swap(label.text) }
}

/**
 * The header's adjacent title is redundant with its switcher trigger (the trigger already paints the
 * same words at 15px): the pane then drops the copy that would only truncate beside it.
 */
export const titleRepeatsTrigger = (title: string | undefined, identity: { title: string; repo: string }) => {
  const t = (title ?? '').trim().toLowerCase()
  if (!t) return false
  const label = formatTriggerLabel(identity.repo, identity.title)
  return (
    t === identity.title.trim().toLowerCase() ||
    t === label.title.trim().toLowerCase() ||
    t === label.text.trim().toLowerCase() ||
    t === identity.repo.trim().toLowerCase()
  )
}

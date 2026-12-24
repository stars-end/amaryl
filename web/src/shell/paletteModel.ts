/**
 * Cmd+K Quick Search: its scopes and its title-first ranking.
 *
 * Pure: no React, no DOM, no fetch. `Palette.tsx` feeds it the rows the app already
 * holds (sessions from the session model, issues from the board, artifacts from the
 * listing it reads on every route) and draws what comes back, so the scope filter and
 * the ranking are unit-tested here (tests/paletteModel.test.ts) instead of in a browser.
 *
 * Scopes are the five tabs: All | Sessions | Artifacts | Issues | Commands.
 *   - All       every row, attention-ordered as the app ranks them
 *   - Sessions  leads, their workers and agy buddies
 *   - Artifacts published artifacts, newest first
 *   - Issues    the board's issues (Beads)
 *   - Commands  views and actions (the former "Go to" and "Actions" groups)
 *
 * A row's group is the heading it is drawn under; a scope is a filter over groups.
 */
import type { CompactIssue } from '../types.ts'
import { ARTIFACT_ID_RE, type ArtifactManifest } from '../lib/artifactsGallery.ts'

export type PaletteGroup = 'Needs you' | 'Sessions' | 'Artifacts' | 'Issues' | 'Go to' | 'Actions'

export type PaletteScope = 'all' | 'sessions' | 'artifacts' | 'issues' | 'commands'

export interface PaletteRow {
  id: string
  group: PaletteGroup
  label: string
  sub?: string
  /** Extra words a query may match (a Bead id, a repo, a harness name); never shown. */
  keywords?: string
}

/** The scope tabs, in tab order. `all` first; the rest each own one kind of row. */
export const PALETTE_SCOPES: ReadonlyArray<{ key: PaletteScope; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'sessions', label: 'Sessions' },
  { key: 'artifacts', label: 'Artifacts' },
  { key: 'issues', label: 'Issues' },
  { key: 'commands', label: 'Commands' },
]

/** The groups each named scope draws. `all` leaves the caller's order alone. */
const SCOPE_GROUPS: Record<Exclude<PaletteScope, 'all'>, ReadonlySet<PaletteGroup>> = {
  sessions: new Set(['Sessions']),
  artifacts: new Set(['Artifacts']),
  issues: new Set(['Issues']),
  commands: new Set(['Go to', 'Actions']),
}

/** Heading order of `all`: what needs the founder first, then where they can go. */
export const GROUP_ORDER: readonly PaletteGroup[] = ['Needs you', 'Sessions', 'Artifacts', 'Issues', 'Go to', 'Actions']

/** The next scope when Tab (or Shift+Tab) cycles the tabs; wraps around. */
export function nextScope(current: PaletteScope, dir: 1 | -1): PaletteScope {
  const idx = PALETTE_SCOPES.findIndex((s) => s.key === current)
  const base = idx < 0 ? 0 : idx
  return PALETTE_SCOPES[(base + dir + PALETTE_SCOPES.length) % PALETTE_SCOPES.length].key
}

/**
 * The rows one scope shows. `all` returns `rows` as given (the app already ranks them
 * by attention); a named scope keeps only its own groups and never depends on the
 * caller's ordering.
 */
export function scopeRows<R extends PaletteRow>(rows: readonly R[], scope: PaletteScope): R[] {
  if (scope === 'all') return [...rows]
  const wanted = SCOPE_GROUPS[scope]
  return rows.filter((r) => wanted.has(r.group))
}

/** Rows grouped by heading, in `GROUP_ORDER`; a heading with no row is left out. */
export function groupRows<R extends PaletteRow>(rows: readonly R[]): Array<[PaletteGroup, R[]]> {
  const out: Array<[PaletteGroup, R[]]> = []
  for (const g of GROUP_ORDER) {
    const own = rows.filter((r) => r.group === g)
    if (own.length > 0) out.push([g, own])
  }
  return out
}

/**
 * Issues as palette rows: label first (the title), the id and status as the sub line, the
 * status as a keyword (the id is searched on its own, see `titleFirstScore`), so `fx-201`
 * and `in progress` each find the row however the title reads. Most recently updated
 * first, as the board orders them; at most `limit` rows.
 */
export function issueRows(issues: readonly CompactIssue[], limit: number): PaletteRow[] {
  return issues.slice(0, Math.max(0, limit)).map((i) => ({
    id: `issue:${i.id}`,
    group: 'Issues' as const,
    label: i.title,
    sub: `${i.id} · ${i.human_status || i.status}`,
    keywords: i.human_status || i.status,
  }))
}

/**
 * Published artifacts as palette rows: one per artifact, in the listing's order (newest
 * first), the repository as the sub line. Only a manifest the gallery would admit is
 * offered: the id must be the store's 64-hex id, or there is nothing to open. The title
 * is the label; a manifest without one falls back to its repository.
 */
export function artifactRows(artifacts: readonly ArtifactManifest[]): PaletteRow[] {
  return artifacts
    .filter((a) => ARTIFACT_ID_RE.test(String(a?.id || '')))
    .map((a) => ({
      id: `artifact:${a.id}`,
      group: 'Artifacts' as const,
      label: (a.title || '').trim() || a.repo || 'Artifact',
      sub: [a.repo, a.ownerTarget].filter(Boolean).join(' · '),
      keywords: [a.repo, a.ownerTarget, ...(a.files ?? []).map((f) => f?.kind)].filter(Boolean).join(' '),
    }))
}

/** Score tiers of `titleFirstScore`, exported so the tests and the UI agree on them. */
export const TITLE_SCORE = { prefix: 1, wordStart: 0.8, contains: 0.6, elsewhere: 0.35 } as const

/**
 * Title-first ranking for one query. Every token of the query must match somewhere
 * (label, sub line, keywords); then the best place the tokens match decides the score:
 *
 *   1     the label starts with the whole query
 *   0.8   every token starts a label word (`fix ran` matches "Fix the ranking")
 *   0.6   a token is inside a label but not at a word start (`anki` in "ranking")
 *   0.35  a token matches only the sub line, a keyword or the row's id (a Bead id, a repo,
 *         a status, a session target)
 *
 * The row's id is searched on its own: every row can be found by the id it opens with
 * (`fx-201`, `s:lumen-park:oc`), whatever its group, without each source having to
 * copy the id into its keywords. Like a keyword, it never outranks a title match.
 *
 * 0 means no match. Rows rank by this score, descending; equal scores keep the order
 * they came in (the app's attention order), which is also the order of an empty query.
 * One tie is broken: among label prefixes a shorter label is the tighter title, so
 * "Home" comes before "Home and away" for `home` (`rankTitleFirst`).
 */
export function titleFirstScore(row: PaletteRow, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return TITLE_SCORE.prefix
  const label = (row.label || '').toLowerCase()
  const elsewhere = `${row.sub || ''} ${row.keywords || ''} ${row.id || ''}`.toLowerCase()
  const tokens = q.split(/\s+/).filter(Boolean)
  if (label.startsWith(q)) return TITLE_SCORE.prefix
  let score: number = TITLE_SCORE.wordStart
  for (const tok of tokens) {
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(tok)}`, 'u').test(label)) continue
    if (label.includes(tok)) {
      score = Math.min(score, TITLE_SCORE.contains)
      continue
    }
    if (elsewhere.includes(tok)) {
      score = Math.min(score, TITLE_SCORE.elsewhere)
      continue
    }
    return 0
  }
  return score
}

/**
 * Rows ranked by `titleFirstScore`, best first; stable for equal scores. No query: the
 * input order. Among label prefixes the shorter label (the tighter title) comes first.
 */
export function rankTitleFirst<R extends PaletteRow>(rows: readonly R[], query: string): R[] {
  const q = query.trim()
  if (!q) return [...rows]
  return rows
    .map((row) => ({ row, score: titleFirstScore(row, q), length: (row.label || '').length }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || (a.score === TITLE_SCORE.prefix ? a.length - b.length : 0))
    .map((r) => r.row)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

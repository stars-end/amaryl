import type { ReviewTarget } from '../types'
import { repoOfTarget, REPO_HUE_PALETTE } from '../shell/sidebarRepoModel.ts'
import { isAgy, isCfHarness, leadBase, leadDisplayName, targetLabel } from './labels.ts'

export type PaneHarness = 'opencode' | 'agy' | 'cf'

/** The role/product header identity for one pane, derived from session/product metadata only. */
export interface PaneIdentity {
  /** Bold header badge, e.g. `<product> · <harness>`, built from data fields. */
  label: string
  product: string
  harness: PaneHarness
  harnessLabel: string
  /** Visual tone token, from the lead/product metadata or the model's stable visual tone. */
  tone: string
  /** Repo name and resolved repo hue, matching the sidebar group the pane belongs to. */
  repo: string
  repoHue: number
  role?: string
}

const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/**
 * Build a pane's role/product badge from the session model's own fields
 * (lead repo/role/tone plus the harness derived from the target/route).
 * No lead names, hosts, paths or ids are baked in here.
 */
export function paneIdentity(args: {
  targetName: string
  target?: ReviewTarget
  lead?: {
    repo?: string | null
    slug?: string | null
    role?: string | null
    tone?: string | null
    display_name?: string | null
  } | null
  url?: string | null
  tone?: string
  /** Resolved hue per sidebar group (repo -> hue), from `buildRepoGroups`. */
  repoHues?: Record<string, number>
}): PaneIdentity {
  const url = args.url || ''
  const cf = isCfHarness(args.target) || url.startsWith('cf-harness://')
  const agy =
    !cf &&
    (isAgy(args.target) ||
      url.startsWith('agy-acp://') ||
      url.startsWith('rex-terminal://'))
  const harness: PaneHarness = cf ? 'cf' : agy ? 'agy' : 'opencode'
  const harnessLabel = cf ? 'Cloudflare' : agy ? 'agy' : 'OpenCode'
  const role = clean(args.lead?.role)
  // Display label only: the pane's `repo` (hue, sidebar group) still comes from the canonical repo.
  const product =
    leadDisplayName({
      repo: clean(args.lead?.repo),
      slug: clean(args.lead?.slug),
      display_name: clean(args.lead?.display_name),
    }) ||
    role ||
    clean(targetLabel(args.targetName)) ||
    'Session'
  const tone =
    clean(args.lead?.tone) ||
    clean(args.tone) ||
    (harness === 'opencode' ? 'sky' : harness === 'agy' ? 'teal' : 'amber')
  // Same repo derivation as the sidebar groups: lead repo, else target directory, else lead base.
  // CF companions are named `<repo>-cf`, so strip that suffix like the sidebar does.
  const base = leadBase(args.targetName).replace(/[-_]cf$/i, '')
  const repo = repoOfTarget(args.target, args.lead, base || args.targetName)
  // Hue is positional in the sidebar (palette by group order); the groups hand it to the pane.
  // A repo that is in no group yet (e.g. before the model loads) takes the first palette hue.
  const repoHue = args.repoHues?.[repo] ?? REPO_HUE_PALETTE[0]
  return {
    label: `${product} · ${harnessLabel}`,
    product,
    harness,
    harnessLabel,
    tone,
    repo,
    repoHue,
    ...(role ? { role } : {}),
  }
}

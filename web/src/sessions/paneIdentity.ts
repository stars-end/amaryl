import type { ReviewTarget } from '../types'
import { isAgy, isCfHarness, targetLabel } from './labels'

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
  lead?: { repo?: string | null; slug?: string | null; role?: string | null; tone?: string | null } | null
  url?: string | null
  tone?: string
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
  const product =
    clean(args.lead?.repo) ||
    clean(args.lead?.slug) ||
    role ||
    clean(targetLabel(args.targetName)) ||
    'Session'
  const tone =
    clean(args.lead?.tone) ||
    clean(args.tone) ||
    (harness === 'opencode' ? 'sky' : harness === 'agy' ? 'teal' : 'amber')
  return {
    label: `${product} · ${harnessLabel}`,
    product,
    harness,
    harnessLabel,
    tone,
    ...(role ? { role } : {}),
  }
}

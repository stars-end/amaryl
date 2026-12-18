/**
 * Scheme metadata for tests and tooling. The colours themselves live in CSS
 * (src/schemes/primitives.css, surfaces.css); this module parses that file so the
 * contrast test measures the values the browser actually loads, never a copy.
 */

export const SCHEMES = ['catppuccin', 'calm', 'vivid', 'midnight', 'high-contrast', 'tokyo-night', 'nord', 'light'] as const
export type SchemeName = (typeof SCHEMES)[number]
export const DEFAULT_SCHEME: SchemeName = 'catppuccin'

/** Display labels shared by the Shortcuts dialog, the top-bar picker and the Cmd+K commands. */
export const SCHEME_LABELS: Record<SchemeName, string> = {
  catppuccin: 'Catppuccin',
  calm: 'Calm',
  vivid: 'Vivid',
  midnight: 'Midnight',
  'high-contrast': 'High contrast',
  'tokyo-night': 'Tokyo Night',
  nord: 'Nord',
  light: 'Light',
}

/** One-click "Distinct theme per column" assigns these four palettes across slots 1..4. */
export const DISTINCT_COLUMN_THEMES = ['catppuccin', 'tokyo-night', 'nord', 'midnight'] as const

/** Pane tint preference (device setting) and its multiplier on the scheme's --tint-strength. */
export const TINT_LEVELS = [
  { id: 'off', level: 0 },
  { id: 'subtle', level: 1 },
  { id: 'strong', level: 1.35 },
] as const
export type PaneTint = (typeof TINT_LEVELS)[number]['id']
export const DEFAULT_PANE_TINT: PaneTint = 'subtle'
export const TINT_LABELS: Record<PaneTint, string> = { off: 'Off', subtle: 'Subtle', strong: 'Strong' }

/** The repo tint colour (shared lightness and chroma; hue comes from the pane). Mirrors pane.css. */
export const PANE_TINT_L = 0.78
export const PANE_TINT_C = 0.12
/** Body wash is this fraction of the header alpha (3-5% at subtle). */
export const PANE_WASH_RATIO = 0.3

/** Twelve sample repo hues: the sidebar palette plus one every 30 degrees, amber band included. */
export const REPO_SAMPLE_HUES = [258, 42, 330, 114, 186, 0, 30, 60, 90, 150, 210, 300] as const

/**
 * Two adjacent 4x1 headers must differ by at least this OKLCH delta. Hue alone at a 10-16% tint
 * gives ~0.002 (not visible), so the 4x1 grid alternates the pane surface per column; that
 * lifts every adjacent pair, including two panes of the same repo, to ~0.016.
 */
export const HEADER_DELTA = 0.012
/** The 4x1 grid's per-column surface: even columns sit on --s1, odd ones one step up on --s2. */
export const ELEVATION_SURFACES = ['--s1', '--s2'] as const

/** Parse `[data-scheme='x'] { --k: v; }` and the `:root, [data-scheme=<default>]` block into a map. */
export function parseSchemes(css: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  const re = /([^{}]+)\{([^}]*)\}/g
  let m: RegExpExecArray | null
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '')
  while ((m = re.exec(source))) {
    const names = [...m[1].matchAll(/data-scheme='([\w-]+)'/g)].map((x) => x[1])
    if (!names.length) continue
    const vars: Record<string, string> = {}
    for (const decl of m[2].split(';')) {
      const i = decl.indexOf(':')
      if (i < 0) continue
      const k = decl.slice(0, i).trim()
      if (k.startsWith('--')) vars[k] = decl.slice(i + 1).trim()
    }
    for (const n of names) out[n] = { ...(out[n] ?? {}), ...vars }
  }
  return out
}

/** Case and surrounding space don't matter; anything else is the default. */
const pick = <T extends string>(raw: unknown, ids: readonly T[], fallback: T): T => {
  if (typeof raw !== 'string') return fallback
  const v = raw.trim().toLowerCase()
  return (ids as readonly string[]).includes(v) ? (v as T) : fallback
}
export function normalizeScheme(raw: unknown): SchemeName {
  return pick(raw, SCHEMES, DEFAULT_SCHEME)
}
export function normalizePaneTint(raw: unknown): PaneTint {
  return pick(raw, TINT_LEVELS.map((t) => t.id), DEFAULT_PANE_TINT)
}

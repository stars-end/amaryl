/**
 * Scheme metadata for tests and tooling. The colours themselves live in CSS
 * (src/schemes/primitives.css, surfaces.css); this module parses that file so the
 * contrast test measures the values the browser actually loads, never a copy.
 */

export const SCHEMES = ['calm', 'vivid', 'midnight', 'high-contrast'] as const
export type SchemeName = (typeof SCHEMES)[number]
export const DEFAULT_SCHEME: SchemeName = 'calm'

/** Pane tint preference (device setting) and its multiplier on the scheme's --tint-strength. */
export const TINT_LEVELS = [
  { id: 'off', level: 0 },
  { id: 'subtle', level: 1 },
  { id: 'strong', level: 1.35 },
] as const
export type PaneTint = (typeof TINT_LEVELS)[number]['id']
export const DEFAULT_PANE_TINT: PaneTint = 'subtle'

/** The repo tint colour (shared lightness and chroma; hue comes from the pane). Mirrors pane.css. */
export const PANE_TINT_L = 0.78
export const PANE_TINT_C = 0.12
/** Body wash is this fraction of the header alpha (3-5% at subtle). */
export const PANE_WASH_RATIO = 0.3

/** Twelve sample repo hues: the sidebar palette plus one every 30 degrees, amber band included. */
export const REPO_SAMPLE_HUES = [258, 42, 330, 114, 186, 0, 30, 60, 90, 150, 210, 300] as const

/** Parse `[data-scheme='x'] { --k: v; }` and the `:root, [data-scheme='calm']` block into a map. */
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

export function normalizeScheme(raw: unknown): SchemeName {
  return typeof raw === 'string' && (SCHEMES as readonly string[]).includes(raw) ? (raw as SchemeName) : DEFAULT_SCHEME
}
export function normalizePaneTint(raw: unknown): PaneTint {
  return typeof raw === 'string' && (TINT_LEVELS.map((t) => t.id) as readonly string[]).includes(raw) ? (raw as PaneTint) : DEFAULT_PANE_TINT
}

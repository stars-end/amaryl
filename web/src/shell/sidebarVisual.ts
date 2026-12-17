/**
 * Sidebar visual language (pure helpers; the CSS lives in shell.css).
 *
 *   repo     → muted OKLCH hue from a fixed palette by configured repo order (`--repo-h`), config-overridable
 *   harness  → shape + font (never colour): agy = round pill, OpenCode = mono square, worker = stacked bar
 *   active   → brightness of the repo hue, not a second hue
 *   attention→ idle / working / unread / needs-you; amber is reserved for needs-you only
 */
import type { Attention } from './sidebarRepoModel.ts'

export type HarnessKind = 'agy' | 'opencode' | 'worker' | 'cf'

/** Shape classes per harness. Colours are derived from `--repo-h` in CSS. */
export function harnessShape(kind: HarnessKind): string {
  switch (kind) {
    case 'agy':
      return 'sb-harness--pill'
    case 'opencode':
      return 'sb-harness--square'
    case 'worker':
      return 'sb-harness--bars'
    default:
      return 'sb-harness--diamond'
  }
}

/** Font classes per harness: OpenCode sessions are read in mono; agy stays in the UI face. */
export function harnessFont(kind: HarnessKind): string {
  return kind === 'opencode' ? 'sb-font--mono' : 'sb-font--ui'
}

export const ATTENTION_LABEL: Record<Attention, string> = {
  idle: '',
  working: 'working',
  unread: 'unread',
  'needs-you': 'needs you',
}

/** The one attention state allowed to carry amber. Exported so tests can pin it. */
export const AMBER_ATTENTION: ReadonlySet<Attention> = new Set<Attention>(['needs-you'])

export function usesAmber(a: Attention): boolean {
  return AMBER_ATTENTION.has(a)
}

/** OKLCH components for a repo hue at a given lightness/chroma; muted by default. */
export function oklch(hue: number, l: number, c = 0.09): string {
  return `oklch(${l} ${c} ${Math.round(hue * 10) / 10})`
}

/** Hover ghost text: `->N` where N is the 1-based slot the reducer would open into. */
export function previewText(p: { slot: number }): string {
  return `->${p.slot + 1}`
}

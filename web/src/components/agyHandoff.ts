import type { AgyMessage, AgySessionSnapshot, AgyToolCall } from '../types'

export type AgyNoiseMode = 'compact' | 'all' | 'errors' | 'zen'

export interface DiffAnnotation {
  id: string
  path: string
  ln: number
  kind: 'add' | 'del' | 'ctx'
  code: string
  comment: string
  resolved: boolean
}

export const AGY_NOISE_KEY = 'amaryl.agy.noise.v2'
const LEGACY_NOISE_KEY = 'amaryl.agy.noise.v1'

export const AGY_NOISE_LABELS: Record<AgyNoiseMode, string> = {
  compact: 'Compact',
  all: 'All',
  errors: 'Clean',
  zen: 'Zen',
}

export function loadNoiseMode(): AgyNoiseMode {
  try {
    const raw = window.localStorage.getItem(AGY_NOISE_KEY)
    if (raw === 'compact' || raw === 'all' || raw === 'errors' || raw === 'zen') return raw
    // Preserve explicit Clean/Zen choice from v1; upgrade old default 'all' to 'compact'.
    const legacy = window.localStorage.getItem(LEGACY_NOISE_KEY)
    if (legacy === 'errors' || legacy === 'zen') return legacy
  } catch {
    // ignore storage errors
  }
  if (typeof window !== 'undefined' && window.innerWidth <= 767) {
    return 'errors'
  }
  return 'compact'
}

export function saveNoiseMode(mode: AgyNoiseMode): void {
  try {
    window.localStorage.setItem(AGY_NOISE_KEY, mode)
  } catch {
    // ignore
  }
}

export function isToolError(tool: AgyToolCall): boolean {
  const s = (tool.status || '').toLowerCase()
  return s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled' || s === 'interrupted'
}

export function shouldShowTool(tool: AgyToolCall, mode: AgyNoiseMode): boolean {
  if (mode === 'all' || mode === 'compact') return true
  if (isToolError(tool)) return true
  if (tool.status === 'in_progress' || tool.status === 'pending') return mode !== 'zen'
  if (mode === 'errors') {
    // Keep diffs visible in Clean mode so code changes remain reviewable/annotatable
    return Boolean(tool.diffs && tool.diffs.length > 0)
  }
  // Zen mode hides all successful/running tools and keeps only failures + final replies
  return false
}

export function formatDiffNotesPrompt(notes: DiffAnnotation[]): string {
  const active = notes.filter((n) => !n.resolved)
  if (active.length === 0) return ''
  const byPath = new Map<string, DiffAnnotation[]>()
  for (const note of active) {
    const key = note.path || 'diff'
    const list = byPath.get(key) || []
    list.push(note)
    byPath.set(key, list)
  }
  const sections: string[] = ['Please revise the diff based on these line-anchored notes:']
  for (const [path, list] of byPath.entries()) {
    sections.push(`\n### ${path}`)
    for (const item of list) {
      const sign = item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : ' '
      const snippet = item.code.trim().slice(0, 120)
      sections.push(`- **Line ${item.ln}** (\`${sign}${snippet}\`): ${item.comment.trim()}`)
    }
  }
  return sections.join('\n')
}

/** Build a budgeted (~12k char) portable handoff brief from an Agy session snapshot. */
export function buildPortableHandoff(snap: AgySessionSnapshot, label: string, maxChars = 12_000): string {
  const messages: AgyMessage[] = snap.messages || []
  const touchedFiles = new Set<string>()
  for (const m of messages) {
    for (const t of m.tools || []) {
      for (const d of t.diffs || []) {
        if (d.path) touchedFiles.add(d.path)
      }
    }
  }
  const lines: string[] = [
    `# Portable Handoff from ${label}`,
    snap.cwd ? `- **Workspace:** \`${snap.cwd}\`` : '',
    snap.title ? `- **Previous thread:** ${snap.title}` : '',
    touchedFiles.size > 0 ? `- **Files touched:** ${Array.from(touchedFiles).slice(0, 12).map((p) => `\`${p}\``).join(', ')}` : '',
    '',
    '## Recent context',
  ].filter((x) => x !== '')

  const recent = messages.slice(-8)
  for (const m of recent) {
    const role = m.role === 'user' ? 'User' : 'Assistant'
    const body = (m.text || '').trim()
    if (!body) continue
    const clipped = body.length > 1400 ? `${body.slice(0, 1400)}…` : body
    lines.push(`\n**${role}:**\n${clipped}`)
  }
  lines.push('\n## Next step\nContinue from the state above. Confirm current workspace state before editing.')
  const full = lines.join('\n')
  return full.length > maxChars ? `${full.slice(0, maxChars - 24)}\n… [handoff truncated]` : full
}

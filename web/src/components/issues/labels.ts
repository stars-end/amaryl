/** Readable labels for people and actors, so a list never shows a raw actor id. */

const TOOLS: Record<string, string> = {
  codex: 'Codex',
  opencode: 'OpenCode',
  claude: 'Claude',
  gemini: 'Gemini',
  agy: 'Antigravity',
  'agy-cli': 'Antigravity',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
}

const OPAQUE = /^(ses_|[0-9a-f]{8,}|[0-9a-f]{4,}-[0-9a-f-]{4,})/i

export function actorLabel(actor?: string | null, me = ''): string {
  const text = (actor || '').trim()
  if (!text || ['unassigned', 'none', 'null'].includes(text.toLowerCase())) return 'No owner'
  if (me && text === me) return 'You'
  const parts = text.split(':')
  const head = parts[0].toLowerCase()
  if (head === 'worker') return 'Worker'
  if (head === 'unattributed') return 'Unattributed'
  const tool = TOOLS[head]
  if (tool) {
    const rest = parts[1] || ''
    return !rest || OPAQUE.test(rest) ? `${tool} agent` : `${tool} · ${rest}`
  }
  if (parts[0].toLowerCase() === 'agent' && parts[1]) {
    return parts[1].replace(/[-_]+/g, ' ').trim()
  }
  if (OPAQUE.test(text)) return ''
  return text
}

/** Prefer a label that is already readable; otherwise humanise the raw actor. */
export function readableName(value?: string | null): string {
  const text = (value || '').trim()
  if (!text) return ''
  if (TOOLS[text.toLowerCase()]) return actorLabel(text)
  if (!text.includes(':') && !OPAQUE.test(text)) return text
  return actorLabel(text)
}

/** Compact age from an ISO timestamp: 42s, 18m, 6h, 4d. */export function ageLabel(value?: string | null, now = Date.now()): string {
  if (!value) return ''
  const then = Date.parse(value)
  if (Number.isNaN(then)) return ''
  const sec = Math.max(0, Math.round((now - then) / 1000))
  if (sec < 60) return `${sec}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m`
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`
  return `${Math.floor(sec / 86400)}d`
}

export function statusLabel(value?: string | null): string {
  return (value || '').replace(/_/g, ' ').trim()
}

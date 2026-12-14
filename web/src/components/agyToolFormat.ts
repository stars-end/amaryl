import type { AgyToolCall } from '../types'

export type ToolCategory = 'bash' | 'read' | 'edit' | 'search' | 'schedule' | 'web' | 'agent' | 'tool'

export interface NormalizedToolDisplay {
  category: ToolCategory
  verb: string
  title: string
  rawTitle: string
  wasNormalized: boolean
}

export interface ReconciledTool extends AgyToolCall {
  /** Original raw status before client-side reconciliation, when reconciled. */
  rawStatus?: string
  /** Optional timing metadata when provided by backend/ACP updates. */
  duration_ms?: number
  started_at?: string
  completed_at?: string
}

export interface ReconcileContext {
  isWorking: boolean
  isLastMessage: boolean
  sessionState?: string
}

export interface ToolGroupEntry {
  kind: 'group'
  id: string
  tools: ReconciledTool[]
  summary: string
  meta: string
  durationLabel: string
  backgroundCount: number
}

export interface ToolSingleEntry {
  kind: 'single'
  tool: ReconciledTool
}

export type ToolDisplayEntry = ToolGroupEntry | ToolSingleEntry

const VERB_BY_CATEGORY: Record<ToolCategory, string> = {
  bash: 'Shell',
  read: 'Read',
  edit: 'Edit',
  search: 'Search',
  schedule: 'Schedule',
  web: 'Web',
  agent: 'Agent',
  tool: 'Tool',
}

const MAX_TITLE_LEN = 68

const SCHEDULE_RE = /\b(schedule|timer|cron|alarm|daemon|heartbeat|watch)\b/i
const SHELL_PREAMBLE_RE = /^(?:export\s+[A-Za-z_][A-Za-z0-9_]*=.*|set\s+-[A-Za-z]+(?:\s+(?:-o\s+)?[A-Za-z0-9_-]+)*|unset\s+.*|shopt\s+.*|umask\s+.*|#.*)$/
const CD_ONLY_RE = /^cd\s+(.+)$/
const LEADING_ENV_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/
const SHELL_CMD_HINT_RE = /^(?:git|gh|bdx|bd|pytest|python3?|pip|uv|npm|npx|pnpm|yarn|node|rg|grep|find|ls|cat|head|tail|sed|awk|curl|wget|ssh|scp|rsync|docker|kubectl|az|systemctl|journalctl|make|cargo|go|bash|sh|zsh|chmod|chown|mkdir|rm|mv|cp|wc|sort|jq|diff|tar|gzip|ps|lsof|ss|kill|env|which|echo|printf|test|\[)\b/

export function isToolRunningStatus(status?: string): boolean {
  const s = (status || '').toLowerCase()
  return s === 'in_progress' || s === 'pending' || s === 'running'
}

export function isToolErrorStatus(status?: string): boolean {
  const s = (status || '').toLowerCase()
  return s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled' || s === 'interrupted'
}

export function isBackgroundTool(tool: AgyToolCall): boolean {
  return SCHEDULE_RE.test(tool.title || '') || SCHEDULE_RE.test(tool.kind || '')
}

/**
 * Reconcile stuck `in_progress`/`pending` tools when the session is idle/ready,
 * errored, or when a later message has already arrived.
 * Preserves array and item references when nothing needs reconciliation so
 * React.memo stays hot.
 */
export function reconcileMessageTools(
  tools: AgyToolCall[] | undefined,
  ctx: ReconcileContext,
): ReconciledTool[] {
  if (!tools || tools.length === 0) return []
  const turnFinished = !ctx.isWorking || !ctx.isLastMessage
  const isErrorState = (ctx.sessionState || '').toLowerCase() === 'error'

  let changed = false
  const out: ReconciledTool[] = new Array(tools.length)

  for (let i = 0; i < tools.length; i += 1) {
    const t = tools[i] as ReconciledTool
    if (isToolRunningStatus(t.status)) {
      const hasLaterTool = i < tools.length - 1
      if (turnFinished) {
        changed = true
        const nextStatus = isBackgroundTool(t)
          ? 'background'
          : isErrorState
            ? 'interrupted'
            : 'completed'
        out[i] = { ...t, status: nextStatus, rawStatus: t.status }
        continue
      }
      if (hasLaterTool && isBackgroundTool(t)) {
        changed = true
        out[i] = { ...t, status: 'background', rawStatus: t.status }
        continue
      }
    }
    out[i] = t
  }

  return changed ? out : (tools as ReconciledTool[])
}

function tryExtractInputSummary(input?: string): string {
  if (!input) return ''
  const trimmed = input.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      for (const key of ['command', 'CommandLine', 'cmd', 'path', 'Path', 'file_path', 'AbsolutePath', 'query', 'Query', 'url', 'Url']) {
        const val = parsed[key]
        if (typeof val === 'string' && val.trim()) return val.trim()
      }
    } catch {
      // fall through to raw text
    }
  }
  return trimmed
}

function unwrapShellInvocation(raw: string): string {
  let s = raw.trim()
  // Strip verbose wrapper prefixes emitted by ACP/tool adapters
  s = s.replace(/^(?:run\s+(?:shell\s+)?command|execute(?:\s+command)?|shell|bash|terminal)\s*:\s*/i, '')
  const wrapped = /^(?:(?:\/usr\/bin\/env\s+)?(?:ba|z|da)?sh)\s+-(?:[a-z]*c)\s+([\s\S]+)$/.exec(s)
  if (wrapped) {
    let inner = wrapped[1].trim()
    if (
      (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2) ||
      (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2)
    ) {
      inner = inner.slice(1, -1)
    }
    s = inner.trim()
  }
  return s
}

function shortenPathToken(token: string): string {
  // Keep URLs intact
  if (/^https?:\/\//i.test(token)) return token
  // Shorten long absolute or deep relative paths (>2 slashes) to last 2 segments
  const clean = token.replace(/^["']|["']$/g, '')
  if (!clean.includes('/')) return token
  const parts = clean.split('/').filter(Boolean)
  if (parts.length <= 2) return token
  const short = parts.slice(-2).join('/')
  if (token.startsWith('"') && token.endsWith('"')) return `"${short}"`
  if (token.startsWith("'") && token.endsWith("'")) return `'${short}'`
  return short
}

function shortenPathsInCommand(cmd: string): string {
  return cmd.replace(/(?:~\/|\/)[A-Za-z0-9._/@+-]+/g, (match) => shortenPathToken(match))
}

function splitTopLevelChain(line: string): string[] {
  const segments: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        i += 1
        cur += line[i]
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === ';' || (ch === '&' && line[i + 1] === '&')) {
      if (cur.trim()) segments.push(cur.trim())
      cur = ''
      if (ch === '&') i += 1
      continue
    }
    cur += ch
  }
  if (cur.trim()) segments.push(cur.trim())
  return segments
}

function summarizeHeredocOrInline(firstCmd: string, remainingLines: string[]): string | null {
  // python3 - <<'PY' / python - <<EOF / python3 -c '...'
  const pyHeredoc = /^(python3?|uv\s+run\s+python3?)\b.*<<-?\s*['"]?([A-Za-z0-9_]+)['"]?/.exec(firstCmd)
  if (pyHeredoc) {
    const bin = pyHeredoc[1]
    const comment = findDescriptiveComment(remainingLines)
    return comment ? `${bin} · ${comment}` : `${bin} script`
  }
  const pyInline = /^(python3?|uv\s+run\s+python3?)\s+-c\s+([\s\S]+)$/.exec(firstCmd)
  if (pyInline) {
    const bin = pyInline[1]
    const body = pyInline[2].trim().replace(/^['"]|['"]$/g, '')
    const firstStmt = body.split(/[;\n]/).map((x) => x.trim()).find((x) => x && !x.startsWith('import ') && !x.startsWith('from '))
    return firstStmt ? `${bin} · ${firstStmt}` : `${bin} snippet`
  }
  const nodeHeredoc = /^(node)\b.*<<-?\s*['"]?([A-Za-z0-9_]+)['"]?/.exec(firstCmd)
  if (nodeHeredoc) {
    const comment = findDescriptiveComment(remainingLines)
    return comment ? `node · ${comment}` : 'node script'
  }
  const catWrite = /^cat\s+<<-?\s*['"]?[A-Za-z0-9_]+['"]?\s*>\s*(\S+)/.exec(firstCmd)
  if (catWrite) {
    return `write ${shortenPathToken(catWrite[1])}`
  }
  return null
}

function findDescriptiveComment(lines: string[]): string {
  for (const raw of lines.slice(0, 12)) {
    const line = raw.trim()
    if (!line || line.startsWith('import ') || line.startsWith('from ') || line.startsWith('#!')) continue
    if (line.startsWith('#') || line.startsWith('//')) {
      const text = line.replace(/^(?:#+|\/\/+)\s*/, '').trim()
      if (text.length >= 3) return text
    }
  }
  return ''
}

function truncateText(text: string, maxLen = MAX_TITLE_LEN): string {
  const single = text.replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) return single
  return `${single.slice(0, maxLen - 1).trimEnd()}…`
}

function classifyCategory(tool: AgyToolCall, normalizedTitle: string): ToolCategory {
  if (tool.diffs && tool.diffs.length > 0) return 'edit'
  const kind = (tool.kind || '').toLowerCase()
  const raw = `${tool.title || ''} ${normalizedTitle}`.toLowerCase()

  if (SCHEDULE_RE.test(kind) || SCHEDULE_RE.test(tool.title || '')) return 'schedule'
  if (/\b(edit|write|patch|replace|delete|create_file|multi_replace)\b/.test(kind)) return 'edit'
  if (/\b(search|grep|glob|find|semantic)\b/.test(kind)) return 'search'
  if (/\b(read|view|list|outline|inspect)\b/.test(kind)) return 'read'
  if (/\b(web|fetch|browser|http)\b/.test(kind)) return 'web'
  if (/\b(agent|subagent|swarm|delegate)\b/.test(kind)) return 'agent'
  if (/\b(execute|shell|bash|command|terminal|run)\b/.test(kind)) return 'bash'

  if (/^(?:read|view|open|inspect|list_dir|outline)\b/i.test(raw)) return 'read'
  if (/^(?:edit|write|patch|replace|update file)\b/i.test(raw)) return 'edit'
  if (/^(?:search|grep|find|rg\b|glob)\b/i.test(raw)) return 'search'
  if (/^(?:fetch|search_web|browse|open url)\b/i.test(raw)) return 'web'
  if (/^(?:invoke_subagent|subagent|delegate)\b/i.test(raw)) return 'agent'
  if (SHELL_CMD_HINT_RE.test(normalizedTitle) || /(?:^|\n)\s*(?:export\s+|set\s+-[a-z]|cd\s+)/.test(tool.title || '')) {
    return 'bash'
  }
  return 'tool'
}

/**
 * Normalize a tool call's raw title into a crisp, single-line header + category verb.
 * Strips shell boilerplate (`export PATH=...`, `set -euo pipefail`, leading `cd`),
 * summarizes inline python/node heredocs, and shortens long file paths.
 */
export function normalizeToolDisplay(tool: AgyToolCall): NormalizedToolDisplay {
  const rawTitle = (tool.title || '').trim()
  const isGenericTitle = !rawTitle || /^(?:tool call|execute|other|shell|bash|run_command)$/i.test(rawTitle)
  const source = isGenericTitle ? (tryExtractInputSummary(tool.input) || rawTitle || tool.kind || 'Tool') : rawTitle

  const unwrapped = unwrapShellInvocation(source)
  const rawLines = unwrapped.split(/\r?\n/)
  const meaningfulLines: string[] = []
  let lastCdTarget = ''

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim()
    if (!trimmed) continue
    if (SHELL_PREAMBLE_RE.test(trimmed)) continue

    // Break chained `export PATH=... && cd /foo && pytest -q` into meaningful segment
    const segments = splitTopLevelChain(trimmed)
    const keptSegments: string[] = []
    for (const seg of segments) {
      if (!seg || SHELL_PREAMBLE_RE.test(seg)) continue
      const cdMatch = CD_ONLY_RE.exec(seg)
      if (cdMatch) {
        lastCdTarget = cdMatch[1].trim()
        continue
      }
      keptSegments.push(seg)
    }

    if (keptSegments.length > 0) {
      meaningfulLines.push(keptSegments.join(' && '))
      // If we hit a heredoc/inline script on this line, inspect subsequent lines for a summary
      const heredocSummary = summarizeHeredocOrInline(keptSegments[0], rawLines.slice(i + 1))
      if (heredocSummary) {
        meaningfulLines[0] = heredocSummary
        break
      }
      break
    }
  }

  let candidate = meaningfulLines[0] || (lastCdTarget ? `cd ${lastCdTarget}` : unwrapped.split(/\r?\n/)[0] || 'Tool')
  // Strip leading inline env vars (`BEADS_ACTOR="foo" bdx show ...` -> `bdx show ...`)
  const strippedEnv = candidate.replace(LEADING_ENV_RE, '').trim()
  if (strippedEnv) candidate = strippedEnv

  // Clean trailing shell redirection noise (`2>&1`, `| head -n 5`, `|| true`)
  candidate = candidate
    .replace(/\s+2>&1\s*$/g, '')
    .replace(/\s+\|\|\s*true\s*$/g, '')
    .trim()

  candidate = shortenPathsInCommand(candidate)
  const title = truncateText(candidate, MAX_TITLE_LEN)
  const category = classifyCategory(tool, candidate)
  const verb = VERB_BY_CATEGORY[category]
  const wasNormalized = title !== rawTitle

  return {
    category,
    verb,
    title,
    rawTitle,
    wasNormalized,
  }
}

function formatDurationMs(totalMs: number): string {
  if (!Number.isFinite(totalMs) || totalMs <= 0) return ''
  if (totalMs < 1000) return `${Math.round(totalMs)}ms`
  if (totalMs < 60_000) return `${(totalMs / 1000).toFixed(1)}s`
  const mins = Math.floor(totalMs / 60_000)
  const secs = Math.round((totalMs % 60_000) / 1000)
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

function computeGroupDurationMs(tools: ReconciledTool[]): number {
  let total = 0
  for (const t of tools) {
    if (typeof t.duration_ms === 'number' && Number.isFinite(t.duration_ms) && t.duration_ms > 0) {
      total += t.duration_ms
      continue
    }
    if (t.started_at && t.completed_at) {
      const delta = Date.parse(t.completed_at) - Date.parse(t.started_at)
      if (Number.isFinite(delta) && delta > 0) total += delta
    }
  }
  return total
}

function isPinnedTool(tool: ReconciledTool): boolean {
  if (isToolRunningStatus(tool.status)) return true
  if (isToolErrorStatus(tool.status)) return true
  if (tool.diffs && tool.diffs.length > 0) return true
  return false
}

function buildGroupEntry(tools: ReconciledTool[]): ToolGroupEntry {
  const counts = new Map<ToolCategory, number>()
  let backgroundCount = 0
  for (const t of tools) {
    const disp = normalizeToolDisplay(t)
    counts.set(disp.category, (counts.get(disp.category) || 0) + 1)
    if (t.status === 'background') backgroundCount += 1
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1])
  const breakdown = sorted
    .slice(0, 4)
    .map(([cat, count]) => `${count} ${cat}`)
    .join(', ')
  const durationLabel = formatDurationMs(computeGroupDurationMs(tools))
  const summary = `Ran ${tools.length} tools`
  const metaParts = [
    breakdown ? `(${breakdown})` : '',
    backgroundCount > 0 ? `${backgroundCount} scheduled` : '',
  ].filter(Boolean)

  return {
    kind: 'group',
    id: `grp:${tools[0].id}:${tools.length}`,
    tools,
    summary,
    meta: metaParts.join(' · '),
    durationLabel,
    backgroundCount,
  }
}

/**
 * Group consecutive completed non-diff, non-error tool calls into compact
 * collapsible summary rows while keeping active running tools, errors, and
 * file diffs surfaced directly.
 */
export function groupToolsForDisplay(
  tools: ReconciledTool[],
  options: { groupConsecutive: boolean },
): ToolDisplayEntry[] {
  if (tools.length === 0) return []
  if (!options.groupConsecutive) {
    return tools.map((tool) => ({ kind: 'single', tool }))
  }

  const out: ToolDisplayEntry[] = []
  let buffer: ReconciledTool[] = []

  const flush = () => {
    if (buffer.length === 0) return
    if (buffer.length === 1) {
      out.push({ kind: 'single', tool: buffer[0] })
    } else {
      out.push(buildGroupEntry(buffer))
    }
    buffer = []
  }

  for (const tool of tools) {
    if (isPinnedTool(tool)) {
      flush()
      out.push({ kind: 'single', tool })
    } else {
      buffer.push(tool)
    }
  }
  flush()

  return out
}

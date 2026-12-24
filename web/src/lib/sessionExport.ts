/**
 * Export a session transcript as Markdown or JSON, client-side.
 *
 * The panes already hold the transcript (the stream snapshot), so export is a pure
 * function of that snapshot: nothing is fetched and nothing leaves the browser
 * until the user saves the file. The output is scrubbed of credentials and of the
 * transport details a reader outside the session does not need (internal headers,
 * server/host tags, raw URLs with embedded tokens), so a pasted export cannot leak.
 *
 * Every field is allow-listed: a new field on a message is left out until it is
 * added here on purpose, which keeps a future backend addition from quietly
 * shipping something sensitive in an export.
 */

export interface ExportableToolCall {
  id?: string
  title?: string
  /** An OpenCode call may carry only the tool's name (`read`, `bash`): it is the label then. */
  name?: string
  kind?: string
  status?: string
  input?: string
  summary?: string
}

export interface ExportableMessage {
  id: string
  role: string
  text?: string
  /** Thinking / reasoning text, when the harness surfaces it. */
  thoughts?: string
  reasoning?: string
  tools?: ExportableToolCall[]
  /** The OpenCode spelling of the same list (OpenCodeSessionPane reads tool_calls first). */
  tool_calls?: ExportableToolCall[]
  created_at?: string
  at?: string
}

export interface ExportableSession {
  /** Stable session id (never the internal window/target key). */
  session_id: string
  title?: string
  cwd?: string
  state?: string
  model?: string
  cost?: number
  updated_at?: string
  messages: ExportableMessage[]
}

export type ExportFormat = 'markdown' | 'json'

/** Scrubbed, shareable view of a session: the one shape both serializers read. */
export interface ExportRecord {
  session: {
    id: string
    title: string
    exportedAt: string
    updated_at?: string
    model?: string
  }
  turns: ExportableMessage[]
}

/** What was redacted, by rule, so the caller can say so. */
export interface ScrubReport {
  redactions: number
  rules: string[]
}

const MAX_TITLE = 140

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * Credential and secret patterns. Deliberately broad: a false positive only blanks
 * a look-alike string in an export, while a false negative leaks a live key.
 * Each rule is applied to every text field, any number of times.
 */
const REDACTION = '[redacted]'

const SECRET_RULES: Array<{ name: string; re: RegExp; keep?: (groups: string[]) => string }> = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  // Provider key prefixes, and generic `key = value` / bearer / token assignments.
  { name: 'provider-key', re: /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g },
  // `authorization: Bearer <token>`: the scheme word is part of the value, so the credential after it is taken too.
  { name: 'assigned-secret', re: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|key|secret|password|passwd|client[_-]?secret|bearer|authorization)(\s*[:=]\s*)(["']?)((?:Bearer|Basic|Token)\s+)?([^\s"',;}\]]{6,})\3/gi,
    // The key name and separator stay: they tell a reader what was removed, and are not the secret.
    keep: (m) => m[1] + m[2] + m[3] + (m[4] || '') + REDACTION + m[3] },
  { name: 'bearer-header', re: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}/g },
  { name: 'url-credentials', re: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi },
  { name: 'query-secret', re: /([?&](?:api[_-]?key|access[_-]?token|token|sig|signature|secret|password|key)=)([^\s&#]+)(?=[\s&#]|$)/gi,
    keep: (m) => m[1] + REDACTION },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
]


/**
 * Replace every secret in `text` with a marker. A rule that matches nothing is
 * free; one that matches reports itself so the caller can tell the user.
 */
export function scrubSecrets(text: string): { text: string; report: ScrubReport } {
  let out = text
  const rules = new Set<string>()
  let redactions = 0
  for (const { name, re, keep } of SECRET_RULES) {
    let hits = 0
    out = out.replace(re, (...args: string[]) => {
      hits += 1
      return keep ? keep(args) : REDACTION
    })
    if (hits > 0) {
      rules.add(name)
      redactions += hits
    }
  }
  return { text: out, report: { redactions, rules: [...rules] } }
}

export function oneLine(v: unknown, max = MAX_TITLE): string {
  return str(v).replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * A message's tool calls, normalised to the export's allow-listed shape. A message spells the
 * same list `tools` (agy) or `tool_calls` (OpenCode), and the panes read `tool_calls` first
 * wherever both are present (hooks/opencodeStreamState.ts), so the export does the same: one
 * list per message, never both. A call contributes its label, kind, status and summary and
 * nothing else — never its input or output, which is where a command's secrets live. An
 * OpenCode call that carries only a `name` (the tool id, e.g. `read`) is labelled by it.
 */
export function exportTools(m: ExportableMessage, take: (text: string) => string): ExportableToolCall[] {
  const objects = (list: unknown): ExportableToolCall[] =>
    Array.isArray(list) ? (list.filter((t) => Boolean(t) && typeof t === 'object') as ExportableToolCall[]) : []
  const toolCalls = objects(m.tool_calls)
  const raw = toolCalls.length > 0 ? toolCalls : objects(m.tools)
  return raw
    .map((t) => {
      const title = take(oneLine(t.title || t.name, 200))
      const kind = oneLine(t.kind, 40)
      const status = oneLine(t.status, 40)
      const summary = take(str(t.summary).slice(0, 400))
      return {
        ...(title ? { title } : {}),
        ...(kind ? { kind } : {}),
        ...(status ? { status } : {}),
        ...(summary ? { summary } : {}),
      }
    })
    .filter((t) => Object.keys(t).length > 0)
}

/**
 * Reduce a session snapshot to the exportable record. Unknown fields are dropped
 * (allow-list), and every text field is scrubbed. `now` is injectable for tests.
 */
export function toExportRecord(
  session: ExportableSession,
  label: string,
  now: Date = new Date(),
): { record: ExportRecord; report: ScrubReport } {
  const messages = Array.isArray(session.messages) ? session.messages : []
  const turns: ExportableMessage[] = []
  const rules = new Set<string>()
  let redactions = 0
  // Trim first: a whitespace-only field is an absent field, not a message worth exporting.
  const take = (text: string): string => {
    const r = scrubSecrets(text.trim())
    redactions += r.report.redactions
    for (const name of r.report.rules) rules.add(name)
    return r.text
  }
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const text = take(str(m.text))
    const thoughts = take(str(m.thoughts || m.reasoning))
    const tools = exportTools(m, take)
    // A message with no text and no tools carries nothing a reader can use.
    if (!text && !thoughts && tools.length === 0) continue
    const out: ExportableMessage = {
      id: oneLine(m.id, 120),
      role: oneLine(m.role, 24) || 'assistant',
      ...(text ? { text } : {}),
      ...(thoughts ? { thoughts } : {}),
      ...(tools.length > 0 ? { tools } : {}),
    }
    const at = oneLine(m.created_at || m.at, 60)
    if (at) out.created_at = at
    turns.push(out)
  }
  // A whitespace-only title is no title: fall back to the label here, so the fallback is scrubbed too.
  const title = take(oneLine(session.title) || oneLine(label))
  const model = take(oneLine(session.model, 80))
  const updated = oneLine(session.updated_at, 60)
  return {
    record: {
      session: {
        id: oneLine(session.session_id, 120),
        title,
        exportedAt: now.toISOString(),
        ...(updated ? { updated_at: updated } : {}),
        ...(model ? { model } : {}),
      },
      turns,
    },
    report: { redactions, rules: [...rules] },
  }
}

const roleLabel = (role: string): string =>
  role === 'user' ? 'You' : role === 'assistant' ? 'Assistant' : role === 'system' ? 'System' : role

/**
 * An opening or closing fence line, per CommonMark 4.5: up to three spaces of indent, then a run
 * of three or more backticks or tildes. The rest of the line is the info string. A backtick fence
 * refuses a backtick anywhere in its info string (that line is not a fence at all). A tilde fence
 * may carry anything. Returns the run's character, length and info string, or null for an
 * ordinary line.
 */
const FENCE_LINE = /^(?: {0,3})(`{3,}|~{3,})(.*)$/

/** The fence a line opens or closes (its character, the run's length and its info string), or null. */
function fenceOf(line: string): { char: string; length: number; info: string } | null {
  const m = FENCE_LINE.exec(line)
  if (!m) return null
  const run = m[1]
  if (run[0] === '`' && m[2].includes('`')) return null
  return { char: run[0], length: run.length, info: m[2] }
}

/**
 * The fence a turn's text ends inside, or null when every fence it opens is closed. A fence is
 * closed only by a run of the SAME character at least as long as its opening run, alone on its
 * line: an info string belongs to an opener, so ```js` inside an open backtick fence is content,
 * not a closer. A shorter or other-character run is just content too. An indented code block (a
 * line starting with four spaces or a tab) is literal text: a fence written inside it neither
 * opens nor closes anything.
 */
export function openFenceAtEnd(text: string): { char: string; length: number } | null {
  let open: { char: string; length: number } | null = null
  for (const line of text.split('\n')) {
    if (open) {
      const f = fenceOf(line)
      // Only a bare run closes: the same character, long enough, and nothing but whitespace after it.
      if (f && f.char === open.char && f.length >= open.length && f.info.trim() === '') open = null
      continue
    }
    // An indented code block is literal text, and its lines never match FENCE_LINE (they start
    // with four spaces or a tab, past the three a fence may have): nothing to do but skip them.
    if (/^(?: {4}|\t)/.test(line)) continue
    const f = fenceOf(line)
    if (f) open = { char: f.char, length: f.length }
  }
  return open
}

/**
 * A turn's text with every fence it leaves open closed at its end, so the next turn's
 * `## Assistant` / `## You` heading is still a heading in the exported Markdown. Balanced
 * text is returned as it is.
 */
export function closeOpenFences(text: string): string {
  const open = openFenceAtEnd(text)
  return open ? `${text}\n${open.char.repeat(open.length)}` : text
}

/** Quote a block so a pasted fence or heading in a message cannot break the export's structure. */
function fenced(lang: string, body: string): string {
  // A fence is only closed by a run of backticks at least as long as its opening.
  const longest = (body.match(/`+/g) || []).reduce((n, run) => Math.max(n, run.length), 0)
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  return `${ticks}${lang}\n${body}\n${ticks}`
}

/** Render the export record as a Markdown document. */
export function toMarkdown(record: ExportRecord): string {
  const { session } = record
  const lines: string[] = [`# ${session.title}`, ''
  ]
  const meta: string[] = []
  if (session.updated_at) meta.push(`- Last updated: ${session.updated_at}`)
  if (session.model) meta.push(`- Model: ${session.model}`)
  meta.push(`- Exported: ${session.exportedAt}`)
  lines.push(...meta, '')
  for (const turn of record.turns) {
    lines.push(`## ${roleLabel(turn.role)}`)
    if (turn.created_at) lines.push(`_${turn.created_at}_`)
    lines.push('')
    // The original markdown is preserved: an export is most useful when its headings, lists and
    // code survive. A fence the turn leaves open (a reply cut off mid-code-block) is closed at
    // the turn's end, so it cannot swallow the next turn's heading (closeOpenFences).
    if (turn.text) lines.push(closeOpenFences(turn.text.replace(/\s+$/, '')), '')
    if (turn.thoughts) {
      lines.push('<details>', '<summary>Thinking</summary>', '', closeOpenFences(turn.thoughts.replace(/\s+$/, '')), '', '</details>', '')
    }
    for (const tool of turn.tools || []) {
      const parts = [tool.title, tool.kind ? `(${tool.kind})` : '', tool.status ? `[${tool.status}]` : ''].filter(Boolean).join(' ')
      lines.push(`- Tool: ${parts}`)
      if (tool.summary) {
        // Every line indented by two spaces: the fence stays part of this list item.
        for (const line of fenced('', tool.summary).split('\n')) lines.push(`  ${line}`)
      }
    }
    lines.push('')
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

/** Render the export record as pretty-printed JSON. */
export function toJSON(record: ExportRecord): string {
  return JSON.stringify(
    {
      format: 'amaryl-session-export',
      version: 1,
      session: record.session,
      turns: record.turns,
    },
    null,
    2,
  ) + '\n'
}

/** Serialize a session snapshot in one step. */
export function exportSession(
  session: ExportableSession,
  format: ExportFormat,
  label = 'Session',
  now = Date.now(),
): { text: string; report: ScrubReport } {
  const { record, report } = toExportRecord(session, label, new Date(now))
  return { text: format === 'json' ? toJSON(record) : toMarkdown(record), report }
}

/**
 * Build the browser Blob for an export. The MIME type is text so a browser opens the
 * file as text rather than offering to run it, and the charset keeps non-ASCII prose intact.
 */
export function exportBlob(text: string, format: ExportFormat): Blob {
  return new Blob([text], { type: format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8' })
}

/**
 * Save an export through a click on an anchor with a `download` attribute: the one
 * download path every browser allows without a permission prompt. The anchor is never
 * attached to the document, and the object URL is revoked once the click is dispatched,
 * so nothing is left behind in the DOM or in memory. Returns false when the environment
 * has no URL object (tests, SSR), so the caller can say nothing was saved.
 */
export function triggerDownload(fileName: string, blob: Blob, doc: Pick<Document, 'createElement'> = document): boolean {
  const url = URL.createObjectURL?.(blob)
  if (!url) return false
  try {
    const a = doc.createElement('a')
    a.href = url
    a.download = fileName
    a.rel = 'noopener'
    a.click()
    return true
  } finally {
    // The click is synchronous, but a browser may still be opening the URL: release it on the next tick.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

/** A safe, filesystem-friendly file stem for an export. */
export function exportFileName(title: string, format: ExportFormat): string {
  const stem =
    title
      .normalize('NFKD')
      .replace(/[^a-zA-Z0-9.-]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 60) || 'session'
  return `${stem}.${format === 'json' ? 'json' : 'md'}`
}

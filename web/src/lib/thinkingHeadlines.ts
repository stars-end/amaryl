/** One-line thinking headlines for Compact view (OpenCode/Claude display fields + fallback). */

export interface ThinkingFields {
  thinking_title?: string
  thinking_update?: string
  thinking_updates?: string[]
  thoughts?: string
  reasoning?: string
}

/** Collapse whitespace into one calm line, capped for a status pill. */
export function singleLineHeadline(value: unknown, limit = 140): string {
  const line = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!line) return ''
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line
}

/** First non-empty reasoning line, as a fallback when display titles/updates are absent. */
export function firstReasoningLine(text?: string): string {
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = singleLineHeadline(raw)
    if (line) return line
  }
  return ''
}

/** The headline shown in a compact thinking pill: latest update, title, or first reasoning line. */
export function resolveThinkingHeadline(msg?: ThinkingFields | null): string {
  if (!msg) return ''
  const update = singleLineHeadline(msg.thinking_update)
  if (update) return update
  const title = singleLineHeadline(msg.thinking_title)
  if (title) return title
  const updates = Array.isArray(msg.thinking_updates) ? msg.thinking_updates : []
  for (let i = updates.length - 1; i >= 0; i -= 1) {
    const line = singleLineHeadline(updates[i])
    if (line) return line
  }
  return firstReasoningLine(msg.thoughts || msg.reasoning)
}

/** Tooltip text with both the display title and latest update when available. */
export function resolveThinkingTooltip(msg?: ThinkingFields | null): string {
  if (!msg) return ''
  const title = singleLineHeadline(msg.thinking_title, 200)
  const update = singleLineHeadline(msg.thinking_update, 200)
  if (title && update && title !== update) return `${title} · ${update}`
  if (update) return update
  if (title) return title
  return firstReasoningLine(msg.thoughts || msg.reasoning)
}

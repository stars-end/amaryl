export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

/**
 * An inline image `![alt](src)`. `src` is the raw destination as written; the renderer
 * decides whether it is displayable (`isSafeImageSrc`) and otherwise shows the alt text.
 */
export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'strong'; children: InlineToken[] }
  | { type: 'em'; children: InlineToken[] }
  | { type: 'link'; children: InlineToken[]; href: string }
  | { type: 'image'; alt: string; src: string }

export interface MarkdownListItem {
  text: string
  nested: boolean
  subItems?: MarkdownListItem[]
  codeBlocks?: Array<{ lang: string; code: string }>
}

export type MarkdownBlock =
  | { type: 'code'; lang: string; code: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' }
  | { type: 'blockquote'; text: string }
  | { type: 'heading'; level: HeadingLevel; text: string }
  | { type: 'list'; ordered: boolean; start?: number; items: MarkdownListItem[] }
  | { type: 'paragraph'; text: string }

const HEADING_LINE_RE = /^\s*(#{1,6})\s+(.+)$/
const HR_LINE_RE = /^\s*([-*_])\1{2,}\s*$/
const QUOTE_LINE_RE = /^\s*>\s?/
const UL_LINE_RE = /^\s*[-*]\s+/
const OL_LINE_RE = /^\s*\d+\.\s+/
const OL_START_RE = /^\s*(\d+)\.\s+/
const NESTED_INDENT_RE = /^\s{2,}/
const INDENTED_LINE_RE = /^\s+/

function pushText(out: InlineToken[], value: string) {
  if (!value) return
  const prev = out[out.length - 1]
  if (prev && prev.type === 'text') {
    prev.value += value
  } else {
    out.push({ type: 'text', value })
  }
}

function skipCodeSpan(text: string, tickIdx: number): number | null {
  if (text.startsWith('``', tickIdx)) {
    const close = text.indexOf('``', tickIdx + 2)
    return close >= 0 ? close + 2 : null
  }
  const close = text.indexOf('`', tickIdx + 1)
  return close >= 0 ? close + 1 : null
}

function findClosingStrong(text: string, start: number): number {
  let j = start
  while (j < text.length) {
    if (text[j] === '`') {
      const next = skipCodeSpan(text, j)
      if (next !== null) {
        j = next
        continue
      }
    }
    if (text.startsWith('**', j)) {
      // For `***bold italic***` or `**a *b***`, close the outer `**` at the trailing pair
      if (text.startsWith('***', j) && j > start && !/\s/.test(text[j - 1])) {
        let runEnd = j + 3
        while (runEnd < text.length && text[runEnd] === '*') runEnd += 1
        return runEnd - 2
      }
      if (j > start && !/\s/.test(text[j - 1])) {
        return j
      }
    }
    j += 1
  }
  return -1
}

function findClosingEm(text: string, start: number): number {
  let j = start
  while (j < text.length) {
    if (text[j] === '`') {
      const next = skipCodeSpan(text, j)
      if (next !== null) {
        j = next
        continue
      }
    }
    if (text[j] === '*') {
      if (text.startsWith('**', j) && !text.startsWith('***', j)) {
        const strongEnd = findClosingStrong(text, j + 2)
        if (strongEnd >= 0) {
          j = strongEnd + 2
          continue
        }
      }
      if (j > start && !/\s/.test(text[j - 1])) {
        return j
      }
    }
    j += 1
  }
  return -1
}

function findClosingBracket(text: string, start: number): number {
  let j = start
  while (j < text.length) {
    if (text[j] === '`') {
      const next = skipCodeSpan(text, j)
      if (next !== null) {
        j = next
        continue
      }
    }
    if (text[j] === ']') return j
    if (text[j] === '[') return -1
    j += 1
  }
  return -1
}

export function tokenizeInline(text: string): InlineToken[] {
  const out: InlineToken[] = []
  let i = 0

  while (i < text.length) {
    const ch = text[i]

    if (ch === '`') {
      const isDouble = text.startsWith('``', i)
      const delimLen = isDouble ? 2 : 1
      const close = isDouble ? text.indexOf('``', i + 2) : text.indexOf('`', i + 1)
      if (close > i + delimLen) {
        out.push({ type: 'code', value: text.slice(i + delimLen, close) })
        i = close + delimLen
        continue
      }
    }

    if (text.startsWith('**', i) && i + 2 < text.length && !/\s/.test(text[i + 2])) {
      const close = findClosingStrong(text, i + 2)
      if (close > i + 2) {
        out.push({ type: 'strong', children: tokenizeInline(text.slice(i + 2, close)) })
        i = close + 2
        continue
      }
    }

    if (ch === '*' && !text.startsWith('**', i) && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      const close = findClosingEm(text, i + 1)
      if (close > i + 1) {
        out.push({ type: 'em', children: tokenizeInline(text.slice(i + 1, close)) })
        i = close + 1
        continue
      }
    }

    // `![alt](src)`: an image, never a link whose label starts with '!'.
    if (ch === '!' && text[i + 1] === '[') {
      const closeBracket = findClosingBracket(text, i + 2)
      if (closeBracket > i + 2 && text[closeBracket + 1] === '(') {
        const srcMatch = /^((?:https?:\/\/|\/|\.\/|\.\.\/|data:image\/)[^\s)]*)\)/.exec(text.slice(closeBracket + 2))
        if (srcMatch && srcMatch[1]) {
          out.push({ type: 'image', alt: text.slice(i + 2, closeBracket), src: srcMatch[1] })
          i = closeBracket + 2 + srcMatch[0].length
          continue
        }
      }
    }

    if (ch === '[') {
      const closeBracket = findClosingBracket(text, i + 1)
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const urlMatch = /^(https?:\/\/[^\s)]+)\)/.exec(text.slice(closeBracket + 2))
        if (urlMatch) {
          const label = text.slice(i + 1, closeBracket)
          out.push({
            type: 'link',
            children: tokenizeInline(label),
            href: urlMatch[1],
          })
          i = closeBracket + 2 + urlMatch[0].length
          continue
        }
      }
    }

    pushText(out, ch)
    i += 1
  }

  return out
}

export function isStructuredMarkdown(text: string): boolean {
  return (
    /^\s*#{1,6}\s+/m.test(text) ||
    /^\s*[-*]\s+/m.test(text) ||
    /^\s*\d+\.\s+/m.test(text) ||
    text.includes('```') ||
    /^\s*\|.+\|\s*\n\s*\|[\s:|-]+\|\s*$/m.test(text)
  )
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  return /^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-') && trimmed.includes('|')
}

function dedentFenceLine(line: string, indent: number): string {
  if (!line || indent <= 0) return line
  let cut = 0
  while (cut < indent && (line[cut] === ' ' || line[cut] === '\t')) cut += 1
  return line.slice(cut)
}

function parseList(
  lines: string[],
  startIndex: number,
  ordered: boolean,
): { block: MarkdownBlock; next: number } {
  const firstLine = lines[startIndex]
  const startMatch = ordered ? OL_START_RE.exec(firstLine) : null
  const start = startMatch ? Number.parseInt(startMatch[1], 10) : 1
  const itemRe = ordered ? OL_LINE_RE : UL_LINE_RE
  const items: MarkdownListItem[] = []
  let current: MarkdownListItem | null = null
  let activeSub: MarkdownListItem | null = null
  let previousWasBlank = false
  let i = startIndex

  const appendText = (target: MarkdownListItem | null, text: string) => {
    if (!target || !text) return
    target.text = target.text ? `${target.text}\n${text}` : text
  }

  while (i < lines.length) {
    const line = lines[i]

    if (itemRe.test(line)) {
      current = {
        nested: NESTED_INDENT_RE.test(line),
        text: line.replace(itemRe, ''),
      }
      items.push(current)
      activeSub = null
      previousWasBlank = false
      i += 1
      continue
    }

    // Indented bullets inside an ordered item stay with that item as a sub-list.
    if (ordered && UL_LINE_RE.test(line) && INDENTED_LINE_RE.test(line) && current) {
      const subItems = (current.subItems ??= [])
      activeSub = { nested: false, text: line.replace(UL_LINE_RE, '') }
      subItems.push(activeSub)
      previousWasBlank = false
      i += 1
      continue
    }

    if (line.trimStart().startsWith('```') && current) {
      const indent = line.length - line.trimStart().length
      const buf: string[] = []
      let j = i + 1
      while (j < lines.length && !lines[j].trimStart().startsWith('```')) {
        buf.push(dedentFenceLine(lines[j], indent))
        j += 1
      }
      const closed = j < lines.length
      const nextIndex = closed ? j + 1 : j
      let k = nextIndex
      while (k < lines.length && !lines[k].trim()) k += 1
      const followedByItem = k < lines.length && itemRe.test(lines[k])
      // A fence belongs to the current item when indented, directly attached,
      // or separating two items of the same list.
      const owned = INDENTED_LINE_RE.test(line) || !previousWasBlank || followedByItem
      if (owned) {
        const codeBlocks = (current.codeBlocks ??= [])
        codeBlocks.push({ lang: line.trimStart().slice(3).trim(), code: buf.join('\n') })
        i = nextIndex
        previousWasBlank = false
        continue
      }
      break
    }

    if (!line.trim()) {
      let k = i + 1
      while (k < lines.length && !lines[k].trim()) k += 1
      if (k >= lines.length) {
        i = k
        break
      }
      const next = lines[k]
      if (itemRe.test(next) || INDENTED_LINE_RE.test(next) || next.trimStart().startsWith('```')) {
        // Next item, indented continuation, or a fence decided by its own branch.
        previousWasBlank = true
        i = k
        continue
      }
      // An unindented non-list line after a blank line ends the list.
      i = k
      break
    }

    const indented = INDENTED_LINE_RE.test(line)
    if (!indented) {
      // Unindented list marker of the other kind starts a separate list.
      if ((ordered && UL_LINE_RE.test(line)) || (!ordered && OL_LINE_RE.test(line))) {
        break
      }

      if (
        HEADING_LINE_RE.test(line) ||
        HR_LINE_RE.test(line) ||
        QUOTE_LINE_RE.test(line) ||
        (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break
      }
    }

    // Indented paragraphs and lazy continuation lines belong to the current item.
    appendText(activeSub ?? current, line.trim())
    previousWasBlank = false
    i += 1
  }

  const block: MarkdownBlock = ordered
    ? { type: 'list', ordered: true, start, items }
    : { type: 'list', ordered: false, items }
  return { block, next: i }
}

export function parseMarkdown(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  const lines = text.split('\n')
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim()
      const buf: string[] = []
      i += 1
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        buf.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ type: 'code', lang, code: buf.join('\n') })
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i += 1
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }

    if (HR_LINE_RE.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    if (QUOTE_LINE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && QUOTE_LINE_RE.test(lines[i])) {
        quoteLines.push(lines[i].replace(QUOTE_LINE_RE, ''))
        i += 1
      }
      blocks.push({ type: 'blockquote', text: quoteLines.join('\n') })
      continue
    }

    const heading = HEADING_LINE_RE.exec(line)
    if (heading) {
      const level = Math.min(6, Math.max(1, heading[1].length)) as HeadingLevel
      blocks.push({ type: 'heading', level, text: heading[2] })
      i += 1
      continue
    }

    if (UL_LINE_RE.test(line)) {
      const { block, next } = parseList(lines, i, false)
      blocks.push(block)
      i = next
      continue
    }

    if (OL_LINE_RE.test(line)) {
      const { block, next } = parseList(lines, i, true)
      blocks.push(block)
      i = next
      continue
    }

    if (!line.trim()) {
      i += 1
      continue
    }

    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trimStart().startsWith('```') &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) &&
      !HR_LINE_RE.test(lines[i]) &&
      !QUOTE_LINE_RE.test(lines[i]) &&
      !HEADING_LINE_RE.test(lines[i]) &&
      !UL_LINE_RE.test(lines[i]) &&
      !OL_LINE_RE.test(lines[i])
    ) {
      para.push(lines[i])
      i += 1
    }
    blocks.push({ type: 'paragraph', text: para.join('\n') })
  }

  return blocks
}
